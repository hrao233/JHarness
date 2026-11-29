package local.jharness.agent;

import io.agentscope.core.message.ToolResultBlock;
import java.util.List;
import java.util.function.Supplier;

@FunctionalInterface
interface ApprovedOperation {
    ToolResultBlock run(
            String operation,
            String path,
            String before,
            String after,
            String deniedMessage,
            Supplier<ToolResultBlock> action);

    default ToolResultBlock runBatch(
            String operation,
            String displayPath,
            String before,
            String after,
            String deniedMessage,
            List<ProjectCheckpointStore.Target> targets,
            Supplier<ToolResultBlock> action) {
        return run(operation, displayPath, before, after, deniedMessage, action);
    }
}
