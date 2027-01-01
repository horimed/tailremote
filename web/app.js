import { api, readStorage, writeStorage } from './api.js';
import { setAudioOffer } from './codec.js';
import { resolveOfferMaxSize, sameOfferMaxSize, viewerMatchTarget } from './display-mode.js';
import { installCleanDisplayTabs, installDisplaySwitcher } from './display-switcher.js';
import { initLanguage, onLanguageChange, t } from './i18n.js';
import { createZoom, createDesktopView } from './zoom.js';
import { installInput } from './input.js';
import { installTransfer } from './transfer.js';
import { installMobileUI } from './mobile-ui.js';
import { installPanels } from './panels.js';
import { $, initOverlay } from './overlay.js';
import { initSession } from './session.js';

function measureViewerHz() {
  return new Promise((resolve) => {
    let done = false;
    let rafId = 0;
    const finish = (hz) => {
      if (done) return;
      done = true;
      clearTimeout(fallback);
      if (rafId) cancelAnimationFrame(rafId);
      resolve(hz);
    };
    const fallback = setTimeout(() => finish(60), 400);
    const deltas = [];
    let last = null;
    let skipped = 0;
    const step = (now) => {
      rafId = 0;
      if (done) return;
      if (last !== null) {
        const dt = now - last;
        if (dt > 0) {
          if (skipped < 2) skipped++;
          else deltas.push(dt);
        }
      }
      last = now;
      if (deltas.length < 14) {
        rafId = requestAnimationFrame(step);
        return;
      }
      deltas.sort((a, b) => a - b);
      const median = deltas[Math.floor(deltas.length / 2)];
      const hz = median > 0 ? 1000 / median : 60;
      finish(hz >= 110 ? 120 : hz >= 82 ? 90 : 60);
    };
    rafId = requestAnimationFrame(step);
  });
}

const DEFAULTS = {
  dataSaver: false,
  audio: true,
  touch: 'direct',
  view: 'fit',
  hud: false,
};

startViewer();

