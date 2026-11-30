package local.jharness.agent;

import io.agentscope.core.event.AgentEvent;
import io.agentscope.core.event.AgentResultEvent;
import io.agentscope.core.agent.RuntimeContext;
import io.agentscope.core.message.Msg;
import io.agentscope.core.message.UserMessage;
import io.agentscope.core.message.ToolResultBlock;
import io.agentscope.core.message.ToolUseBlock;
import io.agentscope.core.permission.PermissionContextState;
import io.agentscope.core.permission.PermissionDecision;
import io.agentscope.core.session.SessionEvent;
import io.agentscope.core.session.SessionInbox;
import io.agentscope.core.session.SessionInteractions;
import io.agentscope.core.session.SessionLog;
import io.agentscope.core.session.SessionProjection;
import io.agentscope.core.session.SessionRecovery;
import io.agentscope.core.session.SessionTurns;
import io.agentscope.core.tool.AgentTool;
import io.agentscope.core.tool.ToolBase;
import io.agentscope.core.tool.ToolCallParam;
import io.agentscope.core.tool.Toolkit;
import io.agentscope.core.util.JsonUtils;
import io.agentscope.harness.agent.HarnessAgent;
import io.agentscope.harness.agent.session.AgentSession;
import io.agentscope.harness.agent.session.SessionAnswer;
import io.agentscope.harness.agent.tools.ToolsConfig;
import java.time.Duration;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.Function;
import reactor.core.Disposable;
import reactor.core.publisher.Mono;

/**
 * Durable task control plane for desktop conversations.
 *
 * <p>The session log remains the source of truth. Each session has one live
 * {@link AgentSession}, which serializes queued commands and resumed turns. This class maps the
 * session's command and turn identities back to desktop run IDs.
 */
public final class DurableConversation implements AutoCloseable {
    private static final List<String> CONFIRMED_TOOLS = List.of(
            "edit_file", "create_file", "delete_file", "move_file", "apply_patch",
            "run_command", "start_background_command", "web_fetch", "web_search",
            "automation_create", "automation_update", "automation_delete");

    /** Tools that mutate project files; their approval rules follow the permission mode. */
    static final List<String> WRITE_TOOLS = List.of(
            "edit_file", "create_file", "delete_file", "move_file", "apply_patch");

    private static final int MAX_TITLE_LENGTH = 96;

    /** Default wait for live turns to settle during application shutdown. */
    private static final Duration CLOSE_BUDGET = Duration.ofSeconds(2);

    public record Approval(String id, String operation, String path, String before, String after) {}

    public record UncertainCall(String id, String name) {}

    private record ToolCallMetadata(String name, String turnId) {}

    public record TaskView(
            String commandId,
            String turnId,
            String status,
            String title,
            List<Approval> approvals,
            boolean uncertain,
            List<UncertainCall> uncertainCalls,
            String permission,
            long leaseSeconds) {
        public boolean actionable() {
            return !List.of("completed", "cancelled", "rejected", "failed").contains(status);
        }

        public boolean queued() {
            return status.equals("queued");
        }
    }

    private static final String CHANGE_PERMISSION = "jharness/permission";

    static void recordPermission(SessionLog log, String turnId, String permission) {
        var value = new UserMessage(permission);
        new SessionInbox(log).locked(tx -> tx.accept(new SessionInbox.Command(
                UUID.randomUUID().toString(), CHANGE_PERMISSION, turnId, List.of(value), List.of())));
    }

    public static String recordedPermission(SessionLog log, String turnId) {
        var override = permissionChanges(new SessionInbox(log).snapshot()).get(turnId);
        return override != null ? override : permission(SessionTurns.read(log).inputs().get(turnId));
    }

    private static Map<String, String> permissionChanges(SessionInbox.Snapshot inbox) {
        var changes = new LinkedHashMap<String, String>();
        for (var command : inbox.commands()) {
            if (CHANGE_PERMISSION.equals(command.kind()) && command.messages().size() == 1)
                changes.put(command.turnId(), command.messages().get(0).getTextContent());
        }
        return changes;
    }

    public static final String PERMISSION_METADATA = "jharnessPermission";

    private record TaskLease(SessionRuntime runtime, AgentSession.Task task) {}

    private final Map<String, SessionRuntime> runtimes = new ConcurrentHashMap<>();
    private final Map<String, TaskLease> tasks = new ConcurrentHashMap<>();
    private final ConversationRuntime browserApprovals;
    private final ConversationRuntime.Listener listener;
    private final Function<Throwable, String> describeError;

    public DurableConversation(
            ConversationRuntime.Listener listener, Function<Throwable, String> describeError, ConversationRuntime browserApprovals) {
        this.browserApprovals = browserApprovals;
        this.listener = listener;
        this.describeError = describeError;
    }

    /**
     * Accept a submission even while an earlier turn is unfinished. The session runtime owns
     * ordering and keeps the later command queued until the current turn settles.
     */
    public void submit(ConversationRuntime.Request request) throws Exception {
        String runId = request.context().getRunId();
        synchronized (runtimes) {
            var runtime = runtime(request);
            runtime.currentRun.compareAndSet(null, runId);
            var task = runtime.session.submit(runId, List.of(request.message()));
            watch(runtime, task, runId);
        }
    }

