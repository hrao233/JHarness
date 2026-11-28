package local.jharness.agent;

import io.agentscope.core.message.ToolResultBlock;
import java.io.IOException;
import java.io.InputStream;
import java.net.InetAddress;
import java.net.ProxySelector;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.Charset;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.Locale;
import java.util.Set;
import java.util.regex.Pattern;

final class SafeWebFetch {
    static final int BYTE_LIMIT = 256 * 1024;
    private static final int CHAR_LIMIT = 12_000;
    private static final Set<Integer> REDIRECTS = Set.of(301, 302, 303, 307, 308);
    private static final Pattern CHARSET = Pattern.compile("(?i);\\s*charset\\s*=\\s*\"?([^;\\s\"]+)");
    private static final HttpClient CLIENT = HttpClient.newBuilder().followRedirects(HttpClient.Redirect.NEVER)
            .proxy(ProxySelector.of(null)).connectTimeout(Duration.ofSeconds(15)).build();
    static final SafeWebFetch DEFAULT = new SafeWebFetch(InetAddress::getAllByName, SafeWebFetch::send);

    interface Resolver {
        InetAddress[] resolve(String host) throws IOException;
    }

    interface Sender {
        HttpResponse<InputStream> send(URI uri) throws IOException, InterruptedException;
    }

    private final Resolver resolver;
    private final Sender sender;

    SafeWebFetch(Resolver resolver, Sender sender) {
        this.resolver = resolver;
        this.sender = sender;
    }

    private static HttpResponse<InputStream> send(URI uri) throws IOException, InterruptedException {
        var request = HttpRequest.newBuilder(uri).timeout(Duration.ofSeconds(30))
                .header("User-Agent", "AgentScope-Harness-WebFetch/1.0").GET().build();
        return CLIENT.send(request, HttpResponse.BodyHandlers.ofInputStream());
    }

    URI validate(String url) throws IOException {
        if (url == null || url.length() > 4000) throw new IOException("请输入有效的 HTTP(S) 地址。");
        URI uri = URI.create(url);
        String host = uri.getHost();
        if (!("http".equalsIgnoreCase(uri.getScheme()) || "https".equalsIgnoreCase(uri.getScheme()))
                || host == null || uri.getRawUserInfo() != null || uri.getPort() > 65535 || host.contains("%")) {
            throw new IOException("请输入不含凭证的 HTTP(S) 地址。");
        }
        host = host.toLowerCase(Locale.ROOT);
        String label = host.endsWith(".") ? host.substring(0, host.length() - 1) : host;
        if (label.equals("localhost") || label.endsWith(".localhost")) throw blocked();
        InetAddress[] addresses = resolver.resolve(host);
        if (addresses.length == 0) throw new IOException("域名没有可用地址。");
        for (InetAddress address : addresses) {
            if (restricted(address)) throw blocked();
        }
        return uri;
    }

    private static IOException blocked() {
        return new IOException("禁止访问本机或非公网地址。");
    }

    private static boolean restricted(InetAddress address) throws IOException {
        if (address.isAnyLocalAddress() || address.isLoopbackAddress() || address.isLinkLocalAddress()
                || address.isSiteLocalAddress() || address.isMulticastAddress()) return true;
        byte[] bytes = address.getAddress();
        if (bytes.length == 4)
            return bytes[0] == 0 || (bytes[0] == 100 && (bytes[1] & 0xc0) == 64) || (bytes[0] & 0xf0) == 0xf0;
        if ((bytes[0] & 0xfe) == 0xfc) return true;
        // InetAddress normally collapses IPv4-mapped IPv6, but resolvers can return Inet6Address directly.
        for (int i = 0; i < 10; i++) if (bytes[i] != 0) return false;
        return bytes[10] == -1 && bytes[11] == -1
                && restricted(InetAddress.getByAddress(java.util.Arrays.copyOfRange(bytes, 12, 16)));
    }

    ToolResultBlock fetch(URI target) {
        try {
            for (int redirects = 0; ; redirects++) {
                validate(target.toString());
                var response = sender.send(target);
                try (var body = response.body()) {
                    int status = response.statusCode();
                    if (REDIRECTS.contains(status)) {
                        if (redirects == 4) throw new IOException("网页重定向次数超过上限。");
                        String location = response.headers().firstValue("Location")
                                .orElseThrow(() -> new IOException("网页重定向缺少 Location。"));
                        target = target.resolve(location);
                        continue;
                    }
                    String preview = preview(body, response.headers().firstValue("Content-Type").orElse(""));
                    String payload = "status=" + status + "\n\n" + preview;
                    return status >= 200 && status < 300 ? ToolResultBlock.success(payload) : ToolResultBlock.error(payload);
                }
            }
        } catch (InterruptedException error) {
            Thread.currentThread().interrupt();
            return ToolResultBlock.error("网页请求已中断。");
        } catch (IOException | IllegalArgumentException error) {
            return ToolResultBlock.error("无法读取网页：" + error.getMessage());
        }
    }

    static String preview(InputStream body, String type) throws IOException {
        byte[] bytes = body.readNBytes(BYTE_LIMIT);
        Charset charset = StandardCharsets.UTF_8;
        var match = CHARSET.matcher(type);
        if (match.find()) {
            try {
                charset = Charset.forName(match.group(1));
            } catch (IllegalArgumentException ignored) {
                // Malformed or unsupported charset; use UTF-8.
            }
        }
        String text = new String(bytes, charset);
        if (text.indexOf('\0') >= 0) throw new IOException("网页包含二进制内容。");
        if (text.length() <= CHAR_LIMIT && bytes.length < BYTE_LIMIT) return text;
        int end = Math.min(text.length(), CHAR_LIMIT);
        if (end > 0 && Character.isHighSurrogate(text.charAt(end - 1))) end--;
        return text.substring(0, end) + "\n...[truncated]";
    }
}
