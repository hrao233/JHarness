package local.jharness.agent;

import io.agentscope.core.message.ToolResultBlock;
import io.agentscope.harness.agent.tool.FuzzyTextMatcher;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.AtomicMoveNotSupportedException;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.nio.file.StandardOpenOption;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;

import static local.jharness.agent.ProjectPaths.MAX_READ_BYTES;
import static local.jharness.agent.ProjectPaths.readText;
import local.jharness.agent.ProjectTools.AdjustedReplacement;

final class ProjectFileEditor {
    private static final int MAX_CREATE_BYTES = 1024 * 1024;
    private static final String EDIT_FAILURE = "无法编辑此文件。请检查项目路径、UTF-8 编码和 8 MiB 大小限制。";
    private static final String CREATE_FAILURE = "无法创建文件。请确认路径位于项目内、文件名未被占用，且内容不超过 1 MiB。";
    private static final String DELETE_FAILURE = "无法删除此文件。请确认目标为项目内可见的 UTF-8 文本文件（不超过 8 MiB）。";
    private static final String MOVE_FAILURE = "无法移动或重命名此文件。请确认源文件存在、目标路径未被占用且位于项目内。";
    private static final String PATCH_FAILURE = "无法应用补丁。请核对文件路径、上下文行和大小限制。";

    private final ProjectPaths paths;
    private final ApprovedOperation approval;

    ProjectFileEditor(ProjectPaths paths, ApprovedOperation approval) {
        this.paths = paths;
        this.approval = approval;
    }

    ToolResultBlock edit(String path, String oldText, String newText) {
        return edit(path, oldText, newText, false, null);
    }

    ToolResultBlock edit(
            String path,
            String oldText,
            String newText,
            Boolean replaceAll) {
        return edit(path, oldText, newText, Boolean.TRUE.equals(replaceAll), null);
    }

    String editVersion(String path) {
        try {
            Path file = paths.resolve(path);
            return editVersion(file, readText(file));
        } catch (IOException | IllegalArgumentException e) {
            return "";
        }
    }

