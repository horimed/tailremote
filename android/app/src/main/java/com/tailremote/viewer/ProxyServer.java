package com.tailremote.viewer;

import java.io.BufferedOutputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.URL;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.ThreadFactory;
import java.util.concurrent.TimeUnit;

/**
 * Loopback HTTP asset server + reverse proxy for the embedded web viewer.
 *
 * <p>This mirrors {@code windows/viewer/Program.cs}'s {@code ProxyServer}:
 * the WebView loads {@code http://127.0.0.1:<port>/t/HORIMED}, static files
 * come from the bundled {@code web/} snapshot, everything under
 * {@code /api/}, {@code /t/}, {@code /T/} and {@code /files/} is forwarded to
 * the controlled host while preserving its Host/Origin expectations, and the
 * {@code POST /__tailremote_viewer/return} endpoint (guarded by a one-shot
 * token) brings the Android login screen back when the user ends a session.
 */
public final class ProxyServer {
    /** Callback fired after the web viewer ends the session. */
    public interface ReturnListener {
        void onReturnToLogin();
    }

    private static final Map<String, String> MIME = createMime();
    private static final Set<String> SKIP_REQUEST_HEADERS = new HashSet<>();
    private static final Set<String> SKIP_RESPONSE_HEADERS = new HashSet<>();

    static {
        // The host enforces same-origin on non-GET requests, so the loopback
        // proxy must be able to forward an overridden Origin header. The JDK
        // blocks it by default; Android's HttpURLConnection already allows it.
        try {
            System.setProperty("sun.net.http.allowRestrictedHeaders", "true");
        } catch (SecurityException ignored) {
        }
        Collections.addAll(SKIP_REQUEST_HEADERS,
                "host", "connection", "content-length", "transfer-encoding",
                "accept-encoding", "expect", "keep-alive", "proxy-connection",
                "upgrade", "user-agent", "referer", "te", "trailer");
        Collections.addAll(SKIP_RESPONSE_HEADERS,
                "transfer-encoding", "content-length", "connection", "keep-alive",
                "proxy-connection", "te", "trailer", "upgrade");
    }

    private final AssetSource assets;
    private final String targetHost;
    private final String targetOrigin;
    private final int preferredPort;
    private final ReturnListener returnListener;
    private final Object tokenLock = new Object();

    private final Set<Socket> activeSockets =
            Collections.newSetFromMap(new java.util.concurrent.ConcurrentHashMap<Socket, Boolean>());

    private volatile boolean running;
    private volatile ServerSocket listener;
    private volatile int port;
    private volatile String returnToken;
    private ExecutorService pool;
    private Thread acceptThread;

    public ProxyServer(AssetSource assets, String targetHost, String targetOrigin,
                       int preferredPort, ReturnListener returnListener) {
        if (assets == null) throw new IllegalArgumentException("assets");
        if (targetHost == null || targetHost.isEmpty()) throw new IllegalArgumentException("targetHost");
        if (targetOrigin == null || targetOrigin.isEmpty()) throw new IllegalArgumentException("targetOrigin");
        this.assets = assets;
        this.targetHost = targetHost;
        this.targetOrigin = targetOrigin;
        this.preferredPort = preferredPort;
        this.returnListener = returnListener;
        this.returnToken = ViewerConfig.newReturnToken();
    }

    public int getPort() {
        return port;
    }

    public String getLocalOrigin() {
        return "http://127.0.0.1:" + port;
    }

    public String getTargetOrigin() {
        return targetOrigin;
    }

    public String getTargetHost() {
        return targetHost;
    }

    public String getReturnToken() {
        synchronized (tokenLock) {
            return returnToken;
        }
    }

