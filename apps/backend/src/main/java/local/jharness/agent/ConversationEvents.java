package local.jharness.agent;

import io.agentscope.core.agent.Agent;
import io.agentscope.core.agent.RuntimeContext;
import io.agentscope.core.event.AgentEvent;
import io.agentscope.core.event.AgentResultEvent;
import io.agentscope.core.event.ExceedMaxItersEvent;
import io.agentscope.core.event.ModelCallEndEvent;
import io.agentscope.core.event.RequestStopEvent;
import io.agentscope.core.event.TextBlockDeltaEvent;
import io.agentscope.core.event.ThinkingBlockDeltaEvent;
import io.agentscope.core.event.ToolCallDeltaEvent;
import io.agentscope.core.event.ToolCallStartEvent;
import io.agentscope.core.event.ToolProgressEvent;
import io.agentscope.core.event.ToolResultEndEvent;
import io.agentscope.core.event.ToolResultStartEvent;
import io.agentscope.core.event.ToolResultTextDeltaEvent;
import io.agentscope.core.message.GenerateReason;
import io.agentscope.core.middleware.ActingInput;
import io.agentscope.core.middleware.MiddlewareBase;
import io.agentscope.core.middleware.ReasoningInput;
import io.agentscope.core.message.ToolUseBlock;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.function.Consumer;
import java.util.function.Function;
import reactor.core.publisher.Flux;

/** Adapts execution phases and streamed events from one Harness call to the desktop protocol. */
final class ConversationEvents implements MiddlewareBase {
    static final int MAX_REPEAT_TOOL_CALLS = 8;

    private final ConversationRuntime.Listener emit;
    private final TaskReportStore reports;
    private final Consumer<String> activeRun;
    private String currentRunId;
    private int step;
    private List<ToolSignature> lastToolSignature;
    private int consecutiveRepeats;
    private String stopReason;
    private long inputTokens;
    private long outputTokens;
    private long cachedTokens;
    private long reasoningTokens;
    private int modelCalls;
    private final Map<String, SubagentTrace> subagents = new java.util.concurrent.ConcurrentHashMap<>();
    private final Map<String, List<String>> pendingSubagentTasks = new java.util.concurrent.ConcurrentHashMap<>();
    private int parallelSpawns;

    private record ToolSignature(String name, Map<String, Object> input) {}

    /** One child agent invocation, from its tagged start event to its tagged end event. */
    private static final class SubagentTrace {
        private final String id;
        private final String role;
        private final String task;
        private final long startedAt = System.currentTimeMillis();
        private int steps;
        private String tool = "";
        private String summary = "";
        private String reason = "";
        private boolean resultSeen;

        private SubagentTrace(String id, String role, String task) {
            this.id = id;
            this.role = role;
            this.task = task;
        }
    }

    ConversationEvents(
            ConversationRuntime.Listener emit,
            TaskReportStore reports,
            Consumer<String> activeRun) {
        this.emit = emit;
        this.reports = reports;
        this.activeRun = activeRun;
    }

    @Override
    public Set<ExtensionPoint> activePoints() {
        return Set.of(ExtensionPoint.ON_REASONING, ExtensionPoint.ON_ACTING);
    }

    @Override
    public Flux<AgentEvent> onReasoning(Agent agent, RuntimeContext context, ReasoningInput input,
            Function<ReasoningInput, Flux<AgentEvent>> next) {
        return Flux.defer(() -> {
            String runId = context.getRunId();
            syncRun(runId);
            activeRun.accept(runId);
            phase(runId, ++step, "reasoning");
            return next.apply(input);
        });
    }

    @Override
    public Flux<AgentEvent> onActing(Agent agent, RuntimeContext context, ActingInput input,
            Function<ActingInput, Flux<AgentEvent>> next) {
        return Flux.defer(() -> {
            String runId = context.getRunId();
            syncRun(runId);
            activeRun.accept(runId);
            recordPlan(context, input.toolCalls());
            noteSpawn(input.toolCalls());
            phase(runId, Math.max(1, step), "acting");
            String repeatStop = checkRepeatedToolLoop(input.toolCalls());
            if (repeatStop != null) {
                stopReason = repeatStop;
                return Flux.concat(next.apply(input), Flux.just(new RequestStopEvent(repeatStop)));
            }
            return next.apply(input);
        });
    }

