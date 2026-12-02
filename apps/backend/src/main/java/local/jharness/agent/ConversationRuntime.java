package local.jharness.agent;

import io.agentscope.core.agent.RuntimeContext;
import io.agentscope.core.event.AgentEvent;
import io.agentscope.core.message.Msg;
import io.agentscope.core.message.UserMessage;
import io.agentscope.core.message.ToolResultBlock;
import io.agentscope.core.model.Model;
import io.agentscope.core.session.SessionExecution;
import io.agentscope.core.session.SessionInbox;
import io.agentscope.core.session.SessionKey;
import io.agentscope.core.session.SessionLog;
import io.agentscope.core.session.SessionRecorder;
import io.agentscope.core.session.SessionTurns;
import io.agentscope.core.tool.AgentTool;
import io.agentscope.core.tool.Toolkit;
import io.agentscope.harness.agent.HarnessAgent;
import io.agentscope.harness.agent.session.AgentSession;
import io.agentscope.harness.agent.filesystem.local.LocalFilesystem;
import io.agentscope.harness.agent.session.WorkspaceSessionLogStore;
import io.agentscope.harness.agent.tool.AgentSpawnTool;
import io.agentscope.harness.agent.tools.ToolsConfig;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.time.Duration;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.Callable;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.function.Function;
import java.util.function.Supplier;
import local.jharness.browser.BrowserHostRegistry;
import local.jharness.browser.BrowserSubagent;
import local.jharness.memory.ProjectMemory;
import local.jharness.plugin.ExternalPluginManager;
import reactor.core.Disposable;
import reactor.core.scheduler.Schedulers;

public final class ConversationRuntime implements AutoCloseable {
    static final String AGENT_ID = "jharness";
    @FunctionalInterface
    public interface Listener {
        void event(String runId, String type, Object data);
    }

    public record Request(
            Path workspace, Path project, RuntimeContext context, Msg message, String task,
            Model model, Model auxiliary, boolean autoMemory, String permission,
            List<AgentTool> pluginTools, ExternalPluginManager pluginManager,
            BrowserHostRegistry browsers, boolean browserVision, AutomationStore automations,
            String configFingerprint, BackgroundProcessManager backgroundProcesses, Model compactionModel,
            Path globalSkills, String presetName, String presetInstructions) {
        boolean matchesConfiguration(String fingerprint) {
            return configFingerprint.equals(fingerprint);
        }

        Function<String, WriteReview> writeReviews() {
            Model reviewer = auxiliary;
            return summary -> new WriteReview(reviewer, summary);
        }

        public Request {
            if (configFingerprint == null || configFingerprint.isBlank()) configFingerprint = "";
            if (presetName == null) presetName = "";
            if (presetInstructions == null) presetInstructions = "";
        }

        public Request(
                Path workspace, Path project, RuntimeContext context, Msg message, String task,
                Model model, Model auxiliary, boolean autoMemory, String permission,
                List<AgentTool> pluginTools, ExternalPluginManager pluginManager,
                BrowserHostRegistry browsers, boolean browserVision, AutomationStore automations,
                String configFingerprint, BackgroundProcessManager backgroundProcesses, Model compactionModel,
                Path globalSkills) {
            this(workspace, project, context, message, task, model, auxiliary, autoMemory, permission,
                    pluginTools, pluginManager, browsers, browserVision, automations, configFingerprint,
                    backgroundProcesses, compactionModel, globalSkills, "", "");
        }

        public Request(
                Path workspace, Path project, RuntimeContext context, Msg message, String task,
                Model model, Model auxiliary, boolean autoMemory, String permission,
                List<AgentTool> pluginTools, ExternalPluginManager pluginManager,
                BrowserHostRegistry browsers, boolean browserVision, AutomationStore automations,
                String configFingerprint) {
            this(workspace, project, context, message, task, model, auxiliary, autoMemory, permission,
                    pluginTools, pluginManager, browsers, browserVision, automations, configFingerprint, null,
                    autoMemory ? auxiliary : model, null, "", "");
        }

        public Request(
                Path workspace, Path project, RuntimeContext context, Msg message, String task,
                Model model, Model auxiliary, boolean autoMemory, String permission,
                List<AgentTool> pluginTools, ExternalPluginManager pluginManager,
                BrowserHostRegistry browsers, boolean browserVision, AutomationStore automations) {
            this(workspace, project, context, message, task, model, auxiliary, autoMemory, permission,
                    pluginTools, pluginManager, browsers, browserVision, automations, "");
        }
    }

