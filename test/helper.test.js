'use strict';

// Main-process smoke test for the dunbar-helper REUSE wiring (node:test, no Electron).
//
// The heavy logic (source queries, timestamp math, merge, CSV bytes, serve contract) is already
// covered by dunbar-helper's own suite — we do NOT duplicate it here. This test only proves that
// dunbar-desktop's integration layer (lib/helper.js) correctly drives those modules end-to-end:
// read fixtures → merge (incl. cross-source imessage+whatsapp) → write CSV → serve it once over the
// exact LAN contract the phone scanner expects.
//
// It reuses dunbar-helper's fixture builder via a relative dev path (sibling checkout).

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');

const helper = require('../lib/helper');
const { ContactResolver } = require('dunbar-app/src/contacts');
const makeFixture = require('../../dunbar-helper/test/makeFixture');
// When better-sqlite3 is built for Electron's ABI (the local `npm start` state), loading its native
// addon under the system node used by `npm test` throws NODE_MODULE_VERSION mismatch. The tests
// below open real SQLite fixtures/sources, so they are gated on the addon actually loading: skipped
// with a clear reason locally, run FULLY in CI (or after `npm run test:native`).
const { skipReason } = require('./helpers/nativeSqlite');

function buildFixtures() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar_desktop_test_'));
  const chatDb = path.join(tmp, 'chat.db');
  const whatsappDb = path.join(tmp, 'ChatStorage.sqlite');
  const calendarDb = path.join(tmp, 'Calendar.sqlitedb');
  const abDb = path.join(tmp, 'ab', 'Sources', 'T', 'AddressBook-v22.abcddb');
  makeFixture.buildChatDb(chatDb);
  makeFixture.buildWhatsAppDb(whatsappDb);
  makeFixture.buildCalendarDb(calendarDb);
  makeFixture.buildAddressbook(abDb);
  return { tmp, chatDb, whatsappDb, calendarDb, abDb };
}

// A mock imapflow-like client for the Email path: yields canned INBOX envelopes so buildEmailCsv can
// be exercised end-to-end WITHOUT a real IMAP server. Passed as creds.clientFactory.
function mockEmailClientFactory() {
  return {
    async connect() {},
    async logout() {},
    async list() {
      return [{ path: 'INBOX' }];
    },
    async getMailboxLock() {
      return { release() {} };
    },
    // eslint-disable-next-line require-yield
    async *fetch() {
      const msgs = [
        {
          date: new Date('2024-01-01T00:00:00Z'),
          from: [{ address: 'alice@icloud.com' }],
          to: [{ address: 'me@example.com' }],
          cc: [],
        },
        {
          date: new Date('2024-02-01T00:00:00Z'),
          from: [{ address: 'zoe@example.com' }],
          to: [{ address: 'me@example.com' }],
          cc: [],
        },
      ];
      for (const m of msgs) yield { envelope: m, internalDate: m.date };
    },
  };
}

test('checkSources reports both Phase-1 sources available against fixtures', { skip: skipReason }, () => {
  const { chatDb, whatsappDb } = buildFixtures();
  const byId = Object.fromEntries(
    helper.checkSources({ chatDb, whatsappDb }).map((s) => [s.id, s]),
  );

  assert.equal(byId.imessage.available, true);
  assert.equal(byId.whatsapp.available, true);
  assert.equal(byId.imessage.needsFullDiskAccess, false);
  // A readable source is never a driver error.
  assert.equal(byId.imessage.driverError, null);
});

test('checkSources reports Calendar available (green Ready) against a readable Calendar fixture', { skip: skipReason }, () => {
  const { chatDb, whatsappDb, calendarDb } = buildFixtures();
  const byId = Object.fromEntries(
    helper.checkSources({ chatDb, whatsappDb, calendarDb }).map((s) => [s.id, s]),
  );

  // Calendar behaves like the other local-DB sources: readable fixture → available, no FDA hint.
  assert.equal(byId.calendar.available, true);
  assert.equal(byId.calendar.exists, true);
  assert.equal(byId.calendar.needsFullDiskAccess, false);
  assert.equal(byId.calendar.driverError, null);
});