    public void resume(
            ConversationRuntime.Request request, String turnId, Map<String, Boolean> answers)
            throws Exception {
        var log = ConversationRuntime.openSession(request.workspace(), request.context());
        var pending = requireTask(log, turnId);
        if (pending.uncertain()) throw new IllegalStateException("有工具执行结果待核对，无法续跑此任务。");
        if (!pending.actionable()) throw new IllegalArgumentException("此任务已结束，不能继续。");
        var head = log.head();
        if (head.owner() != null && head.leaseUntil() > System.currentTimeMillis()) {
            long seconds = Math.max(1L, (head.leaseUntil() - System.currentTimeMillis() + 999) / 1000);
            throw new IllegalStateException(
                    "先前的执行仍持有会话写入权，约 " + seconds + " 秒后可继续。");
        }
        var needed = pending.approvals().stream()
                .map(Approval::id)
                .collect(java.util.stream.Collectors.toSet());
        if (!needed.equals(answers.keySet()))
            throw new IllegalArgumentException("请确认本任务的每一项待审批操作。");
        String runId = request.context().getRunId();
        synchronized (runtimes) {
            var runtime = runtime(request);
            if (!request.permission().equals(runtime.permission))
                throw new IllegalStateException("请先处理同一会话的排队任务，再切换权限。");
            String previousMode = pending.permission().isBlank() ? "durable" : pending.permission();
            if (!request.permission().equals(previousMode)) {
                if ("plan".equals(pending.permission()) && runtime.agent.isPlanModeActive(request.context()))
                    runtime.agent.exitPlanMode(request.context());
                recordPermission(log, turnId, request.permission());
            }
            runtime.currentRun.set(runId);
            AgentSession.Task task;
            if (pending.queued()) {
                task = runtime.session.task(pending.commandId());
                runtime.session.start();
            } else if (answers.isEmpty()) {
                task = runtime.session.resume(turnId);
            } else {
                var responses = new LinkedHashMap<String, SessionAnswer>();
                answers.forEach(
                        (id, allow) -> responses.put(id, new SessionAnswer.Approval(allow, null)));
                task = runtime.session.respond(responses);
            }
            watch(runtime, task, runId);
        }
    }

    /** The command shown for a session navigation entry. A suspended turn outranks a later queue. */
    public static Object task(SessionLog log) {
        return asMapMap(taskList(log).stream()
                .filter(TaskView::actionable)
                .filter(value -> !value.queued() && !value.status().equals("running"))
                .reduce((first, second) -> second)
                .orElse(null));
    }

    private static Map<String, Object> asMapMap(TaskView task) {
        return task == null ? Map.of() : asMap(task);
    }

    /**
     * Projects one session's resumable task, hiding a writer lease this process still owns.
     *
     * <p>A lease left by a killed process is real and must be surfaced with its remaining wait; a
     * lease held by a live runtime of this process is already reported through the run status, so
     * reporting it again would show a bogus countdown on a healthy conversation.
     */
    public Map<String, Object> describeTask(
            java.nio.file.Path workspace, String sessionId, SessionLog log) {
        var view = taskList(log, local(workspace, sessionId)).stream()
                .filter(TaskView::actionable)
                .filter(value -> !value.queued() && !value.status().equals("running"))
                .reduce((first, second) -> second)
                .orElse(null);
        return view == null ? Map.of() : asMap(view);
    }

    /** Every actionable task of one session, with this process's own leases hidden. */
    public List<TaskView> describeTasks(
            java.nio.file.Path workspace, String sessionId, SessionLog log) {
        return taskList(log, local(workspace, sessionId));
    }

    private boolean local(java.nio.file.Path workspace, String sessionId) {
        var runtime = runtimes.get(workspace.resolve(sessionId).toString());
        return runtime != null && !runtime.closed.get();
    }

    /** Project every execution command into a task view, deduplicated by turn. */
    public static List<TaskView> taskList(SessionLog log) {
        return taskList(log, true);
    }

    /**
     * Projects tasks while knowing whether this process actually owns the session writer.
     *
     * <p>A lease whose owner matches the turn is only "running" when a live runtime of this process
     * holds it. After an abrupt kill the same head state is a leftover lock, so the turn must stay
     * actionable and report its remaining wait instead of disappearing as "running".
     *
     * @param locallyActive true when this backend process owns a live runtime for the session
     */
    public static List<TaskView> taskList(SessionLog log, boolean locallyActive) {
        var inbox = new SessionInbox(log).snapshot();
        var turns = SessionTurns.read(log);
        var projection = SessionProjection.read(log);
        var head = log.head();
        long now = System.currentTimeMillis();
        boolean liveLease = head.owner() != null && head.leaseUntil() > now;
        long leaseMillis = liveLease ? head.leaseUntil() - now : 0L;
        var commands = new LinkedHashMap<String, SessionInbox.Command>();
        for (var command : inbox.commands()) {
            if (command.execution()) commands.put(command.turnId(), command);
        }
        var changedPermissions = permissionChanges(inbox);
        var pendingInteractions = SessionInteractions.pending(log);
        var result = new ArrayList<TaskView>();
        for (var command : commands.values()) {
            var turn = turns.turns().stream()
                    .filter(value -> value.turnId().equals(command.turnId()))
                    .reduce((first, second) -> second)
                    .orElse(null);
            var approvals = approvals(pendingInteractions, command.turnId());
            boolean started = turns.started().contains(command.id());
            boolean ownerOfLease =
                    liveLease && Objects.equals(head.owner(), turn == null ? null : turn.runId());
            String status;
            if (inbox.rejected().containsKey(command.id())) {
                status = "rejected";
            } else if (!started) {
                status = "queued";
            } else if (turn != null && turn.ended()) {
                status = terminalStatus(turn.status());
            } else if (!approvals.isEmpty()) {
                status = "suspended";
            } else if (ownerOfLease && locallyActive) {
                status = "running";
            } else {
                status = "interrupted";
            }
            boolean uncertain = !projection.uncertainToolCalls().isEmpty()
                    && !List.of("completed", "cancelled", "rejected").contains(status);
            var uncertainCalls = uncertain
                    ? uncertainCalls(log, command.turnId(), projection.uncertainToolCalls())
                    : List.<UncertainCall>of();
            boolean ownsLease = ownerOfLease && locallyActive;
            result.add(new TaskView(
                    command.id(),
                    command.turnId(),
                    status,
                    title(turns.inputs().get(command.turnId())),
                    approvals,
                    uncertain,
                    uncertainCalls,
                    changedPermissions.getOrDefault(command.turnId(), permission(turns.inputs().get(command.turnId()))),
                    ownsLease ? 0L : Math.max(0L, (leaseMillis + 999) / 1000)));
        }
        return List.copyOf(result);
    }

