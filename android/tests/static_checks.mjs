#!/usr/bin/env node
// Static contract checks for the Android viewer when no Android SDK/JDK is
// available. Verifies the manifest orientation/fullscreen config, resource and
// code wiring, Windows viewer parity constants, web marker integration, and
// bundled asset fidelity.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const androidDir = path.resolve(__dirname, '..');
const repoRoot = path.resolve(androidDir, '..');
const failures = [];
let checks = 0;

function check(condition, message) {
  checks++;
  if (!condition) failures.push(message);
}

function read(relPath, root = repoRoot) {
  return fs.readFileSync(path.join(root, relPath), 'utf8');
}

function exists(relPath, root = repoRoot) {
  return fs.existsSync(path.join(root, relPath));
}

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

// --- Project skeleton ---
for (const file of [
  'android/settings.gradle',
  'android/build.gradle',
  'android/gradle.properties',
  'android/app/build.gradle',
  'android/app/proguard-rules.pro',
  'android/app/src/main/AndroidManifest.xml',
  'android/app/src/main/res/layout/activity_viewer.xml',
  'android/app/src/main/res/values/strings.xml',
  'android/app/src/main/res/values/colors.xml',
  'android/app/src/main/res/values/styles.xml',
  'android/app/src/main/res/xml/data_extraction_rules.xml',
  'android/app/src/main/java/com/tailremote/viewer/MainActivity.java',
  'android/app/src/main/java/com/tailremote/viewer/ScrollLockedWebView.java',
  'android/app/src/main/java/com/tailremote/viewer/ProxyServer.java',
  'android/app/src/main/java/com/tailremote/viewer/ViewerConfig.java',
  'android/app/src/main/java/com/tailremote/viewer/ConnectWatchPolicy.java',
  'android/app/src/main/java/com/tailremote/viewer/TransferUtils.java',
  'android/app/src/main/java/com/tailremote/viewer/AssetSource.java',
  'android/app/src/main/java/com/tailremote/viewer/AndroidAssetSource.java',
  'android/app/src/main/java/com/tailremote/viewer/ViewerLog.java',
  'android/tests/java/ProxyServerTest.java',
  'android/tests/java/ViewerConfigTest.java',
  'android/tests/java/ConnectWatchPolicyTest.java',
  'android/tests/java/TransferUtilsTest.java',
  'android/README.md',
]) {
  check(exists(file), `missing expected file: ${file}`);
}

const manifest = read('android/app/src/main/AndroidManifest.xml');
const layout = read('android/app/src/main/res/layout/activity_viewer.xml');
const strings = read('android/app/src/main/res/values/strings.xml');
const colors = read('android/app/src/main/res/values/colors.xml');
const styles = read('android/app/src/main/res/values/styles.xml');
const mainActivity = read('android/app/src/main/java/com/tailremote/viewer/MainActivity.java');
const scrollLockedWebView = read('android/app/src/main/java/com/tailremote/viewer/ScrollLockedWebView.java');
const proxyServer = read('android/app/src/main/java/com/tailremote/viewer/ProxyServer.java');
const viewerConfig = read('android/app/src/main/java/com/tailremote/viewer/ViewerConfig.java');
const connectPolicy = read('android/app/src/main/java/com/tailremote/viewer/ConnectWatchPolicy.java');
const transferUtils = read('android/app/src/main/java/com/tailremote/viewer/TransferUtils.java');
const readme = read('android/README.md');
const webApp = read('web/app.js');
const windowsProgram = read('windows/viewer/Program.cs');
const appBuild = read('android/app/build.gradle');
const settingsGradle = read('android/settings.gradle');

// --- Manifest requirements ---
check(/android\.permission\.INTERNET/.test(manifest), 'manifest lacks INTERNET permission');
check(/android\.permission\.ACCESS_NETWORK_STATE/.test(manifest), 'manifest lacks ACCESS_NETWORK_STATE');
check(/android:usesCleartextTraffic="true"/.test(manifest), 'cleartext traffic must be permitted for loopback/host HTTP');
check(/android:hardwareAccelerated="true"/.test(manifest), 'hardware acceleration must be enabled for WebRTC video');
check(/android:allowBackup="false"/.test(manifest), 'allowBackup must be disabled for session safety');
check(/android:dataExtractionRules="@xml\/data_extraction_rules"/.test(manifest)
  && /android:fullBackupContent="false"/.test(manifest),
  'backup extraction rules must exclude WebView/SharedPreferences data');
