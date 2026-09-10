'use strict';

// Desktop ACTIVATION funnel — the two milestones the pairing funnel could never see.
//
// The pairing funnel (main.js `captureAppViewEvent('desktop_pair_*')`) only measures the OPTIONAL
// phone↔desktop sync path, so most desktop users — who just grant Full Disk Access and read their
// local iMessage/WhatsApp threads without ever pairing — showed up as a "false 0" at activation. The
// two events latched here complete a real `app_opened → desktop_fda_granted → desktop_thread_opened`
// funnel:
//   - desktop_fda_granted  — the first time this launch we observe Full Disk Access is granted (the
//                            permission gate every local-DB reader is blocked on).
//   - desktop_thread_opened — the first time this launch the user actually opens and reads a
//                            conversation thread (the "aha" — real messages on screen).
//
// PURE + idempotent so the Electron wiring in main.js just asks "should I emit?" and, on a true,
// forwards the event through the SAME consent-gated `captureAppViewEvent` bridge the pairing funnel
// uses. Once-per-LAUNCH latches (not once-ever): a funnel counts unique persons who ever reached a
// step, so re-emitting on the next launch is harmless and keeps the signal alive if a user reinstalls
// or the process restarts. No Electron, no DB — trivially unit-testable.

/** Event name emitted once per launch when Full Disk Access is first observed granted. */
const EVENT_FDA_GRANTED = 'desktop_fda_granted';
/** Event name emitted once per launch when the user first opens/reads a conversation thread. */
const EVENT_THREAD_OPENED = 'desktop_thread_opened';

let fdaGrantedEmitted = false;
let threadOpenedEmitted = false;

/**
 * Record that Full Disk Access is granted right now. Returns `true` EXACTLY ONCE per launch — on the
 * first granted observation — so the caller emits `EVENT_FDA_GRANTED` a single time; `false` on every
 * later call. Idempotent and side-effect-free beyond flipping its own latch.
 */
function noteFdaGranted() {
  if (fdaGrantedEmitted) return false;
  fdaGrantedEmitted = true;
  return true;
}

/**
 * Record that a conversation thread was successfully read. Returns `true` EXACTLY ONCE per launch — on
 * the first read — so the caller emits `EVENT_THREAD_OPENED` a single time; `false` thereafter. The
 * caller is responsible for only invoking this on a genuine, FDA-passed, user-initiated thread open
 * that returned data (not a background badge scan), so the event means "the user saw real messages".
 */
function noteThreadOpened() {
  if (threadOpenedEmitted) return false;
  threadOpenedEmitted = true;
  return true;
}

/** Test seam: clear both latches between cases. */
function __resetActivationFunnel() {
  fdaGrantedEmitted = false;
  threadOpenedEmitted = false;
}

module.exports = {
  EVENT_FDA_GRANTED,
  EVENT_THREAD_OPENED,
  noteFdaGranted,
  noteThreadOpened,
  __resetActivationFunnel,
};
