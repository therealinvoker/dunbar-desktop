'use strict';

// Preload: the ONLY bridge between the sandboxed renderer and the main process. We expose a tiny,
// explicit `window.dunbar` API over IPC — no Node, fs, or ipcRenderer leak into the page.

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('dunbar', {
  /** Probe source availability → [{ id, label, available, exists, needsFullDiskAccess }]. */
  checkSources: () => ipcRenderer.invoke('check-sources'),

  /** Run the pipeline + start the handoff → { rows, people, perSource, deepLink, qrDataUrl, ... }. */
  syncToPhone: (payload) => ipcRenderer.invoke('sync-to-phone', payload),

  /** Open macOS Full Disk Access settings. */
  openFullDiskAccess: () => ipcRenderer.invoke('open-full-disk-access'),

  /**
   * Subscribe to handoff completion ('fetched' once the phone pulls the CSV, or 'timeout').
   * Returns an unsubscribe function.
   */
  onHandoffDone: (callback) => {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on('handoff-done', listener);
    return () => ipcRenderer.removeListener('handoff-done', listener);
  },
});
