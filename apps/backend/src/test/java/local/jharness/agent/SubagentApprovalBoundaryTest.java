package local.jharness.agent;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

import io.agentscope.core.agent.RuntimeContext;
import io.agentscope.core.message.ContentBlock;
import io.agentscope.core.message.Msg;
import io.agentscope.core.message.MsgRole;
import io.agentscope.core.message.TextBlock;
import io.agentscope.core.message.ToolResultBlock;
import io.agentscope.core.message.ToolUseBlock;
import io.agentscope.core.model.ChatResponse;
import io.agentscope.core.model.GenerateOptions;
import io.agentscope.core.model.Model;
import io.agentscope.core.model.ToolSchema;
import io.agentscope.core.session.SessionEvent;
import io.agentscope.core.session.SessionInbox;
import io.agentscope.core.session.SessionKey;
import io.agentscope.core.session.SessionLog;
import io.agentscope.core.util.JsonUtils;
import io.agentscope.harness.agent.filesystem.local.LocalFilesystem;
import io.agentscope.harness.agent.session.WorkspaceSessionLogStore;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.TimeUnit;
import local.jharness.browser.BrowserHostRegistry;
import local.jharness.plugin.ExternalPluginManager;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import reactor.core.publisher.Flux;

/**
 * Regression coverage for the phase-four review finding that subagents could bypass approvals.
 *
 * <p>A {@code worker} write and a {@code verifier} command must reach the same live approval
 * channel the parent turn uses — including in {@code durable} sessions and in every session that
 * was resumed after a restart — and a denial must never touch the project.
 */
class SubagentApprovalBoundaryTest {
    @TempDir Path tempDir;

    @Test
    void durableWorkerWritesAndVerifierCommandsWaitForApproval() throws Exception {
        Path project = Files.createDirectories(tempDir.resolve("project")).toRealPath();
        Path workspace = Files.createDirectories(tempDir.resolve("workspace")).toRealPath();
        Files.writeString(project.resolve("README.md"), "# Fixture\n");

        var allowed = runDurableSession(project, workspace, true, "durable");
        assertTrue(allowed.approvals().stream().anyMatch(item -> "create_file".equals(item.get("operation"))),
                "a durable subagent write must ask the user: " + allowed.approvals());
        assertTrue(allowed.approvals().stream().anyMatch(item -> "run_command".equals(item.get("operation"))),
                "a durable subagent command must ask the user: " + allowed.approvals());
        assertEquals("WORKER-WROTE", Files.readString(project.resolve("Worker.txt")));
        assertTrue(Files.exists(project.resolve("VERIFIER-RAN.txt")),
                "an approved subagent command must execute");
        assertTrue(new ProjectCheckpointStore(workspace, project).list(allowed.sessionId()).stream()
                        .anyMatch(item -> "Worker.txt".equals(item.path())),
                "an approved subagent write must still be checkpointed");

        var denied = runDurableSession(project, workspace, false, "durable");
        assertTrue(denied.approvals().size() >= 2, denied.approvals().toString());
        assertFalse(Files.exists(project.resolve("Denied.txt")),
                "a denied subagent write must not create a file");
        assertFalse(Files.exists(project.resolve("DENIED-RAN.txt")),
                "a denied subagent command must not execute");
        assertTrue(new ProjectCheckpointStore(workspace, project).list(denied.sessionId()).stream()
                        .noneMatch(item -> "Denied.txt".equals(item.path())),
                "a denied write must not be checkpointed");
    }