    /** Binds to 127.0.0.1 and starts accepting WebView requests. */
    public void start() throws IOException {
        if (running) return;
        ServerSocket bound = null;
        IOException lastError = null;
        if (preferredPort > 0) {
            for (int i = 0; i < 30; i++) {
                int candidate = preferredPort + i;
                if (candidate > 65535) break;
                try {
                    bound = bindLoopback(candidate);
                    break;
                } catch (IOException ex) {
                    lastError = ex;
                }
            }
        } else {
            try {
                bound = bindLoopback(0);
            } catch (IOException ex) {
                lastError = ex;
            }
        }
        if (bound == null) {
            throw new IOException("\u65e0\u6cd5\u542f\u52a8\u672c\u5730 HTTP \u670d\u52a1"
                    + (lastError != null ? "\uff1a" + lastError.getMessage() : ""));
        }
        listener = bound;
        port = bound.getLocalPort();
        running = true;
        ThreadFactory factory = runnable -> {
            Thread thread = new Thread(runnable, "tailremote-viewer-proxy");
            thread.setDaemon(true);
            return thread;
        };
        pool = Executors.newCachedThreadPool(factory);
        acceptThread = new Thread(this::acceptLoop, "tailremote-viewer-accept");
        acceptThread.setDaemon(true);
        acceptThread.start();
    }

    private static ServerSocket bindLoopback(int candidatePort) throws IOException {
        ServerSocket socket = new ServerSocket();
        socket.setReuseAddress(true);
        socket.bind(new InetSocketAddress(InetAddress.getByName("127.0.0.1"), candidatePort), 50);
        return socket;
    }

    private void acceptLoop() {
        ServerSocket serverSocket = listener;
        while (running && serverSocket != null && !serverSocket.isClosed()) {
            Socket client;
            try {
                client = serverSocket.accept();
            } catch (IOException ex) {
                if (!running) break;
                try {
                    Thread.sleep(10L);
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                    break;
                }
                continue;
            }
            ExecutorService executor = pool;
            if (executor == null || executor.isShutdown()) {
                closeQuietly(client);
                continue;
            }
            try {
                executor.execute(() -> handleClient(client));
            } catch (RuntimeException rejected) {
                closeQuietly(client);
            }
        }
    }

    private void handleClient(Socket client) {
        activeSockets.add(client);
        try {
            client.setTcpNoDelay(true);
            client.setSoTimeout(30000);
            InputStream in = client.getInputStream();
            OutputStream out = new BufferedOutputStream(client.getOutputStream(), 16384);
            handleConnection(in, out);
        } catch (Exception ex) {
            // The WebView closes connections routinely; don't spam the log for
            // normal disconnects. Unexpected errors remain visible on stderr.
            String message = ex.getMessage();
            if (message != null && !message.contains("Socket closed") && !message.contains("Broken pipe")) {
                System.err.println("TailRemoteViewer proxy connection error: " + message);
            }
        } finally {
            activeSockets.remove(client);
            closeQuietly(client);
        }
    }

    private void handleConnection(InputStream in, OutputStream out) throws IOException {
        HttpInput input = new HttpInput(in);
        String headerBlock = input.readHeaderBlock();
        if (headerBlock == null) return;
        String[] lines = headerBlock.split("\r\n", -1);
        if (lines.length == 0) return;
        String[] requestParts = lines[0].split(" ");
        if (requestParts.length < 2) return;
        String method = requestParts[0].toUpperCase(Locale.ROOT);
        String rawTarget = requestParts[1];
        List<Header> headers = new ArrayList<>();
        for (int i = 1; i < lines.length; i++) {
            String line = lines[i];
            int colon = line.indexOf(':');
            if (colon <= 0) continue;
            String name = line.substring(0, colon).trim();
            String value = line.substring(colon + 1).trim();
            if (!name.isEmpty()) headers.add(new Header(name, value));
        }
        byte[] body = readRequestBody(input, headers);
        String pathQuery = rawTarget;
        if (startsWithIgnoreCase(rawTarget, "http://") || startsWithIgnoreCase(rawTarget, "https://")) {
            try {
                URL absolute = new URL(rawTarget);
                String file = absolute.getFile();
                pathQuery = (file == null || file.isEmpty()) ? "/" : file;
            } catch (IOException ignored) {
                // Keep rawTarget when it cannot be parsed.
            }
        }
        int queryIndex = pathQuery.indexOf('?');
        String pathOnly = queryIndex >= 0 ? pathQuery.substring(0, queryIndex) : pathQuery;
        if (ViewerConfig.equalsIgnoreCase(pathOnly, ViewerConfig.RETURN_PATH)) {
            handleReturnRequest(out, method, headers);
            return;
        }
        String decodedPath;
        try {
            decodedPath = URLDecoder.decode(pathOnly.replace("+", "%2B"), "UTF-8");
        } catch (IllegalArgumentException ex) {
            writeSimpleResponse(out, 400, "Bad Request", "text/plain; charset=utf-8",
                    "Bad Request".getBytes(StandardCharsets.UTF_8), method.equals("HEAD"), true);
            return;
        }
        Asset asset = resolveAsset(decodedPath);
        if (asset != null) {
            serveAsset(out, method, asset);
            return;
        }
        forward(out, method, pathQuery, headers, body);
    }

