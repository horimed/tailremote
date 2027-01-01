# TailRemote Viewer (Android)

Android viewer wrapper aligned with `windows/viewer`. It embeds the repository's existing `web/` viewer snapshot, serves it from a loopback HTTP proxy, and displays it in a full-screen sensor-landscape WebView so the Android client reuses the upstream TailRemote WebRTC/signaling, touch/mouse/keyboard input, clipboard text, display switching, stream mode and auto-reconnect implementation.

The controlled computer still runs the normal TailRemote host in Direct mode. Like the Windows viewer, this wrapper connects with the fixed Direct port **7444** and fixed access code **HORIMED**; the login page only asks for the controlled host's IP/hostname and remembers the last value.

## Features (parity with `windows/viewer`)

- **HORIMED login page**: full-screen `main_blue.png` background, `logo_large.png` wordmark, centered rounded IP input (`输入受控端 IP`), embedded arrow connect button (`enter.png`), status/progress line, footer `Powered by TailRemote v2.5.1 · Customized for HORIMED`, and top-right quit button (`quit.png`). All login image assets are byte-identical to the Windows viewer assets.
- **Connection configuration**: accepts `192.168.1.10`, optional `http://`/`https://`, optional port/path (validated then replaced by fixed `7444`), IPv6 `[::1]`; last entered host is saved in SharedPreferences (`TailRemoteViewer` / `last-host`). Empty/malformed input shows the same Chinese validation messages as the Windows viewer.
- **Connect progress, auth rejection & timeout**: starts the loopback proxy, clears stale loopback cookies asynchronously, opens `/t/HORIMED` in the WebView, and polls `/api/status` every 500 ms using the WebView cookie jar. The watcher only handles authentication failure and the 30-second timeout:
  - Wrong access codes are rejected quickly: the host redirects bad `/t/<code>` links to `/` with no Set-Cookie, then `/api/status` returns `401/403/429`. Both the WebView `onReceivedHttpError` hook for `/t/HORIMED` and `/api/status`, and `ConnectWatchPolicy`'s no-cookie `/api/status` probe after a 2-second grace period (requiring two consecutive auth rejections) lead to `连接码与受控端不一致…` instead of waiting 30 seconds. Any non-auth outcome (`200`, `0`/network failure, `5xx`) resets the consecutive auth-rejection streak, so `401 → network error → 401` never falsely fails authentication and an unreachable host still times out normally.
  - The login screen hides **only on the remote first-frame callback** (injected JS bridge watching the `<video id="screen">` playing/loaded events with a polling fallback), never merely because `/api/status` reports a connected session. Pressing Back while connecting cancels and returns to the login page.
