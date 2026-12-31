import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyPairGesture,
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

function createTouchHarness() {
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
  const state = { pos: { x: 0.5, y: 0.5 }, buttons: 0 };
  const buttonBits = [1, 4, 2, 8, 16];
  const pointer = (action, button = 0, mods = 0) => {
    pointers.push({ action, button });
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
    zoomAt() {},
    panBy() {},
    isOutOfBounds() {
      return false;
    },
  };
  const noop = () => {};

  installTouchInput({
    stage,
    zoom,
    touchViewer: true,
    windowsTouchViewer: true,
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
