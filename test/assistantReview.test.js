'use strict';

// Unit tests for renderer/assistantReview.js — the PURE decision behind melting an applied review card:
// which findings count as applied, whether a contact still has anything to review, whether it is fully
// applied, and the resulting review-list membership. No DOM/IPC is exercised (the UMD shim exports the
// API under node); the melt animation itself is CSS-driven and not asserted here.

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  CARD_MELT_MS,
  isFindingApplied,
  contactHasPendingFindings,
  isContactFullyApplied,
  selectReviewContacts,
  findingGroupKey,
  groupFindings,
  describeExtraSources,
  SELF_SENTINEL_PERSON_ID,
  reviewHeaderPersonId,
  isPlaceholderName,
  resolveFindingName,
  acceptCorrectedSuggestion,
  describeWriteConsequence,
  describeReplaceLabel,
  describeReplacePrompt,
  describeNamePrompt,
  describeRowNote,
  resolveFindingBirthday,
  parseBirthdayText,
  formatBirthday,
  describeBirthdayPrompt,
  createContactTarget,
  newPersonFromHandle,
  planRowAccept,
  summarizeRowResults,
  createAcceptLock,
} = require('../renderer/assistantReview');

const pending = (id) => ({ id });
const applied = (id) => ({ id, applyResult: { status: 'applied' } });
const skipped = (id) => ({ id, applyResult: { status: 'skipped' } });
const auto = (id) => ({ id, autoApplied: true });

test('isFindingApplied treats applyResult (any status) and autoApplied as applied', () => {
  assert.equal(isFindingApplied(applied('a')), true);
  assert.equal(isFindingApplied(skipped('a')), true);
  assert.equal(isFindingApplied(auto('a')), true);
  assert.equal(isFindingApplied(pending('a')), false);
  assert.equal(isFindingApplied(null), false);
});

test('contactHasPendingFindings is true when any finding is still unapplied', () => {
  assert.equal(contactHasPendingFindings({ findings: [applied('a'), pending('b')] }), true);
  assert.equal(contactHasPendingFindings({ findings: [pending('a')] }), true);
});

test('contactHasPendingFindings is false when all applied / no findings', () => {
  assert.equal(contactHasPendingFindings({ findings: [applied('a'), skipped('b')] }), false);
  assert.equal(contactHasPendingFindings({ findings: [] }), false);
  assert.equal(contactHasPendingFindings({}), false);
  assert.equal(contactHasPendingFindings(null), false);
});

test('isContactFullyApplied requires at least one finding, all applied', () => {
  assert.equal(isContactFullyApplied({ findings: [applied('a'), auto('b')] }), true);
  assert.equal(isContactFullyApplied({ findings: [applied('a'), pending('b')] }), false, 'partial is not fully applied');
  assert.equal(isContactFullyApplied({ findings: [] }), false, 'no findings is not "fully applied"');
  assert.equal(isContactFullyApplied(null), false);
});

test('selectReviewContacts keeps only contacts with something still to review, in order', () => {
  const contacts = [
    { handle: 'fully', findings: [applied('a')] },
    { handle: 'partial', findings: [applied('a'), pending('b')] },
    { handle: 'fresh', findings: [pending('a')] },
    { handle: 'empty', findings: [] },
  ];

  const kept = selectReviewContacts(contacts).map((c) => c.handle);

  assert.deepEqual(kept, ['partial', 'fresh']);
});

// The reported case: Grace Carter, "'Rufus' · child" applied beside a pending row, rendering the
// applied one as a "✓ Applied" line. A queue is outstanding work — dropping the contact was never
// enough, because a MIXED contact survives the contact-level filter with its applied rows intact.
test('selectReviewContacts drops applied FINDINGS from a contact that survives', () => {
  const contacts = [{
    handle: 'grace',
    findings: [applied('rufus'), auto('clinton'), pending('kids')],
  }];

  const [kept] = selectReviewContacts(contacts);

  assert.deepEqual(kept.findings.map((f) => f.id), ['kids']);
  assert.equal(kept.handle, 'grace', 'the rest of the contact is carried through');
});

// Both reasons a card can end up with nothing to show: every row applied, or its only rows refused
// upstream (a placeholder dropped at staging leaves the contact with an empty findings array).
test('a contact left with no renderable rows never reaches the list', () => {
  assert.deepEqual(selectReviewContacts([{ handle: 'all-applied', findings: [applied('a'), auto('b')] }]), []);
  assert.deepEqual(selectReviewContacts([{ handle: 'all-dropped', findings: [] }]), []);
});

test('selectReviewContacts never mutates its input and tolerates junk', () => {
  const contacts = [{ handle: 'a', findings: [applied('x'), pending('y')] }];
  const before = JSON.parse(JSON.stringify(contacts));

  const kept = selectReviewContacts(contacts);

  assert.deepEqual(contacts, before, 'the source contact keeps its applied finding');
  assert.equal(kept.length, 1);
  assert.notStrictEqual(kept[0], contacts[0], 'a filtered contact is a copy, never the original');
  assert.deepEqual(selectReviewContacts(null), []);
  assert.deepEqual(selectReviewContacts(undefined), []);
});

