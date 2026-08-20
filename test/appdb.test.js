'use strict';

// Regression tests for the sql.js synchronous bridge (lib/appdb.js) that backs the desktop app view.
// Covers the two crashes hit during the spike:
//   1. "no such table: touchpoints" — the handle must be schema-complete on open.
//   2. "Statement closed" — db.export() (our persist) frees sql.js statements, so we must never
//      cache/reuse a Statement across calls; the next op after a persist must still work.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const appdb = require('../lib/appdb');

test('appdb: schema-complete on open (tables + migration-only columns)', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar-appdb-')), 'dunbar.db');
  await appdb.initAppDb(file);

  const tables = appdb
    .handle({ op: 'all', sql: "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name" })
    .rows.map((r) => r.name);
  const peopleCols = appdb.handle({ op: 'all', sql: 'PRAGMA table_info(people)' }).rows.map((r) => r.name);
  const circleCols = appdb.handle({ op: 'all', sql: 'PRAGMA table_info(circles)' }).rows.map((r) => r.name);

  assert.ok(tables.includes('touchpoints'), 'touchpoints table exists');
  assert.ok(tables.includes('people') && tables.includes('circles'), 'core tables exist');
  // mailing_address only exists as an ensureColumn migration (not in the CREATE TABLE) — must apply.
  assert.ok(peopleCols.includes('mailing_address'), 'migration-only column applied');
  // circle_updated_at backs the last-write-wins circle merge — must exist so a synced move stamp
  // round-trips and the desktop's own moves can carry a timestamp.
  assert.ok(peopleCols.includes('circle_updated_at'), 'circle_updated_at column applied');
  // updated_at + deleted_at back the last-write-wins CIRCLE-REGISTRY merge (resolveCircleRegistry):
  // updated_at stamps every circle edit; deleted_at is the soft-delete tombstone. Migration-only on
  // the phone, so they must apply here or a synced circle's edit/delete can't round-trip the snapshot.
  assert.ok(circleCols.includes('updated_at'), 'circles.updated_at column applied');
  assert.ok(circleCols.includes('deleted_at'), 'circles.deleted_at column applied');
});

test('appdb: CRUD + transaction via the bridge ops', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar-appdb-')), 'dunbar.db');
  await appdb.initAppDb(file);

  // Drizzle-style object-mode statement.
  appdb.handle({ op: 'exec', sql: 'INSERT INTO settings (key, value) VALUES (?, ?)', params: ['a', '1'] });
  const obj = appdb.handle({ op: 'all', sql: 'SELECT value FROM settings WHERE key = ?', params: ['a'] }).rows;
  // Array-mode (Drizzle field-mapped select).
  const arr = appdb.handle({ op: 'rawAll', sql: 'SELECT key, value FROM settings' }).rows;

  assert.deepStrictEqual(obj, [{ value: '1' }]);
  assert.deepStrictEqual(arr, [['a', '1']]);

  appdb.handle({ op: 'begin' });
  appdb.handle({ op: 'exec', sql: 'INSERT INTO settings (key, value) VALUES (?, ?)', params: ['b', '2'] });
  appdb.handle({ op: 'commit' });

  const count = appdb.handle({ op: 'all', sql: 'SELECT COUNT(*) AS n FROM settings' }).rows[0].n;
  assert.strictEqual(count, 2);
});

test('appdb: getSetting/setSetting upsert into the synced settings table', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar-appdb-')), 'dunbar.db');
  await appdb.initAppDb(file);

  appdb.setSetting('assistant_model_provider', 'apple-fm');
  const initial = appdb.getSetting('assistant_model_provider');

  assert.strictEqual(initial, 'apple-fm');

  // Upsert (ON CONFLICT) replaces rather than duplicating the key.
  appdb.setSetting('assistant_model_provider', 'mlx');
  const updated = appdb.getSetting('assistant_model_provider');
  const rowCount = appdb.handle({
    op: 'all',
    sql: 'SELECT COUNT(*) AS n FROM settings WHERE key = ?',
    params: ['assistant_model_provider'],
  }).rows[0].n;

  assert.strictEqual(updated, 'mlx');
  assert.strictEqual(rowCount, 1);
  // Absent key reads back undefined (not a throw).
  assert.strictEqual(appdb.getSetting('nonexistent_key'), undefined);
});

test('appdb: readSnapshotJson emits the versioned camelCase envelope the app-view unions', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar-appdb-')), 'dunbar.db');
  await appdb.initAppDb(file);

  // Seed a person + a circle exercising snake_case columns that must surface as camelCase.
  appdb.handle({
    op: 'run',
    sql:
      "INSERT INTO people (id,name,initials,circle,cadence,channel_label,last_contact_at,created_at,circle_locked,mailing_address) " +
      "VALUES ('p1','Ada Lovelace','AL','inner','weekly','',0,0,1,'1 Analytical Ave')",
  });
  appdb.handle({
    op: 'run',
    sql:
      "INSERT INTO circles (key,label,short_label,position,cadence_days,created_at) VALUES ('inner','Inner','In',0,7,0)",
  });
  // A v2 relationship row must surface camelCase so a peer's mergeRelationships unions it.
  appdb.handle({
    op: 'run',
    sql:
      "INSERT INTO relationships (id,person_id,name,normalized_name,relationship,birthday_month,birthday_day,birthday_year,source,created_at) " +
      "VALUES ('rel_p1_jamie_wife','p1','Jamie','jamie','wife',3,14,null,'assistant',0)",
  });

  const payload = JSON.parse(appdb.readSnapshotJson());

  assert.strictEqual(payload.v, appdb.SYNC_SNAPSHOT_VERSION);
  // Envelope holds every synced table as an array (relationships joins the union at v2).
  for (const t of ['people', 'suppressed', 'touchpoints', 'circles', 'settings', 'relationships']) {
    assert.ok(Array.isArray(payload[t]), `${t} is an array`);
  }
  // snake_case → camelCase mapping matches the app's Drizzle row shape.
  const ada = payload.people[0];
  assert.strictEqual(ada.id, 'p1');
  assert.strictEqual(ada.channelLabel, '');
  assert.strictEqual(ada.circleLocked, 1);
  assert.strictEqual(ada.lastContactAt, 0);
  assert.strictEqual(ada.mailingAddress, '1 Analytical Ave');
  assert.strictEqual(payload.circles[0].shortLabel, 'In');
  assert.strictEqual(payload.circles[0].cadenceDays, 7);
  // Relationship row round-trips with camelCase keys (normalizedName, birthday*).
  const rel = payload.relationships[0];
  assert.strictEqual(rel.id, 'rel_p1_jamie_wife');
  assert.strictEqual(rel.personId, 'p1');
  assert.strictEqual(rel.normalizedName, 'jamie');
  assert.strictEqual(rel.relationship, 'wife');
  assert.strictEqual(rel.birthdayMonth, 3);
  assert.strictEqual(rel.birthdayDay, 14);
  assert.strictEqual(rel.birthdayYear, null);
});

test('appdb: readSnapshotJson emits the demote/tombstone fields so the anchor merge has inputs', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar-appdb-')), 'dunbar.db');
  await appdb.initAppDb(file);

  // A person whose real anchor was demoted: placeholder live anchor + the real date stashed aside,
  // plus a delete/restore stamp pair. These are migration-only columns on the phone.
  appdb.handle({
    op: 'run',
    sql:
      "INSERT INTO people (id,name,initials,circle,cadence,channel_label,last_contact_at,created_at,contact_anchor_real,demoted_last_contact_at,demoted_anchor_phase_zero,hidden_at,restored_at) " +
      "VALUES ('p1','Ada','A','inner','weekly','',1000,1000,0,987654321,1,111,222)",
  });
  // A tombstoned import touchpoint (demoted_at set) — must be carried, not dropped.
  appdb.handle({
    op: 'run',
    sql:
      "INSERT INTO touchpoints (id,person_id,kind,detail,occurred_at,source,demoted_at) " +
      "VALUES ('import_p1','p1','Texted','',900,'import',555)",
  });

  const payload = JSON.parse(appdb.readSnapshotJson());
  const ada = payload.people[0];
  const tp = payload.touchpoints[0];

  assert.strictEqual(ada.demotedLastContactAt, 987654321, 'demoted real date carried camelCase');
  assert.strictEqual(ada.demotedAnchorPhaseZero, 1);
  assert.strictEqual(ada.hiddenAt, 111);
  assert.strictEqual(ada.restoredAt, 222);
  assert.strictEqual(tp.demotedAt, 555, 'touchpoint tombstone carried camelCase');
});

test('appdb: readSnapshotJson carries the circle_updated_at manual-move stamp (last-write-wins)', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar-appdb-')), 'dunbar.db');
  await appdb.initAppDb(file);

  // A person moved into a ring at a known time (the phone stamps circle_updated_at on every manual
  // move). The desktop must carry it snake→camel so the app-view's merge resolves by recency.
  appdb.handle({
    op: 'run',
    sql:
      "INSERT INTO people (id,name,initials,circle,cadence,channel_label,last_contact_at,created_at,circle_locked,circle_updated_at) " +
      "VALUES ('p1','Ada','A','inner','weekly','',0,0,1,1700000000000)",
  });

  const payload = JSON.parse(appdb.readSnapshotJson());
  const ada = payload.people[0];

  assert.strictEqual(ada.circleLocked, 1);
  assert.strictEqual(ada.circleUpdatedAt, 1700000000000, 'manual-move stamp carried camelCase');
});

test('appdb: readSnapshotJson carries the circle updated_at edit stamp + deleted_at tombstone (last-write-wins)', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar-appdb-')), 'dunbar.db');
  await appdb.initAppDb(file);

  // An EDITED circle (updated_at stamped) and a SOFT-DELETED one (deleted_at tombstone). The desktop
  // must carry both snake→camel so the app-view's resolveCircleRegistry resolves by recency and the
  // tombstone survives instead of the union resurrecting the deleted circle.
  appdb.handle({
    op: 'run',
    sql:
      "INSERT INTO circles (key,label,short_label,position,cadence_days,created_at,updated_at,deleted_at) VALUES " +
      "('friends','Close Friends','CloseFri',1,30,1000,1700000000000,NULL)," +
      "('work','Work','Work',2,30,1000,1700000000000,1700000009999)",
  });

  const payload = JSON.parse(appdb.readSnapshotJson());
  const byKey = Object.fromEntries(payload.circles.map((c) => [c.key, c]));

  assert.strictEqual(byKey.friends.updatedAt, 1700000000000, 'edit stamp carried camelCase');
  assert.strictEqual(byKey.friends.deletedAt, null, 'a live circle has no tombstone');
  assert.strictEqual(byKey.work.updatedAt, 1700000000000, 'deleted circle keeps its edit stamp');
  assert.strictEqual(byKey.work.deletedAt, 1700000009999, 'soft-delete tombstone carried camelCase');
});

