'use strict';

// End-to-end (but still pure) tests for the Rick Holmes bug, driven through the REAL pipeline the
// Assistant uses: guards.aggregate → assistantJob.stageAggregate → the staged review contacts.
//
// The reported card was:
//     Rick Holmes · Matched · Name match · "Uncle Rick · Uncle"
//     "Happy Birthday Ryan … Uncle Rick."   iMessage · they mentioned · 2024-12-30
// which claims Rick Holmes's uncle is Rick Holmes. What should happen instead is a suggestion on the
// USER'S OWN "You" card: Rick Holmes is your uncle.

const test = require('node:test');
const assert = require('node:assert');

const guards = require('../lib/assistantGuards');
const {
  stageAggregate,
  buildContactIndex,
  SELF_PROFILE_PERSON_ID,
} = require('../lib/assistantJob');
const { findingRejectionSignature } = require('../lib/assistantRejections');

const RICK_HANDLE = '+15551230000';
const RICK_TEXT = [
  'Happy Birthday Ryan.',
  'Glad you have hit that 1/2 a century mark alive and well and with a beautiful family.',
  'And, from one adrenaline junky to another adrenaline junky, I hope you and your family',
  'are blessed even more as the years roll by.',
  'Uncle Rick.',
].join('\n');

const OWNER = { displayName: 'Ryan Holmes', handles: ['+15559998888'], selfPersonId: 'you' };
const CONTACTS = [{ personId: 'p_rick', name: 'Rick Holmes', values: [RICK_HANDLE] }];

/** One candidate + the extraction the model actually produced for the reported message. */
function rickRecord(extraction) {
  return {
    candidate: {
      id: 42,
      source: 'imessage',
      handle: RICK_HANDLE,
      date: '2024-12-30',
      is_from_me: 0,
      text: RICK_TEXT,
    },
    model: 'mlx',
    ok: true,
    extraction,
  };
}

/** Run the real pipeline and return the staged review contacts, keyed by handle for easy assertions. */
function stage(records, { owner = OWNER, contacts = CONTACTS } = {}) {
  const index = buildContactIndex(contacts);
  const aggregated = guards.aggregate(records, {
    resolveName: (handle) => {
      const hit = contacts.find((c) => c.values.includes(handle));
      return hit ? hit.name : null;
    },
    owner,
  });
  const staged = stageAggregate(aggregated, index, { providerCount: 1, owner });
  return new Map(staged.map((c) => [c.handle, c]));
}

// ---------------------------------------------------------------- failure 1: the self-loop
test('REGRESSION: "Uncle Rick · uncle" is never attached to contact Rick Holmes', () => {
  const byHandle = stage([rickRecord({ family: [{ name: 'Uncle Rick', relationship: 'uncle' }] })]);
  const rick = byHandle.get(RICK_HANDLE);
  const selfLoop = rick
    ? (rick.findings || []).filter((f) => f.kind === 'family' && /rick/i.test(f.name))
    : [];
  assert.deepStrictEqual(selfLoop, [], 'a contact must never be offered as their own relative');
});

test('the self-loop is dropped however the model names the subject', () => {
  for (const name of ['Uncle Rick', 'Rick', 'Rick Holmes', 'uncle rick holmes']) {
    const byHandle = stage([rickRecord({ family: [{ name, relationship: 'uncle' }] })]);
    const rick = byHandle.get(RICK_HANDLE);
    assert.strictEqual(
      rick ? (rick.findings || []).some((f) => f.kind === 'family') : false,
      false,
      `subject "${name}" should not attach to Rick Holmes`,
    );
  }
});

test('a genuine same-first-name relative still reaches Rick’s card', () => {
  // "my son Rick" from Rick Holmes: a first-person possessive explicitly names a SECOND person who
  // shares the sender's first name. Suppressing this would be the over-correction we must avoid.
  const record = {
    candidate: {
      id: 7, source: 'imessage', handle: RICK_HANDLE, date: '2025-02-02', is_from_me: 0,
      text: 'Just got back from the lake with my son Rick, he had a blast.',
    },
    model: 'mlx',
    ok: true,
    extraction: { family: [{ name: 'Rick', relationship: 'son' }] },
  };
  const rick = stage([record]).get(RICK_HANDLE);
  assert.ok(rick, 'the contact card should exist');
  assert.deepStrictEqual(
    (rick.findings || []).map((f) => [f.name, f.relationship]),
    [['Rick', 'son']],
  );
});

