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
const { rejectionSignature } = require('./assistantRejections');
const mergeSuggestions = require('./mergeSuggestions');
// The four details a friend can be ASKED for. Shared with the extractor rather than re-listed so
// "Recently updated" can never name a field the assistant has no way to request.
const { INFO_FIELDS: INFO_ANSWER_FIELDS } = require('./infoAnswerExtract');
const { isDebugEnabled } = require('./debugFlag');
const { isDeviceLocalSettingKey, withoutDeviceLocalSettings } = require('./deviceLocalSettings');
const { REPAIR_ORPHAN_SELF_RELATIONSHIPS_SQL } = require('./selfRelationshipRepair');
const { SNAPSHOT_DIGEST_VERSION, snapshotDigest } = require('./snapshotDigest');

let db = null;
let dbFilePath = null;
let persistTimer = null;
// The initialized sql.js module, kept so a full-DB sync can re-hydrate a new Database from synced
// bytes without paying the async init cost again (see hydrateFromBytes).
let SQL = null;
// Incremented every time `db` is REPLACED by a different sql.js handle — initAppDb and hydrateFromBytes
// are the ONLY two assignment sites. Part of the snapshot-digest validity stamp: a fresh handle restarts
// `total_changes()` at 0 and adopts the loaded image's `schema_version`, so without a generation the
// stamp could coincide ACROSS handles and let a cached digest survive a whole-database swap. See
// {@link snapshotStateStamp}.
let dbGeneration = 0;

// Every SQLite file starts with this 16-byte header. We validate synced bytes against it before
// hydrating so a stray error page / truncated download can never clobber the canonical DB.
const SQLITE_HEADER = Buffer.from('SQLite format 3\u0000', 'latin1');

