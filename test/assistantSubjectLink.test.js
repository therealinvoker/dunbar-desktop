'use strict';

// CARRYING THE KNOWN PERSON THROUGH, from the message that produced a family finding all the way to
// the write — the second half of the Rick Holmes bug.
//
// The sign-off pipeline already got the hard part right: an inbound iMessage from contact Rick Holmes
// ending "Uncle Rick." became "Rick Holmes is your uncle" on the You card (see
// assistantSignoffPipeline.test.js). But accepting it wrote the string "Rick Holmes" while the visible
// `Rick Holmes` person whose own thread produced the finding — whose id the pipeline was holding the
// whole time — went unused. The row rendered as plain text, opened nothing, and Rick's card never
// learned he has a nephew.
//
// Two answers, with deliberately different force:
//   • the SIGN-OFF subject is CERTAIN (it is the sender), so it links on accept with or without a
//     reviewer, including on the auto-apply pass;
//   • a name that matches exactly ONE visible person is INFERRED, so it is only ever OFFERED — the
//     review row opens with it pre-selected in the friend picker and planApply will not act on it
//     alone.

const test = require('node:test');
const assert = require('node:assert');

const guards = require('../lib/assistantGuards');
const {
  stageAggregate,
  buildContactIndex,
  planApply,
  peopleFromIndex,
} = require('../lib/assistantJob');
const { suggestedRelativeLink } = require('../renderer/assistantReview');

const RICK_HANDLE = '+15551230000';
const RICK_TEXT = 'Happy Birthday Ryan. Hope the year treats you well.\n\nUncle Rick.';
const SELF_ID = 'contact_33BBCB4E';

const OWNER = { displayName: 'Ryan Holmes', handles: ['+15559998888'], selfPersonId: SELF_ID };
const CONTACTS = [
  { personId: 'p_rick', name: 'Rick Holmes', values: [RICK_HANDLE] },
  { personId: SELF_ID, name: 'Ryan Holmes', values: ['+15559998888'] },
];

function rickRecord(extraction = { family: [] }, over = {}) {
  return {
    candidate: {
      id: 42, source: 'imessage', handle: RICK_HANDLE, date: '2024-12-30', is_from_me: 0,
      text: RICK_TEXT, ...over,
    },
    model: 'mlx',
    ok: true,
    extraction,
  };
}

/** Run the real pipeline and return the staged review contacts, keyed by handle. */
function stage(records, { owner = OWNER, contacts = CONTACTS } = {}) {
  const index = buildContactIndex(contacts);
  const aggregated = guards.aggregate(records, {
    resolveName: (handle) => {
      const hit = contacts.find((c) => (c.values || []).includes(handle));
      return hit ? hit.name : null;
    },
    owner,
  });
  return new Map(
    stageAggregate(aggregated, index, { providerCount: 1, owner }).map((c) => [c.handle, c]),
  );
}

/** The one owner-card family finding the sign-off produces. */
function ownerFinding(opts) {
  const you = stage([rickRecord()], opts).get(guards.OWNER_FINDING_HANDLE);
  return you ? you.findings.find((f) => f.kind === 'family') : null;
}

/** The findingById map planApply reads. */
const byId = (...findings) => new Map(findings.map((f) => [f.id, f]));

// ── 1. the sign-off subject: CERTAIN ──────────────────────────────────────────────────────────────

test('the sign-off finding carries the person id of the contact whose thread produced it', () => {
  const finding = ownerFinding();

  assert.strictEqual(finding.name, 'Rick Holmes');
  assert.strictEqual(finding.relationship, 'uncle');
  assert.strictEqual(finding.ownerRelation, true);
  // The whole fix: the identity was in hand when the finding was created, and now it survives.
  assert.strictEqual(finding.subjectPersonId, 'p_rick');
  assert.strictEqual(finding.subjectPersonName, 'Rick Holmes');
});

