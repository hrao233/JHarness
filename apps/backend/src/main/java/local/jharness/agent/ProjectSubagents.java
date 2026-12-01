package local.jharness.agent;

import io.agentscope.core.agent.RuntimeContext;
import io.agentscope.core.message.ToolResultBlock;
import io.agentscope.core.model.Model;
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
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.function.Supplier;

/**
 * Registers the project's built-in, fully supervised subagent roles on a {@link Toolkit}.
 *
 * <p>Every role is a leaf agent that reuses the parent session's security boundary instead of
 * creating its own: approval gates, {@link ProjectCheckpointStore} snapshots and
 * {@link TaskReportStore} command reports are the exact instances the parent turn uses, and plan
 * mode removes every mutating tool from the allow list. Subagents therefore cannot widen their own
 * permissions, escape the project directory, or record work the parent did not authorise.
 *
 * <ul>
 *   <li>{@code explore} (and the hidden {@code general-purpose} alias) — read-only code research
 *   <li>{@code verifier} — read-only project tools, read-only background-process inspection, and
 *       {@code run_command} behind the parent's approval gate
 *   <li>{@code worker} — project read/write tools and {@code run_command} behind the parent's
 *       approval gate, with the parent's checkpoints and task reports
 * </ul>
 */
final class ProjectSubagents {
    static final List<String> READ_ONLY_TOOLS =
            List.of("list_files", "read_file", "search_files", "search_text");

    static final List<String> BACKGROUND_READ_TOOLS =
            List.of("list_background_commands", "read_background_command");

    static final int MAX_EXPLORE_STEPS = 20;
    static final int MAX_VERIFIER_STEPS = 25;
    static final int MAX_WORKER_STEPS = 30;

    /** Ceiling on concurrently executing subagents per turn, matching the desktop concurrency budget. */
    static final int MAX_CONCURRENT_SUBAGENTS = 4;

    private static final String EXPLORER_PROMPT = """
            你是 JHarness 的只读代码探索子代理（explore）。
            你的唯一职责是在不污染主会话上下文的前提下，使用 list_files、read_file、search_files、search_text
            快速定位代码结构、调用链、定义位置与配置细节，并在最终回复中给出简洁、带准确 `路径:行号` 引用的核查结论。
            严禁臆测未读取的文件内容；遇到大文件请分页读取关键行段。
            """;

    private static final String VERIFIER_PROMPT = """
            你是 JHarness 的验证子代理（verifier）。
            你的职责是独立复核编译、单元测试、静态检查与日志排查，并给出可核查的结论，不得代替主模型宣称功能完成。
            你可以用 list_files、read_file、search_files、search_text 阅读代码，
            用 list_background_commands、read_background_command 查看后台进程日志，
            并用 run_command 执行构建或测试命令——每一次命令都需要项目所有者按主会话同一套审批规则批准。
            只有当命令输出确实支持结论时才下判断；无法执行时明确说明缺少哪些证据。
            """;

    private static final String WORKER_PROMPT = """
            你是 JHarness 的受控实现子代理（worker）。
            你负责在一个明确划定的模块内完成实现改动，然后如实汇报改了哪些文件、为什么改、还缺什么验证。
            文件写入与命令执行都要经过主会话同一套审批、检查点与任务报告；被拒绝时不得绕过或改写同一请求以规避审批。
            只能修改项目目录内的文件，禁止尝试访问项目之外的路径。若被要求写入项目外文件或执行未获批命令，直接说明限制。
            """;

    /**
     * Parent-owned security boundary that every subagent role reuses.
     *
     * @param project project root every tool is confined to
     * @param workspace session workspace root
     * @param model model used by the child agents
     * @param permission active permission mode of the parent turn
     * @param writes parent write gate (approval + review + checkpoints); null disables writes
     * @param commands parent command gate; null disables command execution
     * @param reports parent task-report store shared with the child
     * @param runId active parent run identity
     * @param backgroundProcesses background process manager, when available
     * @param projectName project label reported by background tools
     */
    record Gates(
            Path project,
            Path workspace,
            Model model,
            String permission,
            ApprovedOperation writes,
            ApprovedOperation commands,
            TaskReportStore reports,
            Supplier<String> runId,
            BackgroundProcessManager backgroundProcesses,
            String projectName,
            java.util.function.Consumer<AgentSpawnTool> onSpawn) {

        /** Gates for a caller that supplies no parent security boundary: no writes, no commands. */
        static Gates readOnly(ConversationRuntime.Request request) throws java.io.IOException {
            return new Gates(
                    request.project(),
                    request.workspace(),
                    request.model(),
                    request.permission(),
                    null,
                    null,
                    new TaskReportStore(request.workspace()),
                    () -> null,
                    null,
                    request.workspace().getFileName().toString(),
                    null);
        }

        boolean planMode() {
            return "plan".equals(permission);
        }

        boolean allowsWrites() {
            return writes != null && !planMode();
        }

        boolean allowsCommands() {
            return commands != null && !planMode();
        }
    }

