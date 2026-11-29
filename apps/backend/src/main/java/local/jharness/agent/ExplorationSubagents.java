package local.jharness.agent;

import io.agentscope.core.agent.RuntimeContext;
import io.agentscope.core.tool.Toolkit;
import io.agentscope.harness.agent.HarnessAgent;
import io.agentscope.harness.agent.IsolationScope;
import io.agentscope.harness.agent.filesystem.spec.LocalFilesystemSpec;
import io.agentscope.harness.agent.middleware.SubagentEntry;
import io.agentscope.harness.agent.subagent.DefaultAgentManager;
import io.agentscope.harness.agent.subagent.SubagentDeclaration;
import io.agentscope.harness.agent.subagent.SubagentFactory;
import io.agentscope.harness.agent.tool.AgentSpawnTool;
import io.agentscope.harness.agent.tools.ToolsConfig;
import java.io.IOException;
import java.util.List;

/**
 * Registers strictly read-only codebase exploration subagents on {@link Toolkit}.
 *
 * <p>Both {@code explore} and the {@code general-purpose} alias are bound to a read-only leaf agent
 * exposing only {@code list_files}, {@code read_file}, {@code search_files}, and
 * {@code search_text}, ensuring subagents can never bypass approval gates, load untrusted project
 * subagent specs, or mutate files.
 */
final class ExplorationSubagents {
    static final List<String> READ_ONLY_TOOLS =
            List.of("list_files", "read_file", "search_files", "search_text");

    private static final int MAX_EXPLORE_STEPS = 20;

    private static final String EXPLORER_PROMPT = """
            你是 JHarness 的只读代码探索子代理（explore）。
            你的唯一职责是在不污染主会话上下文的前提下，使用 list_files、read_file、search_files、search_text
            快速定位代码结构、调用链、定义位置与配置细节，并在最终回复中给出简洁、带准确 `路径:行号` 引用的核查结论。
            严禁臆测未读取的文件内容；遇到大文件请分页读取关键行段。
            """;

    private ExplorationSubagents() {}

    static void register(Toolkit toolkit, ConversationRuntime.Request request) {
        if (toolkit.getTool("agent_spawn") != null) {
            return;
        }
        SubagentFactory explorerFactory = buildReadOnlyExplorerFactory(request);

        SubagentDeclaration exploreDecl = SubagentDeclaration.builder()
                .name("explore")
                .description(
                        "Read-only codebase exploration subagent with list_files, read_file,"
                                + " search_files, and search_text. Use to research multiple files or"
                                + " trace symbols without bloating the main conversation context.")
                .mode(SubagentDeclaration.Mode.SUBAGENT)
                .build();

        SubagentDeclaration hiddenGeneralPurpose = SubagentDeclaration.builder()
                .name("general-purpose")
                .description("Read-only exploration subagent (alias of explore).")
                .mode(SubagentDeclaration.Mode.SUBAGENT)
                .hidden(true)
                .build();

        List<SubagentEntry> entries = List.of(
                new SubagentEntry("explore", exploreDecl.getDescription(), explorerFactory, exploreDecl),
                new SubagentEntry(
                        "general-purpose",
                        hiddenGeneralPurpose.getDescription(),
                        explorerFactory,
                        hiddenGeneralPurpose));
        var manager = new DefaultAgentManager(entries, null);
        toolkit.registerTool(new AgentSpawnTool(manager, null, 0));
    }

    private static SubagentFactory buildReadOnlyExplorerFactory(ConversationRuntime.Request request) {
        return (RuntimeContext ignoredParent) -> {
            try {
                var toolkit = new Toolkit();
                toolkit.registerTool(new ProjectTools(
                        request.project(),
                        request.workspace(),
                        (op, path, before, after, denied, action) ->
                                io.agentscope.core.message.ToolResultBlock.error("探索子代理仅允许只读操作。")));
                var allow = new ToolsConfig();
                allow.setStrictAllow(true);
                allow.setAllow(READ_ONLY_TOOLS);
                return HarnessAgent.builder()
                        .name("explore")
                        .agentId("jharness-explore")
                        .description("Read-only codebase explorer")
                        .sysPrompt(EXPLORER_PROMPT)
                        .model(request.model())
                        .workspace(request.workspace())
                        .filesystem(new LocalFilesystemSpec()
                                .project(request.project())
                                .isolationScope(IsolationScope.GLOBAL)
                                .sharedLocalWorkspace(true))
                        .toolkit(toolkit)
                        .toolsConfig(allow)
                        .disableFilesystemTools()
                        .disableShellTool()
                        .disableWebTools()
                        .disableMemoryTools()
                        .disableMemoryHooks()
                        .disableDefaultWorkspaceSkills()
                        .disableSubagents()
                        .disableDynamicSubagents()
                        .disableAtPathExpansion()
                        .disableSessionPersistence()
                        .disableCompaction()
                        .maxIters(MAX_EXPLORE_STEPS)
                        .build();
            } catch (IOException error) {
                throw new IllegalStateException("无法初始化只读探索子代理。", error);
            }
        };
    }
}
