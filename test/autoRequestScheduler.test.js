'use strict';

// Tests for lib/autoRequestScheduler.js — the background trigger for the automatic Assistant pass.
//
// The scheduler's whole job is deciding WHEN a pass may start, so these tests are about the three ways
// a trigger layer causes damage: firing while the database is being replaced, firing on top of itself,
// and — the one that would be visible to the user's friends — reaching around the eligibility gates and
// causing a stampede. The last is asserted by wiring the REAL selection logic behind the scheduler, so
// the test fails if anyone ever gives the scheduler its own idea of who is eligible.

const test = require('node:test');
const assert = require('node:assert');

const { createAutoRequestScheduler, DEFAULT_INTERVAL_MS, DEFAULT_LAUNCH_DELAY_MS } = require('../lib/autoRequestScheduler');
const { selectAutoRequestTargets, resolveWatermark, DAY_MS } = require('../lib/autoInfoRequest');

/**
 * A controllable stand-in for setTimeout: timers only fire when the test advances the clock, so the
 * cadence is asserted deterministically rather than by sleeping.
 */
function fakeClock() {
  let nextId = 1;
  const pending = new Map();
  return {
    setTimeoutImpl(fn, delayMs) {
      const id = nextId++;
      pending.set(id, { fn, at: delayMs });
      return id;
    },
    clearTimeoutImpl(id) {
      pending.delete(id);
    },
    /** Fire every timer currently armed (each arms at most one successor). */
    async fireDue() {
      const due = [...pending.entries()];
      pending.clear();
      for (const [, t] of due) await t.fn();
      // Let the promise chain inside arm() settle so the successor timer is registered.
      await new Promise((r) => setImmediate(r));
    },
    get armed() {
      return pending.size;
    },
    delays() {
      return [...pending.values()].map((t) => t.at);
    },
  };
}

// ── The launch + interval cadence ─────────────────────────────────────────────────────────────────

test('scheduler: nothing runs until start()', async () => {
  const clock = fakeClock();
  let passes = 0;
  const s = createAutoRequestScheduler({
    runPass: async () => { passes += 1; },
    ...clock,
  });

  assert.strictEqual(clock.armed, 0, 'no timer armed before start');
  const res = await s.trigger('manual');
  assert.deepStrictEqual(res, { ran: false, skipped: 'stopped' });
  assert.strictEqual(passes, 0);
});

test('scheduler: runs once shortly after launch, then on the backstop interval', async () => {
  const clock = fakeClock();
  const reasons = [];
  const s = createAutoRequestScheduler({
    runPass: async (reason) => { reasons.push(reason); },
    ...clock,
  });

  s.start();
  assert.deepStrictEqual(clock.delays(), [DEFAULT_LAUNCH_DELAY_MS], 'first pass is the launch delay');

  await clock.fireDue();
  assert.strictEqual(reasons.length, 1, 'the launch pass ran');
  assert.deepStrictEqual(clock.delays(), [DEFAULT_INTERVAL_MS], 're-armed at the backstop interval');

  await clock.fireDue();
  await clock.fireDue();
  assert.strictEqual(reasons.length, 3, 'the interval keeps firing');
  assert.deepStrictEqual(clock.delays(), [DEFAULT_INTERVAL_MS]);
});

test('scheduler: the interval is RE-ARMED only after a pass settles, so passes cannot stack', async () => {
  // A pass slower than the interval must degrade to back-to-back passes, never to an unbounded pile of
  // timers all firing into the same code.
  const clock = fakeClock();
  let release;
  let started = 0;
  const s = createAutoRequestScheduler({
    runPass: () => {
      started += 1;
      return new Promise((r) => { release = r; });
    },
    ...clock,
  });

  s.start();
  await clock.fireDue();
  assert.strictEqual(started, 1);
  assert.strictEqual(clock.armed, 0, 'no successor is armed while the pass is still running');

  release();
  await new Promise((r) => setImmediate(r));
  assert.strictEqual(clock.armed, 1, 'the successor arms once the pass settles');
});

test('scheduler: stop() drops the armed timer and refuses further passes', async () => {
  const clock = fakeClock();
  let passes = 0;
  const s = createAutoRequestScheduler({ runPass: async () => { passes += 1; }, ...clock });

  s.start();
  s.stop();

  assert.strictEqual(clock.armed, 0);
  assert.deepStrictEqual(await s.trigger('manual'), { ran: false, skipped: 'stopped' });
  assert.strictEqual(passes, 0);
});

// ── Mid-hydration interlock ───────────────────────────────────────────────────────────────────────