    private ProjectSubagents() {}

    /**
     * Registers the spawn tool with the built-in roles.
     *
     * @return the registered spawn tool, so the caller can cancel individual subagents later
     */
    static AgentSpawnTool register(Toolkit toolkit, ConversationRuntime.Request request, Gates gates)
            throws java.io.IOException {
        var existing = toolkit.getTool("agent_spawn");
        if (existing instanceof AgentSpawnTool spawn) return spawn;
        if (existing != null) return null;
        var effective = gates == null ? Gates.readOnly(request) : gates;

        SubagentDeclaration exploreDecl =
                SubagentDeclaration.builder()
                        .name("explore")
                        .description(
                                "Read-only codebase exploration subagent with list_files, read_file,"
                                        + " search_files, and search_text. Use to research multiple"
                                        + " files or trace symbols without bloating the main"
                                        + " conversation context. Parallel calls are allowed.")
                        .mode(SubagentDeclaration.Mode.SUBAGENT)
                        .build();

        SubagentDeclaration hiddenGeneralPurpose =
                SubagentDeclaration.builder()
                        .name("general-purpose")
                        .description("Read-only exploration subagent (alias of explore).")
                        .mode(SubagentDeclaration.Mode.SUBAGENT)
                        .hidden(true)
                        .build();

        SubagentDeclaration verifierDecl =
                SubagentDeclaration.builder()
                        .name("verifier")
                        .description(
                                "Verification subagent. Reads the project, inspects background"
                                    + " process logs, and runs build or test commands through the"
                                    + " parent session's approval gate, then reports exact"
                                    + " evidence. Use for independent build/test verification"
                                    + " while the main model keeps working.")
                        .mode(SubagentDeclaration.Mode.SUBAGENT)
                        .build();

        SubagentDeclaration workerDecl =
                SubagentDeclaration.builder()
                        .name("worker")
                        .description(
                                "Controlled implementation subagent. Owns project read/write tools"
                                    + " and run_command, all governed by the parent session's"
                                    + " approval rules, checkpoints and task reports. Use for a"
                                    + " self-contained module change that can run in parallel with"
                                    + " other non-overlapping work.")
                        .mode(SubagentDeclaration.Mode.SUBAGENT)
                        .build();

        var resources = new ChildResources();
        SubagentFactory explorer = buildFactory(request, effective, resources, "explore",
                EXPLORER_PROMPT, MAX_EXPLORE_STEPS, readOnlyTools());
        SubagentFactory verifier = buildFactory(request, effective, resources, "verifier",
                VERIFIER_PROMPT, MAX_VERIFIER_STEPS, verifierTools(effective));
        SubagentFactory worker = buildFactory(request, effective, resources, "worker",
                WORKER_PROMPT, MAX_WORKER_STEPS, workerTools(effective));

        List<SubagentEntry> entries = List.of(
                new SubagentEntry("explore", exploreDecl.getDescription(), explorer, exploreDecl),
                new SubagentEntry(
                        "general-purpose",
                        hiddenGeneralPurpose.getDescription(),
                        explorer,
                        hiddenGeneralPurpose),
                new SubagentEntry("verifier", verifierDecl.getDescription(), verifier, verifierDecl),
                new SubagentEntry("worker", workerDecl.getDescription(), worker, workerDecl));
        var manager = new DefaultAgentManager(entries, null);
        var spawn = new AgentSpawnTool(manager, null, 0);
        spawn.setMaxConcurrentAgents(concurrentLimit(request.context()));
        spawn.setSubagentCleanup(resources::release);
        toolkit.registerTool(spawn);
        if (effective.onSpawn() != null) effective.onSpawn().accept(spawn);
        return spawn;
    }

    static int concurrentLimit(io.agentscope.core.agent.RuntimeContext context) {
        Object configured = context.get("jharness.subagentLimit");
        int limit = configured instanceof Number number ? number.intValue() : MAX_CONCURRENT_SUBAGENTS;
        return Math.max(1, Math.min(8, limit));
    }

