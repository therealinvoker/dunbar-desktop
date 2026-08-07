'use strict';

// Unit tests for lib/diagnostics/redact.js.
//
// Two things are being protected here. First, PRIVACY: a Dunbar DB is someone's whole social graph, so
// a diagnostics log that leaked a name, email or phone number would be worse than the CPU bug it was
// written to catch — `sqlShape` must strip every literal it is shown. Second, the LOG-LINE PARSERS,
// which are how the desktop absorbs signals from code this change deliberately does not edit (the
// Contacts self-update poll, and the app bundle's own runaway version-bump warning).

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  safeKey,
  sqlShape,
  createSqlShaper,
  sqlOp,
  parseSelfUpdateLine,
  parseStoreBumpMessage,
  redactStack,
} = require('../lib/diagnostics/redact');

// ── PII scrubbing ────────────────────────────────────────────────────────────────────────────────

test('sqlShape strips inlined string literals — no name, email or phone can survive', () => {
  const shaped = sqlShape("SELECT * FROM people WHERE email = 'ada@example.com' AND name = 'Ada Lovelace'");
  assert.equal(shaped, "SELECT * FROM people WHERE email = '?' AND name = '?'");
  assert.ok(!shaped.includes('ada@example.com'));
  assert.ok(!shaped.includes('Ada'));
});

test('sqlShape strips numeric literals (phone numbers, ids, timestamps)', () => {
  assert.equal(sqlShape('SELECT * FROM touchpoints WHERE person_id = 4155551234'), 'SELECT * FROM touchpoints WHERE person_id = ?');
  assert.equal(sqlShape('SELECT * FROM people LIMIT 50 OFFSET 100'), 'SELECT * FROM people LIMIT ? OFFSET ?');
});

test('sqlShape keeps identifiers that merely contain digits', () => {
  assert.equal(sqlShape('SELECT addr2 FROM people'), 'SELECT addr2 FROM people');
});

test('sqlShape collapses whitespace so the same query buckets together', () => {
  const a = sqlShape('SELECT   *\n  FROM   people\n WHERE id = ?');
  const b = sqlShape('SELECT * FROM people WHERE id = ?');
  assert.equal(a, b);
});

test('sqlShape truncates a pathological statement', () => {
  const shaped = sqlShape(`SELECT ${'col, '.repeat(200)}x FROM people`, 60);
  assert.equal(shaped.length, 61); // 60 chars + the ellipsis
  assert.ok(shaped.endsWith('…'));
});

test('sqlShape is defensive about non-strings', () => {
  assert.equal(sqlShape(undefined), '(non-string sql)');
  assert.equal(sqlShape({ sql: 'x' }), '(non-string sql)');
});

test('the memoizing shaper returns identical results to the plain one', () => {
  const shape = createSqlShaper();
  for (const sql of ["SELECT * FROM people WHERE name = 'Ada'", 'INSERT INTO people VALUES (1)', 'BEGIN']) {
    assert.equal(shape(sql), sqlShape(sql));
    assert.equal(shape(sql), sqlShape(sql), 'and again on the cached path');
  }
  assert.equal(shape(undefined), '(non-string sql)');
});

test('the shaper cache is bounded so dynamic SQL cannot grow it forever', () => {
  const shape = createSqlShaper({ maxEntries: 4 });
  // Far more distinct statements than the cache holds; every answer must still be correct.
  for (let i = 0; i < 50; i += 1) {
    assert.equal(shape(`SELECT * FROM t${i} WHERE id = ${i}`), `SELECT * FROM t${i} WHERE id = ?`);
  }
});

test('safeKey caps unbounded keys', () => {
  assert.equal(safeKey('sqljs'), 'sqljs');
  assert.equal(safeKey('x'.repeat(500)).length, 201);
  assert.equal(safeKey(null), '');
});

// ── SQL classification ───────────────────────────────────────────────────────────────────────────

