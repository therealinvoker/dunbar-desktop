'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  nowMs,
  formatMs,
  formatRate,
  createPhaseRecorder,
  createLoopLagProbe,
} = require('../lib/syncPhaseTimer');

test('nowMs is monotonic and fractional (hrtime, not Date.now)', () => {
  const a = nowMs();
  const b = nowMs();
  assert.ok(b >= a, 'never steps backwards');
  // A Date.now()-based clock would be a whole number of milliseconds since the epoch; this is neither.
  assert.ok(a < Date.now(), 'is a process-relative clock, not wall time');
});

test('formatMs renders one decimal place', () => {
  assert.equal(formatMs(0), '0.0ms');
  assert.equal(formatMs(1234.5678), '1234.6ms');
  assert.equal(formatMs(3), '3.0ms');
});

test('formatRate reports MB/s, and n/a rather than Infinity for a zero-duration span', () => {
  assert.equal(formatRate(1024 * 1024, 1000), '1.00MB/s');
  assert.equal(formatRate(20 * 1024 * 1024, 4000), '5.00MB/s');
  assert.equal(formatRate(1024, 0), 'n/a');
  assert.equal(formatRate(0, 100), 'n/a');
  assert.equal(formatRate(NaN, 100), 'n/a');
});

test('createPhaseRecorder records phases in completion order with notes', () => {
  const perf = createPhaseRecorder();
  perf.mark('receive', 3820.1, '20664320B');
  perf.mark('hydrate', 1350.2);
  assert.deepEqual(
    perf.entries().map((p) => p.name),
    ['receive', 'hydrate'],
  );
  assert.equal(perf.format(), 'receive 3820.1ms (20664320B) · hydrate 1350.2ms');
  assert.equal(Math.round(perf.sum() * 10) / 10, 5170.3);
});

test('marking the same phase twice accumulates into one entry with a count', () => {
  const perf = createPhaseRecorder();
  perf.mark('merge', 10);
  perf.mark('merge', 5);
  perf.mark('merge', 2.5);
  assert.equal(perf.entries().length, 1);
  assert.equal(perf.entries()[0].ms, 17.5);
  assert.equal(perf.entries()[0].count, 3);
  assert.equal(perf.format(), 'merge 17.5ms ×3');
});

test('time() returns the value, records the span, and still records when the phase throws', () => {
  const perf = createPhaseRecorder();
  assert.equal(
    perf.time('work', () => 42),
    42,
  );
  assert.throws(
    () =>
      perf.time('boom', () => {
        throw new Error('nope');
      }),
    /nope/,
  );
  assert.deepEqual(
    perf.entries().map((p) => p.name),
    ['work', 'boom'],
    'a failed phase still reports what it cost',
  );
});

test('timeAsync awaits the phase before recording it', async () => {
  const perf = createPhaseRecorder();
  const value = await perf.timeAsync('slow', async () => {
    await new Promise((r) => setTimeout(r, 25));
    return 'done';
  });
  assert.equal(value, 'done');
  assert.ok(perf.entries()[0].ms >= 20, `recorded ${perf.entries()[0].ms}ms for a 25ms await`);
});

test('entries() hands back copies, so a caller cannot rewrite the record', () => {
  const perf = createPhaseRecorder();
  perf.mark('receive', 100);
  perf.entries()[0].ms = 0;
  assert.equal(perf.entries()[0].ms, 100);
});

test('elapsed() covers the whole window, including time between phases', async () => {
  const perf = createPhaseRecorder();
  await new Promise((r) => setTimeout(r, 30));
  perf.mark('tiny', 1);
  assert.ok(perf.elapsed() >= 25, 'wall time since creation');
  assert.ok(perf.elapsed() > perf.sum(), 'the gap is what "unattributed" reports');
});

test('createLoopLagProbe reports the worst overshoot seen, using injected timers', () => {
  let fire = null;
  let cleared = null;
  let clock = 1000;
  const probe = createLoopLagProbe({
    intervalMs: 25,
    now: () => clock,
    setIntervalFn: (fn) => {
      fire = fn;
      return 'handle';
    },
    clearIntervalFn: (h) => {
      cleared = h;
    },
  });
  clock += 25; // on time → no lag
  fire();
  clock += 425; // a 400ms block of the main thread
  fire();
  clock += 26; // 1ms late
  fire();
  const result = probe.stop();
  assert.equal(cleared, 'handle', 'stops its own timer');
  assert.equal(Math.round(result.maxMs), 400);
  assert.equal(result.samples, 3);
  assert.match(probe.summary(), /loopLag max 400\.0ms over 3 sample\(s\)/);
});

test('createLoopLagProbe never reports negative lag and stop() is idempotent', () => {
  let clears = 0;
  let fire = null;
  let clock = 0;
  const probe = createLoopLagProbe({
    intervalMs: 25,
    now: () => clock,
    setIntervalFn: (fn) => {
      fire = fn;
      return 1;
    },
    clearIntervalFn: () => {
      clears += 1;
    },
  });
  clock += 20; // fired EARLY — a negative overshoot must not become a negative "lag"
  fire();
  assert.equal(probe.stop().maxMs, 0);
  probe.stop();
  assert.equal(clears, 1, 'a second stop() does not clear twice');
});
