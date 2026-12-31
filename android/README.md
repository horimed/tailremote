# TailRemote Viewer (Android)

Android viewer wrapper aligned with `windows/viewer`. It embeds the repository's existing `web/` viewer snapshot, serves it from a loopback HTTP proxy, and displays it in a full-screen landscape WebView so the Android client reuses the upstream TailRemote WebRTC/signaling, touch/mouse/keyboard input, clipboard, file transfer, display switching, stream mode and auto-reconnect implementation.

The controlled computer still runs the normal TailRemote host in Direct mode. Like the Windows viewer, this wrapper connects with the fixed Direct port **7444** and fixed access code **HORIMED**; the login page only asks for the controlled host's IP/hostname and remembers the last value.

## Features (parity with `windows/viewer`)

- **HORIMED login page**: full-screen `main_blue.png` background, `logo_large.png` wordmark, centered rounded IP input (`输入受控端 IP`), embedded arrow connect button (`enter.png`), status/progress line, footer `Powered by TailRemote v2.5.1 · Customized for HORIMED`, and top-right quit button (`quit.png`). All four image assets are byte-identical to the Windows viewer assets.
- **Connection configuration**: accepts `192.168.1.10`, optional `http://`/`https://`, optional port/path (validated then replaced by fixed `7444`), IPv6 `[::1]`; last entered host is saved in SharedPreferences (`TailRemoteViewer` / `last-host`). Empty/malformed input shows the same Chinese validation messages as the Windows viewer.
- **Connect progress & failure handling**: mirrors the Windows connect watcher — starts the loopback proxy, opens the remote desktop, polls `/api/status` every 500 ms for a new connected Direct session, shows `正在连接 <host>… N 秒`, detects access-code rejection (`401/403/429`) and the 30-second timeout, and hides the login page only after the remote session is established (with a first-frame JS bridge as an additional ready signal). Pressing Back while connecting cancels and returns to the login page.
- **Remote desktop display**: the bundled `web/` viewer runs inside a hardware-accelerated WebView with JavaScript, DOM storage, cookies, autoplay and WebRTC enabled; target host is reached only through the loopback proxy (`/api/`, `/t/`, `/T/`, `/files/` are forwarded; `/`, `/index.html`, `/display/<id>` serve the embedded SPA).
- **Input control**: reuses the web viewer's touch-first mobile path (direct absolute touch cursor, long-press right click, two-finger scroll/zoom, touch mouse dock with left/right/wheel, soft keyboard + IME composition + special key bar, hardware keyboard events, clipboard paste). The Android wrapper deliberately does **not** set the Windows-only marker so Android keeps the gesture-first mobile touch timings.
- **Session end & return to login**: the web viewer's top-left `结束` button POSTs to the loopback `/__tailremote_viewer/return` endpoint (same one-shot token + Origin/Host/Sec-Fetch-Site security contract as the Windows wrapper) and a JS bridge fallback. The Activity then tears down the proxy/WebView session and restores the login page. Disconnects while connected are handled by the web viewer's built-in reconnect overlay/automatic reconnect; the app also forwards its `reconnect` button.
- **Landscape + immersive from launch**: the Activity is fixed to `android:screenOrientation="landscape"` in the manifest and requests landscape in `onCreate`; the theme is `Theme.Material.NoActionBar.Fullscreen`, and the Activity hides status/navigation bars with sticky immersive mode (API 30+ `WindowInsetsController`, legacy flags below) and re-applies it on focus/resume/configuration changes. Display cutout `shortEdges` and `FLAG_KEEP_SCREEN_ON` are enabled. `configChanges` covers rotation/screen size/keyboard/ui-mode/density/font changes so the WebView session is not destroyed; state is saved/restored and `onDestroy` stops the proxy and destroys the WebView safely.

## Project layout

