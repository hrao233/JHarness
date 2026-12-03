package local.jharness;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.core.JsonToken;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import io.agentscope.core.agent.RuntimeContext;
import io.agentscope.core.message.Base64Source;
import io.agentscope.core.message.ContentBlock;
import io.agentscope.core.message.ImageBlock;
import io.agentscope.core.message.Msg;
import io.agentscope.core.message.MsgRole;
import io.agentscope.core.message.TextBlock;
import io.agentscope.core.message.ThinkingBlock;
import io.agentscope.core.message.ToolResultBlock;
import io.agentscope.core.message.ToolResultState;
import io.agentscope.core.model.GenerateOptions;
import io.agentscope.core.model.Model;
import io.agentscope.core.model.ModelCreationContext;
import io.agentscope.core.model.ModelRegistry;
import io.agentscope.core.session.SessionViews;
import io.agentscope.core.session.SessionRecovery;
import io.agentscope.core.session.SessionEvent;
import io.agentscope.core.session.SessionLog;
import io.agentscope.core.session.SessionProjection;
import io.agentscope.core.state.AgentState;
import io.agentscope.core.util.JsonUtils;
import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.PrintStream;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.time.Duration;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.Executors;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.SynchronousQueue;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import local.jharness.agent.AutomationStore;
import local.jharness.agent.BackgroundProcessManager;
import local.jharness.agent.ConversationRuntime;
import local.jharness.agent.DurableApprovalStore;
import local.jharness.agent.DurableConversation;
import local.jharness.agent.ProjectCheckpointStore;
import local.jharness.agent.ProjectTools;
import local.jharness.agent.SessionArchive;
import local.jharness.agent.TaskReportStore;
import local.jharness.mcp.McpServerManager;
import local.jharness.memory.ProjectMemory;
import local.jharness.model.ChatGptCredentials;
import local.jharness.model.ChatGptPlanModel;
import local.jharness.plugin.ExternalPluginManager;
import local.jharness.search.SessionSearchIndex;

public final class Backend {
    private static final String USER_ID = "local";

    private final ObjectMapper json = new ObjectMapper();
    private final PrintStream protocol;
    private final ChatGptCredentials chatGptCredentials = new ChatGptCredentials(this::send);
    private final Object executionLock = new Object();

    /**
     * Total time granted to live turns for a graceful shutdown.
     *
     * <p>The desktop grants a 5s exit window; keeping the interrupt-and-release phase inside 1.5s
     * leaves room for resource teardown and process exit, so a normal window close never leaves a
     * session writer lease behind.
     */
    static final Duration SHUTDOWN_WINDOW = Duration.ofMillis(1500);
    private final java.util.Set<String> durableRuns = new java.util.HashSet<>();
    private final Map<String, String> executingSessions = new java.util.HashMap<>();
    private final Map<String, java.util.LinkedHashMap<String, Map<String, Object>>> recentSubagents =
            new java.util.LinkedHashMap<>();
    private final Map<String, String> rerunningSessions = new java.util.HashMap<>();
    private final Object bookmarkLock = new Object();
    private final Path dataDirectory;
    private final SessionSearchIndex sessionSearch;
    private final ExternalPluginManager externalPlugins;
    private final Map<String, ExternalPluginManager> projectPlugins = new java.util.concurrent.ConcurrentHashMap<>();
    private final McpServerManager globalMcpServers;
    private final Map<String, McpServerManager> projectMcpServers = new java.util.concurrent.ConcurrentHashMap<>();
    private final local.jharness.browser.BrowserHostRegistry browsers;
    private final AutomationStore automations;
    private final BackgroundProcessManager backgroundProcesses = new BackgroundProcessManager(
            summary -> event("", "background-changed", summary));
    private final ConversationRuntime conversations = new ConversationRuntime(this::event, Backend::describe);
    private final DurableConversation durableConversations =
            new DurableConversation(this::event, Backend::describe, conversations);

    private record ChatMessage(String id, String role, String text, String thinking, String timestamp,
            int turn, boolean interrupted) {}
    private record Bookmark(String id, String projectId, String sessionId, String messageId,
            int turn, String role, String text) {}
    private record SearchMatch(String projectId, String sessionId, String messageId, String excerpt) {}

    Backend(PrintStream protocol, Path dataDirectory) {
        this.protocol = protocol;
        this.dataDirectory = dataDirectory;
        this.browsers = new local.jharness.browser.BrowserHostRegistry(dataDirectory);
        this.automations = new AutomationStore(AutomationStore.resolveDefaultFile(dataDirectory));
        this.sessionSearch = new SessionSearchIndex(dataDirectory.resolve("session-search.sqlite"));
        this.externalPlugins = new ExternalPluginManager(dataDirectory);
        this.globalMcpServers = new McpServerManager(dataDirectory);
    }

    public static void main(String[] args) throws Exception {
        var protocol = new PrintStream(System.out, true, StandardCharsets.UTF_8);
        System.setOut(System.err);
        var backend = new Backend(protocol, Path.of(args[0]).toAbsolutePath().normalize());
        Files.createDirectories(backend.dataDirectory);
        backend.run(System.in);
    }

    void run(InputStream input) throws IOException {
        var workers = Executors.newFixedThreadPool(4);
        var stops = Executors.newSingleThreadExecutor();
        var controls = Executors.newSingleThreadExecutor();
        var commitWorkers = new ThreadPoolExecutor(0, 4, 30, TimeUnit.SECONDS, new SynchronousQueue<>());
        var requests = json.reader().with(DeserializationFeature.FAIL_ON_TRAILING_TOKENS);
        try (var reader = new BufferedReader(new InputStreamReader(input, StandardCharsets.UTF_8))) {
            String line;
            while ((line = reader.readLine()) != null) {
                if (line.isBlank()) continue;
                JsonNode request;
                try {
                    request = requests.readTree(line);
                } catch (JsonProcessingException invalid) {
                    System.err.println("stdio: invalid JSON request");
                    String id = recoverRequestId(line);
                    if (id != null) send(Map.of("id", id, "error", "请求 JSON 格式无效。"));
                    continue;
                }
                if (!request.isObject()) {
                    System.err.println("stdio: expected a request object");
                    continue;
                }
                try {
                    switch (request.path("method").asText()) {
                        case "hostCredentials" -> chatGptCredentials.receive(request.path("params"));
                        case "stop" -> stops.execute(() -> handle(request));
                        // Approval and live-turn controls must bypass blocking search/test/rerun requests.
                        case "approve", "steer", "changePermission" -> controls.execute(() -> handle(request));
                        case "generateCommitMessage" -> commitWorkers.execute(() -> handle(request));
                        default -> workers.execute(() -> handle(request));
                    }
                } catch (Throwable error) {
                    System.err.println("stdio: request dispatch failed (" + error.getClass().getSimpleName() + ")");
                    if (error instanceof Error) error.printStackTrace(System.err);
                    if (request.hasNonNull("id")) send(Map.of("id", request.path("id").asText(), "error",
                            error instanceof RejectedExecutionException ? "后端正忙，请稍后重试。" : describe(error)));
                }
            }
        } finally {
            closeResources();
            stops.shutdownNow();
            controls.shutdownNow();
            workers.shutdownNow();
            commitWorkers.shutdownNow();
        }
    }

    // Only trust a complete top-level id token before the syntax error.
    private String recoverRequestId(String line) {
        try (var parser = json.createParser(line)) {
            if (parser.nextToken() != JsonToken.START_OBJECT) return null;
            while (parser.nextToken() == JsonToken.FIELD_NAME) {
                String field = parser.currentName();
                JsonToken value = parser.nextToken();
                if ("id".equals(field) && (value == JsonToken.VALUE_STRING || value == JsonToken.VALUE_NUMBER_INT))
                    return parser.getText();
                parser.skipChildren();
            }
        } catch (IOException ignored) {
            // The malformed prefix contained no usable id.
        }
        return null;
    }

