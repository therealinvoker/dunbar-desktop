'use strict';

// Main-process sql.js database for the desktop "app view" (the Expo Web build of dunbar-app).
//
// WHY here (not the renderer): dunbar-app's repository uses SYNCHRONOUS SQLite calls (via
// drizzle-orm/expo-sqlite and raw expo-sqlite). The renderer must expose a synchronous client at
// module-eval time. Loading sql.js WASM is async, so we can't build the client inside the renderer
// before the app bundle evaluates. Instead we run the real DB HERE (initialized async at startup,
// before the window opens) and the renderer talks to it through `ipcRenderer.sendSync` — which is
// fully synchronous — via a thin proxy in preload-app.js. This satisfies dunbar-app's sync surface
// with zero async rewrite.
//
// Persistence: the canonical dunbar.db lives in userData; we debounce-export the in-memory DB back
// to that file after writes, so circles/notes/touchpoints survive restart.

const fs = require('node:fs');
const path = require('node:path');
const initSqlJs = require('sql.js');

let db = null;
let dbFilePath = null;
let persistTimer = null;

// ── Schema (kept in sync with dunbar-app/src/data/ddl.ts + createSchema() in db.ts) ─────────────
// DUPLICATION NOTE: the phone owns the schema in TS (dunbar-app/src/data/{ddl.ts,db.ts}); the
// desktop is plain Node and can't import that TS, so this is a faithful mirror. If you change the
// phone schema, mirror it here. `CREATE TABLE IF NOT EXISTS` + guarded `ADD COLUMN` make running
// this on every open idempotent — and it must run so a fresh/synced sql.js handle is schema-complete
// BEFORE the app issues any query (fixes "no such table: touchpoints" on an unseeded DB).
const DDL = `
CREATE TABLE IF NOT EXISTS people (
  id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL, initials TEXT NOT NULL, circle TEXT NOT NULL,
  cadence TEXT NOT NULL, channel_label TEXT NOT NULL DEFAULT '', email TEXT, phone TEXT,
  photo_uri TEXT, email_count INTEGER NOT NULL DEFAULT 0, message_count INTEGER NOT NULL DEFAULT 0,
  in_contacts INTEGER NOT NULL DEFAULT 0, score INTEGER NOT NULL DEFAULT 0,
  circle_locked INTEGER NOT NULL DEFAULT 0, last_contact_at INTEGER NOT NULL,
  contact_anchor_real INTEGER NOT NULL DEFAULT 0, anchor_phase_zero INTEGER NOT NULL DEFAULT 0,
  note TEXT, note_tone TEXT, contact_note TEXT, birthday_month INTEGER, birthday_day INTEGER,
  birthday_year INTEGER, snoozed_until INTEGER, reps_texts INTEGER NOT NULL DEFAULT 0,
  reps_calls INTEGER NOT NULL DEFAULT 0, reps_in_person INTEGER NOT NULL DEFAULT 0,
  source TEXT NOT NULL DEFAULT 'seed', hidden INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL,
  entered_new_at INTEGER, info_updated_at INTEGER
);
CREATE TABLE IF NOT EXISTS suppressed_identities (
  key TEXT PRIMARY KEY NOT NULL, kind TEXT NOT NULL, created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS touchpoints (
  id TEXT PRIMARY KEY NOT NULL, person_id TEXT NOT NULL, kind TEXT NOT NULL, channel TEXT,
  detail TEXT NOT NULL DEFAULT '', occurred_at INTEGER NOT NULL, source TEXT NOT NULL DEFAULT 'manual',
  location TEXT, title TEXT, description TEXT
);
CREATE INDEX IF NOT EXISTS touchpoints_person_idx ON touchpoints (person_id);
CREATE INDEX IF NOT EXISTS touchpoints_occurred_idx ON touchpoints (occurred_at);
CREATE TABLE IF NOT EXISTS daily_skips (
  person_id TEXT PRIMARY KEY NOT NULL, day TEXT NOT NULL, skipped_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS daily_skips_day_idx ON daily_skips (day);
CREATE TABLE IF NOT EXISTS new_friends (
  id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL, initials TEXT NOT NULL,
  meta TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS place_coords (
  location TEXT PRIMARY KEY NOT NULL, lat REAL, lng REAL, status TEXT NOT NULL,
  geocoded_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS circles (
  key TEXT PRIMARY KEY NOT NULL, label TEXT NOT NULL, short_label TEXT NOT NULL,
  position INTEGER NOT NULL, color TEXT, tint TEXT, cadence_days INTEGER NOT NULL, soft_limit INTEGER,
  is_builtin INTEGER NOT NULL DEFAULT 0, is_terminal INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS info_requests (
  id TEXT PRIMARY KEY NOT NULL, person_id TEXT NOT NULL, token TEXT NOT NULL UNIQUE,
  fields_json TEXT NOT NULL, medium TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
  sent_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, received_at INTEGER, answer_json TEXT
);
CREATE INDEX IF NOT EXISTS info_requests_person_idx ON info_requests (person_id);
CREATE INDEX IF NOT EXISTS info_requests_status_idx ON info_requests (status);
`;

