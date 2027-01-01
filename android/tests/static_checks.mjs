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
const ids = ['viewerRoot', 'webView', 'loginOverlay', 'logoView', 'inputPanel', 'hostInput',
  'connectButton', 'statusLabel', 'poweredLabel', 'quitButton'];
for (const id of ids) {
  check(new RegExp(`android:id="@\\+id/${id}"`).test(layout), `layout missing id ${id}`);
  check(new RegExp(`R\\.id\\.${id}\\b`).test(mainActivity), `MainActivity does not bind R.id.${id}`);
}
check(/<WebView/.test(layout), 'layout must contain WebView');
check(/@drawable\/login_background/.test(layout), 'login background drawable not referenced');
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
  && /loginOverlay\.setVisibility\(View\.VISIBLE\)/.test(mainActivity),
  'failConnection must be state guarded and restore the login overlay');
check(/removeAllCookies\(cleared ->/.test(mainActivity)
  && mainActivity.indexOf('cookieManager.flush();') < mainActivity.indexOf('webView.loadUrl(url);')
  && mainActivity.indexOf('removeAllCookies(cleared ->') < mainActivity.indexOf('webView.loadUrl(url);'),
  'cookie clear must complete before loadUrl');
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
check(!/windowsTouchViewer =[\s\S]{0,200}ANDROID_VIEWER/.test(webApp),
  'Android must keep mobile gesture-first touch path');
check(/id="screen"/.test(read('web/index.html')), 'web index screen video missing');
check(/id="endRemote"/.test(read('web/index.html')), 'web endRemote button missing');
check(/androidUpload/.test(viewerConfig) && /pickAndUploadFiles/.test(viewerConfig),
  'Android upload button/bridge not injected');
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

if (failures.length) {
  console.error(`Android static checks FAILED (${failures.length} of ${checks}):`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log(`Android static checks passed (${checks} checks).`);