// Mirrors dunbar-app's healOrphanedCircleMembers / orphanCirclePersonIds. Both devices must reach the
// SAME answer or a sync would ping-pong these rows between them.
test('appdb: healOrphanedCircleMembers repoints people stranded in a tombstoned circle', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar-appdb-')), 'dunbar.db');
  await appdb.initAppDb(file);

  appdb.handle({
    op: 'run',
    sql:
      "INSERT INTO circles (key,label,short_label,position,cadence_days,created_at,updated_at,deleted_at) VALUES " +
      "('network','Network','Network',7,0,1000,NULL,NULL)," +
      "('gone','Test','Test',6,30,1000,1785877362045,1785877362045)",
  });
  // `locked` is circle_locked with a move PREDATING the delete (the Andrew Lugsdin shape); `stale` has
  // no stamp at all; `pinned` moved AFTER the tomb, which revives the circle, so it must stay put.
  appdb.handle({
    op: 'run',
    sql:
      'INSERT INTO people (id,name,initials,circle,cadence,channel_label,last_contact_at,created_at,' +
      'circle_locked,circle_updated_at) VALUES ' +
      "('locked','Andrew','A','gone','Monthly','',0,0,1,1785877055131)," +
      "('stale','Stale','S','gone','Monthly','',0,0,0,NULL)," +
      "('pinned','Pinned','P','gone','Monthly','',0,0,1,1785899999999)",
  });

  const moved = appdb.healOrphanedCircleMembers();
  const byId = Object.fromEntries(
    appdb
      .handle({ op: 'all', sql: 'SELECT id, circle, circle_locked, circle_updated_at FROM people' })
      .rows.map((r) => [r.id, r]),
  );

  assert.strictEqual(moved, 2, 'both stale referents repointed');
  assert.strictEqual(byId.locked.circle, 'network', 'a lock does not survive its circle being deleted');
  assert.strictEqual(byId.stale.circle, 'network', 'unstamped referent repointed');
  assert.strictEqual(byId.pinned.circle, 'gone', 'a move newer than the tomb revives the circle — leave it');
  // The lock guards against AUTO-SORTING, so the repoint must preserve it and the move stamp.
  assert.strictEqual(byId.locked.circle_locked, 1, 'lock preserved');
  assert.strictEqual(byId.locked.circle_updated_at, 1785877055131, 'move stamp preserved');
  assert.strictEqual(appdb.healOrphanedCircleMembers(), 0, 'idempotent on a healthy DB');
});

test('appdb: hydrateFromBytes preserves a tombstoned import touchpoint + demote stash', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar-appdb-')), 'dunbar.db');
  await appdb.initAppDb(file);

  appdb.handle({
    op: 'run',
    sql:
      "INSERT INTO people (id,name,initials,circle,cadence,channel_label,last_contact_at,created_at,contact_anchor_real,demoted_last_contact_at) " +
      "VALUES ('p1','Ada','A','inner','weekly','',1000,1000,0,987654321)",
  });
  appdb.handle({
    op: 'run',
    sql:
      "INSERT INTO touchpoints (id,person_id,kind,detail,occurred_at,source,demoted_at) " +
      "VALUES ('import_p1','p1','Texted','',900,'import',555)",
  });

  // Round-trip the DB image through the full-sync path and confirm the tombstone survives.
  const bytes = appdb.exportBytes();
  appdb.hydrateFromBytes(bytes);

  const tp = appdb.handle({ op: 'all', sql: 'SELECT demoted_at FROM touchpoints WHERE id = ?', params: ['import_p1'] }).rows[0];
  const person = appdb.handle({ op: 'all', sql: 'SELECT demoted_last_contact_at FROM people WHERE id = ?', params: ['p1'] }).rows[0];

  assert.strictEqual(tp.demoted_at, 555, 'tombstone preserved across hydrate');
  assert.strictEqual(person.demoted_last_contact_at, 987654321, 'demote stash preserved across hydrate');
});

// A hydrate is the whole middle of a phone push, and every step of it is synchronous multi-hundred-
// millisecond work at a real DB size. `onPhase` is what lets the push handler say WHICH step — parse,
// merge, export, disk write, digest refill — actually owns the time. Measurement only: see
// lib/syncPhaseTimer.js and the `[sync] push PERF hydrate` line in main.js.

test('appdb: hydrateFromBytes reports its internal phases through onPhase', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar-appdb-')), 'dunbar.db');
  await appdb.initAppDb(file);
  appdb.handle({
    op: 'run',
    sql:
      "INSERT INTO people (id,name,initials,circle,cadence,channel_label,last_contact_at,created_at) " +
      "VALUES ('p1','Ada','A','inner','weekly','',1000,1000)",
  });

  const phases = new Map();
  const counts = appdb.hydrateFromBytes(appdb.exportBytes(), {
    onPhase: (name, ms) => phases.set(name, (phases.get(name) || 0) + ms),
  });

  assert.strictEqual(counts.people, 1, 'the hydrate itself still works');
  for (const name of [
    'preserveRead',
    'close',
    'open',
    'schema',
    'restoreRegistry',
    'restoreDeviceSettings',
    'pruneMappings',
    'healCircles',
    'export',
    'commitWrite',
    'digestRefill',
    'summarize',
  ]) {
    assert.ok(phases.has(name), `reports the ${name} phase`);
    assert.ok(Number.isFinite(phases.get(name)) && phases.get(name) >= 0, `${name} is a real duration`);
  }
});

test('appdb: a throwing onPhase never breaks the hydrate', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar-appdb-')), 'dunbar.db');
  await appdb.initAppDb(file);
  appdb.handle({
    op: 'run',
    sql:
      "INSERT INTO people (id,name,initials,circle,cadence,channel_label,last_contact_at,created_at) " +
      "VALUES ('p1','Ada','A','inner','weekly','',1000,1000)",
  });

  const counts = appdb.hydrateFromBytes(appdb.exportBytes(), {
    onPhase: () => {
      throw new Error('bad instrumentation');
    },
  });

  assert.strictEqual(counts.people, 1);
});

test('appdb: listContactsForSearch unions primary + contact_points and excludes hidden people', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar-appdb-')), 'dunbar.db');
  await appdb.initAppDb(file);

  // Alice: primary phone + a secondary phone via contact_points. Bob: primary email only.
  // Carl: hidden — must be excluded entirely.
  appdb.handle({
    op: 'run',
    sql:
      "INSERT INTO people (id,name,initials,circle,cadence,channel_label,last_contact_at,created_at,phone,email,hidden) VALUES " +
      "('a','Alice','A','inner','weekly','',0,0,'+16045551234',NULL,0)," +
      "('b','Bob','B','inner','weekly','',0,0,NULL,'bob@example.com',0)," +
      "('c','Carl','C','inner','weekly','',0,0,'+15550001111',NULL,1)",
  });
  appdb.handle({
    op: 'run',
    sql:
      "INSERT INTO contact_points (id,person_id,kind,value,normalized_key,is_primary,created_at) VALUES " +
      "('cp1','a','phone','+16045559999','6045559999',0,0)",
  });

  const contacts = appdb.listContactsForSearch();
  const byId = Object.fromEntries(contacts.map((c) => [c.personId, c]));

  assert.deepStrictEqual(byId.a.values.sort(), ['+16045551234', '+16045559999']);
  assert.deepStrictEqual(byId.b.values, ['bob@example.com']);
  assert.ok(!('c' in byId), 'hidden person excluded');
});

test('appdb: listContactsForSearch resolves avatars to a CSP-safe data: URI (uri, thumb, or none)', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar-appdb-')), 'dunbar.db');
  await appdb.initAppDb(file);

  // Three photo shapes:
  //   d — photo_uri IS a data: URI               → use photo_uri directly.
  //   r — photo_uri is a contact-avatars relpath  → file absent on desktop; fall back to data: thumb.
  //   n — relpath photo_uri, NO thumb             → nothing renderable → no photoUri (initials chip).
  appdb.handle({
    op: 'run',
    sql:
      "INSERT INTO people (id,name,initials,circle,cadence,channel_label,last_contact_at,created_at,phone,photo_uri,photo_thumb,hidden) VALUES " +
      "('d','Dana','D','inner','weekly','',0,0,'+15550000001','data:image/jpeg;base64,AAAA',NULL,0)," +
      "('r','Rosa','R','inner','weekly','',0,0,'+15550000002','contact-avatars/rosa.png','data:image/jpeg;base64,BBBB',0)," +
      "('n','Ned','N','inner','weekly','',0,0,'+15550000003','contact-avatars/ned.png',NULL,0)",
  });

  const contacts = appdb.listContactsForSearch();
  const byId = Object.fromEntries(contacts.map((c) => [c.personId, c]));

  assert.strictEqual(byId.d.photoUri, 'data:image/jpeg;base64,AAAA', 'data: photo_uri used directly');
  assert.strictEqual(byId.r.photoUri, 'data:image/jpeg;base64,BBBB', 'relpath photo_uri falls back to data: thumb');
  assert.ok(!('photoUri' in byId.n), 'relpath with no data: thumb yields no photoUri (initials fallback)');
});

