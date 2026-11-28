package local.jharness.agent;

import io.agentscope.core.agent.RuntimeContext;
import io.agentscope.harness.agent.filesystem.local.LocalFilesystem;
import io.agentscope.harness.agent.filesystem.model.FileDownloadResponse;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.util.List;

/** The artifact transport reads one project file at a time. */
final class ArtifactFilesystem extends LocalFilesystem {
    private final Path project;

    ArtifactFilesystem(Path project) {
        super(project, true, 10);
        this.project = project;
    }

    @Override
    public List<FileDownloadResponse> downloadFiles(RuntimeContext context, List<String> paths) {
        return paths.stream().map(this::download).toList();
    }

    private FileDownloadResponse download(String path) {
        int limit = TaskReportStore.MAX_ARTIFACT_BYTES;
        try {
            Path file = ProjectTools.resolveVisiblePath(project, path);
            if (!Files.isRegularFile(file, LinkOption.NOFOLLOW_LINKS))
                return FileDownloadResponse.fail(path, "只能交付项目内的普通文件。");
            if (Files.size(file) <= limit) {
                try (var input = Files.newInputStream(file, LinkOption.NOFOLLOW_LINKS)) {
                    byte[] bytes = input.readNBytes(limit + 1);
                    if (bytes.length <= limit) return FileDownloadResponse.success(path, bytes);
                }
            }
            return FileDownloadResponse.fail(path, "交付文件超过 32 MiB 上限。");
        } catch (IOException | IllegalArgumentException | SecurityException error) {
            return FileDownloadResponse.fail(path, "无法访问此项目文件。");
        }
    }
}
