import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ANDROID_WHEEL_SENSITIVITY,
  PAIR_PINCH_LANDING_WINDOW_MS,
  classifyAndroidPairMotion,
  classifyPairGesture,
  classifyPairLandingMode,
  desktopTouchTapTarget,
  installTouchInput,
} from '../web/input-touch.js';

const start = [
  { x: 100, y: 300 },
  { x: 200, y: 300 },
];
const center = { x: 150, y: 300 };

function classify(moved) {
  const movedCenter = {
    x: (moved[0].x + moved[1].x) / 2,
    y: (moved[0].y + moved[1].y) / 2,
  };
  return classifyPairGesture(
    start,
    center,
    moved.map(({ x, y }) => ({ clientX: x, clientY: y })),
    movedCenter,
    Math.hypot(moved[1].x - moved[0].x, moved[1].y - moved[0].y),
    100,
  );
}

function createTouchHarness({
  windowsTouchViewer = true,
  androidTouchViewer = false,
  zoomOverrides = {},
} = {}) {
  class FakeElement {
    constructor() {
      this.listeners = new Map();
      this.value = '\u200b';
      this.selectionStart = 1;
      this.selectionEnd = 1;
    }

    addEventListener(type, listener) {
      const list = this.listeners.get(type) || [];
      list.push(listener);
      this.listeners.set(type, list);
    }

    removeEventListener() {}
    focus() {}
    blur() {}
    setAttribute() {}
    setSelectionRange(start, end) {
      this.selectionStart = start;
      this.selectionEnd = end;
    }

    dispatch(type, event) {
      for (const listener of this.listeners.get(type) || []) listener(event);
    }
  }

  const stage = new FakeElement();
  const softKeyboard = new FakeElement();
  const priorWindow = globalThis.window;
  const priorDocument = globalThis.document;
  globalThis.window = { addEventListener() {}, removeEventListener() {} };
  globalThis.document = {
    activeElement: softKeyboard,
    getElementById() {
      return null;
    },
  };

  const pointers = [];
  const sent = [];
  const zoomCalls = [];
  const state = { pos: { x: 0.5, y: 0.5 }, buttons: 0 };
  const buttonBits = [1, 4, 2, 8, 16];
  const pointer = (action, button = 0, mods = 0) => {
    pointers.push({ action, button, x: state.pos.x, y: state.pos.y, buttons: state.buttons });
    if (action === 'down') state.buttons |= buttonBits[button];
    if (action === 'up') state.buttons &= ~buttonBits[button];
  };
  const zoom = {
    frame: { left: 0, top: 0, width: 1000, height: 600 },
    viewport: { left: 0, top: 0, width: 1000, height: 600 },
    scale: 1,
    isZoomed: false,
    keyboardInset: 0,
    stopSettle() {},
    settle() {},
    zoomAt(...args) {
      zoomCalls.push({ type: 'zoomAt', args });
    },
    panBy(...args) {
      zoomCalls.push({ type: 'panBy', args });
    },
    isOutOfBounds() {
      return false;
    },
    ...zoomOverrides,
  };
  const noop = () => {};

  installTouchInput({
    stage,
    zoom,
    touchViewer: true,
    windowsTouchViewer,
    androidTouchViewer,
    touchCursor: null,
    softKeyboard,
    mode: () => 'direct',
    state,
    modifiers: () => 0,
    pointAt: (x, y) => ({ x: x / 1000, y: y / 600 }),
    pointer,
    commitTap: (_tap, emit) => emit(_tap),
    send: (event) => sent.push(event),
    transmit: (event) => sent.push(event),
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

  const touch = (type, points) =>
    stage.dispatch(type, {
      cancelable: true,
      preventDefault() {},
      targetTouches: points,
    });
  return {
    touch,
    pointers,
    sent,
    zoomCalls,
    restore() {
      if (priorWindow === undefined) delete globalThis.window;
      else globalThis.window = priorWindow;
      if (priorDocument === undefined) delete globalThis.document;
      else globalThis.document = priorDocument;
    },
  };
}

test('parallel two-finger movement remains a scroll while fingers jitter', () => {
  assert.equal(classify([{ x: 101, y: 312 }, { x: 199, y: 307 }]), 'scroll');
  assert.equal(classify([{ x: 112, y: 301 }, { x: 212, y: 299 }]), 'scroll');
});

test('small ambiguous movement waits before locking a gesture', () => {
  assert.equal(classify([{ x: 102, y: 302 }, { x: 201, y: 303 }]), null);
});

test('opposing finger movement is classified as an application pinch', () => {
  assert.equal(classify([{ x: 86, y: 300 }, { x: 214, y: 300 }]), 'pinch');
  assert.equal(classify([{ x: 114, y: 300 }, { x: 186, y: 300 }]), 'pinch');
});

test('desktop double taps snap to the first remote coordinate within the touch window', () => {
  const firstTarget = { x: 0.2, y: 0.3 };
  const first = desktopTouchTapTarget(null, 300, 400, 1000, firstTarget);
  const second = desktopTouchTapTarget(first, 318, 410, 1200, { x: 0.21, y: 0.31 });
  assert.equal(second.target, firstTarget);
  assert.equal(second.x, 300);
  assert.equal(second.y, 400);
});

test('desktop double-tap chaining expires by time and distance', () => {
  const target = { x: 0.5, y: 0.5 };
  const first = desktopTouchTapTarget(null, 300, 400, 1000, target);
  const nextTarget = { x: 0.6, y: 0.6 };
  assert.equal(desktopTouchTapTarget(first, 305, 405, 1600, nextTarget).target, nextTarget);
  assert.equal(desktopTouchTapTarget(first, 340, 405, 1200, nextTarget).target, nextTarget);
});

test('a stationary first finger cancels cleanly when the second finger arrives later', async () => {
  for (const delay of [80, 120, 150, 350]) {
    const harness = createTouchHarness();
    try {
      const first = { clientX: 300, clientY: 300, identifier: 1 };
      const second = { clientX: 380, clientY: 300, identifier: 2 };
      harness.touch('touchstart', [first]);
      await new Promise((resolve) => setTimeout(resolve, delay));
      harness.touch('touchstart', [first, second]);
      harness.touch('touchmove', [
        { ...first, clientX: 260, clientY: 300 },
        { ...second, clientX: 420, clientY: 300 },
      ]);
      harness.touch('touchmove', [
        { ...first, clientX: 220, clientY: 300 },
        { ...second, clientX: 460, clientY: 300 },
      ]);
      harness.touch('touchend', []);
      assert.deepEqual(
        harness.pointers.filter((event) => event.action === 'down' || event.action === 'up'),
        [],
      );
      assert.deepEqual(
        harness.sent.filter((event) => event.type === 'magnify').map((event) => event.phase),
        ['begin', 'change', 'end'],
      );
    } finally {
      harness.restore();
    }
  }
});

test('lifting one finger ends remote magnify without waiting for the remaining finger', () => {
  const harness = createTouchHarness();
  try {
    const first = { clientX: 300, clientY: 300, identifier: 1 };
    const second = { clientX: 380, clientY: 300, identifier: 2 };
    harness.touch('touchstart', [first, second]);
    harness.touch('touchmove', [
      { ...first, clientX: 260, clientY: 300 },
      { ...second, clientX: 420, clientY: 300 },
    ]);
    harness.touch('touchmove', [
      { ...first, clientX: 220, clientY: 300 },
      { ...second, clientX: 460, clientY: 300 },
    ]);
    assert.equal(
      harness.sent.filter((event) => event.type === 'magnify').at(-1)?.phase,
      'change',
    );
    harness.touch('touchend', [{ ...second, clientX: 420, clientY: 300 }]);
    assert.equal(
      harness.sent.filter((event) => event.type === 'magnify').at(-1)?.phase,
      'end',
    );
  } finally {
    harness.restore();
  }
});

test('single-finger movement establishes a real drag only after it is intentional', () => {
  const harness = createTouchHarness();
  try {
    const first = { clientX: 300, clientY: 300, identifier: 1 };
    harness.touch('touchstart', [first]);
    assert.equal(harness.pointers.some((event) => event.action === 'down'), false);
    harness.touch('touchmove', [{ ...first, clientX: 315, clientY: 300 }]);
    assert.equal(harness.pointers.some((event) => event.action === 'down'), true);
    harness.touch('touchend', []);
    assert.equal(harness.pointers.at(-1)?.action, 'up');
  } finally {
    harness.restore();
  }
});

test('Android single-finger drag emits mousedown, drag moves and mouseup (including slow cumulative drag)', () => {
  const harness = createTouchHarness({ windowsTouchViewer: false, androidTouchViewer: true });
  try {
    const first = { clientX: 300, clientY: 300, identifier: 1 };
    harness.touch('touchstart', [first]);
    // Small movements still accumulate toward the tap slop; no button yet.
    for (const x of [304, 308, 312]) {
      harness.touch('touchmove', [{ ...first, clientX: x, clientY: 300 }]);
    }
    assert.equal(harness.pointers.some((event) => event.action === 'down'), false);
    // Crossing the 16 px slop starts a real left-button drag at the touch start.
    harness.touch('touchmove', [{ ...first, clientX: 330, clientY: 306 }]);
    const downIndex = harness.pointers.findIndex((e) => e.action === 'down' && e.button === 0);
    assert.notEqual(downIndex, -1, 'expected left mouse down');
    assert.ok(Math.abs(harness.pointers[downIndex].x - 0.3) < 0.001, 'mousedown at touch start x');
    assert.ok(Math.abs(harness.pointers[downIndex].y - 0.5) < 0.001, 'mousedown at touch start y');
    harness.touch('touchmove', [{ ...first, clientX: 360, clientY: 330 }]);
    harness.touch('touchend', []);
    const upIndex = harness.pointers.findIndex((e, i) => i > downIndex && e.action === 'up' && e.button === 0);
    assert.notEqual(upIndex, -1, 'expected left mouse up');
    const dragMoves = harness.pointers
      .slice(downIndex + 1, upIndex)
      .filter((e) => e.action === 'move' && (e.buttons & 1) === 1);
    assert.ok(dragMoves.length >= 2, `expected drag moves with left button, got ${JSON.stringify(harness.pointers)}`);
    assert.equal(harness.pointers.at(-1).action, 'up');
    assert.equal(harness.pointers.at(-1).button, 0);
    assert.equal(harness.zoomCalls.some((call) => call.type === 'panBy'), false);
  } finally {
    harness.restore();
  }
});

test('Android tap below slop still emits a single left click, not a drag', async () => {
  const harness = createTouchHarness({ windowsTouchViewer: false, androidTouchViewer: true });
  try {
    const first = { clientX: 300, clientY: 300, identifier: 1 };
    harness.touch('touchstart', [first]);
    harness.touch('touchmove', [{ ...first, clientX: 306, clientY: 304 }]);
    harness.touch('touchend', []);
    await new Promise((resolve) => setTimeout(resolve, 220));
    const downs = harness.pointers.filter((e) => e.action === 'down');
    const ups = harness.pointers.filter((e) => e.action === 'up');
    assert.equal(downs.length, 1);
    assert.equal(downs[0].button, 0);
    assert.equal(ups.length, 1);
    assert.equal(ups[0].button, 0);
  } finally {
    harness.restore();
  }
});

test('Android long press without movement still emits a right click', async () => {
  const harness = createTouchHarness({ windowsTouchViewer: false, androidTouchViewer: true });
  try {
    const first = { clientX: 300, clientY: 300, identifier: 1 };
    harness.touch('touchstart', [first]);
    await new Promise((resolve) => setTimeout(resolve, 420));
    harness.touch('touchend', []);
    const downs = harness.pointers.filter((e) => e.action === 'down');
    assert.equal(downs.length, 1);
    assert.equal(downs[0].button, 2);
    assert.equal(harness.pointers.find((e) => e.action === 'up')?.button, 2);
    assert.equal(harness.pointers.some((e) => e.action === 'down' && e.button === 0), false);
  } finally {
    harness.restore();
  }
});

test('Android double tap still emits two left clicks', () => {
  const harness = createTouchHarness({ windowsTouchViewer: false, androidTouchViewer: true });
  try {
    const first = { clientX: 300, clientY: 300, identifier: 1 };
    harness.touch('touchstart', [first]);
    harness.touch('touchend', []);
    harness.touch('touchstart', [first]);
    harness.touch('touchend', []);
    const downs = harness.pointers.filter((e) => e.action === 'down');
    const ups = harness.pointers.filter((e) => e.action === 'up');
    assert.equal(downs.length, 2);
    assert.ok(downs.every((e) => e.button === 0));
    assert.equal(ups.length, 2);
  } finally {
    harness.restore();
  }
});

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function sumWheel(sent) {
  let dx = 0;
  let dy = 0;
  for (const event of sent) {
    if (event.type !== 'wheel') continue;
    dx += event.dx || 0;
    dy += event.dy || 0;
  }
  return { dx, dy };
}

async function startSequentialPair(harness, anchor, drag, delay = PAIR_PINCH_LANDING_WINDOW_MS + 25) {
  harness.touch('touchstart', [anchor]);
  await wait(delay);
  harness.touch('touchstart', [anchor, drag]);
}

test('Android pair landing classification separates simultaneous pinch from sequential scroll', () => {
  assert.equal(PAIR_PINCH_LANDING_WINDOW_MS, 180);
  assert.equal(classifyPairLandingMode({ firstActive: false, elapsedMs: 0 }), 'pinch');
  assert.equal(classifyPairLandingMode({ firstActive: true, elapsedMs: 0 }), 'pinch');
  assert.equal(
    classifyPairLandingMode({ firstActive: true, elapsedMs: PAIR_PINCH_LANDING_WINDOW_MS }),
    'pinch',
  );
  assert.equal(
    classifyPairLandingMode({ firstActive: true, elapsedMs: PAIR_PINCH_LANDING_WINDOW_MS + 1 }),
    'scroll',
  );
  assert.equal(
    classifyPairLandingMode({ firstActive: true, elapsedMs: 30, firstMovedOrArmed: true }),
    'scroll',
  );
});

test('Android simultaneous two-finger spread zooms locally and never emits wheel', () => {
  const harness = createTouchHarness({ windowsTouchViewer: false, androidTouchViewer: true });
  try {
    const first = { clientX: 300, clientY: 300, identifier: 1 };
    const second = { clientX: 380, clientY: 300, identifier: 2 };
    harness.touch('touchstart', [first, second]);
    harness.touch('touchmove', [
      { ...first, clientX: 260, clientY: 300 },
      { ...second, clientX: 420, clientY: 300 },
    ]);
    assert.ok(harness.zoomCalls.some((call) => call.type === 'zoomAt' && call.args[0] > 1));
    assert.equal(harness.sent.some((e) => e.type === 'wheel'), false);
    assert.equal(harness.pointers.some((e) => e.action === 'down'), false);
    harness.touch('touchend', []);
  } finally {
    harness.restore();
  }
});

test('Android simultaneous two-finger parallel fast drag is not misclassified as scroll', () => {
  const harness = createTouchHarness({ windowsTouchViewer: false, androidTouchViewer: true });
  try {
    const first = { clientX: 300, clientY: 300, identifier: 1 };
    const second = { clientX: 380, clientY: 300, identifier: 2 };
    harness.touch('touchstart', [first, second]);
    for (let i = 1; i <= 5; i++) {
      const y = 300 - i * 20;
      harness.touch('touchmove', [
        { ...first, clientY: y },
        { ...second, clientY: y },
      ]);
    }
    assert.equal(harness.sent.some((e) => e.type === 'wheel'), false);
    assert.equal(harness.pointers.some((e) => e.action === 'down'), false);
    assert.equal(harness.zoomCalls.some((call) => call.type === 'panBy'), false);
    // Unchanged span must skip zoomAt entirely so real zoom.js cannot elastically pan.
    assert.equal(harness.zoomCalls.some((call) => call.type === 'zoomAt'), false);
    harness.touch('touchend', []);
  } finally {
    harness.restore();
  }
});

test('Android pair motion classifier separates anchored drag, pinch and ambiguous parallel movement', () => {
  assert.equal(
    classifyAndroidPairMotion({
      fingerMoves: [{ dist: 30 }, { dist: 8 }],
      spread: 22,
    }),
    'scroll',
  );
  assert.equal(
    classifyAndroidPairMotion({
      fingerMoves: [{ dist: 20 }, { dist: 20 }],
      spread: 40,
    }),
    'pinch',
  );
  assert.equal(
    classifyAndroidPairMotion({
      fingerMoves: [{ dist: 20 }, { dist: 20 }],
      spread: 0,
    }),
    null,
  );
  assert.equal(
    classifyAndroidPairMotion({
      fingerMoves: [{ dist: 5 }, { dist: 5 }],
      spread: 4,
    }),
    null,
  );
});

test('Android quick sequential hold + second finger drag scrolls across all human landing intervals', async () => {
  for (const delay of [0, 50, 100, 180, 250, 400]) {
    const harness = createTouchHarness({ windowsTouchViewer: false, androidTouchViewer: true });
    try {
      const anchor = { clientX: 300, clientY: 300, identifier: 1 };
      const drag = { clientX: 380, clientY: 300, identifier: 2 };
      harness.touch('touchstart', [anchor]);
      if (delay > 0) await wait(delay);
      harness.touch('touchstart', [anchor, drag]);
      for (let i = 1; i <= 6; i++) {
        harness.touch('touchmove', [anchor, { ...drag, clientY: drag.clientY - i * 10 }]);
      }
      harness.touch('touchend', []);
      const wheel = sumWheel(harness.sent);
      assert.ok(Math.abs(wheel.dy - 120) < 1e-6,
        `delay ${delay}ms anchored drag expected 120 wheel dy, got ${wheel.dy}`);
      assert.equal(harness.zoomCalls.some((call) => call.type === 'zoomAt'), false,
        `delay ${delay}ms sequential drag must not zoom`);
      assert.equal(harness.pointers.some((e) => e.action === 'down'), false);
    } finally {
      harness.restore();
    }
  }
});

test('Android merged/batched two-touch start with anchored drag still scrolls (not pinch)', () => {
  const harness = createTouchHarness({ windowsTouchViewer: false, androidTouchViewer: true });
  try {
    // Both fingers arrive in the same touchstart event (WebView batching) with no prior single.
    const anchor = { clientX: 700, clientY: 260, identifier: 1 };
    const drag = { clientX: 820, clientY: 200, identifier: 2 };
    harness.touch('touchstart', [anchor, drag]);
    for (let i = 1; i <= 6; i++) {
      harness.touch('touchmove', [
        { ...anchor, clientX: anchor.clientX + (i % 2 ? 3 : -3) },
        { ...drag, clientY: drag.clientY - i * 10 },
      ]);
    }
    harness.touch('touchend', []);
    const wheel = sumWheel(harness.sent);
    assert.ok(Math.abs(wheel.dy - 120) < 1e-6, `batched anchored drag expected 120, got ${wheel.dy}`);
    assert.equal(harness.zoomCalls.length, 0, 'batched anchored drag must not call zoomAt');
    assert.equal(harness.pointers.some((e) => e.action === 'down'), false);
  } finally {
    harness.restore();
  }
});

test('Android quick sequential outward second-finger drag with anchor jitter stays scroll (no pinch)', async () => {
  for (const delay of [0, 50, 100]) {
    const harness = createTouchHarness({ windowsTouchViewer: false, androidTouchViewer: true });
    try {
      const anchor = { clientX: 300, clientY: 300, identifier: 1 };
      const drag = { clientX: 380, clientY: 300, identifier: 2 };
      harness.touch('touchstart', [anchor]);
      await wait(delay);
      // Anchor jitter just before/after the second finger lands.
      harness.touch('touchmove', [{ ...anchor, clientX: 304, clientY: 303 }]);
      harness.touch('touchstart', [{ ...anchor, clientX: 304, clientY: 303 }, drag]);
      for (let i = 1; i <= 6; i++) {
        harness.touch('touchmove', [
          { ...anchor, clientX: 304 + (i % 2 ? 4 : -3), clientY: 303 },
          { ...drag, clientX: drag.clientX + i * 10, clientY: 300 + (i % 2 ? 3 : -2) },
        ]);
      }
      harness.touch('touchend', []);
      const wheel = sumWheel(harness.sent);
      assert.ok(wheel.dx < -100, `delay ${delay}ms outward drag should scroll horizontally, got ${wheel.dx}`);
      assert.equal(harness.zoomCalls.some((call) => call.type === 'zoomAt'), false,
        `delay ${delay}ms outward drag must not pinch zoom`);
    } finally {
      harness.restore();
    }
  }
});

test('Android quick sequential slow 3px second-finger steps still accumulate full wheel distance', async () => {
  const harness = createTouchHarness({ windowsTouchViewer: false, androidTouchViewer: true });
  try {
    const anchor = { clientX: 300, clientY: 300, identifier: 1 };
    const drag = { clientX: 380, clientY: 300, identifier: 2 };
    harness.touch('touchstart', [anchor]);
    await wait(50);
    harness.touch('touchstart', [anchor, drag]);
    for (let i = 1; i <= 20; i++) {
      harness.touch('touchmove', [anchor, { ...drag, clientY: drag.clientY - i * 3 }]);
    }
    harness.touch('touchend', []);
    assert.ok(Math.abs(sumWheel(harness.sent).dy - 120) < 1e-6,
      `slow quick sequential drag expected 120, got ${sumWheel(harness.sent).dy}`);
    assert.equal(harness.zoomCalls.length, 0);
  } finally {
    harness.restore();
  }
});

test('Android delayed touchstart (>180ms) followed by real two-finger spread still pinches (never wheel)', async () => {
  const harness = createTouchHarness({ windowsTouchViewer: false, androidTouchViewer: true });
  try {
    const first = { clientX: 300, clientY: 300, identifier: 1 };
    const second = { clientX: 380, clientY: 300, identifier: 2 };
    harness.touch('touchstart', [first]);
    await wait(220);
    harness.touch('touchstart', [first, second]);
    harness.touch('touchmove', [
      { ...first, clientX: 240, clientY: 300 },
      { ...second, clientX: 440, clientY: 300 },
    ]);
    assert.ok(harness.zoomCalls.some((call) => call.type === 'zoomAt' && call.args[0] > 1),
      'real spread after a late second landing must still pinch zoom');
    assert.equal(harness.sent.some((e) => e.type === 'wheel'), false);
    harness.touch('touchend', []);
  } finally {
    harness.restore();
  }
});

test('Android simultaneous pinch ignores sub-pixel/jitter span changes but zooms on real spread', () => {
  const harness = createTouchHarness({ windowsTouchViewer: false, androidTouchViewer: true });
  try {
    const first = { clientX: 300, clientY: 300, identifier: 1 };
    const second = { clientX: 380, clientY: 300, identifier: 2 };
    harness.touch('touchstart', [first, second]);
    // Jitter span by 0.4 px (< 0.5 px threshold) and translate: no zoomAt call.
    harness.touch('touchmove', [
      { ...first, clientX: 310, clientY: 310 },
      { ...second, clientX: 390.4, clientY: 310 },
    ]);
    assert.equal(harness.zoomCalls.some((call) => call.type === 'zoomAt'), false);
    // Real spread (> 0.5 px) must still call zoomAt with scale > 1.
    harness.touch('touchmove', [
      { ...first, clientX: 280, clientY: 310 },
      { ...second, clientX: 430, clientY: 310 },
    ]);
    assert.ok(harness.zoomCalls.some((call) => call.type === 'zoomAt' && call.args[0] > 1));
    harness.touch('touchend', []);
  } finally {
    harness.restore();
  }
});

test('Android sequential hold + second finger drag scrolls at arbitrary position and ignores anchor jitter', async () => {
  const harness = createTouchHarness({ windowsTouchViewer: false, androidTouchViewer: true });
  try {
    // Arbitrary start far from any scrollbar: anchor lower-right, drag upper-left.
    const anchor = { clientX: 760, clientY: 340, identifier: 1 };
    const drag = { clientX: 640, clientY: 180, identifier: 2 };
    harness.touch('touchstart', [anchor]);
    // Slight anchor jitter while held, before the second finger lands.
    harness.touch('touchmove', [{ ...anchor, clientX: 764, clientY: 343 }]);
    await wait(210);
    harness.touch('touchstart', [anchor, drag]);
    // Anchor jitter after the second finger lands must not emit wheel.
    for (const dx of [3, -2, 4, -3]) {
      harness.touch('touchmove', [
        { ...anchor, clientX: anchor.clientX + dx, clientY: anchor.clientY - dx },
        drag,
      ]);
    }
    assert.equal(harness.sent.some((e) => e.type === 'wheel'), false);
    // Now drag the second finger up 60 px; anchored sensitivity = 60 * 2 = 120 wheel dy.
    for (let i = 1; i <= 6; i++) {
      harness.touch('touchmove', [
        { ...anchor, clientX: anchor.clientX + 4, clientY: anchor.clientY - 4 },
        { ...drag, clientY: drag.clientY - i * 10 },
      ]);
    }
    const wheel = sumWheel(harness.sent);
    assert.ok(Math.abs(wheel.dy - 120) < 1e-6, `expected 120 wheel dy, got ${wheel.dy}`);
    assert.equal(harness.zoomCalls.length, 0);
    assert.equal(harness.pointers.some((e) => e.action === 'down'), false);
    harness.touch('touchend', []);
  } finally {
    harness.restore();
  }
});

test('Android sequential second finger horizontal drag emits horizontal wheel with consistent direction', async () => {
  const harness = createTouchHarness({ windowsTouchViewer: false, androidTouchViewer: true });
  try {
    const anchor = { clientX: 700, clientY: 220, identifier: 1 };
    const drag = { clientX: 820, clientY: 220, identifier: 2 };
    await startSequentialPair(harness, anchor, drag);
    for (let i = 1; i <= 3; i++) {
      harness.touch('touchmove', [
        anchor,
        { ...drag, clientX: drag.clientX + i * 10 },
      ]);
    }
    const wheel = sumWheel(harness.sent);
    assert.ok(Math.abs(wheel.dx + 60) < 1e-6, `finger right 30px should emit -60 wheel dx, got ${wheel.dx}`);
    assert.ok(Math.abs(wheel.dy) < 1e-6);
    assert.equal(harness.zoomCalls.length, 0);
    harness.touch('touchend', []);
  } finally {
    harness.restore();
  }
});

test('Android sequential outward second-finger drag stays scroll (no pinch misclassification)', async () => {
  const harness = createTouchHarness({ windowsTouchViewer: false, androidTouchViewer: true });
  try {
    const anchor = { clientX: 300, clientY: 300, identifier: 1 };
    const drag = { clientX: 380, clientY: 300, identifier: 2 };
    await startSequentialPair(harness, anchor, drag);
    for (let i = 1; i <= 3; i++) {
      harness.touch('touchmove', [
        anchor,
        { ...drag, clientX: drag.clientX + i * 10 },
      ]);
    }
    const wheel = sumWheel(harness.sent);
    assert.ok(Math.abs(wheel.dx + 60) < 1e-6, `expected -60 wheel dx, got ${wheel.dx}`);
    assert.equal(harness.zoomCalls.length, 0, 'sequential landing must never call local zoom');
    harness.touch('touchend', []);
  } finally {
    harness.restore();
  }
});

test('Android sequential parallel drag is 2x more sensitive than non-Android baseline', async () => {
  assert.equal(ANDROID_WHEEL_SENSITIVITY, 2);
  const baseline = createTouchHarness({ windowsTouchViewer: false, androidTouchViewer: false });
  const android = createTouchHarness({ windowsTouchViewer: false, androidTouchViewer: true });
  try {
    const first = { clientX: 300, clientY: 300, identifier: 1 };
    const second = { clientX: 380, clientY: 300, identifier: 2 };
    baseline.touch('touchstart', [first, second]);
    for (let i = 1; i <= 5; i++) {
      const y = 300 - i * 10;
      baseline.touch('touchmove', [{ ...first, clientY: y }, { ...second, clientY: y }]);
    }
    baseline.touch('touchend', []);
    const baseWheel = sumWheel(baseline.sent);
    assert.ok(Math.abs(baseWheel.dy - 50) < 1e-6, `baseline wheel should be 50, got ${baseWheel.dy}`);

    await startSequentialPair(android, first, second);
    for (let i = 1; i <= 5; i++) {
      const y = 300 - i * 10;
      android.touch('touchmove', [{ ...first, clientY: y }, { ...second, clientY: y }]);
    }
    android.touch('touchend', []);
    const androidWheel = sumWheel(android.sent);
    assert.ok(Math.abs(androidWheel.dy - 100) < 1e-6, `Android wheel should be 100, got ${androidWheel.dy}`);
    assert.ok(Math.abs(androidWheel.dy / baseWheel.dy - 2) < 1e-6);
  } finally {
    baseline.restore();
    android.restore();
  }
});

test('Android sequential anchored drag gives 4x sensitivity and consistent up/down direction', async () => {
  const dragAnchored = async (harness, fingerDy, steps = 6, isAndroid = true) => {
    const anchor = { clientX: 300, clientY: 300, identifier: 1 };
    const drag = { clientX: 380, clientY: 300, identifier: 2 };
    if (isAndroid) await startSequentialPair(harness, anchor, drag);
    else harness.touch('touchstart', [anchor, drag]);
    for (let i = 1; i <= steps; i++) {
      harness.touch('touchmove', [
        anchor,
        { ...drag, clientY: 300 + (fingerDy * i) / steps },
      ]);
    }
    harness.touch('touchend', []);
    return sumWheel(harness.sent);
  };
  const baseline = createTouchHarness({ windowsTouchViewer: false, androidTouchViewer: false });
  const android = createTouchHarness({ windowsTouchViewer: false, androidTouchViewer: true });
  const androidDown = createTouchHarness({ windowsTouchViewer: false, androidTouchViewer: true });
  try {
    const baseUp = await dragAnchored(baseline, -60, 6, false);
    const androidUp = await dragAnchored(android, -60, 6, true);
    assert.ok(Math.abs(baseUp.dy - 30) < 1e-6, `baseline anchored wheel should be 30, got ${baseUp.dy}`);
    assert.ok(Math.abs(androidUp.dy - 120) < 1e-6, `Android anchored wheel should be 120, got ${androidUp.dy}`);
    assert.ok(Math.abs(androidUp.dy / baseUp.dy - 4) < 1e-6, 'anchored drag should be 4x more sensitive');
    assert.ok(androidUp.dy > 0, 'finger drag up should emit positive wheel dy');

    const wheelDown = await dragAnchored(androidDown, 30, 6, true);
    assert.ok(wheelDown.dy < 0, `finger drag down should emit negative wheel dy, got ${wheelDown.dy}`);
    assert.ok(Math.abs(wheelDown.dy + 60) < 1e-6, `expected -60 wheel dy, got ${wheelDown.dy}`);
  } finally {
    baseline.restore();
    android.restore();
    androidDown.restore();
  }
});

test('Android slow small-step sequential drag accumulates to the same wheel distance', async () => {
  const dragSlow = async (steps) => {
    const harness = createTouchHarness({ windowsTouchViewer: false, androidTouchViewer: true });
    try {
      const anchor = { clientX: 300, clientY: 300, identifier: 1 };
      const drag = { clientX: 380, clientY: 300, identifier: 2 };
      await startSequentialPair(harness, anchor, drag);
      for (let i = 1; i <= steps; i++) {
        harness.touch('touchmove', [
          anchor,
          { ...drag, clientY: 300 - (60 * i) / steps },
        ]);
      }
      harness.touch('touchend', []);
      return sumWheel(harness.sent).dy;
    } finally {
      harness.restore();
    }
  };
  const fast = await dragSlow(6); // 10 px steps
  const slow = await dragSlow(20); // 3 px steps, below per-event thresholds
  assert.ok(Math.abs(fast - 120) < 1e-6, `fast anchored drag expected 120, got ${fast}`);
  assert.ok(Math.abs(slow - 120) < 1e-6, `slow anchored drag expected 120, got ${slow}`);
});

test('Android sequential pair release without drag emits no unintended click', async () => {
  const harness = createTouchHarness({ windowsTouchViewer: false, androidTouchViewer: true });
  try {
    const anchor = { clientX: 300, clientY: 300, identifier: 1 };
    const drag = { clientX: 380, clientY: 300, identifier: 2 };
    await startSequentialPair(harness, anchor, drag);
    harness.touch('touchend', []);
    assert.equal(harness.pointers.some((e) => e.action === 'down'), false);
    await wait(220);
    assert.equal(harness.pointers.some((e) => e.action === 'down'), false);
  } finally {
    harness.restore();
  }
});

test('Windows/non-Android two-finger wheel sensitivity remains unchanged', () => {
  const harness = createTouchHarness({ windowsTouchViewer: true, androidTouchViewer: false });
  try {
    const first = { clientX: 300, clientY: 300, identifier: 1 };
    const second = { clientX: 380, clientY: 300, identifier: 2 };
    harness.touch('touchstart', [first, second]);
    for (let i = 1; i <= 5; i++) {
      const y = 300 - i * 10;
      harness.touch('touchmove', [
        { ...first, clientY: y },
        { ...second, clientY: y },
      ]);
    }
    harness.touch('touchend', []);
    const wheel = sumWheel(harness.sent);
    assert.ok(Math.abs(wheel.dy - 50) < 1e-6, `Windows wheel should remain 50, got ${wheel.dy}`);
  } finally {
    harness.restore();
  }
});

test('Android drag while zoomed pans the local view instead of remote-dragging', () => {
  const harness = createTouchHarness({
    windowsTouchViewer: false,
    androidTouchViewer: true,
    zoomOverrides: { scale: 1.5, isZoomed: true },
  });
  try {
    const first = { clientX: 300, clientY: 300, identifier: 1 };
    harness.touch('touchstart', [first]);
    harness.touch('touchmove', [{ ...first, clientX: 350, clientY: 340 }]);
    harness.touch('touchend', []);
    assert.ok(harness.zoomCalls.some((call) => call.type === 'panBy'));
    assert.equal(harness.pointers.some((e) => e.action === 'down'), false);
  } finally {
    harness.restore();
  }
});