test('CARD_MELT_MS is a positive duration just above the CSS transition', () => {
  assert.ok(Number.isFinite(CARD_MELT_MS) && CARD_MELT_MS >= 220);
});

// ── grouping duplicate recommendations ───────────────────────────────────────────────────────────
// Main stamps every staged finding with the rejection signature it computed (one signature per
// distinct recommendation), so the list can render two findings that say the same thing as ONE row.
const staged = (id, signature, extra = {}) => ({ id, rejection: { signature }, ...extra });

test('groupFindings folds findings that share a rejection signature into one row', () => {
  const findings = [
    staged('dec-them', 'v2|person:p1|birthday|mention|12-11|'),
    staged('jun-them', 'v2|person:p1|birthday|mention|6-18|'),
    staged('dec-mom', 'v2|person:p1|birthday|mention|12-11|'),
  ];

  const groups = groupFindings(findings);

  assert.equal(groups.length, 2, 'the two December 11 rows are one recommendation');
  assert.deepEqual(groups.map((g) => g.finding.id), ['dec-them', 'jun-them'], 'first-seen order is kept');
  assert.deepEqual(groups[0].ids, ['dec-them', 'dec-mom'], 'the row carries every finding it stands for');
  assert.equal(groups[0].extras, 1);
  assert.equal(groups[1].extras, 0);
});

test('groupFindings never folds a handled finding into a pending one', () => {
  const findings = [
    staged('applied', 'same-signature', { applyResult: { status: 'applied' } }),
    staged('pending', 'same-signature'),
  ];

  const groups = groupFindings(findings);

  assert.equal(groups.length, 2, 'the pending row stays visible and actionable');
  assert.notEqual(findingGroupKey(findings[0]), findingGroupKey(findings[1]));
});

test('groupFindings falls back to per-finding rows when nothing stamped a signature', () => {
  const groups = groupFindings([{ id: 'a' }, { id: 'b' }]);

  assert.deepEqual(groups.map((g) => g.ids), [['a'], ['b']]);
  assert.deepEqual(groupFindings(null), []);
  assert.deepEqual(groupFindings([null, undefined]), []);
});

test('describeExtraSources discloses the folded-in messages (and says nothing when there are none)', () => {
  assert.equal(describeExtraSources(0), '');
  assert.equal(describeExtraSources(1), 'and 1 more message');
  assert.equal(describeExtraSources(3), 'and 3 more messages');
  assert.equal(describeExtraSources(undefined), '');
});

// ── the card header: whose card does it open? ────────────────────────────────────────────────────

test('reviewHeaderPersonId opens a matched contact on the person the card is about', () => {
  assert.equal(reviewHeaderPersonId({ handle: '+15551112222', matched: true, personId: 'p_paola' }), 'p_paola');
});

test('reviewHeaderPersonId leaves an unmatched contact inert — there is nobody to open yet', () => {
  assert.equal(reviewHeaderPersonId({ handle: '+15551112222', matched: false, personId: null }), null);
  assert.equal(reviewHeaderPersonId({ handle: '+15551112222' }), null);
  assert.equal(reviewHeaderPersonId({ handle: '+15551112222', personId: '   ' }), null);
  assert.equal(reviewHeaderPersonId(null), null);
});

test('reviewHeaderPersonId opens a DESIGNATED owner on their own person row', () => {
  assert.equal(reviewHeaderPersonId({ handle: 'me/unknown', isOwner: true, personId: 'p_self' }), 'p_self');
});

// The display-only 'you' id has no `people` row behind it, so the drawer would read "Person not found".
test('reviewHeaderPersonId refuses the synthetic owner sentinel', () => {
  assert.equal(SELF_SENTINEL_PERSON_ID, 'you');
  assert.equal(reviewHeaderPersonId({ handle: 'me/unknown', isOwner: true, personId: SELF_SENTINEL_PERSON_ID }), null);
});

// ── saying what Accept WRITES ────────────────────────────────────────────────────────────────────
// The reported bug: a row reading "Date mentioned · December 30" (a caterer message that merely named
// a date) sets that date as the contact's birthday when accepted, because planApply's birthday branch
// writes `birthday: { month, day }` without ever consulting `birthdayConfirmed`. The label described
// the evidence and nothing said what the click would do. The clause below is what the card shows and
// what the Accept button's aria-label carries.

test('an unconfirmed birthday says it will be written as a birthday', () => {
  const mention = { kind: 'birthday', date: 'December 30', birthdayConfirmed: false };

  assert.equal(describeWriteConsequence(mention), 'sets this as their birthday');
  assert.equal(describeWriteConsequence(mention, { owner: true }), 'sets this as your birthday',
    'the account holder\'s own card is second person');
});

