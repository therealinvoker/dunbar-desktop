'use strict';

// Unit tests for the AUTOMATIC per-person Contacts write-back scheduler (lib/autoWriteback):
//   * trailing debounce coalesces a burst of triggers for one person into a SINGLE run,
//   * the cached-auth gate never spawns the auth helper on the hot path (and short-circuits when
//     the cached status isn't 'authorized'), only falling back to a real spawn when 'unknown',
//   * single-flight: triggers arriving mid-run collapse into exactly one follow-up run,
//   * a 'busy' result reschedules so the edit still lands.
// All effects are injected (fake clock + fake run/auth), so it runs under plain `node --test`.

const test = require('node:test');
const assert = require('node:assert');

const { createAutoWriteback } = require('../lib/autoWriteback');

// A controllable clock so debounce timers fire only when the test says so.
function fakeClock() {
  let seq = 1;
  const timers = new Map();
  return {
    set: (fn) => {
      const id = seq++;
      timers.set(id, fn);
      return id;
    },
    clear: (id) => {
      timers.delete(id);
    },
    flush: () => {
      const fns = [...timers.values()];
      timers.clear();
      for (const fn of fns) fn();
    },
    pending: () => timers.size,
  };
}

// Let queued microtasks (the async execute() body) settle.
const settle = () => new Promise((resolve) => setImmediate(resolve));

test('debounce coalesces a burst of triggers for one person into a single run', async () => {
  const clock = fakeClock();
  let runCalls = 0;
  const aw = createAutoWriteback({
    run: async () => {
      runCalls += 1;
      return { updated: 1 };
    },
    isEnabled: () => true,
    getCachedAuthStatus: () => 'authorized',
    setTimeoutImpl: clock.set,
    clearTimeoutImpl: clock.clear,
  });

  aw.schedule('p1');
  aw.schedule('p1');
  aw.schedule('p1');
  assert.strictEqual(clock.pending(), 1, 'only one trailing timer should be pending for the key');

  clock.flush();
  await settle();

  assert.strictEqual(runCalls, 1, 'three rapid triggers should produce exactly one run');
});

test('cached authorized status runs WITHOUT spawning the auth-status helper (hot path)', async () => {
  const clock = fakeClock();
  let runCalls = 0;
  let authSpawns = 0;
  const aw = createAutoWriteback({
    run: async () => {
      runCalls += 1;
      return { updated: 1 };
    },
    isEnabled: () => true,
    getCachedAuthStatus: () => 'authorized',
    getAuthStatus: async () => {
      authSpawns += 1;
      return 'authorized';
    },
    setTimeoutImpl: clock.set,
    clearTimeoutImpl: clock.clear,
  });

  aw.schedule('p1');
  clock.flush();
  await settle();

  assert.strictEqual(runCalls, 1, 'run should proceed on cached authorization');
  assert.strictEqual(authSpawns, 0, 'no auth-status spawn on the hot path');
});

test('cached non-authorized status short-circuits without spawn or run', async () => {
  const clock = fakeClock();
  let runCalls = 0;
  let authSpawns = 0;
  const aw = createAutoWriteback({
    run: async () => {
      runCalls += 1;
      return { updated: 1 };
    },
    isEnabled: () => true,
    getCachedAuthStatus: () => 'denied',
    getAuthStatus: async () => {
      authSpawns += 1;
      return 'authorized';
    },
    setTimeoutImpl: clock.set,
    clearTimeoutImpl: clock.clear,
  });

  aw.schedule('p1');
  clock.flush();
  await settle();

  assert.strictEqual(runCalls, 0, 'denied cached auth must not run');
  assert.strictEqual(authSpawns, 0, 'denied cached auth must not fall back to a spawn');
});

test('unknown cached status falls back to a real auth spawn once', async () => {
  const clock = fakeClock();
  let runCalls = 0;
  let authSpawns = 0;
  const aw = createAutoWriteback({
    run: async () => {
      runCalls += 1;
      return { updated: 1 };
    },
    isEnabled: () => true,
    getCachedAuthStatus: () => 'unknown',
    getAuthStatus: async () => {
      authSpawns += 1;
      return 'authorized';
    },
    setTimeoutImpl: clock.set,
    clearTimeoutImpl: clock.clear,
  });

  aw.schedule('p1');
  clock.flush();
  await settle();

  assert.strictEqual(authSpawns, 1, 'unknown status should trigger exactly one fallback spawn');
  assert.strictEqual(runCalls, 1, 'run should proceed once the fallback confirms authorization');
});

test('disabled toggle no-ops', async () => {
  const clock = fakeClock();
  let runCalls = 0;
  const aw = createAutoWriteback({
    run: async () => {
      runCalls += 1;
      return { updated: 1 };
    },
    isEnabled: () => false,
    getCachedAuthStatus: () => 'authorized',
    setTimeoutImpl: clock.set,
    clearTimeoutImpl: clock.clear,
  });

  aw.schedule('p1');
  clock.flush();
  await settle();

  assert.strictEqual(runCalls, 0, 'a disabled feature must never run');
});

test('single-flight: triggers during an in-flight run collapse into one follow-up', async () => {
  const clock = fakeClock();
  let runCalls = 0;
  const resolvers = [];
  const aw = createAutoWriteback({
    run: () => {
      runCalls += 1;
      return new Promise((resolve) => resolvers.push(resolve));
    },
    isEnabled: () => true,
    getCachedAuthStatus: () => 'authorized',
    setTimeoutImpl: clock.set,
    clearTimeoutImpl: clock.clear,
  });

  // Start run #1 (stays in flight until we resolve it).
  aw.schedule('p1');
  clock.flush();
  await settle();
  assert.strictEqual(runCalls, 1, 'first run started');

  // Two more triggers arrive WHILE run #1 is in flight — must not start concurrent runs.
  aw.schedule('p1');
  clock.flush();
  await settle();
  aw.schedule('p1');
  clock.flush();
  await settle();
  assert.strictEqual(runCalls, 1, 'no concurrent run while one is in flight');

  // Finish run #1 → exactly one follow-up should be scheduled for the pending edits.
  resolvers[0]({ updated: 1 });
  await settle();
  assert.strictEqual(clock.pending(), 1, 'one follow-up run scheduled after the in-flight run settles');

  clock.flush();
  await settle();
  assert.strictEqual(runCalls, 2, 'the batched mid-run edits produce exactly one follow-up run');
  if (resolvers[1]) resolvers[1]({ updated: 0 });
  await settle();
});

test("a 'busy' result reschedules so the edit still lands", async () => {
  const clock = fakeClock();
  let runCalls = 0;
  const aw = createAutoWriteback({
    run: async () => {
      runCalls += 1;
      return runCalls === 1 ? { skipped: 'busy' } : { updated: 1 };
    },
    isEnabled: () => true,
    getCachedAuthStatus: () => 'authorized',
    setTimeoutImpl: clock.set,
    clearTimeoutImpl: clock.clear,
  });

  aw.schedule('p1');
  clock.flush();
  await settle();
  assert.strictEqual(runCalls, 1, 'first pass ran and reported busy');
  assert.strictEqual(clock.pending(), 1, 'busy should reschedule a retry');

  clock.flush();
  await settle();
  assert.strictEqual(runCalls, 2, 'the retry runs the pass again');
});
