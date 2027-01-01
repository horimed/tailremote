package com.tailremote.viewer;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.Locale;

/** Pure-Java helpers for file download names and upload headers. */
public final class TransferUtils {
    private TransferUtils() {}

    /**
     * Parses a Content-Disposition header, preferring RFC 5987
     * {@code filename*=UTF-8''...} over the ASCII {@code filename=...}.
     */
    public static String parseContentDispositionFilename(String header) {
        if (header == null || header.isEmpty()) return null;
        String extended = findParameter(header, "filename*");
        if (extended != null) {
            String value = unquote(extended.trim());
            int separator = value.indexOf("''");
            if (separator >= 0) {
                value = value.substring(separator + 2);
            } else {
                int first = value.indexOf('\'');
                int second = first >= 0 ? value.indexOf('\'', first + 1) : -1;
                if (second >= 0) value = value.substring(second + 1);
            }
            String decoded = percentDecode(value);
            if (decoded != null && !decoded.isEmpty()) return decoded;
        }
        String plain = findParameter(header, "filename");
        if (plain != null) {
            String value = unquote(plain.trim());
            if (!value.isEmpty()) return value;
        }
        return null;
    }

    private static String findParameter(String header, String wanted) {
        int start = 0;
        int length = header.length();
        while (start <= length) {
            int end = start;
            boolean quoted = false;
            while (end < length) {
                char c = header.charAt(end);
                if (c == '"' && (end == 0 || header.charAt(end - 1) != '\\')) {
                    quoted = !quoted;
                } else if (c == ';' && !quoted) {
                    break;
                }
                end++;
            }
            String part = header.substring(start, end).trim();
            int equals = part.indexOf('=');
            if (equals > 0) {
                String key = part.substring(0, equals).trim();
                if (key.equalsIgnoreCase(wanted)) {
                    return part.substring(equals + 1).trim();
                }
            }
            if (end >= length) break;
            start = end + 1;
        }
        return null;
    }

    private static String unquote(String value) {
        if (value.length() >= 2 && value.startsWith("\"") && value.endsWith("\"")) {
            value = value.substring(1, value.length() - 1);
        }
        StringBuilder out = new StringBuilder(value.length());
        for (int i = 0; i < value.length(); i++) {
            char c = value.charAt(i);
            if (c == '\\' && i + 1 < value.length()) {
                out.append(value.charAt(++i));
            } else {
                out.append(c);
            }
        }
        return out.toString();
    }

    private static String percentDecode(String value) {
        try {
            return java.net.URLDecoder.decode(value.replace("+", "%2B"), "UTF-8");
        } catch (Exception ex) {
            return null;
        }
    }

    /**
     * Sanitizes a download filename: no path separators/control characters,
     * no trailing dots/spaces, bounded length, and a fallback when empty.
     */
    public static String sanitizeFilename(String name, String fallback) {
        String candidate = name == null ? "" : name.trim();
        // Drop any directory components supplied by a remote header/value.
        int separator = Math.max(candidate.lastIndexOf('/'), candidate.lastIndexOf('\\'));
        if (separator >= 0) candidate = candidate.substring(separator + 1);
        StringBuilder cleaned = new StringBuilder(candidate.length());
        for (int i = 0; i < candidate.length(); i++) {
            char c = candidate.charAt(i);
            if (c == '\0' || c < 0x20 || c == 0x7f) {
                cleaned.append('_');
            } else {
                cleaned.append(c);
            }
        }
        String value = cleaned.toString();
        while (value.endsWith(".") || value.endsWith(" ")) {
            value = value.substring(0, value.length() - 1);
        }
        if (value.isEmpty() || value.equals(".") || value.equals("..")) {
            value = fallback != null ? fallback : "tailremote-file";
        }
        return truncateUtf8PreservingExtension(value, 180);
    }

    /**
     * Truncates a filename to a UTF-8 byte budget while preserving its
     * extension and never splitting a surrogate pair (or multi-byte sequence).
     */
    private static String truncateUtf8PreservingExtension(String value, int maxBytes) {
        if (utf8Length(value) <= maxBytes) return value;
        String base = value;
        String extension = "";
        int dot = value.lastIndexOf('.');
        if (dot > 0 && dot < value.length() - 1) {
            String candidate = value.substring(dot);
            if (utf8Length(candidate) <= maxBytes / 2) {
                base = value.substring(0, dot);
                extension = candidate;
            }
        }
        int budget = maxBytes - utf8Length(extension);
        if (budget < 1) budget = 1;
        String truncatedBase = truncateUtf8(base, budget);
        String result = truncatedBase + extension;
        if (utf8Length(result) > maxBytes) {
            result = truncateUtf8(base, maxBytes);
        }
        return result;
    }

    private static String truncateUtf8(String value, int maxBytes) {
        int bytes = 0;
        int index = 0;
        while (index < value.length()) {
            int codePoint = value.codePointAt(index);
            int charCount = Character.charCount(codePoint);
            int codePointBytes = utf8Bytes(codePoint);
            if (bytes + codePointBytes > maxBytes) break;
            bytes += codePointBytes;
            index += charCount;
        }
        return value.substring(0, index);
    }

    public static int utf8Length(String value) {
        if (value == null) return 0;
        int bytes = 0;
        int index = 0;
        while (index < value.length()) {
            int codePoint = value.codePointAt(index);
            bytes += utf8Bytes(codePoint);
            index += Character.charCount(codePoint);
        }
        return bytes;
    }

    private static int utf8Bytes(int codePoint) {
        if (codePoint <= 0x7F) return 1;
        if (codePoint <= 0x7FF) return 2;
        if (codePoint <= 0xFFFF) return 3;
        return 4;
    }

    /**
     * Percent-encodes a filename for the X-Filename upload header using the
     * same character set as JavaScript encodeURIComponent.
     */
    public static String encodeFilenameHeader(String value) {
        if (value == null) return "";
        byte[] bytes = value.getBytes(StandardCharsets.UTF_8);
        StringBuilder out = new StringBuilder(bytes.length * 2);
        for (byte raw : bytes) {
            int b = raw & 0xff;
            char c = (char) b;
            boolean safe = (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z')
                    || (c >= '0' && c <= '9') || "-_.!~*'()".indexOf(c) >= 0;
            if (safe) {
                out.append(c);
            } else {
                out.append('%');
                out.append(Character.toUpperCase(Character.forDigit((b >>> 4) & 0xf, 16)));
                out.append(Character.toUpperCase(Character.forDigit(b & 0xf, 16)));
            }
        }
        return out.toString();
    }

    /** Returns a bounded file name suitable for diagnostics logging. */
    public static String safeNameForLog(String name) {
        String value = sanitizeFilename(name, "file");
        return value.length() <= 80 ? value : value.substring(0, 77) + "...";
    }

    /** Reads at most {@code limit} bytes into a string (used for error bodies). */
    public static String readBounded(java.io.InputStream in, int limit) throws IOException {
        if (in == null) return "";
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] buffer = new byte[4096];
        int total = 0;
        int read;
        while ((read = in.read(buffer)) > 0) {
            int take = Math.min(read, limit - total);
            if (take > 0) out.write(buffer, 0, take);
            total += read;
            if (total >= limit) break;
        }
        return new String(out.toByteArray(), StandardCharsets.UTF_8).trim();
    }

    /** Lower-case helper for MIME comparisons. */
    public static String normalizeMime(String mime) {
        if (mime == null || mime.trim().isEmpty()) return "application/octet-stream";
        return mime.trim().toLowerCase(Locale.ROOT);
    }
}