test('appdb: getContactPhoto resolves one person\'s avatar to a CSP-safe data: URI by id', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar-appdb-')), 'dunbar.db');
  await appdb.initAppDb(file);

  // Same three photo shapes as the search test, resolved one-at-a-time by person id (render-time
  // lookup for a matched review contact whose staged record predates avatar threading):
  //   d — photo_uri IS a data: URI               → returned directly.
  //   r — photo_uri is a contact-avatars relpath  → file absent on desktop; fall back to data: thumb.
  //   n — relpath photo_uri, NO thumb             → nothing renderable → null (initials chip).
  appdb.handle({
    op: 'run',
    sql:
      "INSERT INTO people (id,name,initials,circle,cadence,channel_label,last_contact_at,created_at,phone,photo_uri,photo_thumb,hidden) VALUES " +
      "('d','Dana','D','inner','weekly','',0,0,'+15550000001','data:image/jpeg;base64,AAAA',NULL,0)," +
      "('r','Rosa','R','inner','weekly','',0,0,'+15550000002','contact-avatars/rosa.png','data:image/jpeg;base64,BBBB',0)," +
      "('n','Ned','N','inner','weekly','',0,0,'+15550000003','contact-avatars/ned.png',NULL,0)",
  });

  const dana = appdb.getContactPhoto('d');
  const rosa = appdb.getContactPhoto('r');
  const ned = appdb.getContactPhoto('n');
  const missing = appdb.getContactPhoto('nope');
  const blank = appdb.getContactPhoto('');

  assert.strictEqual(dana, 'data:image/jpeg;base64,AAAA', 'data: photo_uri returned directly');
  assert.strictEqual(rosa, 'data:image/jpeg;base64,BBBB', 'relpath photo_uri falls back to data: thumb');
  assert.strictEqual(ned, null, 'relpath with no data: thumb yields null');
  assert.strictEqual(missing, null, 'unknown person id yields null');
  assert.strictEqual(blank, null, 'blank person id yields null');
});

test('appdb: listRecentlyUpdatedPeople returns only request-answered friends, most-recent first, with data: avatars', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar-appdb-')), 'dunbar.db');
  await appdb.initAppDb(file);

  // Membership is sourced from info_request_answered_at (friend-update REQUEST completions), NOT
  // info_updated_at (which the shared-vCard + avatar-poll paths also stamp).
  // fresh     — request-answered, newer                                   → included.
  // older     — request-answered, older                                   → included (second).
  // shareonly — info_updated_at set but request-answered NULL (shared card)→ EXCLUDED.
  // never     — both NULL (never touched)                                 → excluded.
  // hidden    — request-answered but soft-removed                         → excluded.
  // photo     — request-answered, newest of all, data: photo_uri          → included first, avatar resolved.
  appdb.handle({
    op: 'run',
    sql:
      "INSERT INTO people (id,name,initials,circle,cadence,channel_label,last_contact_at,created_at,info_updated_at,info_request_answered_at,photo_uri,photo_thumb,hidden) VALUES " +
      "('fresh','Fran','F','inner','weekly','',0,0,2000,2000,NULL,NULL,0)," +
      "('older','Omar','O','inner','weekly','',0,0,1000,1000,NULL,NULL,0)," +
      "('shareonly','Sam','S','inner','weekly','',0,0,9000,NULL,NULL,NULL,0)," +
      "('never','Nia','N','inner','weekly','',0,0,NULL,NULL,NULL,NULL,0)," +
      "('hidden','Hana','H','inner','weekly','',0,0,3000,3000,NULL,NULL,1)," +
      "('photo','Pia','P','inner','weekly','',0,0,4000,4000,'data:image/jpeg;base64,ZZZZ',NULL,0)",
  });

  const rows = appdb.listRecentlyUpdatedPeople();
  const ids = rows.map((r) => r.personId);

  // Most-recent request-answered first; shared-card-only, never-answered, and hidden all excluded.
  assert.deepStrictEqual(ids, ['photo', 'fresh', 'older']);
  assert.ok(!ids.includes('shareonly'), 'info_updated_at without a request answer is excluded');
  const byId = Object.fromEntries(rows.map((r) => [r.personId, r]));
  assert.strictEqual(byId.photo.infoUpdatedAt, 4000, 'entry.infoUpdatedAt sourced from info_request_answered_at');
  assert.strictEqual(byId.photo.name, 'Pia');
  assert.strictEqual(byId.photo.photoUri, 'data:image/jpeg;base64,ZZZZ', 'data: avatar resolved');
  assert.ok(!('photoUri' in byId.fresh), 'no stored photo → no photoUri (initials fallback)');
});

test('appdb: getUserProfile reads the synced profile settings + keeps only a CSP-safe data: photo', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar-appdb-')), 'dunbar.db');
  await appdb.initAppDb(file);

  // A fresh DB with no profile set → empty strings and a null photo (never throws / undefined).
  const empty = appdb.getUserProfile();

  assert.deepStrictEqual(empty, { displayName: '', phone: '', email: '', photoUri: null });

  // The user configures their profile in dunbar-app (Settings ▸ Profile) — stored in `settings`, NOT a
  // people row. A data: image is kept; a device-relative path (whose file isn't on this Mac) is dropped.
  appdb.setSetting('user_display_name', 'Ryan Holmes');
  appdb.setSetting('user_phone', '+1 (555) 000-0000');
  appdb.setSetting('user_email', 'ryan@example.com');
  appdb.setSetting('user_profile_image', 'data:image/png;base64,PROFILE');
  const withDataPhoto = appdb.getUserProfile();

  assert.deepStrictEqual(withDataPhoto, {
    displayName: 'Ryan Holmes',
    phone: '+1 (555) 000-0000',
    email: 'ryan@example.com',
    photoUri: 'data:image/png;base64,PROFILE',
  });

  appdb.setSetting('user_profile_image', 'contact-avatars/me.png');
  const withRelpathPhoto = appdb.getUserProfile();

  assert.strictEqual(withRelpathPhoto.photoUri, null, 'a non-data: (relative path) profile photo is dropped');
});

test('appdb: getUserProfile reads a profile that arrived via device sync (settings rows) + it rides the snapshot onward', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar-appdb-')), 'dunbar.db');
  await appdb.initAppDb(file);

  // Simulate what the phone→desktop sync merge writes: the profile lives as `settings` key/value rows
  // (dunbar-app stores the self card there, NOT as a people row), including a self-contained data:
  // image (as observed on a real synced desktop DB). Insert them as one batch, like the union apply.
  appdb.handle({
    op: 'run',
    sql:
      "INSERT INTO settings (key, value) VALUES " +
      "('user_display_name','Ryan Holmes')," +
      "('user_phone','+1 (604) 785-2476')," +
      "('user_email','ryanh@loi.vc')," +
      "('user_profile_image','data:image/jpeg;base64,/9j/4AAQSkZJRg')",
  });

  const profile = appdb.getUserProfile();

  assert.deepStrictEqual(profile, {
    displayName: 'Ryan Holmes',
    phone: '+1 (604) 785-2476',
    email: 'ryanh@loi.vc',
    photoUri: 'data:image/jpeg;base64,/9j/4AAQSkZJRg',
  });

  // The profile rows also ride the sync snapshot (so a peer pulling THIS desktop receives them) —
  // confirming the settings/profile path is symmetric across devices.
  const snapshot = JSON.parse(appdb.readSnapshotJson());
  const settingKeys = snapshot.settings.map((s) => s.key);
  assert.ok(settingKeys.includes('user_display_name'), 'display name is carried in the sync snapshot');
  assert.ok(settingKeys.includes('user_profile_image'), 'profile image is carried in the sync snapshot');
});

test('appdb: assistant_rejections is desktop-local (present in schema, absent from the sync envelope)', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar-appdb-')), 'dunbar.db');
  await appdb.initAppDb(file);

  const tables = appdb
    .handle({ op: 'all', sql: "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name" })
    .rows.map((r) => r.name);
  const payload = JSON.parse(appdb.readSnapshotJson());

  assert.ok(tables.includes('assistant_rejections'), 'assistant_rejections table exists');
  // It must NEVER ride the sync snapshot to the phone — it's a purely local preference.
  assert.ok(!('assistantRejections' in payload), 'assistant_rejections is excluded from the sync envelope');
});

test('appdb: addAssistantRejection persists + isRejected/list find it (signature normalization)', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar-appdb-')), 'dunbar.db');
  await appdb.initAppDb(file);

  // A matched-contact rejection: identity is the personId; the subject name + relationship are
  // normalized (trimmed, lowercased, whitespace collapsed) into the versioned signature.
  const first = appdb.addAssistantRejection({
    personId: 'p1',
    handle: '+15551234567',
    kind: 'family',
    relationship: 'Wife',
    subjectName: '  Sarah   Connor ',
  });

  assert.strictEqual(first.ok, true);
  assert.strictEqual(first.signature, 'v2|person:p1|family|wife|sarah connor');
  assert.strictEqual(appdb.isRejected(first.signature), true);
  assert.strictEqual(appdb.isRejected('v2|person:p1|family|husband|sarah connor'), false);

  // A differently-cased/spaced but semantically identical reject maps to the SAME signature → deduped.
  const dup = appdb.addAssistantRejection({
    personId: 'p1',
    handle: '+15551234567',
    kind: 'family',
    relationship: '  wife ',
    subjectName: 'sarah connor',
  });
  assert.strictEqual(dup.signature, first.signature);

  // A birthday-kind rejection is keyed on the DATE + whether the text confirmed a birthday, so the
  // same contact's other dates keep their own signatures (the per-recommendation granularity).
  const june = appdb.addAssistantRejection({
    personId: 'p1',
    handle: '+15551234567',
    kind: 'birthday',
    relationship: '',
    subjectName: '',
    dateKey: '6-18',
    birthdayConfirmed: false,
  });
  const december = appdb.addAssistantRejection({
    personId: 'p1',
    handle: '+15551234567',
    kind: 'birthday',
    relationship: '',
    subjectName: '',
    dateKey: '12-11',
    birthdayConfirmed: false,
  });
  assert.strictEqual(june.signature, 'v2|person:p1|birthday|mention|6-18|');
  assert.notStrictEqual(december.signature, june.signature, 'a different date is a different rejection');
  assert.strictEqual(appdb.isRejected(june.signature), true);

  // An unmatched finding falls back to the normalized handle as the identity (no personId).
  const unmatched = appdb.addAssistantRejection({
    personId: null,
    handle: '  +1 (555) 000-1111 ',
    kind: 'family',
    relationship: 'grandmother',
    subjectName: 'Grandma Joan',
  });
  // identity = normalized handle (trim/lowercase) + normalized relationship + subject name.
  assert.strictEqual(unmatched.signature, 'v2|handle:+1 (555) 000-1111|family|grandmother|grandma joan');
  assert.strictEqual(appdb.isRejected(unmatched.signature), true);

  const rows = appdb.listAssistantRejections();
  const bySig = Object.fromEntries(rows.map((r) => [r.signature, r]));

  assert.strictEqual(rows.length, 4, 'the duplicate reject did not add a second row');
  assert.strictEqual(bySig[first.signature].person_id, 'p1');
  assert.strictEqual(bySig[first.signature].relationship, 'Wife'); // component fields stored verbatim
  assert.strictEqual(bySig[first.signature].subject_name, '  Sarah   Connor ');
  assert.strictEqual(typeof bySig[first.signature].created_at, 'number');
  assert.strictEqual(bySig[unmatched.signature].person_id, null);
});

