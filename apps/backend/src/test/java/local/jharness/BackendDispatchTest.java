package local.jharness;

import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.spy;

import com.fasterxml.jackson.databind.JsonNode;
import java.io.OutputStream;
import java.io.PipedInputStream;
import java.io.PipedOutputStream;
import java.io.PrintStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

class BackendDispatchTest {
    @TempDir Path temporary;

    @Test
    void controlRequestsBypassFourBlockedOrdinaryRequests() throws Exception {
        var occupied = new CountDownLatch(4);
        var release = new CountDownLatch(1);
        var controls = new CountDownLatch(3);
        var stopped = new CountDownLatch(1);
        var backend = spy(new Backend(new PrintStream(OutputStream.nullOutputStream()), temporary));
        // Exercise the real stdio dispatcher while holding all ordinary request handlers.
        doAnswer(call -> {
            JsonNode request = call.getArgument(0);
            switch (request.path("method").asText()) {
                case "testModel" -> {
                    occupied.countDown();
                    release.await(10, TimeUnit.SECONDS);
                }
                case "approve", "steer", "changePermission" -> controls.countDown();
                case "stop" -> stopped.countDown();
                default -> throw new AssertionError("Unexpected request");
            }
            return null;
        }).when(backend).handle(any(JsonNode.class));
        var executor = Executors.newSingleThreadExecutor();
        try (var input = new PipedInputStream(); var sender = new PipedOutputStream(input)) {
            var running = executor.submit(() -> { backend.run(input); return null; });
            try {
                for (int i = 0; i < 4; i++) send(sender, "testModel");
                assertTrue(occupied.await(3, TimeUnit.SECONDS), "All four workers must be occupied");
                for (String method : new String[] {"approve", "steer", "changePermission", "stop"})
                    send(sender, method);
                assertTrue(stopped.await(2, TimeUnit.SECONDS), "Stop must retain its dedicated executor");
                assertTrue(controls.await(2, TimeUnit.SECONDS), "Control requests queued behind slow requests");
            } finally {
                release.countDown();
                sender.close();
                running.get(5, TimeUnit.SECONDS);
            }
        } finally {
            executor.shutdownNow();
        }
    }

    private static void send(PipedOutputStream sender, String method) throws Exception {
        sender.write(("{\"method\":\"" + method + "\"}\n").getBytes(StandardCharsets.UTF_8));
        sender.flush();
    }
}