// ---------------------------------------------------------------- failure 2: the owner suggestion
test('REGRESSION: the sign-off becomes "Rick Holmes · uncle" on the owner’s You card', () => {
  const byHandle = stage([rickRecord({ family: [{ name: 'Uncle Rick', relationship: 'uncle' }] })]);
  const you = byHandle.get(guards.OWNER_FINDING_HANDLE);

  assert.ok(you, 'an owner review card should have been staged');
  assert.strictEqual(you.isOwner, true);
  assert.strictEqual(you.personName, 'Ryan Holmes');
  // A non-null personId keeps apply on the fill-EXISTING path, so it can never spawn a new person.
  assert.strictEqual(you.personId, SELF_PROFILE_PERSON_ID);
  assert.strictEqual(you.matched, true);

  assert.strictEqual(you.findings.length, 1);
  const [finding] = you.findings;
  assert.strictEqual(finding.kind, 'family');
  assert.strictEqual(finding.name, 'Rick Holmes'); // the contact's real name, not "Uncle Rick"
  assert.strictEqual(finding.relationship, 'uncle'); // "Rick Holmes is your uncle"
  assert.strictEqual(finding.ownerRelation, true);
  // The evidence travels with it, so the reviewer sees the message that produced the claim.
  assert.strictEqual(finding.sources[0].text, RICK_TEXT);
  assert.strictEqual(finding.sources[0].is_from_me, 0);
});

test('the owner suggestion is emitted even when the model found nothing at all', () => {
  // Sign-off detection is deterministic text analysis, independent of the extraction model.
  const byHandle = stage([rickRecord({ family: [], birthdays: [] })]);
  const you = byHandle.get(guards.OWNER_FINDING_HANDLE);
  assert.ok(you);
  assert.deepStrictEqual(
    you.findings.map((f) => [f.name, f.relationship]),
    [['Rick Holmes', 'uncle']],
  );
});

test('the same sign-off across two messages folds into ONE owner suggestion', () => {
  const second = rickRecord({ family: [] });
  second.candidate.id = 43;
  second.candidate.date = '2025-12-30';
  const you = stage([rickRecord({ family: [] }), second]).get(guards.OWNER_FINDING_HANDLE);
  assert.strictEqual(you.findings.length, 1);
  assert.strictEqual(you.findings[0].sources.length, 2);
});

test('no owner suggestion when the user has no profile (there is no You card to attach to)', () => {
  const byHandle = stage([rickRecord({ family: [] })], { owner: { displayName: '', handles: [] } });
  assert.strictEqual(byHandle.has(guards.OWNER_FINDING_HANDLE), false);
});

test('no owner suggestion when the contact is unresolved (nothing binds the sign-off name)', () => {
  const byHandle = stage([rickRecord({ family: [] })], { contacts: [] });
  assert.strictEqual(byHandle.has(guards.OWNER_FINDING_HANDLE), false);
});

test('no owner suggestion from an outbound message the user sent', () => {
  const record = rickRecord({ family: [] });
  record.candidate.is_from_me = 1;
  assert.strictEqual(stage([record]).has(guards.OWNER_FINDING_HANDLE), false);
});

test('no owner suggestion from a third-party mention', () => {
  const record = rickRecord({ family: [] });
  record.candidate.text = 'My uncle Rick came by the shop today and asked about you.';
  assert.strictEqual(stage([record]).has(guards.OWNER_FINDING_HANDLE), false);
});

// ---------------------------------------------------------------- rejection signature stability
test('an owner-targeted finding gets a stable, distinct rejection signature', () => {
  const you = stage([rickRecord({ family: [] })]).get(guards.OWNER_FINDING_HANDLE);
  const signature = findingRejectionSignature(you, you.findings[0]);
  // Keyed on the owner's SELF person + the recommendation as shown, in the current (v2) namespace.
  assert.strictEqual(signature, 'v2|person:you|family|uncle|rick holmes');

  // Re-running the scan recomputes the identical signature, so a rejection keeps suppressing it.
  const again = stage([rickRecord({ family: [] })]).get(guards.OWNER_FINDING_HANDLE);
  assert.strictEqual(findingRejectionSignature(again, again.findings[0]), signature);

  // And it can't collide with the same relationship stated on the CONTACT's own card.
  const onContact = findingRejectionSignature(
    { personId: 'p_rick', handle: RICK_HANDLE },
    { kind: 'family', relationship: 'uncle', name: 'Rick Holmes' },
  );
  assert.notStrictEqual(onContact, signature);
});

// ---------------------------------------------------------------- co-existence with note-to-self
test('an owner suggestion shares the single You card with note-to-self findings', () => {
  const noteToSelf = {
    candidate: {
      id: 99, source: 'imessage', handle: 'me/unknown', date: '2025-03-01', is_from_me: 1,
      text: 'Reminder: Paola’s birthday is March 3',
    },
    model: 'mlx',
    ok: true,
    extraction: { birthdays: [{ person: 'Paola', date: 'March 3' }] },
  };
  const byHandle = stage([rickRecord({ family: [] }), noteToSelf]);
  const you = byHandle.get(guards.OWNER_FINDING_HANDLE);
  assert.ok(you);
  assert.strictEqual(you.isOwner, true);
  assert.deepStrictEqual(
    you.findings.map((f) => (f.kind === 'family' ? `${f.name}·${f.relationship}` : `${f.person}·${f.date}`)).sort(),
    ['Paola·March 3', 'Rick Holmes·uncle'],
  );
});
