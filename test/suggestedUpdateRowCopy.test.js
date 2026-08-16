'use strict';

// Guards the sentence on a "Suggested updates" ROW — the line a user actually reads before deciding to
// accept someone's details.
//
// It has to distinguish two situations that look identical in the data model. A friend sending their
// own card is a SELF-SHARE ("Ethan Reid shared their email"). A friend forwarding SOMEONE ELSE's card
// is a third-party share, and the same sentence then claims the subject sent details they never sent:
// Ryan forwarded his brother's card and the row read "Ethan Reid shared their email — review it."
// The write was already correct (it targets Ethan); the words were not.
//
// The sentence itself is pure and unit-tested in infoReview.test.js. What is pinned HERE is that the
// row actually renders it — renderer.js is a DOM-coupled browser module with no headless entry point,
// so, following assistantContactHeader.test.js, we lift the one builder out of its source and run it
// in a vm against a minimal DOM. The avatar and the accept target are asserted alongside the copy,
// because naming the sharer must NOT drag the row's identity off the subject.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const RENDERER = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'renderer.js'), 'utf8');
const DunbarInfoReview = require('../renderer/infoReview');

/** The source of a top-level `function name(...) { … }` in renderer.js, closing brace included. */
function functionSource(name) {
  const start = RENDERER.indexOf(`\nfunction ${name}(`);
  assert.notStrictEqual(start, -1, `${name}() should be defined`);
  const end = RENDERER.indexOf('\n}\n', start);
  assert.notStrictEqual(end, -1, `${name}() should be a top-level function`);
  return `${RENDERER.slice(start, end)}\n}`;
}

// ── a minimal DOM: enough to build the row and read the text it produced ──────────────────────────

function createElement(tag) {
  const el = {
    tagName: String(tag).toUpperCase(),
    className: '',
    textContent: '',
    childNodes: [],
    attributes: new Map(),
  };
  el.classList = {
    add(...names) {
      const set = new Set(el.className.split(/\s+/).filter(Boolean));
      for (const n of names) set.add(n);
      el.className = [...set].join(' ');
    },
  };
  el.setAttribute = (key, value) => { el.attributes.set(key, String(value)); };
  el.getAttribute = (key) => (el.attributes.has(key) ? el.attributes.get(key) : null);
  el.append = (...nodes) => el.childNodes.push(...nodes);
  el.addEventListener = () => {};
  return el;
}

function createTextNode(text) {
  return { tagName: '#text', textContent: String(text), childNodes: [], attributes: new Map() };
}

/** Everything the row reads out loud, in order — the browser's `textContent`, near enough. */
function textOf(el) {
  if (!el.childNodes.length) return el.textContent || '';
  return el.childNodes.map(textOf).join('');
}

function descendants(el) {
  return (el.childNodes || []).flatMap((child) => [child, ...descendants(child)]);
}

function withClass(el, className) {
  return descendants(el).find((n) => (n.className || '').split(/\s+/).includes(className)) || null;
}

/** Build one suggested-update row, capturing the label the avatar was built for. */
function buildRow(proposal) {
  const avatars = [];
  const sandbox = {
    document: { createElement, createTextNode },
    window: { DunbarInfoReview },
    buildContactAvatar: (contact, label) => {
      avatars.push({ contact, label });
      const img = createElement('img');
      img.className = 'assistant-textback-avatar';
      return img;
    },
    button: (label, variant, onClick) => {
      const el = createElement('button');
      el.className = `btn ${variant}`;
      el.textContent = label;
      el.onClick = onClick;
      return el;
    },
    textbackDisplayName: (p) => DunbarInfoReview.displayName(p),
    textbackFieldsPhrase: (p) => DunbarInfoReview.fieldsPhrase(p),
    formatInfoValue: (field, answers) => String((answers && answers[field]) || ''),
    INFO_FIELD_PILL: { email: 'Email', phone: 'Phone', mailing_address: 'Address' },
    openPersonCardFromReview: () => {},
    acceptInfoTextback: () => {},
    dismissInfoTextback: () => {},
  };
  const build = vm.runInNewContext(
    `${functionSource('buildInfoTextbackItem')}\nbuildInfoTextbackItem;`,
    vm.createContext(sandbox),
  );
  return { row: build(proposal), avatars };
}