test('appdb: shared-circle REGISTRY rides the sync envelope for AUTO-JOIN, but pooled contributions stay excluded', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar-appdb-')), 'dunbar.db');
  await appdb.initAppDb(file);

  const tables = appdb
    .handle({ op: 'all', sql: "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name" })
    .rows.map((r) => r.name);
  const payload = JSON.parse(appdb.readSnapshotJson());

  // All three tables must be schema-present so the app-view's relay queries never hit "no such table".
  for (const t of ['shared_circles', 'shared_circle_members', 'shared_circle_contributions']) {
    assert.ok(tables.includes(t), `${t} table exists`);
  }
  // The REGISTRY (+ key) + roster NOW ride the trusted device-sync snapshot so a paired device AUTO-JOINS.
  for (const key of ['sharedCircles', 'sharedCircleMembers']) {
    assert.ok(key in payload, `${key} rides the sync envelope for auto-join`);
  }
  // The pooled contributions are STILL a relay-only data path — they must NEVER ride the snapshot.
  assert.ok(!('sharedCircleContributions' in payload), 'sharedCircleContributions is excluded from the sync envelope');
});

test('appdb: readSnapshotJson carries a shared circle registry row (KEY included) + its members for auto-join', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar-appdb-')), 'dunbar.db');
  await appdb.initAppDb(file);

  appdb.handle({
    op: 'run',
    sql:
      "INSERT INTO shared_circles (id,name,created_by,created_at,my_role,circle_key,op_cursor) " +
      "VALUES ('JwHEBsfRn1q7wx02PGUfCbKG','VCs','ownerPubKey',5,'owner','BASE64_CONTENT_KEY',7)",
  });
  appdb.handle({
    op: 'run',
    sql:
      "INSERT INTO shared_circle_members (id,shared_circle_id,participant_id,display_name,public_key,role,status,joined_at) " +
      "VALUES ('JwHEBsfRn1q7wx02PGUfCbKG:ownerPubKey','JwHEBsfRn1q7wx02PGUfCbKG','ownerPubKey','Owner','ownerVerifyKey','owner','active',5)",
  });

  const payload = JSON.parse(appdb.readSnapshotJson());
  const circle = payload.sharedCircles.find((c) => c.id === 'JwHEBsfRn1q7wx02PGUfCbKG');
  const member = payload.sharedCircleMembers.find((m) => m.sharedCircleId === 'JwHEBsfRn1q7wx02PGUfCbKG');

  assert.strictEqual(circle.circleKey, 'BASE64_CONTENT_KEY'); // the E2E key rides the trusted channel
  assert.strictEqual(circle.opCursor, 7); // camelCase, matching the app's Drizzle row shape
  assert.strictEqual(member.publicKey, 'ownerVerifyKey'); // roster the board resolves contributions THROUGH
  assert.strictEqual(member.role, 'owner');
});

test('appdb: readSnapshotJson logs the served auto-join counts + registry + delete-tombs under DUNBAR_DEBUG (conclusive from the desktop log)', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar-appdb-')), 'dunbar.db');
  await appdb.initAppDb(file);

  appdb.handle({
    op: 'run',
    sql:
      "INSERT INTO shared_circles (id,name,created_by,created_at,my_role,circle_key,op_cursor) " +
      "VALUES ('JwHEBsfRn1q7wx02PGUfCbKG','VCs','ownerPubKey',5,'owner','BASE64_CONTENT_KEY',7)",
  });
  appdb.handle({
    op: 'run',
    sql:
      "INSERT INTO shared_circle_members (id,shared_circle_id,participant_id,display_name,public_key,role,status,joined_at) " +
      "VALUES ('JwHEBsfRn1q7wx02PGUfCbKG:ownerPubKey','JwHEBsfRn1q7wx02PGUfCbKG','ownerPubKey','Owner','ownerVerifyKey','owner','active',5)",
  });
  // A genuinely-deleted GHOST tomb (no live mapping) — the log must surface it so a "served but blocked"
  // case is distinguishable from "not served".
  appdb.handle({
    op: 'run',
    sql: "INSERT INTO settings (key,value) VALUES ('shared_circle_deleted:STyZlRoMnLv1CVrBup8cH9K5','1785890507526')",
  });

  const had = Object.prototype.hasOwnProperty.call(process.env, 'DUNBAR_DEBUG');
  const prev = process.env.DUNBAR_DEBUG;
  const logs = [];
  const origLog = console.log;
  console.log = (...args) => logs.push(args.join(' '));
  try {
    process.env.DUNBAR_DEBUG = '1';
    appdb.readSnapshotJson();
  } finally {
    console.log = origLog;
    if (had) process.env.DUNBAR_DEBUG = prev;
    else delete process.env.DUNBAR_DEBUG;
  }

  const line = logs.find((l) => l.startsWith('[shared-sync] serve snapshot:'));
  assert.ok(line, 'a serve-snapshot debug line was emitted');
  assert.match(line, /1 sharedCircles, 1 members/); // exact counts the phone should adopt
  assert.match(line, /registry JwHEBsfRn1q7wx02PGUfCbKG "VCs"/); // the served registry id + name
  assert.match(line, /delete-tombs \{STyZlRoMnLv1CVrBup8cH9K5\}/); // the ghost tomb the desktop carries
});

test('appdb: readSnapshotJson stays SILENT (no serve-snapshot log) when DUNBAR_DEBUG is off', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar-appdb-')), 'dunbar.db');
  await appdb.initAppDb(file);

  const had = Object.prototype.hasOwnProperty.call(process.env, 'DUNBAR_DEBUG');
  const prev = process.env.DUNBAR_DEBUG;
  const logs = [];
  const origLog = console.log;
  console.log = (...args) => logs.push(args.join(' '));
  try {
    delete process.env.DUNBAR_DEBUG;
    appdb.readSnapshotJson();
  } finally {
    console.log = origLog;
    if (had) process.env.DUNBAR_DEBUG = prev;
  }

  assert.ok(!logs.some((l) => l.startsWith('[shared-sync] serve snapshot:')), 'no serve log when the gate is off');
});

test('appdb: shared-circle tables round-trip inserts against the mirrored DDL', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar-appdb-')), 'dunbar.db');
  await appdb.initAppDb(file);

  // Insert exercising the exact columns mirrored from dunbar-app/src/data/ddl.ts (defaults included).
  appdb.handle({
    op: 'run',
    sql:
      "INSERT INTO shared_circles (id,name,created_by,created_at,my_role,circle_key) " +
      "VALUES ('sc1','Book Club','m1',0,'owner','inner')",
  });
  appdb.handle({
    op: 'run',
    sql:
      "INSERT INTO shared_circle_members (id,shared_circle_id,participant_id,public_key,role,joined_at) " +
      "VALUES ('mem1','sc1','m1','pk-abc','owner',0)",
  });
  appdb.handle({
    op: 'run',
    sql:
      "INSERT INTO shared_circle_contributions (id,shared_circle_id,contributor_id,name,updated_at) " +
      "VALUES ('con1','sc1','m1','Ada Lovelace',0)",
  });

  const circle = appdb.handle({ op: 'all', sql: 'SELECT op_cursor FROM shared_circles WHERE id = ?', params: ['sc1'] }).rows[0];
  const member = appdb.handle({ op: 'all', sql: 'SELECT status FROM shared_circle_members WHERE id = ?', params: ['mem1'] }).rows[0];
  const contribution = appdb.handle({ op: 'all', sql: 'SELECT deleted FROM shared_circle_contributions WHERE id = ?', params: ['con1'] }).rows[0];

  assert.strictEqual(circle.op_cursor, 0, 'op_cursor defaults to 0');
  assert.strictEqual(member.status, 'active', "member status defaults to 'active'");
  assert.strictEqual(contribution.deleted, 0, 'contribution deleted defaults to 0');
});

test('appdb: createSchema rewrites legacy contribution ids to the circle-scoped form (Case B), idempotently', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar-appdb-')), 'dunbar.db');
  await appdb.initAppDb(file);

  // A legacy row keyed `${contributorId}:${localContribId}` (pre-Case-B) and a row already migrated
  // to `${sharedCircleId}:${contributorId}:${localContribId}`. The one-time SCOPE migration in
  // createSchema must prefix the legacy row with its circle and leave the already-scoped row alone.
  appdb.handle({
    op: 'run',
    sql:
      "INSERT INTO shared_circle_contributions (id,shared_circle_id,contributor_id,name,updated_at) VALUES " +
      "('m1:local-1','sc1','m1','Ada Lovelace',0)," +
      "('sc2:m2:local-2','sc2','m2','Grace Hopper',0)",
  });

  // createSchema runs on every open/hydrate; re-run it via the full-sync hydrate path.
  appdb.hydrateFromBytes(appdb.exportBytes());

  const ids = appdb
    .handle({ op: 'all', sql: 'SELECT id FROM shared_circle_contributions ORDER BY id' })
    .rows.map((r) => r.id);

  assert.deepStrictEqual(
    ids,
    ['sc1:m1:local-1', 'sc2:m2:local-2'],
    'legacy id gets its circle prefix; already-scoped id is untouched',
  );

  // Idempotent: hydrating again must not double-prefix (e.g. 'sc1:sc1:m1:local-1').
  appdb.hydrateFromBytes(appdb.exportBytes());
  const idsAfterSecondRun = appdb
    .handle({ op: 'all', sql: 'SELECT id FROM shared_circle_contributions ORDER BY id' })
    .rows.map((r) => r.id);

  assert.deepStrictEqual(idsAfterSecondRun, ['sc1:m1:local-1', 'sc2:m2:local-2'], 're-running the migration is a no-op');
});

