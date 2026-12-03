package local.jharness.model;

import com.fasterxml.jackson.databind.JsonNode;
import java.time.Duration;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.function.Consumer;
import reactor.core.publisher.Mono;
import reactor.core.publisher.MonoSink;

/** ChatGPT access-token and network route requests on the private desktop/backend pipe. */
public final class ChatGptCredentials {
    public record Access(String token, String proxy) {}

    private final Map<String, MonoSink<Access>> pending = new ConcurrentHashMap<>();
    private final Consumer<Map<String, String>> send;

    public ChatGptCredentials(Consumer<Map<String, String>> send) {
        this.send = send;
    }

    public Mono<Access> access(String accountId) {
        return Mono.<Access>create(sink -> {
            String id = UUID.randomUUID().toString();
            pending.put(id, sink);
            sink.onDispose(() -> pending.remove(id, sink));
            send.accept(Map.of("hostRequest", "chatGptAccess", "id", id, "accountId", accountId));
        }).timeout(Duration.ofSeconds(16), Mono.error(
                new IllegalStateException("读取 ChatGPT 账号超时。请检查桌面应用的登录状态。")));
    }

    public void receive(JsonNode params) {
        var request = pending.remove(params.path("id").asText());
        if (request == null) return;
        if (params.path("access").isTextual() && !params.path("access").asText().isBlank()) {
            request.success(new Access(params.path("access").asText(), params.path("proxy").asText("")));
        } else {
            request.error(new IllegalStateException(params.path("error").asText("无法读取 ChatGPT 账号。")));
        }
    }
}
