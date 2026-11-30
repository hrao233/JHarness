package local.jharness.agent;

import io.agentscope.core.message.ToolResultBlock;
import io.agentscope.core.tool.Tool;
import io.agentscope.core.tool.ToolParam;
import io.agentscope.harness.agent.tool.FuzzyTextMatcher;
import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.nio.file.AtomicMoveNotSupportedException;
import java.nio.file.FileSystems;
import java.nio.file.FileVisitOption;
import java.nio.file.FileVisitResult;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.PathMatcher;
import java.nio.file.SimpleFileVisitor;
import java.nio.file.StandardCopyOption;
import java.nio.file.StandardOpenOption;
import java.nio.file.attribute.BasicFileAttributes;
import java.util.ArrayList;
import java.util.Collections;
import java.util.EnumSet;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.regex.Pattern;
import java.util.regex.PatternSyntaxException;
import java.util.stream.Stream;

public final class ProjectTools {
    private static final int MAX_INLINE_READ_BYTES = 64 * 1024;
    private static final int MAX_CREATE_BYTES = 1024 * 1024;
    private static final int MAX_READ_BYTES = 8 * 1024 * 1024;
    private static final int PAGE_CHARS = 16_000;
    private static final int SEARCH_DEPTH = 32;
    private static final int SEARCH_FILES = 3000;
    private static final int SEARCH_MATCHES = 40;
    private static final int FILE_SEARCH_LIMIT = 200;
    private static final int MAX_REGEX_LENGTH = 500;
    private static final int MAX_REGEX_LINE_CHARS = 32_000;
    private static final long SEARCH_BYTES = 64L * 1024 * 1024;
    private static final String EVICTED_RESULTS_PREFIX = "large_tool_results/";
    private static final String WORKSPACE_PLANS_PREFIX = "plans/";
    private static final String EDIT_FAILURE = "无法编辑此文件。请检查项目路径、UTF-8 编码和 8 MiB 大小限制。";
    private static final String CREATE_FAILURE = "无法创建文件。请确认路径位于项目内、文件名未被占用，且内容不超过 1 MiB。";
    private static final String DELETE_FAILURE = "无法删除此文件。请确认目标为项目内可见的 UTF-8 文本文件（不超过 8 MiB）。";
    private static final String MOVE_FAILURE = "无法移动或重命名此文件。请确认源文件存在、目标路径未被占用且位于项目内。";
    private static final String PATCH_FAILURE = "无法应用补丁。请核对文件路径、上下文行和大小限制。";
    private final Path root;
    private final Path workspace;
    private final ApprovedOperation approval;

    record AdjustedReplacement(int start, int end, String replacement) {}

    ProjectTools(Path root, ApprovedOperation approval) throws IOException {
        this(root, null, approval);
    }

    ProjectTools(Path root, Path workspace, ApprovedOperation approval) throws IOException {
        this.root = root.toRealPath();
        this.workspace = workspace == null ? null : workspace.toRealPath();
        this.approval = approval;
        if (!Files.isDirectory(this.root)) {
            throw new IOException("请选择有效的项目文件夹。");
        }
    }

    @Tool(name = "list_files", readOnly = true, description = "List entries in a directory inside the selected project.")
    public ToolResultBlock list(@ToolParam(name = "path", description = "Project-relative directory; use . for the root") String path) {
        try (Stream<Path> files = Files.list(resolve(path))) {
            return ToolResultBlock.success(String.join("\n", files.filter(ProjectTools::visible)
                    .limit(200).map(file -> file.getFileName() + (Files.isDirectory(file) ? "/" : ""))
                    .sorted().toList()));
        } catch (IOException | IllegalArgumentException e) {
            return ToolResultBlock.error("无法列出此目录。");
        }
    }

    @Tool(name = "read_file", readOnly = true, description = "Read UTF-8 project text. Large files return numbered pages; continue at the indicated start_line.")
    public ToolResultBlock read(
            @ToolParam(name = "path", description = "Project-relative file path") String path,
            @ToolParam(name = "start_line", description = "First line, numbered from 1", required = false) Integer start,
            @ToolParam(name = "line_count", description = "Number of lines (1–400, default 120 in paged mode)", required = false) Integer count) {
        if ((start != null && start < 1) || (count != null && (count < 1 || count > 400))) {
            return ToolResultBlock.error("start_line 须大于零，line_count 须在 1 至 400 之间。");
        }
        try {
            Path file = resolveReadable(path);
            long size = Files.size(file);
            if (size > MAX_READ_BYTES) return ToolResultBlock.error("文件超过单文件读取上限 8 MiB。");
            String text = readUtf8(file, size);
            if (start == null && count == null && size <= MAX_INLINE_READ_BYTES) return ToolResultBlock.success(text);
            return page(text, start == null ? 1 : start, count == null ? 120 : count);
        } catch (IOException | IllegalArgumentException e) {
            return ToolResultBlock.error("无法读取此文件。请检查项目路径、访问权限和 UTF-8 文本格式。");
        }
    }

    private Path resolveReadable(String path) throws IOException {
        if (path == null || path.isBlank()) {
            throw new IOException("Empty path");
        }
        try {
            return resolve(path);
        } catch (IOException | IllegalArgumentException projectError) {
            Path evicted = resolveEvictedResult(path);
            if (evicted != null) {
                return evicted;
            }
            throw projectError;
        }
    }

    private Path resolveEvictedResult(String path) throws IOException {
        if (workspace == null) {
            return null;
        }
        String normalized = path.replace('\\', '/');
        while (normalized.startsWith("/")) {
            normalized = normalized.substring(1);
        }
        String allowedPrefix = normalized.startsWith(EVICTED_RESULTS_PREFIX)
                ? EVICTED_RESULTS_PREFIX
                : normalized.startsWith(WORKSPACE_PLANS_PREFIX) ? WORKSPACE_PLANS_PREFIX : null;
        if (allowedPrefix == null) {
            return null;
        }
        String subdirName = allowedPrefix.substring(0, allowedPrefix.length() - 1);
        String rest = normalized.substring(allowedPrefix.length());
        if (rest.isBlank() || rest.contains(":")) {
            return null;
        }
        Path sub = Path.of(rest);
        if (sub.isAbsolute() || sub.getRoot() != null) {
            return null;
        }
        for (Path part : sub) {
            String segment = part.toString();
            if (segment.isEmpty() || ".".equals(segment) || "..".equals(segment) || !visible(part)) {
                return null;
            }
        }
        Path allowedDir = workspace.resolve(subdirName);
        if (!Files.isDirectory(allowedDir, LinkOption.NOFOLLOW_LINKS)) {
            return null;
        }
        Path realAllowedRoot = allowedDir.toRealPath(LinkOption.NOFOLLOW_LINKS);
        if (!realAllowedRoot.startsWith(workspace)) {
            return null;
        }
        Path candidate = realAllowedRoot.resolve(sub).normalize();
        if (!candidate.startsWith(realAllowedRoot) || !Files.isRegularFile(candidate, LinkOption.NOFOLLOW_LINKS)) {
            return null;
        }
        Path realFile = candidate.toRealPath(LinkOption.NOFOLLOW_LINKS);
        return realFile.startsWith(realAllowedRoot) ? realFile : null;
    }

