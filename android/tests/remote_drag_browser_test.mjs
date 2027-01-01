#!/usr/bin/env node
// Browser/CDP touch simulation for Android remote-input drag mapping.
// Loads the real web/input-touch.js module in Chromium (Edge/Chrome), feeds
// real CDP touch events, and asserts the emitted remote pointer sequence:
// single-finger drag -> left mousedown at touch start + pressed moves + mouseup;
// tap -> click; long press -> right click; two-finger -> wheel / pinch.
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
  const vars = { safeToken: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef' };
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
    if (arg.startsWith('"') && arg.endsWith('"')) output += decodeJavaString(arg.slice(1, -1));
    else if (Object.prototype.hasOwnProperty.call(consts, arg)) output += consts[arg];
    else if (Object.prototype.hasOwnProperty.call(vars, arg)) output += vars[arg];
    search = cursor + 1;
  }
  return output;
}

function buildFixtureHtml(injectedMarker) {
  return `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no" />
  ${injectedMarker}
  <style>
    html, body { margin: 0; width: 100%; height: 100%; overflow: hidden; background: #111; }
    #stage { position: fixed; inset: 0; width: 900px; height: 500px; touch-action: none; user-select: none; }
    #softKeyboard { position: fixed; left: -9999px; top: 0; width: 1px; height: 1px; opacity: 0; }
  </style>
</head>
<body>
  <div id="stage" tabindex="0"></div>
  <textarea id="softKeyboard"></textarea>
  <script type="module">
    import { installTouchInput } from '/web/input-touch.js';
    const stage = document.getElementById('stage');
    const softKeyboard = document.getElementById('softKeyboard');
    const zoom = {
      frame: { left: 0, top: 0, width: 900, height: 500 },
      viewport: { left: 0, top: 0, width: 900, height: 500 },
      scale: 1,
      isZoomed: false,
      keyboardInset: 0,
      onChange: null,
      stopSettle() {},
      settle() {},
      zoomAt() { window.__zoomCalls += 1; },
      panBy() { window.__panCalls += 1; },
      isOutOfBounds() { return false; },
    };
    const state = { pos: { x: 0.5, y: 0.5 }, buttons: 0 };
    const buttonBits = [1, 4, 2, 8, 16];
    function pointer(action, button = 0) {
      window.__pointers.push({
        action,
        button,
        x: state.pos.x,
        y: state.pos.y,
        buttons: state.buttons,
      });
      if (action === 'down') state.buttons |= buttonBits[button];
      if (action === 'up') state.buttons &= ~buttonBits[button];
    }
    const noop = () => {};
    const clamp = (n) => Math.max(0, Math.min(1, n));
    function pointAt(x, y, crop = false) {
      const f = zoom.frame;
      const v = zoom.viewport;
      if (!crop && (x < v.left || x >= v.left + v.width || y < v.top || y >= v.top + v.height)) return null;
      return {
        x: clamp((x - f.left) / Math.max(1, f.width)),
        y: clamp((y - f.top) / Math.max(1, f.height)),
      };
    }
    window.__pointers = [];
    window.__sent = [];
    window.__zoomCalls = 0;
    window.__panCalls = 0;
    window.__reset = () => {
      window.__input.cancelGesture();
      window.__pointers.length = 0;
      window.__sent.length = 0;
      window.__zoomCalls = 0;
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
    console.log('remote_drag_browser_test: SKIPPED (no Chromium/Edge browser found)');
    return;
  }
  const viewerConfigSource = fs.readFileSync(
    path.join(androidDir, 'app/src/main/java/com/tailremote/viewer/ViewerConfig.java'), 'utf8');
  const injectedMarker = extractInjectedScript(viewerConfigSource);
  if (!injectedMarker) throw new Error('Could not reconstruct injected marker');
  const html = buildFixtureHtml(injectedMarker);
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
        const type = file.endsWith('.js') ? 'text/javascript; charset=utf-8' : 'application/octet-stream';
        res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' });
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
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tailremote-remote-drag-'));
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
    for (let i = 0; i < 50; i++) {
      if (await cdp.evaluate('window.__ready === true')) break;
      await sleep(50);
    }
    check(await cdp.evaluate('window.__ready === true'), 'input-touch module did not initialize');

    // 1) Single-finger quick drag -> left mousedown at touch start, pressed moves, mouseup.
    await cdp.evaluate('window.__reset()');
    const start = { x: 300, y: 250, id: 1 };
    await touch('touchStart', [start]);
    for (let step = 1; step <= 6; step++) {
      await touch('touchMove', [{ x: start.x + step * 12, y: start.y + step * 4, id: 1 }]);
      await sleep(12);
    }
    await touch('touchEnd', []);
    await sleep(40);
    const drag = await cdp.evaluate('({ pointers: window.__pointers, zoom: window.__zoomCalls, pan: window.__panCalls, sent: window.__sent })');
    const downIndex = drag.pointers.findIndex((e) => e.action === 'down' && e.button === 0);
    check(downIndex >= 0, `single-finger drag did not emit left mousedown: ${JSON.stringify(drag.pointers)}`);
    const down = drag.pointers[downIndex];
    check(Math.abs(down.x - 300 / 900) < 0.01 && Math.abs(down.y - 250 / 500) < 0.01,
      `mousedown coordinates not mapped to touch start: ${JSON.stringify(down)}`);
    const upIndex = drag.pointers.findIndex((e, i) => i > downIndex && e.action === 'up' && e.button === 0);
    check(upIndex > downIndex, `single-finger drag missing left mouseup: ${JSON.stringify(drag.pointers)}`);
    const dragMoves = drag.pointers.slice(downIndex + 1, upIndex)
      .filter((e) => e.action === 'move' && (e.buttons & 1) === 1);
    check(dragMoves.length >= 2, `drag missing pressed moves: ${JSON.stringify(drag.pointers)}`);
    check(dragMoves.at(-1).x > down.x + 0.05, 'drag move did not follow finger coordinates');
    check(drag.zoom === 0 && drag.pan === 0, 'remote drag unexpectedly zoomed/panned local view');
    check(drag.pointers.filter((e) => e.action === 'down').length === 1, 'drag emitted extra mouse downs');
    check(!drag.sent.some((e) => e.type === 'wheel'), 'single-finger drag should not send wheel');

    // 2) Quick tap -> single left click, no drag.
    await cdp.evaluate('window.__reset()');
    await touch('touchStart', [{ x: 450, y: 250, id: 1 }]);
    await touch('touchEnd', []);
    await sleep(260);
    const tap = await cdp.evaluate('window.__pointers');
    check(tap.filter((e) => e.action === 'down').length === 1
      && tap.filter((e) => e.action === 'up').length === 1
      && tap.every((e) => e.button === 0)
      && !tap.some((e) => e.action === 'move' && (e.buttons & 1) === 1),
    `quick tap did not stay a click: ${JSON.stringify(tap)}`);

    // 3) Long press without movement -> right click.
    await cdp.evaluate('window.__reset()');
    await touch('touchStart', [{ x: 500, y: 250, id: 1 }]);
    await sleep(460);
    await touch('touchEnd', []);
    await sleep(40);
    const longPress = await cdp.evaluate('window.__pointers');
    check(longPress.some((e) => e.action === 'down' && e.button === 2)
      && longPress.some((e) => e.action === 'up' && e.button === 2)
      && !longPress.some((e) => e.action === 'down' && e.button === 0),
    `long press did not emit right click: ${JSON.stringify(longPress)}`);

    // Sequential pair helper: first finger held >180ms, then second finger lands.
    const anchorFinger = { x: 300, y: 300, id: 1 };
    const dragFinger = { x: 380, y: 300, id: 2 };
    const landSecondAfterHold = async (holdMs = 220) => {
      await touch('touchStart', [anchorFinger]);
      await sleep(holdMs);
      await touch('touchStart', [anchorFinger, dragFinger]);
    };

    // 4) Sequential hold + second finger: parallel drag -> 2x wheel, no local zoom.
    await cdp.evaluate('window.__reset()');
    await landSecondAfterHold();
    for (let step = 1; step <= 5; step++) {
      await touch('touchMove', [
        { x: 300, y: 300 - step * 10, id: 1 },
        { x: 380, y: 300 - step * 10, id: 2 },
      ]);
      await sleep(12);
    }
    // Measure the direct drag delta before release/inertia adds trailing wheel.
    const scroll = await cdp.evaluate('({ pointers: window.__pointers, sent: window.__sent, zoom: window.__zoomCalls })');
    await touch('touchEnd', []);
    await sleep(60);
    const afterReleaseWheel = await cdp.evaluate('window.__sent.filter((e) => e.type === "wheel")');
    check(afterReleaseWheel.every((e) => (e.dy || 0) >= 0),
      `inertia wheel events must keep the drag direction: ${JSON.stringify(afterReleaseWheel)}`);
    const wheelEvents = scroll.sent.filter((e) => e.type === 'wheel');
    check(wheelEvents.length > 0, 'sequential two-finger drag did not emit wheel');
    const parallelWheelDy = wheelEvents.reduce((sum, e) => sum + (e.dy || 0), 0);
    // 50 px drag-finger movement -> 50 * ANDROID_WHEEL_SENSITIVITY(2) = 100 wheel dy (up = positive).
    check(Math.abs(parallelWheelDy - 100) < 2,
      `sequential parallel 50px drag expected ~100 wheel dy, got ${parallelWheelDy}`);
    check(!scroll.pointers.some((e) => e.action === 'down' && e.button === 0),
      'sequential scroll must not press left button');
    check(scroll.zoom === 0, 'sequential parallel drag must not zoom locally');

    // 4b) Sequential anchored second-finger drag (arbitrary screen position) with anchor jitter tolerance.
    await cdp.evaluate('window.__reset()');
    await touch('touchStart', [{ x: 700, y: 260, id: 1 }]);
    await sleep(40);
    await touch('touchMove', [{ x: 704, y: 263, id: 1 }]); // slight anchor jitter while held
    await sleep(190);
    const heldAnchor = { x: 704, y: 263, id: 1 };
    const freeDrag = { x: 820, y: 200, id: 2 };
    await touch('touchStart', [heldAnchor, freeDrag]);
    // Anchor jitter after second lands must not emit wheel or cancel hold.
    for (const off of [3, -2, 4, -3]) {
      await touch('touchMove', [
        { x: heldAnchor.x + off, y: heldAnchor.y - off, id: 1 },
        freeDrag,
      ]);
      await sleep(10);
    }
    const beforeDrag = await cdp.evaluate('window.__sent.filter((e) => e.type === "wheel")');
    check(beforeDrag.length === 0, `anchor jitter must not emit wheel: ${JSON.stringify(beforeDrag)}`);
    for (let step = 1; step <= 6; step++) {
      await touch('touchMove', [
        { x: heldAnchor.x + 2, y: heldAnchor.y - 2, id: 1 },
        { x: freeDrag.x, y: freeDrag.y - step * 10, id: 2 },
      ]);
      await sleep(12);
    }
    const anchored = await cdp.evaluate('({ pointers: window.__pointers, sent: window.__sent, zoom: window.__zoomCalls, pan: window.__panCalls })');
    await touch('touchEnd', []);
    await sleep(40);
    const anchoredWheel = anchored.sent.filter((e) => e.type === 'wheel');
    const anchoredDy = anchoredWheel.reduce((sum, e) => sum + (e.dy || 0), 0);
    // 60 px second-finger drag -> 60 * 2 = 120 wheel dy; old centre-based logic gave 30 (4x).
    check(Math.abs(anchoredDy - 120) < 2,
      `anchored 60px second-finger drag expected ~120 wheel dy, got ${anchoredDy}; events=${JSON.stringify(anchoredWheel)}`);
    check(anchoredDy > 0, 'upward anchored drag should emit positive wheel dy');
    check(!anchored.pointers.some((e) => e.action === 'down' && e.button === 0),
      'anchored wheel drag must not press left button');
    check(anchored.zoom === 0 && anchored.pan === 0, 'anchored wheel drag should not zoom/pan locally');
    check(anchoredWheel.length >= 4, `anchored drag wheel events should accumulate across steps: ${anchoredWheel.length}`);

    // 4c) Landing interval boundary: quick second finger (<180ms) is pinch; slow hold (>180ms) is scroll
    // even when the second finger drags outward along the finger axis (would previously classify as pinch).
    await cdp.evaluate('window.__reset()');
    await touch('touchStart', [anchorFinger]);
    await sleep(60);
    await touch('touchStart', [anchorFinger, dragFinger]);
    await touch('touchMove', [{ x: 240, y: 300, id: 1 }, { x: 440, y: 300, id: 2 }]);
    await sleep(20);
    const quickPair = await cdp.evaluate('({ sent: window.__sent, zoom: window.__zoomCalls })');
    await touch('touchEnd', []);
    check(quickPair.zoom > 0, 'quick (<180ms) two-finger landing must pinch zoom');
    check(!quickPair.sent.some((e) => e.type === 'wheel'),
      `quick (<180ms) two-finger landing must not emit wheel: ${JSON.stringify(quickPair.sent)}`);

    await cdp.evaluate('window.__reset()');
    await landSecondAfterHold(230);
    for (let step = 1; step <= 3; step++) {
      await touch('touchMove', [
        { x: 300, y: 300, id: 1 },
        { x: 380 + step * 20, y: 300, id: 2 },
      ]);
      await sleep(12);
    }
    const slowPair = await cdp.evaluate('({ sent: window.__sent, zoom: window.__zoomCalls })');
    await touch('touchEnd', []);
    await sleep(30);
    const slowWheelDx = slowPair.sent.filter((e) => e.type === 'wheel')
      .reduce((sum, e) => sum + (e.dx || 0), 0);
    check(slowPair.zoom === 0, 'slow (>180ms) sequential outward drag must not pinch zoom');
    check(Math.abs(slowWheelDx + 120) < 2,
      `slow outward 60px drag expected ~-120 wheel dx, got ${slowWheelDx}`);

    // 4c2) Real-human landing intervals (50/100/180/250/400ms): quick sequential
    // hold + second-finger drag must always resolve to scroll via anchored motion,
    // even when the landing-time hint guessed pinch (<180ms).
    for (const delayMs of [50, 100, 180, 250, 400]) {
      await cdp.evaluate('window.__reset()');
      const holdAnchor = { x: 700, y: 260, id: 1 };
      const dragFinger2 = { x: 820, y: 200, id: 2 };
      await touch('touchStart', [holdAnchor]);
      await sleep(delayMs);
      await touch('touchStart', [holdAnchor, dragFinger2]);
      for (let step = 1; step <= 6; step++) {
        await touch('touchMove', [
          holdAnchor,
          { x: dragFinger2.x, y: dragFinger2.y - step * 10, id: 2 },
        ]);
        await sleep(10);
      }
      const quickSeq = await cdp.evaluate('({ sent: window.__sent, zoom: window.__zoomCalls, pointers: window.__pointers })');
      await touch('touchEnd', []);
      const seqWheelDy = quickSeq.sent.filter((e) => e.type === 'wheel')
        .reduce((sum, e) => sum + (e.dy || 0), 0);
      check(Math.abs(seqWheelDy - 120) < 3,
        `${delayMs}ms landing anchored drag expected ~120 wheel dy, got ${seqWheelDy}`);
      check(quickSeq.zoom === 0, `${delayMs}ms landing anchored drag must not zoom locally`);
      check(!quickSeq.pointers.some((e) => e.action === 'down' && e.button === 0),
        `${delayMs}ms landing anchored drag must not press left button`);
    }

    // 4c3) Batched/merged two-touch start (as Android WebView can deliver) with
    // anchored second-finger drag and anchor jitter must still scroll.
    await cdp.evaluate('window.__reset()');
    const batchedAnchor = { x: 620, y: 240, id: 1 };
    const batchedDrag = { x: 740, y: 180, id: 2 };
    await touch('touchStart', [batchedAnchor, batchedDrag]);
    for (let step = 1; step <= 6; step++) {
      await touch('touchMove', [
        { x: batchedAnchor.x + (step % 2 ? 4 : -3), y: batchedAnchor.y, id: 1 },
        { x: batchedDrag.x, y: batchedDrag.y - step * 10, id: 2 },
      ]);
      await sleep(10);
    }
    const batched = await cdp.evaluate('({ sent: window.__sent, zoom: window.__zoomCalls, pointers: window.__pointers })');
    await touch('touchEnd', []);
    const batchedWheelDy = batched.sent.filter((e) => e.type === 'wheel')
      .reduce((sum, e) => sum + (e.dy || 0), 0);
    check(Math.abs(batchedWheelDy - 120) < 3,
      `batched anchored drag expected ~120 wheel dy, got ${batchedWheelDy}`);
    check(batched.zoom === 0, 'batched anchored drag must not zoom');
    check(!batched.pointers.some((e) => e.action === 'down' && e.button === 0),
      'batched anchored drag must not press left button');

    // 4c4) Quick sequential outward drag with anchor jitter before/after landing:
    // anchored motion stays scroll even though span grows and landing guess is pinch.
    await cdp.evaluate('window.__reset()');
    const jitterAnchor = { x: 360, y: 320, id: 1 };
    const outwardDrag = { x: 440, y: 320, id: 2 };
    await touch('touchStart', [jitterAnchor]);
    await sleep(25);
    await touch('touchMove', [{ x: 364, y: 323, id: 1 }]);
    await sleep(30);
    await touch('touchStart', [{ x: 364, y: 323, id: 1 }, outwardDrag]);
    for (const off of [3, -3, 4, -2]) {
      await touch('touchMove', [{ x: 364 + off, y: 323, id: 1 }, outwardDrag]);
      await sleep(8);
    }
    const jitterOnly = await cdp.evaluate('window.__sent.filter((e) => e.type === "wheel")');
    check(jitterOnly.length === 0, `anchor jitter alone must not scroll: ${JSON.stringify(jitterOnly)}`);
    for (let step = 1; step <= 6; step++) {
      await touch('touchMove', [
        { x: 364 + (step % 2 ? 3 : -3), y: 323, id: 1 },
        { x: outwardDrag.x + step * 10, y: outwardDrag.y + (step % 2 ? 2 : -2), id: 2 },
      ]);
      await sleep(10);
    }
    const quickOutward = await cdp.evaluate('({ sent: window.__sent, zoom: window.__zoomCalls })');
    await touch('touchEnd', []);
    const quickOutwardDx = quickOutward.sent.filter((e) => e.type === 'wheel')
      .reduce((sum, e) => sum + (e.dx || 0), 0);
    check(quickOutwardDx < -100, `quick outward anchored drag expected negative wheel dx, got ${quickOutwardDx}`);
    check(quickOutward.zoom === 0, 'quick outward anchored drag must not pinch zoom');

    // 4c5) Even a delayed second touchstart (>180ms) followed by a real spread
    // still resolves to pinch zoom (motion wins over the landing-time prior).
    await cdp.evaluate('window.__reset()');
    await touch('touchStart', [{ x: 350, y: 250, id: 1 }]);
    await sleep(230);
    await touch('touchStart', [{ x: 350, y: 250, id: 1 }, { x: 450, y: 250, id: 2 }]);
    await touch('touchMove', [{ x: 300, y: 250, id: 1 }, { x: 500, y: 250, id: 2 }]);
    await sleep(15);
    const lateSpread = await cdp.evaluate('({ sent: window.__sent, zoom: window.__zoomCalls, pointers: window.__pointers })');
    await touch('touchEnd', []);
    check(lateSpread.zoom > 0, 'late second landing + real spread must still pinch zoom');
    check(!lateSpread.sent.some((e) => e.type === 'wheel'),
      `late second landing + real spread must not emit wheel: ${JSON.stringify(lateSpread.sent)}`);
    check(!lateSpread.pointers.some((e) => e.action === 'down' && e.button === 0),
      'late spread pinch must not press left button');

    // 4d) Simultaneous two-finger parallel fast drag must not emit wheel.
    await cdp.evaluate('window.__reset()');
    await touch('touchStart', [anchorFinger, dragFinger]);
    for (let step = 1; step <= 5; step++) {
      await touch('touchMove', [
        { x: 300, y: 300 - step * 20, id: 1 },
        { x: 380, y: 300 - step * 20, id: 2 },
      ]);
      await sleep(10);
    }
    const simultaneousParallel = await cdp.evaluate('({ sent: window.__sent, pointers: window.__pointers, pan: window.__panCalls, zoom: window.__zoomCalls })');
    await touch('touchEnd', []);
    check(!simultaneousParallel.sent.some((e) => e.type === 'wheel'),
      `simultaneous two-finger parallel drag must not emit wheel: ${JSON.stringify(simultaneousParallel.sent)}`);
    check(!simultaneousParallel.pointers.some((e) => e.action === 'down' && e.button === 0),
      'simultaneous parallel drag must not press left button');
    check(simultaneousParallel.pan === 0, 'simultaneous parallel drag must not pan locally');
    check(simultaneousParallel.zoom === 0,
      'simultaneous two-finger parallel drag with unchanged span must skip zoomAt/elastic pan');

    // 5) Simultaneous two-finger spread -> local pinch zoom, never wheel.
    await cdp.evaluate('window.__reset()');
    await touch('touchStart', [{ x: 350, y: 250, id: 1 }, { x: 450, y: 250, id: 2 }]);
    await touch('touchMove', [{ x: 310, y: 250, id: 1 }, { x: 490, y: 250, id: 2 }]);
    await sleep(20);
    await touch('touchMove', [{ x: 290, y: 250, id: 1 }, { x: 510, y: 250, id: 2 }]);
    await sleep(20);
    const pinch = await cdp.evaluate('({ pointers: window.__pointers, zoom: window.__zoomCalls, sent: window.__sent })');
    await touch('touchEnd', []);
    await sleep(40);
    check(pinch.zoom > 0, 'two-finger spread did not call zoomAt');
    check(!pinch.sent.some((e) => e.type === 'wheel'),
      `simultaneous pinch must not emit wheel: ${JSON.stringify(pinch.sent)}`);
    check(!pinch.pointers.some((e) => e.action === 'down' && e.button === 0),
      'pinch must not press left button');

    console.log(`remote_drag_browser_test: all ${checks} checks passed (${path.basename(browser)})`);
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
  console.error('remote_drag_browser_test FAILED:', err.message || err);
  process.exit(1);
});
