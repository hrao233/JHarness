package local.jharness;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpServer;
import io.agentscope.core.agent.RuntimeContext;
import io.agentscope.core.message.ContentBlock;
import io.agentscope.core.message.Msg;
import io.agentscope.core.message.MsgRole;
import io.agentscope.core.message.TextBlock;
import io.agentscope.core.message.ToolUseBlock;
import io.agentscope.core.model.ChatResponse;
import io.agentscope.core.model.GenerateOptions;
import io.agentscope.core.model.Model;
import io.agentscope.core.model.ToolSchema;
import io.agentscope.core.session.SessionEvent;
import io.agentscope.core.session.SessionInbox;
import io.agentscope.core.session.SessionProjection;
import io.agentscope.core.state.AgentState;
import io.agentscope.core.util.JsonUtils;
import java.io.ByteArrayOutputStream;
import java.io.PrintStream;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import local.jharness.agent.ConversationRuntime;
import local.jharness.agent.DurableConversation;
import local.jharness.browser.BrowserHostRegistry;
import local.jharness.plugin.ExternalPluginManager;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import reactor.core.publisher.Flux;

class BackendAndDurableConcurrencyTest {
    private static final ObjectMapper JSON = new ObjectMapper();

    @TempDir Path tempDir;

    @Test
    void durableSessionRebuildsOnConfigChangeAndStopKillsRunningChildWithoutClosingCommandTool()
            throws Exception {
        Path project = Files.createDirectories(tempDir.resolve("project")).toRealPath();
        Path workspace = Files.createDirectories(tempDir.resolve("workspace")).toRealPath();
        Files.writeString(project.resolve("note.txt"), "before");
        String sessionId = UUID.randomUUID().toString();

        Map<String, CompletableFuture<String>> doneByRun = new ConcurrentHashMap<>();
        var conversations = new ConversationRuntime((runId, type, data) -> {}, Throwable::getMessage);
        try (conversations;
                var durable = new DurableConversation(
                        (runId, type, data) -> {
                            if ("done".equals(type) && data instanceof Map<?, ?> map) {
                                doneByRun
                                        .computeIfAbsent(runId, ignored -> new CompletableFuture<>())
                                        .complete(String.valueOf(map.get("status")));
                            }
                        },
                        Throwable::getMessage,
                        conversations);
                var browsers = new BrowserHostRegistry(tempDir);
                var plugins = new ExternalPluginManager(tempDir.resolve("plugins"))) {

            AtomicInteger modelACalls = new AtomicInteger();
            Model modelA = new Model() {
                @Override
                public String getModelName() {
                    return "model-a";
                }

                @Override
                public Flux<ChatResponse> stream(
                        List<Msg> messages, List<ToolSchema> tools, GenerateOptions options) {
                    int call = modelACalls.incrementAndGet();
                    ContentBlock block = call == 1
                            ? new ToolUseBlock(
                                    "edit-1",
                                    "edit_file",
                                    Map.of("path", "note.txt", "old_text", "before", "new_text", "after"),
                                    "{\"path\":\"note.txt\",\"old_text\":\"before\",\"new_text\":\"after\"}",
                                    Map.of())
                            : TextBlock.builder().text("stale-model-used").build();
                    return Flux.just(ChatResponse.builder().content(List.of(block)).build());
                }
            };

            AtomicInteger modelBCalls = new AtomicInteger();
            AtomicInteger longDispatched = new AtomicInteger();
            AtomicInteger echoDispatched = new AtomicInteger();
            Path pidFile = project.resolve("child.pid");
            Model modelB = new Model() {
                @Override
                public String getModelName() {
                    return "model-b";
                }

                @Override
                public Flux<ChatResponse> stream(
                        List<Msg> messages, List<ToolSchema> tools, GenerateOptions options) {
                    modelBCalls.incrementAndGet();
                    boolean hasEchoPrompt = messages.stream()
                            .anyMatch(m -> m.getTextContent() != null && m.getTextContent().contains("echo cmd"));
                    boolean hasLongPrompt = messages.stream()
                            .anyMatch(m -> m.getTextContent() != null && m.getTextContent().contains("long cmd"));
                    if (hasEchoPrompt && echoDispatched.compareAndSet(0, 1)) {
                        return Flux.just(
                                ChatResponse.builder()
                                        .content(List.of(new ToolUseBlock(
                                                "cmd-echo",
                                                "run_command",
                                                Map.of("command", "Write-Output REUSED_OK"),
                                                "{\"command\":\"Write-Output REUSED_OK\"}",
                                                Map.of())))
                                        .build());
                    }
                    if (hasLongPrompt && longDispatched.compareAndSet(0, 1)) {
                        // Publish the PID only after Set-Content releases its Windows file handle.
                        String script =
                                "$p = Start-Process powershell -WindowStyle Hidden -ArgumentList '-NoProfile -Command Start-Sleep 30' -PassThru; "
                                        + "Set-Content child.pid.tmp $p.Id; Move-Item child.pid.tmp child.pid; Wait-Process -Id $p.Id";
                        return Flux.just(
                                ChatResponse.builder()
                                        .content(List.of(new ToolUseBlock(
                                                "cmd-long",
                                                "run_command",
                                                Map.of("command", script),
                                                "{\"command\":\"long\"}",
                                                Map.of())))
                                        .build());
                    }
                    return Flux.just(
                            ChatResponse.builder()
                                    .content(List.of(TextBlock.builder().text("done-b").build()))
                                    .build());
                }
            };

            // 1. Submit with fingerprint-A -> suspends on edit_file approval
            String run1 = UUID.randomUUID().toString();
            doneByRun.put(run1, new CompletableFuture<>());
            durable.submit(request(workspace, project, sessionId, run1, "edit file", modelA, browsers, plugins, "fp-a"));
            assertEquals("suspended", doneByRun.get(run1).get(30, TimeUnit.SECONDS));

            var log = ConversationRuntime.openSession(
                    workspace, RuntimeContext.builder().userId("local").sessionId(sessionId).build());
            var pending = DurableConversation.taskList(log).get(0);
            assertEquals("suspended", pending.status());

            // 2. Resume with fingerprint-B -> must rebuild SessionRuntime and invoke modelB, NOT modelA
            String run2 = UUID.randomUUID().toString();
            doneByRun.put(run2, new CompletableFuture<>());
            durable.resume(
                    request(workspace, project, sessionId, run2, "", modelB, browsers, plugins, "fp-b"),
                    pending.turnId(),
                    Map.of(pending.approvals().get(0).id(), true));
            assertEquals("completed", doneByRun.get(run2).get(30, TimeUnit.SECONDS));
            assertEquals(1, modelACalls.get());
            assertEquals(1, modelBCalls.get());
            assertEquals("after", Files.readString(project.resolve("note.txt")));

            // 3. Submit long-running command on modelB, approve it, then stop(runId) -> kills child process
            String run3 = UUID.randomUUID().toString();
            doneByRun.put(run3, new CompletableFuture<>());
            durable.submit(request(workspace, project, sessionId, run3, "long cmd", modelB, browsers, plugins, "fp-b"));
            assertEquals("suspended", doneByRun.get(run3).get(30, TimeUnit.SECONDS));
            var cmdPending = DurableConversation.taskList(log).get(1);

            String run4 = UUID.randomUUID().toString();
            doneByRun.put(run4, new CompletableFuture<>());
            durable.resume(
                    request(workspace, project, sessionId, run4, "", modelB, browsers, plugins, "fp-b"),
                    cmdPending.turnId(),
                    Map.of(cmdPending.approvals().get(0).id(), true));

            long pid = 0;
            long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(30);
            while (System.nanoTime() < deadline) {
                if (Files.isRegularFile(pidFile)) {
                    String raw = Files.readString(pidFile).strip();
                    if (!raw.isEmpty()) {
                        pid = Long.parseLong(raw);
                        break;
                    }
                }
                Thread.sleep(50);
            }
            assertTrue(pid > 0, "Expected spawned PowerShell child PID");
            long spawnedPid = pid;
            assertTrue(ProcessHandle.of(spawnedPid).map(ProcessHandle::isAlive).orElse(false));

            durable.stop(run4);
            doneByRun.get(run4).get(30, TimeUnit.SECONDS);
            long killDeadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(10);
            while (ProcessHandle.of(spawnedPid).map(ProcessHandle::isAlive).orElse(false)
                    && System.nanoTime() < killDeadline) {
                Thread.sleep(50);
            }
            assertFalse(ProcessHandle.of(spawnedPid).map(ProcessHandle::isAlive).orElse(false));

            // 4. Cancel the interrupted turn, then verify a subsequent command on the SAME SessionRuntime ("fp-b") still executes cleanly
            assertTrue(DurableConversation.cancel(log, cmdPending.turnId()));
            String run5 = UUID.randomUUID().toString();
            doneByRun.put(run5, new CompletableFuture<>());
            durable.submit(request(workspace, project, sessionId, run5, "echo cmd", modelB, browsers, plugins, "fp-b"));
            assertEquals("suspended", doneByRun.get(run5).get(30, TimeUnit.SECONDS));
            var echoPending = DurableConversation.taskList(log).get(2);

            String run6 = UUID.randomUUID().toString();
            doneByRun.put(run6, new CompletableFuture<>());
            durable.resume(
                    request(workspace, project, sessionId, run6, "", modelB, browsers, plugins, "fp-b"),
                    echoPending.turnId(),
                    Map.of(echoPending.approvals().get(0).id(), true));
            assertEquals("completed", doneByRun.get(run6).get(45, TimeUnit.SECONDS));
        }
    }