    private static String readUtf8(Path file, long size) throws IOException {
        if (!Files.isRegularFile(file, LinkOption.NOFOLLOW_LINKS) || size > MAX_READ_BYTES) {
            throw new IOException("Expected a regular text file within the read limit");
        }
        byte[] bytes;
        try (var input = Files.newInputStream(file, LinkOption.NOFOLLOW_LINKS)) {
            bytes = input.readNBytes((int) size + 1);
        }
        if (bytes.length != size) throw new IOException("File changed during read");
        for (byte value : bytes) {
            if (value == 0) throw new IOException("Binary file");
        }
        return StandardCharsets.UTF_8.newDecoder().decode(ByteBuffer.wrap(bytes)).toString();
    }

    private static Stream<String> lines(String text) {
        // Keep the Unicode line separators recognized by the original text search.
        return text.replace('\u000b', '\n').replace('\f', '\n').replace('\u0085', '\n')
                .replace('\u2028', '\n').replace('\u2029', '\n').lines();
    }

    private static ToolResultBlock page(String text, int start, int count) {
        var iterator = lines(text).skip(start - 1L).iterator();
        if (!iterator.hasNext()) return ToolResultBlock.success("[文件结束，第 " + start + " 行无内容]");
        StringBuilder output = new StringBuilder();
        int number = start;
        while (number - start < count && iterator.hasNext()) {
            String line = iterator.next();
            String prefix = number + " | ";
            int remaining = PAGE_CHARS - output.length() - prefix.length() - 1;
            if (!output.isEmpty() && line.length() > remaining) {
                return ToolResultBlock.success(output + "[下一段 start_line=" + number + "]");
            }
            output.append(prefix);
            if (line.length() > remaining) {
                int end = Character.isHighSurrogate(line.charAt(remaining - 1)) ? remaining - 1 : remaining;
                output.append(line, 0, end).append("… [本行过长，已截断]");
            } else {
                output.append(line);
            }
            output.append('\n');
            number++;
        }
        return ToolResultBlock.success(output + (iterator.hasNext() ? "[下一段 start_line=" + number + "]" : "[文件结束]"));
    }

    public ToolResultBlock edit(String path, String oldText, String newText) {
        return edit(path, oldText, newText, false, null);
    }

    @Tool(
            name = "edit_file",
            description = "Replace text in an existing UTF-8 project file up to 8 MiB (supports indentation/trailing-whitespace tolerance and optional replace_all). Read the target fragment first.",
            concurrencySafe = false)
    public ToolResultBlock edit(
            @ToolParam(name = "path", description = "Project-relative file path") String path,
            @ToolParam(name = "old_text", description = "Non-empty target text to replace (must be unique unless replace_all=true)") String oldText,
            @ToolParam(name = "new_text", description = "Replacement text, which may be empty") String newText,
            @ToolParam(name = "replace_all", description = "Replace all non-overlapping occurrences (default false)", required = false) Boolean replaceAll) {
        return edit(path, oldText, newText, Boolean.TRUE.equals(replaceAll), null);
    }

    String editVersion(String path) {
        try {
            Path file = resolve(path);
            return editVersion(file, readText(file));
        } catch (IOException | IllegalArgumentException e) {
            return "";
        }
    }

    String moveVersion(String sourcePath, String targetPath) {
        try {
            Path src = resolve(sourcePath);
            Path dst = validateCreatableFile(targetPath);
            if (Files.exists(dst, LinkOption.NOFOLLOW_LINKS)) {
                return "";
            }
            return editVersion(src, readText(src)) + "\n->\n" + root.relativize(dst);
        } catch (IOException | IllegalArgumentException e) {
            return "";
        }
    }

    String patchVersion(String patchText) {
        try {
            return preparePatch(patchText).versionFingerprint();
        } catch (IOException | IllegalArgumentException e) {
            return "";
        }
    }

    private String editVersion(Path file, String text) {
        return root.relativize(file) + "\n" + ProjectCheckpointStore.hash(text);
    }

    ToolResultBlock edit(String path, String oldText, String newText, String expectedVersion) {
        return edit(path, oldText, newText, false, expectedVersion);
    }

    ToolResultBlock edit(String path, String oldText, String newText, boolean replaceAll, String expectedVersion) {
        if (oldText == null || oldText.isEmpty() || newText == null) {
            return ToolResultBlock.error("原文不能为空，且需要提供替换文本（删除可传空字符串）。");
        }
        try {
            Path file = resolve(path);
            String original = readText(file);
            if (expectedVersion != null && !expectedVersion.equals(editVersion(file, original))) {
                return ToolResultBlock.error("无法确认文件仍是审批时的版本。请重新读取后再编辑。");
            }
            boolean crlf = original.contains("\r\n") && !original.replace("\r\n", "").contains("\n");
            String searchNeedle = crlf ? toCrlf(oldText) : oldText;
            String normalizedNew = crlf ? toCrlf(newText) : newText;

            FuzzyTextMatcher.SearchResult search = FuzzyTextMatcher.search(original, searchNeedle);
            if (search.isEmpty()) {
                return ToolResultBlock.error("原文必须在文件里存在（未找到匹配原文）。请重新读取目标片段并提供准确上下文。");
            }
            List<FuzzyTextMatcher.MatchRange> matches = search.matches();
            if (matches.size() > 1 && !replaceAll) {
                return ToolResultBlock.error(
                        "原文在文件里出现 " + matches.size() + " 次。请提供更多上下文使其唯一，或设置 replace_all=true。");
            }

            String edited;
            String approvalBefore;
            String approvalAfter;
            if (matches.size() == 1) {
                var match = matches.get(0);
                AdjustedReplacement adjusted = adjustFuzzyReplacement(
                        original, match.start(), match.end(), match.level(), searchNeedle, normalizedNew);
                approvalBefore = original.substring(adjusted.start(), adjusted.end());
                approvalAfter = adjusted.replacement();
                edited = original.substring(0, adjusted.start()) + adjusted.replacement() + original.substring(adjusted.end());
            } else {
                StringBuilder builder = new StringBuilder(original);
                var befores = new ArrayList<String>(matches.size());
                var afters = new ArrayList<String>(matches.size());
                for (int i = matches.size() - 1; i >= 0; i--) {
                    var match = matches.get(i);
                    AdjustedReplacement adjusted = adjustFuzzyReplacement(
                            original, match.start(), match.end(), match.level(), searchNeedle, normalizedNew);
                    befores.add(original.substring(adjusted.start(), adjusted.end()));
                    afters.add(adjusted.replacement());
                    builder.replace(adjusted.start(), adjusted.end(), adjusted.replacement());
                }
                Collections.reverse(befores);
                Collections.reverse(afters);
                edited = builder.toString();
                approvalBefore = String.join("\n---\n", befores);
                approvalAfter = String.join("\n---\n", afters);
            }

            checkText(edited, MAX_READ_BYTES);
            if (edited.equals(original)) {
                return ToolResultBlock.success("文件内容相同，无需修改。");
            }
            String relPath = root.relativize(file).toString();
            boolean fuzzy = search.level() != FuzzyTextMatcher.Level.EXACT;
            return approval.runBatch(
                    "edit_file",
                    relPath,
                    approvalBefore,
                    approvalAfter,
                    "此次编辑未获批准，文件未更改。",
                    List.of(new ProjectCheckpointStore.Target(relPath, true)),
                    () -> applyEdit(path, file, original, edited, matches.size(), fuzzy));
        } catch (IOException | IllegalArgumentException e) {
            return ToolResultBlock.error(EDIT_FAILURE);
        }
    }

