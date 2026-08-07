'use strict';

// GUEST-SIDE (app <webview> renderer) half of the diagnostics: long-task and runaway-loop detection.
//
// The two CPU spikes Dunbar has actually hit both lived in this renderer, and both were invisible from
// the main process: an effect that re-fired forever, and a write→bump→re-render→write loop. From
// outside all you see is "a renderer is at 100%". From inside, the browser will TELL you — you just
// have to be listening:
//
//   • PerformanceObserver('longtask') is Chromium's own report that the main thread was blocked for
//     >50ms. A screen that is merely slow produces a few; a runaway produces a continuous stream.
//   • requestAnimationFrame is the other classic runaway shape (a loop that reschedules itself). We
//     count registrations per second and, only once the rate is absurd, pay for one stack capture.
//
// Installed from preload-app.js ONLY when DUNBAR_PROFILE=1, so with diagnostics off nothing is wrapped,
// no observer is created, and no timer runs in the guest at all.
//
// Reports carry counts, durations and code stacks — never DOM content, never DB rows.

const { redactStack } = require('./redact');

/** Rolling window for the rAF rate check. One second is short enough to catch a burst, long enough
 *  that a normal 60fps animation lands well under any sane threshold. */
const RAF_WINDOW_MS = 1000;
/** How many consecutive over-threshold windows before we report. Filters one-off scroll storms. */
const RAF_SUSTAIN_WINDOWS = 3;
/** Don't spam: at most one runaway-rAF report per this interval. */
const RAF_REPORT_THROTTLE_MS = 30000;

/**
 * Install the guest-side probes.
 *
 * @param {{
 *   send: (payload: object) => void,
 *   scope?: typeof globalThis,
 *   longTaskMsWarn?: number,
 *   rafRatePerSecWarn?: number,
 *   flushIntervalMs?: number,
 *   now?: () => number,
 * }} opts
 * @returns {{ stop: () => void, installed: string[] }}
 */
function installRendererProbe(opts) {
  const {
    send,
    scope = globalThis,
    longTaskMsWarn = 200,
    rafRatePerSecWarn = 120,
    flushIntervalMs = 10000,
    now = () => Date.now(),
  } = opts;

  const installed = [];
  const teardown = [];

  // ── Long tasks ─────────────────────────────────────────────────────────────────────────────────
  // Buffer entries and flush on an interval so a busy period costs one message, not one per task.
  let taskCount = 0;
  let taskTotalMs = 0;
  let taskMaxMs = 0;
  let taskWorstName = '';

  if (typeof scope.PerformanceObserver === 'function') {
    try {
      const observer = new scope.PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          taskCount += 1;
          taskTotalMs += entry.duration;
          if (entry.duration > taskMaxMs) {
            taskMaxMs = entry.duration;
            // `attribution` names the frame/container responsible, not any page content.
            const attribution = Array.isArray(entry.attribution) ? entry.attribution[0] : null;
            taskWorstName = attribution && attribution.name ? String(attribution.name) : entry.name || '';
          }
        }
      });
      observer.observe({ entryTypes: ['longtask'] });
      installed.push('longtask');
      teardown.push(() => observer.disconnect());
    } catch {
      // `longtask` unsupported in this Chromium build — the rest of the probe still works.
    }
  }

  // ── Runaway requestAnimationFrame ──────────────────────────────────────────────────────────────
  // Wrapping rAF costs one counter increment per registration, which is nothing next to the frame it
  // schedules. We only allocate an Error (the expensive part) once a window is already over the line.
  let rafWindowStart = now();
  let rafWindowCount = 0;
  let rafOverWindows = 0;
  // -Infinity, not 0: the FIRST runaway must report immediately rather than wait out a throttle
  // window it never actually used.
  let rafLastReportAt = Number.NEGATIVE_INFINITY;
  let rafPendingStack = '';

  const nativeRaf = typeof scope.requestAnimationFrame === 'function' ? scope.requestAnimationFrame : null;
  if (nativeRaf) {
    const bound = nativeRaf.bind(scope);
    scope.requestAnimationFrame = function dunbarProfiledRaf(callback) {
      const at = now();
      if (at - rafWindowStart >= RAF_WINDOW_MS) {
        const ratePerSec = Math.round((rafWindowCount / Math.max(1, at - rafWindowStart)) * 1000);
        if (ratePerSec > rafRatePerSecWarn) {
          rafOverWindows += 1;
          if (rafOverWindows >= RAF_SUSTAIN_WINDOWS && at - rafLastReportAt >= RAF_REPORT_THROTTLE_MS) {
            rafLastReportAt = at;
            rafOverWindows = 0;
            send({
              t: 'raf',
              ratePerSec,
              windows: RAF_SUSTAIN_WINDOWS,
              stack: rafPendingStack || '(no stack captured)',
            });
          }
        } else {
          rafOverWindows = 0;
        }
        rafWindowStart = at;
        rafWindowCount = 0;
        rafPendingStack = '';
      }
      rafWindowCount += 1;
      // One stack per window, taken the moment the window turns suspicious — enough to name the loop
      // without paying for a capture on every single frame.
      if (!rafPendingStack && rafWindowCount === rafRatePerSecWarn + 1) {
        rafPendingStack = redactStack(new Error('runaway requestAnimationFrame').stack || '');
      }
      return bound(callback);
    };
    installed.push('raf');
    teardown.push(() => {
      scope.requestAnimationFrame = nativeRaf;
    });
  }

  // ── Flush ──────────────────────────────────────────────────────────────────────────────────────
  const timer = setInterval(() => {
    if (taskCount === 0) return; // idle windows stay completely silent
    const payload = {
      t: 'longtask',
      count: taskCount,
      totalMs: Math.round(taskTotalMs),
      maxMs: Math.round(taskMaxMs),
      worst: taskWorstName,
      breach: taskMaxMs >= longTaskMsWarn,
    };
    taskCount = 0;
    taskTotalMs = 0;
    taskMaxMs = 0;
    taskWorstName = '';
    send(payload);
  }, flushIntervalMs);
  if (typeof timer.unref === 'function') timer.unref();
  teardown.push(() => clearInterval(timer));

  return {
    installed,
    stop() {
      for (const fn of teardown) {
        try {
          fn();
        } catch {
          // best-effort teardown
        }
      }
    },
  };
}

module.exports = { installRendererProbe, RAF_WINDOW_MS, RAF_SUSTAIN_WINDOWS, RAF_REPORT_THROTTLE_MS };
