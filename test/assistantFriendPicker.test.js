'use strict';

// Guards the friend picker attached to every Assistant family row: type to search this device's
// people, pick one to LINK the relative to that person's card, or keep typing to record a new name.
//
// The decision logic underneath is unit-tested in personSearch.test.js (matching + ranking) and
// assistantRelativeLink.test.js (identity, note copy, accept payload, planApply). What is pinned HERE
// is the wiring those two cannot see: that main ranks and caps rather than shipping the roster, that
// the menu is a real combobox for keyboard users, and that Escape dismisses without eating the text.
//
// renderer.js is a DOM-coupled browser module with no headless-importable helper, so — as in
// assistantApplyScope.test.js — we assert on the source of the relevant wiring.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const RENDERER = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'renderer.js'), 'utf8');
const STYLES = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'styles.css'), 'utf8');
const PRELOAD = fs.readFileSync(path.join(__dirname, '..', 'preload.js'), 'utf8');
const MAIN = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');

/** The body of a top-level `[async] function name(...) { … }` in renderer.js. */
function functionBody(name, source = RENDERER) {
  let start = source.indexOf(`\nfunction ${name}(`);
  if (start === -1) start = source.indexOf(`\nasync function ${name}(`);
  assert.notStrictEqual(start, -1, `${name}() should be defined`);
  const end = source.indexOf('\n}\n', start);
  assert.notStrictEqual(end, -1, `${name}() should be a top-level function`);
  return source.slice(start, end);
}

/** The body of a nested arrow function, from its declaration to its closing brace. */
function nestedBody(declaration) {
  const start = RENDERER.indexOf(declaration);
  assert.notStrictEqual(start, -1, `${declaration} should exist`);
  const indent = ' '.repeat(RENDERER.lastIndexOf('\n', start) === -1 ? 0 : start - RENDERER.lastIndexOf('\n', start) - 1);
  const end = RENDERER.indexOf(`\n${indent}};\n`, start);
  assert.notStrictEqual(end, -1, `${declaration} should close at its own indent`);
  return RENDERER.slice(start, end);
}

/** The body of an `ipcMain.handle('channel', …)` registration in main.js. */
function ipcHandler(channel) {
  const start = MAIN.indexOf(`ipcMain.handle('${channel}'`);
  assert.notStrictEqual(start, -1, `main should handle '${channel}'`);
  const end = MAIN.indexOf('\n});\n', start);
  assert.notStrictEqual(end, -1);
  return MAIN.slice(start, end);
}

// ── the search never ships the roster ─────────────────────────────────────────────────────────────