    private record Approval(
            String runId, DurableApprovalStore store, CompletableFuture<Boolean> decision,
            DurableConversation.Approval browser) {}

    private final Listener listener;
    private final Function<Throwable, String> describeError;
    private final Map<String, Running> runs = new ConcurrentHashMap<>();
    private final Map<String, Approval> approvals = new ConcurrentHashMap<>();
    private final Map<Path, DurableApprovalStore> approvalStores = new HashMap<>();

    /** Grace period after a cooperative interrupt before a run is force-cancelled. */
    private static final Duration INTERRUPT_GRACE = Duration.ofSeconds(10);

    /** Default wait for live turns to settle during application shutdown. */
    private static final Duration SHUTDOWN_BUDGET = Duration.ofSeconds(2);

    /**
     * One live non-durable turn.
     *
     * <p>The turn is admitted into the session inbox exactly like a durable task, so an
     * interrupted reply stays resumable in every permission mode while the interactive approval
     * protocol keeps running in-process.
     */
    private static final class Running {
        private final String runId;
        private final Request request;
        private final HarnessAgent agent;
        private final io.agentscope.core.agent.AgentRun<AgentEvent> run;
        private final ProjectMemory memory;
        private final ProjectCommand command;
        private final AgentSpawnTool spawn;
        private final ConversationEvents events;
        private final SessionLog log;
        private final String turnId;
        private final CompletableFuture<Void> cleanup = new CompletableFuture<>();
        private final AtomicBoolean released = new AtomicBoolean();
        private volatile Disposable subscription;
        private volatile String permission;

        private Running(
                String runId,
                Request request,
                HarnessAgent agent,
                io.agentscope.core.agent.AgentRun<AgentEvent> run,
                ProjectMemory memory,
                ProjectCommand command,
                AgentSpawnTool spawn,
                ConversationEvents events,
                SessionLog log,
                String turnId) {
            this.runId = runId;
            this.request = request;
            this.permission = request.permission();
            this.agent = agent;
            this.run = run;
            this.memory = memory;
            this.command = command;
            this.spawn = spawn;
            this.events = events;
            this.log = log;
            this.turnId = turnId;
        }

        /** Terminal status of the admitted turn, independent of the reactive signal. */
        private String turnStatus(String fallback) {
            if (!fallback.startsWith("ON_")) return fallback;
            try {
                var turn = SessionTurns.read(log).turns().stream()
                        .filter(value -> value.turnId().equals(turnId))
                        .reduce((first, second) -> second)
                        .orElse(null);
                if (turn != null && turn.status() != null && !turn.status().isBlank())
                    return turn.status();
            } catch (RuntimeException ignored) {
                // Fall back to the reactive completion signal.
            }
            return fallback;
        }

        private void cancelSubagents() {
            if (spawn == null) return;
            try {
                spawn.cancelAllSubagents();
            } catch (RuntimeException ignored) {
                // A failing child is already terminal for cancellation purposes.
            }
        }

        private void closeSubagents() {
            if (spawn == null) return;
            try {
                spawn.close();
            } catch (RuntimeException ignored) {
                // Child resources are best-effort; the parent run still terminates.
            }
        }
    }

    public ConversationRuntime(Listener listener, Function<Throwable, String> describeError) {
        this.listener = listener;
        this.describeError = describeError;
    }

