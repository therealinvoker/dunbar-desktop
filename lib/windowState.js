'use strict';

// Remember the main window's size, position, and maximized/fullscreen state across launches.
//
// WHY THIS EXISTS: the window used to open at a hardcoded 980×900, centered, every single time —
// re-sizing it was a chore you paid on every launch. We persist the *normal* (restore) bounds plus
// a maximized/fullscreen flag to a small JSON file in userData and re-apply them next time.
//
// TWO HARD RULES (mirroring lib/phoneBackup.js):
//   1. Never throw. A corrupt/missing state file, a read-only userData dir, or a disconnected monitor
//      must degrade to "open at the default 980×900, centered" — never block window creation.
//   2. Store the RESTORE geometry, never the maximized frame. When maximized we capture
//      `getNormalBounds()` so un-maximizing lands back at the user's real window size.
//
// The pure geometry math (validation, visible-display clamping, min-size enforcement) is factored into
// exported functions so it can be unit-tested without Electron or a real BrowserWindow. `electron` is
// required lazily inside the impure functions because `screen` is only available after `app` is ready.

const fs = require('node:fs');
const path = require('node:path');

/** File under userData that holds the persisted window state. */
const STATE_FILE = 'window-state.json';

/** Defaults must match createWindow()'s original hardcoded chrome so a fresh install is unchanged. */
const DEFAULT_WIDTH = 980;
const DEFAULT_HEIGHT = 900;
const DEFAULT_MIN_WIDTH = 720;
const DEFAULT_MIN_HEIGHT = 680;

// How much of the window must overlap a display's work area (in both axes) for its saved position to
// still count as "on-screen". Requiring a solid strip — not a single pixel — means a window parked on
// a now-disconnected monitor won't reopen as an unreachable sliver at the screen edge.
const MIN_VISIBLE_PX = 48;

/** Debounce for resize/move persistence — dragging fires these continuously; save when it settles. */
const SAVE_DEBOUNCE_MS = 400;

// ── Pure helpers (no Electron; unit-tested in test/windowState.test.js) ─────────────────────────────

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function toFiniteOr(value, fallback) {
  return isFiniteNumber(value) ? value : fallback;
}

/** True only for a fully-specified, positively-sized rectangle. */
function isValidBounds(bounds) {
  return (
    !!bounds &&
    typeof bounds === 'object' &&
    isFiniteNumber(bounds.x) &&
    isFiniteNumber(bounds.y) &&
    isFiniteNumber(bounds.width) &&
    isFiniteNumber(bounds.height) &&
    bounds.width > 0 &&
    bounds.height > 0
  );
}

