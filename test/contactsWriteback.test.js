'use strict';

// Tests for the write-back orchestration (lib/contactsWriteback.js). Pure planners are asserted
// directly; runWriteback is exercised with an in-memory fake state + a stubbed write function, so no
// Electron, appdb, address book, or native binary is required. Covers: field no-conflict decisions,
// candidate selection (fresh stamp + anchor), watermark advance, no-anchor skip, conflict skip, and
// the failure path (watermark must NOT advance so it retries next run).

const test = require('node:test');
const assert = require('node:assert');

const wb = require('../lib/contactsWriteback');

// ── planField ─────────────────────────────────────────────────────────────────────────────────────

test('planField: card already equals the new value → synced (no write)', () => {
  const d = wb.planField('name', { newValue: 'Jane Doe', cardValue: 'Jane Doe', baseline: 'Old' });

  assert.strictEqual(d.action, 'synced');
});

test('planField: empty card field → fill (write, no previous)', () => {
  const d = wb.planField('email', { newValue: 'a@b.com', cardValue: '', baseline: '' });

  assert.strictEqual(d.action, 'fill');
  assert.strictEqual(d.value, 'a@b.com');
  assert.strictEqual(d.previous, undefined);
});

test('planField: card still holds the imported baseline → safe overwrite (write w/ previous)', () => {
  const d = wb.planField('phone', { newValue: '+14155552222', cardValue: '+14155551111', baseline: '+14155551111' });

  assert.strictEqual(d.action, 'write');
  assert.strictEqual(d.value, '+14155552222');
  assert.strictEqual(d.previous, '+14155551111');
});

test('planField: card differs from BOTH baseline and new value, NOT manual-edited → conflict (protected)', () => {
  const d = wb.planField('phone', { newValue: '+14155552222', cardValue: '+14155559999', baseline: '+14155551111' });

  assert.strictEqual(d.action, 'conflict');
});

test('planField: a MANUALLY-edited field wins a card divergence → write (previous = current card value)', () => {
  const d = wb.planField('phone', {
    newValue: '+14155552222',
    cardValue: '+14155559999',
    baseline: '+14155551111',
    manualEdited: true,
  });

  assert.strictEqual(d.action, 'write');
  assert.strictEqual(d.value, '+14155552222');
  // `previous` targets the CURRENT card value so the helper updates the exact labeled value it holds.
  assert.strictEqual(d.previous, '+14155559999');
});

test('planField: a MANUALLY-edited mailing address overwrites a differing card address', () => {
  const d = wb.planField('mailingAddress', {
    newValue: '123 Main St, Vancouver, BC V6B 1A1',
    cardValue: '9 Old Rd, Reno, NV 89501',
    baseline: '',
    manualEdited: true,
  });

  assert.strictEqual(d.action, 'write');
  assert.strictEqual(d.value, '123 Main St, Vancouver, BC V6B 1A1');
  assert.strictEqual(d.previous, '9 Old Rd, Reno, NV 89501');
});

test('planField: empty new value → skip (never wipes a field)', () => {
  const d = wb.planField('phone', { newValue: '', cardValue: '+14155551111', baseline: '' });

  assert.strictEqual(d.action, 'skip');
});

test('planField: phone equality is digits-only (formatting differences are in sync)', () => {
  const d = wb.planField('phone', { newValue: '+1 (415) 555-0123', cardValue: '4155550123', baseline: '' });

  assert.strictEqual(d.action, 'synced');
});

test('planField: mailingAddress uses exact (trimmed) equality → synced when the card matches', () => {
  const d = wb.planField('mailingAddress', {
    newValue: '123 Main St, Vancouver, BC V6B 1A1',
    cardValue: '123 Main St, Vancouver, BC V6B 1A1',
    baseline: '',
  });

  assert.strictEqual(d.action, 'synced');
});

