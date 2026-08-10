'use strict';

// DESKTOP SELF-UPDATE POLL (mechanism A of dunbar-app/docs/paired-sync-plan.md §3).
//
// The Mac is the always-on aggregator: with Full Disk Access it periodically reads its connected
// local message sources and keeps its OWN desktop DB fresh — cheaply and INCREMENTALLY. Each pass
// reads only rows NEWER than a persisted per-source cursor (max ROWID), derives friend INTERACTIONS
// (touchpoints / last-contacted), and applies them through appdb under the shared writeQueue mutex so
// a pass can never race a hydrateFromBytes / full sync. The phone later pulls this fresher desktop DB
// on open (mechanism B, built separately).
//
// SCOPE (this build): iMessage + WhatsApp + PHONE CALL (Call History) interaction mining (the high-value
// signals — a call anchors last-connected/cadence the same as a text) PLUS macOS
// Contacts, which produces desktop-originated NEW CONTACTS + CONTACT EDITS (§6). Interaction mining is
// DESKTOP-ONLY and every derived touchpoint gets a DETERMINISTIC id (lib/touchpointId) so the phone↔
// desktop union never double-counts (§7.1). Contacts is DIFFERENT from the message sources on two axes:
//   * CHANGE DETECTION — AddressBook has no clean monotonic ROWID "changed since" cursor, so instead of
//     a rowid cursor we keep a per-contact FINGERPRINT (a stable hash of the fields we sync) in appdb's
//     `contact_fingerprints` and diff it each pass: an unseen key is a new contact, a changed
//     fingerprint is an edit. See contactFingerprint/diffContacts + runContactsPass below.
//   * WRITE PATH — new/edited contacts go through the app-view repository WRITE BRIDGE (mcpWriteBridge
//     → window.__dunbarCreateFriend / __dunbarUpdateFriend), NOT a raw appdb insert, so identity
//     normalization + dedupe invariants are preserved. (Touchpoints have no such bridge, so they stay a
//     guarded direct-to-appdb insert.)
// Calendar remains STUBBED (no cheap incremental read path wired yet) — see the TODO below.
//
// The heavy Assistant LLM extraction ("Discover" / assistantJob.js) is explicitly NOT driven here —
// it stays a manual action (§3), never on this poll's timers.
//
// Electron-free core: the query builders, handle-index, derivation, and the runner are all pure /
// injectable so they unit-test under `node --test` without the Electron-ABI better-sqlite3 binary.
// `initSelfUpdatePoll` is the thin Electron wrapper (lazy-requires electron) that wires the cadence.

const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');

const {
  macDateSecondsExpr,
  macAbsoluteToDate,
  isEmail,
  phoneMatchKey,
  normalizeEmail,
  nameMatchKey,
} = require('dunbar-app/src/utils');
const { jidToPhone, PERSONAL_JID_SUFFIX } = require('./whatsappCandidates');
const { touchpointIdFor } = require('./touchpointId');
const callHistory = require('./callHistory');

const DEFAULT_CHAT_DB = path.join(os.homedir(), 'Library', 'Messages', 'chat.db');
const DEFAULT_WHATSAPP_DB = path.join(
  os.homedir(),
  'Library',
  'Group Containers',
  'group.net.whatsapp.WhatsApp.shared',
  'ChatStorage.sqlite',
);
const DEFAULT_CALL_HISTORY_DB = callHistory.DEFAULT_CALL_HISTORY_DB;

// Per-pass row cap. A pass reads at most this many NEW rows (oldest-new first) and advances the cursor
// to the last one it saw, so a large backlog drains across successive passes without a single heavy
// scan. Interactions are cheap (one indexed range read on ROWID), so this stays negligible.
const INCREMENTAL_CAP = 1000;

// Cadence (FIXED, no user setting — §10 decision 1). Launch + focus + wake + this light timer, plus a
// debounced chat.db-wal watcher for near-real-time. 20 min sits inside the §3 "~15–30 min" band.
const DEFAULT_INTERVAL_MS = 20 * 60 * 1000;
const DEFAULT_WAL_DEBOUNCE_MS = 30 * 1000;

// The sources this build actively mines. Calendar is intentionally absent (see below). 'contacts' uses
// the fingerprint-diff path (runContactsPass), NOT a rowid cursor + SOURCE_BUILDERS entry. 'callhistory'
// is a rowid-cursored (Z_PK) source like the message DBs — a call anchors last-connected / cadence the
// SAME as a text (kind:'Called' instead of 'Texted'); see callHistory.js + SOURCE_BUILDERS.callhistory.
const ACTIVE_SOURCES = ['imessage', 'whatsapp', 'callhistory', 'contacts'];

// Photo-change detection sidecar. The self-update poll tracks each contact's likeness content key in a
// PARALLEL contact_fingerprints row keyed `<contactKey>#photo`, kept SEPARATE from the main
// name/phone/email fingerprint so a poster swap (which leaves those unchanged) is still caught and so
// introducing photo tracking never re-flags the whole address book. contact_fingerprints is
// desktop-LOCAL and excluded from the device-sync snapshot, so these extra rows never ride the sync.
const PHOTO_FINGERPRINT_SUFFIX = '#photo';
// Defensive ceiling on the encoded avatar `data:` URI we forward to the app. The helper downscales to
// a small JPEG thumbnail (single-digit KB), so this is only a guard against a pathological encode.
const PHOTO_MAX_DATA_URI_BYTES = 512 * 1024;

// BULK-CHANGE GUARD (per AddressBook source DB). Organic address-book change is a handful of cards
// between passes. HUNDREDS or THOUSANDS of never-seen keys from ONE source DB in a single pass is not
// organic — it's a bulk event: a newly-added/newly-readable account (a work directory sync can carry
// 20k cards), an AddressBook rebuild that re-keys every Z_PK, or a first grant of Full Disk Access to
// a source that was previously unreadable. Importing those would mass-create the user's entire
// directory as `manual`/`network` people — exactly the backfill storm the first-run seed exists to
// prevent, except the seed flag is GLOBAL so a source that appears LATER sails straight past it.
// Above this limit we SEED that source's fingerprints (store them, create nothing) and log it, which
// is the same "adopt the current state as the baseline" decision the first run makes; genuinely new
// cards added afterwards are then a small diff and import normally.
const CONTACTS_BULK_NEW_LIMIT = 200;
// Fingerprint advances are flushed every this many contacts instead of once at the END of the pass.
// The bridge write is a round-trip into the app view (~1/s), so a pass over even a few hundred
// contacts runs for minutes; a quit/crash mid-pass used to discard EVERY advance, so the next launch
// re-diffed and re-wrote the same contacts from scratch. Flushing incrementally makes the progress
// durable — a pass that is interrupted resumes where it stopped.
const FINGERPRINT_FLUSH_BATCH = 25;

// TODO(calendar): wire a cheap incremental read path.
//   * 'calendar'  → macOS Calendar: shared events as interaction touchpoints.
// dunbar-helper has a batch/full Calendar reader but no CURSORED incremental reader; deferred to keep
// this pass cheap. When added, append 'calendar' to ACTIVE_SOURCES and give it a builder in
// SOURCE_BUILDERS with a matching cursor column (or a bespoke pass, like Contacts, if it can't cursor).

// ── SQL builders (pure; `since`/`cap` are numbers we compute → safe to inline, no untrusted input) ──

/** iMessage incremental scan: NEW 1:1 messages with ROWID > `since`, oldest-first, capped. Excludes
 *  tapbacks/reactions (associated_message_type ≠ 0) and group chats (1:1 filter, like imessage.js). */
function buildImessageIncrementalQuery(since, cap = INCREMENTAL_CAP) {
  const dateSecs = macDateSecondsExpr('m.date');
  return `
WITH one_to_one AS (
    SELECT chat_id, MIN(handle_id) AS handle_id
    FROM chat_handle_join
    GROUP BY chat_id
    HAVING COUNT(*) = 1
)
SELECT m.ROWID        AS rowid,
       m.guid         AS guid,
       h.id           AS handle,
       ${dateSecs}    AS mac_seconds,
       m.is_from_me   AS is_from_me
FROM one_to_one o
JOIN handle h              ON h.ROWID = o.handle_id
JOIN chat_message_join cmj ON cmj.chat_id = o.chat_id
JOIN message m             ON m.ROWID = cmj.message_id
WHERE m.ROWID > ${Number(since)}
  AND COALESCE(m.associated_message_type, 0) = 0
  AND h.id IS NOT NULL AND h.id != ''
ORDER BY m.ROWID ASC
LIMIT ${Number(cap)}
`;
}

