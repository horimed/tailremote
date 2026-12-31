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
  'android/app/src/main/java/com/tailremote/viewer/MainActivity.java',
  'android/app/src/main/java/com/tailremote/viewer/ProxyServer.java',
  'android/app/src/main/java/com/tailremote/viewer/ViewerConfig.java',
  'android/app/src/main/java/com/tailremote/viewer/AssetSource.java',
  'android/app/src/main/java/com/tailremote/viewer/AndroidAssetSource.java',
  'android/app/src/main/java/com/tailremote/viewer/ViewerLog.java',
  'android/tests/java/ProxyServerTest.java',
  'android/tests/java/ViewerConfigTest.java',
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
const webApp = read('web/app.js');
const windowsProgram = read('windows/viewer/Program.cs');
const appBuild = read('android/app/build.gradle');
const settingsGradle = read('android/settings.gradle');

// --- Manifest requirements ---
check(/android\.permission\.INTERNET/.test(manifest), 'manifest lacks INTERNET permission');
check(/android\.permission\.ACCESS_NETWORK_STATE/.test(manifest), 'manifest lacks ACCESS_NETWORK_STATE');
check(/android:usesCleartextTraffic="true"/.test(manifest), 'cleartext traffic must be permitted for loopback/host HTTP');
check(/android:hardwareAccelerated="true"/.test(manifest), 'hardware acceleration must be enabled for WebRTC video');
check(/android:screenOrientation="landscape"/.test(manifest), 'activity must lock landscape');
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
check(/setRequestedOrientation\(ActivityInfo\.SCREEN_ORIENTATION_LANDSCAPE\)/.test(mainActivity), 'MainActivity must request landscape in code');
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
check(/queryStatus\(/.test(mainActivity), 'session status watcher missing');
check(/ViewerConfig\.CONNECT_TIMEOUT_SECONDS/.test(mainActivity), 'connect timeout not used');
check(/status_auth_rejected/.test(mainActivity), 'auth rejection status not shown');
check(/status_timeout/.test(mainActivity), 'timeout status not shown');
check(/status_connecting/.test(mainActivity), 'connect progress not shown');
check(/returnToLogin\(\)/.test(mainActivity), 'return-to-login handler missing');
check(/onRemoteFirstFrame\(\)/.test(mainActivity), 'first-frame bridge missing');
check(/onEndSession\(\)/.test(mainActivity), 'end-session bridge missing');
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
