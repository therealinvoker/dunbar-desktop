'use strict';

// The phone↔desktop lockstep guard, desktop side.
//
// `lib/deviceLocalSettings.js` mirrors dunbar-app's `src/data/device-local-settings.ts` because this process
// is plain Node and can't import the phone's TS. An ASYMMETRIC exclusion is worse than no exclusion: the
// side that keeps sending a row the other omits either produces a difference the app's `hasSnapshotDelta`
// can never resolve (a churning cursor — every pass auto-applies and pushes ~17MB forever, same shape as the
// `contact_points` re-mint bug) or, for a static flag, gets SEEDED onto the peer by `unionByKey` because the
// app's `mergeSettings` does not filter its incoming side.
//
// THE GUARD IS IN TWO PARTS, and the second is the one with teeth:
//   1. The PINNED VECTOR below, which both repos carry identically. It catches a change to THIS repo's list
//      that forgets to update THIS repo's vector.
//   2. THE SIBLING READ, which parses `dunbar-app`'s list off disk and asserts it equals that same vector.
//
// Part 1 alone was believed to enforce the cross-repo contract and never did: it only ever compares a list
// against a literal in its own repo, so adding a key to the app (and updating the APP's vector, as you are
// supposed to) leaves both suites green while the lists diverge. `location_priming_declined` shipped
// one-sided that way and no suite noticed. Part 2 is what actually fails on drift.
//
// If you are here because part 1 failed: add the key to `dunbar-app/src/data/device-local-settings.ts` and
// ITS pinned vector too, then update the vector below. If part 2 failed, the two checkouts genuinely
// disagree — reconcile them before pushing.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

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
  'location_priming_declined',
];

/** MUST equal `DEVICE_LOCAL_SETTING_PREFIXES` in `dunbar-app/src/data/device-local-settings.ts`. */
const PINNED_PREFIXES = ['shared_circle_last_pull:'];

test('device-local settings: the list matches the vector the app mirror pins too', () => {
  assert.deepStrictEqual([...DEVICE_LOCAL_SETTING_KEYS], PINNED_KEYS);
  assert.deepStrictEqual([...DEVICE_LOCAL_SETTING_PREFIXES], PINNED_PREFIXES);
});

/** The app-side mirror in a sibling checkout: `<workspace>/dunbar-app` next to `<workspace>/dunbar-desktop`. */
const APP_MIRROR = path.resolve(
  __dirname,
  '..',
  '..',
  'dunbar-app',
  'src',
  'data',
  'device-local-settings.ts',
);

/**
 * Pull a `const NAME = [ ... ];` list of single-quoted literals out of TS/JS source text.
 *
 * Line comments are stripped BEFORE anything else is located, because both lists are densely annotated and
 * the prose is full of apostrophes ("doesn't", "device's") that would otherwise read as literal delimiters
 * and manufacture phantom entries. Anchored on `const NAME` so a mention of the name in the module doc
 * can't be mistaken for the declaration.
 *
 * @param {string} source
 * @param {string} name
 * @returns {string[] | null} the literals in declaration order, or null when the declaration isn't found
 */
function readStringArrayLiteral(source, name) {
  const opener = new RegExp(`const\\s+${name}[^=]*=\\s*\\[`).exec(source);
  if (!opener) return null;
  const rest = source.slice(opener.index + opener[0].length).replace(/\/\/[^\n]*/g, '');
  const end = rest.indexOf('];');
  if (end === -1) return null;
  return [...rest.slice(0, end).matchAll(/'([^']*)'/g)].map((m) => m[1]);
}

// THE CHECK WITH TEETH. Everything else in this file compares this repo against itself; this is the only
// assertion that can observe the phone. Skipped rather than failed when there is no sibling checkout, so a
// bare CI container doesn't red-flag on a repo it was never given — which does mean a developer's push is
// the enforcement point. That is where the drift is introduced, so that is where it is caught.
test('device-local settings: the app mirror in the sibling checkout holds the IDENTICAL list', (t) => {
  if (!fs.existsSync(APP_MIRROR)) {
    t.skip(`no sibling dunbar-app checkout at ${APP_MIRROR}`);
    return;
  }

  const source = fs.readFileSync(APP_MIRROR, 'utf8');
  const keys = readStringArrayLiteral(source, 'DEVICE_LOCAL_SETTING_KEYS');
  const prefixes = readStringArrayLiteral(source, 'DEVICE_LOCAL_SETTING_PREFIXES');

  // A parse miss must FAIL rather than quietly pass: the guard is worthless if a refactor on the app side
  // can silently turn it off.
  assert.ok(keys, `could not parse DEVICE_LOCAL_SETTING_KEYS out of ${APP_MIRROR}`);
  assert.ok(prefixes, `could not parse DEVICE_LOCAL_SETTING_PREFIXES out of ${APP_MIRROR}`);

  assert.deepStrictEqual(
    keys,
    PINNED_KEYS,
    'dunbar-app\u2019s DEVICE_LOCAL_SETTING_KEYS has drifted from this repo\u2019s mirror — add the ' +
      'missing key to lib/deviceLocalSettings.js and PINNED_KEYS above, or remove it on both sides',
  );
  assert.deepStrictEqual(prefixes, PINNED_PREFIXES, 'dunbar-app\u2019s prefix list has drifted');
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
