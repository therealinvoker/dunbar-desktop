'use strict';

// PURE detection logic behind the performance diagnostics. Everything here is a plain state machine
// driven by explicit clock values — no timers, no Electron, no fs — so the thresholds that decide
// "this is a runaway" can be unit-tested exhaustively instead of being trusted in production.
//
// Three detectors, one per class of past/likely bug:
//   • createSustainedCpuWatch  — "a process has been pegged for a while" → triggers a .cpuprofile.
//   • createRateTracker        — "this event is firing far too often" (IPC channels, DB queries,
//                                write-bridge ops, store bumps, rAF callbacks).
//   • createNonDecayWatch      — "a backfill that should converge isn't" (the duplicate-creation bug:
//                                a create count that stays high pass after pass instead of decaying).

/**
 * Rescale Electron's `percentCPUUsage` into "percent of ONE core".
 *
 * MEASURED, not assumed: on Electron 43 / macOS, `app.getAppMetrics()` reports CPU normalized across
 * the whole machine. A thread pegged at 100% of one core reads as 5.5% on an 18-core Mac (100/18).
 * Since JavaScript is single-threaded, EVERY runaway this system exists to catch tops out at exactly
 * one core — so an un-rescaled 70% threshold could never fire and the auto-capture would be dead code.
 *
 * Multiplying by the core count puts a pegged JS thread back at ~100, which is the number a human
 * expects to reason about. The `raw > 100` escape hatch matters for durability: a future Electron that
 * goes back to reporting per-core values would exceed 100, and rather than silently inflating every
 * reading by 18x we notice, stop scaling, and say so once.
 *
 * @param {{ cpuCount: number, scaleByCores?: boolean, onScaleDisabled?: (raw: number) => void }} opts
 */
function createCpuScaler({ cpuCount, scaleByCores = true, onScaleDisabled }) {
  const cores = Number.isFinite(cpuCount) && cpuCount > 0 ? cpuCount : 1;
  let scaling = scaleByCores && cores > 1;
  return {
    /** @param {number} raw @returns {number} percent of one core */
    scale(raw) {
      const value = Number.isFinite(raw) ? raw : 0;
      if (scaling && value > 100) {
        scaling = false;
        if (onScaleDisabled) onScaleDisabled(value);
      }
      return scaling ? value * cores : value;
    },
    isScaling: () => scaling,
    cores,
  };
}

/**
 * Sustained-CPU watch. Fires only when a key (a pid, or a process role) has been at/above
 * `thresholdPercent` CONTINUOUSLY for `sustainMs`, then goes quiet for `cooldownMs` so one long spike
 * yields one capture rather than a capture per sample.
 *
 * Continuity matters: a single 100% sample is normal (an import pass, a sync hydrate). What neither of
 * the two real bugs ever did was fall back below the line.
 *
 * @param {{ thresholdPercent: number, sustainMs: number, cooldownMs?: number }} opts
 */
function createSustainedCpuWatch({ thresholdPercent, sustainMs, cooldownMs = 0 }) {
  /** @type {Map<string, number>} key → wall-clock ms when it first went over the line */
  const overSince = new Map();
  /** @type {Map<string, number>} key → wall-clock ms of the last fire (for the cooldown) */
  const lastFire = new Map();

  return {
    /**
     * Feed one sample. Returns a breach descriptor the first time the sustain window is satisfied
     * (and again only after the cooldown), otherwise null.
     *
     * @param {{ key: string, cpuPercent: number, atMs: number }} sample
     * @returns {{ key: string, cpuPercent: number, sustainedMs: number, thresholdPercent: number } | null}
     */
    note({ key, cpuPercent, atMs }) {
      if (!(cpuPercent >= thresholdPercent)) {
        // Dropping below the line resets continuity — this is what keeps normal bursty work silent.
        overSince.delete(key);
        return null;
      }
      if (!overSince.has(key)) {
        overSince.set(key, atMs);
        return null;
      }
      const sustainedMs = atMs - overSince.get(key);
      if (sustainedMs < sustainMs) return null;
      const previous = lastFire.get(key);
      if (previous !== undefined && atMs - previous < cooldownMs) return null;
      lastFire.set(key, atMs);
      // Restart the window rather than clearing it: a still-hot process must serve a FULL fresh
      // sustain period before it can fire again, on top of the cooldown.
      overSince.set(key, atMs);
      return { key, cpuPercent, sustainedMs, thresholdPercent };
    },
    /** Forget a key entirely (e.g. its process died), so a recycled pid can't inherit its history. */
    forget(key) {
      overSince.delete(key);
      lastFire.delete(key);
    },
  };
}

