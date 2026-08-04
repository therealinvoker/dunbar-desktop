'use strict';

// Unit tests for the desktop self-update poll's CONTACTS source (lib/selfUpdatePoll):
//   * contactFingerprint — stable per contact; ANY synced-field change flips it,
//   * normalizeContactRecord — de-dupes/sorts phones+emails, lowercases emails, derives hasPhoto,
//   * diffContacts — new (unseen key) vs edited (changed fingerprint) detection,
//   * buildContactWrite — unmatched → create, matched-to-a-friend → fill-empty update (dedupe),
//   * runContactsPass — first run SEEDS fingerprints and emits nothing (no backfill storm); later
//     passes route new→create / edited→update through a MOCKED bridge and advance fingerprints only
//     for writes that succeeded.
// Everything is injected (fake appdb + immediate runExclusive + injected readContacts/writeContact) so
// it runs under plain `node --test` with no Electron, native driver, or live app-view.

const test = require('node:test');
const assert = require('node:assert');

const {
  normalizeContactRecord,
  contactFingerprint,
  diffContacts,
  buildContactWrite,
  buildHandleIndex,
  createPollRunner,
} = require('../lib/selfUpdatePoll');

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

// ── runner: contacts pass ─────────────────────────────────────────────────────────────────────────

/** A minimal in-memory fake of the appdb surface the contacts pass touches. */
function makeFakeAppdb({ cursors = {}, fingerprints = {}, contacts = [] } = {}) {
  const cur = new Map(Object.entries(cursors));
  const fps = new Map(Object.entries(fingerprints));
  return {
    getSourceCursor: (s) => (cur.has(s) ? cur.get(s) : undefined),
    setSourceCursor: (s, c) => cur.set(s, String(c)),
    listContactsForSearch: () => contacts,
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