    /** Reads the permission mode recorded with the turn's input, if any. */
    public static String permission(List<Msg> inputs) {
        if (inputs == null) return "";
        for (var input : inputs) {
            if (input.getMetadata() == null) continue;
            Object value = input.getMetadata().get(PERMISSION_METADATA);
            if (value instanceof String permission && !permission.isBlank()) return permission;
        }
        return "";
    }

    public static boolean cancel(SessionLog log, String turnId) {
        var pending = requireTask(log, turnId);
        if (pending.uncertain()) throw new IllegalStateException("有工具执行结果待核对，无法取消此任务。");
        if (!pending.actionable()) throw new IllegalArgumentException("此任务已结束。");
        var latest = SessionTurns.read(log).latest();
        if (latest != null && latest.turnId().equals(turnId) && !latest.ended()) {
            SessionRecovery.cancelPending(log, turnId);
        }
        if (pending.queued()) {
            var command = inboxCommand(log, pending.commandId());
            new SessionInbox(log).locked(tx -> {
                tx.reject(command, "Caller cancelled the queued task");
                return null;
            });
        }
        return true;
    }

    public boolean steer(String runId, String message) {
        if (message == null || message.isBlank() || message.length() > 16000)
            throw new IllegalArgumentException("补充指令需要在 16,000 字符以内。");
        var lease = tasks.get(runId);
        if (lease == null) return false;
        lease.runtime().session.steer(lease.task(), message.strip());
        return true;
    }

    public boolean waitingInQueue(String runId) {
        var lease = tasks.get(runId);
        if (lease == null) return false;
        var views = taskList(lease.runtime().session.log());
        return views.stream().anyMatch(t -> t.commandId().equals(lease.task().commandId()) && t.queued())
                && views.stream().anyMatch(t -> t.status().equals("suspended"));
    }

    public boolean isActive() {
        return !tasks.isEmpty();
    }

    public void stop(String runId) {
        var lease = tasks.get(runId);
        if (lease == null) return;
        var runtime = lease.runtime();
        var receipt = runtime.session.task(lease.task().commandId());
        if (receipt.settled()) return;
        if (receipt.runId() == null) {
            var log = runtime.session.log();
            new SessionInbox(log).locked(tx -> {
                if (SessionTurns.read(log).started().contains(lease.task().commandId())) return false;
                var queued = tx.snapshot().commands().stream()
                        .filter(c -> c.id().equals(lease.task().commandId()))
                        .findFirst()
                        .orElse(null);
                if (queued == null || tx.snapshot().rejected().containsKey(queued.id())) return false;
                tx.reject(queued, "Caller stopped the queued task");
                return true;
            });
            receipt = runtime.session.task(lease.task().commandId());
            if (receipt.runId() == null || receipt.settled()) return;
        }
        // Signal the turn before releasing blocked tools; otherwise their results can
        // advance the model to a successful completion before the stop is observed.
        if (runtime.session.interrupt(receipt.runId())) {
            runtime.browsers.stop(runId);
            runtime.command.cancelRunning();
            runtime.cancelApprovals();
            runtime.cancelSubagents();
        }
    }

    private SessionRuntime runtime(ConversationRuntime.Request request) throws Exception {
        String sessionId = request.context().getSessionId();
        synchronized (runtimes) {
            String key = request.workspace().resolve(sessionId).toString();
            var runtime = runtimes.get(key);
            if (runtime != null && !Objects.equals(runtime.fingerprint, request.configFingerprint())) {
                runtime.stale = true;
                if (!leased(runtime)) {
                    runtimes.remove(key);
                    runtime.close();
                    runtime = null;
                }
            }
            if (runtime == null || runtime.closed.get()) {
                runtime = new SessionRuntime(request);
                runtimes.put(key, runtime);
            }
            return runtime;
        }
    }

    private void watch(SessionRuntime runtime, AgentSession.Task task, String runId) {
        runtime.bind(task, runId);
        var lease = new TaskLease(runtime, task);
        tasks.put(runId, lease);
        runtime.session.await(task).subscribe(
                done -> finish(runId, lease, done.status(), done.error()),
                failure -> finish(runId, lease, "failed", describeError.apply(failure)));
    }

    private void finish(String runId, TaskLease lease, String status, String error) {
        if (tasks.remove(runId, lease)) {
            if (error != null) listener.event(runId, "error", Map.of("message", error));
            listener.event(runId, "done", Map.of("status", status));
        }
        maybeClose(lease.runtime());
    }

    private void maybeClose(SessionRuntime runtime) {
        synchronized (runtimes) {
            if (runtime.closed.get() || leased(runtime)) return;
            if (!runtime.stale && taskList(runtime.session.log()).stream().anyMatch(TaskView::actionable)) return;
            runtimes.remove(runtime.workspace.resolve(runtime.sessionId).toString(), runtime);
            runtime.close();
        }
    }

    private boolean leased(SessionRuntime runtime) {
        return tasks.values().stream().anyMatch(value -> value.runtime() == runtime);
    }

    @Override
    public void close() {
        close(CLOSE_BUDGET);
    }