check(/android:screenOrientation="sensorLandscape"/.test(manifest), 'activity must lock sensorLandscape');
const configChanges = (manifest.match(/android:configChanges="([^"]+)"/) || [])[1] || '';
for (const token of ['orientation', 'screenSize', 'screenLayout', 'smallestScreenSize', 'keyboard', 'keyboardHidden', 'navigation', 'density', 'uiMode']) {
  check(configChanges.includes(token), `configChanges missing ${token}`);
}
check(/<activity[\s\S]*android:name="\.MainActivity"/.test(manifest), 'MainActivity not declared');
check(/android:exported="true"/.test(manifest), 'launcher activity must be exported=true');
check(/android:windowSoftInputMode="adjustResize/.test(manifest), 'soft keyboard should resize login layout');
check(/android:theme="@style\/Theme\.TailRemoteViewer"/.test(manifest), 'viewer theme not applied');

// --- Theme / immersive launch ---
check(/Theme\.Material\.NoActionBar\.Fullscreen/.test(styles), 'theme must remove action bar and go fullscreen');
check(/name="android:windowFullscreen">true</.test(styles), 'theme windowFullscreen must be true');
check(/name="android:windowNoTitle">true</.test(styles), 'theme windowNoTitle must be true');
check(/setRequestedOrientation\(ActivityInfo\.SCREEN_ORIENTATION_SENSOR_LANDSCAPE\)/.test(mainActivity),
  'MainActivity must request sensor landscape in code');
check(/onConfigurationChanged\(/.test(mainActivity) && /SCREEN_ORIENTATION_SENSOR_LANDSCAPE/.test(mainActivity),
  'configuration change must re-assert sensor landscape');
check(/setOnApplyWindowInsetsListener/.test(mainActivity), 'window insets listener missing');
check(/handleWindowInsets/.test(mainActivity) && /DisplayCutout/.test(mainActivity),
  'cutout/safe-area inset handling missing');
check(/insetLeft/.test(mainActivity) && /loginOverlay\.setPadding/.test(mainActivity),
  'login overlay safe padding missing');
check(/compact/.test(mainActivity) && /tiny/.test(mainActivity),
  'compact/IME login layout fallback missing');
check(/statusLabel\.setMaxLines/.test(mainActivity) && /poweredLabel\.setVisibility/.test(mainActivity),
  'short-height layout must hide/limit footer/status');
check(/applyImmersiveMode\(\)/.test(mainActivity), 'immersive mode helper missing');
check(/SYSTEM_UI_FLAG_IMMERSIVE_STICKY/.test(mainActivity), 'legacy immersive sticky flag missing');
check(/WindowInsetsController/.test(mainActivity), 'API 30+ WindowInsetsController handling missing');
check(/BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE/.test(mainActivity), 'transient bar behavior missing');
check(/FLAG_KEEP_SCREEN_ON/.test(mainActivity), 'keep screen on missing');
check(/onConfigurationChanged\(/.test(mainActivity), 'configuration-change handler missing');
check(/onSaveInstanceState\(/.test(mainActivity), 'state save handler missing');
check(/onDestroy\(/.test(mainActivity) && /webView\.destroy\(\)/.test(mainActivity) && /stopProxyInternal\(\)/.test(mainActivity),
  'activity teardown must stop proxy and destroy WebView');
check(/LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES/.test(mainActivity), 'display cutout handling missing');

// --- Layout / resources ---
const ids = ['viewerRoot', 'loginBackgroundView', 'webView', 'loginOverlay', 'logoView', 'inputPanel', 'hostInput',
  'connectButton', 'statusLabel', 'poweredLabel', 'quitButton'];
for (const id of ids) {
  check(new RegExp(`android:id="@\\+id/${id}"`).test(layout), `layout missing id ${id}`);
  check(new RegExp(`R\\.id\\.${id}\\b`).test(mainActivity), `MainActivity does not bind R.id.${id}`);
}
check(/<com\.tailremote\.viewer\.ScrollLockedWebView/.test(layout),
  'layout must use ScrollLockedWebView');
check(!/<WebView\b/.test(layout), 'layout must not use a plain scrollable WebView');
check(/android:overScrollMode="never"/.test(layout), 'WebView overScrollMode must be never in XML');
check(/android:scrollbars="none"/.test(layout), 'WebView scrollbars must be none in XML');
check(/android:nestedScrollingEnabled="false"/.test(layout),
  'WebView nested scrolling must be disabled in XML');
check(/@drawable\/login_background/.test(layout), 'login background drawable not referenced');
const bgIndex = layout.indexOf('android:id="@+id/loginBackgroundView"');
const bgStart = layout.lastIndexOf('<ImageView', bgIndex);
const bgEnd = layout.indexOf('/>', bgIndex);
const bgTag = bgIndex >= 0 && bgStart >= 0 && bgEnd > bgIndex ? layout.slice(bgStart, bgEnd + 2) : '';
check(bgTag.length > 0
  && /android:layout_width="match_parent"/.test(bgTag)
  && /android:layout_height="match_parent"/.test(bgTag)
  && /android:scaleType="fitXY"/.test(bgTag)
  && /android:scaleX="1\.10"/.test(bgTag)
  && /android:scaleY="1\.20"/.test(bgTag)
  && /android:clickable="false"/.test(bgTag)
  && /android:focusable="false"/.test(bgTag)
  && /@drawable\/login_background/.test(bgTag)
  && !/layout_margin|fitsSystemWindows/.test(bgTag),
  'login background must be a non-clickable full-bleed ImageView that crops its transparent frame to the edges');
const overlayTagMatch = layout.match(/<FrameLayout\s+[^>]*android:id="@\+id\/loginOverlay"[^>]*>/);
const overlayTag = overlayTagMatch ? overlayTagMatch[0] : '';
const webViewIndex = layout.indexOf('android:id="@+id/webView"');
const overlayIndex = layout.indexOf('android:id="@+id/loginOverlay"');
check(overlayTag.length > 0
  && !/android:background="@drawable\/login_background"/.test(overlayTag)
  && /android:clickable="true"/.test(overlayTag)
  && /android:focusable="true"/.test(overlayTag)
  && webViewIndex >= 0 && webViewIndex < bgIndex && bgIndex < overlayIndex,
  'layer order must be webView -> loginBackgroundView -> clickable loginOverlay');
const inputPanelTag = (layout.match(/<FrameLayout[\s\S]*?android:id="@\+id\/inputPanel"[\s\S]*?>/) || [''])[0];
const connectButtonTag = (layout.match(/<ImageButton[\s\S]*?android:id="@\+id\/connectButton"[\s\S]*?\/>/) || [''])[0];
const hostInputTag = (layout.match(/<EditText[\s\S]*?android:id="@\+id\/hostInput"[\s\S]*?\/>/) || [''])[0];
check(/android:layout_width="240dp"/.test(inputPanelTag)
  && /android:layout_height="44dp"/.test(inputPanelTag)
  && /android:textSize="14sp"/.test(hostInputTag)
  && /android:paddingEnd="50dp"/.test(hostInputTag)
  && /android:layout_width="44dp"/.test(connectButtonTag)
  && /android:layout_height="44dp"/.test(connectButtonTag)
  && /android:padding="7\.5dp"/.test(connectButtonTag)
  && !/android:layout_marginEnd/.test(connectButtonTag),
  'default login input/button dimensions must be reduced in XML while button view stays 44dp with centered 29dp icon');
check(/@drawable\/logo_large/.test(layout), 'logo drawable not referenced');
check(/@drawable\/enter/.test(layout), 'enter drawable not referenced');
check(/@drawable\/quit/.test(layout), 'quit drawable not referenced');
check(/@drawable\/login_input_bg/.test(layout), 'input background not referenced');

const referencedStrings = new Set();
for (const match of (layout + mainActivity).matchAll(/R\.string\.([A-Za-z0-9_]+)|@string\/([a-z0-9_]+)/g)) {
  referencedStrings.add(match[1] || match[2]);
}
for (const name of referencedStrings) {
  check(new RegExp(`<string name="${name}">`).test(strings), `missing string resource: ${name}`);
}
const referencedColors = new Set();
for (const match of (layout + mainActivity).matchAll(/R\.color\.([A-Za-z0-9_]+)|@color\/([a-z0-9_]+)/g)) {
  referencedColors.add(match[1] || match[2]);
}
for (const name of referencedColors) {
  check(new RegExp(`<color name="${name}">`).test(colors), `missing color resource: ${name}`);
}
const referencedDrawables = new Set();
for (const match of (layout + mainActivity).matchAll(/R\.drawable\.([A-Za-z0-9_]+)|@drawable\/([a-z0-9_]+)/g)) {
  referencedDrawables.add(match[1] || match[2]);
}
for (const name of referencedDrawables) {
  const hasPng = exists(`android/app/src/main/res/drawable-nodpi/${name}.png`);
  const hasXml = exists(`android/app/src/main/res/drawable/${name}.xml`);
  check(hasPng || hasXml, `missing drawable resource: ${name}`);
}
// Layout ids referenced by R.id must exist in the layout.
for (const match of mainActivity.matchAll(/R\.id\.([A-Za-z0-9_]+)/g)) {
  check(new RegExp(`android:id="@\\+id/${match[1]}"`).test(layout), `MainActivity references unknown id ${match[1]}`);
}

// --- Bundled login assets must match the Windows viewer (visual parity) ---
const assetPairs = [
  ['android/app/src/main/res/drawable-nodpi/login_background.png', 'windows/viewer/main_blue.png'],
  ['android/app/src/main/res/drawable-nodpi/logo_large.png', 'windows/viewer/logo_large.png'],
  ['android/app/src/main/res/drawable-nodpi/enter.png', 'windows/viewer/enter.png'],
  ['android/app/src/main/res/drawable-nodpi/quit.png', 'windows/viewer/quit.png'],
  ['android/app/src/main/res/drawable-nodpi/ic_launcher.png', 'web/icon-180.png'],
];
for (const [androidAsset, source] of assetPairs) {
  check(exists(androidAsset) && exists(source), `asset pair missing: ${androidAsset} / ${source}`);
  if (exists(androidAsset) && exists(source)) {
    check(sha256File(path.join(repoRoot, androidAsset)) === sha256File(path.join(repoRoot, source)),
      `bundled asset differs from source: ${androidAsset}`);
  }
}

// --- Windows viewer parity constants ---
check(/public static final int DIRECT_PORT = 7444;/.test(viewerConfig), 'DIRECT_PORT must be 7444');
check(/public static final String DIRECT_TOKEN = "HORIMED";/.test(viewerConfig), 'DIRECT_TOKEN must be HORIMED');
check(/TAILREMOTE_VERSION = "v2\.5\.1"/.test(viewerConfig), 'TailRemote footer version must match Windows viewer');
check(/private const int DirectPort = 7444;/.test(windowsProgram), 'Windows viewer port changed unexpectedly');
check(/private const string DirectToken = "HORIMED";/.test(windowsProgram), 'Windows viewer token changed unexpectedly');
check(/private const string TailRemoteVersion = "v2\.5\.1";/.test(windowsProgram), 'Windows viewer version changed unexpectedly');
check(strings.includes('Powered by TailRemote v2.5.1'), 'footer string missing version');
check(strings.includes('Customized for HORIMED'), 'footer string missing HORIMED branding');
check(strings.includes('输入受控端 IP'), 'login placeholder missing');
check(strings.includes('连接码与受控端不一致'), 'auth rejected status message missing');
check(strings.includes('30 秒内未建立远程桌面连接'), 'timeout status message missing');

// --- MainActivity behavior wiring ---
check(/class MainActivity extends Activity/.test(mainActivity), 'MainActivity must extend Activity');
check(/setJavaScriptEnabled\(true\)/.test(mainActivity), 'WebView JavaScript must be enabled');
check(/setDomStorageEnabled\(true\)/.test(mainActivity), 'WebView DOM storage must be enabled');
check(/setMediaPlaybackRequiresUserGesture\(false\)/.test(mainActivity), 'WebView autoplay must be enabled');
check(/addJavascriptInterface\(new AndroidBridge\(\)/.test(mainActivity), 'JS bridge not installed');
check(/CookieManager\.getInstance\(\)\.getCookie/.test(mainActivity), 'WebView cookies not used for status polling');
check(!/tr_direct/.test(mainActivity + viewerConfig + proxyServer + connectPolicy + transferUtils),
  'Android viewer must not use the legacy tr_direct cookie');
check(!/legacyDirectCookie/.test(mainActivity + viewerConfig),
  'legacyDirectCookie must not be present in Android sources');
check(/onReceivedHttpError/.test(mainActivity), 'host auth rejection via WebView HTTP error not handled');
check(/connectPath\(\)/.test(mainActivity) && /\/api\/status/.test(mainActivity),
  'WebView HTTP error handler must recognize login and /api/status URLs');
check(/ConnectWatchPolicy/.test(mainActivity) && /shouldQueryStatus/.test(mainActivity),
  'connect watcher must use ConnectWatchPolicy');
check(/NO_COOKIE_GRACE_MS/.test(connectPolicy) && /shouldQueryStatus\(long elapsedMs, boolean hasCookie\)/.test(connectPolicy),
  'policy must probe /api/status without cookie after grace');
check(/isAuthRejectedStatus/.test(connectPolicy) && /401/.test(connectPolicy) && /403/.test(connectPolicy) && /429/.test(connectPolicy),
  'policy must reject 401/403/429 as auth failure');
check(!/else if \(httpStatus == 200\)/.test(connectPolicy)
  && /else \{\s*consecutiveAuthRejected = 0;\s*\}/.test(connectPolicy),
  'any non-auth status (0/5xx/200) must reset the auth-rejection streak');
check(exists('android/tests/java/ConnectWatchPolicyTest.java')
  && /401 after network error/.test(read('android/tests/java/ConnectWatchPolicyTest.java'))
  && /502 breaks streak/.test(read('android/tests/java/ConnectWatchPolicyTest.java')),
  'policy regression tests for 401->0->401 and 401->502->401 missing');
check(/QUERY_STATUS_WITHOUT_COOKIE|hasCookie \? cookie : null/.test(mainActivity),
  'watcher must query /api/status without a cookie when cookie jar is empty');
const watcherBlock = (mainActivity.split('private void startConnectWatcher')[1] || '').split('private int queryStatus')[0];
check(watcherBlock.length > 0 && !/handleFirstFrame/.test(watcherBlock) && !/handleConnected/.test(watcherBlock),
  'watcher must not hide the login screen; only first-frame callback may');
check(/onRemoteFirstFrame\(\)/.test(mainActivity) && /handleFirstFrame\(/.test(mainActivity),
  'first-frame callback must hide login via handleFirstFrame');
check(/queryStatus\(/.test(mainActivity), 'session status watcher missing');
check(/queryStatus\(server, hasCookie \? cookie : null\)/.test(mainActivity),
  'no-cookie status probe missing in watcher');
check(/ConnectWatchPolicy\.TIMEOUT_MS|CONNECT_TIMEOUT_SECONDS/.test(connectPolicy + mainActivity), 'connect timeout not used');
check(/status_auth_rejected/.test(mainActivity), 'auth rejection status not shown');
check(/status_timeout/.test(mainActivity), 'timeout status not shown');
check(/status_connecting/.test(mainActivity), 'connect progress not shown');
check(/returnToLogin\(\)/.test(mainActivity), 'return-to-login handler missing');
check(/onRemoteFirstFrame\(\)/.test(mainActivity), 'first-frame bridge missing');
check(/onEndSessionFallback\(\)/.test(mainActivity), 'delayed end-session fallback bridge missing');
check(!/ViewerLog\.write\([^;]*DIRECT_TOKEN/.test(mainActivity) && !/" token="/.test(mainActivity),
  'access code must not be logged in plain text');
check(/enum State/.test(mainActivity) && /volatile State state/.test(mainActivity)
  && /volatile int connectGeneration/.test(mainActivity) && /volatile boolean destroyed/.test(mainActivity)
  && /volatile ProxyServer proxyServer/.test(mainActivity),
  'state machine fields must be volatile');
check(/failConnection\(int generation/.test(mainActivity)
  && /state != State\.CONNECTING/.test(mainActivity)
  && /setLoginVisible\(true\)/.test(mainActivity)
  && /loginOverlay\.setVisibility\(visibility\)/.test(mainActivity)
  && /loginBackgroundView\.setVisibility\(visibility\)/.test(mainActivity),
  'failConnection must be state guarded and restore the login overlay/background');
check(/removeAllCookies\(cleared ->/.test(mainActivity)
  && mainActivity.indexOf('cookieManager.flush();') < mainActivity.indexOf('webView.loadUrl(url);')
  && mainActivity.indexOf('removeAllCookies(cleared ->') < mainActivity.indexOf('webView.loadUrl(url);'),
  'cookie clear must complete before loadUrl');
check(/ScrollLockedWebView webView/.test(mainActivity), 'MainActivity must use ScrollLockedWebView');
check(/webView\.setOverScrollMode\(View\.OVER_SCROLL_NEVER\)/.test(mainActivity)
  && /webView\.setNestedScrollingEnabled\(false\)/.test(mainActivity)
  && /webView\.setScrollContainer\(false\)/.test(mainActivity)
  && /webView\.setHorizontalFadingEdgeEnabled\(false\)/.test(mainActivity)
  && /webView\.setVerticalFadingEdgeEnabled\(false\)/.test(mainActivity),
  'WebView native scroll/over-scroll lock missing');
check(/settings\.setTextZoom\(100\)/.test(mainActivity), 'WebView text zoom lock missing');
const insetsStart = mainActivity.indexOf('private WindowInsets handleWindowInsets');
const insetsEnd = mainActivity.indexOf('private void configureWebView', insetsStart);
const insetsMethod = insetsStart >= 0 && insetsEnd > insetsStart
  ? mainActivity.slice(insetsStart, insetsEnd) : '';
check(insetsMethod.length > 0
  && /DisplayCutout/.test(insetsMethod)
  && /getSafeInsetLeft/.test(insetsMethod) && /getSafeInsetTop/.test(insetsMethod)
  && /getSafeInsetRight/.test(insetsMethod) && /getSafeInsetBottom/.test(insetsMethod)
  && !/WindowInsets\.Type\.systemBars\(/.test(insetsMethod)
  && !/getSystemWindowInset/.test(insetsMethod)
  && !/getInsetsIgnoringVisibility/.test(insetsMethod),
  'fullscreen insets must use display-cutout only (no system-bar/status-bar insets)');
check(/lp\.setMargins\(0, 0, 0, imeBottom\)/.test(insetsMethod)
  && /loginOverlay\.setPadding\(cutLeft, cutTop, cutRight, controlBottom\)/.test(insetsMethod)
  && /Math\.max\(cutBottom, imeBottom\)/.test(insetsMethod)
  && !/setMargins\(left, top, right, bottom\)/.test(mainActivity)
  && /webView\.setPadding\(0, 0, 0, 0\)/.test(mainActivity),
  'WebView must be full-bleed (top/left/right zero, only IME bottom margin); login controls use cutout/IME padding');
check(/setDecorFitsSystemWindows\(false\)/.test(mainActivity)
  && /WindowInsets\.Type\.ime\(\)/.test(insetsMethod)
  && /WindowInsets\.CONSUMED/.test(insetsMethod)
  && /setLoginVisible\(false\)/.test(mainActivity)
  && /setLoginVisible\(true\)/.test(mainActivity),
  'edge-to-edge decorFitsSystemWindows=false + manual IME inset handling missing');
check(/private void handleFirstFrame[\s\S]{0,900}setLoginVisible\(false\)[\s\S]{0,250}webView\.setVisibility\(View\.VISIBLE\)/.test(mainActivity)
  && /private void failConnection[\s\S]{0,1100}setLoginVisible\(true\)/.test(mainActivity)
  && /private void cancelConnect[\s\S]{0,1100}setLoginVisible\(true\)/.test(mainActivity)
  && /private void returnToLogin[\s\S]{0,1300}setLoginVisible\(true\)/.test(mainActivity)
  && /failConnection\(generation,\s*getString\(R\.string\.status_timeout\), TONE_ERROR\)/.test(mainActivity),
  'login background/overlay must stay visible while connecting/failing/timing out and hide only on first frame');
check(/inputW = Math\.min\(dp\(340, density\)/.test(mainActivity)
  && /Math\.max\(dp\(220, density\), \(int\) \(w \* 0\.28f\)\)/.test(mainActivity)
  && /int inputH = dp\(44, density\);/.test(mainActivity)
  && /int visualInputH = tiny \? dp\(34, density\) : compact \? dp\(38, density\) : dp\(44, density\);/.test(mainActivity)
  && /new InsetDrawable\(inputBg, 0, verticalInset, 0, verticalInset\)/.test(mainActivity)
  && /inputLp\.height = inputH;/.test(mainActivity)
  && /buttonIconSize = tiny \? dp\(22, density\) : compact \? dp\(24, density\) : dp\(29, density\)/.test(mainActivity)
  && /hostInput\.setTextSize\(TypedValue\.COMPLEX_UNIT_SP, tiny \? 12f : compact \? 13f : 14f\)/.test(mainActivity),
  'login input/button must be visibly smaller with responsive text sizing');
check(/connectLp\.width = inputH;/.test(mainActivity)
  && /connectLp\.height = inputH;/.test(mainActivity)
  && /connectLp\.setMarginEnd\(0\);/.test(mainActivity)
  && /int buttonPad = Math\.max\(0, \(inputH - buttonIconSize\) \/ 2\);/.test(mainActivity)
  && /connectButton\.setPadding\(buttonPad, buttonPad, buttonPad, buttonPad\);/.test(mainActivity)
  && !/TouchDelegate/.test(mainActivity)
  && !/setTouchDelegate/.test(mainActivity),
  'button view itself must stay 44x44dp with centered 29/24/22dp icon via symmetric padding (no clamped TouchDelegate)');
check(!/buttonSize|buttonEnd|buttonPadY/.test(mainActivity),
  'old 34/28/26dp icon/right-inset variables must be removed');
check(inputPanelTag.length > 0 && /android:layout_height="44dp"/.test(inputPanelTag),
  'inputPanel touch height must stay 44dp in every mode');
const webViewTag = (layout.match(/<com\.tailremote\.viewer\.ScrollLockedWebView[\s\S]*?\/>/) || [''])[0];
check(webViewTag.length > 0 && !/android:layout_margin/.test(webViewTag)
  && !/fitsSystemWindows/.test(layout),
  'fullscreen WebView/layout must not declare margins or fitsSystemWindows');
check(/class ScrollLockedWebView extends WebView/.test(scrollLockedWebView)
  && /setOverScrollMode\(OVER_SCROLL_NEVER\)/.test(scrollLockedWebView)
  && /setNestedScrollingEnabled\(false\)/.test(scrollLockedWebView)
  && /requestDisallowInterceptTouchEvent\(true\)/.test(scrollLockedWebView)
  && /onOverScrolled\(0, 0, true, true\)/.test(scrollLockedWebView)
  && /public void scrollTo\(int x, int y\)/.test(scrollLockedWebView)
  && /super\.scrollTo\(0, 0\)/.test(scrollLockedWebView)
  && /public void computeScroll\(\)/.test(scrollLockedWebView),
  'ScrollLockedWebView native scroll lock incomplete');
check(/setDownloadListener/.test(mainActivity), 'WebView DownloadListener missing');
check(/startDownload\(/.test(mainActivity) && /saveDownload\(/.test(mainActivity)
  && /MediaStore\.Downloads/.test(mainActivity) && /getExternalFilesDir/.test(mainActivity),
  'in-app download saving missing');
check(/TransferUtils\.parseContentDispositionFilename/.test(mainActivity)
  && /TransferUtils\.sanitizeFilename/.test(mainActivity),
  'download filename parsing/sanitization missing');
check(/onShowFileChooser/.test(mainActivity) && /ACTION_OPEN_DOCUMENT/.test(mainActivity),
  'file chooser upload support missing');
check(/pickAndUploadFiles/.test(mainActivity) && /uploadUri\(/.test(mainActivity)
  && /\/api\/files\/upload/.test(mainActivity) && /X-Filename/.test(mainActivity)
  && /connection\.setRequestProperty\("Origin", localOrigin\)/.test(mainActivity),
  'Android upload entry point or upload request missing');
check(/if \(size > 0\) \{\s*connection\.setFixedLengthStreamingMode\(size\);\s*\} else \{/.test(mainActivity),
  'uploads must use chunked mode for zero/unknown provider size');
check(/setFixedLengthStreamingMode/.test(mainActivity) && /setChunkedStreamingMode/.test(mainActivity),
  'streaming upload mode missing');
check(/filePathCallback\.onReceiveValue\(null\);\s*return true;/.test(mainActivity),
  'onShowFileChooser rejection must callback null and return true');
check(/failConnection[\s\S]{0,400}cancelFileChooserCallback\(\);/.test(mainActivity)
  && /returnToLogin[\s\S]{0,400}cancelFileChooserCallback\(\);/.test(mainActivity),
  'pending file chooser callback must be cancelled on fail/return to login');
check(/onActivityResult/.test(mainActivity) && /collectSelectedUris/.test(mainActivity),
  'activity result file selection handling missing');
check(/isTrustedPage\(\)/.test(mainActivity), 'JS bridge page trust check missing');
check(/setDownloadListener/.test(mainActivity) && /isFileDownloadUrl/.test(mainActivity),
  'download URL interception missing');
check(/truncateUtf8PreservingExtension/.test(transferUtils) && /codePointAt/.test(transferUtils)
  && /Character\.charCount/.test(transferUtils),
  'download filename must be truncated by UTF-8 bytes preserving surrogate pairs');
check(/getSharedPreferences\(ViewerConfig\.PREF_FILE/.test(mainActivity), 'remembered host preference missing');
check(/PREF_LAST_HOST/.test(mainActivity), 'last host persistence missing');
check(/EXTRA_HOST/.test(mainActivity) && /EXTRA_AUTO/.test(mainActivity), '--host/--auto equivalent extras missing');
check(/loadUrl\("about:blank"\)/.test(mainActivity), 'WebView teardown to about:blank missing');
check(/shouldOverrideUrlLoading/.test(mainActivity), 'navigation guard missing');
check(/onPermissionRequest/.test(mainActivity) && /request\.deny\(\)/.test(mainActivity), 'WebView permission requests should be denied');
check(/onBackPressed/.test(mainActivity), 'back-key handling missing');
check(/moveTaskToBack\(true\)/.test(mainActivity), 'backgrounding connected session missing');

// --- ProxyServer behavior wiring ---
check(/class ProxyServer/.test(proxyServer), 'ProxyServer class missing');
check(/127\.0\.0\.1/.test(proxyServer), 'proxy must bind loopback only');
check(/__tailremote_viewer\/return/.test(proxyServer), 'return endpoint missing');
check(/same-origin/.test(proxyServer), 'return endpoint must require same-origin');
check(/X-TailRemote-Viewer-Token/.test(viewerConfig) || /X-TailRemote-Viewer-Token/.test(proxyServer),
  'return token header missing');
check(/RETURN_TOKEN_HEADER/.test(proxyServer), 'proxy must use the return token header constant');
check(/constantTimeEquals/.test(proxyServer), 'constant-time token compare missing');
check(/returnToken = ViewerConfig\.newReturnToken\(\)/.test(proxyServer), 'return token must rotate on use');
check(/\/api\//.test(proxyServer) && /\/t\//.test(proxyServer) && /\/files\//.test(proxyServer),
  'proxy must forward host API/token/file paths');
check(/buildInjectionScript/.test(proxyServer), 'index marker injection missing');
check(/rewriteLocation/.test(proxyServer), 'redirect Location rewrite missing');
check(/setProperty\("sun\.net\.http\.allowRestrictedHeaders"/.test(proxyServer),
  'Origin forwarding workaround missing');
check(/Transfer-Encoding/.test(proxyServer) && /chunked/.test(proxyServer), 'chunked HTTP support missing');
check(/targetOrigin/.test(proxyServer) && /Origin/.test(proxyServer), 'Origin rewriting missing');
check(/Cache-Control: no-store/.test(proxyServer), 'no-store asset header missing');
check(/private static final class BodyReader/.test(proxyServer)
  && !/readRequestBody/.test(proxyServer),
  'request bodies must be streamed by BodyReader, not fully buffered');
check(/setChunkedStreamingMode\(16384\)/.test(proxyServer)
  && /requestBody\.write\(buffer, 0, read\)/.test(proxyServer),
  'streaming upload forwarding missing');
check(/Unexpected EOF in chunked request body/.test(proxyServer)
  && /Unexpected EOF in request body/.test(proxyServer),
  'BodyReader must reject truncated fixed/chunked request bodies');
check(/if \(!completed\) \{[\s\S]{0,400}connection\.disconnect\(\);/.test(proxyServer),
  'truncated upload must abort upstream connection without clean close');
check(/activeForwards/.test(proxyServer) && /stop\(long forwardGraceMs\)/.test(proxyServer),
  'proxy stop grace for in-flight DELETE requests missing');
const stopBlock = (proxyServer.split('public void stop(long forwardGraceMs)')[1] || '').split('private static final class Header')[0];
check(stopBlock.indexOf('Thread.sleep') < stopBlock.indexOf('running = false;')
  && /activeForwards\.get\(\) == 0/.test(stopBlock),
  'proxy must keep listener open during stop grace window');
check(/RawUploadServer/.test(read('android/tests/java/ProxyServerTest.java'))
  && /testTruncatedUploads/.test(read('android/tests/java/ProxyServerTest.java'))
  && /testStopAcceptsLateConnectionDuringGrace/.test(read('android/tests/java/ProxyServerTest.java')),
  'proxy truncated upload/stop-grace regression tests missing');

// --- Web viewer integration (backwards-compatible with Windows) ---
check(/window\.__TAILREMOTE_WINDOWS_VIEWER__ === true \|\| window\.__TAILREMOTE_ANDROID_VIEWER__ === true/.test(webApp),
  'web viewer end-session branch must accept Android wrapper flag');
check(/window\.__TAILREMOTE_WINDOWS_VIEWER__ === true/.test(webApp), 'Windows wrapper flag must remain supported');
check(/window\.__TAILREMOTE_ANDROID_VIEWER__/.test(webApp), 'Android flag missing in web app');
check(/const windowsTouchViewer =\s*\n\s*touchViewer &&\s*\n\s*\(window\.__TAILREMOTE_WINDOWS_VIEWER__ === true \|\|/.test(webApp),
  'Android flag must not enable Windows-specific touch timing');
const windowsTouchExpr = (webApp.split('const windowsTouchViewer =')[1] || '').split(';')[0];
check(!/ANDROID_VIEWER/.test(windowsTouchExpr),
  'Windows touch timing expression must not include the Android wrapper flag');
const webInput = read('web/input.js');
const webInputTouch = read('web/input-touch.js');
const inputTouchTests = read('tests/input-touch.test.mjs');
check(/const wrapperAndroid = window\.__TAILREMOTE_ANDROID_VIEWER__ === true;/.test(webApp)
  && /const touchViewer =\s*wrapperAndroid \|\|/.test(webApp)
  && /const androidTouchViewer = wrapperAndroid;/.test(webApp),
  'Android wrapper marker must authoritatively enable touch mode and androidTouchViewer');
check(/installInput\(\{[\s\S]{0,200}androidTouchViewer,/.test(webApp),
  'app.js must pass androidTouchViewer to installInput');
check(/export function installInput\(\{[^}]*androidTouchViewer = false/.test(webInput)
  && /installTouchInput\(\{[\s\S]{0,300}androidTouchViewer,/.test(webInput),
  'input.js must forward androidTouchViewer to installTouchInput');
check(/export function installTouchInput\(\{[\s\S]{0,240}androidTouchViewer = false/.test(webInputTouch),
  'installTouchInput must accept androidTouchViewer');
check(/const totalTravel = Math\.hypot\(totalDx, totalDy\)/.test(webInputTouch)
  && /travel < \(g\.count === 1 \? 5 : 3\)[\s\S]{0,160}totalTravel >= TAP_SLOP_PX/.test(webInputTouch)
  && /Math\.max\(travel, totalTravel\) < tapSlop/.test(webInputTouch),
  'Android drag must use cumulative travel threshold for slow drags');
check(/if \(androidTouchViewer && g\.direct && g\.count === 1 && !g\.drag && g\.target[\s\S]{0,1200}g\.drag = true;[\s\S]{0,700}pointer\('move', 0, modifiers\(\)\);[\s\S]{0,160}pointer\('down', 0, modifiers\(\)\);[\s\S]{0,260}pointer\('move', 0, modifiers\(\)\);/.test(webInputTouch),
  'Android single-finger drag must emit remote left down/move/up sequence');
check(/desktopPending/.test(webInputTouch) && /windowsTouchViewer/.test(webInputTouch),
  'Windows touch timing path must remain present');
check(/Android single-finger drag emits mousedown/.test(inputTouchTests)
  && /Android long press without movement still emits a right click/.test(inputTouchTests)
  && /Android double tap still emits two left clicks/.test(inputTouchTests)
  && /Android pair landing classification separates simultaneous pinch from sequential scroll/.test(inputTouchTests)
  && /Android pair motion classifier separates anchored drag, pinch and ambiguous parallel movement/.test(inputTouchTests)
  && /Android quick sequential hold \+ second finger drag scrolls across all human landing intervals/.test(inputTouchTests)
  && /Android merged\/batched two-touch start with anchored drag still scrolls/.test(inputTouchTests)
  && /Android quick sequential outward second-finger drag with anchor jitter stays scroll/.test(inputTouchTests)
  && /Android quick sequential slow 3px second-finger steps still accumulate full wheel distance/.test(inputTouchTests)
  && /Android delayed touchstart \(>180ms\) followed by real two-finger spread still pinches/.test(inputTouchTests)
  && /Android simultaneous two-finger spread zooms locally and never emits wheel/.test(inputTouchTests)
  && /Android simultaneous two-finger parallel fast drag is not misclassified as scroll/.test(inputTouchTests)
  && /Android sequential hold \+ second finger drag scrolls at arbitrary position and ignores anchor jitter/.test(inputTouchTests)
  && /Android sequential second finger horizontal drag emits horizontal wheel/.test(inputTouchTests)
  && /Android sequential outward second-finger drag stays scroll/.test(inputTouchTests)
  && /Android sequential pair release without drag emits no unintended click/.test(inputTouchTests),
  'Android touch input gesture semantics regression tests missing');
check(exists('android/tests/remote_drag_browser_test.mjs'),
  'remote drag browser simulation test missing');
check(/scrollbar|滚动条/i.test(readme) && /left-button|左键|mousedown/i.test(readme),
  'README must document Android remote drag mapping');
check(/export const ANDROID_WHEEL_SENSITIVITY = 2\.0;/.test(webInputTouch)
  && /export const PAIR_PINCH_LANDING_WINDOW_MS = 180;/.test(webInputTouch)
  && /export function classifyPairLandingMode/.test(webInputTouch)
  && /export const ANDROID_PAIR_ANCHOR_MIN_PX = 8;/.test(webInputTouch)
  && /export const ANDROID_PAIR_ANCHOR_FLOOR_PX = 6;/.test(webInputTouch)
  && /export const ANDROID_PAIR_ANCHOR_FAST_LOCK_PX = 20;/.test(webInputTouch)
  && /export const ANDROID_PAIR_PINCH_MIN_SPREAD_PX = 10;/.test(webInputTouch)
  && /export const ANDROID_PAIR_PINCH_FAST_SPREAD_PX = 36;/.test(webInputTouch)
  && /export function classifyAndroidPairMotion/.test(webInputTouch)
  && /function scrollDragOffset/.test(webInputTouch)
  && /function pairFingerMoves/.test(webInputTouch)
  && /function resolveAndroidPairMotion/.test(webInputTouch)
  && /function lockAndroidPairScroll/.test(webInputTouch)
  && /pairScrollStart/.test(webInputTouch)
  && /pairLandingHint/.test(webInputTouch)
  && /pairLaterStart/.test(webInputTouch)
  && /pairPinchLocked/.test(webInputTouch)
  && /gesture\.pairLandingHint = landingMode;/.test(webInputTouch)
  && /gesture\.kind = 'pinch';/.test(webInputTouch)
  && /if \(androidTouchViewer && g\.kind === 'pinch' && !g\.pairPinchLocked\)/.test(webInputTouch)
  && /const pinchActive = !androidTouchViewer \|\| g\.pairPinchLocked;/.test(webInputTouch)
  && /Math\.abs\(distance - g\.pinchStartSpan\) > 0\.5/.test(webInputTouch)
  && /zoom\.zoomAt\(\(g\.pinchStartScale \* distance\) \/ g\.pinchStartSpan, g\.last, p, true\)/.test(webInputTouch)
  && /g\.pairOffsetDx/.test(webInputTouch) && /g\.pairOffsetDy/.test(webInputTouch)
  && /g\.pairEmittedDx/.test(webInputTouch) && /g\.pairEmittedDy/.test(webInputTouch)
  && /\(g\.pairOffsetDx \|\| 0\) - \(g\.pairEmittedDx \|\| 0\)\) \* ANDROID_WHEEL_SENSITIVITY/.test(webInputTouch)
  && /\(g\.pairOffsetDy \|\| 0\) - \(g\.pairEmittedDy \|\| 0\)\) \* ANDROID_WHEEL_SENSITIVITY/.test(webInputTouch),
  'Android pair motion resolver/scroll finger offset/wheel sensitivity missing');
check(/else \{\s*send\(\{ type: 'wheel', \.\.\.state\.pos, dx: -dx, dy: -dy, modifiers: modifiers\(\) \}\);\s*trackVelocity\(g, dx, dy\);\s*\}/.test(webInputTouch),
  'non-Android two-finger wheel sensitivity path must remain unchanged');
check(/Android sequential anchored drag gives 4x sensitivity and consistent up\/down direction/.test(inputTouchTests)
  && /Android slow small-step sequential drag accumulates to the same wheel distance/.test(inputTouchTests)
  && /Android sequential parallel drag is 2x more sensitive than non-Android baseline/.test(inputTouchTests)
  && /Windows\/non-Android two-finger wheel sensitivity remains unchanged/.test(inputTouchTests),
  'Android wheel sensitivity/direction/accumulation/Windows isolation tests missing');
const remoteDragBrowser = read('android/tests/remote_drag_browser_test.mjs');
check(/sequential parallel 50px drag expected ~100 wheel dy/.test(remoteDragBrowser)
  && /anchored 60px second-finger drag expected ~120 wheel dy/.test(remoteDragBrowser)
  && /anchor jitter must not emit wheel/.test(remoteDragBrowser)
  && /quick \(<180ms\) two-finger landing must pinch zoom/.test(remoteDragBrowser)
  && /slow \(>180ms\) sequential outward drag must not pinch zoom/.test(remoteDragBrowser)
  && /Real-human landing intervals \(50\/100\/180\/250\/400ms\)/.test(remoteDragBrowser)
  && /landing anchored drag expected ~120 wheel dy/.test(remoteDragBrowser)
  && /batched anchored drag expected ~120 wheel dy/.test(remoteDragBrowser)
  && /anchor jitter alone must not scroll/.test(remoteDragBrowser)
  && /late second landing \+ real spread must still pinch zoom/.test(remoteDragBrowser)
  && /simultaneous two-finger parallel drag must not emit wheel/.test(remoteDragBrowser)
  && /simultaneous pinch must not emit wheel/.test(remoteDragBrowser)
  && /anchoredWheel\.length >= 4/.test(remoteDragBrowser),
  'browser CDP test must cover landing intervals, batching, anchor jitter, pinch-vs-scroll and wheel sensitivity');
check(/ANDROID_WHEEL_SENSITIVITY|2x|4x|2 倍|4 倍/i.test(readme)
  && /wheel|滚轮/i.test(readme)
  && /PAIR_PINCH_LANDING_WINDOW_MS/.test(readme)
  && /full-bleed|铺满|空白/i.test(readme),
  'README must document wheel sensitivity, landing semantics and fullscreen full-bleed fix');
check(exists('android/tests/real_zoom_browser_test.mjs'),
  'real zoom.js pinch/parallel-drag browser test missing');
const realZoomBrowser = read('android/tests/real_zoom_browser_test.mjs');
check(/parallel unchanged-span drag must not call zoomAt/.test(realZoomBrowser)
  && /parallel drag moved local frame elastically/.test(realZoomBrowser)
  && /parallel drag left settled frame displaced/.test(realZoomBrowser)
  && /real pinch spread did not call zoomAt/.test(realZoomBrowser)
  && /real pinch spread did not scale up/.test(realZoomBrowser)
  && /real pinch did not enlarge frame/.test(realZoomBrowser),
  'real zoom.js browser test must assert no elastic pan on unchanged span and normal pinch zoom');
check(/real_zoom_browser_test\.mjs/.test(readme)
  && /webView → loginBackgroundView → loginOverlay/.test(readme)
  && /above\*\* the WebView/.test(readme)
  && /44×44/.test(readme)
  && /29\/24\/22 dp/.test(readme)
  && /centered/.test(readme)
  && /50\/100\/180\/250\/400 ms/.test(readme)
  && /motion overrides landing timing/i.test(readme),
  'README must document layer order, centered 29/24/22dp icon in 44x44 target and motion-based landing semantics');
check(/id="screen"/.test(read('web/index.html')), 'web index screen video missing');
check(/id="endRemote"/.test(read('web/index.html')), 'web endRemote button missing');
check(/androidUpload/.test(viewerConfig) && /pickAndUploadFiles/.test(viewerConfig),
  'Android upload button/bridge not injected');
check(/tailremote-android-scroll-lock/.test(viewerConfig)
  && /position:fixed!important/.test(viewerConfig)
  && /overflow:hidden!important/.test(viewerConfig)
  && /overscroll-behavior:none!important/.test(viewerConfig)
  && /touch-action:none!important/.test(viewerConfig),
  'Android injected CSS root scroll lock missing');
check(/window\.scrollTo\(0,0\)/.test(viewerConfig)
  && /resetRootScroll/.test(viewerConfig)
  && /addEventListener\('touchmove'/.test(viewerConfig)
  && /passive:false,capture:true/.test(viewerConfig)
  && /gesturestart/.test(viewerConfig) && /dragstart/.test(viewerConfig)
  && /selectstart/.test(viewerConfig),
  'Android injected JS root scroll/touch/gesture lock missing');
check(/#stage\.desktopView\.actualPixels\{overflow:auto!important;touch-action:auto!important/.test(viewerConfig)
  && viewerConfig.indexOf('#stage.desktopView.actualPixels') > viewerConfig.indexOf('#stage{position:absolute'),
  'actualPixels stage must override lock with overflow:auto + touch-action:auto');
check(/st\.classList\.contains\('actualPixels'\)/.test(viewerConfig),
  'resetRootScroll must keep actualPixels exception');
check(/transferQueue/.test(viewerConfig) && /tqList/.test(viewerConfig)
  && /getComputedStyle\(el\)/.test(viewerConfig)
  && /overflowY/.test(viewerConfig) && /overflowX/.test(viewerConfig)
  && /scrollHeight>el\.clientHeight/.test(viewerConfig)
  && /scrollWidth>el\.clientWidth/.test(viewerConfig),
  'generic scrollable ancestor detection and transferQueue/tqList whitelist missing');
check(/el\.closest\('dialog,input,textarea,select,#toolbar,#revealBar,#mouseDock'\)/.test(viewerConfig),
  'dialog/input/toolbar scroll exceptions missing');
check(/function isSelectableTarget/.test(viewerConfig)
  && /closest\('input,textarea,dialog'\)/.test(viewerConfig)
  && /selectstart'[\s\S]{0,160}isSelectableTarget/.test(viewerConfig),
  'selectstart must exempt dialog/input/textarea but keep stage locked');
check(/var rootLockTimer=setInterval\(resetRootScroll,500\)/.test(viewerConfig)
  && /clearInterval\(rootLockTimer\)/.test(viewerConfig)
  && /addEventListener\('pagehide',stopRootLockTimer\)/.test(viewerConfig)
  && /addEventListener\('beforeunload',stopRootLockTimer\)/.test(viewerConfig),
  'root scroll reset timer must be stored and cleared on pagehide/unload');
check(/setTextZoom\(100\)/.test(mainActivity)
  && /font scaling/.test(mainActivity),
  'textZoom=100 must be documented with its reason');
check(/setTextZoom\(100\)/.test(readme) && /soft keyboard|软键盘/i.test(readme)
  && /accessibility/i.test(readme),
  'README must note textZoom reason and device verification for keyboard/dialog/accessibility scroll');
check(exists('android/tests/scroll_lock_browser_test.mjs'),
  'browser simulation test missing');
check(readmeIncludesRootLockFix(readme), 'README must document the screen/window scroll lock fix');
// Syntax-check the injected inline script reconstructed from ViewerConfig.java.
const injectedScript = extractInjectedScript(viewerConfig);
if (injectedScript === null) {
  check(false, 'could not reconstruct injected script from ViewerConfig.java');
} else {
  const scriptMatch = injectedScript.match(/<script>([\s\S]*)<\/script>/);
  check(Boolean(scriptMatch), 'injected marker must contain a <script> block');
  if (scriptMatch) {
    try {
      new Function(scriptMatch[1]);
      check(true, 'injected JS syntax valid');
    } catch (err) {
      check(false, `injected JS syntax invalid: ${err.message}`);
    }
  }
  check(/<style id="tailremote-android-scroll-lock">/.test(injectedScript),
    'injected marker must include scroll lock style');
}
check(/onEndSessionFallback/.test(viewerConfig) && /},1500\)/.test(viewerConfig),
  'end-session bridge fallback must be delayed behind return POST');
check(!/\.onEndSession\)/.test(viewerConfig), 'end-session bridge must not fire immediately');
check(/setInterval/.test(viewerConfig) && /readySent/.test(viewerConfig),
  'first-frame bridge must be one-shot and poll-fallback backed');
check(/TransferUtils/.test(transferUtils) && /parseContentDispositionFilename/.test(transferUtils)
  && /encodeFilenameHeader/.test(transferUtils) && /sanitizeFilename/.test(transferUtils),
  'TransferUtils helpers missing');
check(/UTF-8 truncation/.test(read('android/tests/java/TransferUtilsTest.java')),
  'TransferUtilsTest missing UTF-8 byte truncation test');
check(/Downloads/.test(readme) && /上传/.test(readme) && /下载/.test(readme),
  'README must document upload/download behavior');
check(/first frame|首帧/i.test(readme), 'README must document first-frame login hide criterion');
check(/sensorLandscape/.test(readme), 'README must document sensorLandscape');
check(/v2\.6|tr_sess|Cookie jar|cookie/i.test(readme), 'README must document host cookie jar');
check(/listener stays open|listener remains open/i.test(readme),
  'README must document stop grace listener behavior');

// --- Gradle wiring ---
check(/assets\.srcDirs = \[rootProject\.file\('\.\.\/web'\)\]/.test(appBuild), 'web/ is not packaged as assets');
check(/compileSdk 35/.test(appBuild), 'compileSdk unexpected');
check(/minSdk 24/.test(appBuild), 'minSdk unexpected');
check(/options\.encoding = 'UTF-8'/.test(appBuild), 'Java compile encoding must be UTF-8');
check(/id 'com\.android\.application' version '8\.7\.3'/.test(read('android/build.gradle')), 'AGP version unexpected');
check(/include ':app'/.test(settingsGradle), 'app module not included');

// --- Wrapper files ---
check(exists('android/gradlew') || exists('android/gradlew.bat'),
  'Gradle wrapper scripts missing (run from android/)');
check(exists('android/gradle/wrapper/gradle-wrapper.properties'), 'gradle-wrapper.properties missing');

function decodeJavaString(raw) {
  try {
    return JSON.parse('"' + raw + '"');
  } catch {
    return raw;
  }
}

function extractInjectedScript(javaSource) {
  const start = javaSource.indexOf('public static String buildInjectionScript');
  const end = javaSource.indexOf('public static String credentialsInconsistentMessage', start);
  if (start < 0 || end < 0) return null;
  const body = javaSource.slice(start, end);
  const consts = {};
  for (const match of javaSource.matchAll(/public static final String (\w+)\s*=\s*"((?:[^"\\]|\\.)*)"/g)) {
    consts[match[1]] = decodeJavaString(match[2]);
  }
  const vars = {
    safeToken: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
  };
  let output = '';
  let search = 0;
  while (true) {
    const index = body.indexOf('.append(', search);
    if (index < 0) break;
    let cursor = index + '.append('.length;
    const argStart = cursor;
    let depth = 1;
    let inString = false;
    let escaped = false;
    for (; cursor < body.length; cursor++) {
      const ch = body[cursor];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inString = false;
      } else if (ch === '"') {
        inString = true;
      } else if (ch === '(') {
        depth++;
      } else if (ch === ')') {
        depth--;
        if (depth === 0) break;
      }
    }
    const arg = body.slice(argStart, cursor).trim();
    if (arg.startsWith('"') && arg.endsWith('"')) {
      output += decodeJavaString(arg.slice(1, -1));
    } else if (Object.prototype.hasOwnProperty.call(consts, arg)) {
      output += consts[arg];
    } else if (Object.prototype.hasOwnProperty.call(vars, arg)) {
      output += vars[arg];
    }
    search = cursor + 1;
  }
  return output;
}

function readmeIncludesRootLockFix(text) {
  return /ScrollLockedWebView|overscroll-behavior|viewport lock|屏幕.*固定/i.test(text);
}

// --- Release signing must stay external to the repository ---
const releaseGradle = read('android/app/build.gradle');
check(/TAILREMOTE_ANDROID_SIGNING_PROPERTIES/.test(releaseGradle)
  && /\.tailremote\/android-release\/signing\.properties/.test(releaseGradle)
  && /hasReleaseSigning/.test(releaseGradle)
  && /signingConfig signingConfigs\.release/.test(releaseGradle)
  && !/storePassword\s*=\s*['"][^'"]+['"]/.test(releaseGradle)
  && !/keyPassword\s*=\s*['"][^'"]+['"]/.test(releaseGradle),
  'release signing must load external gitignored properties without hardcoded secrets');
const gitignore = read('.gitignore');
check(/\*\.jks/.test(gitignore) && /\*\.keystore/.test(gitignore) && /signing\.properties/.test(gitignore)
  && /keystore\.properties/.test(gitignore),
  'keystores/signing properties must be git-ignored');
check(/### Release signing/.test(readme)
  && /TAILREMOTE_ANDROID_SIGNING_PROPERTIES/.test(readme)
  && /app-release\.apk/.test(readme)
  && /app-release-unsigned\.apk/.test(readme),
  'README must document release signing workflow');

if (failures.length) {
  console.error(`Android static checks FAILED (${failures.length} of ${checks}):`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log(`Android static checks passed (${checks} checks).`);
