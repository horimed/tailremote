import { clearPendingWheel } from './input-sender.js';
import { installSoftKeyboard } from './input-soft-keyboard.js';

const clamp = (n) => Math.max(0, Math.min(1, n));

export function mouseGain(frameWidth, speedPxPerMs) {
  if (!Number.isFinite(frameWidth) || !Number.isFinite(speedPxPerMs)) return 1;
  const t = clamp((speedPxPerMs - 0.35) / 1.15);
  return 1 + 0.6 * t * t * (3 - 2 * t);
}

const DESKTOP_TOUCH_TAP_SLOP = 9;
const DESKTOP_TOUCH_DOUBLE_TAP_MS = 450;
const DESKTOP_TOUCH_DOUBLE_TAP_RADIUS = 24;
const PINCH_MIN_SPREAD_PX = 24;
const PINCH_DOMINANCE = 1.5;
const SCROLL_PARALLEL_MIN_PX = 4;
const SCROLL_PARALLEL_COSINE = 0.35;
// Android wrapper two-finger / anchored-finger wheel sensitivity.
//
// Touch wheel deltas are sent in CSS pixels; the Windows host converts them at
// WHEEL_DELTA / 100 (= 1.2 units/px), so one wheel notch has historically
// needed ~100 px of centre travel (and ~200 px when one finger stays anchored,
// because the centre only moves half as far as the dragging finger).
// On Android we combine a 2x multiplier with the dominant finger's delta:
// - two fingers dragging together: ~2x faster than before;
// - one anchored + one dragging finger: ~4x faster than before (2x from the
//   dominant finger + 2x sensitivity), matching the requested 2-4x range
//   without overshooting precision scrolling.
export const ANDROID_WHEEL_SENSITIVITY = 2.0;
// Android pair-gesture landing semantics:
// - two fingers landing together (within this window, or in the same event)
//   are a pinch-zoom gesture and never emit wheel events;
// - one finger already held (after this window, or already moved/armed) and a
//   second finger landing later is a sequential scroll: the later finger drives
//   remote wheel scrolling and the held finger is ignored (so anchor jitter
//   neither cancels the hold nor triggers accidental wheel motion).
export const PAIR_PINCH_LANDING_WINDOW_MS = 180;
export function classifyPairLandingMode({
  firstActive = false,
  firstMovedOrArmed = false,
  elapsedMs = 0,
} = {}) {
  if (!firstActive) return 'pinch';
  if (firstMovedOrArmed) return 'scroll';
  return elapsedMs > PAIR_PINCH_LANDING_WINDOW_MS ? 'scroll' : 'pinch';
}

// Android pair motion classifier (used after both fingers are down). Landing
// timing alone is unreliable on real WebViews (fast human sequential presses,
// batched/coalesced touchstart events, main-thread stalls), so the final mode
// is resolved from actual finger movement with hysteresis:
// - anchored drag: one finger moves substantially while the other stays within
//   jitter tolerance (<= max(4px, 35% of the dominant finger)) -> scroll;
// - pinch: distance changes meaningfully while both fingers participate
//   (>=10px spread and the lesser finger moved >=4px) -> pinch zoom;
// - ambiguous parallel drag (both fingers move together, distance unchanged):
//   use the landing-time hint only as a prior (simultaneous -> pinch/no wheel,
//   sequential -> scroll), preserving "both fingers together = zoom" while
//   still honouring held-first-finger scrolling.
export const ANDROID_PAIR_ANCHOR_MIN_PX = 8;
export const ANDROID_PAIR_ANCHOR_RATIO = 0.35;
export const ANDROID_PAIR_ANCHOR_FLOOR_PX = 6;
export const ANDROID_PAIR_ANCHOR_FAST_LOCK_PX = 20;
export const ANDROID_PAIR_PINCH_MIN_SPREAD_PX = 10;
export const ANDROID_PAIR_PINCH_MIN_MINOR_PX = 4;
export const ANDROID_PAIR_PINCH_FAST_SPREAD_PX = 36;
export const ANDROID_PAIR_PARALLEL_FALLBACK_PX = 8;
export function classifyAndroidPairMotion({ fingerMoves = [], spread = 0 } = {}) {
  if (!fingerMoves || fingerMoves.length < 2) return null;
  const sorted = fingerMoves.slice().sort((a, b) => b.dist - a.dist);
  const dominant = sorted[0].dist;
  const minor = sorted[1].dist;
  if (
    dominant >= ANDROID_PAIR_ANCHOR_MIN_PX &&
    minor <= Math.max(ANDROID_PAIR_ANCHOR_FLOOR_PX, dominant * ANDROID_PAIR_ANCHOR_RATIO)
  ) {
    return 'scroll';
  }
  if (spread >= ANDROID_PAIR_PINCH_MIN_SPREAD_PX && minor >= ANDROID_PAIR_PINCH_MIN_MINOR_PX) {
    return 'pinch';
  }
  return null;
}

export function desktopTouchTapTarget(previous, x, y, now, fallback) {
  const chained = Boolean(
    previous &&
    now - previous.at <= DESKTOP_TOUCH_DOUBLE_TAP_MS &&
    Math.hypot(x - previous.x, y - previous.y) <= DESKTOP_TOUCH_DOUBLE_TAP_RADIUS,
  );
  return chained
    ? { at: now, target: previous.target, x: previous.x, y: previous.y }
    : { at: now, target: fallback, x, y };
}

export function classifyPairGesture(startPoints, startCenter, touches, center, distance, startSpan) {
  if (!startPoints || startPoints.length < 2 || touches.length < 2) return null;
  const first = {
    x: touches[0].clientX - startPoints[0].x,
    y: touches[0].clientY - startPoints[0].y,
  };
  const second = {
    x: touches[1].clientX - startPoints[1].x,
    y: touches[1].clientY - startPoints[1].y,
  };
  const firstLength = Math.hypot(first.x, first.y);
  const secondLength = Math.hypot(second.x, second.y);
  const cosine =
    firstLength > 0 && secondLength > 0
      ? (first.x * second.x + first.y * second.y) / (firstLength * secondLength)
      : 0;
  const totalTravel = Math.hypot(center.x - startCenter.x, center.y - startCenter.y);
  const totalSpread = Math.abs(distance - startSpan);
  const parallelScroll =
    totalTravel >= 8 &&
    firstLength >= SCROLL_PARALLEL_MIN_PX &&
    secondLength >= SCROLL_PARALLEL_MIN_PX &&
    cosine >= SCROLL_PARALLEL_COSINE;
  if (parallelScroll) return 'scroll';
  if (totalSpread >= PINCH_MIN_SPREAD_PX && totalSpread >= totalTravel * PINCH_DOMINANCE) return 'pinch';
  if (totalTravel >= 12) return 'scroll';
  return null;
}