test('sqlOp names the verb and table — "INSERT INTO people" is the duplicate-creation signal', () => {
  assert.deepEqual(sqlOp('insert into people (id, name) values (?, ?)'), { verb: 'insert', table: 'people' });
  assert.deepEqual(sqlOp('INSERT INTO "people" VALUES (?)'), { verb: 'insert', table: 'people' });
  assert.deepEqual(sqlOp('UPDATE people SET name = ? WHERE id = ?'), { verb: 'update', table: 'people' });
  assert.deepEqual(sqlOp('update or replace touchpoints set x = ?'), { verb: 'update', table: 'touchpoints' });
  assert.deepEqual(sqlOp('SELECT * FROM circle_members WHERE circle_id = ?'), { verb: 'select', table: 'circle_members' });
  assert.deepEqual(sqlOp('DELETE FROM people WHERE id = ?'), { verb: 'delete', table: 'people' });
  assert.deepEqual(sqlOp('CREATE TABLE IF NOT EXISTS settings (k TEXT)'), { verb: 'create', table: 'settings' });
});

test('sqlOp degrades gracefully on anything it does not recognize', () => {
  assert.deepEqual(sqlOp('BEGIN'), { verb: 'begin', table: '' });
  assert.deepEqual(sqlOp(null), { verb: 'other', table: '' });
});

// ── Self-update poll log parsing ─────────────────────────────────────────────────────────────────

test('parses the contacts pass summary into created/edited/applied counts', () => {
  const parsed = parseSelfUpdateLine('[self-update] contacts: +12 new / ~3 edited (15 applied via bridge)');
  assert.deepEqual(parsed, { kind: 'contacts', created: 12, edited: 3, applied: 15 });
});

test('parses the other self-update pass lines', () => {
  assert.deepEqual(parseSelfUpdateLine('[self-update] imessage: +7 interaction(s) (cursor→998877)'), {
    kind: 'interactions',
    source: 'imessage',
    applied: 7,
  });
  assert.deepEqual(parseSelfUpdateLine('[self-update] contacts: +2 photo update(s) via bridge'), {
    kind: 'photos',
    applied: 2,
  });
  assert.deepEqual(parseSelfUpdateLine('[self-update] contacts: seeded 4212 fingerprint(s) (no backfill)'), {
    kind: 'seed',
    seeded: 4212,
  });
  assert.deepEqual(parseSelfUpdateLine('[self-update] contacts: 9 skipped — permanently deleted by the user'), {
    kind: 'suppressed',
    skipped: 9,
  });
});

test('recognizes a failed pass without capturing its error text', () => {
  const parsed = parseSelfUpdateLine('[self-update] whatsapp: pass failed — SQLITE_BUSY');
  assert.deepEqual(parsed, { kind: 'error', source: 'whatsapp' });
});

test('ignores unrelated log lines', () => {
  assert.equal(parseSelfUpdateLine('[sync] instance identity (startup): packaged=false'), null);
  assert.equal(parseSelfUpdateLine(''), null);
  assert.equal(parseSelfUpdateLine(null), null);
});

// ── App-view store runaway-bump parsing ──────────────────────────────────────────────────────────

test('parses the app store runaway version-bump warning and keeps its stack', () => {
  const message =
    '[store] Runaway version bumps: 412 within ~1s — a write → bumpVersion → re-render → write ' +
    'feedback loop is pegging the renderer. Offending call stack:\n' +
    'Error: runaway version bump\n    at fire (store.ts:378)\n    at bumpVersion (store.ts:457)';
  const parsed = parseStoreBumpMessage(message);
  assert.equal(parsed.bumps, 412);
  assert.ok(parsed.stack.includes('at fire (store.ts:378)'));
  assert.ok(parsed.stack.includes('at bumpVersion (store.ts:457)'));
});

test('ignores ordinary app-view console output', () => {
  assert.equal(parseStoreBumpMessage('[appview] rendered Circles in 41ms'), null);
  assert.equal(parseStoreBumpMessage(undefined), null);
});

test('redactStack caps the frame count and trims blanks', () => {
  const stack = ['Error: x', ...Array.from({ length: 40 }, (_, i) => `    at frame${i} (app.js:${i})`), ''].join('\n');
  const out = redactStack(stack, 5);
  assert.equal(out.split('\n').length, 5);
  assert.equal(redactStack('   '), '');
});
