package local.jharness.agent;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

import io.agentscope.core.message.TextBlock;
import io.agentscope.core.message.ToolResultBlock;
import java.io.RandomAccessFile;
import java.nio.file.Files;
import java.nio.file.Path;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

class ProjectTextToolsTest {
    @TempDir Path project;

    private static String output(ToolResultBlock result) {
        assertEquals("SUCCESS", result.getState().name());
        return ((TextBlock) result.getOutput().get(0)).getText();
    }

    @Test
    void smallFilesKeepExactTextAndCanAlsoBePaged() throws Exception {
        var tools = new ProjectTools(project, null);
        String source = "一\r\n\r\n三\n";
        Files.writeString(project.resolve("notes.txt"), source);
        assertEquals(source, output(tools.read("notes.txt", null, null)));
        assertEquals("2 | \n[下一段 start_line=3]", output(tools.read("notes.txt", 2, 1)));
        assertEquals("3 | 三\n[文件结束]", output(tools.read("notes.txt", 3, 1)));
        assertTrue(output(tools.read("notes.txt", 4, 1)).contains("无内容"));
        assertEquals("ERROR", tools.read("notes.txt", 0, 1).getState().name());
        assertEquals("ERROR", tools.read("notes.txt", 1, 401).getState().name());
        assertEquals("ERROR", tools.read("../notes.txt", 1, 1).getState().name());
    }

    @Test
    void searchAndReadUseTheSameLineNumbersInLargeFiles() throws Exception {
        var tools = new ProjectTools(project, null);
        String source = "public class Example {}\r\n".repeat(4000) + "中文标记\u2028RETURN value;";
        Files.writeString(project.resolve("Large.java"), source);
        assertTrue(output(tools.read("Large.java", null, null)).endsWith("[下一段 start_line=121]"));
        assertTrue(output(tools.searchText("return VALUE", null)).contains("Large.java:4002 RETURN value;"));
        assertEquals("4001 | 中文标记\n4002 | RETURN value;\n[文件结束]", output(tools.read("Large.java", 4001, 2)));
    }

    @Test
    void pageBudgetContinuesAtTheFirstOmittedLineAndMarksOversizedLines() throws Exception {
        var tools = new ProjectTools(project, null);
        Files.writeString(project.resolve("lines.txt"), "header\n" + "x".repeat(17000) + "\nlast");
        assertEquals("1 | header\n[下一段 start_line=2]", output(tools.read("lines.txt", 1, 10)));
        String longLine = output(tools.read("lines.txt", 2, 10));
        assertTrue(longLine.contains("本行过长，已截断"));
        assertTrue(longLine.endsWith("[下一段 start_line=3]"));
        assertEquals("3 | last\n[文件结束]", output(tools.read("lines.txt", 3, 10)));
    }

    @Test
    void searchReportsSkippedInputsAndTraversalLimits() throws Exception {
        var tools = new ProjectTools(project, null);
        Files.write(project.resolve("invalid"), new byte[]{(byte) 0xff});
        Files.write(project.resolve("binary"), new byte[]{'a', 0, 'b'});
        try (var large = new RandomAccessFile(project.resolve("oversize").toFile(), "rw")) {
            large.setLength(8 * 1024 * 1024 + 1);
        }
        Files.createDirectories(project.resolve("target"));
        Files.writeString(project.resolve("target/ignored.txt"), "needle");
        Files.createDirectories(project.resolve("d/".repeat(33)));
        Files.writeString(project.resolve("plain.txt"), "ok");
        String summary = output(tools.searchText("needle", "."));
        assertTrue(summary.contains("已扫描范围内未找到匹配"));
        assertTrue(summary.contains("已扫描 1 个文本文件；跳过 3 项"));
        assertTrue(summary.contains("超出 8 MiB 1 个，非文本或无法访问 2 项"));
        assertTrue(summary.contains("1 个目录触及深度上限"));
        Files.writeString(project.resolve("plain.txt"), "needle\n".repeat(45));
        String matches = output(tools.searchText("needle", "plain.txt"));
        assertTrue(matches.contains("plain.txt:40 "));
        assertFalse(matches.contains("plain.txt:41 "));
        assertTrue(matches.contains("最多显示 40 条"));
    }

    @Test
    void rejectsWindowsReservedDeviceNamesAcrossProjectOperations() throws Exception {
        var tools = new ProjectTools(project, (op, path, before, after, denied, action) -> action.get());
        for (String reserved : java.util.List.of(
                "CON", "nul", "PRN", "aux", "COM1", "com9.log", "LPT1.txt", "nul.md", "sub/con.json")) {
            assertEquals("ERROR", tools.read(reserved, null, null).getState().name(), reserved);
            assertEquals("ERROR", tools.create(reserved, "hello").getState().name(), reserved);
            assertEquals("ERROR", tools.edit(reserved, "a", "b").getState().name(), reserved);
            org.junit.jupiter.api.Assertions.assertThrows(
                    java.io.IOException.class, () -> ProjectTools.resolveVisiblePath(project, reserved), reserved);
        }
    }