test('a confirmed birthday, which already states the write, adds nothing', () => {
  assert.equal(describeWriteConsequence({ kind: 'birthday', date: 'March 3', birthdayConfirmed: true }), '');
});

test('describeWriteConsequence tolerates a missing/junk finding', () => {
  assert.equal(describeWriteConsequence(null), '');
  assert.equal(describeWriteConsequence(undefined), '');
  assert.equal(describeWriteConsequence({}), '');
});

test('the clause reads as a verb phrase, so one string serves the card and the aria-label', () => {
  const clause = describeWriteConsequence({ kind: 'birthday', date: 'December 30' });

  assert.equal(`Accept ${clause}`, 'Accept sets this as their birthday');
  assert.equal(
    `Accept Date mentioned · December 30 — ${clause}`,
    'Accept Date mentioned · December 30 — sets this as their birthday',
  );
  assert.ok(clause.length <= 32, 'kept short: cards get as narrow as ~340px and stack several rows');
});

// ── replacing a birthday the person already has ──────────────────────────────────────────────────
// The birthday write is fill-empty-only, so a row whose person already holds a DIFFERENT date can
// only land by overwriting. Accepting without opting in returns `skipped — "already set"`: correct,
// and baffling to look at. suppressKnownFindings annotates such a row with `existingBirthday`; these
// pin what the row then says and refuses.
const CONFLICT = {
  kind: 'birthday', date: 'March 3', birthdayConfirmed: true, existingBirthday: { month: 12, day: 30 },
};

test('a conflicting birthday row is BLOCKED until Replace is ticked, and says why', () => {
  const blocked = describeRowNote(CONFLICT, {});

  assert.equal(blocked.blocked, true);
  assert.match(blocked.text, /already has December 30/);
  assert.match(blocked.text, /tick Replace/i);
  assert.equal(blocked.clause, '', 'a blocked row never also describes the write');
});

test('once ticked, the row names BOTH dates — this is the one row that destroys something', () => {
  const ready = describeRowNote(CONFLICT, { replace: true });

  assert.equal(ready.blocked, false);
  assert.equal(ready.clause, 'replaces their birthday — December 30 becomes March 3');
  assert.equal(
    describeRowNote(CONFLICT, { replace: true, owner: true }).clause,
    'replaces your birthday — December 30 becomes March 3',
    'the account holder\'s own card is second person',
  );
});

test('the replace affordance is offered only where a birthday actually conflicts', () => {
  assert.equal(describeReplaceLabel({ kind: 'birthday', date: 'March 3' }), '');
  assert.equal(describeReplacePrompt({ kind: 'birthday', date: 'March 3' }), '');
  assert.equal(describeReplaceLabel(null), '');
  assert.equal(describeReplacePrompt(null), '');
  assert.match(describeReplaceLabel(CONFLICT), /replace/i);
  // A plain confirmed birthday on a person with nothing on file is not blocked by any of this.
  assert.equal(describeRowNote({ kind: 'birthday', date: 'March 3', birthdayConfirmed: true }, {}).blocked, false);
});

test('a missing name is still asked for FIRST, ahead of the replace decision', () => {
  const note = describeRowNote(
    { ...CONFLICT, kind: 'family', relationship: 'wife' },
    { name: { valid: false, reason: 'empty' }, relationship: 'wife' },
  );

  assert.equal(note.blocked, true);
  assert.match(note.text, /Enter the wife’s name/);
});

test('planRowAccept refuses a conflicting birthday until replace, then sends replaceFindingIds', () => {
  const target = { handle: 'me/unknown', personId: 'p-self', adopt() {} };

  const refused = planRowAccept(target, { ids: ['f1'], finding: CONFLICT });
  assert.equal(refused.ok, false);
  assert.equal(refused.reason, 'replace');

  const ok = planRowAccept(target, { ids: ['f1'], finding: CONFLICT, replace: true });
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.payload.contacts[0].replaceFindingIds, ['f1']);
});

test('planRowAccept never sends replaceFindingIds for a row that has nothing to overwrite', () => {
  const target = { handle: 'h', personId: 'p1', adopt() {} };
  const plain = { kind: 'birthday', date: 'March 3', birthdayConfirmed: true };

  for (const row of [
    { ids: ['f1'], finding: plain },
    { ids: ['f1'], finding: plain, replace: true },
    { ids: ['f1'] },
  ]) {
    const plan = planRowAccept(target, row);
    assert.equal(plan.ok, true);
    assert.equal(plan.payload.contacts[0].replaceFindingIds, undefined);
  }
});

// ── the editable relative NAME on a family row ───────────────────────────────────────────────────
// The reported case: "kiddo · Child" on Jon Cartwright's card. "kiddo" is a kinship word, not a name,
// and the reviewer knew the real one but had no way to type it — the row could only be rejected.
const GUARDS = require('../lib/assistantGuards');
const WORDS = GUARDS.PLACEHOLDER_NAME_WORDS;

