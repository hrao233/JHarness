package local.jharness.agent;

import io.agentscope.core.message.ToolResultBlock;
import io.agentscope.core.tool.Tool;
import io.agentscope.core.tool.ToolParam;
import java.io.IOException;
import java.nio.file.Path;
import java.util.List;
import java.util.function.BiConsumer;

/**
 * Agent tools for starting, reading, listing, and stopping controlled background dev servers.
 */
public final class BackgroundProcessTools {
    private final BackgroundProcessManager manager;
    private final String projectId;
    private final Path projectDir;
    private final ApprovedOperation approval;
    private final BiConsumer<String, Object> emit;

    public BackgroundProcessTools(
            BackgroundProcessManager manager,
            String projectId,
            Path projectDir,
            ApprovedOperation approval,
            BiConsumer<String, Object> emit) {
        this.manager = manager;
        this.projectId = projectId;
        this.projectDir = projectDir;
        this.approval = approval;
        this.emit = emit != null ? emit : (t, d) -> {};
    }

    @Tool(
            name = "start_background_command",
            description = """
                    Start a long-running background PowerShell process in the project directory (such as a local dev server like `npm run dev` or `python -m http.server 3000`) after user approval.
                    Optionally set `wait_for_port` to wait for an IPv4 or IPv6 loopback listener before verifying with `browser_task`.
                    Always stop temporary dev servers with `stop_background_command` once verification is complete unless the user asked to keep the server running.
                    """,
            concurrencySafe = false)
    public ToolResultBlock startBackgroundCommand(
            @ToolParam(name = "command", description = "PowerShell command to start in the project directory")
                    String command,
            @ToolParam(name = "name", description = "Optional short label (e.g. 'Vite Dev Server')", required = false)
                    String name,
            @ToolParam(
                            name = "wait_for_port",
                            description = "Optional localhost TCP port (1-65535) to wait for readiness before returning",
                            required = false)
                    Integer waitForPort,
            @ToolParam(
                            name = "wait_seconds",
                            description = "Max seconds to wait for startup / port readiness (1-30, default 10)",
                            required = false)
                    Integer waitSeconds) {
        if (command == null || command.isBlank() || command.indexOf(0) >= 0 || command.length() > 8000) {
            return ToolResultBlock.error("请输入 8,000 字符以内的有效后台命令。");
        }
        if (waitForPort != null && (waitForPort < 1 || waitForPort > 65535)) {
            return ToolResultBlock.error("等待端口必须在 1 到 65535 之间。");
        }
        int effectiveWait = waitSeconds == null ? 10 : Math.max(1, Math.min(30, waitSeconds));
        String preview = describeStartInput(command, name, waitForPort);
        return approval.run(
                "start_background_command",
                projectDir.toString(),
                "",
                preview,
                "后台命令未获批准，未启动。",
                () -> {
                    try {
                        var started = manager.start(
                                projectId, projectDir, command, name, waitForPort, effectiveWait);
                        emit.accept("background-changed", started.process());
                        String output = formatProcessOutput(started);
                        if (waitForPort != null && !started.process().portReady() && "RUNNING".equals(started.process().status())) {
                            return ToolResultBlock.success(output + "\n进程仍在后台启动/运行中（process_id=" + started.process().id()
                                    + "），请勿直接重复启动；请调用 read_background_command 继续查看日志和端口就绪状态，或先调用 stop_background_command 再重试。");
                        }
                        if ("FAILED".equals(started.process().status()) || (waitForPort != null && !started.process().portReady())) {
                            return ToolResultBlock.error(output);
                        }
                        return ToolResultBlock.success(output);
                    } catch (IOException | IllegalArgumentException | IllegalStateException error) {
                        return ToolResultBlock.error("无法启动后台进程：" + error.getMessage());
                    }
                });
    }

    @Tool(
            name = "list_background_commands",
            description = "List running and recently exited background processes in the current project.",
            readOnly = true)
    public ToolResultBlock listBackgroundCommands() {
        List<BackgroundProcessManager.ProcessSummary> items = manager.list(projectId);
        if (items.isEmpty()) {
            return ToolResultBlock.success("当前项目没有后台进程记录。");
        }
        var sb = new StringBuilder("当前项目后台进程（共 ").append(items.size()).append(" 项）：\n");
        for (var item : items) {
            sb.append("- ").append(item.id())
                    .append(" [").append(item.status()).append("]")
                    .append(" name=\"").append(item.name()).append("\"")
                    .append(" pid=").append(item.pid());
            if (item.port() != null) {
                sb.append(" port=").append(item.port())
                        .append(item.portReady() ? "(ready)" : "(not-confirmed)");
            }
            if (item.exitCode() != null) {
                sb.append(" exitCode=").append(item.exitCode());
            }
            sb.append(" cmd=`").append(item.command()).append("`\n");
        }
        return ToolResultBlock.success(sb.toString().stripTrailing());
    }

    @Tool(
            name = "read_background_command",
            description = "Read recent stdout/stderr logs and live status of a background process by its process_id.",
            readOnly = true)
    public ToolResultBlock readBackgroundCommand(
            @ToolParam(name = "process_id", description = "Background process ID returned by start_background_command")
                    String processId,
            @ToolParam(name = "tail_lines", description = "Number of recent lines to return (default 120, max 500)", required = false)
                    Integer tailLines) {
        try {
            var output = manager.read(projectId, processId, tailLines == null ? 120 : tailLines);
            return ToolResultBlock.success(formatProcessOutput(output));
        } catch (IllegalArgumentException error) {
            return ToolResultBlock.error(error.getMessage());
        }
    }

    @Tool(
            name = "stop_background_command",
            description = "Stop a background process and terminate its entire child process tree.",
            concurrencySafe = false)
    public ToolResultBlock stopBackgroundCommand(
            @ToolParam(name = "process_id", description = "Background process ID to stop")
                    String processId) {
        try {
            var stopped = manager.stop(projectId, processId);
            return ToolResultBlock.success(
                    "已停止后台进程 " + stopped.id() + "（" + stopped.name() + "），当前状态：" + stopped.status());
        } catch (IllegalArgumentException error) {
            return ToolResultBlock.error(error.getMessage());
        }
    }

    static String describeStartInput(String command, String name, Integer waitForPort) {
        var sb = new StringBuilder();
        if (name != null && !name.isBlank()) {
            sb.append("# 名称：").append(name.strip()).append('\n');
        }
        if (waitForPort != null) {
            sb.append("# 等待本地端口：").append(waitForPort).append('\n');
        }
        sb.append(command);
        return sb.toString();
    }

    private static String formatProcessOutput(BackgroundProcessManager.ProcessOutput out) {
        var p = out.process();
        var sb = new StringBuilder();
        sb.append("process_id: ").append(p.id()).append('\n');
        sb.append("name: ").append(p.name()).append('\n');
        sb.append("status: ").append(p.status()).append('\n');
        sb.append("pid: ").append(p.pid()).append('\n');
        if (p.port() != null) {
            sb.append("port: ").append(p.port())
                    .append(p.portReady() ? " (LISTENING — 可用 browser_task 访问 " + p.localUrl() + ")" : " (尚未确认监听)")
                    .append('\n');
        }
        if (p.exitCode() != null) {
            sb.append("exit_code: ").append(p.exitCode()).append('\n');
        }
        if (out.truncated()) {
            sb.append("log_note: 早期输出已滚动截断\n");
        }
        sb.append("--- output ---\n");
        sb.append(out.output().isBlank() ? "（暂无输出）" : out.output());
        return sb.toString();
    }
}
