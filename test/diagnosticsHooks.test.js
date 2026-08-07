'use strict';

// Unit tests for lib/diagnostics/hooks.js — the three wrappers that produce the event-frequency
// counters (IPC channels, DB queries, write-bridge ops).
//
// The critical properties are BEHAVIOURAL TRANSPARENCY and IDEMPOTENCE. These wrappers sit on the
// app's hottest paths, so if one swallowed a return value, dropped a `this`, or double-counted after a
// second install, the diagnostics would either break the app or lie about it. Everything is exercised
// against fakes — no Electron, no database.

const test = require('node:test');
const assert = require('node:assert/strict');

const { patchIpcMain, wrapAppDb, wrapWriteBridge } = require('../lib/diagnostics/hooks');

/** Minimal tracker recording (key, durationMs) pairs. */
function fakeTracker() {
  const calls = [];
  return { calls, count: (key, durationMs) => calls.push([key, durationMs]) };
}

/** Minimal ipcMain stand-in with the registration surface the real one exposes. */
function fakeIpcMain() {
  const listeners = new Map();
  const handlers = new Map();
  return {
    listeners,
    handlers,
    on(channel, listener) {
      listeners.set(channel, listener);
      return this;
    },
    removeListener(channel, listener) {
      if (listeners.get(channel) === listener) listeners.delete(channel);
      return this;
    },
    handle(channel, listener) {
      handlers.set(channel, listener);
    },
  };
}

// ── IPC ──────────────────────────────────────────────────────────────────────────────────────────

test('counts every invocation of a registered ipcMain listener by channel', () => {
  const tracker = fakeTracker();
  const ipc = patchIpcMain(fakeIpcMain(), tracker, { now: () => 0 });

  ipc.on('sqljs', (event, msg) => {
    event.returnValue = `handled:${msg.op}`;
  });
  const dispatch = ipc.listeners.get('sqljs');
  const event = {};
  dispatch(event, { op: 'all' });
  dispatch(event, { op: 'run' });

  assert.equal(event.returnValue, 'handled:run', 'the original listener still runs and still mutates the event');
  assert.deepEqual(tracker.calls.map((c) => c[0]), ['sqljs', 'sqljs']);
});

test('records the handler duration, not just the count', () => {
  const tracker = fakeTracker();
  let clock = 0;
  const ipc = patchIpcMain(fakeIpcMain(), tracker, { now: () => clock });
  ipc.on('slow', () => {
    clock = 12;
  });
  ipc.listeners.get('slow')({});
  assert.deepEqual(tracker.calls, [['slow', 12]]);
});

test('still counts — and still rethrows — when a listener throws', () => {
  const tracker = fakeTracker();
  const ipc = patchIpcMain(fakeIpcMain(), tracker, { now: () => 0 });
  ipc.on('boom', () => {
    throw new Error('kaboom');
  });
  assert.throws(() => ipc.listeners.get('boom')({}), /kaboom/);
  assert.deepEqual(tracker.calls.map((c) => c[0]), ['boom']);
});

test('invoke-style handlers keep their resolved value and are timed across the await', async () => {
  const tracker = fakeTracker();
  const ipc = patchIpcMain(fakeIpcMain(), tracker, { now: () => 0 });
  ipc.handle('relay-fetch', async (_event, url) => ({ ok: true, url }));
  const result = await ipc.handlers.get('relay-fetch')({}, 'https://example.test');
  assert.deepEqual(result, { ok: true, url: 'https://example.test' });
  assert.deepEqual(tracker.calls.map((c) => c[0]), ['relay-fetch']);
});

test('removeListener still finds a wrapped listener', () => {
  const tracker = fakeTracker();
  const ipc = patchIpcMain(fakeIpcMain(), tracker, { now: () => 0 });
  const listener = () => {};
  ipc.on('temp', listener);
  assert.equal(ipc.listeners.size, 1);
  ipc.removeListener('temp', listener);
  assert.equal(ipc.listeners.size, 0, 'the caller only has the ORIGINAL reference — removal must map it');
});