test('isPlaceholderName agrees with the guard across the WHOLE vocabulary', () => {
  // Two implementations exist only because the sandboxed renderer can't require lib/. They must never
  // disagree, so walk every word (and the "my "/"the " forms the model and a reviewer both type).
  for (const word of WORDS) {
    for (const form of [word, `my ${word}`, `the ${word}`, ` ${word.toUpperCase()} `]) {
      assert.equal(
        isPlaceholderName(form, WORDS),
        GUARDS.isPlaceholderName(form),
        `disagreement on "${form}"`,
      );
    }
  }
  for (const real of ['Sarah', 'Emma', 'Mom Susan', '', null]) {
    assert.equal(isPlaceholderName(real, WORDS), GUARDS.isPlaceholderName(real), `disagreement on "${real}"`);
  }
});

test('isPlaceholderName is simply permissive when the vocabulary never arrived', () => {
  // The bridge is the only source of the word list; without it the field stops blocking, and
  // planApply — which has the guard itself — is what still refuses the write.
  assert.equal(isPlaceholderName('kiddo', []), false);
  assert.equal(isPlaceholderName('kiddo', null), false);
  assert.equal(isPlaceholderName('kiddo', new Set(['kiddo'])), true, 'a Set works as well as an array');
});

test('resolveFindingName blocks an empty field and a role word, and passes a real name', () => {
  const finding = { kind: 'family', name: 'kiddo', relationship: 'child', namePlaceholder: true };

  assert.deepEqual(resolveFindingName(finding, '', WORDS), {
    name: '', model: 'kiddo', valid: false, changed: false, blocked: 'empty',
  });
  assert.deepEqual(resolveFindingName(finding, '  baby ', WORDS), {
    name: 'baby', model: 'kiddo', valid: false, changed: true, blocked: 'placeholder',
  });
  assert.deepEqual(resolveFindingName(finding, ' Emma ', WORDS), {
    name: 'Emma', model: 'kiddo', valid: true, changed: true, blocked: null,
  });
});

test('resolveFindingName only calls a name CHANGED when it differs from the model\'s', () => {
  const finding = { kind: 'family', name: 'Alex', relationship: 'sister' };

  assert.equal(resolveFindingName(finding, 'Alex', WORDS).changed, false, 'untouched → no override');
  assert.equal(resolveFindingName(finding, '  Alex  ', WORDS).changed, false, 'whitespace is not an edit');
  assert.equal(resolveFindingName(finding, 'Alexandra', WORDS).changed, true);
  assert.equal(resolveFindingName(finding, 'alex', WORDS).changed, true, 'a capitalisation fix IS an edit');
});

test('a family row says where the name and relationship land', () => {
  const finding = { kind: 'family', name: 'Alex', relationship: 'sister' };

  // The write adds a family entry on THIS contact's card (repository.addRelationship) — it does not
  // create a separate contact for the relative, so the copy must not claim one.
  assert.equal(describeWriteConsequence(finding, { name: 'Alex', relationship: 'sister' }),
    'saves Alex as their sister');
  assert.equal(describeWriteConsequence(finding, { name: 'Alex', relationship: 'sister', owner: true }),
    'saves Alex as your sister');
  // It reads the LIVE values, so it tracks the field and the dropdown as they are edited.
  assert.equal(describeWriteConsequence(finding, { name: 'Emma', relationship: 'daughter' }),
    'saves Emma as their daughter');
  // Nothing to promise until there is a name.
  assert.equal(describeWriteConsequence(finding, { name: '', relationship: 'sister' }), '');
});

test('describeNamePrompt names the relationship it needs a name for', () => {
  assert.equal(describeNamePrompt({ kind: 'family', relationship: 'child' }), 'Enter the child’s name to accept');
  assert.equal(describeNamePrompt({ kind: 'family', relationship: 'child' }, 'daughter'),
    'Enter the daughter’s name to accept', 'follows the dropdown, not the model');
  assert.equal(describeNamePrompt({ kind: 'family' }), 'Enter a name to accept');
});

test('describeRowNote shows the blocking reason OR the consequence — never both', () => {
  const finding = { kind: 'family', name: 'kiddo', relationship: 'child', namePlaceholder: true };
  const blocked = describeRowNote(finding, {
    name: resolveFindingName(finding, '', WORDS), relationship: 'child',
  });

  assert.deepEqual(blocked, { text: 'Enter the child’s name to accept', clause: '', blocked: true });

  const ready = describeRowNote(finding, {
    name: resolveFindingName(finding, 'Emma', WORDS), relationship: 'child',
  });

  assert.deepEqual(ready, {
    text: 'Accept saves Emma as their child', clause: 'saves Emma as their child', blocked: false,
  });
});