test('appdb: hydrateFromBytes PRESERVES the relay-only registry a peer DB would wipe', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar-appdb-')), 'dunbar.db');
  await appdb.initAppDb(file);

  // A PEER (phone) DB: it carries the synced `shared_circle_for:*` mapping (settings ride the snapshot)
  // but an EMPTY relay registry (shared_circles/shared_circle_members are excluded from the snapshot, so
  // the peer's copy holds only its own — here none). Capture those bytes to hydrate from.
  appdb.setSetting('shared_circle_for:inner', 'scX');
  const peerBytes = appdb.exportBytes();

  // THIS device (desktop) additionally holds the registry for that shared circle — the circle_key +
  // membership that only exist locally. A naive full-DB hydrate would drop them.
  appdb.handle({
    op: 'run',
    sql:
      "INSERT INTO shared_circles (id,name,created_by,created_at,my_role,circle_key,op_cursor) " +
      "VALUES ('scX','Inner Pool','m1',0,'owner','deadbeefKEY',7)",
  });
  appdb.handle({
    op: 'run',
    sql:
      "INSERT INTO shared_circle_members (id,shared_circle_id,participant_id,display_name,public_key,role,joined_at) " +
      "VALUES ('scX:m1','scX','m1','Me','pk-me','owner',0)",
  });

  // Adopt the peer's bytes (the phone→desktop full-DB hydrate that runs on a normal sync converge).
  appdb.hydrateFromBytes(peerBytes);

  const circle = appdb
    .handle({ op: 'all', sql: 'SELECT circle_key, op_cursor FROM shared_circles WHERE id = ?', params: ['scX'] })
    .rows[0];
  const member = appdb
    .handle({ op: 'all', sql: 'SELECT public_key FROM shared_circle_members WHERE id = ?', params: ['scX:m1'] })
    .rows[0];
  const mapping = appdb.getSetting('shared_circle_for:inner');

  assert.ok(circle, 'registry row survived the hydrate (was NOT wiped by the peer bytes)');
  assert.strictEqual(circle.circle_key, 'deadbeefKEY', 'the circle_key — stored nowhere else — is preserved');
  assert.strictEqual(circle.op_cursor, 7, "this device's op cursor is preserved (local-wins)");
  assert.ok(member, 'membership survived the hydrate');
  assert.strictEqual(mapping, 'scX', 'the shared_circle_for mapping is kept — its registry row is present');
});

test('appdb: hydrateFromBytes PRESERVES the desktop-local self-update poll state a peer DB would wipe', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar-appdb-')), 'dunbar.db');
  await appdb.initAppDb(file);

  // A PEER (phone) DB: the self-update poll tables (source_cursors / contact_fingerprints /
  // linkedin_import_markers) are desktop-local and excluded from the sync snapshot, so the peer's bytes
  // carry them EMPTY. A naive full-DB hydrate would adopt those empty tables and wipe the desktop's poll
  // state — resetting cursors (so interactions arriving between syncs are skipped) and forgetting which
  // contacts were already processed (so a contact the phone-side merge re-keyed is re-minted as a dup).
  // The peer DOES carry a deletion tombstone: `suppressed_identities` rides the snapshot, and it is how
  // the desktop learns about a person deleted on the phone (the poll's create gate reads it).
  appdb.handle({
    op: 'run',
    sql: "INSERT INTO suppressed_identities (key, kind, created_at) VALUES ('email:zohrab@x.com','email',222)",
  });
  const peerBytes = appdb.exportBytes();
  // Clear it locally so the assertion below proves it came back with the PEER's bytes, not survived.
  appdb.handle({ op: 'run', sql: 'DELETE FROM suppressed_identities' });

  // THIS device (desktop) holds real poll bookkeeping that lives nowhere else: a Messages high-water
  // cursor, the `contacts` seed flag, a per-contact fingerprint, and a LinkedIn import marker.
  appdb.handle({
    op: 'run',
    sql:
      "INSERT INTO source_cursors (source, cursor, updated_at) VALUES " +
      "('imessage','12345',111), ('contacts','seed-flag',111)",
  });
  appdb.handle({
    op: 'run',
    sql: "INSERT INTO contact_fingerprints (contact_key, fingerprint, updated_at) VALUES ('ab#42','fp-abc',111)",
  });
  appdb.handle({
    op: 'run',
    sql: "INSERT INTO linkedin_import_markers (fingerprint, updated_at) VALUES ('linkedin:xyz',111)",
  });

  // Adopt the peer's bytes (the phone→desktop full-DB hydrate a normal sync converge runs).
  appdb.hydrateFromBytes(peerBytes);

  const cursor = appdb
    .handle({ op: 'all', sql: "SELECT cursor FROM source_cursors WHERE source = 'imessage'" })
    .rows[0];
  const seedFlag = appdb
    .handle({ op: 'all', sql: "SELECT cursor FROM source_cursors WHERE source = 'contacts'" })
    .rows[0];
  const fp = appdb
    .handle({ op: 'all', sql: "SELECT fingerprint FROM contact_fingerprints WHERE contact_key = 'ab#42'" })
    .rows[0];
  const marker = appdb
    .handle({ op: 'all', sql: "SELECT 1 AS n FROM linkedin_import_markers WHERE fingerprint = 'linkedin:xyz'" })
    .rows[0];

  assert.ok(cursor, 'the Messages high-water cursor survived the hydrate (was NOT wiped by the peer bytes)');
  assert.strictEqual(cursor.cursor, '12345', 'the exact cursor value is preserved, so no interactions are skipped or re-scanned');
  assert.ok(seedFlag, 'the contacts pass seed flag survived — the poll does NOT drop back to first-run every sync');
  assert.ok(fp, 'the contact fingerprint survived — an already-processed contact is not re-minted as a duplicate person');
  assert.strictEqual(fp.fingerprint, 'fp-abc', 'the stored fingerprint value is intact');
  assert.ok(marker, 'the LinkedIn import marker survived — a re-import stays idempotent across a sync');
  // The other half of the contract: the SYNCED tombstone list comes ACROSS with the peer's bytes, so the
  // poll's create gate (selfUpdatePoll.isContactSuppressed, fed by listSuppressedKeys) can see a person
  // deleted on the phone and refuse to re-create them from this Mac's address book.
  assert.deepStrictEqual(
    appdb.listSuppressedKeys(),
    ['email:zohrab@x.com'],
    "the peer's deletion tombstones are adopted, so the poll can honour a deletion made on the phone",
  );
});

test('appdb: listSuppressedKeys returns every tombstone key ([] before any deletion)', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar-appdb-')), 'dunbar.db');
  await appdb.initAppDb(file);

  const empty = appdb.listSuppressedKeys();

  assert.deepStrictEqual(empty, [], 'nothing deleted yet');

  appdb.applySuppressedIdentities([
    { key: 'email:zohrab@x.com', kind: 'email', createdAt: 1 },
    { key: 'phone:6045551234', kind: 'phone', createdAt: 1 },
    { key: 'name:zohrab mawani', kind: 'name', createdAt: 1 },
  ]);
  const keys = appdb.listSuppressedKeys().sort();

  assert.deepStrictEqual(
    keys,
    ['email:zohrab@x.com', 'name:zohrab mawani', 'phone:6045551234'],
    'the raw key list is returned verbatim — filtering to STRONG keys is the caller\'s job',
  );
});

test('appdb: hydrateFromBytes UNIONs pooled contributions a peer DB lacks (both survive)', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar-appdb-')), 'dunbar.db');
  await appdb.initAppDb(file);

  // A PEER (phone) DB that has NO contributions for this circle (they never reached it). Capture those
  // bytes to hydrate from — a naive full-DB replace would adopt this empty table and wipe BOTH rows.
  const peerBytes = appdb.exportBytes();

  // THIS device holds TWO contributions to the SAME shared circle (the reported "VCs had 2 friends").
  appdb.handle({
    op: 'run',
    sql:
      "INSERT INTO shared_circle_contributions (id,shared_circle_id,contributor_id,name,updated_at,deleted) VALUES " +
      "('vcs:me:friendA','vcs','me','Friend A',100,0),('vcs:me:friendB','vcs','me','Friend B',200,0)",
  });

  // Adopt the peer's bytes (the phone→desktop full-DB hydrate a normal sync converge runs).
  appdb.hydrateFromBytes(peerBytes);

  const rows = appdb
    .handle({
      op: 'all',
      sql: "SELECT id, name FROM shared_circle_contributions WHERE shared_circle_id = 'vcs' AND deleted = 0 ORDER BY updated_at",
    })
    .rows;

  assert.strictEqual(rows.length, 2, 'BOTH contributions survived the hydrate — neither older row was dropped');
  assert.deepStrictEqual(
    rows.map((r) => r.name),
    ['Friend A', 'Friend B'],
    'the older AND the most-recent contribution are both present',
  );
});

test('appdb: hydrateFromBytes merges contributions row-level LWW (newer peer edit wins; local-only kept)', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar-appdb-')), 'dunbar.db');
  await appdb.initAppDb(file);

  // The PEER carries a NEWER edit of Friend A (updated_at 300). Capture those bytes.
  appdb.handle({
    op: 'run',
    sql:
      "INSERT INTO shared_circle_contributions (id,shared_circle_id,contributor_id,name,updated_at,deleted) " +
      "VALUES ('vcs:me:friendA','vcs','me','Friend A EDITED',300,0)",
  });
  const peerBytes = appdb.exportBytes();

  // THIS device holds an OLDER copy of Friend A (100) plus a peer-absent Friend B (200).
  appdb.handle({ op: 'run', sql: "UPDATE shared_circle_contributions SET name = 'Friend A', updated_at = 100 WHERE id = 'vcs:me:friendA'" });
  appdb.handle({
    op: 'run',
    sql:
      "INSERT INTO shared_circle_contributions (id,shared_circle_id,contributor_id,name,updated_at,deleted) " +
      "VALUES ('vcs:me:friendB','vcs','me','Friend B',200,0)",
  });

  appdb.hydrateFromBytes(peerBytes);

  const a = appdb
    .handle({ op: 'all', sql: "SELECT name, updated_at FROM shared_circle_contributions WHERE id = 'vcs:me:friendA'" })
    .rows[0];
  const b = appdb
    .handle({ op: 'all', sql: "SELECT name FROM shared_circle_contributions WHERE id = 'vcs:me:friendB'" })
    .rows[0];

  assert.strictEqual(a.name, 'Friend A EDITED', 'the NEWER peer edit is not clobbered by the older local row');
  assert.strictEqual(a.updated_at, 300, 'the winning row carries the newer updated_at (LWW)');
  assert.ok(b, 'a contribution present only on THIS device still survives the union');
});

