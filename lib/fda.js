'use strict';

// Full Disk Access (FDA) decision logic — pure + unit-testable, no Electron.
//
// IMPORTANT macOS reality: there is NO API to programmatically pop the FDA grant modal. FDA is NOT
// a promptable TCC permission (unlike Contacts/Camera); reading ~/Library/Messages/chat.db (or
// WhatsApp's Group Container) without it just fails silently. The MAX achievable is to deep-link the
// user straight to the Full Disk Access settings pane and guide them. This module only decides
// WHETHER to do that for a clicked source; main.js performs the actual `shell.openExternal`.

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
};
