package local.jharness.agent;

import io.agentscope.core.message.ToolResultBlock;
import java.io.IOException;
import java.nio.file.FileSystems;
import java.nio.file.FileVisitOption;
import java.nio.file.FileVisitResult;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.PathMatcher;
import java.nio.file.SimpleFileVisitor;
import java.nio.file.attribute.BasicFileAttributes;
import java.util.ArrayList;
import java.util.Collections;
import java.util.EnumSet;
import java.util.List;
import java.util.Locale;
import java.util.regex.Pattern;
import java.util.regex.PatternSyntaxException;
import java.util.stream.Stream;

import static local.jharness.agent.ProjectPaths.MAX_READ_BYTES;
import static local.jharness.agent.ProjectPaths.readUtf8;
import static local.jharness.agent.ProjectPaths.visible;

final class ProjectFileReader {
    private static final int MAX_INLINE_READ_BYTES = 64 * 1024;
    private static final int PAGE_CHARS = 16_000;
    private static final int SEARCH_DEPTH = 32;
    private static final int SEARCH_FILES = 3000;
    private static final int SEARCH_MATCHES = 40;
    private static final int FILE_SEARCH_LIMIT = 200;
    private static final int MAX_REGEX_LENGTH = 500;
    private static final int MAX_REGEX_LINE_CHARS = 32_000;
    private static final long SEARCH_BYTES = 64L * 1024 * 1024;

    private final ProjectPaths paths;

    ProjectFileReader(ProjectPaths paths) {
        this.paths = paths;
    }

    ToolResultBlock list(String path) {
        try (Stream<Path> files = Files.list(paths.resolve(path))) {
            return ToolResultBlock.success(String.join("\n", files.filter(ProjectPaths::visible)
                    .limit(200).map(file -> file.getFileName() + (Files.isDirectory(file) ? "/" : ""))
                    .sorted().toList()));
        } catch (IOException | IllegalArgumentException e) {
            return ToolResultBlock.error("无法列出此目录。");
        }
    }

    ToolResultBlock read(
            String path,
            Integer start,
            Integer count) {
        if ((start != null && start < 1) || (count != null && (count < 1 || count > 400))) {
            return ToolResultBlock.error("start_line 须大于零，line_count 须在 1 至 400 之间。");
        }
        try {
            Path file = paths.resolveReadable(path);
            long size = Files.size(file);
            if (size > MAX_READ_BYTES) return ToolResultBlock.error("文件超过单文件读取上限 8 MiB。");
            String text = readUtf8(file, size);
            if (start == null && count == null && size <= MAX_INLINE_READ_BYTES) return ToolResultBlock.success(text);
            return page(text, start == null ? 1 : start, count == null ? 120 : count);
        } catch (IOException | IllegalArgumentException e) {
            return ToolResultBlock.error("无法读取此文件。请检查项目路径、访问权限和 UTF-8 文本格式。");
        }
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

    ToolResultBlock search(String query) {
        return search(query, null);
    }

    ToolResultBlock search(
            String query,
            String path) {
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
            Path base = paths.resolve(path == null || path.isBlank() ? "." : path);
            Files.walkFileTree(base, EnumSet.noneOf(FileVisitOption.class), SEARCH_DEPTH,
                    new SimpleFileVisitor<>() {
                        @Override
                        public FileVisitResult preVisitDirectory(Path directory, BasicFileAttributes attributes) {
                            if (directory.equals(paths.root)) return FileVisitResult.CONTINUE;
                            if (!visible(directory)) return FileVisitResult.SKIP_SUBTREE;
                            try {
                                paths.checkProjectPath(directory.toRealPath());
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
                                paths.checkProjectPath(file.toRealPath(LinkOption.NOFOLLOW_LINKS));
                            } catch (IOException e) {
                                return FileVisitResult.CONTINUE;
                            }
                            Path relPath = paths.root.relativize(file);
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

    static List<String> listVisibleFiles(Path projectRoot, int maxFiles) throws IOException {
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

    ToolResultBlock searchText(String query, String path) {
        return searchText(query, path, false, null);
    }

    ToolResultBlock searchText(
            String query,
            String path,
            Boolean regex,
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
            Path directory = paths.resolve(path == null || path.isBlank() ? "." : path);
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
            if (directory.equals(paths.root)) return FileVisitResult.CONTINUE;
            if (!visible(directory)) return FileVisitResult.SKIP_SUBTREE;
            try {
                paths.checkProjectPath(directory.toRealPath());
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
            Path relative = paths.root.relativize(file);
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
                String text = readUtf8(paths.resolve(relative.toString()), size);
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
}