    /**
     * Interrupts every live durable turn and waits for the terminal records to land.
     *
     * <p>Each {@link AgentSession} writes {@code turn/interrupted} and releases its session writer
     * lease while settling. The budget must fit inside the desktop shutdown window so the next
     * start resumes immediately instead of waiting out the two minute lease.
     */
    public void close(Duration budget) {
        List<SessionRuntime> live;
        synchronized (runtimes) {
            live = List.copyOf(runtimes.values());
            runtimes.clear();
            tasks.clear();
        }
        long deadline = System.nanoTime() + Math.max(0L, budget == null ? 0L : budget.toNanos());
        for (var runtime : live) {
            // Unblock any tool call waiting on a user decision before interrupting the turn.
            runtime.cancelApprovals();
            runtime.cancelSubagents();
            runtime.command.cancelRunning();
        }
        for (var runtime : live) {
            long remaining = deadline - System.nanoTime();
            runtime.close(remaining <= 0 ? Duration.ZERO : Duration.ofNanos(remaining));
        }
    }

    /** Stops one running subagent of this conversation, cascading to its own child processes. */
    public boolean stopSubagent(java.nio.file.Path workspace, String sessionId, String subagentId) {
        var runtime = runtimes.get(workspace.resolve(sessionId).toString());
        if (runtime == null) return false;
        return runtime.cancelSubagent(subagentId);
    }

    /** Live subagents of one conversation, so the desktop can render and stop them. */
    public List<Map<String, Object>> liveSubagents(java.nio.file.Path workspace, String sessionId) {
        var runtime = runtimes.get(workspace.resolve(sessionId).toString());
        return runtime == null ? List.of() : runtime.spawnedAgents();
    }

    private static SessionInbox.Command inboxCommand(SessionLog log, String commandId) {
        return new SessionInbox(log).snapshot().commands().stream()
                .filter(value -> value.id().equals(commandId))
                .findFirst()
                .orElseThrow(() -> new IllegalArgumentException("找不到排队中的任务。"));
    }

    private static TaskView requireTask(SessionLog log, String turnId) {
        return taskList(log).stream()
                .filter(value -> value.turnId().equals(turnId))
                .findFirst()
                .orElseThrow(() -> new IllegalArgumentException("此任务已结束或不属于当前会话。"));
    }

    private static List<Approval> approvals(Map<String, SessionEvent> pending, String turnId) {
        return pending.entrySet().stream()
                .filter(entry -> turnId.equals(entry.getValue().turnId()))
                .filter(entry -> "confirmation".equals(entry.getValue().data().get("kind")))
                .map(entry -> {
                    var call = JsonUtils.getJsonCodec()
                            .convertValue(entry.getValue().data().get("call"), ToolUseBlock.class);
                    return approvalFromCall(entry.getKey(), call);
                })
                .toList();
    }

    private static Approval approvalFromCall(String id, ToolUseBlock call) {
        String name = call.getName();
        if (!CONFIRMED_TOOLS.contains(name)) {
            return new Approval(id, "plugin_tool", name, "", PluginToolApproval.preview(call.getInput()));
        }
        if ("web_fetch".equals(name)) {
            return new Approval(id, name, "", "", text(call, "url"));
        }
        if ("web_search".equals(name)) {
            return new Approval(id, name, "api.tavily.com", "", text(call, "query"));
        }
        if (name.startsWith("automation_")) {
            String label = text(call, "name");
            if (label.isEmpty()) label = text(call, "id");
            return new Approval(id, name, label, "", AutomationTools.describeCallInput(name, call.getInput()));
        }
        if ("start_background_command".equals(name)) {
            Integer port = call.getInput().get("wait_for_port") instanceof Number n ? n.intValue() : null;
            return new Approval(
                    id,
                    name,
                    "",
                    "",
                    BackgroundProcessTools.describeStartInput(text(call, "command"), text(call, "name"), port));
        }
        if ("move_file".equals(name)) {
            String from = text(call, "source_path");
            String to = text(call, "target_path");
            return new Approval(id, name, from + " -> " + to, from, to);
        }
        if ("apply_patch".equals(name)) {
            return new Approval(id, name, "", "", text(call, "patch"));
        }
        if ("delete_file".equals(name)) {
            return new Approval(id, name, text(call, "path"), "（删除此文件；快照将保存至检查点）", "");
        }
        return new Approval(
                id,
                name,
                text(call, "path"),
                text(call, "old_text"),
                name.startsWith("browser_") ? text(call, "after")
                        : name.equals("run_command") ? text(call, "command")
                        : text(call, name.equals("edit_file") ? "new_text" : "content"));
    }

    private static String terminalStatus(String status) {
        if (status == null || status.isBlank()) return "completed";
        return switch (status) {
            case "completed", "cancelled", "suspended", "failed", "interrupted" -> status;
            default -> "completed";
        };
    }

    private static String text(ToolUseBlock call, String key) {
        return call.getInput().get(key) instanceof String value ? value : "";
    }

    private static String title(List<Msg> inputs) {
        if (inputs == null) return "";
        for (var input : inputs) {
            String text = input.getTextContent();
            if (input.getMetadata() != null
                    && input.getMetadata().get("jharnessDisplay") instanceof String display)
                text = display;
            text = text == null ? "" : text.replaceAll("\\s+", " ").strip();
            if (!text.isEmpty()) return text.substring(0, Math.min(MAX_TITLE_LENGTH, text.length()));
        }
        return "";
    }

    private static Map<String, Object> asMap(TaskView task) {
        var value = new LinkedHashMap<String, Object>();
        value.put("commandId", task.commandId());
        value.put("turnId", task.turnId());
        value.put("status", task.status());
        value.put("title", task.title());
        value.put("approvals", task.approvals());
        value.put("uncertain", task.uncertain());
        value.put("uncertainCalls", task.uncertainCalls());
        value.put("permission", task.permission());
        value.put("leaseSeconds", task.leaseSeconds());
        return value;
    }

    public static String toolCallName(SessionLog log, String toolCallId) {
        return toolCall(log, toolCallId).name();
    }

