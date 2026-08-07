'use strict';

// The three instrumentation hooks that give the diagnostics its event-frequency counters. Each takes
// the object to instrument and a `tracker` ({ count(key, durationMs) }) so the wrapping behaviour can
// be unit-tested against fakes — no Electron, no DB, no write bridge needed.
//
// All three are WRAPPERS applied at boot rather than call-site edits. That is a deliberate trade: it
// keeps this feature to a handful of additive lines in main.js (which another agent is editing
// concurrently), and it means a channel or query added later is instrumented automatically instead of
// being silently missed.
//
// Each is idempotent — re-wrapping an already-wrapped target is a no-op — because a double wrap would
// double-count and quietly corrupt the very numbers this exists to trust.

const { safeKey, createSqlShaper } = require('./redact');

/** Registration methods that take (channel, listener) and deliver messages. */
const LISTENER_METHODS = ['on', 'once', 'addListener', 'prependListener', 'prependOnceListener'];
/** Methods that take (channel, listener) and REMOVE a previously registered listener. */
const REMOVE_METHODS = ['removeListener', 'off'];
/** Invoke-style registration methods (the listener's return value is the reply). */
const HANDLE_METHODS = ['handle', 'handleOnce'];

/**
 * Patch ipcMain so every registered listener is counted and timed by channel.
 *
 * Must run BEFORE the app registers its handlers, since it patches REGISTRATION rather than dispatch.
 * The `sqljs` channel is the one to watch: every app-view DB read structured-clones its result set
 * across the contextBridge (V8 ValueSerializer/ValueDeserializer dominated past profiles), so a high
 * rate there is the fingerprint of a renderer that is re-reading everything in a loop.
 *
 * @param {object} ipcMain
 * @param {{ count: (key: string, durationMs?: number) => void }} tracker
 * @param {{ now?: () => number }} [opts]
 * @returns {object} the same ipcMain, patched
 */
function patchIpcMain(ipcMain, tracker, { now = () => performance.now() } = {}) {
  if (!ipcMain || ipcMain.__dunbarProfiled) return ipcMain;
  Object.defineProperty(ipcMain, '__dunbarProfiled', { value: true, enumerable: false, configurable: true });

  // Original listener → wrapped listener, so removeListener()/off() can still find their target.
  const wrappers = new WeakMap();

  for (const method of LISTENER_METHODS) {
    if (typeof ipcMain[method] !== 'function') continue;
    const original = ipcMain[method].bind(ipcMain);
    ipcMain[method] = function patchedListenerRegistration(channel, listener) {
      if (typeof listener !== 'function') return original(channel, listener);
      const key = safeKey(channel);
      const wrapped = function profiledIpcListener(...args) {
        const t0 = now();
        try {
          return listener.apply(this, args);
        } finally {
          tracker.count(key, now() - t0);
        }
      };
      wrappers.set(listener, wrapped);
      return original(channel, wrapped);
    };
  }

  for (const method of REMOVE_METHODS) {
    if (typeof ipcMain[method] !== 'function') continue;
    const original = ipcMain[method].bind(ipcMain);
    ipcMain[method] = function patchedListenerRemoval(channel, listener) {
      return original(channel, wrappers.get(listener) || listener);
    };
  }

  for (const method of HANDLE_METHODS) {
    if (typeof ipcMain[method] !== 'function') continue;
    const original = ipcMain[method].bind(ipcMain);
    ipcMain[method] = function patchedHandleRegistration(channel, listener) {
      if (typeof listener !== 'function') return original(channel, listener);
      const key = safeKey(channel);
      // `handle` already contracts to return a promise, so awaiting here is observationally identical
      // while letting us time the whole async handler instead of only its synchronous prologue.
      return original(channel, async function profiledIpcHandler(...args) {
        const t0 = now();
        try {
          return await listener.apply(this, args);
        } finally {
          tracker.count(key, now() - t0);
        }
      });
    };
  }

  return ipcMain;
}

/**
 * Wrap `appdb.handle` — the single funnel every app-view SQL statement passes through — so each
 * statement is counted and timed by literal-free SQL shape. Mutating the module export is deliberate:
 * every caller reaches `handle` by property access, so one assignment instruments all of them.
 *
 * @param {{ handle: Function }} appdb
 * @param {{ count: (key: string, durationMs?: number) => void }} tracker
 * @param {{ now?: () => number }} [opts]
 */
function wrapAppDb(appdb, tracker, { now = () => performance.now() } = {}) {
  if (!appdb || typeof appdb.handle !== 'function' || appdb.handle.__dunbarProfiled) return appdb;
  const original = appdb.handle;
  const shape = createSqlShaper();
  const profiled = function profiledHandle(msg) {
    const t0 = now();
    try {
      return original.call(appdb, msg);
    } finally {
      const sql = msg && msg.sql;
      const key = typeof sql === 'string' && sql !== '' ? shape(sql) : `(${safeKey(msg && msg.op, 24)})`;
      tracker.count(key, now() - t0);
    }
  };
  profiled.__dunbarProfiled = true;
  appdb.handle = profiled;
  return appdb;
}

/**
 * Wrap `mcpWriteBridge.forwardWrite` to count write-bridge ops by name (createFriend, updateFriend,
 * applyContactPhoto, …).
 *
 * This is the row-creation counter the duplicate-creation bug needed. The Contacts self-update poll
 * routes every new or edited card through this bridge, so a `createFriend` count that stays high pass
 * after pass IS that bug — recorded without touching lib/selfUpdatePoll.js.
 *
 * @param {{ forwardWrite: Function }} bridge
 * @param {{ count: (key: string, durationMs?: number) => void }} tracker
 */
function wrapWriteBridge(bridge, tracker) {
  if (!bridge || typeof bridge.forwardWrite !== 'function' || bridge.forwardWrite.__dunbarProfiled) return bridge;
  const original = bridge.forwardWrite;
  const profiled = function profiledForwardWrite(op, input) {
    tracker.count(safeKey(op, 48));
    return original(op, input);
  };
  profiled.__dunbarProfiled = true;
  bridge.forwardWrite = profiled;
  return bridge;
}

module.exports = { patchIpcMain, wrapAppDb, wrapWriteBridge };
