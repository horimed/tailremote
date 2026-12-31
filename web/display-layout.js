function validBounds(display) {
  const bounds = display?.desktopBounds;
  if (!bounds || typeof bounds !== 'object') return null;
  const x = Number(bounds.x);
  const y = Number(bounds.y);
  const width = Number(bounds.width);
  const height = Number(bounds.height);
  if (![x, y, width, height].every(Number.isFinite) || width <= 0 || height <= 0) return null;
  return { x, y, width, height };
}

export function formatDisplayTooltip(display) {
  const name = display?.name || '';
  const w = Number(display?.width);
  const h = Number(display?.height);
  if (w > 0 && h > 0) return name ? `${name} · ${w} × ${h}` : `${w} × ${h}`;
  return name;
}

export function computeDisplayLayout(displays) {
  if (!Array.isArray(displays) || displays.length < 2) return null;
  const boxes = [];
  for (let index = 0; index < displays.length; index += 1) {
    const bounds = validBounds(displays[index]);
    if (!bounds) return null;
    boxes.push({ display: displays[index], index, ...bounds });
  }

  const minX = Math.min(...boxes.map((box) => box.x));
  const minY = Math.min(...boxes.map((box) => box.y));
  const maxX = Math.max(...boxes.map((box) => box.x + box.width));
  const maxY = Math.max(...boxes.map((box) => box.y + box.height));
  const width = maxX - minX;
  const height = maxY - minY;
  if (!(width > 0 && height > 0)) return null;
  const sameBounds = (a, b) =>
    a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
  const overlapCounts = boxes.map((box) => boxes.filter((other) => sameBounds(box, other)).length);
  const overlapSlots = boxes.map(
    (box, index) => boxes.slice(0, index).filter((other) => sameBounds(box, other)).length,
  );

  return {
    width,
    height,
    aspect: width / height,
    items: boxes.map((box) => {
      const overlapCount = overlapCounts[box.index];
      const overlapIndex = overlapSlots[box.index];
      return {
        display: box.display,
        index: box.index,
        left: (box.x - minX) / width,
        top: (box.y - minY) / height,
        width: box.width / width,
        height: box.height / height,
        overlapCount,
        overlapIndex,
      };
    }),
  };
}

export function createDisplayMap(displays, {
  currentId = null,
  className = '',
  ariaLabel = '',
  fitHeight = 0,
  onSelect = null,
} = {}) {
  const layout = computeDisplayLayout(displays);
  if (!layout || typeof document === 'undefined') return null;

  const map = document.createElement('div');
  map.className = `displayMap ${className}`.trim();
  const canvas = document.createElement('div');
  canvas.className = 'displayMapCanvas';
  canvas.style.setProperty('--display-map-aspect', String(layout.aspect));
  if (fitHeight > 0) canvas.style.setProperty('--display-map-fit-width', `${layout.aspect * fitHeight}px`);
  if (ariaLabel) {
    canvas.setAttribute('role', 'group');
    canvas.setAttribute('aria-label', ariaLabel);
  }

  const items = layout.items;
  for (let itemIndex = 0; itemIndex < items.length; itemIndex += 1) {
    const item = items[itemIndex];
    const display = item.display;
    const label = formatDisplayTooltip(display) || display.name || String(item.index + 1);
    const select = (button) => (event) => onSelect?.(display, event, button);

    if (item.overlapCount > 1) {
      const group = items.filter(
        (other) =>
          other.left === item.left &&
          other.top === item.top &&
          other.width === item.width &&
          other.height === item.height &&
          other.overlapCount === item.overlapCount,
      );
      if (group[0] !== item) continue;
      const frame = document.createElement('div');
      frame.className = 'displayMapScreen displayMapSharedFrame';
      frame.dataset.overlapCount = String(item.overlapCount);
      frame.dataset.virtual = group.some((entry) => entry.display.isVirtual) ? 'true' : 'false';
      frame.dataset.primary = group.some((entry) => entry.display.primary) ? 'true' : 'false';
      frame.style.left = `${item.left * 100}%`;
      frame.style.top = `${item.top * 100}%`;
      frame.style.width = `${item.width * 100}%`;
      frame.style.height = `${item.height * 100}%`;
      const groupLabels = group.map(
        (entry) => formatDisplayTooltip(entry.display) || entry.display.name || String(entry.index + 1),
      );
      frame.title = groupLabels.join(' / ');
      frame.setAttribute('role', 'group');
      frame.setAttribute('aria-label', groupLabels.join('; '));
      if (group.some((entry) => entry.display.id === currentId)) frame.classList.add('active');

      for (const entry of group) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'displayMapHotspot';
        button.dataset.displayId = entry.display.id;
        button.dataset.virtual = entry.display.isVirtual ? 'true' : 'false';
        button.dataset.primary = entry.display.primary ? 'true' : 'false';
        button.style.left = `${(entry.overlapIndex / entry.overlapCount) * 100}%`;
        button.style.width = `${100 / entry.overlapCount}%`;
        const entryLabel =
          formatDisplayTooltip(entry.display) || entry.display.name || String(entry.index + 1);
        button.title = entryLabel;
        button.setAttribute('aria-label', `${entry.index + 1}. ${entryLabel}`);
        if (entry.display.id === currentId) {
          button.classList.add('active');
          button.setAttribute('aria-current', 'true');
        }
        const number = document.createElement('span');
        number.className = 'displayMapIndex';
        number.textContent = String(entry.index + 1);
        button.append(number);
        button.onclick = select(button);
        frame.append(button);
      }
      const shared = document.createElement('span');
      shared.className = 'displayMapShared';
      shared.textContent = `${item.overlapCount}×`;
      frame.append(shared);
      canvas.append(frame);
      continue;
    }

    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'displayMapScreen';
    button.dataset.displayId = display.id;
    button.dataset.virtual = display.isVirtual ? 'true' : 'false';
    button.dataset.primary = display.primary ? 'true' : 'false';
    button.style.left = `${item.left * 100}%`;
    button.style.top = `${item.top * 100}%`;
    button.style.width = `${item.width * 100}%`;
    button.style.height = `${item.height * 100}%`;
    button.title = label;
    button.setAttribute('aria-label', `${item.index + 1}. ${label}`);
    if (display.id === currentId) {
      button.classList.add('active');
      button.setAttribute('aria-current', 'true');
    }
    const number = document.createElement('span');
    number.className = 'displayMapIndex';
    number.textContent = String(item.index + 1);
    button.append(number);
    button.onclick = select(button);
    canvas.append(button);
  }
  map.append(canvas);
  return map;
}