    private void handleReturnRequest(OutputStream out, String method, List<Header> headers) throws IOException {
        if (!authorizeReturn(method, headers)) {
            writeSimpleResponse(out, 403, "Forbidden", "text/plain; charset=utf-8",
                    "Forbidden".getBytes(StandardCharsets.UTF_8), method.equals("HEAD"), true);
            return;
        }
        writeSimpleResponse(out, 200, "OK", "application/json; charset=utf-8",
                "{}".getBytes(StandardCharsets.UTF_8), method.equals("HEAD"), true);
        ReturnListener listener = returnListener;
        if (listener != null) {
            try {
                listener.onReturnToLogin();
            } catch (RuntimeException ex) {
                System.err.println("TailRemoteViewer return callback failed: " + ex);
            }
        }
    }

    /**
     * Validates POST + same-origin browser headers + one-shot token, then
     * rotates the token so replayed requests are rejected (same contract as
     * the Windows wrapper).
     */
    private boolean authorizeReturn(String method, List<Header> headers) {
        if (!"POST".equalsIgnoreCase(method)) return false;
        String origin = getHeader(headers, "Origin");
        String host = getHeader(headers, "Host");
        String site = getHeader(headers, "Sec-Fetch-Site");
        String supplied = getHeader(headers, ViewerConfig.RETURN_TOKEN_HEADER);
        if (!ViewerConfig.equalsIgnoreCase(origin, getLocalOrigin())) return false;
        if (!ViewerConfig.equalsIgnoreCase(host, "127.0.0.1:" + port)) return false;
        if (!ViewerConfig.equalsIgnoreCase(site, "same-origin")) return false;
        synchronized (tokenLock) {
            String expected = returnToken;
            if (supplied == null || expected == null || supplied.length() != expected.length()
                    || expected.isEmpty()) {
                return false;
            }
            if (!constantTimeEquals(supplied, expected)) return false;
            returnToken = ViewerConfig.newReturnToken();
            return true;
        }
    }

    private static boolean constantTimeEquals(String a, String b) {
        if (a == null || b == null || a.length() != b.length()) return false;
        int diff = 0;
        for (int i = 0; i < a.length(); i++) {
            diff |= a.charAt(i) ^ b.charAt(i);
        }
        return diff == 0;
    }

    private static byte[] readRequestBody(HttpInput input, List<Header> headers) throws IOException {
        String transferEncoding = getHeader(headers, "Transfer-Encoding");
        if (transferEncoding != null
                && transferEncoding.toLowerCase(Locale.ROOT).contains("chunked")) {
            ByteArrayOutputStream body = new ByteArrayOutputStream();
            while (true) {
                String line = input.readLine();
                if (line == null) break;
                int semi = line.indexOf(';');
                if (semi >= 0) line = line.substring(0, semi);
                line = line.trim();
                if (line.isEmpty()) continue;
                int size;
                try {
                    size = Integer.parseInt(line, 16);
                } catch (NumberFormatException ex) {
                    break;
                }
                if (size <= 0) {
                    while (true) {
                        String trailer = input.readLine();
                        if (trailer == null || trailer.isEmpty()) break;
                    }
                    break;
                }
                byte[] chunk = input.readExact(size);
                if (chunk == null) break;
                body.write(chunk, 0, chunk.length);
                input.readLine(); // trailing CRLF after chunk data
            }
            return body.toByteArray();
        }
        String contentLength = getHeader(headers, "Content-Length");
        if (contentLength != null) {
            try {
                int length = Integer.parseInt(contentLength.trim());
                if (length > 0) {
                    byte[] data = input.readExact(length);
                    return data != null ? data : new byte[0];
                }
            } catch (NumberFormatException ignored) {
                // Treat invalid content length as an empty body.
            }
        }
        return new byte[0];
    }

