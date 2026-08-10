'use strict';

// Unit tests for the desktop self-update poll's CONTACTS source (lib/selfUpdatePoll):
//   * contactFingerprint — stable per contact; ANY synced-field change flips it,
//   * normalizeContactRecord — de-dupes/sorts phones+emails, lowercases emails, derives hasPhoto,
//   * diffContacts — new (unseen key) vs edited (changed fingerprint) detection,
//   * buildContactWrite — unmatched → create, matched-to-a-friend → fill-empty update (dedupe),
//   * contactSuppressionKeys / isContactSuppressed — the desktop mirror of dunbar-app's
//     importSuppressionKeys (phone + email only, never a bare name:),
//   * contactNameKey / partitionBulkNewContacts / contactSourceKey — the dedupe key that survives a
//     non-Latin name, and the per-source-DB bulk guard that adopts a newly-appearing address-book
//     account as a BASELINE instead of mass-creating it,
//   * runContactsPass — first run SEEDS fingerprints and emits nothing (no backfill storm); later
//     passes route new→create / edited→update through a MOCKED bridge and advance fingerprints only
//     for writes that succeeded, flush that progress DURING the pass, dedupe against people created
//     earlier in the SAME pass, and NEVER re-create a person the user permanently deleted.
// Everything is injected (fake appdb + immediate runExclusive + injected readContacts/writeContact) so
// it runs under plain `node --test` with no Electron, native driver, or live app-view.

const test = require('node:test');
const assert = require('node:assert');

const {
  normalizeContactRecord,
  contactFingerprint,
  contactNameKey,
  contactSourceKey,
  partitionBulkNewContacts,
  diffContacts,
  buildContactWrite,
  buildContactNameIndex,
  buildHandleIndex,
  contactSuppressionKeys,
  isContactSuppressed,
  resolveWhatsAppFallbackForRecord,
  createPollRunner,
  CONTACTS_BULK_NEW_LIMIT,
  FINGERPRINT_FLUSH_BATCH,
} = require('../lib/selfUpdatePoll');
const { phoneMatchKey } = require('dunbar-app/src/utils');

// ── fingerprint ─────────────────────────────────────────────────────────────────────────────────

test('contactFingerprint: identical fields → identical fingerprint (order-independent inputs)', () => {
  const a = contactFingerprint({ name: 'Ada Lovelace', phones: ['+15551234567'], emails: ['ada@x.com'], hasPhoto: true });
  const b = contactFingerprint({ name: 'Ada Lovelace', phones: ['+15551234567'], emails: ['ada@x.com'], hasPhoto: true });

  assert.strictEqual(a, b);
  assert.match(a, /^cf_[0-9a-f]{40}$/);
});

test('contactFingerprint: a change to ANY synced field flips the fingerprint', () => {
  const base = { name: 'Ada', phones: ['+15551234567'], emails: ['ada@x.com'], hasPhoto: false };
  const fp = contactFingerprint(base);

  assert.notStrictEqual(fp, contactFingerprint({ ...base, name: 'Ada L.' }), 'name change');
  assert.notStrictEqual(fp, contactFingerprint({ ...base, phones: ['+15559999999'] }), 'phone change');
  assert.notStrictEqual(fp, contactFingerprint({ ...base, emails: ['ada@y.com'] }), 'email change');
  assert.notStrictEqual(fp, contactFingerprint({ ...base, hasPhoto: true }), 'photo added');
});

// ── normalization ─────────────────────────────────────────────────────────────────────────────────

test('normalizeContactRecord: de-dupes + sorts phones, lowercases emails, derives hasPhoto', () => {
  const record = normalizeContactRecord({
    contactKey: '/db#7',
    name: '  Ada  ',
    phones: new Set(['+15559999999', '+15551234567', '+15551234567']),
    emails: new Set(['ADA@X.com', 'ada@x.com']),
    photoBlob: Buffer.from([1, 2, 3]),
  });

  assert.strictEqual(record.key, '/db#7');
  assert.strictEqual(record.name, 'Ada');
  assert.deepStrictEqual(record.phones, ['+15551234567', '+15559999999']);
  assert.deepStrictEqual(record.emails, ['ada@x.com'], 'emails lowercased + de-duped');
  assert.strictEqual(record.hasPhoto, true);
});

test('normalizeContactRecord: no photo blob → hasPhoto false; missing key → null (untrackable)', () => {
  const noPhoto = normalizeContactRecord({ contactKey: 'k', name: 'X', phones: [], emails: [], photoBlob: null });
  const noKey = normalizeContactRecord({ contactKey: '', name: 'X' });

  assert.strictEqual(noPhoto.hasPhoto, false);
  assert.strictEqual(noKey, null);
});

// ── diff ──────────────────────────────────────────────────────────────────────────────────────────

test('diffContacts: unseen key → new; changed fingerprint → edited; unchanged → ignored', () => {
  const current = [
    { key: 'a', fingerprint: 'cf_1' }, // seen, unchanged
    { key: 'b', fingerprint: 'cf_2new' }, // seen, changed
    { key: 'c', fingerprint: 'cf_3' }, // never seen → new
  ];
  const stored = new Map([
    ['a', 'cf_1'],
    ['b', 'cf_2old'],
  ]);

  const { newContacts, editedContacts } = diffContacts({ current, stored });

  assert.deepStrictEqual(newContacts.map((c) => c.key), ['c']);
  assert.deepStrictEqual(editedContacts.map((c) => c.key), ['b']);
});

// ── write mapping ───────────────────────────────────────────────────────────────────────────────

test('buildContactWrite: no matching friend → create with name/phone/email', () => {
  const record = { key: 'k', name: 'Ada', phones: ['+15551234567'], emails: ['ada@x.com'], hasPhoto: false };

  const { op, input } = buildContactWrite(record, buildHandleIndex([]));

  assert.strictEqual(op, 'create');
  assert.deepStrictEqual(input, { name: 'Ada', phone: '+15551234567', email: 'ada@x.com' });
});

test('buildContactWrite: matches an existing friend by normalized phone → fill-empty update (no dupe)', () => {
  const record = { key: 'k', name: 'Ada', phones: ['(555) 123-4567'], emails: [], hasPhoto: false };
  const handleIndex = buildHandleIndex([{ personId: 'p1', values: ['+15551234567'] }]);

  const { op, input } = buildContactWrite(record, handleIndex);

  assert.strictEqual(op, 'update');
  assert.strictEqual(input.id, 'p1');
  assert.strictEqual(input.phone, '(555) 123-4567');
});

// ── emailless/phoneless dedupe by stable name (the dup-churn fix) ──────────────────────────────────