    void closeResources() {
        // Interrupt live turns first and give them a bounded window to write their terminal
        // records and release the session writer lease. Without this the desktop's next start
        // waits out the two minute lease left by an abrupt kill.
        long deadline = System.nanoTime() + SHUTDOWN_WINDOW.toNanos();
        conversations.shutdown(remaining(deadline));
        durableConversations.close(remaining(deadline));
        conversations.close();
        backgroundProcesses.close();
        browsers.close();
        projectPlugins.values().forEach(ExternalPluginManager::close);
        externalPlugins.close();
        projectMcpServers.values().forEach(McpServerManager::close);
        globalMcpServers.close();
    }

    private static Duration remaining(long deadline) {
        long nanos = deadline - System.nanoTime();
        return nanos <= 0 ? Duration.ZERO : Duration.ofNanos(nanos);
    }

    void handle(JsonNode request) {
        String id = request.path("id").asText();
        try {
            JsonNode params = request.path("params");
            Object result = switch (request.path("method").asText()) {
                case "configureBrowserBridge" -> {
                    browsers.configure(identifier(params,"projectId"), required(params,"url"));
                    yield true;
                }
                case "browserState" -> browsers.state(identifier(params,"projectId"));
                case "browserNavigate", "browserControl" -> browsers.control(identifier(params,"projectId"),
                        request.path("method").asText().equals("browserNavigate") ? "navigate" : required(params,"action"),
                        params.path("url").asText());
                case "ping" -> Map.of("version", "0.3.0");
                case "testModel" -> testModel(params);
                case "history" -> history(params);
                case "antigravityContext" -> antigravityContext(params);
                case "recordAntigravityTurn" -> recordAntigravityTurn(params);
                case "memoryList" -> {
                    try (var memory = projectMemory(params)) {
                        yield memory.list(memoryContext());
                    }
                }
                case "memoryRead" -> {
                    try (var memory = projectMemory(params)) {
                        yield memory.read(memoryContext(), required(params, "name"), params.path("archive").asBoolean());
                    }
                }
                case "memorySearch" -> {
                    try (var memory = projectMemory(params)) {
                        yield memory.search(memoryContext(), required(params, "query"));
                    }
                }
                case "memoryUpdate" -> updateMemory(params);
                case "searchSessions" -> searchSessions(params);
                case "listBookmarks" -> listBookmarks();
                case "addBookmark" -> addBookmark(params);
                case "removeBookmark" -> removeBookmark(params);
                case "importBookmarks" -> importBookmarks(params);
                case "chat", "resumeTask", "reconcileTask" -> beginExecution(request.path("method").asText(), params);
                case "task" -> currentTask(params);
                case "tasks" -> listTasks(params);
                case "cancelTask" -> cancelTask(params);
                case "context" -> sessionContext(params);
                case "forkSession" -> forkSession(params);
                case "exportSession" -> exportSession(params);
                case "listExternalPlugins" -> pluginRegistry(params).list();
                case "installExternalPlugin" -> installExternalPlugin(params);
                case "setExternalPluginEnabled" -> pluginRegistry(params).setEnabled(
                        required(params, "pluginId"), params.path("enabled").asBoolean(false));
                case "previewPluginUpgrade" -> pluginRegistry(params).previewUpgrade(required(params, "pluginId"));
                case "upgradeExternalPlugin" -> pluginRegistry(params).upgrade(required(params, "pluginId"),
                        required(params, "fromDigest"), required(params, "toDigest"));
                case "uninstallExternalPlugin" -> pluginRegistry(params).uninstall(required(params, "pluginId"));
                case "listMcpServers" -> mcpRegistry(params).list();
                case "saveMcpServer" -> mcpRegistry(params).save(
                        params.path("server"), params.path("expectedDigest").asText(null));
                case "setMcpServerEnabled" -> mcpRegistry(params).setEnabled(
                        required(params, "serverId"), params.path("enabled").asBoolean(false),
                        params.path("expectedDigest").asText(null));
                case "testMcpServer" -> mcpRegistry(params).test(required(params, "serverId"));
                case "removeMcpServer" -> mcpRegistry(params).remove(required(params, "serverId"));
                case "checkpoints" -> checkpointStore(params).list(params.path("sessionId").asText(""));
                case "checkpoint" -> checkpointStore(params).get(identifier(params, "checkpointId"));
                case "restoreCheckpoint" -> checkpointStore(params).restore(
                        identifier(params, "checkpointId"));
                case "previewChangeSet" -> checkpointStore(params).previewRun(
                        identifier(params, "sessionId"), identifier(params, "runId"));
                case "restoreChangeSet" -> checkpointStore(params).restoreRun(
                        identifier(params, "sessionId"), identifier(params, "runId"));
                case "changeSets" -> checkpointStore(params).changeSets(
                        identifier(params, "sessionId"), identifier(params, "runId"));
                case "taskReport" -> taskReport(params);
                case "rerunCommand" -> rerunCommand(params);
                case "commandLog" -> new TaskReportStore(workspace(params)).commandLog(
                        identifier(params, "sessionId"), identifier(params, "runId"), identifier(params, "commandId"));
                case "taskArtifact" -> new TaskReportStore(workspace(params)).artifact(
                        identifier(params, "sessionId"), identifier(params, "artifactId"));
                case "verifyCriterion", "verifyJsonCriterion" -> verifyAcceptance(params,
                        "verifyJsonCriterion".equals(request.path("method").asText()));
                case "changePermission" -> {
                    String run = identifier(params, "runId");
                    yield conversations.changePermission(run, identifier(params, "projectId"),
                            identifier(params, "sessionId"), required(params, "permission"));
                }
                case "stop" -> {
                    String run = identifier(params, "runId");
                    conversations.stop(run);
                    durableConversations.stop(run);
                    browsers.stop(run);
                    yield true;
                }
                case "steer" -> {
                    String run = identifier(params, "runId");
                    String message = required(params, "message");
                    yield conversations.steer(run, message) || durableConversations.steer(run, message);
                }
                case "stopSubagent" -> stopSubagent(params);
                case "subagents" -> subagents(params);
                case "approvals" -> listApprovals(params);
                case "dismissApproval" -> dismissApproval(params);
                case "approve" -> conversations.approve(identifier(params, "runId"),
                        identifier(params, "approvalId"), params.path("allow").asBoolean(false));
                case "listAutomations" -> automations.list(params.path("projectId").asText(""));
                case "listBackgroundProcesses" -> backgroundProcesses.list(identifier(params, "projectId"));
                case "readBackgroundProcess" -> backgroundProcesses.read(
                        identifier(params, "projectId"),
                        required(params, "processId"),
                        params.path("tailLines").asInt(120));
                case "stopBackgroundProcess" -> backgroundProcesses.stop(
                        identifier(params, "projectId"), required(params, "processId"));
                case "stopProjectBackgroundProcesses" -> backgroundProcesses.stopProject(identifier(params, "projectId"));
                case "generateCommitMessage" -> generateCommitMessage(params);
                case "listProjectFiles" -> ProjectTools.listVisibleFiles(
                        Path.of(required(params, "projectPath")).toRealPath(),
                        Math.min(3000, Math.max(50, params.path("limit").asInt(2000))));
                default -> throw new IllegalArgumentException("未知操作。");
            };
            send(Map.of("id", id, "result", result));
        } catch (Throwable error) {
            if (error instanceof Error) error.printStackTrace(System.err);
            send(Map.of("id", id, "error", describe(error)));
        }
    }

