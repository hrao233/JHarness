package local.jharness;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.JsonNodeFactory;
import com.fasterxml.jackson.databind.node.ObjectNode;
import com.sun.net.httpserver.HttpServer;
import java.io.ByteArrayOutputStream;
import java.io.OutputStream;
import java.io.PipedInputStream;
import java.io.PipedOutputStream;
import java.io.PrintStream;
import java.net.InetSocketAddress;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.util.List;
import java.util.Map;
import java.util.concurrent.Executors;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

class BackendUtilitiesTest {
    @TempDir Path tempDir;

    @Test
    void malformedStdioLinesLeaveThePipeOpenForPing() throws Exception {
        var json = new ObjectMapper();
        var replies = new LinkedBlockingQueue<String>();
        var protocol = new PrintStream(OutputStream.nullOutputStream()) {
            @Override public void println(String line) { replies.add(line); }
        };
        var backend = new Backend(protocol, tempDir);
        var executor = Executors.newSingleThreadExecutor();
        try (var input = new PipedInputStream()) {
            var pipe = new PipedOutputStream(input);
            var loop = executor.submit(() -> { backend.run(input); return null; });
            try (pipe) {
                pipe.write("""
                        {broken

                        []
                        null
                        {"params":{"id":"nested"}, "bad":}
                        {"id":"invalid","params":}
                        {"id":"trailing","method":"ping"} true
                        {"id":"next","method":"ping"}
                        """.getBytes(StandardCharsets.UTF_8));
                pipe.flush();
                for (String id : List.of("invalid", "trailing", "next")) {
                    String line = replies.poll(5, TimeUnit.SECONDS);
                    assertNotNull(line, id);
                    var reply = json.readTree(line);
                    assertEquals(id, reply.path("id").asText());
                    if ("next".equals(id)) assertEquals("0.2.1", reply.at("/result/version").asText());
                    else assertFalse(reply.path("error").asText().isBlank());
                }
                assertFalse(loop.isDone());
            }
            loop.get(5, TimeUnit.SECONDS);
        } finally {
            executor.shutdownNow();
        }
    }

    @Test
    void workerErrorReturnsAnErrorForTheSameRequest() throws Exception {
        var out = new ByteArrayOutputStream();
        var backend = new Backend(new PrintStream(out, true, StandardCharsets.UTF_8), tempDir);
        var request = new ObjectNode(JsonNodeFactory.instance) {
            @Override public JsonNode path(String field) {
                if ("method".equals(field)) throw new AssertionError("worker fixture");
                return super.path(field);
            }
        };
        try {
            backend.handle(request.put("id", "worker"));
            var reply = new ObjectMapper().readTree(out.toByteArray());
            assertEquals("worker", reply.path("id").asText());
            assertFalse(reply.path("error").asText().isBlank());
        } finally {
            backend.closeResources();
        }
    }

    @Test
    void cleansWrappedCommitMessageAndPreservesBullets() {
        String message = "fix: 修复端口\n\n- IPv4\n- IPv6";
        assertEquals(message, Backend.cleanCommitMessage("```text\n" + message + "\n```"));
        assertEquals("fix: 引号", Backend.cleanCommitMessage("\"fix: 引号\""));
        assertEquals("fix: 引号", Backend.cleanCommitMessage("'fix: 引号'"));
        assertEquals(message, Backend.cleanCommitMessage(message));
        assertEquals("", Backend.cleanCommitMessage(" \n "));
        assertEquals("", Backend.cleanCommitMessage(null));
    }

    @Test
    void normalizesApiRootsVersionsAndFullEndpoints() {
        for (boolean deepseek : List.of(false, true)) {
            String host = deepseek ? "https://api.deepseek.com" : "https://host";
            for (String root : List.of("", "/"))
                assertEquals(host + (deepseek ? "" : "/v1"), Backend.normalizeBaseUrl(URI.create(host + root), deepseek));
            for (String version : List.of("/v1", "/api/v2")) {
                for (String suffix : List.of("", "/", "/chat/completions", "/chat/completions/"))
                    assertEquals(host + version, Backend.normalizeBaseUrl(URI.create(host + version + suffix), deepseek));
            }
        }
    }

    @Test
    void commitRpcRoutesToSelectedEndpointModelAndKey() throws Exception {
        var json = new ObjectMapper();
        var received = new LinkedBlockingQueue<List<String>>();
        var server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/", exchange -> {
            try (exchange) {
                var request = json.readTree(exchange.getRequestBody());
                received.add(List.of(exchange.getRequestURI().getPath(), request.path("model").asText(),
                        exchange.getRequestHeaders().getFirst("Authorization"), request.path("messages").toString()));
                StringBuilder stream = new StringBuilder();
                for (String piece : List.of("fix: ", "端口")) {
                    var choice = Map.of("index", 0, "delta", Map.of("content", piece));
                    stream.append("data: ").append(json.writeValueAsString(Map.of("id", "test",
                            "object", "chat.completion.chunk", "choices", List.of(choice)))).append("\n\n");
                }
                byte[] bytes = stream.append("data: [DONE]\n\n").toString().getBytes(StandardCharsets.UTF_8);
                exchange.getResponseHeaders().set("Content-Type", "text/event-stream");
                exchange.sendResponseHeaders(200, bytes.length);
                exchange.getResponseBody().write(bytes);
            }
        });
        server.start();
        var out = new ByteArrayOutputStream();
        var backend = new Backend(new PrintStream(out, true, StandardCharsets.UTF_8), tempDir);
        try {
            String root = "http://127.0.0.1:" + server.getAddress().getPort();
            var params = json.createObjectNode().put("provider", "compatible").put("baseUrl", root)
                    .put("model", "primary").put("key", "primary-key").put("status", " M Demo").put("diff", "+change");
            for (boolean aux : List.of(false, true)) {
                String expected = aux ? "reviewer" : "primary";
                if (aux) params.put("auxProvider", "compatible").put("auxModel", expected)
                        .put("auxKey", "reviewer-key").put("auxBaseUrl", root + "/api/v2/chat/completions");
                out.reset();
                backend.handle(json.valueToTree(Map.of("id", "commit", "method", "generateCommitMessage", "params", params)));
                var reply = json.readTree(out.toByteArray());
                assertEquals("fix: 端口", reply.path("result").path("message").asText(), reply.toString());
                assertEquals(expected, reply.path("result").path("model").asText());
                var request = received.remove();
                assertEquals(List.of(aux ? "/api/v2/chat/completions" : "/v1/chat/completions", expected,
                        "Bearer " + expected + "-key"), request.subList(0, 3));
                assertTrue(request.get(3).contains("+change") && request.get(3).contains("Demo"));
            }
        } finally {
            server.stop(0);
            backend.closeResources();
        }
    }
}