test('describeRowNote leaves a row with nothing to add silent', () => {
  const confirmed = { kind: 'birthday', date: 'March 3', birthdayConfirmed: true };

  assert.deepEqual(describeRowNote(confirmed, {}), { text: '', clause: '', blocked: false });
});

// ── per-row accept: who does the write go to? ────────────────────────────────────────────────────
// Every row offers Accept and Reject and each resolves that row alone, so an unmatched contact's
// FIRST Accept has to create the person and every later Accept must fill the one it created.

test('createContactTarget starts from whatever the snapshot resolved', () => {
  const matched = createContactTarget({ handle: '+15551112222', personId: 'p1', personName: 'Sara', matched: true });
  assert.equal(matched.personId, 'p1');
  assert.equal(matched.needsCreate(), false);

  const unmatched = createContactTarget({ handle: '+15553334444' });
  assert.equal(unmatched.personId, null);
  assert.equal(unmatched.matched, false);
  assert.equal(unmatched.needsCreate(), true);
});

test('a target adopts a created person exactly once — a second adopt can never re-point it', () => {
  const target = createContactTarget({ handle: 'h' });

  assert.equal(target.adopt('new_1', 'Stranger'), true);
  assert.equal(target.personId, 'new_1');
  assert.equal(target.personName, 'Stranger');
  assert.equal(target.matched, true);
  assert.equal(target.needsCreate(), false);

  assert.equal(target.adopt('new_2', 'Someone Else'), false, 'a second create is never adopted');
  assert.equal(target.personId, 'new_1');
  assert.equal(target.adopt(null), false);
});

test('newPersonFromHandle routes the thread handle to phone or email', () => {
  assert.deepEqual(newPersonFromHandle('+15551112222', ' Sam '), { name: 'Sam', phone: '+15551112222', email: undefined });
  assert.deepEqual(newPersonFromHandle('sam@example.com', 'Sam'), { name: 'Sam', phone: undefined, email: 'sam@example.com' });
  assert.deepEqual(newPersonFromHandle('', 'Sam'), { name: 'Sam', phone: undefined, email: undefined });
});

test('planRowAccept fills the matched person and never creates', () => {
  const target = createContactTarget({ handle: 'h', personId: 'p1', matched: true });

  const plan = planRowAccept(target, { ids: ['f1'] });

  assert.equal(plan.ok, true);
  assert.equal(plan.creates, false);
  const [c] = plan.payload.contacts;
  assert.equal(c.personId, 'p1');
  assert.equal(c.createAsNew, false);
  assert.equal(c.newPerson, null);
  assert.deepEqual(c.acceptedFindingIds, ['f1']);
});

test('planRowAccept sends every finding id a grouped row stands for', () => {
  const target = createContactTarget({ handle: 'h', personId: 'p1', matched: true });

  const plan = planRowAccept(target, { ids: ['dec-them', 'dec-mom'] });

  assert.deepEqual(plan.payload.contacts[0].acceptedFindingIds, ['dec-them', 'dec-mom']);
  assert.equal(planRowAccept(target, { ids: [] }).reason, 'empty');
  assert.equal(planRowAccept(target, {}).reason, 'empty');
});

test('planRowAccept creates on the FIRST accept and fills that person on the next', () => {
  const target = createContactTarget({ handle: '+15553334444' });

  const first = planRowAccept(target, { ids: ['f1'], canCreate: true, createName: 'Stranger' });
  assert.equal(first.creates, true);
  assert.equal(first.payload.contacts[0].createAsNew, true);
  assert.deepEqual(first.payload.contacts[0].newPerson, { name: 'Stranger', phone: '+15553334444', email: undefined });

  // …the write comes back and the card adopts the person it made.
  target.adopt('new_1', 'Stranger');

  const second = planRowAccept(target, { ids: ['f2'], canCreate: true, createName: 'Stranger' });
  assert.equal(second.creates, false, 'the second accept must NOT create a second person');
  assert.equal(second.payload.contacts[0].createAsNew, false);
  assert.equal(second.payload.contacts[0].personId, 'new_1');
  assert.equal(second.payload.contacts[0].newPerson, null);
});

test('planRowAccept refuses a blank name rather than spending a write that would come back invalid', () => {
  const target = createContactTarget({ handle: 'h' });

  assert.equal(planRowAccept(target, { ids: ['f1'], canCreate: true, createName: '   ' }).reason, 'name');
  assert.equal(planRowAccept(target, { ids: ['f1'], canCreate: true, createName: null }).reason, 'name');
  // No person AND no create affordance (an owner card whose profile never resolved) → nothing to do.
  assert.equal(planRowAccept(target, { ids: ['f1'], canCreate: false, createName: 'Sam' }).reason, 'target');
});

