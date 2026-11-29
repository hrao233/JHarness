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
import io.agentscope.core.message.ThinkingBlock;
import io.agentscope.core.message.ToolResultBlock;
import io.agentscope.core.message.ToolUseBlock;
import io.agentscope.core.model.ChatResponse;
import io.agentscope.core.model.ChatUsage;
import io.agentscope.core.model.GenerateOptions;
import io.agentscope.core.model.Model;
import io.agentscope.core.model.ToolSchema;
import io.agentscope.core.tool.AgentTool;
import io.agentscope.core.tool.ToolBase;
import io.agentscope.core.tool.ToolCallParam;
import io.agentscope.core.tool.Toolkit;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import local.jharness.browser.BrowserHostRegistry;
import local.jharness.plugin.ExternalPluginManager;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import reactor.core.publisher.Flux;
import reactor.core.publisher.Mono;

class ConversationRuntimeContextTest {
    private static final Pattern EVICTED_PATH_PATTERN =
            Pattern.compile("`(large_tool_results/[^`]+)`");

    @TempDir Path tempDir;

    @Test
    void builderInjectsLocalProjectAndWorkspaceContextWithoutRemoteStorePollution() throws Exception {
        Path project = Files.createDirectories(tempDir.resolve("sample-project")).toRealPath();
        Path workspace = Files.createDirectories(tempDir.resolve("workspace-data")).toRealPath();
        Files.writeString(project.resolve("AGENTS.md"), "Follow sample-project conventions.");
        Files.writeString(workspace.resolve("MEMORY.md"), "Remembered build command: mvn verify");

        List<List<Msg>> capturedRequests = new CopyOnWriteArrayList<>();
        Model model = new Model() {
            @Override
            public String getModelName() {
                return "test-model";
            }

            @Override
            public Flux<ChatResponse> stream(
                    List<Msg> messages, List<ToolSchema> tools, GenerateOptions options) {
                capturedRequests.add(List.copyOf(messages));
                return Flux.just(
                        ChatResponse.builder()
                                .content(List.of(TextBlock.builder().text("ready").build()))
                                .build());
            }
        };

        RuntimeContext context = RuntimeContext.builder()
                .userId("local")
                .sessionId("session-ctx-1")
                .runId("run-ctx-1")
                .build();
        try (var browsers = new BrowserHostRegistry(tempDir);
                var plugins = new ExternalPluginManager(tempDir.resolve("plugins"))) {
            var request = new ConversationRuntime.Request(
                    workspace,
                    project,
                    context,
                    Msg.builder()
                            .role(MsgRole.USER)
                            .content(TextBlock.builder().text("inspect context").build())
                            .build(),
                    "inspect context",
                    model,
                    model,
                    false,
                    "ask",
                    List.of(),
                    plugins,
                    browsers,
                    false,
                    null);
            var toolkit = new Toolkit();
            toolkit.registerTool(new ProjectTools(project, workspace, null));
            try (var agent = ConversationRuntime.builder(request, toolkit).build()) {
                Msg reply = agent.call(request.message(), context).block();
                assertNotNull(reply);
                assertEquals("ready", reply.getTextContent());
            }
        }

        assertEquals(1, capturedRequests.size());
        String allPromptText = flattenMessages(capturedRequests.get(0));
        Path realProject = project.toRealPath();
        Path realWorkspace = workspace.toRealPath();
        assertTrue(
                allPromptText.contains(
                        "Project (the user's source tree you're assisting with): " + realProject),
                allPromptText);
        assertTrue(
                allPromptText.contains(
                        "Workspace (your home base — memory, sessions, skills, runtime data): "
                                + realWorkspace),
                allPromptText);
        assertTrue(
                allPromptText.contains("The host workspace directory is: " + realWorkspace),
                allPromptText);
        assertTrue(allPromptText.contains("Follow sample-project conventions."), allPromptText);
        assertTrue(allPromptText.contains("Remembered build command: mvn verify"), allPromptText);
        assertFalse(
                allPromptText.contains("Distributed workspace template root:"),
                allPromptText);
        assertFalse(
                allPromptText.contains("lives in a shared remote store"),
                allPromptText);
    }