test('planField: mailingAddress fills an empty card address', () => {
  const d = wb.planField('mailingAddress', {
    newValue: '123 Main St, Vancouver, BC V6B 1A1',
    cardValue: '',
    baseline: '',
  });

  assert.strictEqual(d.action, 'fill');
  assert.strictEqual(d.value, '123 Main St, Vancouver, BC V6B 1A1');
});

test('planField: mailingAddress with no stored baseline + a different card address → conflict (defer)', () => {
  const d = wb.planField('mailingAddress', {
    newValue: '123 Main St, Vancouver, BC V6B 1A1',
    cardValue: '9 Old Rd, Reno, NV 89501',
    baseline: '',
  });

  assert.strictEqual(d.action, 'conflict');
});

test('planField: mailingAddress overwrites when the card still holds the stored baseline', () => {
  const d = wb.planField('mailingAddress', {
    newValue: '123 Main St, Vancouver, BC V6B 1A1',
    cardValue: '9 Old Rd, Reno, NV 89501',
    baseline: '9 Old Rd, Reno, NV 89501',
  });

  assert.strictEqual(d.action, 'write');
  assert.strictEqual(d.value, '123 Main St, Vancouver, BC V6B 1A1');
  assert.strictEqual(d.previous, '9 Old Rd, Reno, NV 89501');
});

// ── selectCandidates ───────────────────────────────────────────────────────────────────────────────

test('selectCandidates: picks people with a handled edit newer than their watermark + an anchor', () => {
  const people = [
    { id: 'fresh', manualEdits: { phone: 200 }, contactsId: 'c1' },
    { id: 'stale', manualEdits: { phone: 50 }, contactsId: 'c2' },
    { id: 'noanchor', manualEdits: { name: 200 }, contactsId: null },
    { id: 'unhandled', manualEdits: { contactNote: 999 }, contactsId: 'c4' },
    { id: 'addr', manualEdits: { mailingAddress: 200 }, contactsId: 'c5' },
  ];
  const watermarks = { fresh: { at: 100 }, stale: { at: 100 } };

  const { candidates, noAnchor } = wb.selectCandidates(people, watermarks);

  assert.deepStrictEqual(candidates.map((p) => p.id), ['fresh', 'addr']);
  assert.deepStrictEqual(noAnchor.map((p) => p.id), ['noanchor']);
});

// ── runWriteback ───────────────────────────────────────────────────────────────────────────────────

// Minimal in-memory replacement for lib/contactsWritebackState.
function fakeState(watermarks = {}) {
  const store = { enabled: true, authStatus: 'authorized', watermarks: JSON.parse(JSON.stringify(watermarks)) };
  return {
    load: () => JSON.parse(JSON.stringify(store)),
    advanceWatermark: (personId, at, baseline) => {
      const prev = store.watermarks[personId] || { at: 0, baseline: {} };
      store.watermarks[personId] = {
        at: Math.max(prev.at || 0, Number(at) || 0),
        baseline: { ...prev.baseline, ...(baseline || {}) },
      };
    },
    _store: store,
  };
}

test('runWriteback: pushes a safe overwrite and advances the watermark + baseline', async () => {
  const state = fakeState();
  const calls = [];
  const writeContact = async (fields) => {
    calls.push(fields);
    return { ok: true, updated: ['phone'] };
  };

  const result = await wb.runWriteback({
    people: [{ id: 'p1', phone: '+14155552222', manualEdits: { phone: 200 }, contactsId: 'card1' }],
    cardsById: { card1: { phone: '+14155551111' } },
    importedBaselineByPerson: { p1: { phone: '+14155551111' } },
    state,
    writeContact,
  });

  assert.strictEqual(result.updated, 1);
  assert.strictEqual(calls.length, 1);
  assert.deepStrictEqual(calls[0], {
    contactId: 'card1',
    phone: { value: '+14155552222', previous: '+14155551111' },
  });
  const wm = state._store.watermarks.p1;
  assert.strictEqual(wm.at, 200);
  assert.strictEqual(wm.baseline.phone, '+14155552222');
});

