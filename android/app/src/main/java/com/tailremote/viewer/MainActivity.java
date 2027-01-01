package com.tailremote.viewer;

import android.app.Activity;
import android.content.ClipData;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.ActivityInfo;
import android.content.pm.ApplicationInfo;
import android.database.Cursor;
import android.graphics.Color;
import android.graphics.drawable.Drawable;
import android.graphics.drawable.InsetDrawable;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.provider.MediaStore;
import android.provider.OpenableColumns;
import android.util.TypedValue;
import android.view.DisplayCutout;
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
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.ImageButton;
import android.widget.ImageView;
import android.widget.TextView;
import android.widget.Toast;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.ArrayList;
import java.util.List;

/**
 * Single-Activity Android viewer aligned with windows/viewer:
 *
 * <ul>
 *   <li>HORIMED login page (IP input, fixed Direct port 7444 and code HORIMED,
 *       remembered last host, connect progress/errors, quit button).</li>
 *   <li>Embedded web viewer served through a loopback proxy, showing the live
 *       remote desktop with the web viewer's touch/mouse/keyboard/input,
 *       stream controls, clipboard text and file transfer support.</li>
 *   <li>Sensor-locked landscape, fullscreen immersive presentation from launch
 *       with cutout/IME safe-area handling and configuration-change-safe
 *       lifecycle.</li>
 *   <li>The login screen hides on the remote first-frame bridge callback; the
 *       watcher only handles host auth rejection and timeout. Ending a session
 *       uses the web viewer's return POST first (with a delayed bridge
 *       fallback), while the proxy grants in-flight DELETE requests a short
 *       grace window before closing.</li>
 * </ul>
 */
public class MainActivity extends Activity {
    private static final int TONE_NORMAL = 0;
    private static final int TONE_SUCCESS = 1;
    private static final int TONE_WARNING = 2;
    private static final int TONE_ERROR = 3;

    private static final int REQUEST_PICK_UPLOAD = 4101;
    private static final int REQUEST_WEB_FILE_CHOOSER = 4102;

    private enum State {
        LOGIN,
        CONNECTING,
        CONNECTED
    }

