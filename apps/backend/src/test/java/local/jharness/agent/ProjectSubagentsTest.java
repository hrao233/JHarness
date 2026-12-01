package local.jharness.agent;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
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
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import local.jharness.browser.BrowserHostRegistry;
import local.jharness.plugin.ExternalPluginManager;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import reactor.core.publisher.Flux;

/**
 * Verifies the built-in {@code verifier} and {@code worker} roles stay inside the parent boundary.
 *
 * <p>Both roles reuse the parent turn's approval gate, checkpoints and reports instead of building
 * their own, so a subagent can run real builds or write real files only along the exact path the
 * parent mode allows — and plan mode removes every mutating tool from the child entirely.
 */
class ProjectSubagentsTest {
    @TempDir Path tempDir;

    @Test
    void clampsConfiguredSubagentLimit() {
        assertEquals(4, ProjectSubagents.concurrentLimit(RuntimeContext.builder().build()));
        assertEquals(1, ProjectSubagents.concurrentLimit(RuntimeContext.builder().put("jharness.subagentLimit", -5).build()));
        assertEquals(8, ProjectSubagents.concurrentLimit(RuntimeContext.builder().put("jharness.subagentLimit", 99).build()));
        assertEquals(6, ProjectSubagents.concurrentLimit(RuntimeContext.builder().put("jharness.subagentLimit", 6).build()));
    }

