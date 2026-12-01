package local.jharness.agent;

import java.io.IOException;
import java.io.InputStream;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Base64;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.function.Consumer;

/**
 * Manages controlled, user-approved background processes (such as local dev servers) per project.
 *
 * <p>Enforces concurrency caps, bounded UTF-8 ring-buffer output retention, optional localhost port
 * readiness polling, max lifetime TTL, and full descendant process-tree termination on stop/close.
 */
public final class BackgroundProcessManager implements AutoCloseable {
    static final int MAX_ACTIVE_PER_PROJECT = 4;
    static final int MAX_HISTORY_PER_PROJECT = 12;
    static final int MAX_RING_BYTES = 64 * 1024;
    static final long DEFAULT_TTL_MS = TimeUnit.MINUTES.toMillis(30);

    public record ProcessSummary(
            String id,
            String projectId,
            String name,
            String command,
            long pid,
            Integer port,
            boolean portReady,
            String localUrl,
            String status,
            Integer exitCode,
            long startedAt,
            Long endedAt) {}

    public record ProcessOutput(ProcessSummary process, String output, boolean truncated) {}

    private static final class ManagedProcess {
        final String id;
        final String projectId;
        final String name;
        final String command;
        final Integer port;
        final Process process;
        final long pid;
        final long startedAt;
        final byte[] ring = new byte[MAX_RING_BYTES];
        int head;
        int size;
        boolean truncated;
        volatile boolean stoppedByUser;
        volatile boolean expiredByTtl;
        volatile Long endedAt;
        volatile ScheduledFuture<?> ttlTask;

        ManagedProcess(
                String id,
                String projectId,
                String name,
                String command,
                Integer port,
                Process process,
                long startedAt) {
            this.id = id;
            this.projectId = projectId;
            this.name = name;
            this.command = command;
            this.port = port;
            this.process = process;
            this.pid = safePid(process);
            this.startedAt = startedAt;
        }

        private static long safePid(Process p) {
            try {
                return p.pid();
            } catch (UnsupportedOperationException e) {
                return -1L;
            }
        }

        synchronized void append(byte[] bytes, int count) {
            int end = (head + size) % ring.length;
            int first = Math.min(count, ring.length - end);
            System.arraycopy(bytes, 0, ring, end, first);
            System.arraycopy(bytes, first, ring, 0, count - first);
            int overflow = Math.max(0, size + count - ring.length);
            head = (head + overflow) % ring.length;
            size += count - overflow;
            truncated |= overflow > 0;
        }

        synchronized String snapshotOutput(int tailLines) {
            byte[] bytes = new byte[size];
            int first = Math.min(size, ring.length - head);
            System.arraycopy(ring, head, bytes, 0, first);
            System.arraycopy(ring, 0, bytes, first, size - first);
            int start = 0;
            while (start < size && (bytes[start] & 0xc0) == 0x80) start++;
            String full = new String(bytes, start, size - start, StandardCharsets.UTF_8);
            if (tailLines <= 0 || full.isEmpty()) return full;
            List<String> lines = full.lines().toList();
            if (lines.size() <= tailLines) return full;
            return String.join("\n", lines.subList(lines.size() - tailLines, lines.size()));
        }

        synchronized boolean isTruncated() {
            return truncated;
        }

        ProcessSummary summary() {
            boolean alive = process.isAlive();
            String url = alive && port != null ? localUrl(port) : null;
            alive = process.isAlive();
            Integer code = null;
            if (!alive) {
                try {
                    code = process.exitValue();
                } catch (IllegalThreadStateException ignored) {
                    alive = true;
                }
            }
            String state = alive
                    ? "RUNNING"
                    : expiredByTtl ? "EXPIRED" : stoppedByUser ? "STOPPED" : (code != null && code == 0 ? "EXITED" : "FAILED");
            return new ProcessSummary(
                    id, projectId, name, command, pid, port, alive && url != null, alive ? url : null, state, code, startedAt, endedAt);
        }
    }

    private final Object lock = new Object();
    private final Map<String, Map<String, ManagedProcess>> byProject = new LinkedHashMap<>();
    private final ScheduledExecutorService reaper;
    private final long ttlMillis;
    private final Consumer<ProcessSummary> onExit;
    private boolean closed;

    public BackgroundProcessManager() {
        this(DEFAULT_TTL_MS, summary -> {});
    }

    public BackgroundProcessManager(Consumer<ProcessSummary> onExit) {
        this(DEFAULT_TTL_MS, onExit);
    }

    BackgroundProcessManager(long ttlMillis) {
        this(ttlMillis, summary -> {});
    }

    BackgroundProcessManager(long ttlMillis, Consumer<ProcessSummary> onExit) {
        this.onExit = onExit;
        this.ttlMillis = Math.max(1_000L, ttlMillis);
        this.reaper = Executors.newSingleThreadScheduledExecutor(r -> {
            Thread t = new Thread(r, "jharness-bg-reaper");
            t.setDaemon(true);
            return t;
        });
    }

