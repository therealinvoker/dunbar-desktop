'use strict';

// AUTO-ASSISTANT SCHEDULER — the TRIGGER layer that lets the automatic request→reply→acknowledge round
// trip run without the user opening the Assistant panel.
//
// It is deliberately and ONLY a trigger. It decides WHEN a pass may start; it has no opinion about who
// is eligible, how many messages may go out, or whether the feature is on. All of that stays in
// `lib/autoInfoRequest.js` and is re-evaluated inside every pass, so no cadence change here can weaken
// a brake. The distinction matters: a scheduler that reached around the activation watermark would text
// the user's entire address book, so `runPass` is a black box to this module and the only thing it can
// do to it is call it less often.
//
// ── Why the primary trigger is a sync, not the timer ────────────────────────────────────────────────
// The case the user cares about is "a contact I added on my phone while I was out gets picked up as
// soon as my phone and Mac next sync". So the load-bearing trigger is the completion of an inbound
// hydration that actually BROUGHT PEOPLE (main.js `hydratePhoneDbBytes`). The timer exists so the
// feature still works on a Mac that hasn't synced — it is a backstop, not the mechanism.
//
// ── Two things it must never do ─────────────────────────────────────────────────────────────────────
//   • Run mid-hydration. `isPaused()` is checked at the START of every pass, and main.js holds it true
//     for the whole DB-replacement window. A pass that began while the handle was being swapped would
//     be reasoning about a database that is about to be thrown away.
//   • Overlap itself. A single in-flight latch means a slow send batch cannot be joined by the interval
//     firing underneath it. The interval is also RE-ARMED ONLY AFTER a pass settles, so a pass slower
//     than the interval degrades to back-to-back passes rather than stacking without bound.
//
// Timers and the pass are injected, so the whole cadence is unit-testable without real time.

/** Backstop interval between passes. See the module's default-options block for why 30 minutes. */
const DEFAULT_INTERVAL_MS = 30 * 60 * 1000;

/** Delay before the first pass after app launch, so it lands after startup work has settled. */
const DEFAULT_LAUNCH_DELAY_MS = 2 * 60 * 1000;

/** Re-arm delay after a pass was skipped because a hydration was in flight. */
const DEFAULT_PAUSED_RETRY_MS = 30 * 1000;

/**
 * Create the scheduler. Nothing runs until {@link start}.
 *
 * @param {object} o
 * @param {(reason:string)=>Promise<any>} o.runPass   the pass to run (auto-request + reply sweep)
 * @param {()=>boolean} [o.isPaused]   true while the DB is being replaced — a pass must not start
 * @param {number} [o.intervalMs]
 * @param {number} [o.launchDelayMs]
 * @param {number} [o.pausedRetryMs]
 * @param {typeof setTimeout} [o.setTimeoutImpl]
 * @param {typeof clearTimeout} [o.clearTimeoutImpl]
 * @param {(msg:string)=>void} [o.log]
 */
function createAutoRequestScheduler({
  runPass,
  isPaused = () => false,
  intervalMs = DEFAULT_INTERVAL_MS,
  launchDelayMs = DEFAULT_LAUNCH_DELAY_MS,
  pausedRetryMs = DEFAULT_PAUSED_RETRY_MS,
  setTimeoutImpl = setTimeout,
  clearTimeoutImpl = clearTimeout,
  log = () => {},
} = {}) {
  let started = false;
  let timer = null;
  let inFlight = false;
  const counts = { passes: 0, paused: 0, overlapped: 0, stopped: 0, errors: 0 };
  let lastReason = null;

  function clearTimer() {
    if (timer !== null) {
      clearTimeoutImpl(timer);
      timer = null;
    }
  }

  /** Arm the next backstop pass. Called only after a pass settles, so intervals can't stack. */
  function arm(delayMs) {
    if (!started) return;
    clearTimer();
    timer = setTimeoutImpl(() => {
      timer = null;
      // The pass's own result decides how soon we come back: a hydration-skipped pass retries sooner
      // than the full interval so a sync doesn't cost us a whole cycle.
      trigger('interval').then((res) => arm(res && res.skipped === 'paused' ? pausedRetryMs : intervalMs));
    }, delayMs);
  }

  /**
   * Attempt one pass. Every refusal is a NO-OP that reports why — refusing is always safe, so none of
   * these paths throw or retry aggressively.
   * @param {string} reason  non-PII trigger label for the log
   * @returns {Promise<{ran:boolean, skipped?:string, error?:string}>}
   */
  async function trigger(reason) {
    if (!started) {
      counts.stopped += 1;
      return { ran: false, skipped: 'stopped' };
    }
    // MID-HYDRATION guard. Checked before the latch so a paused attempt doesn't look like an overlap.
    if (isPaused()) {
      counts.paused += 1;
      log(`[auto-sched] pass skipped (${reason}): a sync is replacing the database`);
      return { ran: false, skipped: 'paused' };
    }
    // SINGLE FLIGHT. The interval firing under a long send batch must not start a second pass.
    if (inFlight) {
      counts.overlapped += 1;
      log(`[auto-sched] pass skipped (${reason}): one is already running`);
      return { ran: false, skipped: 'in-flight' };
    }
    inFlight = true;
    lastReason = reason;
    counts.passes += 1;
    try {
      await runPass(reason);
      return { ran: true };
    } catch (err) {
      // A pass that throws must not kill the cadence or spin — it is logged and the timer re-arms
      // normally. `runPass` is already written to swallow its own failures; this is the last resort.
      counts.errors += 1;
      const message = err && err.message ? err.message : String(err);
      log(`[auto-sched] pass failed (${reason}): ${message}`);
      return { ran: false, error: message };
    } finally {
      inFlight = false;
    }
  }

  return {
    /** Begin the cadence: one pass shortly after launch, then every `intervalMs`. Idempotent. */
    start() {
      if (started) return;
      started = true;
      log(
        `[auto-sched] started · first pass in ${Math.round(launchDelayMs / 1000)}s, ` +
          `then every ${Math.round(intervalMs / 60000)} min`,
      );
      arm(launchDelayMs);
    },

    /** Stop the cadence and drop any armed timer. An in-flight pass is allowed to finish. */
    stop() {
      if (!started) return;
      started = false;
      clearTimer();
      log('[auto-sched] stopped');
    },

    /**
     * PRIMARY TRIGGER: an inbound sync finished hydrating this Mac. Only worth a pass when the sync
     * actually brought PEOPLE — the phone calls home on every foreground, and a routine zero-delta
     * reconcile has nothing new to act on. Fire-and-forget by design: the sync path must not wait on a
     * provider probe or a send batch to acknowledge the phone.
     *
     * @param {{newPeople?:number}} [o] how many more people the DB holds after the hydrate than before
     * @returns {Promise<{ran:boolean, skipped?:string, error?:string}>}
     */
    notifySyncHydrated({ newPeople = 0 } = {}) {
      if (!(Number(newPeople) > 0)) {
        return Promise.resolve({ ran: false, skipped: 'no-new-people' });
      }
      log(`[auto-sched] sync brought ${newPeople} new contact(s) → running a pass`);
      return trigger('post-sync');
    },

    /** Run a pass now, subject to the same guards. Exposed for tests and explicit triggers. */
    trigger,

    /** Non-PII counters + the last trigger label, for tests and the debug log. */
    stats() {
      return { ...counts, lastReason, started, inFlight };
    },
  };
}

module.exports = {
  DEFAULT_INTERVAL_MS,
  DEFAULT_LAUNCH_DELAY_MS,
  DEFAULT_PAUSED_RETRY_MS,
  createAutoRequestScheduler,
};