    static AdjustedReplacement adjustFuzzyReplacement(
            String original,
            int start,
            int end,
            FuzzyTextMatcher.Level level,
            String needle,
            String replacement) {
        if (level != FuzzyTextMatcher.Level.WHITESPACE_COLLAPSED) {
            return new AdjustedReplacement(start, end, replacement);
        }
        int lineStart = start;
        while (lineStart > 0 && (original.charAt(lineStart - 1) == ' ' || original.charAt(lineStart - 1) == '\t')) {
            lineStart--;
        }
        boolean atLineBoundary = lineStart == 0 || original.charAt(lineStart - 1) == '\n';
        if (!atLineBoundary) {
            return new AdjustedReplacement(start, end, replacement);
        }
        String origIndent = original.substring(lineStart, start);
        String needleIndent = leadingIndent(needle);
        int origStep = detectSpaceStep(original.substring(lineStart, end), origIndent);
        int needleStep = detectSpaceStep(needle, needleIndent);
        if (origIndent.equals(needleIndent) && (origStep == 0 || needleStep == 0 || origStep == needleStep)) {
            return new AdjustedReplacement(lineStart, end, replacement);
        }
        String reindented = reindentBlock(replacement, needleIndent, origIndent, needleStep, origStep);
        return new AdjustedReplacement(lineStart, end, reindented);
    }

    private static String leadingIndent(String text) {
        int i = 0;
        while (i < text.length() && (text.charAt(i) == ' ' || text.charAt(i) == '\t')) {
            i++;
        }
        return text.substring(0, i);
    }

    private static int detectSpaceStep(String block, String baseIndent) {
        if (!isAllSpaces(baseIndent)) return 0;
        String[] rawLines = block.replace("\r\n", "\n").split("\n", -1);
        int minStep = Integer.MAX_VALUE;
        for (int i = 1; i < rawLines.length; i++) {
            String line = rawLines[i];
            if (line.isBlank() || !line.startsWith(baseIndent)) continue;
            String rest = line.substring(baseIndent.length());
            int spaces = 0;
            while (spaces < rest.length() && rest.charAt(spaces) == ' ') {
                spaces++;
            }
            if (spaces > 0 && (spaces == rest.length() || rest.charAt(spaces) != '\t')) {
                minStep = Math.min(minStep, spaces);
            }
        }
        return minStep == Integer.MAX_VALUE ? 0 : minStep;
    }

    private static boolean isAllSpaces(String indent) {
        for (int i = 0; i < indent.length(); i++) {
            if (indent.charAt(i) != ' ') return false;
        }
        return true;
    }

    private static String reindentBlock(
            String replacement, String fromIndent, String toIndent, int fromStep, int toStep) {
        if (replacement.isEmpty()) return replacement;
        boolean crlf = replacement.contains("\r\n") && !replacement.replace("\r\n", "").contains("\n");
        String newline = crlf ? "\r\n" : "\n";
        int scale = (fromStep > 0 && toStep > 0 && toStep != fromStep && toStep % fromStep == 0 && isAllSpaces(toIndent))
                ? (toStep / fromStep)
                : 1;
        String[] rawLines = replacement.replace("\r\n", "\n").split("\n", -1);
        var out = new ArrayList<String>(rawLines.length);
        for (String line : rawLines) {
            if (line.isBlank()) {
                out.add(line);
            } else if (line.startsWith(fromIndent)) {
                String rest = line.substring(fromIndent.length());
                if (scale > 1) {
                    int extra = 0;
                    while (extra < rest.length() && rest.charAt(extra) == ' ') extra++;
                    if (extra > 0 && (extra == rest.length() || rest.charAt(extra) != '\t')) {
                        rest = " ".repeat(extra * scale) + rest.substring(extra);
                    }
                }
                out.add(toIndent + rest);
            } else {
                out.add(line);
            }
        }
        return String.join(newline, out);
    }

    private ToolResultBlock applyEdit(
            String path, Path file, String original, String edited, int count, boolean fuzzy) {
        try {
            if (!resolve(path).equals(file)) {
                return ToolResultBlock.error("文件路径已发生变化，请重新读取后再编辑。");
            }
            atomicWriteExisting(file, original, edited);
            String note = (count > 1 ? "（共替换 " + count + " 处）" : "") + (fuzzy ? "（空白容错匹配）" : "");
            return ToolResultBlock.success("已编辑 " + path + note);
        } catch (IllegalStateException conflict) {
            return ToolResultBlock.error(conflict.getMessage());
        } catch (IOException | IllegalArgumentException e) {
            return ToolResultBlock.error(EDIT_FAILURE);
        }
    }

    private static void atomicWriteExisting(Path file, String expectedOriginal, String edited) throws IOException {
        Path temporary = Files.createTempFile(file.getParent(), ".jharness-", ".tmp");
        try {
            Files.writeString(temporary, edited, StandardCharsets.UTF_8);
            if (!readText(file).equals(expectedOriginal)) {
                throw new IllegalStateException("文件已被其他程序更改。请重新读取后再编辑。");
            }
            try {
                Files.move(temporary, file, StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING);
            } catch (AtomicMoveNotSupportedException error) {
                Files.move(temporary, file, StandardCopyOption.REPLACE_EXISTING);
            }
        } finally {
            Files.deleteIfExists(temporary);
        }
    }

    @Tool(
            name = "create_file",
            description = "Create a new UTF-8 project file up to 1 MiB (missing parent directories inside the project are created automatically). Existing files are never overwritten.",
            concurrencySafe = false)
    public ToolResultBlock create(
            @ToolParam(name = "path", description = "New project-relative file path") String path,
            @ToolParam(name = "content", description = "Complete text for the new file") String content) {
        if (content == null) {
            return ToolResultBlock.error("请提供新文件的内容。");
        }
        try {
            Path file = validateCreatableFile(path);
            checkText(content, MAX_CREATE_BYTES);
            if (Files.exists(file, LinkOption.NOFOLLOW_LINKS)) {
                return ToolResultBlock.error("无法创建文件。此路径已存在。");
            }
            String relPath = root.relativize(file).toString();
            return approval.runBatch(
                    "create_file",
                    relPath,
                    "",
                    content,
                    "此次创建未获批准。",
                    List.of(new ProjectCheckpointStore.Target(relPath, true)),
                    () -> applyCreate(path, file, content));
        } catch (IOException | IllegalArgumentException e) {
            return ToolResultBlock.error(CREATE_FAILURE);
        }
    }

