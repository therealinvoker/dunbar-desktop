'use strict';

// Desktop sync-completion messaging (pure, electron-free so it's unit-testable under `node --test`).
//
// The phone↔Mac converge finishes ASYNCHRONOUSLY on the Mac: the phone acks and shows its own success
// immediately, then this Mac pulls + hydrates in the background (see `runDesktopConverge` in main.js).
// Until now the only feedback was a status line inside the Sync overlay, so a completed (or failed)
// sync was invisible whenever that overlay was closed or the window was unfocused. This module turns
// the before/after hydrate counts into a human success line (what CHANGED, as deltas), maps a pull
// failure to a plain-language
// reason, composes those into a channel-agnostic message (headline + pluggable detail lines) for the
// always-visible in-window TOAST, and decides when a NATIVE banner is warranted on top of it. main.js
// owns the Electron `Notification` + IPC; this stays a pure string/decision layer.

/** Format a count with thousands separators (e.g. 4213 → "4,213"). Non-finite input → "0". */
function formatCount(n) {
  const v = Number.isFinite(n) ? Math.trunc(n) : 0;
  return v.toLocaleString('en-US');
}

function num(x) {
  return Number.isFinite(x) ? Math.trunc(x) : 0;
}

/**
 * "1 person" / "4,213 people" — a formatted magnitude plus the matching noun form. Always describes
 * the SIZE of a quantity, so a negative input is rendered by its magnitude and the caller picks the
 * direction word ("removed"/"fewer") — we never emit "-5 people".
 */
function countNoun(n, singular, plural) {
  const v = Math.abs(num(n));
  return `${formatCount(v)} ${v === 1 ? singular : plural}`;
}

/**
 * Per-metric copy for a CHANGED count, in the order the body reads. `gained` covers the normal union
 * outcome; `lost` exists only so an impossible-in-theory shrink degrades into honest English instead of
 * a negative number. A count that didn't change contributes nothing.
 */
const DELTA_COPY = [
  {
    key: 'people',
    gained: (n) => `${countNoun(n, 'person', 'people')} added`,
    lost: (n) => `${countNoun(n, 'person', 'people')} removed`,
  },
  {
    key: 'circles',
    gained: (n) => `${countNoun(n, 'circle', 'circles')} added`,
    lost: (n) => `${countNoun(n, 'circle', 'circles')} removed`,
  },
  {
    key: 'touchpoints',
    gained: (n) => countNoun(n, 'new touchpoint', 'new touchpoints'),
    lost: (n) => countNoun(n, 'fewer touchpoint', 'fewer touchpoints'),
  },
];

/**
 * Describe WHAT CHANGED between the before/after hydrate summaries as one phrase per moved count
 * ("1 person added", "300 new touchpoints"). Unchanged counts are omitted entirely, so an unchanged
 * sync yields `[]` — the caller decides how to say "nothing to do".
 *
 * The numbers are a straight `after - before` of the same whole-DB `COUNT(*)` on both sides: no
 * clamping, smoothing, or filtering. If a delta ever looks too big, the honest reading is that the
 * database really did gain that many rows.
 *
 * @param {{people?:number,circles?:number,touchpoints?:number}} before
 * @param {{people?:number,circles?:number,touchpoints?:number}} after
 * @returns {string[]}
 */
function describeSyncDelta(before, after) {
  return DELTA_COPY.reduce((segments, metric) => {
    const delta = num(after && after[metric.key]) - num(before && before[metric.key]);
    if (delta > 0) segments.push(metric.gained(delta));
    // A union can't shrink, but if it somehow does, SAY so rather than hiding it behind a clamp.
    else if (delta < 0) segments.push(metric.lost(delta));
    return segments;
  }, []);
}

