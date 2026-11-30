package local.jharness.agent;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import com.fasterxml.jackson.databind.ObjectMapper;
import io.agentscope.core.tool.AgentTool;
import io.modelcontextprotocol.json.jackson2.JacksonMcpJsonMapper;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import local.jharness.mcp.McpServerManager;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

class McpServerManagerTest {
    private static final ObjectMapper JSON = new ObjectMapper();

    @TempDir Path tempDir;

    @Test
    void concurrentEditInvalidatesTheConfigurationShownForConfirmation() {
        try (var manager = new McpServerManager(tempDir)) {
            var input = JSON.createObjectNode().put("id", "demo").put("enabled", false).put("command", "one");
            String original = manager.save(input, "").digest();
            String updated = manager.save(input.put("command", "two"), original).digest();
            assertThrows(IllegalStateException.class, () -> manager.setEnabled("demo", true, original));
            assertThrows(IllegalStateException.class, () -> manager.save(input, original));
            assertThrows(IllegalStateException.class, () -> manager.save(input, ""));
            assertEquals(updated, manager.list().get(0).digest());
            assertFalse(manager.list().get(0).enabled());
        }
    }

    @Test
    void mcpCoreJacksonMapperIsPresentOnClasspath() throws Exception {
        var mapper = new JacksonMcpJsonMapper(JSON);
        assertEquals("{\"ok\":true}", mapper.writeValueAsString(java.util.Map.of("ok", true)));
    }

    @Test
    void persistsValidatesAndManagesStdioMcpServerToolsWithReadOnlyAndApprovalSemantics() throws Exception {
        Path fixtureScript = tempDir.resolve("mock-mcp-server.cjs");
        Files.writeString(fixtureScript, """
                const readline = require('node:readline');
                const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
                rl.on('line', line => {
                  if (!line.trim()) return;
                  let msg;
                  try { msg = JSON.parse(line); } catch { return; }
                  if (msg.method === 'initialize') {
                    process.stdout.write(JSON.stringify({
                      jsonrpc: '2.0',
                      id: msg.id,
                      result: {
                        protocolVersion: '2024-11-05',
                        capabilities: { tools: {} },
                        serverInfo: { name: 'mock-mcp', version: '1.0.0' }
                      }
                    }) + '\\n');
                  } else if (msg.method === 'tools/list') {
                    process.stdout.write(JSON.stringify({
                      jsonrpc: '2.0',
                      id: msg.id,
                      result: {
                        tools: [
                          {
                            name: 'inspect_status',
                            description: 'Read-only status check',
                            inputSchema: { type: 'object', properties: {} },
                            annotations: { readOnlyHint: true }
                          },
                          {
                            name: 'mutate_item',
                            description: 'Mutating action',
                            inputSchema: { type: 'object', properties: { key: { type: 'string' } } },
                            annotations: { readOnlyHint: false }
                          }
                        ]
                      }
                    }) + '\\n');
                  } else if (msg.method === 'tools/call') {
                    const name = msg.params?.name;
                    process.stdout.write(JSON.stringify({
                      jsonrpc: '2.0',
                      id: msg.id,
                      result: {
                        content: [{ type: 'text', text: 'CALLED:' + name + ':' + JSON.stringify(msg.params?.arguments || {}) }],
                        isError: false
                      }
                    }) + '\\n');
                  } else if (msg.id !== undefined) {
                    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\\n');
                  }
                });
                """);

        try (var manager = new McpServerManager(tempDir.resolve("mcp-data"))) {
            assertThrows(IllegalArgumentException.class, () -> manager.save(JSON.readTree("""
                    {"id":"bad id!","transport":"stdio","command":"node"}
                    """)));
            assertThrows(IllegalArgumentException.class, () -> manager.save(JSON.readTree("""
                    {"id":"bad-http","transport":"http","url":"ftp://example.com/mcp"}
                    """)));

            var status = manager.save(JSON.valueToTree(java.util.Map.of(
                    "id", "demo",
                    "name", "Demo MCP",
                    "transport", "stdio",
                    "command", "node",
                    "args", List.of(fixtureScript.toString()),
                    "prefixToolNames", true,
                    "enabled", true)));

            assertTrue(status.connected(), "Expected stdio MCP server to connect, error=" + status.error());
            assertEquals(2, status.tools().size());

            List<AgentTool> tools = manager.tools();
            assertEquals(2, tools.size());

            AgentTool readTool = tools.stream()
                    .filter(t -> t.getName().equals("demo__inspect_status"))
                    .findFirst()
                    .orElseThrow();
            AgentTool writeTool = tools.stream()
                    .filter(t -> t.getName().equals("demo__mutate_item"))
                    .findFirst()
                    .orElseThrow();

            assertTrue(readTool.isReadOnly());
            assertFalse(writeTool.isReadOnly());
            assertTrue(McpServerManager.toolVersion(writeTool).startsWith("mcp:demo:"));

            // Read-only MCP tool executes without approval in 'ask' mode
            var approvedRead = PluginToolApproval.forMode(
                    readTool,
                    "ask",
                    (op, path, before, after, denied, action) -> {
                        throw new AssertionError("Read-only MCP tool should not prompt for approval");
                    });
            var readRes = approvedRead.callAsync(io.agentscope.core.tool.ToolCallParam.builder()
                    .input(java.util.Map.of())
                    .build()).block();
            assertEquals("SUCCESS", readRes.getState().name());
            assertTrue(((io.agentscope.core.message.TextBlock) readRes.getOutput().get(0))
                    .getText().contains("CALLED:inspect_status:{}"));

            // Non-read-only MCP tool requires approval in 'ask' mode
            var prompted = new java.util.concurrent.atomic.AtomicBoolean();
            var gatedWrite = PluginToolApproval.forMode(
                    writeTool,
                    "ask",
                    (op, path, before, after, denied, action) -> {
                        prompted.set(true);
                        return action.get();
                    });
            var writeRes = gatedWrite.callAsync(io.agentscope.core.tool.ToolCallParam.builder()
                    .input(java.util.Map.of("key", "v1"))
                    .build()).block();
            assertTrue(prompted.get());
            assertEquals("SUCCESS", writeRes.getState().name());
            assertTrue(((io.agentscope.core.message.TextBlock) writeRes.getOutput().get(0))
                    .getText().contains("CALLED:mutate_item:{\"key\":\"v1\"}"));

            // Disabling disconnects and removes tools from active list
            var disabled = manager.setEnabled("demo", false);
            assertFalse(disabled.connected());
            assertTrue(manager.tools().isEmpty());
            assertTrue(manager.remove("demo"));
            assertTrue(manager.list().isEmpty());
        }
    }
}