test('appdb: readSharedCircleContributionsWire returns the LIVE post-merge rows for the /sync-push return leg', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar-appdb-')), 'dunbar.db');
  await appdb.initAppDb(file);

  // A phone pushes a small pre-merge set (1 row); the desktop already holds the larger merged set
  // (5 rows in the real bug report). readSharedCircleContributionsWire must reflect the DESKTOP's
  // POST-merge table — the exact payload `runDesktopPush` hands back in the /sync-push ack.
  const peerBytes = appdb.exportBytes(); // the phone's pre-merge (empty-for-this-circle) bytes
  appdb.handle({
    op: 'run',
    sql:
      "INSERT INTO shared_circle_contributions (id,shared_circle_id,contributor_id,name,updated_at,deleted) VALUES " +
      "('vcs:me:friendA','vcs','me','Friend A',100,0),('vcs:me:friendB','vcs','me','Friend B',200,0)",
  });

  appdb.hydrateFromBytes(peerBytes);
  const rows = appdb.readSharedCircleContributionsWire();

  assert.strictEqual(rows.length, 2, 'returns every live post-merge contribution row');
  assert.deepStrictEqual(
    rows.map((r) => r.name).sort(),
    ['Friend A', 'Friend B'],
    'rows carry the full column set (name included) verbatim',
  );
});

test('appdb: hydrateFromBytes PRUNES a shared_circle_for mapping with no registry row, keeps a backed one', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar-appdb-')), 'dunbar.db');
  await appdb.initAppDb(file);

  // ALREADY-DIVERGED state: a mapping whose shared circle has NO registry row (a past wipe left it
  // stranded), alongside a healthy mapping whose registry row IS present.
  appdb.setSetting('shared_circle_for:inner', 'ghost'); // orphaned — no shared_circles row
  appdb.setSetting('shared_circle_for:close', 'scReal'); // backed by a real registry row
  appdb.handle({
    op: 'run',
    sql:
      "INSERT INTO shared_circles (id,name,created_by,created_at,my_role,circle_key) " +
      "VALUES ('scReal','Close Pool','m1',0,'owner','realKEY')",
  });

  // Any full-DB hydrate re-runs the prune. A self round-trip is enough to exercise it.
  appdb.hydrateFromBytes(appdb.exportBytes());

  const orphaned = appdb.getSetting('shared_circle_for:inner');
  const backed = appdb.getSetting('shared_circle_for:close');
  const registry = appdb
    .handle({ op: 'all', sql: 'SELECT id FROM shared_circles WHERE id = ?', params: ['scReal'] })
    .rows[0];

  assert.strictEqual(orphaned, undefined, 'the mapping with no registry row is pruned');
  assert.strictEqual(backed, 'scReal', 'the mapping whose registry row exists is kept');
  assert.ok(registry, 'the backing registry row itself survives the hydrate');
});

test('appdb: reopening the DB prunes an already-diverged shared_circle_for mapping (self-heal on open)', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar-appdb-')), 'dunbar.db');
  await appdb.initAppDb(file);

  // Simulate the ALREADY-diverged live state: a mapping whose registry was wiped by a PAST (pre-fix)
  // sync, alongside a healthy mapping whose registry row is present.
  appdb.setSetting('shared_circle_for:inner', 'ghost'); // orphaned — no shared_circles row
  appdb.setSetting('shared_circle_for:close', 'scReal'); // backed by a real registry row
  appdb.handle({
    op: 'run',
    sql:
      "INSERT INTO shared_circles (id,name,created_by,created_at,my_role,circle_key) " +
      "VALUES ('scReal','Close Pool','m1',0,'owner','realKEY')",
  });
  appdb.flush(); // force the on-disk image so the reopen reads this exact state

  // Reopen the same file (a desktop relaunch): initAppDb → createSchema → prune-on-open.
  await appdb.initAppDb(file);

  const orphaned = appdb.getSetting('shared_circle_for:inner');
  const backed = appdb.getSetting('shared_circle_for:close');

  assert.strictEqual(orphaned, undefined, 'orphaned mapping is pruned on the next open (no sync required)');
  assert.strictEqual(backed, 'scReal', 'a mapping backed by a registry row is kept on open');
});

test('appdb: source_cursors is desktop-local (present in schema, absent from the sync envelope)', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar-appdb-')), 'dunbar.db');
  await appdb.initAppDb(file);

  const tables = appdb
    .handle({ op: 'all', sql: "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name" })
    .rows.map((r) => r.name);
  const payload = JSON.parse(appdb.readSnapshotJson());

  assert.ok(tables.includes('source_cursors'), 'source_cursors table exists');
  // It backs the desktop self-update poll only — it must NEVER ride the device-sync snapshot.
  assert.ok(!('sourceCursors' in payload), 'source_cursors is excluded from the sync envelope');
});

test('appdb: getSourceCursor/setSourceCursor upsert + advance the per-source cursor', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar-appdb-')), 'dunbar.db');
  await appdb.initAppDb(file);

  // Absent cursor reads back undefined (never a throw) — this is the first-run signal for the poll.
  const initial = appdb.getSourceCursor('imessage');

  assert.strictEqual(initial, undefined);

  appdb.setSourceCursor('imessage', 42);
  const seeded = appdb.getSourceCursor('imessage');

  assert.strictEqual(seeded, '42', 'cursor round-trips as a string');

  // Advancing upserts by source (ON CONFLICT) rather than inserting a second row.
  appdb.setSourceCursor('imessage', 99);
  const advanced = appdb.getSourceCursor('imessage');
  const rowCount = appdb.handle({
    op: 'all',
    sql: 'SELECT COUNT(*) AS n FROM source_cursors WHERE source = ?',
    params: ['imessage'],
  }).rows[0].n;

  assert.strictEqual(advanced, '99');
  assert.strictEqual(rowCount, 1);

  // A second source is tracked independently.
  appdb.setSourceCursor('whatsapp', 7);
  const cursors = appdb.listSourceCursors();
  const bySource = Object.fromEntries(cursors.map((c) => [c.source, c.cursor]));

  assert.strictEqual(bySource.imessage, '99');
  assert.strictEqual(bySource.whatsapp, '7');
});

test('appdb: recordDerivedTouchpoint inserts idempotently + advances the real contact anchor', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar-appdb-')), 'dunbar.db');
  await appdb.initAppDb(file);

  // A friend with a stale anchor (last_contact_at in the distant past, non-real).
  appdb.handle({
    op: 'run',
    sql:
      "INSERT INTO people (id,name,initials,circle,cadence,channel_label,last_contact_at,created_at,contact_anchor_real,anchor_phase_zero) " +
      "VALUES ('p1','Ada','A','inner','weekly','',1000,1000,0,0)",
  });

  const first = appdb.recordDerivedTouchpoint({
    id: 'tp_abc',
    personId: 'p1',
    occurredAt: 5000,
    channel: 'imessage',
    source: 'self-update',
  });

  assert.strictEqual(first.inserted, true);
  assert.strictEqual(first.anchored, true, 'a newer interaction advances the anchor');

  const person = appdb.handle({
    op: 'all',
    sql: 'SELECT last_contact_at, contact_anchor_real, anchor_phase_zero FROM people WHERE id = ?',
    params: ['p1'],
  }).rows[0];
  const tpCount = appdb.handle({ op: 'all', sql: 'SELECT COUNT(*) AS n FROM touchpoints' }).rows[0].n;

  assert.strictEqual(person.last_contact_at, 5000);
  assert.strictEqual(person.contact_anchor_real, 1);
  assert.strictEqual(person.anchor_phase_zero, 1);
  assert.strictEqual(tpCount, 1);

  // Re-applying the SAME deterministic id is a no-op (INSERT OR IGNORE) — the whole point of §7.1.
  const dup = appdb.recordDerivedTouchpoint({ id: 'tp_abc', personId: 'p1', occurredAt: 5000, channel: 'imessage' });
  const tpCountAfterDup = appdb.handle({ op: 'all', sql: 'SELECT COUNT(*) AS n FROM touchpoints' }).rows[0].n;

  assert.strictEqual(dup.inserted, false);
  assert.strictEqual(tpCountAfterDup, 1);

  // A NEW but OLDER interaction inserts the touchpoint yet must NOT regress last_contact_at.
  const older = appdb.recordDerivedTouchpoint({ id: 'tp_old', personId: 'p1', occurredAt: 2000, channel: 'imessage' });
  const anchorAfterOlder = appdb.handle({
    op: 'all',
    sql: 'SELECT last_contact_at FROM people WHERE id = ?',
    params: ['p1'],
  }).rows[0].last_contact_at;

  assert.strictEqual(older.inserted, true);
  assert.strictEqual(older.anchored, false, 'an older interaction never moves the anchor back');
  assert.strictEqual(anchorAfterOlder, 5000);
});

test('appdb: a TOUCHPOINT never stamps info_updated_at — texting someone is not an info change', async () => {
  // The "Updated" bug, at its source. This UPDATE also sets last_contact_at, so stamping info_updated_at
  // here put a blue "Updated" pill directly above "today" on every friend the self-update poll saw us
  // message — announcing a change to their details that never happened.
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar-appdb-')), 'dunbar.db');
  await appdb.initAppDb(file);
  appdb.handle({
    op: 'run',
    sql:
      'INSERT INTO people (id,name,initials,circle,cadence,channel_label,last_contact_at,created_at,' +
      "contact_anchor_real,anchor_phase_zero) VALUES ('p1','Ada','A','inner','weekly','',1000,1000,0,0)",
  });

  const res = appdb.recordDerivedTouchpoint({ id: 'tp_1', personId: 'p1', occurredAt: 5000, channel: 'imessage' });
  const person = appdb.handle({
    op: 'all',
    sql: 'SELECT last_contact_at, info_updated_at FROM people WHERE id = ?',
    params: ['p1'],
  }).rows[0];

  assert.strictEqual(res.anchored, true, 'the contact anchor still advances — that part was right');
  assert.strictEqual(person.last_contact_at, 5000);
  assert.strictEqual(person.info_updated_at, null, 'but nothing informational changed, so no stamp');
});