test('planRowAccept only overrides a relationship the reviewer actually changed', () => {
  const target = createContactTarget({ handle: 'h', personId: 'p1', matched: true });

  const unchanged = planRowAccept(target, { ids: ['f1'], relationship: 'Sister', modelRelationship: 'sister' });
  assert.deepEqual(unchanged.payload.contacts[0].relationshipOverrides, {}, 'same word, just cased differently');

  const changed = planRowAccept(target, { ids: ['f1', 'f2'], relationship: 'Wife', modelRelationship: 'sister' });
  assert.deepEqual(
    changed.payload.contacts[0].relationshipOverrides,
    { f1: 'wife', f2: 'wife' },
    'the choice is keyed by EVERY finding the row folded in',
  );
});

test('planRowAccept only overrides a name the reviewer actually changed', () => {
  const target = createContactTarget({ handle: 'h', personId: 'p1', matched: true });
  const finding = { kind: 'family', name: 'Alex', relationship: 'sister' };

  const unchanged = planRowAccept(target, {
    ids: ['f1'], name: resolveFindingName(finding, 'Alex', WORDS),
  });
  assert.deepEqual(unchanged.payload.contacts[0].nameOverrides, {}, 'an untouched field writes the model\'s name');

  const corrected = planRowAccept(target, {
    ids: ['f1', 'f2'], name: resolveFindingName(finding, 'Alexandra', WORDS),
  });
  assert.deepEqual(
    corrected.payload.contacts[0].nameOverrides,
    { f1: 'Alexandra', f2: 'Alexandra' },
    'the correction is keyed by EVERY finding the row folded in',
  );

  // A row with no name to edit (a birthday) never carries the key at all.
  assert.deepEqual(planRowAccept(target, { ids: ['f1'] }).payload.contacts[0].nameOverrides, {});
});

test('planRowAccept refuses a row whose relative still has no usable name', () => {
  const target = createContactTarget({ handle: 'h', personId: 'p1', matched: true });
  const finding = { kind: 'family', name: 'kiddo', relationship: 'child', namePlaceholder: true };

  assert.equal(planRowAccept(target, { ids: ['f1'], name: resolveFindingName(finding, '', WORDS) }).reason,
    'relativeName', 'nothing typed');
  assert.equal(planRowAccept(target, { ids: ['f1'], name: resolveFindingName(finding, 'baby', WORDS) }).reason,
    'relativeName', 'another role word typed back in');
  assert.equal(planRowAccept(target, { ids: ['f1'], name: resolveFindingName(finding, 'Emma', WORDS) }).ok, true);
});

// ── the OPTIONAL relative birthday on a family row ────────────────────────────────────────────────
test('resolveFindingBirthday treats empty fields as VALID, so Accept is never blocked on them', () => {
  // The property the whole feature rests on: supplying a birthday is an option, not a requirement.
  const untouched = resolveFindingBirthday({ month: '', day: '', year: '' });
  const missing = resolveFindingBirthday({});
  const nullish = resolveFindingBirthday(null);

  assert.deepEqual(untouched, { birthday: null, valid: true, blocked: null });
  assert.deepEqual(missing, { birthday: null, valid: true, blocked: null });
  assert.deepEqual(nullish, { birthday: null, valid: true, blocked: null });
});

test('resolveFindingBirthday reads a month and day with no year', () => {
  const state = resolveFindingBirthday({ month: '3', day: '2' });

  assert.deepEqual(state.birthday, { month: 3, day: 2, year: null });
  assert.equal(state.valid, true);
});

test('resolveFindingBirthday reads a full date and ignores padding and whitespace', () => {
  const state = resolveFindingBirthday({ month: ' 03 ', day: '02', year: '1988' });

  assert.deepEqual(state.birthday, { month: 3, day: 2, year: 1988 });
});

test('resolveFindingBirthday refuses HALF a date rather than dropping it silently', () => {
  // The reviewer meant to record something; writing the relationship without it would lose the intent.
  const monthOnly = resolveFindingBirthday({ month: '3', day: '' });
  const dayOnly = resolveFindingBirthday({ month: '', day: '2' });
  const yearOnly = resolveFindingBirthday({ year: '1988' });

  assert.deepEqual([monthOnly.blocked, dayOnly.blocked, yearOnly.blocked], ['partial', 'partial', 'partial']);
  assert.deepEqual([monthOnly.valid, dayOnly.valid, yearOnly.valid], [false, false, false]);
});

test('resolveFindingBirthday refuses an out-of-range month or day', () => {
  const blocked = [
    resolveFindingBirthday({ month: '13', day: '1' }),
    resolveFindingBirthday({ month: '0', day: '1' }),
    resolveFindingBirthday({ month: '1', day: '0' }),
    resolveFindingBirthday({ month: 'abc', day: '1' }),
    resolveFindingBirthday({ month: '1.5', day: '1' }),
  ].map((s) => s.blocked);

  assert.deepEqual(blocked, ['range', 'range', 'range', 'range', 'range']);
});

