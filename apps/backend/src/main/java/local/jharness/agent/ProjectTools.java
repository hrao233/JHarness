package local.jharness.agent;

import io.agentscope.core.message.ToolResultBlock;
import io.agentscope.core.tool.Tool;
import io.agentscope.core.tool.ToolParam;
import io.agentscope.harness.agent.tool.FuzzyTextMatcher;
import java.io.IOException;
import java.nio.file.Path;
import java.util.List;

public final class ProjectTools {
    private final ProjectFileReader reader;
    private final ProjectFileEditor editor;

    record AdjustedReplacement(int start, int end, String replacement) {}

    ProjectTools(Path root, ApprovedOperation approval) throws IOException {
        this(root, null, approval);
    }

    ProjectTools(Path root, Path workspace, ApprovedOperation approval) throws IOException {
        var paths = new ProjectPaths(root, workspace);
        reader = new ProjectFileReader(paths);
        editor = new ProjectFileEditor(paths, approval);
    }

    @Tool(name = "list_files", readOnly = true, description = "List entries in a directory inside the selected project.")
    public ToolResultBlock list(@ToolParam(name = "path", description = "Project-relative directory; use . for the root") String path) {
        return reader.list(path);
    }

    @Tool(name = "read_file", readOnly = true, description = "Read UTF-8 project text. Large files return numbered pages; continue at the indicated start_line.")
    public ToolResultBlock read(
            @ToolParam(name = "path", description = "Project-relative file path") String path,
            @ToolParam(name = "start_line", description = "First line, numbered from 1", required = false) Integer start,
            @ToolParam(name = "line_count", description = "Number of lines (1–400, default 120 in paged mode)", required = false) Integer count) {
        return reader.read(path, start, count);
    }

    public ToolResultBlock search(String query) {
        return reader.search(query);
    }

    @Tool(
            name = "search_files",
            readOnly = true,
            description = "Find project files by filename substring or glob pattern (e.g. **/*.java, src/**/*.jsx, *Test.java).")
    public ToolResultBlock search(
            @ToolParam(name = "query", description = "Case-insensitive filename substring or glob pattern (e.g. **/*.java)") String query,
            @ToolParam(name = "path", description = "Optional project-relative directory to search within", required = false) String path) {
        return reader.search(query, path);
    }

    public static List<String> listVisibleFiles(Path projectRoot, int maxFiles) throws IOException {
        return ProjectFileReader.listVisibleFiles(projectRoot, maxFiles);
    }

    public ToolResultBlock searchText(String query, String path) {
        return reader.searchText(query, path);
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
        return reader.searchText(query, path, regex, glob);
    }

    public ToolResultBlock edit(String path, String oldText, String newText) {
        return editor.edit(path, oldText, newText);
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
        return editor.edit(path, oldText, newText, replaceAll);
    }

    String editVersion(String path) {
        return editor.editVersion(path);
    }

    String moveVersion(String sourcePath, String targetPath) {
        return editor.moveVersion(sourcePath, targetPath);
    }

    String patchVersion(String patchText) {
        return editor.patchVersion(patchText);
    }

    ToolResultBlock edit(String path, String oldText, String newText, String expectedVersion) {
        return editor.edit(path, oldText, newText, expectedVersion);
    }

    ToolResultBlock edit(String path, String oldText, String newText, boolean replaceAll, String expectedVersion) {
        return editor.edit(path, oldText, newText, replaceAll, expectedVersion);
    }

    static AdjustedReplacement adjustFuzzyReplacement(
            String original,
            int start,
            int end,
            FuzzyTextMatcher.Level level,
            String needle,
            String replacement) {
        return ProjectFileEditor.adjustFuzzyReplacement(original, start, end, level, needle, replacement);
    }

    @Tool(
            name = "create_file",
            description = "Create a new UTF-8 project file up to 1 MiB (missing parent directories inside the project are created automatically). Existing files are never overwritten.",
            concurrencySafe = false)
    public ToolResultBlock create(
            @ToolParam(name = "path", description = "New project-relative file path") String path,
            @ToolParam(name = "content", description = "Complete text for the new file") String content) {
        return editor.create(path, content);
    }

    @Tool(
            name = "delete_file",
            description = "Delete an existing UTF-8 text file inside the selected project (snapshot saved to checkpoint store for undo).",
            concurrencySafe = false)
    public ToolResultBlock delete(
            @ToolParam(name = "path", description = "Project-relative file path to delete") String path) {
        return editor.delete(path);
    }

    ToolResultBlock delete(String path, String expectedVersion) {
        return editor.delete(path, expectedVersion);
    }

    @Tool(
            name = "move_file",
            description = "Move or rename an existing UTF-8 project file to a new project-relative path (creates missing parent directories; never overwrites an existing file).",
            concurrencySafe = false)
    public ToolResultBlock move(
            @ToolParam(name = "source_path", description = "Existing project-relative file path") String sourcePath,
            @ToolParam(name = "target_path", description = "New project-relative destination path") String targetPath) {
        return editor.move(sourcePath, targetPath);
    }

    ToolResultBlock move(String sourcePath, String targetPath, String expectedVersion) {
        return editor.move(sourcePath, targetPath, expectedVersion);
    }

    @Tool(
            name = "apply_patch",
            description = "Apply a multi-hunk or multi-file patch inside the project. Supports '*** Begin Patch' ('*** Update File:' / '*** Add File:' / '*** Delete File:') or standard unified diff ('--- a/path' / '+++ b/path' / '@@ ... @@'). All files are preflighted and checkpointed together.",
            concurrencySafe = false)
    public ToolResultBlock applyPatch(
            @ToolParam(name = "patch", description = "Patch text in V4A (*** Begin Patch) or unified diff format") String patch) {
        return editor.applyPatch(patch);
    }

    ToolResultBlock applyPatch(String patch, String expectedVersion) {
        return editor.applyPatch(patch, expectedVersion);
    }

    static String readText(Path file) throws IOException {
        return ProjectPaths.readText(file);
    }

    public static Path resolveVisiblePath(Path project, String path) throws IOException {
        return ProjectPaths.resolveVisiblePath(project, path);
    }

    static boolean visible(Path path) {
        return ProjectPaths.visible(path);
    }
}