/**
 * Windowed event-rate tracker. `count()` is the hot path and is deliberately trivial (one Map lookup
 * and two adds) because it runs on every IPC message and every DB query when diagnostics are on.
 * `flush()` turns the window into rows sorted by count, with a per-second rate computed from the ACTUAL
 * elapsed time rather than the nominal window (timers drift, and a pegged main process drifts a lot).
 *
 * @param {{ topN?: number }} [opts]
 */
function createRateTracker({ topN = 12 } = {}) {
  /** @type {Map<string, { count: number, totalMs: number }>} */
  let buckets = new Map();
  let windowStartMs = null;

  return {
    /**
     * Record one occurrence of `key`, optionally with a duration to accumulate.
     * @param {string} key
     * @param {number} [durationMs]
     * @param {number} [atMs] clock reading; only used to stamp the start of a fresh window
     */
    count(key, durationMs, atMs) {
      if (windowStartMs === null) windowStartMs = atMs === undefined ? Date.now() : atMs;
      const bucket = buckets.get(key);
      if (bucket) {
        bucket.count += 1;
        if (durationMs) bucket.totalMs += durationMs;
      } else {
        buckets.set(key, { count: 1, totalMs: durationMs || 0 });
      }
    },
    /**
     * Close the window. Returns null when nothing happened (the common, idle case — this is what makes
     * an idle session write nothing at all), otherwise the aggregated rows.
     *
     * @param {number} atMs
     * @returns {{ windowMs: number, total: number, rows: Array<{ key: string, count: number, ratePerSec: number, totalMs: number }>, truncated: number } | null}
     */
    flush(atMs) {
      if (buckets.size === 0) {
        windowStartMs = null;
        return null;
      }
      // Guard against a zero/negative elapsed (same-tick flush, clock step) so ratePerSec stays finite.
      const windowMs = Math.max(1, atMs - (windowStartMs === null ? atMs : windowStartMs));
      const all = [...buckets.entries()]
        .map(([key, b]) => ({
          key,
          count: b.count,
          ratePerSec: Math.round((b.count / windowMs) * 1000 * 100) / 100,
          totalMs: Math.round(b.totalMs * 100) / 100,
        }))
        .sort((a, b) => b.count - a.count || (a.key < b.key ? -1 : 1));
      const total = all.reduce((sum, r) => sum + r.count, 0);
      buckets = new Map();
      windowStartMs = null;
      return { windowMs, total, rows: all.slice(0, topN), truncated: Math.max(0, all.length - topN) };
    },
  };
}

/**
 * Rows from a flush that crossed a per-second rate threshold. Kept separate from `flush` so the log
 * can record EVERY row (useful for charting after the fact) while the console stays silent unless
 * something is genuinely wrong.
 *
 * @param {Array<{ key: string, ratePerSec: number }>} rows
 * @param {number} ratePerSecWarn
 */
function breachingRows(rows, ratePerSecWarn) {
  if (!Array.isArray(rows)) return [];
  return rows.filter((r) => r && r.ratePerSec > ratePerSecWarn);
}

/**
 * Non-decay watch for a converging backfill. This is the shape of the duplicate-creation bug: the
 * Contacts self-update poll is supposed to create rows on its FIRST pass and then approximately none,
 * because subsequent passes should recognize the cards it already imported. When it instead re-created
 * emailless cards every pass, the "created" count per pass never came down — it just kept minting
 * people until the DB went from ~4k to ~14k.
 *
 * So: flag when the last `minPasses` consecutive passes EACH created at least `minPerPass` rows. A real
 * backfill trips this once on the way in (which is fine and informative) but then decays; a runaway
 * never decays.
 *
 * @param {{ minPasses?: number, minPerPass?: number }} [opts]
 */
function createNonDecayWatch({ minPasses = 3, minPerPass = 5 } = {}) {
  /** @type {number[]} rolling tail of per-pass create counts */
  const recent = [];
  let passes = 0;

  return {
    /**
     * Record one pass's create count.
     * @param {number} created
     * @returns {{ passes: number, window: number[], totalCreated: number } | null} breach, or null
     */
    note(created) {
      passes += 1;
      const n = Number.isFinite(created) ? created : 0;
      recent.push(n);
      if (recent.length > minPasses) recent.shift();
      if (recent.length < minPasses) return null;
      if (!recent.every((c) => c >= minPerPass)) return null;
      return {
        passes,
        window: [...recent],
        totalCreated: recent.reduce((a, b) => a + b, 0),
      };
    },
    /** Total passes observed so far (reported in the session summary). */
    passCount() {
      return passes;
    },
  };
}

module.exports = {
  createCpuScaler,
  createSustainedCpuWatch,
  createRateTracker,
  breachingRows,
  createNonDecayWatch,
};
