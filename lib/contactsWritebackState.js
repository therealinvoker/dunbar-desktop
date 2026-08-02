'use strict';

// Desktop-local state for the "Let Dunbar update my Contacts" write-back feature (Phase B step 1).
//
// WHY a desktop-local JSON file (not the appdb `settings` table): this is a MAC-ONLY feature whose
// bookkeeping must NOT ride the phone↔desktop device-sync snapshot. The appdb `settings` table is
// mirrored into readSnapshotJson (it syncs to the phone), so putting a Mac-only toggle + a growing
// per-person watermark map there would leak write-back bookkeeping to a device that can't use it.
// Instead we keep it beside the other desktop-local state files (sync-session-token, app-view-port,
// assistant-scan.json) as a small JSON blob in userData. No schema change; never synced.
//
// Shape (all optional, forward-compatible):
//   {
//     enabled: boolean,               // the toggle (default OFF)
//     authStatus: string,            // last-known Contacts write auth ('authorized'|'denied'|…)
//     watermarks: {                  // per-person write-back bookkeeping, keyed by people.id
//       [personId]: {
//         at: number,                // epoch-ms watermark: manual edits at/older than this are synced
//         baseline: { name?, phone?, email?, mailingAddress? }  // last value Dunbar wrote/confirmed on the card
//       }
//     }
//   }
//
// Everything is best-effort: a read/parse failure degrades to defaults (feature OFF), a write failure
// is swallowed (the next run retries). The file path is injectable so tests never touch real userData.

const fs = require('node:fs');
const path = require('node:path');

// The write-back fields whose last-written value we remember as the per-person baseline. MUST include
// EVERY field runWriteback can push (name/phone/email/mailingAddress) — otherwise a successful write of
// an omitted field records NO baseline, and the next edit's 3-way no-conflict check sees an empty
// baseline (card !== baseline) and falsely reports a conflict instead of a safe overwrite. `mailingAddress`
// was previously missing here, which is exactly why a re-edited address kept landing in "needs review".
const BASELINE_FIELDS = ['name', 'phone', 'email', 'mailingAddress'];

// Resolved lazily from Electron's userData when available; overridable via configure() (tests + main).
let filePath = null;

// Electron `app` may be absent under plain `node --test`; degrade to null (tests call configure()).
let electronApp = null;
try {
  electronApp = require('electron').app || null;
} catch {
  electronApp = null;
}

function defaultFilePath() {
  if (filePath) return filePath;
  if (electronApp && typeof electronApp.getPath === 'function') {
    return path.join(electronApp.getPath('userData'), 'contacts-writeback.json');
  }
  return null;
}

/** Point the store at an explicit file (tests + main startup). */
function configure(explicitPath) {
  filePath = explicitPath || null;
}

function emptyState() {
  return { enabled: false, authStatus: 'unknown', watermarks: {} };
}

/** Read + normalize the whole state. Never throws — any failure yields defaults (feature OFF). */
function load() {
  const p = defaultFilePath();
  if (!p) return emptyState();
  let raw;
  try {
    raw = fs.readFileSync(p, 'utf8');
  } catch {
    return emptyState();
  }
  try {
    const obj = JSON.parse(raw);
    if (!obj || typeof obj !== 'object') return emptyState();
    return {
      enabled: obj.enabled === true,
      authStatus: typeof obj.authStatus === 'string' ? obj.authStatus : 'unknown',
      watermarks: normalizeWatermarks(obj.watermarks),
    };
  } catch {
    return emptyState();
  }
}

function normalizeWatermarks(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const [id, entry] of Object.entries(raw)) {
    if (!entry || typeof entry !== 'object') continue;
    const at = Number(entry.at);
    const baseline = entry.baseline && typeof entry.baseline === 'object' ? entry.baseline : {};
    const clean = {};
    for (const f of BASELINE_FIELDS) {
      if (typeof baseline[f] === 'string' && baseline[f] !== '') clean[f] = baseline[f];
    }
    out[id] = { at: Number.isFinite(at) ? at : 0, baseline: clean };
  }
  return out;
}

/** Persist the whole state (best-effort; never throws). */
function save(state) {
  const p = defaultFilePath();
  if (!p) return;
  const clean = {
    enabled: state && state.enabled === true,
    authStatus: state && typeof state.authStatus === 'string' ? state.authStatus : 'unknown',
    watermarks: normalizeWatermarks(state && state.watermarks),
  };
  try {
    fs.writeFileSync(p, JSON.stringify(clean, null, 2));
  } catch {
    // Best-effort; a failed write just means the next run recomputes from the previous file.
  }
}

/** True when the toggle is ON. */
function isEnabled() {
  return load().enabled === true;
}

/** Persist the toggle; returns the merged state. */
function setEnabled(enabled) {
  const state = load();
  state.enabled = enabled === true;
  save(state);
  return state;
}

/** Persist the last-known auth status; returns the merged state. */
function setAuthStatus(status) {
  const state = load();
  state.authStatus = typeof status === 'string' ? status : 'unknown';
  save(state);
  return state;
}

/** The stored watermark entry for a person, or null. */
function getWatermark(personId) {
  const state = load();
  return state.watermarks[personId] || null;
}

/**
 * Advance a person's watermark to `at` and merge the per-field `baseline` (the values we just wrote /
 * confirmed on the card). Best-effort persist. Returns the merged state.
 */
function advanceWatermark(personId, at, baseline) {
  if (!personId) return load();
  const state = load();
  const prev = state.watermarks[personId] || { at: 0, baseline: {} };
  const nextBaseline = { ...prev.baseline };
  if (baseline && typeof baseline === 'object') {
    for (const f of BASELINE_FIELDS) {
      if (typeof baseline[f] === 'string' && baseline[f] !== '') nextBaseline[f] = baseline[f];
    }
  }
  const nextAt = Number.isFinite(Number(at)) ? Math.max(prev.at || 0, Number(at)) : prev.at || 0;
  state.watermarks[personId] = { at: nextAt, baseline: nextBaseline };
  save(state);
  return state;
}

module.exports = {
  configure,
  emptyState,
  load,
  save,
  isEnabled,
  setEnabled,
  setAuthStatus,
  getWatermark,
  advanceWatermark,
  // exported for tests
  BASELINE_FIELDS,
  normalizeWatermarks,
};