    public ProcessOutput start(
            String projectId,
            Path projectDir,
            String command,
            String name,
            Integer waitForPort,
            int waitSeconds) throws IOException {
        if (command == null || command.isBlank() || command.indexOf(0) >= 0 || command.length() > 8000) {
            throw new IllegalArgumentException("请输入 8,000 字符以内的有效 PowerShell 命令。");
        }
        if (waitForPort != null && (waitForPort < 1 || waitForPort > 65535)) {
            throw new IllegalArgumentException("等待端口必须在 1 到 65535 之间。");
        }
        int effectiveWaitSec = Math.max(1, Math.min(30, waitSeconds));
        String cleanName = (name == null || name.isBlank())
                ? summarizeCommand(command)
                : name.strip().substring(0, Math.min(60, name.strip().length()));
        Path realProject = projectDir.toRealPath();
        String id = "bg_" + UUID.randomUUID().toString().replace("-", "").substring(0, 10);

        ManagedProcess managed;
        synchronized (lock) {
            if (closed) throw new IllegalStateException("后台进程管理器已关闭。");
            Map<String, ManagedProcess> map = byProject.computeIfAbsent(projectId, k -> new LinkedHashMap<>());
            long activeCount = map.values().stream().filter(p -> p.process.isAlive()).count();
            if (activeCount >= MAX_ACTIVE_PER_PROJECT) {
                throw new IllegalStateException(
                        "当前项目已有 " + MAX_ACTIVE_PER_PROJECT + " 个运行中的后台进程，请先停止不再使用的服务。");
            }
            if (waitForPort != null && isLocalPortListening(waitForPort)) {
                throw new IllegalStateException("本地端口已被占用：" + waitForPort);
            }
            pruneHistoryLocked(map);

            Process proc = spawnPowerShell(realProject, command);
            try {
                proc.getOutputStream().close();
            } catch (IOException ignored) {
            }
            managed = new ManagedProcess(
                    id, projectId, cleanName, command, waitForPort, proc, System.currentTimeMillis());
            map.put(id, managed);

            managed.ttlTask = reaper.schedule(() -> expireProcess(managed), ttlMillis, TimeUnit.MILLISECONDS);
        }
        managed.process.onExit().thenRun(() -> {
            managed.endedAt = System.currentTimeMillis();
            managed.ttlTask.cancel(false);
            onExit.accept(managed.summary());
        });

        Thread pump = new Thread(() -> pumpStream(managed.process.getInputStream(), managed), "jharness-bg-out-" + id);
        pump.setDaemon(true);
        pump.start();

        long deadline = System.currentTimeMillis() + TimeUnit.SECONDS.toMillis(effectiveWaitSec);
        if (waitForPort != null) {
            while (System.currentTimeMillis() < deadline && managed.process.isAlive()) {
                if (isLocalPortListening(waitForPort)) break;
                if (!pause(150)) { stopAfterInterrupt(managed); break; }
            }
        } else {
            long settleUntil = System.currentTimeMillis() + Math.min(800L, TimeUnit.SECONDS.toMillis(effectiveWaitSec));
            while (System.currentTimeMillis() < settleUntil && managed.process.isAlive()) {
                if (!pause(100)) { stopAfterInterrupt(managed); break; }
            }
        }

        return new ProcessOutput(managed.summary(), managed.snapshotOutput(80), managed.isTruncated());
    }

    public List<ProcessSummary> list(String projectId) {
        return snapshot(projectId).stream().map(ManagedProcess::summary).toList();
    }

    private List<ManagedProcess> snapshot(String projectId) {
        synchronized (lock) {
            var map = byProject.get(projectId);
            return map == null ? List.of() : List.copyOf(map.values());
        }
    }

    public ProcessOutput read(String projectId, String processId, int tailLines) {
        ManagedProcess managed = findRequired(projectId, processId);
        int lines = tailLines <= 0 ? 120 : Math.min(500, tailLines);
        return new ProcessOutput(managed.summary(), managed.snapshotOutput(lines), managed.isTruncated());
    }

    public ProcessSummary stop(String projectId, String processId) {
        return stop(findRequired(projectId, processId));
    }

    private void stopAfterInterrupt(ManagedProcess managed) {
        Thread.interrupted();
        try {
            stop(managed);
        } finally {
            Thread.currentThread().interrupt();
        }
    }

    private ProcessSummary stop(ManagedProcess managed) {
        synchronized (managed) {
            if (!managed.process.isAlive()) return managed.summary();
            managed.stoppedByUser = true;
        }
        ScheduledFuture<?> ttl = managed.ttlTask;
        if (ttl != null) ttl.cancel(false);
        destroyTree(managed.process);
        if (managed.endedAt == null && !managed.process.isAlive()) {
            managed.endedAt = System.currentTimeMillis();
        }
        return managed.summary();
    }