/**
 * Whether a hydrate actually MOVED any row count — i.e. {@link describeSyncDelta} found something to
 * report. The decision layer for "is this sync worth announcing?": a routine background reconcile that
 * changed nothing yields `false`, so the caller can stay silent instead of firing an "Already up to
 * date" banner on every phone foreground. Circle-assignment-only moves (no count delta) are tracked
 * separately by the caller's `circlesChanged` signal, so this is deliberately COUNTS-ONLY.
 *
 * @param {{people?:number,circles?:number,touchpoints?:number}} before
 * @param {{people?:number,circles?:number,touchpoints?:number}} after
 * @returns {boolean}
 */
function hasSyncDelta(before, after) {
  return describeSyncDelta(before, after).length > 0;
}

/** The copy for a sync that moved no ROW COUNTS but reassigned people between circles. */
const CIRCLES_SYNCED_BODY = 'Circles updated';

/**
 * Build the SUCCESS copy from the hydrate before/after summaries (`{ people, circles, touchpoints }`).
 * Reports what the sync CHANGED — "1 person added · 300 new touchpoints" — rather than before → after
 * totals, because the thing a user wants confirmed is what just arrived, not the size of their DB.
 *
 * PRECEDENCE (counts lead): when any row count moved, that delta copy is the whole story and wins the
 * body outright. Only when NO count moved do we consult `circlesChanged` — a signal that people were
 * reassigned between circles (same people, same number of circles/touchpoints, so no count reflects
 * it). That case reads "Circles updated" instead of the misleading "Already up to date". With genuinely
 * nothing changed we lead with "Already up to date" and keep the people total as a sanity check that
 * the sync really did read a populated database.
 *
 * WHY circles is only consulted at zero count-delta: the caller's cheap change signal is a whole-DB
 * aggregate, which ALSO shifts whenever people are added/removed — so it's only an unambiguous
 * "someone moved circles" signal when membership didn't change (i.e. no count delta). Gating it here
 * means an ordinary additive sync can never mislabel itself "Circles updated".
 *
 * @param {{people?:number,circles?:number,touchpoints?:number}} before
 * @param {{people?:number,circles?:number,touchpoints?:number}} after
 * @param {{ circlesChanged?: boolean }} [options]
 * @returns {{ title: string, body: string }}
 */
function buildSyncSuccess(before, after, options) {
  const segments = describeSyncDelta(before, after);
  if (segments.length) {
    return { title: 'Paired with your phone', body: segments.join(' · ') };
  }
  if (options && options.circlesChanged) {
    return { title: 'Paired with your phone', body: CIRCLES_SYNCED_BODY };
  }
  return {
    title: 'Paired with your phone',
    body: `Already up to date · ${countNoun(after && after.people, 'person', 'people')}`,
  };
}

/**
 * Turn raw transfer bytes into a progress descriptor. When the total is known (a Content-Length) it's
 * DETERMINATE — `percent` is clamped to 0..100 and integer-rounded; when it isn't (missing/zero total)
 * it's INDETERMINATE and `percent` is null so the view shows a sweeping bar instead of a filled value.
 * Pure, so main, the renderer, and tests share one definition.
 *
 * @param {number} received
 * @param {number} total
 * @returns {{ indeterminate: boolean, percent: number|null, received: number, total: number }}
 */
function formatSyncProgress(received, total) {
  const r = Math.max(0, num(received));
  const t = Math.max(0, num(total));
  if (t > 0) {
    const percent = Math.max(0, Math.min(100, Math.round((r / t) * 100)));
    return { indeterminate: false, percent, received: r, total: t };
  }
  return { indeterminate: true, percent: null, received: r, total: 0 };
}

/**
 * Build a stateful rate-limiter for progress emissions so a multi-MB transfer doesn't flood IPC.
 * Returns a function `(received, total)` that yields the formatted {@link formatSyncProgress} object
 * to send, or `null` when this tick should be skipped. Policy: always emit the FIRST tick and the
 * terminal 100%; otherwise emit only once the rounded percent has advanced by `minPercentStep`
 * (default 5). An INDETERMINATE transfer has no percent to step on, so it falls back to a time gate of
 * `minIntervalMs` (default 250ms). `now` is injectable for deterministic tests.
 *
 * @param {{ minPercentStep?: number, minIntervalMs?: number, now?: () => number }} [options]
 */