    @Test
    void verifierAndWorkerReuseTheParentApprovalCheckpointAndReportBoundary() throws Exception {
        Path project = Files.createDirectories(tempDir.resolve("project")).toRealPath();
        Path workspace = Files.createDirectories(tempDir.resolve("workspace")).toRealPath();
        String sessionId = UUID.randomUUID().toString();
        String runId = UUID.randomUUID().toString();

        var approvals = new CopyOnWriteArrayList<Map<String, Object>>();
        var subagentEvents = new CopyOnWriteArrayList<Map<String, Object>>();
        var childTools = new CopyOnWriteArrayList<List<String>>();
        var done = new CompletableFuture<String>();
        var commandOutput = new CopyOnWriteArrayList<String>();

        Model model = new Model() {
            @Override
            public String getModelName() {
                return "subagent-model";
            }

            @Override
            public Flux<ChatResponse> stream(
                    List<Msg> messages, List<ToolSchema> tools, GenerateOptions options) {
                String flat = flatten(messages);
                List<String> toolNames = tools == null
                        ? List.of()
                        : tools.stream().map(ToolSchema::getName).toList();
                boolean verifier = flat.contains("你是 JHarness 的验证子代理");
                boolean worker = flat.contains("你是 JHarness 的受控实现子代理");
                if (verifier || worker) childTools.add(toolNames);
                long results = messages.stream()
                        .mapToLong(message -> message.getContentBlocks(ToolResultBlock.class).size())
                        .sum();

                if (verifier) {
                    if (results == 0) {
                        return Flux.just(ChatResponse.builder()
                                .content(List.of(new ToolUseBlock(
                                        "verify-cmd",
                                        "run_command",
                                        Map.of("command", "Write-Output VERIFIER-OK"),
                                        "{\"command\":\"Write-Output VERIFIER-OK\"}",
                                        Map.of())))
                                .build());
                    }
                    commandOutput.addAll(messages.stream()
                            .flatMap(message -> message.getContentBlocks(ToolResultBlock.class).stream())
                            .map(block -> block.getOutput() == null
                                    ? ""
                                    : block.getOutput().stream()
                                            .filter(TextBlock.class::isInstance)
                                            .map(TextBlock.class::cast)
                                            .map(TextBlock::getText)
                                            .reduce("", String::concat))
                            .toList());
                    return Flux.just(ChatResponse.builder()
                            .content(List.of(TextBlock.builder()
                                    .text("VERIFIER-SUMMARY: build ok")
                                    .build()))
                            .build());
                }
                if (worker) {
                    if (results == 0) {
                        return Flux.just(ChatResponse.builder()
                                .content(List.of(new ToolUseBlock(
                                        "worker-write",
                                        "create_file",
                                        Map.of("path", "Worker.txt", "content", "WORKER-WROTE"),
                                        "{\"path\":\"Worker.txt\",\"content\":\"WORKER-WROTE\"}",
                                        Map.of())))
                                .build());
                    }
                    return Flux.just(ChatResponse.builder()
                            .content(List.of(TextBlock.builder()
                                    .text("WORKER-SUMMARY: wrote Worker.txt")
                                    .build()))
                            .build());
                }

                if (results == 0) {
                    var spawnVerifier = new ToolUseBlock(
                            "spawn-verifier",
                            "agent_spawn",
                            Map.of("agent_id", "verifier", "task", "run the build"),
                            "{\"agent_id\":\"verifier\",\"task\":\"run the build\"}",
                            Map.of());
                    var spawnWorker = new ToolUseBlock(
                            "spawn-worker",
                            "agent_spawn",
                            Map.of("agent_id", "worker", "task", "write Worker.txt"),
                            "{\"agent_id\":\"worker\",\"task\":\"write Worker.txt\"}",
                            Map.of());
                    return Flux.just(ChatResponse.builder()
                            .content(List.of(spawnVerifier, spawnWorker))
                            .build());
                }
                return Flux.just(ChatResponse.builder()
                        .content(List.of(TextBlock.builder().text("delegation complete").build()))
                        .build());
            }
        };

        var conversations = new ConversationRuntime((id, type, data) -> {
            if (data instanceof Map<?, ?> map) {
                if ("approval".equals(type)) approvals.add(cast(map));
                if (type.startsWith("subagent-")) subagentEvents.add(cast(map));
                if ("done".equals(type)) done.complete(String.valueOf(map.get("status")));
            }
        }, Throwable::getMessage);
        try (conversations;
                var browsers = new BrowserHostRegistry(tempDir);
                var plugins = new ExternalPluginManager(tempDir.resolve("plugins"))) {
            conversations.start(request(workspace, project, sessionId, runId, model, browsers,
                    plugins, "full"));
            var observer = new Thread(() -> {
                long deadline = System.currentTimeMillis() + 20_000L;
                while (System.currentTimeMillis() < deadline) {
                    for (var approval : List.copyOf(approvals)) {
                        conversations.approve(
                                runId, String.valueOf(approval.get("id")), true);
                    }
                    try {
                        Thread.sleep(25);
                    } catch (InterruptedException interrupted) {
                        Thread.currentThread().interrupt();
                        return;
                    }
                }
            });
            observer.setDaemon(true);
            observer.start();
            done.get(60, TimeUnit.SECONDS);

            // The verifier's command ran only after the parent approval gate allowed it.
            assertTrue(approvals.stream().anyMatch(item -> "run_command".equals(item.get("operation"))),
                    approvals.toString());
            assertTrue(commandOutput.stream().anyMatch(text -> text.contains("VERIFIER-OK")),
                    commandOutput.toString());

            // The worker's write went through the shared checkpoint store.
            assertEquals("WORKER-WROTE", Files.readString(project.resolve("Worker.txt")));
            var checkpoints = new ProjectCheckpointStore(workspace, project).list(sessionId);
            assertTrue(checkpoints.stream().anyMatch(item -> "Worker.txt".equals(item.path())),
                    checkpoints.toString());

            // Role, progress and terminal records reached the desktop protocol.
            assertTrue(subagentEvents.stream().anyMatch(item -> "subagent-start".equals(item.get("event"))
                    || "verifier".equals(item.get("role"))), subagentEvents.toString());
            assertTrue(subagentEvents.stream().anyMatch(item -> "verifier".equals(item.get("role"))),
                    subagentEvents.toString());
            assertTrue(subagentEvents.stream().anyMatch(item -> "worker".equals(item.get("role"))),
                    subagentEvents.toString());
            assertTrue(subagentEvents.stream().anyMatch(item -> "run_command".equals(item.get("name"))),
                    "a subagent tool step must be reported: " + subagentEvents);
            assertTrue(subagentEvents.stream().anyMatch(item -> "SUCCESS".equals(item.get("status"))),
                    subagentEvents.toString());

            // Both roles were limited to the tools their contract allows.
            var verifierTools = childTools.stream()
                    .filter(names -> names.contains("run_command") && !names.contains("create_file"))
                    .findFirst().orElse(List.of());
            assertTrue(verifierTools.contains("read_file"), childTools.toString());
            assertFalse(verifierTools.contains("create_file"), childTools.toString());
            var workerTools = childTools.stream()
                    .filter(names -> names.contains("create_file")).findFirst().orElse(List.of());
            assertTrue(workerTools.contains("edit_file"), childTools.toString());
        }
    }