    public List<ProcessSummary> stopProject(String projectId) {
        return snapshot(projectId).stream().filter(p -> p.process.isAlive()).map(this::stop).toList();
    }

    @Override
    public void close() {
        List<ManagedProcess> all = new ArrayList<>();
        synchronized (lock) {
            if (closed) return;
            closed = true;
            for (var map : byProject.values()) all.addAll(map.values());
            byProject.clear();
        }
        reaper.shutdownNow();
        for (ManagedProcess managed : all) {
            if (managed.ttlTask != null) managed.ttlTask.cancel(false);
            destroyTree(managed.process);
        }
    }

    private ManagedProcess findRequired(String projectId, String processId) {
        if (processId == null || processId.isBlank()) {
            throw new IllegalArgumentException("请提供后台进程 ID。");
        }
        synchronized (lock) {
            var map = byProject.get(projectId);
            ManagedProcess found = map == null ? null : map.get(processId.strip());
            if (found == null) throw new IllegalArgumentException("找不到后台进程：" + processId);
            return found;
        }
    }

    private void expireProcess(ManagedProcess managed) {
        synchronized (managed) {
            if (!managed.process.isAlive() || managed.stoppedByUser) return;
            managed.expiredByTtl = true;
        }
        byte[] note = "\n[JHarness: 后台进程达到最大运行时间上限，已自动停止]\n".getBytes(StandardCharsets.UTF_8);
        managed.append(note, note.length);
        destroyTree(managed.process);
    }

    private static void pruneHistoryLocked(Map<String, ManagedProcess> map) {
        if (map.size() < MAX_HISTORY_PER_PROJECT) return;
        var iter = map.entrySet().iterator();
        while (map.size() >= MAX_HISTORY_PER_PROJECT && iter.hasNext()) {
            var entry = iter.next();
            if (!entry.getValue().process.isAlive()) {
                iter.remove();
            }
        }
    }

    private static Process spawnPowerShell(Path project, String command) throws IOException {
        String systemRoot = System.getenv("SystemRoot");
        String shell = systemRoot != null && !systemRoot.isBlank()
                ? Path.of(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe").toString()
                : "powershell.exe";
        String script = "$ProgressPreference = 'SilentlyContinue'\n"
                + "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)\n"
                + "$global:LASTEXITCODE = 0\n"
                + command + "\nif (-not $?) { if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }; exit 1 }\n";
        String encoded = Base64.getEncoder().encodeToString(script.getBytes(StandardCharsets.UTF_16LE));
        return new ProcessBuilder(
                        shell, "-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded)
                .directory(project.toFile())
                .redirectErrorStream(true)
                .start();
    }

    private static void pumpStream(InputStream in, ManagedProcess target) {
        try (in) {
            var bytes = new byte[2048];
            int count;
            while ((count = in.read(bytes)) != -1) {
                target.append(bytes, count);
            }
        } catch (IOException ignored) {
            // Stopping a process may close its output pipe while reading.
        }
    }

    static boolean isLocalPortListening(int port) {
        return localUrl(port) != null;
    }

    private static String localUrl(int port) {
        if (listening("127.0.0.1", port)) return "http://127.0.0.1:" + port;
        return listening("::1", port) ? "http://[::1]:" + port : null;
    }

    private static boolean listening(String host, int port) {
        try (Socket socket = new Socket()) {
            socket.connect(new InetSocketAddress(host, port), 180);
            return true;
        } catch (IOException ignored) {
            return false;
        }
    }

    private static void destroyTree(Process process) {
        var descendants = process.descendants().toList();
        var exits = new ArrayList<CompletableFuture<?>>();
        exits.add(process.onExit());
        process.destroyForcibly();
        var children = new LinkedHashSet<>(descendants);
        for (var child : descendants) {
            children.addAll(child.descendants().toList());
        }
        for (var child : children) {
            exits.add(child.onExit());
            child.destroyForcibly();
        }
        try {
            // Forced termination can return while Windows is still holding the working directory.
            CompletableFuture.allOf(exits.toArray(CompletableFuture<?>[]::new)).get(2, TimeUnit.SECONDS);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        } catch (ExecutionException | TimeoutException ignored) {
            // Shutdown is best effort if Windows cannot confirm exit within the wait budget.
        }
    }

    private static boolean pause(long millis) {
        try {
            Thread.sleep(millis);
            return true;
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            return false;
        }
    }

    private static String summarizeCommand(String command) {
        String oneLine = command.replaceAll("\\s+", " ").strip();
        return oneLine.length() <= 48 ? oneLine : oneLine.substring(0, 48) + "…";
    }
}