- **Remote desktop display**: the bundled `web/` viewer runs inside a hardware-accelerated WebView with JavaScript, DOM storage, cookies, autoplay and WebRTC enabled; target host is reached only through the loopback proxy (`/api/`, `/t/`, `/T/`, `/files/` are forwarded; `/`, `/index.html`, `/display/<id>` serve the embedded SPA).
- **Input control**: reuses the web viewer's touch-first mobile path (direct absolute touch cursor, long-press right click, touch mouse dock with left/right/wheel, soft keyboard + IME composition + special key bar, hardware keyboard events, clipboard paste). On the Android wrapper, a single-finger drag past the 16 px tap slop now emits a real remote left-button sequence (`mousedown` at the touch-start point → pressed mouse moves with scaled coordinates → `mouseup` on release), so remote scrollbar thumbs, sliders and window edges can be dragged immediately without waiting for a long press; cumulative travel is used so slow small-step drags still cross the threshold. Taps (with the existing double-tap/one-hand-zoom window), double-taps, long-press right clicks, mouse dock, soft keyboard and text input keep their existing paths; while the local view is zoomed or the soft keyboard is open, single-finger drag continues to pan the local zoomed/keyboard view. The Android wrapper deliberately does **not** set the Windows-only marker; it uses the separate `__TAILREMOTE_ANDROID_VIEWER__`/`androidTouchViewer` flag so Windows touch timings remain unchanged.
- **Android pair-gesture semantics (pinch vs wheel)**: landing timing is **no longer the sole gate** because real Android WebViews often deliver the second touchstart quickly (<180 ms), batch/coalesce both touchstarts, or stall between events. `PAIR_PINCH_LANDING_WINDOW_MS = 180` is kept only as a prior for ambiguous parallel motion; after both fingers are down the mode is resolved from actual finger movement by `classifyAndroidPairMotion` / `resolveAndroidPairMotion` with 2-sample hysteresis:
  - **Anchored drag → scroll**: one finger moves at least `ANDROID_PAIR_ANCHOR_MIN_PX = 8 px` while the other stays within `max(6 px, 35% of the dominant finger)` (jitter tolerance). Two consecutive anchored samples or a dominant move >= `20 px` lock scroll; the later-landing finger drives remote wheel scrolling from any position (or the dominant finger when both touchstarts were merged and no later finger id exists), and the anchor finger is ignored afterwards. This overrides a quick/batched landing-time “pinch” guess, so fast human hold-one-then-drag-other gestures work across 50/100/180/250/400 ms intervals, event coalescing, slight anchor jitter, and outward drags along the finger axis; slow 3 px steps accumulate the full distance when scroll locks.
  - **Real pinch → zoom**: distance changes >= `ANDROID_PAIR_PINCH_MIN_SPREAD_PX = 10 px` while both fingers participate (the lesser finger moved >= 4 px). Two pinch samples or a spread >= `36 px` lock pinch; `zoomAt` is called only after pinch locks, so jitter/parallel movement cannot elastically pan `zoom.js`.
  - **Ambiguous parallel drag → landing prior**: both fingers move together with unchanged spacing. A simultaneous landing (same event or <=180 ms hint) stays provisional pinch (no wheel, no `zoomAt`; no unintended click); a sequential landing hint (>180 ms or first finger moved/armed) becomes scroll once the dominant finger moves >= 8 px. Two-finger spread/contract still zooms even if the second touchstart arrived after a WebView stall (>180 ms), and lifting without dragging emits no unintended click.
  - The Android wrapper marker is authoritative in `web/app.js` (`wrapperAndroid = window.__TAILREMOTE_ANDROID_VIEWER__ === true` forces `touchViewer` and `androidTouchViewer`), so Android gesture semantics apply even if the WebView reports unusual pointer/touch capabilities; Windows/non-Android behavior is unchanged.
