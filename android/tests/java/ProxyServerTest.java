import com.sun.net.httpserver.Headers;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import com.tailremote.viewer.AssetSource;
import com.tailremote.viewer.ProxyServer;

import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.atomic.AtomicInteger;

/**
 * Black-box JVM tests for the loopback proxy that backs the Android viewer.
 * Exercises asset injection, reverse proxying, header rewriting, chunked
 * bodies, return-to-login security and failure paths without needing Android.
 */
public final class ProxyServerTest {
    private static HttpServer mockHost;
    private static int mockPort;
    private static Path assetDir;
    private static final AtomicInteger returnCallbacks = new AtomicInteger();
    private static volatile Captured lastRequest;

    public static void main(String[] args) throws Exception {
        try {
            setUp();
            ProxyServer proxy = startProxy("127.0.0.1:" + mockPort,
                    "http://127.0.0.1:" + mockPort);
            try {
                testAssets(proxy);
                testForwardGet(proxy);
                testForwardPost(proxy);
                testForwardChunkedRequestBody(proxy);
                testRedirects(proxy);
                testErrorResponses(proxy);
                testChunkedResponse(proxy);
                testPathTraversal(proxy);
                testReturnSecurity(proxy);
            } finally {
                proxy.stop();
            }
            testBadGateway();
            System.out.println("ProxyServerTest: all checks passed");
        } finally {
            if (mockHost != null) mockHost.stop(0);
        }
    }

    private static void setUp() throws Exception {
        assetDir = Files.createTempDirectory("tailremote-android-assets");
        writeAsset("index.html",
                "<!doctype html><html><head><title>TailRemote</title>"
                        + "<script type=\"module\" src=\"/app.js\"></script></head>"
                        + "<body><video id=\"screen\"></video><button id=\"endRemote\">end</button></body></html>");
        writeAsset("style.css", "body{background:#000;touch-action:none}");
        writeAsset("app.js", "console.log('viewer');");
        writeAsset("viewer.webmanifest", "{\"name\":\"TailRemote\"}");
        writeAsset("i18n/zh-Hans.json", "{}");
        writeAsset("..secret.txt", "TOP-SECRET");

        mockHost = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        mockPort = mockHost.getAddress().getPort();
        mockHost.createContext("/", ProxyServerTest::handleMock);
        mockHost.start();
    }

    private static void writeAsset(String name, String content) throws IOException {
        Path target = assetDir.resolve(name);
        Files.createDirectories(target.getParent());
        Files.write(target, content.getBytes(StandardCharsets.UTF_8));
    }