test('buildContactWrite: an emailless+phoneless contact matching an existing person BY NAME → no-op update (never a duplicate create)', () => {
  // A LinkedIn-synced address-book card: only a name, no phone/email. It resolves to nothing on the
  // phone/email handle index, but a person of the same name already exists → dedupe to that person.
  const record = { key: 'db#42', name: 'Vipesh Agarwal', phones: [], emails: [], hasPhoto: false };
  const nameIndex = buildContactNameIndex([{ personId: 'pVipesh', name: 'Vipesh Agarwal' }]);

  const { op, input } = buildContactWrite(record, buildHandleIndex([]), { nameIndex });

  assert.strictEqual(op, 'update', 'must NOT create a duplicate of a person that already exists by name');
  assert.strictEqual(input.id, 'pVipesh');
  assert.ok(!('name' in input), 'a no-op fill-empty update carries no create fields');
});

test('buildContactWrite: WITHOUT a nameIndex, an emailless contact still creates (legacy behaviour preserved)', () => {
  const record = { key: 'db#42', name: 'Vipesh Agarwal', phones: [], emails: [], hasPhoto: false };

  const { op, input } = buildContactWrite(record, buildHandleIndex([]));

  assert.strictEqual(op, 'create');
  assert.deepStrictEqual(input, { name: 'Vipesh Agarwal' });
});

test('buildContactWrite: a NEW emailless name (no existing person) still creates', () => {
  const record = { key: 'db#43', name: 'Brand New Person', phones: [], emails: [], hasPhoto: false };
  const nameIndex = buildContactNameIndex([{ personId: 'pVipesh', name: 'Vipesh Agarwal' }]);

  const { op, input } = buildContactWrite(record, buildHandleIndex([]), { nameIndex });

  assert.strictEqual(op, 'create');
  assert.deepStrictEqual(input, { name: 'Brand New Person' });
});

test('buildContactWrite: a contact that DOES carry a phone/email is NOT name-deduped (distinct same-name people keep their own rows)', () => {
  // Two real "John Smith"s: one already exists (name only), a different one has his own number. The
  // name index must NOT swallow the phone-bearing card — it still creates, carrying its identity.
  const record = { key: 'db#44', name: 'John Smith', phones: ['+15557654321'], emails: [], hasPhoto: false };
  const nameIndex = buildContactNameIndex([{ personId: 'pOtherJohn', name: 'John Smith' }]);

  const { op, input } = buildContactWrite(record, buildHandleIndex([]), { nameIndex });

  assert.strictEqual(op, 'create', 'a phone/email-bearing contact dedupes on the strong index only');
  assert.strictEqual(input.name, 'John Smith');
  assert.strictEqual(input.phone, '+15557654321');
});

// ── suppression keys (the desktop mirror of dunbar-app's importSuppressionKeys) ───────────────────

test('contactSuppressionKeys: derives phone: + email: keys and NEVER a bare name: key', () => {
  const record = {
    key: 'k',
    name: 'Ada Lovelace',
    phones: ['(604) 555-1234', '+1 604 555 9999 x88'],
    emails: ['  Ada@X.com  '],
    hasPhoto: false,
  };

  const keys = contactSuppressionKeys(record);

  assert.deepStrictEqual(
    keys.sort(),
    ['email:ada@x.com', 'phone:6045551234', 'phone:6045559999'],
    'every phone/email is keyed, last-10 phone key, extension stripped, email lowercased',
  );
  assert.ok(!keys.some((k) => k.startsWith('name:')), 'a bare name: key would over-block on a name collision');
});

test('contactSuppressionKeys: a too-short number yields NO key (mirrors dunbar-app phoneKey <7 digits)', () => {
  const keys = contactSuppressionKeys({ key: 'k', name: 'X', phones: ['911', '12345'], emails: [] });

  assert.deepStrictEqual(keys, [], 'fewer than 7 digits is too short to trust as an identity');
});

test('isContactSuppressed: true on ANY strong key match; false on an empty set or a name-only overlap', () => {
  const record = { key: 'k', name: 'Ada Lovelace', phones: ['+16045551234'], emails: ['ada@x.com'] };

  const byEmail = isContactSuppressed(record, new Set(['email:ada@x.com']));
  const byPhone = isContactSuppressed(record, new Set(['phone:6045551234']));
  const nameOnly = isContactSuppressed(record, new Set(['name:ada lovelace']));
  const empty = isContactSuppressed(record, new Set());

  assert.strictEqual(byEmail, true, 'the email tombstone alone is enough');
  assert.strictEqual(byPhone, true, 'the phone tombstone alone is enough');
  assert.strictEqual(nameOnly, false, 'a bare name tombstone must not block a different same-name person');
  assert.strictEqual(empty, false);
});

// ── runner: contacts pass ─────────────────────────────────────────────────────────────────────────

/** A minimal in-memory fake of the appdb surface the contacts pass touches. */
function makeFakeAppdb({ cursors = {}, fingerprints = {}, contacts = [], suppressed = [] } = {}) {
  const cur = new Map(Object.entries(cursors));
  const fps = new Map(Object.entries(fingerprints));
  return {
    getSourceCursor: (s) => (cur.has(s) ? cur.get(s) : undefined),
    setSourceCursor: (s, c) => cur.set(s, String(c)),
    listContactsForSearch: () => contacts,
    // Mirrors appdb.listSuppressedKeys(): every `suppressed_identities` key. Note that
    // listContactsForSearch above is VISIBLE-people-only (the real one filters `hidden = 0`), which is
    // exactly why a deleted person can't be resolved and the create path has to consult this list.
    listSuppressedKeys: () => [...suppressed],
    listContactFingerprints: () => [...fps.entries()].map(([contact_key, fingerprint]) => ({ contact_key, fingerprint })),
    setContactFingerprint: (k, fp) => fps.set(k, String(fp)),
    setContactFingerprints: (entries) => {
      let n = 0;
      for (const e of entries) {
        if (!e || !e.contactKey) continue;
        fps.set(e.contactKey, String(e.fingerprint));
        n += 1;
      }
      return n;
    },
    _cursors: cur,
    _fingerprints: fps,
  };
}

// Runs the callback immediately (a stand-in for the real writeQueue mutex) and forwards its result.
const runExclusive = (fn) => Promise.resolve().then(() => fn());

/** A mock write bridge that records every (op, input) and returns a canned ok result. */
function makeMockBridge({ okFor = () => true } = {}) {
  const calls = [];
  return {
    calls,
    writeContact: async (op, input) => {
      calls.push({ op, input });
      const ok = okFor(op, input);
      return op === 'create' ? { ok, id: ok ? `new_${calls.length}` : undefined } : { ok };
    },
  };
}