test('runSync folds Calendar into the same merge/CSV as the other DB sources', { skip: skipReason }, async () => {
  const { chatDb, whatsappDb, calendarDb, abDb } = buildFixtures();
  const resolver = new ContactResolver([abDb]); // has "Alice Anderson" (alice@icloud.com)

  const result = await helper.runSync({
    enabled: ['imessage', 'calendar'],
    opts: { chatDb, calendarDb, whatsappDb },
    resolver,
    timeoutMs: 10_000,
  });

  try {
    const bySource = Object.fromEntries(result.perSource.map((s) => [s.id, s]));
    assert.equal(bySource.calendar.available, true);
    assert.ok(bySource.calendar.count >= 2); // Alice + Dana (+ Erin via Identity fallback)

    const csv = fs.readFileSync(result.csvPath, 'utf8');
    // Alice's email ties her Calendar co-attendance to her iMessage person → one row, both sources.
    assert.ok(csv.includes('Alice Anderson'));
    assert.ok(csv.includes('"imessage,calendar"'), 'Alice carries both imessage + calendar');
  } finally {
    try {
      result.server.close();
    } catch {
      // already closed
    }
  }
});

test('buildEmailCsv reads IMAP headers via an injected client and tags rows source=email', async () => {
  const { csv, count } = await helper.buildEmailCsv({
    host: 'imap.example.com',
    user: 'me@example.com',
    password: 'app-specific-secret',
    clientFactory: mockEmailClientFactory,
  });

  // Two correspondents (alice, zoe); self is never emitted.
  assert.equal(count, 2);
  assert.match(csv, /^name,phone,email,source,message_count,last_contacted_at,photo\r\n/);
  assert.ok(csv.includes('alice@icloud.com'));
  assert.ok(csv.includes('zoe@example.com'));
  assert.ok(csv.includes('email'), 'rows tagged source=email');
  assert.ok(!csv.includes('me@example.com'), 'the account owner is not a correspondent');
});

test('isNativeModuleError distinguishes a wrong-ABI addon load from data/permission errors', () => {
  const abiErr = new Error(
    "The module 'better_sqlite3.node' was compiled against a different Node.js version using\n" +
      'NODE_MODULE_VERSION 127. This version of Node.js requires NODE_MODULE_VERSION 148.',
  );
  abiErr.code = 'ERR_DLOPEN_FAILED';
  const cantOpen = new Error('unable to open database file');
  const cantOpenCoded = Object.assign(new Error('SQLITE_CANTOPEN'), { code: 'SQLITE_CANTOPEN' });

  const nativeByCode = helper.isNativeModuleError(abiErr);
  const nativeByMessage = helper.isNativeModuleError(new Error('NODE_MODULE_VERSION 127'));
  const fdaLikeError = helper.isNativeModuleError(cantOpen);
  const fdaCodedError = helper.isNativeModuleError(cantOpenCoded);

  assert.equal(nativeByCode, true);
  assert.equal(nativeByMessage, true);
  assert.equal(fdaLikeError, false);
  assert.equal(fdaCodedError, false);
});

test('checkSources does not flag a genuinely absent DB as a driver error', { skip: skipReason }, () => {
  const { chatDb, tmp } = buildFixtures();
  const byId = Object.fromEntries(
    helper
      .checkSources({ chatDb, whatsappDb: path.join(tmp, 'nope.sqlite') })
      .map((s) => [s.id, s]),
  );

  assert.equal(byId.whatsapp.available, false);
  assert.equal(byId.whatsapp.exists, false);
  assert.equal(byId.whatsapp.driverError, null); // absent ≠ broken driver
});

test('parseArchive parses a Meta DYI zip into name-keyed contacts (reused helper parser)', { skip: skipReason }, async () => {
  const { tmp } = buildFixtures();
  const igZip = makeFixture.writeArchiveZip(
    path.join(tmp, 'instagram.zip'),
    makeFixture.buildInstagramArchiveFiles(),
  );

  const { contacts, format } = await helper.parseArchive('instagram', igZip);
  const byName = Object.fromEntries(contacts.map((c) => [c.handle, c]));

  assert.equal(format, 'json'); // JSON fixture → no warning
  assert.equal(byName['Alice Anderson'].source, 'instagram');
  assert.equal(byName['Alice Anderson'].messageCount, 3); // multi-batch merged
  assert.ok('José Muñoz' in byName); // mojibake repaired
  assert.equal(
    await helper.parseArchive('instagram', path.join(tmp, 'nope.zip')).then((r) => r.contacts.length),
    0,
  );
});