    private static void handleMock(HttpExchange exchange) throws IOException {
        String path = exchange.getRequestURI().getPath();
        String query = exchange.getRequestURI().getRawQuery();
        byte[] body = readAll(exchange.getRequestBody());
        Captured captured = new Captured();
        captured.method = exchange.getRequestMethod();
        captured.path = path;
        captured.query = query;
        captured.headers = exchange.getRequestHeaders();
        captured.body = new String(body, StandardCharsets.UTF_8);
        lastRequest = captured;

        if (path.equals("/t/HORIMED")) {
            exchange.getResponseHeaders().add("Location", "/");
            exchange.getResponseHeaders().add("Set-Cookie",
                    "tr_sess=abc; Path=/; HttpOnly; SameSite=Strict");
            exchange.sendResponseHeaders(302, -1);
            exchange.close();
            return;
        }
        if (path.equals("/T/absolute")) {
            exchange.getResponseHeaders().add("Location",
                    "http://127.0.0.1:" + mockPort + "/display/foo?x=1");
            exchange.sendResponseHeaders(302, -1);
            exchange.close();
            return;
        }
        if (path.equals("/api/status")) {
            String cookie = firstHeader(exchange.getRequestHeaders(), "Cookie");
            if (cookie != null && cookie.contains("tr_direct=HORIMED")) {
                sendJson(exchange, 200,
                        "{\"sessions\":[{\"id\":\"old\",\"direct\":true,\"connectionState\":\"connected\"}]}");
            } else if (cookie != null && cookie.contains("tr_sess=abc")) {
                sendJson(exchange, 200,
                        "{\"sessions\":[{\"connectionState\":\"connected\",\"direct\":true,\"id\":\"new\"}]}");
            } else {
                sendJson(exchange, 401, "{\"error\":\"Authentication required.\",\"authRequired\":true}");
            }
            return;
        }
        if (path.equals("/api/echo")) {
            Headers responseHeaders = exchange.getResponseHeaders();
            responseHeaders.add("Content-Type", "text/plain; charset=utf-8");
            responseHeaders.add("Set-Cookie", "a=1; Path=/");
            responseHeaders.add("Set-Cookie", "b=2; Path=/");
            responseHeaders.add("X-Mock", "echo");
            StringBuilder out = new StringBuilder();
            out.append("METHOD=").append(captured.method).append('\n');
            out.append("PATH=").append(captured.path).append('\n');
            out.append("QUERY=").append(captured.query).append('\n');
            out.append("ORIGIN=").append(firstHeader(captured.headers, "Origin")).append('\n');
            out.append("HOST=").append(firstHeader(captured.headers, "Host")).append('\n');
            out.append("COOKIE=").append(firstHeader(captured.headers, "Cookie")).append('\n');
            out.append("REFERER=").append(firstHeader(captured.headers, "Referer")).append('\n');
            out.append("USER_AGENT=").append(firstHeader(captured.headers, "User-Agent")).append('\n');
            out.append("X_TEST=").append(firstHeader(captured.headers, "X-Test")).append('\n');
            out.append("BODY=").append(captured.body).append('\n');
            byte[] data = out.toString().getBytes(StandardCharsets.UTF_8);
            exchange.sendResponseHeaders(200, data.length);
            exchange.getResponseBody().write(data);
            exchange.close();
            return;
        }
        if (path.equals("/api/error429")) {
            sendJson(exchange, 429, "{\"error\":\"Too many attempts.\"}");
            return;
        }
        if (path.equals("/api/chunked")) {
            exchange.getResponseHeaders().add("Content-Type", "text/plain; charset=utf-8");
            exchange.sendResponseHeaders(200, 0);
            try (OutputStream os = exchange.getResponseBody()) {
                os.write("hello-".getBytes(StandardCharsets.UTF_8));
                os.write("chunked".getBytes(StandardCharsets.UTF_8));
            }
            exchange.close();
            return;
        }
        if (path.equals("/api/binary")) {
            byte[] data = new byte[256];
            for (int i = 0; i < data.length; i++) data[i] = (byte) i;
            exchange.getResponseHeaders().add("Content-Type", "application/octet-stream");
            exchange.sendResponseHeaders(200, data.length);
            exchange.getResponseBody().write(data);
            exchange.close();
            return;
        }
        sendJson(exchange, 404, "{\"error\":\"mock-404\",\"path\":\"" + path + "\"}");
    }

    private static void sendJson(HttpExchange exchange, int status, String json) throws IOException {
        byte[] data = json.getBytes(StandardCharsets.UTF_8);
        exchange.getResponseHeaders().add("Content-Type", "application/json; charset=utf-8");
        exchange.sendResponseHeaders(status, data.length);
        exchange.getResponseBody().write(data);
        exchange.close();
    }