test('accepting it writes a LINK under the APP label, not the model’s word as free text', () => {
  const finding = ownerFinding();
  const { intents, invalid } = planApply(byId(finding), {
    contacts: [{ handle: guards.OWNER_FINDING_HANDLE, personId: SELF_ID, acceptedFindingIds: [finding.id] }],
  });

  assert.deepStrictEqual(invalid, []);
  assert.deepStrictEqual(intents, [{
    op: 'addRelationships',
    findingIds: [finding.id],
    contactTag: 'c0',
    input: {
      id: SELF_ID,
      relationships: [{
        name: 'Rick Holmes',
        // 'Aunt/Uncle', never 'uncle': repository.linkRelationship derives the reciprocal through
        // reverseRelationship, which knows only the app's ten labels and degrades the rest to 'Other'.
        // Writing 'uncle' verbatim would put "Ryan · Other" on Rick's card.
        relationship: 'Aunt/Uncle',
        source: 'assistant',
        relatedPersonId: 'p_rick',
      }],
    },
  }]);
});

test('the reviewer typing a name over the pre-selected friend retracts the link', () => {
  const finding = ownerFinding();
  const { intents } = planApply(byId(finding), {
    contacts: [{
      handle: guards.OWNER_FINDING_HANDLE,
      personId: SELF_ID,
      acceptedFindingIds: [finding.id],
      // What the card sends for a family row it did NOT link (see assistantReview.planRowAccept).
      linkOverrides: { [finding.id]: '' },
      nameOverrides: { [finding.id]: 'Rick Holmes Sr' },
    }],
  });

  const [item] = intents[0].input.relationships;
  assert.strictEqual(item.relatedPersonId, undefined, 'an explicit "no link" beats the finding');
  assert.strictEqual(item.name, 'Rick Holmes Sr');
  assert.strictEqual(item.relationship, 'uncle', 'free text keeps the reviewer’s own vocabulary');
});

test('the reviewer picking a DIFFERENT friend beats the finding’s own subject', () => {
  const finding = ownerFinding();
  const { intents } = planApply(byId(finding), {
    contacts: [{
      handle: guards.OWNER_FINDING_HANDLE,
      personId: SELF_ID,
      acceptedFindingIds: [finding.id],
      linkOverrides: { [finding.id]: 'p_other_rick' },
    }],
  });

  assert.strictEqual(intents[0].input.relationships[0].relatedPersonId, 'p_other_rick');
});

test('an unresolvable contact leaves the finding unlinked rather than guessing', () => {
  // Same sign-off, but the sender is not in the roster under that handle at all. The detector still
  // needs a resolved NAME to fire, so the finding exists; nothing identifies a person to link to.
  const contacts = [{ personId: SELF_ID, name: 'Ryan Holmes', values: ['+15559998888'] }];
  const index = buildContactIndex(contacts);
  const aggregated = guards.aggregate([rickRecord()], {
    resolveName: (h) => (h === RICK_HANDLE ? 'Rick Holmes' : null),
    owner: OWNER,
  });
  const you = stageAggregate(aggregated, index, { providerCount: 1, owner: OWNER })
    .find((c) => c.handle === guards.OWNER_FINDING_HANDLE);
  const finding = you.findings.find((f) => f.kind === 'family');

  assert.strictEqual(finding.subjectPersonId, undefined);
  assert.strictEqual(finding.nameMatchPersonId, undefined, 'no roster entry to match either');
});

test('the same sign-off signed by TWO different contacts links neither', () => {
  const second = rickRecord({ family: [] }, { id: 43, handle: '+15557770000' });
  const contacts = [
    ...CONTACTS,
    { personId: 'p_rick_two', name: 'Rick Holmes', values: ['+15557770000'] },
  ];
  const finding = ownerFinding({ contacts });
  const both = stage([rickRecord(), second], { contacts }).get(guards.OWNER_FINDING_HANDLE);
  const folded = both.findings.find((f) => f.kind === 'family');

  assert.ok(finding, 'the single-thread case still stages');
  assert.strictEqual(folded.sources.length, 2, 'one finding, two pieces of evidence');
  assert.strictEqual(folded.subjectPersonId, undefined, 'two candidate senders is not an identity');
  assert.strictEqual(folded.nameMatchPersonId, undefined, 'and the name is ambiguous too');
});