    private ToolResultBlock applyCreate(String path, Path expectedFile, String content) {
        try {
            Path verified = validateCreatableFile(path);
            if (!verified.equals(expectedFile) || Files.exists(verified, LinkOption.NOFOLLOW_LINKS)) {
                return ToolResultBlock.error("目标路径已发生变化或已被占用，请重新确认后再创建。");
            }
            ensureRealParentDirectories(verified.getParent());
            Files.writeString(
                    verified,
                    content,
                    StandardCharsets.UTF_8,
                    StandardOpenOption.CREATE_NEW,
                    StandardOpenOption.WRITE);
            return ToolResultBlock.success("已创建 " + path);
        } catch (IOException | IllegalArgumentException e) {
            return ToolResultBlock.error(CREATE_FAILURE);
        }
    }

    @Tool(
            name = "delete_file",
            description = "Delete an existing UTF-8 text file inside the selected project (snapshot saved to checkpoint store for undo).",
            concurrencySafe = false)
    public ToolResultBlock delete(
            @ToolParam(name = "path", description = "Project-relative file path to delete") String path) {
        return delete(path, null);
    }

    ToolResultBlock delete(String path, String expectedVersion) {
        try {
            Path file = resolve(path);
            if (!Files.isRegularFile(file, LinkOption.NOFOLLOW_LINKS)) {
                return ToolResultBlock.error(DELETE_FAILURE);
            }
            String original = readText(file);
            if (expectedVersion != null && !expectedVersion.equals(editVersion(file, original))) {
                return ToolResultBlock.error("无法确认文件仍是审批时的版本。请重新读取后再删除。");
            }
            String relPath = root.relativize(file).toString();
            return approval.runBatch(
                    "delete_file",
                    relPath,
                    original,
                    "",
                    "此次删除未获批准，文件未更改。",
                    List.of(new ProjectCheckpointStore.Target(relPath, false)),
                    () -> applyDelete(path, file, original));
        } catch (IOException | IllegalArgumentException e) {
            return ToolResultBlock.error(DELETE_FAILURE);
        }
    }

    private ToolResultBlock applyDelete(String path, Path file, String expectedOriginal) {
        try {
            if (!resolve(path).equals(file) || !readText(file).equals(expectedOriginal)) {
                return ToolResultBlock.error("文件在审批后已发生变化，已取消删除。");
            }
            Files.delete(file);
            return ToolResultBlock.success("已删除 " + path);
        } catch (IOException | IllegalArgumentException e) {
            return ToolResultBlock.error(DELETE_FAILURE);
        }
    }

    @Tool(
            name = "move_file",
            description = "Move or rename an existing UTF-8 project file to a new project-relative path (creates missing parent directories; never overwrites an existing file).",
            concurrencySafe = false)
    public ToolResultBlock move(
            @ToolParam(name = "source_path", description = "Existing project-relative file path") String sourcePath,
            @ToolParam(name = "target_path", description = "New project-relative destination path") String targetPath) {
        return move(sourcePath, targetPath, null);
    }

    ToolResultBlock move(String sourcePath, String targetPath, String expectedVersion) {
        try {
            Path src = resolve(sourcePath);
            if (!Files.isRegularFile(src, LinkOption.NOFOLLOW_LINKS)) {
                return ToolResultBlock.error(MOVE_FAILURE);
            }
            String original = readText(src);
            Path dst = validateCreatableFile(targetPath);
            if (src.equals(dst)) {
                return ToolResultBlock.error("源路径与目标路径相同，无需移动。");
            }
            if (Files.exists(dst, LinkOption.NOFOLLOW_LINKS)) {
                return ToolResultBlock.error("目标路径已存在，移动操作不会覆盖现有文件。");
            }
            String version = editVersion(src, original) + "\n->\n" + root.relativize(dst);
            if (expectedVersion != null && !expectedVersion.equals(version)) {
                return ToolResultBlock.error("无法确认源文件与目标路径仍处于审批时的状态，请重新检查后再移动。");
            }
            String srcRel = root.relativize(src).toString();
            String dstRel = root.relativize(dst).toString();
            String display = srcRel + " -> " + dstRel;
            return approval.runBatch(
                    "move_file",
                    display,
                    original,
                    original,
                    "此次移动未获批准，文件未更改。",
                    List.of(
                            new ProjectCheckpointStore.Target(srcRel, false),
                            new ProjectCheckpointStore.Target(dstRel, true)),
                    () -> applyMove(sourcePath, targetPath, src, dst, original));
        } catch (IOException | IllegalArgumentException e) {
            return ToolResultBlock.error(MOVE_FAILURE);
        }
    }

    private ToolResultBlock applyMove(
            String sourcePath, String targetPath, Path expectedSrc, Path expectedDst, String expectedOriginal) {
        try {
            Path verifiedDst = validateCreatableFile(targetPath);
            if (!resolve(sourcePath).equals(expectedSrc)
                    || !verifiedDst.equals(expectedDst)
                    || Files.exists(verifiedDst, LinkOption.NOFOLLOW_LINKS)
                    || !readText(expectedSrc).equals(expectedOriginal)) {
                return ToolResultBlock.error("源文件或目标路径在审批后已变化，移动已取消。");
            }
            ensureRealParentDirectories(verifiedDst.getParent());
            Files.writeString(
                    verifiedDst,
                    expectedOriginal,
                    StandardCharsets.UTF_8,
                    StandardOpenOption.CREATE_NEW,
                    StandardOpenOption.WRITE);
            try {
                Files.delete(expectedSrc);
            } catch (IOException deleteError) {
                Files.deleteIfExists(verifiedDst);
                throw deleteError;
            }
            return ToolResultBlock.success("已将 " + sourcePath + " 移动至 " + targetPath);
        } catch (IOException | IllegalArgumentException e) {
            return ToolResultBlock.error(MOVE_FAILURE);
        }
    }

    @Tool(
            name = "apply_patch",
            description = "Apply a multi-hunk or multi-file patch inside the project. Supports '*** Begin Patch' ('*** Update File:' / '*** Add File:' / '*** Delete File:') or standard unified diff ('--- a/path' / '+++ b/path' / '@@ ... @@'). All files are preflighted and checkpointed together.",
            concurrencySafe = false)
    public ToolResultBlock applyPatch(
            @ToolParam(name = "patch", description = "Patch text in V4A (*** Begin Patch) or unified diff format") String patch) {
        return applyPatch(patch, null);
    }

    ToolResultBlock applyPatch(String patch, String expectedVersion) {
        ProjectPatch.PreparedPatch prepared;
        try {
            prepared = preparePatch(patch);
        } catch (IOException | IllegalArgumentException error) {
            String detail = error.getMessage();
            return ToolResultBlock.error(detail != null && !detail.isBlank() ? detail : PATCH_FAILURE);
        }
        if (expectedVersion != null && !expectedVersion.equals(prepared.versionFingerprint())) {
            return ToolResultBlock.error("补丁涉及的文件在审批期间已发生变化，请重新读取文件后再生成补丁。");
        }
        return approval.runBatch(
                "apply_patch",
                prepared.displayPath(),
                prepared.beforePreview(),
                prepared.afterPreview(),
                "此次补丁应用未获批准，文件未更改。",
                prepared.checkpointTargets(),
                () -> executePreparedPatch(patch, prepared));
    }

