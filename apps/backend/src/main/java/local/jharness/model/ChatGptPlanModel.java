package local.jharness.model;

import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import io.agentscope.core.message.Base64Source;
import io.agentscope.core.message.ContentBlock;
import io.agentscope.core.message.DataBlock;
import io.agentscope.core.message.HintBlock;
import io.agentscope.core.message.ImageBlock;
import io.agentscope.core.message.Msg;
import io.agentscope.core.message.Source;
import io.agentscope.core.message.TextBlock;
import io.agentscope.core.message.ToolResultBlock;
import io.agentscope.core.message.ToolUseBlock;
import io.agentscope.core.message.URLSource;
import io.agentscope.core.model.ChatResponse;
import io.agentscope.core.model.ChatUsage;
import io.agentscope.core.model.GenerateOptions;
import io.agentscope.core.model.Model;
import io.agentscope.core.model.ToolChoice;
import io.agentscope.core.model.ToolSchema;
import java.net.InetSocketAddress;
import java.net.ProxySelector;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.UUID;
import java.util.function.Supplier;
import reactor.core.publisher.Flux;
import reactor.core.publisher.Mono;
import reactor.core.scheduler.Schedulers;

/** Stateless Responses transport for a user-authorized ChatGPT plan. */
public final class ChatGptPlanModel implements Model {
    public static final String PROVIDER = "chatgpt-plan";
    private static final URI ENDPOINT = URI.create("https://api.openai.com/v1/responses");
    private static final String TOOL_NAMESPACE = "jharness";
    private static final String REASONING_ITEMS = "jharness.responses.reasoning";
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final Connection DIRECT = new Connection("", httpClient(null));
    private static final Object PROXY_LOCK = new Object();
    private static volatile Connection proxyConnection = DIRECT;
    private final String model;
    private final String reasoningScope;
    private final String reasoningEffort;
    private final int contextWindow;
    private final Supplier<Mono<ChatGptCredentials.Access>> credentials;
    private final URI endpoint;

    public ChatGptPlanModel(String model, String accountId, int contextWindow, String reasoningEffort,
            Supplier<Mono<ChatGptCredentials.Access>> credentials) {
        this(model, accountId, contextWindow, reasoningEffort, credentials, ENDPOINT);
    }

    ChatGptPlanModel(String model, String accountId, int contextWindow, String reasoningEffort,
            Supplier<Mono<ChatGptCredentials.Access>> credentials, URI endpoint) {
        if (!List.of("default", "none", "minimal", "low", "medium", "high", "xhigh", "max").contains(reasoningEffort))
            throw new IllegalArgumentException("无效的 ChatGPT 套餐推理强度。");
        this.model = model;
        this.reasoningScope = accountId + "/" + model;
        this.reasoningEffort = reasoningEffort;
        this.contextWindow = Math.max(0, contextWindow);
        this.credentials = credentials;
        this.endpoint = endpoint;
    }

    private record Connection(String proxy, HttpClient client) {}

    private static HttpClient httpClient(InetSocketAddress proxy) {
        return HttpClient.newBuilder().proxy(ProxySelector.of(proxy))
                .followRedirects(HttpClient.Redirect.NEVER).connectTimeout(Duration.ofSeconds(12)).build();
    }

    static HttpClient clientFor(String proxy) {
        if (proxy.isEmpty()) return DIRECT.client();
        var current = proxyConnection;
        if (current.proxy().equals(proxy)) return current.client();
        synchronized (PROXY_LOCK) {
            current = proxyConnection;
            if (current.proxy().equals(proxy)) return current.client();
            var address = URI.create("http://" + proxy);
            var client = httpClient(InetSocketAddress.createUnresolved(address.getHost(), address.getPort()));
            proxyConnection = new Connection(proxy, client);
            return client;
        }
    }

    @Override
    public String getModelName() {
        return model;
    }

    @Override
    public int getContextWindowSize() {
        return contextWindow;
    }