/** True when `bytes` begins with the SQLite file magic (a plausible database, not an error body). */
function looksLikeSqlite(bytes) {
  return Buffer.isBuffer(bytes) && bytes.length >= 16 && bytes.subarray(0, 16).equals(SQLITE_HEADER);
}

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
  circle_locked INTEGER NOT NULL DEFAULT 0, circle_updated_at INTEGER, last_contact_at INTEGER NOT NULL,
  contact_anchor_real INTEGER NOT NULL DEFAULT 0, anchor_phase_zero INTEGER NOT NULL DEFAULT 0,
  note TEXT, note_tone TEXT, contact_note TEXT, birthday_month INTEGER, birthday_day INTEGER,
  birthday_year INTEGER, snoozed_until INTEGER, reps_texts INTEGER NOT NULL DEFAULT 0,
  reps_calls INTEGER NOT NULL DEFAULT 0, reps_in_person INTEGER NOT NULL DEFAULT 0,
  source TEXT NOT NULL DEFAULT 'seed', hidden INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL,
  entered_new_at INTEGER, info_updated_at INTEGER, info_request_answered_at INTEGER, linkedin_url TEXT
);
CREATE TABLE IF NOT EXISTS suppressed_identities (
  key TEXT PRIMARY KEY NOT NULL, kind TEXT NOT NULL, created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS touchpoints (
  id TEXT PRIMARY KEY NOT NULL, person_id TEXT NOT NULL, kind TEXT NOT NULL, channel TEXT,
  detail TEXT NOT NULL DEFAULT '', occurred_at INTEGER NOT NULL, source TEXT NOT NULL DEFAULT 'manual',
  location TEXT, title TEXT, description TEXT
);
CREATE TABLE IF NOT EXISTS contact_points (
  id TEXT PRIMARY KEY NOT NULL, person_id TEXT NOT NULL, kind TEXT NOT NULL, value TEXT NOT NULL,
  normalized_key TEXT NOT NULL, is_primary INTEGER NOT NULL DEFAULT 0, label TEXT,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS relationships (
  id TEXT PRIMARY KEY NOT NULL, person_id TEXT NOT NULL, name TEXT NOT NULL,
  normalized_name TEXT NOT NULL, relationship TEXT NOT NULL, birthday_month INTEGER,
  birthday_day INTEGER, birthday_year INTEGER, source TEXT NOT NULL DEFAULT 'assistant',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS relationships_person_idx ON relationships (person_id);
CREATE TABLE IF NOT EXISTS person_tags (
  id TEXT PRIMARY KEY NOT NULL, person_id TEXT NOT NULL, tag TEXT NOT NULL,
  normalized_key TEXT NOT NULL, source TEXT, created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS person_tags_person_idx ON person_tags (person_id);
CREATE INDEX IF NOT EXISTS person_tags_key_idx ON person_tags (person_id, normalized_key);
CREATE INDEX IF NOT EXISTS contact_points_person_idx ON contact_points (person_id);
CREATE INDEX IF NOT EXISTS contact_points_key_idx ON contact_points (kind, normalized_key);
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
  is_builtin INTEGER NOT NULL DEFAULT 0, is_terminal INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL,
  updated_at INTEGER, deleted_at INTEGER
);
CREATE TABLE IF NOT EXISTS info_requests (
  id TEXT PRIMARY KEY NOT NULL, person_id TEXT NOT NULL, token TEXT NOT NULL UNIQUE,
  fields_json TEXT NOT NULL, medium TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
  sent_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, received_at INTEGER, answer_json TEXT
);
CREATE INDEX IF NOT EXISTS info_requests_person_idx ON info_requests (person_id);
CREATE INDEX IF NOT EXISTS info_requests_status_idx ON info_requests (status);
`;

// ── DESKTOP-LOCAL schema (NOT part of the phone DDL, and DELIBERATELY excluded from readSnapshotJson,
// so it NEVER syncs to the phone) ────────────────────────────────────────────────────────────────
// `assistant_rejections` records the per-match "not related" decisions the reviewer makes in the
// desktop Assistant review list. A rejection is keyed by a stable SIGNATURE (see lib/assistantRejections)
// composed of contact identity (personId when matched, else the handle) + relationship + normalized
// subject name; the component fields are stored alongside so a rejection stays inspectable. This lets
// the Assistant drop a rejected finding on the current view, on rehydrate, and on future rescans —
// permanently, across relaunches — while staying a purely local, device-specific preference.
const DESKTOP_LOCAL_DDL = `
CREATE TABLE IF NOT EXISTS assistant_rejections (
  signature TEXT PRIMARY KEY NOT NULL, person_id TEXT, handle TEXT,
  relationship TEXT NOT NULL DEFAULT '', subject_name TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
`;

// ── SHARED-CIRCLE schema (pooled circles relay) ──────────────────────────────────────────────────
// These three tables back dunbar-app's "shared (pooled) circles" feature. On the phone they live in
// the canonical DDL (dunbar-app/src/data/ddl.ts), on the desktop they are a LOCAL, RELAY-ONLY data
// path: the app-view syncs them with the Cloudflare Worker over per-member ed25519-signed requests.
// The `shared_circles` REGISTRY + `shared_circle_members` roster (key included) NOW also ride the
// device-sync snapshot (readSnapshotJson) so the user's OWN paired devices AUTO-JOIN a shared circle
// over that trusted, token-authenticated LAN channel — same-user, device-to-device only, NEVER to the
// relay or any untrusted path. The pooled `shared_circle_contributions` are STILL excluded from
// readSnapshotJson — they ride the full-DB path + the relay op-log the newly-joined device re-pulls.
// Column definitions mirror dunbar-app/src/data/ddl.ts verbatim; if the phone schema changes, mirror
// it here. CREATE ... IF NOT EXISTS keeps hydrateFromBytes safe: a phone DB that already carries these
// tables (they're in the phone's canonical schema) is a no-op.
const SHARED_CIRCLE_DDL = `
CREATE TABLE IF NOT EXISTS shared_circles (
  id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL, created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL, my_role TEXT NOT NULL, circle_key TEXT NOT NULL,
  op_cursor INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS shared_circle_members (
  id TEXT PRIMARY KEY NOT NULL, shared_circle_id TEXT NOT NULL, participant_id TEXT NOT NULL,
  display_name TEXT NOT NULL DEFAULT '', public_key TEXT NOT NULL, role TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active', joined_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS shared_circle_members_circle_idx ON shared_circle_members (shared_circle_id);
CREATE TABLE IF NOT EXISTS shared_circle_contributions (
  id TEXT PRIMARY KEY NOT NULL, shared_circle_id TEXT NOT NULL, contributor_id TEXT NOT NULL,
  name TEXT NOT NULL, phone TEXT, email TEXT, note TEXT, photo_thumb TEXT,
  updated_at INTEGER NOT NULL, deleted INTEGER NOT NULL DEFAULT 0, contributor_local_person_id TEXT,
  re_added_at INTEGER
);
CREATE INDEX IF NOT EXISTS shared_circle_contributions_circle_idx ON shared_circle_contributions (shared_circle_id);
CREATE INDEX IF NOT EXISTS shared_circle_contributions_contributor_idx ON shared_circle_contributions (contributor_id);
-- EVICTIONS: one member's request that a contribution CONTRIBUTED BY SOMEONE ELSE leave the pool
-- (mirrors dunbar-app shared_circle_evictions). The row lives in the EVICTOR's own id namespace and
-- merely NAMES its target, so the "only a row's own author may mutate it" op rule is untouched. Created
-- here for the same reason as the tables above: the embedded app-view persists these relay-only rows in
-- THIS handle, so every query against them must be schema-safe.
CREATE TABLE IF NOT EXISTS shared_circle_evictions (
  id TEXT PRIMARY KEY NOT NULL, shared_circle_id TEXT NOT NULL, contributor_id TEXT NOT NULL,
  target_contribution_id TEXT NOT NULL, updated_at INTEGER NOT NULL, revoked INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS shared_circle_evictions_circle_idx ON shared_circle_evictions (shared_circle_id);
CREATE INDEX IF NOT EXISTS shared_circle_evictions_target_idx ON shared_circle_evictions (target_contribution_id);
-- The per-device queue of relay ops committed locally but not yet ACKED by the relay (mirrors
-- dunbar-app shared_circle_outbox). Purely local retry bookkeeping — never synced — but created here so
-- the phone's preserved rows have somewhere to land after a hydrate.
CREATE TABLE IF NOT EXISTS shared_circle_outbox (
  id TEXT PRIMARY KEY NOT NULL, shared_circle_id TEXT NOT NULL, kind TEXT NOT NULL,
  subject_id TEXT NOT NULL, updated_at INTEGER NOT NULL, created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS shared_circle_outbox_circle_idx ON shared_circle_outbox (shared_circle_id);
`;

// ── SELF-UPDATE POLL schema (desktop-local; DELIBERATELY excluded from readSnapshotJson) ──────────
// `source_cursors` backs the desktop self-update poll (lib/selfUpdatePoll.js): a per-source high-water
// mark (max ROWID / max date already processed) so each incremental derivation pass reads only NEW
// rows from the connected local sources (Messages chat.db, WhatsApp, Calendar, Contacts). Like
// assistant_rejections and the shared-circle tables above, it is created here so the poll's queries
// are always schema-safe, but it is a purely LOCAL bookkeeping table — it must NEVER ride the
// phone↔desktop device-sync snapshot (mirrors how import_events / the desktop-local tables stay out
// of readSnapshotJson). `cursor` is TEXT so a numeric ROWID or an ISO/epoch date both round-trip.
// `contact_fingerprints` backs the self-update poll's CONTACTS source. macOS AddressBook has no clean
// monotonic ROWID cursor for "changed since", so the poll instead keeps a per-contact fingerprint
// (a stable hash of the fields it syncs) here and diffs it each pass: a key with no stored fingerprint
// is a NEW contact, a key whose fingerprint changed is an EDITED contact. Like source_cursors it is
// purely LOCAL bookkeeping and is DELIBERATELY excluded from readSnapshotJson — it must never ride the
// phone↔desktop device-sync snapshot. `contact_key` is the AddressBook record's stable per-machine key
// (`<dbPath>#<Z_PK>`); `fingerprint` is the hex hash produced by lib/selfUpdatePoll.contactFingerprint.
// `linkedin_import_markers` backs the LinkedIn import's CONNECTIONS idempotency (lib/linkedinImport).
// A re-imported/refreshed archive must not duplicate contacts or re-append notes, so each connection
// is fingerprinted (name+company+email → `linkedin:<hash>`, see connectionFingerprint) and its marker
// stored here once its write (create/enrich) succeeds — an unchanged row on the next import finds its
// marker and is a no-op. Like the tables above it is purely LOCAL bookkeeping and DELIBERATELY
// excluded from readSnapshotJson — it must never ride the phone↔desktop device-sync snapshot.
// (Message touchpoints need no marker table: they're deduped by their deterministic id.)
const SELF_UPDATE_DDL = `
CREATE TABLE IF NOT EXISTS source_cursors (
  source     TEXT PRIMARY KEY NOT NULL,
  cursor     TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS contact_fingerprints (
  contact_key TEXT PRIMARY KEY NOT NULL,
  fingerprint TEXT NOT NULL,
  updated_at  INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS linkedin_import_markers (
  fingerprint TEXT PRIMARY KEY NOT NULL,
  updated_at  INTEGER NOT NULL
);
-- The AUTOMATED-OUTBOX ledger: the one durable record of every message the Assistant has sent on the
-- user's behalf WITHOUT a per-message confirmation. Two kinds share the table because they share the
-- same safety question ("did we already do this, and how many have gone out lately?"):
--   kind='request' → ref is a person_id; an automatic info request was sent to that person
--   kind='ack'     → ref is an info-request TOKEN; the closing acknowledgement for it was sent
-- The composite PRIMARY KEY is what makes both idempotent: a claim either inserts its row or finds
-- that someone already holds it, so exactly-once needs no read-then-write race. The sent_at column
-- additionally backs the rolling-day rate caps.
-- Like its neighbours this is desktop-local, excluded from readSnapshotJson, and — CRUCIALLY —
-- registered in SELF_UPDATE_LOCAL_TABLES so a full-DB hydrate cannot wipe it. If it were wiped, every
-- phone sync would re-arm a duplicate thank-you to every friend who had already received one.
CREATE TABLE IF NOT EXISTS assistant_auto_outbox (
  kind      TEXT NOT NULL,
  ref       TEXT NOT NULL,
  person_id TEXT,
  sent_at   INTEGER NOT NULL,
  PRIMARY KEY (kind, ref)
);
-- The AUTO-APPLY ledger: one row per field the Assistant wrote to a person WITHOUT the user accepting
-- it, holding the value that was there BEFORE so the write can be taken back. It does three jobs at
-- once, all keyed off the same row:
--   1. UNDO — the prior column is the JSON-encoded previous value (SQL NULL when the field was empty),
--      which is the only place that information survives; the repository write overwrites it in place.
--   2. IDEMPOTENCE — the PRIMARY KEY is the handled SIGNATURE (token::field=normalized-value, the same
--      string the review surface dedupes on), so a repeated sweep re-deriving the same answer finds the
--      row already there and applies nothing.
--   3. RESPECTING AN UNDO — an undone row is KEPT (stamped undone_at) rather than deleted, so the
--      value it reverted can never be re-applied by the next sweep. A genuinely corrected answer
--      normalizes differently, gets its own signature, and is still free to apply.
-- Desktop-local, excluded from readSnapshotJson, and registered in SELF_UPDATE_LOCAL_TABLES: if a phone
-- sync wiped it, every prior auto-apply would lose its undo AND become eligible to re-apply itself.
CREATE TABLE IF NOT EXISTS assistant_auto_applied (
  signature  TEXT PRIMARY KEY NOT NULL,
  token      TEXT NOT NULL,
  field      TEXT NOT NULL,
  person_id  TEXT NOT NULL,
  prior      TEXT,
  applied_at INTEGER NOT NULL,
  undone_at  INTEGER
);
CREATE INDEX IF NOT EXISTS assistant_auto_applied_person_idx ON assistant_auto_applied (person_id);
`;

// Mirror of the ensureColumn() calls in db.ts createSchema(). Note `people.mailing_address` is NOT
// in the CREATE TABLE above — it only exists as a migration, so it MUST be applied here or selects
// referencing it fail on a fresh desktop DB.
const COLUMN_MIGRATIONS = [
  ['people', 'email', 'TEXT'],
  ['people', 'phone', 'TEXT'],
  ['people', 'photo_uri', 'TEXT'],
  // photo_thumb: base64 `data:` thumbnail synced from the phone. It backs the Assistant review avatar
  // when photo_uri is a device-relative `contact-avatars/<file>` path (whose file isn't on this Mac).
  // Migration-only on the phone, so it MUST be added here or listContactsForSearch's SELECT throws on
  // a fresh desktop DB that never hydrated the phone's schema.
  ['people', 'photo_thumb', 'TEXT'],
  ['people', 'email_count', 'INTEGER NOT NULL DEFAULT 0'],
  ['people', 'message_count', 'INTEGER NOT NULL DEFAULT 0'],
  ['people', 'in_contacts', 'INTEGER NOT NULL DEFAULT 0'],
  ['people', 'score', 'INTEGER NOT NULL DEFAULT 0'],
  ['people', 'circle_locked', 'INTEGER NOT NULL DEFAULT 0'],
  // Most-recent MANUAL circle-move stamp (mirrors dunbar-app's last-write-wins circle merge). The
  // phone stamps this on every manual circle move (setCircle/removeFromCircle/restore/manual-add) and
  // the merge picks the greater stamp; the desktop's own moves stamp it too (the embedded app-view
  // runs the SAME repository.ts through the sql.js bridge). Migration-only on the phone, so it MUST be
  // added here or a synced row's move stamp is lost and readSnapshotJson can't carry it — a desktop
  // move would then never win the union. Never backfilled (NULL = "no manual move on record").
  ['people', 'circle_updated_at', 'INTEGER'],
  ['people', 'contact_anchor_real', 'INTEGER NOT NULL DEFAULT 0'],
  ['people', 'anchor_phase_zero', 'INTEGER NOT NULL DEFAULT 0'],
  ['people', 'contact_note', 'TEXT'],
  ['people', 'mailing_address', 'TEXT'],
  // Normalized LinkedIn profile URL (mirrors dunbar-app's people.linkedin_url). Migration-only on the
  // phone, so it MUST be added here or listContactsForSearch's SELECT + readSnapshotJson throw on a
  // fresh desktop DB. Populated fill-empty from the LinkedIn importer (connection URL + message URLs).
  ['people', 'linkedin_url', 'TEXT'],
  ['people', 'hidden', 'INTEGER NOT NULL DEFAULT 0'],
  ['people', 'birthday_month', 'INTEGER'],
  ['people', 'birthday_day', 'INTEGER'],
  ['people', 'birthday_year', 'INTEGER'],
  ['people', 'snoozed_until', 'INTEGER'],
  ['people', 'entered_new_at', 'INTEGER'],
  ['people', 'info_updated_at', 'INTEGER'],
  // Friend-update REQUEST completion stamp (mirrors dunbar-app people.info_request_answered_at).
  // ONLY the request paths (applyInfoRequestAnswer / applyInfoRequestAnswerByToken) stamp it — the
  // tokenless shared-vCard + desktop avatar-poll paths do NOT — so listRecentlyUpdatedPeople can list
  // request completions only. Migration-only on the phone, so it MUST be added here or a synced/older
  // DB's stamp is lost and readSnapshotJson can't carry it. Never backfilled (NULL = "no request
  // answered on record"; cannot infer past provenance from info_updated_at).
  ['people', 'info_request_answered_at', 'INTEGER'],
  // INFORMATION-FIELD change stamp (mirrors dunbar-app people.info_fields_updated_at) — the strict
  // signal behind the Circles "Updated" pill. Narrower than info_updated_at, which ALSO marks
  // "surface in New and Updated" and is therefore set by a photo-only avatar refresh; the pill must
  // not claim someone's details changed because their picture did. Nothing on the desktop writes it
  // (the app's answer/shared-card paths own it), but it is declared here for the same reason as its
  // neighbour: readTableCamel('people') exports whatever columns exist, so an absent column would
  // silently drop a real stamp out of the snapshot this Mac sends back. Never backfilled.
  ['people', 'info_fields_updated_at', 'INTEGER'],
  // Delete-vs-restore evidence (mirrors dunbar-app resolveHiddenState). Migration-only on the phone,
  // so it MUST be added here or a synced row's hidden/restore intent is lost and the union has no
  // stamps to weigh — a restore silently re-hides every sync.
  ['people', 'hidden_at', 'INTEGER'],
  ['people', 'restored_at', 'INTEGER'],
  // Demoted last-contact anchor stash (mirrors dunbar-app mergeContactAnchor's demote-aware rule).
  // Without these columns readSnapshotJson can't carry the demoted real date, so the desktop keeps
  // handing the phone back the STALE real anchor and "last contacted" never converges.
  ['people', 'demoted_last_contact_at', 'INTEGER'],
  ['people', 'demoted_anchor_phase_zero', 'INTEGER'],
  ['touchpoints', 'location', 'TEXT'],
  ['touchpoints', 'title', 'TEXT'],
  ['touchpoints', 'description', 'TEXT'],
  // Circle-registry last-write-wins stamps (mirror dunbar-app's resolveCircleRegistry). `updated_at`
  // is stamped on every circle EDIT (rename/reorder/cadence/color/soft-limit/add); `deleted_at` is the
  // soft-delete tombstone deleteCircle sets instead of hard-deleting the row. Migration-only on the
  // phone, so they MUST be added here or readSnapshotJson (SELECT *) can't carry a synced circle's
  // edit/delete and the desktop's own circle edits (via the embedded app-view) would never win the
  // union. Never backfilled (NULL updated_at = "no edit on record"; NULL deleted_at = "not deleted").
  ['circles', 'updated_at', 'INTEGER'],
  ['circles', 'deleted_at', 'INTEGER'],
  // Import-touchpoint tombstone. A demote tombstones the unverified import touchpoint instead of
  // deleting it; mirroring the column here lets readSnapshotJson carry the tombstone so mergeTouchpoints
  // keeps it sticky instead of the desktop resurrecting it and re-oscillating the count every sync.
  ['touchpoints', 'demoted_at', 'INTEGER'],
  // Field-level manual-edit protection (JSON map field→epoch-ms), mirrored from the phone's
  // people.manual_edited_at. Migration-only on the phone, so it MUST be added here or readSnapshotJson
  // (SELECT *) can't carry a manual edit made on THIS Mac (via the embedded app-view), and the
  // device-sync merge would let a peer's stale re-imported value clobber it. NULL = "no manual edit
  // on record" — exactly today's behaviour.
  ['people', 'manual_edited_at', 'TEXT'],
  // Links a family row to another PERSON rather than a free-text name (mirrors dunbar-app's
  // relationships.related_person_id, added there by db.ts ensureColumn). Migration-only on the phone,
  // so it MUST be added here: the desktop's own CREATE TABLE above predates linking, and without the
  // column a fresh desktop DB can't hold a linked pair at all — readSnapshotJson (SELECT *) can't
  // carry one made on THIS Mac through the embedded app-view, and the free-text link repair
  // (lib/freeTextRelationshipLink.js) has nothing to write into. Nullable and net-new: existing rows
  // read NULL, which means "unlinked" — exactly today's behaviour.
  ['relationships', 'related_person_id', 'TEXT'],
  // When the contributor last DELIBERATELY (re-)added a pooled contact, as opposed to editing one that
  // was already in the pool (mirrors dunbar-app shared_circle_contributions.re_added_at, added there by
  // db.ts ensureColumn). It is what lets an author's re-add out-rank another member's earlier EVICTION
  // without either side writing into the other's id namespace. Migration-only on the phone, so it MUST
  // be added here: hydrateFromBytes adopts the phone's bytes and restoreRelayRegistry re-inserts this
  // Mac's preserved contribution rows with an explicit column list built from the row keys — a missing
  // column there would silently drop every one of them. NULL = "no re-add on record".
  ['shared_circle_contributions', 're_added_at', 'INTEGER'],
];

function ensureColumn(table, column, decl) {
  const cols = rowsAsObjects(`PRAGMA table_info(${table})`, []);
  if (!cols.some((c) => c.name === column)) {
    db.run(`ALTER TABLE ${table} ADD COLUMN ${column} ${decl}`);
  }
}

// Mirror of dunbar-app/src/data/migrations.ts DEDUPE_CONTACT_POINTS_SQL: collapse contact points
// that duplicate another row's (person, kind, normalized value), keeping the highest is_primary and
// then the lowest id. Runs BEFORE the backfill below so a re-mint can't race it, and deletes nothing
// once each value has a single row. See the app-side doc comment for why the duplicates exist.
const DEDUPE_CONTACT_POINTS_SQL = [
  `DELETE FROM contact_points
    WHERE contact_points.normalized_key <> ''
      AND EXISTS (
          SELECT 1 FROM contact_points keeper
           WHERE keeper.person_id = contact_points.person_id
             AND keeper.kind = contact_points.kind
             AND keeper.normalized_key = contact_points.normalized_key
             AND (keeper.is_primary > contact_points.is_primary
                  OR (keeper.is_primary = contact_points.is_primary
                      AND keeper.id < contact_points.id)))`,
];

// Mirror of dunbar-app/src/data/migrations.ts BACKFILL_CONTACT_POINTS_SQL: seed the canonical
// phone/email primaries into contact_points.
//
// The `NOT EXISTS` guard is load-bearing on THIS host in a way it isn't on the phone. `INSERT OR
// IGNORE` only ignores a collision on the row id, but the same email can already exist under a
// different id (the calendar importer's `cp_cal_<email>_email_primary`, or a point carried onto a
// survivor by an identity merge) — so without the guard this inserts a duplicate. And `createSchema`
// runs from `hydrateFromBytes`, i.e. on EVERY `/sync-push`, so it re-minted those duplicates on every
// pass: measured here as 9 rows that came straight back after hydrating a phone image that did not
// contain them. Since `hasSnapshotDelta` keys contact points by row id, those 9 made every idle pass
// a non-empty delta → auto-apply → 17MB push → hydrate → re-mint, which is what kept the digest probe
// permanently unable to help.
const BACKFILL_CONTACT_POINTS_SQL = [
  `INSERT OR IGNORE INTO contact_points
      (id, person_id, kind, value, normalized_key, is_primary, label, created_at)
   SELECT 'cp_' || id || '_phone_primary', id, 'phone', phone,
          substr(replace(replace(replace(replace(replace(phone, '+', ''), '-', ''), ' ', ''), '(', ''), ')', ''), -10),
          1, NULL, created_at
     FROM people
    WHERE phone IS NOT NULL AND trim(phone) <> ''
      AND NOT EXISTS (
            SELECT 1 FROM contact_points cp
             WHERE cp.person_id = people.id AND cp.kind = 'phone'
               AND cp.normalized_key = substr(replace(replace(replace(replace(replace(people.phone, '+', ''), '-', ''), ' ', ''), '(', ''), ')', ''), -10))`,
  `INSERT OR IGNORE INTO contact_points
      (id, person_id, kind, value, normalized_key, is_primary, label, created_at)
   SELECT 'cp_' || id || '_email_primary', id, 'email', email,
          lower(trim(email)), 1, NULL, created_at
     FROM people
    WHERE email IS NOT NULL AND trim(email) <> ''
      AND NOT EXISTS (
            SELECT 1 FROM contact_points cp
             WHERE cp.person_id = people.id AND cp.kind = 'email'
               AND cp.normalized_key = lower(trim(people.email)))`,
];

// Mirror of dunbar-app/src/data/migrations.ts SCOPE_SHARED_CONTRIBUTION_IDS_SQL (Case B): rewrite
// legacy contribution ids `${contributorId}:${localContribId}` to the circle-scoped
// `${sharedCircleId}:${contributorId}:${localContribId}` so one friend can be pooled into MANY
// shared circles without the per-person key colliding. Guarded (skips rows already prefixed with
// `${shared_circle_id}:`) and collision-safe (UPDATE OR IGNORE), so it's idempotent on every
// open/hydrate. Runs here because these relay-only rows are persisted in this handle too.
const SCOPE_SHARED_CONTRIBUTION_IDS_SQL = [
  `UPDATE OR IGNORE shared_circle_contributions
      SET id = shared_circle_id || ':' || id
    WHERE substr(id, 1, length(shared_circle_id) + 1) <> (shared_circle_id || ':')`,
];

/** Apply the full canonical schema + additive migrations to the live handle. Idempotent. */
function createSchema() {
  db.run(DDL);
  // Desktop-local tables (never synced). Same idempotent CREATE IF NOT EXISTS discipline as the phone
  // mirror above, so a fresh/synced handle is always schema-complete before any query runs.
  db.run(DESKTOP_LOCAL_DDL);
  // Shared-circle tables — relay-only, also excluded from the device-sync snapshot (see block above).
  db.run(SHARED_CIRCLE_DDL);
  // Self-update poll cursor store — desktop-local, also excluded from the device-sync snapshot.
  db.run(SELF_UPDATE_DDL);
  for (const [table, column, decl] of COLUMN_MIGRATIONS) ensureColumn(table, column, decl);
  for (const sql of DEDUPE_CONTACT_POINTS_SQL) db.run(sql);
  for (const sql of BACKFILL_CONTACT_POINTS_SQL) db.run(sql);
  for (const sql of SCOPE_SHARED_CONTRIBUTION_IDS_SQL) db.run(sql);
  // Re-home relationships the Assistant wrote against the synthetic self/"You" id onto the user's
  // real self person row (and re-key their deterministic id). Nobody can be asked to run a repair
  // script, so this heals on open — and, because createSchema also runs from hydrateFromBytes, on
  // every sync-push, which is what converges a phone that pushed the bad row back. A no-op once
  // there is nothing anchored to the sentinel, and a no-op when no self row is designated (the
  // rows are then left intact for a later pass rather than guessed at). See selfRelationshipRepair.
  for (const sql of REPAIR_ORPHAN_SELF_RELATIONSHIPS_SQL) db.run(sql);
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
  SQL = await initSqlJs({
    locateFile: (file) => path.join(path.dirname(require.resolve('sql.js')), file),
  });
  dbFilePath = filePath;
  const bytes = fs.existsSync(filePath) ? fs.readFileSync(filePath) : null;
  db = new SQL.Database(bytes && bytes.length > 0 ? bytes : undefined);
  dbGeneration += 1;
  db.run('PRAGMA foreign_keys = ON;');
  // ALWAYS make this exact handle schema-complete before any IPC query runs — whether the file was
  // empty (fresh) or hydrated from a synced phone DB. This is the single handle the IPC handler uses.
  createSchema();
  // Heal an ALREADY-diverged DB on open: a past full-DB sync (before the registry was preserved) could
  // have left a `shared_circle_for:*` mapping whose registry row is gone. Pruning here — after
  // createSchema, on the on-disk (authoritative) registry, with no restore pending — stops the board
  // treating such a column as "shared" without waiting for the next sync. Idempotent + best-effort.
  pruneOrphanedSharedCircleMappings();
  // Clear people left pinned to a circle that was deleted — including `circle_locked` ones an earlier
  // build deliberately skipped. Runs on open so the bad state heals without waiting for a sync.
  healOrphanedCircleMembers();
  // Persist immediately so a brand-new desktop DB lands on disk with a valid schema.
  fs.writeFileSync(dbFilePath, Buffer.from(db.export()));
}

/**
 * Read a single value from the shared `settings` key/value table (the same table dunbar-app's
 * getSetting/setSetting use). Returns the string value, or undefined when the key is absent or the
 * DB isn't up yet. Used by the desktop chrome to follow the app's in-app theme preference
 * (`theme_pref`) without reaching into the renderer. Never throws — a read hiccup degrades to
 * undefined so callers fall back to "follow the OS".
 */
function getSetting(key) {
  if (!db) return undefined;
  try {
    const rows = rowsAsObjects('SELECT value FROM settings WHERE key = ?', [key]);
    return rows.length > 0 ? rows[0].value : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Write a single value into the shared `settings` key/value table (the same table dunbar-app's
 * getSetting/setSetting use, so the value SYNCS to the phone on the next device sync). Upserts by
 * key and schedules the debounced persist. Coerces the value to a string (the column is TEXT).
 * Best-effort: never throws — a write hiccup is swallowed so a UI action can't crash main. Used by
 * the chrome Assistant view to persist its selector state (model provider / review mode / scan scope).
 */
function setSetting(key, value) {
  if (!db || typeof key !== 'string' || key === '') return;
  try {
    db.run(
      'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      [key, value == null ? '' : String(value)],
    );
    schedulePersist();
  } catch {
    // Best-effort; a failed write just means the setting isn't persisted this time.
  }
}

/**
 * Return `value` only if it's a self-contained `data:` URI (base64 image), else null. Used to keep the
 * Assistant review avatars within the chrome CSP (`img-src 'self' data:`) — a relative/file path can't
 * be loaded there, so it's dropped in favour of the initials-chip fallback.
 */
function asDataUri(value) {
  return typeof value === 'string' && value.startsWith('data:') ? value : null;
}

/**
 * Every known contact's identity values, for scoping message search to the user's own contacts.
 * Returns `[{ personId, name, values: string[], photoUri? }]` where `values` unions the canonical primary
 * phone/email (the people row) with ALL of that person's `contact_points` — so a friend's SECOND
 * number is searchable too. The message reader normalizes these into handle-match keys. Visible
 * people only (hidden excluded). Read-only; returns [] on any failure (never throws).
 */
function listContactsForSearch() {
  if (!db) return [];
  try {
    const people = rowsAsObjects(
      'SELECT id, name, phone, email, photo_uri, photo_thumb, linkedin_url FROM people WHERE hidden = 0',
      [],
    );
    const points = rowsAsObjects('SELECT person_id, value FROM contact_points', []);
    const byPerson = new Map();
    for (const p of people) {
      const entry = { personId: p.id, name: p.name, values: [], linkedinUrl: p.linkedin_url || '' };
      if (p.phone) entry.values.push(p.phone);
      if (p.email) entry.values.push(p.email);
      // Avatar for the Assistant review card. `people` holds two photo formats, and the chrome CSP only
      // allows `img-src 'self' data:`, so we hand downstream a `data:` URI or nothing:
      //   • photo_uri is itself a self-contained `data:` base64 URI (AddressBook thumbnail) → use it.
      //   • photo_uri is a device-relative `contact-avatars/<file>` path (synced from the phone); that
      //     FILE DOES NOT EXIST on this Mac, but the renderable base64 lives in photo_thumb → use that.
      // Non-data paths with no data: thumb are skipped so the renderer keeps its initials-chip fallback.
      const dataPhoto = asDataUri(p.photo_uri) || asDataUri(p.photo_thumb);
      if (dataPhoto) entry.photoUri = dataPhoto;
      byPerson.set(p.id, entry);
    }
    for (const cp of points) {
      const entry = byPerson.get(cp.person_id);
      if (entry && cp.value) entry.values.push(cp.value);
    }
    return [...byPerson.values()];
  } catch {
    return [];
  }
}

/**
 * The LEAN identity rows behind the Assistant's friend picker: `[{ personId, name, values[] }]` for
 * every VISIBLE person, where `values` unions the primary phone/email with all of that person's
 * `contact_points` (so a friend's second number is searchable). Deliberately NOT
 * {@link listContactsForSearch}: that one resolves every person's avatar to a base64 `data:` URI, and
 * on a roster of several thousand that is tens of megabytes to build per keystroke. The picker resolves
 * a photo only for the handful of ranked results it actually shows, via `getContactPhoto`.
 * Read-only; [] on any failure (never throws).
 * @returns {Array<{ personId: string, name: string, values: string[] }>}
 */
function listPeopleForSearch() {
  if (!db) return [];
  try {
    const people = rowsAsObjects('SELECT id, name, phone, email FROM people WHERE hidden = 0', []);
    const byPerson = new Map();
    for (const p of people) {
      const entry = { personId: p.id, name: p.name == null ? '' : String(p.name), values: [] };
      if (p.phone) entry.values.push(String(p.phone));
      if (p.email) entry.values.push(String(p.email));
      byPerson.set(p.id, entry);
    }
    for (const cp of rowsAsObjects('SELECT person_id, value FROM contact_points', [])) {
      const entry = byPerson.get(cp.person_id);
      if (entry && cp.value) entry.values.push(String(cp.value));
    }
    return [...byPerson.values()];
  } catch {
    return [];
  }
}

// The device-local `settings` key under which dunbar-app's calendar importer parks the birthday-titled
// events it saw. MUST match `CAL_BIRTHDAY_EVENTS_KEY` in dunbar-app/src/lib/google-calendar.ts and be
// listed in BOTH copies of the device-local key vector (see lib/deviceLocalSettings.js).
const CAL_BIRTHDAY_EVENTS_KEY = 'cal_birthday_events';

/** Cap on how many mined events we hand the miner, newest first — a bound on a pathological calendar. */
const MAX_BIRTHDAY_EVENTS = 2000;

/**
 * Every calendar event whose TITLE mentions a birthday, for the Assistant's calendar birthday miner:
 * `[{ title, occurredAt, allDay, eventType, personIds }]`. Read-only; [] on any failure (never throws).
 *
 * TWO SOURCES, unioned, because neither alone is complete:
 *   • `touchpoints` (source 'calendar') — every event already imported, going back years. It only ever
 *     holds events that had a non-self ATTENDEE, because that is the importer's contract for a MEETING,
 *     but it is the whole history and it is there right now with no re-sync.
 *   • the device-local `cal_birthday_events` blob — the SOLO events (a bare "Sarah's birthday" with no
 *     guests) the meeting contract has no room for. Those are the canonical birthday rows and they are
 *     invisible in `touchpoints` by construction; see the app-side importer for why they are parked
 *     here rather than written into the graph.
 * A single event can appear in both (once per attendee in `touchpoints`, once in the blob); the miner
 * groups by (title, month-day) and counts distinct YEARS, so duplicates collapse and cannot inflate the
 * recurrence evidence.
 */
function listCalendarBirthdayEvents() {
  if (!db) return [];
  const events = [];
  try {
    const rows = rowsAsObjects(
      "SELECT title, occurred_at, person_id FROM touchpoints " +
        "WHERE source = 'calendar' AND title IS NOT NULL AND title <> '' " +
        'AND (lower(title) LIKE ? OR lower(title) LIKE ? OR lower(title) LIKE ?) ' +
        'ORDER BY occurred_at DESC LIMIT ?',
      ['%birthday%', '%bday%', '%b-day%', MAX_BIRTHDAY_EVENTS],
    );
    for (const r of rows) {
      events.push({
        title: r.title,
        occurredAt: Number(r.occurred_at),
        // Unknown here — a touchpoint keeps only the instant, so the miner's whole-day heuristic decides.
        allDay: null,
        // A touchpoint keeps no event classification either, so a row from this source can never take
        // the structured shortcut — it has to earn its place by recurring.
        eventType: null,
        birthdayType: null,
        personId: r.person_id || null,
      });
    }
  } catch {
    // fall through — the blob below may still have something
  }
  try {
    const parsed = JSON.parse(getSetting(CAL_BIRTHDAY_EVENTS_KEY) || 'null');
    for (const e of (parsed && Array.isArray(parsed.events) ? parsed.events : []).slice(0, MAX_BIRTHDAY_EVENTS)) {
      if (!e || !e.title) continue;
      events.push({
        title: String(e.title),
        occurredAt: Number(e.occurredAt),
        allDay: e.allDay == null ? null : Boolean(e.allDay),
        eventType: e.eventType ? String(e.eventType) : null,
        birthdayType: e.birthdayType ? String(e.birthdayType) : null,
        personId: null,
      });
    }
  } catch {
    // A malformed blob is never worth failing the scan over.
  }
  return events;
}

/**
 * Every person the calendar birthday miner resolves subject NAMES against: `[{ id, name, hidden,
 * birthdayMonth, birthdayDay }]`. Hidden rows are included and flagged (the miner excludes them) so the
 * caller keeps one query. Read-only; [] on any failure (never throws).
 */
function listPeopleForBirthdayMatch() {
  if (!db) return [];
  try {
    const rows = rowsAsObjects(
      'SELECT id, name, hidden, birthday_month, birthday_day FROM people',
      [],
    );
    return rows.map((r) => ({
      id: r.id,
      name: r.name || '',
      hidden: Number(r.hidden) === 1,
      birthdayMonth: r.birthday_month == null ? null : Number(r.birthday_month),
      birthdayDay: r.birthday_day == null ? null : Number(r.birthday_day),
    }));
  } catch {
    return [];
  }
}

/**
 * Every relationship row already on a person's card: `[{ personId, name, relationship, source }]`.
 * The Assistant reads this at staging time so a relationship the user has already recorded (or
 * accepted, usually after correcting the model's word) is not offered again by the next scan. Hidden
 * people are included — a hidden person's card still holds the fact. Read-only; [] on any failure.
 */
function listRelationships() {
  if (!db) return [];
  try {
    const rows = rowsAsObjects('SELECT person_id, name, relationship, source FROM relationships', []);
    return rows.map((r) => ({
      personId: r.person_id,
      name: r.name || '',
      relationship: r.relationship || '',
      source: r.source || '',
    }));
  } catch {
    return [];
  }
}

/**
 * Every VISIBLE friend in the `listContactsForSearch` shape PLUS their currently-stored info-request
 * fields, for the vCard ("Share My Info") sweep: `[{ personId, name, values:string[], current:{ email,
 * phone, mailingAddress, birthday } }]`. `values` unions the canonical primary phone/email with ALL
 * contact_points (so the sweep can match a card sent from a friend's SECOND number/email via the
 * miner's handle index); `current` lets the sweep propose ONLY fields that actually changed. Hidden
 * people excluded. Read-only; [] on any failure (never throws).
 */
function listPeopleForVcardMatch() {
  if (!db) return [];
  try {
    const people = rowsAsObjects(
      'SELECT id, name, email, phone, mailing_address, birthday_month, birthday_day, birthday_year ' +
        'FROM people WHERE hidden = 0',
      [],
    );
    const points = rowsAsObjects('SELECT person_id, value FROM contact_points', []);
    const byId = new Map();
    for (const p of people) {
      const birthday =
        p.birthday_month != null && p.birthday_day != null
          ? { month: p.birthday_month, day: p.birthday_day, year: p.birthday_year != null ? p.birthday_year : null }
          : null;
      const values = [];
      if (p.phone) values.push(p.phone);
      if (p.email) values.push(p.email);
      byId.set(p.id, {
        personId: p.id,
        name: p.name,
        values,
        current: {
          email: p.email || '',
          phone: p.phone || '',
          mailingAddress: p.mailing_address || '',
          birthday,
        },
      });
    }
    for (const cp of points) {
      const entry = byId.get(cp.person_id);
      if (entry && cp.value) entry.values.push(cp.value);
    }
    return [...byId.values()];
  } catch {
    return [];
  }
}

/**
 * Resolve ONE person's avatar to a CSP-safe `data:` URI at render time, by person id. Backs the
 * `get-contact-photo` IPC so the Assistant review card can fill an avatar for a MATCHED contact whose
 * staged record predates the photo threading (a rehydrated checkpoint from before that fix has
 * `photoUri: null` baked in). Same precedence as listContactsForSearch: photo_uri when it's itself a
 * `data:` base64 URI, else the base64 photo_thumb (when photo_uri is a device-relative
 * `contact-avatars/<file>` path whose file isn't on this Mac), else null. Read-only; never throws.
 * @param {string} personId
 * @returns {string|null}
 */
function getContactPhoto(personId) {
  if (!db || !personId) return null;
  try {
    const rows = rowsAsObjects(
      'SELECT photo_uri, photo_thumb FROM people WHERE id = ? LIMIT 1',
      [personId],
    );
    if (!rows.length) return null;
    return asDataUri(rows[0].photo_uri) || asDataUri(rows[0].photo_thumb) || null;
  } catch {
    return null;
  }
}

/**
 * The stored display name for a person, so the desktop "Suggested updates" review flow can label a
 * proposal row/toast with the friend's NAME rather than the raw reply handle (the proposal shape only
 * carries personId + handle). Best-effort — an empty string when the person/name is missing.
 * @param {string} personId
 * @returns {string}
 */
function getContactName(personId) {
  if (!db || !personId) return '';
  try {
    const rows = rowsAsObjects('SELECT name FROM people WHERE id = ? LIMIT 1', [personId]);
    if (!rows.length) return '';
    return String(rows[0].name == null ? '' : rows[0].name).trim();
  } catch {
    return '';
  }
}

/**
 * Every VISIBLE friend who completed a friend-update REQUEST (the app stamps
 * `people.info_request_answered_at` in `applyInfoRequestAnswer` / `applyInfoRequestAnswerByToken` ONLY),
 * for the Assistant chrome's "Recently updated" section: `[{ personId, name, infoUpdatedAt, photoUri? }]`,
 * ordered most-recently-answered first. This deliberately EXCLUDES the tokenless shared-vCard ("Share My
 * Info") and desktop avatar-poll paths — those stamp `info_updated_at` (for "New and Updated") but never
 * `info_request_answered_at`, so a shared card or a refreshed photo never appears here. (Touchpoint
 * anchoring stamps neither column, so a plain message exchange cannot reach this list either.) The
 * RECENCY window (drop anything older than N days) + the cap are applied by the pure renderer selector
 * (renderer/recentlyUpdated.js), so this returns every request-answered-and-visible person and stays a
 * thin, side-effect-free read. The request-answer stamp is returned as `infoUpdatedAt` so the renderer +
 * renderer/recentlyUpdated.js consume `entry.infoUpdatedAt` unchanged. Hidden people excluded; `photoUri`
 * is a CSP-safe `data:` URI or omitted (same precedence as listContactsForSearch). Read-only; [] on any
 * failure (never throws).
 *
 * `fields` carries WHICH details the friend answered, so the row can say "Rob updated their birthday."
 * instead of the anonymous "updated their details." it fell back to for every row before. It comes from
 * the person's most recent answered request, and is omitted rather than guessed when that request is
 * missing or unreadable — rows written before this existed simply keep the old wording.
 * @returns {Array<{ personId: string, name: string, infoUpdatedAt: number, photoUri?: string, fields?: string[] }>}
 */
function listRecentlyUpdatedPeople() {
  if (!db) return [];
  try {
    const rows = rowsAsObjects(
      'SELECT p.id, p.name, p.photo_uri, p.photo_thumb, p.info_request_answered_at, ' +
        // The answer that produced the stamp. Correlated rather than joined so a person with several
        // answered requests over time contributes exactly one row and the list length can't change.
        '(SELECT r.answer_json FROM info_requests r ' +
        "  WHERE r.person_id = p.id AND r.answer_json IS NOT NULL AND r.answer_json != '' " +
        '  ORDER BY r.received_at DESC LIMIT 1) AS answer_json ' +
        'FROM people p ' +
        'WHERE p.hidden = 0 AND p.info_request_answered_at IS NOT NULL ' +
        'ORDER BY p.info_request_answered_at DESC',
      [],
    );
    return rows.map((p) => {
      const entry = {
        personId: p.id,
        name: p.name == null ? '' : String(p.name),
        infoUpdatedAt: Number(p.info_request_answered_at) || 0,
      };
      const dataPhoto = asDataUri(p.photo_uri) || asDataUri(p.photo_thumb);
      if (dataPhoto) entry.photoUri = dataPhoto;
      const fields = answeredFieldsOf(p.answer_json);
      if (fields.length) entry.fields = fields;
      return entry;
    });
  } catch {
    return [];
  }
}

/**
 * Intake→existing MERGE suggestions for the Assistant "Recently updated" surface: a freshly-imported
 * "New Friends" (intake circle) contact that looks like it's really an EXISTING saved contact — same
 * phone/email, the same name, or a one-typo-away name. Pure matching lives in `lib/mergeSuggestions.js`
 * (mirrors the app's duplicate engine); this just supplies the rows + strong-identity keys.
 *
 * Identity keys are read from `contact_points` (`<kind>:<normalized_key>`, e.g. `phone:<last10>` /
 * `email:<lower>`), the SAME keys the app dedupes people on — and primaries are backfilled into
 * contact_points, so a person's primary phone/email is covered too. Avatars resolve to CSP-safe `data:`
 * URIs the same way {@link listRecentlyUpdatedPeople} does. Read-only; [] on any failure (never throws).
 * @returns {Array<{ intakeId, intakeName, intakePhotoUri, matchId, matchName, matchPhotoUri, confidence, reason }>}
 */
function listMergeSuggestions() {
  if (!db) return [];
  try {
    const rows = rowsAsObjects(
      'SELECT id, name, circle, photo_uri, photo_thumb FROM people WHERE hidden = 0',
      [],
    );
    const byId = new Map();
    const people = rows.map((p) => {
      const entry = {
        id: p.id,
        name: p.name == null ? '' : String(p.name),
        circle: p.circle == null ? '' : String(p.circle),
        photoUri: asDataUri(p.photo_uri) || asDataUri(p.photo_thumb) || null,
        identities: [],
      };
      byId.set(p.id, entry);
      return entry;
    });
    for (const cp of rowsAsObjects('SELECT person_id, kind, normalized_key FROM contact_points', [])) {
      const entry = byId.get(cp.person_id);
      const key = cp.normalized_key == null ? '' : String(cp.normalized_key).trim();
      if (entry && key) entry.identities.push(`${cp.kind}:${key}`);
    }
    return mergeSuggestions.findMergeSuggestions(people);
  } catch {
    return [];
  }
}

/**
 * The details a friend actually answered, read from a request's `answer_json` and returned in the
 * canonical INFO_FIELDS order so the sentence reads the same way every time.
 *
 * Filtered to the four REQUESTABLE fields, which drops the `name` the web form collects alongside them.
 * That name is identity confirmation — "yes, this link is mine" — not a detail anyone asked for, so
 * listing it would tell nearly every web-form answerer they "updated their name" when they only
 * confirmed it. Better to say less and stay true; a payload with nothing but a name falls back to the
 * anonymous wording, which is exactly what the fallback is for.
 *
 * @param {unknown} answerJson  the raw column value
 * @returns {string[]}  e.g. ['mailing_address', 'birthday']; [] when absent, unparseable or name-only
 */
function answeredFieldsOf(answerJson) {
  const raw = typeof answerJson === 'string' ? answerJson.trim() : '';
  if (!raw) return [];
  let parsed = null;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== 'object') return [];
  const fields = [];
  for (const field of INFO_ANSWER_FIELDS) {
    const value = parsed[field];
    if (value == null) continue;
    if (typeof value === 'string' && !value.trim()) continue;
    fields.push(field);
  }
  return fields;
}

/**
 * Fill-empty-only write of a person's normalized LinkedIn profile URL in the desktop mirror. Used by
 * the LinkedIn importer's Part-B backfill (message SENDER/RECIPIENT PROFILE URL → an already-resolved
 * counterparty). NEVER overwrites a non-empty value — it only sets the column when it's currently NULL
 * or ''. Idempotent and safe to call repeatedly. Returns true when a write actually occurred.
 * @param {string} personId
 * @param {string} normalizedUrl  already normalized via normalizeLinkedinUrl
 * @returns {boolean}
 */
function fillLinkedinUrlIfEmpty(personId, normalizedUrl) {
  if (!db || !personId) return false;
  const url = String(normalizedUrl == null ? '' : normalizedUrl).trim();
  if (!url) return false;
  try {
    const res = db.run(
      "UPDATE people SET linkedin_url = ? WHERE id = ? AND (linkedin_url IS NULL OR linkedin_url = '')",
      [url, personId],
    );
    const changed = db.getRowsModified ? db.getRowsModified() : (res && res.changes) || 0;
    if (changed) schedulePersist();
    return changed > 0;
  } catch {
    return false;
  }
}

/**
 * The user's OWN profile, as configured in dunbar-app's Settings ▸ Profile and stored in the shared
 * `settings` key/value table (which syncs from the phone). dunbar-app keeps the self card SYNTHETIC —
 * there is NO `people` row for it — so the Assistant owner card can't resolve the user by matching a
 * contact; it reads the profile from here instead. Returns `{ displayName, phone, email, photoUri }`
 * where `photoUri` is a CSP-safe `data:` URI (or null): `user_profile_image` is often a device-relative
 * path whose file isn't on this Mac, so a non-`data:` value is dropped in favour of the initials chip.
 * Read-only; never throws — a missing key / DB-not-up degrades each field to '' (photoUri to null).
 * @returns {{ displayName:string, phone:string, email:string, photoUri:string|null }}
 */
function getUserProfile() {
  return {
    displayName: getSetting('user_display_name') || '',
    phone: getSetting('user_phone') || '',
    email: getSetting('user_email') || '',
    photoUri: asDataUri(getSetting('user_profile_image')) || null,
  };
}

/**
 * The AUTHORITATIVE id of the user's own `people` row — the contact they explicitly designated as
 * themselves in dunbar-app's Settings ▸ Profile (or via the "You" column's "Set up your card"
 * affordance), stored in the synced `settings` table under `user_self_person_id` (see the app's
 * hooks/use-self-person.ts). It is a user DECISION, not a guess: nothing infers it from a name, so
 * the mail-derived junk rows that happen to carry the owner's name ("Ryan Holmes via TestFlight",
 * "Atlassian via Ryan H…") can never be mistaken for it.
 *
 * Returns '' unless the setting names a VISIBLE `people` row that still exists — a fresh install
 * that never designated one, a cleared designation, and a designation whose row was since deleted
 * all degrade to "no self row", which callers must handle explicitly rather than writing to an id
 * with nothing behind it. Read-only; never throws.
 * @returns {string} the self person id, or '' when none is designated / it no longer resolves
 */
function getSelfPersonId() {
  if (!db) return '';
  const designated = String(getSetting('user_self_person_id') || '').trim();
  if (!designated) return '';
  try {
    const rows = rowsAsObjects('SELECT id FROM people WHERE id = ? AND hidden = 0 LIMIT 1', [designated]);
    return rows.length > 0 ? designated : '';
  } catch {
    return '';
  }
}

/** Row counts for the tables a full-DB sync mirrors — surfaced as sync status in the overlay. */
function summarize() {
  const count = (table) => {
    try {
      const res = db.exec(`SELECT COUNT(*) AS n FROM ${table}`);
      return res.length > 0 ? Number(res[0].values[0][0]) : 0;
    } catch {
      return 0;
    }
  };
  return {
    people: count('people'),
    circles: count('circles'),
    touchpoints: count('touchpoints'),
    settings: count('settings'),
  };
}

/** 32-bit FNV-1a hash of a string → unsigned int. Cheap and well-distributed enough for detecting a
 *  changed set of (person, circle) pairs; not used for anything security-sensitive. */
function fnv1a(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    // h *= 16777619, done with shifts so it stays in 32-bit integer math.
    h = (h + ((h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24))) >>> 0;
  }
  return h >>> 0;
}

/**
 * A cheap, ORDER-INDEPENDENT 32-bit checksum over every `(person id, circle)` pair. Two database
 * states with the same people in the same circles yield the same number; ANY reassignment — a person
 * moving Close → Inner, or even a pure swap of two people's circles — yields a different one. It's the
 * signal the desktop sync uses to tell "someone moved circles" apart from "nothing changed" when no
 * row COUNTS moved (a circle reassignment adds/removes no people, circles, or touchpoints).
 *
 * Cost: one linear scan of the people table reading two columns, integer-only FNV-1a + XOR per row —
 * no sort, no large concatenated string — so it stays fast on a 4,000+ row table and is safe to run on
 * every sync. XOR is order-independent (and `id` is the PRIMARY KEY, so pairs are unique and can't
 * cancel). Returns 0 on any read failure so a hiccup degrades to "no change detected", never throws.
 *
 * @returns {number} unsigned 32-bit checksum
 */
function circleAssignmentSignature() {
  if (!db) return 0;
  try {
    const stmt = db.prepare('SELECT id, circle FROM people');
    let checksum = 0;
    try {
      while (stmt.step()) {
        const [id, circle] = stmt.get();
        checksum = (checksum ^ fnv1a(`${id}\u0000${circle}`)) >>> 0;
      }
    } finally {
      stmt.free();
    }
    return checksum >>> 0;
  } catch {
    return 0;
  }
}

// ── SYNC DEVICES (non-destructive union) ─────────────────────────────────────
// The desktop NEVER re-implements the merge: the app-view (dunbar-app running in the <webview>) owns
// `db-merge.ts`/`sync-devices.ts` and applies the union through the sql.js IPC bridge. Node's only
// role for the union is TRANSPORT — pull the peer's JSON, and (when THIS Mac is the server) SERVE our
// own DB as the SAME JSON envelope `sync-devices.ts` emits so a peer parses it with identical code.

/**
 * Wire version of the sync-snapshot payload — kept in lockstep with dunbar-app's SYNC_SNAPSHOT_VERSION.
 * v2 → v3 adds the additive `personTags` table. v3 → v4 adds the additive `people.linkedin_url` column
 * (carried automatically by readTableCamel's SELECT *) AND the additive shared-circle REGISTRY tables
 * (`sharedCircles` + `sharedCircleMembers`) that let the user's OWN paired devices AUTO-JOIN a shared
 * circle over this same trusted device-sync channel. The envelope is forward/back-compatible
 * field-by-field — the app's parseSnapshotPayload tolerates a missing column/table — so an older peer
 * simply sends/receives no `linkedinUrl`/registry, and the union preserves whatever the other side has.
 */
const SYNC_SNAPSHOT_VERSION = 4;

/** snake_case SQLite column → camelCase Drizzle field (e.g. `channel_label` → `channelLabel`). */
function snakeToCamel(key) {
  return key.replace(/_([a-z])/g, (_m, c) => c.toUpperCase());
}

/** Read a whole table as camelCase-keyed row objects, matching the app's Drizzle row shapes exactly. */
function readTableCamel(table) {
  const rows = rowsAsObjects(`SELECT * FROM ${table}`, []);
  return rows.map((row) => {
    const out = {};
    for (const col of Object.keys(row)) out[snakeToCamel(col)] = row[col];
    return out;
  });
}

// ── SNAPSHOT DIGEST (so an UNCHANGED sync costs ~nothing) ────────────────────────────────────────
//
// The phone calls home on every foreground and, when nothing moved on either side, its whole pass is
// provably redundant — it already short-circuits on a digest of the body it last merged. But it had to
// DOWNLOAD the entire ~17MB body over the LAN before it could compute that digest. `GET
// /sync-digest.json` (see dbServe.js) lets it learn our digest first and skip the transfer, so an
// unchanged sync moves ~90 bytes instead of ~17.7MB.
//
// That win only exists if answering the probe DOESN'T serialize the snapshot — otherwise the cost has
// moved rather than gone (serializing this database measures ~157ms and 17.7MB of string). So we cache
// the digest of the body we last actually SERVED, and hand it back only while a conservative validity
// stamp proves the database hasn't moved since. When we can't prove it we answer `digest: null` ("don't
// know") and the phone does exactly what it does today: a full transfer, which repopulates the cache.
// A probe NEVER triggers a serialize.
//
// ── Why the stamp cannot produce a FALSE "unchanged" ──
// The served body is a pure function of (1) WHICH handle `db` points at and (2) the rows + column shapes
// of the ten tables readSnapshotJson reads. The stamp captures every way either can change:
//
//   • `dbGeneration` — bumped at the ONLY two sites that assign `db` (initAppDb, hydrateFromBytes). A new
//     handle restarts total_changes() at 0 and adopts the loaded image's schema_version, so without this
//     a whole-database swap (a full-DB hydrate from the phone) could land on a numerically-equal stamp.
//   • `total_changes()` — SQLite's own count of rows inserted/updated/deleted by EVERY statement on this
//     connection since it opened. Authoritative, and crucially it covers writes made through THIS handle,
//     which is the whole ballgame: the desktop owns the only handle, so its own writes are the ones that
//     must be caught. (`PRAGMA data_version` was evaluated and REJECTED — it moves only for OTHER
//     connections' commits, so it stays put for every write we make. Verified empirically against a real
//     17MB image: three same-connection writes left data_version at 1 while total_changes went 0→1→2→3.)
//     It over-counts if anything — a rolled-back transaction still advances it — and over-invalidation
//     costs only an unnecessary full pass.
//   • `PRAGMA schema_version` — SQLite's schema cookie, bumped by any DDL. This catches an `ALTER TABLE …
//     ADD COLUMN` (the app view runs createSchema/migrations through the IPC bridge on every boot) which
//     changes the emitted column set for every row WITHOUT touching a single row, so total_changes alone
//     would miss it. Observed 77→78 on an ALTER with total_changes unmoved.
//
// The database is sql.js IN-MEMORY and private to this process: there is no second connection and no
// external writer, so every mutation must either pass through this handle (bumping total_changes or
// schema_version) or replace it (bumping dbGeneration). That makes the three-part stamp complete rather
// than merely plausible.
//
// Per-table `max(updated_at)` + row counts was considered and REJECTED: tombstones, settings rows and the
// shared-circle registry tables don't share one stamping discipline, so a change to any of them could
// slip through — and a missed change means a silently dropped sync, the exact failure class this guards.
//
// Anything ambiguous degrades to a full transfer: no open handle, a throwing pragma, or a non-numeric
// read all yield a null stamp, and a null stamp never equals a cached one.

/**
 * Cheap, CONSERVATIVE fingerprint of "which database state would readSnapshotJson serialize right now".
 * Returns null when it can't be established, which by construction never matches a cached stamp. Costs
 * ~0.15ms (two scalar queries, no table scan) against ~157ms to serialize.
 */
function snapshotStateStamp() {
  if (!db) return null;
  try {
    const scalar = (sql) => {
      const res = db.exec(sql);
      const value = res && res[0] && res[0].values && res[0].values[0] ? res[0].values[0][0] : null;
      return typeof value === 'number' && Number.isFinite(value) ? value : null;
    };
    const changes = scalar('SELECT total_changes()');
    const schema = scalar('PRAGMA schema_version');
    if (changes == null || schema == null) return null;
    return `${dbGeneration}:${changes}:${schema}`;
  } catch {
    // A pragma/query hiccup means we can't prove anything — force the full transfer.
    return null;
  }
}

/** `{ stamp, digest }` of the last body we serialized, or null when nothing trustworthy is cached. */
let snapshotDigestCache = null;

/**
 * The digest of the body `readSnapshotJson()` would return RIGHT NOW, or null when we'd have to serialize
 * to know. Null is the honest, safe answer — the phone falls back to the full transfer it does today.
 * Never serializes.
 */
function snapshotDigestIfUnchanged() {
  if (!snapshotDigestCache) return null;
  const stamp = snapshotStateStamp();
  if (stamp == null || stamp !== snapshotDigestCache.stamp) return null;
  return snapshotDigestCache.digest;
}

/**
 * Body served at `GET /sync-digest.json` — a tiny envelope carrying the digest of the snapshot we would
 * serve, or `null` when we'd have to serialize to know. `dv` is the DIGEST ALGORITHM version the phone
 * must match before trusting the value; `v` is the snapshot envelope version, informational only (a
 * digest is over the exact bytes we'd serve, so it stays comparable across envelope versions — a peer
 * that upgraded simply produces a different digest and the phone does a full pass).
 */
function readSnapshotDigestJson() {
  return JSON.stringify({
    dv: SNAPSHOT_DIGEST_VERSION,
    v: SYNC_SNAPSHOT_VERSION,
    digest: snapshotDigestIfUnchanged(),
  });
}

/** Drop the cached digest so the next probe answers "don't know". Exposed for tests. */
function resetSnapshotDigestCache() {
  snapshotDigestCache = null;
}

/**
 * Fill the digest cache from the CURRENT database, so the first probe of a process can answer with a
 * real digest instead of `null`.
 *
 * The cache lives in module state and starts empty, and until now the ONLY things that filled it were a
 * snapshot serve and the post-hydrate refill — both of which happen INSIDE a sync pass. So the first
 * probe after every desktop restart answered "don't know" and the phone did the full ~23.9MB pull to
 * learn a body it already had. Measured on 2026-08-20: launch 07:26:30, and the 07:30 pass went
 * `digest: null` → 23.9MB snapshot served, for nothing.
 *
 * Called at STARTUP, before the sync server begins listening (see `ensureReusableSyncServer` in
 * main.js) — deliberately not lazily on the first probe, which would merely move the ~250ms serialize
 * onto the latency-sensitive path the cache exists to keep free.
 *
 * Correctness is inherited, not newly argued: this fills the cache through the SAME `readSnapshotJson`
 * that a serve does, so the entry is a genuine digest of a genuine serialization, stamped with the
 * state that produced it. Everything the stamp already guarantees (see `snapshotStateStamp`) applies
 * unchanged — any later write moves the stamp and the probe goes back to answering null. Warming
 * earlier cannot make a digest less true, only available sooner.
 *
 * Never throws: a warm failure must not block startup or the server bind. The cache simply stays empty
 * and the first pass does the full transfer it does today.
 *
 * @returns {{ ok: boolean, ms: number }} whether the cache ended up populated, and what it cost.
 */
function warmSnapshotDigestCache() {
  const startedAt = Date.now();
  if (!db) return { ok: false, ms: 0 };
  try {
    // `quiet` for the same reason the post-hydrate refill uses it: this serializes only to price the
    // cache and has served nothing, so it must not log a "serve snapshot" line that invents a transfer.
    readSnapshotJson({ quiet: true });
  } catch {
    snapshotDigestCache = null;
  }
  return { ok: snapshotDigestCache !== null, ms: Date.now() - startedAt };
}

/**
 * Serialize the whole desktop DB to the `GET /sync-snapshot.json` body — the SAME versioned envelope
 * dunbar-app's `readLocalSnapshotJson()` produces (camelCase rows), so a phone (or the desktop app-view
 * itself) pulling this Mac parses + unions it with identical code. This is a pure READ; the actual
 * union + apply always happens in the app-view against the live DB.
 *
 * Also (re)populates the digest cache the `/sync-digest.json` probe reads, so the NEXT unchanged
 * call-home can skip this transfer entirely. This is the ONLY place the cache is filled — see the block
 * comment above for why a probe must never trigger a serialize.
 */
function readSnapshotJson(opts = {}) {
  if (!db) throw new Error('appdb not initialized — call initAppDb() before readSnapshotJson()');
  const payload = {
    v: SYNC_SNAPSHOT_VERSION,
    people: readTableCamel('people'),
    suppressed: readTableCamel('suppressed_identities'),
    touchpoints: readTableCamel('touchpoints'),
    circles: readTableCamel('circles'),
    // Per-device bookkeeping keys are DROPPED here — the one place this Mac's settings leave it as JSON,
    // and therefore the one place the exclusion has to happen. It filters the body AND, because the digest
    // below is a hash of exactly this body, the digest with it. Without this a phone cursor that advances
    // every foreground (`info_requests_last_pull`) rode the snapshot, was adopted wholesale by
    // `hydrateFromBytes`, and moved the digest away from the value the phone had just memoized on every
    // pass — so the probe could never hit however correct the phone's gate was. Nothing usable is lost: the
    // app's `mergeSettings` resolves all of these LOCAL-WINS, so a peer holding its own value already
    // discarded ours (and a peer MISSING the key used to adopt ours, which was its own small bug). The phone
    // applies the IDENTICAL filter in `readLocalSnapshotJson`; the two lists must stay in lockstep or the
    // omitted rows become a permanent one-sided delta (see `deviceLocalSettings.js`).
    settings: withoutDeviceLocalSettings(readTableCamel('settings')),
    // Additive: the app's parseSnapshotPayload unions these by (person, kind, key); a peer that
    // predates the table simply omits the field and the union preserves the other side's points.
    contactPoints: readTableCamel('contact_points'),
    // Additive (v2): family/relationship rows. The app's mergeRelationships unions these by
    // (survivor person, normalizedName, relationship); a v1 peer omits the field and the union
    // preserves the other side's relationships.
    relationships: readTableCamel('relationships'),
    // Additive (v3): free-form person tags (job title/company from the LinkedIn import, and the
    // `source:'location'` "lives in <place>" tags the LinkedIn geo-search writes directly here). The
    // app's mergePersonTags unions these by the deterministic id (pt_<personId>_<normalizedKey>); a
    // v2 peer omits the field and the union preserves the other side's tags.
    personTags: readTableCamel('person_tags'),
    // Same-user AUTO-JOIN: the shared-circle REGISTRY + roster. Previously these RELAY-only tables were
    // DELIBERATELY excluded here (the circle content KEY must never ride an UNTRUSTED path) — but the
    // device-sync snapshot is the SAME token-authenticated LAN channel that already mirrors the whole
    // DB between the user's OWN paired devices, so handing the registry (key included) + members over it
    // is what lets the phone AUTO-JOIN a circle created on this Mac (and vice-versa). The app's
    // mergeSharedCircles/mergeSharedCircleMembers union these tombstone-aware + local-wins; a peer that
    // predates the field simply omits it and the union keeps the other side's rows. The pooled
    // `shared_circle_contributions` are STILL excluded — they ride the full-DB path + relay op-log re-pull.
    sharedCircles: readTableCamel('shared_circles'),
    sharedCircleMembers: readTableCamel('shared_circle_members'),
  };
  // DUNBAR_DEBUG-gated: make the served auto-join payload conclusive from the desktop log — how many
  // registry + roster rows this snapshot embeds, the registry (id + name), and any id-keyed delete
  // tombs the desktop carries (a circle here but ALSO tombed would be filtered out by the phone's
  // merge, so this line disambiguates "not served" from "served but blocked"). Logging only.
  // `quiet` is for the refill after a hydrate, which serializes only to reprice the digest cache and has
  // not served anything — logging "serve snapshot" there would invent a transfer in the one log we read.
  if (!opts.quiet && isDebugEnabled()) {
    const deletedTombs = payload.settings
      .filter((s) => typeof s.key === 'string' && s.key.startsWith('shared_circle_deleted:'))
      .map((s) => s.key.slice('shared_circle_deleted:'.length));
    console.log(
      `[shared-sync] serve snapshot: ${payload.sharedCircles.length} sharedCircles, ${payload.sharedCircleMembers.length} members; registry ${formatRegistry(payload.sharedCircles)}; delete-tombs ${deletedTombs.length === 0 ? '(none)' : `{${deletedTombs.join(', ')}}`}`,
    );
  }
  const json = JSON.stringify(payload);
  // Remember this body's digest against the state that produced it. Everything above is a pure
  // synchronous READ in a single-threaded process, so no write can have interleaved: reading the stamp
  // after those reads yields the same value it would have before them, and it correctly describes the
  // rows we just serialized. A null stamp (unprovable state) DROPS the cache rather than storing a claim
  // we can't stand behind.
  const stamp = snapshotStateStamp();
  snapshotDigestCache = stamp == null ? null : { stamp, digest: snapshotDigest(json) };
  return json;
}

/**
 * Serialize the live database to raw bytes — the OUTBOUND half of full-DB sync ("Mirror to my phone").
 * `db.export()` produces a consistent, self-contained SQLite image (a Uint8Array); we wrap it in a
 * Buffer so it streams straight down an HTTP response. No disk round-trip needed.
 */
function exportBytes() {
  if (!db) throw new Error('appdb not initialized — call initAppDb() before exportBytes()');
  return Buffer.from(db.export());
}

// ── RELAY-ONLY REGISTRY + CONTRIBUTION PRESERVATION (across a full-DB hydrate) ─────────────────────
// `shared_circles` + `shared_circle_members` are this device's LOCAL relay state: the circle content
// KEY (`circle_key`, stored nowhere else) plus the membership the shared-circles sync (getSharedCircle
// → publish/pull) needs. They are DELIBERATELY excluded from the device-sync snapshot (readSnapshotJson
// / the app's readLocalSnapshot), so hydrateFromBytes — which REPLACES the whole DB with the peer's
// bytes — recreates them EMPTY (the peer's bytes carry only the peer's own rows, if any). Meanwhile the
// `shared_circle_for:<localCircleKey>` mapping that makes the board treat a column as "shared" lives in
// `settings`, which DOES ride the snapshot — so without this the mapping OUTLIVES the registry: the
// board still thinks the circle is shared, but the registry (and its `circle_key`) is gone, so every
// contribution strands (publishContributionChange → getSharedCircle → null). We therefore snapshot the
// registry BEFORE the byte-swap and re-assert it AFTER, so a full-DB hydrate treats these relay-only
// tables exactly as the JSON snapshot does: device-local and untouched by sync.
const RELAY_REGISTRY_TABLES = ['shared_circles', 'shared_circle_members'];

// The pooled-contribution rows (`shared_circle_contributions`) are ALSO device-local for full-DB sync
// purposes — they ride NO device-sync JSON snapshot (readSnapshotJson excludes them), so hydrateFromBytes,
// which REPLACES the whole DB with the peer's bytes, would otherwise clobber this table with the peer's
// copy — dropping every contribution the peer's bytes lack (the "older/both contributions disappear after
// a sync" data-loss). Unlike the registry (local-wins, since it's the same participant's relay state on
// both devices), a contribution is real, per-device DATA that changes over time, so it must be UNIONED
// with ROW-LEVEL last-writer-wins by `updated_at` — keyed per row id
// (`<circle>:<participant>:<localContribId>`, i.e. per (circle, person)) — so BOTH devices' contributions
// survive and a row is only dropped when the OTHER side genuinely holds a NEWER tombstone/edit for it.
const SHARED_CONTRIB_TABLE = 'shared_circle_contributions';

// The self-update poll's bookkeeping tables (source_cursors, contact_fingerprints, linkedin_import_markers
// — see SELF_UPDATE_DDL) are, like the relay registry, DELIBERATELY excluded from the device-sync snapshot
// (readSnapshotJson): they are purely LOCAL state describing THIS machine's sources (Messages/Calendar/
// WhatsApp cursors, the macOS AddressBook fingerprints, the LinkedIn import markers), not synced data. But
// because hydrateFromBytes REPLACES the whole DB with the peer's bytes — which never carry these tables —
// the fresh DB recreates them EMPTY, wiping the desktop's poll state on EVERY sync. That reset is harmful:
//   • source_cursors wiped ⇒ the next poll re-seeds each cursor to the CURRENT high-water, so interactions
//     that arrived between the last cursor and the seed are silently SKIPPED (lost touchpoints); and the
//     `contacts` seed flag lives here, so the contacts pass drops back to first-run every sync.
//   • contact_fingerprints wiped ⇒ the poll can no longer tell "already processed" from "new/edited", so a
//     contact the phone-side merge re-keyed to its own id scheme is re-processed and can be re-minted as a
//     duplicate person — churn the peer's merge then collapses again, so the two devices never converge.
// These describe machine-local sources that a byte-swap does NOT change, so preserving them across a hydrate
// is strictly correct (and idempotent on a self round-trip). Restored LOCAL-WINS, exactly like the registry.
// `assistant_auto_outbox` rides this list for a sharper reason than the cursors do: it is the
// exactly-once ledger for messages ALREADY SENT to real people. A hydrate that recreated it empty
// would not merely lose bookkeeping, it would re-authorize a second automatic request and a duplicate
// "thank you, I've updated your information" to every friend the desktop had already contacted — on
// EVERY phone sync. Local-wins is exactly right here: what this device has sent is a fact about this
// device that the peer's bytes know nothing about and cannot invalidate.
// `assistant_auto_applied` is here for the same class of reason: it holds the pre-write values behind
// every Undo, and doubles as the "already auto-applied / deliberately undone" guard. Wiped, the user
// loses every undo AND the next sweep re-applies values they had just taken back.
const SELF_UPDATE_LOCAL_TABLES = [
  'source_cursors',
  'contact_fingerprints',
  'linkedin_import_markers',
  'assistant_auto_outbox',
  'assistant_auto_applied',
];

/** Tables restored LOCAL-WINS after a hydrate: the relay registry and the desktop-local poll bookkeeping. */
const LOCAL_WINS_PRESERVED_TABLES = [...RELAY_REGISTRY_TABLES, ...SELF_UPDATE_LOCAL_TABLES];

/** Relay/contribution/local tables snapshotted before a hydrate so the byte-swap can't silently wipe them. */
const PRESERVED_TABLES = [...LOCAL_WINS_PRESERVED_TABLES, SHARED_CONTRIB_TABLE];

/**
 * Read THIS machine's per-device `settings` rows before a hydrate drops the handle — the ROW-level analogue
 * of PRESERVED_TABLES, needed because `settings` is a genuinely SHARED table with a few per-device rows in
 * it (see `deviceLocalSettings.js`), so preserving the whole table would strand every real setting change
 * the phone made.
 *
 * `readSnapshotJson` already keeps these keys out of the JSON body, but `hydrateFromBytes` adopts the
 * phone's RAW BYTES, which carry the phone's whole `settings` table — so without this the byte path still
 * overwrites this Mac's cursors with the phone's. That is wrong on its own terms (this Mac's calendar
 * diagnostic would report the phone's calendars, its `source_cursors` would be preserved while the
 * `app_run_count` beside them jumped to the phone's launch count) and it re-opens the drift the body filter
 * closes, because the next poll resumes from a cursor describing sources this machine does not have.
 *
 * @returns {{ key: string, value: unknown }[]}
 */
function snapshotDeviceLocalSettings() {
  try {
    return rowsAsObjects('SELECT key, value FROM settings', []).filter((row) =>
      isDeviceLocalSettingKey(row.key),
    );
  } catch {
    // A fresh/unseeded handle may not have the table yet — nothing to preserve.
    return [];
  }
}

/**
 * Re-assert THIS machine's per-device settings over a freshly-hydrated DB, and DROP the peer's.
 *
 * Not a local-wins union like {@link restoreRelayRegistry}: a peer's per-device row is not "the same state
 * seen from another device" (which is what makes local-wins right for the relay registry) but a reading of a
 * source this machine does not have, so keeping one where we hold no value of our own would be adopting a
 * meaningless number. So the DELETE runs across the whole per-device key space first — including the prefix
 * family, which is why it can't be expressed as a WHERE key IN (…) over the incoming rows — and only this
 * machine's own values are written back. The result is that a hydrate leaves these rows EXACTLY as they were,
 * which is the invariant the body filter assumes.
 *
 * Best-effort per row: one malformed row must never abort adopting an otherwise-good synced DB.
 *
 * @param {{ key: string, value: unknown }[]} rows as returned by {@link snapshotDeviceLocalSettings}
 */
function restoreDeviceLocalSettings(rows) {
  if (!db) return;
  try {
    const incoming = rowsAsObjects('SELECT key FROM settings', []);
    for (const row of incoming) {
      if (!isDeviceLocalSettingKey(row.key)) continue;
      db.run('DELETE FROM settings WHERE key = ?', [row.key]);
    }
  } catch {
    // Nothing to prune (missing table / unreadable) — the restore below still re-asserts our own rows.
  }
  for (const row of rows || []) {
    try {
      db.run(
        'INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)',
        normalizeParams([row.key, row.value]),
      );
    } catch {
      // Best-effort per row.
    }
  }
}

/** Read this device's relay registry + contribution rows + local poll bookkeeping before a hydrate drops the handle. [] per table on error. */
function snapshotRelayRegistry() {
  const snapshot = {};
  for (const table of PRESERVED_TABLES) {
    try {
      snapshot[table] = rowsAsObjects(`SELECT * FROM ${table}`, []);
    } catch {
      // A fresh/unseeded handle may not have the table yet — treat as an empty registry.
      snapshot[table] = [];
    }
  }
  return snapshot;
}

/**
 * Re-assert a snapshotted registry over the freshly-hydrated DB (LOCAL-WINS UNION): every row the
 * peer's bytes dropped is restored, any row the peer additionally carried is kept, and a row present on
 * both is overwritten with THIS device's copy (INSERT OR REPLACE). This also covers the desktop-local
 * self-update poll tables (SELF_UPDATE_LOCAL_TABLES) the peer's bytes never carry, so a full-DB hydrate
 * no longer wipes the poll's cursors/fingerprints/markers. Idempotent on a self round-trip
 * (the incoming bytes already hold every local row, so the replace is a no-op). Because phone + desktop
 * SHARE one participant identity (persisted in `settings`), a peer-only registry row is coherent to
 * keep — it's the same relay participant's circle — so nothing is ever dropped. ALSO unions this
 * device's pooled `shared_circle_contributions` back over the peer's bytes, but with ROW-LEVEL
 * last-writer-wins (a strictly-newer `updated_at` wins) rather than local-wins, so both devices'
 * contributions survive and a newer remote edit/tombstone is never clobbered by an older local row.
 */
function restoreRelayRegistry(snapshot) {
  if (!db || !snapshot) return;
  for (const table of LOCAL_WINS_PRESERVED_TABLES) {
    const rows = snapshot[table] || [];
    for (const row of rows) {
      const cols = Object.keys(row);
      if (cols.length === 0) continue;
      const placeholders = cols.map(() => '?').join(', ');
      const values = cols.map((c) => row[c]);
      try {
        db.run(
          `INSERT OR REPLACE INTO ${table} (${cols.join(', ')}) VALUES (${placeholders})`,
          normalizeParams(values),
        );
      } catch {
        // Best-effort per row — one malformed row must not abort adopting the synced DB.
      }
    }
  }
  // UNION this device's pooled contributions back over the peer's bytes with ROW-LEVEL last-writer-wins
  // (see SHARED_CONTRIB_TABLE): INSERT the row when the peer's bytes lack it, and on an id collision
  // OVERWRITE only when THIS device's row is strictly newer (`excluded.updated_at > existing.updated_at`).
  // So both devices' contributions survive, a newer remote edit/tombstone is never clobbered by an older
  // local row, and a self round-trip is idempotent (equal stamps → no-op).
  for (const row of snapshot[SHARED_CONTRIB_TABLE] || []) {
    const cols = Object.keys(row);
    if (cols.length === 0 || !cols.includes('updated_at')) continue;
    // Canonicalize the id to the circle-scoped Case-B form (`<circle>:<pid>:<local>`) BEFORE
    // re-inserting, mirroring SCOPE_SHARED_CONTRIBUTION_IDS_SQL. A snapshot taken from a pre-migration
    // row would otherwise resurrect the legacy `<pid>:<local>` id that createSchema just rewrote on the
    // incoming bytes — leaving a duplicate.
    const circleId = typeof row.shared_circle_id === 'string' ? row.shared_circle_id : '';
    const rawId = String(row.id);
    const scopedId = circleId && !rawId.startsWith(`${circleId}:`) ? `${circleId}:${rawId}` : rawId;
    const placeholders = cols.map(() => '?').join(', ');
    const updates = cols.filter((c) => c !== 'id').map((c) => `${c} = excluded.${c}`).join(', ');
    try {
      db.run(
        `INSERT INTO ${SHARED_CONTRIB_TABLE} (${cols.join(', ')}) VALUES (${placeholders}) ` +
          `ON CONFLICT(id) DO UPDATE SET ${updates} ` +
          `WHERE excluded.updated_at > ${SHARED_CONTRIB_TABLE}.updated_at`,
        normalizeParams(cols.map((c) => (c === 'id' ? scopedId : row[c]))),
      );
    } catch {
      // Best-effort per row — one malformed row must not abort adopting the synced DB.
    }
  }
}

/**
 * Prune stale `shared_circle_for:<localCircleKey>` mappings whose target shared circle has NO local
 * `shared_circles` registry row. Such a mapping can never reach the relay (getSharedCircle → null), so
 * the board would keep treating a column as "shared" that can't sync — the exact ALREADY-diverged state
 * a pre-fix wipe leaves behind (and what a mapping that rode the snapshot onto a device with no matching
 * registry would create). Runs AFTER restoreRelayRegistry, so a mapping backed by a just-restored
 * registry row is kept; only genuinely-orphaned mappings are dropped. Idempotent + best-effort.
 */
function pruneOrphanedSharedCircleMappings() {
  if (!db) return;
  try {
    // SHARED→PERSONAL CONVERSION: the local circle keys whose shared mapping is orphaned are about to
    // revert to plain personal circles. Bump each such circle's `updated_at` to NOW — BEFORE deleting
    // the mappings, while the `shared_circle_for:*` settings rows still exist to name the keys — so the
    // freshly-personal circle's live edit time beats a STALE peer tombstone on the next device-sync.
    // Without this the circle keeps its old (pre-share) `updated_at`, older than a locked personal-circle
    // move made on another device, and the tombstone can win in resolveCircleRegistry (dunbar-app) —
    // stranding the moved contact on Network. Idempotent: after the DELETE below a re-run matches no
    // orphaned mappings, so the UPDATE touches nothing.
    const now = Date.now();
    db.run(
      'UPDATE circles SET updated_at = ? WHERE key IN (' +
        "SELECT substr(key, length('shared_circle_for:') + 1) FROM settings " +
        "WHERE key LIKE 'shared_circle_for:%' AND value NOT IN (SELECT id FROM shared_circles))",
      normalizeParams([now]),
    );
    // Write an un-share TOMBSTONE (stamped now) for each orphaned mapping's circle key BEFORE deleting
    // it. Previously this was a silent hard-delete, so the un-share never propagated: a peer that still
    // held the mapping simply re-added it every sync and the phone's "shared" badge never healed. A dated
    // tombstone rides the snapshot and lets the settings merge (mergeSettings in db-merge.ts) resolve
    // shared↔personal by last-write-wins. Grow-only + idempotent (after the DELETE below, a re-run finds
    // no orphaned mapping so this SELECT is empty).
    db.run(
      'INSERT INTO settings (key, value) ' +
        "SELECT 'shared_circle_for_tomb:' || substr(key, length('shared_circle_for:') + 1), ? " +
        "FROM settings WHERE key LIKE 'shared_circle_for:%' AND value NOT IN (SELECT id FROM shared_circles) " +
        'ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      normalizeParams([String(now)]),
    );
    // Drop the companion share-at stamp for those same (now un-shared) circle keys.
    db.run(
      "DELETE FROM settings WHERE key LIKE 'shared_circle_for_at:%' AND " +
        "substr(key, length('shared_circle_for_at:') + 1) IN (" +
        "SELECT substr(key, length('shared_circle_for:') + 1) FROM settings " +
        "WHERE key LIKE 'shared_circle_for:%' AND value NOT IN (SELECT id FROM shared_circles))",
    );
    db.run(
      "DELETE FROM settings WHERE key LIKE 'shared_circle_for:%' " +
        'AND value NOT IN (SELECT id FROM shared_circles)',
    );
  } catch {
    // Best-effort — a prune hiccup must not block adopting the synced DB.
  }
}

/**
 * Repoint people stranded in a TOMBSTONED circle onto the terminal (Network) group — the desktop
 * mirror of `healOrphanedCircleMembers` / `orphanCirclePersonIds` in dunbar-app, kept in lockstep so
 * both devices reach the SAME answer and a sync can't ping-pong the rows between them.
 *
 * A soft-deleted circle keeps its row for cross-device convergence, but nobody may still live in it:
 * such a person renders on no board and keeps a dead circle looking referenced. `circle_locked` is
 * deliberately NOT an exemption — the lock protects a manual placement from AUTO-SORTING, not against
 * the circle ceasing to exist. The one exemption is a manual move (`circle_updated_at`) stamped AFTER
 * the tombstone: that REVIVES the circle in the app's `resolveCircleRegistry`, so the person is
 * already headed for a live circle and must be left alone.
 *
 * Only `circle` is rewritten; `circle_locked` and `circle_updated_at` are preserved, so a deliberate
 * pin still resists auto-sorting and the merge keeps resolving the row by last-write-wins.
 * Idempotent + best-effort: once repointed nobody matches, and a hiccup must never block open/sync.
 *
 * @returns {number} how many people were repointed
 */
function healOrphanedCircleMembers() {
  if (!db) return 0;
  try {
    const before = db.exec(
      'SELECT COUNT(*) FROM people WHERE circle IN (SELECT key FROM circles WHERE deleted_at IS NOT NULL) ' +
        'AND (circle_updated_at IS NULL OR circle_updated_at <= ' +
        '(SELECT deleted_at FROM circles WHERE key = people.circle))',
    );
    const count = before.length > 0 && before[0].values.length > 0 ? Number(before[0].values[0][0]) || 0 : 0;
    if (count === 0) return 0;
    db.run(
      "UPDATE people SET circle = 'network' " +
        'WHERE circle IN (SELECT key FROM circles WHERE deleted_at IS NOT NULL) ' +
        'AND (circle_updated_at IS NULL OR circle_updated_at <= ' +
        '(SELECT deleted_at FROM circles WHERE key = people.circle))',
    );
    return count;
  } catch {
    // Best-effort — a heal hiccup must not block opening or adopting the DB.
    return 0;
  }
}

// ── SHARED-CIRCLE SYNC DIAGNOSTICS (DUNBAR_DEBUG-gated, logging-only) ──────────────────────────────
// Give the user runtime visibility into what happens to pooled `shared_circle_contributions` during a
// phone→desktop full-DB hydrate: the COUNT the phone's incoming bytes carry (per shared_circle id), the
// desktop's existing rows just before the byte-swap, and the FINAL rows kept after the preserve/UNION
// merge — plus the visible `shared_circles` registry (id + name) at each stage, so an id-divergence
// (contributions under circle id B while the registry the board displays is id A) is legible. Purely
// observational: every read is best-effort and behind the DUNBAR_DEBUG gate, so a normal run stays quiet
// and sync BEHAVIOUR is untouched. See hydrateFromBytes for the call sites.

/**
 * Group contribution rows by `shared_circle_id` → `{ total, deleted, byCircle }` for a debug line.
 * `byCircle` counts rows (incl. tombstones) per circle id; `deleted` is how many carry `deleted = 1`.
 */
function tallyContributions(rows) {
  const list = Array.isArray(rows) ? rows : [];
  const byCircle = {};
  let deleted = 0;
  for (const r of list) {
    const cid = r && r.shared_circle_id != null ? String(r.shared_circle_id) : '(none)';
    byCircle[cid] = (byCircle[cid] || 0) + 1;
    if (r && Number(r.deleted) === 1) deleted += 1;
  }
  return { total: list.length, deleted, byCircle };
}

/** Compact `{A:2, B:1}` string from a byCircle map (keys sorted for stable output). */
function formatByCircle(byCircle) {
  const keys = Object.keys(byCircle).sort();
  return keys.length === 0 ? '{}' : `{${keys.map((k) => `${k}:${byCircle[k]}`).join(', ')}}`;
}

/** Compact registry list `id "name", …` from `shared_circles` rows for a debug line. */
function formatRegistry(rows) {
  const list = Array.isArray(rows) ? rows : [];
  return list.length === 0 ? '(none)' : list.map((r) => `${r.id} "${r.name}"`).join(', ');
}

/** Live-handle contribution rows (id/circle/updated_at/deleted) for tallying + LWW diffing. [] on error. */
function readContributionRows() {
  try {
    return rowsAsObjects(
      `SELECT id, shared_circle_id, updated_at, deleted FROM ${SHARED_CONTRIB_TABLE}`,
      [],
    );
  } catch {
    return [];
  }
}

/** Live-handle `shared_circles` registry rows (id + name) for a debug line. [] on error. */
function readRegistryRows() {
  try {
    return rowsAsObjects('SELECT id, name FROM shared_circles', []);
  } catch {
    return [];
  }
}

/**
 * Read this device's LIVE `shared_circle_contributions` rows (all columns), raw — the DURABLE
 * `/sync-push` return-leg payload. Called by `runDesktopPush` (main.js) AFTER `hydrateFromBytes` has
 * already unioned the pushing phone's rows with this desktop's own (see the `[shared-sync] after
 * merge` diagnostics above), so this is the FULL post-merge pooled set. `lib/dbServe.js` carries the
 * result back in the `/sync-push` ack, and the phone applies it with the same row-level last-writer-
 * wins union `restoreRelayRegistry` uses — closing the gap where only the tables riding the
 * lightweight JSON snapshot (people/circles/touchpoints/settings) converged after a push, while
 * `shared_circle_contributions` — deliberately excluded from that snapshot — never reached the phone.
 * [] on any error (never blocks the ack).
 */
function readSharedCircleContributionsWire() {
  try {
    return rowsAsObjects(`SELECT * FROM ${SHARED_CONTRIB_TABLE}`, []);
  } catch {
    return [];
  }
}

/**
 * Phase 2 — full-DB sync (phone → desktop). Replace the live DB with the bytes the phone served over
 * the LAN, then bring the desktop's schema forward and persist. Steps:
 *   1. Validate the bytes are a real SQLite file (never clobber the canonical DB with an error body).
 *   2. Close the old handle and open a NEW one from the synced bytes (reuses the cached SQL module).
 *   3. Run createSchema() — the SAME idempotent DDL + additive `ensureColumn` migrations initAppDb
 *      runs — so a slightly OLDER phone schema is upgraded to the desktop's expected shape BEFORE any
 *      query (e.g. a phone missing `people.mailing_address` gets the column added here).
 *   4. Flush the synced+migrated snapshot to the canonical file so it survives restart.
 * The renderer then reloads the app <webview>, which refetches everything through the bridge.
 *
 * `opts.onPhase(name, ms)` is OPTIONAL instrumentation (see lib/syncPhaseTimer.js). Every step below is
 * synchronous and multi-hundred-millisecond at this DB size — parsing ~20MB into a fresh sql.js handle,
 * re-exporting it, and writing it back out — and all of it runs inside the window the phone times for
 * its push. Splitting it is the only way to tell an expensive PARSE from an expensive COMMIT. Purely
 * observational: a throwing/absent callback changes nothing about the hydrate.
 *
 * @param {Buffer} bytes  The raw dunbar.db the phone served.
 * @param {{ onPhase?:(name:string, ms:number) => void }} [opts]
 * @returns {{ people:number, circles:number, touchpoints:number, settings:number }} post-sync counts.
 */
function hydrateFromBytes(bytes, opts = {}) {
  const onPhase = opts && typeof opts.onPhase === 'function' ? opts.onPhase : null;
  const clock = () => Number(process.hrtime.bigint()) / 1e6;
  // Time `fn`, report it under `name`, return its value. Instrumentation failures are swallowed; the
  // timed work itself is untouched (and still throws through on failure).
  const phase = (name, fn) => {
    if (!onPhase) return fn();
    const startedAt = clock();
    try {
      return fn();
    } finally {
      try {
        onPhase(name, clock() - startedAt);
      } catch {
        // instrumentation must never break a hydrate
      }
    }
  };
  if (!SQL) throw new Error('appdb not initialized — call initAppDb() before hydrateFromBytes()');
  if (!looksLikeSqlite(bytes)) {
    throw new Error('Paired data is not a valid SQLite database (bad or truncated download).');
  }
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  // Capture this device's relay-only registry (circle key + membership) BEFORE we drop the handle — the
  // peer's bytes exclude these tables, so the new DB would otherwise recreate them EMPTY and strand the
  // synced `shared_circle_for:*` mapping. See RELAY_REGISTRY_TABLES above.
  const registrySnapshot = phase('preserveRead', () => snapshotRelayRegistry());
  // Capture THIS machine's per-device `settings` rows for the same reason, one level finer: `settings` is a
  // shared table (so it can't join PRESERVED_TABLES wholesale) with a handful of rows that describe only
  // this machine's own sources. Read BEFORE the swap — see snapshotDeviceLocalSettings.
  const deviceLocalSettings = phase('preserveRead', () => snapshotDeviceLocalSettings());
  // DUNBAR_DEBUG-gated shared-circle diagnostics (logging only — see the block above). Read once here so
  // a normal run pays nothing; when on, it prints the incoming/existing/final contribution breakdowns.
  const debug = isDebugEnabled();
  phase('close', () => {
    try {
      if (db) db.close();
    } catch {
      // A close failure on the old handle must not block adopting the new one.
    }
  });
  // PARSE: sql.js copies the whole image into WASM memory and reads its page structure. Scales with
  // the DB size and is the first candidate for "why does a 20MB push cost seconds".
  db = phase('open', () => new SQL.Database(new Uint8Array(bytes)));
  dbGeneration += 1;
  db.run('PRAGMA foreign_keys = ON;');
  // Bring an older phone schema forward before anything reads it. Idempotent (IF NOT EXISTS + guarded
  // ADD COLUMN), so a phone already on the current schema is a cheap no-op.
  phase('schema', () => createSchema());
  // INCOMING phone view (post-schema, pre-restore): `db` now holds ONLY the peer's bytes, so this is
  // exactly what the phone pushed. Compare against the desktop snapshot taken before the byte-swap.
  let incomingRows = [];
  if (debug) {
    incomingRows = readContributionRows();
    const incoming = tallyContributions(incomingRows);
    const desktop = tallyContributions(registrySnapshot[SHARED_CONTRIB_TABLE]);
    console.log(
      `[shared-sync] incoming phone db: ${incoming.total} contributions across ids ${formatByCircle(incoming.byCircle)} (deleted ${incoming.deleted}); registry ${formatRegistry(readRegistryRows())}`,
    );
    console.log(
      `[shared-sync] desktop existing: ${desktop.total} contributions across ids ${formatByCircle(desktop.byCircle)} (deleted ${desktop.deleted}); registry ${formatRegistry(registrySnapshot.shared_circles)}`,
    );
  }
  // Re-assert the local relay registry over the synced DB so a genuinely-shared circle keeps its
  // registry + circle_key through the sync (local-wins union; idempotent on a self round-trip), then
  // prune any `shared_circle_for:*` mapping left without a registry row (already-diverged cleanup).
  // Named separately rather than lumped as one "merge": they do very different amounts of work (the
  // registry restore rewrites whole preserved tables, the heal is a targeted repoint), and a roll-up
  // would hide which one is worth attention.
  phase('restoreRegistry', () => restoreRelayRegistry(registrySnapshot));
  // Put this machine's own per-device cursors back and drop the phone's, so the byte path leaves these rows
  // exactly as they were. Runs BEFORE the digest-cache refill below, so the cached digest is computed over
  // the settled DB — though the digest no longer depends on it either way, since the body excludes them.
  phase('restoreDeviceSettings', () => restoreDeviceLocalSettings(deviceLocalSettings));
  phase('pruneMappings', () => pruneOrphanedSharedCircleMappings());
  // The peer's bytes can carry people pinned to a circle this DB now knows is tombstoned — repoint
  // them here, using the same rule the phone applies, so both devices converge on Network.
  phase('healCircles', () => healOrphanedCircleMembers());
  // FINAL merged view: every incoming id survives the UNION (it only overwrites on a strictly-newer
  // local edit), so classify each final row vs the incoming set — desktop-only rows the restore added
  // back (inserted), incoming ids a newer local row replaced (overwritten), and incoming rows kept.
  if (debug) {
    const finalRows = readContributionRows();
    const final = tallyContributions(finalRows);
    const incomingTs = new Map(incomingRows.map((r) => [String(r.id), Number(r.updated_at) || 0]));
    let inserted = 0;
    let overwritten = 0;
    let kept = 0;
    for (const r of finalRows) {
      const id = String(r.id);
      if (!incomingTs.has(id)) inserted += 1;
      else if ((Number(r.updated_at) || 0) > incomingTs.get(id)) overwritten += 1;
      else kept += 1;
    }
    console.log(
      `[shared-sync] after merge: ${final.total} contributions across ids ${formatByCircle(final.byCircle)} (deleted ${final.deleted}); inserted(desktop-only) ${inserted}, overwritten(desktop-newer) ${overwritten}, kept(phone) ${kept}; registry ${formatRegistry(readRegistryRows())}`,
    );
  }
  // COMMIT: serialize the merged image back out of WASM and write it to the canonical file. Split from
  // the write because they have completely different fixes if either dominates.
  const exported = phase('export', () => Buffer.from(db.export()));
  phase('commitWrite', () => fs.writeFileSync(dbFilePath, exported));
  // Refill the digest cache this hydrate just invalidated, or the probe can NEVER answer.
  //
  // The cache is keyed by `snapshotStateStamp()`, whose `dbGeneration` component was bumped above — and
  // every paired pass ends by pushing the phone's DB here, so the cache that `/sync-snapshot.json`
  // populated seconds earlier is destroyed within the same pass, every pass, by design. The device log
  // shows exactly that cycle: snapshot served (cache filled) → `/sync-push` → hydrating (cache dropped)
  // → next probe answers `digest: null` → full 17.7MB transfer again. The phone's gate was ARMED the
  // whole time and had nothing to match against.
  //
  // Serializing here does NOT violate the "a probe must never serialize" rule the cache exists to
  // enforce: this is the push path, which has just parsed, loaded and written a ~17MB image to disk, so
  // one more ~157ms read is noise — and it moves the cost off the latency-sensitive probe entirely.
  // Wrapped because a refill failure must never fail an otherwise-good hydrate; the cache simply stays
  // empty and the next pass does the full transfer it does today.
  phase('digestRefill', () => {
    try {
      readSnapshotJson({ quiet: true });
    } catch {
      snapshotDigestCache = null;
    }
  });
  return phase('summarize', () => summarize());
}

/**
 * Apply a phone-sourced `suppressed_identities` list into the desktop DB (INSERT OR IGNORE), WITHOUT
 * touching anything else — the small "permanently deleted" list, not a whole-DB mirror. Idempotent:
 * re-applying the same list is a no-op. Once applied, the app's own import/merge + display honour it
 * automatically (dunbar-app reads `suppressed_identities` from this same DB). Returns how many rows
 * were newly inserted so the UI can report it.
 *
 * @param {Array<{ key:string, kind:string, createdAt?:number }>} rows
 * @returns {{ applied:number, total:number }}
 */
function applySuppressedIdentities(rows) {
  if (!db) throw new Error('appdb not initialized — call initAppDb() before applySuppressedIdentities()');
  const list = Array.isArray(rows) ? rows : [];
  const before = countSuppressed();
  const stmt = db.prepare(
    'INSERT OR IGNORE INTO suppressed_identities (key, kind, created_at) VALUES (?, ?, ?)',
  );
  try {
    for (const r of list) {
      if (!r || typeof r.key !== 'string' || r.key === '' || typeof r.kind !== 'string' || r.kind === '') {
        continue;
      }
      const createdAt = typeof r.createdAt === 'number' && Number.isFinite(r.createdAt) ? r.createdAt : 0;
      stmt.run([r.key, r.kind, createdAt]);
    }
  } finally {
    stmt.free();
  }
  schedulePersist();
  const total = countSuppressed();
  return { applied: total - before, total };
}

// ── Assistant per-match rejections (desktop-local) ───────────────────────────────────────────────
/**
 * Persist a per-match Assistant rejection so the finding is never surfaced again (across rescans +
 * relaunches). The SIGNATURE is computed here from the component fields via the SAME shared scheme the
 * assistantJob filter uses (lib/assistantRejections), so write-time and filter-time signatures always
 * match. Idempotent by signature (INSERT OR IGNORE), best-effort (never throws — a UI reject action
 * must not crash main). Stores the component fields + the computed signature + createdAt.
 * @param {{ personId?:string|null, handle?:string|null, relationship?:string|null, subjectName?:string|null }} fields
 * @returns {{ ok:boolean, signature?:string }}
 */
function addAssistantRejection(fields) {
  if (!db) return { ok: false };
  try {
    const f = fields || {};
    const signature = rejectionSignature(f);
    if (!signature) return { ok: false };
    const personId = f.personId != null && String(f.personId).trim() ? String(f.personId) : null;
    const handle = f.handle != null && String(f.handle).trim() ? String(f.handle) : null;
    const relationship = f.relationship != null ? String(f.relationship) : '';
    const subjectName = f.subjectName != null ? String(f.subjectName) : '';
    db.run(
      `INSERT OR IGNORE INTO assistant_rejections
         (signature, person_id, handle, relationship, subject_name, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [signature, personId, handle, relationship, subjectName, Date.now()],
    );
    schedulePersist();
    return { ok: true, signature };
  } catch {
    return { ok: false };
  }
}

/**
 * All stored Assistant rejections as row objects ({ signature, person_id, handle, relationship,
 * subject_name, created_at }). The assistantJob loads this once per run and builds a Set of signatures
 * to filter findings against. Read-only; returns [] on any failure (never throws).
 * @returns {Array<{signature:string, person_id:string|null, handle:string|null, relationship:string, subject_name:string, created_at:number}>}
 */
function listAssistantRejections() {
  if (!db) return [];
  try {
    return rowsAsObjects(
      'SELECT signature, person_id, handle, relationship, subject_name, created_at FROM assistant_rejections',
      [],
    );
  } catch {
    return [];
  }
}

/** True when `signature` has been rejected. Read-only; false on any failure (never throws). */
function isRejected(signature) {
  if (!db || !signature) return false;
  try {
    const rows = rowsAsObjects('SELECT 1 AS n FROM assistant_rejections WHERE signature = ? LIMIT 1', [signature]);
    return rows.length > 0;
  } catch {
    return false;
  }
}

/**
 * Every VISIBLE friend in the shape the automatic info-request selector needs:
 * `[{ personId, name, createdAt, phone, email, hasOpenRequest, hasAnswered }]`.
 *
 * `createdAt` is `people.created_at` — when the row ARRIVED on this device — which is what the
 * activation watermark is compared against (see lib/autoInfoRequest.js brake 1). `hasOpenRequest` and
 * `hasAnswered` keep us from asking someone who is already mid-conversation or who has already
 * answered. Read-only; [] on any failure (never throws).
 *
 * @returns {Array<{personId:string, name:string, createdAt:number, phone:string, email:string,
 *                  hasOpenRequest:boolean, hasAnswered:boolean}>}
 */
function listPeopleForAutoRequest() {
  if (!db) return [];
  try {
    const rows = rowsAsObjects(
      `SELECT p.id, p.name, p.circle, p.created_at, p.phone, p.email, p.info_request_answered_at,
              EXISTS (SELECT 1 FROM info_requests r
                       WHERE r.person_id = p.id AND r.status = 'pending') AS has_open
         FROM people p
        WHERE p.hidden = 0`,
      [],
    );
    return rows.map((r) => ({
      personId: String(r.id),
      name: String(r.name == null ? '' : r.name),
      // The friend's circle, so the selector can restrict auto-requests to the New Friends
      // intake circle only (never established `network` contacts / businesses / bot handles a
      // Messages scan surfaced) — see selectAutoRequestTargets' `intakeCircleKey` brake.
      circle: String(r.circle == null ? '' : r.circle),
      createdAt: Number(r.created_at) || 0,
      phone: String(r.phone == null ? '' : r.phone),
      email: String(r.email == null ? '' : r.email),
      hasOpenRequest: Number(r.has_open) === 1,
      hasAnswered: r.info_request_answered_at != null,
    }));
  } catch {
    return [];
  }
}

// ── Automated-outbox ledger (desktop-local, survives hydrate) ────────────────────────────────────
// The durable record of automatic messages the Assistant has sent on the user's behalf. See
// `assistant_auto_outbox` in SELF_UPDATE_DDL for the kinds and why this must never be wiped.

/**
 * CLAIM the right to send one automatic message, returning true only to the FIRST caller.
 *
 * This is the exactly-once primitive behind both features, and callers must claim BEFORE sending, not
 * after: if the process dies between the claim and the send, the message is silently skipped, whereas
 * claiming afterwards would re-send it on every retry. For a thank-you addressed to a real person a
 * missed note is strictly better than a duplicate, so the ordering is deliberate. A send that fails
 * outright should hand the claim back with {@link releaseAutoOutbox} so a transient Messages error
 * doesn't permanently burn it.
 *
 * The check-then-insert pair is atomic in practice: sql.js is synchronous and the main process is
 * single-threaded, so no other DB call can interleave between these two statements.
 *
 * @param {'request'|'ack'} kind
 * @param {string} ref  person_id for 'request', info-request token for 'ack'
 * @param {{personId?:string|null, sentAt?:number}} [meta]
 * @returns {boolean} true when THIS call won the claim (i.e. go ahead and send)
 */
function claimAutoOutbox(kind, ref, meta = {}) {
  if (!db) return false;
  const k = String(kind == null ? '' : kind).trim();
  const r = String(ref == null ? '' : ref).trim();
  if (!k || !r) return false;
  try {
    const existing = rowsAsObjects(
      'SELECT 1 AS n FROM assistant_auto_outbox WHERE kind = ? AND ref = ? LIMIT 1',
      [k, r],
    );
    if (existing.length > 0) return false;
    const personId = meta && meta.personId != null && String(meta.personId).trim()
      ? String(meta.personId)
      : null;
    const sentAt = Number.isFinite(Number(meta && meta.sentAt)) ? Number(meta.sentAt) : Date.now();
    db.run(
      'INSERT OR IGNORE INTO assistant_auto_outbox (kind, ref, person_id, sent_at) VALUES (?, ?, ?, ?)',
      [k, r, personId, sentAt],
    );
    schedulePersist();
    return true;
  } catch {
    // Fail CLOSED: an unreadable/unwritable ledger must not be read as "nothing sent yet", or a
    // transient DB fault would licence a duplicate message.
    return false;
  }
}

/** Hand back a claim whose send FAILED, so it can be retried later. Never throws. */
function releaseAutoOutbox(kind, ref) {
  if (!db) return;
  try {
    db.run('DELETE FROM assistant_auto_outbox WHERE kind = ? AND ref = ?', [
      String(kind == null ? '' : kind),
      String(ref == null ? '' : ref),
    ]);
    schedulePersist();
  } catch {
    /* best-effort — a stuck claim only ever suppresses a message, never duplicates one */
  }
}

/**
 * How many automatic messages of `kind` were sent at or after `sinceMs` — the input to the rolling-day
 * rate caps. Read-only. On failure returns a deliberately LARGE number so a broken read throttles
 * sending rather than opening the floodgates.
 * @returns {number}
 */
function countAutoOutboxSince(kind, sinceMs) {
  if (!db) return Number.MAX_SAFE_INTEGER;
  try {
    const rows = rowsAsObjects(
      'SELECT COUNT(*) AS n FROM assistant_auto_outbox WHERE kind = ? AND sent_at >= ?',
      [String(kind == null ? '' : kind), Number(sinceMs) || 0],
    );
    return rows.length ? Number(rows[0].n) || 0 : 0;
  } catch {
    return Number.MAX_SAFE_INTEGER;
  }
}

/** Every `ref` already claimed for `kind` (person ids for 'request'). Read-only; [] on failure. */
function listAutoOutboxRefs(kind) {
  if (!db) return [];
  try {
    const rows = rowsAsObjects('SELECT ref FROM assistant_auto_outbox WHERE kind = ?', [
      String(kind == null ? '' : kind),
    ]);
    return rows.map((r) => String(r.ref)).filter(Boolean);
  } catch {
    return [];
  }
}

// ── Auto-apply ledger (undo + "don't apply this again") ───────────────────────────────────────────
// The columns each info field occupies on `people`. Undo restores exactly these — the repository's
// apply seam (dunbar-app infoAnswerUpdates) writes nothing else for an info answer, so putting these
// back IS a complete revert of the field write.
const AUTO_APPLIED_FIELD_COLUMNS = {
  email: ['email'],
  phone: ['phone'],
  mailing_address: ['mailing_address'],
  birthday: ['birthday_month', 'birthday_day', 'birthday_year'],
};

/**
 * CLAIM the right to auto-apply ONE field, recording what was there before.
 *
 * Claim BEFORE writing, exactly as {@link claimAutoOutbox} does, and for a similar reason: the row is
 * what stops a second pass re-applying the same answer, so it has to exist before anything is written.
 * Unlike a sent message an apply is idempotent, so a failed write can safely hand the claim back with
 * {@link releaseAutoApplied}.
 *
 * `prior` is stored as JSON so an absent value and an empty string stay distinguishable, and so the
 * structured birthday round-trips. SQL NULL means "this field had no value" → undo clears it.
 *
 * @param {string} signature  handled signature (token::field=normalized) — see lib/infoHandledSignature
 * @param {{token:string, field:string, personId:string, prior?:unknown, appliedAt?:number}} meta
 * @returns {boolean} true when THIS call won the claim (i.e. go ahead and apply)
 */
function claimAutoApplied(signature, meta = {}) {
  if (!db) return false;
  const sig = String(signature == null ? '' : signature).trim();
  const field = String((meta && meta.field) || '').trim();
  const personId = String((meta && meta.personId) || '').trim();
  if (!sig || !field || !personId) return false;
  if (!Object.prototype.hasOwnProperty.call(AUTO_APPLIED_FIELD_COLUMNS, field)) return false;
  try {
    // Any existing row wins — including an UNDONE one, which is the point: a value the user took back
    // must not come back on the next sweep.
    const existing = rowsAsObjects('SELECT 1 AS n FROM assistant_auto_applied WHERE signature = ? LIMIT 1', [sig]);
    if (existing.length > 0) return false;
    const prior = meta && meta.prior !== undefined && meta.prior !== null ? JSON.stringify(meta.prior) : null;
    const appliedAt = Number.isFinite(Number(meta && meta.appliedAt)) ? Number(meta.appliedAt) : Date.now();
    db.run(
      'INSERT OR IGNORE INTO assistant_auto_applied (signature, token, field, person_id, prior, applied_at)' +
        ' VALUES (?, ?, ?, ?, ?, ?)',
      [sig, String((meta && meta.token) || ''), field, personId, prior, appliedAt],
    );
    schedulePersist();
    return true;
  } catch {
    // Fail CLOSED: an unwritable ledger must not be read as "never applied", or we would write a field
    // we cannot offer an undo for.
    return false;
  }
}

/** Hand back a claim whose apply FAILED, so a later pass can retry it. Never throws. */
function releaseAutoApplied(signature) {
  if (!db) return;
  try {
    db.run('DELETE FROM assistant_auto_applied WHERE signature = ?', [String(signature == null ? '' : signature)]);
    schedulePersist();
  } catch {
    /* best-effort — a stuck claim only ever suppresses a re-apply, never duplicates a write */
  }
}

/**
 * The still-undoable auto-applied writes (never undone), newest first. One row per FIELD; the caller
 * groups by person to offer a single Undo per update. Read-only; [] on failure.
 * @returns {Array<{signature:string, token:string, field:string, personId:string, appliedAt:number}>}
 */
function listUndoableAutoApplied() {
  if (!db) return [];
  try {
    return rowsAsObjects(
      'SELECT signature, token, field, person_id, applied_at FROM assistant_auto_applied' +
        ' WHERE undone_at IS NULL ORDER BY applied_at DESC',
    ).map((r) => ({
      signature: String(r.signature),
      token: String(r.token || ''),
      field: String(r.field),
      personId: String(r.person_id),
      appliedAt: Number(r.applied_at) || 0,
    }));
  } catch {
    return [];
  }
}

/**
 * REVERT one auto-applied field: put the prior value back (or clear the field when there wasn't one)
 * and stamp the row `undone_at` so it is no longer undoable — and can never be re-applied.
 *
 * Written as direct SQL against the same `people` columns the repository's apply seam touches, rather
 * than through the app-view write bridge, for one decisive reason: that bridge cannot express "make
 * this empty again" (dunbar-app's updateFriend ignores blank input by design, so a field the friend
 * filled for the first time would be un-revertable). Restoring the stored bytes verbatim is also more
 * faithful to "undo" than re-running normalization over a value that was already normalized once.
 *
 * Idempotent: an already-undone (or unknown) signature is a no-op returning false. Never throws.
 * @param {string} signature
 * @returns {{ok:boolean, personId?:string, field?:string, reason?:string}}
 */
function revertAutoApplied(signature) {
  if (!db) return { ok: false, reason: 'no-db' };
  const sig = String(signature == null ? '' : signature).trim();
  if (!sig) return { ok: false, reason: 'no-signature' };
  try {
    const rows = rowsAsObjects(
      'SELECT field, person_id, prior, undone_at FROM assistant_auto_applied WHERE signature = ? LIMIT 1',
      [sig],
    );
    if (!rows.length) return { ok: false, reason: 'unknown' };
    const row = rows[0];
    if (row.undone_at != null) return { ok: false, reason: 'already-undone' };
    const field = String(row.field);
    const personId = String(row.person_id);
    const columns = AUTO_APPLIED_FIELD_COLUMNS[field];
    if (!columns) return { ok: false, reason: 'unknown-field' };

    let prior = null;
    if (row.prior != null) {
      try {
        prior = JSON.parse(String(row.prior));
      } catch {
        prior = null; // unreadable prior → treat as "was empty" and clear, never leave the new value
      }
    }

    if (field === 'birthday') {
      const b = prior && typeof prior === 'object' ? prior : null;
      db.run('UPDATE people SET birthday_month = ?, birthday_day = ?, birthday_year = ? WHERE id = ?', [
        b && Number.isFinite(Number(b.month)) ? Number(b.month) : null,
        b && Number.isFinite(Number(b.day)) ? Number(b.day) : null,
        b && Number.isFinite(Number(b.year)) ? Number(b.year) : null,
        personId,
      ]);
    } else {
      const value = typeof prior === 'string' && prior !== '' ? prior : null;
      db.run(`UPDATE people SET ${columns[0]} = ? WHERE id = ?`, [value, personId]);
    }
    db.run('UPDATE assistant_auto_applied SET undone_at = ? WHERE signature = ?', [Date.now(), sig]);
    schedulePersist();
    return { ok: true, personId, field };
  } catch (err) {
    return { ok: false, reason: err && err.message ? err.message : 'error' };
  }
}

// ── Self-update poll cursors + derived-interaction writes (desktop-local) ─────────────────────────
/**
 * The stored per-source cursor (max ROWID / max date already processed by the self-update poll), as a
 * string, or undefined when the source has never been polled. Read-only; undefined on any failure.
 * @param {string} source  'imessage' | 'whatsapp' | 'calendar' | 'contacts'
 * @returns {string|undefined}
 */
function getSourceCursor(source) {
  if (!db || typeof source !== 'string' || source === '') return undefined;
  try {
    const rows = rowsAsObjects('SELECT cursor FROM source_cursors WHERE source = ?', [source]);
    return rows.length > 0 ? rows[0].cursor : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Persist a source's cursor (upsert by source) and stamp `updated_at`. Coerces `cursor` to a string
 * (the column is TEXT). Best-effort: never throws — a write hiccup just means the next pass re-reads
 * from the previous high-water mark. Schedules the debounced persist.
 * @param {string} source
 * @param {string|number} cursor
 */
function setSourceCursor(source, cursor) {
  if (!db || typeof source !== 'string' || source === '') return;
  try {
    db.run(
      'INSERT INTO source_cursors (source, cursor, updated_at) VALUES (?, ?, ?) ' +
        'ON CONFLICT(source) DO UPDATE SET cursor = excluded.cursor, updated_at = excluded.updated_at',
      [source, cursor == null ? '' : String(cursor), Date.now()],
    );
    schedulePersist();
  } catch {
    // Best-effort; a failed write just means the cursor isn't advanced this pass.
  }
}

/** All source cursors as row objects ({ source, cursor, updated_at }). [] on any failure. */
function listSourceCursors() {
  if (!db) return [];
  try {
    return rowsAsObjects('SELECT source, cursor, updated_at FROM source_cursors', []);
  } catch {
    return [];
  }
}

/**
 * All stored contact fingerprints as row objects ({ contact_key, fingerprint, updated_at }) — the
 * self-update poll's Contacts change-detection state. Read-only; [] on any failure (never throws).
 * @returns {Array<{contact_key:string, fingerprint:string, updated_at:number}>}
 */
function listContactFingerprints() {
  if (!db) return [];
  try {
    return rowsAsObjects('SELECT contact_key, fingerprint, updated_at FROM contact_fingerprints', []);
  } catch {
    return [];
  }
}

/**
 * Upsert one contact's fingerprint (by contact_key) and stamp `updated_at`. Best-effort: never throws
 * — a write hiccup just means the contact is re-evaluated next pass. Schedules the debounced persist.
 * @param {string} contactKey
 * @param {string} fingerprint
 */
function setContactFingerprint(contactKey, fingerprint) {
  if (!db || typeof contactKey !== 'string' || contactKey === '') return;
  try {
    db.run(
      'INSERT INTO contact_fingerprints (contact_key, fingerprint, updated_at) VALUES (?, ?, ?) ' +
        'ON CONFLICT(contact_key) DO UPDATE SET fingerprint = excluded.fingerprint, updated_at = excluded.updated_at',
      [contactKey, fingerprint == null ? '' : String(fingerprint), Date.now()],
    );
    schedulePersist();
  } catch {
    // Best-effort; a failed write just means the fingerprint isn't advanced this pass.
  }
}

/**
 * Bulk-upsert many contact fingerprints in one call (one debounced persist), used to SEED every
 * existing contact on the poll's first run without a per-row persist storm. Best-effort per row —
 * a single bad entry is skipped, and the whole call never throws.
 * @param {Array<{ contactKey:string, fingerprint:string }>} entries
 * @returns {number} how many rows were written
 */
function setContactFingerprints(entries) {
  if (!db || !Array.isArray(entries) || entries.length === 0) return 0;
  const now = Date.now();
  let written = 0;
  try {
    const stmt = db.prepare(
      'INSERT INTO contact_fingerprints (contact_key, fingerprint, updated_at) VALUES (?, ?, ?) ' +
        'ON CONFLICT(contact_key) DO UPDATE SET fingerprint = excluded.fingerprint, updated_at = excluded.updated_at',
    );
    try {
      for (const e of entries) {
        if (!e || typeof e.contactKey !== 'string' || e.contactKey === '') continue;
        stmt.run([e.contactKey, e.fingerprint == null ? '' : String(e.fingerprint), now]);
        written += 1;
      }
    } finally {
      stmt.free();
    }
    schedulePersist();
  } catch {
    // Best-effort; whatever was written before the failure stays, the rest retries next pass.
  }
  return written;
}

// ── LinkedIn import connection markers (desktop-local; idempotency for lib/linkedinImport) ─────────
/**
 * True when a LinkedIn connection `fingerprint` has already been imported (its create/enrich write
 * succeeded on a prior import). The LinkedIn importer checks this before writing a connection so an
 * unchanged row on a re-import is a no-op. Read-only; false on any failure (never throws).
 * @param {string} fingerprint  `linkedin:<hash>` from linkedinImport.connectionFingerprint
 * @returns {boolean}
 */
function hasLinkedinMarker(fingerprint) {
  if (!db || typeof fingerprint !== 'string' || fingerprint === '') return false;
  try {
    const rows = rowsAsObjects(
      'SELECT 1 AS n FROM linkedin_import_markers WHERE fingerprint = ? LIMIT 1',
      [fingerprint],
    );
    return rows.length > 0;
  } catch {
    return false;
  }
}

/**
 * Record that a LinkedIn connection `fingerprint` has been imported (INSERT OR IGNORE, stamps
 * `updated_at`). Idempotent by fingerprint; best-effort (never throws). Schedules the debounced
 * persist so the marker survives restart. Only called AFTER a connection write succeeds.
 * @param {string} fingerprint
 */
function addLinkedinMarker(fingerprint) {
  if (!db || typeof fingerprint !== 'string' || fingerprint === '') return;
  try {
    db.run(
      'INSERT OR IGNORE INTO linkedin_import_markers (fingerprint, updated_at) VALUES (?, ?)',
      [fingerprint, Date.now()],
    );
    schedulePersist();
  } catch {
    // Best-effort; a failed marker write just means the row is re-evaluated on the next import.
  }
}

// ── Person tags (desktop-local WRITE into the canonical, synced person_tags table) ────────────────
// The LinkedIn import populates tags THROUGH the app-view write bridge (createFriend/updateFriend →
// repository.addTags), which HARDCODES source='linkedin' (BRIDGE_TAG_SOURCE in
// dunbar-app/src/lib/desktop-write-bridge.ts). The "lives in <place>" geo-search needs a tag with
// source='location', which the bridge cannot carry (its `tags` input is a bare string[] with no
// per-tag source). So the location tag is written DIRECTLY here, mirroring dunbar-app's storage
// contract EXACTLY: normalizeTagKey (lowercased/trimmed/whitespace-collapsed) + the deterministic id
// pt_<personId>_<normalizedKey> + INSERT OR IGNORE. That makes a re-search idempotent (identical id →
// no duplicate) and the device-sync union dedupe cleanly, byte-for-byte with a tag the phone wrote.

/**
 * Lowercased/trimmed, whitespace-collapsed tag — the stable dedupe + sync-union key. Mirrors
 * dunbar-app's repository.normalizeTagKey. Returns '' for a blank/nullish tag (callers skip those).
 */
function normalizeTagKey(tag) {
  return String(tag == null ? '' : tag).trim().toLowerCase().replace(/\s+/g, ' ');
}

/**
 * Deterministic person_tags.id so the SAME (person, tag) written on two devices — or re-written by a
 * repeated geo-search — computes the IDENTICAL id. Mirrors dunbar-app's repository.personTagId.
 */
function personTagId(personId, normalizedKey) {
  return `pt_${personId}_${normalizedKey}`;
}

/**
 * UNION one free-form tag onto a person (add-only, deduped case-insensitively by the deterministic id),
 * recording its provenance in `source` (e.g. 'location' for the geo-search, 'linkedin' for the import,
 * NULL for a manual add). Idempotent: re-adding the same normalized tag is a no-op (INSERT OR IGNORE).
 * Best-effort — never throws (a UI/scrape action must not crash main). Schedules the debounced persist.
 * @param {string} personId
 * @param {string} tag  display text (e.g. "Vancouver")
 * @param {string|null} [source]  provenance ('location' | 'linkedin' | null)
 * @returns {{ inserted:boolean, id?:string }}
 */
function addPersonTag(personId, tag, source) {
  if (!db || typeof personId !== 'string' || personId === '') return { inserted: false };
  const display = typeof tag === 'string' ? tag.trim() : '';
  const normalizedKey = normalizeTagKey(display);
  if (!display || !normalizedKey) return { inserted: false };
  try {
    const id = personTagId(personId, normalizedKey);
    const src = typeof source === 'string' && source.trim() ? source.trim() : null;
    db.run(
      'INSERT OR IGNORE INTO person_tags (id, person_id, tag, normalized_key, source, created_at) ' +
        'VALUES (?, ?, ?, ?, ?, ?)',
      [id, personId, display, normalizedKey, src, Date.now()],
    );
    const inserted = db.getRowsModified() > 0;
    if (inserted) schedulePersist();
    return { inserted, id };
  } catch {
    return { inserted: false };
  }
}

/**
 * Write a LinkedIn "lives in <place>" city tag (source='linkedin'), enforcing the home-location
 * authority ladder: a LinkedIn scan overwrites ONLY a low-confidence meeting-city guess. It NEVER
 * touches an addressbook/website/manual address (those live on `people.mailing_address`, not here)
 * nor a manual "Group all as <place>" tag (source='location').
 *
 * Two writes, both idempotent + sync-safe: (1) DELETE this friend's meeting-guess tags so a superseded
 * guess can't keep placing them in a stale city; (2) UPSERT the linkedin tag under the deterministic id
 * `pt_<personId>_<normalizedKey>`. On the id collision the UPDATE fires ONLY when the existing row is a
 * meeting-guess — flipping a same-city guess to source='linkedin' — so a manual/location or existing
 * linkedin row is left untouched (a plain INSERT OR IGNORE would strand the stale guess source).
 * Best-effort — never throws. Schedules the debounced persist when anything changed.
 * @param {string} personId
 * @param {string} tag  display text (e.g. "Vancouver")
 * @returns {{ inserted:boolean, id?:string }}
 */
function writeLinkedinLocationTag(personId, tag) {
  if (!db || typeof personId !== 'string' || personId === '') return { inserted: false };
  const display = typeof tag === 'string' ? tag.trim() : '';
  const normalizedKey = normalizeTagKey(display);
  if (!display || !normalizedKey) return { inserted: false };
  try {
    const id = personTagId(personId, normalizedKey);
    // (1) A LinkedIn scan supersedes any meeting-city guess for this friend.
    db.run("DELETE FROM person_tags WHERE person_id = ? AND source = 'meeting-guess'", [personId]);
    // (2) Upsert the linkedin tag; flip an existing SAME-city guess in place, never a higher source.
    db.run(
      'INSERT INTO person_tags (id, person_id, tag, normalized_key, source, created_at) ' +
        "VALUES (?, ?, ?, ?, 'linkedin', ?) " +
        "ON CONFLICT(id) DO UPDATE SET source = 'linkedin', tag = excluded.tag " +
        "WHERE person_tags.source = 'meeting-guess'",
      [id, personId, display, normalizedKey, Date.now()],
    );
    const inserted = db.getRowsModified() > 0;
    if (inserted) schedulePersist();
    return { inserted, id };
  } catch {
    return { inserted: false };
  }
}

/**
 * True when a person already has a tag whose normalized key matches `tag` (any source). Read-only;
 * false on any failure (never throws). Used to report skips when a re-search re-hits an enriched person.
 * @param {string} personId
 * @param {string} tag
 * @returns {boolean}
 */
function hasPersonTag(personId, tag) {
  if (!db || typeof personId !== 'string' || personId === '') return false;
  const normalizedKey = normalizeTagKey(tag);
  if (!normalizedKey) return false;
  try {
    const rows = rowsAsObjects(
      'SELECT 1 AS n FROM person_tags WHERE id = ? LIMIT 1',
      [personTagId(personId, normalizedKey)],
    );
    return rows.length > 0;
  } catch {
    return false;
  }
}

/**
 * A person's tags, oldest first, as row objects ({ tag, source }). Read-only; [] on any failure.
 * @param {string} personId
 * @returns {Array<{ tag:string, source:string|null }>}
 */
function listPersonTags(personId) {
  if (!db || typeof personId !== 'string' || personId === '') return [];
  try {
    return rowsAsObjects(
      'SELECT tag, source FROM person_tags WHERE person_id = ? ORDER BY created_at, id',
      [personId],
    );
  } catch {
    return [];
  }
}

/** All stored LinkedIn connection markers ({ fingerprint, updated_at }). [] on any failure. */
function listLinkedinMarkers() {
  if (!db) return [];
  try {
    return rowsAsObjects('SELECT fingerprint, updated_at FROM linkedin_import_markers', []);
  } catch {
    return [];
  }
}

/**
 * Apply ONE derived interaction touchpoint from the self-update poll, DIRECTLY against the live DB.
 *
 * WHY direct-to-appdb (not the app-view MCP write bridge): the mcpWriteBridge only exposes
 * create/update friend + addRelationships (dunbar-app's DesktopWriteBridge installs exactly those
 * `window.__dunbar*` hooks) — there is NO touchpoint hook, and adding one would mean editing the
 * phone app. Touchpoints are a plain table with a deterministic primary key, so a guarded
 * INSERT OR IGNORE here is the minimal, invariant-respecting path. The CALLER serializes this under
 * the shared writeQueue mutex so it can never race a hydrateFromBytes / full sync.
 *
 * Idempotent by the deterministic `id` (see lib/touchpointId): re-applying the same interaction is a
 * no-op. On a genuinely new, MORE-RECENT interaction we also advance the person's contact anchor
 * (`last_contact_at` + real-anchor flags) so "last contacted" converges the same way a manual/import
 * touchpoint would — mirroring the merge engine's recency-based anchor.
 *
 * @param {{ id:string, personId:string, occurredAt:number, kind?:string, channel?:string,
 *           detail?:string, source?:string }} tp
 * @returns {{ inserted:boolean, anchored:boolean }}
 */
function recordDerivedTouchpoint(tp) {
  if (!db || !tp || typeof tp.id !== 'string' || tp.id === '' || !tp.personId) {
    return { inserted: false, anchored: false };
  }
  const occurredAt = Number(tp.occurredAt);
  if (!Number.isFinite(occurredAt)) return { inserted: false, anchored: false };
  try {
    db.run(
      'INSERT OR IGNORE INTO touchpoints (id, person_id, kind, channel, detail, occurred_at, source) ' +
        'VALUES (?, ?, ?, ?, ?, ?, ?)',
      [
        tp.id,
        String(tp.personId),
        typeof tp.kind === 'string' && tp.kind ? tp.kind : 'Texted',
        typeof tp.channel === 'string' && tp.channel ? tp.channel : null,
        typeof tp.detail === 'string' ? tp.detail : '',
        occurredAt,
        typeof tp.source === 'string' && tp.source ? tp.source : 'self-update',
      ],
    );
    const inserted = db.getRowsModified() > 0;
    let anchored = false;
    if (inserted) {
      // Advance the real contact anchor only when this interaction is newer than the current one, so a
      // late-arriving older backfill never regresses "last contacted". contact_anchor_real=1 +
      // anchor_phase_zero=1 mark it as a real, in-rhythm reach-out (matches the app's live anchor).
      //
      // Deliberately does NOT touch info_updated_at. A touchpoint is a MESSAGE EXCHANGE, not a change to
      // anyone's details, and this statement already sets last_contact_at — so stamping here lit the
      // Circles "Updated" pill next to "today" on every friend the poll saw us text. Nothing
      // informational changed, so there is nothing to announce.
      db.run(
        'UPDATE people SET last_contact_at = ?, contact_anchor_real = 1, anchor_phase_zero = 1 ' +
          'WHERE id = ? AND last_contact_at < ?',
        [occurredAt, String(tp.personId), occurredAt],
      );
      anchored = db.getRowsModified() > 0;
    }
    schedulePersist();
    return { inserted, anchored };
  } catch {
    return { inserted: false, anchored: false };
  }
}

/**
 * Read every non-hidden person with their normalized EMAIL identities + current contact anchor — the
 * input for the email-touchpoint preview/apply matcher (lib/mailTouchpoints). Emails come from BOTH
 * the `people.email` primary and ALL `contact_points` of kind 'email' (so a friend's second address
 * matches too), normalized to `lower(trim())` — the same normalized_key the DB stores. Read-only; []
 * on any failure (never throws).
 *
 * @returns {Array<{ personId:string, name:string, lastContactAtMs:number|null, emails:string[] }>}
 */
function listPeopleEmailAnchors() {
  if (!db) return [];
  try {
    const people = rowsAsObjects('SELECT id, name, email, last_contact_at FROM people WHERE hidden = 0', []);
    const byId = new Map();
    for (const p of people) {
      const emails = new Set();
      const primary = String(p.email || '').trim().toLowerCase();
      if (primary) emails.add(primary);
      byId.set(p.id, {
        personId: p.id,
        name: p.name,
        lastContactAtMs: p.last_contact_at != null ? Number(p.last_contact_at) : null,
        emails,
      });
    }
    for (const cp of rowsAsObjects("SELECT person_id, normalized_key FROM contact_points WHERE kind = 'email'", [])) {
      const entry = byId.get(cp.person_id);
      const key = String(cp.normalized_key || '').trim().toLowerCase();
      if (entry && key) entry.emails.add(key);
    }
    return [...byId.values()].map((e) => ({ ...e, emails: [...e.emails] }));
  } catch {
    return [];
  }
}

/**
 * Upsert the single neutral "Imported" last-contact touchpoint for a person, dated at a REAL resolved
 * timestamp (e.g. an email-derived last-contact date). Mirrors dunbar-app's writeImportedTouchpoint:
 *   - deterministic id from lib/importedTouchpointId (idempotent across re-runs + phone↔desktop sync),
 *   - candidate-id ownership guard so we NEVER re-date a stranger's row (a dedupe merge can repoint
 *     `import_<id>` onto someone else),
 *   - ON CONFLICT DO UPDATE advances `occurred_at` (and lifts any tombstone) on the person's own row,
 *   - advances `people.last_contact_at` (the real contact anchor that drives Today + Circles) ONLY
 *     when the new date is newer, exactly like recordDerivedTouchpoint.
 *
 * NEUTRAL by construction: source 'import' (excluded from engagement/reach-out stats) and it touches
 * NO rep counter. MATCH-ONLY is the caller's responsibility (personId must already exist). The caller
 * serializes this under the shared writeQueue mutex. → { written, anchored }.
 *
 * @param {{ personId:string, occurredAt:number }} tp
 */
function upsertImportedTouchpoint(tp) {
  const {
    IMPORT_TOUCHPOINT_KIND,
    IMPORT_TOUCHPOINT_SOURCE,
    IMPORT_TOUCHPOINT_DETAIL,
    importedTouchpointCandidateIds,
    selectImportedTouchpointId,
  } = require('./importedTouchpointId');
  if (!db || !tp || !tp.personId) return { written: false, anchored: false };
  const personId = String(tp.personId);
  const occurredAt = Number(tp.occurredAt);
  if (!Number.isFinite(occurredAt)) return { written: false, anchored: false };
  try {
    const candidateIds = importedTouchpointCandidateIds(personId);
    const ownerByTouchpointId = new Map(
      rowsAsObjects(
        `SELECT id, person_id FROM touchpoints WHERE id IN (${candidateIds.map(() => '?').join(',')})`,
        candidateIds,
      ).map((r) => [r.id, r.person_id]),
    );
    const id = selectImportedTouchpointId(personId, ownerByTouchpointId);
    if (id === null) return { written: false, anchored: false };

    // Upsert the person's own imported anchor row (advance the date; never touch a stranger's row).
    db.run(
      'INSERT INTO touchpoints (id, person_id, kind, channel, detail, occurred_at, source) ' +
        'VALUES (?, ?, ?, NULL, ?, ?, ?) ' +
        'ON CONFLICT(id) DO UPDATE SET occurred_at = excluded.occurred_at ' +
        'WHERE touchpoints.person_id = ? AND touchpoints.occurred_at < excluded.occurred_at',
      [id, personId, IMPORT_TOUCHPOINT_KIND, IMPORT_TOUCHPOINT_DETAIL, occurredAt, IMPORT_TOUCHPOINT_SOURCE, personId],
    );
    const written = db.getRowsModified() > 0;

    // Advance the real contact anchor only when this date is newer (never regress last-contacted).
    // As in recordDerivedTouchpoint, info_updated_at is left alone: re-dating when we last spoke is not
    // a change to the person's information, and stamping it lit a false "Updated" pill.
    db.run(
      'UPDATE people SET last_contact_at = ?, contact_anchor_real = 1, anchor_phase_zero = 1 ' +
        'WHERE id = ? AND (last_contact_at IS NULL OR last_contact_at < ?)',
      [occurredAt, personId, occurredAt],
    );
    const anchored = db.getRowsModified() > 0;
    schedulePersist();
    return { written, anchored };
  } catch {
    return { written: false, anchored: false };
  }
}

/**
 * Every key in `suppressed_identities` — the user's "permanently deleted, don't bring them back on
 * your own" tombstones. `suppressed_identities` DOES ride the device-sync snapshot (readSnapshotJson
 * exports it as `suppressed`), so this desktop-side list reflects deletions performed on EITHER device.
 *
 * Read-only, returns a plain string[] (callers build their own Set), [] on any failure — never throws.
 * Used by the self-update poll's Contacts pass to honour a tombstone instead of re-creating a person
 * the user deleted (an automated import respects a tombstone; an explicit user add still beats it).
 */
function listSuppressedKeys() {
  if (!db) return [];
  try {
    return rowsAsObjects('SELECT key FROM suppressed_identities', [])
      .map((r) => r.key)
      .filter((k) => typeof k === 'string' && k !== '');
  } catch {
    return [];
  }
}

/** Current row count in `suppressed_identities` (0 on any read failure). */
function countSuppressed() {
  try {
    const res = db.exec('SELECT COUNT(*) AS n FROM suppressed_identities');
    return res.length > 0 ? Number(res[0].values[0][0]) : 0;
  } catch {
    return 0;
  }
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

module.exports = {
  initAppDb,
  handle,
  flush,
  hydrateFromBytes,
  summarize,
  getSetting,
  setSetting,
  getUserProfile,
  getSelfPersonId,
  listContactsForSearch,
  listPeopleForSearch,
  listRelationships,
  listPeopleForVcardMatch,
  CAL_BIRTHDAY_EVENTS_KEY,
  listCalendarBirthdayEvents,
  listPeopleForBirthdayMatch,
  getContactPhoto,
  getContactName,
  listRecentlyUpdatedPeople,
  listMergeSuggestions,
  fillLinkedinUrlIfEmpty,
  circleAssignmentSignature,
  healOrphanedCircleMembers,
  exportBytes,
  looksLikeSqlite,
  applySuppressedIdentities,
  listSuppressedKeys,
  addAssistantRejection,
  listAssistantRejections,
  isRejected,
  listPeopleForAutoRequest,
  claimAutoOutbox,
  releaseAutoOutbox,
  countAutoOutboxSince,
  listAutoOutboxRefs,
  AUTO_APPLIED_FIELD_COLUMNS,
  claimAutoApplied,
  releaseAutoApplied,
  listUndoableAutoApplied,
  revertAutoApplied,
  getSourceCursor,
  setSourceCursor,
  listSourceCursors,
  listContactFingerprints,
  setContactFingerprint,
  setContactFingerprints,
  hasLinkedinMarker,
  addLinkedinMarker,
  listLinkedinMarkers,
  addPersonTag,
  writeLinkedinLocationTag,
  hasPersonTag,
  listPersonTags,
  recordDerivedTouchpoint,
  listPeopleEmailAnchors,
  upsertImportedTouchpoint,
  readSnapshotJson,
  readSnapshotDigestJson,
  snapshotDigestIfUnchanged,
  snapshotStateStamp,
  resetSnapshotDigestCache,
  warmSnapshotDigestCache,
  SYNC_SNAPSHOT_VERSION,
  SNAPSHOT_DIGEST_VERSION,
  readSharedCircleContributionsWire,
};