    private static void testAssets(ProxyServer proxy) throws Exception {
        Response root = request(proxy.getPort(), "GET", "/", null, null);
        check(root.status == 200, "GET / status 200");
        check(root.header("Content-Type").startsWith("text/html"), "index content type");
        check(root.header("Cache-Control").equals("no-store"), "asset no-store");
        String html = new String(root.body, StandardCharsets.UTF_8);
        check(html.contains("window.__TAILREMOTE_ANDROID_VIEWER__=true"), "android marker injected");
        check(!html.contains("__TAILREMOTE_WINDOWS_VIEWER__"), "not windows marker");
        check(html.contains("window.__TAILREMOTE_VIEWER_RETURN_TOKEN__='" + proxy.getReturnToken() + "'"),
                "return token injected");
        check(html.contains("TailRemoteAndroid"), "bridge script injected");
        check(html.indexOf("__TAILREMOTE_ANDROID_VIEWER__") < html.indexOf("app.js"),
                "marker before app module script");
        check(html.contains("<video id=\"screen\">"), "original body preserved");

        Response display = request(proxy.getPort(), "GET", "/display/abc123", null, null);
        check(display.status == 200, "SPA display route serves index");
        check(new String(display.body, StandardCharsets.UTF_8)
                .contains("__TAILREMOTE_ANDROID_VIEWER__=true"), "display route injected");

        Response style = request(proxy.getPort(), "GET", "/style.css", null, null);
        check(style.status == 200, "GET style.css 200");
        check(style.header("Content-Type").equals("text/css; charset=utf-8"), "css mime");
        check(new String(style.body, StandardCharsets.UTF_8).contains("touch-action:none"), "css body");

        Response nested = request(proxy.getPort(), "GET", "/i18n/zh-Hans.json", null, null);
        check(nested.status == 200, "nested asset served");
        check(nested.header("Content-Type").equals("application/json; charset=utf-8"), "json mime");

        Response manifest = request(proxy.getPort(), "GET", "/viewer.webmanifest", null, null);
        check(manifest.header("Content-Type").equals("application/manifest+json; charset=utf-8"),
                "webmanifest mime");

        Response head = rawHead(proxy.getPort(), "HEAD", "/app.js");
        check(head.status == 200, "HEAD asset 200");
        check(head.body.length == 0, "HEAD has no body");
        check(head.header("Content-Length").equals("22"), "HEAD keeps content length");

        lastRequest = null;
        Response missing = request(proxy.getPort(), "GET", "/missing.js", null, null);
        check(missing.status == 404, "unknown asset forwarded upstream");
        check(lastRequest != null && lastRequest.path.equals("/missing.js"), "unknown asset hit host");
    }

    private static void testForwardGet(ProxyServer proxy) throws Exception {
        Map<String, String> headers = new LinkedHashMap<>();
        headers.put("Cookie", "tr_direct=HORIMED");
        headers.put("Origin", proxy.getLocalOrigin());
        headers.put("Referer", proxy.getLocalOrigin() + "/display/1?keep=1");
        headers.put("User-Agent", "TestWebView/1.0");
        headers.put("X-Test", "value-123");
        Response resp = request(proxy.getPort(), "GET", "/api/echo?x=1&y=2", headers, null);
        check(resp.status == 200, "GET echo status");
        String text = new String(resp.body, StandardCharsets.UTF_8);
        check(text.contains("METHOD=GET"), "method preserved");
        check(text.contains("PATH=/api/echo"), "path preserved");
        check(text.contains("QUERY=x=1&y=2"), "query preserved");
        check(text.contains("ORIGIN=" + proxy.getTargetOrigin()), "origin rewritten to host");
        check(text.contains("HOST=127.0.0.1:" + mockPort), "host header is target host");
        check(text.contains("COOKIE=tr_direct=HORIMED"), "cookie forwarded");
        check(text.contains("REFERER=" + proxy.getTargetOrigin() + "/display/1?keep=1"),
                "referer rewritten to host origin");
        check(text.contains("USER_AGENT=TestWebView/1.0"), "user agent forwarded");
        check(text.contains("X_TEST=value-123"), "custom header forwarded");
        check(resp.header("X-Mock").equals("echo"), "upstream header forwarded");
        check(resp.headers("Set-Cookie").size() == 2, "both set-cookie headers preserved");

        Response status = request(proxy.getPort(), "GET", "/api/status",
                singleHeader("Cookie", "tr_direct=HORIMED"), null);
        check(status.status == 200, "status through proxy 200");
        check(new String(status.body, StandardCharsets.UTF_8).contains("\"old\""), "status body preserved");
    }