/** iMessage high-water ROWID (used to SEED the cursor on first run so we mine only new interactions). */
function buildImessageMaxQuery() {
  return 'SELECT MAX(ROWID) AS max_rowid FROM message';
}

/** WhatsApp incremental scan: NEW 1:1 messages with Z_PK > `since`, oldest-first, capped. */
function buildWhatsappIncrementalQuery(since, cap = INCREMENTAL_CAP) {
  const dateSecs = macDateSecondsExpr('m.ZMESSAGEDATE');
  return `
SELECT m.Z_PK        AS rowid,
       m.ZSTANZAID   AS guid,
       s.ZCONTACTJID AS jid,
       ${dateSecs}   AS mac_seconds,
       m.ZISFROMME   AS is_from_me
FROM ZWAMESSAGE m
JOIN ZWACHATSESSION s ON m.ZCHATSESSION = s.Z_PK
WHERE s.ZCONTACTJID LIKE '%${PERSONAL_JID_SUFFIX}'
  AND m.Z_PK > ${Number(since)}
ORDER BY m.Z_PK ASC
LIMIT ${Number(cap)}
`;
}

/** WhatsApp high-water Z_PK (first-run cursor seed). */
function buildWhatsappMaxQuery() {
  return 'SELECT MAX(Z_PK) AS max_rowid FROM ZWAMESSAGE';
}

// Per-source config: which file, which channel tag, the touchpoint KIND/stored source, and how to
// build queries + normalize a raw row into the uniform shape the derivation consumes
// ({ rowid, guid, handle, macSeconds, isFromMe }). `kind` defaults to 'Texted' and `storedSource` to
// 'self-update' when omitted (the message sources); Call History overrides both so a call renders as a
// 'Called' touchpoint on the 'phone' channel while anchoring last-connected identically.
const SOURCE_BUILDERS = {
  imessage: {
    channel: 'imessage',
    defaultDb: DEFAULT_CHAT_DB,
    incremental: buildImessageIncrementalQuery,
    max: buildImessageMaxQuery,
    normalizeRow: (row) => ({
      rowid: Number(row.rowid),
      guid: row.guid != null && row.guid !== '' ? String(row.guid) : String(row.rowid),
      handle: row.handle != null ? String(row.handle) : '',
      macSeconds: row.mac_seconds,
      isFromMe: Number(row.is_from_me || 0),
    }),
  },
  whatsapp: {
    channel: 'whatsapp',
    defaultDb: DEFAULT_WHATSAPP_DB,
    incremental: buildWhatsappIncrementalQuery,
    max: buildWhatsappMaxQuery,
    normalizeRow: (row) => ({
      rowid: Number(row.rowid),
      guid: row.guid != null && row.guid !== '' ? String(row.guid) : String(row.rowid),
      handle: jidToPhone(row.jid),
      macSeconds: row.mac_seconds,
      isFromMe: Number(row.is_from_me || 0),
    }),
  },
  // Phone calls (incl. Continuity/iPhone-relayed cellular calls, which land in this DB). A call
  // anchors last-connected/cadence the SAME as a text; we just tag it 'Called' on the 'phone' channel.
  // The id-hash namespace ('callhistory') + stored source ('callhistory-import') match the backfill
  // import (lib/callHistory) so the same real call collapses to ONE touchpoint under INSERT OR IGNORE.
  callhistory: {
    channel: 'phone',
    kind: 'Called',
    idNamespace: callHistory.CALLHISTORY_ID_NAMESPACE,
    storedSource: callHistory.CALLHISTORY_SOURCE,
    defaultDb: DEFAULT_CALL_HISTORY_DB,
    incremental: callHistory.buildIncrementalQuery,
    max: callHistory.buildMaxQuery,
    normalizeRow: (row) => ({
      rowid: Number(row.rowid),
      guid:
        row.unique_id != null && row.unique_id !== '' ? String(row.unique_id) : String(row.rowid),
      handle: row.address != null ? String(row.address) : '',
      macSeconds: row.mac_seconds,
      isFromMe: Number(row.originated) === 1 ? 1 : 0,
    }),
  },
};

// ── Handle → person resolution (reuses the app's normalization keys) ──────────────────────────────

/**
 * Build a normalized-handle → personId index from `appdb.listContactsForSearch()` output
 * (`[{ personId, values: string[] }]`). Phone values collapse to their last-10-digit match key and
 * emails to a lowercased key — the SAME scheme the app uses — so a chat.db handle in any format maps
 * to the right friend. First writer wins on a collision (stable, order-independent enough here).
 * @param {Array<{ personId:string, values:string[] }>} contacts
 * @returns {Map<string,string>} key (`p:<digits>` | `e:<email>`) → personId
 */
function buildHandleIndex(contacts) {
  const index = new Map();
  for (const c of Array.isArray(contacts) ? contacts : []) {
    if (!c || !c.personId || !Array.isArray(c.values)) continue;
    for (const value of c.values) {
      const key = handleKey(value);
      if (key && !index.has(key)) index.set(key, c.personId);
    }
  }
  return index;
}

/** Normalized lookup key for a phone/email string (or '' when unusable). */
function handleKey(raw) {
  if (raw == null) return '';
  const value = String(raw).trim();
  if (value === '') return '';
  if (isEmail(value)) {
    const email = normalizeEmail(value);
    return email ? `e:${email}` : '';
  }
  const digits = phoneMatchKey(value);
  return digits ? `p:${digits}` : '';
}

/** Resolve a source handle to a personId via the index, or null when it's not a known friend. */
function resolvePersonId(handle, index) {
  const key = handleKey(handle);
  if (!key || !index) return null;
  return index.get(key) || null;
}

// ── Derivation ────────────────────────────────────────────────────────────────────────────────────

/**
 * Turn a page of NEW source rows into deterministic interaction touchpoints for the friends they map
 * to, and report the max ROWID seen (the value the cursor advances to). Rows whose handle isn't a
 * known friend are still COUNTED toward the cursor (they're processed) but yield no touchpoint —
 * new-contact creation is a Contacts-source concern (stubbed), not interaction mining.
 *
 * @param {object} o
 * @param {string} o.source   'imessage' | 'whatsapp'
 * @param {Array<{rowid:number,guid:string,handle:string,macSeconds:number,isFromMe:number}>} o.rows
 * @param {Map<string,string>} o.handleIndex  from buildHandleIndex()
 * @returns {{ touchpoints: Array<{id,personId,occurredAt,kind,channel,source}>, maxRowId: number|null,
 *            processed:number }}
 */
function deriveTouchpoints({ source, rows, handleIndex }) {
  const cfg = SOURCE_BUILDERS[source];
  const list = Array.isArray(rows) ? rows : [];
  const touchpoints = [];
  let maxRowId = null;
  for (const row of list) {
    const rowid = Number(row.rowid);
    if (Number.isFinite(rowid)) maxRowId = maxRowId === null ? rowid : Math.max(maxRowId, rowid);
    const personId = resolvePersonId(row.handle, handleIndex);
    if (!personId) continue;
    const occurredAt = macSecondsToMs(row.macSeconds);
    if (occurredAt === null) continue;
    // The reader normally fills `guid` (guid ?? ROWID); fall back again here so the derivation is
    // self-contained and any hand-built row still gets a stable, ROWID-anchored id.
    const guid = row.guid != null && row.guid !== '' ? String(row.guid) : String(row.rowid);
    // The id-hash namespace defaults to the source key (imessage/whatsapp), but Call History uses a
    // dedicated namespace so the poll and the standalone backfill import produce IDENTICAL ids.
    const idNamespace = cfg && cfg.idNamespace ? cfg.idNamespace : source;
    touchpoints.push({
      id: touchpointIdFor(idNamespace, guid),
      personId,
      occurredAt,
      kind: cfg && cfg.kind ? cfg.kind : 'Texted',
      channel: cfg ? cfg.channel : source,
      source: cfg && cfg.storedSource ? cfg.storedSource : 'self-update',
    });
  }
  return { touchpoints, maxRowId, processed: list.length };
}

/** Normalized Mac seconds-since-2001 → epoch ms, or null when unusable. */
function macSecondsToMs(macSeconds) {
  const n = Number(macSeconds);
  if (!Number.isFinite(n) || n <= 0) return null;
  const ms = macAbsoluteToDate(n).getTime();
  return Number.isFinite(ms) ? ms : null;
}