    @Test
    void planModeRemovesEveryMutatingSubagentTool() throws Exception {
        Path project = Files.createDirectories(tempDir.resolve("plan-project")).toRealPath();
        Path workspace = Files.createDirectories(tempDir.resolve("plan-workspace")).toRealPath();
        String sessionId = UUID.randomUUID().toString();
        String runId = UUID.randomUUID().toString();
        var childTools = new CopyOnWriteArrayList<List<String>>();
        var done = new CompletableFuture<String>();

        Model model = new Model() {
            @Override
            public String getModelName() {
                return "plan-subagent-model";
            }

            @Override
            public Flux<ChatResponse> stream(
                    List<Msg> messages, List<ToolSchema> tools, GenerateOptions options) {
                String flat = flatten(messages);
                List<String> names = tools == null
                        ? List.of()
                        : tools.stream().map(ToolSchema::getName).toList();
                long results = messages.stream()
                        .mapToLong(message -> message.getContentBlocks(ToolResultBlock.class).size())
                        .sum();
                if (flat.contains("你是 JHarness 的受控实现子代理")) {
                    childTools.add(names);
                    if (results == 0) {
                        return Flux.just(ChatResponse.builder()
                                .content(List.of(new ToolUseBlock(
                                        "worker-write",
                                        "create_file",
                                        Map.of("path", "Forbidden.txt", "content", "nope"),
                                        "{\"path\":\"Forbidden.txt\",\"content\":\"nope\"}",
                                        Map.of())))
                                .build());
                    }
                    return Flux.just(ChatResponse.builder()
                            .content(List.of(TextBlock.builder().text("worker blocked").build()))
                            .build());
                }
                if (flat.contains("你是 JHarness 的验证子代理")) {
                    childTools.add(names);
                    return Flux.just(ChatResponse.builder()
                            .content(List.of(TextBlock.builder().text("verifier read-only").build()))
                            .build());
                }
                if (results == 0) {
                    return Flux.just(ChatResponse.builder()
                            .content(List.of(
                                    new ToolUseBlock(
                                            "spawn-worker",
                                            "agent_spawn",
                                            Map.of("agent_id", "worker", "task", "write a file"),
                                            "{\"agent_id\":\"worker\",\"task\":\"write a file\"}",
                                            Map.of()),
                                    new ToolUseBlock(
                                            "spawn-verifier",
                                            "agent_spawn",
                                            Map.of("agent_id", "verifier", "task", "check the build"),
                                            "{\"agent_id\":\"verifier\",\"task\":\"check the build\"}",
                                            Map.of())))
                            .build());
                }
                return Flux.just(ChatResponse.builder()
                        .content(List.of(TextBlock.builder().text("plan checked").build()))
                        .build());
            }
        };

        var conversations = new ConversationRuntime((id, type, data) -> {
            if ("done".equals(type) && data instanceof Map<?, ?> map) {
                done.complete(String.valueOf(map.get("status")));
            }
        }, Throwable::getMessage);
        try (conversations;
                var browsers = new BrowserHostRegistry(tempDir);
                var plugins = new ExternalPluginManager(tempDir.resolve("plugins"))) {
            compositions(conversations, workspace, project, sessionId, runId, model, browsers, plugins);
            done.get(60, TimeUnit.SECONDS);

            assertFalse(Files.exists(project.resolve("Forbidden.txt")),
                    "plan mode must refuse subagent writes");
            assertFalse(childTools.isEmpty(), "both subagent roles must have been spawned");
            for (var names : childTools) {
                assertFalse(names.contains("create_file"), names.toString());
                assertFalse(names.contains("edit_file"), names.toString());
                assertFalse(names.contains("apply_patch"), names.toString());
                assertFalse(names.contains("run_command"), names.toString());
                assertTrue(names.contains("read_file"), names.toString());
            }
        }
    }

