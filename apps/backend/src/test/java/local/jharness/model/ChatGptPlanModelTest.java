package local.jharness.model;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpServer;
import io.agentscope.core.ReActAgent;
import io.agentscope.core.message.HintBlock;
import io.agentscope.core.message.Msg;
import io.agentscope.core.message.MsgRole;
import io.agentscope.core.message.TextBlock;
import io.agentscope.core.message.ToolResultBlock;
import io.agentscope.core.message.ToolUseBlock;
import io.agentscope.core.model.ToolSchema;
import io.agentscope.core.tool.Tool;
import io.agentscope.core.tool.Toolkit;
import java.net.InetSocketAddress;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import org.junit.jupiter.api.Test;
import reactor.core.publisher.Flux;
import reactor.core.publisher.Mono;

class ChatGptPlanModelTest {
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final Duration WAIT = Duration.ofSeconds(5);

    @Test
    void streamsThroughDesktopProxyWithoutContentTypeAndReplaysToolsWithFreshAccess() throws Exception {
        var requests = new AtomicInteger();
        var accesses = new AtomicInteger();
        var failure = new AtomicReference<Throwable>();
        var server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/v1/responses", exchange -> {
            try (exchange) {
                int number = requests.incrementAndGet();
                assertEquals("responses.invalid", exchange.getRequestURI().getHost());
                assertEquals("Bearer fake-test-" + number, exchange.getRequestHeaders().getFirst("Authorization"));
                var request = JSON.readTree(exchange.getRequestBody());
                assertFalse(request.path("store").asBoolean(true));
                assertTrue(request.path("stream").asBoolean());
                assertEquals("high", request.at("/reasoning/effort").asText());
                assertFalse(request.has("previous_response_id"));
                assertEquals("developer", request.path("input").get(0).path("role").asText());
                assertEquals("namespace", request.path("tools").get(0).path("type").asText());
                assertEquals("echo", request.path("tools").get(0).path("tools").get(0).path("name").asText());
                if (number == 2) {
                    var entries = request.path("input");
                    assertEquals("reasoning", entries.get(2).path("type").asText());
                    assertEquals("opaque-test-reasoning", entries.get(2).path("encrypted_content").asText());
                    assertEquals("call_fake", entries.get(3).path("call_id").asText());
                    assertEquals("function_call_output", entries.get(4).path("type").asText());
                    assertEquals("call_fake", entries.get(4).path("call_id").asText());
                    assertEquals("Echo result", entries.get(4).path("output").get(0).path("text").asText());
                }
                String output = number == 1 ? """
                        [{"type":"reasoning","id":"rs_fake","summary":[],"encrypted_content":"opaque-test-reasoning"},
                        {"type":"function_call","namespace":"jharness","name":"echo","call_id":"call_fake","arguments":"{}"}]
                        """.replace("\n", "") : "[]";
                String sse = event("{\"type\":\"response.output_text.delta\",\"delta\":\"Working\"}")
                        + event("{\"type\":\"response.completed\",\"response\":{\"status\":\"completed\","
                                + "\"usage\":{\"input_tokens\":12,\"output_tokens\":3},\"output\":" + output + "}}");
                byte[] body = sse.getBytes(StandardCharsets.UTF_8);
                exchange.sendResponseHeaders(200, body.length);
                exchange.getResponseBody().write(body);
            } catch (Throwable error) {
                failure.set(error);
            }
        });
        server.start();
        try {
            var model = new ChatGptPlanModel("fake-model", "fake-account", 12000, "high",
                    () -> Mono.fromSupplier(() -> new ChatGptCredentials.Access(
                            "fake-test-" + accesses.incrementAndGet(), "127.0.0.1:" + server.getAddress().getPort())),
                    URI.create("http://responses.invalid/v1/responses"));
            List<Msg> history = List.of(message(MsgRole.SYSTEM, "System policy"), message(MsgRole.USER, "Prompt"));
            var tools = List.of(ToolSchema.builder().name("echo").description("Echo")
                    .parameters(Map.of("type", "object")).build());
            var first = model.stream(history, tools, null).collectList().block(WAIT);
            assertNotNull(first);
            assertEquals("Working", ((TextBlock) first.get(0).getContent().get(0)).getText());
            var terminal = first.get(1);
            assertEquals(12, terminal.getUsage().getInputTokens());
            var call = (ToolUseBlock) terminal.getContent().get(0);
            assertEquals("call_fake", call.getId());
            assertEquals("echo", call.getName());
            var next = new java.util.ArrayList<>(history);
            next.add(Msg.builder().role(MsgRole.ASSISTANT).content(call).metadata(terminal.getMetadata()).build());
            next.add(Msg.builder().role(MsgRole.TOOL).content(ToolResultBlock.of(call.getId(), call.getName(),
                    TextBlock.builder().text("Echo result").build())).build());
            assertNotNull(model.stream(next, tools, null).collectList().block(WAIT));
            assertEquals(2, accesses.get());
            assertEquals(12000, model.getContextWindowSize());
        } finally {
            server.stop(0);
            if (failure.get() != null) throw new AssertionError("Local Responses assertion failed", failure.get());
        }
    }

    @Test
    void missingCompletionOrPlanLimitDoesNotYieldSuccessfulTurn() {
        var model = new ChatGptPlanModel("fake-model", "fake-account", 0, "default", Mono::empty);
        var truncated = model.decode(Flux.just("data: {\"type\":\"response.output_text.delta\",\"delta\":\"partial\"}", "",
                "data: [DONE]", ""), Map.of());
        assertTrue(assertThrows(IllegalStateException.class, () -> truncated.collectList().block(WAIT))
                .getMessage().contains("未收到完成事件"));
        var json = model.decode(Flux.just("{\"type\":\"response.completed\",\"response\":{\"status\":\"completed\",\"output\":[]}}"),
                Map.of());
        assertTrue(assertThrows(IllegalStateException.class, () -> json.collectList().block(WAIT))
                .getMessage().contains("未收到完成事件"));
        var rate = model.decode(Flux.just("data: {\"type\":\"error\",\"code\":"
                + "\"subscription_sharing_usage_limit_exceeded\",\"message\":\"private error body\"}", ""), Map.of());
        String problem = assertThrows(IllegalStateException.class, () -> rate.collectList().block(WAIT)).getMessage();
        assertTrue(problem.contains("用量受限"));
        assertFalse(problem.contains("private"));
    }

    @Test
    void credentialsOnlyCompleteTheMatchingPrivateRequest() {
        var emitted = new AtomicReference<Map<String, String>>();
        var credentials = new ChatGptCredentials(emitted::set);
        var result = credentials.access("fake-account").toFuture();
        assertEquals("fake-account", emitted.get().get("accountId"));
        credentials.receive(JSON.createObjectNode().put("id", "unrelated").put("access", "fake-unrelated"));
        assertFalse(result.isDone());
        credentials.receive(JSON.createObjectNode().put("id", emitted.get().get("id"))
                .put("access", "fake-access").put("proxy", "localhost:8080"));
        assertEquals(new ChatGptCredentials.Access("fake-access", "localhost:8080"), result.join());
    }

    public static final class LocalTools {
        private final AtomicInteger calls = new AtomicInteger();

        @Tool(name = "local_echo", description = "Reply with a local test value")
        public String echo() {
            calls.incrementAndGet();
            return "Local tool worked";
        }
    }

    @Test
    void existingAgentLoopRunsTheLocalToolAndMakesAFollowUpRequest() throws Exception {
        var requests = new AtomicInteger();
        var failed = new AtomicReference<Throwable>();
        var server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/v1/responses", exchange -> {
            try (exchange) {
                var body = JSON.readTree(exchange.getRequestBody());
                assertFalse(body.has("reasoning"));
                int number = requests.incrementAndGet();
                String output;
                if (number == 1) {
                    assertTrue(body.path("tools").toString().contains("local_echo"));
                    output = """
                            [{"type":"function_call","namespace":"jharness","name":"local_echo",
                             "call_id":"call_agent_test","arguments":"{}"}]
                            """.replace("\n", "");
                } else {
                    var input = body.path("input");
                    assertTrue(java.util.stream.StreamSupport.stream(input.spliterator(), false)
                            .anyMatch(item -> "function_call_output".equals(item.path("type").asText())
                                    && "call_agent_test".equals(item.path("call_id").asText())
                                    && item.path("output").toString().contains("Local tool worked")));
                    output = """
                            [{"type":"message","content":[{"type":"output_text","text":"Agent finished"}]}]
                            """.strip();
                }
                byte[] bytes = event("{\"type\":\"response.completed\",\"response\":"
                        + "{\"status\":\"completed\",\"output\":" + output + "}}").getBytes(StandardCharsets.UTF_8);
                exchange.getResponseHeaders().add("Content-Type", "text/event-stream");
                exchange.sendResponseHeaders(200, bytes.length);
                exchange.getResponseBody().write(bytes);
            } catch (Throwable error) { failed.set(error); }
        });
        server.start();
        try {
            var toolkit = new Toolkit();
            var tools = new LocalTools();
            toolkit.registerTool(tools);
            var model = new ChatGptPlanModel("fake-model", "fake-account", 0, "default",
                    () -> Mono.just(new ChatGptCredentials.Access("fake-access", "")),
                    URI.create("http://127.0.0.1:" + server.getAddress().getPort() + "/v1/responses"));
            var agent = ReActAgent.builder().name("JHarness test").sysPrompt("Use the local tool.")
                    .model(model).toolkit(toolkit).build();
            var hint = Msg.builder().role(MsgRole.ASSISTANT).content(new HintBlock("test-hint", "project hint")).build();
            assertTrue(model.requestBody(List.of(hint), List.of()).path("input").toString().contains("project hint"));
            var result = agent.call(message(MsgRole.USER, "Run tool")).block(WAIT);
            assertNotNull(result);
            assertEquals("Agent finished", result.getTextContent());
            assertEquals(1, tools.calls.get());
            assertEquals(2, requests.get());
        } finally {
            server.stop(0);
            if (failed.get() != null) throw new AssertionError("Agent tool round-trip failed", failed.get());
        }
    }

    @Test
    void reusesSharedProxyHttpClientForIdenticalProxyAddress() {
        var first = ChatGptPlanModel.clientFor("127.0.0.1:18080");
        var second = ChatGptPlanModel.clientFor("127.0.0.1:18080");
        var direct = ChatGptPlanModel.clientFor("");
        assertSame(first, second);
        assertNotSame(first, direct);
    }

    private static String event(String data) {
        return "data: " + data + "\n\n";
    }

    private static Msg message(MsgRole role, String text) {
        return Msg.builder().role(role).content(TextBlock.builder().text(text).build()).build();
    }
}