    private ProjectPatch.PreparedPatch preparePatch(String patchText) throws IOException {
        List<ProjectPatch.RawFileOp> rawOps = ProjectPatch.parse(patchText);
        var preparedOps = new ArrayList<ProjectPatch.PreparedOp>(rawOps.size());
        var targets = new ArrayList<ProjectCheckpointStore.Target>();
        var fingerprintLines = new ArrayList<String>();
        var beforePreview = new ArrayList<String>();
        var afterPreview = new ArrayList<String>();
        var labels = new ArrayList<String>();

        for (ProjectPatch.RawFileOp raw : rawOps) {
            switch (raw.kind()) {
                case ADD -> {
                    Path dst = validateCreatableFile(raw.sourcePath());
                    if (Files.exists(dst, LinkOption.NOFOLLOW_LINKS)) {
                        throw new IOException("补丁新增的目标文件已存在：" + raw.sourcePath());
                    }
                    String rel = root.relativize(dst).toString();
                    String content = String.join("\n", raw.addLines());
                    checkText(content, MAX_CREATE_BYTES);
                    preparedOps.add(new ProjectPatch.PreparedOp(ProjectPatch.Kind.ADD, rel, rel, "", content));
                    targets.add(new ProjectCheckpointStore.Target(rel, true));
                    fingerprintLines.add("ADD:" + rel);
                    labels.add("+ " + rel);
                    afterPreview.add("=== 新增 " + rel + " ===\n" + content);
                }
                case DELETE -> {
                    Path src = resolve(raw.sourcePath());
                    if (!Files.isRegularFile(src, LinkOption.NOFOLLOW_LINKS)) {
                        throw new IOException("补丁要删除的文件不存在：" + raw.sourcePath());
                    }
                    String rel = root.relativize(src).toString();
                    String original = readText(src);
                    preparedOps.add(new ProjectPatch.PreparedOp(ProjectPatch.Kind.DELETE, rel, null, original, ""));
                    targets.add(new ProjectCheckpointStore.Target(rel, false));
                    fingerprintLines.add("DEL:" + editVersion(src, original));
                    labels.add("- " + rel);
                    beforePreview.add("=== 删除 " + rel + " ===\n" + original);
                }
                case UPDATE -> {
                    Path src = resolve(raw.sourcePath());
                    if (!Files.isRegularFile(src, LinkOption.NOFOLLOW_LINKS)) {
                        throw new IOException("补丁要修改的文件不存在：" + raw.sourcePath());
                    }
                    String srcRel = root.relativize(src).toString();
                    String original = readText(src);
                    String updated = ProjectPatch.applyHunks(original, raw.hunks(), srcRel);
                    checkText(updated, MAX_READ_BYTES);
                    String dstRel = srcRel;
                    if (raw.moveTargetPath() != null) {
                        Path dst = validateCreatableFile(raw.moveTargetPath());
                        String candidateRel = root.relativize(dst).toString();
                        if (!candidateRel.equals(srcRel)) {
                            if (Files.exists(dst, LinkOption.NOFOLLOW_LINKS)) {
                                throw new IOException("补丁移动的目标路径已存在：" + raw.moveTargetPath());
                            }
                            dstRel = candidateRel;
                        }
                    }
                    preparedOps.add(new ProjectPatch.PreparedOp(ProjectPatch.Kind.UPDATE, srcRel, dstRel, original, updated));
                    if (dstRel.equals(srcRel)) {
                        targets.add(new ProjectCheckpointStore.Target(srcRel, true));
                        fingerprintLines.add("UPD:" + editVersion(src, original));
                        labels.add("~ " + srcRel);
                        beforePreview.add("=== 修改前 " + srcRel + " ===\n" + original);
                        afterPreview.add("=== 修改后 " + srcRel + " ===\n" + updated);
                    } else {
                        targets.add(new ProjectCheckpointStore.Target(srcRel, false));
                        targets.add(new ProjectCheckpointStore.Target(dstRel, true));
                        fingerprintLines.add("MOV:" + editVersion(src, original) + "->" + dstRel);
                        labels.add(srcRel + " -> " + dstRel);
                        beforePreview.add("=== 移动前 " + srcRel + " ===\n" + original);
                        afterPreview.add("=== 移动后 " + dstRel + " ===\n" + updated);
                    }
                }
            }
        }

        ProjectPatch.touchedKeys(preparedOps);
        String displayPath = labels.size() == 1
                ? labels.get(0)
                : labels.get(0) + " 等 " + labels.size() + " 项文件";
        return new ProjectPatch.PreparedPatch(
                List.copyOf(preparedOps),
                List.copyOf(targets),
                displayPath,
                truncatePreview(String.join("\n\n", beforePreview)),
                truncatePreview(patchText),
                String.join("\n", fingerprintLines));
    }

    private static String truncatePreview(String preview) {
        if (preview == null || preview.length() <= 16_000) return preview == null ? "" : preview;
        return preview.substring(0, 16_000) + "\n… [预览已截断]";
    }

    private ToolResultBlock executePreparedPatch(String rawPatch, ProjectPatch.PreparedPatch expected) {
        record RollbackStep(Path path, boolean existedBefore, String previousContent) {}
        var rollbacks = new ArrayList<RollbackStep>();
        try {
            ProjectPatch.PreparedPatch fresh = preparePatch(rawPatch);
            if (!fresh.versionFingerprint().equals(expected.versionFingerprint())) {
                return ToolResultBlock.error("文件在审批后已发生变化，补丁未应用。");
            }
            for (ProjectPatch.PreparedOp op : expected.operations()) {
                switch (op.kind()) {
                    case ADD -> {
                        Path dst = validateCreatableFile(op.targetRel());
                        ensureRealParentDirectories(dst.getParent());
                        Files.writeString(
                                dst,
                                op.afterText(),
                                StandardCharsets.UTF_8,
                                StandardOpenOption.CREATE_NEW,
                                StandardOpenOption.WRITE);
                        rollbacks.add(new RollbackStep(dst, false, ""));
                    }
                    case DELETE -> {
                        Path src = resolve(op.sourceRel());
                        Files.delete(src);
                        rollbacks.add(new RollbackStep(src, true, op.beforeText()));
                    }
                    case UPDATE -> {
                        Path src = resolve(op.sourceRel());
                        if (op.sourceRel().equals(op.targetRel())) {
                            atomicWriteExisting(src, op.beforeText(), op.afterText());
                            rollbacks.add(new RollbackStep(src, true, op.beforeText()));
                        } else {
                            Path dst = validateCreatableFile(op.targetRel());
                            ensureRealParentDirectories(dst.getParent());
                            Files.writeString(
                                    dst,
                                    op.afterText(),
                                    StandardCharsets.UTF_8,
                                    StandardOpenOption.CREATE_NEW,
                                    StandardOpenOption.WRITE);
                            rollbacks.add(new RollbackStep(dst, false, ""));
                            Files.delete(src);
                            rollbacks.add(new RollbackStep(src, true, op.beforeText()));
                        }
                    }
                }
            }
            return ToolResultBlock.success("已应用补丁（共变更 " + expected.operations().size() + " 项文件）。");
        } catch (Exception error) {
            for (int i = rollbacks.size() - 1; i >= 0; i--) {
                RollbackStep step = rollbacks.get(i);
                try {
                    if (!step.existedBefore()) {
                        Files.deleteIfExists(step.path());
                    } else {
                        Files.createDirectories(step.path().getParent());
                        Files.writeString(step.path(), step.previousContent(), StandardCharsets.UTF_8);
                    }
                } catch (IOException ignored) {
                    // Best-effort rollback before checkpoint error state is recorded.
                }
            }
            return ToolResultBlock.error(PATCH_FAILURE);
        }
    }

