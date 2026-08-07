'use strict';

// Unit tests for lib/diagnostics/detectors.js — the PURE threshold logic that decides when the app
// says "this is a runaway". These are the judgement calls the whole feature stands on: too eager and
// every import pass triggers a CPU profile; too lax and the next spike goes unrecorded. Every clock
// value is supplied explicitly, so there is no sleeping and no flakiness.

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  createCpuScaler,
  createSustainedCpuWatch,
  createRateTracker,
  breachingRows,
  createNonDecayWatch,
} = require('../lib/diagnostics/detectors');

// ── CPU rescaling ────────────────────────────────────────────────────────────────────────────────
// Measured on Electron 43 / macOS: app.getAppMetrics() normalizes CPU across the WHOLE machine, so a
// thread pegged at 100% of one core reports 5.5% on an 18-core Mac. Since every runaway this system
// catches is single-threaded JavaScript, an un-rescaled 70% threshold could never fire.

test('rescales machine-normalized CPU into percent of one core', () => {
  const scaler = createCpuScaler({ cpuCount: 18 });
  // 5.5% of an 18-core machine is one fully pegged core.
  assert.equal(Math.round(scaler.scale(5.5)), 99);
  assert.equal(scaler.scale(0), 0);
  assert.equal(scaler.cores, 18);
});

test('a single-core machine needs no rescaling', () => {
  const scaler = createCpuScaler({ cpuCount: 1 });
  assert.equal(scaler.isScaling(), false);
  assert.equal(scaler.scale(97), 97);
});

test('rescaling can be turned off explicitly', () => {
  const scaler = createCpuScaler({ cpuCount: 18, scaleByCores: false });
  assert.equal(scaler.scale(5.5), 5.5);
});

test('a reading over 100 means the platform already reports per-core — stop scaling and say so once', () => {
  const warnings = [];
  const scaler = createCpuScaler({ cpuCount: 18, onScaleDisabled: (raw) => warnings.push(raw) });
  assert.equal(Math.round(scaler.scale(5.5)), 99, 'scaling until proven otherwise');
  assert.equal(scaler.scale(140), 140, 'a >100 reading is passed through unscaled');
  assert.equal(scaler.scale(90), 90, 'and scaling stays off from then on');
  assert.deepEqual(warnings, [140], 'the assumption change is reported exactly once');
});

test('the cpu scaler is defensive about junk readings', () => {
  const scaler = createCpuScaler({ cpuCount: 0 });
  assert.equal(scaler.cores, 1);
  assert.equal(scaler.scale(undefined), 0);
  assert.equal(scaler.scale(NaN), 0);
});

// ── Sustained CPU ────────────────────────────────────────────────────────────────────────────────

test('sustained CPU watch ignores a brief spike that falls back below the line', () => {
  const watch = createSustainedCpuWatch({ thresholdPercent: 70, sustainMs: 10000 });
  assert.equal(watch.note({ key: 'appview:1', cpuPercent: 95, atMs: 0 }), null);
  assert.equal(watch.note({ key: 'appview:1', cpuPercent: 95, atMs: 4000 }), null);
  // Drops below threshold — continuity broken.
  assert.equal(watch.note({ key: 'appview:1', cpuPercent: 10, atMs: 6000 }), null);
  // Back up, but the clock restarts: 8s of continuous heat is still not 10s.
  assert.equal(watch.note({ key: 'appview:1', cpuPercent: 95, atMs: 8000 }), null);
  assert.equal(watch.note({ key: 'appview:1', cpuPercent: 95, atMs: 15000 }), null);
});

test('sustained CPU watch fires once the threshold is held continuously', () => {
  const watch = createSustainedCpuWatch({ thresholdPercent: 70, sustainMs: 10000 });
  assert.equal(watch.note({ key: 'appview:1', cpuPercent: 99, atMs: 0 }), null);
  const breach = watch.note({ key: 'appview:1', cpuPercent: 99, atMs: 10000 });
  assert.ok(breach, 'expected a breach after 10s over the line');
  assert.equal(breach.key, 'appview:1');
  assert.equal(breach.sustainedMs, 10000);
  assert.equal(breach.thresholdPercent, 70);
});

test('sustained CPU watch respects the cooldown so one long spike yields one capture', () => {
  const watch = createSustainedCpuWatch({ thresholdPercent: 70, sustainMs: 5000, cooldownMs: 60000 });
  watch.note({ key: 'appview:1', cpuPercent: 99, atMs: 0 });
  assert.ok(watch.note({ key: 'appview:1', cpuPercent: 99, atMs: 5000 }), 'first breach');
  // Still pegged, and a full fresh sustain window has passed — but the cooldown suppresses it.
  assert.equal(watch.note({ key: 'appview:1', cpuPercent: 99, atMs: 12000 }), null);
  assert.equal(watch.note({ key: 'appview:1', cpuPercent: 99, atMs: 40000 }), null);
  assert.ok(watch.note({ key: 'appview:1', cpuPercent: 99, atMs: 70000 }), 'fires again after the cooldown');
});