    void publish(String runId, AgentEvent event) {
        boolean fromSubagent = event.getSource() != null && !event.getSource().isBlank();
        if (event instanceof ModelCallEndEvent e) {
            if (e.getUsage() != null) {
                var usage = e.getUsage();
                inputTokens += usage.getInputTokens();
                outputTokens += usage.getOutputTokens();
                cachedTokens += usage.getCachedTokens();
                reasoningTokens += usage.getReasoningTokens();
                modelCalls++;
                var payload = new java.util.LinkedHashMap<String, Object>();
                payload.put("replyId", e.getReplyId() == null ? "" : e.getReplyId());
                payload.put("stepInputTokens", usage.getInputTokens());
                payload.put("stepOutputTokens", usage.getOutputTokens());
                payload.put("stepCachedTokens", usage.getCachedTokens());
                payload.put("stepReasoningTokens", usage.getReasoningTokens());
                payload.put("inputTokens", inputTokens);
                payload.put("outputTokens", outputTokens);
                payload.put("cachedTokens", cachedTokens);
                payload.put("reasoningTokens", reasoningTokens);
                payload.put("totalTokens", inputTokens + outputTokens);
                payload.put("modelCalls", modelCalls);
                emit.event(runId, "usage", Map.copyOf(payload));
            }
            return;
        }
        if (fromSubagent) {
            publishSubagent(runId, event);
            return;
        }
        if (event instanceof ExceedMaxItersEvent e) {
            phase(runId, e.getCurrentIter(), "summary");
        } else if (event instanceof ThinkingBlockDeltaEvent e) {
            if (e.getDelta() != null && !e.getDelta().isEmpty()) {
                emit.event(runId, "thinking",
                        Map.of("delta", e.getDelta(),
                                "replyId", e.getReplyId() == null ? "" : e.getReplyId()));
            }
        } else if (event instanceof TextBlockDeltaEvent e) {
            emit.event(runId, "text", Map.of("delta", e.getDelta(), "replyId", e.getReplyId()));
        } else if (event instanceof ToolCallStartEvent e) {
            emit.event(runId, "tool-start",
                    Map.of("toolId", e.getToolCallId(), "name", e.getToolCallName()));
        } else if (event instanceof ToolCallDeltaEvent e) {
            emit.event(runId, "tool-args",
                    Map.of("toolId", e.getToolCallId(), "delta", e.getDelta()));
        } else if (event instanceof ToolResultStartEvent e) {
            emit.event(runId, "tool-execution",
                    Map.of("toolId", e.getToolCallId(), "name", e.getToolCallName()));
        } else if (event instanceof ToolProgressEvent e) {
            String delta = e.getText();
            if (delta != null && !delta.isEmpty()) {
                emit.event(runId, "tool-progress",
                        Map.of("toolId", e.getToolCallId(), "delta", delta));
            }
        } else if (event instanceof ToolResultTextDeltaEvent e) {
            emit.event(runId, "tool-output",
                    Map.of("toolId", e.getToolCallId(), "delta", e.getDelta()));
        } else if (event instanceof ToolResultEndEvent e) {
            emit.event(runId, "tool-end",
                    Map.of("toolId", e.getToolCallId(), "status", e.getState().toString()));
        } else if (event instanceof AgentResultEvent e) {
            var result = e.getResult();
            var reason = result.getGenerateReason();
            String text = result.getTextContent();
            if ((text == null || text.isBlank())
                    && reason == GenerateReason.MIDDLEWARE_STOP_REQUESTED
                    && stopReason != null) {
                text = stopReason;
            }
            emit.event(runId, "result",
                    Map.of("id", result.getId(), "text", text == null ? "" : text,
                            "reason", reason == null ? "" : reason.name()));
        }
    }

