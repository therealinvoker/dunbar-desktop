'use strict';

// Unit tests for the device-local chat history store (lib/agentChat/store.js): create/append/list/get,
// auto-titling, rename, delete, durability across store instances, and corrupt-file recovery.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createStore } = require('../lib/agentChat/store');

function tempFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar-agentchat-'));
  return path.join(dir, 'agent-chat.json');
}

test('creates, appends, and reads back a conversation', () => {
  const filePath = tempFile();
  const store = createStore({ filePath });
  const convo = store.create();
  assert.ok(convo.id);
  store.append(convo.id, { role: 'user', content: 'How many people am I overdue with?' });
  store.append(convo.id, { role: 'assistant', content: 'Three.' });

  const got = store.get(convo.id);
  assert.equal(got.messages.length, 2);
  assert.equal(got.messages[0].content, 'How many people am I overdue with?');
  // auto-title from the first user message
  assert.match(got.title, /overdue/);
});

test('append creates the conversation when the id is unknown', () => {
  const store = createStore({ filePath: tempFile() });
  const convo = store.append('brand-new', { role: 'user', content: 'hi' });
  assert.equal(convo.id, 'brand-new');
  assert.equal(store.get('brand-new').messages.length, 1);
});

test('list is sorted most-recently-updated first', async () => {
  const store = createStore({ filePath: tempFile() });
  const a = store.create({ title: 'A' });
  await new Promise((r) => setTimeout(r, 2));
  const b = store.create({ title: 'B' });
  store.append(a.id, { role: 'user', content: 'later ping to A' });
  const list = store.list();
  assert.equal(list[0].id, a.id, 'A was updated last so it should be first');
  assert.equal(list.length, 2);
  void b;
});

test('rename and delete work', () => {
  const store = createStore({ filePath: tempFile() });
  const convo = store.create();
  store.rename(convo.id, 'My renamed chat');
  assert.equal(store.get(convo.id).title, 'My renamed chat');
  assert.equal(store.remove(convo.id), true);
  assert.equal(store.get(convo.id), null);
  assert.equal(store.remove(convo.id), false);
});

test('persists across separate store instances on the same file', () => {
  const filePath = tempFile();
  const s1 = createStore({ filePath });
  const convo = s1.create();
  s1.append(convo.id, { role: 'user', content: 'persist me' });

  const s2 = createStore({ filePath });
  const got = s2.get(convo.id);
  assert.ok(got);
  assert.equal(got.messages[0].content, 'persist me');
});

test('recovers from a corrupt file by starting clean', () => {
  const filePath = tempFile();
  fs.writeFileSync(filePath, 'not json at all', 'utf8');
  const store = createStore({ filePath });
  assert.deepEqual(store.list(), []);
  const convo = store.create();
  assert.ok(convo.id);
  assert.equal(store.list().length, 1);
});

test('stores optional message meta', () => {
  const store = createStore({ filePath: tempFile() });
  const convo = store.create();
  store.append(convo.id, { role: 'assistant', content: 'added', meta: { kind: 'write', ok: true } });
  assert.deepEqual(store.get(convo.id).messages[0].meta, { kind: 'write', ok: true });
});
