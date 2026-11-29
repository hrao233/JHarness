package local.jharness.agent;

import io.agentscope.harness.agent.tool.FuzzyTextMatcher;
import java.io.IOException;
import java.util.ArrayList;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Parses and preflights multi-file patches in either V4A ({@code *** Begin Patch}) format or
 * standard Unified Diff ({@code --- a/...} / {@code +++ b/...}) format.
 */
final class ProjectPatch {
    private static final Pattern UNIFIED_HUNK_HEADER =
            Pattern.compile("^@@\\s+-(\\d+)(?:,\\d+)?\\s+\\+(\\d+)(?:,\\d+)?\\s+@@.*$");

    enum Kind {
        ADD,
        UPDATE,
        DELETE
    }

    record Hunk(Integer oldStartLine, List<String> lines) {}

    record RawFileOp(Kind kind, String sourcePath, String moveTargetPath, List<String> addLines, List<Hunk> hunks) {}

    record PreparedOp(
            Kind kind,
            String sourceRel,
            String targetRel,
            String beforeText,
            String afterText) {}

    record PreparedPatch(
            List<PreparedOp> operations,
            List<ProjectCheckpointStore.Target> checkpointTargets,
            String displayPath,
            String beforePreview,
            String afterPreview,
            String versionFingerprint) {}

    private ProjectPatch() {}

    static List<RawFileOp> parse(String patchText) throws IOException {
        if (patchText == null || patchText.isBlank()) {
            throw new IOException("补丁内容不能为空。");
        }
        String normalized = patchText.replace("\r\n", "\n").replace('\r', '\n');
        List<String> lines = List.of(normalized.split("\n", -1));
        if (looksLikeV4a(lines)) {
            return parseV4a(lines);
        }
        return parseUnified(lines);
    }

    private static boolean looksLikeV4a(List<String> lines) {
        for (String line : lines) {
            if (line.startsWith("*** Begin Patch")
                    || line.startsWith("*** Add File:")
                    || line.startsWith("*** Update File:")
                    || line.startsWith("*** Delete File:")) {
                return true;
            }
        }
        return false;
    }

    private static List<RawFileOp> parseV4a(List<String> lines) throws IOException {
        var ops = new ArrayList<RawFileOp>();
        int i = 0;
        while (i < lines.size() && lines.get(i).isBlank()) i++;
        if (i < lines.size() && lines.get(i).startsWith("*** Begin Patch")) i++;

        while (i < lines.size()) {
            String line = lines.get(i);
            if (line.isBlank()) {
                i++;
                continue;
            }
            if (line.startsWith("*** End Patch")) {
                break;
            }
            if (line.startsWith("*** Add File:")) {
                String path = cleanPatchPath(line.substring("*** Add File:".length()));
                i++;
                var addLines = new ArrayList<String>();
                while (i < lines.size() && !lines.get(i).startsWith("*** ")) {
                    String current = lines.get(i);
                    if (current.isEmpty() && i == lines.size() - 1) {
                        i++;
                        break;
                    }
                    if (!current.startsWith("+")) {
                        throw new IOException("新增文件补丁行必须以 '+' 开头：" + path);
                    }
                    addLines.add(current.substring(1));
                    i++;
                }
                ops.add(new RawFileOp(Kind.ADD, path, null, List.copyOf(addLines), List.of()));
                continue;
            }
            if (line.startsWith("*** Delete File:")) {
                String path = cleanPatchPath(line.substring("*** Delete File:".length()));
                i++;
                while (i < lines.size() && lines.get(i).isBlank()) i++;
                ops.add(new RawFileOp(Kind.DELETE, path, null, List.of(), List.of()));
                continue;
            }
            if (line.startsWith("*** Update File:")) {
                String path = cleanPatchPath(line.substring("*** Update File:".length()));
                i++;
                String moveTo = null;
                if (i < lines.size() && lines.get(i).startsWith("*** Move to:")) {
                    moveTo = cleanPatchPath(lines.get(i).substring("*** Move to:".length()));
                    i++;
                }
                var hunks = new ArrayList<Hunk>();
                var currentHunk = new ArrayList<String>();
                Integer oldStart = null;
                while (i < lines.size() && !lines.get(i).startsWith("*** ")) {
                    String current = lines.get(i);
                    if (current.startsWith("@@")) {
                        if (!currentHunk.isEmpty()) {
                            hunks.add(new Hunk(oldStart, List.copyOf(currentHunk)));
                            currentHunk.clear();
                        }
                        oldStart = parseOldStart(current);
                        i++;
                        continue;
                    }
                    if (current.equals("\\ No newline at end of file")) {
                        i++;
                        continue;
                    }
                    if (current.isEmpty() && i == lines.size() - 1) {
                        i++;
                        break;
                    }
                    if (current.isEmpty()) {
                        currentHunk.add(" ");
                    } else {
                        char prefix = current.charAt(0);
                        if (prefix != ' ' && prefix != '+' && prefix != '-') {
                            throw new IOException("无法解析补丁行（需以空格、'+' 或 '-' 开头）：" + path);
                        }
                        currentHunk.add(current);
                    }
                    i++;
                }
                if (!currentHunk.isEmpty()) {
                    hunks.add(new Hunk(oldStart, List.copyOf(currentHunk)));
                }
                if (hunks.isEmpty() && moveTo == null) {
                    throw new IOException("更新文件补丁缺少变更块：" + path);
                }
                ops.add(new RawFileOp(Kind.UPDATE, path, moveTo, List.of(), List.copyOf(hunks)));
                continue;
            }
            throw new IOException("无法识别的补丁指令：" + line);
        }
        if (ops.isEmpty()) {
            throw new IOException("补丁中未包含任何文件变更。");
        }
        return List.copyOf(ops);
    }