test('parseArchive flags a Meta HTML (default) export as format=html but still parses it', { skip: skipReason }, async () => {
  const { tmp } = buildFixtures();
  const igHtmlZip = makeFixture.writeArchiveZip(
    path.join(tmp, 'instagram_html.zip'),
    makeFixture.buildInstagramHtmlArchiveFiles(),
  );

  const { contacts, format } = await helper.parseArchive('instagram', igHtmlZip);
  const byName = Object.fromEntries(contacts.map((c) => [c.handle, c]));

  assert.equal(format, 'html'); // drives the desktop "JSON is more reliable" note
  assert.equal(byName['Alice Anderson'].messageCount, 3); // same result as the JSON archive
  assert.ok('José Muñoz' in byName);
});

test('runSync folds a Meta archive into the SAME merge and CSV as the DB sources', { skip: skipReason }, async () => {
  const { tmp, chatDb, whatsappDb, abDb } = buildFixtures();
  const resolver = new ContactResolver([abDb]); // has "Alice Anderson"
  const igZip = makeFixture.writeArchiveZip(
    path.join(tmp, 'instagram.zip'),
    makeFixture.buildInstagramArchiveFiles(),
  );

  const result = await helper.runSync({
    enabled: ['imessage', 'whatsapp'],
    archives: [{ platform: 'instagram', path: igZip }],
    opts: { chatDb, whatsappDb },
    resolver,
    timeoutMs: 10_000,
  });

  try {
    const bySource = Object.fromEntries(result.perSource.map((s) => [s.id, s]));
    assert.equal(bySource.instagram.fromArchive, true);
    assert.ok(bySource.instagram.count >= 2); // Alice + José (+ any others)

    const csv = fs.readFileSync(result.csvPath, 'utf8');
    // Alice's name ties Instagram to her iMessage+WhatsApp person → one row, three sources.
    assert.ok(csv.includes('"imessage,whatsapp,instagram"'), 'Alice merges across all three');
    // José has no Contact match → stands alone as an instagram-only row.
    assert.match(csv, /José Muñoz,,,instagram,/);
  } finally {
    try {
      result.server.close();
    } catch {
      // already closed
    }
  }
});

test('parseArchive parses a Facebook DYI zip via the meta-archive parser (the Facebook row path)', { skip: skipReason }, async () => {
  const { tmp } = buildFixtures();
  const fbZip = makeFixture.writeArchiveZip(
    path.join(tmp, 'facebook.zip'),
    makeFixture.buildFacebookArchiveFiles(),
  );

  // The desktop Facebook row → pickArchive('facebook') → IPC → helper.parseArchive('facebook', …),
  // which must reach parseMetaArchive and tag rows source=facebook (same pipeline as Instagram).
  const { contacts } = await helper.parseArchive('facebook', fbZip);
  const byName = Object.fromEntries(contacts.map((c) => [c.handle, c]));

  assert.ok('Dana Doe' in byName); // Messenger DM dyad
  assert.equal(byName['Dana Doe'].source, 'facebook');
  assert.ok('Renée Léon' in byName); // friends.json, mojibake repaired
});

test('buildContactsCsv emits the local AddressBook as a name/phone/email/photo CSV', { skip: skipReason }, () => {
  const { abDb } = buildFixtures();

  const { csv, count } = helper.buildContactsCsv({ dbPaths: [abDb] });

  // Fixture AddressBook has Alice Anderson (phone + email + embedded photo + postal address) and
  // Bob Brown (phone only, no postal address).
  assert.equal(count, 2);
  // Lean header + the stable-source-identity column (contact_id) + the composed postal address
  // (mailing_address) the app importer backfills onto a person (fill-empty / no-clobber).
  assert.match(csv, /^name,phone,email,source,photo,contact_id,mailing_address\r\n/);
  // Alice: normalized phone + lowercased email + a data: photo URI (quoted for its commas) + her
  // stable Contacts id (ZUNIQUEID) + her composed postal address (quoted for its commas).
  assert.match(
    csv,
    /Alice Anderson,5551112222,alice@icloud\.com,contacts,"data:image\/jpeg;base64,[^\r\n]*",ALICE-UUID-1:ABPerson,"100 Main St, Vancouver, BC V6B 1A1, Canada"\r\n/,
  );
  // Bob: phone only, no email/photo, no stable id (NULL ZUNIQUEID → empty contact_id → fallback),
  // and no postal address → trailing mailing_address is empty.
  assert.match(csv, /Bob Brown,\+15553334444,,contacts,,,\r\n/);
});