test('runContactsPass: first run SEEDS fingerprints for every contact and writes NOTHING (no backfill)', async () => {
  const appdb = makeFakeAppdb();
  const bridge = makeMockBridge();
  const runner = createPollRunner({
    appdb,
    runExclusive,
    readContacts: () => [
      { key: 'db#1', name: 'Ada', phones: ['+15551234567'], emails: [], hasPhoto: false },
      { key: 'db#2', name: 'Grace', phones: [], emails: ['grace@x.com'], hasPhoto: true },
    ],
    writeContact: bridge.writeContact,
    sources: ['contacts'],
  });

  const res = await runner.runPass('contacts');

  assert.strictEqual(res.seeded, true);
  assert.strictEqual(res.newContacts, 0);
  assert.strictEqual(res.editedContacts, 0);
  assert.strictEqual(bridge.calls.length, 0, 'no create/update on the seeding run');
  assert.strictEqual(appdb._fingerprints.size, 2, 'every existing contact is fingerprinted');
  assert.ok(appdb._cursors.get('contacts'), 'the seed flag is set');
});

test('runContactsPass: first run with an EMPTY read does NOT seed (stays first-run until FDA is granted)', async () => {
  const appdb = makeFakeAppdb();
  const runner = createPollRunner({
    appdb,
    runExclusive,
    readContacts: () => [], // e.g. no Full Disk Access yet
    writeContact: makeMockBridge().writeContact,
    sources: ['contacts'],
  });

  const res = await runner.runPass('contacts');

  assert.strictEqual(res.seeded, false);
  assert.strictEqual(appdb._fingerprints.size, 0);
  assert.strictEqual(appdb._cursors.get('contacts'), undefined, 'seed flag NOT set on an empty first read');
});

test('runContactsPass: a later pass routes new→create / edited→update and advances fingerprints', async () => {
  // Seeded already (cursor set). Stored fingerprints: 'db#1' (Ada) matches its CURRENT fingerprint so it
  // is unchanged; 'db#2' (Grace) has an OLD fingerprint so it's an edit; 'db#3' (Hedy) is brand-new.
  const ada = { key: 'db#1', name: 'Ada', phones: ['+15551234567'], emails: [], hasPhoto: false };
  const graceEdited = { key: 'db#2', name: 'Grace H.', phones: ['+15550002222'], emails: [], hasPhoto: false };
  const hedy = { key: 'db#3', name: 'Hedy', phones: ['+15550003333'], emails: [], hasPhoto: false };

  const appdb = makeFakeAppdb({
    cursors: { contacts: '1700000000000' },
    fingerprints: {
      'db#1': contactFingerprint(ada),
      'db#2': 'cf_stale', // differs from the current Grace fingerprint → edited
    },
    // Grace already exists as a friend (matched by her current number) → edit routes to UPDATE.
    contacts: [{ personId: 'pGrace', values: ['+15550002222'] }],
  });
  const bridge = makeMockBridge();
  const runner = createPollRunner({
    appdb,
    runExclusive,
    readContacts: () => [ada, graceEdited, hedy],
    writeContact: bridge.writeContact,
    sources: ['contacts'],
  });

  const res = await runner.runPass('contacts');

  assert.strictEqual(res.newContacts, 1, 'Hedy is new');
  assert.strictEqual(res.editedContacts, 1, 'Grace is edited');
  assert.strictEqual(res.applied, 2);

  const ops = bridge.calls.reduce((m, c) => ({ ...m, [c.op]: (m[c.op] || 0) + 1 }), {});
  assert.deepStrictEqual(ops, { create: 1, update: 1 });
  const update = bridge.calls.find((c) => c.op === 'update');
  const create = bridge.calls.find((c) => c.op === 'create');
  assert.strictEqual(update.input.id, 'pGrace', 'edited contact updates the matched friend (no dupe)');
  assert.strictEqual(create.input.name, 'Hedy', 'new unmatched contact is created');

  // Fingerprints advanced for BOTH written contacts (Ada, unchanged, keeps her seeded fingerprint).
  assert.strictEqual(appdb._fingerprints.get('db#2'), contactFingerprint(graceEdited));
  assert.strictEqual(appdb._fingerprints.get('db#3'), contactFingerprint(hedy));
});

test('runContactsPass: an emailless contact that ALREADY exists by name is NOT re-created (dup-churn fix)', async () => {
  // The real bug: a name-only LinkedIn-synced card (no phone/email) whose contact_fingerprints advance
  // never durably stuck (a lost bridge result / an AddressBook Z_PK rebuild), so it re-enters the diff
  // as "new" on every pass. It resolves to nothing on the phone/email index, so the OLD code fell
  // through to op:'create' and minted a fresh manual/network duplicate each pass. The person already
  // exists, so the pass must resolve it by name and UPDATE (a no-op), never create a duplicate.
  const vipesh = { key: 'db#seenAsNewEveryPass', name: 'Vipesh Agarwal', phones: [], emails: [], hasPhoto: false };
  const appdb = makeFakeAppdb({
    cursors: { contacts: '1700000000000' }, // seeded → a normal diffing pass
    fingerprints: {}, // his fingerprint is NOT stored → he diffs as NEW (the durability failure)
    contacts: [{ personId: 'pVipesh', name: 'Vipesh Agarwal', values: [] }], // already imported, emailless
  });
  const bridge = makeMockBridge();
  const runner = createPollRunner({
    appdb,
    runExclusive,
    readContacts: () => [vipesh],
    writeContact: bridge.writeContact,
    sources: ['contacts'],
  });

  const res = await runner.runPass('contacts');

  assert.strictEqual(res.newContacts, 1, 'he still diffs as an unseen contact');
  assert.strictEqual(bridge.calls.length, 1, 'exactly one bridge write');
  assert.strictEqual(bridge.calls[0].op, 'update', 'resolved to the existing person — NO duplicate create');
  assert.strictEqual(bridge.calls[0].input.id, 'pVipesh');
  assert.ok(!('name' in bridge.calls[0].input), 'a no-op fill-empty update, not a create');
});

test('runContactsPass: a FAILED bridge write does NOT advance that fingerprint (retries next pass)', async () => {
  const hedy = { key: 'db#9', name: 'Hedy', phones: ['+15550003333'], emails: [], hasPhoto: false };
  const appdb = makeFakeAppdb({ cursors: { contacts: '1700000000000' } });
  const bridge = makeMockBridge({ okFor: () => false }); // every write fails
  const runner = createPollRunner({
    appdb,
    runExclusive,
    readContacts: () => [hedy],
    writeContact: bridge.writeContact,
    sources: ['contacts'],
  });

  const res = await runner.runPass('contacts');

  assert.strictEqual(res.newContacts, 1);
  assert.strictEqual(res.applied, 0, 'nothing applied when the bridge fails');
  assert.strictEqual(bridge.calls.length, 1, 'the create was attempted');
  assert.strictEqual(appdb._fingerprints.has('db#9'), false, 'fingerprint NOT advanced on failure');
});

test('runContactsPass: no changes since the last pass is a cheap no-op (no bridge calls)', async () => {
  const ada = { key: 'db#1', name: 'Ada', phones: ['+15551234567'], emails: [], hasPhoto: false };
  const appdb = makeFakeAppdb({
    cursors: { contacts: '1700000000000' },
    fingerprints: { 'db#1': contactFingerprint(ada) },
  });
  const bridge = makeMockBridge();
  const runner = createPollRunner({
    appdb,
    runExclusive,
    readContacts: () => [ada],
    writeContact: bridge.writeContact,
    sources: ['contacts'],
  });

  const res = await runner.runPass('contacts');

  assert.strictEqual(res.newContacts, 0);
  assert.strictEqual(res.editedContacts, 0);
  assert.strictEqual(bridge.calls.length, 0);
});

