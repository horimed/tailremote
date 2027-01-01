package com.tailremote.viewer;

import java.security.SecureRandom;
import java.util.LinkedHashSet;
import java.util.Locale;
import java.util.Set;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Constants and pure-Java helpers shared by the Android viewer.
 *
 * <p>Connection parameters (Direct port 7444, fixed access code HORIMED) and
 * the target parser mirror {@code windows/viewer/Program.cs} so both wrappers
 * talk to the same TailRemote Direct host.
 */
public final class ViewerConfig {
    public static final int DIRECT_PORT = 7444;
    public static final String DIRECT_TOKEN = "HORIMED";
    public static final String TAILREMOTE_VERSION = "v2.5.1";
    public static final String POWERED_FOOTER =
            "Powered by TailRemote " + TAILREMOTE_VERSION + " \u00b7 Customized for HORIMED";

    public static final int CONNECT_TIMEOUT_SECONDS = 30;
    public static final long POLL_INTERVAL_MS = 500L;

    public static final String PREF_FILE = "TailRemoteViewer";
    public static final String PREF_LAST_HOST = "last-host";
    public static final String STATE_LAST_HOST = "last_host";
    public static final String STATE_STATUS = "login_status";
    public static final String STATE_WAS_WEB = "was_web";
    public static final String EXTRA_HOST = "host";
    public static final String EXTRA_AUTO = "auto";

    public static final String RETURN_PATH = "/__tailremote_viewer/return";
    public static final String RETURN_TOKEN_HEADER = "X-TailRemote-Viewer-Token";
    public static final String RETURN_TOKEN_JS_NAME = "__TAILREMOTE_VIEWER_RETURN_TOKEN__";
    public static final String ANDROID_VIEWER_JS_FLAG = "__TAILREMOTE_ANDROID_VIEWER__";
    public static final String JS_BRIDGE_NAME = "TailRemoteAndroid";

    private static final String CREDENTIALS_INCONSISTENT =
            "\u8fde\u63a5\u7801\u4e0e\u53d7\u63a7\u7aef\u4e0d\u4e00\u81f4\uff0c\u8bf7\u68c0\u67e5 viewer \u4e0e\u53d7\u63a7\u7aef\u7684\u56fa\u5b9a\u8fde\u63a5\u7801";

    private static final SecureRandom SECURE_RANDOM = new SecureRandom();
    private static final char[] HEX = "0123456789abcdef".toCharArray();
    private static final Pattern OBJECT_PATTERN = Pattern.compile("\\{([^{}]*)\\}");
    private static final Pattern ID_PATTERN = Pattern.compile("\"id\"\\s*:\\s*\"([^\"]+)\"");
    private static final Pattern CONNECTED_PATTERN =
            Pattern.compile("\"connectionState\"\\s*:\\s*\"connected\"");

    private ViewerConfig() {}

    /** Parsed target passed to the loopback proxy. */
    public static final class Target {
        public final String scheme;
        public final String host;
        public final int port;
        public final String hostPort;
        public final String origin;

        Target(String scheme, String host, int port) {
            this.scheme = scheme;
            this.host = host;
            this.port = port;
            this.hostPort = host + ":" + port;
            this.origin = scheme + "://" + hostPort;
        }

        /** Host label shown in connect progress, without the fixed port. */
        public String displayLabel() {
            return host;
        }
    }

