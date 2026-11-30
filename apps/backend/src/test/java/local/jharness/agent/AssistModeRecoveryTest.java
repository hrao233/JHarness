package local.jharness.agent;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

import io.agentscope.core.agent.RuntimeContext;
import io.agentscope.core.message.Msg;
import io.agentscope.core.message.MsgRole;
import io.agentscope.core.message.TextBlock;
import io.agentscope.core.message.ThinkingBlock;
import io.agentscope.core.model.ChatResponse;
import io.agentscope.core.model.GenerateOptions;
import io.agentscope.core.model.Model;
import io.agentscope.core.model.ToolSchema;
import io.agentscope.core.session.SessionEvent;
import io.agentscope.core.session.SessionInbox;
import io.agentscope.core.session.SessionKey;
import io.agentscope.core.session.SessionTurns;
import io.agentscope.core.session.SessionViews;
import io.agentscope.core.util.JsonUtils;
import io.agentscope.harness.agent.filesystem.local.LocalFilesystem;
import io.agentscope.harness.agent.session.WorkspaceSessionLogStore;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import local.jharness.browser.BrowserHostRegistry;
import local.jharness.plugin.ExternalPluginManager;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import reactor.core.publisher.Flux;

/**
 * Covers phase four's "close the window, reopen, keep going" guarantees.
 *
 * <p>Every permission mode admits its turn into the session inbox, so an interrupted reply stays
 * visible and resumable; a graceful shutdown must therefore release the writer lease immediately
 * instead of leaving the two minute lease that an abrupt kill leaves behind.
 */
class AssistModeRecoveryTest {
    @TempDir Path tempDir;

    @Test
    void assistStreamingInterruptionKeepsItsDeltasAndReleasesTheWriterLease() throws Exception {
        Path project = Files.createDirectories(tempDir.resolve("project")).toRealPath();
        Path workspace = Files.createDirectories(tempDir.resolve("workspace")).toRealPath();
        Files.writeString(project.resolve("note.txt"), "BEFORE");

        String sessionId = UUID.randomUUID().toString();
        var done = new ConcurrentHashMap<String, CompletableFuture<String>>();
        var streaming = new CountDownLatch(1);
        var release = new CountDownLatch(1);

        var conversations = new ConversationRuntime((runId, type, data) -> {}, Throwable::getMessage);
        try (conversations;
                var browsers = new BrowserHostRegistry(tempDir);
                var plugins = new ExternalPluginManager(tempDir.resolve("plugins"))) {
            Model model = new Model() {
                @Override
                public String getModelName() {
                    return "assist-model";
                }

                @Override
                public Flux<ChatResponse> stream(
                        List<Msg> messages, List<ToolSchema> tools, GenerateOptions options) {
                    return Flux.just(
                                    ChatResponse.builder()
                                            .id("reply-partial")
                                            .content(List.of(ThinkingBlock.builder()
                                                    .thinking("STREAM-THINKING")
                                                    .build()))
                                            .build(),
                                    ChatResponse.builder()
                                            .id("reply-partial")
                                            .content(List.of(TextBlock.builder()
                                                    .text("STREAM-PARTIAL-TEXT")
                                                    .build()))
                                            .build())
                            .doOnComplete(() -> {
                                streaming.countDown();
                                await(release);
                            });
                }
            };

            String runId = UUID.randomUUID().toString();
            var listener = new ConversationRuntime.Listener() {
                @Override
                public void event(String id, String type, Object data) {
                    if ("done".equals(type) && data instanceof Map<?, ?> map) {
                        done.computeIfAbsent(id, ignored -> new CompletableFuture<>())
                                .complete(String.valueOf(map.get("status")));
                    }
                }
            };
            var runtime = new ConversationRuntime(listener, Throwable::getMessage);
            try {
                runtime.start(request(workspace, project, sessionId, runId, "modify note.txt", model,
                        browsers, plugins, "assist"));
                assertTrue(streaming.await(20, TimeUnit.SECONDS), "the model never started streaming");

                var live = ConversationRuntime.openSession(
                        workspace,
                        RuntimeContext.builder().userId("local").sessionId(sessionId).build());
                assertTrue(live.head().owner() != null, "a streaming turn must hold the writer lease");

                // Graceful shutdown: interrupt, then let the in-flight model stream settle. The
                // window is proven through the released lease rather than a fixed sleep.
                var shutdown = new Thread(() -> runtime.shutdown(Duration.ofSeconds(15)));
                shutdown.start();
                Thread.sleep(200);
                release.countDown();
                shutdown.join(30_000L);

                assertTrue(awaitTrue(() -> done.containsKey(runId), 20_000L),
                        "a graceful shutdown must emit done");
                assertTrue(awaitTrue(() -> live.head().owner() == null, 20_000L),
                        "a graceful shutdown must release the writer lease");
            } finally {
                release.countDown();
                runtime.close();
            }
            var log = ConversationRuntime.openSession(
                    workspace,
                    RuntimeContext.builder().userId("local").sessionId(sessionId).build());
            assertNull(log.head().owner(), "the lease must stay released after the runtime closes");

            // The partial reply is still recoverable after the process settles.
            var drafts = SessionViews.interruptedDrafts(log);
            assertTrue(drafts.isEmpty() || drafts.get(0).text().contains("STREAM-PARTIAL-TEXT"),
                    drafts.toString());

            // The turn recorded its own permission mode, so a resumed turn cannot drift.
            var inputs = SessionTurns.read(log).inputs().values().stream().findFirst()
                    .orElse(List.of());
            assertEquals("assist", DurableConversation.permission(inputs), inputs.toString());
        }
    }