- **Android wheel sensitivity**: the Windows host converts touch wheel pixels at `WHEEL_DELTA / 100` (~100 CSS px per notch), and previously a stationary anchor finger halved the two-finger centre travel (~200 CSS px per notch). Android scroll now tracks the dragging finger's cumulative offset from where it landed (later-landing finger when known, otherwise dominant moving finger) and multiplies each increment by `ANDROID_WHEEL_SENSITIVITY = 2.0`. This gives ~2x sensitivity for sequential parallel two-finger drags and ~4x for anchored one-finger hold + second-finger drags (within the requested 2–4x range; the constant multiplier keeps precision controlled while the full dragging-finger delta removes the old centre halving), supports both vertical and horizontal drags with the natural direction (drag up → positive wheel dy/scroll down; drag down → negative; drag right → negative wheel dx), accumulates slow small steps from the first moved pixel (host also accumulates remainders into notches), and tracks fling inertia from the scaled deltas. Simultaneous pinch zoom, single-finger drag/click/long-press, soft keyboard/local zoom and the Windows/non-Android path are unchanged.
- **Fixed screen window (touch drag/scroll lock)**: the whole viewer must stay pinned while touch dragging remote scroll areas. The wrapper injects an Android-only `<style>`/JS viewport lock (`html`/`body` fixed, `overflow:hidden`, `overscroll-behavior:none`, `touch-action:none`, root scroll resets, capture-phase `touchmove`/gesture/drag/selection guards) before the web viewer boots, and hosts the page in `ScrollLockedWebView`, which discards native WebView over-scroll/scroll offsets, disables nested scrolling/scrollbars/fading edges/text zoom, requests disallow-intercept on touch down, and is kept full-bleed with zero margins/padding so the Chromium viewport matches the whole window. Touch events are never consumed natively and still flow to the web viewer's own touch/wheel/mouse handlers. The touch/gesture guard exempts inputs/textareas/selects/dialogs, `#toolbar`/`#revealBar`/`#mouseDock`, `#transferQueue`/`.tqList`, and generically any ancestor with `overflow-x`/`overflow-y` set to `auto`/`scroll` that is actually scrollable; `#stage.desktopView.actualPixels` keeps `overflow:auto` + `touch-action:auto` and is excluded from the root-scroll reset. `selectstart` is blocked on the remote stage but allowed inside dialogs/inputs/textareas so panel text selection works. The periodic root-scroll reset interval is cleared on `pagehide`/`beforeunload`. `WebSettings.setTextZoom(100)` is intentionally kept so system font scaling cannot resize fixed web layouts into extra scroll overflow (system display magnification remains available); soft keyboard, dialog, and accessibility-focus-induced scrolling still need real-device verification (see checklist).
- **File downloads（下载） (remote host → device)**: a WebView `DownloadListener` and navigation guard intercept the web viewer's `/api/files/download?token=…` links (so the remote desktop page never navigates to a file response). The app fetches the file through the still-running loopback proxy with the WebView session cookie and `Content-Disposition` filename sanitization (truncated by UTF-8 byte budget while preserving the extension and surrogate pairs). On API 29+ files are saved via MediaStore under `Downloads/TailRemote/<name>`; on API 24–28 they are saved under the app-specific external `Android/data/com.tailremote.viewer/files/Download/TailRemote/` directory (no storage permission needed). A toast reports the saved location or failure.
- **File uploads (device → remote host)**: the Android wrapper injects an `上传` button into the web viewer's top-left clean controls; it opens the system document picker (SAF, multi-select), and uploads the selected files to the host's `/api/files/upload` endpoint with `X-Destination: downloads`, encoded `X-Filename`, loopback `Origin`, and the WebView session cookie. Files land in the controlled host's Downloads folder. Uploads use fixed-length streaming only when the provider reports `size > 0`, otherwise chunked streaming, so zero/unknown provider metadata cannot fail the transfer. The standard `WebChromeClient.onShowFileChooser` path is also implemented (rejecting/handling callbacks safely, with any pending chooser callback cancelled when returning to login/failing).
- **Session end, reconnect & cleanup**: the web viewer's top-left `结束` button invokes the primary path `POST /__tailremote_viewer/return` (same one-shot token + Origin/Host/Sec-Fetch-Site security contract as the Windows wrapper). An injected 1.5-second delayed JS bridge fallback only covers a failed return request, so the web viewer's `DELETE /api/sessions/{id}` is not cut off early; during the proxy's stop grace window (150 ms settle plus up to 750 ms for in-flight forwards) the listener stays open so a just-issued DELETE connection can still be accepted and completed before sockets close. Truncated/aborted request bodies (mid-body EOF for fixed-length or chunked uploads) abort the upstream connection and return 502 rather than synthesizing a clean terminating chunk. The Activity uses an explicit `LOGIN → CONNECTING → CONNECTED → LOGIN` state machine with volatile state fields; failure/cancel/return restore the login overlay, hide/reset the WebView, stop the proxy and clear the status. Disconnects while connected are handled by the web viewer's built-in reconnect overlay/automatic reconnect.
- **Sensor landscape + immersive + safe areas**: the Activity declares `android:screenOrientation="sensorLandscape"` and requests `SCREEN_ORIENTATION_SENSOR_LANDSCAPE` in code, supporting both landscape directions. The theme is `Theme.Material.NoActionBar.Fullscreen`; the Activity hides status/navigation bars with sticky immersive mode (API 30+ `WindowInsetsController`, legacy flags below), re-applies it on focus/resume/configuration changes, and keeps the screen on. On API 30+ the window uses `setDecorFitsSystemWindows(false)` so the root draws edge-to-edge under status/navigation bars and display cutout (previously the decor could inset the whole content, leaving a black left/top strip in landscape). Insets are handled explicitly: `WindowInsets.Type.ime()` reserves only a bottom margin on the WebView (and bottom padding on login controls) when the soft keyboard is visible; display-cutout safe insets pad only the login overlay controls (logo, host input, quit) so they stay clear of a notch. The login background is a dedicated non-clickable full-bleed `ImageView` layered **above** the WebView and **below** the touch-intercepting transparent login overlay (`webView → loginBackgroundView → loginOverlay`), stretched (`fitXY`) and overscanned (`scaleX=1.10`, `scaleY=1.20`) to crop the PNG's built-in semi-transparent frame so opaque artwork reaches the physical left/top/right/bottom edges with no black side strip. While connecting/loading the WebView cannot hide the HORIMED background because the background sits above it; only the first-frame callback calls `setLoginVisible(false)`, hiding both background and overlay to reveal the WebView, while failure/timeout/cancel/return-to-login call `setLoginVisible(true)` to restore both. The WebView is always full-bleed with zero top/left/right margins and zero padding: system-bar/status-bar/cutout insets are deliberately **not** applied to content. Compact/tiny login layout fallbacks (hiding footer/logo/status and moving/shrinking input) plus the manual IME bottom padding keep input/status/footer clear when the soft keyboard opens. `configChanges` covers rotation/screen size/keyboard/ui-mode/density/font changes so the WebView session is not destroyed; state is saved/restored and `onDestroy` stops the proxy and destroys the WebView safely.
- **Login input/button sizing**: the IP input and enter button were visibly reduced while keeping text/click usability. Normal landscape: input width = 28% of content width clamped to 220–340 dp, visible box height 44 dp, text 14 sp; compact (keyboard/short height <260 dp): 30% clamped 210–300 dp, visible box height 38 dp, text 13 sp; tiny (<140 dp): 30% clamped 190–260 dp, visible box height 34 dp, text 12 sp. The enter button artwork was reduced another ~15% to 29/24/22 dp (normal/compact/tiny) and is centered with symmetric inner padding inside the 44×44 dp button view; host-input end padding is adjusted to avoid overlap. To keep the touch target honest, the interactive `inputPanel` and the enter `ImageButton` view itself stay 44 dp high/44×44 dp in every mode: compact/tiny draw the rounded visual box vertically inset via `InsetDrawable` while the panel remains 44 dp, and shrink the enter button artwork to 29/24/22 dp through symmetric inner padding inside the 44×44 dp button view (icon centered, not clipped). There is no clamped `TouchDelegate`; the clickable button view is genuinely 44×44 dp on all modes. `layoutLoginPage` reflows on rotation/IME inset changes without overlap.

