'use strict';

// Unit tests for the WhatsApp candidate producer. Covers the pure mapping (jidToPhone,
// rowToCandidate), the missing-DB soft-fail, and an end-to-end scan over a SYNTHETIC
// ChatStorage.sqlite fixture (never the real WhatsApp DB). The synthetic-DB test builds the
// fixture with better-sqlite3 and skips gracefully if the driver can't load under the current
// ABI (the same reason the pre-existing helper.test.js rows fail under plain node vs Electron).

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  jidToPhone,
  rowToCandidate,
  buildScanQuery,
  scanCandidates,
} = require('../lib/whatsappCandidates');

test('jidToPhone: extracts E.164 digits from a 1:1 JID, empty otherwise', () => {
  assert.strictEqual(jidToPhone('15551234567@s.whatsapp.net'), '15551234567');
  assert.strictEqual(jidToPhone('12345-67890@g.us'), '1234567890');
  assert.strictEqual(jidToPhone(''), '');
  assert.strictEqual(jidToPhone(null), '');
});

test('rowToCandidate: plaintext ZTEXT + keyword → source-tagged whatsapp candidate', () => {
  const row = {
    id: 101,
    text: '  my daughter Mia was born today  ',
    is_from_me: 0,
    date_seconds: 631_152_000, // 2021-01-01 (Core Data seconds since 2001)
    jid: '15551234567@s.whatsapp.net',
  };

  const candidate = rowToCandidate(row);

  assert.deepStrictEqual(candidate, {
    id: '101',
    source: 'whatsapp',
    text: 'my daughter Mia was born today',
    handle: '15551234567',
    date: '2021-01-01',
    is_from_me: 0,
  });
});

test('rowToCandidate: no keyword, empty text, or no phone handle → null', () => {
  const base = { id: 1, is_from_me: 0, date_seconds: 631_152_000, jid: '15551234567@s.whatsapp.net' };

  assert.strictEqual(rowToCandidate({ ...base, text: 'see you at 3pm' }), null); // no keyword
  assert.strictEqual(rowToCandidate({ ...base, text: '   ' }), null); // empty
  assert.strictEqual(rowToCandidate({ ...base, text: 'my wife rocks', jid: '@s.whatsapp.net' }), null); // no digits
});

test('rowToCandidate: drops Dunbar\'s own outreach message but keeps a real "my wife" message', () => {
  const base = { is_from_me: 0, date_seconds: 631_152_000, jid: '15551234567@s.whatsapp.net' };
  const outreach = {
    ...base,
    id: 200,
    text:
      "Hi Sam, this is Ryan's assistant Dunbar. Ryan asked me to reach out so I can help them keep "
      + 'in better touch with you. They were hoping to get your birthday and mailing address.',
  };
  const genuine = { ...base, id: 201, text: 'my wife Paola says hi' };

  const droppedOutreach = rowToCandidate(outreach);
  const keptGenuine = rowToCandidate(genuine);

  assert.strictEqual(droppedOutreach, null);
  assert.strictEqual(keptGenuine.text, 'my wife Paola says hi');
});

test('buildScanQuery: 1:1 filter always present; date cutoff only when bounded', () => {
  const bounded = buildScanQuery(500);
  const unbounded = buildScanQuery(null);

  assert.match(bounded, /FROM ZWAMESSAGE m/);
  assert.match(bounded, /JOIN ZWACHATSESSION s/);
  assert.match(bounded, /LIKE '%@s\.whatsapp\.net'/);
  assert.match(bounded, />= 500/);
  assert.doesNotMatch(unbounded, />= /);
});

test('scanCandidates: a missing WhatsApp DB (not installed) returns empty, never throws', () => {
  const missing = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar-wa-')), 'ChatStorage.sqlite');

  let result;
  assert.doesNotThrow(() => {
    result = scanCandidates({ whatsappDb: missing });
  });
  assert.deepStrictEqual(result, []);
});

// True when `err` is a native-addon LOAD failure (better-sqlite3 built for a different ABI, e.g.
// Electron's, loaded under plain node) rather than a data error. This is the exact cause of the
// known pre-existing helper.test.js failures, so we skip (not fail) the synthetic-DB test on it.
function isNativeAbiError(err) {
  const msg = err && err.message ? err.message : String(err || '');
  const code = err && err.code ? String(err.code) : '';
  return code === 'ERR_DLOPEN_FAILED' || /NODE_MODULE_VERSION/i.test(msg) || /dlopen/i.test(msg);
}

test('scanCandidates: reads a synthetic ZWAMESSAGE row into a whatsapp candidate (1:1 only)', (t) => {
  const dbPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar-wa-')), 'ChatStorage.sqlite');
  try {
    // eslint-disable-next-line global-require
    const Database = require('better-sqlite3');
    const db = new Database(dbPath); // native addon dlopen happens here, not at require()
    db.exec(`
      CREATE TABLE ZWACHATSESSION (Z_PK INTEGER PRIMARY KEY, ZCONTACTJID TEXT);
      CREATE TABLE ZWAMESSAGE (
        Z_PK INTEGER PRIMARY KEY, ZTEXT TEXT, ZISFROMME INTEGER,
        ZMESSAGEDATE REAL, ZCHATSESSION INTEGER
      );
      INSERT INTO ZWACHATSESSION (Z_PK, ZCONTACTJID) VALUES
        (1, '15551234567@s.whatsapp.net'),
        (2, '120363000000000000@g.us');
      INSERT INTO ZWAMESSAGE (Z_PK, ZTEXT, ZISFROMME, ZMESSAGEDATE, ZCHATSESSION) VALUES
        (10, 'my wife Sarah loved it', 0, 631152000, 1),
        (11, 'see you at 3pm', 0, 631152000, 1),
        (12, 'group birthday plan', 0, 631152000, 2);
    `);
    db.close();
  } catch (err) {
    if (isNativeAbiError(err)) {
      t.skip('better-sqlite3 not loadable under this ABI (same as the known helper.test.js failures)');
      return;
    }
    throw err;
  }

  const candidates = scanCandidates({ whatsappDb: dbPath });

  assert.strictEqual(candidates.length, 1, 'only the 1:1 keyword message survives');
  assert.deepStrictEqual(candidates[0], {
    id: '10',
    source: 'whatsapp',
    text: 'my wife Sarah loved it',
    handle: '15551234567',
    date: '2021-01-01',
    is_from_me: 0,
  });
});