// ── runner: deletion tombstones (an automated import RESPECTS them) ───────────────────────────────
//
// The non-convergence bug: a person the user deleted is soft-deleted (hidden = 1) and tombstoned in
// `suppressed_identities`, but they stay in the Mac's address book. Because listContactsForSearch is
// visible-people-only they never resolve, so the poll saw them as a brand-new contact and issued a
// create — which routes into the app's EXPLICIT-add path and un-hides them with a fresh restored_at.
// Every pass resurrected them; the device-sync merge kept the restore; the two devices never settled.

test('runContactsPass: a contact whose identity is SUPPRESSED is never re-created (deletion sticks)', async () => {
  // Zohrab is in the Mac address book but the user deleted him in the app — his email is tombstoned.
  const deleted = { key: 'contact_CF31A352:ABPerson', name: 'Zohrab Mawani', phones: ['+16045551234'], emails: ['zohrab@x.com'], hasPhoto: false };
  const appdb = makeFakeAppdb({
    cursors: { contacts: '1700000000000' }, // already seeded → this is a normal diffing pass
    contacts: [], // he is hidden, so the visible-friend index cannot resolve him
    suppressed: ['email:zohrab@x.com', 'name:zohrab mawani'],
  });
  const bridge = makeMockBridge();
  const runner = createPollRunner({
    appdb,
    runExclusive,
    readContacts: () => [deleted],
    writeContact: bridge.writeContact,
    sources: ['contacts'],
  });

  const res = await runner.runPass('contacts');

  assert.strictEqual(bridge.calls.length, 0, 'NO create — the poll must not resurrect a deleted person');
  assert.strictEqual(res.newContacts, 1, 'he is still reported as an unseen contact');
  assert.strictEqual(res.applied, 0);
  assert.strictEqual(res.suppressedSkipped, 1);
  // The fingerprint MUST advance even though nothing was written, or every later pass re-diffs him and
  // re-attempts the same doomed create — a hot loop against the write bridge.
  assert.strictEqual(
    appdb._fingerprints.get(deleted.key),
    contactFingerprint(deleted),
    'the fingerprint advanced, so he is not re-examined next pass',
  );
});

test('runContactsPass: a suppressed contact stays skipped on the NEXT pass too (settles, no hot loop)', async () => {
  const deleted = { key: 'contact_0B55CEB7:ABPerson', name: 'Zachary Plavsic', phones: [], emails: ['zachary@x.com'], hasPhoto: false };
  const appdb = makeFakeAppdb({
    cursors: { contacts: '1700000000000' },
    suppressed: ['email:zachary@x.com'],
  });
  const bridge = makeMockBridge();
  const runner = createPollRunner({
    appdb,
    runExclusive,
    readContacts: () => [deleted],
    writeContact: bridge.writeContact,
    sources: ['contacts'],
  });

  await runner.runPass('contacts');
  const second = await runner.runPass('contacts');

  assert.strictEqual(bridge.calls.length, 0, 'still no writes on the second pass');
  assert.strictEqual(second.newContacts, 0, 'the advanced fingerprint makes him a known, unchanged contact');
  assert.strictEqual(second.suppressedSkipped, 0, 'he is not even re-considered — the pass is a cheap no-op');
});

test('runContactsPass: a NON-suppressed new contact still creates (the gate cannot over-block)', async () => {
  // Control for the two tests above: the same shape, but the tombstone belongs to SOMEONE ELSE — plus a
  // bare `name:` tombstone that happens to match Hedy's name, which must NOT block her (names collide).
  const hedy = { key: 'db#3', name: 'Hedy Lamarr', phones: ['+15550003333'], emails: ['hedy@x.com'], hasPhoto: false };
  const appdb = makeFakeAppdb({
    cursors: { contacts: '1700000000000' },
    suppressed: ['email:someone.else@x.com', 'phone:6045559999', 'name:hedy lamarr'],
  });
  const bridge = makeMockBridge();
  const runner = createPollRunner({
    appdb,
    runExclusive,
    readContacts: () => [hedy],
    writeContact: bridge.writeContact,
    sources: ['contacts'],
  });

  const res = await runner.runPass('contacts');

  assert.strictEqual(bridge.calls.length, 1, 'the create still goes through');
  assert.strictEqual(bridge.calls[0].op, 'create');
  assert.strictEqual(bridge.calls[0].input.name, 'Hedy Lamarr');
  assert.strictEqual(res.applied, 1);
  assert.strictEqual(res.suppressedSkipped, 0);
});

test('runContactsPass: an EDIT to a suppressed contact that matches a VISIBLE friend still updates', async () => {
  // The gate is create-only. A contact resolving to a visible friend is not a resurrection — enriching
  // them must keep working even when an unrelated identity on the record carries a tombstone.
  const grace = { key: 'db#2', name: 'Grace H.', phones: ['+15550002222'], emails: ['old-shared@x.com'], hasPhoto: false };
  const appdb = makeFakeAppdb({
    cursors: { contacts: '1700000000000' },
    fingerprints: { 'db#2': 'cf_stale' },
    contacts: [{ personId: 'pGrace', values: ['+15550002222'] }],
    suppressed: ['email:old-shared@x.com'],
  });
  const bridge = makeMockBridge();
  const runner = createPollRunner({
    appdb,
    runExclusive,
    readContacts: () => [grace],
    writeContact: bridge.writeContact,
    sources: ['contacts'],
  });

  const res = await runner.runPass('contacts');

  assert.strictEqual(bridge.calls.length, 1);
  assert.strictEqual(bridge.calls[0].op, 'update', 'an existing visible friend is updated, not gated');
  assert.strictEqual(bridge.calls[0].input.id, 'pGrace');
  assert.strictEqual(res.suppressedSkipped, 0);
});

test('runContactsPass: an appdb with no listSuppressedKeys behaves exactly as before (fail-open)', async () => {
  const hedy = { key: 'db#3', name: 'Hedy', phones: ['+15550003333'], emails: [], hasPhoto: false };
  const appdb = makeFakeAppdb({ cursors: { contacts: '1700000000000' } });
  delete appdb.listSuppressedKeys; // an older appdb / a partial injected fake
  const bridge = makeMockBridge();
  const runner = createPollRunner({
    appdb,
    runExclusive,
    readContacts: () => [hedy],
    writeContact: bridge.writeContact,
    sources: ['contacts'],
  });

  const res = await runner.runPass('contacts');

  assert.strictEqual(bridge.calls.length, 1, 'a missing reader must not block genuinely-new contacts');
  assert.strictEqual(res.applied, 1);
});