    private Object testModel(JsonNode params) {
        var message = Msg.builder().role(MsgRole.USER)
                .content(TextBlock.builder().text("Reply with OK.").build()).build();
        Model model = model(params);
        var stream = model.stream(List.of(message), List.of(), GenerateOptions.builder().build());
        if (model instanceof ChatGptPlanModel) {
            // Verify the terminal event as well as the text.
            stream = stream.collectList().flatMapMany(reactor.core.publisher.Flux::fromIterable);
        }
        boolean received = Boolean.TRUE.equals(stream
                .any(chunk -> chunk.getContent().stream().anyMatch(TextBlock.class::isInstance))
                .block(Duration.ofSeconds(25)));
        if (!received) {
            throw new IllegalStateException("模型没有返回内容。");
        }
        return Map.of("model", model.getModelName());
    }

    private List<ChatMessage> history(JsonNode params) throws Exception {
        var context = context(params);
        var log = ConversationRuntime.openSession(workspace(params), context);
        return visibleHistory(SessionViews.transcript(log), SessionViews.interruptedDrafts(log));
    }

    private List<Map<String, String>> antigravityContext(JsonNode params) throws Exception {
        var log = ConversationRuntime.openSession(workspace(params), context(params));
        var transcript = SessionViews.transcript(log);
        List<ChatMessage> messages = visibleHistory(transcript);
        int start = 0;
        if (params.path("resume").asBoolean()) {
            var lastByRun = new LinkedHashMap<String, String>();
            String boundary = null;
            for (var event : log.scan(0, transcript.asOfSeq())) {
                String runId = event.executionRunId();
                if (isAntigravityStart(event)) lastByRun.put(runId, runId);
                if (!lastByRun.containsKey(runId)) continue;
                if (event.type().equals("message/assistant")) {
                    Msg message = JsonUtils.getJsonCodec().convertValue(event.data().get("message"), Msg.class);
                    lastByRun.put(runId, message.getId());
                }
                if (event.type().equals("run/end")) {
                    String messageId = lastByRun.remove(runId);
                    if (!"failed".equals(event.data().get("reason"))) boundary = messageId;
                }
            }
            for (int i = messages.size() - 1; boundary != null && i >= 0; i--) {
                if (boundary.equals(messages.get(i).id())) { start = i + 1; break; }
            }
        }
        // ACP already owns its original context. Hand off only recent visible conversation text.
        var result = new ArrayList<Map<String, String>>();
        int remaining = 48_000;
        for (int i = messages.size() - 1; i >= start && remaining > 0; i--) {
            var message = messages.get(i);
            String text = message.text();
            if (text.length() > remaining) text = "… " + text.substring(text.length() - remaining);
            result.add(Map.of("role", message.role(), "text", text));
            remaining -= text.length() + 40;
        }
        java.util.Collections.reverse(result);
        return result;
    }

    private static boolean isAntigravityStart(SessionEvent event) {
        return event.type().equals("run/start") && "antigravity".equals(event.data().get("agent"));
    }

    /** Restores the provider-neutral messages recorded after the last native state checkpoint. */
    private static void importAntigravityMessages(SessionLog log, String sessionId) {
        long head = log.head().seq();
        var externalRuns = new HashSet<String>();
        var messages = new ArrayList<Msg>();
        for (var event : log.scan(0, head)) {
            switch (event.type()) {
                case "state/checkpoint", "migration/baseline", "state/restored" -> messages.clear();
                case "run/start" -> { if (isAntigravityStart(event)) externalRuns.add(event.executionRunId()); }
                case "run/end" -> externalRuns.remove(event.executionRunId());
                case "message/user", "message/assistant" -> {
                    if (externalRuns.contains(event.executionRunId())) messages.add(JsonUtils.getJsonCodec()
                            .convertValue(event.data().get("message"), Msg.class));
                }
                default -> { }
            }
        }
        if (messages.isEmpty()) return;
        String writerId = "antigravity-handoff:" + UUID.randomUUID();
        var writer = log.acquire(writerId, Duration.ofSeconds(15));
        try {
            var projection = SessionProjection.read(log);
            if (projection.asOfSeq() != head) throw new IllegalStateException("会话刚刚更新，请重新发送消息。");
            if (!projection.uncertainToolCalls().isEmpty())
                throw new IllegalStateException("请先核对会话中未完成的工具操作。");
            var state = projection.restore();
            if (state == null) state = AgentState.builder().sessionId(sessionId).build();
            state.contextMutable().addAll(messages);
            var event = new SessionEvent(1, UUID.randomUUID().toString(), head + 1, System.currentTimeMillis(),
                    "state/checkpoint", null, null, true,
                    JsonUtils.getJsonCodec().toJson(Map.of("stateJson", state.toJson(), "reason", "antigravity_handoff")));
            log.commit(writer, writerId, head, List.of(event));
        } finally {
            log.release(writer);
        }
    }

    private boolean recordAntigravityTurn(JsonNode params) throws Exception {
        String runId = identifier(params, "runId");
        String replyId = identifier(params, "replyId");
        String message = required(params, "message");
        String reply = params.path("text").asText("");
        String reason = required(params, "status");
        var log = ConversationRuntime.openSession(workspace(params), context(params));
        var writer = log.acquire("antigravity:" + runId, Duration.ofSeconds(15));
        try {
            long head = log.head().seq();
            for (var event : log.scan(0, head)) {
                if (runId.equals(event.executionRunId())) return true;
            }
            long now = System.currentTimeMillis();
            String status = "end_turn".equals(reason) ? "completed" : "cancelled";
            var outcome = Map.of("status", status, "reason", reason);
            var events = new ArrayList<SessionEvent>();
            events.add(antigravityEvent(runId, head + 1, now, "run/start", Map.of("agent", "antigravity")));
            var user = Msg.builder().id(runId).role(MsgRole.USER).textContent(message).build();
            events.add(antigravityEvent(runId, head + 2, now, "message/user", Map.of("message", user)));
            if (!reply.isBlank()) {
                var assistant = Msg.builder().id(replyId).role(MsgRole.ASSISTANT).textContent(reply).build();
                events.add(antigravityEvent(runId, head + 3, now, "message/assistant", Map.of("message", assistant)));
            }
            events.add(antigravityEvent(runId, head + events.size() + 1, now, "turn/" + status, outcome));
            events.add(antigravityEvent(runId, head + events.size() + 1, now, "run/end", outcome));
            log.commit(writer, "antigravity:" + runId, head, events);
            return true;
        } finally {
            log.release(writer);
        }
    }

    private static SessionEvent antigravityEvent(String runId, long seq, long now, String type, Object payload) {
        return new SessionEvent(1, UUID.randomUUID().toString(), seq, now, type, runId, runId, true,
                JsonUtils.getJsonCodec().toJson(payload));
    }

    private List<ChatMessage> visibleHistory(SessionViews.Transcript transcript) {
        return visibleHistory(transcript, List.of());
    }

    /**
     * Builds the desktop transcript, appending a partially streamed reply when one exists.
     *
     * <p>{@code model/chunk} events are committed while a reply streams, so an interrupted turn
     * still owns the text the user already saw. It is projected as one explicitly interrupted
     * assistant message so reopening the session shows the real content instead of an empty gap.
     */
    private List<ChatMessage> visibleHistory(
            SessionViews.Transcript transcript, List<SessionViews.InterruptedDraft> drafts) {
        var history = new ArrayList<ChatMessage>();
        int turn = 0;
        for (Msg message : transcript.messages()) {
            boolean user = message.getRole() == MsgRole.USER;
            if ((!user && message.getRole() != MsgRole.ASSISTANT) || message.getTextContent().isBlank()) continue;
            if (user) turn++;
            String text = user && message.getMetadata() != null
                    && message.getMetadata().get("jharnessDisplay") instanceof String display
                    ? display : message.getTextContent();
            String thinking = user ? "" : message.getContentBlocks(ThinkingBlock.class).stream()
                    .map(ThinkingBlock::getThinking)
                    .filter(java.util.Objects::nonNull)
                    .collect(java.util.stream.Collectors.joining());
            history.add(new ChatMessage(message.getId(), user ? "user" : "assistant", text,
                    thinking, message.getTimestamp(), turn, false));
        }
        for (var draft : drafts) {
            if (draft.empty()) continue;
            history.add(new ChatMessage(
                    draft.messageId(),
                    "assistant",
                    draft.text(),
                    draft.thinking(),
                    "",
                    Math.max(1, turn),
                    true));
        }
        return history;
    }