    /**
     * Maps a child agent's tagged events onto the desktop subagent card protocol.
     *
     * <p>The child's events all carry a {@code parent/role/session} source tag, so one flat parent
     * stream still yields per-invocation start, progress and end records. Nothing the child says is
     * forwarded into the main transcript: only these card events cross the boundary.
     */
    private void publishSubagent(String runId, AgentEvent event) {
        String source = event.getSource();
        if (event instanceof io.agentscope.core.event.AgentStartEvent start) {
            String role = start.getName() != null && !start.getName().isBlank() ? start.getName() : roleOf(source);
            String task = this.popTask(role);
            var trace = new SubagentTrace(source, role, task);
            subagents.put(source, trace);
            var payload = new java.util.LinkedHashMap<String, Object>();
            payload.put("id", source);
            payload.put("role", role);
            payload.put("agentId", role);
            payload.put("task", task);
            payload.put("startedAt", trace.startedAt);
            payload.put("parallel", parallelSpawns);
            emit.event(runId, "subagent-start", Map.copyOf(payload));
            return;
        }
        var trace = subagents.computeIfAbsent(source,
                key -> new SubagentTrace(key, roleOf(key), ""));
        if (event instanceof ToolCallStartEvent call) {
            trace.steps++;
            trace.tool = call.getToolCallName() == null ? "" : call.getToolCallName();
            var payload = new java.util.LinkedHashMap<String, Object>();
            payload.put("id", source);
            payload.put("role", trace.role);
            payload.put("source", source);
            payload.put("name", trace.tool);
            payload.put("action", trace.tool);
            payload.put("step", trace.steps);
            payload.put("steps", trace.steps);
            payload.put("task", trace.task);
            emit.event(runId, "subagent-step", Map.copyOf(payload));
            return;
        }
        if (event instanceof TextBlockDeltaEvent delta) {
            if (delta.getDelta() != null)
                trace.summary = (trace.summary + delta.getDelta()).length() > 4000
                        ? (trace.summary + delta.getDelta()).substring(0, 4000)
                        : trace.summary + delta.getDelta();
            return;
        }
        if (event instanceof AgentResultEvent result) {
            trace.resultSeen = true;
            trace.reason = result.getResult().getGenerateReason() == null
                    ? "" : result.getResult().getGenerateReason().name();
            String text = result.getResult().getTextContent();
            if (text != null && !text.isBlank()) trace.summary = text;
            return;
        }
        if (event instanceof io.agentscope.core.event.AgentEndEvent) {
            subagents.remove(source);
            var payload = new java.util.LinkedHashMap<String, Object>();
            payload.put("id", source);
            payload.put("role", trace.role);
            payload.put("status", subagentStatus(trace));
            payload.put("durationMs", System.currentTimeMillis() - trace.startedAt);
            payload.put("steps", trace.steps);
            payload.put("result", trace.summary.strip());
            payload.put("task", trace.task);
            emit.event(runId, "subagent-end", Map.copyOf(payload));
        }
    }

    /**
     * Emits the terminal card for a subagent the caller stopped on purpose.
     *
     * <p>A manually cancelled child never delivers its {@code AgentEndEvent} to the parent stream,
     * because cancelling the child subscription ends event forwarding. Without this record the
     * desktop card would stay on "running" forever, so the control plane that performed the stop
     * closes the card itself.
     *
     * @return true when a live subagent trace was closed
     */
    boolean cancelSubagent(String runId, String source) {
        if (source == null || source.isBlank()) return false;
        var trace = subagents.remove(source);
        if (trace == null) return false;
        emitCancelled(runId, trace);
        return true;
    }

    /** Closes every live subagent card with {@code CANCELLED}, used when the parent stops. */
    void cancelAllSubagents(String runId) {
        for (var entry : List.copyOf(subagents.entrySet())) {
            if (subagents.remove(entry.getKey(), entry.getValue())) {
                emitCancelled(runId, entry.getValue());
            }
        }
    }

    private void emitCancelled(String runId, SubagentTrace trace) {
        var payload = new java.util.LinkedHashMap<String, Object>();
        payload.put("id", trace.id);
        payload.put("role", trace.role);
        payload.put("status", "CANCELLED");
        payload.put("durationMs", System.currentTimeMillis() - trace.startedAt);
        payload.put("steps", trace.steps);
        payload.put("result", trace.summary.strip());
        payload.put("task", trace.task);
        emit.event(runId, "subagent-end", Map.copyOf(payload));
    }