// ── runner: photo sub-pass (Capability A) ─────────────────────────────────────────────────────────

/** A mock photo bridge that records every (personId, photo) and returns a canned ok result. */
function makeMockPhotoBridge({ ok = true } = {}) {
  const calls = [];
  return {
    calls,
    encodePhoto: (record) => `data:image/jpeg;base64,ENC(${record.photoKey})`,
    writeContactPhoto: async (personId, photo) => {
      calls.push({ personId, photo });
      return { ok, applied: ok };
    },
  };
}

test('photo sub-pass: first observation SEEDS the #photo sidecar and writes NOTHING (no storm)', async () => {
  const ada = { key: 'db#1', name: 'Ada', phones: ['+15551234567'], emails: [], hasPhoto: true, photoKey: 'b:aaa', photoSource: Buffer.from('A') };
  // Already seeded for the CONTACTS diff (cursor set + main fingerprint stored), so only the NEW photo
  // sidecar is exercised here.
  const appdb = makeFakeAppdb({
    cursors: { contacts: '1700000000000' },
    fingerprints: { 'db#1': contactFingerprint(ada) },
    contacts: [{ personId: 'pAda', values: ['+15551234567'] }],
  });
  const photo = makeMockPhotoBridge();
  const runner = createPollRunner({
    appdb,
    runExclusive,
    readContacts: () => [ada],
    writeContact: makeMockBridge().writeContact,
    encodePhoto: photo.encodePhoto,
    writeContactPhoto: photo.writeContactPhoto,
    sources: ['contacts'],
  });

  const res = await runner.runPass('contacts');

  assert.strictEqual(photo.calls.length, 0, 'no photo write on first observation');
  assert.strictEqual(res.photosApplied, 0);
  assert.strictEqual(appdb._fingerprints.get('db#1#photo'), 'b:aaa', 'the sidecar is seeded to the current key');
});

test('photo sub-pass: a CHANGED photo on a matched friend writes it via the bridge and advances the sidecar', async () => {
  const ada = { key: 'db#1', name: 'Ada', phones: ['+15551234567'], emails: [], hasPhoto: true, photoKey: 'b:NEW', photoSource: Buffer.from('NEW') };
  const appdb = makeFakeAppdb({
    cursors: { contacts: '1700000000000' },
    fingerprints: {
      'db#1': contactFingerprint(ada), // name/phone/email unchanged → no create/update
      'db#1#photo': 'b:OLD', // but the likeness key MOVED → a poster swap
    },
    contacts: [{ personId: 'pAda', values: ['+15551234567'] }],
  });
  const photo = makeMockPhotoBridge();
  const runner = createPollRunner({
    appdb,
    runExclusive,
    readContacts: () => [ada],
    writeContact: makeMockBridge().writeContact,
    encodePhoto: photo.encodePhoto,
    writeContactPhoto: photo.writeContactPhoto,
    sources: ['contacts'],
  });

  const res = await runner.runPass('contacts');

  assert.strictEqual(photo.calls.length, 1, 'the changed photo is forwarded once');
  assert.strictEqual(photo.calls[0].personId, 'pAda', 'forwarded to the matched friend');
  assert.strictEqual(photo.calls[0].photo, 'data:image/jpeg;base64,ENC(b:NEW)');
  assert.strictEqual(res.photosApplied, 1);
  assert.strictEqual(appdb._fingerprints.get('db#1#photo'), 'b:NEW', 'sidecar advanced after the write');
});

test('photo sub-pass: an UNCHANGED photo is a no-op (idempotent — never re-sends)', async () => {
  const ada = { key: 'db#1', name: 'Ada', phones: ['+15551234567'], emails: [], hasPhoto: true, photoKey: 'b:same', photoSource: Buffer.from('S') };
  const appdb = makeFakeAppdb({
    cursors: { contacts: '1700000000000' },
    fingerprints: { 'db#1': contactFingerprint(ada), 'db#1#photo': 'b:same' },
    contacts: [{ personId: 'pAda', values: ['+15551234567'] }],
  });
  const photo = makeMockPhotoBridge();
  const runner = createPollRunner({
    appdb,
    runExclusive,
    readContacts: () => [ada],
    writeContact: makeMockBridge().writeContact,
    encodePhoto: photo.encodePhoto,
    writeContactPhoto: photo.writeContactPhoto,
    sources: ['contacts'],
  });

  await runner.runPass('contacts');

  assert.strictEqual(photo.calls.length, 0, 'no write when the photo key is unchanged');
});

test('photo sub-pass: a REMOVED photo advances the sidecar but never clears the stored picture', async () => {
  const ada = { key: 'db#1', name: 'Ada', phones: ['+15551234567'], emails: [], hasPhoto: false, photoKey: '', photoSource: null };
  const appdb = makeFakeAppdb({
    cursors: { contacts: '1700000000000' },
    fingerprints: { 'db#1': contactFingerprint(ada), 'db#1#photo': 'b:WAS_SET' },
    contacts: [{ personId: 'pAda', values: ['+15551234567'] }],
  });
  const photo = makeMockPhotoBridge();
  const runner = createPollRunner({
    appdb,
    runExclusive,
    readContacts: () => [ada],
    writeContact: makeMockBridge().writeContact,
    encodePhoto: photo.encodePhoto,
    writeContactPhoto: photo.writeContactPhoto,
    sources: ['contacts'],
  });

  await runner.runPass('contacts');

  assert.strictEqual(photo.calls.length, 0, 'a removal never pushes a (blank) photo write');
  assert.strictEqual(appdb._fingerprints.get('db#1#photo'), '', 'sidecar advanced to empty so we stop reconsidering it');
});

test('photo sub-pass: a changed photo on a NON-friend contact is tracked but not written', async () => {
  const ada = { key: 'db#1', name: 'Ada', phones: ['+15551234567'], emails: [], hasPhoto: true, photoKey: 'b:NEW', photoSource: Buffer.from('N') };
  const appdb = makeFakeAppdb({
    cursors: { contacts: '1700000000000' },
    fingerprints: { 'db#1': contactFingerprint(ada), 'db#1#photo': 'b:OLD' },
    contacts: [], // Ada is NOT an existing friend
  });
  const photo = makeMockPhotoBridge();
  const runner = createPollRunner({
    appdb,
    runExclusive,
    readContacts: () => [ada],
    writeContact: makeMockBridge().writeContact,
    encodePhoto: photo.encodePhoto,
    writeContactPhoto: photo.writeContactPhoto,
    sources: ['contacts'],
  });

  await runner.runPass('contacts');

  assert.strictEqual(photo.calls.length, 0, 'no write for a contact that is not yet a friend');
  assert.strictEqual(appdb._fingerprints.get('db#1#photo'), 'b:NEW', 'the new key is still tracked (no re-encode next pass)');
});

