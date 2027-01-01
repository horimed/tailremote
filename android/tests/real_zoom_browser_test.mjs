#!/usr/bin/env node
// Verifies Android simultaneous two-finger semantics against the REAL web/zoom.js:
// - parallel drag with unchanged span must not call zoomAt or move the local frame
//   (previously zoomAt(1, ...) could apply elastic panning in zoom.js);
// - a real pinch spread must still zoom locally and never emit wheel.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const androidDir = path.resolve(__dirname, '..');
const repoRoot = path.resolve(androidDir, '..');
const webDir = path.join(repoRoot, 'web');

function findBrowser() {
  const candidates = [
    process.env.EDGE_PATH,
    process.env.CHROME_PATH,
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  ].filter(Boolean);
  return candidates.find((candidate) => fs.existsSync(candidate)) || null;
}

function buildFixtureHtml() {
  return `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no" />
  <style>
    html, body { margin: 0; width: 100%; height: 100%; overflow: hidden; background: #111; }
    #stage { position: fixed; inset: 0; width: 900px; height: 500px; touch-action: none; user-select: none; }
    #video { position: fixed; opacity: 0; pointer-events: none; }
    #softKeyboard { position: fixed; left: -9999px; top: 0; width: 1px; height: 1px; opacity: 0; }
  </style>
</head>
<body>
  <div id="stage" tabindex="0"></div>
  <video id="video" muted playsinline></video>
  <textarea id="softKeyboard"></textarea>
  <script type="module">
    import { createZoom } from '/web/zoom.js';
    import { installTouchInput } from '/web/input-touch.js';
    document.body.classList.add('touch-mode');
    const stage = document.getElementById('stage');
    const video = document.getElementById('video');
    const softKeyboard = document.getElementById('softKeyboard');
    Object.defineProperty(video, 'videoWidth', { value: 1920, configurable: true });
    Object.defineProperty(video, 'videoHeight', { value: 1080, configurable: true });
    const zoom = createZoom(stage, video);
    window.__zoom = zoom;
    window.__zoomAtCalls = 0;
    window.__panCalls = 0;
    const origZoomAt = zoom.zoomAt;
    const origPanBy = zoom.panBy;
    zoom.zoomAt = function (...args) {
      window.__zoomAtCalls += 1;
      return origZoomAt.apply(zoom, args);
    };
    zoom.panBy = function (...args) {
      window.__panCalls += 1;
      return origPanBy.apply(zoom, args);
    };
    const state = { pos: { x: 0.5, y: 0.5 }, buttons: 0 };
    const buttonBits = [1, 4, 2, 8, 16];
    window.__pointers = [];
    window.__sent = [];
    function pointer(action, button = 0) {
      window.__pointers.push({ action, button, buttons: state.buttons });
      if (action === 'down') state.buttons |= buttonBits[button];
      if (action === 'up') state.buttons &= ~buttonBits[button];
    }
    const noop = () => {};
    const clamp = (n) => Math.max(0, Math.min(1, n));
    function pointAt(x, y, crop = false) {
      const f = zoom.frame;
      const v = zoom.viewport;
      if (!f) return null;
      if (!crop && (x < v.left || x >= v.left + v.width || y < v.top || y >= v.top + v.height)) return null;
      return {
        x: clamp((x - f.left) / Math.max(1, f.width)),
        y: clamp((y - f.top) / Math.max(1, f.height)),
      };
    }
    window.__reset = () => {
      window.__input.cancelGesture();
      window.__pointers.length = 0;
      window.__sent.length = 0;
      window.__zoomAtCalls = 0;
      window.__panCalls = 0;
      state.pos = { x: 0.5, y: 0.5 };
      state.buttons = 0;
    };
    window.__input = installTouchInput({
      stage,
      zoom,
      touchViewer: true,
      windowsTouchViewer: false,
      androidTouchViewer: true,
      touchCursor: null,
      softKeyboard,
      mode: () => 'direct',
      state,
      modifiers: () => 0,
      pointAt,
      pointer,
      commitTap: (_tap, emit) => emit(_tap),
      send: (event) => window.__sent.push(event),
      transmit: (event) => window.__sent.push(event),
      emitKey: noop,
      enqueue: (fn) => fn(),
      paste: noop,
      keyTap: noop,
      clearLatched: noop,
      consumeLatched: () => [],
      releaseLatchedCodes: noop,
      onBeforePaste: noop,
      onRemoteClipboardAction: noop,
      onHardwareKey: noop,
      onProxyBlur: noop,
      isCapturingPaste: () => false,
    });
    window.__ready = true;
  </script>
</body>
</html>`;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class CdpClient {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    this.events = [];
    this.eventWaiters = [];
    ws.addEventListener('message', (event) => {
      const msg = JSON.parse(String(event.data));
      if (msg.id) {
        const pending = this.pending.get(msg.id);
        if (!pending) return;
        this.pending.delete(msg.id);
        if (msg.error) pending.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else pending.resolve(msg.result);
      } else {
        this.events.push(msg);
        for (const waiter of [...this.eventWaiters]) {
          if (waiter.method === msg.method) {
            this.eventWaiters = this.eventWaiters.filter((w) => w !== waiter);
            waiter.resolve(msg.params);
          }
        }
      }
    });
  }

  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  waitEvent(method, timeoutMs = 8000) {
    const existing = this.events.find((e) => e.method === method);
    if (existing) {
      this.events = this.events.filter((e) => e !== existing);
      return Promise.resolve(existing.params);
    }
    return new Promise((resolve, reject) => {
      const waiter = { method, resolve };
      this.eventWaiters.push(waiter);
      setTimeout(() => {
        this.eventWaiters = this.eventWaiters.filter((w) => w !== waiter);
        reject(new Error(`Timed out waiting for ${method}`));
      }, timeoutMs);
    });
  }

  async evaluate(expression) {
    const result = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.text || JSON.stringify(result.exceptionDetails));
    return result.result ? result.result.value : undefined;
  }
}

