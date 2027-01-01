#!/usr/bin/env node
// Browser simulation test for the Android injected scroll/window lock.
// Uses an installed Chromium-based browser (Edge/Chrome) over CDP; exits 0
// with a SKIP message when no browser is available (static_checks still run).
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

function buildFixture(injectedMarker) {
  const items = Array.from({ length: 12 }, (_, i) => `<div class="tqItem" id="tqItem${i}">item ${i}</div>`).join('');
  return `<!doctype html>
<html>
<head>
  <script>
    window.__intervalApi = { handles: [], cleared: [] };
    const __origSetInterval = window.setInterval.bind(window);
    const __origClearInterval = window.clearInterval.bind(window);
    window.setInterval = function(fn, ms) {
      const id = __origSetInterval(fn, ms);
      window.__intervalApi.handles.push({ id, ms });
      return id;
    };
    window.clearInterval = function(id) {
      window.__intervalApi.cleared.push(id);
      return __origClearInterval(id);
    };
  </script>
  ${injectedMarker}
  <style>
    html, body { margin: 0; width: 100%; height: 100%; }
    #viewer { position: fixed; inset: 0; }
    #stage { position: absolute; inset: 0; overflow: hidden; touch-action: none; }
    #stageContent { width: 900px; height: 900px; }
    #transferQueue { position: absolute; left: 0; top: 0; width: 200px; height: 200px; overflow-y: auto; }
    .tqList { width: 180px; height: 120px; overflow-y: auto; }
    .tqItem { height: 40px; }
    #overflowBox { position: absolute; left: 250px; top: 20px; width: 120px; height: 80px; overflow: auto; }
    #overflowChild { width: 200px; height: 400px; }
    #plainBox { position: absolute; left: 400px; top: 20px; width: 120px; height: 80px; }
    #dialogPanel { position: fixed; left: 550px; top: 20px; width: 140px; height: 100px; overflow-y: auto; }
    #dialogText { height: 400px; }
  </style>
</head>
<body>
  <div id="viewer">
    <div id="stage"><div id="stageContent"><span id="stageInnerText">remote screen text</span></div></div>
    <div id="transferQueue"><div class="tqList" id="tqList">${items}</div></div>
    <div id="overflowBox"><div id="overflowChild">generic scrollable</div></div>
    <div id="plainBox"><div id="plainChild">not scrollable</div></div>
    <dialog id="dialogPanel" open><div id="dialogText">dialog selectable text</div></dialog>
    <div id="cleanTopControls"></div>
    <input id="textInput" value="input" />
    <textarea id="textArea">textarea</textarea>
  </div>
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

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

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
        reject(new Error(`Timed out waiting for CDP event ${method}`));
      }, timeoutMs);
    });
  }

  async evaluate(expression) {
    const result = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.text || JSON.stringify(result.exceptionDetails));
    }
    return result.result ? result.result.value : undefined;
  }
}

async function main() {
  const browser = findBrowser();
  if (!browser) {
    console.log('scroll_lock_browser_test: SKIPPED (no Chromium/Edge browser found)');
    return;
  }
  const viewerConfigSource = fs.readFileSync(
    path.join(androidDir, 'app/src/main/java/com/tailremote/viewer/ViewerConfig.java'), 'utf8');
  const injectedMarker = extractInjectedScript(viewerConfigSource);
  if (!injectedMarker) throw new Error('Could not reconstruct injected script');
  const html = buildFixture(injectedMarker);

  const server = http.createServer((req, res) => {
    if (req.url === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
    } else {
      res.writeHead(404);
      res.end('not found');
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const serverPort = server.address().port;
  const debugPort = await freePort();
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tailremote-scroll-lock-'));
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

  try {
    let target = null;
    for (let i = 0; i < 100 && !target; i++) {
      try {
        const response = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
        const targets = await response.json();
        target = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
      } catch {
        // browser still starting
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

    // 1) Marker/style loaded and no injected-script runtime error.
    const basic = await cdp.evaluate(`(() => ({
      flag: window.__TAILREMOTE_ANDROID_VIEWER__ === true,
      style: Boolean(document.querySelector('style#tailremote-android-scroll-lock')),
      htmlOverflow: getComputedStyle(document.documentElement).overflow,
      bodyPosition: getComputedStyle(document.body).position,
      bodyOverflow: getComputedStyle(document.body).overflow,
      bodyOverscroll: getComputedStyle(document.body).overscrollBehavior,
      stageOverflow: getComputedStyle(document.getElementById('stage')).overflow,
      stageTouch: getComputedStyle(document.getElementById('stage')).touchAction,
    }))()`);
    check(basic.flag, 'android marker missing');
    check(basic.style, 'scroll-lock style missing');
    check(basic.htmlOverflow === 'hidden', `html overflow expected hidden, got ${basic.htmlOverflow}`);
    check(basic.bodyPosition === 'fixed', `body position expected fixed, got ${basic.bodyPosition}`);
    check(basic.bodyOverflow === 'hidden', `body overflow expected hidden, got ${basic.bodyOverflow}`);
    check(basic.bodyOverscroll === 'none', `body overscroll expected none, got ${basic.bodyOverscroll}`);
    check(basic.stageOverflow === 'hidden', `stage overflow expected hidden, got ${basic.stageOverflow}`);
    check(basic.stageTouch === 'none', `stage touch-action expected none, got ${basic.stageTouch}`);

    // 2) actualPixels keeps overflow:auto + touch-action:auto (P2-2).
    const actualPixels = await cdp.evaluate(`(() => {
      const stage = document.getElementById('stage');
      stage.classList.add('desktopView', 'actualPixels');
      const active = {
        overflowY: getComputedStyle(stage).overflowY,
        overflowX: getComputedStyle(stage).overflowX,
        touchAction: getComputedStyle(stage).touchAction,
      };
      stage.scrollTop = 60;
      document.dispatchEvent(new Event('scroll'));
      const keptScrollTop = stage.scrollTop;
      stage.classList.remove('desktopView', 'actualPixels');
      const inactive = {
        overflowY: getComputedStyle(stage).overflowY,
        touchAction: getComputedStyle(stage).touchAction,
      };
      return { active, keptScrollTop, inactive };
    })()`);
    check(actualPixels.active.overflowY === 'auto' && actualPixels.active.overflowX === 'auto',
      `actualPixels overflow expected auto, got ${JSON.stringify(actualPixels.active)}`);
    check(['auto', 'pan-x pan-y', 'manipulation'].includes(actualPixels.active.touchAction),
      `actualPixels touch-action expected auto-compatible, got ${actualPixels.active.touchAction}`);
    check(actualPixels.keptScrollTop === 60,
      `resetRootScroll must preserve actualPixels scrollTop, got ${actualPixels.keptScrollTop}`);
    check(actualPixels.inactive.overflowY === 'hidden' && actualPixels.inactive.touchAction === 'none',
      `normal stage lock restored unexpectedly: ${JSON.stringify(actualPixels.inactive)}`);

    // 3) Touchmove allow/deny matrix including .tqList/#transferQueue and generic overflow (P2-1).
    const touchMatrix = await cdp.evaluate(`(() => {
      const fire = (el) => {
        const e = new Event('touchmove', { bubbles: true, cancelable: true });
        el.dispatchEvent(e);
        return e.defaultPrevented;
      };
      const stage = document.getElementById('stage');
      const list = document.getElementById('tqList');
      const queue = document.getElementById('transferQueue');
      return {
        stage: fire(stage),
        tqItem: fire(document.getElementById('tqItem0')),
        tqList: fire(list),
        transferQueue: fire(queue),
        overflowChild: fire(document.getElementById('overflowChild')),
        plainChild: fire(document.getElementById('plainChild')),
        dialogText: fire(document.getElementById('dialogText')),
        textInput: fire(document.getElementById('textInput')),
      };
    })()`);
    check(touchMatrix.stage === true, 'stage touchmove must be prevented');
    check(touchMatrix.tqItem === false, 'touchmove inside .tqList must be allowed');
    check(touchMatrix.tqList === false, 'touchmove on .tqList must be allowed');
    check(touchMatrix.transferQueue === false, 'touchmove inside #transferQueue must be allowed');
    check(touchMatrix.overflowChild === false, 'touchmove inside generic scrollable ancestor must be allowed');
    check(touchMatrix.plainChild === true, 'touchmove inside non-scrollable area must be prevented');
    check(touchMatrix.dialogText === false, 'touchmove inside dialog must be allowed');
    check(touchMatrix.textInput === false, 'touchmove inside input must be allowed');

    // Real touch swipe inside .tqList should scroll the list (not the page).
    const listRect = await cdp.evaluate(`(() => {
      const r = document.getElementById('tqList').getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2, before: document.getElementById('tqList').scrollTop };
    })()`);
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [{ x: listRect.x, y: listRect.y, id: 1 }],
    });
    for (let step = 1; step <= 8; step++) {
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchMove',
        touchPoints: [{ x: listRect.x, y: listRect.y - step * 8, id: 1 }],
      });
      await sleep(16);
    }
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await sleep(120);
    const listAfter = await cdp.evaluate(`(() => ({
      tqScrollTop: document.getElementById('tqList').scrollTop,
      windowScrollY: window.scrollY,
      rootScrollTop: document.documentElement.scrollTop,
    }))()`);
    check(listAfter.tqScrollTop > listRect.before,
      `.tqList touch swipe did not scroll (before=${listRect.before}, after=${listAfter.tqScrollTop})`);
    check(listAfter.windowScrollY === 0 && listAfter.rootScrollTop === 0,
      'root/page must not scroll during .tqList swipe');

    // 4) selectstart: stage locked, dialog/input/textarea allowed (P3-1).
    const selectionMatrix = await cdp.evaluate(`(() => {
      const fire = (el) => {
        const e = new Event('selectstart', { bubbles: true, cancelable: true });
        el.dispatchEvent(e);
        return e.defaultPrevented;
      };
      return {
        stage: fire(document.getElementById('stage')),
        stageInner: fire(document.getElementById('stageInnerText')),
        dialog: fire(document.getElementById('dialogText')),
        input: fire(document.getElementById('textInput')),
        textarea: fire(document.getElementById('textArea')),
      };
    })()`);
    check(selectionMatrix.stage === true && selectionMatrix.stageInner === true,
      'stage selection must stay locked');
    check(selectionMatrix.dialog === false, 'dialog text selection must be allowed');
    check(selectionMatrix.input === false && selectionMatrix.textarea === false,
      'input/textarea selection must be allowed');

    // 5) Root scroll reset and timer cleanup on pagehide (P3-2).
    const timerState = await cdp.evaluate(`(() => {
      window.scrollTo(0, 200);
      document.documentElement.scrollTop = 200;
      window.dispatchEvent(new Event('scroll'));
      const rootLocked = window.scrollY === 0 && document.documentElement.scrollTop === 0;
      const handles = window.__intervalApi.handles.slice();
      window.dispatchEvent(new PageTransitionEvent('pagehide'));
      return {
        rootLocked,
        handles,
        cleared: window.__intervalApi.cleared.slice(),
      };
    })()`);
    check(timerState.rootLocked, 'root scroll reset did not keep page fixed');
    const rootTimer = timerState.handles.find((h) => h.ms === 500);
    check(Boolean(rootTimer), 'root scroll reset interval (500ms) not registered');
    check(rootTimer && timerState.cleared.includes(rootTimer.id),
      'root scroll reset interval was not cleared on pagehide');

    console.log(`scroll_lock_browser_test: all ${checks} checks passed (${path.basename(browser)})`);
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
  console.error('scroll_lock_browser_test FAILED:', err.message || err);
  process.exit(1);
});
