'use strict';

// Guards the Assistant review list's PER-ROW accept/reject behaviour in renderer/renderer.js.
//
// Two things are pinned here. First, the original bug: pressing apply on one contact card replaced the
// WHOLE review section with the global "Saving your changes… / Writing to your Dunbar…" progress panel
// and then rebuilt the list from scratch, which unmounted every other card and killed the melt
// animation on the card that had just been applied. A write started from the review list must touch
// only the card that owns it; the global takeover is left to the flows that genuinely need it (a scan,
// and the scan's own auto-apply pass).
//
// Second, the shape of the row itself: every suggestion offers exactly two options, Accept and Reject,
// each acting on that row alone. There are no accept checkboxes and no card-level "Apply accepted"
// button, and accepting a row on an UNMATCHED contact creates the person once and then reuses it.
//
// renderer.js is a DOM-coupled browser module with no headless-importable helper, so — like
// onboardingCloseSkip.test.js and importSourcesDefaults.test.js — we assert on the source of the
// relevant wiring. Pure text checks, so this runs under `node --test` with no Electron/DOM. The pure
// decision logic these guards sit on top of is unit-tested in assistantReview.test.js.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const RENDERER = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'renderer.js'), 'utf8');
const STYLES = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'styles.css'), 'utf8');
const PRELOAD = fs.readFileSync(path.join(__dirname, '..', 'preload.js'), 'utf8');

/** The body of a top-level `[async] function name(...) { … }` in renderer.js. */
function functionBody(name) {
  let start = RENDERER.indexOf(`\nfunction ${name}(`);
  if (start === -1) start = RENDERER.indexOf(`\nasync function ${name}(`);
  assert.notStrictEqual(start, -1, `${name}() should be defined`);
  const end = RENDERER.indexOf('\n}\n', start);
  assert.notStrictEqual(end, -1, `${name}() should be a top-level function`);
  return RENDERER.slice(start, end);
}

test('a single-card apply is distinguished from the scan-wide applying state', () => {
  const body = functionBody('renderAssistantJob');

  // The job labels which flow owns 'applying'; the local latch covers the trailing ready/done snapshot
  // that lands while the card is still animating.
  assert.match(body, /snap\.applyScope === 'contact'/, 'should read the job\'s apply scope');
  assert.match(body, /assistantCardApplyInFlight > 0/, 'should also honour the in-flight card latch');
  assert.match(body, /const globalApplying = applying && !contactApply/);
});

test('the global "Saving your changes…" panel is scoped to the scan, not a single-card apply', () => {
  const body = functionBody('renderAssistantJob');

  // The panel still follows globalApplying (never a bare applying) — the leading `inScanPhase ||`
  // additionally keeps it folded during the pure scan phase, when the corner toast carries progress.
  assert.match(
    body,
    /assistantProgressPanel\.hidden = inScanPhase \|\| !\(running \|\| globalApplying\)/,
    'the progress panel should follow globalApplying, never a bare applying',
  );
  assert.match(body, /if \(running \|\| globalApplying\) updateAssistantScanProgress\(snap\)/);
  assert.match(
    body,
    /updateAssistantProgressToast\(snap, \{ suppressApplying: contactApply \}\)/,
    'the corner progress toast should be suppressed for a single-card apply',
  );
  // The scan-phase copy itself is untouched — the takeover still exists for the flows that need it.
  assert.match(RENDERER, /applying: 'Saving your changes…'/);
  assert.match(RENDERER, /'Writing to your Dunbar…'/);
});