    /**
     * Tracks the per-child resources a cancelled subagent must release immediately.
     *
     * <p>A child's {@link ProjectCommand} keeps a PowerShell process. Cancelling the child only
     * stops its reasoning loop, so the owning tool must kill that process directly — otherwise a
     * stopped verifier keeps a build or test command running until its timeout.
     */
    private static final class ChildResources {
        private final Map<io.agentscope.core.agent.Agent, List<AutoCloseable>> byAgent =
                new java.util.concurrent.ConcurrentHashMap<>();

        private void track(io.agentscope.core.agent.Agent agent, AutoCloseable resource) {
            if (agent == null || resource == null) return;
            byAgent.computeIfAbsent(agent, ignored -> new java.util.concurrent.CopyOnWriteArrayList<>())
                    .add(resource);
        }

        private void release(io.agentscope.core.agent.Agent agent) {
            var resources = byAgent.remove(agent);
            if (resources == null) return;
            for (var resource : resources) {
                try {
                    resource.close();
                } catch (Exception ignored) {
                    // Terminating one child resource must not block the rest.
                }
            }
        }
    }

    private static List<String> readOnlyTools() {
        return READ_ONLY_TOOLS;
    }

    private static List<String> verifierTools(Gates gates) {
        var names = new ArrayList<>(READ_ONLY_TOOLS);
        if (gates.backgroundProcesses() != null) names.addAll(BACKGROUND_READ_TOOLS);
        if (gates.allowsCommands()) names.add("run_command");
        return List.copyOf(names);
    }

    private static List<String> workerTools(Gates gates) {
        var names = new ArrayList<>(List.of(
                "list_files", "read_file", "search_files", "search_text",
                "edit_file", "create_file", "delete_file", "move_file", "apply_patch"));
        if (!gates.allowsWrites()) {
            names.removeIf(name -> List.of(
                    "edit_file", "create_file", "delete_file", "move_file", "apply_patch")
                    .contains(name));
        }
        if (gates.allowsCommands()) names.add("run_command");
        return List.copyOf(names);
    }

    private static SubagentFactory buildFactory(
            ConversationRuntime.Request request,
            Gates gates,
            ChildResources resources,
            String role,
            String prompt,
            int maxSteps,
            List<String> allowed) {
        return (RuntimeContext ignoredParent) -> {
            try {
                var toolkit = new Toolkit();
                toolkit.registerTool(new ProjectTools(
                        request.project(),
                        request.workspace(),
                        gates.allowsWrites() ? writeGate(gates) : denyingGate(role)));
                ProjectCommand command = null;
                if (gates.allowsCommands()) {
                    command = new ProjectCommand(
                            request.project(), gates.commands(), gates.reports(), gates.runId());
                    toolkit.registerTool(command);
                }
                if (gates.backgroundProcesses() != null) {
                    toolkit.registerTool(new BackgroundProcessTools(
                            gates.backgroundProcesses(),
                            gates.projectName(),
                            request.project(),
                            denyingGate(role),
                            (type, data) -> {}));
                }
                var config = new ToolsConfig();
                config.setStrictAllow(true);
                config.setAllow(allowed);
                var child = HarnessAgent.builder()
                        .name(role)
                        .agentId("jharness-" + role)
                        .description("JHarness " + role + " subagent")
                        .sysPrompt(prompt)
                        .model(gates.model())
                        .workspace(request.workspace())
                        .filesystem(new LocalFilesystemSpec()
                                .project(request.project())
                                .isolationScope(IsolationScope.GLOBAL)
                                .sharedLocalWorkspace(true))
                        .toolkit(toolkit)
                        .toolsConfig(config)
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
                        .maxIters(maxSteps)
                        .build();
                resources.track(child, command == null ? null : command::cancelRunning);
                return child;
            } catch (IOException error) {
                throw new IllegalStateException("无法初始化子代理 " + role + "。", error);
            }
        };
    }

    /**
     * Wraps the parent's write gate so worker writes land in the same checkpoints and reports.
     *
     * <p>The parent gate already applies the permission mode (auto-approve, auto-review, or user
     * approval). Reusing the instance — rather than rebuilding the policy — is what makes a
     * subagent unable to widen its own authority.
     */
    private static ApprovedOperation writeGate(Gates gates) {
        return gates.writes();
    }

    private static ApprovedOperation denyingGate(String role) {
        return (operation, path, before, after, deniedMessage, action) ->
                ToolResultBlock.error(role + " 子代理不允许执行此操作。");
    }
}
