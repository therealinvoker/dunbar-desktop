'use strict';

// End-to-end tests for the in-app MCP server (lib/mcpServer.js): it binds 127.0.0.1, mints + persists
// a bearer token, rejects unauthenticated requests (401), and — over the real MCP Streamable HTTP
// transport with a valid token — lists/calls the read-only tools and reads a resource. This also
// exercises the exact client transport the bundled stdio bridge reuses.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const appdb = require('../lib/appdb');
const mcpServer = require('../lib/mcpServer');

const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');

async function seedDb() {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar-mcpsrv-')), 'dunbar.db');
  await appdb.initAppDb(file);
  appdb.handle({
    op: 'run',
    sql: "INSERT INTO circles (key,label,short_label,position,cadence_days,is_builtin,created_at) VALUES ('inner','Inner','In',0,7,1,0)",
  });
  appdb.handle({
    op: 'run',
    sql:
      "INSERT INTO people (id,name,initials,circle,cadence,channel_label,email,score,contact_anchor_real,anchor_phase_zero,last_contact_at,created_at,hidden) " +
      "VALUES ('p1','Ada Lovelace','AL','inner','Weekly','',?,50,1,1,0,0,0)",
    params: ['ada@example.com'],
  });
}

/** Raw HTTP POST helper (used for the no-auth 401 check). */
function rawPost(port, headers, bodyObj) {
  return new Promise((resolve, reject) => {
    const body = Buffer.from(JSON.stringify(bodyObj), 'utf8');
    const req = http.request(
      { host: '127.0.0.1', port, path: '/mcp', method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': body.length, Accept: 'application/json, text/event-stream', ...headers } },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}

test('mcp server: binds loopback, persists a stable token, and serves tools over the real transport', async (t) => {
  await seedDb();
  const started = await mcpServer.start({ appdb });
  t.after(() => mcpServer.stop());

  assert.strictEqual(started.running, true);
  assert.strictEqual(started.host, '127.0.0.1');
  assert.ok(started.port > 0, 'listening on a port');
  assert.ok(started.token && started.token.length >= 32, 'a bearer token was minted');
  // Token is persisted to settings (stable across launches).
  const persisted = appdb.handle({ op: 'all', sql: 'SELECT value FROM settings WHERE key = ?', params: [mcpServer.SETTING_TOKEN] }).rows[0].value;
  assert.strictEqual(persisted, started.token);

  // Unauthenticated request → 401.
  const noAuth = await rawPost(started.port, {}, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  assert.strictEqual(noAuth.status, 401);

  // Authenticated MCP client over Streamable HTTP.
  const transport = new StreamableHTTPClientTransport(new URL(started.url), {
    requestInit: { headers: { Authorization: `Bearer ${started.token}` } },
  });
  const client = new Client({ name: 'test-client', version: '1' });
  await client.connect(transport);

  const tools = (await client.listTools()).tools.map((tool) => tool.name).sort();
  assert.deepStrictEqual(tools, [
    'check_permissions',
    'create_circle',
    'create_friend',
    'find_people_by_location',
    'get_insights',
    'get_person',
    'list_birthdays',
    'list_circles',
    'list_drifting',
    'list_due_today',
    'list_people',
    'message_circle',
    'search_people',
    'update_friend',
  ]);
  // message_circle IS exposed on the external MCP server (a consent-gated macOS Messages SEND, executed
  // in main via the injected sender) — so a connected client can text a circle on the user's behalf.
  assert.ok(tools.includes('message_circle'), 'message_circle must be exposed on the MCP server');

  // Call a tool and parse its JSON text content.
  const listed = await client.callTool({ name: 'list_people', arguments: {} });
  const payload = JSON.parse(listed.content[0].text);
  assert.strictEqual(payload.total, 1);
  assert.strictEqual(payload.people[0].name, 'Ada Lovelace');

  // search tool
  const found = await client.callTool({ name: 'search_people', arguments: { query: 'lovelace' } });
  assert.strictEqual(JSON.parse(found.content[0].text).people[0].id, 'p1');

  // Resources: static list + template read.
  const resources = (await client.listResources()).resources.map((r) => r.uri).sort();
  assert.ok(resources.includes('dunbar://people'));
  assert.ok(resources.includes('dunbar://circles'));
  assert.ok(resources.includes('dunbar://today'));

  const personRes = await client.readResource({ uri: 'dunbar://person/p1' });
  const personPayload = JSON.parse(personRes.contents[0].text);
  assert.strictEqual(personPayload.found, true);
  assert.strictEqual(personPayload.person.id, 'p1');

  await client.close();
});

test('mcp server: a wrong bearer token is rejected (401)', async (t) => {
  await seedDb();
  const started = await mcpServer.start({ appdb });
  t.after(() => mcpServer.stop());

  const bad = await rawPost(started.port, { Authorization: 'Bearer not-the-token' }, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  assert.strictEqual(bad.status, 401);
});

test('mcp server: isEnabled/setEnabled persist the toggle (default ON when unset)', async () => {
  await seedDb();
  // Ships enabled by default: an unset setting reads as ON, and only an explicit disable turns it off.
  assert.strictEqual(mcpServer.isEnabled(appdb), true);
  mcpServer.setEnabled(appdb, false);
  assert.strictEqual(mcpServer.isEnabled(appdb), false);
  mcpServer.setEnabled(appdb, true);
  assert.strictEqual(mcpServer.isEnabled(appdb), true);
});

test('mcp server: areWritesEnabled/setWritesEnabled persist the write-consent gate (default ON when unset)', async () => {
  await seedDb();
  // Writes also ship enabled by default; only an explicit disable rejects create_friend/update_friend.
  assert.strictEqual(mcpServer.areWritesEnabled(appdb), true);
  mcpServer.setWritesEnabled(appdb, false);
  assert.strictEqual(mcpServer.areWritesEnabled(appdb), false);
  mcpServer.setWritesEnabled(appdb, true);
  assert.strictEqual(mcpServer.areWritesEnabled(appdb), true);
});

test('mcp server: getMailFromAccount/setMailFromAccount persist the circle-email sender ("" when unset)', async () => {
  await seedDb();
  assert.strictEqual(mcpServer.getMailFromAccount(appdb), ''); // unset → '' (main derives a default)
  mcpServer.setMailFromAccount(appdb, 'mrholmes@gmail.com');
  assert.strictEqual(mcpServer.getMailFromAccount(appdb), 'mrholmes@gmail.com');
  mcpServer.setMailFromAccount(appdb, ''); // clearing it falls back to the derived default
  assert.strictEqual(mcpServer.getMailFromAccount(appdb), '');
});

/** Connect an authenticated MCP client to a running server; caller closes it via t.after. */
async function connectClient(started, t) {
  const transport = new StreamableHTTPClientTransport(new URL(started.url), {
    requestInit: { headers: { Authorization: `Bearer ${started.token}` } },
  });
  const client = new Client({ name: 'test-client', version: '1' });
  await client.connect(transport);
  t.after(() => client.close());
  return client;
}

test('mcp server: write tools are rejected when the write-consent gate is OFF', async (t) => {
  await seedDb();
  mcpServer.setWritesEnabled(appdb, false);
  const calls = [];
  const started = await mcpServer.start({ appdb, port: 0, writeBridge: async (op, input) => { calls.push([op, input]); return { ok: true }; } });
  t.after(() => mcpServer.stop());
  const client = await connectClient(started, t);

  const res = await client.callTool({ name: 'create_friend', arguments: { name: 'Nope' } });
  assert.strictEqual(res.isError, true);
  assert.match(res.content[0].text, /Enable Writes/i);
  // The bridge must NOT have been called while consent is off.
  assert.strictEqual(calls.length, 0);
});

test('mcp server: create_friend/update_friend forward to the bridge and log applied writes when enabled', async (t) => {
  await seedDb();
  mcpServer.setWritesEnabled(appdb, true);
  const calls = [];
  const writeBridge = async (op, input) => {
    calls.push([op, input]);
    if (op === 'create') return { ok: true, id: 'new_1', name: input.name, fields: [{ field: 'phone', status: 'applied' }] };
    return { ok: true, id: input.id, fields: [{ field: 'email', status: 'skipped' }] };
  };
  const started = await mcpServer.start({ appdb, port: 0, writeBridge });
  t.after(() => mcpServer.stop());
  const client = await connectClient(started, t);

  const created = await client.callTool({
    name: 'create_friend',
    arguments: { name: 'Ada', phone: '415-555-0100' },
  });
  assert.notStrictEqual(created.isError, true);
  const createdPayload = JSON.parse(created.content[0].text);
  assert.strictEqual(createdPayload.id, 'new_1');

  const updated = await client.callTool({
    name: 'update_friend',
    arguments: { id: 'p1', email: 'x@y.com' },
  });
  const updatedPayload = JSON.parse(updated.content[0].text);
  assert.strictEqual(updatedPayload.id, 'p1');

  assert.deepStrictEqual(calls[0], ['create', { name: 'Ada', phone: '415-555-0100' }]);
  assert.deepStrictEqual(calls[1], ['update', { id: 'p1', email: 'x@y.com' }]);

  // Both applied writes are recorded in the rolling audit log.
  const log = mcpServer.getWriteLog();
  assert.ok(log.length >= 2);
  assert.strictEqual(log[log.length - 2].tool, 'create_friend');
  assert.strictEqual(log[log.length - 1].tool, 'update_friend');
});

test('mcp server: a bridge {ok:false} becomes a clean tool error (not a throw)', async (t) => {
  await seedDb();
  mcpServer.setWritesEnabled(appdb, true);
  const started = await mcpServer.start({
    appdb,
    port: 0,
    writeBridge: async () => ({ ok: false, error: 'no person found with id "ghost"' }),
  });
  t.after(() => mcpServer.stop());
  const client = await connectClient(started, t);

  const res = await client.callTool({ name: 'update_friend', arguments: { id: 'ghost' } });
  assert.strictEqual(res.isError, true);
  assert.match(res.content[0].text, /no person found/i);
});

test('mcp server: check_permissions reports FDA + Accessibility with reasoning and can open a pane', async (t) => {
  await seedDb();
  const opened = [];
  // Inject a deterministic adapter (Accessibility NOT trusted; record pane-open requests).
  mcpServer.setPermissionsAdapter({
    probeAccessibility: () => false,
    openSettings: (which) => opened.push(which),
  });
  t.after(() => mcpServer.setPermissionsAdapter(null));
  const started = await mcpServer.start({ appdb, port: 0 });
  t.after(() => mcpServer.stop());
  const client = await connectClient(started, t);

  const res = await client.callTool({
    name: 'check_permissions',
    arguments: { openSettings: 'full-disk-access' },
  });
  assert.notStrictEqual(res.isError, true);
  const payload = JSON.parse(res.content[0].text);

  const byId = Object.fromEntries(payload.permissions.map((p) => [p.id, p]));
  assert.deepStrictEqual(Object.keys(byId).sort(), ['accessibility', 'automation', 'automation-mail', 'full-disk-access']);
  // FDA is required and carries agent-facing reasoning + a Settings deep link.
  assert.strictEqual(byId['full-disk-access'].required, true);
  assert.match(byId['full-disk-access'].reasoning, /Full Disk Access/i);
  assert.match(byId['full-disk-access'].settingsUrl, /Privacy_AllFilesAccess/);
  assert.ok(byId['full-disk-access'].unlocks.includes('whatsapp'));
  // Automation is optional (iMessage SEND only), can't be probed synchronously → unknown, and names the
  // Automation Settings pane.
  assert.strictEqual(byId['automation'].required, false);
  assert.strictEqual(byId['automation'].status, 'unknown');
  assert.ok(byId['automation'].unlocks.includes('imessage-send'));
  assert.match(byId['automation'].reasoning, /Automation/i);
  assert.match(byId['automation'].settingsUrl, /Privacy_Automation/);
  // Accessibility is optional (WhatsApp send only) and reads from the injected probe → not-granted.
  assert.strictEqual(byId['accessibility'].required, false);
  assert.strictEqual(byId['accessibility'].status, 'not-granted');
  assert.match(byId['accessibility'].reasoning, /WhatsApp/i);
  // The requested pane was opened via the adapter.
  assert.strictEqual(payload.opened, 'full-disk-access');
  assert.deepStrictEqual(opened, ['full-disk-access']);
  assert.ok(typeof payload.agentGuidance === 'string' && payload.agentGuidance.length > 0);
  assert.ok('readReady' in payload);
});

test('mcp server: check_permissions can open the Automation pane', async (t) => {
  await seedDb();
  const opened = [];
  mcpServer.setPermissionsAdapter({ probeAccessibility: () => false, openSettings: (which) => opened.push(which) });
  t.after(() => mcpServer.setPermissionsAdapter(null));
  const started = await mcpServer.start({ appdb, port: 0 });
  t.after(() => mcpServer.stop());
  const client = await connectClient(started, t);

  const res = await client.callTool({ name: 'check_permissions', arguments: { openSettings: 'automation' } });
  const payload = JSON.parse(res.content[0].text);
  assert.strictEqual(payload.opened, 'automation');
  assert.deepStrictEqual(opened, ['automation']);
});

test('mcp server: message_circle sends via the injected sender when writes are ON, and returns the summary', async (t) => {
  await seedDb();
  mcpServer.setWritesEnabled(appdb, true);
  const calls = [];
  // Inject a deterministic sender (no real Messages/Mail send) that returns a partial-outcome summary.
  mcpServer.setMessageCircleSender(async (args) => {
    calls.push(args);
    return {
      ok: true,
      channel: 'auto',
      total: 2,
      sentCount: 1,
      sentViaText: 1,
      sentViaEmail: 0,
      sentTo: [{ name: 'Ada', channel: 'text' }],
      skippedNoContact: ['Bo'],
      failedCount: 0,
      failed: [],
      needsAutomationPermission: false,
      needsMailAutomationPermission: false,
    };
  });
  t.after(() => mcpServer.setMessageCircleSender(null));
  const started = await mcpServer.start({ appdb, port: 0 });
  t.after(() => mcpServer.stop());
  const client = await connectClient(started, t);

  const res = await client.callTool({
    name: 'message_circle',
    arguments: { personIds: ['p1', 'p2'], body: 'Hi {firstname}!' },
  });
  assert.notStrictEqual(res.isError, true);
  const payload = JSON.parse(res.content[0].text);
  assert.strictEqual(payload.sentCount, 1);
  assert.deepStrictEqual(payload.skippedNoContact, ['Bo']);
  // The sender received the ids + body (channel/subject default through undefined).
  assert.strictEqual(calls.length, 1);
  assert.deepStrictEqual(calls[0].personIds, ['p1', 'p2']);
  assert.strictEqual(calls[0].body, 'Hi {firstname}!');
  assert.strictEqual(mcpServer.getWriteLog().slice(-1)[0].tool, 'message_circle');
});

test('mcp server: message_circle forwards channel + subject to the sender', async (t) => {
  await seedDb();
  mcpServer.setWritesEnabled(appdb, true);
  const calls = [];
  mcpServer.setMessageCircleSender(async (args) => {
    calls.push(args);
    return { ok: true, channel: 'email', total: 1, sentCount: 1, sentViaText: 0, sentViaEmail: 1, sentTo: [{ name: 'Ada', channel: 'email' }], skippedNoContact: [], failedCount: 0, failed: [], needsAutomationPermission: false, needsMailAutomationPermission: false };
  });
  t.after(() => mcpServer.setMessageCircleSender(null));
  const started = await mcpServer.start({ appdb, port: 0 });
  t.after(() => mcpServer.stop());
  const client = await connectClient(started, t);

  const res = await client.callTool({
    name: 'message_circle',
    arguments: { personIds: ['p1'], body: 'Hi {firstname}', channel: 'email', subject: 'Hello {firstname}' },
  });
  assert.notStrictEqual(res.isError, true);
  assert.strictEqual(calls[0].channel, 'email');
  assert.strictEqual(calls[0].subject, 'Hello {firstname}');
  assert.strictEqual(JSON.parse(res.content[0].text).sentViaEmail, 1);
});

test('mcp server: message_circle is rejected when the write-consent gate is OFF', async (t) => {
  await seedDb();
  mcpServer.setWritesEnabled(appdb, false);
  let sent = false;
  mcpServer.setMessageCircleSender(async () => { sent = true; return { ok: true }; });
  t.after(() => mcpServer.setMessageCircleSender(null));
  const started = await mcpServer.start({ appdb, port: 0 });
  t.after(() => mcpServer.stop());
  const client = await connectClient(started, t);

  const res = await client.callTool({ name: 'message_circle', arguments: { personIds: ['p1'], body: 'hi' } });
  assert.strictEqual(res.isError, true);
  assert.match(res.content[0].text, /Enable Writes/i);
  assert.strictEqual(sent, false, 'the sender must not run while write-consent is off');
});
