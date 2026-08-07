'use strict';

// The free-text → LINK repair (lib/freeTextRelationshipLink.js), driven through a real sqlite DB.
//
// The bug it heals: accepting an Assistant family finding always wrote the relative's name as a
// STRING, even when the subject was one of the user's own people. "Rick Holmes · uncle" landed on the
// You card as plain text while the visible `Rick Holmes` person whose thread produced the finding sat
// unlinked — so the row opens nothing and Rick's card never learns he has a nephew.
//
// This is NOT a startup migration (unlike selfRelationshipRepair): it infers identity from a name and
// rewrites rows the user can see, so it only ever runs from scripts/link-free-text-relationships.js.
// These tests run the same SQL that script does.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const appdb = require('../lib/appdb');
const {
  LINK_FREE_TEXT_RELATIONSHIPS_SQL,
  LINK_REPORT_SQL,
  LINK_DETAIL_SQL,
  AMBIGUOUS_DETAIL_SQL,
} = require('../lib/freeTextRelationshipLink');

const SELF_ID = 'contact_33BBCB4E';
const RICK_ID = 'contact_70D0C862';

function tmpDbPath() {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar-freetextlink-')), 'dunbar.db');
}

const run = (sql) => appdb.handle({ op: 'run', sql });
const all = (sql) => appdb.handle({ op: 'all', sql }).rows;

/** Insert a people row with just the NOT NULL columns the DDL requires. */
function insertPerson(id, name, { hidden = 0 } = {}) {
  run(
    'INSERT INTO people (id,name,initials,circle,cadence,channel_label,last_contact_at,created_at,hidden) ' +
      `VALUES ('${id}','${name.replace(/'/g, "''")}','X','inner','weekly','',0,0,${hidden})`,
  );
}

/** A free-text relationship row, keyed exactly as dunbar-app's `relationshipId` would key it. */
function insertFreeText(personId, name, relationship, { birthdayMonth = null } = {}) {
  const normalized = name.trim().toLowerCase().replace(/\s+/g, ' ');
  const id = `rel_${personId}_${normalized}_${relationship.toLowerCase()}`;
  run(
    'INSERT INTO relationships ' +
      '(id,person_id,name,normalized_name,relationship,related_person_id,birthday_month,source,created_at) ' +
      `VALUES ('${id}','${personId}','${name}','${normalized}','${relationship}',NULL,` +
      `${birthdayMonth == null ? 'NULL' : birthdayMonth},'assistant',7)`,
  );
  return id;
}

/** A row that is ALREADY linked, keyed as dunbar-app's `linkedRelationshipId` would key it. */
function insertLinked(personId, relatedPersonId, name, relationship) {
  const id = `rel_${personId}_link_${relatedPersonId}_${relationship.toLowerCase()}`;
  run(
    'INSERT INTO relationships ' +
      '(id,person_id,name,normalized_name,relationship,related_person_id,source,created_at) ' +
      `VALUES ('${id}','${personId}','${name}','${name.toLowerCase()}','${relationship}',` +
      `'${relatedPersonId}','manual',7)`,
  );
  return id;
}

/** Run the repair, exactly as the script does — all statements, in order, in one transaction. */
function repair() {
  for (const sql of LINK_FREE_TEXT_RELATIONSHIPS_SQL) run(sql);
}

function counts() {
  const out = {};
  for (const row of all(LINK_REPORT_SQL)) {
    const values = Object.values(row);
    out[values[0]] = Number(values[1]);
  }
  return out;
}

const rowsOn = (personId) =>
  all(
    'SELECT id, name, relationship, related_person_id, source FROM relationships ' +
      `WHERE person_id = '${personId}' ORDER BY id`,
  );

/** The reported plan/ambiguity lines, as plain strings. */
const lines = (sql) => all(sql).map((r) => Object.values(r)[0]);

/** The Rick Holmes case: a full name, one visible match, on the owner's own card. */
async function rickCase() {
  const file = tmpDbPath();
  await appdb.initAppDb(file);
  insertPerson(SELF_ID, 'Ryan Holmes');
  insertPerson(RICK_ID, 'Rick Holmes');
  appdb.setSetting('user_self_person_id', SELF_ID);
  insertFreeText(SELF_ID, 'Rick Holmes', 'uncle');
  return file;
}

// ── the reported bug ──────────────────────────────────────────────────────────────────────────────

test('links the free-text row and files it under the APP label, not the word the model used', async () => {
  await rickCase();
  repair();

  assert.deepStrictEqual(rowsOn(SELF_ID), [
    {
      // dunbar-app's linkedRelationshipId(owner, related, label) — keyed on the pair, not the name.
      id: `rel_${SELF_ID}_link_${RICK_ID}_aunt/uncle`,
      name: 'Rick Holmes',
      // NOT 'uncle': repository.linkRelationship derives the reciprocal through reverseRelationship,
      // which only knows the app's ten labels and would degrade 'uncle' to an uninformative 'Other'.
      relationship: 'Aunt/Uncle',
      related_person_id: RICK_ID,
      source: 'assistant',
    },
  ]);
});

