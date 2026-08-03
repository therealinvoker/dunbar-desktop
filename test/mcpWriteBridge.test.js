'use strict';

// Unit tests for lib/mcpWriteBridge.js — forwards an MCP write INTO the app view via
// webContents.executeJavaScript against the window.__dunbarCreateFriend/__dunbarUpdateFriend hooks.
// A fake webContents captures the injected script + returns a canned result.

const test = require('node:test');
const assert = require('node:assert');

const mcpWriteBridge = require('../lib/mcpWriteBridge');

/** A fake guest webContents whose executeJavaScript records the script and returns `result`. */
function fakeContents(result, { throwErr = null, destroyed = false } = {}) {
  const scripts = [];
  return {
    scripts,
    isDestroyed: () => destroyed,
    executeJavaScript: async (script) => {
      scripts.push(script);
      if (throwErr) throw throwErr;
      return result;
    },
  };
}

test('mcpWriteBridge: forwards create to __dunbarCreateFriend and returns the result', async () => {
  const contents = fakeContents({ ok: true, id: 'new_1', fields: [] });
  mcpWriteBridge.configure({ getAppViewContents: () => contents });

  const out = await mcpWriteBridge.forwardWrite('create', { name: 'Ada', phone: '555' });

  assert.deepStrictEqual(out, { ok: true, id: 'new_1', fields: [] });
  assert.match(contents.scripts[0], /__dunbarCreateFriend/);
  // The input is embedded as a JSON literal in the injected script.
  assert.match(contents.scripts[0], /"name":"Ada"/);
});

test('mcpWriteBridge: forwards update to __dunbarUpdateFriend', async () => {
  const contents = fakeContents({ ok: true, id: 'p1', fields: [] });
  mcpWriteBridge.configure({ getAppViewContents: () => contents });

  const out = await mcpWriteBridge.forwardWrite('update', { id: 'p1', email: 'x@y.com' });

  assert.strictEqual(out.ok, true);
  assert.match(contents.scripts[0], /__dunbarUpdateFriend/);
});

test('mcpWriteBridge: forwards addRelationships to __dunbarAddRelationships', async () => {
  const contents = fakeContents({ ok: true, added: 1, skipped: 0, results: [] });
  mcpWriteBridge.configure({ getAppViewContents: () => contents });

  const out = await mcpWriteBridge.forwardWrite('addRelationships', {
    personId: 'p1',
    items: [{ name: 'Jamie', relationship: 'wife' }],
  });

  assert.strictEqual(out.ok, true);
  assert.match(contents.scripts[0], /__dunbarAddRelationships/);
  // The input is embedded as a JSON literal in the injected script.
  assert.match(contents.scripts[0], /"relationship":"wife"/);
});

test('mcpWriteBridge: forwards applyInfoAnswer to __dunbarApplyInfoAnswer with token + answers', async () => {
  const contents = fakeContents({ ok: true, applied: true });
  mcpWriteBridge.configure({ getAppViewContents: () => contents });

  const out = await mcpWriteBridge.forwardWrite('applyInfoAnswer', {
    token: 'tok1',
    answers: { email: 'x@y.com' },
  });

  assert.deepStrictEqual(out, { ok: true, applied: true });
  assert.match(contents.scripts[0], /__dunbarApplyInfoAnswer/);
  assert.match(contents.scripts[0], /"token":"tok1"/);
});

test('mcpWriteBridge: forwards applyInfoAnswerToPerson to __dunbarApplyInfoAnswerToPerson with personId + answers', async () => {
  const contents = fakeContents({ ok: true, applied: true });
  mcpWriteBridge.configure({ getAppViewContents: () => contents });

  const out = await mcpWriteBridge.forwardWrite('applyInfoAnswerToPerson', {
    personId: 'p1',
    answers: { email: 'x@y.com' },
  });

  assert.deepStrictEqual(out, { ok: true, applied: true });
  assert.match(contents.scripts[0], /__dunbarApplyInfoAnswerToPerson/);
  assert.match(contents.scripts[0], /"personId":"p1"/);
});

test('mcpWriteBridge: forwards listPendingInfoRequests to __dunbarListPendingInfoRequests', async () => {
  const contents = fakeContents({ ok: true, requests: [{ token: 't', personId: 'p', handles: [] }] });
  mcpWriteBridge.configure({ getAppViewContents: () => contents });

  const out = await mcpWriteBridge.forwardWrite('listPendingInfoRequests', {});

  assert.strictEqual(out.ok, true);
  assert.match(contents.scripts[0], /__dunbarListPendingInfoRequests/);
});

test('mcpWriteBridge: returns a structured error when the app view is not attached', async () => {
  mcpWriteBridge.configure({ getAppViewContents: () => null });

  const out = await mcpWriteBridge.forwardWrite('create', { name: 'Ada' });

  assert.strictEqual(out.ok, false);
  assert.match(out.error, /app view is not ready/i);
});

test('mcpWriteBridge: returns a structured error when the guest webContents is destroyed', async () => {
  const contents = fakeContents({ ok: true }, { destroyed: true });
  mcpWriteBridge.configure({ getAppViewContents: () => contents });

  const out = await mcpWriteBridge.forwardWrite('create', { name: 'Ada' });

  assert.strictEqual(out.ok, false);
  assert.strictEqual(contents.scripts.length, 0);
});

test('mcpWriteBridge: an executeJavaScript throw becomes a structured error (no throw)', async () => {
  const contents = fakeContents(null, { throwErr: new Error('inject failed') });
  mcpWriteBridge.configure({ getAppViewContents: () => contents });

  const out = await mcpWriteBridge.forwardWrite('update', { id: 'p1' });

  assert.strictEqual(out.ok, false);
  assert.match(out.error, /inject failed/);
});

test('mcpWriteBridge: a non-object result becomes a structured error', async () => {
  const contents = fakeContents(undefined);
  mcpWriteBridge.configure({ getAppViewContents: () => contents });

  const out = await mcpWriteBridge.forwardWrite('create', { name: 'Ada' });

  assert.strictEqual(out.ok, false);
  assert.match(out.error, /no result/i);
});

test('mcpWriteBridge: an unknown op is rejected cleanly', async () => {
  const contents = fakeContents({ ok: true });
  mcpWriteBridge.configure({ getAppViewContents: () => contents });

  const out = await mcpWriteBridge.forwardWrite('delete', { id: 'p1' });

  assert.strictEqual(out.ok, false);
  assert.match(out.error, /unknown write op/i);
});
