'use strict';

// Tests the copy-paste client config builders (lib/mcpClientConfig.js) so the JSON handed to users
// stays correct: Cursor gets a bearer header on the loopback URL; Claude Desktop launches the bundled
// bridge via Electron-as-Node with the endpoint + token in env.

const test = require('node:test');
const assert = require('node:assert');

const { cursorConfig, claudeDesktopConfig, prettyJson } = require('../lib/mcpClientConfig');

const url = 'http://127.0.0.1:8722/mcp';
const token = 'deadbeef'.repeat(6);

test('cursorConfig: loopback URL + bearer header', () => {
  const cfg = cursorConfig({ url, token });

  assert.strictEqual(cfg.mcpServers.dunbar.url, url);
  assert.strictEqual(cfg.mcpServers.dunbar.headers.Authorization, `Bearer ${token}`);
});

test('claudeDesktopConfig: bridge command + ELECTRON_RUN_AS_NODE + endpoint/token env', () => {
  const cfg = claudeDesktopConfig({
    execPath: '/Applications/Dunbar.app/Contents/MacOS/Dunbar',
    bridgePath: '/Applications/Dunbar.app/Contents/Resources/app.asar/bin/dunbar-mcp-bridge.js',
    url,
    token,
  });
  const dunbar = cfg.mcpServers.dunbar;

  assert.match(dunbar.command, /Dunbar$/);
  assert.deepStrictEqual(dunbar.args, ['/Applications/Dunbar.app/Contents/Resources/app.asar/bin/dunbar-mcp-bridge.js']);
  assert.strictEqual(dunbar.env.ELECTRON_RUN_AS_NODE, '1');
  assert.strictEqual(dunbar.env.DUNBAR_MCP_URL, url);
  assert.strictEqual(dunbar.env.DUNBAR_MCP_TOKEN, token);
});

test('prettyJson: 2-space indented JSON', () => {
  const out = prettyJson(cursorConfig({ url, token }));

  assert.ok(out.includes('\n  "mcpServers"'));
  assert.deepStrictEqual(JSON.parse(out), cursorConfig({ url, token }));
});