    @Test
    void resumedAssistSessionReviewsSubagentWritesWithTheOriginalTask() throws Exception {
        Path project = Files.createDirectories(tempDir.resolve("assist-project")).toRealPath();
        Path workspace = Files.createDirectories(tempDir.resolve("assist-workspace")).toRealPath();
        Files.writeString(project.resolve("README.md"), "# Fixture\n");
        var reviewPrompts = new CopyOnWriteArrayList<String>();

        var result = resumeAssistSession(project, workspace, "ORIGINAL-REVIEW-INTENT", "APPROVE", reviewPrompts);
        assertEquals("WORKER-WROTE", Files.readString(project.resolve("Worker.txt")));
        assertFalse(reviewPrompts.isEmpty(), "assist writes must be reviewed");
        for (String prompt : reviewPrompts) {
            assertTrue(prompt.contains("ORIGINAL-REVIEW-INTENT"),
                    "the review must receive the original task text, not an empty string: " + prompt);
        }
        assertTrue(new ProjectCheckpointStore(workspace, project).list(result.sessionId()).stream()
                        .anyMatch(item -> "Worker.txt".equals(item.path())));

        var denied = resumeAssistSession(
                project, workspace, "ORIGINAL-REVIEW-INTENT", "DENY", new CopyOnWriteArrayList<>());
        assertFalse(Files.exists(project.resolve("BlockedWorker.txt")),
                "a denied review must block the subagent write");
        assertTrue(denied.approvals().isEmpty(),
                "a denied review must not fall through to a user approval: " + denied.approvals());
    }

    @Test
    void askSessionSubagentWritesStillAskTheUser() throws Exception {
        Path project = Files.createDirectories(tempDir.resolve("ask-project")).toRealPath();
        Path workspace = Files.createDirectories(tempDir.resolve("ask-workspace")).toRealPath();
        Files.writeString(project.resolve("README.md"), "# Fixture\n");

        var denied = runDurableSession(project, workspace, false, "ask");
        assertTrue(denied.approvals().stream().anyMatch(item -> "create_file".equals(item.get("operation"))),
                "an ask-mode subagent write needs a user decision: " + denied.approvals());
        assertFalse(Files.exists(project.resolve("Denied.txt")));
    }

    @Test
    void durableFullSessionAutoApprovesSubagentWritesAndCommands() throws Exception {
        Path project = Files.createDirectories(tempDir.resolve("full-project")).toRealPath();
        Path workspace = Files.createDirectories(tempDir.resolve("full-workspace")).toRealPath();
        Files.writeString(project.resolve("README.md"), "# Fixture\n");

        var result = runDurableSession(project, workspace, false, "full");
        assertTrue(result.approvals().isEmpty(),
                "a durable full-access session must auto-approve writes and commands: " + result.approvals());
        assertEquals("WORKER-WROTE", Files.readString(project.resolve("Denied.txt")));
        assertTrue(Files.exists(project.resolve("DENIED-RAN.txt")),
                "a durable full-access subagent command must execute without prompting");
    }

    // ------------------------------------------------------------------
    // Harness
    // ------------------------------------------------------------------

    private record SessionResult(
            String sessionId, List<Map<String, Object>> approvals, List<Map<String, Object>> events) {}

