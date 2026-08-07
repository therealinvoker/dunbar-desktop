'use strict';

// The PINNED VECTOR half of the phone↔desktop lockstep guard, desktop side.
//
// `lib/deviceLocalSettings.js` mirrors dunbar-app's `src/data/device-local-settings.ts` because this process
// is plain Node and can't import the phone's TS. Both suites pin the SAME sorted vector, so adding a key on
// one side without the other fails that side's suite — which matters because an ASYMMETRIC exclusion is
// worse than no exclusion: the side that keeps sending a row the other omits produces a difference the app's
// `hasSnapshotDelta` can never resolve, so every pass auto-applies and pushes ~17MB forever. Same failure
// shape as the `contact_points` re-mint bug, and just as invisible — the sync still "works", it never rests.
//
// If you are here because this test failed after you added a key: add it to
// `dunbar-app/src/data/device-local-settings.ts` and ITS pinned vector too, then update the vector below.

const test = require('node:test');
const assert = require('node:assert');

const {
  DEVICE_LOCAL_SETTING_KEYS,
  DEVICE_LOCAL_SETTING_PREFIXES,
  isDeviceLocalSettingKey,
  withoutDeviceLocalSettings,
} = require('../lib/deviceLocalSettings');

/** MUST equal `DEVICE_LOCAL_SETTING_KEYS` in `dunbar-app/src/data/device-local-settings.ts`, in this order. */
const PINNED_KEYS = [
  'app_run_count',
  'cal_backfill_through',
  'cal_birthday_events',
  'cal_google_synced_at',
  'cal_last_import_diag',
  'cal_sync_through',
  'contacts_last_sync',
  'info_requests_last_pull',
  'last_nudge_variant',
];

/** MUST equal `DEVICE_LOCAL_SETTING_PREFIXES` in `dunbar-app/src/data/device-local-settings.ts`. */
const PINNED_PREFIXES = ['shared_circle_last_pull:'];

test('device-local settings: the list matches the vector the app mirror pins too', () => {
  assert.deepStrictEqual([...DEVICE_LOCAL_SETTING_KEYS], PINNED_KEYS);
  assert.deepStrictEqual([...DEVICE_LOCAL_SETTING_PREFIXES], PINNED_PREFIXES);
});

test('device-local settings: the list stays sorted, so the two sides are diffable by eye', () => {
  assert.deepStrictEqual([...DEVICE_LOCAL_SETTING_KEYS], [...DEVICE_LOCAL_SETTING_KEYS].sort());
});

test('device-local settings: classifies every pinned key, and the prefix family by any suffix', () => {
  assert.deepStrictEqual(PINNED_KEYS.filter(isDeviceLocalSettingKey), PINNED_KEYS);
  assert.strictEqual(isDeviceLocalSettingKey('shared_circle_last_pull:sc_abc123'), true);
});

test('device-local settings: does NOT classify genuinely shared settings, whose changes must still cross', () => {
  // The controls. If any of these were classified they would stop crossing to the peer entirely — a silent
  // data-loss bug, not merely a lost optimisation.
  const shared = [
    'theme_pref',
    'name_order',
    'my_profile',
    'anon_id',
    'cal_perm',
    'connected_cal_google',
    'contact_snapshot_ids',
    'shared_circle_for:work',
    'shared_circle_for_at:work',
    'shared_circle_for_tomb:work',
  ];

  assert.deepStrictEqual(shared.filter(isDeviceLocalSettingKey), []);
});

test('device-local settings: the prefix match is anchored, not a substring search', () => {
  assert.strictEqual(isDeviceLocalSettingKey('pref_shared_circle_last_pull:x'), false);
  assert.strictEqual(isDeviceLocalSettingKey('app_run_count_pref'), false);
});

test('device-local settings: tolerates a non-string key rather than throwing mid-serialize', () => {
  // `withoutDeviceLocalSettings` runs inside `readSnapshotJson`; a malformed row must not take down the
  // serve. A row with no usable key is simply not classified as device-local and rides the body as before.
  assert.strictEqual(isDeviceLocalSettingKey(undefined), false);
  assert.strictEqual(isDeviceLocalSettingKey(null), false);
  assert.strictEqual(isDeviceLocalSettingKey(42), false);
  assert.deepStrictEqual(withoutDeviceLocalSettings(null), []);
});

test('device-local settings: withoutDeviceLocalSettings drops per-device rows and keeps shared ones in order', () => {
  const rows = [
    { key: 'theme_pref', value: 'dark' },
    { key: 'info_requests_last_pull', value: '1770000000000' },
    { key: 'my_profile', value: '{"name":"Ada"}' },
    { key: 'shared_circle_last_pull:sc_1', value: '1770000000001' },
    { key: 'shared_circle_for:work', value: 'sc_1' },
  ];

  assert.deepStrictEqual(withoutDeviceLocalSettings(rows), [
    { key: 'theme_pref', value: 'dark' },
    { key: 'my_profile', value: '{"name":"Ada"}' },
    { key: 'shared_circle_for:work', value: 'sc_1' },
  ]);
  assert.strictEqual(rows.length, 5, 'the caller\u2019s list is not mutated');
});
