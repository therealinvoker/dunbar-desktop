'use strict';

// Electron main process. Owns the window and the privileged work (reading local message DBs,
// merging, writing the CSV, running the LAN handoff). The renderer never touches Node/fs directly —
// it talks to us over a tiny, allow-listed IPC surface exposed through preload.js.

const path = require('node:path');
const { app, BrowserWindow, ipcMain, shell } = require('electron');
const QRCode = require('qrcode');

const helper = require('./lib/helper');

let mainWindow = null;
// The currently-live single-use handoff server, if any. Kept so a second "Sync" tears down the
// first (never leak a port/server) and so we can close it on quit.
let activeServer = null;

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

// Run the Phase-1 pipeline for the enabled sources and start the LAN handoff. Returns the counts +
// the deep link + a QR data URL to render in-window. When the phone fetches the CSV (or the server
// times out) we push a 'handoff-done' event so the UI can reflect it.
ipcMain.handle('sync-to-phone', async (_event, payload = {}) => {
  const enabled = Array.isArray(payload.enabled) ? payload.enabled : ['imessage', 'whatsapp'];
  const years = Number.isFinite(payload.years) ? payload.years : helper.DEFAULT_LOOKBACK_YEARS;

  closeActiveServer();
  const result = await helper.runSync({ enabled, years });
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

// Open the Full Disk Access settings pane so the guided panel's button actually helps.
ipcMain.handle('open-full-disk-access', async () => {
  const url = 'x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles';
  try {
    await shell.openExternal(url);
    return true;
  } catch {
    return false;
  }
});