test('patching twice does not double-count', () => {
  const tracker = fakeTracker();
  const ipc = patchIpcMain(fakeIpcMain(), tracker, { now: () => 0 });
  patchIpcMain(ipc, tracker, { now: () => 0 });
  ipc.on('once-only', () => {});
  ipc.listeners.get('once-only')({});
  assert.equal(tracker.calls.length, 1);
});

test('a non-function listener is passed straight through', () => {
  const tracker = fakeTracker();
  const ipc = patchIpcMain(fakeIpcMain(), tracker, { now: () => 0 });
  assert.doesNotThrow(() => ipc.on('weird', undefined));
});

// ── DB ───────────────────────────────────────────────────────────────────────────────────────────

test('counts DB queries by literal-free SQL shape and returns the original result', () => {
  const tracker = fakeTracker();
  const appdb = { handle: (msg) => ({ rows: [{ n: msg.op }] }) };
  wrapAppDb(appdb, tracker, { now: () => 0 });

  const out = appdb.handle({ op: 'all', sql: "SELECT * FROM people WHERE email = 'ada@example.com'" });
  assert.deepEqual(out, { rows: [{ n: 'all' }] });
  assert.equal(tracker.calls[0][0], "SELECT * FROM people WHERE email = '?'");
  assert.ok(!tracker.calls[0][0].includes('ada@example.com'), 'the address must never reach the tracker');
});

test('two calls with different literals collapse into one bucket', () => {
  const tracker = fakeTracker();
  const appdb = { handle: () => ({ rows: [] }) };
  wrapAppDb(appdb, tracker, { now: () => 0 });
  appdb.handle({ op: 'all', sql: 'SELECT * FROM people WHERE id = 1' });
  appdb.handle({ op: 'all', sql: 'SELECT * FROM people WHERE id = 2' });
  assert.equal(tracker.calls[0][0], tracker.calls[1][0]);
});

test('a SQL-less op (begin/commit) is still counted, by op name', () => {
  const tracker = fakeTracker();
  const appdb = { handle: () => ({ ok: true }) };
  wrapAppDb(appdb, tracker, { now: () => 0 });
  appdb.handle({ op: 'commit' });
  assert.equal(tracker.calls[0][0], '(commit)');
});

test('wrapping appdb twice does not double-count', () => {
  const tracker = fakeTracker();
  const appdb = { handle: () => ({}) };
  wrapAppDb(appdb, tracker, { now: () => 0 });
  wrapAppDb(appdb, tracker, { now: () => 0 });
  appdb.handle({ op: 'all', sql: 'SELECT 1' });
  assert.equal(tracker.calls.length, 1);
});

// ── Write bridge ─────────────────────────────────────────────────────────────────────────────────

test('counts write-bridge ops by name and passes arguments + result through', async () => {
  const tracker = fakeTracker();
  const seen = [];
  const bridge = {
    forwardWrite: (op, input) => {
      seen.push([op, input]);
      return Promise.resolve({ ok: true });
    },
  };
  wrapWriteBridge(bridge, tracker);

  await bridge.forwardWrite('createFriend', { name: 'Ada' });
  await bridge.forwardWrite('createFriend', { name: 'Grace' });
  await bridge.forwardWrite('updateFriend', { id: 'p1' });

  assert.deepEqual(tracker.calls.map((c) => c[0]), ['createFriend', 'createFriend', 'updateFriend']);
  assert.deepEqual(seen[0], ['createFriend', { name: 'Ada' }], 'the input reaches the real bridge untouched');
  assert.ok(!JSON.stringify(tracker.calls).includes('Ada'), 'only the OP NAME is counted — never the payload');
});

test('wrapping the write bridge twice does not double-count', () => {
  const tracker = fakeTracker();
  const bridge = { forwardWrite: () => Promise.resolve({ ok: true }) };
  wrapWriteBridge(bridge, tracker);
  wrapWriteBridge(bridge, tracker);
  bridge.forwardWrite('createFriend', {});
  assert.equal(tracker.calls.length, 1);
});
