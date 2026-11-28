package local.jharness.agent;

import static org.junit.jupiter.api.Assertions.*;

import io.agentscope.core.message.TextBlock;
import io.agentscope.core.message.ToolResultBlock;
import io.agentscope.core.message.ToolResultState;
import io.agentscope.core.tool.ToolBase;
import io.agentscope.core.tool.ToolCallParam;
import java.io.RandomAccessFile;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import java.util.Map;
import java.util.concurrent.atomic.AtomicInteger;
import local.jharness.plugin.ExternalPluginManager;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import reactor.core.publisher.Mono;

class PluginBoundaryTest {
    @TempDir Path temp;

    @Test
    void interactiveModesShowParametersAndOnlyDispatchAfterApproval() {
        var calls = new AtomicInteger();
        var tool = new ToolBase(ToolBase.builder().name("example_write").description("fixture").inputSchema(Map.of())) {
            @Override public Mono<ToolResultBlock> callAsync(ToolCallParam param) {
                calls.incrementAndGet();
                return Mono.just(ToolResultBlock.success("ok"));
            }
        };
        var param = ToolCallParam.builder().input(Map.of("text", "example")).build();
        for (String mode : List.of("ask", "assist", "create")) {
            for (boolean allow : List.of(false, true)) {
                int previous = calls.get();
                var approvals = new AtomicInteger();
                var wrapper = PluginToolApproval.forMode(tool, mode, (op, path, before, after, denied, action) -> {
                    approvals.incrementAndGet();
                    assertEquals("plugin_tool", op);
                    assertEquals("example_write", path);
                    assertEquals("", before);
                    assertEquals("{\"text\":\"example\"}", after);
                    assertEquals(previous, calls.get());
                    return allow ? action.get() : ToolResultBlock.error(denied);
                });
                assertEquals(allow ? ToolResultState.SUCCESS : ToolResultState.ERROR, wrapper.callAsync(param).block().getState());
                assertEquals(1, approvals.get());
                assertEquals(previous + (allow ? 1 : 0), calls.get());
            }
        }
        assertSame(tool, PluginToolApproval.forMode(tool, "full", null));
        assertEquals(4000, PluginToolApproval.preview(Map.of("text", "a".repeat(5000))).length());
    }

    private String rejection(String folder) {
        var installer = new PluginInstaller(temp, new ExternalPluginManager(temp.resolve("registry")),
                (op, path, before, after, denied, action) -> fail("Invalid plugin reached approval"));
        var result = installer.install(folder);
        assertEquals(ToolResultState.ERROR, result.getState());
        return ((TextBlock) result.getOutput().get(0)).getText();
    }

    @Test
    void rejectsProjectRootHiddenDirectoriesAndHostExecutables() throws Exception {
        assertTrue(rejection(".").contains("独立的项目子目录"));
        Files.createDirectory(temp.resolve(".git"));
        assertTrue(rejection(".git").contains("排除"));
        Path folder = Files.createDirectory(temp.resolve("plugin"));
        for (String executable : List.of(ProcessHandle.current().info().command().orElseThrow(),
                "C:\\Windows\\System32\\cmd.exe", "cmd.exe", "powershell.exe")) {
            var manifest = Map.of("id", "fixture", "executable", executable, "tools",
                    List.of(Map.of("name", "example_run", "inputSchema", Map.of("type", "object"))));
            Files.writeString(folder.resolve("jharness-plugin.json"),
                    io.agentscope.core.util.JsonUtils.getJsonCodec().toJson(manifest));
            rejection("plugin");
        }
    }

    @Test
    void scanStopsAtFileCountAndDepthLimits() throws Exception {
        Path many = Files.createDirectory(temp.resolve("many"));
        for (int i = 0; i < 513; i++) Files.createFile(many.resolve("f" + i));
        assertTrue(rejection("many").contains("512"));
        Files.createDirectories(temp.resolve("deep/" + "dir/".repeat(17)));
        assertTrue(rejection("deep").contains("16 层"));
    }

    @Test
    void scanStopsAtIndividualAndAggregateByteLimits() throws Exception {
        Path data = Files.createDirectory(temp.resolve("data"));
        for (String name : List.of("a", "b")) {
            try (var file = new RandomAccessFile(data.resolve(name).toFile(), "rw")) {
                file.setLength(16 * 1024 * 1024);
            }
        }
        Files.write(data.resolve("c"), new byte[] {1});
        assertTrue(rejection("data").contains("32 MiB"));
        Path big = Files.createDirectory(temp.resolve("big"));
        try (var file = new RandomAccessFile(big.resolve("sample").toFile(), "rw")) {
            file.setLength(16 * 1024 * 1024 + 1);
        }
        assertTrue(rejection("big").contains("16 MiB"));
    }
}