// ── Contacts change detection (fingerprint diff; NO rowid cursor) ─────────────────────────────────
//
// AddressBook exposes no clean monotonic "changed since" cursor, so we detect new/edited contacts by
// diffing a per-contact FINGERPRINT against the last-seen value stored in appdb.contact_fingerprints.
// (macOS DOES carry ZABCDRECORD.ZMODIFICATIONDATE, but the fingerprint is the source of truth: even a
// mod-date prefilter would still have to verify against the fingerprint to avoid false edits, so we
// keep the single, self-verifying signal rather than a second fragile schema assumption.)
//
// FIELDS FINGERPRINTED: name + all phones + all emails + photo-presence — exactly the identity fields
// the write bridge's createManualPerson / setContactDetail path can persist. NOTE (gap): the reused
// helper reader (dunbar-app/src/contacts collectAddressBookRecords) does NOT surface mailing address or
// birthday, so those are out of both the fingerprint and the write payload for now; adding them would
// mean extending that helper reader (a dunbar-helper change), tracked as a follow-up.

/**
 * Normalize one raw AddressBook record (from the helper's collectAddressBookRecords:
 * `{ contactKey, name, phones:Set|Array, emails:Set|Array, photoBlob }`) into the stable shape the
 * fingerprint + write path consume: `{ key, name, phones:string[], emails:string[], hasPhoto,
 * photoKey, photoSource }`. Phones/emails are de-duped, blank-stripped, and SORTED so ordering never
 * perturbs the fingerprint. Returns null for a record with no usable key (can't be tracked).
 *
 * `photoKey` is a CHEAP content key (computed by the caller via the helper's contactPhotoContentKey)
 * that changes whenever the underlying likeness changes — it drives photo-change detection WITHOUT
 * being in the main `contactFingerprint` (so the photo path can catch a poster SWAP that leaves
 * name/phone/email/photo-presence unchanged, and so introducing it never re-flags every contact).
 * `photoSource` retains the raw blob (inline bytes or external path) so the photo can be encoded
 * LAZILY — only for contacts whose photo actually changed (see the photo sub-pass in runContactsPass).
 *
 * `fallbackPhoto` (optional `{ source, key }`) is a WhatsApp-derived avatar consulted ONLY when the
 * AddressBook card has NO likeness. It NEVER participates in the main fingerprint (`hasPhoto` stays
 * AddressBook-only) so introducing it can't re-flag every WhatsApp contact as an "edit"; it flows
 * solely through the photo sidecar sub-pass and is applied there as a strict NO-CLOBBER fallback
 * (marked by `photoIsWhatsAppFallback`).
 */
function normalizeContactRecord(raw, { photoKey, fallbackPhoto } = {}) {
  if (!raw || raw.contactKey == null || String(raw.contactKey) === '') return null;
  const clean = (set) =>
    [...(set instanceof Set ? set : Array.isArray(set) ? set : [])]
      .map((v) => (v == null ? '' : String(v).trim()))
      .filter((v) => v !== '')
      .sort();
  const phones = [...new Set(clean(raw.phones))];
  const emails = [...new Set(clean(raw.emails).map((e) => e.toLowerCase()))];
  const abPhoto = raw.photoBlob != null ? raw.photoBlob : null;
  // AddressBook likeness ALWAYS wins; the WhatsApp fallback fills in only when there's none.
  const usingFallback = abPhoto == null && !!(fallbackPhoto && fallbackPhoto.source != null);
  return {
    key: String(raw.contactKey),
    name: typeof raw.name === 'string' ? raw.name.trim() : '',
    phones,
    emails,
    // Main-fingerprint photo-presence reflects the AddressBook card ONLY, so the WhatsApp fallback
    // never perturbs the name/phone/email/photo diff (no spurious "edited" churn).
    hasPhoto: abPhoto != null,
    photoKey: abPhoto != null
      ? typeof photoKey === 'string'
        ? photoKey
        : ''
      : usingFallback
        ? String(fallbackPhoto.key || '')
        : '',
    photoSource: abPhoto != null ? abPhoto : usingFallback ? fallbackPhoto.source : null,
    photoIsWhatsAppFallback: usingFallback,
  };
}

/**
 * A stable content hash of the fields we sync for one NORMALIZED contact record. Same fields → same
 * fingerprint; ANY change to name/phones/emails/photo-presence → a different one. NUL-delimited so
 * two records can't collide by concatenation (e.g. name "AB" + phone "C" vs name "A" + phone "BC").
 * @param {{ name:string, phones:string[], emails:string[], hasPhoto:boolean }} record
 * @returns {string} `cf_<sha1hex>`
 */
function contactFingerprint(record) {
  const r = record || {};
  const phones = Array.isArray(r.phones) ? r.phones : [];
  const emails = Array.isArray(r.emails) ? r.emails : [];
  const key = [
    r.name || '',
    phones.join(','),
    emails.join(','),
    r.hasPhoto ? '1' : '0',
  ].join('\u0000');
  return `cf_${crypto.createHash('sha1').update(key, 'utf8').digest('hex')}`;
}

/**
 * Diff the CURRENT normalized contacts (each already carrying its `fingerprint`) against the last-seen
 * fingerprints. A key with no stored fingerprint is NEW; a key whose fingerprint changed is EDITED; an
 * unchanged fingerprint is ignored. Deletions are intentionally not reported (§6 covers new + edits).
 * @param {{ current: Array<{key:string, fingerprint:string}>, stored: Map<string,string> }} o
 * @returns {{ newContacts: Array, editedContacts: Array }}
 */
function diffContacts({ current, stored }) {
  const seen = stored instanceof Map ? stored : new Map();
  const newContacts = [];
  const editedContacts = [];
  for (const c of Array.isArray(current) ? current : []) {
    if (!c || !c.key) continue;
    if (!seen.has(c.key)) newContacts.push(c);
    else if (seen.get(c.key) !== c.fingerprint) editedContacts.push(c);
  }
  return { newContacts, editedContacts };
}

/**
 * Resolve a contact record to an EXISTING friend's personId using the same normalized phone/email keys
 * the app matches on (via the shared handle index), or null when none of its identifiers match a known
 * friend. This is the dedupe guard: a contact that already exists as a friend is UPDATED, never
 * re-created. First phone/email that resolves wins.
 */
function resolveContactPersonId(record, handleIndex) {
  if (!record || !handleIndex) return null;
  for (const phone of record.phones || []) {
    const id = resolvePersonId(phone, handleIndex);
    if (id) return id;
  }
  for (const email of record.emails || []) {
    const id = resolvePersonId(email, handleIndex);
    if (id) return id;
  }
  return null;
}

/**
 * The AddressBook source DB a contact key belongs to. Keys are minted as `<dbPath>#<Z_PK>` by the
 * helper's collectAddressBookRecords, so everything before the LAST '#' is the DB path (a path that
 * itself contains '#' still splits correctly). Returns '' for a key with no separator.
 */
function contactSourceKey(contactKey) {
  const key = String(contactKey || '');
  const at = key.lastIndexOf('#');
  return at > 0 ? key.slice(0, at) : '';
}

/**
 * The dedupe key for a contact/person NAME. `nameMatchKey` (shared with the app so both sides fold the
 * same way) strips everything outside `[a-z0-9]`, which is right for Latin names but collapses a name
 * written entirely in another script — CJK, Cyrillic, or stylized unicode letterforms — to the EMPTY
 * string. An empty key can't dedupe anything, so such a contact fell through to `op:'create'` on every
 * pass and was re-minted forever. Fall back to a lossless normalization (trimmed, lowercased,
 * whitespace-collapsed) for exactly those names. The fallback can never collide with a `nameMatchKey`
 * value: it is only used when the name contains NO `[a-z0-9]` character at all.
 */