function startViewer() {
  initLanguage();
  const codecQuery = new URLSearchParams(location.search).get('codec')?.toLowerCase();
  const debugCodec = codecQuery === 'h264' ? 'H264' : codecQuery === 'h265' ? 'H265' : 'auto';
  document.body.classList.add('view-mode');
  const video = $('screen');
  // The Android wrapper marker is authoritative: it must activate touch mode
  // and Android gesture semantics even if a WebView/device reports unusual
  // pointer/touch capabilities. Other devices stay in touch mode when coarse
  // pointer or touch points are present (e.g., Windows touch PCs).
  const wrapperAndroid = window.__TAILREMOTE_ANDROID_VIEWER__ === true;
  const touchViewer =
    wrapperAndroid ||
    matchMedia('(pointer: coarse)').matches ||
    matchMedia('(any-pointer: coarse)').matches ||
    navigator.maxTouchPoints > 0;
  // Windows touch PCs need mouse-like click timing, while keeping direct
  // absolute finger tracking. Phones/tablets retain the gesture-first path.
  const windowsTouchViewer =
    touchViewer &&
    (window.__TAILREMOTE_WINDOWS_VIEWER__ === true ||
      /Windows/i.test(navigator.userAgentData?.platform || navigator.platform || navigator.userAgent || ''));
  // Android wrapper: a quick single-finger drag must produce a real remote
  // left-button drag (e.g. dragging a scrollbar thumb) while keeping mobile
  // tap / double-tap / long-press right-click / two-finger gestures intact.
  const androidTouchViewer = wrapperAndroid;
  const phoneViewer = touchViewer && Math.min(screen.width, screen.height) < 600;
  document.body.classList.toggle('touch-mode', touchViewer);
  $('viewer').hidden = false;
  $('viewer').classList.remove('booting');
  const stage = $('stage');
  const toolbar = $('toolbar');
  const panel = $('panel');
  let host, display, prefs, input, panels, transfer, displaySwitcher, cleanDisplayTabs, session, overlay;
  const refreshDisplaySwitchers = () => {
    displaySwitcher?.refresh();
    cleanDisplayTabs?.refresh();
  };
  let hideTimer;
  let viewerHz = 60;
  let probeInFlight = false;
  let reprobeQueued = false;
  let selectionGeneration = 0;

  const getHost = () => host;
  const getDisplay = () => display;
  const syncCursorBaked = () => {
    stage.classList.toggle('cursor-baked', !touchViewer && Boolean(display?.cursorBaked));
  };
  const setDisplay = (next) => {
    display = next;
    syncCursorBaked();
    refreshDisplaySwitchers();
  };
  const getPrefs = () => prefs;
  let swapCtrlCmd = readStorage('localStorage', 'tailremote.swapCtrlCmd') === '1';
  const getSwapCtrlCmd = () => swapCtrlCmd;
  const setSwapCtrlCmd = (enabled) => {
    swapCtrlCmd = Boolean(enabled);
    writeStorage('localStorage', 'tailremote.swapCtrlCmd', swapCtrlCmd ? '1' : '0');
    input?.releaseAll?.();
  };
  const getCurrent = () => session?.current;
  const beginSelection = () => ++selectionGeneration;
  const getSelectionGeneration = () => selectionGeneration;
  const isSelectionCurrent = (generation) => generation === selectionGeneration;

  function hostRefreshTier() {
    const rawHost = Number(display?.refreshRate) || 60;
    return rawHost >= 110 ? 120 : rawHost >= 82 ? 90 : 60;
  }
  function streamMode(p = prefs) {
    const dataSaver = Boolean(p?.dataSaver);
    return {
      fps: dataSaver ? 30 : Math.min(hostRefreshTier(), viewerHz),
      ...(host?.supportsQualityMode ? { dataSaver } : { updateBitrate: true, maxBitrateMbps: dataSaver ? 3 : null }),
    };
  }

  let streamQueue = Promise.resolve();

  function enqueueStreamUpdate(cur, run) {
    const next = streamQueue.then(async () => {
      if (getCurrent() !== cur) return;
      await run();
    });
    streamQueue = next.catch(() => {});
    return streamQueue;
  }

  function applyViewerFps() {
    const cur = getCurrent();
    if (!cur?.id || !prefs || cur.switching) return;
    const mode = streamMode(prefs);
    if (cur.fps === mode.fps || cur.pendingFps === mode.fps) return;
    const targetFps = mode.fps;
    cur.pendingFps = targetFps;
    enqueueStreamUpdate(cur, async () => {
      let sentFps = targetFps;
      try {
        if (!cur.id || !prefs || cur.switching) return;
        const latest = streamMode(prefs);
        if (cur.fps === latest.fps) return;
        sentFps = latest.fps;
        cur.pendingFps = sentFps;
        await api('/api/sessions/' + encodeURIComponent(cur.id) + '/stream', 'POST', {
          ...latest,
        });
        if (getCurrent() === cur && prefs && streamMode(prefs).fps === sentFps) cur.fps = sentFps;
      } catch {} finally {
        if (cur.pendingFps === sentFps || cur.pendingFps === targetFps) cur.pendingFps = null;
      }
    });
  }

  function canReprobeViewerHz() {
    return (
      document.visibilityState === 'visible' &&
      Boolean(display && prefs) &&
      !prefs.dataSaver &&
      viewerHz < hostRefreshTier()
    );
  }

  function applyMeasuredHz(hz) {
    if (hz <= viewerHz) return;
    viewerHz = hz;
    if (!display || !prefs) return;
    const prevFps = prefs.fps;
    const nextFps = streamMode(prefs).fps;
    prefs.fps = nextFps;
    refreshBadges();
    if (nextFps !== prevFps) {
      save();
      applyViewerFps();
    }
  }

  function probeViewerHz(startup = false) {
    if (!startup && !canReprobeViewerHz()) return;
    if (probeInFlight) {
      if (!startup) reprobeQueued = true;
      return;
    }
    probeInFlight = true;
    measureViewerHz()
      .then(applyMeasuredHz)
      .finally(() => {
        probeInFlight = false;
        if (reprobeQueued) {
          reprobeQueued = false;
          probeViewerHz();
        }
      });
  }

  function syncViewerRefresh() {
    applyViewerFps();
    probeViewerHz();
  }

  probeViewerHz(true);

  const prefKey = () => 'tailremote.display.' + display.id;
  function save() {
    if (!display || !prefs) return;
    writeStorage('localStorage', prefKey(), JSON.stringify(Object.fromEntries(Object.entries(prefs).filter(([key]) => key !== 'codec'))));
  }
  const setLabel = (id, text) => {
    const el = $(id);
    const label = el.querySelector('.btnLabel');
    if (label) label.textContent = text;
    else el.textContent = text;
  };

  function refreshBadges() {
    if (!display || !prefs) return;
    const isWin = host?.platform === 'windows';
    const target = viewerMatchTarget(host?.platform, { virtual: isWin && Boolean(display.isVirtual) });
    const curW = isWin ? (display.pixelWidth || display.width) : display.width;
    const curH = isWin ? (display.pixelHeight || display.height) : display.height;
    const mismatch = !phoneViewer && (curW !== target.width || curH !== target.height);
    $('displayMismatchDot').hidden = !mismatch;
    setLabel('qualityButton', prefs.dataSaver ? t('panel.dataSaver') : t('panel.auto'));
    $('qualityButton').title = t('toolbar.streamTitle');
  }

  function restoreStageFocus(expectedEl) {
    if (panel.open || !$('connection').hidden) return;
    const active = document.activeElement;
    if (
      !active ||
      active === document.body ||
      active === document.documentElement ||
      (expectedEl && (active === expectedEl || expectedEl.contains?.(active)))
    ) {
      stage.focus({ preventScroll: true });
    }
  }

  function refreshSound() {
    if (!prefs) return;
    const active = prefs.audio && !video.muted;
    setLabel('sound', t('toolbar.sound'));
    $('sound').setAttribute('aria-pressed', String(active));
    $('sound').title = active ? t('toolbar.mute') : t('toolbar.unmute');
  }

  $('sound').onclick = async () => {
    const activeSession = getCurrent();
    if (!prefs || !activeSession?.id) return;
    const enable = !(prefs.audio && !video.muted);
    prefs.audio = enable;
    save();
    video.muted = !enable;
    refreshSound();
    if (!enable) {
      restoreStageFocus($('sound'));
      return;
    }
    const sound = $('sound');
    sound.title = t('toolbar.sound');
    const playing = video.play().then(() => null, (error) => error);
    try {
      if (!activeSession.audio) {
        sound.disabled = true;
        activeSession.pc.addTransceiver('audio', { direction: 'recvonly' });
        await setAudioOffer(activeSession.pc);
        const answer = await api('/api/sessions/' + encodeURIComponent(activeSession.id) + '/audio', 'POST', {
          sdp: activeSession.pc.localDescription.sdp,
        });
        if (getCurrent() !== activeSession) return;
        await activeSession.pc.setRemoteDescription({ type: 'answer', sdp: answer.sdp });
        activeSession.audio = true;
      }
      const playbackError = await playing;
      if (playbackError) throw playbackError;
    } catch (error) {
      if (getCurrent() !== activeSession) return;
      video.muted = true;
      prefs.audio = false;
      save();
      refreshSound();
      sound.title = t('toolbar.unmute');
    } finally {
      if (getCurrent() === activeSession) sound.disabled = false;
      restoreStageFocus(sound);
    }
  };

  // Hide the toolbar fullscreen toggle in macOS standalone --app= windows; keep it on Windows.
  const isMacClient = /Mac/i.test(navigator.platform || navigator.userAgent) && !/iPhone|iPad|iPod/i.test(navigator.userAgent);
  const isMacStandalone = () =>
    isMacClient &&
    window.matchMedia('(display-mode: standalone), (display-mode: minimal-ui), (display-mode: window-controls-overlay)').matches;
  const isOsFullscreen = () =>
    !document.fullscreenElement &&
    (window.matchMedia('(display-mode: fullscreen)').matches ||
      (window.innerWidth >= screen.width - 2 && window.innerHeight >= screen.availHeight - 2));
  const setCleanView = (on) => {
    if (on) document.body.classList.add('clean-view');
    else document.body.classList.remove('clean-view');
  };
  const syncFullscreenButton = () => {
    const active = Boolean(document.fullscreenElement);
    const hideFull = !document.fullscreenEnabled || isMacStandalone() || (!active && isOsFullscreen());
    setLabel('full', active ? t('toolbar.exitFullscreen') : t('toolbar.fullscreen'));
    $('full').dataset.fullscreen = String(active);
    $('full').hidden = hideFull;
    const prev = $('full').previousElementSibling;
    if (prev?.classList.contains('divider')) prev.hidden = hideFull;
  };
  document.addEventListener('fullscreenchange', () => {
    const active = Boolean(document.fullscreenElement);
    syncFullscreenButton();
    refreshBadges();
    // Clean mode is permanent for this viewer: the original TailRemote UI
    // must stay hidden while connecting, connected and reconnecting.
    setCleanView(true);
    if (active) {
      navigator.keyboard?.lock?.()?.catch?.(() => {});
      screen.orientation?.lock?.('landscape')?.catch?.(() => {});
    } else {
      navigator.keyboard?.unlock?.();
      screen.orientation?.unlock?.();
      input?.releaseAll?.();
    }
  });
  const onViewportChange = () => {
    syncFullscreenButton();
    refreshBadges();
  };
  window.addEventListener('resize', onViewportChange);
  screen?.orientation?.addEventListener?.('change', onViewportChange);
  syncFullscreenButton();
  $('full').onclick = async () => {
    if (document.fullscreenElement) await document.exitFullscreen();
    else if (!isMacStandalone() && !isOsFullscreen()) {
      try {
        await $('viewer').requestFullscreen({ navigationUI: 'hide' });
      } catch {
        await $('viewer').requestFullscreen().catch(() => {});
      }
    }
    stage.focus({ preventScroll: true });
  };

  // Enter full screen automatically once the remote desktop is on screen. A
  // first-frame attempt usually has no user activation, so keep a one-shot
  // gesture fallback armed until the browser accepts the request.
  let autoFullscreenStarted = false;
  let autoFullscreenPending = false;
  let autoFullscreenGestureArmed = false;
  function detachAutoFullscreenGesture() {
    if (!autoFullscreenGestureArmed) return;
    autoFullscreenGestureArmed = false;
    window.removeEventListener('pointerdown', onAutoFullscreenGesture, true);
    window.removeEventListener('touchend', onAutoFullscreenGesture, true);
    window.removeEventListener('click', onAutoFullscreenGesture, true);
    window.removeEventListener('keydown', onAutoFullscreenGesture, true);
  }
  function onAutoFullscreenGesture() {
    tryAutoFullscreen();
  }
  function tryAutoFullscreen() {
    if (!autoFullscreenPending || document.fullscreenElement) return;
    if (!document.fullscreenEnabled || isMacStandalone() || isOsFullscreen()) {
      autoFullscreenPending = false;
      detachAutoFullscreenGesture();
      return;
    }
    const request = $('viewer').requestFullscreen?.();
    if (!request) {
      autoFullscreenPending = false;
      detachAutoFullscreenGesture();
      return;
    }
    request.then(
      () => {
        autoFullscreenPending = false;
        detachAutoFullscreenGesture();
      },
      () => {
        // Fullscreen API needs a user gesture; wait for the next tap or key.
        if (!autoFullscreenPending || autoFullscreenGestureArmed) return;
        autoFullscreenGestureArmed = true;
        window.addEventListener('pointerdown', onAutoFullscreenGesture, true);
        window.addEventListener('touchend', onAutoFullscreenGesture, true);
        window.addEventListener('click', onAutoFullscreenGesture, true);
        window.addEventListener('keydown', onAutoFullscreenGesture, true);
      },
    );
  }
  document.addEventListener('fullscreenchange', () => {
    if (!document.fullscreenElement) return;
    autoFullscreenPending = false;
    detachAutoFullscreenGesture();
  });
  setCleanView(true);
  if (touchViewer) {
    // Arm immediately so the first tap on the page enters full screen, even
    // while the remote desktop is still connecting.
    autoFullscreenPending = true;
    tryAutoFullscreen();
  }

  let hasPlayedFirstFrame = false;
  let initialHideUntil = 0;
  let toolbarPinned = readStorage('localStorage', 'tailremote.pinBar') === '1';
  function refreshPin() {
    const btn = $('pinBarButton');
    btn.setAttribute('aria-pressed', String(toolbarPinned));
    btn.title = toolbarPinned ? t('toolbar.unpinTitle') : t('toolbar.pinTitle');
    if (toolbarPinned) {
      clearTimeout(hideTimer);
      toolbar.classList.remove('collapsed');
      $('revealBar').classList.remove('visible');
    } else {
      scheduleHide();
    }
  }
  $('pinBarButton').onclick = () => {
    toolbarPinned = !toolbarPinned;
    writeStorage('localStorage', 'tailremote.pinBar', toolbarPinned ? '1' : '0');
    refreshPin();
    restoreStageFocus($('pinBarButton'));
  };
  function reveal(delay = 2400) {
    toolbar.classList.remove('collapsed');
    $('revealBar').classList.remove('visible');
    scheduleHide(delay);
  }
  function canCollapse() {
    return hasPlayedFirstFrame && !toolbarPinned && !panel.open && $('connection').hidden &&
      !$('viewer').classList.contains('bar-dragging');
  }
  function collapse() {
    clearTimeout(hideTimer);
    if (!canCollapse()) return;
    toolbar.classList.add('collapsed');
    $('revealBar').classList.add('visible');
  }
  function scheduleHide(delay = 2400) {
    clearTimeout(hideTimer);
    if (!canCollapse()) return;
    const baseMs = typeof delay === 'number' ? delay : 2400;
    const waitMs = Math.max(baseMs, initialHideUntil - performance.now());
    hideTimer = setTimeout(() => {
      if (toolbarPinned || toolbar.matches(':focus-within') || panel.open) return;
      collapse();
    }, waitMs);
  }
  refreshPin();

  function showNoDisplay(status) {
    const message = status.desktopSessionUnavailable
      ? t(status.runningAsRoot ? 'conn.desktopRoot' : 'conn.desktopUnavailable')
      : t('conn.noDisplay');
    overlay.showConnection(message, true);
    $('addVirtualButton').hidden = status.virtualDisplays === false;
  }

  async function load(visit = false) {
    const generation = beginSelection();
    panels?.closePanel();
    session.stopSession();
    display = null;
    syncCursorBaked();
    refreshDisplaySwitchers();
    prefs = null;
    session.setSuppressAutoReconnect(true);
    try {
      const status = await api('/api/status');
      if (!isSelectionCurrent(generation)) return;
      host = status;
      if (overlay.completedUpdateVersion && status.update?.current !== overlay.completedUpdateVersion) {
        overlay.clearCompletedUpdateVersion();
      }
      overlay.receiveHostUpdate(host.update);
      if (overlay.hostUpdating) return;
      if (host.sessionLocked) { overlay.showLocked(); return; }
      if (host.sameDevice) {
        overlay.showConnection(t('conn.sameDevice'), true);
        $('reconnect').hidden = true;
        return;
      }
      const routeID =
        location.pathname.split('/')[1] === 'display'
          ? decodeURIComponent(location.pathname.split('/')[2] || '')
          : null;
      const id = routeID ?? readStorage('localStorage', 'tailremote.lastDisplay');
      let next = host.displays.find((d) => d.id === id);
      const fellBackFromRoute = Boolean(routeID && !next);
      next ??= host.displays.find((d) => d.primary) || host.displays[0];
      if (!host.screenRecording && host.platform === 'macos')
        throw new Error(t('conn.needScreenPerm'));
      if (!next) {
        showNoDisplay(host);
        return;
      }
      if (fellBackFromRoute) {
        history.replaceState(null, '', '/display/' + encodeURIComponent(next.id));
      }
      await selectDisplay(next, false, generation);
    } catch (error) {
      if (!isSelectionCurrent(generation)) return;
      if (error.status === 401 || error.authRequired) {
        overlay.showAuth(visit === true);
        return;
      }
      const isPrereq = error.message === t('conn.needScreenPerm') || error.message === t('conn.displayGone');
      if (isPrereq) overlay.showConnection(error.message, true);
      else overlay.showConnection(t('conn.failed'), true, { context: 'Web Viewer status', error: error.detail || error.message || String(error) });
    }
  }

  async function selectDisplay(next, push, generation = beginSelection(), matchViewer = true) {
    if (!isSelectionCurrent(generation)) return;
    if (next.isVirtual && matchViewer && !phoneViewer) {
      const isWin = host.platform === 'windows';
      const target = viewerMatchTarget(host.platform, { virtual: true });
      const curW = isWin ? (next.pixelWidth || next.width) : next.width;
      const curH = isWin ? (next.pixelHeight || next.height) : next.height;
      const curHiDPI = !isWin && (next.pixelWidth || next.width) > next.width;
      if (curW !== target.width || curH !== target.height || curHiDPI !== target.hiDPI) {
        try {
          next = await api('/api/displays/' + encodeURIComponent(next.id) + '/mode', 'POST', target);
        } catch {
          // Keep current virtual mode if the host cannot apply this geometry.
        }
      }
    }
    if (!isSelectionCurrent(generation)) return;
    const prevSession = getCurrent();
    const prevCodec = prefs?.codec;
    display = next;
    syncCursorBaked();
    let saved = {};
    try {
      const parsed = JSON.parse(readStorage('localStorage', prefKey()) || '{}');
      if (parsed && typeof parsed === 'object') saved = parsed;
    } catch {}
    prefs = Object.fromEntries(Object.entries(DEFAULTS).map(([key, value]) => [key, saved[key] ?? value]));
    // Touch input is always absolute (finger-down moves the cursor to that point); never restore trackpad-relative mode.
    prefs.touch = 'direct';
    if (saved.dataSaver === undefined) {
      const oldBitrate = String(saved.maxBitrate ?? '');
      prefs.dataSaver = oldBitrate === '1' || oldBitrate === '6' || (typeof saved.fps === 'number' && saved.fps <= 30);
    } else {
      prefs.dataSaver = Boolean(prefs.dataSaver);
    }
    prefs.codec = debugCodec;
    prefs.fps = streamMode(prefs).fps;
    const hostCodecs = Array.isArray(host.codecs) ? host.codecs : [];
    if (prefs.codec !== 'auto' && !hostCodecs.includes(prefs.codec)) prefs.codec = 'auto';
    save();
    writeStorage('localStorage', 'tailremote.lastDisplay', display.id);
    const path = '/display/' + encodeURIComponent(display.id) + location.search;
    if (push) history.pushState(null, '', path);
    else if (location.pathname !== path) history.replaceState(null, '', path);
    document.title =
      host.displays.length > 1
        ? host.name + ' · ' + display.name + ' · TailRemote'
        : host.name + ' · TailRemote';
    if (!touchViewer) zoom.setViewMode(prefs.view);
    setLabel('displayButton', display.name);
    const displayButton = $('displayButton');
    const displayCount = host.displays.length;
    displayButton.title = t('toolbar.displayTitle');
    displayButton.classList.toggle('hasDisplayCount', displayCount > 1);
    if (displayCount > 1) displayButton.dataset.displayCount = String(displayCount);
    else delete displayButton.dataset.displayCount;
    refreshDisplaySwitchers();
    refreshBadges();
    refreshTouchMode();
    refreshSound();
    overlay.resetWeakNetworkDetector();
    overlay.refreshHud();
    const canSeamlessSwitch = () =>
      prevSession?.id &&
      getCurrent() === prevSession &&
      prevSession.pc?.connectionState === 'connected' &&
      !overlay.hostUpdating &&
      prevCodec === prefs.codec &&
      !session.hdrChanged() &&
      !(prefs.audio && !prevSession.audio) &&
      sameOfferMaxSize(prevSession.offerMaxSize, resolveOfferMaxSize(touchViewer, display, Boolean(prefs.dataSaver)));
    if (canSeamlessSwitch()) {
      try {
        while (prevSession.switching) {
          await prevSession.switching;
          if (!isSelectionCurrent(generation) || getCurrent() !== prevSession) return;
        }
        await streamQueue;
        if (!isSelectionCurrent(generation) || getCurrent() !== prevSession) return;
        if (canSeamlessSwitch()) {
          const mode = streamMode(prefs);
          const switchReq = api('/api/sessions/' + encodeURIComponent(prevSession.id) + '/display', 'POST', {
            displayId: display.id,
            ...mode,
            showCursor: touchViewer && prefs.touch === 'touch',
          });
          prevSession.switching = switchReq.catch(() => {});
          try {
            await switchReq;
          } finally {
            if (prevSession.switching) prevSession.switching = null;
          }
          if (!isSelectionCurrent(generation) || getCurrent() !== prevSession) return;
          prevSession.fps = mode.fps;
          applyViewerFps();
          overlay.refreshHud();
          session.claimTab(display.id);
          if (overlay.clearPlaybackResume?.() || prevSession.isPlaybackBlocked?.()) {
            overlay.showConnection(host?.name ? t('conn.connectingTo', { name: host.name }) : t('conn.connecting'), false);
            overlay.startSlowConnectDiag(prevSession);
          }
          prevSession.applyAudio?.();
          prevSession.sendRaw?.('request-keyframe');
          return;
        }
      } catch {
        if (!isSelectionCurrent(generation)) return;
      }
    }
    session.stopSession();
    await session.connect();
  }

  function createDisplayConfigHandler(activeSession) {
    return async () => {
      if (getCurrent() !== activeSession) return;
      const gen = selectionGeneration;
      try {
        const status = await api('/api/status');
        if (getCurrent() !== activeSession || !isSelectionCurrent(gen)) return;
        host = status;
        const next = display ? status.displays.find((d) => d.id === display.id) : null;
        if (next) {
          await selectDisplay(next, false, beginSelection(), false);
        } else {
          const fallback = status.displays.find((d) => d.primary) || status.displays[0];
          if (fallback) {
            history.replaceState(null, '', '/display/' + encodeURIComponent(fallback.id));
            await selectDisplay(fallback, false, beginSelection(), false);
          } else {
            panels?.closePanel();
            session.stopSession();
            display = null;
            syncCursorBaked();
            refreshDisplaySwitchers();
            prefs = null;
            session.setSuppressAutoReconnect(true);
            showNoDisplay(status);
          }
        }
      } catch (err) {
        if (getCurrent() === activeSession && isSelectionCurrent(gen)) {
          overlay.showConnection(t('conn.failed'), true, { context: 'Display refresh', error: err.detail || err.message || String(err) });
        }
      }
    };
  }

  session = initSession({
    getOfferFps: hostRefreshTier,
    touchViewer,
    getHost,
    getDisplay,
    getPrefs,
    refreshSound,
    scheduleHide,
    onFirstFrame: () => {
      if (!document.fullscreenElement && (touchViewer || !autoFullscreenStarted)) {
        autoFullscreenStarted = true;
        autoFullscreenPending = true;
        tryAutoFullscreen();
      }
      // Clean mode is permanent for this viewer, including reconnects.
      setCleanView(true);
      if (!hasPlayedFirstFrame) {
        hasPlayedFirstFrame = true;
        initialHideUntil = performance.now() + 2800;
        reveal(2800);
      } else {
        scheduleHide();
      }
    },
    onVideoPlaying: syncViewerRefresh,
    onDisplayChange: createDisplayConfigHandler,
    onSessionReady: applyViewerFps,
    getInput: () => input,
    getTransfer: () => transfer,
    getOverlay: () => overlay,
  });
  overlay = initOverlay({
    getHost,
    getPrefs,
    getPanels: () => panels,
    getTransfer: () => transfer,
    session,
    reveal,
    load,
  });

  $('revealBar').onclick = (e) => {
    reveal();
    if (e?.detail > 0) restoreStageFocus($('revealBar'));
  };
  const reconnectFromGesture = () => {
    if (touchViewer && !document.fullscreenElement && !isOsFullscreen() && !isMacStandalone()) {
      autoFullscreenPending = true;
      tryAutoFullscreen();
    }
  };
  const endRemoteButton = $('endRemote');
  const endRemoteLabel = $('endRemoteLabel');
  let endRemoteIsReconnect = false;
  const setEndRemoteMode = (reconnect) => {
    endRemoteIsReconnect = Boolean(reconnect);
    endRemoteButton.classList.toggle('is-reconnect', endRemoteIsReconnect);
    const label = endRemoteIsReconnect ? t('conn.reconnect') : '结束';
    endRemoteLabel.textContent = label;
    endRemoteButton.setAttribute('aria-label', label);
    endRemoteButton.title = label;
  };
  endRemoteButton.onclick = (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (endRemoteIsReconnect) {
      reconnectFromGesture();
      setEndRemoteMode(false);
      load();
      return;
    }
    session.setSuppressAutoReconnect(true);
    session.stopSession();
    if (window.__TAILREMOTE_WINDOWS_VIEWER__ === true || window.__TAILREMOTE_ANDROID_VIEWER__ === true) {
      // The Windows and Android wrappers own both the login screen and the
      // web viewer. Ask the loopback proxy to close the viewer and reveal the
      // login page with its fixed logo/input layout.
      const closeWebViewer = () => {
        try { window.close(); } catch {}
      };
      fetch('/__tailremote_viewer/return', {
        method: 'POST',
        cache: 'no-store',
        keepalive: true,
        headers: { 'X-TailRemote-Viewer-Token': window.__TAILREMOTE_VIEWER_RETURN_TOKEN__ || '' },
      })
        .then(closeWebViewer, closeWebViewer);
      return;
    }
    // Viewer windows opened by the native apps can close themselves. Do not
    // replace the session with an ended-state page when they do.
    try { window.close(); } catch {}
    // Browsers refuse window.close() for ordinary tabs. Clear the interface
    // rather than restoring the ended-state viewer page.
    setTimeout(() => {
      if (window.closed) return;
      location.replace('about:blank');
    }, 250);
  };
  $('switchDirection').onclick = () => session.connect(true);
  $('keepDirection').onclick = () => overlay.showConnection(t('conn.kept'), true);
  $('reconnect').onclick = () => {
    reconnectFromGesture();
    load(true);
  };
  $('dataSaverButton').onclick = () => {
    if (overlay.hostUpdating || !display || !prefs) return;
    session.resetStartupRecovery();
    prefs.dataSaver = true;
    prefs.fps = streamMode(prefs).fps;
    save();
    refreshBadges();
    session.connect();
  };
  $('fallbackH264Button').onclick = () => {
    if (overlay.hostUpdating || !display || !prefs) return;
    session.resetStartupRecovery();
    session.resetHevcAutoFallback();
    prefs.codec = 'H264';
    save();
    refreshBadges();
    session.connect();
  };
  $('addVirtualButton').onclick = async () => {
    const button = $('addVirtualButton');
    button.disabled = true;
    const generation = beginSelection();
    try {
      const created = await api('/api/displays', 'POST', viewerMatchTarget(host?.platform, { virtual: true }));
      await selectDisplay(created, true, generation);
    } catch (error) {
      if (!isSelectionCurrent(generation)) return;
      if (error.code === 'vdd-not-installed') overlay.showConnection(error.message, true);
      else overlay.showConnection(t('conn.failed'), true, { context: 'Add virtual display', error: error.detail || error.message || String(error) });
      button.hidden = false;
    } finally {
      button.disabled = false;
    }
  };
  toolbar.onpointerenter = () => clearTimeout(hideTimer);
  toolbar.onpointerleave = () => scheduleHide();
  toolbar.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !panel.open) {
      e.preventDefault();
      stage.focus({ preventScroll: true });
      collapse();
    }
  });
  stage.addEventListener('pointerdown', () => {
    if (!toolbar.classList.contains('collapsed') && !panel.open) collapse();
  });

  const zoom = touchViewer ? createZoom(stage, video) : createDesktopView(stage, video, $('desktopExtent'), () => (
    display && display.width > 0 ? display.pixelWidth / display.width : 1
  ));
  transfer = installTransfer({
    stage,
    zoom,
    getCurrent,
    getDisplay,
    getHostName: () => host?.name || 'host',
    restoreStageFocus,
  });
  input = installInput({
    zoom,
    touchViewer,
    windowsTouchViewer,
    androidTouchViewer,
    stage,
    touchCursor: $('touchCursor'),
    softKeyboard: $('softKeyboard'),
    mode: () => 'direct',
    getHost,
    getSwapCtrlCmd,
    send: (data) => getCurrent()?.sendInput(data) ?? false,
    cancelPending: () => getCurrent()?.sendInput.cancelPending?.(),
    onBeforePaste: transfer.syncClipboardBeforePaste,
    onRemoteClipboardAction: transfer.noteRemoteClipboardAction,
  });
  panels = installPanels({
    panel,
    toolbar,
    zoom,
    touchViewer,
    input,
    getHost,
    setHost: (next) => {
      host = next;
      refreshDisplaySwitchers();
    },
    getDisplay,
    setDisplay,
    getPrefs,
    getSwapCtrlCmd,
    setSwapCtrlCmd,
    getCurrent,
    save,
    streamMode,
    enqueueStreamUpdate,
    selectDisplay,
    beginSelection,
    getSelectionGeneration,
    isSelectionCurrent,
    connect: session.connect,
    hdrChanged: session.hdrChanged,
    onHdrChange: session.onHdrChange,
    load,
    refreshBadges,
    refreshHud: overlay.refreshHud,
    onDataSaverDisabled: syncViewerRefresh,
    subscribeRtcStats: overlay.subscribeRtcStats,
    copyQuality: overlay.copyQuality,
    getLatestRtcStats: overlay.getLatestRtcStats,
    scheduleHide,
    clearHideTimer: () => clearTimeout(hideTimer),
    onHostUpdate: overlay.receiveHostUpdate,
    restoreStageFocus,
  });
  displaySwitcher = installDisplaySwitcher({
    toolbar,
    container: $('displaySwitcher'),
    items: $('displaySwitcherItems'),
    moreButton: $('displayMoreButton'),
    getHost,
    getDisplay,
    phoneViewer,
    getGroupLabel: () => t('panel.displays'),
    onSelectDisplay: (nextDisplay) => selectDisplay(nextDisplay, true),
    onOpenPanel: (trigger) => panels.openDisplayPanel(trigger),
    onClosePanel: () => panels.closePanel(),
    restoreStageFocus,
    getMoreLabel: () => t('toolbar.displayTitle'),
  });
  cleanDisplayTabs = installCleanDisplayTabs({
    container: $('cleanDisplayTabs'),
    getHost,
    getDisplay,
    onSelectDisplay: (nextDisplay) => selectDisplay(nextDisplay, true),
    onOpenPanel: (trigger) => panels.openDisplayPanel(trigger),
    onClosePanel: () => panels.closePanel(),
    restoreStageFocus,
  });
  const { refreshTouchMode } = installMobileUI({
    touchViewer,
    zoom,
    input,
    getHost,
    getPrefs,
    save,
    closePanel: panels.closePanel,
    restoreStageFocus,
  });

  window.addEventListener('popstate', load);
  window.addEventListener('pagehide', () => {
    beginSelection();
    session.retireOnPageHide();
  });
  window.addEventListener('pageshow', (event) => {
    if (event.persisted) load(true);
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') syncViewerRefresh();
  });
  onLanguageChange(() => {
    if (display) {
      setLabel('displayButton', display.name);
      const displayButton = $('displayButton');
      const displayCount = host?.displays?.length || 0;
      displayButton.title = t('toolbar.displayTitle');
      displayButton.classList.toggle('hasDisplayCount', displayCount > 1);
      if (displayCount > 1) displayButton.dataset.displayCount = String(displayCount);
      else delete displayButton.dataset.displayCount;
    }
    refreshDisplaySwitchers();
    refreshBadges();
    if (prefs) refreshSound();
    refreshPin();
    const activeFS = Boolean(document.fullscreenElement);
    setLabel('full', activeFS ? t('toolbar.exitFullscreen') : t('toolbar.fullscreen'));
    if (panel.open) panels.closePanel();
  });
  load(true);
}