test('writes the reciprocal row on the linked person’s card with the INVERSE label', async () => {
  await rickCase();
  repair();

  assert.deepStrictEqual(rowsOn(RICK_ID), [
    {
      id: `rel_${RICK_ID}_link_${SELF_ID}_niece/nephew`,
      name: 'Ryan Holmes',
      relationship: 'Niece/Nephew',
      related_person_id: SELF_ID,
      source: 'assistant',
    },
  ]);
});

test('the free-text row it replaced is gone — one relationship renders once', async () => {
  await rickCase();
  repair();

  const stragglers = all(
    `SELECT id FROM relationships WHERE person_id = '${SELF_ID}' AND related_person_id IS NULL`,
  );
  assert.deepStrictEqual(stragglers, []);
});

test('re-running after a real run is a no-op', async () => {
  await rickCase();
  repair();
  const afterFirst = all('SELECT * FROM relationships ORDER BY id');
  repair();

  assert.deepStrictEqual(all('SELECT * FROM relationships ORDER BY id'), afterFirst);
  assert.strictEqual(counts().rows_to_link, 0);
});

// ── the refusals ──────────────────────────────────────────────────────────────────────────────────

test('a BARE FIRST NAME is never linked, however few people carry it', async () => {
  const file = tmpDbPath();
  await appdb.initAppDb(file);
  insertPerson(SELF_ID, 'Ryan Holmes');
  // Exactly one person is called "luke" — a calendar row built from luke@cnbinnovation.com. That is a
  // fact about who has a one-word display name, not evidence that Kristen's husband is this Luke.
  insertPerson('cal_luke@cnbinnovation.com', 'luke');
  insertPerson('p_kristen', 'Kristen Valnicek');
  const rowId = insertFreeText('p_kristen', 'Luke', 'husband');
  repair();

  assert.deepStrictEqual(rowsOn('p_kristen').map((r) => r.id), [rowId], 'left as free text');
  assert.deepStrictEqual(rowsOn('cal_luke@cnbinnovation.com'), [], 'no invented spouse');
  assert.strictEqual(counts().first_name_only, 1);
});

test('two people sharing the name links NOTHING, and the row is reported as ambiguous', async () => {
  const file = tmpDbPath();
  await appdb.initAppDb(file);
  insertPerson(SELF_ID, 'Ryan Holmes');
  insertPerson('p_a', 'Rick Singh');
  insertPerson('p_b', 'Rick Singh'); // the duplicate this database is full of
  const rowId = insertFreeText(SELF_ID, 'Rick Singh', 'uncle');
  repair();

  assert.deepStrictEqual(rowsOn(SELF_ID).map((r) => r.id), [rowId]);
  assert.strictEqual(counts().ambiguous, 1);
  assert.deepStrictEqual(lines(AMBIGUOUS_DETAIL_SQL), [
    'Ryan Holmes|rick singh|uncle|2 people share this name',
  ]);
});

test('a name nobody carries is correctly left as free text (the user’s "Ellie")', async () => {
  const file = tmpDbPath();
  await appdb.initAppDb(file);
  insertPerson(SELF_ID, 'Ryan Holmes');
  const rowId = insertFreeText(SELF_ID, 'Ellie Holmes', 'daughter');
  repair();

  assert.deepStrictEqual(rowsOn(SELF_ID).map((r) => r.id), [rowId]);
  assert.strictEqual(counts().no_match, 1);
});

test('a HIDDEN person is not a match — only visible people can be linked to', async () => {
  const file = tmpDbPath();
  await appdb.initAppDb(file);
  insertPerson(SELF_ID, 'Ryan Holmes');
  insertPerson(RICK_ID, 'Rick Holmes', { hidden: 1 });
  const rowId = insertFreeText(SELF_ID, 'Rick Holmes', 'uncle');
  repair();

  assert.deepStrictEqual(rowsOn(SELF_ID).map((r) => r.id), [rowId]);
});

test('a self-match is refused — nobody is their own relative', async () => {
  const file = tmpDbPath();
  await appdb.initAppDb(file);
  // A card whose own free-text relative carries the card owner's exact name.
  insertPerson('p_self', 'Rick Holmes');
  const rowId = insertFreeText('p_self', 'Rick Holmes', 'uncle');
  repair();

  assert.deepStrictEqual(rowsOn('p_self').map((r) => r.id), [rowId]);
});