    private SessionResult runDurableSession(
            Path project, Path workspace, boolean approve, String permission) throws Exception {
        String sessionId = UUID.randomUUID().toString();
        String runId = UUID.randomUUID().toString();
        String writeName = approve ? "Worker.txt" : "Denied.txt";
        String commandFile = approve ? "VERIFIER-RAN.txt" : "DENIED-RAN.txt";
        var approvals = new CopyOnWriteArrayList<Map<String, Object>>();
        var events = new CopyOnWriteArrayList<Map<String, Object>>();
        var done = new ConcurrentHashMap<String, CompletableFuture<String>>();
        done.put(runId, new CompletableFuture<>());
        var conversations = new ConversationRuntime(
                (id, type, data) -> {
                    if (!(data instanceof Map<?, ?> map)) return;
                    var copy = new LinkedHashMap<String, Object>();
                    map.forEach((key, value) -> copy.put(String.valueOf(key), value));
                    events.add(Map.of("event", type, "runId", id, "data", copy));
                    if ("approval".equals(type)) {
                        copy.put("runId", id);
                        approvals.add(copy);
                    }
                },
                Throwable::getMessage);
        var durable = new DurableConversation(
                (id, type, data) -> {
                    if ("done".equals(type) && data instanceof Map<?, ?> map) {
                        var future = done.get(id);
                        if (future != null) future.complete(String.valueOf(map.get("status")));
                    }
                },
                Throwable::getMessage,
                conversations);
        var approver = new Thread(() -> {
            long deadline = System.currentTimeMillis() + 120_000L;
            while (System.currentTimeMillis() < deadline) {
                for (var approval : List.copyOf(approvals)) {
                    conversations.approve(
                            String.valueOf(approval.get("runId")),
                            String.valueOf(approval.get("id")),
                            approve);
                }
                try {
                    Thread.sleep(25);
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                    return;
                }
            }
        });
        approver.setDaemon(true);
        try (conversations;
                var browsers = new BrowserHostRegistry(tempDir);
                var plugins = new ExternalPluginManager(tempDir.resolve("plugins"))) {
            Model model = delegationModel(writeName, commandFile);
            approver.start();
            durable.submit(request(workspace, project, sessionId, runId, model, model, browsers,
                    plugins, permission, "durable subagent boundary"));
            assertEquals("completed", done.get(runId).get(120, TimeUnit.SECONDS), events.toString());
            return new SessionResult(sessionId, List.copyOf(approvals), List.copyOf(events));
        } finally {
            durable.close();
            approver.interrupt();
        }
    }

    /** Seeds a persisted {@code assist} turn, then resumes it and lets the worker write once. */
    private SessionResult resumeAssistSession(
            Path project,
            Path workspace,
            String taskText,
            String reviewDecision,
            List<String> reviewPrompts)
            throws Exception {
        String sessionId = UUID.randomUUID().toString();
        var context = RuntimeContext.builder().userId("local").sessionId(sessionId).build();
        var store = new WorkspaceSessionLogStore(new LocalFilesystem(workspace));
        var log = store.open(new SessionKey("local", "jharness", sessionId), context);
        String turnId = "turn-1";
        var input = Msg.builder()
                .id("input-1")
                .role(MsgRole.USER)
                .content(TextBlock.builder().text(taskText).build())
                .metadata(Map.of(
                        "jharnessDisplay", taskText,
                        DurableConversation.PERMISSION_METADATA, "assist"))
                .build();
        new SessionInbox(log).locked(tx -> tx.accept(
                new SessionInbox.Command("command-1", "submit", turnId, List.of(input), List.of())));
        long seq = log.head().seq();
        var writer = log.acquire("dead-run", Duration.ofMinutes(1));
        log.commit(writer, "seed", seq, List.of(
                event(seq + 1, "inbox/started", turnId, "dead-run",
                        Map.of("commandId", "command-1", "kind", "submit")),
                event(seq + 2, "run/start", turnId, "dead-run",
                        Map.of("executionRunId", "dead-run", "coverage", "adapter_chunks")),
                event(seq + 3, "turn/start", turnId, "dead-run", Map.of("turnId", turnId)),
                event(seq + 4, "input/received", turnId, "dead-run",
                        Map.of("messages", List.of(input)))));
        log.release(writer);

        String runId = UUID.randomUUID().toString();
        String targetName = "APPROVE".equals(reviewDecision) ? "Worker.txt" : "BlockedWorker.txt";
        var approvals = new CopyOnWriteArrayList<Map<String, Object>>();
        var done = new ConcurrentHashMap<String, CompletableFuture<String>>();
        done.put(runId, new CompletableFuture<>());
        var conversations = new ConversationRuntime((id, type, data) -> {
            if ("approval".equals(type) && data instanceof Map<?, ?> map) {
                var copy = new LinkedHashMap<String, Object>();
                map.forEach((key, value) -> copy.put(String.valueOf(key), value));
                approvals.add(copy);
            }
        }, Throwable::getMessage);
        var durable = new DurableConversation(
                (id, type, data) -> {
                    if ("done".equals(type) && data instanceof Map<?, ?> map) {
                        var future = done.get(id);
                        if (future != null) future.complete(String.valueOf(map.get("status")));
                    }
                },
                Throwable::getMessage,
                conversations);
        try (conversations;
                var browsers = new BrowserHostRegistry(tempDir);
                var plugins = new ExternalPluginManager(tempDir.resolve("plugins"))) {
            Model childModel = workerOnlyModel(targetName);
            Model reviewer = new Model() {
                @Override
                public String getModelName() {
                    return "reviewer";
                }

                @Override
                public Flux<ChatResponse> stream(
                        List<Msg> messages, List<ToolSchema> tools, GenerateOptions options) {
                    reviewPrompts.add(messages.stream()
                            .map(Msg::getTextContent)
                            .filter(java.util.Objects::nonNull)
                            .reduce("", (left, right) -> left + "\n" + right));
                    return Flux.just(ChatResponse.builder()
                            .content(List.of(TextBlock.builder().text(reviewDecision).build()))
                            .build());
                }
            };
            durable.resume(
                    request(workspace, project, sessionId, runId, childModel, reviewer, browsers,
                            plugins, "assist", taskText),
                    turnId,
                    Map.of());
            done.get(runId).get(120, TimeUnit.SECONDS);
            return new SessionResult(sessionId, List.copyOf(approvals), List.of());
        } finally {
            durable.close();
        }
    }