test('a relationship the app has no label for is never linked — it could not be written', () => {
  // Not reachable from the sign-off vocabulary, so exercised through the resolver's own contract:
  // an in-law has no app label, and linkRelationship would file the reciprocal as 'Other'.
  const contacts = [{ personId: 'p_sam', name: 'Sam Wilkins', values: ['+15551112222'] }];
  const index = buildContactIndex(contacts);
  const finding = { kind: 'family', name: 'Sam Wilkins', relationship: 'brother-in-law' };
  require('../lib/assistantJob').resolveFindingSubject(finding, {}, {
    index,
    nameIndex: require('../lib/personSearch').buildNameIndex(peopleFromIndex(index)),
    nameOf: () => 'Sam Wilkins',
    cardPersonId: null,
  });

  assert.strictEqual(finding.nameMatchPersonId, undefined);
});

// ── 2. a name that matches one person: OFFERED, never written unattended ──────────────────────────

/** A plain (non-sign-off) family finding on a contact's own card. */
function relativeFinding(name, { contacts, relationship = 'wife' } = {}) {
  const record = {
    candidate: {
      id: 7, source: 'imessage', handle: '+15554443333', date: '2025-02-02', is_from_me: 0,
      text: `Heading up the coast with my ${relationship} ${name} this weekend.`,
    },
    model: 'mlx',
    ok: true,
    extraction: { family: [{ name, relationship }] },
  };
  const staged = stage([record], { contacts });
  const card = staged.get('+15554443333');
  return card ? card.findings.find((f) => f.kind === 'family') : null;
}

const STEVE = { personId: 'p_steve', name: 'Steve Thorpe', values: ['+15554443333'] };

test('a FULL name matching exactly one visible person is offered as a name match', () => {
  const finding = relativeFinding('Dre Thorpe', {
    contacts: [STEVE, { personId: 'p_dre', name: 'Dre Thorpe', values: ['+15550001111'] }],
  });

  assert.strictEqual(finding.nameMatchPersonId, 'p_dre');
  assert.strictEqual(finding.nameMatchPersonName, 'Dre Thorpe');
  assert.strictEqual(finding.subjectPersonId, undefined, 'inferred, not certain');
});

test('a BARE FIRST NAME is never matched, however few people carry it', () => {
  // Exactly one person is called "luke" (a calendar row built from luke@cnbinnovation.com). That is a
  // fact about who has a one-word display name, not evidence that this relative is that Luke.
  const finding = relativeFinding('Luke', {
    contacts: [STEVE, { personId: 'cal_luke@x.com', name: 'luke', values: [] }],
    relationship: 'brother',
  });

  assert.strictEqual(finding.nameMatchPersonId, undefined);
});

test('two people sharing the name matches NOTHING — this roster is full of duplicates', () => {
  const finding = relativeFinding('Rick Singh', {
    contacts: [
      STEVE,
      { personId: 'p_a', name: 'Rick Singh', values: [] },
      { personId: 'p_b', name: 'Rick Singh', values: [] },
    ],
    relationship: 'cousin',
  });

  assert.strictEqual(finding.nameMatchPersonId, undefined);
});

test('the card’s OWN person is never the match — nobody is their own relative', () => {
  // Steve's card, and the relative named is Steve. linkRelationship refuses this outright.
  const finding = relativeFinding('Steve Thorpe', { contacts: [STEVE], relationship: 'cousin' });

  assert.strictEqual(finding ? finding.nameMatchPersonId : undefined, undefined);
});

