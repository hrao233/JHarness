package local.jharness.agent;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import io.agentscope.core.agent.RuntimeContext;
import io.agentscope.core.message.TextBlock;
import io.agentscope.core.message.ToolResultBlock;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledOnOs;
import org.junit.jupiter.api.condition.OS;
import org.junit.jupiter.api.io.TempDir;

@EnabledOnOs(OS.WINDOWS)
class BackgroundProcessManagerTest {
    @TempDir Path tempDir;

    @Test
    void startsWaitsForPortReadsOutputAndStopsProcessTree() throws Exception {
        int port;
        try (ServerSocket probe = new ServerSocket(0)) {
            port = probe.getLocalPort();
        }
        String script = "$listener = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, " + port + "); "
                + "$listener.Start(); "
                + "Write-Output 'DEV_SERVER_READY_" + port + "'; "
                + "try { while ($true) { Start-Sleep -Milliseconds 200 } } finally { $listener.Stop() }";

        try (var manager = new BackgroundProcessManager()) {
            var tools = new BackgroundProcessTools(
                    manager,
                    "proj-1",
                    tempDir,
                    (op, path, before, after, denied, action) -> action.get(),
                    (t, d) -> {});

            ToolResultBlock startRes = tools.startBackgroundCommand(script, "Test TCP Server", port, 12);
            assertEquals("SUCCESS", startRes.getState().name(), textOf(startRes));
            String startText = textOf(startRes);
            assertTrue(startText.contains("status: RUNNING"), startText);
            assertTrue(startText.contains("LISTENING"), startText);

            var listed = manager.list("proj-1");
            assertEquals(1, listed.size());
            String procId = listed.get(0).id();
            assertTrue(listed.get(0).portReady());
            assertTrue(BackgroundProcessManager.isLocalPortListening(port));
            assertTrue(manager.list("proj-2").isEmpty());
            assertThrows(IllegalArgumentException.class, () -> manager.read("proj-2", procId, 10));
            assertThrows(IllegalArgumentException.class, () -> manager.stop("", procId));
            assertThrows(IllegalStateException.class,
                    () -> manager.start("proj-1", tempDir, script, "Duplicate", port, 1));

            // Wait briefly for stdout line to flush into ring buffer
            String logs = "";
            for (int i = 0; i < 20; i++) {
                logs = textOf(tools.readBackgroundCommand(procId, 50));
                if (logs.contains("DEV_SERVER_READY_" + port)) break;
                Thread.sleep(100);
            }
            assertTrue(logs.contains("DEV_SERVER_READY_" + port), logs);

            ToolResultBlock listRes = tools.listBackgroundCommands();
            assertTrue(textOf(listRes).contains(procId));

            // Denied approval must not start another process
            var deniedTools = new BackgroundProcessTools(
                    manager,
                    "proj-1",
                    tempDir,
                    (op, path, before, after, denied, action) -> ToolResultBlock.error(denied),
                    (t, d) -> {});
            ToolResultBlock deniedRes = deniedTools.startBackgroundCommand("Write-Output 'nope'", "Denied", null, 5);
            assertEquals("ERROR", deniedRes.getState().name());
            assertEquals(1, manager.list("proj-1").size());

            // Stop process and verify TCP port is released
            ToolResultBlock stopRes = tools.stopBackgroundCommand(procId);
            assertEquals("SUCCESS", stopRes.getState().name());
            assertTrue(textOf(stopRes).contains("STOPPED"));
            assertFalse(manager.stop("proj-1", procId).portReady());

            boolean released = false;
            for (int i = 0; i < 20; i++) {
                if (!BackgroundProcessManager.isLocalPortListening(port)) {
                    released = true;
                    break;
                }
                Thread.sleep(100);
            }
            assertTrue(released, "Expected TCP port to close after stop_background_command");
        }
    }

    @Test
    void reportsNativeFailureAndKeepsExitStatusWhenStoppedAgain() throws Exception {
        try (var manager = new BackgroundProcessManager()) {
            var tools = new BackgroundProcessTools(manager, "p", tempDir,
                    (op, path, before, after, denied, action) -> action.get(), null);
            int port;
            try (var probe = new ServerSocket(0)) {
                port = probe.getLocalPort();
            }
            var result = tools.startBackgroundCommand("cmd.exe /c exit 7", "Failure", port, 10);
            var item = manager.list("p").get(0);
            assertEquals("ERROR", result.getState().name());
            assertEquals(7, item.exitCode());
            assertEquals("FAILED", manager.stop("p", item.id()).status());
        }
    }