    private static List<RawFileOp> parseUnified(List<String> lines) throws IOException {
        var ops = new ArrayList<RawFileOp>();
        int i = 0;
        while (i < lines.size()) {
            String line = lines.get(i);
            if (line.isBlank()
                    || line.startsWith("diff --git ")
                    || line.startsWith("index ")
                    || line.startsWith("new file mode ")
                    || line.startsWith("deleted file mode ")
                    || line.startsWith("similarity index ")
                    || line.startsWith("rename from ")
                    || line.startsWith("rename to ")) {
                i++;
                continue;
            }
            if (!line.startsWith("--- ")) {
                throw new IOException("无法解析统一补丁头：" + line);
            }
            String oldHeader = stripUnifiedHeaderPath(line.substring(4));
            i++;
            if (i >= lines.size() || !lines.get(i).startsWith("+++ ")) {
                throw new IOException("统一补丁缺少 '+++ ' 目标路径头。");
            }
            String newHeader = stripUnifiedHeaderPath(lines.get(i).substring(4));
            i++;

            var hunks = new ArrayList<Hunk>();
            while (i < lines.size() && lines.get(i).startsWith("@@")) {
                Integer oldStart = parseOldStart(lines.get(i));
                i++;
                var hunkLines = new ArrayList<String>();
                while (i < lines.size()) {
                    String current = lines.get(i);
                    if (current.startsWith("@@")
                            || current.startsWith("diff --git ")
                            || current.startsWith("--- ")) {
                        break;
                    }
                    if (current.equals("\\ No newline at end of file")) {
                        i++;
                        continue;
                    }
                    if (current.isEmpty() && i == lines.size() - 1) {
                        i++;
                        break;
                    }
                    if (current.isEmpty()) {
                        hunkLines.add(" ");
                    } else {
                        char prefix = current.charAt(0);
                        if (prefix != ' ' && prefix != '+' && prefix != '-') {
                            break;
                        }
                        hunkLines.add(current);
                    }
                    i++;
                }
                if (!hunkLines.isEmpty()) {
                    hunks.add(new Hunk(oldStart, List.copyOf(hunkLines)));
                }
            }

            boolean fromNull = "/dev/null".equals(oldHeader);
            boolean toNull = "/dev/null".equals(newHeader);
            if (fromNull && toNull) {
                throw new IOException("补丁路径不能同时为 /dev/null。");
            }
            if (fromNull) {
                var addLines = new ArrayList<String>();
                for (Hunk hunk : hunks) {
                    for (String hl : hunk.lines()) {
                        if (hl.startsWith("-")) {
                            throw new IOException("新增文件补丁不能包含删除行：" + newHeader);
                        }
                        addLines.add(hl.substring(1));
                    }
                }
                ops.add(new RawFileOp(Kind.ADD, newHeader, null, List.copyOf(addLines), List.of()));
            } else if (toNull) {
                ops.add(new RawFileOp(Kind.DELETE, oldHeader, null, List.of(), List.of()));
            } else {
                String moveTarget = oldHeader.equals(newHeader) ? null : newHeader;
                if (hunks.isEmpty() && moveTarget == null) {
                    throw new IOException("更新文件补丁缺少变更块：" + oldHeader);
                }
                ops.add(new RawFileOp(Kind.UPDATE, oldHeader, moveTarget, List.of(), List.copyOf(hunks)));
            }
        }
        if (ops.isEmpty()) {
            throw new IOException("补丁中未包含任何文件变更。");
        }
        return List.copyOf(ops);
    }

    private static Integer parseOldStart(String header) {
        Matcher matcher = UNIFIED_HUNK_HEADER.matcher(header);
        if (!matcher.matches()) return null;
        try {
            return Integer.parseInt(matcher.group(1));
        } catch (NumberFormatException ignored) {
            return null;
        }
    }

    private static String stripUnifiedHeaderPath(String raw) throws IOException {
        String trimmed = raw.strip();
        int tab = trimmed.indexOf('\t');
        if (tab >= 0) trimmed = trimmed.substring(0, tab).strip();
        if (trimmed.equals("/dev/null") || trimmed.equals("dev/null")) {
            return "/dev/null";
        }
        if (trimmed.startsWith("a/") || trimmed.startsWith("b/")) {
            trimmed = trimmed.substring(2);
        }
        return cleanPatchPath(trimmed);
    }