    /** Main model delegates to worker + verifier; children act once and then summarise. */
    private static Model delegationModel(String writeName, String commandFile) {
        return new Model() {
            @Override
            public String getModelName() {
                return "delegation-model";
            }

            @Override
            public Flux<ChatResponse> stream(
                    List<Msg> messages, List<ToolSchema> tools, GenerateOptions options) {
                String flat = flatten(messages);
                long results = messages.stream()
                        .mapToLong(message -> message.getContentBlocks(ToolResultBlock.class).size())
                        .sum();
                if (flat.contains("你是 JHarness 的受控实现子代理")) {
                    if (results == 0) {
                        return Flux.just(ChatResponse.builder()
                                .content(List.of(new ToolUseBlock(
                                        "worker-write",
                                        "create_file",
                                        Map.of("path", writeName, "content", "WORKER-WROTE"),
                                        "{\"path\":\"" + writeName
                                                + "\",\"content\":\"WORKER-WROTE\"}",
                                        Map.of())))
                                .build());
                    }
                    return Flux.just(ChatResponse.builder()
                            .content(List.of(TextBlock.builder().text("worker done").build()))
                            .build());
                }
                if (flat.contains("你是 JHarness 的验证子代理")) {
                    if (results == 0) {
                        String command = "Set-Content " + commandFile + " RAN";
                        return Flux.just(ChatResponse.builder()
                                .content(List.of(new ToolUseBlock(
                                        "verify-run",
                                        "run_command",
                                        Map.of("command", command),
                                        "{\"command\":\"" + command + "\"}",
                                        Map.of())))
                                .build());
                    }
                    return Flux.just(ChatResponse.builder()
                            .content(List.of(TextBlock.builder().text("verifier done").build()))
                            .build());
                }
                if (results == 0) {
                    return Flux.just(ChatResponse.builder()
                            .content(List.of(
                                    new ToolUseBlock(
                                            "spawn-worker",
                                            "agent_spawn",
                                            Map.of("agent_id", "worker", "task", "write the file"),
                                            "{\"agent_id\":\"worker\",\"task\":\"write the file\"}",
                                            Map.of()),
                                    new ToolUseBlock(
                                            "spawn-verifier",
                                            "agent_spawn",
                                            Map.of("agent_id", "verifier", "task", "run the check"),
                                            "{\"agent_id\":\"verifier\",\"task\":\"run the check\"}",
                                            Map.of())))
                            .build());
                }
                return Flux.just(ChatResponse.builder()
                        .content(List.of(TextBlock.builder().text("delegation complete").build()))
                        .build());
            }
        };
    }