test('buildContactsCsv returns a header-only CSV (count 0) when no AddressBook is readable', () => {
  // An empty dbPaths list disables discovery entirely — mimics the no-Full-Disk-Access case.
  const { csv, count } = helper.buildContactsCsv({ dbPaths: [] });

  assert.equal(count, 0);
  assert.equal(csv, 'name,phone,email,source,photo,contact_id,mailing_address\r\n');
});

test('checkSources reports Contacts available (green Ready) against a readable AddressBook fixture', { skip: skipReason }, () => {
  const { chatDb, whatsappDb, abDb } = buildFixtures();
  const byId = Object.fromEntries(
    helper
      .checkSources({ chatDb, whatsappDb, addressbookDbPaths: [abDb] })
      .map((s) => [s.id, s]),
  );

  // A readable AddressBook → available true, so the UI renders the same green 'Ready' pill as the DB
  // sources — no Full Disk Access hint, no driver error.
  assert.equal(byId.contacts.available, true);
  assert.equal(byId.contacts.exists, true);
  assert.equal(byId.contacts.needsFullDiskAccess, false);
  assert.equal(byId.contacts.driverError, null);
});

test('checkSources reports Contacts unavailable (no FDA hint) when no AddressBook path exists', { skip: skipReason }, () => {
  const { chatDb, whatsappDb } = buildFixtures();
  const byId = Object.fromEntries(
    helper
      .checkSources({ chatDb, whatsappDb, addressbookDbPaths: [] })
      .map((s) => [s.id, s]),
  );

  // No AddressBook on disk → not available and not an FDA gate (the file simply isn't there).
  assert.equal(byId.contacts.available, false);
  assert.equal(byId.contacts.exists, false);
  assert.equal(byId.contacts.needsFullDiskAccess, false);
  assert.equal(byId.contacts.driverError, null);
});

test('checkContactsSource flags an existing-but-unreadable AddressBook as needing Full Disk Access', { skip: skipReason }, () => {
  const { tmp } = buildFixtures();
  // A path that exists on disk but is NOT a valid/readable SQLite DB stands in for the FDA gate
  // (a present .abcddb that better-sqlite3 can't open). It must read as needsFullDiskAccess, not a
  // driver error — the exact signal the Contacts row uses to show the grant-FDA hint.
  const bogus = path.join(tmp, 'AddressBook-v22.abcddb');
  fs.writeFileSync(bogus, 'not a database');

  const info = helper.checkContactsSource({ addressbookDbPaths: [bogus] });

  assert.equal(info.available, false);
  assert.equal(info.exists, true);
  assert.equal(info.needsFullDiskAccess, true);
  assert.equal(info.driverError, null);
});

test('checkCallHistorySource reports Phone calls unavailable (no FDA hint) when the DB is absent', () => {
  // No Call History store on disk → not an FDA problem, just nothing to read. Uses a bare temp dir (no
  // better-sqlite3 fixture) so it doesn't depend on the native driver ABI.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar-callcheck-'));
  const info = helper.checkCallHistorySource({ callHistoryDb: path.join(tmp, 'nope.storedata') });

  assert.equal(info.id, 'callhistory');
  assert.equal(info.label, 'Phone calls');
  assert.equal(info.available, false);
  assert.equal(info.exists, false);
  assert.equal(info.needsFullDiskAccess, false);
  assert.equal(info.driverError, null);
});

