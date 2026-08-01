'use strict';

// Unit tests for the macOS Call History reader (lib/callHistory):
//   * the SQL builders (incremental Z_PK cursor + oldest-first + cap + null-address filter; the
//     high-water max query; the lookback backfill with a most-recent-first order),
//   * row normalization: Core-Data ZDATE (seconds-since-2001) → Unix ms, direction/duration/answered,
//     the ZUNIQUE_ID → rowid id fallback, and NULL address / bad date → dropped,
//   * calls → deterministic 'Called' touchpoints: maps to friends by normalized phone, an UNMATCHED
//     number creates NO touchpoint (and never a person), and the id is stable + dedupes,
//   * importCalls applies via a fake appdb, is idempotent on re-run, and last-connected ends up anchored
//     to the MOST-RECENT call.
// The end-to-end read over a synthetic Call History DB uses better-sqlite3 and skips gracefully if the
// driver can't load under this ABI (same posture as selfUpdatePoll.test.js / whatsappCandidates.test.js).

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  buildIncrementalQuery,
  buildMaxQuery,
  buildBackfillQuery,
  normalizeCallRow,
  macSecondsToMs,
  callTouchpoints,
  importCalls,
  scanCalls,
  probeAvailability,
  CALLHISTORY_ID_NAMESPACE,
  CALLHISTORY_SOURCE,
} = require('../lib/callHistory');
const { touchpointIdFor } = require('../lib/touchpointId');
const { buildHandleIndex, resolvePersonId } = require('../lib/selfUpdatePoll');

// ── SQL builders ──────────────────────────────────────────────────────────────────────────────────

test('buildIncrementalQuery: filters by Z_PK cursor, skips null addresses, ordered oldest-first + capped', () => {
  const sql = buildIncrementalQuery(42, 500);

  assert.match(sql, /Z_PK > 42/);
  assert.match(sql, /ZADDRESS IS NOT NULL AND ZADDRESS != ''/);
  assert.match(sql, /ORDER BY Z_PK ASC/); // oldest-new first so the cursor advances monotonically
  assert.match(sql, /LIMIT 500/);
  assert.match(sql, /FROM ZCALLRECORD/);
  assert.match(sql, /ZUNIQUE_ID\s+AS unique_id/);
});

test('buildMaxQuery: high-water Z_PK for the first-run cursor seed', () => {
  assert.match(buildMaxQuery(), /SELECT MAX\(Z_PK\) AS max_rowid FROM ZCALLRECORD/);
});

test('buildBackfillQuery: bounds by a lookback cutoff, most-recent first, capped', () => {
  const bounded = buildBackfillQuery(700000000, 5000);
  assert.match(bounded, />= 700000000/);
  assert.match(bounded, /ORDER BY ZDATE DESC/);
  assert.match(bounded, /LIMIT 5000/);

  const unbounded = buildBackfillQuery(null, 10);
  assert.doesNotMatch(unbounded, />=/, 'no cutoff clause when cutoff is null');
});

// ── row normalization ───────────────────────────────────────────────────────────────────────────

test('normalizeCallRow: converts Core-Data ZDATE (seconds-since-2001) to Unix ms and maps fields', () => {
  const call = normalizeCallRow({
    rowid: 9,
    unique_id: 'uuid-9',
    address: '+1 (604) 555-1234',
    mac_seconds: 631_152_000, // 2001-epoch seconds → 2021-01-01 UTC
    originated: 1,
    answered: 1,
    duration: 221.7,
  });

  assert.strictEqual(call.at, Date.UTC(2021, 0, 1), 'ZDATE + 978307200 → Unix ms');
  assert.strictEqual(call.number, '+1 (604) 555-1234');
  assert.strictEqual(call.direction, 'outgoing');
  assert.strictEqual(call.answered, true);
  assert.strictEqual(call.duration, 221.7);
  assert.strictEqual(call.id, 'uuid-9');
  assert.strictEqual(call.rowid, 9);
});

test('normalizeCallRow: incoming/missed call — direction incoming, 0 duration, not answered', () => {
  const call = normalizeCallRow({
    rowid: 10,
    unique_id: 'uuid-10',
    address: '5551234567',
    mac_seconds: 700_000_000,
    originated: 0,
    answered: 0,
    duration: 0,
  });

  assert.strictEqual(call.direction, 'incoming');
  assert.strictEqual(call.answered, false);
  assert.strictEqual(call.duration, 0);
});

test('normalizeCallRow: falls back to the rowid when ZUNIQUE_ID is missing', () => {
  const call = normalizeCallRow({
    rowid: 77,
    unique_id: '',
    address: '5551234567',
    mac_seconds: 631_152_000,
    originated: 1,
    answered: 1,
    duration: 5,
  });

  assert.strictEqual(call.id, '77');
});