    public void start(Request request) throws Exception {
        String runId = request.context().getRunId();
        String permission = request.permission();
        if (!List.of("ask", "assist", "full", "create", "plan").contains(permission)) {
            throw new IllegalArgumentException("无效的审批模式。");
        }
        var approvalStore = approvalStore(request.workspace());
        var checkpoints = new ProjectCheckpointStore(request.workspace(), request.project());
        var reports = new TaskReportStore(request.workspace());
        ApprovedOperation requireApproval = (operation, path, before, after, deniedMessage, action) ->
                executeApproved(runId, approvalStore, operation, path, before, after, deniedMessage, action);
        Supplier<String> activePermission = () -> {
            var live = runs.get(runId);
            return live != null ? live.permission : permission;
        };
        ApprovedOperation operationGate = (operation, path, before, after, deniedMessage, action) ->
                "full".equals(activePermission.get())
                        ? action.get()
                        : requireApproval.run(operation, path, before, after, deniedMessage, action);
        var review = request.writeReviews().apply(request.task());
        var writeGate = new ApprovedOperation() {
            @Override
            public ToolResultBlock run(
                    String operation,
                    String path,
                    String before,
                    String after,
                    String deniedMessage,
                    Supplier<ToolResultBlock> action) {
                return executeWrite(
                        runId,
                        request.context().getSessionId(),
                        activePermission,
                        review,
                        requireApproval,
                        checkpoints,
                        operation,
                        path,
                        before,
                        after,
                        deniedMessage,
                        List.of(new ProjectCheckpointStore.Target(path, !"delete_file".equals(operation))),
                        action);
            }

            @Override
            public ToolResultBlock runBatch(
                    String operation,
                    String displayPath,
                    String before,
                    String after,
                    String deniedMessage,
                    List<ProjectCheckpointStore.Target> targets,
                    Supplier<ToolResultBlock> action) {
                return executeWrite(
                        runId,
                        request.context().getSessionId(),
                        activePermission,
                        review,
                        requireApproval,
                        checkpoints,
                        operation,
                        displayPath,
                        before,
                        after,
                        deniedMessage,
                        targets,
                        action);
            }
        };
        Running running = null;
        try {
            var tools = new ConversationToolkit(request, this, reports, writeGate, operationGate,
                    () -> runId, activePermission, (tool, project) -> PluginToolApproval.forMode(tool, "ask",
                            (operation, path, before, after, denied, action) -> "full".equals(activePermission.get())
                                    ? action.get() : requireApproval.run(operation, path, before, after, denied, action)),
                    listener);
            var assembled = tools.build(listener, ignored -> {}, () -> runId, writeGate, operationGate);
            var agent = assembled.agent();
            var events = assembled.events();
            var execContext = withSubagentDefaults(request.context());
            if (permission.equals("plan")) agent.enterPlanMode(execContext);
            var input = List.of(request.message());
            var log = admit(request, runId, execContext, input);
            var run = agent.prepareRun(input, execContext);
            running = new Running(runId, request, agent, run, assembled.memory(), tools.command, assembled.spawn(), events, log,
                    execContext.get(SessionRecorder.TURN_ID_KEY) instanceof String turn
                            ? turn
                            : turnIdFor(runId));
            var live = running;
            synchronized (runs) {
                if (runs.putIfAbsent(runId, live) != null) {
                    throw new IllegalArgumentException("任务已启动。");
                }
            }
            live.subscription = run.stream()
                    .subscribeOn(Schedulers.boundedElastic())
                    .doFinally(signal -> release(live, signal.name()))
                    .subscribe(
                            event -> events.publish(runId, event),
                            error -> listener.event(runId, "error",
                                    Map.of("message", describeError.apply(error))));
        } catch (Exception error) {
            if (running != null) release(running, "FAILED");
            throw error;
        }
    }

    /**
     * Admits the turn into the session inbox so the reply survives a restart in every mode.
     *
     * <p>The inbox command is the durable record that this run exists; {@link SessionExecution}
     * makes the agent core write {@code inbox/started}, the turn boundaries and the terminal
     * status, and release the writer lease when the run settles.
     */
    private static SessionLog admit(
            Request request, String runId, RuntimeContext execContext, List<Msg> input)
            throws Exception {
        var log = openSession(request.workspace(), request.context());
        String turnId = turnIdFor(runId);
        var command = new SessionInbox.Command(runId, "submit", turnId, input, List.of());
        new SessionInbox(log).locked(tx -> {
            var latest = SessionTurns.read(log).latest();
            if (latest != null && !latest.ended()) {
                throw new IllegalStateException("请先继续当前会话中未完成的任务。");
            }
            tx.accept(command);
            return null;
        });
        execContext.put(SessionRecorder.TURN_ID_KEY, turnId);
        execContext.put(SessionExecution.CONTEXT_KEY, new SessionExecution(log, command));
        return log;
    }

