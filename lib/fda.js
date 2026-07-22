'use strict';

const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');

// Full Disk Access (FDA) decision logic — pure + unit-testable, no Electron.
//
// IMPORTANT macOS reality: there is NO API to programmatically pop the FDA grant modal. FDA is NOT
// a promptable TCC permission (unlike Contacts/Camera); reading ~/Library/Messages/chat.db (or
// WhatsApp's Group Container) without it just fails silently. The MAX achievable is to deep-link the
// user straight to the Full Disk Access settings pane and guide them. This module only decides
// WHETHER to do that for a clicked source; main.js performs the actual `shell.openExternal`.
//
// FALSE-POSITIVE TRAP (measured on a real Mac): WhatsApp's group-container `ChatStorage.sqlite` is
// readable WITHOUT any Full Disk Access grant, while `~/Library/Messages/chat.db` (and Safari/TCC)
// return EPERM without it. So "any app source is readable ⇒ FDA granted" false-positives whenever
// WhatsApp is synced. `probeFullDiskAccess()` below decides FDA ONLY from paths that are
// DEFINITIVELY TCC-gated, never from WhatsApp.

/**
 * Paths that macOS TCC gates behind Full Disk Access AND that exist on essentially every Mac,
 * independent of whether the user uses Messages/WhatsApp. We probe THESE to decide FDA — never an app
 * source DB (WhatsApp's container reads without FDA, chat.db can be absent on a fresh Mac).
 *   - Safari/History.db: FDA-gated wherever Safari has run.
 *   - Messages/chat.db:  FDA-gated; may be absent on a Mac that never used Messages.
 *   - com.apple.TCC/TCC.db: the per-user TCC store — present on every Mac and always FDA-gated.
 */
function defaultGatedProbePaths(home = os.homedir()) {
  return [
    path.join(home, 'Library/Safari/History.db'),
    path.join(home, 'Library/Messages/chat.db'),
    path.join(home, 'Library/Application Support/com.apple.TCC/TCC.db'),
  ];
}

/**
 * Classify our access to one path by actually trying to open + read a byte:
 *   - 'readable' → open succeeded (this process CAN read a gated path ⇒ FDA granted)
 *   - 'blocked'  → EPERM/EACCES (present but TCC-blocked ⇒ FDA NOT granted)
 *   - 'absent'   → ENOENT (missing ⇒ inconclusive for FDA)
 *   - 'error'    → any other failure (inconclusive)
 */
function probeReadable(p, fsImpl = fs) {
  let fd;
  try {
    fd = fsImpl.openSync(p, 'r');
    return 'readable';
  } catch (e) {
    const code = e && e.code;
    if (code === 'EPERM' || code === 'EACCES') return 'blocked';
    if (code === 'ENOENT') return 'absent';
    return 'error';
  } finally {
    if (fd !== undefined) {
      try {
        fsImpl.closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}

/**
 * Determine app-wide Full Disk Access by probing definitively TCC-gated paths (NOT app source DBs).
 *   - granted: true  → at least one gated path is readable (we truly have FDA).
 *   - granted: false → no gated path readable. `blocked` says whether a gated path was present but
 *     EPERM (a definitive "not granted") vs everything absent/errored (unknown → default not-granted,
 *     so we offer the grant control instead of false-positiving).
 *
 * @param {{ paths?: string[], fsImpl?: typeof fs }} [o]
 * @returns {{ granted: boolean, blocked: boolean, evidence: string | null, checked: Array<{path:string,state:string}> }}
 */
function probeFullDiskAccess({ paths, fsImpl = fs } = {}) {
  const probePaths = paths || defaultGatedProbePaths();
  const checked = [];
  let anyBlocked = false;
  for (const p of probePaths) {
    const state = probeReadable(p, fsImpl);
    checked.push({ path: p, state });
    if (state === 'readable') return { granted: true, blocked: false, evidence: p, checked };
    if (state === 'blocked') anyBlocked = true;
  }
  return { granted: false, blocked: anyBlocked, evidence: null, checked };
}

// Deep link to System Settings ▸ Privacy & Security ▸ Full Disk Access (Ventura/Sonoma+).
const FDA_SETTINGS_URL = 'x-apple.systempreferences:com.apple.preference.security?Privacy_AllFilesAccess';
// Fallback if the specific FDA anchor ever fails: the Privacy & Security root (still the right place).
const FDA_SETTINGS_FALLBACK_URL = 'x-apple.systempreferences:com.apple.preference.security?Privacy';

/**
 * Decide what to do when the user clicks/enables a local-DB source, given the helper's availability
 * probe for it (`{ id, available, exists, needsFullDiskAccess }`).
 *
 * Reasons:
 *   - 'granted'       → readable now; proceed normally, NO settings jump.
 *   - 'fda-missing'   → the DB exists but can't be read (classic FDA gate) → open the FDA pane.
 *   - 'not-installed' → the DB file isn't there at all (WhatsApp not installed / not synced) → this
 *                       is NOT an FDA problem, so DON'T open the pane; show a distinct message.
 *
 * iMessage's chat.db effectively always exists on macOS, so a not-readable iMessage source is
 * treated as an FDA gate even in the unusual case the file probe says it's missing.
 *
 * @param {{ id?: string, available?: boolean, exists?: boolean, needsFullDiskAccess?: boolean }} info
 * @returns {{ openFda: boolean, reason: 'granted' | 'fda-missing' | 'not-installed' }}
 */
function fdaDecision(info = {}) {
  if (info.available) return { openFda: false, reason: 'granted' };

  // Present-but-unreadable is the unambiguous FDA symptom (helper already computes this).
  if (info.needsFullDiskAccess || (info.exists && !info.available)) {
    return { openFda: true, reason: 'fda-missing' };
  }

  // File not present. WhatsApp: the native app isn't installed/synced — not an FDA issue.
  if (info.id === 'whatsapp') return { openFda: false, reason: 'not-installed' };

  // iMessage (or any other DB source): chat.db normally exists, so treat as an FDA gate and
  // open the pane — the best-achievable action.
  return { openFda: true, reason: 'fda-missing' };
}

module.exports = {
  FDA_SETTINGS_URL,
  FDA_SETTINGS_FALLBACK_URL,
  fdaDecision,
  defaultGatedProbePaths,
  probeReadable,
  probeFullDiskAccess,
};
