'use strict';

// Unit tests for the agent-chat tool catalog (lib/agentChat/tools.js): read/write classification, the
// read dispatch against a fake appdb handle, error handling, labels, and the prompt catalog text.

const test = require('node:test');
const assert = require('node:assert');

const tools = require('../lib/agentChat/tools');

// A fake appdb whose synchronous handle() returns no rows — enough for the read queries to run and
// return valid, empty-shaped payloads without a real database.
const emptyAppdb = { handle: () => ({ rows: [] }) };

test('classifies read vs write tools', () => {
  assert.equal(tools.isReadTool('search_people'), true);
  assert.equal(tools.isReadTool('create_friend'), false);
  assert.equal(tools.isWriteTool('create_friend'), true);
  assert.equal(tools.isWriteTool('update_friend'), true);
  assert.equal(tools.isWriteTool('create_circle'), true);
  assert.equal(tools.isWriteTool('message_circle'), true);
  assert.equal(tools.isWriteTool('search_people'), false);
  assert.equal(tools.isKnownTool('get_insights'), true);
  assert.equal(tools.isKnownTool('find_people_by_location'), true);
  assert.equal(tools.isKnownTool('nope'), false);
  assert.equal(tools.writeOp('create_friend'), 'create');
  assert.equal(tools.writeOp('update_friend'), 'update');
  assert.equal(tools.writeOp('create_circle'), 'groupPeople');
  assert.equal(tools.writeOp('message_circle'), 'messageCircle');
  assert.equal(tools.writeOp('search_people'), null);
});

test('message_circle is the only SEND tool (handled in main, not the app bridge)', () => {
  assert.equal(tools.isSendTool('message_circle'), true);
  assert.equal(tools.isSendTool('create_circle'), false);
  assert.equal(tools.isSendTool('create_friend'), false);
  assert.equal(tools.isSendTool('search_people'), false);
});

test('runReadTool returns ok payloads for known tools', () => {
  const r = tools.runReadTool(emptyAppdb, 'search_people', { query: 'ada' });
  assert.equal(r.ok, true);
  assert.equal(r.tool, 'search_people');
  assert.deepEqual(r.data.people, []);

  const loc = tools.runReadTool(emptyAppdb, 'find_people_by_location', { query: 'vancouver' });
  assert.equal(loc.ok, true);
  assert.equal(loc.tool, 'find_people_by_location');
  assert.deepEqual(loc.data.people, []);

  const insights = tools.runReadTool(emptyAppdb, 'get_insights', {});
  assert.equal(insights.ok, true);
  assert.equal(typeof insights.data.total, 'number');
});

test('runReadTool fails cleanly for an unknown tool', () => {
  const r = tools.runReadTool(emptyAppdb, 'does_not_exist', {});
  assert.equal(r.ok, false);
  assert.match(r.error, /unknown read tool/);
});

test('runReadTool never throws when the query errors', () => {
  const boom = { handle: () => { throw new Error('db exploded'); } };
  const r = tools.runReadTool(boom, 'list_people', {});
  assert.equal(r.ok, false);
  assert.match(r.error, /db exploded/);
});

test('toolLabel produces human summaries', () => {
  assert.match(tools.toolLabel('search_people', { query: 'sam' }), /sam/);
  assert.match(tools.toolLabel('find_people_by_location', { query: 'oslo' }), /oslo/);
  assert.match(tools.toolLabel('create_friend', { name: 'Ada' }), /Ada/);
  assert.match(tools.toolLabel('update_friend', { id: 'p1' }), /p1/);
  assert.match(tools.toolLabel('create_circle', { name: 'Vancouver' }), /Vancouver/);
  assert.match(tools.toolLabel('message_circle', { personIds: ['a', 'b', 'c'] }), /3 people/);
});

test('catalogText lists every tool for the prompt', () => {
  const text = tools.catalogText();
  for (const name of ['search_people', 'find_people_by_location', 'get_person', 'list_circles', 'create_friend', 'update_friend', 'create_circle', 'message_circle']) {
    assert.ok(text.includes(name), `catalog should mention ${name}`);
  }
  assert.match(text, /READ TOOLS/);
  assert.match(text, /WRITE TOOLS/);
});