    @Test
    void oversizedPluginToolResultIsEvictedToSharedWorkspaceAndReadableViaProjectTools()
            throws Exception {
        Path project = Files.createDirectories(tempDir.resolve("project"));
        Path workspace = Files.createDirectories(tempDir.resolve("workspace"));
        Files.writeString(workspace.resolve("MEMORY.md"), "Secret workspace memory");

        String hugePayload =
                "HEADER_MARKER_LINE\n"
                        + ("line-content-0123456789abcdef\n".repeat(3200))
                        + "TAIL_UNIQUE_SENTINEL_99\n";
        assertTrue(hugePayload.length() > 85_000);

        AgentTool hugePluginTool = new ToolBase(
                ToolBase.builder()
                        .name("plugin_dump")
                        .description("Returns a very large payload")
                        .inputSchema(Map.of("type", "object", "properties", Map.of()))
                        .readOnly(true)) {
            @Override
            public Mono<ToolResultBlock> callAsync(ToolCallParam param) {
                return Mono.just(ToolResultBlock.success(hugePayload));
            }
        };

        List<String> evictedPaths = new CopyOnWriteArrayList<>();
        List<String> pagedReadOutputs = new CopyOnWriteArrayList<>();
        Model model = new Model() {
            int step = 0;

            @Override
            public String getModelName() {
                return "test-model";
            }

            @Override
            public Flux<ChatResponse> stream(
                    List<Msg> messages, List<ToolSchema> tools, GenerateOptions options) {
                ContentBlock block;
                int current = step++;
                if (current == 0) {
                    ToolUseBlock call = new ToolUseBlock("call-dump-1", "plugin_dump", Map.of());
                    block = new ToolUseBlock(call.getId(), call.getName(), call.getInput(), "{}", Map.of());
                } else if (current == 1) {
                    String allText = flattenMessages(messages);
                    Matcher matcher = EVICTED_PATH_PATTERN.matcher(allText);
                    assertTrue(matcher.find(), "Expected eviction placeholder path in: " + allText);
                    String evictedPath = matcher.group(1);
                    evictedPaths.add(evictedPath);
                    Map<String, Object> args = Map.of(
                            "path", "/" + evictedPath,
                            "start_line", 3200,
                            "line_count", 5);
                    block = new ToolUseBlock(
                            "call-read-1",
                            "read_file",
                            args,
                            "{\"path\":\"/" + evictedPath + "\",\"start_line\":3200,\"line_count\":5}",
                            Map.of());
                } else {
                    messages.stream()
                            .flatMap(m -> m.getContentBlocks(ToolResultBlock.class).stream())
                            .filter(tr -> "call-read-1".equals(tr.getId()))
                            .flatMap(tr -> tr.getOutput().stream())
                            .filter(TextBlock.class::isInstance)
                            .map(tb -> ((TextBlock) tb).getText())
                            .forEach(pagedReadOutputs::add);
                    block = TextBlock.builder().text("verified evicted output").build();
                }
                return Flux.just(ChatResponse.builder().content(List.of(block)).build());
            }
        };

        RuntimeContext context = RuntimeContext.builder()
                .userId("local")
                .sessionId("session-evict-1")
                .runId("run-evict-1")
                .build();
        var projectTools = new ProjectTools(project, workspace, null);
        try (var browsers = new BrowserHostRegistry(tempDir);
                var plugins = new ExternalPluginManager(tempDir.resolve("plugins"))) {
            var request = new ConversationRuntime.Request(
                    workspace,
                    project,
                    context,
                    Msg.builder()
                            .role(MsgRole.USER)
                            .content(TextBlock.builder().text("run dump").build())
                            .build(),
                    "run dump",
                    model,
                    model,
                    false,
                    "ask",
                    List.of(hugePluginTool),
                    plugins,
                    browsers,
                    false,
                    null);
            var toolkit = new Toolkit();
            toolkit.registerTool(hugePluginTool);
            toolkit.registerTool(projectTools);
            try (var agent = ConversationRuntime.builder(request, toolkit).build()) {
                Msg reply = agent.call(request.message(), context).block();
                assertNotNull(reply);
                assertEquals("verified evicted output", reply.getTextContent());
            }
        }

        assertEquals(1, evictedPaths.size());
        assertTrue(Files.isRegularFile(workspace.resolve(evictedPaths.get(0))));
        assertEquals(1, pagedReadOutputs.size());
        assertTrue(
                pagedReadOutputs.get(0).contains("TAIL_UNIQUE_SENTINEL_99"),
                pagedReadOutputs.get(0));

        // Guard that workspace paths outside large_tool_results remain strictly inaccessible
        assertEquals("ERROR", projectTools.read("MEMORY.md", null, null).getState().name());
        assertEquals(
                "ERROR",
                projectTools.read("large_tool_results/../MEMORY.md", null, null).getState().name());
    }

