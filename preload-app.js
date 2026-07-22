'use strict';

// Preload for the desktop "app view" window (the Expo Web build of dunbar-app).
//
// Exposes `window.__DUNBAR_SQLJS_CLIENT__` — a SYNCHRONOUS SQLite client that dunbar-app's db.ts
// picks up on web. Every method proxies to the main-process sql.js DB via `ipcRenderer.sendSync`
// (blocking IPC), so the whole surface stays synchronous exactly as the repository + Drizzle expect.
// The object is set synchronously here, before the app bundle evaluates, so db.ts finds it at
// module-eval time.
//
// This window runs with contextIsolation:false (spike) so we can assign the client directly onto the
// page's window; it loads only our own trusted local build over 127.0.0.1.

const { ipcRenderer } = require('electron');

function call(op, sql, params) {
  return ipcRenderer.sendSync('sqljs', { op, sql, params: params || [] });
}

function makeStatement(sql) {
  return {
    // Object-mode — backs Drizzle .run()/.all()/.get() (no explicit field map).
    executeSync(params) {
      const r = call('exec', sql, params);
      return {
        changes: r.changes,
        lastInsertRowId: r.lastInsertRowId,
        getAllSync: () => r.rows,
        getFirstSync: () => (r.rows.length > 0 ? r.rows[0] : null),
      };
    },
    // Array-mode — backs Drizzle .values() (field-mapped selects).
    executeForRawResultSync(params) {
      const r = call('rawAll', sql, params);
      return { getAllSync: () => r.rows };
    },
    finalizeSync() {},
  };
}

const client = {
  prepareSync(sql) {
    return makeStatement(sql);
  },
  execSync(sql) {
    call('run', sql, []);
  },
  getAllSync(sql, params) {
    return call('all', sql, params).rows;
  },
  getFirstSync(sql, params) {
    const rows = call('all', sql, params).rows;
    return rows.length > 0 ? rows[0] : null;
  },
  runSync(sql, params) {
    return call('run', sql, params);
  },
  withTransactionSync(fn) {
    call('begin');
    try {
      fn();
      call('commit');
    } catch (err) {
      call('rollback');
      throw err;
    }
  },
};

// Install synchronously, before the app bundle evaluates, so db.ts finds it at module-eval time.
globalThis.__DUNBAR_SQLJS_CLIENT__ = client;

// Spike diagnostics: surface any renderer error to the main terminal (console-message forwards it).
globalThis.addEventListener('error', (e) => {
  console.log('[appview:error]', e.message, e.filename, e.lineno, e.error && e.error.stack);
});
globalThis.addEventListener('unhandledrejection', (e) => {
  console.log('[appview:rejection]', e.reason && (e.reason.stack || e.reason.message || String(e.reason)));
});
