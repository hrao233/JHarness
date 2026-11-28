package local.jharness.agent;

import static org.junit.jupiter.api.Assertions.*;

import io.agentscope.harness.agent.filesystem.model.FileDownloadResponse;
import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.channels.FileChannel;
import java.nio.file.StandardOpenOption;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

class ArtifactFilesystemTest {
    @TempDir Path temp;

    private FileDownloadResponse download(Path project, String name) {
        return new ArtifactFilesystem(project).downloadFiles(null, List.of(name)).get(0);
    }

    @Test
    void onlyExportsVisibleProjectFiles() throws Exception {
        Path project = Files.createDirectory(temp.resolve("project"));
        Path report = Files.write(project.resolve("report.bin"), new byte[] {0, 1, 2});
        assertArrayEquals(new byte[] {0, 1, 2}, download(project, "./report.bin").content());
        for (String name : List.of(".env", "secret.pem", "id.key", ".git/config", "cert.PFX", "cert.p12",
                "node_modules/lib/file", "target/file", "build/file", "dist/file")) {
            Path file = project.resolve(name);
            Files.createDirectories(file.getParent());
            Files.writeString(file, "fixture");
            assertFalse(download(project, name).isSuccess(), name);
        }
        Files.writeString(temp.resolve("outside.txt"), "fixture");
        for (String name : List.of("../outside.txt", report.toString(), "C:report.bin", "report.bin:stream",
                "report.bin.", "report.bin ", ".")) {
            assertFalse(download(project, name).isSuccess(), name);
        }
    }

    @Test
    void rejectsLinkedComponentsOnTheHostFilesystem() throws Exception {
        Path project = Files.createDirectory(temp.resolve("project"));
        Path other = Files.createDirectory(temp.resolve("other"));
        Path file = Files.writeString(other.resolve("fixture.txt"), "fixture");
        Path linked = project.resolve("linked");
        try {
            Files.createSymbolicLink(linked, file);
        } catch (IOException | UnsupportedOperationException unavailable) {
            if (!System.getProperty("os.name").startsWith("Windows")) throw unavailable;
        }
        if (Files.isSymbolicLink(linked)) assertFalse(download(project, "linked").isSuccess());

        Path dir = project.resolve("folder");
        if (System.getProperty("os.name").startsWith("Windows")) {
            var cmd = new ProcessBuilder("powershell.exe", "-NoProfile", "-NonInteractive", "-Command",
                    "$ErrorActionPreference='Stop'; New-Item -ItemType Junction -Path $env:LINK_DIR -Target $env:LINK_TARGET");
            cmd.environment().put("LINK_DIR", dir.toString());
            cmd.environment().put("LINK_TARGET", other.toString());
            var process = cmd.redirectErrorStream(true).start();
            String output = new String(process.getInputStream().readAllBytes());
            assertEquals(0, process.waitFor(), output);
        } else {
            Files.createSymbolicLink(dir, other);
        }
        try {
            assertTrue(Files.isSameFile(file, dir.resolve("fixture.txt")));
            assertFalse(download(project, "folder/fixture.txt").isSuccess());
        } finally {
            Files.delete(dir);
        }
    }

    @Test
    void rejectsOversizedSparseFileBeforeAllocatingItsContents() throws Exception {
        try (var file = FileChannel.open(temp.resolve("large.bin"), StandardOpenOption.CREATE_NEW,
                StandardOpenOption.SPARSE, StandardOpenOption.WRITE)) {
            file.position(Integer.MAX_VALUE);
            file.write(ByteBuffer.wrap(new byte[] {0}));
        }
        assertTrue(download(temp, "large.bin").error().contains("32 MiB"));
    }
}
