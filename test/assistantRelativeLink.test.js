'use strict';

// LINKING a family row's relative to an existing person, end to end through the two DOM-free layers
// the desktop review list is built on:
//
//   renderer/assistantReview.js  — WHO the relative is (a picked friend, else the typed name), what
//                                  the row's note says, and the accept payload it produces.
//   lib/assistantJob.js planApply — how that payload becomes the write bridge's `addRelationships`
//                                  input, and which rows it refuses outright.
//
// The capability being guarded: the Assistant used to write a family row as free text and nothing
// else, so "Sharam's wife Skies" left Skies nowhere. A linked row goes through
// repository.linkRelationship, which writes the RECIPROCAL pair — Skies on Sharam's card, Sharam on
// hers. Typing a name still does exactly what it always did.

const test = require('node:test');
const assert = require('node:assert');

const {
  resolveRelativeIdentity,
  planRowAccept,
  describeRowNote,
  describeWriteConsequence,
  acceptCorrectedSuggestion,
  createContactTarget,
} = require('../renderer/assistantReview');
const job = require('../lib/assistantJob');

const WORDS = ['kiddo', 'mom', 'dad', 'child', 'wife'];

const familyFinding = (over = {}) => ({
  id: 'f1', kind: 'family', name: 'kiddo', relationship: 'child', namePlaceholder: true, ...over,
});

/** The findingById map planApply reads. */
const byId = (...findings) => new Map(findings.map((f) => [f.id, f]));

// ── who the relative is ───────────────────────────────────────────────────────────────────────────

test('resolveRelativeIdentity: no pick falls through to the typed name, unchanged', () => {
  const finding = familyFinding();

  assert.deepEqual(
    resolveRelativeIdentity(finding, { typed: 'Rufus', words: WORDS }),
    { name: 'Rufus', model: 'kiddo', valid: true, changed: true, blocked: null, linked: false, personId: null },
  );
  // A placeholder row with nothing typed is still blocked, and a role word is still refused.
  assert.equal(resolveRelativeIdentity(finding, { typed: '', words: WORDS }).blocked, 'empty');
  assert.equal(resolveRelativeIdentity(finding, { typed: 'kiddo', words: WORDS }).blocked, 'placeholder');
});

test('resolveRelativeIdentity: a picked friend supplies the name a "needs a name" row was missing', () => {
  const state = resolveRelativeIdentity(familyFinding(), {
    typed: 'kid', // half-typed and unusable on its own
    link: { personId: 'p2', name: 'Rufus Bell' },
    words: WORDS,
  });

  assert.equal(state.valid, true, 'a link satisfies the name requirement');
  assert.equal(state.linked, true);
  assert.equal(state.personId, 'p2');
  assert.equal(state.name, 'Rufus Bell', 'the picked person\'s name, not the half-typed text');
  assert.equal(state.changed, true);
});

test('resolveRelativeIdentity: a linked friend is exempt from the role-word refusal', () => {
  // The placeholder vocabulary exists to stop "mom" being recorded as a relative. A person record IS
  // a person, so a friend genuinely stored as "Mom" links fine.
  const state = resolveRelativeIdentity(familyFinding(), {
    link: { personId: 'p2', name: 'Mom' },
    words: WORDS,
  });

  assert.equal(state.valid, true);
  assert.equal(state.blocked, null);
});

test('resolveRelativeIdentity: picking the contact THEMSELVES is blocked, matching linkRelationship', () => {
  const state = resolveRelativeIdentity(familyFinding(), {
    link: { personId: 'p1', name: 'Sharam Rafaziti' },
    contactPersonId: 'p1',
    words: WORDS,
  });

  assert.equal(state.valid, false);
  assert.equal(state.blocked, 'self');
  assert.equal(state.linked, true, 'still a link — the reviewer named someone, just the wrong someone');
});

test('resolveRelativeIdentity: a link that matches the model\'s own name corrected nothing', () => {
  const state = resolveRelativeIdentity(familyFinding({ name: 'Sewari', namePlaceholder: false }), {
    link: { personId: 'p2', name: 'Sewari' },
    words: WORDS,
  });

  assert.equal(state.changed, false);
});