## What is intentionally different / not covered

- **Desktop drag-and-drop** of files onto the viewer is a browser/desktop behavior and is not available in Android WebView; use the injected `上传` button (or web file inputs) for uploads and the clipboard file download toast/links for downloads.
- **Clipboard**: text paste/clipboard sync follows the web viewer's WebView capabilities (`navigator.clipboard` availability varies by Android WebView/OEM); local file drag-and-drop is desktop-only.
- **Runtime device verification** was not possible in the development environment (no physical Android device or emulator attached). The APK and tests below are provided for owner/device verification; untested on-device paths include real WebRTC video/audio (HEVC/H.264), CookieManager/Origin/Host forwarding against a live host, touch/soft-keyboard coordinate mapping, cutout/IME layout across devices, wrong-code behavior against a live host, and actual file download/upload/list handling. See the verification section for the checks that were executed.
- **Release packaging**: release signing is supported via an external signing properties file outside the repository (see Release signing below); minification and bundling `LICENSE`/`THIRD_PARTY_LICENSES.md` into the APK remain follow-up work. Without signing credentials `assembleRelease` still builds but produces `app-release-unsigned.apk`.
- `targetSdk 34` is used; upgrading to future targets (Android 16 / target 36) may change large-screen orientation behavior and needs renewed device validation.

## Project layout

```text
android/
  settings.gradle, build.gradle, gradle.properties
  app/build.gradle                 # compiles web/ directly as Android assets
  app/src/main/AndroidManifest.xml
  app/src/main/java/com/tailremote/viewer/
    MainActivity.java              # login UI, WebView, state machine, media/file transfer, insets/lifecycle
    ViewerConfig.java              # fixed port/token, target parser, status/return-token/injection script helpers
    ConnectWatchPolicy.java        # pure-Java auth/timeout watcher policy (no-cookie grace, 401/403/429)
    TransferUtils.java             # pure-Java download filename parsing/sanitizing + upload header encoding
    ProxyServer.java               # pure-Java loopback asset server + streaming reverse proxy
    AssetSource.java               # asset access abstraction (JVM-testable)
    AndroidAssetSource.java        # AssetManager implementation
    ViewerLog.java                 # logcat + files/TailRemoteViewer/startup.log (never logs access tokens)
  app/src/main/res/
    layout/activity_viewer.xml
    drawable/login_input_bg.xml
    drawable-nodpi/{login_background,logo_large,enter,quit,ic_launcher}.png
    values/{strings,colors,styles}.xml
  tests/static_checks.mjs          # static contract checks (Node.js)
  tests/java/ViewerConfigTest.java        # pure-JVM config/injection tests
  tests/java/ConnectWatchPolicyTest.java  # wrong-code/no-cookie/grace/timeout regression tests
  tests/java/TransferUtilsTest.java       # filename/disposition/header helpers tests
  tests/java/ProxyServerTest.java         # proxy/assets/streaming upload/stop-grace/security tests
  tests/run_java_tests.{ps1,sh}
```