    /** Resumed model: delegates once to {@code worker}, which writes exactly one file. */
    private static Model workerOnlyModel(String targetName) {
        return new Model() {
            @Override
            public String getModelName() {
                return "assist-resume-model";
            }

            @Override
            public Flux<ChatResponse> stream(
                    List<Msg> messages, List<ToolSchema> tools, GenerateOptions options) {
                String flat = flatten(messages);
                long results = messages.stream()
                        .mapToLong(message -> message.getContentBlocks(ToolResultBlock.class).size())
                        .sum();
                if (flat.contains("你是 JHarness 的受控实现子代理")) {
                    if (results == 0) {
                        return Flux.just(ChatResponse.builder()
                                .content(List.of(new ToolUseBlock(
                                        "worker-write",
                                        "create_file",
                                        Map.of("path", targetName, "content", "WORKER-WROTE"),
                                        "{\"path\":\"" + targetName
                                                + "\",\"content\":\"WORKER-WROTE\"}",
                                        Map.of())))
                                .build());
                    }
                    return Flux.just(ChatResponse.builder()
                            .content(List.of(TextBlock.builder().text("worker done").build()))
                            .build());
                }
                if (results == 0) {
                    return Flux.just(ChatResponse.builder()
                            .content(List.of(new ToolUseBlock(
                                    "spawn-worker",
                                    "agent_spawn",
                                    Map.of("agent_id", "worker", "task", "write " + targetName),
                                    "{\"agent_id\":\"worker\",\"task\":\"write it\"}",
                                    Map.of())))
                            .build());
                }
                return Flux.just(ChatResponse.builder()
                        .content(List.of(TextBlock.builder().text("RESUMED-COMPLETE").build()))
                        .build());
            }
        };
    }

    private static ConversationRuntime.Request request(
            Path workspace,
            Path project,
            String sessionId,
            String runId,
            Model model,
            Model auxiliary,
            BrowserHostRegistry browsers,
            ExternalPluginManager plugins,
            String permission,
            String text) {
        RuntimeContext context = RuntimeContext.builder()
                .userId("local")
                .sessionId(sessionId)
                .runId(runId)
                .build();
        Msg msg = Msg.builder()
                .id(runId)
                .role(MsgRole.USER)
                .content(TextBlock.builder().text(text).build())
                .metadata(Map.of(
                        "jharnessDisplay", text,
                        DurableConversation.PERMISSION_METADATA, permission))
                .build();
        return new ConversationRuntime.Request(
                workspace,
                project,
                context,
                msg,
                text,
                model,
                auxiliary,
                false,
                permission,
                List.of(),
                plugins,
                browsers,
                false,
                null,
                "fp-" + permission);
    }

    private static SessionEvent event(
            long seq, String type, String turnId, String runId, Map<String, Object> data) {
        return new SessionEvent(
                1,
                UUID.randomUUID().toString(),
                seq,
                System.currentTimeMillis(),
                type,
                runId,
                turnId,
                true,
                JsonUtils.getJsonCodec().toJson(data));
    }

    private static String flatten(List<Msg> messages) {
        var parts = new ArrayList<String>();
        for (Msg msg : messages) {
            if (msg.getTextContent() != null) parts.add(msg.getTextContent());
            for (ContentBlock block : msg.getContent()) {
                if (block instanceof ToolResultBlock result && result.getOutput() != null) {
                    for (ContentBlock out : result.getOutput()) {
                        if (out instanceof TextBlock text && text.getText() != null) {
                            parts.add(text.getText());
                        }
                    }
                }
            }
        }
        return String.join("\n", parts);
    }

}