    @Test
    void projectCommandSupportsCustomTimeoutSeconds() throws java.io.IOException {
        var reports = new TaskReportStore(tempDir.resolve("ws"));
        var command = new ProjectCommand(
                tempDir,
                (op, path, before, after, denied, action) -> action.get(),
                reports,
                () -> "run-timeout-1");
        try {
            var context = RuntimeContext.builder().userId("user").sessionId("session").build();
            ToolResultBlock res = command.run(context, "Write-Output 'BEFORE_SLEEP'; Start-Sleep -Seconds 9", 5, null);
            assertEquals("ERROR", res.getState().name());
            String text = textOf(res);
            assertTrue(text.contains("命令超过 5 秒，已停止。"), text);
            assertFalse(text.contains("超过两分钟"));
            var receipt = reports.reports("session", java.util.List.of()).get(0).commands().get(0);
            var replay = ProjectCommand.rerun(tempDir, reports, "session", receipt.runId(), receipt.id());
            assertEquals(5, replay.timeoutSeconds());
            assertTrue(replay.output().contains("命令超过 5 秒"));
        } finally {
            command.close();
        }
    }

    @Test
    void detectsIpv6OnlyListenerAndUsesItsUrl() throws Exception {
        int port;
        ProcessHandle shell;
        List<ProcessHandle> children;
        Path projectDir = Files.createDirectory(tempDir.resolve("ipv6-project"));
        try (var manager = new BackgroundProcessManager()) {
            try (var socket = new ServerSocket(0, 8, InetAddress.getByName("::1"))) {
                port = socket.getLocalPort();
                assertTrue(BackgroundProcessManager.isLocalPortListening(port));
                assertThrows(IllegalStateException.class, () -> manager.start("p", projectDir, "exit", "", port, 1));
            }
            var tools = new BackgroundProcessTools(manager, "p", projectDir,
                    (op, path, before, after, denied, action) -> action.get(), null);
            var result = tools.startBackgroundCommand(
                    "Start-Process powershell.exe -ArgumentList '-NoProfile -NonInteractive -Command Start-Sleep 60' -NoNewWindow; "
                            + "$s = [Net.Sockets.TcpListener]::new([Net.IPAddress]::IPv6Loopback," + port
                            + "); $s.Start(); Start-Sleep 60", "IPv6", port, 12);
            assertEquals("SUCCESS", result.getState().name(), textOf(result));
            assertTrue(textOf(result).contains("http://[::1]:" + port));
            shell = ProcessHandle.of(manager.list("p").get(0).pid()).orElseThrow();
            children = shell.descendants().toList();
            assertFalse(children.isEmpty(), "Expected the IPv6 fixture to own a child process");
        }
        assertFalse(shell.isAlive(),
                "The IPv6 listener process must exit before manager.close() returns");
        assertFalse(children.stream().anyMatch(ProcessHandle::isAlive),
                "The IPv6 listener child processes must exit before manager.close() returns");
        Files.delete(projectDir);
    }

    @Test
    void rejectsFifthActiveProcessAndStopsProject() throws Exception {
        var events = new LinkedBlockingQueue<BackgroundProcessManager.ProcessSummary>();
        try (var manager = new BackgroundProcessManager(events::add)) {
            for (int i = 0; i < 4; i++) manager.start("p", tempDir, "Start-Sleep 60", "", null, 1);
            assertThrows(IllegalStateException.class, () -> manager.start("p", tempDir, "exit", "", null, 1));
            var stopped = manager.stopProject("p");
            assertEquals(4, stopped.size());
            assertTrue(stopped.stream().allMatch(item -> item.status().equals("STOPPED")));
            for (int i = 0; i < 4; i++)
                assertEquals("STOPPED", events.poll(5, TimeUnit.SECONDS).status());
            assertTrue(manager.stopProject("p").isEmpty());
        }
    }

