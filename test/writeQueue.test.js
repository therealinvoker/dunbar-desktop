'use strict';

// Unit tests for lib/writeQueue.js — the async mutex that serializes MCP writes against a mid-session
// full-DB sync (hydrateFromBytes). Verifies FIFO non-overlapping execution and that a rejecting job
// never wedges the queue.

const test = require('node:test');
const assert = require('node:assert');

const { runExclusive } = require('../lib/writeQueue');

test('writeQueue: runs jobs one at a time, in FIFO order (no overlap)', async () => {
  const events = [];
  let active = 0;
  const job = (label) =>
    runExclusive(async () => {
      active += 1;
      assert.strictEqual(active, 1, 'no two jobs run concurrently');
      events.push(`start:${label}`);
      await new Promise((r) => setTimeout(r, 10));
      events.push(`end:${label}`);
      active -= 1;
      return label;
    });

  const results = await Promise.all([job('a'), job('b'), job('c')]);

  assert.deepStrictEqual(results, ['a', 'b', 'c']);
  assert.deepStrictEqual(events, ['start:a', 'end:a', 'start:b', 'end:b', 'start:c', 'end:c']);
});

test('writeQueue: a rejecting job propagates to its caller but does not block the next', async () => {
  const boom = runExclusive(async () => {
    throw new Error('boom');
  });
  await assert.rejects(boom, /boom/);

  const after = await runExclusive(async () => 'ok');
  assert.strictEqual(after, 'ok');
});

test('writeQueue: the return value of the job is forwarded to the caller', async () => {
  const value = await runExclusive(() => 42);
  assert.strictEqual(value, 42);
});
