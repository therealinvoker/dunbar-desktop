'use strict';

// Desktop sync-completion messaging (pure, electron-free so it's unit-testable under `node --test`).
//
// The phone↔Mac converge finishes ASYNCHRONOUSLY on the Mac: the phone acks and shows its own success
// immediately, then this Mac pulls + hydrates in the background (see `runDesktopConverge` in main.js).
// Until now the only feedback was a status line inside the Sync overlay, so a completed (or failed)
// sync was invisible whenever that overlay was closed or the window was unfocused. This module turns
// the before/after hydrate counts into a human success line, maps a pull failure to a plain-language
// reason, and decides when a NATIVE banner is warranted (vs. relying on the in-window status). main.js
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
 * Build the SUCCESS copy from the hydrate before/after summaries (`{ people, circles, touchpoints }`).
 * Always reports people (as a `before → after` when it changed); appends circles/touchpoints only when
 * they changed, so the line stays tight. When nothing changed it says "already up to date".
 *
 * @param {{people?:number,circles?:number,touchpoints?:number}} before
 * @param {{people?:number,circles?:number,touchpoints?:number}} after
 * @returns {{ title: string, body: string }}
 */
function buildSyncSuccess(before, after) {
  const bp = num(before && before.people);
  const ap = num(after && after.people);
  const bc = num(before && before.circles);
  const ac = num(after && after.circles);
  const bt = num(before && before.touchpoints);
  const at = num(after && after.touchpoints);

  const peopleStr = ap === bp ? `${formatCount(ap)} people` : `${formatCount(bp)} → ${formatCount(ap)} people`;
  const extra = [];
  if (ac !== bc) extra.push(`${formatCount(bc)} → ${formatCount(ac)} circles`);
  if (at !== bt) extra.push(`${formatCount(bt)} → ${formatCount(at)} touchpoints`);

  const anyChange = ap !== bp || extra.length > 0;
  const body = anyChange ? [peopleStr, ...extra].join(' · ') : `${peopleStr} · already up to date`;
  return { title: 'Synced with your phone', body };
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
    return 'Timed out pulling data from your phone. Open Sync devices and try again.';
  }
  if (/aborted|closed|truncated|before .*finished|outstanding|partial/i.test(hay)) {
    return "The transfer was cut off before it finished. Keep the phone's Sync devices screen open and try again.";
  }
  if (/expired|already used/i.test(hay)) {
    return 'That sync link expired — reopen the QR on your phone.';
  }
  if (/reach your phone|ECONNREFUSED|ENETUNREACH|EHOSTUNREACH|ECONNRESET|network/i.test(hay)) {
    return "Couldn't reach your phone — make sure both are on the same Wi-Fi, then try again.";
  }
  return 'Something interrupted the sync before it finished. Try again.';
}

/**
 * Build the FAILURE copy for a converge pull that rejected (timeout / truncated transfer / unreachable
 * / expired token). Equal-visibility counterpart to {@link buildSyncSuccess}.
 *
 * @param {unknown} err
 * @returns {{ title: string, body: string }}
 */
function buildSyncFailure(err) {
  return { title: "Sync didn't finish", body: classifySyncFailure(err) };
}

/**
 * Whether to raise a NATIVE OS banner for a completed/failed sync. We fire it UNLESS the user is
 * actively looking at a visible, non-minimized, focused window — where the in-overlay status line plus
 * the app-view reload is the better, quieter feedback. Absent/destroyed/hidden/minimized/unfocused →
 * the sync would otherwise be invisible, so a banner is warranted. Tolerant of a partial/fake window.
 *
 * @param {null | { isDestroyed?: () => boolean, isVisible?: () => boolean, isMinimized?: () => boolean, isFocused?: () => boolean }} win
 * @returns {boolean}
 */
function shouldNotifyNatively(win) {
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
  formatCount,
  buildSyncSuccess,
  classifySyncFailure,
  buildSyncFailure,
  shouldNotifyNatively,
};