// ── what the row says it will do ──────────────────────────────────────────────────────────────────

test('describeWriteConsequence: a linked row states the TWO-SIDED write', () => {
  const clause = describeWriteConsequence(familyFinding(), {
    name: 'Rufus', relationship: 'son', linked: true, linkLabel: 'Child',
  });

  // The label named is the one it is STORED as, not the word in the dropdown — a link is filed in the
  // app's vocabulary because that is what the reciprocal row is derived from.
  assert.match(clause, /links Rufus as their Child/);
  assert.match(clause, /adds this contact to Rufus’s card/, 'the reciprocal row must be stated');
});

test('describeWriteConsequence: the owner\'s own card reads in the second person', () => {
  const clause = describeWriteConsequence(familyFinding(), {
    owner: true, name: 'Rufus', relationship: 'son', linked: true, linkLabel: 'Child',
  });

  assert.equal(clause, 'links Rufus as your Child, and adds you to their card');
});

test('describeWriteConsequence: a linked row never claims to write a birthday', () => {
  const clause = describeWriteConsequence(familyFinding(), {
    name: 'Rufus',
    relationship: 'son',
    linked: true,
    linkLabel: 'Child',
    birthday: { valid: true, birthday: { month: 3, day: 2, year: null } },
  });

  assert.doesNotMatch(clause, /born/);
});

test('describeRowNote: a self-link says what to do about it', () => {
  const note = describeRowNote(familyFinding(), {
    relationship: 'child',
    name: { name: 'Sharam', valid: false, blocked: 'self', linked: true, personId: 'p1' },
  });

  assert.equal(note.blocked, true);
  assert.match(note.text, /can’t be their own relative/i);
  assert.match(note.text, /pick a different friend/i);
});

test('describeRowNote: a linked row is acceptable and says so', () => {
  const note = describeRowNote(familyFinding(), {
    relationship: 'child',
    linkLabel: 'Child',
    name: { name: 'Rufus', valid: true, changed: true, blocked: null, linked: true, personId: 'p2' },
  });

  assert.equal(note.blocked, false);
  assert.match(note.text, /^Accept links Rufus as their Child/);
});

test('describeRowNote: a relationship the app can\'t link blocks the row, with a way out', () => {
  // The app stores linked pairs in ten labels and derives the other card's row from them. An in-law
  // isn't one of them, so there is no reciprocal row to write — better to say so than to file the
  // relationship as something the reviewer didn't choose.
  const note = describeRowNote(familyFinding({ relationship: 'in-law' }), {
    relationship: 'in-law',
    linkLabel: null,
    name: { name: 'Rufus', valid: true, changed: true, blocked: null, linked: true, personId: 'p2' },
  });

  assert.equal(note.blocked, true);
  assert.match(note.text, /can’t link an in-law/);
  assert.match(note.text, /clear the friend and type the name instead/);
});

// ── the payload ───────────────────────────────────────────────────────────────────────────────────

function planLinked(over = {}) {
  const target = createContactTarget({ handle: '+1555', personId: 'p1', matched: true, personName: 'Sharam' });
  return planRowAccept(target, {
    ids: ['f1'],
    relationship: 'child',
    modelRelationship: 'child',
    finding: familyFinding(),
    name: { name: 'Rufus Bell', model: 'kiddo', valid: true, changed: true, linked: true, personId: 'p2', blocked: null },
    ...over,
  });
}

test('planRowAccept: a linked row sends linkOverrides AND the name it resolved to', () => {
  const plan = planLinked();

  assert.equal(plan.ok, true);
  const contact = plan.payload.contacts[0];
  assert.deepEqual(contact.linkOverrides, { f1: 'p2' });
  assert.deepEqual(contact.nameOverrides, { f1: 'Rufus Bell' });
});

test('planRowAccept: a linked row drops the birthday — the relative has a card of their own', () => {
  const plan = planLinked({ birthday: { valid: true, birthday: { month: 3, day: 2, year: null } } });

  assert.deepEqual(plan.payload.contacts[0].birthdayOverrides, {});
});