test('photo sub-pass: a FAILED photo write does NOT advance the sidecar (retries next pass)', async () => {
  const ada = { key: 'db#1', name: 'Ada', phones: ['+15551234567'], emails: [], hasPhoto: true, photoKey: 'b:NEW', photoSource: Buffer.from('N') };
  const appdb = makeFakeAppdb({
    cursors: { contacts: '1700000000000' },
    fingerprints: { 'db#1': contactFingerprint(ada), 'db#1#photo': 'b:OLD' },
    contacts: [{ personId: 'pAda', values: ['+15551234567'] }],
  });
  const photo = makeMockPhotoBridge({ ok: false }); // the bridge write fails
  const runner = createPollRunner({
    appdb,
    runExclusive,
    readContacts: () => [ada],
    writeContact: makeMockBridge().writeContact,
    encodePhoto: photo.encodePhoto,
    writeContactPhoto: photo.writeContactPhoto,
    sources: ['contacts'],
  });

  const res = await runner.runPass('contacts');

  assert.strictEqual(photo.calls.length, 1, 'the write was attempted');
  assert.strictEqual(res.photosApplied, 0);
  assert.strictEqual(appdb._fingerprints.get('db#1#photo'), 'b:OLD', 'sidecar NOT advanced on failure');
});

// ── WhatsApp FALLBACK avatars (photoless AddressBook card → WhatsApp thumbnail) ────────────────────

test('normalizeContactRecord: a WhatsApp fallback fills photoKey/photoSource ONLY when the card has no AddressBook photo', () => {
  // Card WITH an AddressBook likeness: the fallback is ignored entirely (AddressBook always wins).
  const withAb = normalizeContactRecord(
    { contactKey: 'db#1', name: 'Ada', phones: ['+15551234567'], emails: [], photoBlob: Buffer.from([1, 2, 3]) },
    { photoKey: 'b:ab', fallbackPhoto: { source: '/wa/x.thumb', key: 'f:wa' } },
  );
  assert.strictEqual(withAb.hasPhoto, true);
  assert.strictEqual(withAb.photoKey, 'b:ab', 'AddressBook photo wins');
  assert.strictEqual(withAb.photoIsWhatsAppFallback, false);

  // Card WITHOUT an AddressBook likeness: the WhatsApp fallback fills the sidecar photo fields, but
  // hasPhoto stays FALSE so the main name/phone/email fingerprint never churns.
  const noAb = normalizeContactRecord(
    { contactKey: 'db#2', name: 'Bo', phones: ['+15550009999'], emails: [], photoBlob: null },
    { photoKey: '', fallbackPhoto: { source: '/wa/y.thumb', key: 'f:wa2' } },
  );
  assert.strictEqual(noAb.hasPhoto, false, 'fallback never flips the main photo-presence (no fingerprint churn)');
  assert.strictEqual(noAb.photoKey, 'f:wa2');
  assert.strictEqual(noAb.photoSource, '/wa/y.thumb');
  assert.strictEqual(noAb.photoIsWhatsAppFallback, true);

  // No AddressBook photo AND no fallback → the untouched photoless shape.
  const none = normalizeContactRecord({ contactKey: 'db#3', name: 'C', phones: [], emails: [], photoBlob: null }, {});
  assert.strictEqual(none.hasPhoto, false);
  assert.strictEqual(none.photoKey, '');
  assert.strictEqual(none.photoSource, null);
  assert.strictEqual(none.photoIsWhatsAppFallback, false);
});

test('photo sub-pass: a WhatsApp FALLBACK avatar IS applied to a matched friend who has NO photo (self-heal)', async () => {
  // An existing photoless WhatsApp contact: the sidecar was seeded '' long ago (card had no likeness),
  // and now a WhatsApp thumbnail resolves for it. The '' → 'f:wa' transition forwards the fallback.
  const waAda = {
    key: 'db#1', name: 'Ada', phones: ['+15551234567'], emails: [],
    hasPhoto: false, photoKey: 'f:wa', photoSource: '/wa/x.thumb', photoIsWhatsAppFallback: true,
  };
  const appdb = makeFakeAppdb({
    cursors: { contacts: '1700000000000' },
    fingerprints: { 'db#1': contactFingerprint(waAda), 'db#1#photo': '' },
    contacts: [{ personId: 'pAda', values: ['+15551234567'] }], // a friend with NO stored photo
  });
  const photo = makeMockPhotoBridge();
  const runner = createPollRunner({
    appdb,
    runExclusive,
    readContacts: () => [waAda],
    writeContact: makeMockBridge().writeContact,
    encodePhoto: photo.encodePhoto,
    writeContactPhoto: photo.writeContactPhoto,
    sources: ['contacts'],
  });

  const res = await runner.runPass('contacts');

  assert.strictEqual(photo.calls.length, 1, 'the WhatsApp fallback is forwarded once');
  assert.strictEqual(photo.calls[0].personId, 'pAda');
  assert.strictEqual(photo.calls[0].photo, 'data:image/jpeg;base64,ENC(f:wa)');
  assert.strictEqual(res.photosApplied, 1);
  assert.strictEqual(appdb._fingerprints.get('db#1#photo'), 'f:wa', 'sidecar advanced after the write');
});

test('photo sub-pass: a WhatsApp FALLBACK is NEVER written over a friend who already has a photo (no-clobber)', async () => {
  const waAda = {
    key: 'db#1', name: 'Ada', phones: ['+15551234567'], emails: [],
    hasPhoto: false, photoKey: 'f:wa', photoSource: '/wa/x.thumb', photoIsWhatsAppFallback: true,
  };
  const appdb = makeFakeAppdb({
    cursors: { contacts: '1700000000000' },
    fingerprints: { 'db#1': contactFingerprint(waAda), 'db#1#photo': '' },
    // The friend ALREADY has a renderable avatar (photoUri present) — the fallback must not overwrite it.
    contacts: [{ personId: 'pAda', values: ['+15551234567'], photoUri: 'data:image/jpeg;base64,EXISTING' }],
  });
  const photo = makeMockPhotoBridge();
  const runner = createPollRunner({
    appdb,
    runExclusive,
    readContacts: () => [waAda],
    writeContact: makeMockBridge().writeContact,
    encodePhoto: photo.encodePhoto,
    writeContactPhoto: photo.writeContactPhoto,
    sources: ['contacts'],
  });

  const res = await runner.runPass('contacts');

  assert.strictEqual(photo.calls.length, 0, 'the existing photo is never overwritten by a fallback');
  assert.strictEqual(res.photosApplied, 0);
  assert.strictEqual(
    appdb._fingerprints.get('db#1#photo'),
    'f:wa',
    'the sidecar still advances so the fallback is not reconsidered every pass',
  );
});