    private static ToolCallMetadata toolCall(SessionLog log, String toolCallId) {
        for (var event : log.scan(0, log.head().seq())) {
            if (!List.of("tool/requested", "tool/dispatch").contains(event.type())) continue;
            var data = event.data();
            if (!toolCallId.equals(String.valueOf(data.get("toolCallId")))) continue;
            Object call = data.get("call");
            if (call != null) {
                var block = JsonUtils.getJsonCodec().convertValue(call, ToolUseBlock.class);
                if (block.getName() != null && !block.getName().isBlank())
                    return new ToolCallMetadata(block.getName(), event.turnId());
            }
            if (data.get("name") instanceof String name && !name.isBlank())
                return new ToolCallMetadata(name, event.turnId());
        }
        return new ToolCallMetadata("tool", null);
    }

    private static List<UncertainCall> uncertainCalls(
            SessionLog log, String turnId, java.util.Set<String> ids) {
        var result = new ArrayList<UncertainCall>();
        for (String id : ids) {
            var call = toolCall(log, id);
            if (call.turnId() == null || call.turnId().equals(turnId))
                result.add(new UncertainCall(id, call.name()));
        }
        return List.copyOf(result);
    }

    /** An already-dispatched browser operation waits in-process. A restart goes through uncertainCalls. */
    public Map<String,Object> liveBrowserTask(java.nio.file.Path workspace, String sessionId) {
        for (var entry : tasks.entrySet()) {
            var runtime = entry.getValue().runtime();
            if (!sessionId.equals(runtime.sessionId) || !workspace.equals(runtime.workspace)) continue;
            var pending = browserApprovals.browserApprovals(entry.getKey());
            if (!pending.isEmpty()) return Map.of("turnId",entry.getValue().task().turnId(),
                    "liveRunId",entry.getKey(),"status","suspended","approvals",pending,
                    "uncertain",false,"uncertainCalls",List.of());
        }
        return Map.of();
    }

    private final class SessionRuntime implements AutoCloseable {
        private final String sessionId;
        private final java.nio.file.Path workspace;
        private final HarnessAgent agent;
        private final AgentSession session;
        private final local.jharness.memory.ProjectMemory memory;
        private final ProjectCommand command;
        private final local.jharness.browser.BrowserHostRegistry browsers;
        private final String fingerprint;
        private boolean stale;
        private final ProjectCheckpointStore checkpoints;
        private final TaskReportStore reports;
        private final ConversationEvents events;
        private final Disposable subscription;
        private final Map<String, String> runByTurn = new ConcurrentHashMap<>();
        private final AtomicReference<String> currentRun = new AtomicReference<>();
        private final AtomicBoolean closed = new AtomicBoolean();
        private final String permission;
        private volatile io.agentscope.harness.agent.tool.AgentSpawnTool spawn;
        private final RuntimeContext requestContext;
        private final io.agentscope.core.model.Model auxiliary;
        private volatile WriteReview review;
        private volatile ApprovedOperation liveApproval;

        private SessionRuntime(ConversationRuntime.Request request) throws Exception {
            workspace = request.workspace();
            fingerprint = request.configFingerprint();
            browsers = request.browsers();
            sessionId = request.context().getSessionId();
            permission = request.permission();
            requestContext = request.context();
            auxiliary = request.auxiliary();
            checkpoints = new ProjectCheckpointStore(request.workspace(), request.project());
            reports = new TaskReportStore(request.workspace());
            var toolkit = new Toolkit();
            var projectTools = new ProjectTools(
                    request.project(),
                    request.workspace(),
                    new ApprovedOperation() {
                        @Override
                        public ToolResultBlock run(
                                String operation,
                                String path,
                                String before,
                                String after,
                                String denied,
                                java.util.function.Supplier<ToolResultBlock> action) {
                            return checkpoints.run(
                                    sessionId,
                                    currentRun.get() == null ? "durable" : currentRun.get(),
                                    operation,
                                    path,
                                    action);
                        }

                        @Override
                        public ToolResultBlock runBatch(
                                String operation,
                                String displayPath,
                                String before,
                                String after,
                                String denied,
                                List<ProjectCheckpointStore.Target> targets,
                                java.util.function.Supplier<ToolResultBlock> action) {
                            return checkpoints.runBatch(
                                    sessionId,
                                    currentRun.get() == null ? "durable" : currentRun.get(),
                                    operation,
                                    targets,
                                    action);
                        }
                    });
            for (var tool : request.pluginTools()) {
                toolkit.registerTool(tool.isReadOnly() ? tool : new ConfirmedTool(tool, projectTools, pluginGate()));
            }
            browserApprovals.registerBrowser(toolkit,request,reports,currentRun::get, request::permission);
            toolkit.registerTool(projectTools);
            command = new ProjectCommand(
                    request.project(),
                    (operation, path, before, after, denied, action) -> action.get(),
                    reports,
                    currentRun::get);
            toolkit.registerTool(command);
            toolkit.registerTool(new AcceptanceCriteriaTool(reports, currentRun::get));
            toolkit.registerTool(new ApprovedWeb((operation, path, before, after, denied, action) -> action.get()));
            if (request.automations() != null) {
                toolkit.registerTool(new AutomationTools(
                        request.automations(),
                        request.workspace().getFileName().toString(),
                        (operation, path, before, after, denied, action) -> action.get(),
                        (type, data) -> {
                            String active = currentRun.get();
                            if (active != null) listener.event(active, type, data);
                        }));
            }
            if (request.backgroundProcesses() != null) {
                toolkit.registerTool(new BackgroundProcessTools(
                        request.backgroundProcesses(),
                        request.workspace().getFileName().toString(),
                        request.project(),
                        (operation, path, before, after, denied, action) -> action.get(),
                        (type, data) -> {
                            String active = currentRun.get();
                            if (active != null) listener.event(active, type, data);
                        }));
            }
            if ("create".equals(permission)) {
                toolkit.registerTool(new PluginInstaller(
                        request.project(),
                        request.pluginManager(),
                        (operation, path, before, after, denied, action) -> action.get()));
            }
            ConversationRuntime.registerArtifactTool(
                    toolkit, request, reports, currentRun::get);
            var gate = confirmationGate(request);
            for (String name : CONFIRMED_TOOLS) {
                var existing = toolkit.getTool(name);
                if (existing != null && !gate.autoApproved(name)) {
                    toolkit.replaceAgentTool(new ConfirmedTool(existing, projectTools, gate));
                }
            }
            var installer = toolkit.getTool("install_plugin");
            if (installer != null) {
                toolkit.replaceAgentTool(new ConfirmedTool(installer, projectTools, gate));
            }
            events = new ConversationEvents(
                    (runId, type, data) -> listener.event(runId, type, data),
                    reports,
                    currentRun::set);
            memory = new local.jharness.memory.ProjectMemory(request.workspace());
            var spawnRef = new java.util.concurrent.atomic.AtomicReference<
                    io.agentscope.harness.agent.tool.AgentSpawnTool>();
            var gates = new ProjectSubagents.Gates(
                    request.project(),
                    request.workspace(),
                    request.model(),
                    permission,
                    subagentWriteGate(),
                    subagentCommandGate(),
                    reports,
                    this::runId,
                    request.backgroundProcesses(),
                    request.workspace().getFileName().toString(),
                    spawnRef::set);
            agent = ConversationRuntime.builder(request, toolkit, memory, gates)
                    .middleware(events)
                    .build();
            spawn = spawnRef.get();
            session = agent.session(ConversationRuntime.withSubagentDefaults(request.context()));
            if ("plan".equals(permission)) {
                try {
                    agent.enterPlanMode(request.context().getUserId(), sessionId);
                } catch (RuntimeException ignored) {
                    // Plan mode may already be active from restored session state.
                }
            }
            subscription = session.events().subscribe(this::route);
        }

