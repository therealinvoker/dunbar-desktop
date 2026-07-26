#!/usr/bin/env node
'use strict';

// Dunbar MCP stdio ↔ Streamable-HTTP bridge.
//
// WHY: Dunbar Desktop hosts its MCP server over Streamable HTTP on 127.0.0.1 (see lib/mcpServer.js).
// HTTP-native clients (e.g. Cursor) connect directly. stdio-only clients (e.g. Claude Desktop) can't
// — this tiny bridge speaks the MCP stdio transport on one side (talking to the client over
// stdin/stdout) and forwards every JSON-RPC message to the loopback Streamable HTTP endpoint on the
// other, attaching the bearer token. It is a transparent message pump: it cross-wires two SDK
// transports at the raw-message level, so initialize/tools/resources/notifications all pass through
// untouched, and session handling is done by the HTTP client transport.
//
// RUNTIME: this script is bundled inside the packaged app (Contents/Resources/app.asar/bin) and is
// meant to be launched with Electron acting as Node (ELECTRON_RUN_AS_NODE=1) so it can resolve the
// bundled @modelcontextprotocol/sdk from the app's node_modules (Electron keeps asar support even in
// run-as-node mode). It also runs fine under a plain `node` in a dev checkout.
//
// CONFIG (env vars, with argv fallback):
//   DUNBAR_MCP_URL    the loopback endpoint, e.g. http://127.0.0.1:8722/mcp   (argv[2] fallback)
//   DUNBAR_MCP_TOKEN  the bearer token shown in Dunbar ▸ MCP connection info  (argv[3] fallback)
//
// All diagnostics go to STDERR — stdout is reserved for the MCP protocol stream.

const url = process.env.DUNBAR_MCP_URL || process.argv[2];
const token = process.env.DUNBAR_MCP_TOKEN || process.argv[3];

function fail(msg) {
  process.stderr.write(`[dunbar-mcp-bridge] ${msg}\n`);
  process.exit(1);
}

if (!url) fail('missing endpoint URL (set DUNBAR_MCP_URL or pass it as the first argument)');
if (!token) fail('missing bearer token (set DUNBAR_MCP_TOKEN or pass it as the second argument)');

async function main() {
  // Resolve the SDK CJS transports. Bundled node_modules is on the resolution path (asar-aware under
  // Electron-as-node; a normal path in a dev checkout).
  const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
  const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');

  const stdio = new StdioServerTransport();
  const remote = new StreamableHTTPClientTransport(new URL(url), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });

  // Cross-wire: client (stdio) → server (http) and back. Send failures are logged, not fatal, so a
  // single dropped message doesn't tear the whole bridge down.
  const forward = (from, to, label) => (message) => {
    Promise.resolve(to.send(message)).catch((err) =>
      process.stderr.write(`[dunbar-mcp-bridge] ${label} forward failed: ${err && err.message ? err.message : err}\n`),
    );
  };

  stdio.onmessage = forward(stdio, remote, 'stdio→http');
  remote.onmessage = forward(remote, stdio, 'http→stdio');

  // Tear both sides down exactly once (either side closing ends the bridge).
  let closing = false;
  const shutdown = () => {
    if (closing) return;
    closing = true;
    Promise.resolve(remote.close()).catch(() => {});
    Promise.resolve(stdio.close()).catch(() => {});
    // Give the close writes a tick to flush, then exit.
    setTimeout(() => process.exit(0), 10).unref();
  };
  stdio.onclose = shutdown;
  remote.onclose = shutdown;
  remote.onerror = (err) =>
    process.stderr.write(`[dunbar-mcp-bridge] remote error: ${err && err.message ? err.message : err}\n`);

  // Start the remote (HTTP) transport first, then begin reading stdin.
  await remote.start();
  await stdio.start();
  process.stderr.write(`[dunbar-mcp-bridge] bridging stdio ↔ ${url}\n`);

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => fail(`fatal: ${err && err.stack ? err.stack : err}`));