    @Test
    void streamsThinkingUsageAndLiveToolProgressAndPersistsTokenUsageInSessionArchive()
            throws Exception {
        Path project = Files.createDirectories(tempDir.resolve("stream-project")).toRealPath();
        Path workspace = Files.createDirectories(tempDir.resolve("stream-workspace")).toRealPath();

        AgentTool streamingTool = new ToolBase(
                ToolBase.builder()
                        .name("plugin_stream")
                        .description("Streams progress chunks")
                        .inputSchema(Map.of("type", "object", "properties", Map.of()))
                        .readOnly(true)) {
            @Override
            public Mono<ToolResultBlock> callAsync(ToolCallParam param) {
                if (param.getEmitter() != null) {
                    param.getEmitter().emit(ToolResultBlock.text("chunk-1\n"));
                    param.getEmitter().emit(ToolResultBlock.text("chunk-2\n"));
                }
                return Mono.just(ToolResultBlock.success("final-tool-summary"));
            }
        };

        Model model = new Model() {
            int turn = 0;

            @Override
            public String getModelName() {
                return "reasoning-model";
            }

            @Override
            public Flux<ChatResponse> stream(
                    List<Msg> messages, List<ToolSchema> tools, GenerateOptions options) {
                if (turn++ == 0) {
                    ToolUseBlock call = new ToolUseBlock(
                            "call-stream-1", "plugin_stream", Map.of(), "{}", Map.of());
                    return Flux.just(
                            ChatResponse.builder()
                                    .id("resp-1")
                                    .content(List.of(ThinkingBlock.builder().thinking("正在分析步骤一…").build()))
                                    .build(),
                            ChatResponse.builder()
                                    .id("resp-1")
                                    .content(List.of(call))
                                    .usage(ChatUsage.builder()
                                            .inputTokens(120)
                                            .outputTokens(30)
                                            .cachedTokens(80)
                                            .reasoningTokens(18)
                                            .build())
                                    .build());
                }
                return Flux.just(
                        ChatResponse.builder()
                                .id("resp-2")
                                .content(List.of(ThinkingBlock.builder().thinking("正在汇总结论…").build()))
                                .build(),
                        ChatResponse.builder()
                                .id("resp-2")
                                .content(List.of(TextBlock.builder().text("最终结论已完成").build()))
                                .usage(ChatUsage.builder()
                                        .inputTokens(200)
                                        .outputTokens(50)
                                        .cachedTokens(150)
                                        .reasoningTokens(22)
                                        .build())
                                .build());
            }
        };

        List<String> thinkingDeltas = new CopyOnWriteArrayList<>();
        List<String> progressDeltas = new CopyOnWriteArrayList<>();
        List<Map<?, ?>> usagePayloads = new CopyOnWriteArrayList<>();

        RuntimeContext context = RuntimeContext.builder()
                .userId("local")
                .sessionId("session-stream-1")
                .runId("run-stream-1")
                .build();
        try (var conversations = new ConversationRuntime(
                        (runId, type, data) -> {
                            if ("thinking".equals(type) && data instanceof Map<?, ?> m) {
                                thinkingDeltas.add(String.valueOf(m.get("delta")));
                            } else if ("tool-progress".equals(type) && data instanceof Map<?, ?> m) {
                                progressDeltas.add(String.valueOf(m.get("delta")));
                            } else if ("usage".equals(type) && data instanceof Map<?, ?> m) {
                                usagePayloads.add(m);
                            }
                        },
                        Throwable::getMessage);
                var browsers = new BrowserHostRegistry(tempDir);
                var plugins = new ExternalPluginManager(tempDir.resolve("plugins"))) {
            var done = new java.util.concurrent.CompletableFuture<Void>();
            var eventsRuntime = new ConversationRuntime(
                    (runId, type, data) -> {
                        if ("thinking".equals(type) && data instanceof Map<?, ?> m) {
                            thinkingDeltas.add(String.valueOf(m.get("delta")));
                        } else if ("tool-progress".equals(type) && data instanceof Map<?, ?> m) {
                            progressDeltas.add(String.valueOf(m.get("delta")));
                        } else if ("usage".equals(type) && data instanceof Map<?, ?> m) {
                            usagePayloads.add(m);
                        } else if ("done".equals(type)) {
                            done.complete(null);
                        }
                    },
                    Throwable::getMessage);
            try (eventsRuntime) {
                var request = new ConversationRuntime.Request(
                        workspace,
                        project,
                        context,
                        Msg.builder()
                                .role(MsgRole.USER)
                                .content(TextBlock.builder().text("test stream").build())
                                .build(),
                        "test stream",
                        model,
                        model,
                        false,
                        "ask",
                        List.of(streamingTool),
                        plugins,
                        browsers,
                        false,
                        null);
                eventsRuntime.start(request);
                done.get(10, java.util.concurrent.TimeUnit.SECONDS);
            }
        }

        assertEquals("正在分析步骤一…正在汇总结论…", String.join("", thinkingDeltas));
        assertEquals("chunk-1\nchunk-2\n", String.join("", progressDeltas));
        assertEquals(2, usagePayloads.size());
        Map<?, ?> finalUsage = usagePayloads.get(1);
        assertEquals(320L, ((Number) finalUsage.get("inputTokens")).longValue());
        assertEquals(80L, ((Number) finalUsage.get("outputTokens")).longValue());
        assertEquals(230L, ((Number) finalUsage.get("cachedTokens")).longValue());
        assertEquals(40L, ((Number) finalUsage.get("reasoningTokens")).longValue());
        assertEquals(400L, ((Number) finalUsage.get("totalTokens")).longValue());

        var snapshot = SessionArchive.inspect(
                ConversationRuntime.openSession(workspace, context), "session-stream-1");
        assertNotNull(snapshot.tokenUsage());
        assertEquals(2, snapshot.tokenUsage().modelCalls());
        assertEquals(320L, snapshot.tokenUsage().inputTokens());
        assertEquals(80L, snapshot.tokenUsage().outputTokens());
        assertEquals(230L, snapshot.tokenUsage().cachedTokens());
        assertEquals(40L, snapshot.tokenUsage().reasoningTokens());
        assertEquals(400L, snapshot.tokenUsage().totalTokens());
    }

