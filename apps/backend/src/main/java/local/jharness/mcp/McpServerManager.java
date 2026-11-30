package local.jharness.mcp;

import com.fasterxml.jackson.annotation.JsonIgnoreProperties;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import io.agentscope.core.message.ToolResultBlock;
import io.agentscope.core.tool.AgentTool;
import io.agentscope.core.tool.ToolBase;
import io.agentscope.core.tool.ToolCallParam;
import io.agentscope.core.tool.Toolkit;
import io.agentscope.harness.agent.tools.McpServerConfig;
import io.agentscope.harness.agent.tools.McpServerRegistrar;
import java.io.IOException;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.nio.file.AtomicMoveNotSupportedException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.security.MessageDigest;
import java.time.Duration;
import java.util.ArrayList;
import java.util.HexFormat;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.concurrent.Callable;
import java.util.concurrent.ConcurrentHashMap;
import reactor.core.publisher.Mono;

/**
 * Manages user-configured Model Context Protocol (MCP) client connections ({@code stdio},
 * {@code sse}, and {@code http} / Streamable HTTP) at global or project scope.
 *
 * <p>Discovered MCP tools preserve the server's {@code readOnlyHint} annotation so mutating tools
 * automatically pass through JHarness's {@code PluginToolApproval} and {@code ConfirmedTool}
 * approval gates and are deterministically blocked in {@code PlanMode}.
 */
public final class McpServerManager implements AutoCloseable {
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final Map<Path, Object> LOCKS = new ConcurrentHashMap<>();

    public record ToolInfo(String name, String description, boolean readOnly) {}

    @JsonIgnoreProperties(ignoreUnknown = true)
    public record StoredServer(
            String id,
            String name,
            String transport,
            String command,
            List<String> args,
            Map<String, String> env,
            String url,
            Map<String, String> headers,
            boolean prefixToolNames,
            boolean enabled) {
        public StoredServer withEnabled(boolean next) {
            return new StoredServer(
                    id, name, transport, command, args, env, url, headers, prefixToolNames, next);
        }
    }

    public record Status(
            String id,
            String name,
            String transport,
            String command,
            List<String> args,
            String url,
            boolean prefixToolNames,
            boolean enabled,
            boolean connected,
            String error,
            List<ToolInfo> tools,
            String digest) {}

    private record LiveConnection(String digest, Toolkit toolkit, List<AgentTool> wrappedTools, List<ToolInfo> toolInfos) {
        void close() {
            toolkit.closeMcpClients();
        }
    }

    private final Path configFile;
    private final Object lock;
    private final Map<String, LiveConnection> connections = new LinkedHashMap<>();
    private final Map<String, String> errors = new LinkedHashMap<>();

    public McpServerManager(Path dataDirectory) {
        this.configFile = dataDirectory.toAbsolutePath().normalize().resolve("mcp-servers.json");
        this.lock = LOCKS.computeIfAbsent(this.configFile, ignored -> new Object());
    }

    public List<Status> list() {
        synchronized (lock) {
            return load().stream().map(this::toStatus).toList();
        }
    }

    public Status save(JsonNode input) {
        return save(input, null);
    }

    public Status save(JsonNode input, String expectedDigest) {
        StoredServer parsed = parseEntry(input);
        return update(() -> {
            var records = new ArrayList<>(load());
            int index = findIndex(records, parsed.id());
            checkDigest(records, index, expectedDigest);
            if (index >= 0) {
                records.set(index, parsed);
            } else {
                records.add(parsed);
            }
            persist(records);
            closeConnection(parsed.id());
            errors.remove(parsed.id());
            if (parsed.enabled()) {
                try {
                    connectIfNeeded(parsed);
                } catch (Exception connectError) {
                    errors.put(parsed.id(), describe(connectError));
                }
            }
            return toStatus(parsed);
        });
    }

    public Status setEnabled(String id, boolean enabled) {
        return setEnabled(id, enabled, null);
    }

    public Status setEnabled(String id, boolean enabled, String expectedDigest) {
        String cleanId = validateId(id);
        return update(() -> {
            var records = new ArrayList<>(load());
            int index = findIndex(records, cleanId);
            checkDigest(records, index, expectedDigest);
            if (index < 0) throw new IllegalArgumentException("找不到 MCP 服务：" + cleanId);
            StoredServer updated = records.get(index).withEnabled(enabled);
            records.set(index, updated);
            persist(records);
            if (!enabled) {
                closeConnection(cleanId);
                errors.remove(cleanId);
            } else {
                try {
                    connectIfNeeded(updated);
                    errors.remove(cleanId);
                } catch (Exception connectError) {
                    errors.put(cleanId, describe(connectError));
                }
            }
            return toStatus(updated);
        });
    }

