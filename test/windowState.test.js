'use strict';

// Pure window-state geometry: validation of saved bounds, clamping onto a currently-visible display,
// min-size enforcement, and graceful handling of missing/corrupt state. No Electron, no real window —
// displays are faked as plain `{ workArea }` objects, mirroring how lib/phoneBackup.js splits pure
// logic out so it's testable without the host it normally runs in.

const test = require('node:test');
const assert = require('node:assert');

const windowState = require('../lib/windowState');

const DEFAULTS = { width: 980, height: 900, minWidth: 720, minHeight: 680 };

/** A single 1440×900 display whose work area starts below a 25px menu bar (macOS-ish). */
const PRIMARY = { workArea: { x: 0, y: 25, width: 1440, height: 875 } };
/** A second display to the right, as if an external monitor is plugged in. */
const SECONDARY = { workArea: { x: 1440, y: 0, width: 1920, height: 1080 } };

test('isValidBounds accepts a full positive rect and rejects everything else', () => {
  const good = windowState.isValidBounds({ x: 0, y: 0, width: 800, height: 600 });
  const zeroWidth = windowState.isValidBounds({ x: 0, y: 0, width: 0, height: 600 });
  const missing = windowState.isValidBounds({ x: 0, y: 0, width: 800 });
  const nanX = windowState.isValidBounds({ x: NaN, y: 0, width: 800, height: 600 });

  assert.strictEqual(good, true);
  assert.strictEqual(zeroWidth, false);
  assert.strictEqual(missing, false);
  assert.strictEqual(nanX, false);
  assert.strictEqual(windowState.isValidBounds(null), false);
});

test('parseState returns null for corrupt JSON instead of throwing', () => {
  const ok = windowState.parseState('{"isMaximized":true}');
  const broken = windowState.parseState('{not json');
  const empty = windowState.parseState('');

  assert.deepStrictEqual(ok, { isMaximized: true });
  assert.strictEqual(broken, null);
  assert.strictEqual(empty, null);
});

test('normalizeState canonicalizes flags and drops invalid bounds', () => {
  const full = windowState.normalizeState({
    bounds: { x: 10, y: 20, width: 800, height: 600 },
    isMaximized: true,
    isFullScreen: false,
  });
  const badBounds = windowState.normalizeState({ bounds: { x: 1, y: 2 }, isMaximized: 'yes' });
  const notObject = windowState.normalizeState(null);

  assert.deepStrictEqual(full, {
    bounds: { x: 10, y: 20, width: 800, height: 600 },
    isMaximized: true,
    isFullScreen: false,
  });
  assert.deepStrictEqual(badBounds, { bounds: null, isMaximized: false, isFullScreen: false });
  assert.deepStrictEqual(notObject, { bounds: null, isMaximized: false, isFullScreen: false });
});

test('resolveInitialBounds restores saved geometry visible on a display', () => {
  // Fully inside the primary work area {0,25,1440,875}: x+w=1100≤1440, y+h=850≤900.
  const state = { bounds: { x: 100, y: 50, width: 1000, height: 800 }, isMaximized: false };

  const result = windowState.resolveInitialBounds({ state, displays: [PRIMARY], defaults: DEFAULTS });

  assert.deepStrictEqual(result, { x: 100, y: 50, width: 1000, height: 800 });
});

test('resolveInitialBounds falls back to centered defaults when there is no saved state', () => {
  const result = windowState.resolveInitialBounds({
    state: { bounds: null },
    displays: [PRIMARY],
    defaults: DEFAULTS,
  });

  // No x/y → Electron centers the window at the default size.
  assert.deepStrictEqual(result, { width: 980, height: 900 });
});

test('resolveInitialBounds ignores bounds on a now-disconnected monitor', () => {
  // Window was last on the external monitor (x >= 1440) which is no longer present.
  const state = { bounds: { x: 1600, y: 200, width: 1000, height: 800 } };

  const result = windowState.resolveInitialBounds({
    state,
    displays: [PRIMARY],
    defaults: DEFAULTS,
  });

  assert.deepStrictEqual(result, { width: 980, height: 900 });
});

test('resolveInitialBounds keeps bounds on the correct display when several are connected', () => {
  const state = { bounds: { x: 1600, y: 200, width: 1000, height: 800 } };

  const result = windowState.resolveInitialBounds({
    state,
    displays: [PRIMARY, SECONDARY],
    defaults: DEFAULTS,
  });

  // Fully inside the secondary work area → returned unchanged.
  assert.deepStrictEqual(result, { x: 1600, y: 200, width: 1000, height: 800 });
});

