'use strict';

// PER-DEVICE keys inside the otherwise-synced `settings` table — the DESKTOP mirror of dunbar-app's
// `src/data/device-local-settings.ts`.
//
// WHY a mirror rather than a shared module: the desktop is plain Node and can't import the phone's TS,
// exactly as `snapshotDigest` mirrors the app's `snapshotDigest` and `readSnapshotJson` mirrors its
// `readLocalSnapshotJson`.
//
// WHAT IT IS FOR HERE: `readSnapshotJson` omits these rows from the `/sync-snapshot.json` body, which also
// removes them from the digest computed over that body (the digest IS a hash of the body, so filtering the
// body filters the digest — there is no second place to change). The phone applies the identical filter to
// the body IT serves. That symmetry is the whole point: excluding these rows made the digest stop drifting
// on cursors neither device is allowed to adopt, so an idle pass can finally answer "unchanged".
//
// THE FAILURE THIS FIXES: the phone's `info_requests_last_pull` advances on EVERY foreground. It rode the
// snapshot body, `hydrateFromBytes` replaced `settings` wholesale so this Mac adopted the phone's value, and
// the next digest this Mac computed therefore differed from the one the phone had just memoized. The phone's
// change-detection gate was correctly ARMED the whole time; it missed on a digest MISMATCH instead, on every
// pass, and re-pulled ~17.7MB. Excluding the rows from the body breaks that loop; `hydrateFromBytes`
// additionally PRESERVES this Mac's own values (see `snapshotDeviceLocalSettings`), so its cursors describe
// its own sources rather than the phone's.
//
// THE TWO LISTS MUST STAY IDENTICAL. If one side omits a key from the body and the other includes it, that
// row is a permanent one-sided difference: `hasSnapshotDelta` never reads empty, every pass auto-applies and
// pushes, and the digest is invalidated again — the same shape as the `contact_points` re-mint bug. Both
// suites pin the SAME sorted vector (`test/deviceLocalSettings.test.js` here,
// `src/data/device-local-settings.test.ts` there), so adding a key on one side without the other fails that
// side's suite immediately. The admission bar for adding a key is documented on the app side; do not add one
// here without adding it there.

/** Exact-match per-device keys. Sorted, and pinned in that order by both suites. */
const DEVICE_LOCAL_SETTING_KEYS = [
  // Count of cold starts on THIS machine, gating the first-run hint window.
  'app_run_count',
  // Resume cursor for THIS machine's calendar backfill walk (oldest point scanned).
  'cal_backfill_through',
  // The birthday-titled events seen on THIS machine's calendars, read by the Assistant's birthday miner
  // (`appdb.listCalendarBirthdayEvents`). Rewritten with a fresh timestamp by every calendar sync.
  'cal_birthday_events',
  // Interval cursor for THIS machine's Google-calendar sync attempt.
  'cal_google_synced_at',
  // Summary of THIS machine's last calendar import, read back by Settings ▸ Connections. Its value embeds a
  // fresh ISO timestamp on every run, so it can never be absorbed by an identical-value guard.
  'cal_last_import_diag',
  // Resume cursor for THIS machine's calendar walk (forward bound).
  'cal_sync_through',
  // Throttle cursor for THIS machine's address-book auto-import.
  'contacts_last_sync',
  // Throttle cursor for THIS machine's answered-info-request poll — the one that advances on EVERY
  // foreground, which is what made the digest treadmill perpetual rather than occasional.
  'info_requests_last_pull',
  // Which nudge title THIS machine last used, so the next one doesn't repeat it.
  'last_nudge_variant',
];

/** Per-device key FAMILIES, for keys that embed a runtime id and so can't be matched exactly. */
const DEVICE_LOCAL_SETTING_PREFIXES = [
  // `shared_circle_last_pull:<sharedCircleId>` — per-circle throttle cursor for THIS machine's relay poll,
  // written with a fresh `Date.now()` each time the window opens.
  'shared_circle_last_pull:',
];

/**
 * Whether a `settings` row is per-device bookkeeping rather than synced user data.
 *
 * @param {unknown} key
 * @returns {boolean}
 */
function isDeviceLocalSettingKey(key) {
  if (typeof key !== 'string') return false;
  if (DEVICE_LOCAL_SETTING_KEYS.includes(key)) return true;
  return DEVICE_LOCAL_SETTING_PREFIXES.some((prefix) => key.startsWith(prefix));
}

/**
 * Drop the per-device rows from a `settings` list on its way into a snapshot body. Accepts either the
 * camelCase rows `readTableCamel` produces or raw snake_case rows — both carry `key`.
 *
 * @param {{ key?: unknown }[]} rows
 * @returns {{ key?: unknown }[]}
 */
function withoutDeviceLocalSettings(rows) {
  if (!Array.isArray(rows)) return [];
  return rows.filter((row) => !isDeviceLocalSettingKey(row && row.key));
}

module.exports = {
  DEVICE_LOCAL_SETTING_KEYS,
  DEVICE_LOCAL_SETTING_PREFIXES,
  isDeviceLocalSettingKey,
  withoutDeviceLocalSettings,
};
