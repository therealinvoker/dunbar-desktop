'use strict';

// PER-DEVICE SETTINGS KEYS DO NOT CROSS, AND DO NOT MOVE THE DIGEST — the desktop half of the fix.
//
// The bug this file pins down. A handful of `settings` rows are per-device bookkeeping (see
// `lib/deviceLocalSettings.js`): `info_requests_last_pull` advances on EVERY phone foreground,
// `cal_last_import_diag` is rewritten with a fresh ISO timestamp after every calendar import. They used to
// ride the snapshot body, and `hydrateFromBytes` replaced `settings` WHOLESALE from the phone's bytes — so
// every `/sync-push` made this Mac adopt the phone's cursors, and the next digest this Mac computed differed
// from the one the phone had just memoized. The phone's change-detection gate was ARMED and correct
// throughout (`version now 7, last merged at 7`); it missed on a digest MISMATCH instead, every pass, and
// re-pulled ~17.7MB. Nothing converged, because the phone dirtied it again before the next pass.
//
// Two changes, and BOTH are needed: `readSnapshotJson` omits the rows from the body it serves and hashes, and
// `hydrateFromBytes` puts this Mac's own values back after the byte-swap. The last test here is the one that
// matters — a push whose only difference is per-device cursors must leave the served digest EXACTLY where the
// phone memoized it.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const appdb = require('../lib/appdb');
const { snapshotDigest } = require('../lib/snapshotDigest');

/** A fresh, schema-complete desktop DB in a temp dir. */
async function freshDb() {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar-devlocal-')), 'dunbar.db');
  await appdb.initAppDb(file);
  return file;
}

const run = (sql, params) => appdb.handle({ op: 'run', sql, params });
const all = (sql, params) => appdb.handle({ op: 'all', sql, params }).rows;
const setSetting = (key, value) =>
  run('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)', [key, value]);
const readSetting = (key) => {
  const rows = all('SELECT value FROM settings WHERE key = ?', [key]);
  return rows.length === 0 ? null : rows[0].value;
};
const bodySettings = (json) => JSON.parse(json).settings.map((row) => row.key).sort();

/** A person with no email/phone, so the contact-point backfill has nothing to mint and can't perturb a digest. */
function seedSharedData() {
  run(
    "INSERT INTO people (id,name,initials,circle,cadence,channel_label,last_contact_at,created_at) " +
      "VALUES ('p1','Ada Lovelace','AL','inner','weekly','',0,0)",
  );
  setSetting('theme_pref', 'dark');
  setSetting('name_order', 'first-last');
}

/** The per-device rows as THIS Mac holds them. */
function seedDesktopCursors() {
  setSetting('app_run_count', '12');
  setSetting('info_requests_last_pull', '1000');
  setSetting('cal_last_import_diag', '{"at":"2026-08-05T10:00:00.000Z","calendars":["mac@work"]}');
  setSetting('shared_circle_last_pull:sc_1', '1000');
}

test('device-local sync: the served body omits per-device keys and carries the shared ones', async () => {
  await freshDb();
  seedSharedData();
  seedDesktopCursors();

  const body = appdb.readSnapshotJson();

  assert.deepStrictEqual(bodySettings(body), ['name_order', 'theme_pref']);
  assert.ok(!body.includes('info_requests_last_pull'), 'the poll cursor does not ride the body');
  assert.ok(!body.includes('2026-08-05T10:00:00.000Z'), 'the calendar diagnostic does not ride the body');
});

test('device-local sync: the omitted rows stay in the local DB — not synced, not deleted', async () => {
  await freshDb();
  seedSharedData();
  seedDesktopCursors();

  appdb.readSnapshotJson();

  // The whole point of the filter is that these keep working locally: the Settings ▸ Connections screen and
  // the throttles that read them must be untouched by the fact that they no longer cross.
  assert.strictEqual(readSetting('app_run_count'), '12');
  assert.strictEqual(readSetting('info_requests_last_pull'), '1000');
  assert.ok(readSetting('cal_last_import_diag').includes('mac@work'));
});

test('device-local sync: the DIGEST is invariant to a per-device write, and still moves for a shared one', async () => {
  await freshDb();
  seedSharedData();
  seedDesktopCursors();

  const before = snapshotDigest(appdb.readSnapshotJson());

  // Exactly what an idle pass does: advance the poll cursor, rewrite the calendar diagnostic with a fresh
  // timestamp, bump the launch count. Nothing the user can see has changed.
  setSetting('info_requests_last_pull', '2000');
  setSetting('cal_last_import_diag', '{"at":"2026-08-05T19:30:00.000Z","calendars":["mac@work"]}');
  setSetting('app_run_count', '13');
  setSetting('shared_circle_last_pull:sc_1', '2000');
  const afterIdleWrites = snapshotDigest(appdb.readSnapshotJson());

  // …and the control. A genuinely shared setting MUST still move the digest, or a real preference change
  // would never reach the phone — a silent data-loss bug, which is strictly worse than a lost optimisation.
  setSetting('theme_pref', 'light');
  const afterRealEdit = snapshotDigest(appdb.readSnapshotJson());

  assert.strictEqual(afterIdleWrites, before, 'per-device writes leave the digest exactly where it was');
  assert.notStrictEqual(afterRealEdit, before, 'a shared setting change still forces a full pull');
});