    /**
     * Mirrors the Windows viewer's {@code ParseTarget}: accepts an IP/hostname,
     * optionally prefixed with http:// or https:// and optionally carrying a
     * port/path. The port is always forced to the fixed Direct port 7444.
     *
     * @throws IllegalArgumentException with a user-facing Chinese message
     */
    public static Target parseTarget(String input) {
        String raw = input == null ? "" : input.trim();
        if (raw.isEmpty()) {
            throw new IllegalArgumentException("\u8bf7\u8f93\u5165\u53d7\u63a7\u7aef\u5730\u5740");
        }
        String scheme = "http";
        if (regionMatchesIgnoreCase(raw, 0, "http://")) {
            raw = raw.substring(7);
        } else if (regionMatchesIgnoreCase(raw, 0, "https://")) {
            scheme = "https";
            raw = raw.substring(8);
        }
        int cut = firstIndexOfAny(raw, "/?#");
        if (cut >= 0) raw = raw.substring(0, cut);

        String host;
        if (raw.startsWith("[")) {
            int end = raw.indexOf(']');
            if (end < 0) {
                throw new IllegalArgumentException("\u5730\u5740\u683c\u5f0f\u4e0d\u6b63\u786e");
            }
            host = raw.substring(0, end + 1);
            if (end + 1 < raw.length() && raw.charAt(end + 1) == ':') {
                parsePort(raw.substring(end + 2));
            }
        } else {
            int colon = raw.lastIndexOf(':');
            if (colon > 0 && raw.indexOf(':') == colon) {
                host = raw.substring(0, colon);
                parsePort(raw.substring(colon + 1));
            } else {
                host = raw;
            }
        }
        if (host.isEmpty()) {
            throw new IllegalArgumentException("\u8bf7\u8f93\u5165\u53d7\u63a7\u7aef IP");
        }
        // Like the Windows wrapper, an explicit port is parsed for validation
        // and then ignored in favor of the fixed Direct port.
        int port = DIRECT_PORT;
        if (port > 65535) {
            throw new IllegalArgumentException("\u7aef\u53e3\u8d85\u51fa\u8303\u56f4");
        }
        return new Target(scheme, host, port);
    }

    private static void parsePort(String rawPort) {
        try {
            Integer.parseInt(rawPort);
        } catch (NumberFormatException ex) {
            throw new IllegalArgumentException("\u7aef\u53e3\u683c\u5f0f\u4e0d\u6b63\u786e");
        }
    }

    private static boolean regionMatchesIgnoreCase(String value, int offset, String prefix) {
        return value.length() - offset >= prefix.length()
                && value.regionMatches(true, offset, prefix, 0, prefix.length());
    }

    private static int firstIndexOfAny(String value, String chars) {
        int best = -1;
        for (int i = 0; i < chars.length(); i++) {
            int index = value.indexOf(chars.charAt(i));
            if (index >= 0 && (best < 0 || index < best)) best = index;
        }
        return best;
    }

    /** Path used by the web viewer to redeem the fixed Direct access code. */
    public static String connectPath() {
        return "/t/" + DIRECT_TOKEN;
    }

    /**
     * Extracts ids of connected sessions from {@code /api/status} JSON without
     * depending on Android's org.json parser (keeps this class testable on the
     * JVM and tolerant of field ordering).
     */
    public static Set<String> extractConnectedSessionIds(String json) {
        Set<String> ids = new LinkedHashSet<>();
        if (json == null || json.isEmpty()) return ids;
        Matcher objectMatcher = OBJECT_PATTERN.matcher(json);
        while (objectMatcher.find()) {
            String body = objectMatcher.group(1);
            if (!CONNECTED_PATTERN.matcher(body).find()) continue;
            Matcher idMatcher = ID_PATTERN.matcher(body);
            if (idMatcher.find()) ids.add(idMatcher.group(1));
        }
        return ids;
    }

    /** Generates a fresh 64-character lowercase hex return-to-login token. */
    public static String newReturnToken() {
        byte[] bytes = new byte[32];
        SECURE_RANDOM.nextBytes(bytes);
        char[] out = new char[bytes.length * 2];
        for (int i = 0; i < bytes.length; i++) {
            int value = bytes[i] & 0xff;
            out[i * 2] = HEX[value >>> 4];
            out[i * 2 + 1] = HEX[value & 0x0f];
        }
        return new String(out);
    }