test('appdb: a touchpoint leaves an EXISTING info_updated_at stamp exactly where it was', async () => {
  // A friend who really did send their address last week, then texts today. The anchor moves; the
  // genuine info stamp must neither advance (a fresh false "Updated") nor be cleared (losing a real one).
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar-appdb-')), 'dunbar.db');
  await appdb.initAppDb(file);
  appdb.handle({
    op: 'run',
    sql:
      'INSERT INTO people (id,name,initials,circle,cadence,channel_label,last_contact_at,created_at,' +
      "info_updated_at) VALUES ('p1','Ada','A','inner','weekly','',1000,1000,4242)",
  });

  appdb.recordDerivedTouchpoint({ id: 'tp_1', personId: 'p1', occurredAt: 9000, channel: 'imessage' });
  const person = appdb.handle({
    op: 'all',
    sql: 'SELECT last_contact_at, info_updated_at FROM people WHERE id = ?',
    params: ['p1'],
  }).rows[0];

  assert.strictEqual(person.last_contact_at, 9000, 'anchor advanced');
  assert.strictEqual(person.info_updated_at, 4242, 'real info stamp untouched');
});

test('appdb: upsertImportedTouchpoint re-dates last contact WITHOUT stamping info_updated_at', async () => {
  // The same defect on the imported/email-derived anchor path: learning when we last spoke is not
  // learning anything new ABOUT them.
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar-appdb-')), 'dunbar.db');
  await appdb.initAppDb(file);
  appdb.handle({
    op: 'run',
    sql:
      'INSERT INTO people (id,name,initials,circle,cadence,channel_label,last_contact_at,created_at) ' +
      "VALUES ('p1','Ada','A','inner','weekly','',1000,1000)",
  });

  const res = appdb.upsertImportedTouchpoint({ personId: 'p1', occurredAt: 7000 });
  const person = appdb.handle({
    op: 'all',
    sql: 'SELECT last_contact_at, info_updated_at FROM people WHERE id = ?',
    params: ['p1'],
  }).rows[0];

  assert.strictEqual(res.anchored, true);
  assert.strictEqual(person.last_contact_at, 7000);
  assert.strictEqual(person.info_updated_at, null, 'no false "Updated" from an import');
});

test('appdb: contact_fingerprints is desktop-local (present in schema, absent from the sync envelope)', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar-appdb-')), 'dunbar.db');
  await appdb.initAppDb(file);

  const tables = appdb
    .handle({ op: 'all', sql: "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name" })
    .rows.map((r) => r.name);
  const payload = JSON.parse(appdb.readSnapshotJson());

  assert.ok(tables.includes('contact_fingerprints'), 'contact_fingerprints table exists');
  // It backs the desktop Contacts self-update change detection only — never rides the device sync.
  assert.ok(!('contactFingerprints' in payload), 'contact_fingerprints is excluded from the sync envelope');
});

test('appdb: contact fingerprint set/list upsert by contact_key + bulk seed', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar-appdb-')), 'dunbar.db');
  await appdb.initAppDb(file);

  // Empty on first run — this is the poll's first-run signal.
  const initial = appdb.listContactFingerprints();

  assert.deepStrictEqual(initial, []);

  appdb.setContactFingerprint('db#1', 'cf_aaa');
  // Upsert (ON CONFLICT) replaces rather than duplicating the key.
  appdb.setContactFingerprint('db#1', 'cf_bbb');
  const written = appdb.setContactFingerprints([
    { contactKey: 'db#2', fingerprint: 'cf_ccc' },
    { contactKey: 'db#3', fingerprint: 'cf_ddd' },
    { contactKey: '', fingerprint: 'skip-me' }, // blank key is skipped
  ]);
  const rows = appdb.listContactFingerprints();
  const byKey = Object.fromEntries(rows.map((r) => [r.contact_key, r.fingerprint]));

  assert.strictEqual(written, 2, 'bulk write skips the blank-key entry');
  assert.strictEqual(rows.length, 3);
  assert.strictEqual(byKey['db#1'], 'cf_bbb', 'single upsert replaces the prior fingerprint');
  assert.strictEqual(byKey['db#2'], 'cf_ccc');
  assert.strictEqual(byKey['db#3'], 'cf_ddd');
});

test('appdb: linkedin_import_markers is desktop-local (in schema, absent from the sync envelope)', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar-appdb-')), 'dunbar.db');
  await appdb.initAppDb(file);

  const tables = appdb
    .handle({ op: 'all', sql: "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name" })
    .rows.map((r) => r.name);
  const payload = JSON.parse(appdb.readSnapshotJson());

  assert.ok(tables.includes('linkedin_import_markers'), 'linkedin_import_markers table exists');
  assert.ok(!('linkedinImportMarkers' in payload), 'linkedin markers are excluded from the sync envelope');
});

test('appdb: linkedin marker has/add/list is idempotent by fingerprint', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar-appdb-')), 'dunbar.db');
  await appdb.initAppDb(file);

  const before = appdb.hasLinkedinMarker('linkedin:abc');

  appdb.addLinkedinMarker('linkedin:abc');
  appdb.addLinkedinMarker('linkedin:abc'); // INSERT OR IGNORE — no duplicate row
  appdb.addLinkedinMarker('linkedin:def');
  appdb.addLinkedinMarker(''); // blank is ignored

  const after = appdb.hasLinkedinMarker('linkedin:abc');
  const markers = appdb.listLinkedinMarkers().map((r) => r.fingerprint).sort();

  assert.strictEqual(before, false, 'unknown fingerprint is not marked');
  assert.strictEqual(after, true, 'fingerprint is marked once added');
  assert.deepStrictEqual(markers, ['linkedin:abc', 'linkedin:def']);
});

test('appdb: person_tags table exists and its rows ride the sync envelope (v3, camelCase)', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar-appdb-')), 'dunbar.db');
  await appdb.initAppDb(file);

  const tables = appdb
    .handle({ op: 'all', sql: "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name" })
    .rows.map((r) => r.name);

  assert.ok(tables.includes('person_tags'), 'person_tags table exists (mirrors the phone canonical schema)');

  // A location tag (the "lives in <place>" enrichment) must ride the snapshot so it can sync to the phone.
  appdb.handle({
    op: 'run',
    sql:
      "INSERT INTO people (id,name,initials,circle,cadence,channel_label,last_contact_at,created_at) " +
      "VALUES ('p1','Ada Lovelace','AL','inner','weekly','',0,0)",
  });
  appdb.addPersonTag('p1', 'Vancouver', 'location');

  const payload = JSON.parse(appdb.readSnapshotJson());

  assert.strictEqual(payload.v, 4, 'snapshot version bumped to v4 (people.linkedin_url added)');
  assert.strictEqual(appdb.SYNC_SNAPSHOT_VERSION, 4);
  assert.ok(Array.isArray(payload.personTags), 'personTags is carried in the envelope');
  const tag = payload.personTags[0];
  assert.strictEqual(tag.personId, 'p1');
  assert.strictEqual(tag.tag, 'Vancouver');
  assert.strictEqual(tag.normalizedKey, 'vancouver');
  assert.strictEqual(tag.source, 'location');
});

test('appdb: addPersonTag writes source:location, dedupes case-insensitively, is idempotent by id', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar-appdb-')), 'dunbar.db');
  await appdb.initAppDb(file);

  const first = appdb.addPersonTag('p1', 'Vancouver', 'location');
  // A differently-cased/spaced re-add of the SAME place collapses to the deterministic id → no-op.
  const dup = appdb.addPersonTag('p1', '  vancouver ', 'location');
  // A blank tag / blank person is ignored.
  const blankTag = appdb.addPersonTag('p1', '   ', 'location');
  const blankPerson = appdb.addPersonTag('', 'Vancouver', 'location');

  assert.strictEqual(first.inserted, true);
  assert.strictEqual(first.id, 'pt_p1_vancouver', 'deterministic id (mirrors dunbar-app personTagId)');
  assert.strictEqual(dup.inserted, false, 'case/space-insensitive dedupe by normalized key');
  assert.strictEqual(blankTag.inserted, false);
  assert.strictEqual(blankPerson.inserted, false);

  assert.strictEqual(appdb.hasPersonTag('p1', 'VANCOUVER'), true, 'hasPersonTag matches case-insensitively');
  assert.strictEqual(appdb.hasPersonTag('p1', 'Toronto'), false);

  const tags = appdb.listPersonTags('p1');
  assert.deepStrictEqual(tags, [{ tag: 'Vancouver', source: 'location' }], 'a single deduped location tag');
});

test('appdb: writeLinkedinLocationTag overwrites ONLY a meeting-guess, never a manual location tag', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar-appdb-')), 'dunbar.db');
  await appdb.initAppDb(file);

  // p1: a low-confidence guess for the SAME city → flips to linkedin in place.
  appdb.addPersonTag('p1', 'Vancouver', 'meeting-guess');
  const flip = appdb.writeLinkedinLocationTag('p1', 'Vancouver');
  assert.strictEqual(flip.inserted, true);
  assert.deepStrictEqual(appdb.listPersonTags('p1'), [{ tag: 'Vancouver', source: 'linkedin' }], 'guess flipped to linkedin');

  // p2: a stale guess for a DIFFERENT city → cleared, linkedin city written.
  appdb.addPersonTag('p2', 'Portland', 'meeting-guess');
  appdb.writeLinkedinLocationTag('p2', 'Vancouver');
  assert.deepStrictEqual(appdb.listPersonTags('p2'), [{ tag: 'Vancouver', source: 'linkedin' }], 'stale guess removed, linkedin written');

  // p3: a MANUAL "Group all as" tag for the same city → left untouched (never downgraded).
  appdb.addPersonTag('p3', 'Vancouver', 'location');
  const noop = appdb.writeLinkedinLocationTag('p3', 'Vancouver');
  assert.strictEqual(noop.inserted, false, 'no write against a manual location tag');
  assert.deepStrictEqual(appdb.listPersonTags('p3'), [{ tag: 'Vancouver', source: 'location' }], 'manual tag preserved');
});