// Mirror of the ensureColumn() calls in db.ts createSchema(). Note `people.mailing_address` is NOT
// in the CREATE TABLE above — it only exists as a migration, so it MUST be applied here or selects
// referencing it fail on a fresh desktop DB.
const COLUMN_MIGRATIONS = [
  ['people', 'email', 'TEXT'],
  ['people', 'phone', 'TEXT'],
  ['people', 'photo_uri', 'TEXT'],
  ['people', 'email_count', 'INTEGER NOT NULL DEFAULT 0'],
  ['people', 'message_count', 'INTEGER NOT NULL DEFAULT 0'],
  ['people', 'in_contacts', 'INTEGER NOT NULL DEFAULT 0'],
  ['people', 'score', 'INTEGER NOT NULL DEFAULT 0'],
  ['people', 'circle_locked', 'INTEGER NOT NULL DEFAULT 0'],
  ['people', 'contact_anchor_real', 'INTEGER NOT NULL DEFAULT 0'],
  ['people', 'anchor_phase_zero', 'INTEGER NOT NULL DEFAULT 0'],
  ['people', 'contact_note', 'TEXT'],
  ['people', 'mailing_address', 'TEXT'],
  ['people', 'hidden', 'INTEGER NOT NULL DEFAULT 0'],
  ['people', 'birthday_month', 'INTEGER'],
  ['people', 'birthday_day', 'INTEGER'],
  ['people', 'birthday_year', 'INTEGER'],
  ['people', 'snoozed_until', 'INTEGER'],
  ['people', 'entered_new_at', 'INTEGER'],
  ['people', 'info_updated_at', 'INTEGER'],
  ['touchpoints', 'location', 'TEXT'],
  ['touchpoints', 'title', 'TEXT'],
  ['touchpoints', 'description', 'TEXT'],
];

function ensureColumn(table, column, decl) {
  const cols = rowsAsObjects(`PRAGMA table_info(${table})`, []);
  if (!cols.some((c) => c.name === column)) {
    db.run(`ALTER TABLE ${table} ADD COLUMN ${column} ${decl}`);
  }
}

/** Apply the full canonical schema + additive migrations to the live handle. Idempotent. */
function createSchema() {
  db.run(DDL);
  for (const [table, column, decl] of COLUMN_MIGRATIONS) ensureColumn(table, column, decl);
}

/** Coerce JS booleans/undefined the app may pass into SQLite-bindable values. */
function normalizeParams(params) {
  if (!Array.isArray(params)) return [];
  return params.map((p) => (typeof p === 'boolean' ? (p ? 1 : 0) : p === undefined ? null : p));
}

// Prepare-per-call (via exec, which frees its own statement) — NEVER cache a Statement: sql.js
// `db.export()` (our debounced persist) finalizes ALL registered statements, so a cached handle
// would be used-after-free on the next call ("Statement closed").
function lastInsertRowId() {
  const res = db.exec('SELECT last_insert_rowid() AS id');
  if (res.length > 0 && res[0].values.length > 0) {
    const v = res[0].values[0][0];
    return typeof v === 'number' ? v : Number(v ?? 0);
  }
  return 0;
}