test('resolveWhatsAppFallbackForRecord is keyed PURELY by phone — it does not consult any source field', () => {
  // David Noh is a plain macOS AddressBook card (source becomes `contacts`, in_contacts=1), NOT a
  // WhatsApp-source row. The reader must still resolve his WhatsApp thumbnail purely because his phone
  // matches the WhatsApp photo index — there is no `source` on the record and no source gate.
  const waIndex = new Map([[phoneMatchKey('+85292836024'), '/wa/Media/Profile/254322327732310-1.thumb']]);

  const davidCard = { contactKey: '/AddressBook#42', name: 'David Noh', phones: new Set(['+85292836024']), emails: new Set() };
  assert.strictEqual(
    resolveWhatsAppFallbackForRecord(davidCard, waIndex),
    '/wa/Media/Profile/254322327732310-1.thumb',
    'a contacts-source card resolves its WhatsApp thumb by phone',
  );

  // A different phone that is NOT in the index → no fallback (regardless of any "source").
  const stranger = { contactKey: '/AddressBook#43', name: 'Nobody WA', phones: ['+15550001111'], emails: [] };
  assert.strictEqual(resolveWhatsAppFallbackForRecord(stranger, waIndex), null);
});

test('photo sub-pass: a CONTACTS-source photoless card (David Noh) gets the WhatsApp fallback by PHONE', async () => {
  // Build David's record exactly as makeContactsReader would: a photoless AddressBook card whose phone
  // resolves in the WhatsApp path index. `resolveWhatsAppFallbackForRecord` + `normalizeContactRecord`
  // are the real reader helpers, so this proves the fallback is source-agnostic end-to-end.
  const waIndex = new Map([[phoneMatchKey('+85292836024'), '/wa/Media/Profile/254322327732310-1.thumb']]);
  const davidCard = {
    contactKey: '/AddressBook#42',
    name: 'David Noh',
    phones: new Set(['+85292836024']),
    emails: new Set(),
    photoBlob: null, // no AddressBook likeness
  };
  const file = resolveWhatsAppFallbackForRecord(davidCard, waIndex);
  const david = normalizeContactRecord(davidCard, { photoKey: '', fallbackPhoto: { source: file, key: 'f:david' } });

  assert.strictEqual(david.photoIsWhatsAppFallback, true, 'a contacts card can carry a WhatsApp fallback');
  assert.strictEqual(david.hasPhoto, false, 'hasPhoto stays AddressBook-only (no fingerprint churn)');
  assert.strictEqual(david.photoSource, '/wa/Media/Profile/254322327732310-1.thumb');

  const appdb = makeFakeAppdb({
    cursors: { contacts: '1700000000000' },
    fingerprints: { '/AddressBook#42': contactFingerprint(david), '/AddressBook#42#photo': '' },
    contacts: [{ personId: 'pDavid', values: ['+85292836024'] }], // a photoless friend matched by phone
  });
  const photo = makeMockPhotoBridge();
  const runner = createPollRunner({
    appdb,
    runExclusive,
    readContacts: () => [david],
    writeContact: makeMockBridge().writeContact,
    encodePhoto: photo.encodePhoto,
    writeContactPhoto: photo.writeContactPhoto,
    sources: ['contacts'],
  });

  const res = await runner.runPass('contacts');

  assert.strictEqual(photo.calls.length, 1, 'David gets a WhatsApp face even though his card is source=contacts');
  assert.strictEqual(photo.calls[0].personId, 'pDavid');
  assert.strictEqual(photo.calls[0].photo, 'data:image/jpeg;base64,ENC(f:david)');
  assert.strictEqual(res.photosApplied, 1);
  assert.strictEqual(appdb._fingerprints.get('/AddressBook#42#photo'), 'f:david');
});

// ── non-Latin names: nameMatchKey folds them to '' so they could never dedupe ──────────────────────

test('contactNameKey: a name written in a NON-LATIN script still yields a usable dedupe key', () => {
  // nameMatchKey strips everything outside [a-z0-9], so a CJK or stylized-unicode name folded to ''
  // and the name index could never match it — such a card was re-created on every single pass.
  assert.notStrictEqual(contactNameKey('夏雨虹'), '', 'CJK name must key to something');
  assert.strictEqual(contactNameKey('夏雨虹'), contactNameKey(' 夏雨虹 '), 'trim-insensitive');
  assert.notStrictEqual(contactNameKey('🅁É🄳🄳🅈🅁À🄷🅄🄻'), '', 'stylized unicode name must key to something');
  assert.notStrictEqual(contactNameKey('夏雨虹'), contactNameKey('王小明'), 'different names stay distinct');
  // A Latin name is untouched: it keeps the shared nameMatchKey folding (case + punctuation dropped,
  // accented letters dropped along with them — lossy, but identical on both sides of the match).
  assert.strictEqual(contactNameKey('Dorian Liégeois'), 'dorianligeois');
  assert.strictEqual(contactNameKey('Ada Lovelace'), contactNameKey('ada  lovelace!'));
});

test('buildContactWrite: a NON-LATIN name-only contact that already exists is NOT re-created', () => {
  const record = { key: 'db#42', name: '夏雨虹', phones: [], emails: [], hasPhoto: false };
  const nameIndex = buildContactNameIndex([{ personId: 'pXia', name: '夏雨虹' }]);

  const { op, input } = buildContactWrite(record, buildHandleIndex([]), { nameIndex });

  assert.strictEqual(op, 'update', 'a CJK name-only card must dedupe like any other');
  assert.strictEqual(input.id, 'pXia');
});

// ── bulk address-book change: adopt as a baseline instead of mass-creating ─────────────────────────

test('partitionBulkNewContacts: a source over the limit is seeded; a small source is still imported', () => {
  const bulk = Array.from({ length: CONTACTS_BULK_NEW_LIMIT + 1 }, (_, i) => ({
    key: `/work.abcddb#${i}`,
    fingerprint: `cf_${i}`,
  }));
  const small = [
    { key: '/personal.abcddb#1', fingerprint: 'cf_a' },
    { key: '/personal.abcddb#2', fingerprint: 'cf_b' },
  ];

  const { newContacts, bulkSeeded } = partitionBulkNewContacts([...bulk, ...small]);

  assert.strictEqual(bulkSeeded.length, CONTACTS_BULK_NEW_LIMIT + 1, 'the whole bulk source is seeded');
  assert.deepStrictEqual(
    newContacts.map((c) => c.key),
    ['/personal.abcddb#1', '/personal.abcddb#2'],
    'the limit is PER source db — a bulk work directory cannot suppress two real personal cards',
  );
});

test('partitionBulkNewContacts: a source AT the limit is imported (the guard is strictly greater-than)', () => {
  const atLimit = Array.from({ length: CONTACTS_BULK_NEW_LIMIT }, (_, i) => ({ key: `/db#${i}`, fingerprint: `cf_${i}` }));

  const { newContacts, bulkSeeded } = partitionBulkNewContacts(atLimit);

  assert.strictEqual(bulkSeeded.length, 0);
  assert.strictEqual(newContacts.length, CONTACTS_BULK_NEW_LIMIT);
});