    @Test
    void backendRejectsSameSessionConcurrentChatAndValidatesBeforeReconcileMutatesSessionLog()
            throws Exception {
        Path project = Files.createDirectories(tempDir.resolve("project")).toRealPath();
        Path dataDir = Files.createDirectories(tempDir.resolve("data")).toRealPath();
        CountDownLatch inFlight = new CountDownLatch(1);
        CountDownLatch releaseServer = new CountDownLatch(1);

        var server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/v1/chat/completions", exchange -> {
            inFlight.countDown();
            try {
                releaseServer.await(10, TimeUnit.SECONDS);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
            }
            byte[] sse = (
                    "data: {\"id\":\"1\",\"object\":\"chat.completion.chunk\",\"choices\":[{\"index\":0,\"delta\":{\"role\":\"assistant\",\"content\":\"ok\"},\"finish_reason\":\"stop\"}]}\n\n"
                            + "data: [DONE]\n\n")
                    .getBytes(StandardCharsets.UTF_8);
            exchange.getResponseHeaders().set("Content-Type", "text/event-stream");
            exchange.sendResponseHeaders(200, sse.length);
            exchange.getResponseBody().write(sse);
            exchange.close();
        });
        server.start();

        var out = new ByteArrayOutputStream();
        var backend = new Backend(new PrintStream(out, true, StandardCharsets.UTF_8), dataDir);
        try {
            String projectId = UUID.randomUUID().toString();
            String sessionId = UUID.randomUUID().toString();
            String baseUrl = "http://127.0.0.1:" + server.getAddress().getPort() + "/v1";

            // 1. Start a non-durable chat that stays in flight; concurrent chat on same session must fail
            String run1 = UUID.randomUUID().toString();
            JsonNode firstResp = invoke(backend, out, Map.of(
                    "id", "req-1",
                    "method", "chat",
                    "params", chatParams(projectId, sessionId, run1, project, baseUrl, "ask")));
            assertTrue(firstResp.path("result").asBoolean());
            assertTrue(inFlight.await(5, TimeUnit.SECONDS));

            JsonNode secondResp = invoke(backend, out, Map.of(
                    "id", "req-2",
                    "method", "chat",
                    "params", chatParams(projectId, sessionId, UUID.randomUUID().toString(), project, baseUrl, "ask")));
            assertTrue(secondResp.path("error").asText().contains("已有任务正在执行"), secondResp.toString());

            releaseServer.countDown();

            // 2. Seed an uncertain tool call in a durable session and verify invalid reconcileTask leaves SessionLog untouched
            String reconcileSessionId = UUID.randomUUID().toString();
            String turnId = "turn-uncertain-1";
            Path workspace = Files.createDirectories(dataDir.resolve(projectId));
            var log = ConversationRuntime.openSession(
                    workspace, RuntimeContext.builder().userId("local").sessionId(reconcileSessionId).build());
            new SessionInbox(log).locked(tx -> tx.accept(
                    new SessionInbox.Command("cmd-1", "submit", turnId, List.of(), List.of())));
            var writer = log.acquire("seed-owner", Duration.ofMinutes(1));
            try {
                log.commit(
                        writer,
                        "seed",
                        0,
                        List.of(
                                sessionEvent(1, "inbox/started", turnId, Map.of("commandId", "cmd-1")),
                                sessionEvent(2, "state/checkpoint", turnId, Map.of(
                                        "stateJson", AgentState.builder().build().toJson(),
                                        "projectorVersion", 1)),
                                sessionEvent(3, "tool/dispatch", turnId, Map.of(
                                        "toolCallId", "call-u1",
                                        "name", "edit_file"))));
            } finally {
                log.release(writer);
            }
            long initialSeq = log.head().seq();
            assertTrue(SessionProjection.read(log).uncertainToolCalls().contains("call-u1"));

            // Missing API key -> must fail BEFORE SessionRecovery.reconcile commits anything
            JsonNode badKeyResp = invoke(backend, out, Map.of(
                    "id", "rec-bad-key",
                    "method", "reconcileTask",
                    "params", reconcileParams(projectId, reconcileSessionId, UUID.randomUUID().toString(),
                            turnId, project, baseUrl, "", Map.of("call-u1", "error"))));
            assertFalse(badKeyResp.path("error").asText().isEmpty());
            assertEquals(initialSeq, log.head().seq());
            assertTrue(SessionProjection.read(log).uncertainToolCalls().contains("call-u1"));

            // Incomplete outcomes -> must also fail BEFORE mutating SessionLog
            JsonNode badOutcomeResp = invoke(backend, out, Map.of(
                    "id", "rec-bad-outcomes",
                    "method", "reconcileTask",
                    "params", reconcileParams(projectId, reconcileSessionId, UUID.randomUUID().toString(),
                            turnId, project, baseUrl, "valid-key", Map.of())));
            assertFalse(badOutcomeResp.path("error").asText().isEmpty());
            assertEquals(initialSeq, log.head().seq());
            assertTrue(SessionProjection.read(log).uncertainToolCalls().contains("call-u1"));
        } finally {
            releaseServer.countDown();
            backend.closeResources();
            server.stop(0);
        }
    }

    private static JsonNode invoke(Backend backend, ByteArrayOutputStream out, Map<String, Object> req)
            throws Exception {
        String id = String.valueOf(req.get("id"));
        backend.handle(JSON.valueToTree(req));
        for (String line : out.toString(StandardCharsets.UTF_8).split("\\R")) {
            if (line.isBlank()) continue;
            JsonNode node = JSON.readTree(line);
            if (id.equals(node.path("id").asText())) {
                return node;
            }
        }
        throw new AssertionError("No response found for request id=" + id);
    }

    private static Map<String, Object> chatParams(
            String projectId, String sessionId, String runId, Path project, String baseUrl, String permission) {
        var map = new LinkedHashMap<String, Object>();
        map.put("projectId", projectId);
        map.put("sessionId", sessionId);
        map.put("runId", runId);
        map.put("projectPath", project.toString());
        map.put("provider", "compatible");
        map.put("baseUrl", baseUrl);
        map.put("model", "test-model");
        map.put("key", "test-key");
        map.put("permission", permission);
        map.put("message", "hello");
        return map;
    }

    private static Map<String, Object> reconcileParams(
            String projectId,
            String sessionId,
            String runId,
            String turnId,
            Path project,
            String baseUrl,
            String key,
            Map<String, String> outcomes) {
        var map = new LinkedHashMap<String, Object>();
        map.put("projectId", projectId);
        map.put("sessionId", sessionId);
        map.put("runId", runId);
        map.put("turnId", turnId);
        map.put("projectPath", project.toString());
        map.put("provider", "compatible");
        map.put("baseUrl", baseUrl);
        map.put("model", "test-model");
        map.put("key", key);
        map.put("outcomes", outcomes);
        return map;
    }

    private static ConversationRuntime.Request request(
            Path workspace,
            Path project,
            String sessionId,
            String runId,
            String text,
            Model model,
            BrowserHostRegistry browsers,
            ExternalPluginManager plugins,
            String fingerprint) {
        RuntimeContext context = RuntimeContext.builder()
                .userId("local")
                .sessionId(sessionId)
                .runId(runId)
                .build();
        Msg msg = Msg.builder()
                .role(MsgRole.USER)
                .content(TextBlock.builder().text(text).build())
                .build();
        return new ConversationRuntime.Request(
                workspace,
                project,
                context,
                msg,
                text,
                model,
                model,
                false,
                "durable",
                List.of(),
                plugins,
                browsers,
                false,
                null,
                fingerprint);
    }

    private static SessionEvent sessionEvent(
            long seq, String type, String turnId, Map<String, Object> data) {
        return new SessionEvent(
                1,
                UUID.randomUUID().toString(),
                seq,
                System.currentTimeMillis(),
                type,
                "run-seed",
                turnId,
                true,
                JsonUtils.getJsonCodec().toJson(data));
    }
}