    @Override
    public Flux<ChatResponse> stream(List<Msg> messages, List<ToolSchema> tools, GenerateOptions options) {
        return Flux.defer(() -> {
            List<ToolSchema> available = tools == null || (options != null && options.getToolChoice() instanceof ToolChoice.None)
                    ? List.of() : tools;
            Map<String, String> toolNames = new HashMap<>();
            available.forEach(tool -> toolNames.put(wireName(tool.getName()), tool.getName()));
            var requestBody = requestBody(messages, available);
            return credentials.get().flatMapMany(access -> {
                var request = HttpRequest.newBuilder(endpoint).timeout(Duration.ofSeconds(60))
                        .header("Authorization", "Bearer " + access.token()).header("Content-Type", "application/json")
                        .header("Accept", "text/event-stream").header("User-Agent", "JHarness")
                        .POST(HttpRequest.BodyPublishers.ofString(requestBody.toString())).build();
                return Mono.fromFuture(() -> clientFor(access.proxy()).sendAsync(request, HttpResponse.BodyHandlers.ofLines()))
                        .publishOn(Schedulers.boundedElastic())
                        .flatMapMany(response -> {
                            var chunks = Flux.using(response::body, Flux::fromStream, java.util.stream.Stream::close);
                            if (response.statusCode() != 200) {
                                return chunks.take(16).collectList().flatMapMany(lines -> Flux.error(
                                        httpError(response.statusCode(), String.join("\n", lines))));
                            }
                            // ChatGPT plan responses can omit the media type. Validate the SSE frames and
                            // the completed event before considering the request successful.
                            return decode(chunks, toolNames);
                        })
                        .timeout(Duration.ofSeconds(120))
                        .onErrorMap(error -> !(error instanceof IllegalStateException),
                                error -> new IllegalStateException("ChatGPT 连接中断或超时。请检查网络后重试。"));
            });
        });
    }

    ObjectNode requestBody(List<Msg> messages, List<ToolSchema> tools) {
        ObjectNode request = JSON.createObjectNode().put("model", model).put("stream", true).put("store", false);
        if (!"default".equals(reasoningEffort)) request.putObject("reasoning").put("effort", reasoningEffort);
        request.putArray("include").add("reasoning.encrypted_content");
        ArrayNode input = request.putArray("input");
        var returnedToolIds = new HashSet<String>();
        var requestedToolIds = new HashSet<String>();
        for (Msg message : messages) {
            boolean ownCall = reasoningScope.equals(reasoning(message).path("scope").asText());
            for (ContentBlock block : message.getContent()) {
                if (block instanceof ToolResultBlock result) returnedToolIds.add(result.getId());
                if (ownCall && block instanceof ToolUseBlock tool) requestedToolIds.add(tool.getId());
            }
        }
        for (Msg message : messages) {
            JsonNode saved = reasoning(message);
            if (reasoningScope.equals(saved.path("scope").asText()) && saved.path("items").isArray()) {
                saved.path("items").forEach(input::add);
            }
            String role = switch (message.getRole()) {
                case SYSTEM -> "developer";
                case ASSISTANT -> "assistant";
                case USER, TOOL -> "user";
            };
            ArrayNode content = JSON.createArrayNode();
            for (ContentBlock block : message.getContent()) {
                if (block instanceof ToolUseBlock tool && requestedToolIds.contains(tool.getId())
                        && returnedToolIds.contains(tool.getId())) {
                    appendMessage(input, role, content);
                    content = JSON.createArrayNode();
                    input.addObject().put("type", "function_call").put("name", wireName(tool.getName()))
                            .put("namespace", TOOL_NAMESPACE).put("call_id", tool.getId())
                            .put("arguments", JSON.valueToTree(tool.getInput()).toString());
                } else if (block instanceof ToolUseBlock tool) {
                    appendMessage(input, role, content);
                    content = JSON.createArrayNode();
                    input.addObject().put("type", "message").put("role", "assistant").put("content",
                            "[历史工具调用: " + tool.getName() + "] " + JSON.valueToTree(tool.getInput()));
                } else if (block instanceof ToolResultBlock result && requestedToolIds.contains(result.getId())) {
                    appendMessage(input, role, content);
                    content = JSON.createArrayNode();
                    var output = JSON.createArrayNode();
                    result.getOutput().forEach(part -> addContent(output, "user", part));
                    ObjectNode item = input.addObject().put("type", "function_call_output").put("call_id", result.getId());
                    if (output.isEmpty()) item.put("output", "");
                    else item.set("output", output);
                } else if (block instanceof ToolResultBlock result) {
                    addText(content, role, "[历史工具结果: " + result.getName() + "]");
                    for (ContentBlock part : result.getOutput()) addContent(content, role, part);
                } else {
                    addContent(content, role, block);
                }
            }
            appendMessage(input, role, content);
        }
        if (!tools.isEmpty()) {
            ArrayNode functions = request.putArray("tools").addObject().put("type", "namespace")
                    .put("name", TOOL_NAMESPACE).put("description", "Local tools executed by JHarness")
                    .putArray("tools");
            for (ToolSchema tool : tools) {
                var function = functions.addObject().put("type", "function").put("name", wireName(tool.getName()))
                        .put("description", Objects.toString(tool.getDescription(), "")).put("strict", false);
                function.set("parameters", JSON.valueToTree(tool.getParameters()));
            }
        }
        return request;
    }