    static String readText(Path file) throws IOException {
        return readUtf8(file, Files.size(file));
    }

    private static void checkText(String text, int maxBytes) throws IOException {
        if (text.indexOf(0) >= 0 || text.getBytes(StandardCharsets.UTF_8).length > maxBytes) {
            throw new IOException("Expected UTF-8 text within the file size limit");
        }
    }

    private static String toCrlf(String text) {
        return text.replace("\r\n", "\n").replace("\n", "\r\n");
    }

    public ToolResultBlock search(String query) {
        return search(query, null);
    }

    @Tool(
            name = "search_files",
            readOnly = true,
            description = "Find project files by filename substring or glob pattern (e.g. **/*.java, src/**/*.jsx, *Test.java).")
    public ToolResultBlock search(
            @ToolParam(name = "query", description = "Case-insensitive filename substring or glob pattern (e.g. **/*.java)") String query,
            @ToolParam(name = "path", description = "Optional project-relative directory to search within", required = false) String path) {
        if (query == null || query.isBlank()) {
            return ToolResultBlock.error("请输入文件名关键字或通配符模式。");
        }
        String trimmed = query.strip();
        boolean isGlob = isGlobPattern(trimmed);
        List<PathMatcher> globMatchers;
        try {
            globMatchers = isGlob ? compileGlobMatchers(trimmed) : List.of();
        } catch (IllegalArgumentException badGlob) {
            return ToolResultBlock.error("文件通配符语法无效：" + trimmed);
        }
        String lowerNeedle = trimmed.replace('\\', '/').toLowerCase(Locale.ROOT);
        var matches = new ArrayList<String>();
        try {
            Path base = resolve(path == null || path.isBlank() ? "." : path);
            Files.walkFileTree(base, EnumSet.noneOf(FileVisitOption.class), SEARCH_DEPTH,
                    new SimpleFileVisitor<>() {
                        @Override
                        public FileVisitResult preVisitDirectory(Path directory, BasicFileAttributes attributes) {
                            if (directory.equals(root)) return FileVisitResult.CONTINUE;
                            if (!visible(directory)) return FileVisitResult.SKIP_SUBTREE;
                            try {
                                checkProjectPath(directory.toRealPath());
                                return FileVisitResult.CONTINUE;
                            } catch (IOException e) {
                                return FileVisitResult.SKIP_SUBTREE;
                            }
                        }

                        @Override
                        public FileVisitResult visitFile(Path file, BasicFileAttributes attributes) {
                            if (!attributes.isRegularFile() || !visible(file)) {
                                return FileVisitResult.CONTINUE;
                            }
                            try {
                                checkProjectPath(file.toRealPath(LinkOption.NOFOLLOW_LINKS));
                            } catch (IOException e) {
                                return FileVisitResult.CONTINUE;
                            }
                            Path relPath = root.relativize(file);
                            String relNormalized = relPath.toString().replace('\\', '/');
                            boolean matched;
                            if (isGlob) {
                                matched = matchesAnyGlob(globMatchers, relNormalized, file.getFileName().toString());
                            } else if (lowerNeedle.contains("/")) {
                                matched = relNormalized.toLowerCase(Locale.ROOT).contains(lowerNeedle);
                            } else {
                                matched = file.getFileName().toString().toLowerCase(Locale.ROOT).contains(lowerNeedle);
                            }
                            if (matched) {
                                matches.add(relPath.toString());
                            }
                            return matches.size() >= FILE_SEARCH_LIMIT
                                    ? FileVisitResult.TERMINATE
                                    : FileVisitResult.CONTINUE;
                        }
                    });
            if (matches.isEmpty()) return ToolResultBlock.success("未找到匹配文件。");
            String body = String.join("\n", matches);
            return ToolResultBlock.success(matches.size() >= FILE_SEARCH_LIMIT
                    ? body + "\n[最多显示 " + FILE_SEARCH_LIMIT + " 个匹配文件，请缩小路径或模式]"
                    : body);
        } catch (IOException | IllegalArgumentException e) {
            return ToolResultBlock.error("无法搜索此项目。");
        }
    }

    public static List<String> listVisibleFiles(Path projectRoot, int maxFiles) throws IOException {
        Path realRoot = projectRoot.toRealPath();
        int cap = Math.max(1, Math.min(maxFiles, 5000));
        var files = new ArrayList<String>();
        Files.walkFileTree(realRoot, EnumSet.noneOf(FileVisitOption.class), SEARCH_DEPTH,
                new SimpleFileVisitor<>() {
                    @Override
                    public FileVisitResult preVisitDirectory(Path dir, BasicFileAttributes attrs) {
                        if (dir.equals(realRoot)) return FileVisitResult.CONTINUE;
                        if (!visible(dir)) return FileVisitResult.SKIP_SUBTREE;
                        try {
                            Path realDir = dir.toRealPath();
                            if (!realDir.startsWith(realRoot) || !realDir.equals(dir.toRealPath(LinkOption.NOFOLLOW_LINKS))) {
                                return FileVisitResult.SKIP_SUBTREE;
                            }
                            return FileVisitResult.CONTINUE;
                        } catch (IOException e) {
                            return FileVisitResult.SKIP_SUBTREE;
                        }
                    }

                    @Override
                    public FileVisitResult visitFile(Path file, BasicFileAttributes attrs) {
                        if (!attrs.isRegularFile() || !visible(file)) return FileVisitResult.CONTINUE;
                        try {
                            Path realFile = file.toRealPath(LinkOption.NOFOLLOW_LINKS);
                            if (realFile.startsWith(realRoot) && realFile.equals(file)) {
                                files.add(realRoot.relativize(file).toString().replace('\\', '/'));
                            }
                        } catch (IOException ignored) {
                            // Ignore unreadable or symlinked entries.
                        }
                        return files.size() >= cap ? FileVisitResult.TERMINATE : FileVisitResult.CONTINUE;
                    }
                });
        Collections.sort(files);
        return List.copyOf(files);
    }

    private static boolean isGlobPattern(String query) {
        return query.indexOf('*') >= 0
                || query.indexOf('?') >= 0
                || query.indexOf('[') >= 0
                || query.indexOf('{') >= 0;
    }