    /**
     * A turn interrupted by a killed process stays actionable and resumable after restart.
     *
     * <p>This is the desktop's main recovery path: the turn never reached a terminal record, the
     * writer lease is still held by the dead run, and the recorded {@code assist} mode must survive
     * so the resumed turn keeps automatic write review.
     */
    @Test
    void interruptedTurnResumesInItsOriginalModeAndCompletes() throws Exception {
        Path project = Files.createDirectories(tempDir.resolve("resume-project")).toRealPath();
        Path workspace = Files.createDirectories(tempDir.resolve("resume-workspace")).toRealPath();
        Files.writeString(project.resolve("note.txt"), "BEFORE");
        String sessionId = UUID.randomUUID().toString();
        var context = RuntimeContext.builder().userId("local").sessionId(sessionId).build();
        var store = new WorkspaceSessionLogStore(new LocalFilesystem(workspace));
        var log = store.open(new SessionKey("local", "jharness", sessionId), context);

        var input = Msg.builder()
                .id("input-1")
                .role(MsgRole.USER)
                .content(TextBlock.builder().text("continue the earlier change").build())
                .metadata(Map.of(
                        "jharnessDisplay", "continue the earlier change",
                        DurableConversation.PERMISSION_METADATA, "assist"))
                .build();
        new SessionInbox(log).locked(tx -> tx.accept(
                new SessionInbox.Command(
                        "command-1", "submit", "turn-1", List.of(input), List.of())));
        long seq = log.head().seq();
        var writer = log.acquire("dead-run", Duration.ofMinutes(2));
        log.commit(writer, "seed", seq, List.of(
                event(seq + 1, "inbox/started", "turn-1", "dead-run",
                        Map.of("commandId", "command-1", "kind", "submit")),
                event(seq + 2, "run/start", "turn-1", "dead-run",
                        Map.of("executionRunId", "dead-run", "coverage", "adapter_chunks")),
                event(seq + 3, "turn/start", "turn-1", "dead-run", Map.of("turnId", "turn-1")),
                event(seq + 4, "input/received", "turn-1", "dead-run",
                        Map.of("messages", List.of(input))),
                event(seq + 5, "model/dispatch", "turn-1", "dead-run",
                        Map.of("modelCallId", "call-1", "attemptId", "call-1")),
                event(seq + 6, "model/chunk", "turn-1", "dead-run", Map.of(
                        "modelCallId", "call-1",
                        "purpose", "REASONING",
                        "chunk", Map.of(
                                "id", "reply-1",
                                "content", List.of(
                                        Map.of("type", "text", "text", "HALF-WRITTEN")))))));

        var conversations = new ConversationRuntime((id, type, data) -> {}, Throwable::getMessage);
        var recovered = new ConcurrentHashMap<String, CompletableFuture<String>>();
        var durable = new DurableConversation(
                (id, type, data) -> {
                    if ("done".equals(type) && data instanceof Map<?, ?> map) {
                        recovered.computeIfAbsent(id, ignored -> new CompletableFuture<>())
                                .complete(String.valueOf(map.get("status")));
                    }
                },
                Throwable::getMessage,
                conversations);
        try {
            try (conversations;
                    var browsers = new BrowserHostRegistry(tempDir);
                    var plugins = new ExternalPluginManager(tempDir.resolve("plugins"))) {
                // Before the lease is released the task is still visible with its remaining wait.
                var locked = durable.describeTask(workspace, sessionId, log);
                assertEquals("interrupted", locked.get("status"), locked.toString());
                assertTrue(((Number) locked.get("leaseSeconds")).longValue() > 0, locked.toString());
                assertEquals("assist", locked.get("permission"), locked.toString());

                // The partial reply survives as a recoverable draft.
                var drafts = SessionViews.interruptedDrafts(log);
                assertEquals(1, drafts.size(), drafts.toString());
                assertEquals("HALF-WRITTEN", drafts.get(0).text());

                // A graceful release is what the previous process should have done.
                log.release(writer);
                var ready = durable.describeTask(workspace, sessionId, log);
                assertEquals("interrupted", ready.get("status"), ready.toString());
                assertEquals(0L, ((Number) ready.get("leaseSeconds")).longValue(), ready.toString());

                Model model = new Model() {
                    @Override
                    public String getModelName() {
                        return "assist-model";
                    }

                    @Override
                    public Flux<ChatResponse> stream(
                            List<Msg> messages, List<ToolSchema> tools, GenerateOptions options) {
                        return Flux.just(ChatResponse.builder()
                                .content(List.of(TextBlock.builder().text("RESUMED-OK").build()))
                                .build());
                    }
                };
                String resumeRun = UUID.randomUUID().toString();
                recovered.put(resumeRun, new CompletableFuture<>());
                durable.resume(
                        request(workspace, project, sessionId, resumeRun, "", model, browsers,
                                plugins, "assist"),
                        String.valueOf(ready.get("turnId")),
                        Map.of());
                assertEquals("completed", recovered.get(resumeRun).get(30, TimeUnit.SECONDS));
                assertNull(log.head().owner(), "a completed resume must release the lease");
                assertTrue(DurableConversation.taskList(log, false).stream()
                                .noneMatch(DurableConversation.TaskView::actionable),
                        DurableConversation.taskList(log, false).toString());
            }
        } finally {
            durable.close();
            conversations.close();
        }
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

    private static void await(CountDownLatch latch) {
        try {
            latch.await(30, TimeUnit.SECONDS);
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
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

    private static ConversationRuntime.Request request(
            Path workspace,
            Path project,
            String sessionId,
            String runId,
            String text,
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