    private static void testForwardPost(ProxyServer proxy) throws Exception {
        Map<String, String> headers = new LinkedHashMap<>();
        headers.put("Content-Type", "application/json");
        headers.put("Origin", proxy.getLocalOrigin());
        byte[] body = "{\"displayId\":\"d1\",\"fps\":60}".getBytes(StandardCharsets.UTF_8);
        Response resp = request(proxy.getPort(), "POST", "/api/echo", headers, body);
        check(resp.status == 200, "POST status");
        String text = new String(resp.body, StandardCharsets.UTF_8);
        check(text.contains("METHOD=POST"), "POST method");
        check(text.contains("BODY={\"displayId\":\"d1\",\"fps\":60}"), "POST body forwarded");
        check(text.contains("ORIGIN=" + proxy.getTargetOrigin()), "POST origin rewritten");

        Response respEmpty = request(proxy.getPort(), "POST", "/api/echo",
                singleHeader("Origin", proxy.getLocalOrigin()), new byte[0]);
        check(respEmpty.status == 200, "empty POST status");
        check(new String(respEmpty.body, StandardCharsets.UTF_8).contains("METHOD=POST"), "empty POST forwarded");
    }

    private static void testForwardChunkedRequestBody(ProxyServer proxy) throws Exception {
        lastRequest = null;
        try (Socket socket = new Socket("127.0.0.1", proxy.getPort())) {
            socket.setSoTimeout(5000);
            OutputStream out = socket.getOutputStream();
            String head = "POST /api/echo HTTP/1.1\r\n"
                    + "Host: 127.0.0.1:" + proxy.getPort() + "\r\n"
                    + "Origin: " + proxy.getLocalOrigin() + "\r\n"
                    + "Transfer-Encoding: chunked\r\n"
                    + "Content-Type: text/plain\r\n\r\n";
            out.write(head.getBytes(StandardCharsets.ISO_8859_1));
            out.write("6\r\nchunk1\r\n7\r\n-chunk2\r\n0\r\n\r\n".getBytes(StandardCharsets.ISO_8859_1));
            out.flush();
            Response resp = readResponse(new BufferedInputStream(socket.getInputStream()));
            check(resp.status == 200, "chunked request forwarded");
            String text = new String(resp.body, StandardCharsets.UTF_8);
            check(text.contains("BODY=chunk1-chunk2"), "chunked body decoded");
        }
    }

    private static void testRedirects(ProxyServer proxy) throws Exception {
        Response login = request(proxy.getPort(), "GET", "/t/HORIMED", null, null);
        check(login.status == 302, "host login redirect status");
        check(login.header("Location").equals("/"), "relative location preserved");
        check(login.header("Set-Cookie").contains("tr_sess=abc"), "set-cookie forwarded");

        Response absolute = request(proxy.getPort(), "GET", "/T/absolute", null, null);
        check(absolute.status == 302, "absolute redirect status");
        check(absolute.header("Location").equals(proxy.getLocalOrigin() + "/display/foo?x=1"),
                "absolute redirect rewritten to loopback origin");
    }

    private static void testErrorResponses(ProxyServer proxy) throws Exception {
        Response error = request(proxy.getPort(), "GET", "/api/error429",
                singleHeader("Cookie", "tr_sess=abc"), null);
        check(error.status == 429, "upstream error status preserved");
        check(new String(error.body, StandardCharsets.UTF_8).contains("Too many attempts"),
                "upstream error body preserved");
    }

    private static void testChunkedResponse(ProxyServer proxy) throws Exception {
        Response chunked = request(proxy.getPort(), "GET", "/api/chunked", null, null);
        check(chunked.status == 200, "chunked response status");
        check(new String(chunked.body, StandardCharsets.UTF_8).equals("hello-chunked"),
                "chunked response decoded");

        Response binary = request(proxy.getPort(), "GET", "/api/binary", null, null);
        check(binary.status == 200, "binary response status");
        check(binary.body.length == 256, "binary response length");
        for (int i = 0; i < 256; i++) {
            check(binary.body[i] == (byte) i, "binary byte " + i);
        }
    }

    private static void testPathTraversal(ProxyServer proxy) throws Exception {
        Response traversal = request(proxy.getPort(), "GET", "/../..secret.txt", null, null);
        check(traversal.status == 404, "traversal not served from assets");
        String text = new String(traversal.body, StandardCharsets.UTF_8);
        check(!text.contains("TOP-SECRET"), "secret asset not leaked");
        Response encoded = request(proxy.getPort(), "GET", "/%2e%2e/%2e%2e/secret.txt", null, null);
        check(encoded.status == 404, "encoded traversal not served");
    }