    private static final class Asset {
        final String name;
        final byte[] data;

        Asset(String name, byte[] data) {
            this.name = name;
            this.data = data;
        }
    }

    private Asset resolveAsset(String path) {
        if (path == null || path.isEmpty()) return null;
        String assetName = null;
        if (path.equals("/") || ViewerConfig.equalsIgnoreCase(path, "/index.html")) {
            assetName = "index.html";
        } else if (ViewerConfig.equalsIgnoreCase(path, "/display/")
                || (path.length() > "/display/".length()
                    && path.regionMatches(true, 0, "/display/", 0, "/display/".length()))) {
            String rest = path.substring("/display/".length());
            while (rest.startsWith("/")) rest = rest.substring(1);
            while (rest.endsWith("/")) rest = rest.substring(0, rest.length() - 1);
            if (!rest.isEmpty() && rest.indexOf('/') < 0) {
                assetName = "index.html";
            }
        }
        if (assetName == null) {
            if (ViewerConfig.equalsIgnoreCase(path, "/api")
                    || startsWithIgnoreCase(path, "/api/")
                    || startsWithIgnoreCase(path, "/t/")
                    || startsWithIgnoreCase(path, "/T/")
                    || startsWithIgnoreCase(path, "/files/")) {
                return null;
            }
            String relative = path;
            while (relative.startsWith("/")) relative = relative.substring(1);
            if (relative.isEmpty() || relative.indexOf('\\') >= 0) return null;
            for (String part : relative.split("/")) {
                if ("..".equals(part)) return null;
            }
            assetName = relative;
        }
        byte[] data = assets.read(assetName);
        if (data == null) return null;
        return new Asset(assetName, data);
    }

    private void serveAsset(OutputStream out, String method, Asset asset) throws IOException {
        byte[] data = asset.data;
        if (ViewerConfig.equalsIgnoreCase(asset.name, "index.html")) {
            String html = new String(data, StandardCharsets.UTF_8);
            String marker = ViewerConfig.buildInjectionScript(getReturnToken());
            int headIndex = indexOfIgnoreCase(html, "<head>");
            if (headIndex >= 0) {
                html = html.substring(0, headIndex + 6) + "\n    " + marker + html.substring(headIndex + 6);
            } else {
                html = marker + html;
            }
            data = html.getBytes(StandardCharsets.UTF_8);
        }
        String contentType = contentTypeFor(asset.name);
        StringBuilder head = new StringBuilder();
        head.append("HTTP/1.1 200 OK\r\n");
        head.append("Content-Type: ").append(contentType).append("\r\n");
        head.append("Cache-Control: no-store\r\n");
        head.append("Content-Length: ").append(data.length).append("\r\n");
        head.append("Connection: close\r\n\r\n");
        out.write(head.toString().getBytes(StandardCharsets.ISO_8859_1));
        if (!"HEAD".equalsIgnoreCase(method) && data.length > 0) {
            out.write(data);
        }
        out.flush();
    }