test('resolveFindingBirthday refuses a day that month does not have', () => {
  const april31 = resolveFindingBirthday({ month: '4', day: '31' });
  const feb30 = resolveFindingBirthday({ month: '2', day: '30' });

  assert.equal(april31.blocked, 'day');
  assert.equal(feb30.blocked, 'day');
});

test('resolveFindingBirthday accepts Feb 29 with no year, and judges it against a year when given one', () => {
  // A leap-day birthday is real. With no year there is nothing to check it against, so refusing it
  // would reject a legitimate date; with a year, the actual calendar decides.
  const noYear = resolveFindingBirthday({ month: '2', day: '29' });
  const leap = resolveFindingBirthday({ month: '2', day: '29', year: '1988' });
  const common = resolveFindingBirthday({ month: '2', day: '29', year: '1987' });
  const century = resolveFindingBirthday({ month: '2', day: '29', year: '1900' });

  assert.deepEqual(noYear.birthday, { month: 2, day: 29, year: null });
  assert.deepEqual(leap.birthday, { month: 2, day: 29, year: 1988 });
  assert.equal(common.blocked, 'day');
  assert.equal(century.blocked, 'day', '1900 is not a leap year');
});

test('resolveFindingBirthday refuses a year outside a human lifetime', () => {
  const tooEarly = resolveFindingBirthday({ month: '3', day: '2', year: '1899' });
  const future = resolveFindingBirthday({ month: '3', day: '2', year: String(new Date().getFullYear() + 1) });
  const junk = resolveFindingBirthday({ month: '3', day: '2', year: '19x8' });

  assert.deepEqual([tooEarly.blocked, future.blocked, junk.blocked], ['year', 'year', 'year']);
});

test('parseBirthdayText seeds the fields from a date the model already extracted', () => {
  const parsed = parseBirthdayText('March 2');
  const cased = parseBirthdayText('  march 2  ');
  const nonsense = parseBirthdayText('sometime in spring');
  const impossible = parseBirthdayText('February 30');

  assert.deepEqual(parsed, { month: 3, day: 2 });
  assert.deepEqual(cased, { month: 3, day: 2 });
  assert.equal(nonsense, null);
  assert.equal(impossible, null);
});

test('formatBirthday writes the date the way the rest of the app says it', () => {
  const withYear = formatBirthday({ month: 3, day: 2, year: 1988 });
  const without = formatBirthday({ month: 3, day: 2, year: null });

  assert.equal(withYear, 'March 2, 1988');
  assert.equal(without, 'March 2');
});

test('describeBirthdayPrompt names the specific problem rather than a generic error', () => {
  const partial = describeBirthdayPrompt({ blocked: 'partial' });
  const day = describeBirthdayPrompt({ blocked: 'day' });
  const ok = describeBirthdayPrompt({ blocked: null });

  assert.match(partial, /month and a day/);
  assert.match(day, /doesn’t exist/);
  assert.equal(ok, '');
});

test('describeRowNote says what a completed family row will write, birthday included', () => {
  const finding = { kind: 'family', name: 'Alex', relationship: 'sister' };
  const name = resolveFindingName(finding, 'Alex', WORDS);

  const withBirthday = describeRowNote(finding, {
    name, relationship: 'sister', birthday: resolveFindingBirthday({ month: '3', day: '2' }),
  });
  const without = describeRowNote(finding, {
    name, relationship: 'sister', birthday: resolveFindingBirthday({}),
  });

  assert.equal(withBirthday.text, 'Accept saves Alex as their sister, born March 2');
  assert.equal(without.text, 'Accept saves Alex as their sister');
});

test('describeRowNote asks for the NAME first when a row is missing both', () => {
  // The name is required and the birthday is not; telling the reviewer about the optional field while
  // the required one is blank would send them to the wrong box.
  const finding = { kind: 'family', name: 'kiddo', relationship: 'child', namePlaceholder: true };

  const note = describeRowNote(finding, {
    name: resolveFindingName(finding, '', WORDS),
    relationship: 'child',
    birthday: resolveFindingBirthday({ month: '3', day: '' }),
  });

  assert.match(note.text, /Enter the child’s name/);
  assert.equal(note.blocked, true);
});

test('planRowAccept sends a supplied birthday keyed by every finding the row folded in', () => {
  const target = createContactTarget({ handle: 'h', personId: 'p1', matched: true });

  const plan = planRowAccept(target, {
    ids: ['f1', 'f2'], birthday: resolveFindingBirthday({ month: '3', day: '2', year: '1988' }),
  });

  assert.deepEqual(plan.payload.contacts[0].birthdayOverrides, {
    f1: { month: 3, day: 2, year: 1988 },
    f2: { month: 3, day: 2, year: 1988 },
  });
});