    private static String turnIdFor(String runId) {
        return UUID.nameUUIDFromBytes(("turn:" + runId).getBytes(StandardCharsets.UTF_8)).toString();
    }

    private void release(Running running, String status) {
        if (!running.released.compareAndSet(false, true)) return;
        try {
            closeRun(running, status);
        } finally {
            runs.remove(running.runId, running);
            running.cleanup.complete(null);
        }
    }

    private void closeRun(Running running, String status) {
        cancelApprovals(running.runId);
        running.cancelSubagents();
        try {
            running.request.browsers().stop(running.runId);
        } catch (RuntimeException ignored) {
            // The browser host already refuses new work for a finished run.
        }
        try {
            running.command.close();
        } finally {
            try {
                running.closeSubagents();
                running.agent.close();
            } finally {
                try {
                    running.memory.close();
                } finally {
                    String terminal = running.turnStatus(status);
                    runs.remove(running.runId, running);
                    listener.event(running.runId, "done", Map.of("status", terminal));
                }
            }
        }
    }

    void registerBrowser(Toolkit toolkit, Request request, TaskReportStore reports, Supplier<String> run, Supplier<String> permission) throws IOException {
        var store = approvalStore(request.workspace());
        toolkit.registerTool(new BrowserSubagent(request.browsers(), request.workspace().getFileName().toString(),
                request.context().getSessionId(), run, permission, request.model(), request.browserVision(),
                reports, (id, operation, origin, after) -> {
                    String key = requestApproval(id, store, operation, origin, "", after,
                            () -> request.browsers().operating(id));
                    if (key == null) return false;
                    try { store.complete(key); }
                    catch (IOException failure) { throw new IllegalStateException("无法记录浏览器审批",failure); }
                    return request.browsers().operating(id);
                }, (id, data) -> listener.event(id,"browser",data)));
    }

    static HarnessAgent.Builder builder(Request request, Toolkit toolkit) throws Exception {
        return builder(request, toolkit, new ProjectMemory(request.workspace()));
    }

    static HarnessAgent.Builder builder(Request request, Toolkit toolkit, ProjectMemory memory) throws Exception {
        return builder(request, toolkit, memory, ProjectSubagents.Gates.readOnly(request));
    }

    static HarnessAgent.Builder builder(
            Request request, Toolkit toolkit, ProjectMemory memory, ProjectSubagents.Gates gates)
            throws Exception {
        return ConversationToolkit.builder(request, toolkit, memory, gates);
    }

    static void registerArtifactTool(Toolkit toolkit, Request request, TaskReportStore reports,
            Supplier<String> runId) {
        ConversationToolkit.registerArtifactTool(toolkit, request, reports, runId);
    }

    static ToolsConfig allowedTools(Request request) {
        return ConversationToolkit.allowedTools(request);
    }

    /**
     * Stops one running subagent inside this conversation.
     *
     * @param runId the parent run that owns the subagent, when known; null scans every live run
     * @param subagentId child session id or its full {@code parent/role/session} event source path
     */
    public boolean stopSubagent(String runId, String subagentId) {
        if (subagentId == null || subagentId.isBlank()) return false;
        if (runId != null && !runId.isBlank()) {
            var running = runs.get(runId);
            var stopped = running == null || running.spawn == null
                    ? null : running.spawn.cancelSubagent(subagentId);
            if (stopped != null) {
                running.events.cancelSubagent(runId, stopped.sourcePath());
                return true;
            }
            return false;
        }
        for (var running : runs.values()) {
            var stopped = running.spawn == null ? null : running.spawn.cancelSubagent(subagentId);
            if (stopped != null) {
                running.events.cancelSubagent(running.runId, stopped.sourcePath());
                return true;
            }
        }
        return false;
    }