    private static String subagentStatus(SubagentTrace trace) {
        return switch (trace.reason) {
            case "INTERRUPTED" -> "CANCELLED";
            case "MAX_ITERATIONS", "ALL_TOOLS_DENIED" -> "ERROR";
            default -> trace.resultSeen || !trace.summary.isBlank() ? "SUCCESS" : "CANCELLED";
        };
    }

    private static String roleOf(String source) {
        if (source == null) return "";
        String[] parts = source.split("/");
        return parts.length < 2 ? source : parts[parts.length - 2];
    }

    private static String taskOf(Map<String, Object> input) {
        if (input == null) return "";
        Object task = input.get("task");
        if (task == null) task = input.get("message");
        return task instanceof String text ? text.replaceAll("\\s+", " ").strip() : "";
    }

    private String popTask(String role) {
        var pending = pendingSubagentTasks.get(role);
        if (pending == null) return "";
        synchronized (pending) {
            return pending.isEmpty() ? "" : pending.remove(0);
        }
    }

    private void noteSpawn(List<ToolUseBlock> calls) {
        if (calls == null || calls.isEmpty()) return;
        int spawns = 0;
        for (ToolUseBlock call : calls) {
            if (!"agent_spawn".equals(call.getName())) continue;
            String role = call.getInput().get("agent_id") instanceof String value ? value : "";
            if (role.isBlank()) continue;
            var pending = pendingSubagentTasks.computeIfAbsent(
                    role, ignored -> new java.util.concurrent.CopyOnWriteArrayList<>());
            synchronized (pending) {
                pending.add(taskOf(call.getInput()));
            }
            spawns++;
        }
        parallelSpawns = spawns > 1 ? spawns : Math.max(1, subagents.size() + spawns);
    }

    private void syncRun(String runId) {        if (!Objects.equals(currentRunId, runId)) {
            currentRunId = runId;
            step = 0;
            lastToolSignature = null;
            consecutiveRepeats = 0;
            stopReason = null;
            inputTokens = 0;
            outputTokens = 0;
            cachedTokens = 0;
            reasoningTokens = 0;
            modelCalls = 0;
            subagents.clear();
            pendingSubagentTasks.clear();
            parallelSpawns = 0;
        }
    }

    private String checkRepeatedToolLoop(List<ToolUseBlock> calls) {
        if (calls == null || calls.isEmpty()) {
            lastToolSignature = null;
            consecutiveRepeats = 0;
            return null;
        }
        var signature = calls.stream()
                .map(call -> new ToolSignature(
                        call.getName(),
                        call.getInput() == null ? Map.of() : call.getInput()))
                .toList();
        if (signature.equals(lastToolSignature)) {
            consecutiveRepeats++;
        } else {
            lastToolSignature = signature;
            consecutiveRepeats = 1;
        }
        if (consecutiveRepeats >= MAX_REPEAT_TOOL_CALLS) {
            return "检测到连续 " + MAX_REPEAT_TOOL_CALLS + " 次重复执行相同的工具调用，已自动中止循环。";
        }
        return null;
    }

    private void recordPlan(RuntimeContext context, List<ToolUseBlock> calls) {
        if (context.getSessionId() == null || context.getRunId() == null) return;
        for (ToolUseBlock call : calls) {
            if (!"todo_write".equals(call.getName()) || call.getInput() == null) continue;
            Object raw = call.getInput().get("todos");
            if (!(raw instanceof List<?> items)) continue;
            var steps = new ArrayList<TaskReportStore.PlanStep>();
            for (Object item : items) {
                if (!(item instanceof Map<?, ?> value)) continue;
                steps.add(new TaskReportStore.PlanStep(
                        text(value.get("content")),
                        text(value.get("status")),
                        text(value.get("priority"))));
            }
            try {
                var plan = reports.savePlan(context.getSessionId(), context.getRunId(), steps);
                emit.event(context.getRunId(), "plan", plan);
            } catch (RuntimeException ignored) {
                // The todo tool reports its own validation error; report persistence is best effort.
            }
        }
    }

    private static String text(Object value) {
        return value instanceof String text ? text : "";
    }

    private void phase(String runId, int current, String phase) {
        emit.event(runId, "loop-phase", Map.of("step", current, "phase", phase));
    }
}