    /**
     * Stopping the parent conversation stops its running subagents instead of leaving orphaned
     * child model calls behind.
     */
    @Test
    void stoppingTheParentCascadesToRunningSubagents() throws Exception {
        Path project = Files.createDirectories(tempDir.resolve("stop-project")).toRealPath();
        Path workspace = Files.createDirectories(tempDir.resolve("stop-workspace")).toRealPath();
        String sessionId = UUID.randomUUID().toString();
        String runId = UUID.randomUUID().toString();
        var childStarted = new java.util.concurrent.CountDownLatch(1);
        var done = new CompletableFuture<String>();
        var started = new java.util.concurrent.atomic.AtomicBoolean();

        Model model = new Model() {
            @Override
            public String getModelName() {
                return "stop-subagent-model";
            }

            @Override
            public Flux<ChatResponse> stream(
                    List<Msg> messages, List<ToolSchema> tools, GenerateOptions options) {
                String flat = flatten(messages);
                if (flat.contains("你是 JHarness 的验证子代理")) {
                    childStarted.countDown();
                    // A long child call that must be torn down when the parent is stopped.
                    return Flux.concat(
                                    Flux.just(ChatResponse.builder()
                                            .content(List.of(TextBlock.builder()
                                                    .text("child still working")
                                                    .build()))
                                            .build()),
                                    Flux.never())
                            .doOnCancel(childStarted::countDown);
                }
                if (!started.getAndSet(true)) {
                    return Flux.just(ChatResponse.builder()
                            .content(List.of(new ToolUseBlock(
                                    "spawn-verifier",
                                    "agent_spawn",
                                    Map.of("agent_id", "verifier", "task", "long build"),
                                    "{\"agent_id\":\"verifier\",\"task\":\"long build\"}",
                                    Map.of())))
                            .build());
                }
                return Flux.just(ChatResponse.builder()
                        .content(List.of(TextBlock.builder().text("done").build()))
                        .build());
            }
        };

        var conversations = new ConversationRuntime((id, type, data) -> {
            if ("done".equals(type) && data instanceof Map<?, ?> map) {
                done.complete(String.valueOf(map.get("status")));
            }
        }, Throwable::getMessage);
        try (conversations;
                var browsers = new BrowserHostRegistry(tempDir);
                var plugins = new ExternalPluginManager(tempDir.resolve("plugins"))) {
            conversations.start(request(workspace, project, sessionId, runId, model, browsers,
                    plugins, "full"));
            assertTrue(childStarted.await(30, TimeUnit.SECONDS), "the subagent never started");
            assertTrue(awaitTrue(() -> !conversations.liveSubagents().isEmpty(), 10_000L),
                    "the running subagent must be visible before the stop");

            conversations.stop(runId);
            done.get(60, TimeUnit.SECONDS);
            assertTrue(awaitTrue(() -> conversations.liveSubagents().isEmpty(), 15_000L),
                    "stopping the parent must stop its subagents: "
                            + conversations.liveSubagents());
        }
    }

    private void compositions(
            ConversationRuntime runtime,
            Path workspace,
            Path project,
            String sessionId,
            String runId,
            Model model,
            BrowserHostRegistry browsers,
            ExternalPluginManager plugins) throws Exception {
        runtime.start(request(workspace, project, sessionId, runId, model, browsers, plugins, "plan"));
    }