test('planRowAccept sends NO birthday override when the reviewer left the fields alone', () => {
  const target = createContactTarget({ handle: 'h', personId: 'p1', matched: true });

  const untouched = planRowAccept(target, { ids: ['f1'], birthday: resolveFindingBirthday({}) });
  const noControl = planRowAccept(target, { ids: ['f1'] });

  assert.deepEqual(untouched.payload.contacts[0].birthdayOverrides, {});
  assert.equal(untouched.ok, true);
  assert.deepEqual(noControl.payload.contacts[0].birthdayOverrides, {});
});

test('planRowAccept refuses a half-typed birthday but never an empty one', () => {
  const target = createContactTarget({ handle: 'h', personId: 'p1', matched: true });

  const half = planRowAccept(target, { ids: ['f1'], birthday: resolveFindingBirthday({ month: '3' }) });
  const empty = planRowAccept(target, { ids: ['f1'], birthday: resolveFindingBirthday({}) });

  assert.equal(half.reason, 'relativeBirthday');
  assert.equal(empty.ok, true);
});

test('planRowAccept still refuses a missing NAME before it looks at the birthday', () => {
  const target = createContactTarget({ handle: 'h', personId: 'p1', matched: true });
  const finding = { kind: 'family', name: 'kiddo', relationship: 'child', namePlaceholder: true };

  const plan = planRowAccept(target, {
    ids: ['f1'],
    name: resolveFindingName(finding, '', WORDS),
    birthday: resolveFindingBirthday({ month: '3', day: '2' }),
  });

  assert.equal(plan.reason, 'relativeName');
});

test('acceptCorrectedSuggestion spots an accept that CORRECTED the model', () => {
  const target = createContactTarget({ handle: 'h', personId: 'p1', matched: true });
  const finding = { kind: 'family', name: 'kiddo', relationship: 'child', namePlaceholder: true };
  const plan = (row) => planRowAccept(target, { ids: ['f1'], ...row }).payload;

  // Corrected: the reviewer supplied the name the message never had…
  assert.equal(acceptCorrectedSuggestion(plan({ name: resolveFindingName(finding, 'Theo', WORDS) })), true);
  // …or fixed a misspelling…
  assert.equal(acceptCorrectedSuggestion(
    plan({ name: resolveFindingName({ name: 'Alexx' }, 'Alex', WORDS) }),
  ), true);
  // …or re-picked the relationship, which recurs in exactly the same way.
  assert.equal(acceptCorrectedSuggestion(plan({ relationship: 'cousin', modelRelationship: 'sister' })), true);

  // Taken as offered: nothing to suppress.
  assert.equal(acceptCorrectedSuggestion(plan({ name: resolveFindingName({ name: 'Alex' }, 'Alex', WORDS) })), false);
  assert.equal(acceptCorrectedSuggestion(plan({ relationship: 'Sister', modelRelationship: 'sister' })), false);
  assert.equal(acceptCorrectedSuggestion(plan({})), false, 'a birthday row has neither override');
});

test('acceptCorrectedSuggestion tolerates junk rather than suppressing on a malformed payload', () => {
  assert.equal(acceptCorrectedSuggestion(null), false);
  assert.equal(acceptCorrectedSuggestion({}), false);
  assert.equal(acceptCorrectedSuggestion({ contacts: [] }), false);
  assert.equal(acceptCorrectedSuggestion({ contacts: [{}] }), false);
  assert.equal(acceptCorrectedSuggestion({ contacts: [{ nameOverrides: {}, relationshipOverrides: {} }] }), false);
});

test('summarizeRowResults tallies only this row\'s ids and melts only a clean result', () => {
  const results = [
    { findingId: 'f1', status: 'applied' },
    { findingId: 'f2', status: 'skipped' },
    { findingId: 'other', status: 'invalid', reason: 'someone else\'s problem' },
  ];

  const mine = summarizeRowResults(results, ['f1', 'f2']);
  assert.deepEqual(
    { applied: mine.applied, skipped: mine.skipped, invalid: mine.invalid, resolved: mine.resolved },
    { applied: 1, skipped: 1, invalid: 0, resolved: true },
  );
});

test('summarizeRowResults keeps a row that came back invalid (or with no result at all)', () => {
  const bad = summarizeRowResults([{ findingId: 'f1', status: 'invalid', reason: 'a name is required' }], ['f1']);
  assert.equal(bad.resolved, false);
  assert.equal(bad.reason, 'a name is required');

  assert.equal(summarizeRowResults([], ['f1']).resolved, false, 'nothing came back → nothing was saved');
  assert.equal(summarizeRowResults(null, null).resolved, false);
});

test('createAcceptLock lets exactly one accept through at a time', () => {
  const lock = createAcceptLock();

  assert.equal(lock.isHeld(), false);
  assert.equal(lock.acquire(), true);
  assert.equal(lock.isHeld(), true);
  assert.equal(lock.acquire(), false, 'a second click in the same tick is turned away');

  lock.release();
  assert.equal(lock.acquire(), true, 'the next accept can proceed once the write settles');
});
