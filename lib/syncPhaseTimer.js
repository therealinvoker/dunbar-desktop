'use strict';

// Phase timing for the durable phone→desktop push (`POST /sync-push`). MEASUREMENT ONLY — nothing in
// here changes what the push does; it only records how long each part of it took.
//
// WHY: the phone logs one number for the whole push (`PERF sync upload <bytes> <ms>`), and that timer
// runs until the Mac's ack comes back. It therefore folds together the wire transfer, everything this
// Mac does with the bytes (backup, hydrate, commit, digest refill), and the ack hop — with no way to
// tell which of them moved when the number moves. Samples ranged 3.4s–13.3s with no visible cause, and
// one optimisation (bigger phone-side write chunks: 316 bridge round trips → 27) landed inside that
// noise, because per-chunk bridge latency was never the dominant term. Splitting the window is the
// only way to aim the next change at the part that actually costs.
//
// Wall clock comes from `process.hrtime.bigint()`, not `Date.now()`: the push straddles seconds-long
// synchronous work, and `Date.now()` is subject to NTP steps and has coarser resolution.
//
// Two things live here:
//   • `createPhaseRecorder()` — accumulates named durations in completion order and renders them as one
//     `[sync] … PERF` line, so a push reads as a single correlatable entry rather than a scatter.
//   • `createLoopLagProbe()` — samples main-thread event-loop lag across a window. This is the
//     discriminator the receive phase needs: a slow `receive` means either a slow wire or a main
//     process too busy to drain the socket, and those two call for opposite fixes (compression vs
//     moving work off the main thread). Lag near zero across the receive window means the wire really
//     is the cost.

/** Monotonic milliseconds (fractional). Never steps backwards; unaffected by wall-clock adjustment. */
function nowMs() {
  return Number(process.hrtime.bigint()) / 1e6;
}

/** `1234.5ms` — one decimal is plenty at these magnitudes and keeps the log line narrow. */
function formatMs(ms) {
  return `${(Math.round(Number(ms) * 10) / 10).toFixed(1)}ms`;
}

/**
 * `12.3MB/s` for a transfer of `bytes` that took `ms`. Returns `n/a` for a zero/negative duration or a
 * non-finite input rather than printing `Infinity` into the log.
 */
function formatRate(bytes, ms) {
  const b = Number(bytes);
  const t = Number(ms);
  if (!Number.isFinite(b) || !Number.isFinite(t) || t <= 0 || b <= 0) return 'n/a';
  const mbPerSec = b / (1024 * 1024) / (t / 1000);
  return `${(Math.round(mbPerSec * 100) / 100).toFixed(2)}MB/s`;
}

/**
 * Accumulate named phase durations, then render them as one line.
 *
 * `mark(name, ms)` records an already-measured span; `time(name, fn)` measures a synchronous call and
 * returns its value (re-throwing after recording, so a failed phase still reports its cost); `timeAsync`
 * does the same for a promise-returning one. `elapsed()` is the time since the recorder was created —
 * the total the individual phases should add up to, minus whatever falls between them.
 *
 * Order is insertion order (i.e. completion order), which is what makes the rendered line readable as
 * a sequence. Marking the same NAME more than once ACCUMULATES into the first entry (and counts the
 * occurrences) rather than repeating it — a phase made of several small steps, like the four restore/
 * prune/heal calls inside a hydrate, reads as one number instead of four fragments.
 */
function createPhaseRecorder() {
  const startedAt = nowMs();
  const phases = [];
  const byName = new Map();
  const recorder = {
    startedAt,
    mark(name, ms, note) {
      const key = String(name);
      const existing = byName.get(key);
      if (existing) {
        existing.ms += Number(ms) || 0;
        existing.count += 1;
        if (note) existing.note = String(note);
        return recorder;
      }
      const entry = { name: key, ms: Number(ms) || 0, note: note ? String(note) : '', count: 1 };
      phases.push(entry);
      byName.set(key, entry);
      return recorder;
    },
    time(name, fn, note) {
      const t = nowMs();
      try {
        return fn();
      } finally {
        recorder.mark(name, nowMs() - t, note);
      }
    },
    async timeAsync(name, fn, note) {
      const t = nowMs();
      try {
        return await fn();
      } finally {
        recorder.mark(name, nowMs() - t, note);
      }
    },
    /** Milliseconds since the recorder was created. */
    elapsed() {
      return nowMs() - startedAt;
    },
    /** The recorded phases, oldest first. Copies, so a caller can't mutate the log after the fact. */
    entries() {
      return phases.map((p) => ({ ...p }));
    },
    /** Sum of every recorded phase — compare against `elapsed()` to see what went unattributed. */
    sum() {
      return phases.reduce((acc, p) => acc + p.ms, 0);
    },
    /** `receive 3820.1ms (20664320B) · merge 12.4ms ×4` — the body of the PERF log line. */
    format() {
      return phases
        .map(
          (p) =>
            `${p.name} ${formatMs(p.ms)}${p.count > 1 ? ` ×${p.count}` : ''}${p.note ? ` (${p.note})` : ''}`,
        )
        .join(' · ');
    },
  };
  return recorder;
}

/**
 * Sample main-thread event-loop lag over a window.
 *
 * A timer armed for `intervalMs` that fires `intervalMs + d` later says the loop was blocked for
 * roughly `d`. Running one across the receive window answers the question the byte rate alone can't:
 * whether a slow receive is the network or this process failing to drain the socket. Cheap — one timer
 * every 25ms for the few seconds a push lasts.
 *
 * `setIntervalFn`/`clearIntervalFn` are injectable for tests. `stop()` is idempotent and returns the
 * summary, so it is safe to call from more than one completion path.
 *
 * @returns {{ stop:() => { maxMs:number, samples:number, intervalMs:number }, summary:() => string }}
 */
function createLoopLagProbe(opts = {}) {
  const intervalMs = Number.isFinite(opts.intervalMs) && opts.intervalMs > 0 ? opts.intervalMs : 25;
  const setIntervalFn = typeof opts.setIntervalFn === 'function' ? opts.setIntervalFn : setInterval;
  const clearIntervalFn =
    typeof opts.clearIntervalFn === 'function' ? opts.clearIntervalFn : clearInterval;
  const clock = typeof opts.now === 'function' ? opts.now : nowMs;
  let last = clock();
  let maxMs = 0;
  let samples = 0;
  let stopped = false;
  const handle = setIntervalFn(() => {
    const t = clock();
    const lag = t - last - intervalMs;
    last = t;
    samples += 1;
    if (lag > maxMs) maxMs = lag;
  }, intervalMs);
  // Never hold the process open for a diagnostic timer.
  if (handle && typeof handle.unref === 'function') handle.unref();
  const result = () => ({ maxMs: maxMs > 0 ? maxMs : 0, samples, intervalMs });
  return {
    stop() {
      if (!stopped) {
        stopped = true;
        clearIntervalFn(handle);
      }
      return result();
    },
    summary() {
      const r = result();
      return `loopLag max ${formatMs(r.maxMs)} over ${r.samples} sample(s)`;
    },
  };
}

module.exports = { nowMs, formatMs, formatRate, createPhaseRecorder, createLoopLagProbe };
