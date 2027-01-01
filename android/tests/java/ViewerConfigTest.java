import com.tailremote.viewer.ViewerConfig;

import java.util.Set;

/** Pure-JVM checks for target parsing and status/session helpers. */
public final class ViewerConfigTest {
    public static void main(String[] args) {
        testParseTarget();
        testParseErrors();
        testConnectConstants();
        testExtractConnectedSessions();
        testReturnToken();
        testLocationRewrite();
        System.out.println("ViewerConfigTest: all checks passed");
    }

    private static void testParseTarget() {
        ViewerConfig.Target plain = ViewerConfig.parseTarget("192.168.1.10");
        check(plain.scheme.equals("http"), "default scheme http");
        check(plain.host.equals("192.168.1.10"), "plain host");
        check(plain.port == 7444, "fixed port");
        check(plain.hostPort.equals("192.168.1.10:7444"), "hostPort");
        check(plain.origin.equals("http://192.168.1.10:7444"), "origin");
        check(plain.displayLabel().equals("192.168.1.10"), "display label lacks port");

        ViewerConfig.Target withExtras = ViewerConfig.parseTarget("  192.168.1.10:9999/some/path?x=1#frag  ");
        check(withExtras.port == 7444, "explicit port ignored");
        check(withExtras.host.equals("192.168.1.10"), "path stripped");
        check(withExtras.origin.equals("http://192.168.1.10:7444"), "origin uses fixed port");

        ViewerConfig.Target https = ViewerConfig.parseTarget("https://example.tailnet.ts.net:7444/display/1");
        check(https.scheme.equals("https"), "https preserved");
        check(https.host.equals("example.tailnet.ts.net"), "host with https");
        check(https.origin.equals("https://example.tailnet.ts.net:7444"), "https origin");

        ViewerConfig.Target ipv6 = ViewerConfig.parseTarget("[::1]:1234");
        check(ipv6.host.equals("[::1]"), "ipv6 brackets kept");
        check(ipv6.hostPort.equals("[::1]:7444"), "ipv6 fixed port");
        check(ipv6.origin.equals("http://[::1]:7444"), "ipv6 origin");

        ViewerConfig.Target upper = ViewerConfig.parseTarget("HTTP://Host.Lan/path");
        check(upper.scheme.equals("http"), "case-insensitive scheme");
        check(upper.host.equals("Host.Lan"), "host preserved");
    }

    private static void testParseErrors() {
        expectParseError("", "\u8bf7\u8f93\u5165\u53d7\u63a7\u7aef\u5730\u5740");
        expectParseError("   ", "\u8bf7\u8f93\u5165\u53d7\u63a7\u7aef\u5730\u5740");
        expectParseError("[::1", "\u5730\u5740\u683c\u5f0f\u4e0d\u6b63\u786e");
        expectParseError("host:abc", "\u7aef\u53e3\u683c\u5f0f\u4e0d\u6b63\u786e");
        expectParseError("[::1]:abc", "\u7aef\u53e3\u683c\u5f0f\u4e0d\u6b63\u786e");
        expectParseError("http:///path", "\u8bf7\u8f93\u5165\u53d7\u63a7\u7aef IP");
    }

    private static void expectParseError(String input, String expected) {
        try {
            ViewerConfig.parseTarget(input);
            throw new AssertionError("Expected parse error for: " + input);
        } catch (IllegalArgumentException ex) {
            check(expected.equals(ex.getMessage()),
                    "error message for '" + input + "' was '" + ex.getMessage() + "'");
        }
    }

    private static void testConnectConstants() {
        check(ViewerConfig.DIRECT_PORT == 7444, "fixed Direct port");
        check(ViewerConfig.DIRECT_TOKEN.equals("HORIMED"), "fixed access code");
        check(ViewerConfig.connectPath().equals("/t/HORIMED"), "connect path");
        check(ViewerConfig.POWERED_FOOTER.contains("v2.5.1"), "footer version");
        check(ViewerConfig.POWERED_FOOTER.contains("Customized for HORIMED"), "footer branding");
        check(ViewerConfig.credentialsInconsistentMessage().contains("HORIMED")
                || ViewerConfig.credentialsInconsistentMessage().contains("viewer"), "auth message");
    }