test('planRowAccept: a TYPED row states "no link" explicitly and keeps its birthday', () => {
  const target = createContactTarget({ handle: '+1555', personId: 'p1', matched: true });
  const plan = planRowAccept(target, {
    ids: ['f1'],
    relationship: 'child',
    modelRelationship: 'child',
    finding: familyFinding(),
    name: { name: 'Rufus', model: 'kiddo', valid: true, changed: true, linked: false, personId: null, blocked: null },
    birthday: { valid: true, birthday: { month: 3, day: 2, year: null } },
  });

  // '' rather than an absent key: planApply falls back to a sign-off finding's own certain subject
  // when a payload says NOTHING about a finding, so a reviewed row has to say "free text" out loud or
  // typing over a pre-selected friend would be silently ignored.
  assert.deepEqual(plan.payload.contacts[0].linkOverrides, { f1: '' });
  assert.deepEqual(plan.payload.contacts[0].birthdayOverrides, { f1: { month: 3, day: 2, year: null } });
});

test('planRowAccept: a BIRTHDAY row sends no linkOverrides key at all', () => {
  const target = createContactTarget({ handle: '+1555', personId: 'p1', matched: true });
  const plan = planRowAccept(target, {
    ids: ['b1'],
    finding: { id: 'b1', kind: 'birthday', person: 'Rufus', date: 'March 2', md: '3-2' },
  });

  assert.deepEqual(plan.payload.contacts[0].linkOverrides, {});
});

test('planRowAccept: a self-link is refused with its own reason, not "enter a name"', () => {
  const plan = planLinked({
    name: { name: 'Sharam', model: 'kiddo', valid: false, changed: true, linked: true, personId: 'p1', blocked: 'self' },
  });

  assert.deepEqual(plan, { ok: false, reason: 'selfLink' });
});

test('planRowAccept: a link keyed across every finding the row folded in', () => {
  const plan = planLinked({ ids: ['f1', 'f2'] });

  assert.deepEqual(plan.payload.contacts[0].linkOverrides, { f1: 'p2', f2: 'p2' });
});

// ── whether a link counts as a CORRECTION worth suppressing ───────────────────────────────────────

test('acceptCorrectedSuggestion: linking to a DIFFERENTLY-named person is a correction', () => {
  // Same defect class as retyping the name: the model said "kiddo · child" and it will say it again
  // on the next scan, so the phrasing earns a rejection.
  assert.equal(acceptCorrectedSuggestion(planLinked().payload), true);
});

test('acceptCorrectedSuggestion: linking to the person the model NAMED correctly is not', () => {
  // Nothing was corrected — a right answer was enriched into a link. Recording a rejection would
  // suppress a suggestion that was true; suppressKnownFindings already covers the repeat.
  const plan = planLinked({
    finding: familyFinding({ name: 'Sewari', namePlaceholder: false }),
    name: { name: 'Sewari', model: 'Sewari', valid: true, changed: false, linked: true, personId: 'p2', blocked: null },
  });

  assert.equal(acceptCorrectedSuggestion(plan.payload), false);
});

// ── planApply: payload → the write bridge's input ────────────────────────────────────────────────

test('planApply: a linkOverride becomes relatedPersonId on the addRelationships item', () => {
  const finding = familyFinding();
  const { intents, invalid } = job.planApply(byId(finding), {
    contacts: [{
      handle: '+1555',
      personId: 'p1',
      acceptedFindingIds: ['f1'],
      nameOverrides: { f1: 'Rufus Bell' },
      linkOverrides: { f1: 'p2' },
    }],
  });

  assert.deepEqual(invalid, []);
  assert.equal(intents.length, 1);
  assert.equal(intents[0].op, 'addRelationships');
  assert.deepEqual(intents[0].input, {
    id: 'p1',
    relationships: [{ name: 'Rufus Bell', relationship: 'Child', source: 'assistant', relatedPersonId: 'p2' }],
  });
});

// ── the vocabulary a LINK is stored in ───────────────────────────────────────────────────────────