    private void forward(OutputStream out, String method, String pathQuery,
                         List<Header> headers, byte[] body) throws IOException {
        String url = targetOrigin + pathQuery;
        HttpURLConnection connection = null;
        boolean responseStarted = false;
        try {
            connection = (HttpURLConnection) new URL(url).openConnection();
            connection.setRequestMethod(method);
            connection.setInstanceFollowRedirects(false);
            connection.setConnectTimeout(30000);
            connection.setReadTimeout(300000);
            connection.setUseCaches(false);
            connection.setDoInput(true);
            connection.setRequestProperty("Connection", "close");
            connection.setRequestProperty("Accept-Encoding", "identity");

            Map<String, List<String>> grouped = new LinkedHashMap<>();
            for (Header header : headers) {
                String lower = header.name.toLowerCase(Locale.ROOT);
                if (SKIP_REQUEST_HEADERS.contains(lower)) continue;
                List<String> values = grouped.get(lower);
                if (values == null) {
                    values = new ArrayList<>();
                    grouped.put(lower, values);
                }
                values.add(header.value);
            }
            for (Map.Entry<String, List<String>> entry : grouped.entrySet()) {
                String lower = entry.getKey();
                String value = joinHeaderValues(lower, entry.getValue());
                if (lower.equals("origin")) value = targetOrigin;
                else if (lower.equals("referer")) {
                    value = ViewerConfig.rewriteLocation(value, getLocalOrigin(), targetOrigin);
                }
                try {
                    connection.setRequestProperty(headerName(entry.getKey(), headers), value);
                } catch (IllegalArgumentException ignored) {
                    // Some JVM/Android implementations reject restricted headers.
                }
            }
            String userAgent = getHeader(headers, "User-Agent");
            if (userAgent != null) {
                try {
                    connection.setRequestProperty("User-Agent", userAgent);
                } catch (IllegalArgumentException ignored) {
                }
            }
            String referer = getHeader(headers, "Referer");
            if (referer != null) {
                referer = ViewerConfig.rewriteLocation(referer, getLocalOrigin(), targetOrigin);
                try {
                    connection.setRequestProperty("Referer", referer);
                } catch (IllegalArgumentException ignored) {
                }
            }

            if (body.length > 0 || ViewerConfig.requestMayHaveBody(method)) {
                connection.setDoOutput(true);
                connection.setFixedLengthStreamingMode(body.length);
                try (OutputStream requestBody = connection.getOutputStream()) {
                    if (body.length > 0) requestBody.write(body);
                }
            }

            int status = connection.getResponseCode();
            String reason = connection.getResponseMessage();
            if (reason == null || reason.isEmpty()) reason = reasonPhrase(status);
            InputStream upstream = status >= 400 ? connection.getErrorStream() : connection.getInputStream();
            long contentLength = connection.getContentLengthLong();
            boolean noBody = "HEAD".equalsIgnoreCase(method) || status == 204 || status == 304
                    || (status >= 100 && status < 200);

            StringBuilder head = new StringBuilder();
            head.append("HTTP/1.1 ").append(status).append(' ').append(sanitizeHeader(reason)).append("\r\n");
            Map<String, List<String>> responseHeaders = connection.getHeaderFields();
            if (responseHeaders != null) {
                for (Map.Entry<String, List<String>> entry : responseHeaders.entrySet()) {
                    String key = entry.getKey();
                    if (key == null) continue;
                    String lower = key.toLowerCase(Locale.ROOT);
                    if (SKIP_RESPONSE_HEADERS.contains(lower)) continue;
                    List<String> values = entry.getValue();
                    if (values == null) continue;
                    for (String original : values) {
                        String value = original;
                        if (lower.equals("location")) {
                            value = ViewerConfig.rewriteLocation(value, targetOrigin, getLocalOrigin());
                        }
                        head.append(sanitizeHeader(key)).append(": ")
                                .append(sanitizeHeader(value)).append("\r\n");
                    }
                }
            }
            if (noBody) {
                head.append("Content-Length: 0\r\n");
            } else if (contentLength >= 0) {
                head.append("Content-Length: ").append(contentLength).append("\r\n");
            } else {
                head.append("Transfer-Encoding: chunked\r\n");
            }
            head.append("Connection: close\r\n\r\n");
            out.write(head.toString().getBytes(StandardCharsets.ISO_8859_1));
            responseStarted = true;

            if (!noBody && upstream != null) {
                byte[] buffer = new byte[65536];
                if (contentLength < 0) {
                    int read;
                    while ((read = upstream.read(buffer)) > 0) {
                        out.write((Integer.toHexString(read) + "\r\n").getBytes(StandardCharsets.ISO_8859_1));
                        out.write(buffer, 0, read);
                        out.write("\r\n".getBytes(StandardCharsets.ISO_8859_1));
                    }
                    out.write("0\r\n\r\n".getBytes(StandardCharsets.ISO_8859_1));
                } else {
                    int read;
                    while ((read = upstream.read(buffer)) > 0) {
                        out.write(buffer, 0, read);
                    }
                }
            }
            out.flush();
        } catch (IOException ex) {
            if (!responseStarted) {
                writeSimpleResponse(out, 502, "Bad Gateway", "text/plain; charset=utf-8",
                        ("TailRemote Viewer proxy error: \u65e0\u6cd5\u8fde\u63a5\u53d7\u63a7\u7aef "
                                + targetHost + "\uff1a" + ex.getMessage()).getBytes(StandardCharsets.UTF_8),
                        "HEAD".equalsIgnoreCase(method), true);
            }
        } finally {
            if (connection != null) connection.disconnect();
        }
    }