async function main() {
  const browser = findBrowser();
  if (!browser) {
    console.log('real_zoom_browser_test: SKIPPED (no Chromium/Edge browser found)');
    return;
  }
  const html = buildFixtureHtml();
  const server = http.createServer((req, res) => {
    const urlPath = decodeURIComponent((req.url || '/').split('?')[0]);
    if (urlPath === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }
    if (urlPath.startsWith('/web/')) {
      const rel = urlPath.slice('/web/'.length);
      const file = path.resolve(webDir, rel);
      if (file.startsWith(webDir) && fs.existsSync(file) && fs.statSync(file).isFile()) {
        res.writeHead(200, {
          'Content-Type': file.endsWith('.js') ? 'text/javascript; charset=utf-8' : 'application/octet-stream',
          'Cache-Control': 'no-store',
        });
        res.end(fs.readFileSync(file));
        return;
      }
    }
    res.writeHead(404);
    res.end('not found');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const serverPort = server.address().port;
  const debugPort = await freePort();
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tailremote-real-zoom-'));
  const child = spawn(browser, [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--disable-background-networking',
    '--remote-debugging-port=' + debugPort,
    '--user-data-dir=' + profileDir,
    'about:blank',
  ], { stdio: 'ignore' });

  let cdp = null;
  let checks = 0;
  const check = (condition, message) => {
    checks++;
    if (!condition) throw new Error(message);
  };
  const touch = (type, points) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: points });

  try {
    let target = null;
    for (let i = 0; i < 100 && !target; i++) {
      try {
        const response = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
        const targets = await response.json();
        target = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
      } catch {
      }
      if (!target) await sleep(100);
    }
    if (!target) throw new Error('Browser DevTools endpoint did not start');
    const ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', reject, { once: true });
    });
    cdp = new CdpClient(ws);
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 900, height: 500, deviceScaleFactor: 1, mobile: true,
    });
    await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
    const loadPromise = cdp.waitEvent('Page.loadEventFired');
    await cdp.send('Page.navigate', { url: `http://127.0.0.1:${serverPort}/` });
    await loadPromise;
    for (let i = 0; i < 100; i++) {
      if (await cdp.evaluate('window.__ready === true && window.__zoom.frame != null')) break;
      await sleep(50);
    }
    check(await cdp.evaluate('window.__ready === true && window.__zoom.frame != null'),
      'real zoom module did not initialize a frame');

    const snapshot = () => cdp.evaluate(`(() => {
      const z = window.__zoom;
      return {
        frame: z.frame ? { left: z.frame.left, top: z.frame.top, width: z.frame.width, height: z.frame.height } : null,
        scale: z.scale,
        zoomAt: window.__zoomAtCalls,
        pan: window.__panCalls,
        sent: window.__sent,
        pointers: window.__pointers,
      };
    })()`);

    // 1) Simultaneous two-finger parallel drag with unchanged span: no zoomAt, no frame movement.
    await cdp.evaluate('window.__reset()');
    const beforeParallel = await snapshot();
    check(beforeParallel.frame != null && beforeParallel.scale === 1, 'unexpected initial zoom state');
    await touch('touchStart', [{ x: 350, y: 250, id: 1 }, { x: 450, y: 250, id: 2 }]);
    for (let step = 1; step <= 8; step++) {
      await touch('touchMove', [
        { x: 350, y: 250 - step * 10, id: 1 },
        { x: 450, y: 250 - step * 10, id: 2 },
      ]);
      await sleep(12);
    }
    const duringParallel = await snapshot();
    await touch('touchEnd', []);
    await sleep(80);
    const afterParallel = await snapshot();
    check(duringParallel.zoomAt === 0,
      `parallel unchanged-span drag must not call zoomAt: ${duringParallel.zoomAt}`);
    check(duringParallel.scale === 1, `parallel drag changed zoom scale: ${duringParallel.scale}`);
    check(Math.abs(duringParallel.frame.left - beforeParallel.frame.left) < 0.01
      && Math.abs(duringParallel.frame.top - beforeParallel.frame.top) < 0.01
      && Math.abs(duringParallel.frame.width - beforeParallel.frame.width) < 0.01
      && Math.abs(duringParallel.frame.height - beforeParallel.frame.height) < 0.01,
      `parallel drag moved local frame elastically: before=${JSON.stringify(beforeParallel.frame)} during=${JSON.stringify(duringParallel.frame)}`);
    check(Math.abs(afterParallel.frame.top - beforeParallel.frame.top) < 0.01,
      'parallel drag left settled frame displaced');
    check(!duringParallel.sent.some((e) => e.type === 'wheel'),
      `simultaneous parallel drag emitted wheel: ${JSON.stringify(duringParallel.sent)}`);
    check(!duringParallel.pointers.some((e) => e.action === 'down' || e.action === 'up'),
      `simultaneous parallel drag emitted mouse buttons: ${JSON.stringify(duringParallel.pointers)}`);

    // 2) Real pinch spread still zooms locally and never emits wheel.
    await cdp.evaluate('window.__reset()');
    const beforePinch = await snapshot();
    await touch('touchStart', [{ x: 350, y: 250, id: 1 }, { x: 450, y: 250, id: 2 }]);
    for (let step = 1; step <= 5; step++) {
      await touch('touchMove', [
        { x: 350 - step * 12, y: 250, id: 1 },
        { x: 450 + step * 12, y: 250, id: 2 },
      ]);
      await sleep(15);
    }
    const duringPinch = await snapshot();
    await touch('touchEnd', []);
    await sleep(80);
    check(duringPinch.zoomAt > 0, 'real pinch spread did not call zoomAt');
    check(duringPinch.scale > beforePinch.scale + 0.5,
      `real pinch spread did not scale up: before=${beforePinch.scale} during=${duringPinch.scale}`);
    check(duringPinch.frame.width > beforePinch.frame.width + 50,
      `real pinch did not enlarge frame: before=${beforePinch.frame.width} during=${duringPinch.frame.width}`);
    check(!duringPinch.sent.some((e) => e.type === 'wheel'),
      `pinch emitted wheel: ${JSON.stringify(duringPinch.sent)}`);
    check(!duringPinch.pointers.some((e) => e.action === 'down' || e.action === 'up'),
      'pinch must not emit mouse buttons');

    console.log(`real_zoom_browser_test: all ${checks} checks passed (${path.basename(browser)})`);
  } finally {
    if (cdp && cdp.ws && cdp.ws.readyState === 1) {
      try {
        cdp.ws.close();
      } catch {
      }
    }
    try {
      child.kill();
    } catch {
    }
    server.close();
    await sleep(150);
    try {
      fs.rmSync(profileDir, { recursive: true, force: true });
    } catch {
    }
  }
}

main().catch((err) => {
  console.error('real_zoom_browser_test FAILED:', err.message || err);
  process.exit(1);
});