test('device-local sync: hydrateFromBytes keeps THIS Mac\u2019s cursors and drops the phone\u2019s', async () => {
  await freshDb();
  seedSharedData();

  // Build the phone's bytes: same shared data, but the PHONE's per-device readings — a much higher launch
  // count, a fresher poll cursor, and a diagnostic naming the phone's own calendars.
  setSetting('app_run_count', '427');
  setSetting('info_requests_last_pull', '9999');
  setSetting('cal_last_import_diag', '{"at":"2026-08-06T02:26:04.336Z","calendars":["phone@personal"]}');
  setSetting('shared_circle_last_pull:sc_1', '9999');
  // A real shared change the phone made in the same pass, which MUST come across.
  setSetting('theme_pref', 'light');
  const phoneBytes = appdb.exportBytes();

  // Put this Mac back to its own state (the phone's bytes were built on the phone, not here).
  seedDesktopCursors();
  setSetting('theme_pref', 'dark');

  appdb.hydrateFromBytes(phoneBytes);

  // This Mac's own cursors survived, value for value…
  assert.strictEqual(readSetting('app_run_count'), '12', 'the launch count is this Mac\u2019s, not the phone\u2019s');
  assert.strictEqual(readSetting('info_requests_last_pull'), '1000', 'the poll cursor is not fast-forwarded past interactions this Mac has not seen');
  assert.ok(
    readSetting('cal_last_import_diag').includes('mac@work'),
    'Settings ▸ Connections still reports THIS Mac\u2019s last calendar import, not the phone\u2019s',
  );
  assert.strictEqual(readSetting('shared_circle_last_pull:sc_1'), '1000', 'the prefix family is preserved too');
  // …while the genuinely shared change DID come across, which is the half that proves this is a row-level
  // preservation and not the whole `settings` table being pinned.
  assert.strictEqual(readSetting('theme_pref'), 'light', 'a real setting change the phone made still lands');
});

test('device-local sync: hydrateFromBytes does not ADOPT a phone cursor this Mac has no value for', async () => {
  await freshDb();
  seedSharedData();

  setSetting('info_requests_last_pull', '9999');
  const phoneBytes = appdb.exportBytes();
  run("DELETE FROM settings WHERE key = 'info_requests_last_pull'");

  appdb.hydrateFromBytes(phoneBytes);

  // Deliberately NOT a local-wins union (which is right for the relay registry, where a peer row is the same
  // state seen from another device). A per-device row is a reading of a source this Mac does not have, so
  // adopting one where we hold no value of our own would seed a cursor that skips real interactions.
  assert.strictEqual(readSetting('info_requests_last_pull'), null);
});

test('device-local sync: a push carrying only per-device changes leaves the SERVED DIGEST where the phone memoized it', async () => {
  await freshDb();
  seedSharedData();
  seedDesktopCursors();

  // 1. The desktop serves; this is the digest the phone persists as `last_merged_digest`.
  const memoized = snapshotDigest(appdb.readSnapshotJson());

  // 2. An idle foreground on the phone: the calendar import rewrites its diagnostic, the info-request poll
  //    advances its cursor. No user data changed. The phone pushes its whole DB back.
  setSetting('app_run_count', '428');
  setSetting('info_requests_last_pull', '9999');
  setSetting('cal_last_import_diag', '{"at":"2026-08-06T03:00:00.000Z","calendars":["phone@personal"]}');
  const phoneBytes = appdb.exportBytes();
  seedDesktopCursors();

  appdb.hydrateFromBytes(phoneBytes);

  // 3. The next probe. THIS is the assertion the whole fix exists for: before it, the hydrate had adopted the
  //    phone's cursors, the digest moved, the phone's armed gate missed on a MISMATCH, and ~17.7MB went over
  //    the wire — every pass, forever, because the next foreground dirtied it again.
  const probed = JSON.parse(appdb.readSnapshotDigestJson());

  assert.notStrictEqual(probed.digest, null, 'the probe can answer at all (the hydrate refills the cache)');
  assert.strictEqual(probed.digest, memoized, 'the phone\u2019s memoized digest still matches → no snapshot served, no 17MB push');
  // And the digest is genuinely the body's, not a stale cache entry that happens to match.
  assert.strictEqual(probed.digest, snapshotDigest(appdb.readSnapshotJson()));
});

test('device-local sync: a push carrying a REAL shared change still moves the served digest (control)', async () => {
  await freshDb();
  seedSharedData();
  seedDesktopCursors();

  const memoized = snapshotDigest(appdb.readSnapshotJson());

  // Same pass shape as above, but the phone also changed a genuinely shared setting.
  setSetting('info_requests_last_pull', '9999');
  setSetting('theme_pref', 'light');
  const phoneBytes = appdb.exportBytes();
  seedDesktopCursors();
  setSetting('theme_pref', 'dark');

  appdb.hydrateFromBytes(phoneBytes);

  const probed = JSON.parse(appdb.readSnapshotDigestJson());

  assert.notStrictEqual(probed.digest, memoized, 'a real change still forces the phone to take the full snapshot');
});
