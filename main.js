'use strict';

// Electron main process. Owns the window and the privileged work (reading local message DBs,
// merging, writing the CSV, running the LAN handoff). The renderer never touches Node/fs directly —
// it talks to us over a tiny, allow-listed IPC surface exposed through preload.js.

const path = require('node:path');
const { app, BrowserWindow, dialog, ipcMain, shell } = require('electron');
const QRCode = require('qrcode');

const helper = require('./lib/helper');
const { FDA_SETTINGS_URL, FDA_SETTINGS_FALLBACK_URL, fdaDecision } = require('./lib/fda');

/**
 * Deep-link to System Settings ▸ Privacy & Security ▸ Full Disk Access. macOS cannot pop the grant
 * modal itself (FDA isn't a promptable permission), so this pane is the max achievable. Tries the
 * specific FDA anchor first, then falls back to the Privacy & Security root if that anchor fails.
 * @returns {Promise<string | null>} the URL that opened, or null if both failed.
 */
async function openFullDiskAccessPane() {
  for (const url of [FDA_SETTINGS_URL, FDA_SETTINGS_FALLBACK_URL]) {
    try {
      await shell.openExternal(url);
      return url;
    } catch {
      // Try the next (broader) URL.
    }
  }
  return null;
}

let mainWindow = null;
// The currently-live single-use handoff server, if any. Kept so a second "Sync" tears down the
// first (never leak a port/server) and so we can close it on quit.
let activeServer = null;
// platform -> absolute path of the last Meta DYI archive the user picked. Held in main (not the
// renderer) so filesystem paths never leak into the page; the sync reads from here.
const pickedArchives = {};

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 760,
    height: 860,
    minWidth: 620,
    minHeight: 680,
    title: 'Dunbar Desktop',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });
  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));
}

function closeActiveServer() {
  if (activeServer) {
    try {
      activeServer.close();
    } catch {
      // already closing / closed
    }
    activeServer = null;
  }
}

app.whenReady().then(() => {
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  closeActiveServer();
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', closeActiveServer);

// ── IPC ─────────────────────────────────────────────────────────────────────

// Probe each Phase-1 source's availability (reused isAvailable()). Drives the checklist + the
// Full Disk Access panel in the UI.
ipcMain.handle('check-sources', async () => helper.checkSources());

// The user clicked/enabled a local-DB source (iMessage/WhatsApp). Re-probe THAT source's
// readability and, when it's an FDA gate, auto-open the Full Disk Access pane exactly once for this
// click. Returns the fresh availability + the decision so the renderer updates the row + guidance.
// (No repeated opening: this only fires on an explicit click; window-focus re-checks never open it.)
ipcMain.handle('request-source', async (_event, id) => {
  const info =
    helper.checkSources().find((s) => s.id === id) ||
    { id, available: false, exists: false, needsFullDiskAccess: false };
  const decision = fdaDecision(info);
  let openedUrl = null;
  if (decision.openFda) openedUrl = await openFullDiskAccessPane();
  return { ...info, reason: decision.reason, openedFda: Boolean(openedUrl), openedUrl };
});

// Run the Phase-1 pipeline for the enabled sources and start the LAN handoff. Returns the counts +
// the deep link + a QR data URL to render in-window. When the phone fetches the CSV (or the server
// times out) we push a 'handoff-done' event so the UI can reflect it.
// Pick a Meta DYI archive (.zip or an unzipped folder) and parse it now so the UI can show a count
// before syncing. The chosen path is remembered per-platform in `pickedArchives`.
ipcMain.handle('pick-archive', async (_event, platform) => {
  if (!helper.META_PLATFORMS.includes(platform)) return { canceled: true, count: 0 };
  const picked = await dialog.showOpenDialog(mainWindow, {
    title: `Choose your ${platform} data archive`,
    // Allow either the downloaded .zip or an already-unzipped folder.
    properties: ['openFile', 'openDirectory'],
    filters: [{ name: 'Meta archive (.zip or folder)', extensions: ['zip'] }],
  });
  if (picked.canceled || picked.filePaths.length === 0) return { canceled: true, count: 0 };
  const archivePath = picked.filePaths[0];
  const { contacts, format } = await helper.parseArchive(platform, archivePath);
  if (contacts.length === 0) {
    // Keep any previously-good pick; report the empty result so the UI can warn.
    return { canceled: false, count: 0, path: archivePath, empty: true };
  }
  pickedArchives[platform] = archivePath;
  // `format` is 'html' for Meta's default export → the renderer shows a non-blocking "JSON is more
  // reliable" note. JSON picks carry no warning.
  return { canceled: false, count: contacts.length, path: archivePath, format };
});

// Open a platform's "Download Your Information" page in the default browser.
ipcMain.handle('open-export-url', async (_event, platform) => {
  const url = helper.META_DYI_URLS[platform];
  if (!url) return false;
  try {
    await shell.openExternal(url);
    return true;
  } catch {
    return false;
  }
});

ipcMain.handle('sync-to-phone', async (_event, payload = {}) => {
  const enabled = Array.isArray(payload.enabled) ? payload.enabled : ['imessage', 'whatsapp'];
  const years = Number.isFinite(payload.years) ? payload.years : helper.DEFAULT_LOOKBACK_YEARS;
  // Fold in whichever archive platforms the user enabled AND has picked a file for.
  const wantArchives = Array.isArray(payload.archives) ? payload.archives : [];
  const archives = wantArchives
    .filter((p) => pickedArchives[p])
    .map((platform) => ({ platform, path: pickedArchives[platform] }));

  closeActiveServer();
  const result = await helper.runSync({ enabled, archives, years });
  activeServer = result.server;

  // qrcode (npm) → PNG data URL rendered by an <img> in the renderer. (The helper's terminal
  // qrcode-terminal is CLI-only and not used here.)
  const qrDataUrl = result.deepLink
    ? await QRCode.toDataURL(result.deepLink, { margin: 1, width: 320 })
    : null;

  result.done
    .then((reason) => {
      activeServer = null;
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('handoff-done', { reason });
      }
    })
    .catch(() => {});

  return {
    rows: result.rows,
    people: result.people,
    perSource: result.perSource,
    host: result.host,
    port: result.port,
    deepLink: result.deepLink,
    qrDataUrl,
  };
});

// Open the Full Disk Access settings pane so the guided panel's button actually helps. Reuses the
// shared opener (specific FDA anchor → Privacy & Security root fallback).
ipcMain.handle('open-full-disk-access', async () => Boolean(await openFullDiskAccessPane()));