    private static String headerName(String lower, List<Header> headers) {
        for (Header header : headers) {
            if (header.name.toLowerCase(Locale.ROOT).equals(lower)) return header.name;
        }
        return lower;
    }

    private static String joinHeaderValues(String lower, List<String> values) {
        StringBuilder joined = new StringBuilder();
        String separator = "cookie".equals(lower) ? "; " : ", ";
        for (int i = 0; i < values.size(); i++) {
            if (i > 0) joined.append(separator);
            joined.append(values.get(i));
        }
        return joined.toString();
    }

    private static String sanitizeHeader(String value) {
        if (value == null) return "";
        return value.replace('\r', ' ').replace('\n', ' ');
    }

    private static void writeSimpleResponse(OutputStream out, int status, String reason,
                                            String contentType, byte[] body,
                                            boolean head, boolean cacheNoStore) throws IOException {
        StringBuilder sb = new StringBuilder();
        sb.append("HTTP/1.1 ").append(status).append(' ').append(reason).append("\r\n");
        sb.append("Content-Type: ").append(contentType).append("\r\n");
        if (cacheNoStore) sb.append("Cache-Control: no-store\r\n");
        sb.append("Content-Length: ").append(body.length).append("\r\n");
        sb.append("Connection: close\r\n\r\n");
        out.write(sb.toString().getBytes(StandardCharsets.ISO_8859_1));
        if (!head && body.length > 0) out.write(body);
        out.flush();
    }

    private static String contentTypeFor(String assetName) {
        int dot = assetName.lastIndexOf('.');
        String extension = dot >= 0 ? assetName.substring(dot).toLowerCase(Locale.ROOT) : "";
        String type = MIME.get(extension);
        return type != null ? type : "application/octet-stream";
    }

    private static Map<String, String> createMime() {
        Map<String, String> mime = new LinkedHashMap<>();
        mime.put(".html", "text/html; charset=utf-8");
        mime.put(".js", "text/javascript; charset=utf-8");
        mime.put(".mjs", "text/javascript; charset=utf-8");
        mime.put(".css", "text/css; charset=utf-8");
        mime.put(".json", "application/json; charset=utf-8");
        mime.put(".webmanifest", "application/manifest+json; charset=utf-8");
        mime.put(".svg", "image/svg+xml");
        mime.put(".png", "image/png");
        mime.put(".jpg", "image/jpeg");
        mime.put(".jpeg", "image/jpeg");
        mime.put(".webp", "image/webp");
        mime.put(".ico", "image/x-icon");
        mime.put(".txt", "text/plain; charset=utf-8");
        mime.put(".woff2", "font/woff2");
        return mime;
    }

    private static String reasonPhrase(int status) {
        switch (status) {
            case 200: return "OK";
            case 201: return "Created";
            case 204: return "No Content";
            case 301: return "Moved Permanently";
            case 302: return "Found";
            case 304: return "Not Modified";
            case 400: return "Bad Request";
            case 401: return "Unauthorized";
            case 403: return "Forbidden";
            case 404: return "Not Found";
            case 409: return "Conflict";
            case 429: return "Too Many Requests";
            case 500: return "Internal Server Error";
            case 502: return "Bad Gateway";
            default: return "OK";
        }
    }

    private static String getHeader(List<Header> headers, String name) {
        StringBuilder joined = null;
        for (Header header : headers) {
            if (!header.name.equalsIgnoreCase(name)) continue;
            if (joined == null) joined = new StringBuilder(header.value);
            else joined.append(", ").append(header.value);
        }
        return joined == null ? null : joined.toString();
    }