function schedulePersist() {
  if (persistTimer) clearTimeout(persistTimer);
  persistTimer = setTimeout(() => {
    persistTimer = null;
    try {
      fs.writeFileSync(dbFilePath, Buffer.from(db.export()));
    } catch {
      // Best-effort; a failed flush just means the next write retries.
    }
  }, 250);
}

/** Object-mode rows for a single prepared statement. */
function rowsAsObjects(sql, params) {
  const stmt = db.prepare(sql);
  try {
    stmt.bind(normalizeParams(params));
    const rows = [];
    while (stmt.step()) rows.push(stmt.getAsObject());
    return rows;
  } finally {
    stmt.free();
  }
}

/** Array-mode rows (values only) — backs Drizzle's field-mapped selects. */
function rowsAsArrays(sql, params) {
  const stmt = db.prepare(sql);
  try {
    stmt.bind(normalizeParams(params));
    const rows = [];
    while (stmt.step()) rows.push(stmt.get());
    return rows;
  } finally {
    stmt.free();
  }
}

/**
 * Initialize (or reopen) the desktop DB. Reads existing bytes from `filePath` if present, else
 * starts empty (the app runs createSchema + seed on first boot). Idempotent-ish: safe to call once
 * at startup.
 */
async function initAppDb(filePath) {
  const SQL = await initSqlJs({
    locateFile: (file) => path.join(path.dirname(require.resolve('sql.js')), file),
  });
  dbFilePath = filePath;
  const bytes = fs.existsSync(filePath) ? fs.readFileSync(filePath) : null;
  db = new SQL.Database(bytes && bytes.length > 0 ? bytes : undefined);
  db.run('PRAGMA foreign_keys = ON;');
  // ALWAYS make this exact handle schema-complete before any IPC query runs — whether the file was
  // empty (fresh) or hydrated from a synced phone DB. This is the single handle the IPC handler uses.
  createSchema();
  // Persist immediately so a brand-new desktop DB lands on disk with a valid schema.
  fs.writeFileSync(dbFilePath, Buffer.from(db.export()));
}

/**
 * Handle one synchronous request from the renderer proxy. Returns a plain object (sent back over
 * `event.returnValue`). Ops mirror the expo-sqlite/Drizzle surface the app uses.
 */
function handle(msg) {
  const { op, sql, params } = msg;
  switch (op) {
    case 'run': {
      // execSync (DDL / multi-statement) + runSync. sql.js `run(sql)` with NO params uses
      // sqlite3_exec and runs EVERY statement; `run(sql, params)` compiles only the first. An empty
      // array is truthy, so pass params only when there actually are some.
      const p = normalizeParams(params);
      if (p.length > 0) db.run(sql, p);
      else db.run(sql);
      schedulePersist();
      return { changes: db.getRowsModified(), lastInsertRowId: lastInsertRowId() };
    }
    case 'exec': {
      // Drizzle prepared statement, object mode (.run/.all/.get without explicit fields).
      const rows = rowsAsObjects(sql, params);
      schedulePersist();
      return { rows, changes: db.getRowsModified(), lastInsertRowId: lastInsertRowId() };
    }
    case 'all': {
      // Raw getAllSync / getFirstSync (read path — no persist needed).
      return { rows: rowsAsObjects(sql, params) };
    }
    case 'rawAll': {
      // Drizzle field-mapped select (array mode).
      return { rows: rowsAsArrays(sql, params) };
    }
    case 'begin':
      db.run('BEGIN');
      return { ok: true };
    case 'commit':
      db.run('COMMIT');
      schedulePersist();
      return { ok: true };
    case 'rollback':
      db.run('ROLLBACK');
      return { ok: true };
    default:
      return { error: `unknown op: ${op}` };
  }
}

/** Force a synchronous flush to disk (used on quit). */
function flush() {
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  if (db && dbFilePath) {
    try {
      fs.writeFileSync(dbFilePath, Buffer.from(db.export()));
    } catch {
      // ignore
    }
  }
}

module.exports = { initAppDb, handle, flush };
