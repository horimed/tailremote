import com.tailremote.viewer.TransferUtils;

import java.io.ByteArrayInputStream;

/** Pure-JVM checks for download filename parsing and upload header encoding. */
public final class TransferUtilsTest {
    public static void main(String[] args) throws Exception {
        testContentDisposition();
        testSanitize();
        testHeaderEncoding();
        testBoundedReadAndMime();
        System.out.println("TransferUtilsTest: all checks passed");
    }

    private static void testContentDisposition() {
        check("report.pdf".equals(TransferUtils.parseContentDispositionFilename(
                "attachment; filename=\"report.pdf\"")), "quoted filename");
        check("a b.txt".equals(TransferUtils.parseContentDispositionFilename(
                "attachment; filename=a b.txt")), "unquoted filename");
        check("中文.txt".equals(TransferUtils.parseContentDispositionFilename(
                "attachment; filename=\"fallback.txt\"; filename*=UTF-8''%E4%B8%AD%E6%96%87.txt")),
                "RFC 5987 filename* preferred");
        check("a\"b.txt".equals(TransferUtils.parseContentDispositionFilename(
                "attachment; filename=\"a\\\"b.txt\"")), "escaped quote");
        check(TransferUtils.parseContentDispositionFilename(null) == null, "null header");
        check(TransferUtils.parseContentDispositionFilename("attachment") == null, "no filename");
    }

    private static void testSanitize() {
        check("passwd".equals(TransferUtils.sanitizeFilename("../../passwd", "fallback")),
                "path traversal reduced to basename");
        check("y.txt".equals(TransferUtils.sanitizeFilename("../x\\y.txt", "f")),
                "backslash traversal reduced to basename");
        check(!TransferUtils.sanitizeFilename("../x\\y.txt", "f").contains("/"), "no slash");
        check(!TransferUtils.sanitizeFilename("../x\\y.txt", "f").contains("\\"), "no backslash");
        check("name".equals(TransferUtils.sanitizeFilename("name...   ", "f")), "trailing dots/spaces");
        check("fallback".equals(TransferUtils.sanitizeFilename("   ", "fallback")), "empty uses fallback");
        check("fallback".equals(TransferUtils.sanitizeFilename("..", "fallback")), "dotdot uses fallback");
        check(TransferUtils.sanitizeFilename("a\u0000b\u0007c", "f").indexOf('\0') < 0,
                "control chars removed");
        check(TransferUtils.sanitizeFilename(repeat("a", 400), "f").length() <= 180,
                "filename length bounded");
        check("y.txt".equals(TransferUtils.sanitizeFilename("x/y.txt", "f")), "separator drops prefix");

        String asciiLong = TransferUtils.sanitizeFilename(repeat("a", 300) + ".pdf", "f");
        check(asciiLong.endsWith(".pdf"), "ASCII truncation preserves extension");
        check(TransferUtils.utf8Length(asciiLong) <= 180, "ASCII truncation UTF-8 byte budget");
        check(asciiLong.length() == 180, "ASCII 176 + .pdf = 180 chars");

        String unicodeBase = repeat("中", 50) + repeat("\uD83D\uDE00", 20);
        String unicodeName = TransferUtils.sanitizeFilename(unicodeBase + ".txt", "f");
        check(unicodeName.endsWith(".txt"), "UTF-8 truncation preserves extension");
        check(TransferUtils.utf8Length(unicodeName) <= 180, "UTF-8 truncation byte budget");
        check(!unicodeName.equals(unicodeBase + ".txt"), "UTF-8 filename actually truncated");
        check(hasBalancedSurrogates(unicodeName), "UTF-8 truncation does not split surrogate pair");
        check(unicodeName.equals(new String(unicodeName.getBytes(java.nio.charset.StandardCharsets.UTF_8),
                java.nio.charset.StandardCharsets.UTF_8)), "UTF-8 filename remains valid UTF-8");
        check(unicodeName.length() < 70, "Chinese/emoji truncated by bytes before char limit");

        String noExt = TransferUtils.sanitizeFilename(repeat("中", 100), "f");
        check(TransferUtils.utf8Length(noExt) <= 180 && hasBalancedSurrogates(noExt),
                "no-extension UTF-8 truncation safe");
    }

    private static boolean hasBalancedSurrogates(String value) {
        for (int i = 0; i < value.length(); i++) {
            char c = value.charAt(i);
            if (Character.isHighSurrogate(c)) {
                if (i + 1 >= value.length() || !Character.isLowSurrogate(value.charAt(i + 1))) return false;
                i++;
            } else if (Character.isLowSurrogate(c)) {
                return false;
            }
        }
        return true;
    }

    private static void testHeaderEncoding() {
        check("hello%20world.txt".equals(TransferUtils.encodeFilenameHeader("hello world.txt")),
                "space encoded");
        check("%E4%B8%AD%E6%96%87%20a%2Bb.txt".equals(
                TransferUtils.encodeFilenameHeader("中文 a+b.txt")), "UTF-8 percent encoding");
        check("A-z_0.9!~*'()".equals(TransferUtils.encodeFilenameHeader("A-z_0.9!~*'()")),
                "safe characters preserved");
        check("".equals(TransferUtils.encodeFilenameHeader(null)), "null encoded empty");
    }

    private static void testBoundedReadAndMime() throws Exception {
        String text = TransferUtils.readBounded(
                new ByteArrayInputStream("0123456789".getBytes(java.nio.charset.StandardCharsets.UTF_8)), 4);
        check("0123".equals(text), "bounded read truncates");
        check("application/octet-stream".equals(TransferUtils.normalizeMime(null)), "null mime fallback");
        check("text/plain".equals(TransferUtils.normalizeMime(" Text/Plain ")), "mime normalized");
    }

    private static String repeat(String value, int count) {
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < count; i++) sb.append(value);
        return sb.toString();
    }

    private static void check(boolean condition, String message) {
        if (!condition) throw new AssertionError(message);
    }
}
