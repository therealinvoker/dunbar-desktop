'use strict';

// Guards the Assistant review card HEADER as an "open their card" target: clicking a contact's avatar
// or name in the review list opens that friend's detail slideout, the same drawer the Recently-updated
// rows and the suggested-update rows already open (openPersonCardFromReview).
//
// The decision underneath — WHOSE card a header opens, if anyone's — is pure and unit-tested in
// assistantReview.test.js. What is pinned HERE is the wiring that decision drives, exercised for real:
// renderer.js is a DOM-coupled browser module with no headless-importable helper, so we lift the one
// builder out of its source and run it in a vm against a minimal DOM that bubbles events the way a
// browser does. That is enough to press the thing rather than merely read it.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const RENDERER = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'renderer.js'), 'utf8');
const STYLES = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'styles.css'), 'utf8');
const DunbarAssistantReview = require('../renderer/assistantReview');

/** The source of a top-level `function name(...) { … }` in renderer.js, closing brace included. */
function functionSource(name) {
  const start = RENDERER.indexOf(`\nfunction ${name}(`);
  assert.notStrictEqual(start, -1, `${name}() should be defined`);
  const end = RENDERER.indexOf('\n}\n', start);
  assert.notStrictEqual(end, -1, `${name}() should be a top-level function`);
  return `${RENDERER.slice(start, end)}\n}`;
}

// ── a minimal DOM: enough to build the header and dispatch a bubbling event at it ─────────────────

function createElement(tag) {
  const el = {
    tagName: String(tag).toUpperCase(),
    className: '',
    textContent: '',
    childNodes: [],
    parentNode: null,
    attributes: new Map(),
    listeners: new Map(),
  };
  el.classList = {
    add(...names) {
      const set = new Set(el.className.split(/\s+/).filter(Boolean));
      for (const n of names) set.add(n);
      el.className = [...set].join(' ');
    },
    contains(name) {
      return el.className.split(/\s+/).filter(Boolean).includes(name);
    },
  };
  el.setAttribute = (key, value) => { el.attributes.set(key, String(value)); };
  el.getAttribute = (key) => (el.attributes.has(key) ? el.attributes.get(key) : null);
  el.hasAttribute = (key) => el.attributes.has(key);
  el.append = (...nodes) => {
    for (const node of nodes) {
      node.parentNode = el;
      el.childNodes.push(node);
    }
  };
  el.addEventListener = (type, fn) => {
    const list = el.listeners.get(type) || [];
    list.push(fn);
    el.listeners.set(type, list);
  };
  return el;
}

/** Fire `init` at `target` and let it bubble to the root, as a browser would. */
function dispatch(target, init) {
  const event = { ...init, target, defaultPrevented: false, bubbling: true };
  event.preventDefault = () => { event.defaultPrevented = true; };
  event.stopPropagation = () => { event.bubbling = false; };
  for (let node = target; node && event.bubbling; node = node.parentNode) {
    for (const fn of node.listeners.get(event.type) || []) fn.call(node, event);
  }
  return event;
}

/** Every descendant of `el`, depth-first. */
function descendants(el) {
  return el.childNodes.flatMap((child) => [child, ...descendants(child)]);
}

/** Build one review header, capturing every person id it tries to open. */
function buildHeader(contact, { owner = false } = {}) {
  const opened = [];
  const sandbox = {
    document: { createElement },
    window: { DunbarAssistantReview },
    buildContactAvatar: () => createElement('img'),
    badge: (text) => {
      const span = createElement('span');
      span.textContent = text;
      return span;
    },
    openPersonCardFromReview: (personId) => { opened.push(personId); },
  };
  const label = contact.personName || contact.handle;
  const build = vm.runInNewContext(
    `${functionSource('buildAssistantContactHeader')}\nbuildAssistantContactHeader;`,
    vm.createContext(sandbox),
  );
  return { header: build(contact, label, owner), opened, label };
}

const MATCHED = { handle: '+15551112222', matched: true, personId: 'p_paola', personName: 'Paola Velasquez Holmes' };
const UNMATCHED = { handle: '+15553334444', matched: false, personId: null };

// ── a matched contact opens their card ────────────────────────────────────────────────────────────

test('clicking a matched contact’s header opens THAT person’s detail drawer', () => {
  const { header, opened } = buildHeader(MATCHED);

  dispatch(header, { type: 'click' });

  assert.deepStrictEqual(opened, ['p_paola'], 'should open the person the card is about');
});

test('clicking the avatar or the name inside the header opens the card too', () => {
  const { header, opened } = buildHeader(MATCHED);
  const [avatar, name] = header.childNodes;

  dispatch(avatar, { type: 'click' });
  dispatch(name, { type: 'click' });

  assert.deepStrictEqual(opened, ['p_paola', 'p_paola'], 'the whole header is the target, not just its box');
});