    @Test
    void prunesOldestCompletedHistoryAndEmitsNaturalExit() throws Exception {
        var events = new LinkedBlockingQueue<BackgroundProcessManager.ProcessSummary>();
        try (var manager = new BackgroundProcessManager(events::add)) {
            var ids = new java.util.ArrayList<String>();
            for (int i = 0; i < 13; i++) {
                ids.add(manager.start("p", tempDir, "exit 0", "", null, 1).process().id());
                assertEquals("EXITED", events.poll(10, TimeUnit.SECONDS).status());
            }
            assertEquals(ids.subList(1, 13), manager.list("p").stream()
                    .map(BackgroundProcessManager.ProcessSummary::id).toList());
        }
    }

    @Test
    void interruptDuringReadinessStopsTheProcessAndRestoresTheFlag() throws Exception {
        int port;
        try (var probe = new ServerSocket(0)) { port = probe.getLocalPort(); }
        try (var manager = new BackgroundProcessManager()) {
            var result = new java.util.concurrent.FutureTask<>(() -> {
                var output = manager.start("p", tempDir, "Start-Sleep 60", "", port, 30);
                assertTrue(Thread.currentThread().isInterrupted());
                return output.process();
            });
            var starter = new Thread(result);
            starter.start();
            long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(8);
            while (manager.list("p").isEmpty() && System.nanoTime() < deadline) Thread.sleep(20);
            starter.interrupt();
            var stopped = result.get(5, TimeUnit.SECONDS);
            assertEquals("STOPPED", stopped.status());
            assertFalse(ProcessHandle.of(stopped.pid()).map(ProcessHandle::isAlive).orElse(false));
        }
    }

    @Test
    void retainsAtMost64KiBOfUtf8Output() throws Exception {
        try (var manager = new BackgroundProcessManager()) {
            String id = manager.start("p", tempDir, "[Console]::Write(('界' * 30000) + 'END')", "", null, 1).process().id();
            var logs = manager.read("p", id, 10);
            for (int i = 0; i < 100 && !logs.output().endsWith("END"); i++) {
                Thread.sleep(50);
                logs = manager.read("p", id, 10);
            }
            assertTrue(logs.truncated());
            assertTrue(logs.output().endsWith("界END"));
            assertFalse(logs.output().contains("\uFFFD"));
            int bytes = logs.output().getBytes(StandardCharsets.UTF_8).length;
            assertTrue(bytes <= 65536 && bytes >= 65534);
        }
    }

    @Test
    void ttlEmitsExpiredStatusAndAppendsReason() throws Exception {
        var events = new LinkedBlockingQueue<BackgroundProcessManager.ProcessSummary>();
        try (var manager = new BackgroundProcessManager(1200, events::add)) {
            String id = manager.start("p", tempDir, "Start-Sleep 60", "", null, 1).process().id();
            var expired = events.poll(6, TimeUnit.SECONDS);
            assertEquals("EXPIRED", expired.status());
            assertEquals(id, expired.id());
            assertTrue(manager.read("p", id, 10).output().contains("已自动停止"));
            assertEquals("EXPIRED", manager.stop("p", id).status());
        }
    }

    @Test
    void portTimeoutReturnsRunningIdAndRecoveryInstructions() throws Exception {
        int port;
        try (var socket = new ServerSocket(0)) { port = socket.getLocalPort(); }
        try (var manager = new BackgroundProcessManager()) {
            var tools = new BackgroundProcessTools(manager, "p", tempDir,
                    (op, path, before, after, denied, action) -> action.get(), null);
            var result = tools.startBackgroundCommand("Start-Sleep 60", "slow", port, 1);
            assertEquals("SUCCESS", result.getState().name());
            String output = textOf(result);
            assertTrue(output.contains("process_id=" + manager.list("p").get(0).id()));
            assertTrue(output.contains("请勿直接重复启动"));
            assertTrue(output.contains("read_background_command"));
            assertTrue(output.contains("stop_background_command"));
        }
    }

    private static String textOf(ToolResultBlock block) {
        return block.getOutput().stream()
                .filter(TextBlock.class::isInstance)
                .map(b -> ((TextBlock) b).getText())
                .reduce("", String::concat);
    }
}
