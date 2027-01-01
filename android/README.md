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
- **Input control**: reuses the web viewer's touch-first mobile path (direct absolute touch cursor, long-press right click, two-finger scroll/zoom, touch mouse dock with left/right/wheel, soft keyboard + IME composition + special key bar, hardware keyboard events, clipboard paste). The Android wrapper deliberately does **not** set the Windows-only marker so Android keeps the gesture-first mobile touch timings.
- **File downloads（下载） (remote host → device)**: a WebView `DownloadListener` and navigation guard intercept the web viewer's `/api/files/download?token=…` links (so the remote desktop page never navigates to a file response). The app fetches the file through the still-running loopback proxy with the WebView session cookie and `Content-Disposition` filename sanitization (truncated by UTF-8 byte budget while preserving the extension and surrogate pairs). On API 29+ files are saved via MediaStore under `Downloads/TailRemote/<name>`; on API 24–28 they are saved under the app-specific external `Android/data/com.tailremote.viewer/files/Download/TailRemote/` directory (no storage permission needed). A toast reports the saved location or failure.
- **File uploads (device → remote host)**: the Android wrapper injects an `上传` button into the web viewer's top-left clean controls; it opens the system document picker (SAF, multi-select), and uploads the selected files to the host's `/api/files/upload` endpoint with `X-Destination: downloads`, encoded `X-Filename`, loopback `Origin`, and the WebView session cookie. Files land in the controlled host's Downloads folder. Uploads use fixed-length streaming only when the provider reports `size > 0`, otherwise chunked streaming, so zero/unknown provider metadata cannot fail the transfer. The standard `WebChromeClient.onShowFileChooser` path is also implemented (rejecting/handling callbacks safely, with any pending chooser callback cancelled when returning to login/failing).
- **Session end, reconnect & cleanup**: the web viewer's top-left `结束` button invokes the primary path `POST /__tailremote_viewer/return` (same one-shot token + Origin/Host/Sec-Fetch-Site security contract as the Windows wrapper). An injected 1.5-second delayed JS bridge fallback only covers a failed return request, so the web viewer's `DELETE /api/sessions/{id}` is not cut off early; during the proxy's stop grace window (150 ms settle plus up to 750 ms for in-flight forwards) the listener stays open so a just-issued DELETE connection can still be accepted and completed before sockets close. Truncated/aborted request bodies (mid-body EOF for fixed-length or chunked uploads) abort the upstream connection and return 502 rather than synthesizing a clean terminating chunk. The Activity uses an explicit `LOGIN → CONNECTING → CONNECTED → LOGIN` state machine with volatile state fields; failure/cancel/return restore the login overlay, hide/reset the WebView, stop the proxy and clear the status. Disconnects while connected are handled by the web viewer's built-in reconnect overlay/automatic reconnect.
- **Sensor landscape + immersive + safe areas**: the Activity declares `android:screenOrientation="sensorLandscape"` and requests `SCREEN_ORIENTATION_SENSOR_LANDSCAPE` in code, supporting both landscape directions. The theme is `Theme.Material.NoActionBar.Fullscreen`; the Activity hides status/navigation bars with sticky immersive mode (API 30+ `WindowInsetsController`, legacy flags below), re-applies it on focus/resume/configuration changes, keeps the screen on, and applies display-cutout/system-bar safe padding to both the login overlay and WebView. `adjustResize` plus compact/tiny login layout fallbacks (hiding footer, shrinking logo/input and limiting status lines when the soft keyboard shrinks the landscape viewport) avoid input/status/footer overlap on short viewports. `configChanges` covers rotation/screen size/keyboard/ui-mode/density/font changes so the WebView session is not destroyed; state is saved/restored and `onDestroy` stops the proxy and destroys the WebView safely.

## What is intentionally different / not covered

- **Desktop drag-and-drop** of files onto the viewer is a browser/desktop behavior and is not available in Android WebView; use the injected `上传` button (or web file inputs) for uploads and the clipboard file download toast/links for downloads.
- **Clipboard**: text paste/clipboard sync follows the web viewer's WebView capabilities (`navigator.clipboard` availability varies by Android WebView/OEM); local file drag-and-drop is desktop-only.
- **Runtime device verification** was not possible in the development environment (no physical Android device or emulator attached). The APK and tests below are provided for owner/device verification; untested on-device paths include real WebRTC video/audio (HEVC/H.264), CookieManager/Origin/Host forwarding against a live host, touch/soft-keyboard coordinate mapping, cutout/IME layout across devices, wrong-code behavior against a live host, and actual file download/upload/list handling. See the verification section for the checks that were executed.
- **Release packaging**: release signing, minification and bundling `LICENSE`/`THIRD_PARTY_LICENSES.md` into the APK are follow-up work; the debug APK is intended for testing.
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

The debug APK is written to `android/app/build/outputs/apk/debug/app-debug.apk`. To build a release APK, configure your signing key and run `./gradlew assembleRelease`.

### Verification without an Android SDK/device

If no Android SDK/JDK or device is available in the environment, run the static and JVM-independent checks:

```sh
node android/tests/static_checks.mjs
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
- Wrong-code connection: shows `连接码与受控端不一致…` near ~0.5–3 s (not the 30 s timeout).
- Live WebRTC video/audio and touch/mouse/keyboard/soft-keyboard input.
- Rotation/reverse landscape, cutout and soft-keyboard layout, Back-to-background/resume.
- File download lands in `Downloads/TailRemote` and the remote session stays alive; upload via `上传` lands in the host Downloads folder; `adb logcat`/`host /api/status` shows no dangling sessions after fast end/retry.