    String moveVersion(String sourcePath, String targetPath) {
        try {
            Path src = paths.resolve(sourcePath);
            Path dst = paths.validateCreatableFile(targetPath);
            if (Files.exists(dst, LinkOption.NOFOLLOW_LINKS)) {
                return "";
            }
            return editVersion(src, readText(src)) + "\n->\n" + paths.root.relativize(dst);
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
        return paths.root.relativize(file) + "\n" + ProjectCheckpointStore.hash(text);
    }

    ToolResultBlock edit(String path, String oldText, String newText, String expectedVersion) {
        return edit(path, oldText, newText, false, expectedVersion);
    }

    ToolResultBlock edit(String path, String oldText, String newText, boolean replaceAll, String expectedVersion) {
        if (oldText == null || oldText.isEmpty() || newText == null) {
            return ToolResultBlock.error("原文不能为空，且需要提供替换文本（删除可传空字符串）。");
        }
        try {
            Path file = paths.resolve(path);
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
            String relPath = paths.root.relativize(file).toString();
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
            if (!paths.resolve(path).equals(file)) {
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

    ToolResultBlock create(
            String path,
            String content) {
        if (content == null) {
            return ToolResultBlock.error("请提供新文件的内容。");
        }
        try {
            Path file = paths.validateCreatableFile(path);
            checkText(content, MAX_CREATE_BYTES);
            if (Files.exists(file, LinkOption.NOFOLLOW_LINKS)) {
                return ToolResultBlock.error("无法创建文件。此路径已存在。");
            }
            String relPath = paths.root.relativize(file).toString();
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
            Path verified = paths.validateCreatableFile(path);
            if (!verified.equals(expectedFile) || Files.exists(verified, LinkOption.NOFOLLOW_LINKS)) {
                return ToolResultBlock.error("目标路径已发生变化或已被占用，请重新确认后再创建。");
            }
            paths.ensureRealParentDirectories(verified.getParent());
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

    ToolResultBlock delete(
            String path) {
        return delete(path, null);
    }

    ToolResultBlock delete(String path, String expectedVersion) {
        try {
            Path file = paths.resolve(path);
            if (!Files.isRegularFile(file, LinkOption.NOFOLLOW_LINKS)) {
                return ToolResultBlock.error(DELETE_FAILURE);
            }
            String original = readText(file);
            if (expectedVersion != null && !expectedVersion.equals(editVersion(file, original))) {
                return ToolResultBlock.error("无法确认文件仍是审批时的版本。请重新读取后再删除。");
            }
            String relPath = paths.root.relativize(file).toString();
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
            if (!paths.resolve(path).equals(file) || !readText(file).equals(expectedOriginal)) {
                return ToolResultBlock.error("文件在审批后已发生变化，已取消删除。");
            }
            Files.delete(file);
            return ToolResultBlock.success("已删除 " + path);
        } catch (IOException | IllegalArgumentException e) {
            return ToolResultBlock.error(DELETE_FAILURE);
        }
    }

    ToolResultBlock move(
            String sourcePath,
            String targetPath) {
        return move(sourcePath, targetPath, null);
    }

    ToolResultBlock move(String sourcePath, String targetPath, String expectedVersion) {
        try {
            Path src = paths.resolve(sourcePath);
            if (!Files.isRegularFile(src, LinkOption.NOFOLLOW_LINKS)) {
                return ToolResultBlock.error(MOVE_FAILURE);
            }
            String original = readText(src);
            Path dst = paths.validateCreatableFile(targetPath);
            if (src.equals(dst)) {
                return ToolResultBlock.error("源路径与目标路径相同，无需移动。");
            }
            if (Files.exists(dst, LinkOption.NOFOLLOW_LINKS)) {
                return ToolResultBlock.error("目标路径已存在，移动操作不会覆盖现有文件。");
            }
            String version = editVersion(src, original) + "\n->\n" + paths.root.relativize(dst);
            if (expectedVersion != null && !expectedVersion.equals(version)) {
                return ToolResultBlock.error("无法确认源文件与目标路径仍处于审批时的状态，请重新检查后再移动。");
            }
            String srcRel = paths.root.relativize(src).toString();
            String dstRel = paths.root.relativize(dst).toString();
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
            Path verifiedDst = paths.validateCreatableFile(targetPath);
            if (!paths.resolve(sourcePath).equals(expectedSrc)
                    || !verifiedDst.equals(expectedDst)
                    || Files.exists(verifiedDst, LinkOption.NOFOLLOW_LINKS)
                    || !readText(expectedSrc).equals(expectedOriginal)) {
                return ToolResultBlock.error("源文件或目标路径在审批后已变化，移动已取消。");
            }
            paths.ensureRealParentDirectories(verifiedDst.getParent());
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

    ToolResultBlock applyPatch(
            String patch) {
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
                    Path dst = paths.validateCreatableFile(raw.sourcePath());
                    if (Files.exists(dst, LinkOption.NOFOLLOW_LINKS)) {
                        throw new IOException("补丁新增的目标文件已存在：" + raw.sourcePath());
                    }
                    String rel = paths.root.relativize(dst).toString();
                    String content = String.join("\n", raw.addLines());
                    checkText(content, MAX_CREATE_BYTES);
                    preparedOps.add(new ProjectPatch.PreparedOp(ProjectPatch.Kind.ADD, rel, rel, "", content));
                    targets.add(new ProjectCheckpointStore.Target(rel, true));
                    fingerprintLines.add("ADD:" + rel);
                    labels.add("+ " + rel);
                    afterPreview.add("=== 新增 " + rel + " ===\n" + content);
                }
                case DELETE -> {
                    Path src = paths.resolve(raw.sourcePath());
                    if (!Files.isRegularFile(src, LinkOption.NOFOLLOW_LINKS)) {
                        throw new IOException("补丁要删除的文件不存在：" + raw.sourcePath());
                    }
                    String rel = paths.root.relativize(src).toString();
                    String original = readText(src);
                    preparedOps.add(new ProjectPatch.PreparedOp(ProjectPatch.Kind.DELETE, rel, null, original, ""));
                    targets.add(new ProjectCheckpointStore.Target(rel, false));
                    fingerprintLines.add("DEL:" + editVersion(src, original));
                    labels.add("- " + rel);
                    beforePreview.add("=== 删除 " + rel + " ===\n" + original);
                }
                case UPDATE -> {
                    Path src = paths.resolve(raw.sourcePath());
                    if (!Files.isRegularFile(src, LinkOption.NOFOLLOW_LINKS)) {
                        throw new IOException("补丁要修改的文件不存在：" + raw.sourcePath());
                    }
                    String srcRel = paths.root.relativize(src).toString();
                    String original = readText(src);
                    String updated = ProjectPatch.applyHunks(original, raw.hunks(), srcRel);
                    checkText(updated, MAX_READ_BYTES);
                    String dstRel = srcRel;
                    if (raw.moveTargetPath() != null) {
                        Path dst = paths.validateCreatableFile(raw.moveTargetPath());
                        String candidateRel = paths.root.relativize(dst).toString();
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
                        Path dst = paths.validateCreatableFile(op.targetRel());
                        paths.ensureRealParentDirectories(dst.getParent());
                        Files.writeString(
                                dst,
                                op.afterText(),
                                StandardCharsets.UTF_8,
                                StandardOpenOption.CREATE_NEW,
                                StandardOpenOption.WRITE);
                        rollbacks.add(new RollbackStep(dst, false, ""));
                    }
                    case DELETE -> {
                        Path src = paths.resolve(op.sourceRel());
                        Files.delete(src);
                        rollbacks.add(new RollbackStep(src, true, op.beforeText()));
                    }
                    case UPDATE -> {
                        Path src = paths.resolve(op.sourceRel());
                        if (op.sourceRel().equals(op.targetRel())) {
                            atomicWriteExisting(src, op.beforeText(), op.afterText());
                            rollbacks.add(new RollbackStep(src, true, op.beforeText()));
                        } else {
                            Path dst = paths.validateCreatableFile(op.targetRel());
                            paths.ensureRealParentDirectories(dst.getParent());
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

    private static void checkText(String text, int maxBytes) throws IOException {
        if (text.indexOf(0) >= 0 || text.getBytes(StandardCharsets.UTF_8).length > maxBytes) {
            throw new IOException("Expected UTF-8 text within the file size limit");
        }
    }

    private static String toCrlf(String text) {
        return text.replace("\r\n", "\n").replace("\n", "\r\n");
    }
}