function createSyncProgressThrottle(options) {
  const opts = options || {};
  const minPercentStep = Number.isFinite(opts.minPercentStep) ? opts.minPercentStep : 5;
  const minIntervalMs = Number.isFinite(opts.minIntervalMs) ? opts.minIntervalMs : 250;
  const now = typeof opts.now === 'function' ? opts.now : Date.now;
  let started = false;
  let lastPercent = -Infinity;
  let lastAt = -Infinity;
  return function next(received, total) {
    const progress = formatSyncProgress(received, total);
    const at = now();
    let emit;
    if (!started) {
      emit = true;
    } else if (progress.indeterminate) {
      emit = at - lastAt >= minIntervalMs;
    } else if (progress.percent >= 100) {
      emit = lastPercent < 100;
    } else {
      emit = progress.percent - lastPercent >= minPercentStep;
    }
    if (!emit) return null;
    started = true;
    if (!progress.indeterminate) lastPercent = progress.percent;
    lastAt = at;
    return progress;
  };
}

/**
 * Map a converge-pull error to a short, plain-language, ACTIONABLE reason. The underlying `fetchFullDb`
 * messages are already user-facing; this collapses them into one concise sentence per failure mode so a
 * notification body / status line reads cleanly regardless of which layer threw.
 *
 * @param {unknown} err
 * @returns {string}
 */
function classifySyncFailure(err) {
  const msg = (err && err.message) || '';
  const code = (err && err.code) || '';
  const hay = `${msg} ${code}`;
  if (/timed out/i.test(hay)) {
    return 'Timed out pulling data from your phone. Open Pair devices and try again.';
  }
  if (/aborted|closed|truncated|before .*finished|outstanding|partial/i.test(hay)) {
    return "The transfer was cut off before it finished. Keep the phone's Pair devices screen open and try again.";
  }
  if (/expired|already used/i.test(hay)) {
    return 'That pairing link expired — reopen the QR on your phone.';
  }
  if (/reach your phone|ECONNREFUSED|ENETUNREACH|EHOSTUNREACH|ECONNRESET|network/i.test(hay)) {
    return "Couldn't reach your phone — make sure both are on the same Wi-Fi, then try again.";
  }
  return 'Something interrupted pairing before it finished. Try again.';
}

/**
 * Build the FAILURE copy for a converge pull that rejected (timeout / truncated transfer / unreachable
 * / expired token). Equal-visibility counterpart to {@link buildSyncSuccess}.
 *
 * @param {unknown} err
 * @returns {{ title: string, body: string }}
 */
function buildSyncFailure(err) {
  return { title: "Pairing didn't finish", body: classifySyncFailure(err) };
}

/**
 * How long the in-window toast stays up, per kind. Successes are informational, so they retire on
 * their own; failures are ACTIONABLE ("try again", "reconnect Wi-Fi") and must survive until the user
 * has read and dismissed them — an error that auto-hides is an error the user never acts on.
 */
const TOAST_DISMISS_MS = { success: 8000, error: 0 };

/** Trim + drop anything that isn't a non-empty string, so callers can pass sparse/optional lines. */
function normalizeDetails(details) {
  const list = Array.isArray(details) ? details : details == null ? [] : [details];
  return list.filter((d) => typeof d === 'string' && d.trim() !== '').map((d) => d.trim());
}

/**
 * Compose the CHANNEL-AGNOSTIC sync-completion message consumed by every surface: the in-window toast
 * (renderer), the native OS banner (main), and any future log/status line. This is the seam that keeps
 * the message content PLUGGABLE — `details` is an ordered list of extra summary lines that render
 * under the headline body, so a caller can report more about what a sync did (e.g. how circle
 * assignments were merged) WITHOUT this module or the toast knowing anything about that subject.
 *
 * `text` flattens headline + details onto one line for channels that can only show one (the native
 * banner body); `dismissAfterMs` carries the auto-dismiss policy so the renderer stays a dumb view.
 *
 * @param {{ kind?: 'success'|'error', title: string, body: string, details?: string[]|string }} input
 * @returns {{ kind: 'success'|'error', title: string, body: string, details: string[], text: string, dismissAfterMs: number }}
 */