```text
android/
  settings.gradle, build.gradle, gradle.properties
  app/build.gradle                 # compiles web/ directly as Android assets
  app/src/main/AndroidManifest.xml
  app/src/main/java/com/tailremote/viewer/
    MainActivity.java              # login UI, WebView, watcher, immersive/landscape lifecycle
    ViewerConfig.java              # fixed port/token, target parser, status/return-token helpers
    ProxyServer.java               # pure-Java loopback asset server + reverse proxy
    AssetSource.java               # asset access abstraction (JVM-testable)
    AndroidAssetSource.java        # AssetManager implementation
    ViewerLog.java                 # logcat + files/TailRemoteViewer/startup.log
  app/src/main/res/
    layout/activity_viewer.xml
    drawable/login_input_bg.xml
    drawable-nodpi/{login_background,logo_large,enter,quit,ic_launcher}.png
    values/{strings,colors,styles}.xml
  tests/static_checks.mjs          # static contract checks (Node.js)
  tests/java/ViewerConfigTest.java # pure-JVM config tests
  tests/java/ProxyServerTest.java  # pure-JVM proxy/asset/security tests
  tests/run_java_tests.{ps1,sh}
```

The Android app has **no third-party dependencies** (no AndroidX/Kotlin plugin); only the Android Gradle Plugin is required. `web/` is packaged by `assets.srcDirs = [rootProject.file('../web')]`, so the Android viewer always uses the same viewer snapshot as the other platforms and `web/` is not duplicated in the repository.

The only change to shared web code is in `web/app.js`: the `结束` handler's wrapper branch now checks `__TAILREMOTE_ANDROID_VIEWER__` in addition to `__TAILREMOTE_WINDOWS_VIEWER__`. Windows behavior and the Windows touch path are unchanged.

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

### Verification without an Android SDK

If no Android SDK/JDK is available in the environment, run the static and JVM-independent checks that cover the same wiring:

```sh
node android/tests/static_checks.mjs
node --test tests/*.test.mjs
powershell -ExecutionPolicy Bypass -File android/tests/run_java_tests.ps1   # needs JDK 17+
# or on Unix/macOS with JDK:
android/tests/run_java_tests.sh
```

`static_checks.mjs` verifies manifest landscape/immersive/configChanges settings, resource and ID wiring, Windows viewer parity constants and assets, proxy security wiring, the web Android flag integration, and Gradle asset packaging. The Java tests exercise `ViewerConfig.parseTarget`, status session extraction, token generation, index HTML injection, asset/SPA serving, request/response header rewriting, POST/chunked bodies, redirects, 429/502 handling, path traversal and the one-shot return endpoint over real loopback sockets.

## Run

1. Start the TailRemote host on the controlled computer with Direct Network enabled, port `7444`, and access code `HORIMED` (matching the customized deployment), and make sure TCP/UDP `7444` is reachable.
2. Install and launch the APK:

   ```sh
   adb install -r android/app/build/outputs/apk/debug/app-debug.apk
   adb shell am start -n com.tailremote.viewer/.MainActivity
   ```

3. Enter the controlled computer's IP address (for example `192.168.1.30`) and tap the arrow button or the keyboard Done/Enter key.
4. Once connected, use the web viewer's touch gestures and its toolbar/docks for display selection, stream quality/Data Saver, audio, mouse buttons, soft keyboard/special keys, clipboard and file transfer. The top-left `结束` button ends the session and returns to the login page.

Optional Intent extras mirror the Windows `--host` / `--auto` arguments:

```sh
adb shell am start -n com.tailremote.viewer/.MainActivity \
  --es host 192.168.1.30 --ez auto true
```

`--token` is not exposed; like the Windows wrapper the token is always the fixed `HORIMED`. An explicit port in the host value is validated and ignored in favor of `7444`.

## Notes

- The proxy listens only on `127.0.0.1` on an OS-assigned ephemeral port; WebRTC media still flows directly between the WebView and the controlled host.
- The login watcher first tries the legacy `tr_direct=HORIMED` cookie (Windows viewer parity), then uses the WebView's host cookie (`tr_sess=...` on TailRemote v2.6 hosts) so it works with both cookie generations without altering the host protocol.
- Logs are written to logcat tag `TailRemoteViewer` and `files/TailRemoteViewer/startup.log` in the app's private storage.
- The embedded web viewer and wrapper follow the repository's AGPL-3.0 license; see the repository root `LICENSE` and `THIRD_PARTY_LICENSES.md`.