test('lockedSources reports every local source as needing FDA WITHOUT touching any app data', () => {
  // The pre-grant snapshot main.js returns until Full Disk Access is granted. It must NOT read a
  // single source DB (that would fire the macOS "App Data" prompt), so it takes no paths/opts and
  // simply marks each local source locked. This is the mechanism that collapses the flow to one grant.
  const rows = helper.lockedSources();
  const byId = Object.fromEntries(rows.map((s) => [s.id, s]));

  // Same source set the granted-path checkSources() returns (DB sources + Contacts + Phone calls).
  assert.deepEqual(
    rows.map((s) => s.id).sort(),
    ['calendar', 'callhistory', 'contacts', 'imessage', 'whatsapp'],
  );
  for (const s of rows) {
    assert.equal(s.available, false);
    assert.equal(s.needsFullDiskAccess, true);
    assert.equal(s.driverError, null);
    // No filesystem path leaks before the user opts in.
    assert.equal(s.dbPath, null);
  }
  // Human labels are preserved so the locked rows read the same as the probed ones.
  assert.equal(byId.imessage.label, 'iMessage / SMS');
  assert.equal(byId.contacts.label, 'Contacts');
  assert.equal(byId.callhistory.label, 'Phone calls');
});

test('checkSources flags a missing WhatsApp DB as unavailable, not FDA', { skip: skipReason }, () => {
  const { chatDb, tmp } = buildFixtures();
  const byId = Object.fromEntries(
    helper.checkSources({ chatDb, whatsappDb: path.join(tmp, 'nope.sqlite') }).map((s) => [s.id, s]),
  );

  assert.equal(byId.whatsapp.available, false);
  assert.equal(byId.whatsapp.exists, false);
  assert.equal(byId.whatsapp.needsFullDiskAccess, false);
});

test('runSync merges iMessage + WhatsApp and serves the CSV over the phone contract', { skip: skipReason }, async () => {
  const { chatDb, whatsappDb, abDb } = buildFixtures();
  const resolver = new ContactResolver([abDb]);
  assert.ok(resolver.available);

  const result = await helper.runSync({
    enabled: ['imessage', 'whatsapp'],
    opts: { chatDb, whatsappDb },
    resolver,
    // Short idle timeout so a hung test can't keep a server alive.
    timeoutMs: 10_000,
  });

  try {
    // Per-source counts come straight from each helper source.
    const bySource = Object.fromEntries(result.perSource.map((s) => [s.id, s]));
    assert.equal(bySource.imessage.count, 4); // Alice(phone), Alice(email), Bob, Carol
    assert.equal(bySource.whatsapp.count, 2); // Alice, Dana

    // Alice's iMessage phone+email AND her WhatsApp fold into ONE person.
    assert.equal(result.people, 4); // Alice, Bob, Carol, Dana
    assert.equal(result.rows, 4);

    const csv = fs.readFileSync(result.csvPath, 'utf8');
    assert.match(csv, /^name,phone,email,source,message_count,last_contacted_at,photo\r\n/);
    // Cross-source merge: the source column (quoted because it has a comma) proves both sources.
    assert.ok(csv.includes('Alice Anderson'));
    assert.ok(csv.includes('"imessage,whatsapp"'), 'Alice carries both sources');

    // The LAN handoff must honor the EXACT contract the phone scanner uses.
    assert.ok(Number.isInteger(result.port) && result.port > 0);
    assert.ok(result.token && result.token.length >= 16);
    if (result.deepLink) {
      assert.match(result.deepLink, /^dunbar:\/\/import\?host=.+&port=\d+&token=.+$/);
    }

    const base = `http://127.0.0.1:${result.port}/messages.csv`;

    // Wrong token → 403 (does not consume the single-use grant).
    const forbidden = await fetch(`${base}?token=wrong`);
    assert.equal(forbidden.status, 403);

    // Wrong path → 404.
    const notFound = await fetch(`http://127.0.0.1:${result.port}/nope?token=${result.token}`);
    assert.equal(notFound.status, 404);

    // Correct token → 200 text/csv with the exact bytes; this consumes the single-use server.
    const ok = await fetch(`${base}?token=${encodeURIComponent(result.token)}`);
    assert.equal(ok.status, 200);
    assert.match(ok.headers.get('content-type') || '', /text\/csv/);
    const served = await ok.text();
    assert.equal(served, csv);

    // Single-use: the server tears itself down after that first authorized GET.
    const reason = await result.done;
    assert.equal(reason, 'fetched');
  } finally {
    try {
      result.server.close();
    } catch {
      // already closed by single-use teardown
    }
  }
});