    private static void testReturnSecurity(ProxyServer proxy) throws Exception {
        Response page = request(proxy.getPort(), "GET", "/", null, null);
        String html = new String(page.body, StandardCharsets.UTF_8);
        String token = extractReturnToken(html);
        check(token != null && token.matches("[0-9a-f]{64}"), "token extracted from index");
        int before = returnCallbacks.get();

        check(request(proxy.getPort(), "GET", "/__tailremote_viewer/return",
                null, null).status == 403, "GET return rejected");
        check(returnCallbacks.get() == before, "GET return no callback");

        check(returnPost(proxy, token, null, null, null, null).status == 403,
                "return without headers rejected");
        check(returnPost(proxy, token, proxy.getLocalOrigin(), "127.0.0.1:" + proxy.getPort(),
                "same-origin", null).status == 403, "return without token rejected");
        check(returnPost(proxy, token, "http://evil.example", "127.0.0.1:" + proxy.getPort(),
                "same-origin", token).status == 403, "return wrong origin rejected");
        check(returnPost(proxy, token, proxy.getLocalOrigin(), "localhost:" + proxy.getPort(),
                "same-origin", token).status == 403, "return wrong host rejected");
        check(returnPost(proxy, token, proxy.getLocalOrigin(), "127.0.0.1:" + proxy.getPort(),
                "cross-site", token).status == 403, "return wrong sec-fetch-site rejected");
        check(returnPost(proxy, token, proxy.getLocalOrigin(), "127.0.0.1:" + proxy.getPort(),
                "same-origin", "0".repeat(64)).status == 403, "return wrong token rejected");
        check(returnCallbacks.get() == before, "rejected returns never callback");

        Response ok = returnPost(proxy, token, proxy.getLocalOrigin(),
                "127.0.0.1:" + proxy.getPort(), "same-origin", token);
        check(ok.status == 200, "authorized return 200");
        check(new String(ok.body, StandardCharsets.UTF_8).equals("{}"), "return body is {}");
        waitFor(() -> returnCallbacks.get() == before + 1, 2000);
        check(returnCallbacks.get() == before + 1, "authorized return callback fired once");

        Response replay = returnPost(proxy, token, proxy.getLocalOrigin(),
                "127.0.0.1:" + proxy.getPort(), "same-origin", token);
        check(replay.status == 403, "replayed return token rejected");
        check(returnCallbacks.get() == before + 1, "replay does not fire callback");

        Response refreshed = request(proxy.getPort(), "GET", "/", null, null);
        String newToken = extractReturnToken(new String(refreshed.body, StandardCharsets.UTF_8));
        check(newToken != null && !newToken.equals(token), "return token rotates");
        Response ok2 = returnPost(proxy, newToken, proxy.getLocalOrigin(),
                "127.0.0.1:" + proxy.getPort(), "same-origin", newToken);
        check(ok2.status == 200, "rotated token accepted");
        waitFor(() -> returnCallbacks.get() == before + 2, 2000);
        check(returnCallbacks.get() == before + 2, "second callback fired");
    }

    private static void testBadGateway() throws Exception {
        int deadPort;
        try (ServerSocket socket = new ServerSocket(0)) {
            deadPort = socket.getLocalPort();
        }
        ProxyServer proxy = startProxy("127.0.0.1:" + deadPort, "http://127.0.0.1:" + deadPort);
        try {
            Response resp = request(proxy.getPort(), "GET", "/api/status", null, null);
            check(resp.status == 502, "unreachable host returns 502");
            String text = new String(resp.body, StandardCharsets.UTF_8);
            check(text.contains("127.0.0.1:" + deadPort), "502 names target host");
            check(text.contains("TailRemote Viewer proxy error"), "502 error prefix");
            // Assets still work with the host down.
            Response asset = request(proxy.getPort(), "GET", "/style.css", null, null);
            check(asset.status == 200, "assets work while host unreachable");
        } finally {
            proxy.stop();
        }
    }