test('appdb: survives export/persist (no "Statement closed") and reopens from disk', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar-appdb-')), 'dunbar.db');
  await appdb.initAppDb(file);

  appdb.handle({ op: 'exec', sql: 'INSERT INTO settings (key, value) VALUES (?, ?)', params: ['x', 'y'] });
  // export() frees ALL sql.js statements internally — the regression that crashed the app.
  appdb.flush();
  // The next op after a persist must still succeed (prepare-per-call, no cached handles).
  const afterPersist = appdb.handle({ op: 'all', sql: 'SELECT value FROM settings WHERE key = ?', params: ['x'] }).rows;
  assert.deepStrictEqual(afterPersist, [{ value: 'y' }]);

  // Restart: reopen the same file — data persists and schema is still complete.
  await appdb.initAppDb(file);
  const persisted = appdb.handle({ op: 'all', sql: 'SELECT COUNT(*) AS n FROM settings' }).rows[0].n;
  assert.strictEqual(persisted, 1);
});

test('appdb: shared→personal conversion bumps circles.updated_at and prunes the orphaned mapping', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar-appdb-')), 'dunbar.db');
  await appdb.initAppDb(file);

  const STALE = 1785534916398; // the pre-share circles.updated_at that the prune never used to bump

  // A local circle that used to be shared (OLD updated_at) plus an ORPHANED shared_circle_for mapping:
  // its target shared circle has NO shared_circles registry row — the shared→personal state the prune
  // heals. Reopening runs pruneOrphanedSharedCircleMappings on the on-disk DB.
  appdb.handle({
    op: 'run',
    sql: 'INSERT INTO circles (key, label, short_label, position, cadence_days, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    params: ['circle_vcs', 'VCs', 'VCs', 2, 30, STALE, STALE],
  });
  appdb.handle({
    op: 'run',
    sql: 'INSERT INTO settings (key, value) VALUES (?, ?)',
    params: ['shared_circle_for:circle_vcs', 'missing_shared_id'],
  });
  appdb.flush();

  const before = Date.now();
  await appdb.initAppDb(file);

  const mapping = appdb.handle({
    op: 'all',
    sql: "SELECT value FROM settings WHERE key = 'shared_circle_for:circle_vcs'",
  }).rows;
  const bumped = appdb.handle({
    op: 'all',
    sql: 'SELECT updated_at FROM circles WHERE key = ?',
    params: ['circle_vcs'],
  }).rows[0].updated_at;

  assert.deepStrictEqual(mapping, [], 'the orphaned shared mapping is pruned (column reverts to personal)');
  assert.ok(bumped >= before, 'the reverted circle updated_at is bumped to ~now');
  assert.ok(bumped > STALE, 'and is newer than the stale pre-share edit time so it beats a peer tombstone');
});

test('appdb: shared→personal conversion writes a dated un-share TOMBSTONE and drops the share-at stamp', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar-appdb-')), 'dunbar.db');
  await appdb.initAppDb(file);

  const STALE = 1785534916398;

  // An orphaned share (no registry row) WITH a companion share-at stamp — the exact shape a real share
  // leaves behind. The prune must un-share it AND record a tombstone so the un-share PROPAGATES to a peer
  // that still holds the mapping (instead of the old silent hard-delete the peer just re-added).
  appdb.handle({
    op: 'run',
    sql: 'INSERT INTO circles (key, label, short_label, position, cadence_days, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    params: ['circle_vcs', 'VCs', 'VCs', 2, 30, STALE, STALE],
  });
  appdb.handle({ op: 'run', sql: 'INSERT INTO settings (key, value) VALUES (?, ?)', params: ['shared_circle_for:circle_vcs', 'missing_shared_id'] });
  appdb.handle({ op: 'run', sql: 'INSERT INTO settings (key, value) VALUES (?, ?)', params: ['shared_circle_for_at:circle_vcs', String(STALE)] });
  appdb.flush();

  const before = Date.now();
  await appdb.initAppDb(file);

  const mapping = appdb.handle({ op: 'all', sql: "SELECT value FROM settings WHERE key = 'shared_circle_for:circle_vcs'" }).rows;
  const shareAt = appdb.handle({ op: 'all', sql: "SELECT value FROM settings WHERE key = 'shared_circle_for_at:circle_vcs'" }).rows;
  const tomb = appdb.handle({ op: 'all', sql: "SELECT value FROM settings WHERE key = 'shared_circle_for_tomb:circle_vcs'" }).rows;

  assert.deepStrictEqual(mapping, [], 'the mapping is pruned');
  assert.deepStrictEqual(shareAt, [], 'the stale share-at stamp is dropped');
  assert.strictEqual(tomb.length, 1, 'an un-share tombstone is written');
  assert.ok(Number(tomb[0].value) >= before, 'the tombstone is stamped ~now so a newer re-share can still beat it');
});

test('appdb: a STILL-shared circle mapping is left intact and its circles.updated_at is unchanged', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar-appdb-')), 'dunbar.db');
  await appdb.initAppDb(file);

  const STALE = 1785534916398;

  // A genuinely-shared circle: the mapping's target DOES have a shared_circles registry row, so the
  // prune must NOT touch it — neither the mapping nor the circle's updated_at may change.
  appdb.handle({
    op: 'run',
    sql: 'INSERT INTO circles (key, label, short_label, position, cadence_days, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    params: ['circle_live', 'Live', 'Live', 2, 30, STALE, STALE],
  });
  appdb.handle({
    op: 'run',
    sql: 'INSERT INTO shared_circles (id, name, created_by, created_at, my_role, circle_key, op_cursor) VALUES (?, ?, ?, ?, ?, ?, ?)',
    params: ['shared_live_id', 'Live', 'me', STALE, 'owner', 'k', 0],
  });
  appdb.handle({
    op: 'run',
    sql: 'INSERT INTO settings (key, value) VALUES (?, ?)',
    params: ['shared_circle_for:circle_live', 'shared_live_id'],
  });
  appdb.flush();

  await appdb.initAppDb(file);

  const mapping = appdb.handle({
    op: 'all',
    sql: "SELECT value FROM settings WHERE key = 'shared_circle_for:circle_live'",
  }).rows;
  const unchanged = appdb.handle({
    op: 'all',
    sql: 'SELECT updated_at FROM circles WHERE key = ?',
    params: ['circle_live'],
  }).rows[0].updated_at;

  assert.deepStrictEqual(mapping, [{ value: 'shared_live_id' }], 'a still-shared mapping is preserved');
  assert.strictEqual(unchanged, STALE, 'a still-shared circle updated_at is not bumped');
});

test('appdb: listRecentlyUpdatedPeople names WHICH details the friend answered', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar-appdb-')), 'dunbar.db');
  await appdb.initAppDb(file);

  // one    — answered a birthday                             → fields: ['birthday']
  // multi  — answered an address and a birthday              → both, in canonical order
  // named  — answered ONLY the web form's identity name      → no fields (nothing was asked for)
  // stale  — answered before answers were recorded (no row)  → no fields, falls back to "details"
  // broken — an unparseable payload                          → no fields rather than a guess
  appdb.handle({
    op: 'run',
    sql:
      'INSERT INTO people (id,name,initials,circle,cadence,channel_label,last_contact_at,created_at,info_updated_at,info_request_answered_at,hidden) VALUES ' +
      "('one','Rob','R','inner','weekly','',0,0,5000,5000,0)," +
      "('multi','Mia','M','inner','weekly','',0,0,4000,4000,0)," +
      "('named','Nils','N','inner','weekly','',0,0,3000,3000,0)," +
      "('stale','Sasha','S','inner','weekly','',0,0,2000,2000,0)," +
      "('broken','Bo','B','inner','weekly','',0,0,1000,1000,0)",
  });
  appdb.handle({
    op: 'run',
    sql:
      'INSERT INTO info_requests (id,person_id,token,fields_json,medium,status,sent_at,expires_at,received_at,answer_json) VALUES ' +
      `('r1','one','t1','["birthday"]','text','received',1,9,5000,'{"birthday":{"month":12,"day":30}}'),` +
      `('r2','multi','t2','["mailing_address","birthday"]','text','received',1,9,4000,'{"birthday":{"month":4,"day":17},"mailing_address":"1 New Rd, Reno NV"}'),` +
      `('r3','named','t3','["birthday"]','text','received',1,9,3000,'{"name":"Nils Berg"}'),` +
      `('r5','broken','t5','["birthday"]','text','received',1,9,1000,'not json at all')`,
  });

  const byId = Object.fromEntries(appdb.listRecentlyUpdatedPeople().map((r) => [r.personId, r]));

  assert.deepStrictEqual(byId.one.fields, ['birthday'], 'the one detail they gave');
  assert.deepStrictEqual(
    byId.multi.fields,
    ['mailing_address', 'birthday'],
    'canonical INFO_FIELDS order, not the order the JSON happened to use',
  );
  // The web form collects a name to confirm the link is theirs. Naming it would tell almost every
  // answerer they "updated their name" when they only confirmed it.
  assert.ok(!('fields' in byId.named), 'an identity-only answer names nothing');
  assert.ok(!('fields' in byId.stale), 'a row with no recorded answer keeps the old anonymous wording');
  assert.ok(!('fields' in byId.broken), 'an unreadable payload names nothing rather than guessing');
});

test('appdb: listRecentlyUpdatedPeople reads the LATEST answer, and one row per person', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar-appdb-')), 'dunbar.db');
  await appdb.initAppDb(file);

  appdb.handle({
    op: 'run',
    sql:
      'INSERT INTO people (id,name,initials,circle,cadence,channel_label,last_contact_at,created_at,info_updated_at,info_request_answered_at,hidden) VALUES ' +
      "('p','Pia','P','inner','weekly','',0,0,9000,9000,0)",
  });
  // Answered twice over time: an address last year, a birthday today. The row describes the LATEST.
  appdb.handle({
    op: 'run',
    sql:
      'INSERT INTO info_requests (id,person_id,token,fields_json,medium,status,sent_at,expires_at,received_at,answer_json) VALUES ' +
      `('old','p','ta','["mailing_address"]','text','received',1,9,1000,'{"mailing_address":"1 Old Rd"}'),` +
      `('new','p','tb','["birthday"]','text','received',1,9,9000,'{"birthday":{"month":1,"day":2}}')`,
  });

  const rows = appdb.listRecentlyUpdatedPeople();

  assert.strictEqual(rows.length, 1, 'several answered requests still make ONE row');
  assert.deepStrictEqual(rows[0].fields, ['birthday']);
});