    private static JsonNode reasoning(Msg message) {
        return JSON.valueToTree(message.getMetadata().get(REASONING_ITEMS));
    }

    private static void appendMessage(ArrayNode input, String role, ArrayNode content) {
        if (!content.isEmpty()) input.addObject().put("type", "message").put("role", role).set("content", content);
    }

    private static void addContent(ArrayNode output, String role, ContentBlock block) {
        if (block instanceof TextBlock text) {
            addText(output, role, text.getText());
        } else if (block instanceof HintBlock hint) {
            addText(output, role, hint.getHint());
        } else if (block instanceof ImageBlock image && !role.equals("assistant")) {
            addImage(output, image.getSource());
        } else if (block instanceof DataBlock data) {
            if (!role.equals("assistant") && data.getSource() instanceof Base64Source source
                    && source.getMediaType() != null && source.getMediaType().startsWith("image/")) {
                addImage(output, source);
            } else {
                addText(output, role, "[附件: " + Objects.toString(data.getName(), "数据") + "]");
            }
        } else if (block instanceof io.agentscope.core.message.AudioBlock
                || block instanceof io.agentscope.core.message.VideoBlock
                || block instanceof io.agentscope.core.message.DocumentBlock) {
            throw new IllegalArgumentException("此 ChatGPT 套餐接入支持文本和图像。请将该附件转换为文本。");
        }
    }

    private static void addText(ArrayNode output, String role, String text) {
        if (text != null && !text.isEmpty()) {
            output.addObject().put("type", role.equals("assistant") ? "output_text" : "input_text").put("text", text);
        }
    }

    private static void addImage(ArrayNode output, Source image) {
        String url;
        if (image instanceof URLSource source) url = source.getUrl();
        else if (image instanceof Base64Source source)
            url = "data:" + source.getMediaType() + ";base64," + source.getData();
        else throw new IllegalArgumentException("ChatGPT 套餐不支持此图像来源。");
        output.addObject().put("type", "input_image").put("image_url", url).put("detail", "auto");
    }

    private static String wireName(String name) {
        if (name.matches("[A-Za-z0-9_-]{1,64}") && !name.startsWith("jh_encoded_")) return name;
        return "jh_encoded_" + UUID.nameUUIDFromBytes(name.getBytes(StandardCharsets.UTF_8)).toString().replace("-", "");
    }

    Flux<ChatResponse> decode(Flux<String> lines, Map<String, String> toolNames) {
        return Flux.defer(() -> {
            String id = UUID.randomUUID().toString();
            var event = new StringBuilder();
            boolean[] completed = {false};
            boolean[] streamedText = {false};
            return lines.<JsonNode>handle((line, sink) -> {
                if (line.startsWith("data:")) {
                    if (!event.isEmpty()) event.append('\n');
                    event.append(line.substring(5).stripLeading());
                } else if (line.isEmpty() && !event.isEmpty()) {
                    try {
                        if (!event.toString().equals("[DONE]")) sink.next(JSON.readTree(event.toString()));
                    } catch (Exception error) {
                        sink.error(new IllegalStateException("ChatGPT 返回了无效的流式事件。"));
                    } finally {
                        event.setLength(0);
                    }
                }
            }).<ChatResponse>handle((data, sink) -> {
                switch (data.path("type").asText()) {
                    case "response.output_text.delta", "response.refusal.delta" -> {
                        String text = data.path("delta").asText();
                        if (!text.isEmpty()) {
                            streamedText[0] = true;
                            sink.next(ChatResponse.builder().id(id).content(List.of(TextBlock.builder().text(text).build())).build());
                        }
                    }
                    case "response.completed" -> {
                        var response = data.path("response");
                        if (!response.path("status").asText().equals("completed"))
                            throw new IllegalStateException("ChatGPT 未完成响应。");
                        var result = finished(response, id, streamedText[0], toolNames);
                        completed[0] = true;
                        sink.next(result);
                    }
                    case "response.failed", "error" -> {
                        String code = data.path("response").path("error").path("code")
                                .asText(data.path("code").asText(data.path("error").path("code").asText()));
                        sink.error(requestError(0, code));
                    }
                    case "response.incomplete" -> sink.error(new IllegalStateException(
                            "ChatGPT 未能完成本次响应，可能达到输出上限或触发内容限制。"));
                    default -> { }
                }
            }).takeUntil(ignored -> completed[0]).concatWith(Mono.defer(() -> completed[0] ? Mono.empty()
                    : Mono.error(new IllegalStateException("ChatGPT 响应中断，未收到完成事件。"))));
        });
    }

