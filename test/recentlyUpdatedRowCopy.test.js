'use strict';

// Guards the sentence on a "Recently updated" ROW.
//
// It used to read "Rob updated their details." for every row, which left the user unable to see WHAT
// had changed — and, when the update was unexpected, unable to tell a real update from a false one. The
// detail was never missing from the data; `listRecentlyUpdatedPeople` simply didn't carry it, so the
// row had nothing to say. It now names the field: "Rob updated their birthday."
//
// The wording is pure and unit-tested next door (recentlyUpdated.test.js for the line, appdb.test.js
// for the field list). What is pinned HERE is that the row renders it — renderer.js is a DOM-coupled
// browser module with no headless entry point, so, following assistantContactHeader.test.js, we lift
// the builder out of its source and run it in a vm against a minimal DOM. The fallback is exercised
// too, because rows answered before this existed must keep rendering.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const RENDERER = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'renderer.js'), 'utf8');
const DunbarInfoReview = require('../renderer/infoReview');
const DunbarRecentlyUpdated = require('../renderer/recentlyUpdated');

/** The source of a top-level `function name(...) { … }` in renderer.js, closing brace included. */
function functionSource(name) {
  const start = RENDERER.indexOf(`\nfunction ${name}(`);
  assert.notStrictEqual(start, -1, `${name}() should be defined`);
  const end = RENDERER.indexOf('\n}\n', start);
  assert.notStrictEqual(end, -1, `${name}() should be a top-level function`);
  return `${RENDERER.slice(start, end)}\n}`;
}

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

const NOW = Date.UTC(2026, 7, 16, 12, 0, 0);

function buildRow(entry) {
  const sandbox = {
    document: { createElement, createTextNode },
    window: { DunbarInfoReview, DunbarRecentlyUpdated },
    buildContactAvatar: () => createElement('img'),
    openPersonCardFromReview: () => {},
    undoRecentlyUpdated: () => {},
    dismissRecentlyUpdated: () => {},
  };
  const build = vm.runInNewContext(
    `${functionSource('buildRecentlyUpdatedItem')}\nbuildRecentlyUpdatedItem;`,
    vm.createContext(sandbox),
  );
  return build(entry, NOW);
}

/** The sentence the row shows, without the relative-time line beneath it. */
function sentenceOf(row) {
  return textOf(withClass(row, 'assistant-textback-primary'));
}

test('a birthday answer says so', () => {
  const row = buildRow({ personId: 'p1', name: 'Rob', infoUpdatedAt: NOW, fields: ['birthday'] });
  assert.strictEqual(sentenceOf(row), 'Rob updated their birthday.');
});

test('several details read as a list', () => {
  const row = buildRow({
    personId: 'p2',
    name: 'Mia',
    infoUpdatedAt: NOW,
    fields: ['mailing_address', 'birthday'],
  });
  assert.strictEqual(sentenceOf(row), 'Mia updated their address and birthday.');
});

test('all four details still read naturally', () => {
  const row = buildRow({
    personId: 'p3',
    name: 'Ada',
    infoUpdatedAt: NOW,
    fields: ['mailing_address', 'birthday', 'email', 'phone'],
  });
  assert.strictEqual(sentenceOf(row), 'Ada updated their address, birthday, email and phone number.');
});

test('a row with no recorded detail keeps the wording it always had', () => {
  // Everything answered before the field was carried through looks like this, so this is the shape
  // most existing rows arrive in — it must still render, just without naming anything.
  const row = buildRow({ personId: 'p4', name: 'Sasha', infoUpdatedAt: NOW });
  assert.strictEqual(sentenceOf(row), 'Sasha updated their details.');
  assert.strictEqual(sentenceOf(buildRow({ personId: 'p5', name: 'Sasha', fields: [] })), 'Sasha updated their details.');
});

test('the spoken label matches the sentence', () => {
  const named = buildRow({ personId: 'p1', name: 'Rob', infoUpdatedAt: NOW, fields: ['birthday'] });
  assert.strictEqual(named.getAttribute('aria-label'), 'Rob updated their birthday');

  const anonymous = buildRow({ personId: 'p4', name: 'Sasha', infoUpdatedAt: NOW });
  assert.strictEqual(anonymous.getAttribute('aria-label'), 'Sasha updated their details');
});

test('the value itself is never shown — only which detail changed', () => {
  const row = buildRow({
    personId: 'p1',
    name: 'Rob',
    infoUpdatedAt: NOW,
    fields: ['birthday'],
    // Even if an answer payload ever rode along on the entry, the row must not print it.
    answers: { birthday: { month: 12, day: 30 } },
  });
  assert.doesNotMatch(sentenceOf(row), /12|30|December/);
});
