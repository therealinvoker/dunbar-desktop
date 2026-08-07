'use strict';

// The self/"You" relationship repair (lib/selfRelationshipRepair.js) as it actually ships: a startup
// migration run from appdb.createSchema, so "next launch" is `flush()` + `initAppDb(sameFile)`.
//
// The bug it heals: the Assistant's owner card wrote family rows against the reserved SYNTHETIC self
// id 'you', which has no `people` row behind it. Relationships are only ever read back through their
// owner's card, so those rows were reported applied and then invisible forever.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const appdb = require('../lib/appdb');

const SELF_ID = 'contact_33BBCB4E';

function tmpDbPath() {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar-selfrel-')), 'dunbar.db');
}

const run = (sql) => appdb.handle({ op: 'run', sql });
const all = (sql) => appdb.handle({ op: 'all', sql }).rows;

/** Insert a people row with just the NOT NULL columns the DDL requires. */
function insertPerson(id, name, { hidden = 0 } = {}) {
  run(
    'INSERT INTO people (id,name,initials,circle,cadence,channel_label,last_contact_at,created_at,hidden) ' +
      `VALUES ('${id}','${name}','X','inner','weekly','',0,0,${hidden})`,
  );
}

/** Insert a free-text relationship row exactly as dunbar-app's addRelationship would key it. */
function insertRelationship(personId, name, relationship, { id = null } = {}) {
  const rowId = id || `rel_${personId}_${name.toLowerCase()}_${relationship}`;
  run(
    'INSERT INTO relationships (id,person_id,name,normalized_name,relationship,source,created_at) ' +
      `VALUES ('${rowId}','${personId}','${name}','${name.toLowerCase()}','${relationship}','assistant',0)`,
  );
}

const relationshipRows = () =>
  all('SELECT id, person_id, name, relationship FROM relationships ORDER BY id');

/** Re-open the same file, which re-runs createSchema — i.e. the next app launch. */
async function relaunch(file) {
  appdb.flush();
  await appdb.initAppDb(file);
}

test('selfRelationshipRepair: re-points a sentinel-anchored row onto the designated self row and re-keys its id', async () => {
  const file = tmpDbPath();
  await appdb.initAppDb(file);
  insertPerson(SELF_ID, 'Ryan Holmes');
  // The decoys a name match would happily pick instead. Nothing here reads names, so they can't win.
  insertPerson('gmail_ryan.holmes@hootsuite.com', 'Atlassian via Ryan H');
  insertPerson('gmail_testflight', 'Ryan Holmes via Test');
  appdb.setSetting('user_self_person_id', SELF_ID);
  insertRelationship('you', 'Ellie', 'daughter');

  await relaunch(file);
  const rows = relationshipRows();

  assert.deepStrictEqual(rows, [
    { id: `rel_${SELF_ID}_ellie_daughter`, person_id: SELF_ID, name: 'Ellie', relationship: 'daughter' },
  ]);
});

test('selfRelationshipRepair: the re-keyed id is what the next identical write computes, so the fill-empty dedupe still holds', async () => {
  const file = tmpDbPath();
  await appdb.initAppDb(file);
  insertPerson(SELF_ID, 'Ryan Holmes');
  appdb.setSetting('user_self_person_id', SELF_ID);
  insertRelationship('you', 'Ellie', 'daughter');

  await relaunch(file);
  // dunbar-app's relationshipId(personId, normalizedName, relationship) for the SAME fact.
  const nextWriteId = `rel_${SELF_ID}_ellie_daughter`;
  const existing = all(`SELECT id FROM relationships WHERE id = '${nextWriteId}'`);

  assert.strictEqual(existing.length, 1, 're-keyed row is found by the deterministic id, so no duplicate is inserted');
});

test('selfRelationshipRepair: is a no-op on relaunch — nothing left anchored to the sentinel', async () => {
  const file = tmpDbPath();
  await appdb.initAppDb(file);
  insertPerson(SELF_ID, 'Ryan Holmes');
  appdb.setSetting('user_self_person_id', SELF_ID);
  insertRelationship('you', 'Ellie', 'daughter');

  await relaunch(file);
  const afterFirst = relationshipRows();
  await relaunch(file);
  const afterSecond = relationshipRows();

  assert.deepStrictEqual(afterSecond, afterFirst, 'idempotent');
});