    /** Every live subagent across this backend process, for the control plane and diagnostics. */
    public List<Map<String, Object>> liveSubagents() {
        var result = new ArrayList<Map<String, Object>>();
        for (var running : runs.values()) {
            if (running.spawn == null) continue;
            for (var active : running.spawn.activeSubagents()) {
                result.add(Map.of(
                        "id", active.sourcePath(),
                        "childId", active.childSessionId(),
                        "role", active.agentId(),
                        "label", active.label() == null ? "" : active.label(),
                        "runId", running.runId));
            }
        }
        return List.copyOf(result);
    }

    static RuntimeContext withSubagentDefaults(RuntimeContext context) {
        return RuntimeContext.builder(context)
                .put(AgentSpawnTool.CTX_EXPOSE_TO_USER, false)
                .put(AgentSpawnTool.CTX_FORCE_SYNC, true)
                .put(AgentSpawnTool.CTX_FORCE_SYNC_TIMEOUT_SECONDS, 600)
                .build();
    }

    static WorkspaceSessionLogStore store(Path workspace) {
        return new WorkspaceSessionLogStore(new LocalFilesystem(workspace));
    }

    public static SessionLog openSession(Path workspace, RuntimeContext context) {
        return store(workspace).open(new SessionKey(context.getUserId(), AGENT_ID, context.getSessionId()), context);
    }

    private synchronized DurableApprovalStore approvalStore(Path workspace) throws IOException {
        Path key = workspace.toAbsolutePath().normalize();
        var store = approvalStores.get(key);
        if (store == null) {
            store = new DurableApprovalStore(key);
            // Recover previous-process approvals before any run can add records to this workspace.
            store.recoverInterrupted();
            approvalStores.put(key, store);
        }
        return store;
    }

    public List<DurableApprovalStore.ApprovalRecord> listApprovals(Path workspace) throws IOException {
        return approvalStore(workspace).list();
    }

    /**
     * Builds the interactive approval gate for a run owned by another control plane.
     *
     * <p>{@link DurableConversation} owns its runs, so the tool-level "is this run still alive?"
     * check cannot use this runtime's run map. Everything else — the durable approval record, the
     * {@code approval}/{@code approval-end} events, the {@code approve} RPC and the pending-approval
     * cancellation on stop — is the exact same channel a live non-durable turn uses.
     *
     * @param workspace session workspace that stores the durable approval records
     * @param runIds resolves the current run identity at call time
     * @param active reports whether the owning run may still execute side effects
     */
    public ApprovedOperation approvalGate(
            Path workspace, Supplier<String> runIds, java.util.function.BooleanSupplier active)
            throws IOException {
        var store = approvalStore(workspace);
        return (operation, path, before, after, deniedMessage, action) -> {
            String runId = runIds.get();
            if (runId == null || runId.isBlank()) return ToolResultBlock.error(deniedMessage);
            String id = requestApproval(runId, store, operation, path, before, after, active);
            if (id == null) return ToolResultBlock.error(deniedMessage);
            if (!active.getAsBoolean()) {
                cancelBeforeExecution(store, id);
                return ToolResultBlock.error(deniedMessage);
            }
            var result = action.get();
            if (!Thread.currentThread().isInterrupted()) {
                try {
                    store.complete(id);
                } catch (IOException error) {
                    listener.event(runId, "error", Map.of("message", "工具已返回，无法保存审批处理结果。"));
                }
            }
            return result;
        };
    }

    /** Cancels every approval this runtime is still holding for one run. */
    public void cancelRunApprovals(String runId) {
        if (runId != null && !runId.isBlank()) cancelApprovals(runId);
    }

    public boolean dismissApproval(Path workspace, String id) throws IOException {
        return approvalStore(workspace).dismiss(id);
    }

    public <T> T whileIdle(Callable<T> action) throws Exception {
        synchronized (runs) {
            if (!runs.isEmpty()) throw new IllegalStateException("请在当前任务结束后编辑记忆。");
            return action.call();
        }
    }