        private String runId() {
            String active = currentRun.get();
            return active == null ? "durable" : active;
        }

        /**
         * Interactive user approval for this session, reusing the parent's live approval channel.
         *
         * <p>{@link ConversationRuntime#approvalGate} writes the same durable approval record and
         * emits the same {@code approval}/{@code approval-end} events the parent turn uses, so a
         * subagent's request reaches the desktop and is answered through the existing
         * {@code approve} RPC. Cancelling or closing the parent cancels the pending request.
         */
        private ApprovedOperation liveApproval() {
            var gate = liveApproval;
            if (gate != null) return gate;
            synchronized (this) {
                if (liveApproval == null) {
                    try {
                        liveApproval = browserApprovals.approvalGate(
                                workspace, this::runId, () -> !closed.get() && currentRun.get() != null);
                    } catch (java.io.IOException error) {
                        liveApproval = (operation, path, before, after, denied, action) ->
                                ToolResultBlock.error("无法持久化审批请求：" + error.getMessage());
                    }
                }
                return liveApproval;
            }
        }

        /**
         * Write gate handed to {@code worker}: identical policy to this session's own writes.
         *
         * <p>{@code full} auto-approves project writes inside a checkpoint, {@code assist} reviews
         * first and asks the user when the review is inconclusive, and {@code ask}/{@code durable}/
         * {@code create} always ask. A denial never touches the project.
         */
        private ApprovedOperation subagentWriteGate() {
            return new ApprovedOperation() {
                @Override
                public ToolResultBlock run(
                        String operation, String path, String before, String after,
                        String denied, java.util.function.Supplier<ToolResultBlock> action) {
                    return write(operation, path, before, after, denied,
                            List.of(new ProjectCheckpointStore.Target(
                                    path, !"delete_file".equals(operation))),
                            action);
                }

                @Override
                public ToolResultBlock runBatch(
                        String operation, String displayPath, String before, String after,
                        String denied, List<ProjectCheckpointStore.Target> targets,
                        java.util.function.Supplier<ToolResultBlock> action) {
                    return write(operation, displayPath, before, after, denied, targets, action);
                }
            };
        }

        private ToolResultBlock write(
                String operation,
                String path,
                String before,
                String after,
                String denied,
                List<ProjectCheckpointStore.Target> targets,
                java.util.function.Supplier<ToolResultBlock> action) {
            if (closed.get()) return ToolResultBlock.error(denied);
            if ("plan".equals(permission)) return ToolResultBlock.error("规划模式下的子代理不能修改项目文件。");
            java.util.function.Supplier<ToolResultBlock> checkpointed =
                    () -> checkpoints.runBatch(sessionId, runId(), operation, targets, action);
            if ("full".equals(permission)) return checkpointed.get();
            var reviewer = writeReview();
            if (reviewer != null) {
                String active = runId();
                listener.event(active, "review", Map.of("path", path, "decision", "PENDING"));
                var decision = reviewer.assess(operation, path, before, after);
                if (closed.get()) return ToolResultBlock.error(denied);
                listener.event(active, "review",
                        Map.of("path", path, "decision", decision.name()));
                if (decision == WriteReview.Decision.APPROVE) return checkpointed.get();
                if (decision == WriteReview.Decision.DENY)
                    return ToolResultBlock.error("自动审查阻止了这次文件修改。");
            }
            return liveApproval().run(operation, path, before, after, denied, checkpointed);
        }

        /** Command gate handed to {@code verifier}/{@code worker}: always a user decision. */
        private ApprovedOperation subagentCommandGate() {
            return (operation, path, before, after, denied, action) -> {
                if (closed.get()) return ToolResultBlock.error(denied);
                if ("plan".equals(permission))
                    return ToolResultBlock.error("规划模式下的子代理不能执行命令。");
                return liveApproval().run(operation, path, before, after, denied, action);
            };
        }

        /** Lazily built so the task summary is read after the session log is available. */
        private WriteReview writeReview() {
            if (!"assist".equals(permission)) return null;
            var existing = review;
            if (existing != null) return existing;
            synchronized (this) {
                if (review == null) review = new WriteReview(auxiliary, taskSummary());
                return review;
            }
        }