test('runWriteback: fills an empty card mailing address, mapping mailingAddress → address for the bridge', async () => {
  const state = fakeState();
  const calls = [];
  const writeContact = async (fields) => {
    calls.push(fields);
    return { ok: true, updated: ['address'] };
  };

  const result = await wb.runWriteback({
    people: [
      {
        id: 'p1',
        mailingAddress: '123 Main St, Vancouver, BC V6B 1A1',
        manualEdits: { mailingAddress: 200 },
        contactsId: 'card1',
      },
    ],
    cardsById: { card1: { mailingAddress: '' } }, // card has no postal address yet
    state,
    writeContact,
  });

  assert.strictEqual(result.updated, 1);
  assert.strictEqual(calls.length, 1);
  assert.deepStrictEqual(calls[0], {
    contactId: 'card1',
    address: { value: '123 Main St, Vancouver, BC V6B 1A1' },
  });
  const wm = state._store.watermarks.p1;
  assert.strictEqual(wm.at, 200);
  assert.strictEqual(wm.baseline.mailingAddress, '123 Main St, Vancouver, BC V6B 1A1');
});

test('runWriteback: a manually-edited address overwrites a differing card + advances the baseline', async () => {
  // Reported bug: after an earlier successful address write, a re-edit found the card holding a
  // different (previously-written) value with an empty baseline and stalled in "needs review". A
  // manual edit with write-back enabled is the user's explicit instruction, so it now WRITES.
  const state = fakeState();
  const calls = [];
  const writeContact = async (fields) => {
    calls.push(fields);
    return { ok: true, updated: ['address'] };
  };

  const result = await wb.runWriteback({
    people: [
      {
        id: 'p1',
        mailingAddress: '123 Main St, Vancouver, BC V6B 1A1',
        manualEdits: { mailingAddress: 200 },
        contactsId: 'card1',
      },
    ],
    cardsById: { card1: { mailingAddress: '9 Old Rd, Reno, NV 89501' } }, // differs, no baseline
    state,
    writeContact,
  });

  assert.strictEqual(result.updated, 1);
  assert.strictEqual(result.needsReview, 0);
  assert.deepStrictEqual(calls[0], {
    contactId: 'card1',
    address: { value: '123 Main St, Vancouver, BC V6B 1A1', previous: '9 Old Rd, Reno, NV 89501' },
  });
  // The written value becomes the new baseline so a later edit reconciles cleanly.
  assert.strictEqual(state._store.watermarks.p1.baseline.mailingAddress, '123 Main St, Vancouver, BC V6B 1A1');
});

test('runWriteback: a person without a contacts-id anchor is skipped, never written', async () => {
  const state = fakeState();
  let wrote = false;
  const writeContact = async () => {
    wrote = true;
    return { ok: true };
  };

  const result = await wb.runWriteback({
    people: [{ id: 'p1', phone: '+14155552222', manualEdits: { phone: 200 }, contactsId: null }],
    cardsById: {},
    state,
    writeContact,
  });

  assert.strictEqual(result.noAnchor, 1);
  assert.strictEqual(result.updated, 0);
  assert.strictEqual(wrote, false);
});

test('runWriteback: a manually-edited phone overwrites an externally-changed card value', async () => {
  const state = fakeState();
  const calls = [];
  const writeContact = async (fields) => {
    calls.push(fields);
    return { ok: true, updated: ['phone'] };
  };

  const result = await wb.runWriteback({
    people: [{ id: 'p1', phone: '+14155552222', manualEdits: { phone: 200 }, contactsId: 'card1' }],
    cardsById: { card1: { phone: '+14155559999' } }, // changed externally, differs from baseline
    importedBaselineByPerson: { p1: { phone: '+14155551111' } },
    state,
    writeContact,
  });

  // The user manually set this phone in Dunbar with write-back on → their value wins the divergence.
  assert.strictEqual(result.updated, 1);
  assert.strictEqual(result.needsReview, 0);
  assert.deepStrictEqual(calls[0], {
    contactId: 'card1',
    phone: { value: '+14155552222', previous: '+14155559999' },
  });
});

