import { computeDisplayLayout, createDisplayMap, formatDisplayTooltip } from './display-layout.js';

export { formatDisplayTooltip };

const SVG_NS = 'http://www.w3.org/2000/svg';

export const MAX_INLINE_DISPLAYS = 4;

export function shouldShowInlineSwitcher(displays, phoneViewer = false) {
  return !phoneViewer && Array.isArray(displays) && displays.length >= 2 && displays.length <= MAX_INLINE_DISPLAYS;
}

function displaySignature(displays) {
  return JSON.stringify(
    displays.map((d) => [
      d.id,
      d.name || '',
      d.width || 0,
      d.height || 0,
      d.pixelWidth || 0,
      d.pixelHeight || 0,
      d.refreshRate || 0,
      Boolean(d.isVirtual),
      Boolean(d.primary),
      Boolean(d.hdr),
      Boolean(d.canRestore),
      d.desktopBounds || null,
    ]),
  );
}

function createDisplayIcon(isVirtual) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', 'icon');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.5');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');

  const rect = document.createElementNS(SVG_NS, 'rect');
  rect.setAttribute('x', '1.75');
  rect.setAttribute('y', '2.5');
  rect.setAttribute('width', '12.5');
  rect.setAttribute('height', '8.5');
  rect.setAttribute('rx', '1.5');
  if (isVirtual) rect.setAttribute('stroke-dasharray', '2.4 2.1');

  const stand = document.createElementNS(SVG_NS, 'path');
  stand.setAttribute('d', 'M5.5 13.75h5M8 11v2.75');

  svg.append(rect, stand);
  return svg;
}

export function installDisplaySwitcher({
  toolbar,
  container,
  items,
  moreButton,
  getHost,
  getDisplay,
  phoneViewer = false,
  getGroupLabel,
  onSelectDisplay,
  onOpenPanel,
  onClosePanel,
  restoreStageFocus,
  getMoreLabel,
}) {
  let lastSignature = '';

  if (moreButton) {
    moreButton.onclick = () => onOpenPanel?.(moreButton);
  }

  function refresh() {
    const displays = getHost()?.displays || [];
    const activeId = getDisplay()?.id ?? null;
    if (moreButton && getMoreLabel) {
      const label = getMoreLabel();
      moreButton.title = label;
      moreButton.setAttribute('aria-label', label);
    }

    const visible = Boolean(activeId) && shouldShowInlineSwitcher(displays, phoneViewer);
    toolbar.classList.toggle('has-quick-displays', visible);
    container.hidden = !visible;

    if (!visible) {
      if (lastSignature) {
        items.replaceChildren();
        lastSignature = '';
      }
      return false;
    }

    const signature = displaySignature(displays);

    if (signature !== lastSignature) {
      const activate = (display, button) => {
        if (display.id === getDisplay()?.id) {
          onOpenPanel?.(moreButton);
          return;
        }
        onClosePanel?.();
        onSelectDisplay?.(display);
        restoreStageFocus?.(button);
      };
      const layout = computeDisplayLayout(displays);
      const map = layout?.aspect >= 1.2
        ? createDisplayMap(displays, {
            currentId: activeId,
            className: 'toolbarMap',
            ariaLabel: getGroupLabel?.(),
            fitHeight: 21,
            onSelect: (selected, _event, button) => {
              const live = (getHost()?.displays || []).find((item) => item.id === selected.id);
              if (live) activate(live, button);
            },
          })
        : null;
      if (map) {
        items.replaceChildren(map);
      } else {
        const buttons = displays.map((d, index) => {
          const button = document.createElement('button');
          button.type = 'button';
          button.className = 'disp-item';
          button.dataset.displayId = d.id;
          button.dataset.virtual = d.isVirtual ? 'true' : 'false';
          const tooltip = formatDisplayTooltip(d);
          if (tooltip) {
            button.title = tooltip;
            button.setAttribute('aria-label', tooltip);
          }
          const num = document.createElement('span');
          num.textContent = String(index + 1);
          button.append(createDisplayIcon(Boolean(d.isVirtual)), num);
          button.onclick = () => {
            const live = (getHost()?.displays || []).find((item) => item.id === d.id);
            if (live) activate(live, button);
          };
          return button;
        });
        items.replaceChildren(...buttons);
      }
      lastSignature = signature;
    }

    for (const button of items.querySelectorAll('[data-display-id]')) {
      const isCurrent = button.dataset?.displayId === activeId;
      button.classList.toggle('active', isCurrent);
      if (isCurrent) button.setAttribute('aria-current', 'true');
      else button.removeAttribute('aria-current');
    }
    for (const frame of items.querySelectorAll('.displayMapSharedFrame')) {
      frame.classList.toggle('active', Boolean(frame.querySelector('.displayMapHotspot.active')));
    }
    return true;
  }

  return { refresh };
}

export function cleanDisplayNumber(index) {
  return index >= 0 && index < 20 ? String.fromCodePoint(0x2460 + index) : String(index + 1);
}

export function shouldShowCleanDisplayTabs(displays, activeId) {
  return Boolean(activeId) && Array.isArray(displays) && displays.length > 1;
}

export function installCleanDisplayTabs({
  container,
  getHost,
  getDisplay,
  onSelectDisplay,
  onOpenPanel,
  onClosePanel,
  restoreStageFocus,
}) {
  let lastSignature = '';

  function refresh() {
    const displays = getHost()?.displays || [];
    const activeId = getDisplay()?.id ?? null;
    const visible = shouldShowCleanDisplayTabs(displays, activeId);
    container.hidden = !visible;
    if (!visible) {
      container.replaceChildren();
      lastSignature = '';
      return false;
    }

    const signature = displaySignature(displays);
    if (signature !== lastSignature) {
      const buttons = displays.map((display, index) => {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'cleanDisplayTab';
        button.dataset.displayId = display.id;
        button.textContent = cleanDisplayNumber(index);
        const label = formatDisplayTooltip(display) || display.name || String(index + 1);
        button.title = label;
        button.setAttribute('aria-label', `${index + 1}. ${label}`);
        button.onclick = () => {
          const live = (getHost()?.displays || []).find((item) => item.id === display.id);
          if (!live) return;
          if (live.id === getDisplay()?.id) {
            onOpenPanel?.(button);
            return;
          }
          onClosePanel?.();
          onSelectDisplay?.(live);
          restoreStageFocus?.(button);
        };
        return button;
      });
      container.replaceChildren(...buttons);
      lastSignature = signature;
    }

    for (const button of container.querySelectorAll('[data-display-id]')) {
      const isCurrent = button.dataset.displayId === activeId;
      button.classList.toggle('active', isCurrent);
      if (isCurrent) button.setAttribute('aria-current', 'true');
      else button.removeAttribute('aria-current');
    }
    return true;
  }

  return { refresh };
}