/** Parse persisted JSON, returning null (never throwing) on any malformed input. */
function parseState(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * Coerce arbitrary parsed input into the canonical shape the rest of the module relies on. Bad or
 * missing bounds collapse to null; the flags default to false. Always returns an object.
 */
function normalizeState(raw) {
  const empty = { bounds: null, isMaximized: false, isFullScreen: false };
  if (!raw || typeof raw !== 'object') return empty;
  const b = raw.bounds;
  const bounds = isValidBounds(b) ? { x: b.x, y: b.y, width: b.width, height: b.height } : null;
  return {
    bounds,
    isMaximized: raw.isMaximized === true,
    isFullScreen: raw.isFullScreen === true,
  };
}

/**
 * Pick the display whose work area the saved bounds most overlaps, requiring at least MIN_VISIBLE_PX
 * of overlap on BOTH axes. Returns null when the bounds aren't meaningfully visible on any display
 * (e.g. they were saved on a monitor that's since been unplugged).
 */
function pickVisibleDisplay(bounds, displays) {
  const list = Array.isArray(displays) ? displays : [];
  let best = null;
  let bestArea = -1;
  for (const display of list) {
    const wa = display && display.workArea;
    if (!wa || !isValidBounds(wa)) continue;
    const overlapW = Math.min(bounds.x + bounds.width, wa.x + wa.width) - Math.max(bounds.x, wa.x);
    const overlapH = Math.min(bounds.y + bounds.height, wa.y + wa.height) - Math.max(bounds.y, wa.y);
    if (overlapW >= MIN_VISIBLE_PX && overlapH >= MIN_VISIBLE_PX) {
      const area = overlapW * overlapH;
      if (area > bestArea) {
        bestArea = area;
        best = display;
      }
    }
  }
  return best;
}

/**
 * Fit `bounds` inside `workArea`: never larger than the work area, never smaller than the mins, and
 * repositioned so the whole window sits on-screen. All results are integers (Electron wants integers).
 */
function clampBounds(bounds, workArea, minSize) {
  const minW = Math.max(1, toFiniteOr(minSize && minSize.width, DEFAULT_MIN_WIDTH));
  const minH = Math.max(1, toFiniteOr(minSize && minSize.height, DEFAULT_MIN_HEIGHT));
  const width = Math.round(Math.max(minW, Math.min(bounds.width, workArea.width)));
  const height = Math.round(Math.max(minH, Math.min(bounds.height, workArea.height)));
  // The furthest top-left corner that still keeps the window fully inside the work area. Guard against
  // a work area smaller than the min size by never letting max drop below the work area's origin.
  const maxX = Math.max(workArea.x, workArea.x + workArea.width - width);
  const maxY = Math.max(workArea.y, workArea.y + workArea.height - height);
  const x = Math.round(Math.min(Math.max(bounds.x, workArea.x), maxX));
  const y = Math.round(Math.min(Math.max(bounds.y, workArea.y), maxY));
  return { x, y, width, height };
}

/**
 * The heart of restore: turn persisted state + the current display layout into the geometry to pass to
 * BrowserWindow. Returns `{ width, height }` (centered, no x/y) whenever there's no usable saved
 * position, or `{ width, height, x, y }` clamped onto a visible display when there is. Pure.
 *
 * @param {{ state:object, displays:Array, defaults:object }} params
 */
function resolveInitialBounds({ state, displays, defaults } = {}) {
  const d = defaults || {};
  const minW = Math.max(1, toFiniteOr(d.minWidth, DEFAULT_MIN_WIDTH));
  const minH = Math.max(1, toFiniteOr(d.minHeight, DEFAULT_MIN_HEIGHT));
  const fallback = {
    width: Math.max(toFiniteOr(d.width, DEFAULT_WIDTH), minW),
    height: Math.max(toFiniteOr(d.height, DEFAULT_HEIGHT), minH),
  };

  const normalized = normalizeState(state);
  if (!normalized.bounds) return fallback;

  // Enforce the min size on the saved geometry before checking visibility, so a tiny corrupt save
  // can't sneak a sub-minimum window onto a display.
  const wanted = {
    x: normalized.bounds.x,
    y: normalized.bounds.y,
    width: Math.max(normalized.bounds.width, minW),
    height: Math.max(normalized.bounds.height, minH),
  };

  const display = pickVisibleDisplay(wanted, displays);
  if (!display) return fallback;

  const clamped = clampBounds(wanted, display.workArea, { width: minW, height: minH });
  return { width: clamped.width, height: clamped.height, x: clamped.x, y: clamped.y };
}

// ── Impure surface (touches Electron / the filesystem; every path guarded) ──────────────────────────

/** Absolute path to the state file in userData. Requires electron lazily (needs a ready `app`). */
function stateFilePath() {
  const { app } = require('electron');
  return path.join(app.getPath('userData'), STATE_FILE);
}

/** Read + normalize persisted state. Any IO/parse failure degrades to the empty state (never throws). */
function readState(file) {
  try {
    return normalizeState(parseState(fs.readFileSync(file, 'utf8')));
  } catch {
    return { bounds: null, isMaximized: false, isFullScreen: false };
  }
}

/** Best-effort persist. A full disk or read-only dir is logged and swallowed, never thrown. */
function writeState(file, state, log = console) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(state));
  } catch (err) {
    log.warn(`[window] could not save window state: ${(err && err.message) || err}`);
  }
}

/**
 * Snapshot the window's *restore* geometry + flags. Uses getNormalBounds() so a maximized/fullscreen
 * window still records the size it will return to. Returns null for a destroyed/invalid window.
 */
function captureState(win) {
  try {
    if (!win || win.isDestroyed()) return null;
    const isMaximized = win.isMaximized();
    const isFullScreen = win.isFullScreen();
    const b = win.getNormalBounds();
    if (!isValidBounds(b)) return { bounds: null, isMaximized, isFullScreen };
    return {
      bounds: { x: b.x, y: b.y, width: b.width, height: b.height },
      isMaximized,
      isFullScreen,
    };
  } catch {
    return null;
  }
}

