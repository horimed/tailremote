package com.tailremote.viewer;

import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.ActivityInfo;
import android.content.pm.ApplicationInfo;
import android.graphics.Color;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.view.WindowManager;
import android.view.inputmethod.EditorInfo;
import android.view.inputmethod.InputMethodManager;
import android.webkit.ConsoleMessage;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.webkit.PermissionRequest;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.ImageButton;
import android.widget.ImageView;
import android.widget.TextView;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.Collections;
import java.util.LinkedHashSet;
import java.util.Locale;
import java.util.Set;

/**
 * Single-Activity Android viewer aligned with windows/viewer:
 *
 * <ul>
 *   <li>HORIMED login page (IP input, fixed Direct port 7444 and code HORIMED,
 *       remembered last host, connect progress/errors, quit button).</li>
 *   <li>Embedded web viewer served through a loopback proxy, showing the live
 *       remote desktop with the web viewer's touch/mouse/keyboard/input,
 *       stream controls, clipboard and file transfer support.</li>
 *   <li>Landscape-only, fullscreen immersive presentation from launch, robust
 *       against rotation/configuration changes and focus loss.</li>
 *   <li>Session watcher (like the Windows viewer) plus first-frame bridge so
 *       the login screen hides only once the remote session is established,
 *       and returns when the user ends the session via the web UI.</li>
 * </ul>
 */
public class MainActivity extends Activity {
    private static final int TONE_NORMAL = 0;
    private static final int TONE_SUCCESS = 1;
    private static final int TONE_WARNING = 2;
    private static final int TONE_ERROR = 3;

    private FrameLayout root;
    private WebView webView;
    private FrameLayout loginOverlay;
    private ImageView logoView;
    private FrameLayout inputPanel;
    private EditText hostInput;
    private ImageButton connectButton;
    private TextView statusLabel;
    private TextView poweredLabel;
    private ImageButton quitButton;