test('normalizeCallRow: drops a row with no usable number or an unusable date', () => {
  assert.strictEqual(normalizeCallRow({ rowid: 1, address: null, mac_seconds: 631_152_000 }), null);
  assert.strictEqual(normalizeCallRow({ rowid: 1, address: '', mac_seconds: 631_152_000 }), null);
  assert.strictEqual(normalizeCallRow({ rowid: 1, address: '555', mac_seconds: 0 }), null);
  assert.strictEqual(normalizeCallRow(null), null);
});

test('macSecondsToMs: converts Mac seconds-since-2001 to epoch ms; rejects junk', () => {
  assert.strictEqual(macSecondsToMs(631_152_000), Date.UTC(2021, 0, 1));
  assert.strictEqual(macSecondsToMs(0), null);
  assert.strictEqual(macSecondsToMs(null), null);
});

// ── calls → deterministic touchpoints ─────────────────────────────────────────────────────────────

test('callTouchpoints: maps a friend call to a Called/phone touchpoint with a deterministic id', () => {
  const index = buildHandleIndex([{ personId: 'p1', values: ['+16045551234'] }]);
  const calls = [
    { number: '(604) 555-1234', at: Date.UTC(2021, 0, 1), direction: 'incoming', duration: 30, answered: true, id: 'uuid-1' },
  ];

  const { touchpoints, matchedHandles } = callTouchpoints({
    calls,
    resolvePersonId: (h) => resolvePersonId(h, index),
  });

  assert.strictEqual(touchpoints.length, 1);
  assert.strictEqual(matchedHandles, 1);
  const [tp] = touchpoints;
  assert.strictEqual(tp.personId, 'p1');
  assert.strictEqual(tp.kind, 'Called');
  assert.strictEqual(tp.channel, 'phone');
  assert.strictEqual(tp.source, CALLHISTORY_SOURCE);
  assert.strictEqual(tp.occurredAt, Date.UTC(2021, 0, 1));
  assert.strictEqual(tp.id, touchpointIdFor(CALLHISTORY_ID_NAMESPACE, 'uuid-1'));
});

test('callTouchpoints: an UNMATCHED number yields NO touchpoint (calls never create a person)', () => {
  const index = buildHandleIndex([{ personId: 'p1', values: ['+16045551234'] }]);
  const calls = [
    { number: '+15550000000', at: Date.UTC(2021, 0, 1), direction: 'outgoing', duration: 10, answered: true, id: 'uuid-x' },
  ];

  const { touchpoints, matchedHandles } = callTouchpoints({
    calls,
    resolvePersonId: (h) => resolvePersonId(h, index),
  });

  assert.strictEqual(touchpoints.length, 0, 'a stranger call enriches no one and creates no person');
  assert.strictEqual(matchedHandles, 0);
});

test('callTouchpoints: the same real call always hashes to the same touchpoint id (dedupe key)', () => {
  const index = buildHandleIndex([{ personId: 'p1', values: ['+16045551234'] }]);
  const call = { number: '+16045551234', at: 1, direction: 'incoming', duration: 0, answered: false, id: 'uuid-dupe' };

  const first = callTouchpoints({ calls: [call], resolvePersonId: (h) => resolvePersonId(h, index) });
  const second = callTouchpoints({ calls: [call], resolvePersonId: (h) => resolvePersonId(h, index) });

  assert.strictEqual(first.touchpoints[0].id, second.touchpoints[0].id);
});

// ── importCalls: apply + idempotence + most-recent anchoring ───────────────────────────────────────

/** A fake appdb that dedupes touchpoints by id and anchors last_contact_at to the MAX occurredAt. */
function makeFakeAppdb() {
  const touchpoints = new Map();
  const anchors = new Map(); // personId → last_contact_at
  return {
    recordDerivedTouchpoint: (tp) => {
      if (touchpoints.has(tp.id)) return { inserted: false, anchored: false };
      touchpoints.set(tp.id, tp);
      const prev = anchors.get(tp.personId) || 0;
      let anchored = false;
      if (tp.occurredAt > prev) {
        anchors.set(tp.personId, tp.occurredAt);
        anchored = true;
      }
      return { inserted: true, anchored };
    },
    _anchors: anchors,
    _touchpoints: touchpoints,
  };
}

const runExclusive = (fn) => Promise.resolve().then(() => fn());