    private List<SearchMatch> searchSessions(JsonNode params) throws Exception {
        String query = required(params, "query");
        String lower = query.toLowerCase(Locale.ROOT);
        var results = new ArrayList<SearchMatch>();
        var allowed = new LinkedHashSet<String>();
        for (JsonNode session : params.path("sessions")) {
            String projectId = identifier(session, "projectId");
            String sessionId = identifier(session, "sessionId");
            allowed.add(sessionId);
            var log = ConversationRuntime.openSession(workspace(session), context(session));
            if (sessionSearch.needsSync(sessionId, log.head().seq())) {
                var transcript = SessionViews.transcript(log);
                var messages = visibleHistory(transcript).stream()
                        .map(message -> new SessionSearchIndex.Message(
                                projectId,
                                sessionId,
                                message.id(),
                                message.turn(),
                                message.role(),
                                message.text()))
                        .toList();
                sessionSearch.sync(sessionId, transcript.asOfSeq(), messages);
            }
            if (session.path("title").asText().toLowerCase(Locale.ROOT).contains(lower)
                    || session.path("projectName").asText().toLowerCase(Locale.ROOT).contains(lower)) {
                results.add(new SearchMatch(projectId, sessionId, null, ""));
            }
        }
        var seen = new HashSet<String>();
        for (var match : sessionSearch.search(query, allowed)) {
            String key = match.sessionId() + "\n" + match.messageId();
            if (!seen.add(key)) continue;
            results.add(new SearchMatch(
                    match.projectId(),
                    match.sessionId(),
                    match.messageId(),
                    excerpt(match.text(), query)));
            if (results.size() == 100) break;
        }
        return results;
    }

    private static String excerpt(String text, String query) {
        int index = text.toLowerCase(Locale.ROOT).indexOf(query.toLowerCase(Locale.ROOT));
        int start = Math.min(text.length(), Math.max(index < 0 ? 0 : index - 28, 0));
        int end = Math.min(text.length(), start + 125);
        return (start > 0 ? "…" : "") + text.substring(start, end).strip()
                + (end < text.length() ? "…" : "");
    }

    private List<Bookmark> listBookmarks() throws Exception {
        Path file = dataDirectory.resolve("bookmarks.json");
        if (!Files.exists(file)) return new ArrayList<>();
        return json.readValue(file.toFile(), new TypeReference<ArrayList<Bookmark>>() {});
    }

    private void saveBookmarks(List<Bookmark> bookmarks) throws Exception {
        Path file = dataDirectory.resolve("bookmarks.json");
        Path temporary = Files.createTempFile(dataDirectory, "bookmarks-", ".tmp");
        try {
            json.writeValue(temporary.toFile(), bookmarks);
            Files.move(temporary, file, StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING);
        } finally {
            Files.deleteIfExists(temporary);
        }
    }

    private List<Bookmark> addBookmark(JsonNode params) throws Exception {
        String messageId = required(params, "messageId");
        ChatMessage message = history(params).stream().filter(item -> item.id().equals(messageId))
                .findFirst().orElseThrow(() -> new IllegalArgumentException("找不到已保存的消息。"));
        String projectId = identifier(params, "projectId");
        String sessionId = identifier(params, "sessionId");
        synchronized (bookmarkLock) {
            var bookmarks = listBookmarks();
            if (bookmarks.stream().noneMatch(item -> item.projectId().equals(projectId)
                    && item.sessionId().equals(sessionId) && messageId.equals(item.messageId()))) {
                bookmarks.add(0, toBookmark(UUID.randomUUID().toString(), projectId, sessionId, message));
                saveBookmarks(bookmarks);
            }
            return bookmarks;
        }
    }

    private List<Bookmark> removeBookmark(JsonNode params) throws Exception {
        String id = identifier(params, "id");
        synchronized (bookmarkLock) {
            var bookmarks = listBookmarks();
            if (bookmarks.removeIf(item -> id.equals(item.id()))) saveBookmarks(bookmarks);
            return bookmarks;
        }
    }

    private boolean importBookmarks(JsonNode params) throws Exception {
        synchronized (bookmarkLock) {
            var bookmarks = listBookmarks();
            int count = bookmarks.size();
            for (JsonNode item : params.path("bookmarks")) {
                String id = identifier(item, "id");
                if (bookmarks.stream().anyMatch(bookmark -> id.equals(bookmark.id()))) continue;
                String projectId = identifier(item, "projectId");
                String sessionId = identifier(item, "sessionId");
                int turn = item.path("turn").asInt();
                String role = required(item, "role");
                String text = item.path("text").asText();
                var message = history(item).stream().filter(value -> value.turn() == turn
                        && role.equals(value.role()) && text.equals(value.text())).findFirst();
                bookmarks.add(message.map(value -> toBookmark(id, projectId, sessionId, value))
                        .orElseGet(() -> new Bookmark(id, projectId, sessionId, null, turn, role, text)));
            }
            if (bookmarks.size() != count) saveBookmarks(bookmarks);
            return true;
        }
    }

    private static Bookmark toBookmark(String id, String projectId, String sessionId, ChatMessage message) {
        return new Bookmark(id, projectId, sessionId, message.id(), message.turn(), message.role(), message.text());
    }

    private String sessionKey(JsonNode params) {
        return identifier(params, "projectId") + "/" + identifier(params, "sessionId");
    }

    private boolean beginExecution(String method, JsonNode params) throws Exception {
        String key = sessionKey(params);
        String run = identifier(params, "runId");
        synchronized (executionLock) {
            if (rerunningSessions.containsKey(key) || rerunningSessions.containsValue(run))
                throw new IllegalStateException("正在本地重跑命令，请稍后再试。");
            boolean queue = method.equals("chat")
                    && (params.path("durable").asBoolean(false)
                            || "durable".equals(params.path("permission").asText()));
            for (var active : executingSessions.entrySet()) {
                if (active.getValue().equals(key) && !(queue && durableRuns.contains(active.getKey()))
                        && !(method.equals("resumeTask") && durableConversations.waitingInQueue(active.getKey())))
                    throw new IllegalStateException("当前会话已有任务正在执行，请稍后再试。");
            }
            if (executingSessions.putIfAbsent(run, key) != null) throw new IllegalStateException("任务已启动。");
            if (queue || !method.equals("chat")) durableRuns.add(run);
        }
        try {
            return switch (method) {
                case "chat" -> startChat(params);
                case "resumeTask" -> resumeTask(params);
                default -> reconcileTask(params);
            };
        } catch (Exception error) {
            synchronized (executionLock) { executingSessions.remove(run, key); durableRuns.remove(run); }
            throw error;
        }
    }