test('scheduler: a pass NEVER starts while the database is being replaced', async () => {
  const clock = fakeClock();
  let passes = 0;
  let hydrating = true;
  const s = createAutoRequestScheduler({
    runPass: async () => { passes += 1; },
    isPaused: () => hydrating,
    ...clock,
  });
  s.start();

  const blocked = await s.trigger('post-sync');
  assert.deepStrictEqual(blocked, { ran: false, skipped: 'paused' });
  assert.strictEqual(passes, 0, 'nothing ran mid-hydration');

  hydrating = false;
  const allowed = await s.trigger('post-sync');
  assert.deepStrictEqual(allowed, { ran: true });
  assert.strictEqual(passes, 1, 'and it runs once the hydrate is done');
});

test('scheduler: a pass skipped for hydration retries sooner than a full interval', async () => {
  // A sync must not cost a whole cycle — otherwise the "I got home and it just happened" case waits
  // up to the full backstop interval.
  const clock = fakeClock();
  let hydrating = true;
  const s = createAutoRequestScheduler({
    runPass: async () => {},
    isPaused: () => hydrating,
    pausedRetryMs: 30_000,
    ...clock,
  });

  s.start();
  await clock.fireDue(); // launch pass — skipped, hydration in flight

  assert.deepStrictEqual(clock.delays(), [30_000], 're-armed on the short retry');

  hydrating = false;
  await clock.fireDue();
  assert.deepStrictEqual(clock.delays(), [DEFAULT_INTERVAL_MS], 'back to the normal interval');
});

// ── Single flight ─────────────────────────────────────────────────────────────────────────────────

test('scheduler: SINGLE FLIGHT — the interval firing under a long pass does not start a second', async () => {
  const clock = fakeClock();
  let started = 0;
  let release;
  const s = createAutoRequestScheduler({
    runPass: () => {
      started += 1;
      return new Promise((r) => { release = r; });
    },
    ...clock,
  });
  s.start();

  const first = s.trigger('post-sync');
  await new Promise((r) => setImmediate(r));
  assert.strictEqual(started, 1);

  // Everything that could plausibly fire during a long send batch.
  const overlapping = await Promise.all([
    s.trigger('interval'),
    s.trigger('post-sync'),
    s.notifySyncHydrated({ newPeople: 5 }),
  ]);

  for (const res of overlapping) {
    assert.deepStrictEqual(res, { ran: false, skipped: 'in-flight' });
  }
  assert.strictEqual(started, 1, 'still exactly one pass');

  release();
  await first;
  assert.strictEqual(s.stats().overlapped, 3, 'each overlap was counted, not silently dropped');

  // And once it settles, a new pass is allowed again (released so this test can't hang on it).
  const second = s.trigger('interval');
  await new Promise((r) => setImmediate(r));
  assert.strictEqual(started, 2, 'the latch reopened');
  release();
  assert.deepStrictEqual(await second, { ran: true });
});

// ── The post-sync trigger ─────────────────────────────────────────────────────────────────────────

test('post-sync trigger: a sync that brought new contacts DOES invoke the pass', async () => {
  const clock = fakeClock();
  const reasons = [];
  const s = createAutoRequestScheduler({
    runPass: async (reason) => { reasons.push(reason); },
    ...clock,
  });
  s.start();

  const res = await s.notifySyncHydrated({ newPeople: 3 });

  assert.deepStrictEqual(res, { ran: true });
  assert.deepStrictEqual(reasons, ['post-sync'], 'this is the trigger that delivers "I got home"');
});

test('post-sync trigger: a routine zero-delta reconcile does NOT run a pass', async () => {
  // The phone calls home on every foreground. Running a pass (and a provider probe) each time would be
  // pure waste, and the backstop timer already covers anything the delta check misses.
  const clock = fakeClock();
  let passes = 0;
  const s = createAutoRequestScheduler({ runPass: async () => { passes += 1; }, ...clock });
  s.start();

  assert.deepStrictEqual(await s.notifySyncHydrated({ newPeople: 0 }), { ran: false, skipped: 'no-new-people' });
  assert.deepStrictEqual(await s.notifySyncHydrated({}), { ran: false, skipped: 'no-new-people' });
  assert.strictEqual(passes, 0);
});

// ── Robustness: a failing pass must not stop or spin the cadence ──────────────────────────────────

test('scheduler: a throwing pass is logged, does not propagate, and does not stop the cadence', async () => {
  // The missing-mint-hook case reaches the scheduler as an ordinary completed pass, but a genuine bug
  // must not take the timer down with it or turn into a retry storm.
  const clock = fakeClock();
  const logs = [];
  let calls = 0;
  const s = createAutoRequestScheduler({
    runPass: async () => {
      calls += 1;
      throw new Error('boom');
    },
    log: (m) => logs.push(m),
    ...clock,
  });

  s.start();
  await clock.fireDue();

  assert.strictEqual(calls, 1);
  assert.ok(logs.some((m) => m.includes('boom')), 'the failure was logged');
  assert.deepStrictEqual(clock.delays(), [DEFAULT_INTERVAL_MS], 'the cadence survives, at normal pace');

  await clock.fireDue();
  assert.strictEqual(calls, 2, 'and keeps trying on the ordinary schedule, not in a spin');
  assert.strictEqual(s.stats().errors, 2);
});