    public boolean changePermission(String runId, String projectId, String sessionId, String mode) {
        var live = runs.get(runId);
        var modes = List.of("ask", "assist", "full");
        if (live == null || !modes.contains(live.permission) || !modes.contains(mode)) return false;
        if (!sessionId.equals(live.request.context().getSessionId())
                || !projectId.equals(live.request.workspace().getFileName().toString()))
            throw new IllegalArgumentException("任务不属于所选会话。");
        synchronized (live) {
            if (live.released.get()) return false;
            DurableConversation.recordPermission(live.log, live.turnId, mode);
            live.permission = mode;
            return true;
        }
    }

    public boolean steer(String runId, String message) {
        var live = runs.get(runId);
        if (live == null || live.released.get()) return false;
        if (message.isBlank() || message.length() > 16000)
            throw new IllegalArgumentException("补充指令需要在 16,000 字符以内。");
        AgentSession.acceptSteering(live.log, live.turnId, runId, List.of(new UserMessage(message.strip())));
        return true;
    }

    public void stop(String runId) {
        var running = runs.get(runId);
        if (running == null) {
            cancelApprovals(runId);
            return;
        }
        interrupt(running.run);
        cancelApprovals(runId);
        running.events.cancelAllSubagents(runId);
        running.cancelSubagents();
        running.command.cancelRunning();
        forceCancelLater(running);
    }

    /**
     * Interrupts every live turn and waits for the terminal records to land.
     *
     * <p>A settling turn writes {@code turn/interrupted} and releases the session writer lease.
     * Callers that own an application shutdown window must pass a budget that fits inside it, so
     * the next start does not have to wait out a lease left behind by a killed process.
     */
    public void shutdown(Duration budget) {
        var snapshot = List.copyOf(runs.values());
        for (var running : snapshot) {
            if (running.released.get()) continue;
            cancelApprovals(running.runId);
            running.events.cancelAllSubagents(running.runId);
            running.cancelSubagents();
            running.command.cancelRunning();
            interrupt(running.run);
        }
        long deadline = System.nanoTime()
                + Math.max(0L, budget == null ? 0L : budget.toNanos());
        for (var running : snapshot) {
            long remaining = deadline - System.nanoTime();
            if (remaining <= 0) break;
            try {
                // The terminal signal precedes doFinally, which reads the journal one last time.
                running.cleanup.get(remaining, TimeUnit.NANOSECONDS);
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
                break;
            } catch (ExecutionException | TimeoutException ignored) {
                // The run already settled or the budget expired; release() still owns cleanup.
            }
        }
        for (var running : snapshot) {
            if (runs.containsKey(running.runId)) {
                Disposable subscription = running.subscription;
                if (subscription != null) subscription.dispose();
            }
        }
    }

    private static void interrupt(io.agentscope.core.agent.AgentRun<AgentEvent> run) {
        try {
            run.interrupt();
        } catch (RuntimeException ignored) {
            run.cancel();
        }
    }

    /** Guarantees termination when a cooperative interrupt cannot reach a blocked tool call. */
    private static void forceCancelLater(Running running) {
        Schedulers.boundedElastic()
                .schedule(
                        () -> {
                            if (running.released.get()) return;
                            try {
                                running.run.cancel();
                            } catch (RuntimeException ignored) {
                                // Nothing further can be done for an already terminal run.
                            }
                        },
                        INTERRUPT_GRACE.toSeconds(),
                        TimeUnit.SECONDS);
    }

    @Override
    public void close() {
        shutdown(SHUTDOWN_BUDGET);
        for (var running : List.copyOf(runs.values())) {
            Disposable subscription = running.subscription;
            if (subscription != null) subscription.dispose();
        }
    }

    List<DurableConversation.Approval> browserApprovals(String runId) {
        return approvals.values().stream().filter(item -> runId.equals(item.runId())
                && item.browser() != null && !item.decision().isDone()).map(Approval::browser).toList();
    }

    public boolean approve(String runId, String approvalId, boolean allow) {
        var approval = approvals.get(approvalId);
        if (approval == null || !approval.runId().equals(runId)) return false;
        try {
            if (!approval.store().decide(approvalId, allow)) return false;
            return approval.decision().complete(allow);
        } catch (IOException error) {
            return false;
        }
    }

