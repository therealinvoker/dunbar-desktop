'use strict';

// Pure formatter + parser for the desktop chrome's Google Calendar "connected" pill.
//
// WHY this exists (the persistence bug it fixes): the renderer's `gcalConnected` flag is in-memory
// only — it starts falsy on every renderer load, so after a reload/restart the Google Calendar row
// reverted to "Connect…" even though the connection was still on file. The REAL connected state lives
// in the app's SQLite `settings` table under `connected_cal_google` (written by dunbar-app's
// `importAndRecordGoogleCalendar` → `serializeCalendarAccounts`), plus a per-account refresh token
// (`cal_refresh_token::<email>`). main.js can read that same table via `appdb.getSetting`, so the
// chrome rehydrates the connected pill on startup without re-authing. This module turns the persisted
// marker into the { connected, count, label, title } the chrome needs, and is pure so it's unit
// testable with no Electron / DB.
//
// It ALSO shortens the label (the second, originally-tasked bug): the marker's account list can
// include a Google group/shared-calendar RESOURCE id (`…@group.calendar.google.com`) — a machine
// identifier, not a human email — which is long and ugly. We render a compact primary-plus-count
// summary, substitute group ids with a friendly label, and keep the full raw list in the `title`
// tooltip so nothing is lost.
//
// The parse mirrors dunbar-app/src/lib/calendar-accounts.ts `parseCalendarAccounts` (JSON list of
// `{ email, message }`, with a legacy plain-string marker read as one anonymous account) so the two
// sides agree byte-for-byte on what "connected" means.

// Suffix of a Google shared/group calendar resource id — a machine identifier, never a human inbox.
const GROUP_CALENDAR_SUFFIX = '@group.calendar.google.com';

/** Trim + lower-case a candidate email/id; '' for anything non-stringy. */
function normalize(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

/** True when `value` is a Google group/shared-calendar resource id (…@group.calendar.google.com). */
function isGroupCalendarId(value) {
  return normalize(value).endsWith(GROUP_CALENDAR_SUFFIX);
}

/**
 * A human-readable name for one connected account/calendar id. A real inbox address is shown as-is; a
 * group/shared calendar resource id (which no human would recognize) becomes a friendly label. The
 * data only carries the raw id/email (no calendar summary/display name), so "Shared calendar" is the
 * best available substitute — the raw id is preserved in the tooltip via {@link formatConnectedAccountsTitle}.
 */
function friendlyAccountName(value) {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (!trimmed) return '';
  return isGroupCalendarId(trimmed) ? 'Shared calendar' : trimmed;
}

/**
 * Parse the persisted `connected_cal_google` marker into a list of `{ email, message }`. Mirrors
 * dunbar-app's `parseCalendarAccounts`: a JSON array is read as the account list; a legacy plain
 * success-summary string is read as a single anonymous account (email ''); anything empty → [].
 * @param {string|undefined|null} raw
 * @returns {Array<{ email:string, message:string }>}
 */
function parseConnectedAccounts(raw) {
  if (!raw || typeof raw !== 'string') return [];
  const trimmed = raw.trim();
  if (!trimmed) return [];
  try {
    const parsed = JSON.parse(trimmed);
    if (Array.isArray(parsed)) {
      return parsed
        .filter((a) => !!a && typeof a === 'object')
        .map((a) => ({
          email: normalize(a.email),
          message: typeof a.message === 'string' ? a.message : '',
        }));
    }
  } catch {
    // Not JSON → the legacy single-string marker; treat it as one anonymous account.
  }
  return [{ email: '', message: trimmed }];
}

/** The account to lead the compact label with: prefer a real human inbox, else the first identity. */
function pickPrimaryName(named) {
  const human = named.find((a) => a.email && !isGroupCalendarId(a.email));
  if (human) return friendlyAccountName(human.email);
  return named.length ? friendlyAccountName(named[0].email) : '';
}

/**
 * Compact pill text for the connected Google Calendar row. One named account shows its friendly name;
 * several show "<primary> +N more" (primary preferring a human email over a shared-calendar id) so the
 * row never overflows. A legacy anonymous marker falls back to its stored summary, else "Connected".
 * @param {Array<{ email:string, message:string }>} accounts
 * @returns {string}
 */
function formatConnectedAccountsLabel(accounts) {
  if (!Array.isArray(accounts) || accounts.length === 0) return '';
  const named = accounts.filter((a) => a.email);
  if (named.length === 0) return accounts[0].message || 'Connected';
  if (named.length === 1) return friendlyAccountName(named[0].email);
  const primary = pickPrimaryName(named);
  return `${primary} +${named.length - 1} more`;
}

/**
 * Full detail for the pill's `title` tooltip: the RAW account ids/emails (so the shared-calendar id is
 * still inspectable), prefixed with the count when more than one is connected. Falls back to a legacy
 * marker's stored summary, else a generic connected line.
 * @param {Array<{ email:string, message:string }>} accounts
 * @returns {string}
 */
function formatConnectedAccountsTitle(accounts) {
  if (!Array.isArray(accounts) || accounts.length === 0) return '';
  const emails = accounts.map((a) => a.email).filter(Boolean);
  if (emails.length === 0) return accounts[0].message || 'Google Calendar connected';
  const list = emails.join(', ');
  return emails.length > 1 ? `${emails.length} Google accounts · ${list}` : list;
}

/**
 * Summarize the persisted connected marker for the chrome: whether Google Calendar is connected, how
 * many named accounts are on file, the compact pill label, and the full-detail tooltip. This is the
 * single value the `gcal-connection-status` IPC returns; the renderer just paints it.
 * @param {string|undefined|null} raw  the `connected_cal_google` setting value
 * @returns {{ connected:boolean, count:number, label:string, title:string }}
 */
function summarizeCalendarConnection(raw) {
  const accounts = parseConnectedAccounts(raw);
  return {
    connected: accounts.length > 0,
    count: accounts.filter((a) => a.email).length,
    label: formatConnectedAccountsLabel(accounts),
    title: formatConnectedAccountsTitle(accounts),
  };
}

module.exports = {
  GROUP_CALENDAR_SUFFIX,
  isGroupCalendarId,
  friendlyAccountName,
  parseConnectedAccounts,
  formatConnectedAccountsLabel,
  formatConnectedAccountsTitle,
  summarizeCalendarConnection,
};
