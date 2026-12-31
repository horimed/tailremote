import test from 'node:test';
import assert from 'node:assert/strict';
import { computeDisplayLayout } from '../web/display-layout.js';
import { cleanDisplayNumber, shouldShowCleanDisplayTabs } from '../web/display-switcher.js';

const screen = (id, x, y, width, height, extra = {}) => ({
  id,
  name: id,
  width,
  height,
  desktopBounds: { x, y, width, height },
  ...extra,
});

const closeTo = (actual, expected) => {
  assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} should be close to ${expected}`);
};

test('preserves left, above, and negative desktop coordinates in a proportional layout', () => {
  const left = screen('left', -1920, 180, 1920, 1080);
  const primary = screen('primary', 0, 0, 2560, 1440, { primary: true });
  const layout = computeDisplayLayout([left, primary]);

  assert.ok(layout);
  assert.equal(layout.width, 4480);
  assert.equal(layout.height, 1440);
  closeTo(layout.aspect, 4480 / 1440);

  const [leftItem, primaryItem] = layout.items;
  closeTo(leftItem.left, 0);
  closeTo(leftItem.top, 180 / 1440);
  closeTo(leftItem.width, 1920 / 4480);
  closeTo(leftItem.height, 1080 / 1440);
  closeTo(primaryItem.left, 1920 / 4480);
  closeTo(primaryItem.top, 0);
  closeTo(primaryItem.width, 2560 / 4480);
  closeTo(primaryItem.height, 1);
});

test('preserves vertical stacking and gaps between displays', () => {
  const top = screen('top', 0, -1200, 1920, 1200);
  const bottom = screen('bottom', 0, 200, 1280, 1024);
  const layout = computeDisplayLayout([top, bottom]);

  assert.ok(layout);
  assert.equal(layout.height, 2424);
  closeTo(layout.items[0].top, 0);
  closeTo(layout.items[1].top, 1400 / 2424);
  closeTo(layout.items[1].width, 1280 / 1920);
});

test('keeps mirrored displays as separate selectable entries', () => {
  const mirrored = [screen('mirror-a', 0, 0, 1920, 1080), screen('mirror-b', 0, 0, 1920, 1080)];
  const layout = computeDisplayLayout(mirrored);

  assert.ok(layout);
  assert.equal(layout.items.length, 2);
  assert.deepEqual(layout.items.map((item) => item.overlapCount), [2, 2]);
  assert.deepEqual(layout.items.map((item) => item.overlapIndex), [0, 1]);
  assert.deepEqual(layout.items.map((item) => item.display.id), ['mirror-a', 'mirror-b']);
  closeTo(layout.items[0].left, 0);
  closeTo(layout.items[0].top, 0);
  closeTo(layout.items[0].width, 1);
  closeTo(layout.items[0].height, 1);
  closeTo(layout.items[1].left, 0);
  closeTo(layout.items[1].top, 0);
  closeTo(layout.items[1].width, 1);
  closeTo(layout.items[1].height, 1);
});

test('falls back when an older host does not report complete desktop bounds', () => {
  const complete = screen('a', 0, 0, 1920, 1080);
  const oldHost = { id: 'b', name: 'B', width: 1920, height: 1080, primary: true };
  const invalid = screen('c', 1920, 0, 0, 1080);

  assert.equal(computeDisplayLayout([complete, oldHost]), null);
  assert.equal(computeDisplayLayout([complete, invalid]), null);
  assert.equal(computeDisplayLayout([complete]), null);
});

test('clean-view display numbers are circled and stay hidden for a single display', () => {
  assert.deepEqual([0, 1, 2, 3, 19].map(cleanDisplayNumber), ['①', '②', '③', '④', '⑳']);
  assert.equal(cleanDisplayNumber(20), '21');
  assert.equal(shouldShowCleanDisplayTabs([screen('only', 0, 0, 1920, 1080)], 'only'), false);
  assert.equal(shouldShowCleanDisplayTabs([screen('a', 0, 0, 1920, 1080), screen('b', 1920, 0, 1920, 1080)], 'a'), true);
  assert.equal(shouldShowCleanDisplayTabs([screen('a', 0, 0, 1920, 1080), screen('b', 1920, 0, 1920, 1080)], null), false);
});