    private List<TaskReportStore.TaskReport> rerunCommand(JsonNode params) throws Exception {
        String key = sessionKey(params);
        String session = identifier(params, "sessionId");
        String run = identifier(params, "runId");
        String command = identifier(params, "commandId");
        Path project = Path.of(required(params, "projectPath")).toRealPath();
        if (!Files.isDirectory(project) || params.has("command"))
            throw new IllegalArgumentException("请选择项目中已记录的命令。");
        synchronized (executionLock) {
            if (executingSessions.containsValue(key) || executingSessions.containsKey(run)
                    || rerunningSessions.containsKey(key) || rerunningSessions.containsValue(run))
                throw new IllegalStateException("任务正在执行，请稍后重跑。");
            rerunningSessions.put(key, run);
        }
        try {
            var head = ConversationRuntime.openSession(workspace(params), context(params)).head();
            if (head.owner() != null && head.leaseUntil() > System.currentTimeMillis())
                throw new IllegalStateException("当前会话正在执行。");
            local.jharness.agent.ProjectCommand.rerun(project, new TaskReportStore(workspace(params)), session, run, command);
            return taskReport(params);
        } finally {
            synchronized (executionLock) { rerunningSessions.remove(key, run); }
        }
    }

    private boolean startChat(JsonNode params) throws Exception {
        String permission = params.path("permission").asText("assist");
        boolean durable = params.path("durable").asBoolean(false) || "durable".equals(permission);
        var request = request(params, permission, true);
        if (params.path("continuesAntigravity").asBoolean()) {
            importAntigravityMessages(ConversationRuntime.openSession(request.workspace(), request.context()),
                    request.context().getSessionId());
        }
        if (durable) durableConversations.submit(request);
        else conversations.start(request);
        return true;
    }

    private boolean resumeTask(JsonNode params) throws Exception {
        String turnId = identifier(params, "turnId");
        durableConversations.resume(
                request(params, resumePermission(params, turnId), false), turnId, answers(params));
        return true;
    }

    /**
     * Resolves the permission mode a resumed turn must keep.
     *
     * <p>The caller's explicit choice wins; otherwise the mode recorded with the turn's input is
     * used, so resuming never silently widens or narrows the original approval policy. Sessions
     * written before the mode was recorded fall back to the historical durable behaviour.
     */
    private String resumePermission(JsonNode params, String turnId) throws Exception {
        String requested = params.path("permission").asText("");
        if (List.of("ask", "assist", "plan", "full", "durable", "create").contains(requested))
            return requested;
        var log = ConversationRuntime.openSession(workspace(params), context(params));
        String recorded = DurableConversation.recordedPermission(log, turnId);
        return recorded.isBlank() ? "durable" : recorded;
    }

    private Object currentTask(JsonNode params) throws Exception {
        var workspace = workspace(params);
        String sessionId = identifier(params, "sessionId");
        var live = durableConversations.liveBrowserTask(workspace,sessionId);
        if (!live.isEmpty()) return live;
        var log = ConversationRuntime.openSession(workspace, context(params));
        var task = durableConversations.describeTask(workspace, sessionId, log);
        if (!task.isEmpty()) return task;
        List<Map<String, Object>> live_ = durableConversations.liveSubagents(workspace, sessionId);
        return live_.isEmpty() ? Map.of() : Map.of("subagents", live_);
    }

    private List<Map<String, Object>> listTasks(JsonNode params) throws Exception {
        var result = new ArrayList<Map<String, Object>>();
        for (var session : params.path("sessions")) {
            String projectId = identifier(session, "projectId");
            String sessionId = identifier(session, "sessionId");
            var sessionContext = RuntimeContext.builder()
                    .userId(USER_ID)
                    .sessionId(sessionId)
                    .build();
            var workspace = workspace(session);
            var live = durableConversations.liveBrowserTask(workspace, sessionId);
            var log = ConversationRuntime.openSession(workspace, sessionContext);
            for (var task : durableConversations.describeTasks(workspace, sessionId, log)) {
                if (!task.actionable()) continue;
                var value = new LinkedHashMap<String, Object>();
                value.put("projectId", projectId);
                value.put("sessionId", sessionId);
                value.put("projectName", session.path("projectName").asText(""));
                value.put("sessionTitle", session.path("title").asText(""));
                value.put("commandId", task.commandId());
                value.put("turnId", task.turnId());
                value.put("status", task.status());
                value.put("title", task.title());
                value.put("approvals", task.approvals());
                value.put("uncertain", task.uncertain());
                value.put("uncertainCalls", task.uncertainCalls());
                value.put("permission", task.permission());
                value.put("leaseSeconds", task.leaseSeconds());
                if (task.turnId().equals(live.get("turnId"))) value.putAll(live);
                result.add(value);
            }
        }
        return result;
    }

    private boolean cancelTask(JsonNode params) throws Exception {
        return DurableConversation.cancel(
                ConversationRuntime.openSession(workspace(params), context(params)),
                identifier(params, "turnId"));
    }

    private boolean reconcileTask(JsonNode params) throws Exception {
        String turn = identifier(params, "turnId");
        var decisions = answers(params);
        var request = request(params, resumePermission(params, turn), false);
        var log = ConversationRuntime.openSession(request.workspace(), request.context());
        var task = DurableConversation.taskList(log).stream().filter(t -> t.turnId().equals(turn))
                .findFirst().orElseThrow(() -> new IllegalArgumentException("找不到待核对任务。"));
        var head = log.head();
        if (!task.actionable() || !task.uncertain() || (head.owner() != null && head.leaseUntil() > System.currentTimeMillis()))
            throw new IllegalStateException("当前任务不可核对或仍持有写入租约。");
        if (!task.approvals().stream().map(DurableConversation.Approval::id).collect(java.util.stream.Collectors.toSet()).equals(decisions.keySet()))
            throw new IllegalArgumentException("请确认全部待审批操作。");
        var outcomes = new LinkedHashMap<String, ToolResultBlock>();
        for (var entry : params.path("outcomes").properties()) {
            String toolCallId = entry.getKey();
            if (toolCallId.isBlank() || toolCallId.length() > 200)
                throw new IllegalArgumentException("工具核对标识无效。");
            var value = entry.getValue();
            if (!value.isTextual() && !value.isObject())
                throw new IllegalArgumentException("请选择每项工具操作的核对结果。");
            String state = value.isTextual() ? value.asText() : value.path("status").asText();
            String note = "";
            if (value.isObject()) {
                if (!value.path("note").isTextual() || value.path("note").asText().length() > 1000
                        || value.size() != 2)
                    throw new IllegalArgumentException("工具核对说明无效。");
                note = value.path("note").asText().strip();
            }
            boolean success;
            if (state.equals("success")) success = true;
            else if (state.equals("error")) success = false;
            else throw new IllegalArgumentException("请选择每项工具操作的核对结果。");
            String name = DurableConversation.toolCallName(log, toolCallId);
            String detail = note.isEmpty() ? "" : "\n用户说明：" + note;
            outcomes.put(
                    toolCallId,
                    ToolResultBlock.of(
                                    toolCallId,
                                    name,
                                    TextBlock.builder()
                                            .text(success
                                                    ? "用户核对：该工具操作已在重启前完成。" + detail
                                                    : "用户核对：该工具操作未执行。" + detail)
                                            .build())
                            .withState(success ? ToolResultState.SUCCESS : ToolResultState.ERROR));
        }
        if (outcomes.isEmpty() || !task.uncertainCalls().stream().map(DurableConversation.UncertainCall::id)
                .collect(java.util.stream.Collectors.toSet()).equals(outcomes.keySet())) throw new IllegalArgumentException("没有可核对的工具操作。");
        SessionRecovery.reconcile(log, outcomes, "user_verified_after_interruption");
        durableConversations.resume(request, turn, decisions);
        return true;
    }

    private SessionArchive.ContextSnapshot sessionContext(JsonNode params) throws Exception {
        String sessionId = identifier(params, "sessionId");
        return SessionArchive.inspect(
                ConversationRuntime.openSession(workspace(params), context(params)),
                sessionId);
    }