test('sustained CPU watch tracks each process independently', () => {
  const watch = createSustainedCpuWatch({ thresholdPercent: 70, sustainMs: 5000 });
  watch.note({ key: 'appview:1', cpuPercent: 99, atMs: 0 });
  watch.note({ key: 'main:2', cpuPercent: 10, atMs: 0 });
  assert.ok(watch.note({ key: 'appview:1', cpuPercent: 99, atMs: 5000 }));
  assert.equal(watch.note({ key: 'main:2', cpuPercent: 10, atMs: 5000 }), null);
});

test('forget() clears history so a recycled pid cannot inherit it', () => {
  const watch = createSustainedCpuWatch({ thresholdPercent: 70, sustainMs: 5000 });
  watch.note({ key: 'appview:1', cpuPercent: 99, atMs: 0 });
  watch.forget('appview:1');
  assert.equal(watch.note({ key: 'appview:1', cpuPercent: 99, atMs: 5000 }), null);
});

// ── Rate tracker ─────────────────────────────────────────────────────────────────────────────────

test('rate tracker returns null for an idle window (so an idle session logs nothing)', () => {
  const tracker = createRateTracker();
  assert.equal(tracker.flush(10000), null);
});

test('rate tracker aggregates counts, durations and a per-second rate', () => {
  const tracker = createRateTracker();
  tracker.count('sqljs', 2, 0);
  tracker.count('sqljs', 4);
  tracker.count('app-version', 1);
  const flushed = tracker.flush(2000);
  assert.equal(flushed.total, 3);
  assert.equal(flushed.windowMs, 2000);
  assert.deepEqual(
    flushed.rows.map((r) => [r.key, r.count, r.ratePerSec, r.totalMs]),
    [
      ['sqljs', 2, 1, 6],
      ['app-version', 1, 0.5, 1],
    ],
  );
});

test('rate tracker resets between windows', () => {
  const tracker = createRateTracker();
  tracker.count('sqljs', 0, 0);
  tracker.flush(1000);
  assert.equal(tracker.flush(2000), null);
});

test('rate tracker keeps only the top N keys and reports how many it dropped', () => {
  const tracker = createRateTracker({ topN: 2 });
  tracker.count('a', 0, 0);
  tracker.count('a', 0);
  tracker.count('a', 0);
  tracker.count('b', 0);
  tracker.count('b', 0);
  tracker.count('c', 0);
  const flushed = tracker.flush(1000);
  assert.deepEqual(flushed.rows.map((r) => r.key), ['a', 'b']);
  assert.equal(flushed.truncated, 1);
  assert.equal(flushed.total, 6, 'the total still accounts for the dropped rows');
});

test('breachingRows only returns rows strictly over the warn rate', () => {
  const rows = [
    { key: 'sqljs', ratePerSec: 500 },
    { key: 'app-version', ratePerSec: 200 },
    { key: 'quiet', ratePerSec: 1 },
  ];
  assert.deepEqual(breachingRows(rows, 200).map((r) => r.key), ['sqljs']);
  assert.deepEqual(breachingRows(null, 10), []);
});

// ── Non-decaying create rate (the duplicate-creation bug) ────────────────────────────────────────

test('non-decay watch stays silent for a backfill that converges', () => {
  // The healthy shape: a big first pass, then nothing — exactly what the Contacts poll should do.
  const watch = createNonDecayWatch({ minPasses: 3, minPerPass: 5 });
  assert.equal(watch.note(400), null);
  assert.equal(watch.note(2), null);
  assert.equal(watch.note(0), null);
  assert.equal(watch.note(0), null);
  assert.equal(watch.passCount(), 4);
});

test('non-decay watch fires when every recent pass keeps creating rows', () => {
  // The bug shape: emailless Contacts cards re-created as new people on every single pass.
  const watch = createNonDecayWatch({ minPasses: 3, minPerPass: 5 });
  assert.equal(watch.note(120), null);
  assert.equal(watch.note(118), null);
  const breach = watch.note(121);
  assert.ok(breach, 'three consecutive high-create passes is a non-converging backfill');
  assert.deepEqual(breach.window, [120, 118, 121]);
  assert.equal(breach.totalCreated, 359);
  assert.equal(breach.passes, 3);
});

test('non-decay watch needs the run to be CONSECUTIVE', () => {
  const watch = createNonDecayWatch({ minPasses: 3, minPerPass: 5 });
  watch.note(50);
  watch.note(0); // decayed — breaks the run
  watch.note(50);
  assert.equal(watch.note(50), null, 'the window still contains the 0 pass');
  assert.ok(watch.note(50), 'now three in a row');
});