    /**
     * Stopping one subagent kills its running command and closes its card immediately.
     *
     * <p>A cancelled child's {@code AgentEndEvent} never reaches the parent stream, so the backend
     * must publish the terminal {@code subagent-end} itself; otherwise the desktop card would stay
     * on "running" and the PowerShell child would keep running until its timeout.
     */
    @Test
    void stoppingOneSubagentKillsItsCommandAndEmitsCancelledCard() throws Exception {
        Path project = Files.createDirectories(tempDir.resolve("stop-one-project")).toRealPath();
        Path workspace = Files.createDirectories(tempDir.resolve("stop-one-workspace")).toRealPath();
        Files.writeString(project.resolve("README.md"), "# Fixture\n");
        String sessionId = UUID.randomUUID().toString();
        String runId = UUID.randomUUID().toString();
        Path pidFile = project.resolve("verifier.pid");
        var approvals = new java.util.concurrent.CopyOnWriteArrayList<Map<String, Object>>();
        var subagentStarts = new java.util.concurrent.CopyOnWriteArrayList<Map<String, Object>>();
        var subagentEnds = new java.util.concurrent.CopyOnWriteArrayList<Map<String, Object>>();
        var done = new CompletableFuture<String>();
        var started = new java.util.concurrent.atomic.AtomicBoolean();

        Model model = new Model() {
            @Override
            public String getModelName() {
                return "stop-one-model";
            }

            @Override
            public Flux<ChatResponse> stream(
                    List<Msg> messages, List<ToolSchema> tools, GenerateOptions options) {
                String flat = flatten(messages);
                long results = messages.stream()
                        .mapToLong(message -> message.getContentBlocks(ToolResultBlock.class).size())
                        .sum();
                if (flat.contains("你是 JHarness 的验证子代理")) {
                    if (results == 0) {
                        String script = "$p = Start-Process powershell -WindowStyle Hidden"
                                + " -ArgumentList '-NoProfile -Command Start-Sleep 45' -PassThru;"
                                + " Set-Content verifier.pid $p.Id; Wait-Process -Id $p.Id";
                        return Flux.just(ChatResponse.builder()
                                .content(List.of(new ToolUseBlock(
                                        "verify-long",
                                        "run_command",
                                        Map.of("command", script),
                                        "{\"command\":\"long\"}",
                                        Map.of())))
                                .build());
                    }
                    return Flux.just(ChatResponse.builder()
                            .content(List.of(TextBlock.builder().text("verifier finished").build()))
                            .build());
                }
                if (!started.getAndSet(true)) {
                    return Flux.just(ChatResponse.builder()
                            .content(List.of(new ToolUseBlock(
                                    "spawn-verifier",
                                    "agent_spawn",
                                    Map.of("agent_id", "verifier", "task", "run the long build"),
                                    "{\"agent_id\":\"verifier\",\"task\":\"run the long build\"}",
                                    Map.of())))
                            .build());
                }
                return Flux.just(ChatResponse.builder()
                        .content(List.of(TextBlock.builder().text("parent done").build()))
                        .build());
            }
        };

        var conversations = new ConversationRuntime((id, type, data) -> {
            if (!(data instanceof Map<?, ?> map)) return;
            var copy = new java.util.LinkedHashMap<String, Object>();
            map.forEach((key, value) -> copy.put(String.valueOf(key), value));
            if ("approval".equals(type)) {
                copy.put("runId", id);
                approvals.add(copy);
            }
            if ("subagent-start".equals(type)) subagentStarts.add(copy);
            if ("subagent-end".equals(type)) subagentEnds.add(copy);
            if ("done".equals(type)) done.complete(String.valueOf(map.get("status")));
        }, Throwable::getMessage);
        try (conversations;
                var browsers = new BrowserHostRegistry(tempDir);
                var plugins = new ExternalPluginManager(tempDir.resolve("plugins"))) {
            // Approve the verifier's command as the desktop would.
            var approver = new Thread(() -> {
                long deadline = System.currentTimeMillis() + 60_000L;
                while (System.currentTimeMillis() < deadline) {
                    for (var approval : List.copyOf(approvals)) {
                        conversations.approve(
                                String.valueOf(approval.get("runId")),
                                String.valueOf(approval.get("id")),
                                true);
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
            approver.start();
            conversations.start(request(workspace, project, sessionId, runId, model, browsers,
                    plugins, "full"));

            long pid = 0;
            for (int attempt = 0; attempt < 600 && pid <= 0; attempt++) {
                if (Files.isRegularFile(pidFile)) {
                    try {
                        pid = Long.parseLong(Files.readString(pidFile).strip());
                    } catch (NumberFormatException ignored) {
                        pid = 0;
                    }
                }
                if (pid <= 0) Thread.sleep(50);
            }
            assertTrue(pid > 0, "the verifier command never started");
            assertFalse(subagentStarts.isEmpty(), "the subagent card must have started");
            String source = String.valueOf(subagentStarts.get(0).get("id"));
            assertTrue(awaitTrue(() -> !conversations.liveSubagents().isEmpty(), 10_000L),
                    "the running subagent must be listed before the stop");

            assertFalse(conversations.stopSubagent("other-run", source),
                    "a child cannot be stopped through another run");
            assertTrue(conversations.stopSubagent(runId, source),
                    "stopping the listed subagent must succeed");
            long childPid = pid;
            assertTrue(awaitTrue(() -> processGone(childPid), 20_000L),
                    "stopping the subagent must kill its PowerShell child");
            assertTrue(awaitTrue(() -> subagentEnds.stream()
                            .anyMatch(item -> "CANCELLED".equals(item.get("status"))), 20_000L),
                    "a manual stop must publish subagent-end CANCELLED: " + subagentEnds);
            var card = subagentEnds.stream()
                    .filter(item -> "CANCELLED".equals(item.get("status")))
                    .findFirst().orElseThrow();
            assertEquals(source, String.valueOf(card.get("id")));
            assertEquals("verifier", String.valueOf(card.get("role")));
            assertTrue(((Number) card.get("durationMs")).longValue() >= 0, card.toString());
            assertTrue(awaitTrue(() -> conversations.liveSubagents().isEmpty(), 10_000L),
                    "a stopped subagent must disappear from the live list");
            // Wait for the parent turn to settle so the cancelled child agent is fully closed.
            assertTrue(done.get(60, TimeUnit.SECONDS) != null,
                    "the parent turn must still settle after a subagent stop");
        }
    }

    private static boolean awaitTrue(java.util.function.BooleanSupplier condition, long millis) {
        long deadline = System.currentTimeMillis() + millis;
        while (System.currentTimeMillis() < deadline) {
            if (condition.getAsBoolean()) return true;
            try {
                Thread.sleep(25);
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
                return condition.getAsBoolean();
            }
        }
        return condition.getAsBoolean();
    }

    private static boolean processGone(long pid) {
        try {
            return ProcessHandle.of(pid).map(handle -> !handle.isAlive()).orElse(true);
        } catch (RuntimeException error) {
            return true;
        }
    }

    private static Map<String, Object> cast(Map<?, ?> map) {
        var result = new LinkedHashMap<String, Object>();
        map.forEach((key, value) -> result.put(String.valueOf(key), value));
        return result;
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

    private static ConversationRuntime.Request request(
            Path workspace,
            Path project,
            String sessionId,
            String runId,
            Model model,
            BrowserHostRegistry browsers,
            ExternalPluginManager plugins,
            String permission) {
        RuntimeContext context = RuntimeContext.builder()
                .userId("local")
                .sessionId(sessionId)
                .runId(runId)
                .build();
        Msg msg = Msg.builder()
                .id(runId)
                .role(MsgRole.USER)
                .content(TextBlock.builder().text("delegate the work").build())
                .build();
        return new ConversationRuntime.Request(
                workspace,
                project,
                context,
                msg,
                "delegate the work",
                model,
                model,
                false,
                permission,
                List.of(),
                plugins,
                browsers,
                false,
                null,
                "fp-" + permission);
    }
}
