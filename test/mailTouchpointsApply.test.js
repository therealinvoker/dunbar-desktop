'use strict';

// Tests the WRITE side of email-derived touchpoints against a real sql.js appdb:
//   - listPeopleEmailAnchors surfaces per-person email identities + the current anchor,
//   - upsertImportedTouchpoint writes the neutral deterministic anchor, advances last_contact_at only
//     when NEWER (never regresses), and is idempotent/re-runnable.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const appdb = require('../lib/appdb');
const { importedTouchpointId } = require('../lib/importedTouchpointId');

async function freshDb() {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar-mailtp-apply-')), 'dunbar.db');
  await appdb.initAppDb(file);
  return file;
}

function seedPerson({ id, name, email, lastContactAt }) {
  appdb.handle({
    op: 'exec',
    sql:
      'INSERT INTO people (id, name, initials, circle, cadence, email, last_contact_at, created_at) '
      + 'VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    params: [id, name, name.slice(0, 1), 'friends', 'monthly', email, lastContactAt, Date.now()],
  });
}

function tpRow(personId) {
  const rows = appdb.handle({
    op: 'all',
    sql: 'SELECT id, kind, source, occurred_at FROM touchpoints WHERE person_id = ?',
    params: [personId],
  }).rows;
  return rows;
}

function personAnchor(personId) {
  return appdb.handle({
    op: 'all',
    sql: 'SELECT last_contact_at FROM people WHERE id = ?',
    params: [personId],
  }).rows[0].last_contact_at;
}

test('listPeopleEmailAnchors surfaces primary + contact_points emails, normalized', async () => {
  await freshDb();
  seedPerson({ id: 'P1', name: 'Bob', email: 'Bob@Example.com', lastContactAt: 1000 });
  appdb.handle({
    op: 'exec',
    sql: 'INSERT INTO contact_points (id, person_id, kind, value, normalized_key, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    params: ['cp1', 'P1', 'email', 'Bob.Work@Example.com', 'bob.work@example.com', Date.now()],
  });
  const anchors = appdb.listPeopleEmailAnchors();
  const p1 = anchors.find((a) => a.personId === 'P1');
  assert.ok(p1);
  assert.deepStrictEqual([...p1.emails].sort(), ['bob.work@example.com', 'bob@example.com']);
  assert.strictEqual(p1.lastContactAtMs, 1000);
});

test('upsertImportedTouchpoint: writes the neutral anchor + advances last_contact_at when newer', async () => {
  await freshDb();
  seedPerson({ id: 'P1', name: 'Bob', email: 'bob@example.com', lastContactAt: 1000 });

  const r = appdb.upsertImportedTouchpoint({ personId: 'P1', occurredAt: 5000 });
  assert.strictEqual(r.written, true);
  assert.strictEqual(r.anchored, true);

  const rows = tpRow('P1');
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].id, importedTouchpointId('P1'));
  assert.strictEqual(rows[0].kind, 'Imported');
  assert.strictEqual(rows[0].source, 'import'); // neutral: excluded from engagement stats
  assert.strictEqual(rows[0].occurred_at, 5000);
  assert.strictEqual(personAnchor('P1'), 5000);
});

test('upsertImportedTouchpoint: idempotent + monotonic (advances on newer, never regresses)', async () => {
  await freshDb();
  seedPerson({ id: 'P1', name: 'Bob', email: 'bob@example.com', lastContactAt: 1000 });

  appdb.upsertImportedTouchpoint({ personId: 'P1', occurredAt: 5000 });
  // Re-run with a NEWER date → same single row, advanced; anchor advances.
  const second = appdb.upsertImportedTouchpoint({ personId: 'P1', occurredAt: 8000 });
  assert.strictEqual(second.anchored, true);
  assert.strictEqual(tpRow('P1').length, 1, 'still exactly one imported row (no duplicate)');
  assert.strictEqual(tpRow('P1')[0].occurred_at, 8000);
  assert.strictEqual(personAnchor('P1'), 8000);

  // Re-run with an OLDER date → anchor must NOT regress.
  const third = appdb.upsertImportedTouchpoint({ personId: 'P1', occurredAt: 3000 });
  assert.strictEqual(third.anchored, false);
  assert.strictEqual(personAnchor('P1'), 8000, 'anchor never regresses to an older date');
});