    private static String cleanPatchPath(String raw) throws IOException {
        String cleaned = raw == null ? "" : raw.strip();
        if ((cleaned.startsWith("\"") && cleaned.endsWith("\""))
                || (cleaned.startsWith("'") && cleaned.endsWith("'"))) {
            cleaned = cleaned.substring(1, cleaned.length() - 1).strip();
        }
        if (cleaned.isEmpty()) {
            throw new IOException("补丁文件路径不能为空。");
        }
        return cleaned;
    }

    static String applyHunks(String original, List<Hunk> hunks, String displayPath) throws IOException {
        if (hunks.isEmpty()) {
            return original;
        }
        boolean crlf = original.contains("\r\n") && !original.replace("\r\n", "").contains("\n");
        String newline = crlf ? "\r\n" : "\n";
        String current = original;
        int cursor = 0;

        for (Hunk hunk : hunks) {
            var oldLines = new ArrayList<String>();
            var newLines = new ArrayList<String>();
            for (String line : hunk.lines()) {
                char prefix = line.charAt(0);
                String body = line.substring(1);
                if (prefix == ' ' || prefix == '-') oldLines.add(body);
                if (prefix == ' ' || prefix == '+') newLines.add(body);
            }
            String oldBlock = String.join(newline, oldLines);
            String newBlock = String.join(newline, newLines);
            if (oldLines.isEmpty()) {
                int insertOffset = offsetForLine(current, hunk.oldStartLine() == null ? 1 : hunk.oldStartLine());
                String insertion = newBlock + (current.isEmpty() || insertOffset == current.length() && !current.endsWith("\n")
                        ? ""
                        : newline);
                current = current.substring(0, insertOffset) + insertion + current.substring(insertOffset);
                cursor = insertOffset + insertion.length();
                continue;
            }

            String slice = current.substring(cursor);
            FuzzyTextMatcher.SearchResult result = FuzzyTextMatcher.search(slice, oldBlock);
            if (result.isEmpty() && cursor > 0) {
                cursor = 0;
                slice = current;
                result = FuzzyTextMatcher.search(slice, oldBlock);
            }
            if (result.isEmpty()) {
                throw new IOException("补丁上下文在文件中未找到匹配：" + displayPath);
            }
            FuzzyTextMatcher.MatchRange chosen = selectMatch(slice, cursor, current, result.matches(), hunk.oldStartLine(), displayPath);
            int absStart = cursor + chosen.start();
            int absEnd = cursor + chosen.end();
            ProjectTools.AdjustedReplacement adjusted =
                    ProjectTools.adjustFuzzyReplacement(current, absStart, absEnd, chosen.level(), oldBlock, newBlock);
            current = current.substring(0, adjusted.start()) + adjusted.replacement() + current.substring(adjusted.end());
            cursor = adjusted.start() + adjusted.replacement().length();
        }
        return current;
    }

    private static FuzzyTextMatcher.MatchRange selectMatch(
            String slice,
            int sliceOffset,
            String fullText,
            List<FuzzyTextMatcher.MatchRange> matches,
            Integer oldStartLine,
            String displayPath) throws IOException {
        if (matches.size() == 1) {
            return matches.get(0);
        }
        if (oldStartLine != null && oldStartLine > 0) {
            FuzzyTextMatcher.MatchRange best = null;
            int bestDistance = Integer.MAX_VALUE;
            boolean tie = false;
            for (var match : matches) {
                int line = lineNumberAt(fullText, sliceOffset + match.start());
                int distance = Math.abs(line - oldStartLine);
                if (distance < bestDistance) {
                    bestDistance = distance;
                    best = match;
                    tie = false;
                } else if (distance == bestDistance) {
                    tie = true;
                }
            }
            if (best != null && !tie && bestDistance <= 25) {
                return best;
            }
        }
        throw new IOException("补丁块在文件中出现多处匹配，请补充更多上下文行：" + displayPath);
    }

    private static int lineNumberAt(String text, int offset) {
        int line = 1;
        for (int i = 0; i < offset && i < text.length(); i++) {
            if (text.charAt(i) == '\n') line++;
        }
        return line;
    }

    private static int offsetForLine(String text, int targetLine) {
        if (targetLine <= 1 || text.isEmpty()) return 0;
        int line = 1;
        for (int i = 0; i < text.length(); i++) {
            if (text.charAt(i) == '\n' && ++line == targetLine) {
                return i + 1;
            }
        }
        return text.length();
    }

    static LinkedHashSet<String> touchedKeys(List<PreparedOp> operations) throws IOException {
        var seen = new LinkedHashSet<String>();
        for (PreparedOp op : operations) {
            if (!seen.add(op.sourceRel())) {
                throw new IOException("补丁在同一批次中重复操作同一路径：" + op.sourceRel());
            }
            if (op.targetRel() != null && !op.targetRel().equals(op.sourceRel()) && !seen.add(op.targetRel())) {
                throw new IOException("补丁目标路径与其他变更冲突：" + op.targetRel());
            }
        }
        return seen;
    }
}