    private static List<PathMatcher> compileGlobMatchers(String rawGlob) {
        String normalized = rawGlob.strip().replace('\\', '/');
        while (normalized.startsWith("./")) {
            normalized = normalized.substring(2);
        }
        while (normalized.startsWith("/")) {
            normalized = normalized.substring(1);
        }
        String lower = normalized.toLowerCase(Locale.ROOT);
        var matchers = new ArrayList<PathMatcher>(3);
        var fs = FileSystems.getDefault();
        matchers.add(fs.getPathMatcher("glob:" + lower));
        if (lower.startsWith("**/")) {
            matchers.add(fs.getPathMatcher("glob:" + lower.substring(3)));
        } else if (!lower.contains("/")) {
            matchers.add(fs.getPathMatcher("glob:**/" + lower));
        }
        return List.copyOf(matchers);
    }

    private static boolean matchesAnyGlob(List<PathMatcher> matchers, String relativeNormalized, String fileName) {
        Path relCandidate = Path.of(relativeNormalized.toLowerCase(Locale.ROOT));
        Path nameCandidate = Path.of(fileName.toLowerCase(Locale.ROOT));
        for (PathMatcher matcher : matchers) {
            if (matcher.matches(relCandidate) || matcher.matches(nameCandidate)) {
                return true;
            }
        }
        return false;
    }

    private Path resolve(String path) throws IOException {
        Path real = projectPath(path).toRealPath();
        checkProjectPath(real);
        return real;
    }

    private Path validateCreatableFile(String path) throws IOException {
        Path candidate = projectPath(path);
        if (candidate.equals(root)) {
            throw new IOException("请提供文件路径。");
        }
        Path current = root;
        for (Path part : root.relativize(candidate.getParent() == null ? root : candidate.getParent())) {
            String segment = part.toString();
            if (segment.isEmpty() || ".".equals(segment)) continue;
            if (segment.endsWith(" ") || !visible(part)) {
                throw new IOException("此项目路径已被排除。");
            }
            current = current.resolve(segment);
            if (Files.exists(current, LinkOption.NOFOLLOW_LINKS)) {
                var attrs = Files.readAttributes(current, BasicFileAttributes.class, LinkOption.NOFOLLOW_LINKS);
                Path real = current.toRealPath();
                if (!attrs.isDirectory()
                        || !real.startsWith(root)
                        || !real.equals(current.toRealPath(LinkOption.NOFOLLOW_LINKS))
                        || !real.equals(current)) {
                    throw new IOException("父路径不是有效的普通项目目录。");
                }
            }
        }
        String fileName = candidate.getFileName().toString();
        if (fileName.endsWith(" ") || !visible(candidate.getFileName())) {
            throw new IOException("此项目路径已被排除。");
        }
        return current.resolve(fileName);
    }

    private void ensureRealParentDirectories(Path parent) throws IOException {
        if (parent == null || parent.equals(root)) return;
        Files.createDirectories(parent);
        Path realParent = parent.toRealPath(LinkOption.NOFOLLOW_LINKS);
        if (!realParent.startsWith(root) || !realParent.equals(parent.toRealPath())) {
            throw new IOException("父目录校验未通过。");
        }
        checkProjectPath(realParent);
    }

    public ToolResultBlock searchText(String query, String path) {
        return searchText(query, path, false, null);
    }

    @Tool(
            name = "search_text",
            readOnly = true,
            description = "Find literal text or regular expressions in UTF-8 project files, with optional file glob filter. Returns paths, line numbers and coverage.")
    public ToolResultBlock searchText(
            @ToolParam(name = "query", description = "Case-insensitive literal text or regular expression") String query,
            @ToolParam(name = "path", description = "Project-relative directory or file; omit for root", required = false)
            String path,
            @ToolParam(name = "regex", description = "Treat query as a regular expression instead of literal text (default false)", required = false)
            Boolean regex,
            @ToolParam(name = "glob", description = "Optional file glob filter (e.g. *.java or src/**/*.jsx)", required = false)
            String glob) {
        if (query == null || query.isBlank()) return ToolResultBlock.error("请输入要查找的文字或正则表达式。");
        boolean useRegex = Boolean.TRUE.equals(regex);
        if (useRegex && query.length() > MAX_REGEX_LENGTH) {
            return ToolResultBlock.error("正则表达式长度不能超过 " + MAX_REGEX_LENGTH + " 个字符。");
        }
        Pattern compiled;
        try {
            int flags = Pattern.CASE_INSENSITIVE | Pattern.UNICODE_CASE | (useRegex ? 0 : Pattern.LITERAL);
            compiled = Pattern.compile(query, flags);
        } catch (PatternSyntaxException syntaxError) {
            return ToolResultBlock.error("正则表达式语法无效：" + syntaxError.getDescription());
        }
        List<PathMatcher> globMatchers;
        try {
            globMatchers = glob != null && !glob.isBlank() ? compileGlobMatchers(glob) : List.of();
        } catch (IllegalArgumentException badGlob) {
            return ToolResultBlock.error("文件通配符语法无效：" + glob);
        }
        try {
            Path directory = resolve(path == null || path.isBlank() ? "." : path);
            var search = new TextSearch(compiled, useRegex, globMatchers);
            Files.walkFileTree(directory, EnumSet.noneOf(FileVisitOption.class), SEARCH_DEPTH, search);
            return ToolResultBlock.success(search.result());
        } catch (IOException | IllegalArgumentException error) {
            return ToolResultBlock.error("无法搜索此项目路径。");
        }
    }

    private final class TextSearch extends SimpleFileVisitor<Path> {
        private final Pattern needle;
        private final boolean regexMode;
        private final List<PathMatcher> globMatchers;
        private final List<String> matches = new ArrayList<>();
        private int candidates;
        private int scanned;
        private int skipped;
        private int oversized;
        private int depthLimited;
        private long bytes;
        private String stopped = "";

        TextSearch(Pattern needle, boolean regexMode, List<PathMatcher> globMatchers) {
            this.needle = needle;
            this.regexMode = regexMode;
            this.globMatchers = globMatchers;
        }

        @Override
        public FileVisitResult preVisitDirectory(Path directory, BasicFileAttributes attributes) {
            if (directory.equals(root)) return FileVisitResult.CONTINUE;
            if (!visible(directory)) return FileVisitResult.SKIP_SUBTREE;
            try {
                checkProjectPath(directory.toRealPath());
                return FileVisitResult.CONTINUE;
            } catch (IOException e) {
                skipped++;
                return FileVisitResult.SKIP_SUBTREE;
            }
        }