    private SessionArchive.ForkResult forkSession(JsonNode params) throws Exception {
        String sourceSessionId = identifier(params, "sessionId");
        String branchSessionId = identifier(params, "branchSessionId");
        String messageId = params.path("messageId").asText("");
        if (messageId.length() > 240)
            throw new IllegalArgumentException("无效的消息标识。");
        var source = ConversationRuntime.openSession(workspace(params), context(params));
        var branchContext = RuntimeContext.builder()
                .userId(USER_ID)
                .sessionId(branchSessionId)
                .build();
        var target = ConversationRuntime.openSession(workspace(params), branchContext);
        return SessionArchive.fork(
                source, target, branchSessionId, sourceSessionId, messageId);
    }

    private SessionArchive.ExportDocument exportSession(JsonNode params) throws Exception {
        return SessionArchive.export(
                ConversationRuntime.openSession(workspace(params), context(params)),
                identifier(params, "sessionId"),
                params.path("title").asText(""),
                params.path("format").asText("markdown"));
    }

    private ExternalPluginManager pluginRegistry(JsonNode params) {
        if (!params.hasNonNull("projectId")) return externalPlugins;
        return projectPlugins.computeIfAbsent(identifier(params, "projectId"),
                id -> new ExternalPluginManager(dataDirectory.resolve(id).resolve("plugins")));
    }

    private McpServerManager mcpRegistry(JsonNode params) {
        if (!params.hasNonNull("projectId") || params.path("projectId").asText("").isBlank()) {
            return globalMcpServers;
        }
        return projectMcpServers.computeIfAbsent(identifier(params, "projectId"),
                id -> new McpServerManager(dataDirectory.resolve(id).resolve("mcp")));
    }

    private ExternalPluginManager.Status installExternalPlugin(JsonNode params) {
        return pluginRegistry(params).install(Path.of(required(params, "directory")).toAbsolutePath().normalize());
    }

    private ProjectCheckpointStore checkpointStore(JsonNode params) throws Exception {
        return new ProjectCheckpointStore(
                workspace(params), Path.of(required(params, "projectPath")).toRealPath());
    }

    private TaskReportStore.AcceptanceCriterion verifyAcceptance(JsonNode params, boolean jsonSchema) throws Exception {
        String session = identifier(params, "sessionId");
        String run = identifier(params, "runId");
        String criterion = identifier(params, "criterionId");
        String command = identifier(params, "commandId");
        var reports = new TaskReportStore(workspace(params));
        var result = jsonSchema
                ? reports.verifyJsonCriterion(session, run, criterion, command, required(params, "jsonSchema"))
                : reports.verifyCriterion(session, run, criterion, command, params.path("expectedExitCode").asInt(0));
        return params.hasNonNull("projectPath")
                ? reports.withCurrentChanges(result, session, run, checkpointStore(params)) : result;
    }

    private List<TaskReportStore.TaskReport> taskReport(JsonNode params) throws Exception {
        String sessionId = identifier(params, "sessionId");
        return new TaskReportStore(workspace(params)).reports(
                sessionId, checkpointStore(params));
    }

    private Map<String, Boolean> answers(JsonNode params) {
        if (params.has("answers") && !params.path("answers").isObject())
            throw new IllegalArgumentException("审批选择无效。");
        var answers = new LinkedHashMap<String, Boolean>();
        for (var entry : params.path("answers").properties()) {
            if (!entry.getValue().isBoolean())
                throw new IllegalArgumentException("审批选择无效。");
            String answerId = entry.getKey();
            if (answerId.isBlank() || answerId.length() > 200)
                throw new IllegalArgumentException("审批选择无效。");
            answers.put(answerId, entry.getValue().booleanValue());
        }
        return answers;
    }

    private ConversationRuntime.Request request(
            JsonNode params, String permission, boolean requireInput) throws Exception {
        if (!List.of("ask", "assist", "plan", "full", "durable", "create").contains(permission))
            throw new IllegalArgumentException("无效的审批模式。");
        String runId = identifier(params, "runId");
        int subagentLimit = Math.max(1, Math.min(8, params.path("subagentLimit").asInt(4)));
        var runtimeContext = RuntimeContext.builder(context(params)).runId(runId)
                .put("jharness.subagentLimit", subagentLimit).build();
        var project = Path.of(required(params, "projectPath")).toRealPath();
        String task = requireInput ? required(params, "message") : "";
        var message = requireInput
                ? userMessage(params, permission)
                : Msg.builder().role(MsgRole.USER)
                        .content(TextBlock.builder().text("").build()).build();
        var model = model(params);
        boolean autoMemory = params.path("autoMemory").asBoolean();
        boolean hasExplicitAux = hasAuxiliaryModel(params);
        Model auxiliary = hasExplicitAux
                ? auxiliaryModel(params)
                : (autoMemory || permission.equals("assist") ? model(params, true) : model);
        var local = pluginRegistry(params);
        var tools = new ArrayList<>(local.tools());
        var localIds = local.list().stream().map(ExternalPluginManager.Status::id).collect(java.util.stream.Collectors.toSet());
        var names = tools.stream().map(tool -> tool.getName()).collect(java.util.stream.Collectors.toSet());
        tools.addAll(externalPlugins.tools(localIds, names));
        tools.forEach(tool -> names.add(tool.getName()));

        var localMcp = mcpRegistry(params);
        var mcpTools = new ArrayList<>(localMcp.tools(java.util.Set.of(), names));
        mcpTools.forEach(tool -> names.add(tool.getName()));
        if (localMcp != globalMcpServers) {
            var localMcpIds = localMcp.list().stream().map(McpServerManager.Status::id).collect(java.util.stream.Collectors.toSet());
            mcpTools.addAll(globalMcpServers.tools(localMcpIds, names));
        }
        tools.addAll(mcpTools);

        var config = new ArrayList<String>();
        config.add(project.toString());
        config.add(permission);
        config.add(Integer.toString(subagentLimit));
        for (String field : List.of("provider", "baseUrl", "model", "key", "effort", "serviceTier",
                "auxProvider", "auxBaseUrl", "auxModel", "auxKey"))
            config.add(params.path(field).asText(""));
        boolean vision = !params.path("provider").asText().equals("deepseek")
                || params.path("model").asText().equals("deepseek-flash")
                || params.path("model").asText().toLowerCase(Locale.ROOT).contains("vl");
        config.add(Boolean.toString(vision));
        config.add(Boolean.toString(autoMemory));
        tools.stream()
                .map(tool -> {
                    String ver = ExternalPluginManager.toolVersion(tool);
                    if (ver.isEmpty()) ver = McpServerManager.toolVersion(tool);
                    return tool.getName() + ":" + ver;
                })
                .sorted()
                .forEach(config::add);
        String presetName = params.path("presetName").asText("").trim();
        if (presetName.length() > 64) presetName = presetName.substring(0, 64);
        String presetInstructions = params.path("presetInstructions").asText("").trim();
        if (presetInstructions.length() > 4000) presetInstructions = presetInstructions.substring(0, 4000);
        config.add(presetName);
        config.add(presetInstructions);
        String fingerprint = java.util.HexFormat.of().formatHex(java.security.MessageDigest.getInstance("SHA-256")
                .digest(json.writeValueAsBytes(config)));
        return new ConversationRuntime.Request(workspace(params), project, runtimeContext, message,
                task, model, auxiliary, autoMemory, permission, List.copyOf(tools), local, browsers,
                vision,
                automations, fingerprint, backgroundProcesses, hasExplicitAux || autoMemory ? auxiliary : model,
                Files.createDirectories(dataDirectory.resolve("skills")), presetName, presetInstructions);
    }

    private List<DurableApprovalStore.ApprovalRecord> listApprovals(JsonNode params) throws Exception {
        return conversations.listApprovals(workspace(params));
    }