    private ChatResponse finished(JsonNode response, String id, boolean streamedText, Map<String, String> toolNames) {
        List<ContentBlock> content = new ArrayList<>();
        List<JsonNode> reasoning = new ArrayList<>();
        var output = response.path("output");
        if (!output.isArray()) throw new IllegalStateException("ChatGPT 完成事件缺少结果。");
        boolean functionCall = false;
        for (JsonNode item : output) {
            switch (item.path("type").asText()) {
                case "message" -> {
                    if (!streamedText) item.path("content").forEach(part -> {
                        String value = part.path("text").asText(part.path("refusal").asText());
                        if (!value.isEmpty()) content.add(TextBlock.builder().text(value).build());
                    });
                }
                case "reasoning" -> {
                    if (item.path("encrypted_content").isTextual()) {
                        var saved = JSON.createObjectNode().put("type", "reasoning").put("id", item.path("id").asText())
                                .put("encrypted_content", item.path("encrypted_content").asText());
                        saved.set("summary", item.path("summary").isArray() ? item.path("summary") : JSON.createArrayNode());
                        reasoning.add(saved);
                    }
                }
                case "function_call" -> {
                    String name = toolNames.get(item.path("name").asText());
                    String callId = item.path("call_id").asText();
                    if (name == null || callId.isBlank()
                            || !TOOL_NAMESPACE.equals(item.path("namespace").asText(TOOL_NAMESPACE))) {
                        throw new IllegalStateException("ChatGPT 返回了未声明的工具调用。");
                    }
                    try {
                        Map<String, Object> input = JSON.readValue(item.path("arguments").asText(), new TypeReference<>() {});
                        if (input == null) throw new IllegalArgumentException();
                        content.add(ToolUseBlock.builder().id(callId).name(name).input(input).build());
                        functionCall = true;
                    } catch (Exception error) {
                        throw new IllegalStateException("ChatGPT 返回了无效的工具参数。");
                    }
                }
                default -> { }
            }
        }
        var usage = response.path("usage");
        return ChatResponse.builder().id(id).content(content)
                .usage(ChatUsage.builder().inputTokens(usage.path("input_tokens").asInt())
                        .outputTokens(usage.path("output_tokens").asInt())
                        .cachedTokens(usage.path("input_tokens_details").path("cached_tokens").asInt())
                        .reasoningTokens(usage.path("output_tokens_details").path("reasoning_tokens").asInt()).build())
                .finishReason(functionCall ? "tool_calls" : "stop")
                .metadata(Map.of(REASONING_ITEMS, Map.of("scope", reasoningScope, "items", reasoning))).build();
    }

    private static IllegalStateException httpError(int status, String body) {
        try {
            var error = JSON.readTree(body).path("error");
            if (status == 400 && "reasoning.effort".equals(error.path("param").asText()))
                return new IllegalStateException("当前 ChatGPT 模型或套餐不接受所选推理强度。请选择默认或其他档位后重试。");
            return requestError(status, error.path("code").asText());
        } catch (Exception ignored) { return requestError(status, ""); }
    }

    private static IllegalStateException requestError(int status, String code) {
        String message = switch (code) {
            case "subscription_sharing_usage_limit_exceeded", "rate_limit_exceeded" ->
                "ChatGPT 用量受限。请在 ChatGPT 设置中查看使用额度。";
            case "subscription_sharing_invalid_user", "invalid_token" ->
                "ChatGPT 登录已失效。请在模型设置重新授权。";
            case "chatpass_v2_scope_not_authorized", "chatpass_v2_invalid_authorization_context" ->
                "当前账号未授权使用 ChatGPT 套餐。请检查 ChatGPT 设置。";
            case "subscription_sharing_unsupported_capability" -> "当前 ChatGPT 模型或套餐不支持此请求能力。";
            case "subscription_sharing_user_unavailable" -> "ChatGPT 账号暂时不可用。请稍后重试。";
            default -> switch (status) {
                case 401 -> "ChatGPT 登录已失效。请在模型设置重新授权。";
                case 403, 404 -> "此 ChatGPT 账号当前无法使用所选模型。请重新加载模型目录。";
                case 429 -> "ChatGPT 请求受限。请查看额度后稍后重试。";
                default -> status >= 500 ? "ChatGPT 服务暂时不可用。请稍后重试。" : "ChatGPT 未能完成推理请求。";
            };
        };
        return new IllegalStateException(message);
    }
}
