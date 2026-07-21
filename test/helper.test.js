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

function buildFixtures() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar_desktop_test_'));
  const chatDb = path.join(tmp, 'chat.db');
  const whatsappDb = path.join(tmp, 'ChatStorage.sqlite');
  const abDb = path.join(tmp, 'ab', 'Sources', 'T', 'AddressBook-v22.abcddb');
  makeFixture.buildChatDb(chatDb);
  makeFixture.buildWhatsAppDb(whatsappDb);
  makeFixture.buildAddressbook(abDb);
  return { tmp, chatDb, whatsappDb, abDb };
}

test('checkSources reports both Phase-1 sources available against fixtures', () => {
  const { chatDb, whatsappDb } = buildFixtures();
  const byId = Object.fromEntries(
    helper.checkSources({ chatDb, whatsappDb }).map((s) => [s.id, s]),
  );

  assert.equal(byId.imessage.available, true);
  assert.equal(byId.whatsapp.available, true);
  assert.equal(byId.imessage.needsFullDiskAccess, false);
});

test('checkSources flags a missing WhatsApp DB as unavailable, not FDA', () => {
  const { chatDb, tmp } = buildFixtures();
  const byId = Object.fromEntries(
    helper.checkSources({ chatDb, whatsappDb: path.join(tmp, 'nope.sqlite') }).map((s) => [s.id, s]),
  );

  assert.equal(byId.whatsapp.available, false);
  assert.equal(byId.whatsapp.exists, false);
  assert.equal(byId.whatsapp.needsFullDiskAccess, false);
});

test('runSync merges iMessage + WhatsApp and serves the CSV over the phone contract', async () => {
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
    assert.match(csv, /^name,phone,email,source,message_count,last_contacted_at\r\n/);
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