    private static boolean startsWithIgnoreCase(String value, String prefix) {
        return value != null && value.regionMatches(true, 0, prefix, 0, prefix.length());
    }

    private static int indexOfIgnoreCase(String value, String needle) {
        int max = value.length() - needle.length();
        for (int i = 0; i <= max; i++) {
            if (value.regionMatches(true, i, needle, 0, needle.length())) return i;
        }
        return -1;
    }

    private static void closeQuietly(java.io.Closeable closeable) {
        if (closeable == null) return;
        try {
            closeable.close();
        } catch (IOException ignored) {
        }
    }

    private static void closeQuietly(Socket socket) {
        if (socket == null) return;
        try {
            socket.close();
        } catch (IOException ignored) {
        }
    }

    /** Stops accepting requests and closes all active loopback connections. */
    public void stop() {
        running = false;
        ServerSocket serverSocket = listener;
        listener = null;
        if (serverSocket != null) closeQuietly(serverSocket);
        for (Socket socket : new ArrayList<>(activeSockets)) {
            closeQuietly(socket);
        }
        activeSockets.clear();
        ExecutorService executor = pool;
        pool = null;
        if (executor != null) {
            executor.shutdownNow();
            try {
                executor.awaitTermination(200, TimeUnit.MILLISECONDS);
            } catch (InterruptedException ex) {
                Thread.currentThread().interrupt();
            }
        }
        Thread accept = acceptThread;
        acceptThread = null;
        if (accept != null && accept != Thread.currentThread()) {
            try {
                accept.join(200);
            } catch (InterruptedException ex) {
                Thread.currentThread().interrupt();
            }
        }
    }

    private static final class Header {
        final String name;
        final String value;

        Header(String name, String value) {
            this.name = name;
            this.value = value;
        }
    }

    /** Small buffered HTTP reader ported from the Windows wrapper. */
    private static final class HttpInput {
        private final InputStream stream;
        private final byte[] buffer = new byte[16384];
        private int position;
        private int length;

        HttpInput(InputStream stream) {
            this.stream = stream;
        }

        private int readByte() throws IOException {
            if (position >= length) {
                length = stream.read(buffer, 0, buffer.length);
                position = 0;
                if (length <= 0) {
                    length = 0;
                    return -1;
                }
            }
            return buffer[position++] & 0xff;
        }

        String readLine() throws IOException {
            ByteArrayOutputStream line = new ByteArrayOutputStream();
            boolean any = false;
            while (true) {
                int b = readByte();
                if (b < 0) break;
                any = true;
                if (b == '\n') break;
                if (b != '\r') line.write(b);
            }
            if (!any) return null;
            return new String(line.toByteArray(), StandardCharsets.ISO_8859_1);
        }

        String readHeaderBlock() throws IOException {
            ByteArrayOutputStream block = new ByteArrayOutputStream();
            int matched = 0;
            while (true) {
                int b = readByte();
                if (b < 0) return null;
                block.write(b);
                if (block.size() > 65536) {
                    throw new IOException("\u8bf7\u6c42\u5934\u8fc7\u5927");
                }
                if ((matched == 0 || matched == 2) && b == '\r') matched++;
                else if ((matched == 1 || matched == 3) && b == '\n') matched++;
                else matched = (b == '\r') ? 1 : 0;
                if (matched == 4) {
                    byte[] bytes = block.toByteArray();
                    return new String(bytes, 0, bytes.length - 4, StandardCharsets.ISO_8859_1);
                }
            }
        }

        byte[] readExact(int count) throws IOException {
            if (count < 0) return null;
            byte[] data = new byte[count];
            int offset = 0;
            while (offset < count) {
                if (position >= length) {
                    length = stream.read(buffer, 0, buffer.length);
                    position = 0;
                    if (length <= 0) return null;
                }
                int available = Math.min(count - offset, length - position);
                System.arraycopy(buffer, position, data, offset, available);
                position += available;
                offset += available;
            }
            return data;
        }
    }
}