    /**
     * Stops one running subagent and everything it started.
     *
     * <p>The identifier may be the child session id or the full {@code parent/role/session} source
     * path the desktop already received, so the UI never has to guess internal handles.
     */
    private boolean stopSubagent(JsonNode params) throws Exception {
        String subagentId = required(params, "subagentId");
        if (subagentId.length() > 400 || !subagentId.matches("[A-Za-z0-9_/-]+"))
            throw new IllegalArgumentException("子代理标识无效。");
        String runId = params.path("runId").asText("");
        if (!runId.isBlank()) requireIdentifier(runId);
        String sessionId = params.path("sessionId").asText("");
        if (sessionId.isBlank())
            return !runId.isBlank() && conversations.stopSubagent(runId, subagentId);
        requireIdentifier(sessionId);
        if (durableConversations.stopSubagent(workspace(params), sessionId, subagentId)) return true;
        String key = sessionKey(params);
        synchronized (executionLock) {
            if (!runId.isBlank() && !key.equals(executingSessions.get(runId))) return false;
            if (runId.isBlank()) {
                var records = recentSubagents.get(key);
                var record = records == null ? null : records.get(subagentId);
                if (record == null || !(record.get("runId") instanceof String owner)
                        || !key.equals(executingSessions.get(owner))) return false;
                runId = owner;
            }
        }
        return conversations.stopSubagent(runId, subagentId);
    }

    private boolean dismissApproval(JsonNode params) throws Exception {
        return conversations.dismissApproval(workspace(params), identifier(params, "approvalId"));
    }

    private Msg userMessage(JsonNode params, String permission) {
        String text = required(params, "message");
        var blocks = new ArrayList<ContentBlock>();
        blocks.add(TextBlock.builder().text(text).build());
        var labels = new ArrayList<String>();
        for (JsonNode part : params.path("parts")) {
            String label = required(part, "label");
            labels.add(label);
            if (part.hasNonNull("image")) {
                var source = Base64Source.builder().mediaType(required(part, "mime"))
                        .data(required(part, "image")).build();
                blocks.add(TextBlock.builder().text("[" + label + "]").build());
                blocks.add(ImageBlock.builder().source(source).build());
            } else {
                String kind = part.path("kind").asText();
                String role = List.of("skill", "plugin").contains(kind)
                        ? "用户为本次请求选择的工作指引" : "用户提供的参考资料";
                blocks.add(TextBlock.builder().text("[" + role + " · " + label + "]\n" + required(part, "text")).build());
            }
        }
        String display = labels.isEmpty() ? text : text + "\n\n" + String.join(" · ", labels);
        return Msg.builder().id(identifier(params, "runId")).role(MsgRole.USER).content(blocks)
                .metadata(Map.of(
                        "jharnessDisplay", display,
                        DurableConversation.PERMISSION_METADATA, permission))
                .build();
    }

    private Path workspace(JsonNode params) throws Exception {
        return Files.createDirectories(dataDirectory.resolve(identifier(params, "projectId")));
    }

    private ProjectMemory projectMemory(JsonNode params) throws Exception {
        return new ProjectMemory(workspace(params));
    }

    private RuntimeContext memoryContext() {
        return RuntimeContext.builder().userId(USER_ID).build();
    }

    private boolean updateMemory(JsonNode params) throws Exception {
        return conversations.whileIdle(() -> {
            if (!params.path("text").isTextual() || !params.path("expected").isTextual()) {
                throw new IllegalArgumentException("缺少记忆正文或原始版本。");
            }
            String text = params.path("text").asText();
            if (text.length() > 25000) throw new IllegalArgumentException("项目记忆最多 25,000 字符。");
            try (var memory = projectMemory(params)) {
                memory.update(memoryContext(), params.path("expected").asText(), text);
            }
            return true;
        });
    }

    private RuntimeContext context(JsonNode params) {
        return RuntimeContext.builder().userId(USER_ID).sessionId(identifier(params, "sessionId")).build();
    }

    private Map<String, Object> generateCommitMessage(JsonNode params) {
        String status = params.path("status").asText("").strip();
        String diff = params.path("diff").asText("").strip();
        if (status.isEmpty() && diff.isEmpty()) {
            throw new IllegalArgumentException("当前没有可提交的 Git 改动。");
        }
        String boundedStatus = status.length() <= 4_000 ? status : status.substring(0, 4_000) + "\n…[status 已截断]";
        String boundedDiff = diff.length() <= 24_000 ? diff : diff.substring(0, 24_000) + "\n…[diff 已截断]";
        String prompt = """
                请根据以下 Git 状态与差异，生成一条简洁准确的 Conventional Commits 提交说明（如 `feat: ...`、`fix: ...`、`refactor: ...`、`docs: ...`、`test: ...`、`chore: ...`）。
                要求：
                1. 首行不超过 72 个字符，使用中文概括核心变更意图（保留关键英文类名、函数名或模块标识）；如果改动包含多项独立内容，可在空一行后补充 2~4 条精炼的 `- ` 要点。
                2. 只输出提交说明正文，严禁包裹 ``` 代码块、引号或任何额外解释文字。

                [git status]
                """ + boundedStatus + "\n\n[git diff]\n" + boundedDiff;
        Model targetModel = hasAuxiliaryModel(params) ? auxiliaryModel(params) : model(params, true);
        var msg = Msg.builder()
                .role(MsgRole.USER)
                .content(TextBlock.builder().text(prompt).build())
                .build();
        String collected = targetModel.stream(List.of(msg), List.of(), GenerateOptions.builder().build())
                .flatMapIterable(chunk -> chunk.getContent())
                .ofType(TextBlock.class)
                .map(TextBlock::getText)
                .filter(java.util.Objects::nonNull)
                .collect(java.util.stream.Collectors.joining())
                .block(Duration.ofSeconds(35));
        String cleaned = cleanCommitMessage(collected);
        if (cleaned.isEmpty()) {
            throw new IllegalStateException("模型未返回有效的提交说明。");
        }
        return Map.of("message", cleaned, "model", targetModel.getModelName());
    }

    static String cleanCommitMessage(String raw) {
        if (raw == null) return "";
        String s = raw.strip();
        if (s.startsWith("```")) {
            int firstNewline = s.indexOf('\n');
            s = firstNewline >= 0 ? s.substring(firstNewline + 1) : s.substring(3);
            if (s.endsWith("```")) {
                s = s.substring(0, s.length() - 3);
            }
            s = s.strip();
        }
        if ((s.startsWith("\"") && s.endsWith("\"") && s.length() >= 2 && !s.contains("\n"))
                || (s.startsWith("'") && s.endsWith("'") && s.length() >= 2 && !s.contains("\n"))) {
            s = s.substring(1, s.length() - 1).strip();
        }
        return s;
    }

    private static boolean hasAuxiliaryModel(JsonNode params) {
        return !params.path("auxModel").asText("").isBlank()
                && (params.path("auxProvider").asText().equals(ChatGptPlanModel.PROVIDER)
                        || !params.path("auxKey").asText("").isBlank());
    }

    private Model auxiliaryModel(JsonNode params) {
        var auxNode = json.createObjectNode();
        auxNode.put("provider", params.path("auxProvider").asText("compatible"));
        auxNode.put("baseUrl", params.path("auxBaseUrl").asText(""));
        auxNode.put("model", required(params, "auxModel"));
        if (auxNode.path("provider").asText().equals(ChatGptPlanModel.PROVIDER)) {
            auxNode.put("accountId", required(params, "auxAccountId"));
            auxNode.put("contextWindow", params.path("auxContextWindow").asInt());
        } else {
            auxNode.put("key", required(params, "auxKey"));
        }
        return model(auxNode, true);
    }