function composeSyncMessage(input) {
  const kind = input && input.kind === 'error' ? 'error' : 'success';
  const title = (input && input.title) || '';
  const body = (input && input.body) || '';
  const details = normalizeDetails(input && input.details);
  return {
    kind,
    title,
    body,
    details,
    text: [body, ...details].filter(Boolean).join(' · '),
    dismissAfterMs: TOAST_DISMISS_MS[kind],
  };
}

/**
 * SUCCESS message for every channel: {@link buildSyncSuccess}'s people/circles/touchpoints headline
 * plus any caller-supplied `details` lines. `options.circlesChanged` flows through to the headline so
 * a circle-assignment-only sync reads "Circles updated" (see {@link buildSyncSuccess} for precedence).
 *
 * @param {{people?:number,circles?:number,touchpoints?:number}} before
 * @param {{people?:number,circles?:number,touchpoints?:number}} after
 * @param {string[]|string} [details] extra summary lines appended under the headline
 * @param {{ circlesChanged?: boolean }} [options]
 */
function buildSyncSuccessMessage(before, after, details, options) {
  return composeSyncMessage({ kind: 'success', ...buildSyncSuccess(before, after, options), details });
}

/**
 * FAILURE message for every channel: {@link buildSyncFailure}'s actionable reason plus any
 * caller-supplied `details` lines (e.g. what DID land before the transfer broke).
 *
 * @param {unknown} err
 * @param {string[]|string} [details] extra summary lines appended under the reason
 */
function buildSyncFailureMessage(err, details) {
  return composeSyncMessage({ kind: 'error', ...buildSyncFailure(err), details });
}

/**
 * Whether to raise a NATIVE OS banner for a completed/failed sync, now that an always-visible in-window
 * toast is the PRIMARY channel. The banner is the SECONDARY signal for the one case the toast can't
 * cover: the user can't see the window. So we fire it when the window is absent/destroyed/hidden/
 * minimized/unfocused, and stay quiet when they're already looking at a focused, visible window (the
 * toast is right there — a banner saying the same thing would be pure duplication).
 *
 * `toastDelivered: false` means the toast channel failed (no live renderer, IPC send threw), so the
 * banner becomes the ONLY feedback and fires regardless of focus. It defaults to true, which keeps the
 * one-argument call site behaving exactly as before.
 *
 * @param {null | { isDestroyed?: () => boolean, isVisible?: () => boolean, isMinimized?: () => boolean, isFocused?: () => boolean }} win
 * @param {{ toastDelivered?: boolean }} [options]
 * @returns {boolean}
 */
function shouldNotifyNatively(win, options) {
  if (options && options.toastDelivered === false) return true;
  if (!win) return true;
  try {
    if (typeof win.isDestroyed === 'function' && win.isDestroyed()) return true;
    const visible = typeof win.isVisible === 'function' ? win.isVisible() : true;
    const minimized = typeof win.isMinimized === 'function' ? win.isMinimized() : false;
    const focused = typeof win.isFocused === 'function' ? win.isFocused() : false;
    return !(visible && !minimized && focused);
  } catch {
    return true;
  }
}

module.exports = {
  TOAST_DISMISS_MS,
  CIRCLES_SYNCED_BODY,
  formatCount,
  countNoun,
  describeSyncDelta,
  hasSyncDelta,
  buildSyncSuccess,
  formatSyncProgress,
  createSyncProgressThrottle,
  classifySyncFailure,
  buildSyncFailure,
  composeSyncMessage,
  buildSyncSuccessMessage,
  buildSyncFailureMessage,
  shouldNotifyNatively,
};