    public Status test(String id) {
        String cleanId = validateId(id);
        synchronized (lock) {
            var records = load();
            int index = findIndex(records, cleanId);
            if (index < 0) throw new IllegalArgumentException("找不到 MCP 服务：" + cleanId);
            StoredServer server = records.get(index);
            closeConnection(cleanId);
            try {
                connectIfNeeded(server);
                errors.remove(cleanId);
            } catch (Exception error) {
                errors.put(cleanId, describe(error));
                throw new IllegalStateException("MCP 连接失败：" + describe(error), error);
            }
            return toStatus(server);
        }
    }

    public boolean remove(String id) {
        String cleanId = validateId(id);
        return update(() -> {
            var records = new ArrayList<>(load());
            boolean removed = records.removeIf(item -> item.id().equals(cleanId));
            if (removed) {
                persist(records);
                closeConnection(cleanId);
                errors.remove(cleanId);
            }
            return removed;
        });
    }

    public List<AgentTool> tools() {
        return tools(Set.of(), Set.of());
    }

    public List<AgentTool> tools(Set<String> excludedServerIds, Set<String> reservedToolNames) {
        synchronized (lock) {
            var out = new ArrayList<AgentTool>();
            var usedNames = new LinkedHashSet<>(reservedToolNames);
            for (StoredServer server : load()) {
                if (!server.enabled() || excludedServerIds.contains(server.id())) continue;
                try {
                    LiveConnection live = connectIfNeeded(server);
                    for (AgentTool tool : live.wrappedTools()) {
                        if (usedNames.contains(tool.getName())) {
                            throw new IllegalArgumentException("MCP 工具名与现有工具冲突：" + tool.getName());
                        }
                    }
                    for (AgentTool tool : live.wrappedTools()) {
                        usedNames.add(tool.getName());
                        out.add(tool);
                    }
                    errors.remove(server.id());
                } catch (Exception error) {
                    errors.put(server.id(), describe(error));
                }
            }
            return List.copyOf(out);
        }
    }

    public static String toolVersion(AgentTool tool) {
        return tool instanceof VersionedMcpTool versioned ? versioned.versionTag() : "";
    }

    private LiveConnection connectIfNeeded(StoredServer server) {
        String currentDigest = digest(server);
        LiveConnection existing = connections.get(server.id());
        if (existing != null && existing.digest().equals(currentDigest)) {
            return existing;
        }
        closeConnection(server.id());

        McpServerConfig cfg = toMcpConfig(server);
        var clientToolkit = new Toolkit();
        try {
            McpServerRegistrar.register(clientToolkit, Map.of(server.id(), cfg));
            var wrapped = new ArrayList<AgentTool>();
            var infos = new ArrayList<ToolInfo>();
            for (String toolName : clientToolkit.getToolNames().stream().sorted().toList()) {
                AgentTool raw = clientToolkit.getTool(toolName);
                if (raw == null) continue;
                wrapped.add(new VersionedMcpTool(server.id(), currentDigest, raw));
                infos.add(new ToolInfo(raw.getName(), raw.getDescription(), raw.isReadOnly()));
            }
            var live = new LiveConnection(currentDigest, clientToolkit, List.copyOf(wrapped), List.copyOf(infos));
            connections.put(server.id(), live);
            return live;
        } catch (RuntimeException failure) {
            clientToolkit.closeMcpClients();
            throw failure;
        }
    }

    private static McpServerConfig toMcpConfig(StoredServer server) {
        var cfg = new McpServerConfig();
        cfg.setTransport(server.transport());
        cfg.setRequired(true);
        cfg.setPrefixToolNames(server.prefixToolNames());
        cfg.setPropagateMeta(false);
        cfg.setInitializationTimeout(Duration.ofSeconds(15));
        cfg.setTimeout(Duration.ofSeconds(60));
        if ("stdio".equals(server.transport())) {
            cfg.setCommand(server.command());
            cfg.setArgs(server.args() == null ? List.of() : server.args());
            cfg.setEnv(server.env() == null ? Map.of() : server.env());
        } else {
            cfg.setUrl(server.url());
            cfg.setHeaders(server.headers() == null ? Map.of() : server.headers());
        }
        return cfg;
    }