The Android app has **no third-party dependencies** (no AndroidX/Kotlin plugin); only the Android Gradle Plugin is required. `web/` is packaged by `assets.srcDirs = [rootProject.file('../web')]`, so the Android viewer always uses the same viewer snapshot as the other platforms and `web/` is not duplicated in the repository.

The only change to shared web code is in `web/app.js`: the `结束` handler's wrapper branch now checks `__TAILREMOTE_ANDROID_VIEWER__` in addition to `__TAILREMOTE_WINDOWS_VIEWER__`. Windows behavior and the Windows touch path are unchanged.

## Security and privacy notes

- The proxy listens only on `127.0.0.1` on an OS-assigned ephemeral port; WebRTC media still flows directly between the WebView and the controlled host.
- `android:usesCleartextTraffic="true"` is required for the local loopback HTTP proxy and LAN Direct host (`http://<ip>:7444`); restrict this with a network security config if HTTPS-only Direct deployments are required later.
- `android:allowBackup="false"` prevents WebView/SharedPreferences session data from being backed up.
- The injected JS bridge only exposes first-frame, delayed end-session fallback and upload-picker methods, and each method verifies that the current WebView URL is still the loopback viewer origin before acting. Navigation away from the loopback origin is blocked.
- The fixed access code is not written to logcat or `startup.log`.

## Build

Requirements:

- JDK 17+
- Android SDK with **Platform 35** and **Build-Tools 35.0.0** (set `ANDROID_HOME` / `ANDROID_SDK_ROOT`, or create `android/local.properties` with `sdk.dir=...`)

From the repository root:

```sh
cd android
./gradlew assembleDebug
```

On Windows:

```powershell
cd android
.\gradlew.bat assembleDebug
```

The debug APK is written to `android/app/build/outputs/apk/debug/app-debug.apk`.

### Release signing

Release signing credentials are read from an external Java properties file and are never stored in the repository (keystores/properties are git-ignored). By default the build reads `~/.tailremote/android-release/signing.properties`; set `TAILREMOTE_ANDROID_SIGNING_PROPERTIES` to override the path. Required keys:

```properties
storeFile=tailremote-release.keystore
storePassword=...
keyAlias=tailremote-release
keyPassword=...
```

`storeFile` may be absolute or relative to the properties file. With credentials present, `./gradlew assembleRelease` (or `gradlew.bat assembleRelease`) writes the signed `android/app/build/outputs/apk/release/app-release.apk`; verify it with `apksigner verify --verbose --print-certs <apk>`. Without credentials the release task still succeeds but emits `app-release-unsigned.apk`. Back up the keystore and properties file securely: losing them prevents installing future updates over an existing installation.

### Verification without an Android SDK/device

If no Android SDK/JDK or device is available in the environment, run the static and JVM-independent checks:

```sh
node android/tests/static_checks.mjs
node android/tests/scroll_lock_browser_test.mjs   # optional Edge/Chrome CDP simulation; skips if no browser
node android/tests/remote_drag_browser_test.mjs   # optional Edge/Chrome CDP touch-drag/landing-semantics simulation
node android/tests/real_zoom_browser_test.mjs     # optional Edge/Chrome CDP real zoom.js pinch/parallel-drag simulation
node --test tests/*.test.mjs
powershell -ExecutionPolicy Bypass -File android/tests/run_java_tests.ps1   # needs JDK 17+
# or on Unix/macOS with JDK:
android/tests/run_java_tests.sh
```

`static_checks.mjs` verifies manifest sensorLandscape/immersive/configChanges/allowBackup/cleartext settings, resource and ID wiring, Windows viewer parity constants and assets, proxy streaming/EOF/security wiring, first-frame/upload/download/no-cookie watcher wiring, the web Android flag integration, and Gradle asset packaging. The Java tests exercise target parsing, first-frame injection, upload button/fallback injection, no-cookie auth rejection/timeout policy (including `401→0→401` and `401→502→401` streak resets), download filename UTF-8 byte truncation/header helpers, asset/SPA serving, request/response header rewriting, POST/chunked bodies, 3 MB and chunked 1 MB streaming uploads, truncated fixed-length/chunked upload rejection (502 + host sees incomplete request), stop-grace for in-flight forwards and late connections accepted during the grace window, redirects, 429/502 handling, path traversal and the one-shot return endpoint over real loopback sockets.

## Run

1. Start the TailRemote host on the controlled computer with Direct Network enabled, port `7444`, and access code `HORIMED` (matching the customized deployment), and make sure TCP/UDP `7444` is reachable.
2. Install and launch the APK:

   ```sh
   adb install -r android/app/build/outputs/apk/debug/app-debug.apk
   adb shell am start -n com.tailremote.viewer/.MainActivity
   ```