    private static ProxyServer startProxy(String targetHost, String targetOrigin) throws Exception {
        ProxyServer proxy = new ProxyServer(new FileAssetSource(assetDir), targetHost, targetOrigin, 0,
                returnCallbacks::incrementAndGet);
        proxy.start();
        check(proxy.getPort() > 0, "proxy port assigned");
        check(proxy.getLocalOrigin().equals("http://127.0.0.1:" + proxy.getPort()), "local origin");
        return proxy;
    }

    private static Response returnPost(ProxyServer proxy, String token, String origin, String host,
                                       String site, String suppliedToken) throws Exception {
        Map<String, String> headers = new LinkedHashMap<>();
        if (origin != null) headers.put("Origin", origin);
        if (host != null) headers.put("Host", host);
        if (site != null) headers.put("Sec-Fetch-Site", site);
        if (suppliedToken != null) headers.put("X-TailRemote-Viewer-Token", suppliedToken);
        return request(proxy.getPort(), "POST", "/__tailremote_viewer/return", headers, new byte[0]);
    }

    private static String extractReturnToken(String html) {
        String prefix = "window.__TAILREMOTE_VIEWER_RETURN_TOKEN__='";
        int start = html.indexOf(prefix);
        if (start < 0) return null;
        int begin = start + prefix.length();
        int end = html.indexOf('\'', begin);
        return end > begin ? html.substring(begin, end) : null;
    }

    private static void waitFor(Check condition, long timeoutMs) throws InterruptedException {
        long deadline = System.currentTimeMillis() + timeoutMs;
        while (System.currentTimeMillis() < deadline) {
            if (condition.ok()) return;
            Thread.sleep(20);
        }
    }

    private interface Check {
        boolean ok();
    }

    private static Map<String, String> singleHeader(String name, String value) {
        Map<String, String> headers = new LinkedHashMap<>();
        headers.put(name, value);
        return headers;
    }

    private static Response request(int port, String method, String path,
                                    Map<String, String> headers, byte[] body) throws IOException {
        try (Socket socket = new Socket("127.0.0.1", port)) {
            socket.setSoTimeout(10000);
            StringBuilder head = new StringBuilder();
            head.append(method).append(' ').append(path).append(" HTTP/1.1\r\n");
            boolean customHost = false;
            if (headers != null) {
                for (String name : headers.keySet()) {
                    if (name.equalsIgnoreCase("Host")) {
                        customHost = true;
                        break;
                    }
                }
            }
            if (!customHost) {
                head.append("Host: 127.0.0.1:").append(port).append("\r\n");
            }
            if (headers != null) {
                for (Map.Entry<String, String> entry : headers.entrySet()) {
                    head.append(entry.getKey()).append(": ").append(entry.getValue()).append("\r\n");
                }
            }
            if (body != null && (body.length > 0 || method.equals("POST") || method.equals("PUT")
                    || method.equals("PATCH"))) {
                head.append("Content-Length: ").append(body.length).append("\r\n");
            }
            head.append("Connection: close\r\n\r\n");
            OutputStream out = socket.getOutputStream();
            out.write(head.toString().getBytes(StandardCharsets.ISO_8859_1));
            if (body != null && body.length > 0) out.write(body);
            out.flush();
            return readResponse(new BufferedInputStream(socket.getInputStream()));
        }
    }

    private static Response rawHead(int port, String method, String path) throws IOException {
        try (Socket socket = new Socket("127.0.0.1", port)) {
            socket.setSoTimeout(10000);
            String head = method + " " + path + " HTTP/1.1\r\nHost: 127.0.0.1:" + port
                    + "\r\nConnection: close\r\n\r\n";
            socket.getOutputStream().write(head.getBytes(StandardCharsets.ISO_8859_1));
            socket.getOutputStream().flush();
            return readResponse(new BufferedInputStream(socket.getInputStream()), false);
        }
    }

    private static Response readResponse(BufferedInputStream in) throws IOException {
        return readResponse(in, true);
    }