/**
 * Compute the width/height/x/y to spread into `new BrowserWindow(...)`. Reads persisted state and the
 * live display layout, then delegates to the pure `resolveInitialBounds`. Never throws — a failure
 * anywhere yields the centered defaults.
 *
 * @param {{width?:number,height?:number,minWidth?:number,minHeight?:number}} defaults
 * @param {{screen?:object,file?:string,state?:object}} [deps] injection seam for tests
 */
function getInitialWindowOptions(defaults = {}, deps = {}) {
  try {
    const screen = deps.screen || require('electron').screen;
    // Resolve the file (which needs a ready Electron `app`) ONLY when we actually have to read it —
    // an injected `state` (tests) must never force an Electron lookup.
    const state = deps.state || readState(deps.file || stateFilePath());
    let displays = [];
    try {
      displays = screen.getAllDisplays();
    } catch {
      displays = [];
    }
    return resolveInitialBounds({ state, displays, defaults });
  } catch {
    const minW = Math.max(1, toFiniteOr(defaults.minWidth, DEFAULT_MIN_WIDTH));
    const minH = Math.max(1, toFiniteOr(defaults.minHeight, DEFAULT_MIN_HEIGHT));
    return {
      width: Math.max(toFiniteOr(defaults.width, DEFAULT_WIDTH), minW),
      height: Math.max(toFiniteOr(defaults.height, DEFAULT_HEIGHT), minH),
    };
  }
}

/**
 * Wire a window up for persistence: re-apply the saved maximized/fullscreen state (geometry was
 * already applied via getInitialWindowOptions), then debounce-save on resize/move and save
 * immediately on maximize/unmaximize, fullscreen enter/leave, and close. Never throws.
 *
 * @param {BrowserWindow} win
 * @param {{file?:string,log?:Console,debounceMs?:number,state?:object}} [opts]
 * @returns {{persist:Function}} handle mainly for tests
 */
function manage(win, opts = {}) {
  const log = opts.log || console;
  const debounceMs = isFiniteNumber(opts.debounceMs) ? opts.debounceMs : SAVE_DEBOUNCE_MS;
  let file = opts.file || null;
  const resolveFile = () => {
    if (!file) file = stateFilePath();
    return file;
  };

  const saved = opts.state || (() => {
    try {
      return readState(resolveFile());
    } catch {
      return { bounds: null, isMaximized: false, isFullScreen: false };
    }
  })();

  // Restore maximized / fullscreen on launch. Fullscreen wins if somehow both were set.
  try {
    if (saved.isFullScreen) win.setFullScreen(true);
    else if (saved.isMaximized) win.maximize();
  } catch (err) {
    log.warn(`[window] could not restore maximized/fullscreen: ${(err && err.message) || err}`);
  }

  let timer = null;
  const clearTimer = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  };
  const persist = () => {
    try {
      const state = captureState(win);
      if (state) writeState(resolveFile(), state, log);
    } catch (err) {
      log.warn(`[window] window-state save skipped: ${(err && err.message) || err}`);
    }
  };
  const persistDebounced = () => {
    clearTimer();
    timer = setTimeout(() => {
      timer = null;
      persist();
    }, debounceMs);
  };

  try {
    win.on('resize', persistDebounced);
    win.on('move', persistDebounced);
    win.on('maximize', persist);
    win.on('unmaximize', persist);
    win.on('enter-full-screen', persist);
    win.on('leave-full-screen', persist);
    win.on('close', () => {
      clearTimer();
      persist();
    });
  } catch (err) {
    log.warn(`[window] could not attach window-state listeners: ${(err && err.message) || err}`);
  }

  return { persist };
}

module.exports = {
  STATE_FILE,
  DEFAULT_WIDTH,
  DEFAULT_HEIGHT,
  DEFAULT_MIN_WIDTH,
  DEFAULT_MIN_HEIGHT,
  MIN_VISIBLE_PX,
  SAVE_DEBOUNCE_MS,
  // pure
  isValidBounds,
  parseState,
  normalizeState,
  pickVisibleDisplay,
  clampBounds,
  resolveInitialBounds,
  // impure
  stateFilePath,
  readState,
  writeState,
  captureState,
  getInitialWindowOptions,
  manage,
};