        @Override
        public FileVisitResult visitFile(Path file, BasicFileAttributes attributes) {
            if (!visible(file)) return FileVisitResult.CONTINUE;
            if (attributes.isDirectory()) depthLimited++;
            if (!attributes.isRegularFile()) return FileVisitResult.CONTINUE;
            Path relative = root.relativize(file);
            if (!globMatchers.isEmpty()
                    && !matchesAnyGlob(globMatchers, relative.toString().replace('\\', '/'), file.getFileName().toString())) {
                return FileVisitResult.CONTINUE;
            }
            if (candidates >= SEARCH_FILES) return stop("候选文件上限 " + SEARCH_FILES);
            candidates++;
            long size = attributes.size();
            if (size > MAX_READ_BYTES) {
                oversized++;
                return FileVisitResult.CONTINUE;
            }
            if (bytes + size > SEARCH_BYTES) return stop("总读取上限 64 MiB");
            bytes += size;
            try {
                String text = readUtf8(resolve(relative.toString()), size);
                scanned++;
                var iterator = lines(text).iterator();
                for (int number = 1; iterator.hasNext(); number++) {
                    String line = iterator.next();
                    String targetLine = regexMode && line.length() > MAX_REGEX_LINE_CHARS
                            ? line.substring(0, MAX_REGEX_LINE_CHARS)
                            : line;
                    var match = needle.matcher(regexMode ? new BoundedCharSequence(targetLine, 250_000) : targetLine);
                    boolean found;
                    try {
                        found = match.find();
                    } catch (RegexBudgetExceededException budgetExceeded) {
                        continue;
                    }
                    if (!found) continue;
                    int start = Math.max(0, match.start() - 40);
                    String excerpt = targetLine.substring(start, Math.min(targetLine.length(), start + 180)).strip();
                    matches.add(relative + ":" + number + " " + excerpt);
                    if (matches.size() == SEARCH_MATCHES) return stop("最多显示 " + SEARCH_MATCHES + " 条");
                }
            } catch (IOException e) {
                skipped++;
            }
            return FileVisitResult.CONTINUE;
        }

        @Override
        public FileVisitResult visitFileFailed(Path file, IOException error) {
            skipped++;
            return FileVisitResult.CONTINUE;
        }

        @Override
        public FileVisitResult postVisitDirectory(Path directory, IOException error) {
            if (error != null) skipped++;
            return FileVisitResult.CONTINUE;
        }

        private FileVisitResult stop(String reason) {
            stopped = "；触及" + reason;
            return FileVisitResult.TERMINATE;
        }

        String result() {
            String hits = matches.isEmpty() ? "已扫描范围内未找到匹配。" : String.join("\n", matches);
            return hits + "\n[已扫描 " + scanned + " 个文本文件；跳过 " + (skipped + oversized)
                    + " 项（超出 8 MiB " + oversized + " 个，非文本或无法访问 " + skipped + " 项）；按项目排除规则过滤"
                    + (depthLimited == 0 ? "" : "；" + depthLimited + " 个目录触及深度上限 " + SEARCH_DEPTH)
                    + stopped + "]";
        }
    }

    private static final class RegexBudgetExceededException extends RuntimeException {
        RegexBudgetExceededException() {
            super(null, null, true, false);
        }
    }

    private static final class BoundedCharSequence implements CharSequence {
        private final String delegate;
        private int remainingReads;

        BoundedCharSequence(String delegate, int maxReads) {
            this.delegate = delegate;
            this.remainingReads = maxReads;
        }

        @Override
        public int length() {
            return delegate.length();
        }

        @Override
        public char charAt(int index) {
            if (--remainingReads <= 0) {
                throw new RegexBudgetExceededException();
            }
            return delegate.charAt(index);
        }

        @Override
        public CharSequence subSequence(int start, int end) {
            return new BoundedCharSequence(delegate.substring(start, end), remainingReads);
        }

        @Override
        public String toString() {
            return delegate;
        }
    }

    /** Resolve each visible component without accepting symlinks, junctions or DOS aliases. */
    public static Path resolveVisiblePath(Path project, String path) throws IOException {
        Path root = project.toRealPath();
        if (path == null || path.isBlank() || path.startsWith("/") || path.startsWith("\\") || path.contains(":")) {
            throw new IOException("请提供项目内的相对路径。");
        }
        Path current = root;
        for (String segment : path.replace('\\', '/').split("/")) {
            if (segment.isEmpty() || segment.equals(".")) continue;
            if (segment.endsWith(" ") || !visible(Path.of(segment))) throw new IOException("此项目路径已被排除。");
            current = current.resolve(segment);
            var attrs = Files.readAttributes(current, BasicFileAttributes.class, LinkOption.NOFOLLOW_LINKS);
            Path real = current.toRealPath();
            if ((!attrs.isRegularFile() && !attrs.isDirectory()) || !real.startsWith(root)
                    || !real.equals(current.toRealPath(LinkOption.NOFOLLOW_LINKS)) || !real.equals(current)) {
                throw new IOException("项目路径包含链接或特殊文件。");
            }
        }
        return current;
    }

    private Path projectPath(String path) throws IOException {
        Path relative = Path.of(path);
        if (relative.isAbsolute() || relative.getRoot() != null) {
            throw new IOException("Expected a project-relative path");
        }
        Path candidate = root.resolve(relative).normalize();
        checkProjectPath(candidate);
        return candidate;
    }

    private void checkProjectPath(Path path) throws IOException {
        if (!path.startsWith(root)) {
            throw new IOException("Path outside project");
        }
        for (Path component : root.relativize(path)) {
            if (!component.toString().isEmpty() && !visible(component)) {
                throw new IOException("Excluded path");
            }
        }
    }

    private static final Set<String> WINDOWS_RESERVED_STEMS = Set.of(
            "con", "prn", "aux", "nul", "conin$", "conout$", "clock$",
            "com1", "com2", "com3", "com4", "com5", "com6", "com7", "com8", "com9",
            "com\u00b9", "com\u00b2", "com\u00b3",
            "lpt1", "lpt2", "lpt3", "lpt4", "lpt5", "lpt6", "lpt7", "lpt8", "lpt9",
            "lpt\u00b9", "lpt\u00b2", "lpt\u00b3");

    private static final Set<String> ALLOWED_HIDDEN_NAMES = Set.of(
            ".github",
            ".agents",
            ".codex-plugin",
            ".gitignore",
            ".gitattributes",
            ".gitmodules",
            ".editorconfig",
            ".prettierrc",
            ".prettierrc.json",
            ".prettierrc.yml",
            ".prettierrc.yaml",
            ".eslintrc",
            ".eslintrc.json",
            ".eslintrc.cjs",
            ".eslintrc.js",
            ".nvmrc",
            ".node-version",
            ".java-version",
            ".python-version",
            ".tool-versions",
            ".dockerignore",
            ".npmignore");

    static boolean visible(Path path) {
        String name = path.getFileName().toString().toLowerCase(Locale.ROOT);
        int dot = name.indexOf('.');
        String stem = dot >= 0 ? name.substring(0, dot) : name;
        boolean allowedHidden = ALLOWED_HIDDEN_NAMES.contains(name);
        return (!name.startsWith(".") || allowedHidden) && !name.endsWith(".") && !name.endsWith(" ")
                && !name.contains(":") && (allowedHidden || !WINDOWS_RESERVED_STEMS.contains(stem))
                && !name.equals("node_modules") && !name.equals("target")
                && !name.equals("build") && !name.equals("dist")
                && !name.endsWith(".pem") && !name.endsWith(".key")
                && !name.endsWith(".pfx") && !name.endsWith(".p12");
    }
}