    private static void testExtractConnectedSessions() {
        String status = "{\"name\":\"host\",\"sessions\":["
                + "{\"id\":\"s1\",\"direct\":true,\"connectionState\":\"connected\"},"
                + "{\"connectionState\":\"connecting\",\"direct\":true,\"id\":\"s2\"},"
                + "{\"connectionState\":\"connected\",\"direct\":false,\"id\":\"s3\"}"
                + "],\"update\":{\"current\":\"v2.6.0\"}}";
        Set<String> ids = ViewerConfig.extractConnectedSessionIds(status);
        check(ids.size() == 2, "two connected sessions");
        check(ids.contains("s1"), "s1 extracted");
        check(ids.contains("s3"), "s3 extracted with reordered fields");
        check(!ids.contains("s2"), "connecting session excluded");
        check(ViewerConfig.extractConnectedSessionIds("{\"sessions\":[]}").isEmpty(), "empty sessions");
        check(ViewerConfig.extractConnectedSessionIds(null).isEmpty(), "null status");
    }

    private static void testReturnToken() {
        String first = ViewerConfig.newReturnToken();
        String second = ViewerConfig.newReturnToken();
        check(first.matches("[0-9a-f]{64}"), "token is 64 lowercase hex chars");
        check(!first.equals(second), "tokens are fresh");
        String script = ViewerConfig.buildInjectionScript(first);
        check(script.contains("window.__TAILREMOTE_ANDROID_VIEWER__=true"), "android flag injected");
        check(!script.contains("__TAILREMOTE_WINDOWS_VIEWER__"), "not marked as Windows wrapper");
        check(script.contains("window.__TAILREMOTE_VIEWER_RETURN_TOKEN__='" + first + "'"),
                "return token injected");
        check(script.contains("TailRemoteAndroid"), "JS bridge referenced");
        check(script.contains("onRemoteFirstFrame"), "first-frame hook");
        check(script.contains("onEndSessionFallback"), "delayed end-session fallback hook");
        check(!script.contains(".onEndSession)"), "no immediate end-session bridge call");
        check(script.contains("#endRemote"), "hooks end button");
        check(script.contains("1500"), "end-session fallback is delayed");
        check(script.contains("setInterval"), "first-frame poll fallback present");
        check(script.contains("androidUpload"), "Android upload button installed");
        check(script.contains("pickAndUploadFiles"), "upload picker bridge referenced");
        check(script.contains("cleanTopControls"), "upload button mounted in clean controls");
        check(script.contains("tailremote-android-scroll-lock"), "scroll lock style injected");
        check(script.contains("position:fixed!important"), "root body locked fixed");
        check(script.contains("overflow:hidden!important"), "root overflow hidden");
        check(script.contains("overscroll-behavior:none!important"), "root overscroll disabled");
        check(script.contains("touch-action:none!important"), "root touch-action none");
        check(script.contains("window.scrollTo(0,0)"), "root scroll reset guard");
        check(script.contains("resetRootScroll"), "root scroll reset listener");
        check(script.contains("touchmove"), "document touchmove capture guard");
        check(script.contains("preventDefault"), "touchmove default prevented");
        check(script.contains("gesturestart") && script.contains("gesturechange"),
                "gesture default guards");
        check(script.contains("isScrollableTarget"), "dialog/input scroll exceptions preserved");
        check(script.contains("transferQueue") && script.contains("tqList"),
                "transfer queue scroll whitelist present");
        check(script.contains("getComputedStyle") && script.contains("overflowY")
                && script.contains("scrollHeight") && script.contains("scrollWidth"),
                "generic scrollable ancestor detection present");
        check(script.contains("#stage.desktopView.actualPixels{overflow:auto!important;touch-action:auto!important"),
                "actualPixels keeps overflow auto and touch-action auto");
        check(script.contains("isSelectableTarget") && script.contains("closest('input,textarea,dialog')"),
                "dialog text selection exempted");
        check(script.contains("var rootLockTimer=setInterval(resetRootScroll,500)")
                && script.contains("clearInterval(rootLockTimer)")
                && script.contains("addEventListener('pagehide',stopRootLockTimer)")
                && script.contains("addEventListener('beforeunload',stopRootLockTimer)"),
                "root scroll timer cleaned up on pagehide/beforeunload");
        check(script.contains("dragstart") && script.contains("selectstart"),
                "drag/selection guards");
    }

    private static void testLocationRewrite() {
        check(ViewerConfig.rewriteLocation("http://10.0.0.2:7444/a?b=1",
                        "http://10.0.0.2:7444", "http://127.0.0.1:7991")
                        .equals("http://127.0.0.1:7991/a?b=1"), "absolute location rewritten");
        check(ViewerConfig.rewriteLocation("/display/1", "http://10.0.0.2:7444",
                        "http://127.0.0.1:7991").equals("/display/1"), "relative location kept");
        check(ViewerConfig.rewriteLocation(null, "a", "b") == null, "null location");
    }

    private static void check(boolean condition, String message) {
        if (!condition) throw new AssertionError(message);
    }
}