    private Status toStatus(StoredServer server) {
        String d = digest(server);
        LiveConnection live = connections.get(server.id());
        boolean connected = live != null && Objects.equals(live.digest(), d);
        return new Status(
                server.id(),
                server.name(),
                server.transport(),
                server.command() == null ? "" : server.command(),
                server.args() == null ? List.of() : server.args(),
                server.url() == null ? "" : server.url(),
                server.prefixToolNames(),
                server.enabled(),
                connected,
                errors.get(server.id()),
                connected ? live.toolInfos() : List.of(),
                d);
    }

    static StoredServer parseEntry(JsonNode input) {
        if (input == null || !input.isObject()) {
            throw new IllegalArgumentException("请提供有效的 MCP 服务配置。");
        }
        String id = validateId(input.path("id").asText(""));
        String name = input.path("name").asText("").strip();
        if (name.isEmpty()) name = id;
        if (name.length() > 80) throw new IllegalArgumentException("MCP 服务名称过长。");

        String rawTransport = input.path("transport").asText("stdio").strip().toLowerCase(Locale.ROOT);
        String transport = switch (rawTransport) {
            case "stdio" -> "stdio";
            case "sse" -> "sse";
            case "http", "streamable-http", "streamablehttp" -> "http";
            default -> throw new IllegalArgumentException("不支持的 MCP 传输方式（仅支持 stdio、http、sse）。");
        };

        String command = "";
        List<String> args = List.of();
        Map<String, String> env = Map.of();
        String url = "";
        Map<String, String> headers = Map.of();

        if ("stdio".equals(transport)) {
            command = input.path("command").asText("").strip();
            if (command.isEmpty() || command.length() > 512) {
                throw new IllegalArgumentException("stdio 类型的 MCP 服务需要填写启动命令。");
            }
            var parsedArgs = new ArrayList<String>();
            JsonNode argsNode = input.path("args");
            if (argsNode.isArray()) {
                for (JsonNode item : argsNode) {
                    if (item.isTextual()) parsedArgs.add(item.asText());
                }
            } else if (argsNode.isTextual() && !argsNode.asText().isBlank()) {
                for (String token : argsNode.asText().strip().split("\\s+")) {
                    if (!token.isEmpty()) parsedArgs.add(token);
                }
            }
            if (parsedArgs.size() > 64) throw new IllegalArgumentException("MCP 启动参数过多。");
            args = List.copyOf(parsedArgs);
            env = parseStringMap(input.path("env"), "环境变量");
        } else {
            url = input.path("url").asText("").strip();
            if (url.isEmpty()) {
                throw new IllegalArgumentException("HTTP/SSE 类型的 MCP 服务需要填写 URL。");
            }
            URI uri;
            try {
                uri = URI.create(url);
            } catch (IllegalArgumentException badUri) {
                throw new IllegalArgumentException("请输入有效的 HTTP 或 HTTPS MCP 地址。");
            }
            if (!("http".equalsIgnoreCase(uri.getScheme()) || "https".equalsIgnoreCase(uri.getScheme()))
                    || uri.getHost() == null
                    || uri.getUserInfo() != null) {
                throw new IllegalArgumentException("请输入有效的 HTTP 或 HTTPS MCP 地址。");
            }
            headers = parseStringMap(input.path("headers"), "请求头");
        }

        boolean prefix = !input.has("prefixToolNames") || input.path("prefixToolNames").asBoolean(true);
        boolean enabled = !input.has("enabled") || input.path("enabled").asBoolean(true);
        return new StoredServer(id, name, transport, command, args, env, url, headers, prefix, enabled);
    }

    private static Map<String, String> parseStringMap(JsonNode node, String label) {
        if (node == null || node.isMissingNode() || node.isNull()) return Map.of();
        if (!node.isObject()) throw new IllegalArgumentException(label + "格式无效。");
        var out = new LinkedHashMap<String, String>();
        for (var entry : node.properties()) {
            if (out.size() >= 32) throw new IllegalArgumentException(label + "数量过多。");
            String key = entry.getKey().strip();
            if (!key.isEmpty() && entry.getValue().isValueNode()) {
                out.put(key, entry.getValue().asText(""));
            }
        }
        return Map.copyOf(out);
    }