export function installTouchInput({
  stage,
  zoom,
  touchViewer,
  windowsTouchViewer = false,
  androidTouchViewer = false,
  touchCursor,
  softKeyboard,
  mode,
  state,
  modifiers,
  pointAt,
  pointer,
  commitTap,
  send,
  transmit,
  emitKey,
  enqueue,
  paste,
  keyTap,
  clearLatched,
  consumeLatched,
  releaseLatchedCodes,
  onBeforePaste,
  onRemoteClipboardAction,
  onHardwareKey,
  onProxyBlur,
  isCapturingPaste,
}) {
  const { latched } = state;
  const mouseDock = document.getElementById('mouseDock');
  const statsHud = document.getElementById('statsHud');
  let dockRect = null;
  let hudRect = null;
  const invalidateDockRect = () => { dockRect = null; };
  const invalidateHudRect = () => { hudRect = null; };
  if (touchViewer && mouseDock) {
    window.addEventListener('resize', invalidateDockRect, { passive: true });
    window.visualViewport?.addEventListener('resize', invalidateDockRect, { passive: true });
    let dockHidden = mouseDock.hidden || mouseDock.classList.contains('dock-hidden');
    new MutationObserver(() => {
      const hidden = mouseDock.hidden || mouseDock.classList.contains('dock-hidden');
      if (hidden !== dockHidden) {
        dockHidden = hidden;
        invalidateDockRect();
      }
    }).observe(mouseDock, { attributes: true, attributeFilter: ['hidden', 'class'] });
    mouseDock.addEventListener('transitionend', invalidateDockRect, { passive: true });
    new ResizeObserver(invalidateDockRect).observe(mouseDock);
  }
  if (statsHud) {
    window.addEventListener('resize', invalidateHudRect, { passive: true });
    window.visualViewport?.addEventListener('resize', invalidateHudRect, { passive: true });
    new MutationObserver(invalidateHudRect).observe(statsHud, {
      attributes: true,
      attributeFilter: ['hidden'],
      childList: true,
      subtree: true,
      characterData: true,
    });
  }

  function updateHudAvoidance(cx, cy) {
    if (!statsHud || statsHud.hidden) return;
    if (!hudRect) hudRect = statsHud.getBoundingClientRect();
    const pad = 12;
    const near =
      cx >= hudRect.left - pad &&
      cx <= hudRect.right + pad &&
      cy >= hudRect.top - pad &&
      cy <= hudRect.bottom + pad;
    statsHud.classList.toggle('cursor-near', near);
  }

  let clickPulseTimer = null;
  let hardwarePointer = false;
  function onHardwarePointer(event) {
    if (event.pointerType === 'mouse' && !hardwarePointer) {
      hardwarePointer = true;
      renderCursor();
    }
  }
  if (touchCursor && !touchViewer) touchCursor.hidden = true;
  if (touchViewer) {
    window.addEventListener('pointermove', onHardwarePointer, { passive: true });
    window.addEventListener('pointerdown', onHardwarePointer, { passive: true });
  }
  function renderCursor() {
    if (!touchViewer || !touchCursor) return;
    const { frame, viewport } = zoom;
    const visible = Boolean(!hardwarePointer && frame && viewport);
    touchCursor.hidden = !visible;
    stage.classList.toggle('touch-cursor-visible', visible);
    if (!visible) {
      if (mouseDock?.classList.contains('cursor-under')) mouseDock.classList.remove('cursor-under');
      if (statsHud?.classList.contains('cursor-near')) statsHud.classList.remove('cursor-near');
      return;
    }
    const x = frame.left - viewport.left + state.pos.x * frame.width;
    const y = frame.top - viewport.top + state.pos.y * frame.height;
    const z = zoom.scale || 1;
    const cursorScale = 0.42 + 0.58 * Math.min(1, Math.max(0, (z - 1) / 2));
    touchCursor.style.transform =
      'translate3d(' + x.toFixed(1) + 'px,' + y.toFixed(1) + 'px,0) scale(' + cursorScale.toFixed(3) + ')';
    if (mouseDock && !mouseDock.hidden && !mouseDock.classList.contains('dock-hidden')) {
      if (!dockRect) dockRect = mouseDock.getBoundingClientRect();
      const r = dockRect;
      const cx = viewport.left + x;
      const cy = viewport.top + y;
      let under = cx >= r.left && cx <= r.right && cy >= r.top && cy <= r.bottom;
      if (under) {
        // Clip hit area to the 76px top corner radius.
        const rx = Math.min(76, r.width / 2);
        const ry = Math.min(76, r.height);
        if (cy < r.top + ry) {
          const leftCx = r.left + rx;
          const rightCx = r.right - rx;
          const archCy = r.top + ry;
          if (cx < leftCx) {
            const dx = (cx - leftCx) / rx;
            const dy = (cy - archCy) / ry;
            under = dx * dx + dy * dy <= 1;
          } else if (cx > rightCx) {
            const dx = (cx - rightCx) / rx;
            const dy = (cy - archCy) / ry;
            under = dx * dx + dy * dy <= 1;
          }
        }
      }
      mouseDock.classList.toggle('cursor-under', under);
    } else {
      mouseDock?.classList.remove('cursor-under');
    }
    updateHudAvoidance(viewport.left + x, viewport.top + y);
    if (state.buttons !== 0 || gesture?.holdReady || gesture?.holdArmed) {
      touchCursor.classList.add('pressed');
    } else if (!clickPulseTimer) {
      touchCursor.classList.remove('pressed');
    }
  }

  function pulseCursorClick() {
    if (!touchCursor || touchCursor.hidden) return;
    clearTimeout(clickPulseTimer);
    touchCursor.classList.add('pressed');
    clickPulseTimer = setTimeout(() => {
      clickPulseTimer = null;
      if (!state.buttons && !gesture?.holdReady && !gesture?.holdArmed) touchCursor.classList.remove('pressed');
    }, 45);
  }
  if (touchViewer && 'onChange' in zoom) zoom.onChange = renderCursor;

  let gesture;
  let holdTimer;
  function clampCursorToViewport() {
    const { frame, viewport } = zoom;
    if (!frame || !viewport) return;
    const left = Math.max(0, (viewport.left - frame.left) / frame.width);
    const right = Math.min(1, (viewport.right - frame.left) / frame.width);
    const top = Math.max(0, (viewport.top - frame.top) / frame.height);
    const bottom = Math.min(1, (viewport.bottom - frame.top) / frame.height);
    state.pos = {
      x: Math.max(left, Math.min(right, state.pos.x)),
      y: Math.max(top, Math.min(bottom, state.pos.y)),
    };
    renderCursor();
  }

  let mouseLastTs = 0;
  let mouseVelEma = 0;

  function moveMouse(dx, dy) {
    const { frame, viewport } = zoom;
    if (!frame || !viewport) return;
    const now = performance.now();
    const dist = Math.hypot(dx, dy);
    let g = 1;
    if (dist > 0) {
      const gapMs = mouseLastTs ? now - mouseLastTs : 0;
      mouseLastTs = now;
      if (gapMs > 80) {
        mouseVelEma = 0;
      } else if (gapMs > 0) {
        const dtMs = Math.max(4, Math.min(80, gapMs));
        const instSpeed = dist / dtMs;
        mouseVelEma = mouseVelEma > 0 ? mouseVelEma * 0.55 + instSpeed * 0.45 : instSpeed;
      }
      g = mouseGain(frame.width, mouseVelEma);
    } else {
      mouseLastTs = now;
      mouseVelEma = 0;
    }
    state.pos = {
      x: clamp(state.pos.x + (dx * g) / frame.width),
      y: clamp(state.pos.y + (dy * g) / frame.height),
    };
    if (zoom.isZoomed && (dx || dy)) {
      const sx = frame.left + frame.width * state.pos.x;
      const sy = frame.top + frame.height * state.pos.y;
      const margin = Math.min(32, viewport.width * 0.12, viewport.height * 0.12);
      let bottom = viewport.bottom - margin;
      if (mouseDock && !mouseDock.hidden && !mouseDock.classList.contains('dock-hidden')) {
        if (!dockRect) dockRect = mouseDock.getBoundingClientRect();
        if (dockRect.height > 0) bottom = Math.max(viewport.top + margin, Math.min(bottom, dockRect.top - 28));
      }
      let panX = 0,
        panY = 0;
      if (sx < viewport.left + margin) panX = viewport.left + margin - sx;
      else if (sx > viewport.right - margin) panX = viewport.right - margin - sx;
      if (sy < viewport.top + margin) panY = viewport.top + margin - sy;
      else if (sy > bottom) panY = bottom - sy;
      if (panX || panY) zoom.panBy(panX, panY);
    }
    renderCursor();
  }

  function center(touches) {
    let x = 0,
      y = 0;
    for (const t of touches) {
      x += t.clientX;
      y += t.clientY;
    }
    return { x: x / touches.length, y: y / touches.length };
  }

  // Cumulative offset of the later-landing (dragging) finger from the point
  // where the sequential pair gesture began. The earlier anchor finger is not
  // sampled, so slight anchor jitter cannot cancel the hold or emit wheel.
  function scrollDragOffset(g, touches) {
    const start = g.pairScrollStart;
    if (!start) return { dx: 0, dy: 0 };
    let drag = null;
    if (start.id !== undefined) {
      drag = Array.from(touches).find((t) => t.identifier === start.id) || null;
    }
    if (!drag) drag = touches[start.index] || null;
    if (!drag) return { dx: 0, dy: 0 };
    return { dx: drag.clientX - start.x, dy: drag.clientY - start.y };
  }

  function pairFingerMoves(g, touches) {
    const starts = g.pairStartPoints || [];
    const moves = [];
    for (let i = 0; i < touches.length && i < 2; i++) {
      const t = touches[i];
      const start =
        (t.identifier !== undefined && starts.find((p) => p.id === t.identifier)) ||
        starts[i];
      if (!start) continue;
      const dx = t.clientX - start.x;
      const dy = t.clientY - start.y;
      moves.push({
        index: i,
        id: t.identifier,
        start,
        dx,
        dy,
        dist: Math.hypot(dx, dy),
      });
    }
    return moves;
  }

  function dominantFingerMove(moves) {
    let best = null;
    for (const move of moves) {
      if (!best || move.dist >= best.dist) best = move;
    }
    return best;
  }

  function lockAndroidPairScroll(g, dominant) {
    const dragStart =
      g.pairLaterStart ||
      (dominant
        ? { id: dominant.id, index: dominant.index, x: dominant.start.x, y: dominant.start.y }
        : null);
    if (!dragStart) return;
    g.kind = 'scroll';
    g.pairPinchLocked = false;
    g.pairScrollStart = dragStart;
    g.pairOffsetDx = 0;
    g.pairOffsetDy = 0;
    g.pairEmittedDx = 0;
    g.pairEmittedDy = 0;
    // Avoid stale velocity from the landing wait skewing fling inertia.
    g.velTs = performance.now();
    g.lastSpeed = 0;
    g.vx = 0;
    g.vy = 0;
  }

  function resolveAndroidPairMotion(g, touches, distance) {
    const moves = pairFingerMoves(g, touches);
    if (moves.length < 2) return;
    const spread = Math.abs(distance - g.startSpan);
    const motion = classifyAndroidPairMotion({ fingerMoves: moves, spread });
    const dominant = dominantFingerMove(moves);
    if (motion === 'scroll') {
      g.pairScrollSamples = (g.pairScrollSamples || 0) + 1;
      g.pairPinchSamples = 0;
      if (g.pairScrollSamples >= 2 || (dominant && dominant.dist >= ANDROID_PAIR_ANCHOR_FAST_LOCK_PX)) {
        lockAndroidPairScroll(g, dominant);
      }
      return;
    }
    if (motion === 'pinch') {
      g.pairPinchSamples = (g.pairPinchSamples || 0) + 1;
      g.pairScrollSamples = 0;
      if (g.pairPinchSamples >= 2 || spread >= ANDROID_PAIR_PINCH_FAST_SPREAD_PX) {
        g.pairPinchLocked = true;
      }
      return;
    }
    g.pairScrollSamples = 0;
    g.pairPinchSamples = 0;
    // Ambiguous parallel drag: honour the landing-time hint. A sequential
    // landing (already-held first finger) becomes scroll; a simultaneous
    // landing stays provisional pinch (no wheel, and no zoomAt unless the
    // distance later changes clearly).
    if (
      g.pairLandingHint === 'scroll' &&
      dominant &&
      dominant.dist >= ANDROID_PAIR_PARALLEL_FALLBACK_PX
    ) {
      lockAndroidPairScroll(g, dominant);
    }
  }

  function span(touches) {
    return Math.hypot(
      touches[1].clientX - touches[0].clientX,
      touches[1].clientY - touches[0].clientY,
    );
  }

  const EDGE_MARGIN = 40;
  const EDGE_MIN_SPEED = 140;
  const EDGE_MAX_SPEED = 360;
  let edgePanRaf = 0;
  let edgePanLastTs = 0;

  const INERTIA_FRICTION = 7.5;
  const SCROLL_INERTIA_FRICTION = 5.5;
  const INERTIA_MIN_SPEED = 140;
  const INERTIA_MAX_SPEED = 2800;
  const INERTIA_STOP_SPEED = 18;
  const INERTIA_CATCH_SPEED = 180;
  const INERTIA_MAX_IDLE_MS = 65;
  const INERTIA_BOUNCE_MIN = 220;
  const INERTIA_BOUNCE_CAP = 520;
  const PAIR_TAP_RADIUS = 12;
  const THUMB_ZOOM_WINDOW_MS = 180;
  const THUMB_ZOOM_RADIUS = 32;
  // 手指轻点时的抖动容差，避免微小位移被当作拖动而吞掉点击。
  const TAP_SLOP_PX = 16;
  const THUMB_ZOOM_ARM_SLOP_PX = 16;
  // 长按生效后，手指移动超过该距离才进入拖拽，否则松开视为右键。
  const HOLD_DRAG_SLOP_PX = 8;
  // 触控双击识别窗口与半径（约一个拇指宽度）：第二次点击吸附到第一次坐标，避免手指抖动超出远端系统的双击坐标容差。
  const DOUBLE_TAP_WINDOW_MS = 420;
  const DOUBLE_TAP_RADIUS = 96;
  let lastDesktopTouchTap = null;
  let inertiaRaf = 0;
  let inertiaKind = '';
  let inertiaLastTs = 0;
  let inertiaVx = 0;
  let inertiaVy = 0;
  let inertiaScrollX = 0.5;
  let inertiaScrollY = 0.5;
  let pendingTap = null;
  let pendingTapTimer = null;
  let lastTap = null;
  // 惯性滑动中用来刹停的点击本身不发送单击；若紧跟着又来一下相近点击，则补发成一次双击。
  let suppressedTap = null;

  function clearPendingTap() {
    if (pendingTapTimer) {
      clearTimeout(pendingTapTimer);
      pendingTapTimer = null;
    }
    pendingTap = null;
  }

  function isDoubleTap(tap, now) {
    return Boolean(
      tap &&
      tap.target &&
      lastTap &&
      lastTap.mods === tap.mods &&
      now - lastTap.at <= DOUBLE_TAP_WINDOW_MS &&
      Math.hypot(tap.x - lastTap.x, tap.y - lastTap.y) <= DOUBLE_TAP_RADIUS,
    );
  }

  function matchesSuppressedTap(tap, now) {
    return Boolean(
      tap &&
      tap.target &&
      suppressedTap &&
      suppressedTap.mods === tap.mods &&
      now - suppressedTap.at <= DOUBLE_TAP_WINDOW_MS &&
      Math.hypot(tap.x - suppressedTap.x, tap.y - suppressedTap.y) <= DOUBLE_TAP_RADIUS,
    );
  }

  function emitTapClick(tap, target, direct = false) {
    state.pos = target;
    pulseCursorClick();
    pointer('move', 0, tap.mods, 0, direct, false);
    pointer('down', 0, tap.mods, 0, direct, false);
    pointer('up', 0, tap.mods, 0, direct, false);
  }

  function emitPendingTap(tap, direct = false) {
    if (!tap || !tap.target) return;
    const now = performance.now();
    const target = isDoubleTap(tap, now) ? lastTap.target : tap.target;
    lastTap = { target, x: tap.x, y: tap.y, mods: tap.mods, at: now };
    suppressedTap = null;
    emitTapClick(tap, target, direct);
  }

  function emitSuppressedDoubleTap(first, second, direct = false) {
    const now = performance.now();
    const target = first.target;
    lastTap = { target, x: second.x, y: second.y, mods: second.mods, at: now };
    suppressedTap = null;
    emitTapClick(first, target, direct);
    emitTapClick(second, target, direct);
  }

  function emitDesktopTouchTap(gesture) {
    if (!gesture.target) return;
    const now = performance.now();
    lastDesktopTouchTap = desktopTouchTapTarget(
      lastDesktopTouchTap,
      gesture.start.x,
      gesture.start.y,
      now,
      gesture.target,
    );
    const target = lastDesktopTouchTap.target;
    state.pos = target;
    const mods = modifiers();
    pulseCursorClick();
    pointer('move', 0, mods);
    pointer('down', 0, mods);
    pointer('up', 0, mods);
  }

  function beginRemoteMagnify(g, distance) {
    g.remoteMagnify = true;
    g.magnifySpan = distance;
    send({
      type: 'magnify',
      phase: 'begin',
      x: state.pos.x,
      y: state.pos.y,
      amount: 0,
    });
  }

  function changeRemoteMagnify(g, distance) {
    if (!g.remoteMagnify) return;
    const previous = g.magnifySpan > 0 ? g.magnifySpan : distance;
    const amount = previous > 0 ? distance / previous - 1 : 0;
    g.magnifySpan = distance;
    if (!amount || !Number.isFinite(amount)) return;
    send({
      type: 'magnify',
      phase: 'change',
      x: state.pos.x,
      y: state.pos.y,
      amount,
    });
  }

  function endRemoteMagnify(g) {
    if (!g?.remoteMagnify) return;
    g.remoteMagnify = false;
    g.magnifySpan = 0;
    send({
      type: 'magnify',
      phase: 'end',
      x: state.pos.x,
      y: state.pos.y,
      amount: 0,
    });
  }

  function flushPendingTap() {
    const tap = pendingTap;
    clearPendingTap();
    if (!tap || !tap.target) return;
    commitTap(tap, emitPendingTap);
  }

  function trackVelocity(g, dx, dy) {
    const now = performance.now();
    const dt = (now - g.velTs) / 1000;
    if (dt > 0.001) {
      const ivx = dx / dt;
      const ivy = dy / dt;
      g.lastSpeed = Math.hypot(ivx, ivy);
      if (dt > 0.08) {
        g.vx = ivx;
        g.vy = ivy;
      } else {
        const alpha = Math.min(1, dt / 0.03);
        g.vx = g.vx * (1 - alpha) + ivx * alpha;
        g.vy = g.vy * (1 - alpha) + ivy * alpha;
      }
      g.velTs = now;
    }
  }

  function stopPanInertia() {
    if (inertiaRaf) {
      cancelAnimationFrame(inertiaRaf);
      inertiaRaf = 0;
    }
    if (inertiaKind === 'scroll') clearPendingWheel();
    inertiaKind = '';
    inertiaLastTs = 0;
    inertiaVx = 0;
    inertiaVy = 0;
  }

  function stepPanInertia(ts) {
    inertiaRaf = 0;
    const beforeFrame = zoom.frame;
    if (!beforeFrame || (inertiaKind === 'pan' && !zoom.isZoomed && zoom.keyboardInset <= 0)) {
      stopPanInertia();
      return;
    }
    const dt = inertiaLastTs ? Math.max(0, (ts - inertiaLastTs) / 1000) : 1 / 60;
    inertiaLastTs = ts;
    if (dt > 0) {
      const friction = inertiaKind === 'scroll' ? SCROLL_INERTIA_FRICTION : INERTIA_FRICTION;
      const decay = Math.exp(-friction * dt);
      const scale = (1 - decay) / friction;
      const stepX = inertiaVx * scale;
      const stepY = inertiaVy * scale;
      if (inertiaKind === 'scroll') {
        if (Math.hypot(stepX, stepY) >= 0.05) {
          send({ type: 'wheel', x: inertiaScrollX, y: inertiaScrollY, dx: -stepX, dy: -stepY, modifiers: modifiers() });
        }
      } else {
        const prevLeft = beforeFrame.left;
        const prevTop = beforeFrame.top;
        zoom.panBy(stepX, stepY);
        const afterFrame = zoom.frame;
        if (!afterFrame) {
          stopPanInertia();
          return;
        }
        if (Math.abs(stepX) > 0.05 && Math.abs(afterFrame.left - prevLeft) < 0.01) {
          const hitVx = inertiaVx;
          inertiaVx = 0;
          if (Math.abs(hitVx) >= INERTIA_BOUNCE_MIN && Math.abs(inertiaVy) < INERTIA_STOP_SPEED) {
            const impulse = Math.max(-INERTIA_BOUNCE_CAP, Math.min(INERTIA_BOUNCE_CAP, hitVx * 0.28));
            stopPanInertia();
            zoom.settle?.(impulse, 0);
            return;
          }
        }
        if (Math.abs(stepY) > 0.05 && Math.abs(afterFrame.top - prevTop) < 0.01) {
          const hitVy = inertiaVy;
          inertiaVy = 0;
          if (Math.abs(hitVy) >= INERTIA_BOUNCE_MIN && Math.abs(inertiaVx) < INERTIA_STOP_SPEED) {
            const impulse = Math.max(-INERTIA_BOUNCE_CAP, Math.min(INERTIA_BOUNCE_CAP, hitVy * 0.28));
            stopPanInertia();
            zoom.settle?.(0, impulse);
            return;
          }
        }
      }
      inertiaVx *= decay;
      inertiaVy *= decay;
    }
    if (Math.hypot(inertiaVx, inertiaVy) < INERTIA_STOP_SPEED) {
      stopPanInertia();
      return;
    }
    inertiaRaf = requestAnimationFrame(stepPanInertia);
  }

  function startInertia(kind, vx, vy) {
    const speed = Math.hypot(vx, vy);
    if (speed < INERTIA_MIN_SPEED) return;
    if (kind === 'pan' && !zoom.isZoomed && zoom.keyboardInset <= 0) return;
    if (speed > INERTIA_MAX_SPEED) {
      const cap = INERTIA_MAX_SPEED / speed;
      vx *= cap;
      vy *= cap;
    }
    inertiaKind = kind;
    inertiaVx = vx;
    inertiaVy = vy;
    inertiaScrollX = state.pos.x;
    inertiaScrollY = state.pos.y;
    inertiaLastTs = 0;
    if (!inertiaRaf) inertiaRaf = requestAnimationFrame(stepPanInertia);
  }

  function edgeAxisVelocity(coord, low, high) {
    const distLow = coord - low;
    if (distLow < EDGE_MARGIN) {
      return EDGE_MIN_SPEED + (EDGE_MAX_SPEED - EDGE_MIN_SPEED) * clamp(1 - distLow / EDGE_MARGIN);
    }
    const distHigh = high - coord;
    if (distHigh < EDGE_MARGIN) {
      return -(EDGE_MIN_SPEED + (EDGE_MAX_SPEED - EDGE_MIN_SPEED) * clamp(1 - distHigh / EDGE_MARGIN));
    }
    return 0;
  }

  function stopEdgeAutoPan() {
    if (edgePanRaf) {
      cancelAnimationFrame(edgePanRaf);
      edgePanRaf = 0;
    }
    edgePanLastTs = 0;
  }

  function stepEdgeAutoPan(ts) {
    edgePanRaf = 0;
    if (!gesture || !gesture.direct || !gesture.drag || !zoom.isZoomed) {
      edgePanLastTs = 0;
      return;
    }
    const vp = zoom.viewport;
    const beforeFrame = zoom.frame;
    if (!vp || !beforeFrame) {
      edgePanLastTs = 0;
      return;
    }
    const vx = edgeAxisVelocity(gesture.last.x, vp.left, vp.left + vp.width);
    const vy = edgeAxisVelocity(gesture.last.y, vp.top, vp.top + vp.height);
    if (!vx && !vy) {
      edgePanLastTs = 0;
      return;
    }
    const dt = edgePanLastTs ? Math.min(0.05, Math.max(0, (ts - edgePanLastTs) / 1000)) : 1 / 60;
    edgePanLastTs = ts;
    if (dt > 0) {
      const prevLeft = beforeFrame.left;
      const prevTop = beforeFrame.top;
      zoom.panBy(vx * dt, vy * dt);
      const afterFrame = zoom.frame;
      if (
        afterFrame &&
        afterFrame.width > 0 &&
        afterFrame.height > 0 &&
        (Math.abs(afterFrame.left - prevLeft) > 0.01 || Math.abs(afterFrame.top - prevTop) > 0.01)
      ) {
        state.pos.x = clamp((gesture.last.x - afterFrame.left) / afterFrame.width);
        state.pos.y = clamp((gesture.last.y - afterFrame.top) / afterFrame.height);
        pointer('move', 0, modifiers());
      }
    }
    edgePanRaf = requestAnimationFrame(stepEdgeAutoPan);
  }

  function updateEdgeAutoPan() {
    if (!gesture || !gesture.direct || !gesture.drag || !zoom.isZoomed || !zoom.viewport) {
      stopEdgeAutoPan();
      return;
    }
    const vp = zoom.viewport;
    const vx = edgeAxisVelocity(gesture.last.x, vp.left, vp.left + vp.width);
    const vy = edgeAxisVelocity(gesture.last.y, vp.top, vp.top + vp.height);
    if (!vx && !vy) {
      stopEdgeAutoPan();
      return;
    }
    if (!edgePanRaf) {
      edgePanLastTs = 0;
      edgePanRaf = requestAnimationFrame(stepEdgeAutoPan);
    }
  }

  function pressGestureButton(button, mods) {
    if (gesture.direct) {
      state.pos = gesture.target;
      pointer('move', 0, mods);
    }
    pointer('down', button, mods);
  }

  function clickGesture(button) {
    if (gesture.direct && !gesture.target) return;
    const mods = modifiers();
    pulseCursorClick();
    pressGestureButton(button, mods);
    pointer('up', button, mods);
  }

  function endDrag() {
    stopEdgeAutoPan();
    if (gesture?.drag) pointer('up', 0, modifiers());
    else if (gesture?.desktopPressed) {
      gesture.desktopPressed = false;
      pointer('up', 0, modifiers());
      lastDesktopTouchTap = null;
    }
    if (gesture) gesture.desktopPending = false;
    clearTimeout(holdTimer);
  }

  stage.addEventListener(
    'touchstart',
    (event) => {
      if (!touchViewer || !zoom.frame) return;
      if (hardwarePointer) {
        hardwarePointer = false;
        renderCursor();
      }
      if (event.cancelable) event.preventDefault();
      const caughtInertia = Boolean(inertiaRaf && Math.hypot(inertiaVx, inertiaVy) >= INERTIA_CATCH_SPEED);
      stopPanInertia();
      zoom.stopSettle?.();
      const previous = gesture;
      endRemoteMagnify(previous);
      endDrag();
      const touches = event.targetTouches;
      const count = touches.length;
      if (!count) return;
      const p = center(touches);
      const direct = mode() === 'direct' && !state.buttons;
      if (count !== 1 || !direct) suppressedTap = null;
      if (windowsTouchViewer && (count !== 1 || !direct)) lastDesktopTouchTap = null;
      const now = performance.now();
      const zoomArm = Boolean(
        !windowsTouchViewer &&
        direct &&
        count === 1 &&
        !caughtInertia &&
        pendingTap &&
        Math.hypot(p.x - pendingTap.x, p.y - pendingTap.y) <= THUMB_ZOOM_RADIUS,
      );
      if (zoomArm) {
        clearTimeout(pendingTapTimer);
        pendingTapTimer = null;
      } else if (pendingTap) {
        flushPendingTap();
      }
      if (document.activeElement !== softKeyboard) stage.focus({ preventScroll: true });
      gesture = {
        count,
        last: p,
        start: p,
        direct,
        moved: false,
        startedAt: previous?.startedAt ?? now,
        swiped: false,
        drag: false,
        holdArmed: false,
        desktopPending: false,
        desktopPressed: false,
        desktopTapState: null,
        remoteMagnify: false,
        magnifySpan: 0,
        pairStartPoints: null,
        holdReady: false,
        caughtInertia,
        zoomArm,
        zoomAnchor: null,
        zoomStartScale: 1,
        zoomStartY: p.y,
        vx: 0,
        vy: 0,
        lastSpeed: 0,
        velTs: now,
        pairOffsetDx: 0,
        pairOffsetDy: 0,
        pairEmittedDx: 0,
        pairEmittedDy: 0,
        touchId: count === 1 ? touches[0].identifier : undefined,
        pairScrollStart: null,
        pairMode: null,
        pairLandingHint: null,
        pairLaterStart: null,
        pairPinchLocked: false,
        pairScrollSamples: 0,
        pairPinchSamples: 0,
      };
      if (count >= 3) {
        gesture.kind = 'pan';
      } else if (count === 2) {
        gesture.kind = 'pair';
        gesture.startSpan = span(touches);
        gesture.pairStartPoints = [
          { id: touches[0].identifier, x: touches[0].clientX, y: touches[0].clientY },
          { id: touches[1].identifier, x: touches[1].clientX, y: touches[1].clientY },
        ];
        gesture.moved = Boolean(previous && (
          previous.count > 1 || previous.holdReady || previous.drag || previous.swiped ||
          (previous.moved && now - previous.startedAt >= 200)
        ));
        if (previous?.holdReady) renderCursor();
        gesture.target = direct ? pointAt(p.x, p.y) : state.pos;
        if (gesture.target) {
          state.pos = gesture.target;
          renderCursor();
        }
        if (androidTouchViewer) {
          const firstActive = Boolean(previous && previous.count === 1);
          const firstMovedOrArmed = Boolean(firstActive && (
            previous.moved || previous.drag || previous.holdArmed || previous.holdReady ||
            previous.swiped || previous.zoomArm
          ));
          const elapsedMs = firstActive ? now - previous.startedAt : 0;
          const landingMode = classifyPairLandingMode({
            firstActive,
            firstMovedOrArmed,
            elapsedMs,
          });
          gesture.pairLandingHint = landingMode;
          gesture.pairMode = landingMode;
          gesture.pairPinchLocked = false;
          gesture.pairScrollSamples = 0;
          gesture.pairPinchSamples = 0;
          if (firstActive) {
            let laterIdx = touches.length > 1 ? 1 : 0;
            if (previous && previous.touchId !== undefined) {
              const idx = Array.from(touches).findIndex(
                (t) => t.identifier !== undefined && t.identifier !== previous.touchId,
              );
              if (idx >= 0) laterIdx = idx;
            }
            const laterTouch = touches[laterIdx];
            if (laterTouch) {
              gesture.pairLaterStart = {
                id: laterTouch.identifier,
                index: laterIdx,
                x: laterTouch.clientX,
                y: laterTouch.clientY,
              };
            }
          }
          // Start undecided/provisional pinch and resolve to scroll or pinch
          // from real finger motion (see resolveAndroidPairMotion). This keeps
          // quick/batched sequential hold+drag gestures from being stuck as
          // pinch merely because their landing interval was under 180 ms.
          gesture.kind = 'pinch';
          gesture.pinchStartScale = zoom.scale;
          gesture.pinchStartSpan = gesture.startSpan;
        }
      } else if (direct) {
        const target = pointAt(p.x, p.y);
        gesture.target = target;
        if (target) {
          const desktopMouseTouch =
            windowsTouchViewer &&
            !caughtInertia &&
            !zoom.isZoomed &&
            zoom.keyboardInset <= 0;
          if (desktopMouseTouch) {
            gesture.desktopPending = true;
            gesture.desktopTapState = desktopTouchTapTarget(
              lastDesktopTouchTap,
              p.x,
              p.y,
              now,
              target,
            );
            state.pos = gesture.desktopTapState.target;
          } else {
            state.pos = target;
          }
          renderCursor();
          if (!zoom.isZoomed && zoom.keyboardInset <= 0) pointer('move', 0, modifiers());
          if (!desktopMouseTouch) {
            holdTimer = setTimeout(() => {
              if (!gesture || !gesture.direct || gesture.moved || state.buttons) return;
              gesture.holdArmed = true;
              gesture.zoomArm = false;
              clearPendingTap();
              suppressedTap = null;
              lastDesktopTouchTap = null;
              touchCursor?.classList.add('pressed');
              try { navigator.vibrate?.(4); } catch {}
            }, 380);
          }
        }
      } else {
        if (direct) {
          gesture.target = pointAt(p.x, p.y);
          if (!gesture.target) return;
          state.pos = gesture.target;
        } else {
          moveMouse(0, 0);
          pointer('move', 0, modifiers());
          if (state.buttons) return;
        }
        holdTimer = setTimeout(() => {
          if (gesture.moved || state.buttons) return;
          gesture.holdReady = true;
          gesture.zoomArm = false;
          clearPendingTap();
          renderCursor();
          try { navigator.vibrate?.(4); } catch {}
        }, direct ? 380 : 480);
      }
    },
    { passive: false },
  );

  stage.addEventListener(
    'touchmove',
    (event) => {
      if (!gesture || !zoom.frame) return;
      if (event.cancelable) event.preventDefault();
      const g = gesture;
      const touches = event.targetTouches;
      if (touches.length !== g.count) {
        if (g.remoteMagnify && touches.length < 2) endRemoteMagnify(g);
        stopEdgeAutoPan();
        return;
      }
      const p = center(touches);
      const dx = p.x - g.last.x,
        dy = p.y - g.last.y;
      const travel = Math.hypot(dx, dy);
      const totalDx = p.x - g.start.x;
      const totalDy = p.y - g.start.y;
      const totalTravel = Math.hypot(totalDx, totalDy);
      if (g.count === 2) {
        const distance = span(touches);
        if (androidTouchViewer && g.kind === 'pinch' && !g.pairPinchLocked) {
          resolveAndroidPairMotion(g, touches, distance);
        }
        if (androidTouchViewer && g.kind !== 'pinch') {
          const offset = scrollDragOffset(g, touches);
          g.pairOffsetDx = offset.dx;
          g.pairOffsetDy = offset.dy;
        }
        if (g.kind === 'pair') {
          const intent = classifyPairGesture(
            g.pairStartPoints,
            g.start,
            touches,
            p,
            distance,
            g.startSpan,
          );
          if (!intent) return;
          g.kind = intent;
          if (intent === 'pinch') {
            g.pairOffsetDx = 0;
            g.pairOffsetDy = 0;
            g.pairEmittedDx = 0;
            g.pairEmittedDy = 0;
            if (windowsTouchViewer) {
              beginRemoteMagnify(g, distance);
            } else {
              g.pinchStartScale = zoom.scale;
              g.pinchStartSpan = distance;
            }
          }
        }
        if (g.kind === 'pinch') {
          if (g.remoteMagnify) {
            changeRemoteMagnify(g, distance);
          } else {
            // Provisional Android pinch decisions stay quiet until motion
            // evidence commits them; parallel two-finger movement with an
            // unchanged span must not call zoomAt (which can apply elastic
            // panning in zoom.js).
            const pinchActive = !androidTouchViewer || g.pairPinchLocked;
            if (pinchActive && g.pinchStartSpan > 0 && Math.abs(distance - g.pinchStartSpan) > 0.5) {
              zoom.zoomAt((g.pinchStartScale * distance) / g.pinchStartSpan, g.last, p, true);
            }
            if (!g.direct) {
              clampCursorToViewport();
            }
          }
        } else if (androidTouchViewer) {
          const wheelDx = ((g.pairOffsetDx || 0) - (g.pairEmittedDx || 0)) * ANDROID_WHEEL_SENSITIVITY;
          const wheelDy = ((g.pairOffsetDy || 0) - (g.pairEmittedDy || 0)) * ANDROID_WHEEL_SENSITIVITY;
          g.pairEmittedDx = g.pairOffsetDx || 0;
          g.pairEmittedDy = g.pairOffsetDy || 0;
          if (wheelDx || wheelDy) {
            send({ type: 'wheel', ...state.pos, dx: -wheelDx, dy: -wheelDy, modifiers: modifiers() });
            trackVelocity(g, wheelDx, wheelDy);
          }
        } else {
          send({ type: 'wheel', ...state.pos, dx: -dx, dy: -dy, modifiers: modifiers() });
          trackVelocity(g, dx, dy);
        }
      } else {
        // Use cumulative travel for single-finger gestures so slow drags still
        // cross the tap/drag threshold instead of being dropped per event.
        if (!g.moved && !g.drag && travel < (g.count === 1 ? 5 : 3)
            && !(g.count === 1 && totalTravel >= TAP_SLOP_PX)) return;
        if (!g.moved) clearTimeout(holdTimer);
        if (g.count === 1 && !g.swiped) g.swiped = totalTravel >= PAIR_TAP_RADIUS;
        if (g.holdReady) {
          g.holdReady = false;
          g.drag = true;
          pressGestureButton(0, modifiers());
        }
        if (g.zoomArm) {
          if (totalTravel < THUMB_ZOOM_ARM_SLOP_PX) return;
          g.zoomArm = false;
          if (Math.abs(totalDy) >= Math.abs(totalDx) * 0.7) {
            clearPendingTap();
            suppressedTap = null;
            const f = zoom.frame;
            g.kind = 'oneHandZoom';
            g.zoomAnchor = g.target
              ? g.start
              : { x: f.left + f.width / 2, y: f.top + f.height / 2 };
            g.zoomStartScale = zoom.scale;
            g.zoomStartY = p.y;
          } else {
            flushPendingTap();
          }
        }
        if (g.kind === 'oneHandZoom') {
          const requested = g.zoomStartScale * Math.exp((p.y - g.zoomStartY) / 150);
          zoom.zoomAt(requested, g.zoomAnchor, g.zoomAnchor, true);
          g.moved = true;
          g.last = p;
          return;
        }
        if (g.holdArmed && !g.drag) {
          if (Math.hypot(p.x - g.start.x, p.y - g.start.y) <= HOLD_DRAG_SLOP_PX) return;
          g.holdArmed = false;
          g.drag = true;
          g.moved = true;
          suppressedTap = null;
          if (g.direct) {
            const next = pointAt(p.x, p.y, true);
            if (next) state.pos = next;
          } else {
            moveMouse(dx, dy);
          }
          pointer('move', 0, modifiers());
          pointer('down', 0, modifiers());
          g.last = p;
          if (g.direct) updateEdgeAutoPan();
          return;
        }
        const tapSlop = windowsTouchViewer && g.direct && g.count === 1
          ? DESKTOP_TOUCH_TAP_SLOP
          : TAP_SLOP_PX;
        if (!g.moved && !g.drag && Math.max(travel, totalTravel) < tapSlop) return;
        if (g.desktopPending) {
          g.desktopPending = false;
          g.desktopPressed = true;
          lastDesktopTouchTap = null;
          state.pos = g.desktopTapState.target;
          pointer('down', 0, modifiers());
        } else {
          lastDesktopTouchTap = null;
        }
        if (!g.desktopPressed) clearTimeout(holdTimer);
        if (androidTouchViewer && g.direct && g.count === 1 && !g.drag && g.target
            && !zoom.isZoomed && zoom.keyboardInset <= 0 && totalTravel >= tapSlop) {
          // Android wrapper: once a single direct finger moves past the tap
          // slop, emit a real remote left-button drag starting at the original
          // touch point (mouse down -> move -> up on release). This lets users
          // grab and drag remote scrollbar thumbs / window edges naturally,
          // while taps, double-taps, long-press right-clicks, two-finger scroll
          // and pinch zoom keep their existing paths.
          g.drag = true;
          g.moved = true;
          suppressedTap = null;
          clearPendingTap();
          state.pos = g.target;
          pointer('move', 0, modifiers());
          pointer('down', 0, modifiers());
          const next = pointAt(p.x, p.y, true);
          if (next) state.pos = next;
          pointer('move', 0, modifiers());
          g.last = p;
          updateEdgeAutoPan();
          return;
        }
        // At 1x a single direct finger tracks the pointer absolutely instead of panning.
        const directTrack = g.direct && g.count === 1 && !g.drag && !zoom.isZoomed && zoom.keyboardInset <= 0;
        if (g.kind === 'pan' || (g.direct && !g.drag && !directTrack)) {
          zoom.panBy(dx, dy, g.direct && g.count === 1);
          if (g.direct && g.count === 1) trackVelocity(g, dx, dy);
        } else {
          if (g.direct) {
            const next = pointAt(p.x, p.y, true);
            if (next) state.pos = next;
          } else {
            moveMouse(dx, dy);
          }
          pointer('move', 0, modifiers());
        }
      }
      g.moved = true;
      suppressedTap = null;
      g.last = p;
      if (g.direct && g.drag) updateEdgeAutoPan();
    },
    { passive: false },
  );

  stage.addEventListener(
    'touchend',
    (event) => {
      if (!gesture) return;
      if (event.cancelable) event.preventDefault();
      stopEdgeAutoPan();
      clearTimeout(holdTimer);
      if (event.targetTouches.length) {
        if (gesture.remoteMagnify && event.targetTouches.length < 2) endRemoteMagnify(gesture);
        if (gesture.desktopPressed) {
          gesture.desktopPressed = false;
          pointer('up', 0, modifiers());
          lastDesktopTouchTap = null;
        }
        return;
      }
      if (gesture.drag) endDrag();
      else if (gesture.desktopPressed) {
        gesture.desktopPressed = false;
        pointer('up', 0, modifiers());
      } else if (gesture.desktopPending) {
        gesture.desktopPending = false;
        if (!gesture.caughtInertia && gesture.target) {
          lastDesktopTouchTap = gesture.desktopTapState;
          state.pos = lastDesktopTouchTap.target;
          pulseCursorClick();
          pointer('move', 0, modifiers());
          pointer('down', 0, modifiers());
          pointer('up', 0, modifiers());
        }
      } else if (gesture.holdArmed) {
        if (gesture.direct && gesture.count === 1) {
          pulseCursorClick();
          pointer('down', 2, modifiers());
          pointer('up', 2, modifiers());
        }
        if (zoom.isOutOfBounds?.()) zoom.settle?.();
      } else if (gesture.kind === 'oneHandZoom') {
        zoom.settle?.();
      } else if (gesture.kind === 'pinch' || gesture.kind === 'pan') {
        if (gesture.remoteMagnify) endRemoteMagnify(gesture);
        else zoom.settle?.();
        if (!gesture.direct) {
          clampCursorToViewport();
          pointer('move', 0, modifiers());
        }
      } else if (gesture.holdReady) {
        gesture.holdReady = false;
        clickGesture(2);
        if (zoom.isOutOfBounds?.()) zoom.settle?.();
      } else if (!gesture.moved && gesture.caughtInertia) {
        if (gesture.direct && gesture.count === 1 && gesture.target) {
          suppressedTap = {
            target: gesture.target,
            mods: modifiers(),
            x: gesture.start.x,
            y: gesture.start.y,
            at: performance.now(),
          };
        }
        if (zoom.isOutOfBounds?.()) zoom.settle?.();
      } else if (!gesture.moved) {
        if (gesture.direct && gesture.count === 1) {
          if (windowsTouchViewer) {
            emitDesktopTouchTap(gesture);
          } else if (gesture.zoomArm) {
            flushPendingTap();
            if (gesture.target) {
              emitPendingTap({
                target: gesture.target,
                mods: modifiers(),
                x: gesture.start.x,
                y: gesture.start.y,
              });
            }
          } else {
            softKb.resetSoftKeyboardBuffer();
            const tap = {
              target: gesture.target,
              mods: modifiers(),
              x: gesture.start.x,
              y: gesture.start.y,
            };
            const now = performance.now();
            if (matchesSuppressedTap(tap, now)) {
              const first = suppressedTap;
              suppressedTap = null;
              commitTap(tap, () => emitSuppressedDoubleTap(first, tap));
            } else {
              suppressedTap = null;
              // 第二击直接提交，省的再等一个拇指缩放判定窗口，同时压低远端看到的两次点击间隔。
              if (isDoubleTap(tap, now)) {
                commitTap(tap, emitPendingTap);
              } else {
                pendingTap = tap;
                pendingTapTimer = setTimeout(flushPendingTap, THUMB_ZOOM_WINDOW_MS);
              }
            }
          }
        } else if (gesture.kind === 'pair') {
          if (performance.now() - gesture.startedAt < 600) clickGesture(2);
        } else if (gesture.kind === 'scroll') {
          // Sequential Android hold + second-finger landing without a drag:
          // do not turn the release into an unintended click.
        } else {
          clickGesture(0);
        }
        if (zoom.isOutOfBounds?.()) zoom.settle?.();
      } else if (gesture.kind === 'scroll' && gesture.moved) {
        if (
          gesture.lastSpeed >= INERTIA_MIN_SPEED &&
          performance.now() - gesture.velTs <= INERTIA_MAX_IDLE_MS
        ) {
          startInertia('scroll', gesture.vx, gesture.vy);
        }
      } else if (gesture.direct && !gesture.drag && gesture.count === 1 && gesture.moved) {
        if (zoom.isOutOfBounds?.()) {
          zoom.settle?.();
        } else if (
          gesture.lastSpeed >= INERTIA_MIN_SPEED &&
          performance.now() - gesture.velTs <= INERTIA_MAX_IDLE_MS
        ) {
          startInertia('pan', gesture.vx, gesture.vy);
        }
      } else {
        if (zoom.isOutOfBounds?.()) zoom.settle?.();
      }
      gesture = null;
    },
    { passive: false },
  );

  stage.addEventListener('touchcancel', () => {
    clearPendingTap();
    endRemoteMagnify(gesture);
    suppressedTap = null;
    if (!state.buttons) touchCursor?.classList.remove('pressed');
    lastDesktopTouchTap = null;
    stopPanInertia();
    zoom.settle?.();
    endDrag();
    gesture = null;
    renderCursor();
  });

  const softKb = installSoftKeyboard({
    stage,
    touchViewer,
    softKeyboard,
    latched,
    modifiers,
    send,
    transmit,
    emitKey,
    enqueue,
    paste,
    keyTap,
    clearLatched,
    consumeLatched,
    releaseLatchedCodes,
    onBeforePaste,
    onRemoteClipboardAction,
    onHardwareKey,
    onProxyBlur,
    isCapturingPaste,
  });

  return {
    renderCursor,
    updateHudAvoidance,
    clearHudAvoidance: () => statsHud?.classList.remove('cursor-near'),
    moveMouse,
    flushPendingTap,
    cancelGesture() {
      clearPendingTap();
      endRemoteMagnify(gesture);
      suppressedTap = null;
      lastDesktopTouchTap = null;
      if (!state.buttons) touchCursor?.classList.remove('pressed');
      mouseLastTs = 0;
      mouseVelEma = 0;
      stopPanInertia();
      zoom.stopSettle?.();
      stopEdgeAutoPan();
      clearTimeout(holdTimer);
      gesture = null;
      renderCursor();
    },
    isTouchGestureActive: () => Boolean(gesture),
    ...softKb,
  };
}
