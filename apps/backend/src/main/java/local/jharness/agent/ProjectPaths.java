package local.jharness.agent;

import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.attribute.BasicFileAttributes;
import java.util.Locale;
import java.util.Set;

final class ProjectPaths {
    static final int MAX_READ_BYTES = 8 * 1024 * 1024;
    private static final String EVICTED_RESULTS_PREFIX = "large_tool_results/";
    private static final String WORKSPACE_PLANS_PREFIX = "plans/";
    final Path root;
    private final Path workspace;

    ProjectPaths(Path root, Path workspace) throws IOException {
        this.root = root.toRealPath();
        this.workspace = workspace == null ? null : workspace.toRealPath();
        if (!Files.isDirectory(this.root)) {
            throw new IOException("请选择有效的项目文件夹。");
        }
    }
    Path resolveReadable(String path) throws IOException {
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

    static String readUtf8(Path file, long size) throws IOException {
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

    static String readText(Path file) throws IOException {
        return readUtf8(file, Files.size(file));
    }

    Path resolve(String path) throws IOException {
        Path real = projectPath(path).toRealPath();
        checkProjectPath(real);
        return real;
    }

    Path validateCreatableFile(String path) throws IOException {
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

    void ensureRealParentDirectories(Path parent) throws IOException {
        if (parent == null || parent.equals(root)) return;
        Files.createDirectories(parent);
        Path realParent = parent.toRealPath(LinkOption.NOFOLLOW_LINKS);
        if (!realParent.startsWith(root) || !realParent.equals(parent.toRealPath())) {
            throw new IOException("父目录校验未通过。");
        }
        checkProjectPath(realParent);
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

    void checkProjectPath(Path path) throws IOException {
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
