# TailRemote Viewer (Windows wrapper)

Standalone Windows viewer wrapper for TailRemote's web viewer.

It embeds a snapshot of `web/` into the executable, serves it from a temporary loopback proxy, and opens the viewer in Microsoft Edge or Google Chrome using app/fullscreen mode. The controlled computer still runs the normal TailRemote host; this wrapper is not a replacement for the host or the TailRemote protocol.

## Build

Requirements:

- Windows 10/11 x64
- .NET Framework 4.x (`csc.exe` under `Microsoft.NET\Framework64\v4.0.30319`)
- PowerShell 5.1 or later

From the repository root:

```powershell
powershell -ExecutionPolicy Bypass -File .\windows\viewer\build.ps1
```

Output:

- `windows/viewer/dist/TailRemoteViewer-win-x64/` — portable folder
- `windows/viewer/dist/TailRemoteViewer-win-x64.zip` — portable zip

`dist/` is git-ignored. The build script packages the current `web/` directory into `web.zip`, embeds it as a resource in `TailRemoteViewer.exe`, stamps the current short git commit into `README.txt`, and copies `LICENSE` and `THIRD_PARTY_LICENSES.md`.

## Source layout

- `Program.cs` — WinForms tray window, loopback reverse proxy, embedded `web.zip` loader, Edge/Chrome launcher. It contains the fixed Direct port (`DirectPort = 7444`) and token (`DirectToken = "HORIMED"`).
- `main_blue.png` — embedded fullscreen login-page background.
- `logo_large.png` — embedded HORIMED login-page logo (white RGBA wordmark).
- `quit.png` — embedded top-right exit icon.
- `enter.png` — embedded login arrow icon.
- `build.ps1` — build and packaging script.
- `package-readme.txt` — end-user README template copied into the portable package.

## Usage

Run `TailRemoteViewer.exe`; the borderless login window opens fullscreen with the embedded HORIMED logo, a centered single-line IP input box, a small arrow login button inside the box on the right, a subtle centered "Powered by TailRemote v2.5.1 · Customized for HORIMED" footer near the bottom, and a single round exit button near the top-right corner. The footer version comes from `TailRemoteVersion` in `Program.cs` and identifies the upstream TailRemote release bundled by this viewer. Enter only the controlled computer's IP address (for example `192.168.1.10`) and press Enter or click the arrow button. The last entered IP address is remembered under `%LOCALAPPDATA%\TailRemoteViewer\last-host.txt` and prefilled on the next launch. Direct port `7444` and token `HORIMED` are fixed in the program and are not entered in the login page. After clicking connect, the login window stays on top and shows connection progress below the input box; it hides automatically only after the remote session is established, and stays open with an error message if the connection fails or times out after 30 seconds. Closing the login window with the top-right button, Esc or Alt+F4 also closes the Edge/Chrome app window and local proxy it launched. After a successful connection the window hides automatically instead, so the browser and proxy continue running in the tray.

Optional arguments:

```text
TailRemoteViewer.exe --host 192.168.1.10 --auto
  --local-port 18115          local loopback proxy port (an available port is chosen automatically by default)
  --browser-debug-port 9222   optional browser debugging port for development
```

`--token` is accepted for compatibility but ignored; the token is always the fixed `HORIMED`. An explicit port in `--host` is also ignored in favor of the fixed `7444`.

Normal usage does not need administrator privileges. The temporary proxy listens only on `127.0.0.1`. The viewer uses the system Edge/Chrome installation, so no Node, Python, Qt, or WebView runtime is required.

## Notes

- Do not run the executable directly from a directory with a Low Mandatory Level label (some build/agent workspaces use one); Edge pages can be restricted there. Copy it to a normal directory first.
- The embedded web viewer is TailRemote code, so the package keeps the repository's AGPL-3.0 license and third-party notices.
- The local proxy forwards to the host's Direct port while preserving the host's `Host`/`Origin` headers; WebRTC media goes directly between the browser and the host.
