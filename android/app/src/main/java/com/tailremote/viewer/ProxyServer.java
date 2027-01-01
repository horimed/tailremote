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
import java.util.concurrent.atomic.AtomicInteger;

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
    private final AtomicInteger activeForwards = new AtomicInteger();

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
        BodyReader body = new BodyReader(input, headers);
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

    /**
     * Streaming request body reader: never buffers an entire upload in memory,
     * so WebView file uploads and clipboard downloads are safe on the Android
     * heap. Supports both Content-Length and Transfer-Encoding: chunked.
     */
    private static final class BodyReader {
        private final HttpInput input;
        private final boolean chunked;
        private long remaining;
        private long chunkRemaining;
        private boolean finished;

        BodyReader(HttpInput input, List<Header> headers) {
            this.input = input;
            String transferEncoding = getHeader(headers, "Transfer-Encoding");
            this.chunked = transferEncoding != null
                    && transferEncoding.toLowerCase(Locale.ROOT).contains("chunked");
            long length = 0;
            if (!chunked) {
                String contentLength = getHeader(headers, "Content-Length");
                if (contentLength != null) {
                    try {
                        long parsed = Long.parseLong(contentLength.trim());
                        if (parsed > 0) length = parsed;
                    } catch (NumberFormatException ignored) {
                        // Treat invalid content length as an empty body.
                    }
                }
            }
            this.remaining = length;
        }

        boolean isChunked() {
            return chunked;
        }

        long contentLength() {
            return chunked ? -1L : remaining;
        }

        boolean hasBody(String method) {
            return chunked || remaining > 0 || ViewerConfig.requestMayHaveBody(method);
        }

        int read(byte[] buffer, int offset, int length) throws IOException {
            if (finished) return -1;
            if (chunked) {
                if (chunkRemaining == 0) {
                    String line = input.readLine();
                    if (line == null) {
                        finished = true;
                        throw new IOException("Unexpected EOF in chunked request body");
                    }
                    while (line.isEmpty()) {
                        line = input.readLine();
                        if (line == null) {
                            finished = true;
                            throw new IOException("Unexpected EOF in chunked request body");
                        }
                    }
                    int semi = line.indexOf(';');
                    if (semi >= 0) line = line.substring(0, semi);
                    long size;
                    try {
                        size = Long.parseLong(line.trim(), 16);
                    } catch (NumberFormatException ex) {
                        finished = true;
                        throw new IOException("Invalid chunked request body");
                    }
                    if (size <= 0) {
                        while (true) {
                            String trailer = input.readLine();
                            if (trailer == null) {
                                finished = true;
                                throw new IOException("Unexpected EOF in chunked request body");
                            }
                            if (trailer.isEmpty()) break;
                        }
                        finished = true;
                        return -1;
                    }
                    chunkRemaining = size;
                }
                int want = (int) Math.min(length, chunkRemaining);
                int read = input.read(buffer, offset, want);
                if (read <= 0) {
                    finished = true;
                    throw new IOException("Unexpected EOF in chunked request body");
                }
                chunkRemaining -= read;
                if (chunkRemaining == 0) {
                    // Consume the CRLF that terminates each chunk; EOF here
                    // means the chunk was truncated.
                    String terminator = input.readLine();
                    if (terminator == null) {
                        finished = true;
                        throw new IOException("Unexpected EOF in chunked request body");
                    }
                }
                return read;
            }
            if (remaining <= 0) {
                finished = true;
                return -1;
            }
            int want = (int) Math.min(length, remaining);
            int read = input.read(buffer, offset, want);
            if (read <= 0) {
                remaining = 0;
                finished = true;
                throw new IOException("Unexpected EOF in request body");
            }
            remaining -= read;
            if (remaining == 0) finished = true;
            return read;
        }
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
                         List<Header> headers, BodyReader body) throws IOException {
        String url = targetOrigin + pathQuery;
        HttpURLConnection connection = null;
        boolean responseStarted = false;
        activeForwards.incrementAndGet();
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

            if (body.hasBody(method)) {
                connection.setDoOutput(true);
                if (body.isChunked()) {
                    connection.setChunkedStreamingMode(16384);
                } else {
                    connection.setFixedLengthStreamingMode(body.contentLength());
                }
                OutputStream requestBody = connection.getOutputStream();
                boolean completed = false;
                try {
                    byte[] buffer = new byte[16384];
                    int read;
                    while ((read = body.read(buffer, 0, buffer.length)) > 0) {
                        requestBody.write(buffer, 0, read);
                    }
                    requestBody.close();
                    completed = true;
                } finally {
                    if (!completed) {
                        // Abort the upstream socket without cleanly closing the
                        // streaming body so a truncated upload can never look
                        // like a complete chunked/Content-Length request.
                        connection.disconnect();
                    }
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
            activeForwards.decrementAndGet();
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
        stop(750L);
    }

    /**
     * Stops accepting new requests while giving in-flight forwarded requests
     * (notably the DELETE /api/sessions/{id} fired when the web viewer ends a
     * session) a short grace period to finish before sockets are force-closed.
     */
    public void stop(long forwardGraceMs) {
        ServerSocket serverSocket = listener;
        if (forwardGraceMs > 0 && serverSocket != null && !serverSocket.isClosed()) {
            // Keep the listener open during the grace window so a connection
            // that was just initiated by the web viewer (for example DELETE
            // /api/sessions/{id}) can still be accepted and forwarded.
            long start = System.currentTimeMillis();
            long deadline = start + forwardGraceMs;
            while (System.currentTimeMillis() < deadline) {
                // Always allow a brief settle window so a connection accepted
                // just before stop() can enter forward() before we close it.
                if (activeForwards.get() == 0 && System.currentTimeMillis() - start >= 150L) break;
                try {
                    Thread.sleep(20L);
                } catch (InterruptedException ex) {
                    Thread.currentThread().interrupt();
                    break;
                }
            }
        }
        running = false;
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

        int read(byte[] destination, int offset, int count) throws IOException {
            if (count <= 0) return 0;
            if (position >= length) {
                length = stream.read(buffer, 0, buffer.length);
                position = 0;
                if (length <= 0) {
                    length = 0;
                    return -1;
                }
            }
            int available = Math.min(count, length - position);
            System.arraycopy(buffer, position, destination, offset, available);
            position += available;
            return available;
        }
    }
}
