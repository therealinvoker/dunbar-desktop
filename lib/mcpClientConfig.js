'use strict';

// Builders for the copy-paste MCP client config blocks shown in the desktop UI. Kept pure (no
// electron/fs) so they're unit-tested and reused by both the menu dialog and the IPC surface.
//
//   • Cursor (and any HTTP-native MCP client) connects straight to the loopback Streamable HTTP
//     endpoint with an Authorization: Bearer header.
//   • Claude Desktop (stdio-only) launches the bundled bridge (bin/dunbar-mcp-bridge.js) via the
//     Dunbar binary acting as Node (ELECTRON_RUN_AS_NODE=1) so the bridge can resolve the bundled
//     @modelcontextprotocol/sdk from the app's node_modules; the bridge forwards stdio ↔ the endpoint.

/** HTTP-native client config (Cursor). */
function cursorConfig({ url, token }) {
  return {
    mcpServers: {
      dunbar: {
        url,
        headers: { Authorization: `Bearer ${token}` },
      },
    },
  };
}

/** stdio client config (Claude Desktop) that launches the bundled bridge via Electron-as-Node. */
function claudeDesktopConfig({ execPath, bridgePath, url, token }) {
  return {
    mcpServers: {
      dunbar: {
        command: execPath,
        args: [bridgePath],
        env: {
          ELECTRON_RUN_AS_NODE: '1',
          DUNBAR_MCP_URL: url,
          DUNBAR_MCP_TOKEN: token,
        },
      },
    },
  };
}

/** Pretty-print a config object for display / clipboard. */
function prettyJson(obj) {
  return JSON.stringify(obj, null, 2);
}

module.exports = { cursorConfig, claudeDesktopConfig, prettyJson };