    private static Response readResponse(BufferedInputStream in, boolean bodyExpected) throws IOException {
        String statusLine = readLine(in);
        if (statusLine == null) throw new IOException("No HTTP status line");
        String[] parts = statusLine.split(" ");
        Response response = new Response();
        response.status = Integer.parseInt(parts[1]);
        String line;
        while ((line = readLine(in)) != null && !line.isEmpty()) {
            int colon = line.indexOf(':');
            if (colon <= 0) continue;
            String name = line.substring(0, colon).trim();
            String value = line.substring(colon + 1).trim();
            response.headers.computeIfAbsent(name.toLowerCase(Locale.ROOT), k -> new ArrayList<>())
                    .add(value);
        }
        if (!bodyExpected) {
            response.body = new byte[0];
            return response;
        }
        String te = response.header("Transfer-Encoding");
        if (te != null && te.toLowerCase(Locale.ROOT).contains("chunked")) {
            ByteArrayOutputStream body = new ByteArrayOutputStream();
            while (true) {
                String sizeLine = readLine(in);
                if (sizeLine == null) break;
                int semi = sizeLine.indexOf(';');
                if (semi >= 0) sizeLine = sizeLine.substring(0, semi);
                int size = Integer.parseInt(sizeLine.trim(), 16);
                if (size <= 0) {
                    String trailer;
                    while ((trailer = readLine(in)) != null && !trailer.isEmpty()) {
                        // consume trailers
                    }
                    break;
                }
                body.write(readExact(in, size));
                readLine(in);
            }
            response.body = body.toByteArray();
        } else {
            String cl = response.header("Content-Length");
            if (cl != null) {
                response.body = readExact(in, Integer.parseInt(cl.trim()));
            } else {
                response.body = readAll(in);
            }
        }
        return response;
    }

    private static String readLine(InputStream in) throws IOException {
        ByteArrayOutputStream line = new ByteArrayOutputStream();
        int previous = -1;
        int b;
        while ((b = in.read()) >= 0) {
            if (b == '\n') break;
            if (b != '\r') line.write(b);
            previous = b;
        }
        if (b < 0 && line.size() == 0) return null;
        return new String(line.toByteArray(), StandardCharsets.ISO_8859_1);
    }

    private static byte[] readExact(InputStream in, int count) throws IOException {
        byte[] data = new byte[count];
        int offset = 0;
        while (offset < count) {
            int read = in.read(data, offset, count - offset);
            if (read < 0) throw new IOException("Unexpected EOF");
            offset += read;
        }
        return data;
    }

    private static byte[] readAll(InputStream in) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] buffer = new byte[8192];
        int read;
        while ((read = in.read(buffer)) > 0) out.write(buffer, 0, read);
        return out.toByteArray();
    }

    private static String firstHeader(Headers headers, String name) {
        for (Map.Entry<String, List<String>> entry : headers.entrySet()) {
            if (entry.getKey() != null && entry.getKey().equalsIgnoreCase(name)) {
                return entry.getValue().isEmpty() ? null : entry.getValue().get(0);
            }
        }
        return null;
    }

    private static void check(boolean condition, String message) {
        if (!condition) throw new AssertionError(message);
    }

    private static final class Captured {
        String method;
        String path;
        String query;
        Headers headers;
        String body;
    }

    private static final class Response {
        int status;
        final Map<String, List<String>> headers = new LinkedHashMap<>();
        byte[] body = new byte[0];

        String header(String name) {
            List<String> values = headers.get(name.toLowerCase(Locale.ROOT));
            return values == null || values.isEmpty() ? "" : values.get(0);
        }

        List<String> headers(String name) {
            List<String> values = headers.get(name.toLowerCase(Locale.ROOT));
            return values == null ? new ArrayList<>() : values;
        }
    }

    private static final class FileAssetSource implements AssetSource {
        private final Path root;

        FileAssetSource(Path root) {
            this.root = root;
        }

        @Override
        public byte[] read(String name) {
            if (name == null || name.isEmpty() || name.startsWith("/")
                    || name.contains("..") || name.indexOf('\\') >= 0) {
                return null;
            }
            Path file = root.resolve(name).normalize();
            if (!file.startsWith(root)) return null;
            try {
                return Files.isRegularFile(file) ? Files.readAllBytes(file) : null;
            } catch (IOException ex) {
                return null;
            }
        }
    }
}