    private void cancelApprovals(String runId) {
        approvals.entrySet().stream()
                .filter(entry -> entry.getValue().runId().equals(runId))
                .forEach(entry -> {
                    var approval = entry.getValue();
                    try {
                        approval.store().cancelPending(entry.getKey());
                    } catch (IOException ignored) {
                        // A later startup recovery will surface the unresolved state.
                    }
                    approval.decision().complete(false);
                });
    }

    private boolean isRunning(String runId) {
        var live = runs.get(runId);
        return live != null && !live.released.get();
    }

    private ToolResultBlock executeWrite(
            String runId,
            String sessionId,
            Supplier<String> permission,
            WriteReview review,
            ApprovedOperation requireApproval,
            ProjectCheckpointStore checkpoints,
            String operation,
            String path,
            String before,
            String after,
            String deniedMessage,
            List<ProjectCheckpointStore.Target> targets,
            Supplier<ToolResultBlock> action) {
        if (!isRunning(runId)) return ToolResultBlock.error(deniedMessage);
        Supplier<ToolResultBlock> checkpointed =
                () -> checkpoints.runBatch(sessionId, runId, operation, targets, action);
        if ("full".equals(permission.get())) return checkpointed.get();
        if ("assist".equals(permission.get())) {
            listener.event(runId, "review", Map.of("path", path, "decision", "PENDING"));
            var decision = review.assess(operation, path, before, after);
            if (!isRunning(runId)) return ToolResultBlock.error(deniedMessage);
            listener.event(runId, "review", Map.of("path", path, "decision", decision.name()));
            if (decision == WriteReview.Decision.APPROVE && "assist".equals(permission.get())) return checkpointed.get();
            if (decision == WriteReview.Decision.DENY) return ToolResultBlock.error(deniedMessage);
        }
        return requireApproval.run(operation, path, before, after, deniedMessage, checkpointed);
    }

    private ToolResultBlock executeApproved(
            String runId,
            DurableApprovalStore store,
            String operation,
            String path,
            String before,
            String after,
            String deniedMessage,
            Supplier<ToolResultBlock> action) {
        String id = requestApproval(runId, store, operation, path, before, after, () -> isRunning(runId));
        if (id == null) return ToolResultBlock.error(deniedMessage);
        if (!isRunning(runId)) {
            cancelBeforeExecution(store, id);
            return ToolResultBlock.error(deniedMessage);
        }
        var result = action.get();
        if (!Thread.currentThread().isInterrupted()) {
            try {
                store.complete(id);
            } catch (IOException error) {
                listener.event(runId, "error", Map.of("message", "工具已返回，无法保存审批处理结果。"));
            }
        }
        return result;
    }

    private String requestApproval(
            String runId,
            DurableApprovalStore store,
            String operation,
            String path,
            String before,
            String after, java.util.function.BooleanSupplier active) {
        String id = UUID.randomUUID().toString();
        boolean allowed = false;
        try {
            store.add(id, runId, operation, path, before, after);
            var browser = operation.startsWith("browser_")
                    ? new DurableConversation.Approval(id,operation,path,before,after) : null;
            var approval = new Approval(runId, store, new CompletableFuture<>(),browser);
            approvals.put(id, approval);
            if (!active.getAsBoolean()) return null;
            listener.event(runId, "approval", Map.of("id", id, "operation", operation, "path", path,
                    "before", before, "after", after));
            allowed = approval.decision().get(10, TimeUnit.MINUTES);
            return allowed ? id : null;
        } catch (IOException error) {
            listener.event(
                    runId,
                    "error",
                    Map.of("message", "无法持久化审批请求，已拒绝执行有副作用的操作。"));
            return null;
        } catch (InterruptedException error) {
            Thread.currentThread().interrupt();
            return null;
        } catch (ExecutionException | TimeoutException error) {
            return null;
        } finally {
            approvals.remove(id);
            if (!allowed) cancelBeforeExecution(store, id);
            listener.event(runId, "approval-end", Map.of("id", id));
        }
    }

    private static void cancelBeforeExecution(DurableApprovalStore store, String id) {
        try {
            store.cancelBeforeExecution(id);
        } catch (IOException ignored) {
            // A later startup recovery will surface the unresolved state.
        }
    }
}
