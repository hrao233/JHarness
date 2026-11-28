package local.jharness.agent;

import static org.junit.jupiter.api.Assertions.*;

import com.sun.net.httpserver.HttpServer;
import io.agentscope.core.message.TextBlock;
import io.agentscope.core.message.ToolResultBlock;
import io.agentscope.core.message.ToolResultState;
import java.io.ByteArrayInputStream;
import java.io.FilterInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.Inet6Address;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.jupiter.api.Test;

class SafeWebFetchTest {
    private static final SafeWebFetch.Sender NEVER_SEND = uri -> fail("Unexpected HTTP request");
    private static final ApprovedOperation NEVER_ASK = (op, path, before, after, denied, action) -> fail("Unexpected approval");
    private static final ApprovedOperation ALLOW = (op, path, before, after, denied, action) -> action.get();

    private static String text(ToolResultBlock result) {
        return ((TextBlock) result.getOutput().get(0)).getText();
    }

    @Test
    void rejectsPrivateLiteralsAndLocalhostNamesBeforeApproval() {
        var tool = new ApprovedWeb(NEVER_ASK, new SafeWebFetch(InetAddress::getAllByName, NEVER_SEND));
        for (String host : List.of("127.0.0.1", "[::1]", "localhost", "sub.localhost.", "169.254.169.254",
                "192.168.1.10", "10.0.0.1", "100.64.0.1", "[fd00::1]", "172.16.1.1", "[fe80::1]", "0.0.0.0",
                "[::]", "224.0.0.1", "[fec0::1]", "[::ffff:127.0.0.1]")) {
            var result = tool.fetch("http://" + host + ":12345/");
            assertEquals(ToolResultState.ERROR, result.getState(), host);
            assertTrue(text(result).contains("非公网地址"), host);
        }
        for (String url : List.of("file:///fixture", "https://user@example.test/", "bad")) {
            assertEquals(ToolResultState.ERROR, tool.fetch(url).getState(), url);
        }
    }

    @Test
    void rejectsMixedDnsAnswersAndChangesBetweenApprovalAndExecution() throws Exception {
        InetAddress external = InetAddress.getByAddress(new byte[] {93, 1, 2, 3});
        byte[] mapped = new byte[16];
        mapped[10] = mapped[11] = -1;
        mapped[12] = 127;
        mapped[15] = 1;
        for (InetAddress privateIp : List.of(InetAddress.getByName("127.0.0.1"), InetAddress.getByName("192.168.1.1"),
                InetAddress.getByName("169.254.169.254"), Inet6Address.getByAddress(null, mapped, -1))) {
            var guard = new SafeWebFetch(host -> new InetAddress[] {external, privateIp}, NEVER_SEND);
            assertEquals(ToolResultState.ERROR, new ApprovedWeb(NEVER_ASK, guard).fetch("http://fixture.test").getState());
        }
        var lookups = new AtomicInteger();
        var guard = new SafeWebFetch(host -> new InetAddress[] {
                lookups.incrementAndGet() == 1 ? external : InetAddress.getLoopbackAddress()}, NEVER_SEND);
        assertEquals(ToolResultState.ERROR, new ApprovedWeb(ALLOW, guard).fetch("http://fixture.test/").getState());
        assertEquals(2, lookups.get());
    }

    @Test
    void validatesRedirectsAndClosesLargeResponseAtTheByteBudget() throws Exception {
        var server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        var release = new CountDownLatch(1);
        var requests = new AtomicInteger();
        var bytesRead = new AtomicInteger();
        var closed = new AtomicBoolean();
        server.createContext("/redirect", exchange -> {
            exchange.getResponseHeaders().set("Location", "http://127.0.0.1/private");
            exchange.sendResponseHeaders(302, -1);
            exchange.close();
        });
        server.createContext("/large", exchange -> {
            exchange.sendResponseHeaders(200, 4 * 1024 * 1024);
            try (var output = exchange.getResponseBody()) {
                byte[] chunk = "a".repeat(8192).getBytes(StandardCharsets.UTF_8);
                for (int sent = 0; sent < SafeWebFetch.BYTE_LIMIT; sent += chunk.length) output.write(chunk);
                output.flush();
                // No EOF or byte beyond the budget until the caller has returned its preview.
                if (release.await(8, TimeUnit.SECONDS))
                    for (int sent = SafeWebFetch.BYTE_LIMIT; sent < 4 * 1024 * 1024; sent += chunk.length) output.write(chunk);
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
            } finally {
                exchange.close();
            }
        });
        server.start();
        try {
            var client = HttpClient.newBuilder().followRedirects(HttpClient.Redirect.NEVER).build();
            var guard = new SafeWebFetch(host -> host.equals("fixture.test")
                    ? new InetAddress[] {InetAddress.getByAddress(new byte[] {93, 1, 2, 3})} : InetAddress.getAllByName(host),
                    uri -> {
                        assertEquals("fixture.test", uri.getHost());
                        requests.incrementAndGet();
                        var local = URI.create("http://127.0.0.1:" + server.getAddress().getPort() + uri.getPath());
                        return client.send(HttpRequest.newBuilder(local).build(), info ->
                                HttpResponse.BodySubscribers.mapping(HttpResponse.BodySubscribers.ofInputStream(), body ->
                                        new FilterInputStream(body) {
                                            @Override public int read(byte[] b, int off, int len) throws IOException {
                                                int n = super.read(b, off, len);
                                                if (n > 0) bytesRead.addAndGet(n);
                                                return n;
                                            }
                                            @Override public void close() throws IOException {
                                                closed.set(true);
                                                super.close();
                                            }
                                        }));
                    });
            var tool = new ApprovedWeb(ALLOW, guard);
            var redirect = tool.fetch("http://fixture.test/redirect");
            assertEquals(ToolResultState.ERROR, redirect.getState());
            assertTrue(text(redirect).contains("非公网地址"));
            assertEquals(1, requests.get());
            assertTrue(closed.getAndSet(false));
            var result = tool.fetch("http://fixture.test/large");
            assertEquals(ToolResultState.SUCCESS, result.getState());
            assertEquals("status=200\n\n" + "a".repeat(12000) + "\n...[truncated]", text(result));
            assertEquals(SafeWebFetch.BYTE_LIMIT, bytesRead.get());
            assertTrue(closed.get());
        } finally {
            release.countDown();
            server.stop(0);
        }
    }

    @Test
    void decodesDeclaredCharsetFallsBackToUtf8AndRejectsBinary() throws Exception {
        assertEquals("café", SafeWebFetch.preview(new ByteArrayInputStream("café".getBytes(StandardCharsets.ISO_8859_1)),
                "text/plain; charset=\"ISO-8859-1\""));
        assertEquals("测试", SafeWebFetch.preview(new ByteArrayInputStream("测试".getBytes(StandardCharsets.UTF_8)),
                "text/plain; charset=?"));
        assertThrows(IOException.class, () -> SafeWebFetch.preview(new ByteArrayInputStream(new byte[] {0}), ""));
    }
}