    static String normalizeBaseUrl(URI base, boolean deepseek) {
        String str = base.toString();
        while (str.endsWith("/")) {
            str = str.substring(0, str.length() - 1);
        }
        if (str.endsWith("/chat/completions")) {
            str = str.substring(0, str.length() - "/chat/completions".length());
        }
        URI trimmed = URI.create(str);
        String path = trimmed.getPath();
        if (!deepseek && (path == null || path.isEmpty())) {
            return str + "/v1";
        }
        return str;
    }

    private Model model(JsonNode params) {
        return model(params, false);
    }

    private Model model(JsonNode params, boolean reviewer) {
        if (params.path("provider").asText().equals(ChatGptPlanModel.PROVIDER)) {
            if (!params.path("serviceTier").asText("").isEmpty())
                throw new IllegalArgumentException("ChatGPT 套餐模式使用默认速度。");
            String account = identifier(params, "accountId");
            String effort = reviewer ? "default" : params.path("effort").asText("default");
            return new ChatGptPlanModel(required(params, "model"), account, params.path("contextWindow").asInt(),
                    effort, () -> chatGptCredentials.access(account));
        }
        String key = required(params, "key");
        var context = ModelCreationContext.builder().apiKey(key).stream(true);
        String effort = reviewer ? "default" : params.path("effort").asText("default");
        String speed = reviewer ? "" : params.path("serviceTier").asText("");
        boolean deepseek = params.path("provider").asText().equals("deepseek");
        if (!List.of("", "fast", "priority").contains(speed) || (deepseek && !speed.isEmpty())) {
            throw new IllegalArgumentException("此模型配置不支持快速模式。");
        }
        var options = GenerateOptions.builder();
        String id;
        String defaultBase = deepseek ? "https://api.deepseek.com" : "";
        String rawBase = deepseek
                ? (params.path("baseUrl").asText(defaultBase).isBlank() ? defaultBase : params.path("baseUrl").asText(defaultBase).strip())
                : required(params, "baseUrl");
        URI base = URI.create(rawBase);
        if (!("https".equals(base.getScheme()) || "http".equals(base.getScheme())) || base.getHost() == null
                || base.getUserInfo() != null || base.getQuery() != null || base.getFragment() != null)
            throw new IllegalArgumentException("请输入有效的 HTTP 或 HTTPS Base URL。");
        String normalizedBase = normalizeBaseUrl(base, deepseek);
        context.baseUrl(normalizedBase);
        if (deepseek) {
            id = "deepseek:" + required(params, "model");
            if (!List.of("default", "none", "low", "high", "max").contains(effort)) {
                throw new IllegalArgumentException("无效的 DeepSeek 推理强度。");
            }
            if (reviewer || !effort.equals("default")) context.enableThinking(!reviewer && !effort.equals("none"));
        } else {
            id = "openai:" + required(params, "model");
            context.endpointPath("/chat/completions");
            if (!List.of("default", "none", "minimal", "low", "medium", "high", "xhigh", "max").contains(effort)) {
                throw new IllegalArgumentException("无效的兼容接口推理强度。");
            }
        }
        if (!effort.equals("default") && !(deepseek && effort.equals("none"))) options.reasoningEffort(effort);
        if (!speed.isEmpty()) options.additionalBodyParam("service_tier", speed);
        context.component(GenerateOptions.class, options.build());
        var settings = context.build();
        try {
            return ModelRegistry.resolve(id, settings);
        } finally {
            ModelRegistry.evictResolvedCache(settings, id);
        }
    }

    private static String identifier(JsonNode params, String field) {
        return requireIdentifier(required(params, field));
    }

    private static String requireIdentifier(String value) {
        if (!value.matches("[a-f0-9-]{36}")) {
            throw new IllegalArgumentException("无效的项目、会话或任务标识。");
        }
        return value;
    }

    private static String required(JsonNode params, String field) {
        String value = params.path(field).asText().strip();
        if (value.isEmpty()) {
            throw new IllegalArgumentException("缺少必要信息。");
        }
        return value;
    }

    private static String describe(Throwable error) {
        for (Throwable current = error; current != null; current = current.getCause()) {
            String text = String.valueOf(current.getMessage()).toLowerCase(Locale.ROOT);
            if ((current instanceof IllegalArgumentException || current instanceof IllegalStateException)
                    && current.getMessage() != null
                    && current.getMessage().codePoints().anyMatch(code -> code >= 0x4E00 && code <= 0x9FFF)) {
                return current.getMessage();
            }
            if (text.contains("explicit reconciliation required")) {
                return "此会话有中断前已提交但结果未确认的工具调用。为避免重复执行，请先检查工作区，再在新会话继续。";
            }
            if (text.contains("401") || text.contains("403")) return "服务商拒绝了请求，请检查 API Key 和权限。";
            if (text.contains("404") || text.contains("model_not_found")) return "找不到模型或接口，请检查模型 ID 和 Base URL。";
            if (text.contains("429")) return "服务商限流，请稍后重试。";
            if (text.contains("402")) return "服务商返回余额或额度错误。";
            if (text.contains("service_tier") || text.contains("service tier")) {
                return "服务商拒绝了快速档位，请检查模型、账户权限和快速模式配置。";
            }
            if (text.contains("reasoning_effort") || text.contains("reasoning effort")) {
                return "服务商拒绝了推理强度，请修改模型配置或使用默认档位。";
            }
            if (text.contains("timed out") || text.contains("timeout")) return "连接超时，请检查网络和服务地址。";
            if (text.contains("refused") || text.contains("unknownhost") || text.contains("connectexception")) {
                return "无法连接模型服务，请检查网络和服务地址。";
            }
        }
        return error instanceof IllegalArgumentException
                ? "请求无效，请检查模型设置或项目路径。"
                : "请求失败，请检查模型设置和项目是否可访问。";
    }

    private List<Map<String, Object>> subagents(JsonNode params) {
        String key = sessionKey(params);
        synchronized (executionLock) {
            var records = recentSubagents.get(key);
            if (records == null) return List.of();
            return records.values().stream().map(record -> {
                var view = new java.util.LinkedHashMap<>(record);
                if ("RUNNING".equals(view.get("status")) && view.get("startedAt") instanceof Number start)
                    view.put("durationMs", Math.max(0, System.currentTimeMillis() - start.longValue()));
                return Map.<String, Object>copyOf(view);
            }).toList();
        }
    }

    private void recordSubagent(String runId, String type, Object data) {
        if (!type.startsWith("subagent-") || !(data instanceof Map<?, ?> payload)) return;
        Object id = payload.get("id");
        if (!(id instanceof String source) || source.isBlank()) return;
        synchronized (executionLock) {
            String key = executingSessions.get(runId);
            if (key == null) return;
            var records = recentSubagents.computeIfAbsent(key, ignored -> new java.util.LinkedHashMap<>());
            var record = new java.util.LinkedHashMap<String, Object>();
            if (records.containsKey(source)) record.putAll(records.get(source));
            payload.forEach((name, value) -> { if (name instanceof String field && value != null) record.put(field, value); });
            record.put("runId", runId);
            if (type.equals("subagent-start")) record.put("status", "RUNNING");
            if (!record.containsKey("status")) record.put("status", "RUNNING");
            records.put(source, Map.copyOf(record));
            while (records.size() > 100) records.remove(records.keySet().iterator().next());
            while (recentSubagents.size() > 200) recentSubagents.remove(recentSubagents.keySet().iterator().next());
        }
    }

    private void event(String runId, String type, Object data) {
        recordSubagent(runId, type, data);
        if ("done".equals(type)) browsers.finished(runId);
        if ("done".equals(type)) synchronized (executionLock) { executingSessions.remove(runId); durableRuns.remove(runId); }
        send(Map.of("event", type, "runId", runId, "data", data));
    }

    private synchronized void send(Object response) {
        try {
            protocol.println(json.writeValueAsString(response));
        } catch (Exception error) {
            throw new IllegalStateException("Cannot encode protocol response", error);
        }
    }
}