        private void cancelSubagents() {
            if (spawn == null) return;
            events.cancelAllSubagents(runId());
            spawn.cancelAllSubagents();
        }

        private void closeSubagents() {
            if (spawn != null) spawn.close();
        }

        private boolean cancelSubagent(String subagentId) {
            if (spawn == null) return false;
            var stopped = spawn.cancelSubagent(subagentId);
            if (stopped == null) return false;
            events.cancelSubagent(runId(), stopped.sourcePath());
            return true;
        }

        /** Cancels approvals a subagent (or this turn) is still waiting on. */
        private void cancelApprovals() {
            var ids = new java.util.LinkedHashSet<>(runByTurn.values());
            var active = currentRun.get();
            if (active != null) ids.add(active);
            for (String id : ids) browserApprovals.cancelRunApprovals(id);
        }

        private List<Map<String, Object>> spawnedAgents() {
            if (spawn == null) return List.of();
            var result = new ArrayList<Map<String, Object>>();
            for (var active : spawn.activeSubagents()) {
                result.add(Map.of(
                        "id", active.sourcePath(),
                        "childId", active.childSessionId(),
                        "role", active.agentId(),
                        "label", active.label() == null ? "" : active.label(),
                        "runId", runId()));
            }
            return List.copyOf(result);
        }

        /**
         * Builds the approval policy for a resumed turn from its original permission mode.
         *
         * <p>Resuming must not drift into a different mode: an {@code assist} turn still routes
         * writes through automatic review, a {@code full} turn still auto-approves project writes
         * while keeping commands gated, and a {@code plan} turn can no longer mutate anything.
         */
        private ConfirmationGate confirmationGate(ConversationRuntime.Request request) {
            return new ConfirmationGate() {
                @Override
                public boolean autoApproved(String name) {
                    return "full".equals(permission) && WRITE_TOOLS.contains(name);
                }

                @Override
                public Mono<PermissionDecision> decide(String name, Map<String, Object> input) {
                    if ("plan".equals(permission)
                            && (WRITE_TOOLS.contains(name) || "run_command".equals(name)
                                    || "start_background_command".equals(name)
                                    || name.startsWith("automation_"))) {
                        return Mono.just(PermissionDecision.deny("规划模式下只允许只读探索。"));
                    }
                    var reviewer = writeReview();
                    if (reviewer != null && WRITE_TOOLS.contains(name)) {
                        var decision = reviewer.assess(
                                name,
                                input.get("path") instanceof String path ? path : displayPath(name, input),
                                input.get("old_text") instanceof String before ? before : "",
                                text(input, "new_text") + text(input, "content") + text(input, "patch"));
                        return Mono.just(switch (decision) {
                            case APPROVE -> PermissionDecision.allow("自动审查已批准这次文件修改。");
                            case DENY -> PermissionDecision.deny("自动审查阻止了这次文件修改。");
                            case ASK -> PermissionDecision.ask("自动审查建议你确认这次文件修改。");
                        });
                    }
                    return standardDecision(name, input);
                }
            };
        }

        /**
         * Original user request of the turn being resumed, used as the review intent.
         *
         * <p>Read lazily: the gate is built before {@code session} exists, so consulting
         * {@code session.log()} there would throw and silently downgrade the review to an empty
         * task. Opening the log directly keeps the intent available at any construction stage.
         */
        private String taskSummary() {
            try {
                SessionLog log;
                try {
                    log = session == null
                            ? ConversationRuntime.openSession(workspace, requestContext)
                            : session.log();
                } catch (RuntimeException missing) {
                    log = ConversationRuntime.openSession(workspace, requestContext);
                }
                var turns = SessionTurns.read(log);
                var latest = turns.latest();
                if (latest == null) return "";
                return title(turns.inputs().get(latest.turnId()));
            } catch (Exception error) {
                return "";
            }
        }

        private ConfirmationGate pluginGate() {
            return this::standardDecisionForPlugin;
        }

        private Mono<PermissionDecision> standardDecisionForPlugin(String name, Map<String, Object> input) {
            if ("plan".equals(permission)) {
                return Mono.just(PermissionDecision.deny("规划模式下不允许运行外部插件工具。"));
            }
            return Mono.just(PermissionDecision.ask("批准拟运行的外部插件工具"));
        }

        private Mono<PermissionDecision> standardDecision(String name, Map<String, Object> input) {
            if (!CONFIRMED_TOOLS.contains(name)) {
                return Mono.just(PermissionDecision.ask("批准拟运行的外部插件工具"));
            }
            if ("web_fetch".equals(name)) {
                try {
                    SafeWebFetch.DEFAULT.validate(input.get("url") instanceof String url ? url : null);
                } catch (java.io.IOException | IllegalArgumentException error) {
                    return Mono.just(PermissionDecision.deny("无法读取网页：" + error.getMessage()));
                }
            }
            String prompt = (name.equals("run_command") || name.equals("start_background_command"))
                    ? "批准拟运行的项目命令"
                    : name.startsWith("web_")
                            ? "批准拟发起的网络请求"
                            : name.startsWith("automation_")
                                    ? "批准拟议的自动任务变更"
                                    : "批准拟议的项目文件更改";
            return Mono.just(PermissionDecision.ask(prompt));
        }

        @Override
        public void close() {
            close(Duration.ZERO);
        }

        private void close(Duration budget) {
            if (!closed.compareAndSet(false, true)) return;
            cancelSubagents();
            cancelApprovals();
            command.cancelRunning();
            try {
                session.close(budget);
            } catch (RuntimeException ignored) {
                // The run was already terminal; resource cleanup below still applies.
            }
            try {
                command.close();
            } finally {
                subscription.dispose();
                closeSubagents();
                agent.close();
                memory.close();
            }
        }