// ── THE STAMPEDE TEST ─────────────────────────────────────────────────────────────────────────────

test('STAMPEDE: a post-sync pass on a freshly hydrated FOREIGN database still honours the watermark', async () => {
  // The scenario that would be catastrophic. A phone sync replaces this Mac's database wholesale with
  // one carrying 500 people the desktop has never seen. Every one of them is long-settled and
  // reachable, and the pass fires IMMEDIATELY afterwards on the post-sync trigger.
  //
  // The scheduler is wired to the REAL selection logic here — not a stub — so this fails the moment the
  // trigger layer is given its own notion of eligibility and stops funnelling through
  // selectAutoRequestTargets.
  const clock = fakeClock();
  const now = Date.now();

  // The watermark was established when the feature first became active, BEFORE the sync.
  const { watermarkMs } = resolveWatermark({ stored: null, now: now - 60 * DAY_MS });

  // The foreign DB's people: created long ago (on the phone), so they predate our watermark.
  const hydratedPeople = Array.from({ length: 500 }, (_, i) => ({
    personId: `phone-${i}`,
    name: `Friend ${i}`,
    createdAt: now - (100 + i) * DAY_MS,
    phone: `+1604555${String(i).padStart(4, '0')}`,
    email: '',
    hasOpenRequest: false,
    hasAnswered: false,
  }));

  const wouldSendTo = [];
  const s = createAutoRequestScheduler({
    runPass: async () => {
      const { targets } = selectAutoRequestTargets({
        people: hydratedPeople,
        watermarkMs,
        now,
        alreadyRequested: [],
        sentInLastDay: 0,
      });
      for (const t of targets) wouldSendTo.push(t.personId);
    },
    ...clock,
  });
  s.start();

  const res = await s.notifySyncHydrated({ newPeople: 500 });

  assert.deepStrictEqual(res, { ran: true }, 'the pass really did run');
  assert.deepStrictEqual(wouldSendTo, [], 'and it would have messaged NOBODY');
});

test('STAMPEDE: even a sync of people who arrived AFTER the watermark is capped, not blasted', async () => {
  // A subtler version: the synced rows are genuinely newer than the watermark. Burst suppression and
  // the daily cap must still hold, so a sync can never turn into a mass send.
  const clock = fakeClock();
  const now = Date.now();
  const watermarkMs = now - 60 * DAY_MS;

  // 200 people who all "arrived" within a few minutes of each other — i.e. an import, synced across.
  const importedAt = now - 5 * DAY_MS;
  const people = Array.from({ length: 200 }, (_, i) => ({
    personId: `synced-${i}`,
    name: `Friend ${i}`,
    createdAt: importedAt + i * 500,
    phone: `+1604555${String(i).padStart(4, '0')}`,
    email: '',
    hasOpenRequest: false,
    hasAnswered: false,
  }));

  const wouldSendTo = [];
  const s = createAutoRequestScheduler({
    runPass: async () => {
      const { targets } = selectAutoRequestTargets({ people, watermarkMs, now, sentInLastDay: 0 });
      for (const t of targets) wouldSendTo.push(t.personId);
    },
    ...clock,
  });
  s.start();

  await s.notifySyncHydrated({ newPeople: 200 });

  assert.deepStrictEqual(wouldSendTo, [], 'a synced bulk import is suppressed, not sent');
});

test('STAMPEDE: repeated triggers cannot accumulate sends beyond the daily cap', async () => {
  // Many passes in quick succession (a chatty sync partner, plus the interval) must not multiply the
  // allowance — every pass re-reads the cap, and the ledger count is what moves.
  const clock = fakeClock();
  const now = Date.now();
  const watermarkMs = now - 60 * DAY_MS;
  const people = Array.from({ length: 10 }, (_, i) => ({
    personId: `p${i}`,
    name: `Friend ${i}`,
    createdAt: now - (i + 2) * DAY_MS,
    phone: `+1604555${String(i).padStart(4, '0')}`,
    email: '',
    hasOpenRequest: false,
    hasAnswered: false,
  }));

  // Stand-in for the outbox ledger: what has actually been sent persists across passes.
  const sent = [];
  const s = createAutoRequestScheduler({
    runPass: async () => {
      const { targets } = selectAutoRequestTargets({
        people,
        watermarkMs,
        now,
        alreadyRequested: sent,
        sentInLastDay: sent.length,
      });
      for (const t of targets) sent.push(t.personId);
    },
    ...clock,
  });
  s.start();

  for (let i = 0; i < 20; i += 1) await s.trigger('interval');

  const { MAX_PER_DAY } = require('../lib/autoInfoRequest');
  assert.strictEqual(sent.length, MAX_PER_DAY, '20 passes still only spend one day of allowance');
  assert.strictEqual(new Set(sent).size, sent.length, 'and nobody was asked twice');
});