function contactNameKey(raw) {
  const folded = nameMatchKey(raw);
  if (folded) return folded;
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

/**
 * Build a normalized-NAME → personId index over the app's existing VISIBLE people
 * (`appdb.listContactsForSearch()`), first-writer-wins on a name-key collision. This is the ONLY
 * stable dedupe signal a macOS contact with NO phone AND NO email carries — such a card (e.g. a
 * LinkedIn-synced contact that stores only a name + company) resolves to nothing in the phone/email
 * `handleIndex`, so WITHOUT this it would fall through to `op:'create'` and mint a fresh
 * `manual`/`network` person on EVERY pass whose `contact_fingerprints` advance didn't durably stick
 * (a lost bridge result / an AddressBook Z_PK rebuild / a hydrate). Because this index is rebuilt from
 * the DURABLE people table each pass, resolving an emailless contact by name is idempotent regardless
 * of whether the fingerprint advanced — so the same name-only contact can never re-create a duplicate.
 * @param {Array<{personId:string, name:string}>} existingFriends
 * @returns {Map<string,string>} nameMatchKey → personId
 */
function buildContactNameIndex(existingFriends) {
  const index = new Map();
  for (const f of Array.isArray(existingFriends) ? existingFriends : []) {
    if (!f || !f.personId || !f.name) continue;
    const key = contactNameKey(f.name);
    if (key && !index.has(key)) index.set(key, f.personId);
  }
  return index;
}

/**
 * Split the pass's NEW contacts into the ones to import and the ones to adopt as a baseline, per
 * AddressBook source DB (see {@link CONTACTS_BULK_NEW_LIMIT}). A source that contributed more than the
 * limit is a BULK event, not organic change: every one of its new contacts goes to `bulkSeeded` (store
 * the fingerprint, create nothing). Sources under the limit are untouched, so a newly-synced work
 * directory can never suppress the two real cards the user just added to their personal account.
 * @param {Array<{key:string, fingerprint:string}>} newContacts
 * @returns {{ newContacts: Array, bulkSeeded: Array }}
 */
function partitionBulkNewContacts(newContacts) {
  const list = Array.isArray(newContacts) ? newContacts : [];
  const countBySource = new Map();
  for (const c of list) {
    const src = contactSourceKey(c && c.key);
    countBySource.set(src, (countBySource.get(src) || 0) + 1);
  }
  const kept = [];
  const bulkSeeded = [];
  for (const c of list) {
    const over = (countBySource.get(contactSourceKey(c && c.key)) || 0) > CONTACTS_BULK_NEW_LIMIT;
    (over ? bulkSeeded : kept).push(c);
  }
  return { newContacts: kept, bulkSeeded };
}

/**
 * Decide how a candidate contact is written through the app-view bridge and build its payload:
 *   * resolves to an existing friend (by normalized phone/email) → UPDATE (`__dunbarUpdateFriend`),
 *     fill-empty-only so we enrich a sparse friend without clobbering user data or duplicating them;
 *   * a contact with NO phone AND NO email that matches an EXISTING visible person by normalized name
 *     (via `nameIndex`) → UPDATE that person — a no-op fill-empty enrich whose real job is to STOP a
 *     duplicate create. A name-only card carries no other identity, so this is the only way to avoid
 *     re-minting it every pass (see {@link buildContactNameIndex}). Contacts that DO carry a
 *     phone/email are unaffected — they dedupe on the strong handle index exactly as before, so this
 *     never fuses two distinct people who happen to share a name but have their own numbers/emails.
 *   * no match → CREATE (`__dunbarCreateFriend`).
 * Only non-empty phone/email are included (bridge takes a single primary of each, matching the
 * existing AddressBook import). A create with no name is caller-rejected (createFriend requires name).
 * @param {object} record  a normalized contact record
 * @param {Map<string,string>} handleIndex  buildHandleIndex(appdb.listContactsForSearch())
 * @param {{ nameIndex?:Map<string,string> }} [opts]  nameIndex = buildContactNameIndex(...) — enables
 *        the name-only dedupe for emailless/phoneless contacts. Omitted → legacy create-vs-update.
 * @returns {{ op:'create'|'update', input:object }}
 */
function buildContactWrite(record, handleIndex, opts = {}) {
  const phone = record.phones && record.phones.length ? record.phones[0] : '';
  const email = record.emails && record.emails.length ? record.emails[0] : '';
  const personId = resolveContactPersonId(record, handleIndex);
  if (personId) {
    const input = { id: personId };
    if (phone) input.phone = phone;
    if (email) input.email = email;
    return { op: 'update', input };
  }
  // No strong (phone/email) match. A contact that carries NEITHER a phone NOR an email cannot be
  // deduped by identity, so before creating it, resolve it against existing VISIBLE people by
  // normalized name. A hit → a no-op fill-empty UPDATE (nothing to write, but it advances the
  // fingerprint AND declines to create a duplicate) — the fix for the emailless-contact dup churn.
  const { nameIndex } = opts || {};
  if (!phone && !email && nameIndex) {
    const byName = nameIndex.get(contactNameKey(record.name));
    if (byName) return { op: 'update', input: { id: byName } };
  }
  const input = { name: record.name };
  if (phone) input.phone = phone;
  if (email) input.email = email;
  return { op: 'create', input };
}

// ── Deletion tombstones: an AUTOMATED import must RESPECT them ────────────────────────────────────
//
// Deleting someone in the app is a SOFT delete (`people.hidden = 1`) plus one `suppressed_identities`
// row per identity key — the "permanently removed" list. The repo's rule is: an explicit user action
// beats a tombstone; an automated import respects it.
//
// This poll is an automated import that could not SEE the tombstone. Its friend index comes from
// `appdb.listContactsForSearch()`, which is visible-people-only (`WHERE hidden = 0`), so a deleted
// person never resolves, `buildContactWrite` falls through to `op:'create'`, and that create routes
// into the app's EXPLICIT-add path (`__dunbarCreateFriend` → createManualPerson →
// createOrRestoreManualPerson → clearSuppressionForExplicitAdd) — which is DESIGNED to beat a
// tombstone: it drops the suppression keys and un-hides the person with a fresh `restored_at`. The
// device-sync merge then keeps them visible (restoredAt outranks the deletion), so the deletion is
// undone on every pass and the two devices never converge on a person count.
//
// Checking suppression before the create puts the poll back on the automated-import side of the rule,
// exactly like the bulk-import re-hide sites (`anyImportKeySuppressed`). The app's own UI add path is
// untouched and STILL beats a tombstone — this gate only exists inside the poll.

/**
 * The STRONG suppression keys for a contact record — the desktop mirror of dunbar-app's
 * `importSuppressionKeys` (src/data/repository.ts), the key set its bulk-import re-hide sites match on.
 *
 * PHONE + EMAIL ONLY, namespaced exactly as the app writes them on delete:
 *   * `phone:<last 10 digits>` — the same last-10 match key, so a raw AddressBook format ("(604)
 *     555-1234") matches the E.164 value the app stored. Fewer than 7 digits is too short to trust and
 *     yields NO key: that mirrors dunbar-app's `phoneKey`, which returns '' below 7 digits, whereas the
 *     shared helper's `phoneMatchKey` has no such floor — hence the explicit length guard here.
 *   * `email:<trimmed + lowercased>`
 * A bare `name:` key is DELIBERATELY excluded — names are not unique, so blocking on one would
 * collaterally refuse a DIFFERENT person who happens to share it. The `namesrc:<name>@<source>`
 * composite does not apply either: it exists only for the name-keyed Meta archives (Instagram /
 * Messenger / Facebook), never for macOS AddressBook.
 *
 * EVERY phone/email on the record is keyed, not just the primary the write would carry — the identity
 * the user deleted may well be the contact's second number or their email.
 *
 * @param {{ phones?:string[], emails?:string[] }} record  a normalized contact record
 * @returns {string[]} de-duped suppression keys
 */
function contactSuppressionKeys(record) {
  const r = record || {};
  const keys = new Set();
  for (const phone of Array.isArray(r.phones) ? r.phones : []) {
    if (phone == null) continue;
    const pk = phoneMatchKey(String(phone));
    if (pk.length >= 7) keys.add(`phone:${pk}`);
  }
  for (const email of Array.isArray(r.emails) ? r.emails : []) {
    if (email == null) continue;
    const normalized = normalizeEmail(String(email));
    if (normalized) keys.add(`email:${normalized}`);
  }
  return [...keys];
}

/**
 * True when the user permanently deleted an identity this contact carries — i.e. any of its strong
 * keys is in `suppressed` (the `suppressed_identities` key set). The desktop mirror of dunbar-app's
 * `anyImportKeySuppressed`. An empty set is always false (nothing was ever deleted).
 */
function isContactSuppressed(record, suppressed) {
  if (!(suppressed instanceof Set) || suppressed.size === 0) return false;
  return contactSuppressionKeys(record).some((k) => suppressed.has(k));
}

// ── Real read path (lazy — opens the source DB read-only via better-sqlite3) ──────────────────────

/**
 * Build the production readers over the real source DBs. `openReadonly` (and thus better-sqlite3) is
 * LAZILY required so importing this module under `node --test` never loads the native addon. A missing
 * source file → empty read (never throws); a genuine open/read failure soft-fails to empty too so one
 * flaky source can't wedge the poll (it retries next pass).
 */
function makeReaders({
  chatDbPath = DEFAULT_CHAT_DB,
  whatsappDbPath = DEFAULT_WHATSAPP_DB,
  callHistoryDbPath = DEFAULT_CALL_HISTORY_DB,
  log,
} = {}) {
  const dbPaths = {
    imessage: chatDbPath,
    whatsapp: whatsappDbPath,
    callhistory: callHistoryDbPath,
  };
  const dbPathFor = (source) => dbPaths[source] || null;
  const warn = typeof log === 'function' ? log : () => {};

  function withDb(source, fn) {
    const cfg = SOURCE_BUILDERS[source];
    if (!cfg) return null;
    const dbPath = dbPathFor(source);
    if (!dbPath || !fs.existsSync(dbPath)) return null; // source not present (app not installed / no data)
    // eslint-disable-next-line global-require
    const { openReadonly } = require('dunbar-app/src/sqlite');
    let db;
    try {
      db = openReadonly(dbPath);
    } catch (err) {
      warn(`[self-update] ${source}: open failed — ${err && err.message ? err.message : String(err)}`);
      return null;
    }
    try {
      return fn(db, cfg);
    } catch (err) {
      warn(`[self-update] ${source}: read failed — ${err && err.message ? err.message : String(err)}`);
      return null;
    } finally {
      db.close();
    }
  }

  return {
    /** NEW normalized rows for `source` with rowid > `since` (empty on any miss). */
    readNewRows(source, since, cap = INCREMENTAL_CAP) {
      const rows = withDb(source, (db, cfg) =>
        db.prepare(cfg.incremental(since, cap)).all().map(cfg.normalizeRow),
      );
      return rows || [];
    },
    /** Current high-water rowid for `source`, or null (empty DB / missing / read failure). */
    readMaxRowId(source) {
      const res = withDb(source, (db, cfg) => db.prepare(cfg.max()).get());
      const value = res && res.max_rowid != null ? Number(res.max_rowid) : null;
      return Number.isFinite(value) ? value : null;
    },
  };
}

/**
 * Build the production Contacts reader. It REUSES the helper's AddressBook access wholesale — the same
 * discovery (`addressbookDbPaths`) + per-DB record read + blob-parsing (`collectAddressBookRecords`)
 * the merge-time resolver and CSV import use — so we don't reinvent AddressBook access or its schema
 * assumptions; we only normalize the records for fingerprinting (no `sips` photo work, so it stays
 * cheap enough to run every pass). The helper is LAZILY required so importing this module under
 * `node --test` never loads better-sqlite3's native addon. Any failure (no Full Disk Access, unexpected
 * schema) soft-fails to [] so a flaky read can't wedge the poll — it just retries next pass.
 */
function makeContactsReader({ log, whatsappDbPath = DEFAULT_WHATSAPP_DB } = {}) {
  const warn = typeof log === 'function' ? log : () => {};
  return {
    /** Current AddressBook contacts as normalized records `{ key, name, phones, emails, hasPhoto }`. */
    readContacts() {
      try {
        // eslint-disable-next-line global-require
        const { collectAddressBookRecords, addressbookDbPaths, contactPhotoContentKey } = require('dunbar-app/src/contacts');
        const byKey = new Map();
        for (const dbPath of addressbookDbPaths()) {
          try {
            collectAddressBookRecords(dbPath, byKey);
          } catch (err) {
            warn(`[self-update] contacts: read failed for ${dbPath} — ${err && err.message ? err.message : String(err)}`);
          }
        }
        const raws = [...byKey.values()];
        // WhatsApp FALLBACK avatars: for cards WITHOUT an AddressBook likeness, resolve a WhatsApp
        // profile-photo file by the card's phone(s). Guarded so a missing/locked WhatsApp store degrades
        // to today's behavior (no fallback). This is the "normal photo path now consults WhatsApp".
        const waFallback = buildWhatsAppFallbackIndex(raws, whatsappDbPath, warn);
        const out = [];
        for (const raw of raws) {
          // Compute the cheap photo content key HERE (helper already required) so the pure
          // normalizeContactRecord stays node --test-safe; it drives photo-change detection without a
          // full image read (inline bytes are hashed; an external poster is keyed off a single stat).
          const opts = { photoKey: contactPhotoContentKey(raw.photoBlob) };
          if (raw.photoBlob == null && waFallback && waFallback.size > 0) {
            const file = resolveWhatsAppFallbackForRecord(raw, waFallback);
            // The WhatsApp thumb is an external FILE PATH — key it off path:size:mtime via the same
            // cheap stat helper, and encode it lazily (only when the key moves) exactly like an
            // AddressBook 0x02 external poster.
            if (file) opts.fallbackPhoto = { source: file, key: contactPhotoContentKey(file) };
          }
          const record = normalizeContactRecord(raw, opts);
          if (record) out.push(record);
        }
        return out;
      } catch (err) {
        warn(`[self-update] contacts: reader unavailable — ${err && err.message ? err.message : String(err)}`);
        return [];
      }
    },
  };
}

/**
 * Best-effort `phoneMatchKey → WhatsApp thumbnail file path` index for the AddressBook cards that have
 * NO likeness of their own (only those phones are looked up, to bound the work). Lazily requires the
 * helper's WhatsApp reader (so importing this module under `node --test` never loads better-sqlite3)
 * and returns null on ANY failure (WhatsApp not installed / store unreadable) so the fallback simply
 * doesn't apply — never throwing out of the reader.
 */
function buildWhatsAppFallbackIndex(rawRecords, whatsappDbPath, warn) {
  try {
    const phones = [];
    for (const raw of rawRecords || []) {
      if (!raw || raw.photoBlob != null) continue; // a card with its own photo needs no fallback
      const list = raw.phones instanceof Set ? raw.phones : Array.isArray(raw.phones) ? raw.phones : [];
      for (const p of list) {
        if (p) phones.push(String(p));
      }
    }
    if (phones.length === 0) return null;
    // eslint-disable-next-line global-require
    const { buildWhatsAppPhotoPathIndex } = require('dunbar-app/src/sources/whatsapp');
    return buildWhatsAppPhotoPathIndex(phones, { chatDbPath: whatsappDbPath });
  } catch (err) {
    if (typeof warn === 'function') {
      warn(`[self-update] contacts: whatsapp photo index unavailable — ${err && err.message ? err.message : String(err)}`);
    }
    return null;
  }
}

/** The WhatsApp thumbnail file for a card's first matching phone (by phoneMatchKey), or null. */
function resolveWhatsAppFallbackForRecord(raw, waPathByPhoneKey) {
  const list = raw.phones instanceof Set ? raw.phones : Array.isArray(raw.phones) ? raw.phones : [];
  for (const p of list) {
    const key = phoneMatchKey(String(p || ''));
    if (key && waPathByPhoneKey.has(key)) return waPathByPhoneKey.get(key);
  }
  return null;
}

// ── Poll runner (Electron-free, fully injectable) ─────────────────────────────────────────────────

/**
 * Create the poll runner. All I/O is injected so this unit-tests without Electron or a real DB.
 *
 * @param {object} o
 * @param {object} o.appdb           lib/appdb (getSourceCursor/setSourceCursor/recordDerivedTouchpoint/
 *                                   listContactsForSearch/listSuppressedKeys)
 * @param {(fn:Function)=>Promise} o.runExclusive  lib/writeQueue.runExclusive (serializes writes)
 * @param {(source,since,cap)=>Array} o.readNewRows
 * @param {(source)=>number|null} o.readMaxRowId
 * @param {()=>Array} [o.readContacts]  current normalized AddressBook contacts (Contacts source)
 * @param {(op:'create'|'update', input:object)=>Promise<{ok:boolean}>} [o.writeContact]  app-view
 *        write bridge (mcpWriteBridge.forwardWrite). Already self-serialized under the writeQueue
 *        mutex, so the Contacts pass must NOT wrap it in another runExclusive (the mutex isn't reentrant).
 * @param {string[]} [o.sources]     which sources to mine (default ACTIVE_SOURCES)
 * @param {(msg:string)=>void} [o.log]
 */
function createPollRunner({ appdb, runExclusive, readNewRows, readMaxRowId, readContacts, writeContact, encodePhoto, writeContactPhoto, sources, log }) {
  const active = Array.isArray(sources) && sources.length ? sources : ACTIVE_SOURCES;
  const warn = typeof log === 'function' ? log : () => {};

  let inFlight = null; // Promise while a runAll is executing (single global in-flight guard).
  let pendingReason = null; // a trigger that arrived mid-run → coalesced into ONE re-run.

  /** Parse a stored cursor string to an integer rowid, or null when unset/unparseable (first run). */
  function parseCursor(source) {
    const raw = appdb.getSourceCursor(source);
    if (raw == null || raw === '') return null;
    const n = parseInt(raw, 10);
    return Number.isFinite(n) ? n : null;
  }

  /** Dispatch a pass to the source's mechanism: Contacts uses fingerprint-diff, the rest use rowid. */
  function runPass(source) {
    return source === 'contacts' ? runContactsPass() : runMessagePass(source);
  }

  /**
   * Run ONE incremental pass for a rowid-cursored message `source`. First run (no cursor) SEEDS the
   * cursor to the current high-water rowid and derives nothing — so we only ever mine interactions that
   * arrive AFTER the feature is live, never a heavy historical backfill that would duplicate the import
   * touchpoints.
   * @returns {Promise<{ source, seeded?, newRows, applied, cursor }>}
   */
  async function runMessagePass(source) {
    const since = parseCursor(source);

    if (since === null) {
      const maxRowId = readMaxRowId(source);
      const seed = Number.isFinite(maxRowId) ? maxRowId : 0;
      await runExclusive(() => appdb.setSourceCursor(source, seed));
      return { source, seeded: true, newRows: 0, applied: 0, cursor: seed };
    }

    const rows = readNewRows(source, since, INCREMENTAL_CAP);
    if (!rows || rows.length === 0) {
      return { source, seeded: false, newRows: 0, applied: 0, cursor: since };
    }

    // Read the friend index right before applying so it reflects the current DB (cheap, read-only).
    const handleIndex = buildHandleIndex(appdb.listContactsForSearch());
    const { touchpoints, maxRowId } = deriveTouchpoints({ source, rows, handleIndex });
    const nextCursor = maxRowId === null ? since : maxRowId;

    // Serialize the whole apply (touchpoint inserts + cursor advance) under the writeQueue mutex so it
    // can never interleave with a hydrateFromBytes swapping the live DB handle mid-apply.
    const applied = await runExclusive(() => {
      let n = 0;
      for (const tp of touchpoints) {
        const res = appdb.recordDerivedTouchpoint(tp);
        if (res && res.inserted) n += 1;
      }
      appdb.setSourceCursor(source, nextCursor);
      return n;
    });

    if (applied > 0) warn(`[self-update] ${source}: +${applied} interaction(s) (cursor→${nextCursor})`);
    return { source, seeded: false, newRows: rows.length, applied, cursor: nextCursor };
  }

  /**
   * Run ONE Contacts pass via fingerprint diff (there is no rowid cursor). We reuse the source_cursors
   * row for 'contacts' purely as a SEED FLAG (its value is the seed timestamp, never a rowid).
   *
   * FIRST RUN (no seed flag): fingerprint every existing contact and store them, set the seed flag, and
   * emit NOTHING. This mirrors the iMessage "seed the cursor, derive nothing on first run" decision — it
   * stops the first poll from trying to (re-)create the user's entire, already-synced address book as a
   * giant backfill storm. We only mark seeded once we've ACTUALLY read contacts (skip on an empty read,
   * e.g. Full Disk Access not yet granted), so a later grant seeds against the real set instead of
   * mistaking every contact for brand-new.
   *
   * LATER PASSES: diff current fingerprints against the stored ones → new + edited contacts, route each
   * through the app-view write bridge (new/unmatched → create, matched-to-a-friend → fill-empty update
   * so we never duplicate an existing friend), and advance the stored fingerprint ONLY for contacts
   * whose bridge write succeeded (a failed/unavailable bridge just retries next pass) — plus the two
   * cases we deliberately SKIP-AND-ADVANCE so they aren't retried forever: a create with no name, and a
   * create for an identity the user permanently deleted (see the tombstone section above).
   *
   * @returns {Promise<{ source:'contacts', seeded:boolean, newContacts:number, editedContacts:number,
   *                     applied:number, suppressedSkipped:number }>}
   */
  async function runContactsPass() {
    if (typeof readContacts !== 'function') {
      return { source: 'contacts', seeded: false, newContacts: 0, editedContacts: 0, applied: 0, suppressedSkipped: 0 };
    }

    const seedFlag = appdb.getSourceCursor('contacts');
    const firstRun = seedFlag == null || seedFlag === '';

    const current = readContacts().map((r) => ({ ...r, fingerprint: contactFingerprint(r) }));

    if (firstRun) {
      // Don't mark seeded on an empty read (likely no Full Disk Access) — stay first-run until we can
      // actually enumerate contacts, so we never later treat the whole address book as new.
      if (current.length === 0) {
        return { source: 'contacts', seeded: false, newContacts: 0, editedContacts: 0, applied: 0, suppressedSkipped: 0 };
      }
      await runExclusive(() => {
        appdb.setContactFingerprints(current.map((c) => ({ contactKey: c.key, fingerprint: c.fingerprint })));
        appdb.setSourceCursor('contacts', Date.now());
      });
      warn(`[self-update] contacts: seeded ${current.length} fingerprint(s) (no backfill)`);
      // Seed the photo sidecars too (no writes) so the very first real photo CHANGE — not the initial
      // state — is what later surfaces as a friend update.
      const photo = await runContactsPhotoPass(current);
      return { source: 'contacts', seeded: true, newContacts: 0, editedContacts: 0, applied: 0, suppressedSkipped: 0, ...photo };
    }

    // A read that comes back empty on a NON-first pass is treated as a transient miss (don't diff — that
    // would spuriously report zero and, worse, could look like everything was deleted). Just no-op.
    if (current.length === 0) {
      return { source: 'contacts', seeded: false, newContacts: 0, editedContacts: 0, applied: 0, suppressedSkipped: 0 };
    }

    const stored = new Map(appdb.listContactFingerprints().map((r) => [r.contact_key, r.fingerprint]));
    const diffed = diffContacts({ current, stored });
    const { editedContacts } = diffed;
    // A source DB that dumped a bulk load of never-seen keys into this pass is adopted as a BASELINE
    // (fingerprints stored, nothing created) rather than imported — see CONTACTS_BULK_NEW_LIMIT.
    const { newContacts, bulkSeeded } = partitionBulkNewContacts(diffed.newContacts);
    if (bulkSeeded.length > 0) {
      await runExclusive(() =>
        appdb.setContactFingerprints(
          bulkSeeded.map((c) => ({ contactKey: c.key, fingerprint: c.fingerprint })),
        ),
      );
      warn(
        `[self-update] contacts: seeded ${bulkSeeded.length} fingerprint(s) from a bulk address-book ` +
          `change (no backfill — over ${CONTACTS_BULK_NEW_LIMIT} new cards from one source)`,
      );
    }
    if (newContacts.length === 0 && editedContacts.length === 0) {
      // No name/phone/email/presence change — but a friend's photo may still have been SWAPPED in
      // place (same presence), which the main fingerprint can't see. Always run the photo sub-pass.
      const photoOnly = await runContactsPhotoPass(current);
      return {
        source: 'contacts',
        seeded: false,
        newContacts: 0,
        editedContacts: 0,
        applied: 0,
        suppressedSkipped: 0,
        bulkSeeded: bulkSeeded.length,
        ...photoOnly,
      };
    }

    // Friend index reflects the current DB (cheap, read-only) so the create-vs-update dedupe decision is
    // made against the live set of friends. The SAME snapshot backs the name index used to dedupe
    // emailless/phoneless contacts, so a name-only card that already exists is never re-created.
    const existingFriends = appdb.listContactsForSearch();
    const handleIndex = buildHandleIndex(existingFriends);
    const nameIndex = buildContactNameIndex(existingFriends);
    // The user's deletion tombstones, read once per pass (small table, read-only).
    const suppressed = readSuppressedKeys();

    let pending = []; // { contactKey, fingerprint } settled this pass, awaiting the next flush
    // Flush settled fingerprints as we go (see FINGERPRINT_FLUSH_BATCH) so an interrupted pass keeps
    // the ground it covered instead of re-diffing every contact on the next launch.
    const flush = async (force = false) => {
      if (pending.length === 0 || (!force && pending.length < FINGERPRINT_FLUSH_BATCH)) return;
      const batch = pending;
      pending = [];
      await runExclusive(() => appdb.setContactFingerprints(batch));
    };
    let applied = 0;
    let suppressedSkipped = 0;
    for (const record of [...newContacts, ...editedContacts]) {
      const { op, input } = buildContactWrite(record, handleIndex, { nameIndex });
      // AN AUTOMATED IMPORT RESPECTS A TOMBSTONE. This contact resolved to no VISIBLE friend, but one of
      // its strong identities is on the permanently-deleted list — so the "new contact" is really a
      // person the user removed, still sitting in their address book. Creating them would route through
      // the app's explicit-add path and RESURRECT them (see the section comment above). Skip the write,
      // but DO advance the fingerprint: otherwise every later pass re-diffs and re-attempts the same
      // contact forever (a hot loop against the write bridge).
      if (op === 'create' && isContactSuppressed(record, suppressed)) {
        pending.push({ contactKey: record.key, fingerprint: record.fingerprint });
        suppressedSkipped += 1;
        await flush();
        continue;
      }
      // Skip a create with no name (createFriend would reject it) but still advance its fingerprint so
      // we don't re-attempt it every pass.
      if (op === 'create' && !input.name) {
        pending.push({ contactKey: record.key, fingerprint: record.fingerprint });
        await flush();
        continue;
      }
      let res;
      try {
        // NOTE: writeContact (mcpWriteBridge.forwardWrite) already runs under the writeQueue mutex, so
        // we deliberately do NOT wrap it in runExclusive here (the mutex is not reentrant).
        res = await writeContact(op, input);
      } catch (err) {
        warn(`[self-update] contacts: ${op} failed — ${err && err.message ? err.message : String(err)}`);
        res = null;
      }
      if (res && res.ok) {
        // A person created DURING this pass is in NEITHER index (both are built once, before the
        // loop), so a second card for the same person — two cards split across accounts, sharing a
        // name or a handle — used to create a duplicate within the very same pass. Register the create
        // in both indexes so the rest of the pass dedupes against it exactly as the next pass would.
        if (op === 'create' && res.id) {
          const nameKey = contactNameKey(input.name);
          if (nameKey && !nameIndex.has(nameKey)) nameIndex.set(nameKey, res.id);
          for (const value of [input.phone, input.email]) {
            const key = handleKey(value);
            if (key && !handleIndex.has(key)) handleIndex.set(key, res.id);
          }
        }
        pending.push({ contactKey: record.key, fingerprint: record.fingerprint });
        applied += 1;
      }
      await flush();
    }

    await flush(true);

    if (applied > 0) {
      warn(
        `[self-update] contacts: +${newContacts.length} new / ~${editedContacts.length} edited ` +
          `(${applied} applied via bridge)`,
      );
    }
    if (suppressedSkipped > 0) {
      warn(`[self-update] contacts: ${suppressedSkipped} skipped — permanently deleted by the user`);
    }
    // Photo changes are orthogonal to name/phone/email edits — run the sub-pass on every normal pass.
    const photo = await runContactsPhotoPass(current);
    return {
      source: 'contacts',
      seeded: false,
      newContacts: newContacts.length,
      editedContacts: editedContacts.length,
      applied,
      suppressedSkipped,
      bulkSeeded: bulkSeeded.length,
      ...photo,
    };
  }

  /**
   * The `suppressed_identities` key set for this pass. Soft-fails to an EMPTY set when appdb can't
   * supply one (an older injected appdb in a test, or a read failure) — fail-open is the right
   * direction here: a hard failure would block every genuinely-new contact from ever being created,
   * which is worse than the tombstone leak it would prevent. Logged so it isn't silent.
   */
  function readSuppressedKeys() {
    if (typeof appdb.listSuppressedKeys !== 'function') return new Set();
    try {
      return new Set(appdb.listSuppressedKeys());
    } catch (err) {
      warn(
        `[self-update] contacts: suppression read failed — ${err && err.message ? err.message : String(err)}`,
      );
      return new Set();
    }
  }

  /**
   * CAPABILITY A — contact photo / poster CHANGE → friend update.
   *
   * Detects when a matched friend's Apple Contacts photo/poster actually changed (or a new photo
   * appeared) and forwards the newly-encoded avatar to the app, where it's written AND stamps
   * `people.info_updated_at` so it surfaces as an Assistant "New and Updated" friend update.
   *
   * Cheap + storm-free by design:
   *   * each contact's likeness is tracked as a `<key>#photo` content key in a sidecar
   *     contact_fingerprints row, computed every pass WITHOUT reading the image bytes;
   *   * the first time we see a contact's photo we SEED the sidecar and emit nothing (so a rollout /
   *     format change never flags the whole address book);
   *   * we only READ + ENCODE the image (via the injected `encodePhoto`, backed by the helper's
   *     size-capped, HEIC-safe `sips` thumbnailer) when the key MOVED — and only push it to the app
   *     for a contact that already matches a friend (a brand-new contact is handled by the create path);
   *   * a photo REMOVAL never clears the stored picture (could be user-set/imported) — we just advance
   *     the tracked key;
   *   * the sidecar advances only after a successful bridge write, so a failure just retries next pass
   *     (idempotent — an unchanged photo is never re-sent).
   *
   * @returns {Promise<{ photosSeeded:number, photosApplied:number }>}
   */
  async function runContactsPhotoPass(current) {
    // Only active when both photo seams are wired (production). Unit tests that don't inject them keep
    // the legacy contacts-pass behavior untouched.
    if (typeof encodePhoto !== 'function' || typeof writeContactPhoto !== 'function') {
      return { photosSeeded: 0, photosApplied: 0 };
    }

    const storedPhoto = new Map(
      appdb
        .listContactFingerprints()
        .filter((r) => typeof r.contact_key === 'string' && r.contact_key.endsWith(PHOTO_FINGERPRINT_SUFFIX))
        .map((r) => [r.contact_key, r.fingerprint]),
    );
    const friends = appdb.listContactsForSearch();
    const handleIndex = buildHandleIndex(friends);
    // Friends that ALREADY have a renderable photo — a WhatsApp fallback must never overwrite one (an
    // AddressBook likeness always wins). listContactsForSearch resolves `photoUri` only when the person
    // has a usable stored avatar, so its presence is the no-clobber signal.
    const photoedIds = new Set();
    for (const f of Array.isArray(friends) ? friends : []) {
      if (f && f.personId && f.photoUri) photoedIds.add(f.personId);
    }

    const seeds = []; // sidecars seen for the first time → seed silently (no write, no stamp)
    const advanced = []; // sidecars to move forward (after a write, a skip we won't retry, or a removal)
    let photosApplied = 0;

    for (const record of current) {
      const sidecarKey = `${record.key}${PHOTO_FINGERPRINT_SUFFIX}`;
      const photoKey = typeof record.photoKey === 'string' ? record.photoKey : '';

      if (!storedPhoto.has(sidecarKey)) {
        seeds.push({ contactKey: sidecarKey, fingerprint: photoKey });
        continue;
      }
      if (photoKey === storedPhoto.get(sidecarKey)) continue; // unchanged likeness → nothing to do

      // The photo changed. Only forward it for a contact we already track as a friend; otherwise just
      // remember the new key (the create path owns brand-new contacts).
      const personId = resolveContactPersonId(record, handleIndex);
      if (!personId || !photoKey) {
        // Not a known friend yet, OR the photo was removed (don't destroy the stored picture).
        advanced.push({ contactKey: sidecarKey, fingerprint: photoKey });
        continue;
      }

      // A WhatsApp fallback avatar is strictly FILL-EMPTY: if the friend already has a photo (an
      // AddressBook likeness, a phone-set poster, or a prior import), never overwrite it. Advance the
      // sidecar so we stop reconsidering this fallback, but write nothing.
      if (record.photoIsWhatsAppFallback && photoedIds.has(personId)) {
        advanced.push({ contactKey: sidecarKey, fingerprint: photoKey });
        continue;
      }

      let dataUri = '';
      try {
        dataUri = encodePhoto(record) || '';
      } catch (err) {
        warn(`[self-update] contacts: photo encode failed — ${err && err.message ? err.message : String(err)}`);
      }
      if (!dataUri) continue; // couldn't render (e.g. sips failed) → leave sidecar so we retry next pass
      if (Buffer.byteLength(dataUri, 'utf8') > PHOTO_MAX_DATA_URI_BYTES) {
        // Pathologically large encode → skip AND advance so we don't re-encode it forever.
        advanced.push({ contactKey: sidecarKey, fingerprint: photoKey });
        continue;
      }

      let res;
      try {
        // Runs under the writeQueue mutex already (mcpWriteBridge.forwardWrite) — do NOT wrap here.
        res = await writeContactPhoto(personId, dataUri);
      } catch (err) {
        warn(`[self-update] contacts: photo update failed — ${err && err.message ? err.message : String(err)}`);
        res = null;
      }
      if (res && res.ok) {
        advanced.push({ contactKey: sidecarKey, fingerprint: photoKey });
        photosApplied += 1;
      }
    }

    if (seeds.length > 0) await runExclusive(() => appdb.setContactFingerprints(seeds));
    if (advanced.length > 0) await runExclusive(() => appdb.setContactFingerprints(advanced));
    if (photosApplied > 0) warn(`[self-update] contacts: +${photosApplied} photo update(s) via bridge`);
    return { photosSeeded: seeds.length, photosApplied };
  }

  /** Run every active source once, sequentially. Coalesces overlapping triggers into one re-run. */
  function runAll(reason = 'manual') {
    if (inFlight) {
      pendingReason = reason; // a run is already going — remember to sweep once more after it.
      return inFlight;
    }
    inFlight = (async () => {
      const results = [];
      for (const source of active) {
        try {
          results.push(await runPass(source));
        } catch (err) {
          warn(`[self-update] ${source}: pass failed — ${err && err.message ? err.message : String(err)}`);
          results.push({ source, error: true });
        }
      }
      return results;
    })();
    inFlight
      .catch(() => {})
      .then(() => {
        inFlight = null;
        if (pendingReason !== null) {
          const next = pendingReason;
          pendingReason = null;
          runAll(next);
        }
      });
    return inFlight;
  }

  return {
    runPass,
    runAll,
    /** True while a pass is executing (in-flight guard state — for diagnostics/tests). */
    isRunning: () => inFlight !== null,
    sources: active,
  };
}

// ── Electron cadence wiring (thin; lazy-requires electron) ─────────────────────────────────────────

/**
 * Wire the self-update poll to Electron's cadence: run on launch, on window focus, on system wake
 * (powerMonitor 'resume'), on a light ~20 min timer, and on a debounced chat.db-wal file change. Every
 * trigger routes through the runner's single in-flight guard, so passes never overlap and a pass with
 * no new rows is a cheap no-op. `electron` is required lazily so this module stays importable under
 * plain `node --test`.
 *
 * @param {object} opts
 * @param {object} opts.appdb                     lib/appdb module
 * @param {string} [opts.chatDbPath]              override the Messages chat.db path (tests)
 * @param {string} [opts.whatsappDbPath]          override the WhatsApp store path (tests)
 * @param {number} [opts.intervalMs]              incremental timer period (default 20 min)
 * @param {number} [opts.walDebounceMs]           chat.db-wal debounce (default 30 s)
 * @param {(msg:string)=>void} [opts.log]
 * @returns {{ runner: object, trigger: (reason:string)=>void, dispose: () => void }}
 */
function initSelfUpdatePoll(opts) {
  const { app, powerMonitor } = require('electron');
  const { runExclusive } = require('./writeQueue');
  const chatDbPath = opts.chatDbPath || DEFAULT_CHAT_DB;
  const whatsappDbPath = opts.whatsappDbPath || DEFAULT_WHATSAPP_DB;
  const callHistoryDbPath = opts.callHistoryDbPath || DEFAULT_CALL_HISTORY_DB;
  const intervalMs = Number.isFinite(opts.intervalMs) ? opts.intervalMs : DEFAULT_INTERVAL_MS;
  const walDebounceMs = Number.isFinite(opts.walDebounceMs) ? opts.walDebounceMs : DEFAULT_WAL_DEBOUNCE_MS;
  const log = typeof opts.log === 'function' ? opts.log : (msg) => console.log(msg);

  const readers = makeReaders({ chatDbPath, whatsappDbPath, callHistoryDbPath, log });
  // The Contacts reader also consults WhatsApp for FALLBACK avatars on photoless cards, so it needs the
  // same WhatsApp store path the message reader uses.
  const contactsReader = makeContactsReader({ log, whatsappDbPath });
  // New/edited contacts go through the SAME app-view repository write bridge friends use, so identity
  // normalization + dedupe invariants hold. forwardWrite already serializes under the writeQueue mutex.
  const { forwardWrite } = require('./mcpWriteBridge');
  const runner = createPollRunner({
    appdb: opts.appdb,
    runExclusive,
    readNewRows: readers.readNewRows,
    readMaxRowId: readers.readMaxRowId,
    readContacts: contactsReader.readContacts,
    writeContact: (op, input) => forwardWrite(op, input),
    // CAPABILITY A photo seams. encodePhoto turns a changed contact's blob into a small, size-capped,
    // HEIC-safe JPEG `data:` URI via the helper's `sips` thumbnailer (only invoked for photos that
    // actually changed). writeContactPhoto forwards it through the SAME write bridge, where the app
    // writes the photo AND stamps info_updated_at so it surfaces as a "New and Updated" friend update.
    encodePhoto: (record) => {
      // eslint-disable-next-line global-require
      const { contactPhotoDataUri } = require('dunbar-app/src/contacts');
      return contactPhotoDataUri({ photoBlob: record.photoSource }) || '';
    },
    writeContactPhoto: (personId, photo) => forwardWrite('applyContactPhoto', { id: personId, photo }),
    log,
  });

  const trigger = (reason) => {
    try {
      runner.runAll(reason);
    } catch (err) {
      log(`[self-update] trigger(${reason}) failed — ${err && err.message ? err.message : String(err)}`);
    }
  };

  // 1) Launch: prime the cursors (and mine anything since a prior seed) right away.
  trigger('launch');

  // 2) Light incremental timer (~20 min) while running.
  const timer = setInterval(() => trigger('interval'), intervalMs);
  if (typeof timer.unref === 'function') timer.unref();

  // 3) Window focus.
  const onFocus = () => trigger('focus');
  if (app && typeof app.on === 'function') app.on('browser-window-focus', onFocus);

  // 4) System wake.
  const onResume = () => trigger('resume');
  if (powerMonitor && typeof powerMonitor.on === 'function') powerMonitor.on('resume', onResume);

  // 5) Nicer option: watch the message + call-history WAL files for writes and run a debounced pass
  //    (~30 s) for near-real-time. Each WAL churns on a new message/call; a shared debounce coalesces a
  //    burst (across any watched source) into a single cheap pass. chat.db-wal → near-real-time texts;
  //    CallHistory.storedata-wal → near-real-time call anchoring.
  const walWatchers = [];
  let walTimer = null;
  const watchWal = (walPath, reason) => {
    try {
      if (!fs.existsSync(walPath)) return;
      const watcher = fs.watch(walPath, () => {
        if (walTimer) clearTimeout(walTimer);
        walTimer = setTimeout(() => {
          walTimer = null;
          trigger(reason);
        }, walDebounceMs);
      });
      walWatchers.push(watcher);
    } catch (err) {
      log(`[self-update] ${reason} watch unavailable — ${err && err.message ? err.message : String(err)}`);
    }
  };
  watchWal(`${chatDbPath}-wal`, 'chatdb-wal');
  watchWal(`${callHistoryDbPath}-wal`, 'callhistory-wal');

  return {
    runner,
    trigger,
    dispose() {
      clearInterval(timer);
      if (walTimer) clearTimeout(walTimer);
      for (const watcher of walWatchers) {
        try {
          watcher.close();
        } catch {
          // already closed
        }
      }
      walWatchers.length = 0;
      if (app && typeof app.removeListener === 'function') app.removeListener('browser-window-focus', onFocus);
      if (powerMonitor && typeof powerMonitor.removeListener === 'function') {
        powerMonitor.removeListener('resume', onResume);
      }
    },
  };
}

module.exports = {
  // constants
  DEFAULT_CHAT_DB,
  DEFAULT_WHATSAPP_DB,
  DEFAULT_CALL_HISTORY_DB,
  INCREMENTAL_CAP,
  DEFAULT_INTERVAL_MS,
  DEFAULT_WAL_DEBOUNCE_MS,
  CONTACTS_BULK_NEW_LIMIT,
  FINGERPRINT_FLUSH_BATCH,
  ACTIVE_SOURCES,
  SOURCE_BUILDERS,
  // pure builders / helpers
  buildImessageIncrementalQuery,
  buildImessageMaxQuery,
  buildWhatsappIncrementalQuery,
  buildWhatsappMaxQuery,
  buildHandleIndex,
  handleKey,
  resolvePersonId,
  deriveTouchpoints,
  macSecondsToMs,
  // contacts change-detection helpers (pure)
  normalizeContactRecord,
  contactFingerprint,
  diffContacts,
  resolveContactPersonId,
  contactSourceKey,
  contactNameKey,
  partitionBulkNewContacts,
  buildContactNameIndex,
  buildContactWrite,
  contactSuppressionKeys,
  isContactSuppressed,
  // readers + runner + wiring
  makeReaders,
  makeContactsReader,
  resolveWhatsAppFallbackForRecord,
  createPollRunner,
  initSelfUpdatePoll,
};