3. Enter the controlled computer's IP address (for example `192.168.1.30`) and tap the arrow button or the keyboard Done/Enter key.
4. Once the first remote frame arrives, use the web viewer's touch gestures and its toolbar/docks for display selection, stream quality/Data Saver, audio, mouse buttons, soft keyboard/special keys and clipboard text. Use the injected `上传` button (top-left clean controls) to upload local files to the host's Downloads folder. When the host offers a clipboard file, accept the download toast to save it into the device's `Downloads/TailRemote` folder (or app-specific download folder on Android 7–9). The top-left `结束` button ends the session and returns to the login page.

Optional Intent extras mirror the Windows `--host` / `--auto` arguments:

```sh
adb shell am start -n com.tailremote.viewer/.MainActivity \
  --es host 192.168.1.30 --ez auto true
```

`--token` is not exposed; like the Windows wrapper the token is always the fixed `HORIMED`. An explicit port in the host value is validated and ignored in favor of `7444`.

## Device verification checklist (pending owner/device run)

- Correct-code connection: login progress → first frame hides login; `adb logcat -s TailRemoteViewer` shows no token.
- Drag a remote scroll area: the whole Android screen/window stays fixed (no WebView/page pan or overscroll), while remote scrolling/mouse drag/touch gestures reach the host.
- Drag a remote scrollbar thumb / slider / window edge with one finger: the remote receives left mousedown at the touch point, pressed moves following the finger, and mouseup on release (no long-press wait); quick taps still click, double-tap double-clicks, long-press right-clicks, two-finger scroll/pinch still work, and soft keyboard/text input remain unaffected.
- Scrollable panels/dialogs and `.tqList`/`#transferQueue`: touch scrolling works, dialog text selection works, stage selection remains locked.
- Hold one finger (anywhere from immediate to >180 ms) then drag the second finger from any screen position, including ~50/100/180/250/400 ms landing intervals, merged/batched touchstarts, and ±4 px anchor jitter before/after landing: remote wheel scrolling works as a narrow-scrollbar replacement and is clearly faster than the previous build (~4x anchored second-finger drag, ~2x sequential parallel two-finger drag); drag direction matches scroll direction (vertical and horizontal including dragging outward along the finger axis without zooming), and small slow 3 px drags still accumulate into wheel notches.
- Pair landing/motion semantics: motion overrides landing timing for anchored drags, so a quick (<180 ms) or batched second touchstart must still scroll when one finger anchors; real two-finger spread/contract must zoom even if the second touchstart arrived >180 ms late or in a single merged event; simultaneous two-finger parallel drag with unchanged span must not emit wheel, must not call `zoomAt`/pan elastically through real `zoom.js`, and must not click; sequential landing fallback still scrolls once the dominant finger moves; check boundary intervals around 180 ms (50/100/180/250/400 ms), anchor jitter, and second-finger first tiny move then drag.
- Soft keyboard open/close, dialog panel scrolling, and accessibility/TalkBack focus-driven scrolling keep the whole screen fixed without unexpected panning/scroll; `setTextZoom(100)` behaviour and system font/magnification accessibility are checked on device.
- Wrong-code connection: shows `连接码与受控端不一致…` near ~0.5–3 s (not the 30 s timeout).
- Live WebRTC video/audio and touch/mouse/keyboard/soft-keyboard input.
- Fullscreen edges: connected remote display and the landscape login background reach the physical top/left/right edges with no black side/top strip; status/navigation bars stay hidden on launch/resume/swipe; cutout/rounded-corner/gesture-nav devices keep login controls readable without reserving a full blank strip; rotation/reverse landscape, cutout and soft-keyboard layout, Back-to-background/resume.
- Connection-phase background: after tapping connect the HORIMED background remains visible above the loading WebView with the progress status overlay until first frame; wrong-code/auth failure, timeout, cancel and session return all restore the background; only first frame hides background+overlay to reveal the remote desktop.
- Login sizing: the IP input and enter button icon are visibly smaller (icon 29/24/22 dp, centered, unclipped) and proportionally coordinated; the IP text remains readable and the enter button taps reliably with its real 44×44 dp view; soft-keyboard compact/tiny layout keeps the input/status clear for different landscape resolutions.
- File download lands in `Downloads/TailRemote` and the remote session stays alive; upload via `上传` lands in the host Downloads folder; `adb logcat`/`host /api/status` shows no dangling sessions after fast end/retry.