test('contactSourceKey: splits `<dbPath>#<Z_PK>` on the LAST separator (a path may contain #)', () => {
  assert.strictEqual(contactSourceKey('/Users/x/AddressBook-v22.abcddb#4217'), '/Users/x/AddressBook-v22.abcddb');
  assert.strictEqual(contactSourceKey('/od#d/book.abcddb#7'), '/od#d/book.abcddb');
  assert.strictEqual(contactSourceKey('nosep'), '');
});

test('runContactsPass: a newly-appearing address-book SOURCE is seeded, not mass-created', async () => {
  // The real bug: a work/directory account syncs into AddressBook AFTER the one-time global first-run
  // seed. Every one of its cards is an unseen key, so the pass diffed them all as "new" and created
  // thousands of manual/network people. It must adopt them as a baseline instead — while a genuinely
  // new card in the user's personal source still imports normally.
  const workCards = Array.from({ length: CONTACTS_BULK_NEW_LIMIT + 1 }, (_, i) => ({
    key: `/work.abcddb#${i}`,
    name: `Directory Person ${i}`,
    phones: [],
    emails: [`person${i}@bigcorp.com`],
    hasPhoto: false,
  }));
  const personalCard = { key: '/personal.abcddb#7', name: 'Hedy', phones: ['+15550003333'], emails: [], hasPhoto: false };

  const appdb = makeFakeAppdb({ cursors: { contacts: '1700000000000' } });
  const bridge = makeMockBridge();
  const runner = createPollRunner({
    appdb,
    runExclusive,
    readContacts: () => [...workCards, personalCard],
    writeContact: bridge.writeContact,
    sources: ['contacts'],
  });

  const res = await runner.runPass('contacts');

  assert.strictEqual(res.bulkSeeded, CONTACTS_BULK_NEW_LIMIT + 1, 'the whole work source is adopted as a baseline');
  assert.strictEqual(res.newContacts, 1, 'only the personal card is treated as a real new contact');
  assert.deepStrictEqual(
    bridge.calls.map((c) => c.input.name),
    ['Hedy'],
    'NOT ONE of the directory cards is created',
  );
  assert.strictEqual(
    appdb._fingerprints.get('/work.abcddb#0'),
    contactFingerprint(workCards[0]),
    'the seeded fingerprints are stored so the source never re-diffs as new',
  );
});

test('runContactsPass: the pass AFTER a bulk seed is a cheap no-op (it settles, no hot loop)', async () => {
  const workCards = Array.from({ length: CONTACTS_BULK_NEW_LIMIT + 1 }, (_, i) => ({
    key: `/work.abcddb#${i}`,
    name: `Directory Person ${i}`,
    phones: [],
    emails: [`person${i}@bigcorp.com`],
    hasPhoto: false,
  }));
  const appdb = makeFakeAppdb({ cursors: { contacts: '1700000000000' } });
  const bridge = makeMockBridge();
  const runner = createPollRunner({
    appdb,
    runExclusive,
    readContacts: () => workCards,
    writeContact: bridge.writeContact,
    sources: ['contacts'],
  });

  await runner.runPass('contacts');
  const second = await runner.runPass('contacts');

  assert.strictEqual(second.bulkSeeded, 0, 'nothing is new the second time around');
  assert.strictEqual(second.newContacts, 0);
  assert.strictEqual(bridge.calls.length, 0, 'still no bridge writes');
});

// ── within-pass duplicates + durable fingerprint progress ─────────────────────────────────────────

test('runContactsPass: two same-name cards in ONE pass produce ONE person (the second dedupes to the first)', async () => {
  // The name index is built once, before the loop, so a person CREATED during the pass used to be
  // invisible to the rest of it — two address-book cards for one name both created.
  const first = { key: 'db#1', name: 'Michael Varga', phones: [], emails: [], hasPhoto: false };
  const second = { key: 'db#2', name: 'Michael Varga', phones: [], emails: [], hasPhoto: false };
  const appdb = makeFakeAppdb({ cursors: { contacts: '1700000000000' } });
  const bridge = makeMockBridge();
  const runner = createPollRunner({
    appdb,
    runExclusive,
    readContacts: () => [first, second],
    writeContact: bridge.writeContact,
    sources: ['contacts'],
  });

  await runner.runPass('contacts');

  assert.deepStrictEqual(bridge.calls.map((c) => c.op), ['create', 'update'], 'exactly one create');
  assert.strictEqual(bridge.calls[1].input.id, 'new_1', 'the second card resolves to the person just created');
});

test('runContactsPass: two cards sharing an EMAIL in one pass produce ONE person', async () => {
  const work = { key: 'db#1', name: 'Ada Lovelace', phones: [], emails: ['ada@x.com'], hasPhoto: false };
  const personal = { key: 'db#2', name: 'Ada L', phones: [], emails: ['Ada@X.com'], hasPhoto: false };
  const appdb = makeFakeAppdb({ cursors: { contacts: '1700000000000' } });
  const bridge = makeMockBridge();
  const runner = createPollRunner({
    appdb,
    runExclusive,
    readContacts: () => [work, personal],
    writeContact: bridge.writeContact,
    sources: ['contacts'],
  });

  await runner.runPass('contacts');

  assert.deepStrictEqual(bridge.calls.map((c) => c.op), ['create', 'update']);
  assert.strictEqual(bridge.calls[1].input.id, 'new_1', 'the duplicate card enriches the person just created');
});

test('runContactsPass: fingerprint progress is flushed DURING the pass (an interrupted pass keeps its ground)', async () => {
  // Each bridge write is a round-trip into the app view, so a pass over hundreds of contacts runs for
  // minutes. Advancing fingerprints only at the very END meant quitting mid-pass discarded all of it
  // and the next launch re-diffed and re-wrote every contact from scratch.
  const total = CONTACTS_BULK_NEW_LIMIT - 1;
  const cards = Array.from({ length: total }, (_, i) => ({
    key: `db#${i}`,
    name: `Person ${i}`,
    phones: [`+1555000${String(i).padStart(4, '0')}`],
    emails: [],
    hasPhoto: false,
  }));
  const appdb = makeFakeAppdb({ cursors: { contacts: '1700000000000' } });
  let storedMidPass = 0;
  const runner = createPollRunner({
    appdb,
    runExclusive,
    readContacts: () => cards,
    writeContact: async () => {
      // Observed BEFORE the final flush: the count already seen persisted at the halfway point.
      if (appdb._fingerprints.size > storedMidPass) storedMidPass = appdb._fingerprints.size;
      return { ok: true, id: `new_${appdb._fingerprints.size}` };
    },
    sources: ['contacts'],
  });

  await runner.runPass('contacts');

  assert.ok(storedMidPass >= FINGERPRINT_FLUSH_BATCH, `progress persisted mid-pass (saw ${storedMidPass})`);
  assert.ok(storedMidPass < total, 'and the observation really was mid-pass, not the final flush');
  assert.strictEqual(appdb._fingerprints.size, total, 'every contact ends up advanced');
});