test('search runs in main, ranked and capped, on the LEAN person rows', () => {
  const body = ipcHandler('search-people');

  // The ranking module is the one shared decision point; the handler must not re-sort or re-filter.
  assert.match(body, /personSearch\.rankPeople\(/, 'should rank through lib/personSearch');
  assert.match(body, /appdb\.listPeopleForSearch\(\)/, 'should read the lean rows, not listContactsForSearch');
  assert.doesNotMatch(body, /listContactsForSearch/,
    'listContactsForSearch resolves every avatar to a base64 data: URI — megabytes per keystroke');
  assert.match(body, /limit/, 'should cap the result set');
  assert.match(body, /blocked/, 'should carry the self-link block through to the ranker');
  // Photos are resolved for the handful of rows that will actually be drawn.
  assert.match(body, /getContactPhoto\(/, 'should resolve a photo only for the ranked results');
});

test('the picker asks main rather than filtering a cached roster in the page', () => {
  const body = functionBody('buildRelativeFriendPicker');

  assert.match(body, /window\.dunbar\.searchPeople\(\{[^}]*query/, 'should query through the IPC');
  assert.match(PRELOAD, /searchPeople: \(opts\) => ipcRenderer\.invoke\('search-people', opts\)/);
});

test('a keystroke is debounced, and a stale answer never overwrites a newer one', () => {
  const body = functionBody('buildRelativeFriendPicker');

  assert.match(body, /RELATIVE_SEARCH_DEBOUNCE_MS/, 'typing a name should be one query, not eight');
  assert.match(body, /window\.setTimeout\(\(\) => search\(query\), RELATIVE_SEARCH_DEBOUNCE_MS\)/);
  assert.match(body, /if \(mine !== seq \|\| !input\.isConnected\) return/,
    'an out-of-order or post-teardown response must be dropped');
});

test('an empty field offers nothing and a failed lookup degrades to a plain name box', () => {
  const body = functionBody('buildRelativeFriendPicker');

  assert.match(body, /if \(!query\) \{ close\(\); return; \}/);
  assert.match(body, /catch \{\s*return; \/\/ a failed lookup/);
});

// ── keyboard, end to end ──────────────────────────────────────────────────────────────────────────

test('the field is a combobox that points at its menu', () => {
  const body = functionBody('buildRelativeFriendPicker');

  assert.match(body, /input\.setAttribute\('role', 'combobox'\)/);
  assert.match(body, /input\.setAttribute\('aria-controls', menuId\)/);
  assert.match(body, /input\.setAttribute\('aria-autocomplete', 'list'\)/);
  assert.match(body, /menu\.setAttribute\('role', 'listbox'\)/);
  // Expanded state has to track the menu both ways, or a screen reader announces a menu that is gone.
  assert.match(body, /input\.setAttribute\('aria-expanded', 'true'\)/);
  assert.match(body, /input\.setAttribute\('aria-expanded', 'false'\)/);
});

test('arrow keys move a highlight that is exposed as the active descendant', () => {
  const body = functionBody('buildRelativeFriendPicker');

  assert.match(body, /aria-activedescendant/, 'the highlight must be announced, not just painted');
  assert.match(body, /setActive\(\(active \+ 1\) % options\.length\)/, 'ArrowDown should wrap');
  assert.match(body, /setActive\(\(active - 1 \+ options\.length\) % options\.length\)/, 'ArrowUp should wrap');
  assert.match(body, /e\.key === 'ArrowDown' && menu\.hidden/, 'ArrowDown should reopen a dismissed menu');
});

test('Enter takes the highlighted friend and never falls through to the row', () => {
  const body = functionBody('buildRelativeFriendPicker');
  const enter = body.slice(body.indexOf("e.key === 'Enter'"));

  assert.match(enter, /e\.preventDefault\(\)/);
  assert.match(enter, /e\.stopPropagation\(\)/, 'the row also listens for Enter');
  assert.match(enter, /pick\(options\[active\]\.person\)/);
});

test('Escape dismisses the menu WITHOUT clearing what was typed', () => {
  const body = functionBody('buildRelativeFriendPicker');
  const esc = body.slice(body.indexOf("e.key === 'Escape'"), body.indexOf("e.key === 'ArrowDown'"));

  assert.match(esc, /close\(\)/);
  assert.doesNotMatch(esc, /input\.value\s*=/, 'the typed text is the reviewer\'s, not the menu\'s');
  // Only swallowed while the menu is open, so Escape still reaches whatever owns it otherwise.
  assert.match(esc, /if \(!menu\.hidden\) \{ e\.preventDefault\(\); e\.stopPropagation\(\); close\(\); \}/);
});

test('the picker does not trap focus: blur closes and never selects', () => {
  const body = functionBody('buildRelativeFriendPicker');

  assert.match(body, /input\.addEventListener\('blur', \(\) => \{ close\(\); \}\)/);
  assert.match(body, /li\.addEventListener\('mousedown'/,
    'a click must be taken on mousedown — blur fires first and would close the menu underneath it');
});

// ── linked vs typed ───────────────────────────────────────────────────────────────────────────────

test('typing after a pick retracts the link', () => {
  const body = functionBody('buildRelativeFriendPicker');
  const onInput = body.slice(body.indexOf("input.addEventListener('input'"));

  assert.match(onInput, /link = null/, 'otherwise a stale link is written under a name no longer shown');
  assert.match(onInput, /input\.classList\.remove\('is-linked'\)/);
  assert.match(onInput, /notify\(\)/, 'the row note has to re-describe the write');
});

test('a pick fills the field with the linked person\'s real name', () => {
  const body = functionBody('buildRelativeFriendPicker');
  const pick = body.slice(body.indexOf('const pick = '), body.indexOf('const render = '));

  assert.match(pick, /link = \{ personId: person\.personId, name: person\.name \}/);
  assert.match(pick, /input\.value = person\.name/, 'the half-typed query must not survive as the name');
  assert.match(pick, /input\.classList\.add\('is-linked'\)/);
});

test('the picker is attached to EVERY editable family row, not only nameless ones', () => {
  const body = functionBody('buildFindingPrimary');

  assert.match(body, /buildRelativeFriendPicker\(primary, relativeNameInput, contact/);
  assert.doesNotMatch(body, /namePlaceholder[^\n]*buildRelativeFriendPicker/,
    'an already-named row can be linked to an existing person too');
});

test('the contact\'s own person is passed in so it can be blocked', () => {
  const body = functionBody('buildRelativeFriendPicker');

  assert.match(body, /const selfId = contact && contact\.personId/);
  assert.match(body, /blocked: selfId \? \[selfId\] : \[\]/);
});

test('a blocked friend is shown and explained, not silently missing', () => {
  const body = functionBody('buildRelativeOption');

  assert.match(body, /li\.setAttribute\('aria-disabled', 'true'\)/);
  assert.match(body, /can’t be their own relative/);
  // Blocked rows are rendered but never enter the selectable set the keyboard walks.
  const render = functionBody('buildRelativeFriendPicker');
  assert.match(render, /if \(!person\.blocked\) \{/);
});

test('the accept path reads the LINK, not just the text in the field', () => {
  const accept = functionBody('acceptAssistantFinding');

  assert.match(accept, /findingRelativeIdentity\(row\.finding, row\.relativeNameInput\.value, row\.relativeLink, target\)/,
    'read at Accept time');
  const identity = functionBody('findingRelativeIdentity');
  assert.match(identity, /RA\.resolveRelativeIdentity\(/, 'routing stays in the pure module');
  assert.match(identity, /link: picker \? picker\.get\(\) : null/);
  assert.match(identity, /contactPersonId: target \? target\.personId : null/, 'so a self-link can be caught');
});

test('a linked row hides the birthday fields — the relative has a card of their own', () => {
  const body = nestedBody('const refreshRow = () => {');

  assert.match(body, /const linked = Boolean\(nameState && nameState\.linked\)/);
  assert.match(body, /relativeBirthday\.wrap\.hidden = linked/);
  assert.match(body, /if \(linked\) for \(const p of \[relativeBirthday\.month, relativeBirthday\.day, relativeBirthday\.year\]\) p\.value = ''/,
    'a value left behind in a hidden field would be read back at Accept');
});

// ── the menu's own presentation ───────────────────────────────────────────────────────────────────

test('the menu overlays the row instead of reflowing the card', () => {
  assert.match(STYLES, /\.assistant-finding-primary \{[^}]*position: relative/s,
    'the menu is absolutely positioned against the primary line');
  assert.match(STYLES, /\.assistant-people-menu \{[^}]*position: absolute/s);
  assert.match(STYLES, /\.assistant-people-menu \{[^}]*z-index/s);
  assert.match(STYLES, /\.assistant-people-menu \{[^}]*overflow-y: auto/s, 'a capped list still needs a ceiling');
});

test('the menu is themed with tokens, like the rest of the shell', () => {
  const menu = STYLES.slice(STYLES.indexOf('.assistant-people-menu {'), STYLES.indexOf('.assistant-people-empty'));

  assert.doesNotMatch(menu, /#[0-9a-fA-F]{3,8}\b/, 'no raw hex — the shell is themed');
  assert.match(menu, /var\(--/);
});

test('the row can name the label a link is STORED as, over the preload bridge', () => {
  // The review row's dropdown speaks a richer, gendered vocabulary than the app files links under, so
  // the note has to be able to say "Partner/Spouse" where the dropdown says "Wife".
  assert.match(PRELOAD, /assistantLinkRelationshipLabel: \(rel\) => appRelationshipLabel\(rel\)/);
  assert.match(PRELOAD, /require\('\.\/lib\/relationshipEquivalence'\)/, 'one shared mapping, not a copy');

  const body = functionBody('findingLinkLabel');
  assert.match(body, /window\.dunbar && window\.dunbar\.assistantLinkRelationshipLabel/);
  const refresh = nestedBody('const refreshRow = () => {');
  assert.match(refresh, /linkLabel: nameState && nameState\.linked \? findingLinkLabel\(relationship\) : null/,
    'only a LINKED row is filed under an app label');
});

test('a no-match menu says what typing will do instead', () => {
  const body = functionBody('buildRelativeFriendPicker');

  assert.match(body, /No friend matches[^\n]*keep typing to add them as a new name/);
});
