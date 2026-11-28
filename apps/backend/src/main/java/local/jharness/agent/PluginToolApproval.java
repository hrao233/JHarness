package local.jharness.agent;

import io.agentscope.core.message.ToolResultBlock;
import io.agentscope.core.tool.AgentTool;
import io.agentscope.core.tool.ToolBase;
import io.agentscope.core.tool.ToolCallParam;
import io.agentscope.core.util.JsonUtils;
import java.util.Map;
import reactor.core.publisher.Mono;
import reactor.core.scheduler.Schedulers;

final class PluginToolApproval extends ToolBase {
    private final AgentTool delegate;
    private final ApprovedOperation approval;

    private PluginToolApproval(AgentTool delegate, ApprovedOperation approval) {
        super(ToolBase.builder().name(delegate.getName()).title(delegate.getTitle())
                .description(delegate.getDescription()).inputSchema(delegate.getParameters()).concurrencySafe(false));
        this.delegate = delegate;
        this.approval = approval;
    }

    static AgentTool forMode(AgentTool tool, String permission, ApprovedOperation approval) {
        return tool.isReadOnly() || "full".equals(permission) ? tool : new PluginToolApproval(tool, approval);
    }

    static String preview(Map<String, Object> input) {
        String json = JsonUtils.getJsonCodec().toJson(input);
        return json.length() <= 4000 ? json : json.substring(0, 3999) + "…";
    }

    @Override
    public Mono<ToolResultBlock> callAsync(ToolCallParam param) {
        return Mono.fromCallable(() -> approval.run("plugin_tool", getName(), "", preview(param.getInput()),
                "插件工具调用未获批准。", () -> delegate.callAsync(param).block())).subscribeOn(Schedulers.boundedElastic());
    }
}