        private void route(AgentEvent event) {
            if (event instanceof AgentResultEvent result
                    && result.getResult().getTextContent().isBlank()
                    && result.getResult().getGenerateReason()
                            != io.agentscope.core.message.GenerateReason.MIDDLEWARE_STOP_REQUESTED) return;
            String runId = null;
            if (event.getExecution() != null)
                runId = runByTurn.get(event.getExecution().turnId());
            if (runId == null) runId = currentRun.get();
            if (runId != null) currentRun.set(runId);
            if (runId != null) events.publish(runId, event);
        }

        private void bind(AgentSession.Task task, String runId) {
            runByTurn.put(task.turnId(), runId);
            currentRun.compareAndSet(null, runId);
        }
    }

    /**
     * Decides whether one tool call may run, matching the interactive permission modes.
     *
     * <p>Resumed turns reuse the parent policy instead of a fixed "always ask" rule, so a resumed
     * {@code full} turn keeps auto-approving project writes and a resumed {@code assist} turn keeps
     * routing writes through the auxiliary review model.
     */
    private interface ConfirmationGate {
        /** True when the mode lets the call run without a confirmation round-trip. */
        default boolean autoApproved(String name) {
            return false;
        }

        Mono<PermissionDecision> decide(String name, Map<String, Object> input);
    }

    private static String displayPath(String name, Map<String, Object> input) {
        for (String key : List.of("path", "source_path", "target_path")) {
            Object value = input.get(key);
            if (value instanceof String text && !text.isBlank()) return text;
        }
        return name;
    }

    private static String text(Map<String, Object> input, String key) {
        return input.get(key) instanceof String value ? value : "";
    }

    private static final class ConfirmedTool extends ToolBase {
        private final AgentTool delegate;

        private final ProjectTools projectTools;

        private final ConfirmationGate gate;
        private static final String EDIT_VERSION = "jharness.editVersion";

        ConfirmedTool(AgentTool delegate, ProjectTools projectTools) {
            this(delegate, projectTools, new ConfirmationGate() {
                @Override
                public Mono<PermissionDecision> decide(String name, Map<String, Object> input) {
                    String prompt = (name.equals("run_command")
                                    || name.equals("start_background_command"))
                            ? "批准拟运行的项目命令"
                            : name.startsWith("web_")
                                    ? "批准拟发起的网络请求"
                                    : name.startsWith("automation_")
                                            ? "批准拟议的自动任务变更"
                                            : "批准拟议的项目文件更改";
                    return Mono.just(PermissionDecision.ask(prompt));
                }
            });
        }

        ConfirmedTool(
                AgentTool delegate, ProjectTools projectTools, ConfirmationGate gate) {
            super(ToolBase.builder()
                    .name(delegate.getName())
                    .description(delegate.getDescription())
                    .inputSchema(delegate.getParameters())
                    .concurrencySafe(false));
            this.delegate = delegate;
            this.projectTools = projectTools;
            this.gate = gate;
        }

        @Override
        public Mono<PermissionDecision> checkPermissions(
                Map<String, Object> input, PermissionContextState context) {
            return gate.decide(delegate.getName(), input);
        }

        @Override
        public ToolUseBlock prepareConfirmation(ToolUseBlock call) {
            String name = call.getName();
            String version = switch (name) {
                case "edit_file", "delete_file" -> projectTools.editVersion(text(call, "path"));
                case "move_file" -> projectTools.moveVersion(text(call, "source_path"), text(call, "target_path"));
                case "apply_patch" -> projectTools.patchVersion(text(call, "patch"));
                default -> null;
            };
            if (version == null) return call;
            var metadata = new LinkedHashMap<>(call.getMetadata());
            metadata.put(EDIT_VERSION, version);
            return new ToolUseBlock(call.getId(), call.getName(), call.getInput(), call.getContent(),
                    metadata, call.getState());
        }

        @Override
        public Mono<ToolResultBlock> callAsync(ToolCallParam param) {
            String name = delegate.getName();
            if (!List.of("edit_file", "delete_file", "move_file", "apply_patch").contains(name)) {
                return delegate.callAsync(param);
            }
            var call = param.getToolUseBlock();
            if (!(call.getMetadata().get(EDIT_VERSION) instanceof String version) || version.isEmpty()) {
                return Mono.just(ToolResultBlock.error("缺少审批时的文件版本，请重新读取并申请修改。"));
            }
            return switch (name) {
                case "edit_file" -> {
                    if (!(param.getInput().get("path") instanceof String path)
                            || !(param.getInput().get("old_text") instanceof String before)
                            || !(param.getInput().get("new_text") instanceof String after)) {
                        yield Mono.just(ToolResultBlock.error("请提供文件路径、原文和替换文本。"));
                    }
                    boolean replaceAll = Boolean.TRUE.equals(param.getInput().get("replace_all"));
                    yield Mono.fromCallable(() -> projectTools.edit(path, before, after, replaceAll, version));
                }
                case "delete_file" -> {
                    if (!(param.getInput().get("path") instanceof String path)) {
                        yield Mono.just(ToolResultBlock.error("请提供要删除的文件路径。"));
                    }
                    yield Mono.fromCallable(() -> projectTools.delete(path, version));
                }
                case "move_file" -> {
                    if (!(param.getInput().get("source_path") instanceof String src)
                            || !(param.getInput().get("target_path") instanceof String dst)) {
                        yield Mono.just(ToolResultBlock.error("请提供源文件路径和目标文件路径。"));
                    }
                    yield Mono.fromCallable(() -> projectTools.move(src, dst, version));
                }
                default -> {
                    if (!(param.getInput().get("patch") instanceof String patch)) {
                        yield Mono.just(ToolResultBlock.error("请提供补丁内容。"));
                    }
                    yield Mono.fromCallable(() -> projectTools.applyPatch(patch, version));
                }
            };
        }
    }
}