test('importCalls: applies friend touchpoints, anchors last-connected to the MOST-RECENT call', async () => {
  const appdb = makeFakeAppdb();
  const index = buildHandleIndex([{ personId: 'p1', values: ['+16045551234'] }]);
  const early = Date.UTC(2021, 0, 1);
  const late = Date.UTC(2022, 5, 15);
  // Reader returns most-recent-first (ORDER BY ZDATE DESC), so the newest call comes first.
  const calls = [
    { number: '+16045551234', at: late, direction: 'outgoing', duration: 60, answered: true, id: 'uuid-late' },
    { number: '+16045551234', at: early, direction: 'incoming', duration: 0, answered: false, id: 'uuid-early' },
    { number: '+15550000000', at: late, direction: 'incoming', duration: 5, answered: true, id: 'uuid-stranger' },
  ];

  const summary = await importCalls({ appdb, runExclusive, resolvePersonId: (h) => resolvePersonId(h, index), calls });

  assert.strictEqual(summary.calls, 3);
  assert.strictEqual(summary.matchedHandles, 1, 'one distinct friend number matched');
  assert.strictEqual(summary.interactionsAdded, 2, 'both friend calls became touchpoints; the stranger did not');
  assert.strictEqual(appdb._anchors.get('p1'), late, 'last-connected is the most-recent call');
});

test('importCalls: a re-run of the same calls inserts nothing (idempotent)', async () => {
  const appdb = makeFakeAppdb();
  const index = buildHandleIndex([{ personId: 'p1', values: ['+16045551234'] }]);
  const calls = [
    { number: '+16045551234', at: Date.UTC(2022, 0, 1), direction: 'outgoing', duration: 12, answered: true, id: 'uuid-1' },
  ];

  const first = await importCalls({ appdb, runExclusive, resolvePersonId: (h) => resolvePersonId(h, index), calls });
  const second = await importCalls({ appdb, runExclusive, resolvePersonId: (h) => resolvePersonId(h, index), calls });

  assert.strictEqual(first.interactionsAdded, 1);
  assert.strictEqual(second.interactionsAdded, 0, 'the deterministic id makes the re-import a no-op');
});

// ── end-to-end read over a synthetic Call History DB (skips if better-sqlite3 can't load) ──────────

function isNativeAbiError(err) {
  const msg = err && err.message ? err.message : String(err || '');
  const code = err && err.code ? String(err.code) : '';
  return code === 'ERR_DLOPEN_FAILED' || /NODE_MODULE_VERSION/i.test(msg) || /dlopen/i.test(msg);
}

/** Build a synthetic CallHistory.storedata with a ZCALLRECORD table; skip on a wrong-ABI driver. */
function buildSyntheticCallDb(t) {
  const dbPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar-calls-')), 'CallHistory.storedata');
  try {
    // eslint-disable-next-line global-require
    const Database = require('better-sqlite3');
    const db = new Database(dbPath); // native dlopen happens here, not at require()
    db.exec(`
      CREATE TABLE ZCALLRECORD (
        Z_PK INTEGER PRIMARY KEY, ZUNIQUE_ID VARCHAR, ZADDRESS VARCHAR, ZDATE TIMESTAMP,
        ZORIGINATED INTEGER, ZANSWERED INTEGER, ZDURATION FLOAT
      );
      INSERT INTO ZCALLRECORD (Z_PK, ZUNIQUE_ID, ZADDRESS, ZDATE, ZORIGINATED, ZANSWERED, ZDURATION) VALUES
        (1, 'uuid-1', '+16045551234', 631152000, 1, 1, 60.0),
        (2, 'uuid-2', '5551234567', 631152100, 0, 0, 0.0),
        (3, 'uuid-3', NULL, 631152200, 0, 0, 0.0);
    `);
    db.close();
    return dbPath;
  } catch (err) {
    if (isNativeAbiError(err)) {
      t.skip('better-sqlite3 not loadable under this ABI (same as the known helper.test.js failures)');
      return null;
    }
    throw err;
  }
}

test('scanCalls: reads normalized rows and drops the NULL-address call (synthetic fixture)', (t) => {
  const dbPath = buildSyntheticCallDb(t);
  if (!dbPath) return;

  const calls = scanCalls({ callHistoryDb: dbPath });

  assert.strictEqual(calls.length, 2, 'the NULL-address row is filtered out');
  const ids = calls.map((c) => c.id).sort();
  assert.deepStrictEqual(ids, ['uuid-1', 'uuid-2']);
  const byId = Object.fromEntries(calls.map((c) => [c.id, c]));
  assert.strictEqual(byId['uuid-1'].direction, 'outgoing');
  assert.strictEqual(byId['uuid-1'].at, Date.UTC(2021, 0, 1));
  assert.strictEqual(byId['uuid-2'].direction, 'incoming');
});

test('probeAvailability: available for a readable synthetic DB; exists:false when the file is missing', (t) => {
  const dbPath = buildSyntheticCallDb(t);
  if (!dbPath) return;

  const ok = probeAvailability({ callHistoryDb: dbPath });
  assert.strictEqual(ok.available, true);
  assert.strictEqual(ok.exists, true);

  const missing = probeAvailability({ callHistoryDb: path.join(path.dirname(dbPath), 'nope.storedata') });
  assert.strictEqual(missing.exists, false);
  assert.strictEqual(missing.available, false);
});
