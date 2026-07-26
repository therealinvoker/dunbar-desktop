'use strict';

// Integration test for the bundled stdio ↔ HTTP bridge (bin/dunbar-mcp-bridge.js). Starts the real
// in-app MCP server, spawns the bridge as a child Node process (exactly how Claude Desktop launches
// it), connects an MCP stdio client through it, and verifies tools list + a tool call round-trip.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const appdb = require('../lib/appdb');
const mcpServer = require('../lib/mcpServer');

const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');

test('stdio bridge: a stdio client reaches the loopback HTTP server through the bridge', async (t) => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar-bridge-')), 'dunbar.db');
  await appdb.initAppDb(file);
  appdb.handle({
    op: 'run',
    sql:
      "INSERT INTO people (id,name,initials,circle,cadence,channel_label,last_contact_at,created_at,hidden) " +
      "VALUES ('p1','Grace Hopper','GH','inner','Weekly','',0,0,0)",
  });

  const started = await mcpServer.start({ appdb });
  t.after(() => mcpServer.stop());

  // Launch the bridge child exactly like a stdio client would (node <bridge>), passing the endpoint
  // + token via env. process.execPath is the current Node binary (stands in for Electron-as-node).
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(__dirname, '..', 'bin', 'dunbar-mcp-bridge.js')],
    env: { DUNBAR_MCP_URL: started.url, DUNBAR_MCP_TOKEN: started.token },
  });
  const client = new Client({ name: 'stdio-test-client', version: '1' });
  await client.connect(transport);
  t.after(() => client.close());

  const tools = (await client.listTools()).tools.map((tool) => tool.name);
  assert.ok(tools.includes('list_people'), 'tools are visible through the bridge');

  const listed = await client.callTool({ name: 'list_people', arguments: {} });
  const payload = JSON.parse(listed.content[0].text);
  assert.strictEqual(payload.people[0].name, 'Grace Hopper');
});