    /**
     * Script injected into the served {@code index.html} before the web viewer
     * boots. It marks the Android wrapper (without claiming to be the Windows
     * wrapper, which selects desktop touch timings), passes the one-shot return
     * token, emits a one-shot first-frame notification, installs the Android
     * file-upload button in the clean top controls, and keeps a delayed
     * end-session bridge fallback behind the web viewer's return POST.
     */
    public static String buildInjectionScript(String returnToken) {
        String safeToken = returnToken == null ? "" : returnToken.replace("\\", "\\\\").replace("'", "\\'");
        StringBuilder sb = new StringBuilder(3600);
        sb.append("<style id=\"tailremote-android-scroll-lock\">")
                .append("html{width:100%!important;height:100%!important;margin:0!important;padding:0!important;")
                .append("overflow:hidden!important;overscroll-behavior:none!important;touch-action:none!important;}")
                .append("body{position:fixed!important;inset:0!important;width:100%!important;height:100%!important;")
                .append("min-width:0!important;min-height:0!important;margin:0!important;padding:0!important;")
                .append("overflow:hidden!important;overscroll-behavior:none!important;touch-action:none!important;")
                .append("-webkit-user-drag:none!important;}")
                .append("#viewer{position:fixed!important;inset:0!important;width:100%!important;height:100%!important;")
                .append("overflow:hidden!important;transform:none!important;translate:none!important;touch-action:none!important;}")
                .append("#stage{position:absolute!important;inset:0!important;overflow:hidden!important;touch-action:none!important;}")
                .append("#stage.desktopView.actualPixels{overflow:auto!important;touch-action:auto!important;-webkit-overflow-scrolling:touch!important;}")
                .append("#viewer *{-webkit-user-drag:none!important;}")
                .append("</style>")
                .append("<script>window.")
                .append(ANDROID_VIEWER_JS_FLAG)
                .append("=true;window.")
                .append(RETURN_TOKEN_JS_NAME)
                .append("='")
                .append(safeToken)
                .append("';(function(){")
                .append("function resetRootScroll(){try{")
                .append("if(window.scrollX||window.scrollY)window.scrollTo(0,0);")
                .append("var de=document.documentElement;")
                .append("if(de&&(de.scrollTop||de.scrollLeft)){de.scrollTop=0;de.scrollLeft=0;}")
                .append("var b=document.body;")
                .append("if(b&&(b.scrollTop||b.scrollLeft)){b.scrollTop=0;b.scrollLeft=0;}")
                .append("var st=document.getElementById('stage');")
                .append("if(st&&!st.classList.contains('actualPixels')&&(st.scrollTop||st.scrollLeft)){st.scrollTop=0;st.scrollLeft=0;}")
                .append("}catch(e){}}")
                .append("function elementOf(t){return t&&t.nodeType===1?t:(t&&t.parentElement?t.parentElement:null);}")
                .append("function isScrollableTarget(t){try{")
                .append("var el=elementOf(t);if(!el||!el.closest)return false;")
                .append("if(el.closest('dialog,input,textarea,select,#toolbar,#revealBar,#mouseDock'))return true;")
                .append("for(var depth=0;el&&depth<12;el=el.parentElement,depth++){")
                .append("if(el.id==='transferQueue'||(el.classList&&el.classList.contains('tqList')))return true;")
                .append("if(el===document.body||el===document.documentElement)break;")
                .append("var cs=null;try{cs=window.getComputedStyle(el);}catch(e){}if(!cs)continue;")
                .append("var oy=cs.overflowY||cs.overflow||'';var ox=cs.overflowX||cs.overflow||'';")
                .append("var canY=(oy==='auto'||oy==='scroll')&&el.scrollHeight>el.clientHeight+1;")
                .append("var canX=(ox==='auto'||ox==='scroll')&&el.scrollWidth>el.clientWidth+1;")
                .append("if(canY||canX)return true;}return false;}catch(e){return false;}}")
                .append("function isSelectableTarget(t){try{var el=elementOf(t);return Boolean(el&&el.closest&&el.closest('input,textarea,dialog'));}catch(e){return false;}}")
                .append("window.addEventListener('scroll',resetRootScroll,true);")
                .append("document.addEventListener('scroll',resetRootScroll,true);")
                .append("try{if(window.visualViewport)window.visualViewport.addEventListener('scroll',resetRootScroll,{passive:true});}catch(e){}")
                .append("window.addEventListener('resize',resetRootScroll);")
                .append("document.addEventListener('touchmove',function(e){if(isScrollableTarget(e.target))return;if(e.cancelable)e.preventDefault();},{passive:false,capture:true});")
                .append("document.addEventListener('gesturestart',function(e){if(!isScrollableTarget(e.target)&&e.cancelable)e.preventDefault();},{passive:false,capture:true});")
                .append("document.addEventListener('gesturechange',function(e){if(!isScrollableTarget(e.target)&&e.cancelable)e.preventDefault();},{passive:false,capture:true});")
                .append("document.addEventListener('gestureend',function(e){if(!isScrollableTarget(e.target)&&e.cancelable)e.preventDefault();},{passive:false,capture:true});")
                .append("document.addEventListener('dragstart',function(e){e.preventDefault();},true);")
                .append("document.addEventListener('selectstart',function(e){if(isSelectableTarget(e.target))return;if(e.cancelable)e.preventDefault();},true);")
                .append("resetRootScroll();var rootLockTimer=setInterval(resetRootScroll,500);")
                .append("function stopRootLockTimer(){if(rootLockTimer){clearInterval(rootLockTimer);rootLockTimer=0;}}")
                .append("window.addEventListener('pagehide',stopRootLockTimer);")
                .append("window.addEventListener('beforeunload',stopRootLockTimer);")
                .append("var readySent=false;")
                .append("function notifyReady(){if(readySent)return;readySent=true;try{if(window.")
                .append(JS_BRIDGE_NAME)
                .append("&&window.")
                .append(JS_BRIDGE_NAME)
                .append(".onRemoteFirstFrame)window.")
                .append(JS_BRIDGE_NAME)
                .append(".onRemoteFirstFrame();}catch(e){}}")
                .append("function watch(){var v=document.getElementById('screen');if(!v)return;")
                .append("function check(){if(!readySent&&v.videoWidth>0&&!v.paused)notifyReady();}")
                .append("v.addEventListener('playing',check);v.addEventListener('loadeddata',check);")
                .append("v.addEventListener('loadedmetadata',check);")
                .append("var timer=setInterval(function(){check();if(readySent)clearInterval(timer);},250);check();}")
                .append("if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',watch);else watch();")
                .append("function installUploadButton(){")
                .append("if(document.getElementById('androidUpload'))return;")
                .append("var host=document.getElementById('cleanTopControls');if(!host)return;")
                .append("var btn=document.createElement('button');btn.id='androidUpload';btn.type='button';")
                .append("btn.title='上传文件';btn.setAttribute('aria-label','上传文件');btn.textContent='上传';")
                .append("btn.style.cssText='display:inline-flex;align-items:center;justify-content:center;")
                .append("height:32px;padding:0 12px;border:1px solid rgba(255,255,255,.22);border-radius:999px;")
                .append("background:rgba(18,18,22,.58);color:#fff;font:inherit;font-size:13px;line-height:1;")
                .append("cursor:pointer;touch-action:manipulation;';")
                .append("btn.addEventListener('click',function(e){e.preventDefault();e.stopPropagation();")
                .append("try{if(window.")
                .append(JS_BRIDGE_NAME)
                .append("&&window.")
                .append(JS_BRIDGE_NAME)
                .append(".pickAndUploadFiles)window.")
                .append(JS_BRIDGE_NAME)
                .append(".pickAndUploadFiles();}catch(err){}});")
                .append("host.appendChild(btn);}")
                .append("if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',installUploadButton);else installUploadButton();")
                .append("document.addEventListener('click',function(e){")
                .append("var b=e.target&&e.target.closest?e.target.closest('#endRemote'):null;")
                .append("if(!b||b.classList.contains('is-reconnect'))return;")
                .append("setTimeout(function(){try{if(window.")
                .append(JS_BRIDGE_NAME)
                .append("&&window.")
                .append(JS_BRIDGE_NAME)
                .append(".onEndSessionFallback)window.")
                .append(JS_BRIDGE_NAME)
                .append(".onEndSessionFallback();}catch(err){}},1500);},true);")
                .append("})();</script>");
        return sb.toString();
    }

    /** Returns the localized message used when the host rejects the access code. */
    public static String credentialsInconsistentMessage() {
        return CREDENTIALS_INCONSISTENT;
    }

    /** Replaces target origin prefixes in redirect Location headers. */
    public static String rewriteLocation(String location, String targetOrigin, String localOrigin) {
        if (location == null) return null;
        if (regionMatchesIgnoreCase(location, 0, targetOrigin)) {
            return localOrigin + location.substring(targetOrigin.length());
        }
        return location;
    }

    /** Lower-case quick helper for HTTP header comparisons. */
    public static boolean equalsIgnoreCase(String a, String b) {
        return a == null ? b == null : a.equalsIgnoreCase(b);
    }

    /** True for methods that may carry a request body. */
    public static boolean requestMayHaveBody(String method) {
        String upper = method == null ? "" : method.toUpperCase(Locale.ROOT);
        return upper.equals("POST") || upper.equals("PUT") || upper.equals("PATCH");
    }
}