    @Test
    void supportsPlanModeWriteBlockingAtPathExpansionClaudeFallbackAndReadOnlyExploreSubagent()
            throws Exception {
        Path project = Files.createDirectories(tempDir.resolve("phase2-project")).toRealPath();
        Path workspace = Files.createDirectories(tempDir.resolve("phase2-workspace")).toRealPath();
        // No AGENTS.md -> CLAUDE.md fallback should activate
        Files.writeString(project.resolve("CLAUDE.md"), "CONVENTION_FROM_CLAUDE_MD_42");
        Files.writeString(project.resolve("README.md"), "PROJECT_README_INLINE_BODY");
        Files.writeString(project.resolve(".env"), "SECRET_ENV_VALUE=never_leak");
        Files.createDirectories(project.resolve("src"));
        Files.writeString(project.resolve("src/Hello.java"), "public class Hello { String tag = \"EXPLORE_TARGET_77\"; }\n");

        List<String> mainTexts = new CopyOnWriteArrayList<>();
        List<String> subagentSteps = new CopyOnWriteArrayList<>();
        List<String> planModePrompts = new CopyOnWriteArrayList<>();
        List<String> deniedResults = new CopyOnWriteArrayList<>();

        Model planAndExploreModel = new Model() {
            @Override
            public String getModelName() {
                return "phase2-test-model";
            }

            @Override
            public Flux<ChatResponse> stream(
                    List<Msg> messages, List<ToolSchema> tools, GenerateOptions options) {
                String flat = flattenMessages(messages);
                boolean isExplorer = flat.contains("只读代码探索子代理");
                if (isExplorer) {
                    boolean alreadySearched = messages.stream()
                            .flatMap(m -> m.getContentBlocks(ToolResultBlock.class).stream())
                            .anyMatch(tr -> "search_text".equals(tr.getName()));
                    if (!alreadySearched) {
                        Map<String, Object> args = Map.of("query", "EXPLORE_TARGET_77");
                        return Flux.just(ChatResponse.builder()
                                .content(List.of(new ToolUseBlock(
                                        "sub-search-1",
                                        "search_text",
                                        args,
                                        "{\"query\":\"EXPLORE_TARGET_77\"}",
                                        Map.of())))
                                .build());
                    }
                    return Flux.just(ChatResponse.builder()
                            .content(List.of(TextBlock.builder()
                                    .text("SUBAGENT_INTERNAL_FINDING: src/Hello.java:1")
                                    .build()))
                            .build());
                }

                planModePrompts.add(flat);
                long toolResultsCount = messages.stream()
                        .mapToLong(m -> m.getContentBlocks(ToolResultBlock.class).size())
                        .sum();
                if (toolResultsCount == 0) {
                    // Attempt mutating create_file (must be DENIED in plan mode), plan_write, and agent_spawn(explore)
                    var blockedWrite = new ToolUseBlock(
                            "call-blocked-1",
                            "create_file",
                            Map.of("path", "forbidden.txt", "content", "nope"),
                            "{\"path\":\"forbidden.txt\",\"content\":\"nope\"}",
                            Map.of());
                    var planWrite = new ToolUseBlock(
                            "call-plan-1",
                            "plan_write",
                            Map.of("content", "# Implementation Plan\n1. Inspect Hello.java\n"),
                            "{\"content\":\"# Implementation Plan\\n1. Inspect Hello.java\\n\"}",
                            Map.of());
                    var spawnExplore = new ToolUseBlock(
                            "call-explore-1",
                            "agent_spawn",
                            Map.of("agent_id", "explore", "task", "Find EXPLORE_TARGET_77"),
                            "{\"agent_id\":\"explore\",\"task\":\"Find EXPLORE_TARGET_77\"}",
                            Map.of());
                    return Flux.just(ChatResponse.builder()
                            .content(List.of(blockedWrite, planWrite, spawnExplore))
                            .build());
                }

                messages.stream()
                        .flatMap(m -> m.getContentBlocks(ToolResultBlock.class).stream())
                        .filter(tr -> "call-blocked-1".equals(tr.getId()))
                        .forEach(tr -> deniedResults.add(tr.getState().name()));
                return Flux.just(ChatResponse.builder()
                        .content(List.of(TextBlock.builder().text("规划完成，已汇总探索结论。").build()))
                        .build());
            }
        };

        RuntimeContext planCtx = RuntimeContext.builder()
                .userId("local")
                .sessionId("session-plan-1")
                .runId("run-plan-1")
                .build();
        var done = new java.util.concurrent.CompletableFuture<Void>();
        try (var runtime = new ConversationRuntime(
                        (runId, type, data) -> {
                            if ("text".equals(type) && data instanceof Map<?, ?> m) {
                                mainTexts.add(String.valueOf(m.get("delta")));
                            } else if ("subagent-step".equals(type) && data instanceof Map<?, ?> m) {
                                subagentSteps.add(String.valueOf(m.get("name")));
                            } else if ("done".equals(type)) {
                                done.complete(null);
                            }
                        },
                        Throwable::getMessage);
                var browsers = new BrowserHostRegistry(tempDir);
                var plugins = new ExternalPluginManager(tempDir.resolve("plugins"))) {
            var req = new ConversationRuntime.Request(
                    workspace,
                    project,
                    planCtx,
                    Msg.builder()
                            .role(MsgRole.USER)
                            .content(TextBlock.builder()
                                    .text("请结合 @README.md 和 @.env 制定计划。")
                                    .build())
                            .build(),
                    "请结合 @README.md 和 @.env 制定计划。",
                    planAndExploreModel,
                    planAndExploreModel,
                    false,
                    "plan",
                    List.of(),
                    plugins,
                    browsers,
                    false,
                    null);
            runtime.start(req);
            done.get(15, java.util.concurrent.TimeUnit.SECONDS);
        }

        // 1. Mutating create_file was deterministically DENIED and file was NOT created
        assertFalse(Files.exists(project.resolve("forbidden.txt")));
        assertEquals(List.of("DENIED"), deniedResults);

        // 2. plan_write persisted plans/PLAN.md in workspace, readable via ProjectTools.read_file("plans/PLAN.md")
        assertTrue(Files.isRegularFile(workspace.resolve("plans/PLAN.md")));
        var projectTools = new ProjectTools(project, workspace, null);
        ToolResultBlock planRead = projectTools.read("plans/PLAN.md", null, null);
        assertEquals("SUCCESS", planRead.getState().name());
        assertTrue(((TextBlock) planRead.getOutput().get(0)).getText().contains("# Implementation Plan"));

        // 3. CLAUDE.md fallback + @README.md expanded + @.env strictly blocked!
        String firstPrompt = planModePrompts.get(0);
        assertTrue(firstPrompt.contains("CONVENTION_FROM_CLAUDE_MD_42"), firstPrompt);
        assertTrue(firstPrompt.contains("PROJECT_README_INLINE_BODY"), firstPrompt);
        assertFalse(firstPrompt.contains("SECRET_ENV_VALUE"), firstPrompt);
        assertTrue(firstPrompt.contains("PLAN MODE is active"), firstPrompt);

        // 4. Explore subagent ran search_text, reported subagent-step, and did NOT leak internal text to main stream
        assertTrue(subagentSteps.contains("search_text"), subagentSteps.toString());
        assertFalse(String.join("", mainTexts).contains("SUBAGENT_INTERNAL_FINDING"));
        assertTrue(planModePrompts.get(1).contains("SUBAGENT_INTERNAL_FINDING"));
    }

    private static String flattenMessages(List<Msg> messages) {
        List<String> parts = new ArrayList<>();
        for (Msg msg : messages) {
            if (msg.getContent() == null) continue;
            for (ContentBlock block : msg.getContent()) {
                if (block instanceof TextBlock tb && tb.getText() != null) {
                    parts.add(tb.getText());
                } else if (block instanceof ToolResultBlock tr && tr.getOutput() != null) {
                    for (ContentBlock out : tr.getOutput()) {
                        if (out instanceof TextBlock tb && tb.getText() != null) {
                            parts.add(tb.getText());
                        }
                    }
                }
            }
        }
        return String.join("\n", parts);
    }
}