test('planApply IGNORES a name match — an inferred identity is never written unattended', () => {
  const finding = relativeFinding('Dre Thorpe', {
    contacts: [STEVE, { personId: 'p_dre', name: 'Dre Thorpe', values: ['+15550001111'] }],
  });
  // No linkOverrides at all: the auto-apply pass, which has no review card to speak for it.
  const { intents } = planApply(byId(finding), {
    contacts: [{ handle: '+15554443333', personId: 'p_steve', acceptedFindingIds: [finding.id] }],
  });

  const [item] = intents[0].input.relationships;
  assert.strictEqual(item.relatedPersonId, undefined, 'free text, exactly as before');
  assert.strictEqual(item.relationship, 'wife');
});

// ── 3. what the review row shows ──────────────────────────────────────────────────────────────────

test('suggestedRelativeLink pre-selects the certain subject, then the name match, else nothing', () => {
  assert.deepStrictEqual(
    suggestedRelativeLink({ kind: 'family', name: 'Rick Holmes', subjectPersonId: 'p_rick', subjectPersonName: 'Rick Holmes' }),
    { personId: 'p_rick', name: 'Rick Holmes' },
  );
  assert.deepStrictEqual(
    suggestedRelativeLink({ kind: 'family', name: 'Dre', nameMatchPersonId: 'p_dre', nameMatchPersonName: 'Dre Thorpe' }),
    { personId: 'p_dre', name: 'Dre Thorpe' },
  );
  // A certain subject outranks a name match; neither means a plain name field.
  assert.deepStrictEqual(
    suggestedRelativeLink({
      kind: 'family', name: 'Rick', subjectPersonId: 'p_rick', subjectPersonName: 'Rick Holmes',
      nameMatchPersonId: 'p_other', nameMatchPersonName: 'Rick Other',
    }),
    { personId: 'p_rick', name: 'Rick Holmes' },
  );
  assert.strictEqual(suggestedRelativeLink({ kind: 'family', name: 'Ellie' }), null);
  assert.strictEqual(suggestedRelativeLink({ kind: 'birthday', subjectPersonId: 'p_rick' }), null);
  assert.strictEqual(suggestedRelativeLink(null), null);
});

// ── 4. the guards this must not weaken ────────────────────────────────────────────────────────────

test('the self-reference guard still drops "Uncle Rick · uncle" from Rick’s OWN card', () => {
  const byHandle = stage([rickRecord({ family: [{ name: 'Uncle Rick', relationship: 'uncle' }] })]);
  const rick = byHandle.get(RICK_HANDLE);

  assert.deepStrictEqual(
    rick ? (rick.findings || []).filter((f) => f.kind === 'family') : [],
    [],
    'a contact is never offered as their own relative',
  );
});

test('a namePlaceholder row is never matched against the roster — "kiddo" is not a name', () => {
  const record = {
    candidate: {
      id: 9, source: 'imessage', handle: '+15554443333', date: '2025-02-02', is_from_me: 0,
      text: 'Can’t talk about it till after the kiddo is born ha!',
    },
    model: 'mlx',
    ok: true,
    extraction: { family: [{ name: 'kiddo', relationship: 'child' }] },
  };
  const card = stage([record], {
    contacts: [STEVE, { personId: 'p_kiddo', name: 'Kiddo Jones', values: [] }],
  }).get('+15554443333');
  const finding = (card.findings || []).find((f) => f.kind === 'family');

  assert.strictEqual(finding.namePlaceholder, true);
  assert.strictEqual(finding.nameMatchPersonId, undefined);
  assert.strictEqual(finding.subjectPersonId, undefined);
});

test('the synthetic "you" sentinel is still never a link target', () => {
  // An owner with no designated self row resolves the card to the display-only 'you' id. planApply
  // refuses it as a relatedPersonId exactly as it always has.
  const finding = { id: 'f1', kind: 'family', name: 'Rick Holmes', relationship: 'uncle', subjectPersonId: 'you' };
  const { intents } = planApply(byId(finding), {
    contacts: [{ handle: guards.OWNER_FINDING_HANDLE, personId: SELF_ID, acceptedFindingIds: ['f1'] }],
  });

  assert.strictEqual(intents[0].input.relationships[0].relatedPersonId, undefined);
});