/** Ryan forwards his brother Ethan's card. The subject and the sharer are different people. */
const THIRD_PARTY = {
  personId: 'ethan',
  name: 'Ethan Reid',
  fields: ['email'],
  answers: { email: 'ethanangus09@gmail.com' },
  sharedBy: { personId: 'ryan', name: 'Ryan Reid' },
  reply: { text: 'Ryan Reid shared a contact card for Ethan Reid' },
};

/** Sam texts back their own address in answer to an Assistant Request. */
const SELF = {
  token: 't1',
  personId: 'p_sam',
  name: 'Sam',
  fields: ['mailing_address'],
  answers: { mailing_address: '1 New Rd, Reno, NV 89501' },
  reply: { handle: '+14155550100' },
};

test('a third-party row names the SHARER and the SUBJECT', () => {
  const { row } = buildRow(THIRD_PARTY);
  const sentence = textOf(withClass(row, 'assistant-textback-primary'));
  assert.strictEqual(sentence, 'Ryan Reid shared Ethan Reid’s email — review it.');
});

test('a self-share row still reads "their"', () => {
  const { row } = buildRow(SELF);
  const sentence = textOf(withClass(row, 'assistant-textback-primary'));
  assert.strictEqual(sentence, 'Sam shared their address — review it.');
});

test('multiple fields read correctly in both cases', () => {
  const third = buildRow({
    ...THIRD_PARTY,
    fields: ['email', 'phone'],
    answers: { email: 'e@x.com', phone: '+16043071535' },
  }).row;
  assert.strictEqual(
    textOf(withClass(third, 'assistant-textback-primary')),
    'Ryan Reid shared Ethan Reid’s email and phone number — review it.',
  );

  const self = buildRow({
    ...SELF,
    fields: ['email', 'phone'],
    answers: { email: 'e@x.com', phone: '+16043071535' },
  }).row;
  assert.strictEqual(
    textOf(withClass(self, 'assistant-textback-primary')),
    'Sam shared their email and phone number — review it.',
  );
});

test('the row stays anchored to the SUBJECT: their avatar, their record', () => {
  const { row, avatars } = buildRow(THIRD_PARTY);

  // Naming Ryan in the sentence must not make the row about Ryan — the photo/initials and the write
  // both belong to Ethan, whose card is the one being updated.
  assert.strictEqual(avatars.length, 1);
  assert.strictEqual(avatars[0].contact.personId, 'ethan');
  assert.strictEqual(avatars[0].label, 'Ethan Reid');
  assert.strictEqual(withClass(row, 'assistant-textback-body').getAttribute('role'), 'button');
});

test('the spoken labels make the same distinction the sentence does', () => {
  const { row } = buildRow(THIRD_PARTY);
  assert.strictEqual(row.getAttribute('aria-label'), 'Suggested update from Ryan Reid, for Ethan Reid');
  assert.strictEqual(
    withClass(row, 'assistant-textback-body').getAttribute('aria-label'),
    'Review email from Ryan Reid, for Ethan Reid on their card',
  );
  assert.strictEqual(
    descendants(row).find((n) => n.textContent === 'Accept').getAttribute('aria-label'),
    'Accept the email Ryan Reid shared for Ethan Reid',
  );
});

test('the self-share labels are untouched', () => {
  const { row } = buildRow(SELF);
  assert.strictEqual(row.getAttribute('aria-label'), 'Suggested update from Sam');
  assert.strictEqual(
    withClass(row, 'assistant-textback-body').getAttribute('aria-label'),
    'Review address from Sam on their card',
  );
  assert.strictEqual(
    descendants(row).find((n) => n.textContent === 'Accept').getAttribute('aria-label'),
    'Accept the address Sam shared',
  );
});

test('the extracted value is still the only reply content shown', () => {
  const { row } = buildRow(THIRD_PARTY);
  const rendered = textOf(row);
  assert.match(rendered, /ethanangus09@gmail\.com/);
  assert.doesNotMatch(rendered, /contact card/, 'the raw excerpt never reaches the row');
});