test('selfRelationshipRepair: collapses a sentinel row the self card already records, keeping the real row', async () => {
  const file = tmpDbPath();
  await appdb.initAppDb(file);
  insertPerson(SELF_ID, 'Ryan Holmes');
  appdb.setSetting('user_self_person_id', SELF_ID);
  insertRelationship(SELF_ID, 'Ellie', 'daughter');
  // Same fact, differing only in the case the writer happened to use.
  insertRelationship('you', 'Ellie', 'Daughter', { id: 'rel_you_ellie_Daughter' });

  await relaunch(file);
  const rows = relationshipRows();

  assert.deepStrictEqual(rows, [
    { id: `rel_${SELF_ID}_ellie_daughter`, person_id: SELF_ID, name: 'Ellie', relationship: 'daughter' },
  ]);
});

test('selfRelationshipRepair: with NO designated self row the sentinel row is left intact, never guessed at or deleted', async () => {
  const file = tmpDbPath();
  await appdb.initAppDb(file);
  // A profile exists (display name) but the user never picked which contact is them.
  insertPerson('someone', 'Ryan Holmes');
  appdb.setSetting('user_display_name', 'Ryan Holmes');
  insertRelationship('you', 'Ellie', 'daughter');

  await relaunch(file);
  const rows = relationshipRows();

  assert.deepStrictEqual(rows, [
    { id: 'rel_you_ellie_daughter', person_id: 'you', name: 'Ellie', relationship: 'daughter' },
  ]);
});

test('selfRelationshipRepair: a designation whose row is missing or hidden repairs nothing', async () => {
  const file = tmpDbPath();
  await appdb.initAppDb(file);
  insertPerson('deleted_self', 'Ryan Holmes', { hidden: 1 });
  appdb.setSetting('user_self_person_id', 'deleted_self');
  insertRelationship('you', 'Ellie', 'daughter');

  await relaunch(file);
  const rows = relationshipRows();

  assert.strictEqual(rows[0].person_id, 'you', 'a hidden/deleted designation is not a write target');
});

test('selfRelationshipRepair: never touches a valid row, nor an orphan anchored to some OTHER missing person', async () => {
  const file = tmpDbPath();
  await appdb.initAppDb(file);
  insertPerson(SELF_ID, 'Ryan Holmes');
  insertPerson('p1', 'Sarah');
  appdb.setSetting('user_self_person_id', SELF_ID);
  insertRelationship('p1', 'Tommy', 'son');
  // A relationship left behind by a contact that was deleted. 'you' is the ONLY id that provably means
  // "the owner" — re-homing this onto the user's own card would invent family they never had.
  insertRelationship('deleted_contact', 'Nina', 'wife');
  insertRelationship('you', 'Ellie', 'daughter');

  await relaunch(file);
  const byName = Object.fromEntries(relationshipRows().map((r) => [r.name, r]));

  assert.strictEqual(byName.Tommy.person_id, 'p1', 'a valid row is untouched');
  assert.strictEqual(byName.Nina.person_id, 'deleted_contact', 'a non-sentinel orphan is left alone');
  assert.strictEqual(byName.Ellie.person_id, SELF_ID, 'only the sentinel row is repaired');
});

test('appdb: getSelfPersonId returns the DESIGNATED self row and is not fooled by same-name decoys', async () => {
  const file = tmpDbPath();
  await appdb.initAppDb(file);
  insertPerson(SELF_ID, 'Ryan Holmes');
  insertPerson('gmail_testflight', 'Ryan Holmes via Test');

  assert.strictEqual(appdb.getSelfPersonId(), '', 'no designation → no self person');

  appdb.setSetting('user_self_person_id', SELF_ID);

  assert.strictEqual(appdb.getSelfPersonId(), SELF_ID);
});

test('appdb: getSelfPersonId refuses a designation that no longer resolves (cleared, deleted, hidden)', async () => {
  const file = tmpDbPath();
  await appdb.initAppDb(file);
  insertPerson('gone', 'Ryan Holmes', { hidden: 1 });

  appdb.setSetting('user_self_person_id', '');
  assert.strictEqual(appdb.getSelfPersonId(), '', 'cleared designation');

  appdb.setSetting('user_self_person_id', 'never_existed');
  assert.strictEqual(appdb.getSelfPersonId(), '', 'designation with no people row');

  appdb.setSetting('user_self_person_id', 'gone');
  assert.strictEqual(appdb.getSelfPersonId(), '', 'designation whose row was hidden/deleted');
});