test('planApply: a linked row is filed under the app label, so the reciprocal row is meaningful', () => {
  // repository.linkRelationship derives the OTHER card's row with reverseRelationship, which knows
  // only the app's ten labels and degrades anything else to 'Other'. Writing "wife" verbatim would
  // therefore put "Sharam · Other" on Skies's card — the half of the write linking exists for.
  const finding = familyFinding({ name: 'Skies', namePlaceholder: false, relationship: 'wife' });
  const { intents } = job.planApply(byId(finding), {
    contacts: [{ handle: '+1555', personId: 'p1', acceptedFindingIds: ['f1'], linkOverrides: { f1: 'p2' } }],
  });

  assert.equal(intents[0].input.relationships[0].relationship, 'Partner/Spouse');
});

test('planApply: an UNLINKED row keeps the reviewer\'s own gendered word', () => {
  const finding = familyFinding({ name: 'Skies', namePlaceholder: false, relationship: 'wife' });
  const { intents } = job.planApply(byId(finding), {
    contacts: [{ handle: '+1555', personId: 'p1', acceptedFindingIds: ['f1'] }],
  });

  assert.equal(intents[0].input.relationships[0].relationship, 'wife');
});

test('planApply: a relationship with no app label refuses the LINK rather than downgrading it', () => {
  const finding = familyFinding({ name: 'Sam', namePlaceholder: false, relationship: 'in-law' });
  const { intents, invalid } = job.planApply(byId(finding), {
    contacts: [{ handle: '+1555', personId: 'p1', acceptedFindingIds: ['f1'], linkOverrides: { f1: 'p2' } }],
  });

  assert.deepEqual(intents, []);
  assert.match(invalid[0].reason, /can’t be linked/);
});

test('planApply: a link satisfies a namePlaceholder row even with no name override', () => {
  // The bridge takes the linked person's stored name for the row it writes, so the model's role word
  // never reaches the database — which is the whole reason the placeholder refusal exists.
  const finding = familyFinding();
  const { intents, invalid } = job.planApply(byId(finding), {
    contacts: [{ handle: '+1555', personId: 'p1', acceptedFindingIds: ['f1'], linkOverrides: { f1: 'p2' } }],
  });

  assert.deepEqual(invalid, []);
  assert.equal(intents[0].input.relationships[0].relatedPersonId, 'p2');
});

test('planApply: a linked row carries no birthday, even when the finding had one', () => {
  const finding = familyFinding({ name: 'Skies', namePlaceholder: false, birthday: 'March 2' });
  const { intents } = job.planApply(byId(finding), {
    contacts: [{
      handle: '+1555',
      personId: 'p1',
      acceptedFindingIds: ['f1'],
      linkOverrides: { f1: 'p2' },
      birthdayOverrides: { f1: { month: 4, day: 5 } },
    }],
  });

  assert.equal('birthday' in intents[0].input.relationships[0], false);
});

test('planApply: refuses a self-link before it can reach the bridge', () => {
  const finding = familyFinding({ name: 'Sharam', namePlaceholder: false });
  const { intents, invalid } = job.planApply(byId(finding), {
    contacts: [{ handle: '+1555', personId: 'p1', acceptedFindingIds: ['f1'], linkOverrides: { f1: 'p1' } }],
  });

  assert.deepEqual(intents, []);
  assert.equal(invalid.length, 1);
  assert.equal(invalid[0].status, 'invalid');
  assert.match(invalid[0].reason, /their own relative/);
});

// ── the owner's own card ─────────────────────────────────────────────────────────────────────────

test('planApply: a link on a DESIGNATED You card targets the real self person', () => {
  const finding = familyFinding({ name: 'Skies', namePlaceholder: false, relationship: 'wife' });
  const { intents } = job.planApply(byId(finding), {
    contacts: [{
      handle: 'me/unknown', personId: 'self_real', acceptedFindingIds: ['f1'], linkOverrides: { f1: 'p2' },
    }],
  });

  assert.equal(intents[0].input.id, 'self_real');
  assert.equal(intents[0].input.relationships[0].relatedPersonId, 'p2');
});