    private FrameLayout root;
    private ImageView loginBackgroundView;
    private ScrollLockedWebView webView;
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
    private volatile ProxyServer proxyServer;
    private volatile State state = State.LOGIN;
    private volatile int connectGeneration = 0;
    private volatile boolean destroyed = false;
    private String autoHost;
    private boolean autoConnect;
    private ValueCallback<Uri[]> pendingFileChooserCallback;
    private String lastDownloadUrl;
    private long lastDownloadAt;
    private int insetLeft;
    private int insetTop;
    private int insetRight;
    private int insetBottom;
    private int imeInsetBottom;
    private int loginVisualInputHeight = -1;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        // Follow either landscape direction while keeping portrait locked out.
        // The manifest also declares android:screenOrientation="sensorLandscape"
        // so the window manager chooses landscape before the first frame.
        setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            getWindow().setDecorFitsSystemWindows(false);
        }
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
            root.requestApplyInsets();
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
        if (state != State.LOGIN) return;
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
        loginBackgroundView = findViewById(R.id.loginBackgroundView);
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
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            // Draw edge-to-edge under status/navigation bars and display cutout;
            // IME and cutout insets are handled explicitly below instead of
            // letting the decor inset the whole root (which left a left/top
            // black strip in landscape/fullscreen).
            getWindow().setDecorFitsSystemWindows(false);
        }
        root.setOnApplyWindowInsetsListener(this::handleWindowInsets);
    }

    /**
     * Keeps the remote-display WebView full-bleed (zero margins and zero
     * padding) so the immersive fullscreen viewer reaches the physical top and
     * side edges. System-bar insets are intentionally NOT applied to the
     * WebView: during immersive startup/transient swipes or on devices that
     * report status-bar/cutout insets while the bars are hidden, adding that
     * top inset left a permanent blank strip above the remote desktop. Only
     * display-cutout safe insets pad the login overlay controls so the logo,
     * host input and quit button stay clear of a notch; the login background
     * still covers the full window. Bottom IME resizing is delegated to
     * adjustResize so the login layout can recompute its compact composition.
     */
    private WindowInsets handleWindowInsets(View view, WindowInsets insets) {
        int cutLeft = 0;
        int cutTop = 0;
        int cutRight = 0;
        int cutBottom = 0;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            DisplayCutout cutout = insets.getDisplayCutout();
            if (cutout != null) {
                cutLeft = cutout.getSafeInsetLeft();
                cutTop = cutout.getSafeInsetTop();
                cutRight = cutout.getSafeInsetRight();
                cutBottom = cutout.getSafeInsetBottom();
            }
        }
        int imeBottom = 0;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            // decorFitsSystemWindows=false: the window no longer resizes for
            // the IME, so reserve the IME inset manually for the web viewer and
            // login controls while keeping top/left/right full-bleed.
            android.graphics.Insets ime = insets.getInsets(WindowInsets.Type.ime());
            imeBottom = ime.bottom;
        }
        if (webView != null) {
            // Full-bleed remote content: no system-bar/status-bar/cutout
            // margins on the top/left/right. Only an active IME may reserve
            // space at the bottom so keyboard-focused web controls stay
            // visible above the soft keyboard.
            ViewGroup.LayoutParams params = webView.getLayoutParams();
            if (params instanceof FrameLayout.LayoutParams) {
                FrameLayout.LayoutParams lp = (FrameLayout.LayoutParams) params;
                if (lp.leftMargin != 0 || lp.topMargin != 0
                        || lp.rightMargin != 0 || lp.bottomMargin != imeBottom) {
                    lp.setMargins(0, 0, 0, imeBottom);
                    webView.setLayoutParams(lp);
                }
            }
            if (webView.getPaddingLeft() != 0 || webView.getPaddingTop() != 0
                    || webView.getPaddingRight() != 0 || webView.getPaddingBottom() != 0) {
                webView.setPadding(0, 0, 0, 0);
            }
        }
        int controlBottom = Math.max(cutBottom, imeBottom);
        if (loginOverlay != null) {
            // Only controls avoid cutout/IME; the full-bleed background image
            // behind the overlay always covers the whole physical window.
            loginOverlay.setPadding(cutLeft, cutTop, cutRight, controlBottom);
        }
        if (cutLeft != insetLeft || cutTop != insetTop
                || cutRight != insetRight || cutBottom != insetBottom
                || imeBottom != imeInsetBottom) {
            insetLeft = cutLeft;
            insetTop = cutTop;
            insetRight = cutRight;
            insetBottom = cutBottom;
            imeInsetBottom = imeBottom;
            layoutLoginPage();
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            // Insets are fully handled above; do not let children apply a
            // second layer of system-bar/cutout/IME padding.
            return WindowInsets.CONSUMED;
        }
        return insets;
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
        // Keep web CSS layout at 1:1 text zoom so system font scaling cannot
        // expand fixed-position panels/pages and introduce extra scrollable
        // overflow in the remote viewer; accessibility magnification remains
        // available through system display magnification.
        settings.setTextZoom(100);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setCacheMode(WebSettings.LOAD_NO_CACHE);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE);
        webView.setBackgroundColor(Color.BLACK);
        webView.setPadding(0, 0, 0, 0);
        webView.setOverScrollMode(View.OVER_SCROLL_NEVER);
        webView.setHorizontalScrollBarEnabled(false);
        webView.setVerticalScrollBarEnabled(false);
        webView.setHorizontalFadingEdgeEnabled(false);
        webView.setVerticalFadingEdgeEnabled(false);
        webView.setNestedScrollingEnabled(false);
        webView.setScrollContainer(false);
        webView.setFocusable(true);
        webView.setFocusableInTouchMode(true);
        webView.addJavascriptInterface(new AndroidBridge(), ViewerConfig.JS_BRIDGE_NAME);

        CookieManager cookieManager = CookieManager.getInstance();
        cookieManager.setAcceptCookie(true);

        webView.setDownloadListener((url, userAgent, contentDisposition, mimetype, contentLength) ->
                startDownload(url, userAgent, contentDisposition, mimetype));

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

            @Override
            public void onReceivedHttpError(WebView view, WebResourceRequest request,
                                            WebResourceResponse errorResponse) {
                if (request == null || request.getUrl() == null || errorResponse == null) return;
                ProxyServer server = proxyServer;
                if (server == null) return;
                int status = errorResponse.getStatusCode();
                if (!ConnectWatchPolicy.isAuthRejectedStatus(status)) return;
                String localOrigin = server.getLocalOrigin();
                String url = request.getUrl().toString();
                String loginUrl = localOrigin + ViewerConfig.connectPath();
                String statusUrl = localOrigin + "/api/status";
                if (!url.equals(loginUrl) && !url.equals(statusUrl)
                        && !url.startsWith(statusUrl + "?")) {
                    return;
                }
                int generation = connectGeneration;
                mainHandler.post(() -> {
                    if (destroyed || generation != connectGeneration
                            || state != State.CONNECTING) {
                        return;
                    }
                    ViewerLog.write(MainActivity.this,
                            "Connect: host rejected access code HTTP " + status);
                    failConnection(generation,
                            getString(R.string.status_auth_rejected), TONE_ERROR);
                });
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

            @Override
            public boolean onShowFileChooser(WebView view,
                                             ValueCallback<Uri[]> filePathCallback,
                                             WebChromeClient.FileChooserParams fileChooserParams) {
                if (filePathCallback == null) return false;
                if (!isTrustedPage() || state != State.CONNECTED) {
                    filePathCallback.onReceiveValue(null);
                    return true;
                }
                cancelFileChooserCallback();
                pendingFileChooserCallback = filePathCallback;
                Intent intent;
                try {
                    intent = fileChooserParams != null ? fileChooserParams.createIntent() : null;
                } catch (Exception ex) {
                    intent = null;
                }
                if (intent == null) {
                    intent = new Intent(Intent.ACTION_OPEN_DOCUMENT);
                    intent.addCategory(Intent.CATEGORY_OPENABLE);
                    intent.setType("*/*");
                }
                if (fileChooserParams != null
                        && fileChooserParams.getMode() == WebChromeClient.FileChooserParams.MODE_OPEN_MULTIPLE) {
                    intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
                }
                intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                try {
                    startActivityForResult(Intent.createChooser(intent,
                            getString(R.string.file_chooser_title)), REQUEST_WEB_FILE_CHOOSER);
                    return true;
                } catch (Exception ex) {
                    cancelFileChooserCallback();
                    return true;
                }
            }
        });
    }

    private boolean isFileDownloadUrl(String url, String localOrigin) {
        if (url == null || localOrigin == null) return false;
        return url.equals(localOrigin + "/api/files/download")
                || url.startsWith(localOrigin + "/api/files/download?");
    }

    private boolean handleNavigation(String url) {
        if (url == null) return true;
        if (url.startsWith("about:blank") || url.startsWith("blob:") || url.startsWith("data:")) {
            return false;
        }
        ProxyServer server = proxyServer;
        String localOrigin = server != null ? server.getLocalOrigin() : null;
        if (localOrigin != null && isFileDownloadUrl(url, localOrigin)) {
            // Do not let WebView navigate the remote desktop page to a file
            // response; fetch and save it in-app with the session cookie.
            startDownload(url, null, null, null);
            return true;
        }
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
                if (state == State.LOGIN) connect();
                return true;
            }
            return false;
        });
        hostInput.setOnFocusChangeListener((v, hasFocus) -> updatePlaceholder());
        inputPanel.setOnClickListener(v -> {
            if (state != State.LOGIN) return;
            hostInput.requestFocus();
            InputMethodManager imm = (InputMethodManager) getSystemService(Context.INPUT_METHOD_SERVICE);
            if (imm != null) imm.showSoftInput(hostInput, InputMethodManager.SHOW_IMPLICIT);
        });
        connectButton.setOnClickListener(v -> {
            if (state == State.LOGIN) connect();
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
                || statusLabel == null || quitButton == null || poweredLabel == null) return;
        int w = loginOverlay.getWidth() - loginOverlay.getPaddingLeft() - loginOverlay.getPaddingRight();
        int h = loginOverlay.getHeight() - loginOverlay.getPaddingTop() - loginOverlay.getPaddingBottom();
        if (w <= 0 || h <= 0) return;
        float density = getResources().getDisplayMetrics().density;

        // Proportional composition matching windows/viewer LayoutLoginPage,
        // with compact fallbacks for short landscape viewports such as IME
        // resize so the input/status never collide with logo/footer.
        boolean compact = h < dp(260, density);
        boolean tiny = h < dp(140, density);

        int logoW = Math.min(dp(600, density), Math.max(dp(200, density), (int) (w * 0.50f)));
        int logoH = Math.max(dp(28, density), Math.round(logoW * (129f / 907f)));
        if (compact) {
            logoH = Math.min(logoH, dp(34, density));
            logoW = Math.min(logoW, Math.round(logoH * (907f / 129f)));
        }
        int logoTop = compact ? dp(6, density)
                : Math.max(dp(20, density), (int) (h * 0.34f) - logoH / 2);
        int logoBottom = logoTop + logoH;
        logoView.setVisibility(tiny ? View.GONE : View.VISIBLE);
        if (!tiny) {
            FrameLayout.LayoutParams logoLp = (FrameLayout.LayoutParams) logoView.getLayoutParams();
            logoLp.gravity = Gravity.TOP | Gravity.CENTER_HORIZONTAL;
            logoLp.width = logoW;
            logoLp.height = logoH;
            logoLp.topMargin = logoTop;
            logoView.setLayoutParams(logoLp);
        }

        int inputW;
        if (tiny) {
            inputW = Math.min(dp(260, density),
                    Math.max(dp(190, density), (int) (w * 0.30f)));
        } else if (compact) {
            inputW = Math.min(dp(300, density),
                    Math.max(dp(210, density), (int) (w * 0.30f)));
        } else {
            inputW = Math.min(dp(340, density),
                    Math.max(dp(220, density), (int) (w * 0.28f)));
        }
        // The interactive panel and ImageButton view stay 44dp in every mode
        // so the enter button has a real 44x44dp target; compact/tiny shrink
        // the visible rounded box via InsetDrawable and the button artwork via
        // inner padding instead of shrinking the clickable views.
        int inputH = dp(44, density);
        int visualInputH = tiny ? dp(34, density) : compact ? dp(38, density) : dp(44, density);
        // Artwork reduced another ~15% from 34/28/26dp to 29/24/22dp while
        // the ImageButton view itself stays 44x44dp and the icon is centered.
        int buttonIconSize = tiny ? dp(22, density) : compact ? dp(24, density) : dp(29, density);
        int inputTop;
        if (tiny) {
            inputTop = Math.max(0, (h - inputH) / 2);
        } else if (compact) {
            inputTop = Math.max(logoBottom + dp(4, density), (int) (h * 0.34f));
        } else {
            inputTop = Math.max(logoBottom + dp(8, density), (int) (h * 0.73f) - inputH / 2);
        }
        int statusReserve = compact ? dp(24, density) : dp(48, density);
        int footerReserve = compact ? 0 : dp(40, density);
        if (!tiny) {
            int maxTop = h - inputH - dp(4, density) - statusReserve - footerReserve;
            if (inputTop > maxTop) {
                inputTop = Math.max(logoBottom + dp(2, density), maxTop);
            }
            if (inputTop < 0) inputTop = 0;
        }
        FrameLayout.LayoutParams inputLp = (FrameLayout.LayoutParams) inputPanel.getLayoutParams();
        inputLp.gravity = Gravity.TOP | Gravity.CENTER_HORIZONTAL;
        inputLp.width = inputW;
        inputLp.height = inputH;
        inputLp.topMargin = inputTop;
        inputPanel.setLayoutParams(inputLp);

        if (visualInputH != loginVisualInputHeight) {
            loginVisualInputHeight = visualInputH;
            Drawable inputBg = getDrawable(R.drawable.login_input_bg);
            if (inputBg != null) {
                int verticalInset = Math.max(0, (inputH - visualInputH) / 2);
                inputPanel.setBackground(verticalInset > 0
                        ? new InsetDrawable(inputBg, 0, verticalInset, 0, verticalInset)
                        : inputBg);
            }
        }

        hostInput.setTextSize(TypedValue.COMPLEX_UNIT_SP, tiny ? 12f : compact ? 13f : 14f);
        hostInput.setPaddingRelative(
                dp(tiny ? 10 : compact ? 12 : 14, density),
                0,
                inputH + dp(tiny ? 4 : 6, density),
                0);
        FrameLayout.LayoutParams connectLp = (FrameLayout.LayoutParams) connectButton.getLayoutParams();
        connectLp.gravity = Gravity.END | Gravity.CENTER_VERTICAL;
        connectLp.width = inputH;
        connectLp.height = inputH;
        connectLp.setMarginEnd(0);
        connectButton.setLayoutParams(connectLp);
        int buttonPad = Math.max(0, (inputH - buttonIconSize) / 2);
        connectButton.setPadding(buttonPad, buttonPad, buttonPad, buttonPad);

        statusLabel.setVisibility(tiny ? View.GONE : View.VISIBLE);
        if (!tiny) {
            statusLabel.setMaxLines(compact ? 2 : 3);
            statusLabel.setMinHeight(compact ? 0 : dp(32, density));
            statusLabel.setTextSize(TypedValue.COMPLEX_UNIT_SP, compact ? 12f : 13f);
            FrameLayout.LayoutParams statusLp = (FrameLayout.LayoutParams) statusLabel.getLayoutParams();
            statusLp.gravity = Gravity.TOP | Gravity.CENTER_HORIZONTAL;
            statusLp.width = w;
            statusLp.topMargin = inputTop + inputH + dp(compact ? 3 : 9, density);
            statusLabel.setLayoutParams(statusLp);
        }

        poweredLabel.setVisibility(compact ? View.GONE : View.VISIBLE);

        FrameLayout.LayoutParams quitLp = (FrameLayout.LayoutParams) quitButton.getLayoutParams();
        quitLp.gravity = Gravity.TOP | Gravity.END;
        int quitSize = dp(compact ? 46 : 52, density);
        quitLp.width = quitSize;
        quitLp.height = quitSize;
        quitLp.topMargin = dp(compact ? 8 : 16, density);
        quitLp.setMarginEnd(dp(compact ? 12 : 20, density));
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
            window.setDecorFitsSystemWindows(false);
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
        if (root != null) root.requestApplyInsets();
        if (webView != null && state == State.CONNECTED) webView.onResume();
    }

    @Override
    protected void onPause() {
        if (webView != null && state == State.CONNECTED) webView.onPause();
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
        // recreating this Activity. Re-assert sensor landscape + immersive
        // state and relayout/reapply insets for the new viewport.
        if (getRequestedOrientation() != ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE) {
            setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE);
        }
        applyImmersiveMode();
        if (root != null) root.requestApplyInsets();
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
        outState.putBoolean(ViewerConfig.STATE_WAS_WEB, state == State.CONNECTED);
    }

    @Override
    @SuppressWarnings("deprecation")
    public void onBackPressed() {
        if (state == State.CONNECTING) {
            cancelConnect();
            return;
        }
        if (state == State.CONNECTED) {
            moveTaskToBack(true);
            return;
        }
        exitApp();
    }

    private void saveSavedHost(String host) {
        if (host == null || host.isEmpty()) return;
        prefs.edit().putString(ViewerConfig.PREF_LAST_HOST, host).apply();
    }

    /** Must be called on the UI thread. */
    private void setState(State next) {
        state = next;
        boolean connectingUi = next == State.CONNECTING;
        hostInput.setEnabled(!connectingUi);
        connectButton.setEnabled(!connectingUi);
        connectButton.setAlpha(connectingUi ? 0.5f : 1f);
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
        final int generation = ++connectGeneration;
        stopProxyInternal();
        setState(State.CONNECTING);
        setStatus(getString(R.string.status_starting_service), TONE_NORMAL);
        // Never log the access code itself.
        ViewerLog.write(this, "Connect: target=" + target.hostPort + " generation=" + generation);
        final Context appContext = getApplicationContext();
        new Thread(() -> {
            ProxyServer created = null;
            try {
                AssetSource assetSource = new AndroidAssetSource(appContext.getAssets());
                created = new ProxyServer(assetSource, target.hostPort, target.origin, 0,
                        () -> mainHandler.post(() -> {
                            if (!destroyed && generation == connectGeneration) {
                                returnToLogin();
                            }
                        }));
                created.start();
                final ProxyServer server = created;
                if (destroyed || generation != connectGeneration) {
                    server.stop();
                    return;
                }
                ViewerLog.write(appContext,
                        "Connect: proxy listening at " + server.getLocalOrigin());
                final String url = server.getLocalOrigin() + ViewerConfig.connectPath();
                mainHandler.post(() -> {
                    if (destroyed || generation != connectGeneration || state != State.CONNECTING) {
                        server.stop();
                        return;
                    }
                    proxyServer = server;
                    setStatus(getString(R.string.status_opening_remote), TONE_NORMAL);
                    webView.stopLoading();
                    webView.clearHistory();
                    // Drop any stale loopback cookie from a previous session
                    // and only start loading after the async clear has
                    // completed, so the watcher can never observe the old one.
                    final CookieManager cookieManager = CookieManager.getInstance();
                    cookieManager.removeAllCookies(cleared -> {
                        if (destroyed || generation != connectGeneration
                                || state != State.CONNECTING) {
                            server.stop();
                            return;
                        }
                        cookieManager.flush();
                        webView.setVisibility(View.VISIBLE);
                        setStatus(getString(R.string.status_waiting_remote), TONE_NORMAL);
                        webView.loadUrl(url);
                        startConnectWatcher(generation, target, server);
                    });
                });
            } catch (Exception ex) {
                if (created != null) created.stop();
                final String message = ex.getMessage() != null ? ex.getMessage() : ex.toString();
                mainHandler.post(() -> {
                    if (destroyed || generation != connectGeneration) return;
                    failConnection(generation,
                            getString(R.string.status_connect_failed, message), TONE_WARNING);
                });
            }
        }, "tailremote-connect").start();
    }

    private void startConnectWatcher(int generation, ViewerConfig.Target target,
                                     ProxyServer server) {
        Thread watcher = new Thread(() -> {
            long startedAt = SystemClock.elapsedRealtime();
            ConnectWatchPolicy policy = new ConnectWatchPolicy();
            while (!destroyed && generation == connectGeneration && state == State.CONNECTING) {
                long elapsedMs = SystemClock.elapsedRealtime() - startedAt;
                String cookie = CookieManager.getInstance().getCookie(server.getLocalOrigin());
                boolean hasCookie = cookie != null && !cookie.isEmpty();
                boolean queried = false;
                int httpStatus = 0;
                if (policy.shouldQueryStatus(elapsedMs, hasCookie)) {
                    // A wrong access code returns 302 / without a cookie, so
                    // after the grace period probe /api/status without a cookie
                    // and treat 401/403/429 as an authentication rejection.
                    httpStatus = queryStatus(server, hasCookie ? cookie : null);
                    queried = true;
                }
                if (destroyed || generation != connectGeneration) return;

                ConnectWatchPolicy.Decision decision = policy.observe(elapsedMs, queried, httpStatus);
                if (decision == ConnectWatchPolicy.Decision.AUTH_REJECTED) {
                    ViewerLog.write(MainActivity.this,
                            "Connect: access code rejected by host (HTTP " + httpStatus + ")");
                    mainHandler.post(() -> failConnection(generation,
                            getString(R.string.status_auth_rejected), TONE_ERROR));
                    return;
                }
                if (decision == ConnectWatchPolicy.Decision.TIMEOUT) {
                    ViewerLog.write(MainActivity.this, "Connect: timeout");
                    mainHandler.post(() -> failConnection(generation,
                            getString(R.string.status_timeout), TONE_ERROR));
                    return;
                }
                String statusText = getString(R.string.status_connecting,
                        target.displayLabel(), (int) (elapsedMs / 1000L));
                mainHandler.post(() -> {
                    if (!destroyed && generation == connectGeneration
                            && state == State.CONNECTING) {
                        setStatus(statusText, TONE_NORMAL);
                    }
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

    /** Returns the HTTP status of /api/status through the loopback proxy, or 0 on network failure. */
    private int queryStatus(ProxyServer server, String cookie) {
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
            InputStream stream = status >= 400 ? connection.getErrorStream() : connection.getInputStream();
            if (stream != null) {
                try (InputStream in = stream) {
                    byte[] buffer = new byte[1024];
                    while (in.read(buffer) > 0) {
                        // Drain a bounded status body for clean connection teardown.
                    }
                } catch (IOException ignored) {
                }
            }
            return status;
        } catch (IOException ignored) {
            // Connection refused while the proxy is stopping / host is down.
            return 0;
        } finally {
            if (connection != null) connection.disconnect();
        }
    }

    private void setLoginVisible(boolean visible) {
        int visibility = visible ? View.VISIBLE : View.GONE;
        if (loginOverlay != null) loginOverlay.setVisibility(visibility);
        if (loginBackgroundView != null) loginBackgroundView.setVisibility(visibility);
    }

    /** First-frame callback is the only path that hides the login screen. */
    private void handleFirstFrame(int generation) {
        if (destroyed || generation != connectGeneration || state != State.CONNECTING) return;
        setState(State.CONNECTED);
        setStatus(getString(R.string.status_connected), TONE_SUCCESS);
        ViewerLog.write(this, "Connect: first remote frame received; entering remote desktop");
        hideKeyboard();
        setLoginVisible(false);
        webView.setVisibility(View.VISIBLE);
        webView.requestFocus();
        applyImmersiveMode();
    }

    private void failConnection(int generation, String message, int tone) {
        if (destroyed || generation != connectGeneration || state != State.CONNECTING) return;
        connectGeneration++;
        setState(State.LOGIN);
        cancelFileChooserCallback();
        resetWebView();
        stopProxyInternal();
        setLoginVisible(true);
        webView.setVisibility(View.GONE);
        setStatus(message, tone);
        loginOverlay.requestFocus();
        layoutLoginPage();
        applyImmersiveMode();
    }

    private void cancelConnect() {
        if (state != State.CONNECTING) return;
        connectGeneration++;
        setState(State.LOGIN);
        cancelFileChooserCallback();
        resetWebView();
        stopProxyInternal();
        setLoginVisible(true);
        webView.setVisibility(View.GONE);
        setStatus("", TONE_NORMAL);
        ViewerLog.write(this, "Connect cancelled");
        loginOverlay.requestFocus();
        layoutLoginPage();
    }

    private void returnToLogin() {
        if (destroyed || state == State.LOGIN) return;
        ViewerLog.write(this, "Session ended: restoring viewer login");
        connectGeneration++;
        setState(State.LOGIN);
        cancelFileChooserCallback();
        resetWebView();
        // stopProxyInternal waits briefly for in-flight forwards (such as the
        // web viewer's DELETE /api/sessions/{id}) before closing sockets.
        stopProxyInternal();
        setLoginVisible(true);
        webView.setVisibility(View.GONE);
        setStatus("", TONE_NORMAL);
        updatePlaceholder();
        hideKeyboard();
        layoutLoginPage();
        loginOverlay.requestFocus();
        applyImmersiveMode();
    }

    private void resetWebView() {
        if (webView == null) return;
        webView.stopLoading();
        webView.clearHistory();
        webView.loadUrl("about:blank");
        webView.setVisibility(View.GONE);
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
        setState(State.LOGIN);
        cancelFileChooserCallback();
        resetWebView();
        stopProxyInternal();
        finishAndRemoveTask();
    }

    @Override
    protected void onDestroy() {
        destroyed = true;
        connectGeneration++;
        cancelFileChooserCallback();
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

    private boolean isTrustedPage() {
        if (webView == null) return false;
        ProxyServer server = proxyServer;
        if (server == null) return false;
        String url = webView.getUrl();
        if (url == null) return false;
        String origin = server.getLocalOrigin();
        return url.equals(origin) || url.startsWith(origin + "/") || url.startsWith(origin + "?");
    }

    // ---------------------------------------------------------------------
    // File transfer: downloads from the remote host and uploads via SAF.
    // ---------------------------------------------------------------------

    private void startDownload(String url, String userAgent, String contentDisposition,
                               String mimetype) {
        ProxyServer server = proxyServer;
        if (destroyed || state != State.CONNECTED || server == null) {
            Toast.makeText(this, R.string.download_unavailable, Toast.LENGTH_SHORT).show();
            return;
        }
        String localOrigin = server.getLocalOrigin();
        if (!isFileDownloadUrl(url, localOrigin)) {
            ViewerLog.write(this, "Blocked download URL outside loopback file endpoint");
            return;
        }
        long now = SystemClock.elapsedRealtime();
        if (url.equals(lastDownloadUrl) && now - lastDownloadAt < 800L) return;
        lastDownloadUrl = url;
        lastDownloadAt = now;
        final String cookie = CookieManager.getInstance().getCookie(localOrigin);
        final String finalUrl = url;
        Toast.makeText(this, R.string.download_starting, Toast.LENGTH_SHORT).show();
        final Context appContext = getApplicationContext();
        Thread thread = new Thread(() -> {
            HttpURLConnection connection = null;
            InputStream in = null;
            try {
                URL target = new URL(finalUrl);
                connection = (HttpURLConnection) target.openConnection();
                connection.setConnectTimeout(30000);
                connection.setReadTimeout(300000);
                connection.setUseCaches(false);
                connection.setInstanceFollowRedirects(false);
                if (cookie != null && !cookie.isEmpty()) {
                    connection.setRequestProperty("Cookie", cookie);
                }
                if (userAgent != null && !userAgent.isEmpty()) {
                    connection.setRequestProperty("User-Agent", userAgent);
                }
                int status = connection.getResponseCode();
                if (status != 200) throw new IOException("HTTP " + status);
                String disposition = connection.getHeaderField("Content-Disposition");
                if (disposition == null || disposition.isEmpty()) disposition = contentDisposition;
                String mime = connection.getContentType();
                if (mime == null || mime.isEmpty()) mime = mimetype;
                String parsed = TransferUtils.parseContentDispositionFilename(disposition);
                String filename = TransferUtils.sanitizeFilename(parsed,
                        "tailremote-" + System.currentTimeMillis());
                in = connection.getInputStream();
                String location = saveDownload(appContext, filename, mime, in);
                ViewerLog.write(appContext,
                        "Download saved: " + TransferUtils.safeNameForLog(filename));
                mainHandler.post(() -> {
                    if (!destroyed) {
                        Toast.makeText(MainActivity.this,
                                getString(R.string.download_saved, location), Toast.LENGTH_LONG).show();
                    }
                });
            } catch (Exception ex) {
                final String message = ex.getMessage() != null ? ex.getMessage() : ex.toString();
                ViewerLog.write(appContext, "Download failed: " + message);
                mainHandler.post(() -> {
                    if (!destroyed) {
                        Toast.makeText(MainActivity.this,
                                getString(R.string.download_failed, message), Toast.LENGTH_LONG).show();
                    }
                });
            } finally {
                if (in != null) {
                    try {
                        in.close();
                    } catch (IOException ignored) {
                    }
                }
                if (connection != null) connection.disconnect();
            }
        }, "tailremote-download");
        thread.setDaemon(true);
        thread.start();
    }

    private String saveDownload(Context context, String filename, String mime, InputStream in)
            throws IOException {
        String normalizedMime = TransferUtils.normalizeMime(mime);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            ContentResolver resolver = context.getContentResolver();
            ContentValues values = new ContentValues();
            values.put(MediaStore.MediaColumns.DISPLAY_NAME, filename);
            values.put(MediaStore.MediaColumns.MIME_TYPE, normalizedMime);
            values.put(MediaStore.MediaColumns.RELATIVE_PATH,
                    Environment.DIRECTORY_DOWNLOADS + "/TailRemote");
            values.put(MediaStore.MediaColumns.IS_PENDING, 1);
            Uri uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
            if (uri == null) throw new IOException("Unable to create download entry");
            try (OutputStream out = resolver.openOutputStream(uri)) {
                if (out == null) throw new IOException("Unable to open download stream");
                copyStream(in, out);
            } catch (IOException ex) {
                try {
                    resolver.delete(uri, null, null);
                } catch (Exception ignored) {
                }
                throw ex;
            }
            ContentValues done = new ContentValues();
            done.put(MediaStore.MediaColumns.IS_PENDING, 0);
            resolver.update(uri, done, null, null);
            return Environment.DIRECTORY_DOWNLOADS + "/TailRemote/" + filename;
        }
        File base = context.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS);
        if (base == null) base = new File(context.getFilesDir(), "downloads");
        File dir = new File(base, "TailRemote");
        if (!dir.exists() && !dir.mkdirs()) throw new IOException("Unable to create download directory");
        File target = uniqueFile(dir, filename);
        try (OutputStream out = new FileOutputStream(target)) {
            copyStream(in, out);
        }
        return target.getAbsolutePath();
    }

    private static File uniqueFile(File dir, String filename) {
        File candidate = new File(dir, filename);
        if (!candidate.exists()) return candidate;
        int dot = filename.lastIndexOf('.');
        String base = dot > 0 ? filename.substring(0, dot) : filename;
        String extension = dot > 0 ? filename.substring(dot) : "";
        for (int i = 1; i < 10000; i++) {
            candidate = new File(dir, base + " (" + i + ")" + extension);
            if (!candidate.exists()) return candidate;
        }
        return new File(dir, base + "-" + System.currentTimeMillis() + extension);
    }

    private static void copyStream(InputStream in, OutputStream out) throws IOException {
        byte[] buffer = new byte[16384];
        int read;
        while ((read = in.read(buffer)) > 0) {
            out.write(buffer, 0, read);
        }
        out.flush();
    }

    private void launchUploadPicker() {
        Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT);
        intent.addCategory(Intent.CATEGORY_OPENABLE);
        intent.setType("*/*");
        intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
        intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION
                | Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION);
        try {
            startActivityForResult(intent, REQUEST_PICK_UPLOAD);
        } catch (Exception ex) {
            ViewerLog.write(this, "Upload picker unavailable: " + ex.getMessage());
            Toast.makeText(this, R.string.upload_picker_unavailable, Toast.LENGTH_SHORT).show();
        }
    }

    private void cancelFileChooserCallback() {
        ValueCallback<Uri[]> callback = pendingFileChooserCallback;
        pendingFileChooserCallback = null;
        if (callback != null) {
            try {
                callback.onReceiveValue(null);
            } catch (Exception ignored) {
            }
        }
    }

    private List<Uri> collectSelectedUris(Intent data) {
        List<Uri> uris = new ArrayList<>();
        if (data == null) return uris;
        ClipData clip = data.getClipData();
        if (clip != null) {
            for (int i = 0; i < clip.getItemCount(); i++) {
                Uri uri = clip.getItemAt(i).getUri();
                if (uri != null) {
                    rememberReadPermission(uri);
                    uris.add(uri);
                }
            }
        } else if (data.getData() != null) {
            rememberReadPermission(data.getData());
            uris.add(data.getData());
        }
        return uris;
    }

    private void rememberReadPermission(Uri uri) {
        try {
            getContentResolver().takePersistableUriPermission(uri,
                    Intent.FLAG_GRANT_READ_URI_PERMISSION);
        } catch (Exception ignored) {
            // Not all content providers grant persistable permissions; reading
            // immediately in this Activity still works with the transient grant.
        }
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        if (requestCode == REQUEST_WEB_FILE_CHOOSER) {
            ValueCallback<Uri[]> callback = pendingFileChooserCallback;
            pendingFileChooserCallback = null;
            if (callback == null) return;
            Uri[] results = null;
            if (resultCode == RESULT_OK && data != null) {
                List<Uri> uris = collectSelectedUris(data);
                if (!uris.isEmpty()) results = uris.toArray(new Uri[0]);
            }
            callback.onReceiveValue(results);
            return;
        }
        if (requestCode == REQUEST_PICK_UPLOAD) {
            if (resultCode == RESULT_OK && data != null) {
                List<Uri> uris = collectSelectedUris(data);
                if (!uris.isEmpty()) startUploads(uris);
            }
            return;
        }
        super.onActivityResult(requestCode, resultCode, data);
    }

    private void startUploads(List<Uri> uris) {
        ProxyServer server = proxyServer;
        if (destroyed || state != State.CONNECTED || server == null) {
            Toast.makeText(this, R.string.upload_unavailable, Toast.LENGTH_SHORT).show();
            return;
        }
        final String localOrigin = server.getLocalOrigin();
        final String cookie = CookieManager.getInstance().getCookie(localOrigin);
        Toast.makeText(this, getString(R.string.upload_starting, uris.size()),
                Toast.LENGTH_SHORT).show();
        final Context appContext = getApplicationContext();
        final List<Uri> selected = new ArrayList<>(uris);
        Thread thread = new Thread(() -> {
            int uploaded = 0;
            String firstError = null;
            for (Uri uri : selected) {
                FileMetadata metadata = queryFileMetadata(appContext, uri);
                String displayName = TransferUtils.sanitizeFilename(metadata.name,
                        "upload-" + System.currentTimeMillis());
                final String shownName = TransferUtils.safeNameForLog(displayName);
                mainHandler.post(() -> {
                    if (!destroyed) {
                        Toast.makeText(MainActivity.this,
                                getString(R.string.upload_progress, shownName),
                                Toast.LENGTH_SHORT).show();
                    }
                });
                try {
                    uploadUri(appContext, uri, displayName, metadata.size, localOrigin, cookie);
                    uploaded++;
                } catch (Exception ex) {
                    String message = ex.getMessage() != null ? ex.getMessage() : ex.toString();
                    ViewerLog.write(appContext, "Upload failed for " + shownName + ": " + message);
                    if (firstError == null) firstError = message;
                }
            }
            final int successCount = uploaded;
            final String error = firstError;
            mainHandler.post(() -> {
                if (destroyed) return;
                if (error == null) {
                    Toast.makeText(MainActivity.this,
                            getString(R.string.upload_success, successCount),
                            Toast.LENGTH_LONG).show();
                } else {
                    String detail = successCount > 0
                            ? getString(R.string.upload_success, successCount) + " / " + error
                            : error;
                    Toast.makeText(MainActivity.this,
                            getString(R.string.upload_failed, detail), Toast.LENGTH_LONG).show();
                }
            });
        }, "tailremote-upload");
        thread.setDaemon(true);
        thread.start();
    }

    private static final class FileMetadata {
        final String name;
        final long size;

        FileMetadata(String name, long size) {
            this.name = name;
            this.size = size;
        }
    }

    private static FileMetadata queryFileMetadata(Context context, Uri uri) {
        String name = null;
        long size = -1;
        try (Cursor cursor = context.getContentResolver().query(uri,
                new String[]{OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE},
                null, null, null)) {
            if (cursor != null && cursor.moveToFirst()) {
                int nameIndex = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                int sizeIndex = cursor.getColumnIndex(OpenableColumns.SIZE);
                if (nameIndex >= 0 && !cursor.isNull(nameIndex)) name = cursor.getString(nameIndex);
                if (sizeIndex >= 0 && !cursor.isNull(sizeIndex)) size = cursor.getLong(sizeIndex);
            }
        } catch (Exception ignored) {
        }
        if (name == null || name.trim().isEmpty()) {
            String segment = uri.getLastPathSegment();
            name = segment != null && !segment.isEmpty() ? segment : "upload";
        }
        return new FileMetadata(name, size);
    }

    private static void uploadUri(Context context, Uri uri, String displayName, long size,
                                  String localOrigin, String cookie) throws IOException {
        HttpURLConnection connection = null;
        InputStream in = null;
        try {
            URL target = new URL(localOrigin + "/api/files/upload");
            connection = (HttpURLConnection) target.openConnection();
            connection.setRequestMethod("POST");
            connection.setDoOutput(true);
            connection.setConnectTimeout(30000);
            connection.setReadTimeout(300000);
            connection.setUseCaches(false);
            if (size > 0) {
                connection.setFixedLengthStreamingMode(size);
            } else {
                // Zero or unknown ContentProvider size is streamed chunked so
                // an inaccurate metadata value cannot truncate/fail the upload.
                connection.setChunkedStreamingMode(16384);
            }
            connection.setRequestProperty("X-Filename",
                    TransferUtils.encodeFilenameHeader(displayName));
            connection.setRequestProperty("X-Destination", "downloads");
            connection.setRequestProperty("Content-Type", "application/octet-stream");
            // The loopback proxy rewrites Origin to the host origin; the host
            // rejects non-GET requests without it.
            connection.setRequestProperty("Origin", localOrigin);
            if (cookie != null && !cookie.isEmpty()) {
                connection.setRequestProperty("Cookie", cookie);
            }
            in = context.getContentResolver().openInputStream(uri);
            if (in == null) throw new IOException("Unable to open selected file");
            try (OutputStream out = connection.getOutputStream()) {
                copyStream(in, out);
            }
            int status = connection.getResponseCode();
            if (status < 200 || status >= 300) {
                String body = TransferUtils.readBounded(
                        status >= 400 ? connection.getErrorStream() : connection.getInputStream(), 4096);
                throw new IOException("HTTP " + status + (body.isEmpty() ? "" : ": " + body));
            }
            InputStream response = connection.getInputStream();
            if (response != null) {
                try (InputStream ignored = response) {
                    byte[] buffer = new byte[1024];
                    while (ignored.read(buffer) > 0) {
                        // Drain the small JSON response.
                    }
                }
            }
        } finally {
            if (in != null) {
                try {
                    in.close();
                } catch (IOException ignored) {
                }
            }
            if (connection != null) connection.disconnect();
        }
    }

    /** Bridge used by the injected index.html marker. */
    public final class AndroidBridge {
        @JavascriptInterface
        public void onRemoteFirstFrame() {
            if (mainHandler == null) return;
            mainHandler.post(() -> {
                if (destroyed || !isTrustedPage()) return;
                if (state == State.CONNECTING && proxyServer != null) {
                    handleFirstFrame(connectGeneration);
                }
            });
        }

        @JavascriptInterface
        public void onEndSessionFallback() {
            if (mainHandler == null) return;
            mainHandler.post(() -> {
                if (destroyed || !isTrustedPage()) return;
                if (state == State.CONNECTED || state == State.CONNECTING) {
                    ViewerLog.write(MainActivity.this, "Session end bridge fallback triggered");
                    returnToLogin();
                }
            });
        }

        @JavascriptInterface
        public void pickAndUploadFiles() {
            if (mainHandler == null) return;
            mainHandler.post(() -> {
                if (destroyed || !isTrustedPage()) return;
                if (state != State.CONNECTED || proxyServer == null) {
                    Toast.makeText(MainActivity.this, R.string.upload_unavailable,
                            Toast.LENGTH_SHORT).show();
                    return;
                }
                launchUploadPicker();
            });
        }
    }
}
