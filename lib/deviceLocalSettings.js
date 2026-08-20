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
// THE TWO LISTS MUST STAY IDENTICAL, and asymmetry breaks in two different ways depending on the key. A
// CHURNING cursor one side omits and the other sends is a permanent one-sided difference: `hasSnapshotDelta`
// never reads empty, every pass auto-applies and pushes, and the digest is invalidated again — the same
// shape as the `contact_points` re-mint bug. A STATIC flag converges instead of treadmilling, but converges
// onto the WRONG value: the app's `mergeSettings` does not filter the incoming side, so `unionByKey` seeds
// the row onto a peer that is MISSING it. Neither is acceptable, so the lists move together or not at all.
//
// HOW THAT IS ENFORCED. Both suites pin the SAME sorted vector (`test/deviceLocalSettings.test.js` here,
// `src/data/device-local-settings.test.ts` there) AND each suite parses the OTHER repo's list off disk and
// asserts it equals that vector. The pinned vector alone could never catch cross-repo drift — it only ever
// compared a list against a literal in its own repo, so a key added on one side (with that side's vector
// dutifully updated) left both suites green while the lists silently diverged. That is exactly how
// `location_priming_declined` shipped one-sided. The sibling read is what closes it; it SKIPS when the
// sibling checkout is absent, so it guards a developer's push rather than a bare CI container.
//
// The admission bar for adding a key is documented on the app side; do not add one here without adding it
// there.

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
  // Whether the user waved off the add-a-contact location soft-ask ON THAT DEVICE. Admitted on the app's
  // HARM bar rather than its churn bar: it is a one-shot flag that never advances on its own, but it is a
  // PERMISSION decision, and a permission is a property of one device's OS.
  //
  // This Mac never WRITES it — the app's `useAddedLocation` returns early when not native — so the only
  // copy this machine can hold is one a phone pushed. Serving that copy back is exactly what this entry
  // prevents, and it is the reason the key had to be mirrored rather than left to the app's own filter:
  // the app's `mergeSettings` does not filter the INCOMING side, and `unionByKey` SEEDS a key the local
  // side is MISSING. So a Mac holding a stale decline would hand it to a NEW iPhone that never declined
  // and still holds an unspent iOS prompt — that phone then silently never offers location capture.
  'location_priming_declined',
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