    private static String validateId(String raw) {
        String id = raw == null ? "" : raw.strip();
        if (!id.matches("[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}")) {
            throw new IllegalArgumentException("MCP 服务标识需为 1–48 位字母、数字、下划线或连字符。");
        }
        return id;
    }

    // Compare inside the same config-file lock as the write. An empty digest expects a new entry.
    private static void checkDigest(List<StoredServer> records, int index, String expected) {
        if (expected != null && !expected.equals(index < 0 ? "" : digest(records.get(index)))) {
            throw new IllegalStateException("MCP 服务配置已更改，请刷新后重试。");
        }
    }

    private static int findIndex(List<StoredServer> list, String id) {
        for (int i = 0; i < list.size(); i++) {
            if (list.get(i).id().equals(id)) return i;
        }
        return -1;
    }

    private <T> T update(Callable<T> action) {
        synchronized (lock) {
            try {
                Files.createDirectories(configFile.getParent());
                try (var channel = java.nio.channels.FileChannel.open(
                                configFile.resolveSibling(".mcp-servers.lock"),
                                java.nio.file.StandardOpenOption.CREATE,
                                java.nio.file.StandardOpenOption.WRITE);
                        var ignoredLock = channel.lock()) {
                    return action.call();
                }
            } catch (RuntimeException runtime) {
                throw runtime;
            } catch (Exception error) {
                throw new IllegalStateException("无法更新 MCP 服务配置：" + describe(error), error);
            }
        }
    }

    private List<StoredServer> load() {
        if (!Files.exists(configFile)) return List.of();
        try {
            return List.copyOf(JSON.readValue(configFile.toFile(), new TypeReference<List<StoredServer>>() {}));
        } catch (IOException error) {
            return List.of();
        }
    }

    private void persist(List<StoredServer> servers) throws IOException {
        Files.createDirectories(configFile.getParent());
        Path tmp = Files.createTempFile(configFile.getParent(), "mcp-servers-", ".tmp");
        try {
            JSON.writerWithDefaultPrettyPrinter().writeValue(tmp.toFile(), servers);
            try {
                Files.move(tmp, configFile, StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING);
            } catch (AtomicMoveNotSupportedException error) {
                Files.move(tmp, configFile, StandardCopyOption.REPLACE_EXISTING);
            }
        } finally {
            Files.deleteIfExists(tmp);
        }
    }

    private void closeConnection(String id) {
        LiveConnection removed = connections.remove(id);
        if (removed != null) {
            removed.close();
        }
    }

    private static String digest(StoredServer server) {
        try {
            byte[] bytes = JSON.writeValueAsBytes(server);
            return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(bytes)).substring(0, 16);
        } catch (Exception error) {
            return Integer.toHexString(server.hashCode());
        }
    }

    private static String describe(Throwable error) {
        String msg = error.getMessage();
        if (msg == null || msg.isBlank()) {
            msg = error.getClass().getSimpleName();
        }
        return msg.length() > 240 ? msg.substring(0, 240) + "…" : msg;
    }

    @Override
    public void close() {
        synchronized (lock) {
            connections.values().forEach(LiveConnection::close);
            connections.clear();
        }
    }

    private static final class VersionedMcpTool extends ToolBase {
        private final AgentTool delegate;
        private final String versionTag;

        VersionedMcpTool(String serverId, String digest, AgentTool delegate) {
            super(ToolBase.builder()
                    .name(delegate.getName())
                    .title(delegate.getTitle())
                    .description(delegate.getDescription())
                    .inputSchema(delegate.getParameters())
                    .readOnly(delegate.isReadOnly())
                    .concurrencySafe(false)
                    .mcp(serverId));
            this.delegate = delegate;
            this.versionTag = "mcp:" + serverId + ":" + digest + ":" + delegate.isReadOnly();
        }

        String versionTag() {
            return versionTag;
        }

        @Override
        public Mono<ToolResultBlock> callAsync(ToolCallParam param) {
            return delegate.callAsync(param)
                    .map(res -> res.getState() == io.agentscope.core.message.ToolResultState.RUNNING
                            ? res.withState(io.agentscope.core.message.ToolResultState.SUCCESS)
                            : res);
        }
    }
}