test('resolveInitialBounds enforces the minimum size on a too-small saved window', () => {
  const state = { bounds: { x: 100, y: 100, width: 300, height: 200 } };

  const result = windowState.resolveInitialBounds({ state, displays: [PRIMARY], defaults: DEFAULTS });

  assert.strictEqual(result.width, 720);
  assert.strictEqual(result.height, 680);
  assert.strictEqual(result.x, 100);
  assert.strictEqual(result.y, 100);
});

test('resolveInitialBounds pulls an off-edge window fully back onto the display', () => {
  // Sits partly off the right/bottom of the primary work area but still overlaps enough to be visible.
  const state = { bounds: { x: 1200, y: 700, width: 900, height: 700 } };

  const result = windowState.resolveInitialBounds({ state, displays: [PRIMARY], defaults: DEFAULTS });

  // Clamped so the full window fits inside work area {0,25,1440,875}.
  assert.strictEqual(result.width, 900);
  assert.strictEqual(result.height, 700);
  assert.strictEqual(result.x, 1440 - 900); // 540
  assert.strictEqual(result.y, 25 + 875 - 700); // 200
  assert.ok(result.x >= PRIMARY.workArea.x);
  assert.ok(result.y >= PRIMARY.workArea.y);
});

test('resolveInitialBounds shrinks a window larger than the work area to fit', () => {
  const state = { bounds: { x: 0, y: 25, width: 3000, height: 2000 } };

  const result = windowState.resolveInitialBounds({ state, displays: [PRIMARY], defaults: DEFAULTS });

  assert.strictEqual(result.width, 1440);
  assert.strictEqual(result.height, 875);
  assert.strictEqual(result.x, 0);
  assert.strictEqual(result.y, 25);
});

test('resolveInitialBounds falls back when there are no displays at all', () => {
  const state = { bounds: { x: 100, y: 120, width: 1000, height: 800 } };

  const result = windowState.resolveInitialBounds({ state, displays: [], defaults: DEFAULTS });

  assert.deepStrictEqual(result, { width: 980, height: 900 });
});

test('pickVisibleDisplay requires a real overlap on both axes', () => {
  const barelyOff = { x: 1439, y: 500, width: 1000, height: 700 }; // 1px into primary
  const on = { x: 200, y: 200, width: 800, height: 600 };

  const missOff = windowState.pickVisibleDisplay(barelyOff, [PRIMARY]);
  const hit = windowState.pickVisibleDisplay(on, [PRIMARY]);

  assert.strictEqual(missOff, null);
  assert.strictEqual(hit, PRIMARY);
});

test('clampBounds never returns a window larger than the work area or smaller than the mins', () => {
  const big = windowState.clampBounds(
    { x: -500, y: -500, width: 5000, height: 5000 },
    PRIMARY.workArea,
    { width: 720, height: 680 },
  );
  const tiny = windowState.clampBounds(
    { x: 100, y: 100, width: 10, height: 10 },
    PRIMARY.workArea,
    { width: 720, height: 680 },
  );

  assert.deepStrictEqual(big, { x: 0, y: 25, width: 1440, height: 875 });
  assert.strictEqual(tiny.width, 720);
  assert.strictEqual(tiny.height, 680);
});

test('resolveInitialBounds tolerates missing/garbage arguments without throwing', () => {
  const noArgs = windowState.resolveInitialBounds();
  const garbageState = windowState.resolveInitialBounds({
    state: 'nonsense',
    displays: 'nope',
    defaults: DEFAULTS,
  });

  assert.strictEqual(noArgs.width, windowState.DEFAULT_WIDTH);
  assert.strictEqual(noArgs.height, windowState.DEFAULT_HEIGHT);
  assert.deepStrictEqual(garbageState, { width: 980, height: 900 });
});

test('getInitialWindowOptions restores via injected deps, never touching Electron', () => {
  const fakeScreen = { getAllDisplays: () => [PRIMARY] };
  const state = { bounds: { x: 150, y: 50, width: 1000, height: 800 } };

  const result = windowState.getInitialWindowOptions(DEFAULTS, { screen: fakeScreen, state });

  assert.deepStrictEqual(result, { x: 150, y: 50, width: 1000, height: 800 });
});

test('getInitialWindowOptions degrades to defaults when the screen module blows up', () => {
  const explodingScreen = {
    getAllDisplays: () => {
      throw new Error('screen not ready');
    },
  };
  const state = { bounds: { x: 150, y: 150, width: 1000, height: 800 } };

  const result = windowState.getInitialWindowOptions(DEFAULTS, { screen: explodingScreen, state });

  assert.deepStrictEqual(result, { width: 980, height: 900 });
});