test('planApply: linking the You card to the user\'s OWN person is a self-link', () => {
  const finding = familyFinding({ name: 'Skies', namePlaceholder: false, relationship: 'wife' });
  const { intents, invalid } = job.planApply(byId(finding), {
    contacts: [{
      handle: 'me/unknown',
      personId: 'self_real',
      acceptedFindingIds: ['f1'],
      linkOverrides: { f1: 'self_real' },
    }],
  });

  assert.deepEqual(intents, []);
  assert.match(invalid[0].reason, /their own relative/);
});

test('planApply: an UNDESIGNATED You card still refuses the whole write, link or not', () => {
  // The synthetic id has no `people` row, so BOTH ends of a link would be anchored to nothing. The
  // pre-existing refusal must not be routed around by the linking branch.
  const finding = familyFinding({ name: 'Skies', namePlaceholder: false, relationship: 'wife' });
  const { intents } = job.planApply(byId(finding), {
    contacts: [{
      handle: 'me/unknown',
      personId: job.SELF_PROFILE_PERSON_ID,
      acceptedFindingIds: ['f1'],
      linkOverrides: { f1: 'p2' },
    }],
  });

  assert.equal(intents[0].input.id, job.SELF_PROFILE_PERSON_ID, 'executeApply is what refuses it');
  assert.match(job.NO_SELF_PERSON_REASON, /open Profile/);
});

test('planApply: the synthetic self id is NOT a link target', () => {
  // SELF_PROFILE_PERSON_ID has no `people` row behind it, so a link to it would be invisible forever.
  // It falls back to the ordinary path, where the placeholder refusal then catches the role word.
  const finding = familyFinding();
  const { intents, invalid } = job.planApply(byId(finding), {
    contacts: [{
      handle: '+1555',
      personId: 'p1',
      acceptedFindingIds: ['f1'],
      linkOverrides: { f1: job.SELF_PROFILE_PERSON_ID },
    }],
  });

  assert.deepEqual(intents, []);
  assert.match(invalid[0].reason, /a real name is required/);
});

test('planApply: an unlinked row is written exactly as it always was', () => {
  const finding = familyFinding({ name: 'Skies', namePlaceholder: false });
  const { intents } = job.planApply(byId(finding), {
    contacts: [{
      handle: '+1555',
      personId: 'p1',
      acceptedFindingIds: ['f1'],
      birthdayOverrides: { f1: { month: 4, day: 5 } },
    }],
  });

  assert.deepEqual(intents[0].input.relationships[0], {
    name: 'Skies',
    relationship: 'child',
    source: 'assistant',
    birthday: { month: 4, day: 5, year: null },
  });
});

test('planApply: linked and typed rows coexist in ONE contact\'s write', () => {
  const linked = familyFinding({ id: 'f1', name: 'Skies', namePlaceholder: false, relationship: 'wife' });
  const typed = familyFinding({ id: 'f2', name: 'Gibby', namePlaceholder: false, relationship: 'dad' });
  const { intents } = job.planApply(byId(linked, typed), {
    contacts: [{
      handle: '+1555',
      personId: 'p1',
      acceptedFindingIds: ['f1', 'f2'],
      linkOverrides: { f1: 'p2' },
    }],
  });

  assert.deepEqual(intents[0].input.relationships, [
    { name: 'Skies', relationship: 'Partner/Spouse', source: 'assistant', relatedPersonId: 'p2' },
    { name: 'Gibby', relationship: 'dad', source: 'assistant' },
  ]);
  assert.deepEqual(intents[0].findingIds, ['f1', 'f2'], 'per-finding outcomes still map by index');
});

test('planApply: a link on a create-as-new contact waits for the created id', () => {
  // The forward row lands on the person the create makes; the LINK target is independent of it.
  const finding = familyFinding({ name: 'Skies', namePlaceholder: false });
  const { intents } = job.planApply(byId(finding), {
    contacts: [{
      handle: '+1555',
      personId: null,
      createAsNew: true,
      newPerson: { name: 'Sharam' },
      acceptedFindingIds: ['f1'],
      linkOverrides: { f1: 'p2' },
    }],
  });

  assert.equal(intents[0].op, 'create');
  assert.equal(intents[1].input.id, null, 'threaded by executeApply once the create returns');
  assert.equal(intents[1].input.relationships[0].relatedPersonId, 'p2');
});
