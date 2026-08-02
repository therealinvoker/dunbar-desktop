'use strict';

// Scheduling for the AUTOMATIC per-person Contacts write-back (an app-view edit → silent Mac card
// sync). Extracted from main.js so the debounce + single-flight coalescing + cached-auth gating is
// unit-testable WITHOUT booting Electron. Every side effect is injected:
//
//   run(personId)          → runs one scoped write-back pass; resolves to the result summary.
//   isEnabled()            → is the feature toggle on?
//   getCachedAuthStatus()  → last-known Contacts auth ('authorized' | 'denied' | 'unknown' | ...),
//                            read from desktop-local state. The HOT PATH gates on THIS — it must
//                            never spawn the `auth-status` helper per keystroke-save.
//   getAuthStatus()        → optional async fallback that DOES a real check; called ONLY when the
//                            cached status is 'unknown' (never determined), never on the steady path.
//
// Two problems this solves versus the naive version:
//   1. Debounce (trailing, keyed by personId): a single blur commonly fires BOTH onSubmitEditing and
//      onBlur, and a multi-field edit fires several saves — all collapse into ONE run.
//   2. Single-flight: while a person's pass is in flight, further triggers for that person don't
//      stack; they set a "pending" flag that fires exactly ONE follow-up after it settles. Combined
//      with the fast per-person read in main.js, one edit produces one `[contacts-writeback] auto`
//      run instead of the duplicate runs seen before.

const DEFAULT_DEBOUNCE_MS = 500;
const ALL_KEY = '__all__';

/**
 * @param {{
 *   run: (personId?: string) => Promise<any>,
 *   isEnabled: () => boolean,
 *   getCachedAuthStatus: () => string | undefined,
 *   getAuthStatus?: () => Promise<string>,
 *   debounceMs?: number,
 *   setTimeoutImpl?: typeof setTimeout,
 *   clearTimeoutImpl?: typeof clearTimeout,
 * }} deps
 */
function createAutoWriteback(deps) {
  const {
    run,
    isEnabled,
    getCachedAuthStatus,
    getAuthStatus,
    debounceMs = DEFAULT_DEBOUNCE_MS,
    setTimeoutImpl = setTimeout,
    clearTimeoutImpl = clearTimeout,
  } = deps;

  const timers = new Map(); // key -> pending trailing-debounce timeout
  const inFlight = new Set(); // key currently running (single-flight guard)
  const pending = new Set(); // key that got a trigger mid-run → run once more after

  const keyOf = (personId) =>
    typeof personId === 'string' && personId !== '' ? personId : ALL_KEY;

  /**
   * Trailing debounce keyed by personId: reset the timer on every call so a burst of saves for the
   * same person fires the run ONCE, `debounceMs` after the last trigger.
   */
  function schedule(personId) {
    const key = keyOf(personId);
    const existing = timers.get(key);
    if (existing) clearTimeoutImpl(existing);
    timers.set(
      key,
      setTimeoutImpl(() => {
        timers.delete(key);
        void execute(personId);
      }, debounceMs),
    );
  }

  /**
   * Run one pass for `personId`, coalescing overlaps. No-ops (silently) unless the toggle is on and
   * the cached auth is 'authorized' — so the auto path NEVER prompts and never spawns the auth helper
   * on the steady state. If a pass is already in flight for this key, remember to run once more when it
   * finishes rather than starting a concurrent/duplicate run.
   */
  async function execute(personId) {
    const key = keyOf(personId);
    if (inFlight.has(key)) {
      pending.add(key);
      return { skipped: 'coalesced' };
    }
    if (!isEnabled()) return { skipped: 'disabled' };

    // Cached-auth gate: trust the last-known status on the hot path; only fall back to a real spawn
    // when it has literally never been determined ('unknown' / missing).
    let authStatus = getCachedAuthStatus();
    if (authStatus !== 'authorized') {
      if ((!authStatus || authStatus === 'unknown') && typeof getAuthStatus === 'function') {
        authStatus = await getAuthStatus();
      }
      if (authStatus !== 'authorized') return { skipped: 'needs-access', authStatus };
    }

    inFlight.add(key);
    let res;
    try {
      res = await run(personId);
    } finally {
      inFlight.delete(key);
    }

    // The scoped pass lost the global run lock to a manual/enable full pass → retry shortly so the
    // edit still lands.
    if (res && res.skipped === 'busy') {
      schedule(personId);
      return res;
    }
    // Edits arrived while this pass ran → fire exactly one follow-up (not one per trigger).
    if (pending.has(key)) {
      pending.delete(key);
      schedule(personId);
    }
    return res;
  }

  return {
    schedule,
    execute,
    // Exposed for tests/introspection only.
    _timers: timers,
    _inFlight: inFlight,
    _pending: pending,
  };
}

module.exports = { createAutoWriteback, DEFAULT_DEBOUNCE_MS };