    private SharedPreferences prefs;
    private Handler mainHandler;
    private ProxyServer proxyServer;
    private int connectGeneration = 0;
    private boolean connecting = false;
    private boolean webActive = false;
    private boolean destroyed = false;
    private String autoHost;
    private boolean autoConnect;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        // Lock the Activity to landscape immediately at launch; the manifest
        // also declares android:screenOrientation="landscape" for the window
        // manager's pre-create orientation decision.
        setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_LANDSCAPE);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        mainHandler = new Handler(Looper.getMainLooper());
        prefs = getSharedPreferences(ViewerConfig.PREF_FILE, MODE_PRIVATE);

        setContentView(R.layout.activity_viewer);
        bindViews();
        configureWindow();
        configureWebView();
        configureLoginUi();
        applyImmersiveMode();

        String initialHost = "";
        String restoredStatus = "";
        if (savedInstanceState != null) {
            initialHost = savedInstanceState.getString(ViewerConfig.STATE_LAST_HOST, "");
            boolean wasWeb = savedInstanceState.getBoolean(ViewerConfig.STATE_WAS_WEB, false);
            restoredStatus = wasWeb ? "" : savedInstanceState.getString(ViewerConfig.STATE_STATUS, "");
        } else {
            readIntentExtras(getIntent());
            initialHost = autoHost != null ? autoHost : prefs.getString(ViewerConfig.PREF_LAST_HOST, "");
        }
        hostInput.setText(initialHost);
        poweredLabel.setText(ViewerConfig.POWERED_FOOTER);
        if (restoredStatus != null && !restoredStatus.isEmpty()) {
            setStatus(restoredStatus, TONE_NORMAL);
        } else {
            setStatus("", TONE_NORMAL);
        }
        updatePlaceholder();
        loginOverlay.requestFocus();

        root.post(() -> {
            if (destroyed) return;
            layoutLoginPage();
            if (savedInstanceState == null && autoConnect
                    && !hostInput.getText().toString().trim().isEmpty()) {
                connect();
            }
        });
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        if (webActive || connecting) return;
        readIntentExtras(intent);
        if (autoHost != null) {
            hostInput.setText(autoHost);
            updatePlaceholder();
        }
        if (autoConnect && !hostInput.getText().toString().trim().isEmpty()) {
            connect();
        }
    }

    private void readIntentExtras(Intent intent) {
        autoHost = null;
        autoConnect = false;
        if (intent == null) return;
        String host = intent.getStringExtra(ViewerConfig.EXTRA_HOST);
        if (host != null && !host.trim().isEmpty()) autoHost = host.trim();
        autoConnect = intent.getBooleanExtra(ViewerConfig.EXTRA_AUTO, false);
    }

    private void bindViews() {
        root = findViewById(R.id.viewerRoot);
        webView = findViewById(R.id.webView);
        loginOverlay = findViewById(R.id.loginOverlay);
        logoView = findViewById(R.id.logoView);
        inputPanel = findViewById(R.id.inputPanel);
        hostInput = findViewById(R.id.hostInput);
        connectButton = findViewById(R.id.connectButton);
        statusLabel = findViewById(R.id.statusLabel);
        poweredLabel = findViewById(R.id.poweredLabel);
        quitButton = findViewById(R.id.quitButton);
        loginOverlay.addOnLayoutChangeListener((v, left, top, right, bottom,
                                               oldLeft, oldTop, oldRight, oldBottom) ->
                layoutLoginPage());
    }

    private void configureWindow() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            WindowManager.LayoutParams attrs = getWindow().getAttributes();
            attrs.layoutInDisplayCutoutMode =
                    WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES;
            getWindow().setAttributes(attrs);
        }
    }

    private void configureWebView() {
        if ((getApplicationInfo().flags & ApplicationInfo.FLAG_DEBUGGABLE) != 0) {
            WebView.setWebContentsDebuggingEnabled(true);
        }
        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setMediaPlaybackRequiresUserGesture(false);
        settings.setJavaScriptCanOpenWindowsAutomatically(false);
        settings.setSupportMultipleWindows(false);
        settings.setUseWideViewPort(true);
        settings.setLoadWithOverviewMode(false);
        settings.setBuiltInZoomControls(false);
        settings.setDisplayZoomControls(false);
        settings.setSupportZoom(false);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setCacheMode(WebSettings.LOAD_NO_CACHE);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE);
        webView.setBackgroundColor(Color.BLACK);
        webView.setOverScrollMode(View.OVER_SCROLL_NEVER);
        webView.setHorizontalScrollBarEnabled(false);
        webView.setVerticalScrollBarEnabled(false);
        webView.setFocusable(true);
        webView.setFocusableInTouchMode(true);
        webView.addJavascriptInterface(new AndroidBridge(), ViewerConfig.JS_BRIDGE_NAME);

        CookieManager cookieManager = CookieManager.getInstance();
        cookieManager.setAcceptCookie(true);

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                return handleNavigation(request != null && request.getUrl() != null
                        ? request.getUrl().toString() : null);
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, String url) {
                return handleNavigation(url);
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                if (request != null && request.isForMainFrame()) {
                    ViewerLog.write(MainActivity.this,
                            "Main frame error: " + (error != null ? error.getDescription() : "unknown"));
                }
            }
        });

        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onPermissionRequest(PermissionRequest request) {
                // The viewer only receives media; camera/microphone access is
                // never required by the remote desktop client.
                if (request != null) request.deny();
            }

            @Override
            public boolean onConsoleMessage(ConsoleMessage consoleMessage) {
                if (consoleMessage != null
                        && consoleMessage.messageLevel() == ConsoleMessage.MessageLevel.ERROR) {
                    ViewerLog.write(MainActivity.this,
                            "WebView console: " + consoleMessage.message());
                }
                return true;
            }
        });
    }

    private boolean handleNavigation(String url) {
        if (url == null) return true;
        if (url.startsWith("about:blank") || url.startsWith("blob:") || url.startsWith("data:")) {
            return false;
        }
        ProxyServer server = proxyServer;
        String localOrigin = server != null ? server.getLocalOrigin() : null;
        if (localOrigin != null
                && (url.equals(localOrigin) || url.startsWith(localOrigin + "/")
                    || url.startsWith(localOrigin + "?"))) {
            return false;
        }
        ViewerLog.write(this, "Blocked external navigation: " + url);
        return true;
    }

    private void configureLoginUi() {
        hostInput.setOnEditorActionListener((v, actionId, event) -> {
            boolean enterKey = event != null && event.getKeyCode() == KeyEvent.KEYCODE_ENTER
                    && event.getAction() == KeyEvent.ACTION_DOWN;
            if (actionId == EditorInfo.IME_ACTION_DONE || actionId == EditorInfo.IME_ACTION_GO
                    || actionId == EditorInfo.IME_ACTION_SEND || actionId == EditorInfo.IME_ACTION_NEXT
                    || enterKey) {
                if (!connecting) connect();
                return true;
            }
            return false;
        });
        hostInput.setOnFocusChangeListener((v, hasFocus) -> updatePlaceholder());
        inputPanel.setOnClickListener(v -> {
            if (connecting) return;
            hostInput.requestFocus();
            InputMethodManager imm = (InputMethodManager) getSystemService(Context.INPUT_METHOD_SERVICE);
            if (imm != null) imm.showSoftInput(hostInput, InputMethodManager.SHOW_IMPLICIT);
        });
        connectButton.setOnClickListener(v -> {
            if (!connecting) connect();
        });
        quitButton.setOnClickListener(v -> exitApp());
    }

    private void updatePlaceholder() {
        if (hostInput == null) return;
        boolean showHint = hostInput.getText().length() == 0 && !hostInput.hasFocus();
        hostInput.setHint(showHint ? getString(R.string.login_host_hint) : "");
    }

    private void layoutLoginPage() {
        if (loginOverlay == null || logoView == null || inputPanel == null
                || statusLabel == null || quitButton == null) return;
        int w = loginOverlay.getWidth();
        int h = loginOverlay.getHeight();
        if (w <= 0 || h <= 0) return;
        float density = getResources().getDisplayMetrics().density;

        // Same proportional composition as windows/viewer LayoutLoginPage:
        // logo centred around 34% height, input around 73%, footer at bottom,
        // quit action near the top-right. Touch targets stay comfortably sized.
        int logoW = Math.min(dp(600, density), Math.max(dp(200, density), (int) (w * 0.50f)));
        int logoH = Math.max(dp(28, density), Math.round(logoW * (129f / 907f)));
        int logoTop = Math.max(dp(20, density), (int) (h * 0.34f) - logoH / 2);
        FrameLayout.LayoutParams logoLp = (FrameLayout.LayoutParams) logoView.getLayoutParams();
        logoLp.gravity = Gravity.TOP | Gravity.CENTER_HORIZONTAL;
        logoLp.width = logoW;
        logoLp.height = logoH;
        logoLp.topMargin = logoTop;
        logoView.setLayoutParams(logoLp);

        int inputW = Math.min(dp(460, density), Math.max(dp(300, density), (int) (w * 0.34f)));
        int inputH = dp(56, density);
        int inputTop = Math.max(0, (int) (h * 0.73f) - inputH / 2);
        int maxTop = h - inputH - dp(64, density);
        if (maxTop > logoTop + logoH + dp(8, density) && inputTop > maxTop) {
            inputTop = maxTop;
        }
        if (inputTop < logoTop + logoH + dp(8, density)) {
            inputTop = Math.max(0, logoTop + logoH + dp(8, density));
        }
        FrameLayout.LayoutParams inputLp = (FrameLayout.LayoutParams) inputPanel.getLayoutParams();
        inputLp.gravity = Gravity.TOP | Gravity.CENTER_HORIZONTAL;
        inputLp.width = inputW;
        inputLp.height = inputH;
        inputLp.topMargin = inputTop;
        inputPanel.setLayoutParams(inputLp);

        FrameLayout.LayoutParams statusLp = (FrameLayout.LayoutParams) statusLabel.getLayoutParams();
        statusLp.gravity = Gravity.TOP | Gravity.CENTER_HORIZONTAL;
        statusLp.width = w;
        statusLp.topMargin = inputTop + inputH + dp(12, density);
        statusLabel.setLayoutParams(statusLp);

        FrameLayout.LayoutParams quitLp = (FrameLayout.LayoutParams) quitButton.getLayoutParams();
        quitLp.gravity = Gravity.TOP | Gravity.END;
        int quitSize = dp(52, density);
        quitLp.width = quitSize;
        quitLp.height = quitSize;
        quitLp.topMargin = dp(16, density);
        quitLp.setMarginEnd(dp(20, density));
        quitButton.setLayoutParams(quitLp);
    }

    private static int dp(int value, float density) {
        return Math.round(value * density);
    }

    @SuppressWarnings("deprecation")
    private void applyImmersiveMode() {
        Window window = getWindow();
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            WindowInsetsController controller = window.getInsetsController();
            if (controller != null) {
                controller.hide(WindowInsets.Type.statusBars() | WindowInsets.Type.navigationBars());
                controller.setSystemBarsBehavior(
                        WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
            }
        } else {
            View decor = window.getDecorView();
            decor.setSystemUiVisibility(
                    View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
                            | View.SYSTEM_UI_FLAG_FULLSCREEN
                            | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                            | View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                            | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
                            | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION);
        }
    }

    @Override
    protected void onResume() {
        super.onResume();
        applyImmersiveMode();
        if (webView != null && webActive) webView.onResume();
    }

    @Override
    protected void onPause() {
        if (webView != null && webActive) webView.onPause();
        super.onPause();
    }

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (hasFocus) applyImmersiveMode();
    }

    @Override
    public void onConfigurationChanged(android.content.res.Configuration newConfig) {
        super.onConfigurationChanged(newConfig);
        // Manifest handles orientation/screenSize/keyboard changes without
        // recreating this Activity. Re-assert landscape + immersive state and
        // relayout the login page for the new viewport.
        if (getRequestedOrientation() != ActivityInfo.SCREEN_ORIENTATION_LANDSCAPE) {
            setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_LANDSCAPE);
        }
        applyImmersiveMode();
        if (loginOverlay != null && loginOverlay.getVisibility() == View.VISIBLE) {
            loginOverlay.post(this::layoutLoginPage);
        }
    }

    @Override
    protected void onSaveInstanceState(Bundle outState) {
        super.onSaveInstanceState(outState);
        if (hostInput != null) {
            outState.putString(ViewerConfig.STATE_LAST_HOST, hostInput.getText().toString());
            outState.putString(ViewerConfig.STATE_STATUS, statusLabel.getText().toString());
        }
        outState.putBoolean(ViewerConfig.STATE_WAS_WEB, webActive);
    }

    @Override
    @SuppressWarnings("deprecation")
    public void onBackPressed() {
        if (connecting) {
            cancelConnect();
            return;
        }
        if (webActive) {
            moveTaskToBack(true);
            return;
        }
        exitApp();
    }

    private void saveSavedHost(String host) {
        if (host == null || host.isEmpty()) return;
        prefs.edit().putString(ViewerConfig.PREF_LAST_HOST, host).apply();
    }

    private void setConnecting(boolean value) {
        connecting = value;
        hostInput.setEnabled(!value);
        connectButton.setEnabled(!value);
        connectButton.setAlpha(value ? 0.5f : 1f);
    }

    private void setStatus(String text, int tone) {
        if (statusLabel == null) return;
        statusLabel.setText(text == null ? "" : text);
        int color;
        switch (tone) {
            case TONE_SUCCESS:
                color = getColor(R.color.status_success);
                break;
            case TONE_WARNING:
                color = getColor(R.color.status_warning);
                break;
            case TONE_ERROR:
                color = getColor(R.color.status_error);
                break;
            case TONE_NORMAL:
            default:
                color = getColor(R.color.status_text);
                break;
        }
        statusLabel.setTextColor(color);
    }

    private void hideKeyboard() {
        if (hostInput == null) return;
        InputMethodManager imm = (InputMethodManager) getSystemService(Context.INPUT_METHOD_SERVICE);
        if (imm != null) {
            imm.hideSoftInputFromWindow(hostInput.getWindowToken(), 0);
        }
    }

    private void connect() {
        String rawInput = hostInput.getText().toString();
        final ViewerConfig.Target target;
        try {
            target = ViewerConfig.parseTarget(rawInput);
        } catch (IllegalArgumentException ex) {
            setStatus(ex.getMessage(), TONE_WARNING);
            return;
        }
        saveSavedHost(rawInput.trim());
        hideKeyboard();
        int previousGeneration = ++connectGeneration;
        stopProxyInternal();
        setConnecting(true);
        setStatus(getString(R.string.status_starting_service), TONE_NORMAL);
        ViewerLog.write(this, "Connect: target=" + target.hostPort
                + " token=" + ViewerConfig.DIRECT_TOKEN + " generation=" + previousGeneration);
        final Context appContext = getApplicationContext();
        new Thread(() -> {
            ProxyServer created = null;
            try {
                AssetSource assetSource = new AndroidAssetSource(appContext.getAssets());
                created = new ProxyServer(assetSource, target.hostPort, target.origin, 0,
                        () -> mainHandler.post(() -> {
                            if (!destroyed && previousGeneration == connectGeneration) {
                                returnToLogin();
                            }
                        }));
                created.start();
                final ProxyServer server = created;
                if (destroyed || previousGeneration != connectGeneration) {
                    server.stop();
                    return;
                }
                ViewerLog.write(appContext,
                        "Connect: proxy listening at " + server.getLocalOrigin());
                String url = server.getLocalOrigin() + ViewerConfig.connectPath();
                // Capture pre-existing connected sessions (parity with the
                // Windows wrapper) before the WebView opens the host link.
                Set<String> initialIds = queryStatus(server, ViewerConfig.legacyDirectCookie()).ids;
                mainHandler.post(() -> {
                    if (destroyed || previousGeneration != connectGeneration) {
                        server.stop();
                        return;
                    }
                    proxyServer = server;
                    setStatus(getString(R.string.status_opening_remote), TONE_NORMAL);
                    webActive = false;
                    webView.stopLoading();
                    webView.clearHistory();
                    // Drop any stale loopback cookie from a previous session so
                    // the watcher never mistakes an old session cookie for the
                    // current login attempt.
                    CookieManager.getInstance().removeAllCookies(null);
                    CookieManager.getInstance().flush();
                    webView.setVisibility(View.VISIBLE);
                    webView.loadUrl(url);
                    setStatus(getString(R.string.status_waiting_remote), TONE_NORMAL);
                    startConnectWatcher(previousGeneration, target, server, initialIds);
                });
            } catch (Exception ex) {
                if (created != null) created.stop();
                final String message = ex.getMessage() != null ? ex.getMessage() : ex.toString();
                mainHandler.post(() -> {
                    if (destroyed || previousGeneration != connectGeneration) return;
                    failConnection(previousGeneration,
                            getString(R.string.status_connect_failed, message), TONE_WARNING);
                });
            }
        }, "tailremote-connect").start();
    }

    private void startConnectWatcher(int generation, ViewerConfig.Target target,
                                     ProxyServer server, Set<String> initialIds) {
        Thread watcher = new Thread(() -> {
            long startedAt = SystemClock.elapsedRealtime();
            boolean legacyTried = false;
            boolean legacyRejected = false;
            int consecutiveAuthRejected = 0;
            while (!destroyed && generation == connectGeneration && connecting && !webActive) {
                double elapsed = (SystemClock.elapsedRealtime() - startedAt) / 1000.0;
                String cookie = CookieManager.getInstance().getCookie(server.getLocalOrigin());
                boolean hasWebCookie = cookie != null && !cookie.isEmpty();
                StatusResult result = StatusResult.empty();
                boolean queried = false;

                if (hasWebCookie) {
                    result = queryStatus(server, cookie);
                    queried = true;
                    if (result.authRejected && !legacyTried) {
                        legacyTried = true;
                        StatusResult legacy = queryStatus(server, ViewerConfig.legacyDirectCookie());
                        if (legacy.ok) result = legacy;
                        else legacyRejected = legacy.authRejected;
                    }
                } else if (!legacyTried && elapsed >= 0.75) {
                    legacyTried = true;
                    result = queryStatus(server, ViewerConfig.legacyDirectCookie());
                    queried = true;
                    legacyRejected = result.authRejected;
                }

                if (destroyed || generation != connectGeneration) return;

                if (result.ok) {
                    for (String id : result.ids) {
                        if (!initialIds.contains(id)) {
                            ViewerLog.write(MainActivity.this,
                                    "Connect: session established after "
                                            + String.format(Locale.US, "%.1f", elapsed) + "s");
                            mainHandler.post(() -> handleConnected(generation));
                            return;
                        }
                    }
                }
                if (queried && result.authRejected) consecutiveAuthRejected++;
                else if (queried) consecutiveAuthRejected = 0;

                boolean authRejected = consecutiveAuthRejected >= 2 && elapsed >= 1.5;
                // With no host cookie yet, /t/HORIMED may still be in flight;
                // only treat the legacy probe rejection as final after a short
                // grace period.
                if (legacyRejected && !hasWebCookie && elapsed >= 3.0) authRejected = true;
                if (authRejected) {
                    ViewerLog.write(MainActivity.this, "Connect: access code rejected by host");
                    mainHandler.post(() -> failConnection(generation,
                            getString(R.string.status_auth_rejected), TONE_ERROR));
                    return;
                }
                if (elapsed >= ViewerConfig.CONNECT_TIMEOUT_SECONDS) {
                    ViewerLog.write(MainActivity.this, "Connect: timeout");
                    mainHandler.post(() -> failConnection(generation,
                            getString(R.string.status_timeout), TONE_ERROR));
                    return;
                }
                String statusText = getString(R.string.status_connecting,
                        target.displayLabel(), (int) elapsed);
                mainHandler.post(() -> {
                    if (destroyed || generation != connectGeneration) return;
                    if (connecting) setStatus(statusText, TONE_NORMAL);
                });
                try {
                    Thread.sleep(ViewerConfig.POLL_INTERVAL_MS);
                } catch (InterruptedException ex) {
                    Thread.currentThread().interrupt();
                    return;
                }
            }
        }, "tailremote-connect-watcher");
        watcher.setDaemon(true);
        watcher.start();
    }

    private StatusResult queryStatus(ProxyServer server, String cookie) {
        Set<String> ids = new LinkedHashSet<>();
        boolean authRejected = false;
        boolean ok = false;
        HttpURLConnection connection = null;
        try {
            URL url = new URL(server.getLocalOrigin() + "/api/status");
            connection = (HttpURLConnection) url.openConnection();
            connection.setConnectTimeout(2500);
            connection.setReadTimeout(2500);
            connection.setUseCaches(false);
            connection.setRequestMethod("GET");
            if (cookie != null && !cookie.isEmpty()) {
                connection.setRequestProperty("Cookie", cookie);
            }
            int status = connection.getResponseCode();
            if (status == 401 || status == 403 || status == 429) {
                authRejected = true;
            } else if (status == 200) {
                ok = true;
                try (InputStream in = connection.getInputStream()) {
                    ByteArrayOutputStream out = new ByteArrayOutputStream();
                    byte[] buffer = new byte[8192];
                    int read;
                    int total = 0;
                    while ((read = in.read(buffer)) > 0) {
                        total += read;
                        if (total > 4 * 1024 * 1024) break;
                        out.write(buffer, 0, read);
                    }
                    ids = ViewerConfig.extractConnectedSessionIds(
                            new String(out.toByteArray(), StandardCharsets.UTF_8));
                }
            }
        } catch (IOException ignored) {
            // Connection refused while the proxy is stopping / host is down.
        } finally {
            if (connection != null) connection.disconnect();
        }
        return new StatusResult(ids, authRejected, ok);
    }

    private void handleConnected(int generation) {
        if (destroyed || generation != connectGeneration || webActive) return;
        webActive = true;
        setConnecting(false);
        setStatus(getString(R.string.status_connected), TONE_SUCCESS);
        ViewerLog.write(this, "Connect: entering remote desktop");
        hideKeyboard();
        loginOverlay.setVisibility(View.GONE);
        webView.setVisibility(View.VISIBLE);
        webView.requestFocus();
        applyImmersiveMode();
    }

    private void failConnection(int generation, String message, int tone) {
        if (destroyed || generation != connectGeneration) return;
        connectGeneration++;
        setConnecting(false);
        stopProxyInternal();
        if (webView != null) {
            webView.stopLoading();
            webView.loadUrl("about:blank");
            webView.setVisibility(View.GONE);
        }
        setStatus(message, tone);
        loginOverlay.requestFocus();
        applyImmersiveMode();
    }

    private void cancelConnect() {
        if (!connecting) return;
        connectGeneration++;
        setConnecting(false);
        stopProxyInternal();
        if (webView != null) {
            webView.stopLoading();
            webView.loadUrl("about:blank");
            webView.setVisibility(View.GONE);
        }
        setStatus("", TONE_NORMAL);
        ViewerLog.write(this, "Connect cancelled");
        loginOverlay.requestFocus();
    }

    private void returnToLogin() {
        if (destroyed) return;
        ViewerLog.write(this, "Session ended: restoring viewer login");
        connectGeneration++;
        setConnecting(false);
        webActive = false;
        stopProxyInternal();
        if (webView != null) {
            webView.stopLoading();
            webView.loadUrl("about:blank");
            webView.setVisibility(View.GONE);
        }
        loginOverlay.setVisibility(View.VISIBLE);
        setStatus("", TONE_NORMAL);
        updatePlaceholder();
        hideKeyboard();
        layoutLoginPage();
        loginOverlay.requestFocus();
        applyImmersiveMode();
    }

    private void stopProxyInternal() {
        ProxyServer server = proxyServer;
        proxyServer = null;
        if (server != null) {
            try {
                server.stop();
            } catch (Exception ex) {
                ViewerLog.write(this, "Proxy stop failed: " + ex.getMessage());
            }
        }
    }

    private void exitApp() {
        ViewerLog.write(this, "Exit requested");
        destroyed = true;
        connectGeneration++;
        setConnecting(false);
        webActive = false;
        stopProxyInternal();
        if (webView != null) {
            webView.stopLoading();
            webView.loadUrl("about:blank");
        }
        finishAndRemoveTask();
    }

    @Override
    protected void onDestroy() {
        destroyed = true;
        connectGeneration++;
        if (mainHandler != null) mainHandler.removeCallbacksAndMessages(null);
        stopProxyInternal();
        if (webView != null) {
            try {
                webView.stopLoading();
                webView.loadUrl("about:blank");
                webView.removeJavascriptInterface(ViewerConfig.JS_BRIDGE_NAME);
                ViewGroup parent = (ViewGroup) webView.getParent();
                if (parent != null) parent.removeView(webView);
                webView.destroy();
            } catch (Exception ignored) {
            }
            webView = null;
        }
        super.onDestroy();
    }

    /** Bridge used by the injected index.html marker. */
    public final class AndroidBridge {
        @JavascriptInterface
        public void onRemoteFirstFrame() {
            if (mainHandler == null) return;
            mainHandler.post(() -> {
                if (destroyed) return;
                if (connecting && proxyServer != null && !webActive) {
                    ViewerLog.write(MainActivity.this, "Connect: first remote frame received");
                    handleConnected(connectGeneration);
                }
            });
        }

        @JavascriptInterface
        public void onEndSession() {
            if (mainHandler == null) return;
            mainHandler.post(() -> {
                if (destroyed) return;
                if (webActive || connecting) returnToLogin();
            });
        }
    }

    private static final class StatusResult {
        final Set<String> ids;
        final boolean authRejected;
        final boolean ok;

        StatusResult(Set<String> ids, boolean authRejected, boolean ok) {
            this.ids = ids != null ? ids : Collections.emptySet();
            this.authRejected = authRejected;
            this.ok = ok;
        }

        static StatusResult empty() {
            return new StatusResult(Collections.emptySet(), false, false);
        }
    }
}
