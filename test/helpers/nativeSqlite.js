'use strict';

// Shared node:test helper: detect whether better-sqlite3's native addon can load under the
// CURRENT node runtime.
//
// Locally, better-sqlite3 is compiled for Electron's Node ABI so `npm start` works. `npm test`
// runs under the system Node (a different ABI), so loading the addon throws ERR_DLOPEN_FAILED
// (NODE_MODULE_VERSION mismatch). Tests that transitively open a SQLite DB use this to SKIP with a
// clear reason instead of hard-failing. In CI (addon built for the test runner's node) the load
// succeeds and the suites run FULLY — the skip is conditional on the ACTUAL dlopen failure.
//
// We only swallow the known ABI/dlopen mismatch. Any OTHER require/construct error is re-thrown so
// real breakage still surfaces.

const SKIP_REASON =
  'skipped: better-sqlite3 built for Electron ABI (NODE_MODULE_VERSION mismatch) — run in CI or after `npm rebuild better-sqlite3` (see `npm run test:native`)';

function isAbiMismatch(err) {
  const msg = err && err.message ? String(err.message) : String(err || '');
  const code = err && err.code ? String(err.code) : '';
  return code === 'ERR_DLOPEN_FAILED' || /NODE_MODULE_VERSION/i.test(msg);
}

let betterSqliteAvailable = false;
let skipReason;

try {
  // The dlopen of the .node addon happens when a Database is constructed, not on require, so we
  // actually open an in-memory DB to force the ABI check.
  const Database = require('better-sqlite3');
  const db = new Database(':memory:');
  db.close();
  betterSqliteAvailable = true;
} catch (err) {
  if (isAbiMismatch(err)) {
    betterSqliteAvailable = false;
    skipReason = SKIP_REASON;
  } else {
    // Not the known ABI mismatch — a genuinely broken install/module. Let it surface.
    throw err;
  }
}

module.exports = { betterSqliteAvailable, skipReason, isAbiMismatch };