test('a single-card apply never repaints the review list out from under the melting card', () => {
  const body = functionBody('renderAssistantJob');

  assert.match(
    body,
    /if \(!contactApply\) \{[\s\S]*renderAssistantReview\(snap, \{ live: !ready \}\)/,
    'the list rebuild should be skipped while one card owns the apply',
  );
});

// ── the row is Accept + Reject, nothing else ─────────────────────────────────────────────────────
test('the card builder has no accept checkboxes and no card-level apply button', () => {
  const body = functionBody('buildAssistantContactCard');

  assert.doesNotMatch(body, /type = 'checkbox'/, 'no per-finding accept checkbox');
  assert.doesNotMatch(body, /Apply accepted/, 'no card-level apply button');
  assert.doesNotMatch(body, /defaultAccept/, 'nothing is pre-ticked, because nothing is tickable');
  assert.doesNotMatch(RENDERER, /applyAssistantContact/, 'the card-level apply path is gone entirely');
});

test('every actionable row renders Accept beside Reject, both labelled with the finding', () => {
  const body = functionBody('buildAssistantContactCard');

  assert.match(body, /actions\.className = 'assistant-finding-actions'/);
  assert.match(body, /button\('Accept', 'primary'/, 'Accept is the affirmative, primary action');
  assert.match(body, /rejectBtn\.textContent = 'Reject'/, 'the reject control now reads "Reject"');
  assert.match(body, /rejectBtn\.className = 'assistant-finding-reject'/, 'Reject keeps its subtle treatment');
  assert.match(body, /acceptBtn\.setAttribute\('aria-label', acceptFindingLabel\(finding, \{ nameState, relationship, note: rowNote \}\)\)/);
  assert.match(body, /rejectBtn\.setAttribute\('aria-label', `Reject \$\{describeFinding\(finding\)\}/);
  // Both controls only exist in the interactive ready state (never on the live preview or a handled row).
  assert.match(body, /if \(!live && !applied\) \{\s*\n\s*rows\.push\(row\);/);
});

// ── the row says what Accept WRITES, not just what the message said ──────────────────────────────
// A bare date mention renders "Date mentioned · December 30" — the evidence — but accepting it writes
// that date onto the person's birthday exactly as a confirmed birthday does (planApply's birthday
// branch never reads `birthdayConfirmed`). The row must therefore state the consequence before the
// click. The clause itself is pure and unit-tested in assistantReview.test.js; pinned here is that the
// card renders it, that it's scoped to rows that actually offer an Accept, and that the Accept
// button's announced name carries it too.
test('a row whose label describes only the evidence states what Accept will write', () => {
  const body = functionBody('buildAssistantContactCard');

  assert.match(body, /note\.className = 'assistant-finding-consequence'/);
  assert.match(body, /const rowNote = findingRowNote\(finding, \{[\s\S]*?name: nameState,[\s\S]*?birthday: birthdayState,[\s\S]*?\}\)/);
  assert.match(body, /note\.textContent = rowNote\.text;/);
  assert.match(body, /note\.hidden = !rowNote\.text;/, 'a row with nothing to add shows no line at all');
  assert.match(
    body,
    /let note = null;\s*\n\s*if \(!live && !applied\) \{/,
    'only rows that actually offer an Accept explain it — not the live preview, not a handled row',
  );
  // ONE line per row, whichever it is: the blocking reason and the consequence share the slot.
  assert.strictEqual((body.match(/assistant-finding-consequence/g) || []).length, 1);
  // Weight over colour: readable ink for the sentence, the warn token spent on its marker (amber is
  // only ~2.9:1 on the light surface), and never the danger red of a destructive action.
  const note = STYLES.match(/\.assistant-finding-consequence \{[\s\S]*?\n\}\n\n\.assistant-finding-consequence::before \{[\s\S]*?\n\}/);
  assert.ok(note, 'the note needs its own treatment plus a marker');
  assert.match(note[0], /color: var\(--c-ink-secondary\)/);
  assert.match(note[0], /color: var\(--c-amber\)/);
  assert.doesNotMatch(note[0], /--c-danger/);
});

test('the note copy comes from the pure module, never from a second rule in the renderer', () => {
  assert.match(functionBody('findingRowNote'), /RA\.describeRowNote\(finding, opts\)/);
  assert.match(functionBody('findingRelativeName'), /RA\.resolveFindingName\(finding, typed, assistantPlaceholderNames\(\)\)/);
  assert.match(functionBody('findingRelativeIdentity'), /RA\.resolveRelativeIdentity\(finding, \{/);
  // A confirmed birthday already reads "<Name>'s birthday · Mon D"; nothing is added to it here.
  assert.doesNotMatch(functionBody('describeFinding'), /birthday\b.*Accept/i, 'describeFinding stays evidence-only');
});

// ── the relative's name is editable, and a role word is not a name ───────────────────────────────
// The reported case: "kiddo · Child" on Jon Cartwright's card, offering to record a relative called
// "kiddo" with no way to correct it. Both halves of a family row are the model's guess, so both are
// editable; a row whose name is a kinship word can't be accepted at all until a real one is supplied.
test('a family row renders an editable NAME beside the relationship dropdown', () => {
  const body = functionBody('buildFindingPrimary');

  assert.match(body, /const relativeNameInput = buildRelativeNameInput\(finding\)/);
  assert.match(body, /primary\.append\(relativeNameInput\)/);
  assert.match(body, /return \{ relSelect: select, relativeNameInput, relativeLink, relativeBirthday, replaceToggle: null \}/);
  // Inline in the primary line, NOT a stacked row of its own: cards get to ~340px and carry several
  // family rows, so the field shares the line the relationship picker already occupies.
  assert.match(STYLES, /\.assistant-relative-name \{[\s\S]*?width: 12ch;/);
  assert.match(STYLES, /\.assistant-relative-name\.is-missing/, 'a name that still needs filling is marked');
});

// ── the owner's own birthday reads as theirs ─────────────────────────────────────────────────────
// An ownerBirthday finding has no subject to name (it IS the user), so the generic fallback rendered
// "Birthday · December 30" on the one card where that can't be somebody else's.
test('the You card\'s own birthday is labelled as the user\'s', () => {
  const body = functionBody('describeFinding');

  assert.match(body, /finding\.ownerBirthday.*Your birthday · \$\{finding\.date\}/);
  // Still behind birthdayConfirmed, and still ahead of the subjectName fallback it was being caught by.
  assert.ok(
    body.indexOf('ownerBirthday') < body.indexOf('finding.subjectName'),
    'the owner check has to come before the generic subject branch',
  );
});

// ── overwriting an existing birthday is opt-in, and only offered where it applies ─────────────────
// The user's self person already has 12/30/1974 on file, the birthday write is fill-empty-only, and
// the renderer never sent replaceFindingIds — so Accept returned `skipped — "already set"`. Correct,
// and baffling to look at. The affordance is scoped to the rows that actually conflict; the decision
// logic and copy are pure and unit-tested in assistantReview.test.js.
test('a birthday that conflicts with a stored one offers Replace, unticked', () => {
  const body = functionBody('buildReplaceToggle');

  assert.match(body, /finding\.kind !== 'birthday' \|\| !finding\.existingBirthday.*return null/s, 'no other row gets one');
  assert.match(body, /input\.type = 'checkbox'/);
  assert.doesNotMatch(body, /\.checked = true/, 'replace is never the default');
  assert.match(body, /RA\.describeReplaceLabel\(finding\)/, 'the copy comes from the pure module');
  // Obvious but not obnoxious: the warn token arrives only once it is TICKED, and never the danger red.
  const css = STYLES.match(/\.assistant-replace \{[\s\S]*?:checked\)\s*\{[\s\S]*?\n\}/);
  assert.ok(css, 'the toggle needs its own treatment');
  assert.match(css[0], /--c-amber/);
  assert.doesNotMatch(css[0], /--c-danger/);
});

test('the replace decision reaches the note, the Accept button and the payload', () => {
  assert.match(functionBody('buildAssistantContactCard'), /replace: Boolean\(replaceToggle && replaceToggle\.checked\)/);
  assert.match(functionBody('buildAssistantContactCard'), /replaceToggle\.addEventListener\('change', refreshRow\)/);
  const accept = functionBody('acceptAssistantFinding');
  assert.match(accept, /replace: Boolean\(row\.replaceToggle && row\.replaceToggle\.checked\)/);
  // An untouched conflicting row is refused rather than spent on a write certain to be skipped.
  assert.match(accept, /plan\.reason === 'replace'/);
});

// ── the relative's birthday is OPTIONAL, and supplying it completes the recommendation ────────────
// A family finding already writes a birthday_month/day/year triple, but the model almost never fills
// it, so the row could only ever be CORRECTED and not COMPLETED. The fields are pure-validated in
// assistantReview.test.js; pinned here is that the card renders them, that they never block Accept
// when left alone, and that what the reviewer types reaches the payload.
test('a family row renders OPTIONAL birthday fields on the same line', () => {
  const body = functionBody('buildFindingPrimary');

  assert.match(body, /const relativeBirthday = buildRelativeBirthdayInput\(finding\)/);
  assert.match(body, /primary\.append\(relativeBirthday\.wrap\)/);
  // Three narrow boxes, not a native date input: a birthday routinely has no year, which every date
  // control insists on, and the row has to stay on one line.
  assert.match(functionBody('buildRelativeBirthdayInput'), /'MM', 2[\s\S]*?'DD', 2[\s\S]*?'YYYY', 4/);
  assert.match(STYLES, /\.assistant-birthday-fields \{[\s\S]*?display: inline-flex;/);
  assert.match(STYLES, /\.assistant-birthday-part\.is-missing/, 'an unusable date is marked like a bad name');
});

test('the birthday reaches the accept payload and is never a reason a row can\'t be accepted', () => {
  const accept = functionBody('acceptAssistantFinding');
  const card = functionBody('buildAssistantContactCard');

  assert.match(accept, /const editedBirthday = findingRelativeBirthday\(row\.relativeBirthday\)/);
  assert.match(accept, /birthday: editedBirthday,/);
  // A half-typed date is refused with the cursor put where it goes, rather than silently dropped.
  assert.match(accept, /plan\.reason === 'relativeBirthday'/);
  assert.match(accept, /row\.relativeBirthday\.month\.focus\(\)/);
  // The decision is the pure module's; the renderer only reads the fields.
  assert.match(functionBody('findingRelativeBirthday'), /RA\.resolveFindingBirthday\(\{/);
  // Marked only once something unusable is typed — an untouched optional field is not an error.
  assert.match(card, /const bad = Boolean\(birthdayState && !birthdayState\.valid\)/);
});

test('the name field matches the GUARD\'s vocabulary, not a second stoplist in the renderer', () => {
  // The sandboxed renderer can't require lib/, so the words come across the preload bridge from
  // assistantGuards itself. A hand-written copy in the renderer would drift from the guard the moment
  // either list changed — which is how "kiddo" reached a card in the first place.
  assert.match(PRELOAD, /const \{ PLACEHOLDER_NAME_WORDS \} = require\('\.\/lib\/assistantGuards'\)/);
  assert.match(PRELOAD, /assistantPlaceholderNames: PLACEHOLDER_NAME_WORDS,/);
  assert.match(functionBody('assistantPlaceholderNames'), /window\.dunbar\.assistantPlaceholderNames/);
  const code = RENDERER.split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');
  assert.doesNotMatch(code, /\b(kiddo|kinship)\b|'(mom|dad|baby|child)'/i, 'no kinship words hard-coded in the renderer');
});

test('a placeholder name is never offered as the default, and Enter never writes', () => {
  const body = functionBody('buildRelativeNameInput');

  assert.match(body, /input\.value = finding\.namePlaceholder \? '' : \(finding\.name \|\| ''\)/);
  assert.match(body, /input\.placeholder = finding\.namePlaceholder \? \(finding\.name \|\| 'Name'\) : 'Name'/);
  assert.match(body, /if \(e\.key === 'Enter'\) e\.preventDefault\(\)/, 'a write is always a deliberate Accept');
});

test('Accept is disabled while a row has no usable name, and re-enabled the moment it does', () => {
  const body = functionBody('buildAssistantContactCard');

  assert.match(body, /acceptBtn\.disabled = rowNote\.blocked/);
  assert.match(body, /relativeNameInput\.addEventListener\('input', refreshRow\)/);
  assert.match(body, /relSelect\.addEventListener\('change', refreshRow\)/);
  assert.match(body, /refreshRow\(\);/, 'the initial state is computed, not assumed');
  // Belt and braces: the pure planner refuses the same row without a DOM, and planApply refuses it
  // again main-side, so no stale handler can spend a write on a relative called "kiddo".
  assert.match(functionBody('acceptAssistantFinding'), /plan\.reason === 'relativeName'/);
});

// ── an edited accept also retires the phrasing it corrected ──────────────────────────────────────
// Extraction is untouched by the reviewer's edit, so the next scan re-offers the same "kiddo · child"
// — as a row asking for the name they already supplied. An edited accept is two facts: save the
// correction, and stop offering the version corrected away.
test('accepting a CORRECTED suggestion also suppresses the model\'s original', () => {
  const body = functionBody('acceptAssistantFinding');

  assert.match(body, /RA\.acceptCorrectedSuggestion\(plan\.payload\)/);
  // The same call the Reject button makes, with the same payload builder — so the suppressed
  // signature is exactly the one a rejection would have stored, and there is no second scheme.
  assert.match(body, /window\.dunbar\.assistantReject\(findingRejectPayload\(target, settled \|\| row\.finding\)\)/);
  // Read off the POST-APPLY snapshot: an accept that created the person has just re-keyed every
  // rejection identity from handle → person id.
  assert.match(body, /const settled = updated && Array\.isArray\(updated\.findings\)/);
});

test('the suppression follows a RECONCILED write, so a failed apply suppresses nothing', () => {
  const body = functionBody('acceptAssistantFinding');
  const resolvedGuard = body.indexOf('if (!outcome.resolved)');
  const suppression = body.indexOf('RA.acceptCorrectedSuggestion');

  assert.notStrictEqual(resolvedGuard, -1);
  assert.notStrictEqual(suppression, -1);
  assert.ok(resolvedGuard < suppression, 'the resolved check must gate the suppression, not follow it');

  // …and a suppression that fails must not turn a successful save into an error toast: the reject
  // call is wrapped, and nothing between it and the confirmation toast can raise one.
  const block = body.slice(suppression, body.indexOf('const who =', suppression));
  assert.match(block, /try \{[\s\S]*assistantReject[\s\S]*\} catch \{/);
  assert.doesNotMatch(block, /showToast/, 'a failed suppression stays quiet — the save still succeeded');
});

test('the edited name reaches the write, and the ORIGINAL name still identifies the rejection', () => {
  const accept = functionBody('acceptAssistantFinding');
  const card = functionBody('buildAssistantContactCard');

  assert.match(accept, /name: editedName,/, 'the payload carries the reviewer\'s name state');
  // Read at Accept time, and from the row's IDENTITY (a picked friend, else the typed name) — so a
  // link made after the row was built is what gets written, not the value the field had at render.
  assert.match(
    accept,
    /findingRelativeIdentity\(row\.finding, row\.relativeNameInput\.value, row\.relativeLink, target\)/,
    'read at Accept time',
  );
  // Reject is labelled — and keyed — from the model's suggestion: an edited name must NOT change what
  // a rejection suppresses, or the same bad suggestion returns on the next scan.
  assert.match(card, /rejectBtn\.setAttribute\('aria-label', `Reject \$\{describeFinding\(finding\)\} — not related`\)/);
  assert.doesNotMatch(
    functionBody('findingRejectPayload'),
    /relativeNameInput|editedName/,
    'the reject payload never reads the name field',
  );
});

test('a row mid-write is busy and every sibling control on its card is disabled', () => {
  const body = functionBody('setAssistantCardApplying');

  assert.match(body, /assistant-contact--applying/, 'the card dims while one of its rows writes');
  assert.match(body, /card\.setAttribute\('aria-busy', 'true'\)/);
  assert.match(
    body,
    /card\.querySelectorAll\('button, input, select'\)/,
    'every control on the card is disabled, not just the accepting row',
  );
  assert.match(body, /dataset\.assistantWasDisabled/, 'already-disabled controls stay disabled afterwards');
  assert.match(body, /acceptBtn\.textContent = on \? 'Applying…' : 'Accept'/);
});

test('acceptAssistantFinding claims the card + list, then reconciles only that card', () => {
  const body = functionBody('acceptAssistantFinding');

  assert.match(body, /if \(!lock\.acquire\(\)\) return;/, 'the card lock is taken before anything can await');
  assert.match(body, /assistantCardApplyInFlight \+= 1/, 'should claim the list before awaiting the write');
  assert.match(body, /setAssistantCardApplying\(card, acceptBtn, true\)/, 'progress belongs on the row');
  assert.match(body, /finishAssistantRow\(row, \{ li, rows, card \}, settle\)/, 'the accepted row melts out');
  // The section's copy is refreshed WITHOUT rebuilding the cards…
  assert.match(body, /updateAssistantReviewChrome\(snap, \{/);
  // …and the whole-section repaint is gone from this path entirely.
  assert.doesNotMatch(body, /renderAssistantJob\(/, 'must not fall back to a full-section repaint');
  assert.doesNotMatch(body, /renderAssistantReview\(/, 'must not rebuild the whole list');
  // Every exit releases the list latch, so a failed accept can't wedge the list: the shared giveUp()
  // covers the transport-failure, snapshot-failure and invalid-result paths, and settle() the success.
  assert.match(body, /const giveUp = \(\) => \{[\s\S]*releaseLatch\(\);/);
  assert.strictEqual((body.match(/giveUp\(\);/g) || []).length, 3, 'all three failure exits release');
  assert.match(body, /const settle = \(\) => \{\s*\n\s*releaseLatch\(\);/);
});

test('a grouped row applies every finding it stands for', () => {
  const body = functionBody('acceptAssistantFinding');

  assert.match(body, /ids: row\.ids/, 'accepting one row should send all of the finding ids it folded in');
  assert.match(
    functionBody('buildAssistantContactCard'),
    /ids: group\.ids/,
    'a row carries the whole group the pure grouper folded together',
  );
});

test('the relationship dropdown is read at Accept time and reaches the payload', () => {
  const body = functionBody('acceptAssistantFinding');

  assert.match(body, /const editedRelationship = row\.relSelect \? row\.relSelect\.value : null/);
  assert.match(body, /relationship: editedRelationship,/);
  assert.match(body, /modelRelationship: row\.finding\.relationship/, 'only a CHANGED value is an override');
});

// ── unmatched contacts: create once, then reuse ──────────────────────────────────────────────────
test('an unmatched card states the create up front and offers no opt-out checkbox', () => {
  const body = functionBody('buildAssistantContactCard');

  assert.match(body, /createRow\.className = 'assistant-create-new'/);
  assert.match(body, /'New person — Accept will create'/, 'the card says what Accept will do');
  assert.match(body, /const canCreate = !contact\.matched && !owner/, 'never offered for the owner');
  assert.match(body, /RA\.createContactTarget\(contact\)/, 'the card holds ONE shared write target');
});

test('the created person is adopted, so a second Accept can never create a second person', () => {
  const accept = functionBody('acceptAssistantFinding');
  const adopt = functionBody('adoptAssistantCreatedPerson');

  assert.match(accept, /adoptAssistantCreatedPerson\(target, updated, nameInput, createRow\)/);
  assert.match(adopt, /target\.adopt\(updated\.personId, updated\.personName\)/);
  assert.match(adopt, /nameInput\.readOnly = true/, 'the name is a fact now, not an instruction');
  // planRowAccept reads personId off the TARGET, so an adopted id turns the next accept into a fill.
  assert.match(accept, /RA\.planRowAccept\(target, \{/);
});

test('a create changes the rejection identity, so surviving rows are re-pointed after a write', () => {
  const accept = functionBody('acceptAssistantFinding');

  assert.match(accept, /refreshAssistantRows\(rows, updated\)/);
  assert.match(functionBody('refreshAssistantRows'), /f\.id === row\.finding\.id/);
});

test('a write that came back invalid leaves its row on screen instead of melting it', () => {
  const body = functionBody('acceptAssistantFinding');

  assert.match(body, /RA\.summarizeRowResults\(result\.results, row\.ids\)/);
  assert.match(body, /if \(!outcome\.resolved\) \{[\s\S]*giveUp\(\);/);
});

// ── leaving the list ─────────────────────────────────────────────────────────────────────────────
test('rejecting a finding animates the row out, and melts the card when it was the last one', () => {
  const reject = functionBody('rejectAssistantFinding');
  const finish = functionBody('finishAssistantRow');

  assert.match(reject, /finishAssistantRow\(row, \{ li, rows, card \}\)/, 'reject leaves the same way accept does');
  assert.match(finish, /meltAssistantRow\(li, \(\) => \{ li\.remove\(\); run\(\); \}\)/, 'the row melts, not vanishes');
  assert.match(finish, /if \(!rows\.length && card && card\.isConnected\)/, 'the last actionable row melts the card');
  assert.match(finish, /meltAssistantCard\(card, \(\) => \{ card\.remove\(\); run\(\); \}\)/);
  assert.doesNotMatch(reject, /renderAssistantJob\(|renderAssistantReview\(/, 'reject must not repaint the section');
});

test('the melt honours prefers-reduced-motion and both melts share one implementation', () => {
  const body = functionBody('meltAssistantElement');

  assert.match(body, /prefers-reduced-motion: reduce/, 'reduced motion should skip the animation');
  assert.match(functionBody('meltAssistantCard'), /assistant-contact--melting/);
  assert.match(functionBody('meltAssistantRow'), /assistant-finding--melting/);

  assert.match(STYLES, /\.assistant-finding--melting/, 'the row melt needs its CSS transition');
  assert.match(STYLES, /\.assistant-contact--applying/, 'the busy card needs its own treatment');
  assert.match(STYLES, /\.assistant-finding-actions/, 'the row\'s two options need their row layout');
  assert.match(STYLES, /\.assistant-finding-accept/, 'Accept carries the affirmative weight');
  // Both melting classes are covered by the reduced-motion override.
  const reduced = STYLES.match(/@media \(prefers-reduced-motion: reduce\) \{\s*\.assistant-contact--melting,\s*\.assistant-finding--melting/);
  assert.ok(reduced, 'both melt classes should be inside the reduced-motion override');
});

test('the reject payload echoes back the signature fields main stamped (no mirrored logic)', () => {
  const body = functionBody('findingRejectPayload');

  assert.match(body, /finding\.rejection\.fields/, 'should forward the fields main computed');
});

// ── section copy ─────────────────────────────────────────────────────────────────────────────────
test('the review copy describes per-item accept/reject, not checking and applying', () => {
  const body = functionBody('updateAssistantReviewChrome');

  assert.match(body, /Accept a suggestion to save it to Dunbar right away, or reject it/);
  assert.doesNotMatch(body, /uncheck|Pre-checked|apply per contact/i, 'the old ticking model is gone');
  assert.doesNotMatch(RENDERER, /Tick at least one finding/, 'there is nothing to tick any more');
});