    @Test
    void supportsFuzzyEditReplaceAllAutoParentCreateDeleteMoveAndGlobRegexSearch() throws Exception {
        var tools = new ProjectTools(project, (op, path, before, after, denied, action) -> action.get());

        // 1. create_file auto-creates missing parent directories and supports > 64 KiB up to 1 MiB
        assertEquals("SUCCESS", tools.create("src/main/java/demo/App.java", """
                package demo;

                public class App {
                    public int compute(int x) {
                        if (x > 0) {
                            return x + 1;   \s
                        }
                        return 0;
                    }
                }
                """).getState().name());
        assertEquals("SUCCESS", tools.create("docs/large.md", "a".repeat(120_000)).getState().name());

        // 2. Fuzzy indentation + trailing-whitespace match preserves original 8-space base indentation
        String editOut = output(tools.edit(
                "src/main/java/demo/App.java",
                "  if (x > 0) {\n    return x + 1;\n  }",
                "  if (x >= 0) {\n    return x + 2;\n  }",
                false));
        assertTrue(editOut.contains("空白容错匹配"));
        String updatedJava = Files.readString(project.resolve("src/main/java/demo/App.java"));
        assertTrue(updatedJava.contains("        if (x >= 0) {\n            return x + 2;\n        }"));

        // 3. replace_all replaces multiple matches while default mode rejects ambiguity
        Files.writeString(project.resolve("repeat.txt"), "token = old\nkeep\ntoken = old\n");
        assertEquals("ERROR", tools.edit("repeat.txt", "token = old", "token = new", false).getState().name());
        assertEquals("SUCCESS", tools.edit("repeat.txt", "token = old", "token = new", true).getState().name());
        assertEquals("token = new\nkeep\ntoken = new\n", Files.readString(project.resolve("repeat.txt")));

        // 4. Deep search_files (> 7 levels) + glob patterns + regex/glob search_text
        Path deepDir = project.resolve("a/b/c/d/e/f/g/h/i/j");
        Files.createDirectories(deepDir);
        Files.writeString(deepDir.resolve("DeepServiceTest.java"), "public class DeepServiceTest { void check42() {} }\n");
        String globHits = output(tools.search("**/*Test.java", null));
        assertTrue(globHits.replace('\\', '/').contains("a/b/c/d/e/f/g/h/i/j/DeepServiceTest.java"));

        String regexHits = output(tools.searchText("check\\d+\\(\\)", ".", true, "**/*.java"));
        assertTrue(regexHits.contains("DeepServiceTest.java:1 "));
        assertFalse(regexHits.contains("repeat.txt"));
        assertEquals("ERROR", tools.searchText("[unclosed", ".", true, null).getState().name());

        // 5. move_file & delete_file
        assertEquals("SUCCESS", tools.move("repeat.txt", "moved/nested/renamed.txt").getState().name());
        assertFalse(Files.exists(project.resolve("repeat.txt")));
        assertTrue(Files.exists(project.resolve("moved/nested/renamed.txt")));
        assertEquals("SUCCESS", tools.delete("moved/nested/renamed.txt").getState().name());
        assertFalse(Files.exists(project.resolve("moved/nested/renamed.txt")));
    }

    @Test
    void allowsSafeProjectDotfilesWhileBlockingSensitiveHiddenEntries() throws Exception {
        var tools = new ProjectTools(project, (op, path, before, after, denied, action) -> action.get());

        // Safe project dotfiles & dot-directories
        Files.createDirectories(project.resolve(".github/workflows"));
        Files.writeString(project.resolve(".github/workflows/verify.yml"), "name: CI\n");
        Files.createDirectories(project.resolve(".agents/skills/demo"));
        Files.writeString(project.resolve(".agents/skills/demo/SKILL.md"), "# Demo Skill\n");
        Files.createDirectories(project.resolve("plugins/sample/.codex-plugin"));
        Files.writeString(project.resolve("plugins/sample/.codex-plugin/plugin.json"), "{\"name\":\"sample\"}\n");
        Files.writeString(project.resolve(".gitignore"), "target/\n");

        // Sensitive hidden entries that must remain blocked
        Files.writeString(project.resolve(".env"), "SECRET=1\n");
        Files.writeString(project.resolve(".env.local"), "SECRET=2\n");
        Files.createDirectories(project.resolve(".git"));
        Files.writeString(project.resolve(".git/config"), "[core]\n");
        Files.createDirectories(project.resolve(".ssh"));
        Files.writeString(project.resolve(".ssh/id_rsa"), "private\n");

        assertEquals("name: CI\n", output(tools.read(".github/workflows/verify.yml", null, null)));
        assertEquals("# Demo Skill\n", output(tools.read(".agents/skills/demo/SKILL.md", null, null)));
        assertEquals("{\"name\":\"sample\"}\n", output(tools.read("plugins/sample/.codex-plugin/plugin.json", null, null)));
        assertEquals("target/\n", output(tools.read(".gitignore", null, null)));

        String found = output(tools.search("*.yml", null)).replace('\\', '/');
        assertTrue(found.contains(".github/workflows/verify.yml"));

        String listed = output(tools.list("."));
        assertTrue(listed.contains(".github/"));
        assertTrue(listed.contains(".agents/"));
        assertTrue(listed.contains(".gitignore"));
        assertFalse(listed.contains(".env"));
        assertFalse(listed.contains(".git/"));
        assertFalse(listed.contains(".ssh/"));

        for (String blocked : java.util.List.of(".env", ".env.local", ".git/config", ".ssh/id_rsa")) {
            assertEquals("ERROR", tools.read(blocked, null, null).getState().name(), blocked);
            assertEquals("ERROR", tools.create(blocked + ".new", "x").getState().name(), blocked);
        }
    }
}