test('a relationship with no app label (an in-law) is left as text — a link could not express it', async () => {
  const file = tmpDbPath();
  await appdb.initAppDb(file);
  insertPerson(SELF_ID, 'Ryan Holmes');
  insertPerson('p_sam', 'Sam Wilkins');
  const rowId = insertFreeText(SELF_ID, 'Sam Wilkins', 'brother-in-law');
  repair();

  assert.deepStrictEqual(rowsOn(SELF_ID).map((r) => r.id), [rowId]);
  assert.strictEqual(counts().linkable, 0);
});

test('a row carrying its own birthday is left alone — a linked relative’s birthday lives on their card', async () => {
  const file = tmpDbPath();
  await appdb.initAppDb(file);
  insertPerson(SELF_ID, 'Ryan Holmes');
  insertPerson(RICK_ID, 'Rick Holmes');
  const rowId = insertFreeText(SELF_ID, 'Rick Holmes', 'uncle', { birthdayMonth: 3 });
  repair();

  assert.deepStrictEqual(rowsOn(SELF_ID).map((r) => r.id), [rowId]);
});

test('rows that are ALREADY linked are out of scope entirely', async () => {
  const file = tmpDbPath();
  await appdb.initAppDb(file);
  insertPerson(SELF_ID, 'Ryan Holmes');
  insertPerson(RICK_ID, 'Rick Holmes');
  const linked = insertLinked(SELF_ID, RICK_ID, 'Rick Holmes', 'Aunt/Uncle');
  const before = all('SELECT * FROM relationships ORDER BY id');
  repair();

  assert.deepStrictEqual(all('SELECT * FROM relationships ORDER BY id'), before);
  assert.strictEqual(counts().already_linked, 1);
  assert.ok(linked);
});

// ── the reciprocal duplicate ──────────────────────────────────────────────────────────────────────

test('a free-text duplicate of the new reciprocal is collapsed, so one relationship renders once', async () => {
  const file = tmpDbPath();
  await appdb.initAppDb(file);
  insertPerson(SELF_ID, 'Ryan Holmes');
  insertPerson(RICK_ID, 'Rick Holmes');
  insertFreeText(SELF_ID, 'Rick Holmes', 'uncle');
  // Rick's card already says the same thing in the opposite direction, as text.
  insertFreeText(RICK_ID, 'Ryan Holmes', 'nephew');
  repair();

  assert.deepStrictEqual(rowsOn(RICK_ID), [
    {
      id: `rel_${RICK_ID}_link_${SELF_ID}_niece/nephew`,
      name: 'Ryan Holmes',
      relationship: 'Niece/Nephew',
      related_person_id: SELF_ID,
      source: 'assistant',
    },
  ]);
});

test('a DIFFERENT relationship on the other card survives — only the duplicate collapses', async () => {
  const file = tmpDbPath();
  await appdb.initAppDb(file);
  insertPerson(SELF_ID, 'Ryan Holmes');
  insertPerson(RICK_ID, 'Rick Holmes');
  insertFreeText(SELF_ID, 'Rick Holmes', 'uncle');
  const other = insertFreeText(RICK_ID, 'Goldie Holmes', 'wife');
  repair();

  assert.ok(rowsOn(RICK_ID).some((r) => r.id === other), 'an unrelated row on Rick’s card is kept');
});

// ── the report ────────────────────────────────────────────────────────────────────────────────────

test('the report partitions every free-text row, and the detail names the write', async () => {
  const file = tmpDbPath();
  await appdb.initAppDb(file);
  insertPerson(SELF_ID, 'Ryan Holmes');
  insertPerson(RICK_ID, 'Rick Holmes');
  insertPerson('p_dup_a', 'Rick Singh');
  insertPerson('p_dup_b', 'Rick Singh');
  insertFreeText(SELF_ID, 'Rick Holmes', 'uncle');      // → linked
  insertFreeText(SELF_ID, 'Rick Singh', 'cousin');      // → ambiguous
  insertFreeText(SELF_ID, 'Ellie Holmes', 'daughter');  // → no match
  insertFreeText(SELF_ID, 'Ellie', 'daughter');         // → first name only

  const before = counts();
  assert.strictEqual(before.free_text_rows, 4);
  assert.strictEqual(before.rows_to_link, 1);
  assert.strictEqual(before.ambiguous, 1);
  assert.strictEqual(before.no_match, 1);
  assert.strictEqual(before.first_name_only, 1);

  assert.deepStrictEqual(lines(LINK_DETAIL_SQL), [
    `Ryan Holmes|Rick Holmes|uncle → Aunt/Uncle (their card: Niece/Nephew)|${RICK_ID}`,
  ]);
});

test('the report reads the same before and after a DRY RUN — it writes nothing', async () => {
  await rickCase();
  const before = all('SELECT * FROM relationships ORDER BY id');
  counts();
  lines(LINK_DETAIL_SQL);
  lines(AMBIGUOUS_DETAIL_SQL);

  assert.deepStrictEqual(all('SELECT * FROM relationships ORDER BY id'), before);
});