test('runWriteback: a write FAILURE does not advance the watermark (retried next run)', async () => {
  const state = fakeState();
  const writeContact = async () => ({ ok: false, code: 'save-failed', error: 'boom' });

  const result = await wb.runWriteback({
    people: [{ id: 'p1', phone: '+14155552222', manualEdits: { phone: 200 }, contactsId: 'card1' }],
    cardsById: { card1: { phone: '+14155551111' } },
    importedBaselineByPerson: { p1: { phone: '+14155551111' } },
    state,
    writeContact,
  });

  assert.strictEqual(result.failed, 1);
  assert.strictEqual(state._store.watermarks.p1, undefined, 'watermark not advanced on failure');
});

// ── collect (per-person scoping) ────────────────────────────────────────────────────────────────

// Tiny in-memory appdb whose `handle` routes the three collect reads and honours the `= ?` filters by
// param, so the per-person scoping (id = ? / person_id = ?) is exercised end-to-end without SQLite.
function fakeAppdb() {
  const peopleRows = [
    { id: 'p1', name: 'Ann', phone: '111', email: '', mailing_address: '', manual_edited_at: JSON.stringify({ phone: 200 }) },
    { id: 'p2', name: 'Bob', phone: '222', email: '', mailing_address: '', manual_edited_at: JSON.stringify({ name: 200 }) },
  ];
  const anchorRows = [
    { person_id: 'p1', normalized_key: 'card1' },
    { person_id: 'p2', normalized_key: 'card2' },
  ];
  const primaryRows = [{ person_id: 'p1', kind: 'phone', value: '111' }];
  const calls = [];
  return {
    calls,
    handle({ sql, params }) {
      calls.push({ sql, params });
      const filterByFirstParam = (rows, field) =>
        /= \?/.test(sql) ? rows.filter((r) => r[field] === params[0]) : rows;
      if (/FROM people/.test(sql)) return { rows: filterByFirstParam(peopleRows, 'id') };
      if (/contacts-id/.test(sql)) return { rows: filterByFirstParam(anchorRows, 'person_id') };
      return { rows: filterByFirstParam(primaryRows, 'person_id') };
    },
  };
}

test('collect: scoped to a single personId returns only that person + their anchor', () => {
  const appdb = fakeAppdb();

  const { people } = wb.collect(appdb, { personId: 'p1' });

  assert.strictEqual(people.length, 1);
  assert.strictEqual(people[0].id, 'p1');
  assert.strictEqual(people[0].contactsId, 'card1');
  // Every scoped read passed the personId as its bound parameter.
  assert.ok(appdb.calls.every((c) => Array.isArray(c.params) && c.params[0] === 'p1'));
});

test('collect: unscoped (full run) returns every edited person', () => {
  const appdb = fakeAppdb();

  const { people } = wb.collect(appdb);

  assert.deepStrictEqual(people.map((p) => p.id).sort(), ['p1', 'p2']);
  // No bound parameters on the full-table reads.
  assert.ok(appdb.calls.every((c) => Array.isArray(c.params) && c.params.length === 0));
});

test('runWriteback: an already-in-sync card advances the watermark without any write', async () => {
  const state = fakeState();
  let wrote = false;
  const writeContact = async () => {
    wrote = true;
    return { ok: true };
  };

  const result = await wb.runWriteback({
    people: [{ id: 'p1', phone: '+14155552222', manualEdits: { phone: 200 }, contactsId: 'card1' }],
    cardsById: { card1: { phone: '+14155552222' } }, // already matches Dunbar
    state,
    writeContact,
  });

  assert.strictEqual(wrote, false);
  assert.strictEqual(result.synced, 1);
  assert.strictEqual(state._store.watermarks.p1.at, 200);
});
