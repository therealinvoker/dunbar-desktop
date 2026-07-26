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
    'get_insights',
    'get_person',
    'list_birthdays',
    'list_circles',
    'list_drifting',
    'list_due_today',
    'list_people',
    'search_people',
  ]);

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

test('mcp server: isEnabled/setEnabled persist the toggle (default OFF)', async () => {
  await seedDb();
  assert.strictEqual(mcpServer.isEnabled(appdb), false);
  mcpServer.setEnabled(appdb, true);
  assert.strictEqual(mcpServer.isEnabled(appdb), true);
  mcpServer.setEnabled(appdb, false);
  assert.strictEqual(mcpServer.isEnabled(appdb), false);
});