test('the header announces itself as a named button and takes focus', () => {
  const { header } = buildHeader(MATCHED);

  assert.strictEqual(header.getAttribute('role'), 'button');
  assert.strictEqual(header.getAttribute('tabindex'), '0');
  assert.strictEqual(header.getAttribute('aria-label'), 'Open Paola Velasquez Holmes’s card');
  assert.ok(header.classList.contains('assistant-contact-header--clickable'), 'and it should look clickable');
});

// ── keyboard ──────────────────────────────────────────────────────────────────────────────────────

test('Enter and Space both open the card, and both swallow the key', () => {
  for (const key of ['Enter', ' ']) {
    const { header, opened } = buildHeader(MATCHED);

    const event = dispatch(header, { type: 'keydown', key });

    assert.deepStrictEqual(opened, ['p_paola'], `${JSON.stringify(key)} should open the card`);
    assert.strictEqual(event.defaultPrevented, true, 'Space must not scroll the review list');
  }
});

test('any other key falls through untouched', () => {
  const { header, opened } = buildHeader(MATCHED);

  const event = dispatch(header, { type: 'keydown', key: 'Tab' });

  assert.deepStrictEqual(opened, []);
  assert.strictEqual(event.defaultPrevented, false);
});

// ── nobody to open ────────────────────────────────────────────────────────────────────────────────

test('an unmatched contact’s header is inert: not clickable, not focusable, not announced', () => {
  const { header, opened } = buildHeader(UNMATCHED);

  dispatch(header, { type: 'click' });
  dispatch(header, { type: 'keydown', key: 'Enter' });

  assert.deepStrictEqual(opened, [], 'there is no person to open until Accept creates one');
  assert.strictEqual(header.hasAttribute('tabindex'), false, 'it must not be a focus stop');
  assert.strictEqual(header.getAttribute('role'), null);
  assert.strictEqual(header.getAttribute('aria-label'), null);
  assert.strictEqual(
    header.classList.contains('assistant-contact-header--clickable'), false,
    'and it must not look clickable',
  );
});

test('an owner with no designated contact stays inert; a designated one opens their own card', () => {
  const sentinel = buildHeader(
    { handle: 'me/unknown', isOwner: true, matched: false, personId: 'you', personName: 'Ryan Holmes' },
    { owner: true },
  );
  dispatch(sentinel.header, { type: 'click' });
  assert.deepStrictEqual(sentinel.opened, [], "the synthetic 'you' id has no card behind it");
  assert.strictEqual(sentinel.header.hasAttribute('tabindex'), false);

  const designated = buildHeader(
    { handle: 'me/unknown', isOwner: true, matched: true, personId: 'p_self', personName: 'Ryan Holmes' },
    { owner: true },
  );
  dispatch(designated.header, { type: 'click' });
  assert.deepStrictEqual(designated.opened, ['p_self']);
  assert.strictEqual(designated.header.getAttribute('aria-label'), 'Open your card');
});

// ── the card's own controls are never swallowed ───────────────────────────────────────────────────
// The header is a click target; the Accept/Reject buttons, the new-person name field, the relationship
// dropdown and the friend picker are not. They are SIBLINGS of the header inside the card, so scoping
// the listener to the header — rather than to the card — is what keeps a press on one of them from
// also navigating away mid-edit.

test('a click on a control elsewhere in the card never navigates', () => {
  const { header, opened } = buildHeader(MATCHED);
  const card = createElement('div');
  card.append(header);
  for (const tag of ['button', 'input', 'select']) {
    const control = createElement(tag);
    card.append(control);
    dispatch(control, { type: 'click' });
  }

  assert.deepStrictEqual(opened, [], 'the card is not the target — only the header is');
});

test('the header itself holds nothing interactive that could be swallowed', () => {
  const { header } = buildHeader(MATCHED);

  const interactive = descendants(header)
    .map((el) => el.tagName)
    .filter((tag) => ['BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'A'].includes(tag));

  assert.deepStrictEqual(interactive, [], 'avatar + name + badge only');
});

// ── the card builder still uses it, and the affordance exists ─────────────────────────────────────

test('the review card builds its header through this one path', () => {
  assert.match(
    RENDERER,
    /card\.append\(buildAssistantContactHeader\(contact, contactLabel, owner\)\);/,
    'buildAssistantContactCard should not hand-roll a second header',
  );
});

test('the clickable header reuses the review list’s existing hover/focus idiom', () => {
  assert.match(STYLES, /\.assistant-contact-header--clickable \{[^}]*cursor: pointer;/);
  assert.match(STYLES, /\.assistant-contact-header--clickable:hover \{[^}]*background:/);
  assert.match(STYLES, /\.assistant-contact-header--clickable:focus-visible \{[^}]*outline: 2px solid var\(--c-accent\);/);
});
