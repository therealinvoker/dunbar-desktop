'use strict';

// APPLE MAIL CANDIDATE PRODUCER: turns the local Apple Mail store (`~/Library/Mail`) into bounded,
// source-tagged extraction candidates for the Assistant — the SAME output shape as the iMessage /
// WhatsApp producers, but `source:'email'`.
//
// Read path (see lib/mailStore.js + lib/mailEmlx.js):
//   * locate the active `~/Library/Mail/V<n>` (version drifts by macOS — never hardcode V10),
//   * use the `Envelope Index` SQLite (read-only via the shared openReadonly seam) to SELECT
//     candidate messages efficiently — recent-window + mailbox metadata — instead of blindly
//     parsing every file,
//   * resolve each selected `messages.ROWID` to its on-disk `<ROWID>.emlx` body (filename == ROWID)
//     and parse it with the pure-JS `.emlx`/MIME extractor,
//   * SKIP `.partial.emlx` (header-only, no body),
//   * drop bulk/marketing mail (List-Unsubscribe / Precedence: bulk / auto-submitted) so newsletters
//     that trip the keyword filter never reach the model,
//   * apply the EXISTING family/birthday `KEYWORD_RE` pre-filter BEFORE the model (same as the other
//     producers) so only a small fraction is extracted.
//
// SOFT-FAIL contract (mirrors chatdbCandidates): no Mail store (Mail.app unused) → `[]` (never
// throws). Present-but-unopenable Envelope Index (e.g. Full Disk Access revoked) → THROW, so the
// run surfaces a real error rather than a misleading "0 results". A malformed individual `.emlx`
// is skipped, never thrown.
//
// Side-effect-free/independent at import time: `scanCandidates()` lazily requires the sqlite seam so
// importing this module (e.g. from tests) never loads the native addon or touches the real store.

const fs = require('node:fs');

const { matchesKeywords } = require('./chatdbCandidates');
const { isDunbarOutreach } = require('./dunbarOutreach');
const { parseEmlx } = require('./mailEmlx');
const {
  DEFAULT_MAIL_ROOT,
  findActiveVersionDir,
  accountFolders,
  indexAccountEmlx,
  accountUuidFromUrl,
  isExcludedMailbox,
  isAllMail,
  isSentMailbox,
} = require('./mailStore');

// Bound the text handed to the on-device model so a long HTML newsletter that survives the filters
// can't blow the per-candidate token budget. Family/birthday mentions are short and local.
const MAX_TEXT_CHARS = 4000;

/** Normalize an email for handle storage/matching (lowercase + trim), '' when not usable. */
function normEmail(raw) {
  return String(raw || '').trim().toLowerCase();
}

/** Unix epoch seconds → 'YYYY-MM-DD' (Envelope Index date_received is Unix seconds). Null when bad. */
function unixToIsoDate(sec) {
  const n = Number(sec);
  if (!Number.isFinite(n) || n <= 0) return null;
  const d = new Date(n * 1000);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString().slice(0, 10);
}

/**
 * Decide which mailbox ROWIDs to mine and which are Sent mailboxes.
 *   - EXCLUDE system/no-signal mailboxes (Spam/Trash/Drafts/Starred/Important/…).
 *   - Per account: if it has an "All Mail" mailbox (Gmail), mine ONLY All Mail (the superset — avoids
 *     duplicate work across INBOX + labels). Otherwise mine all remaining non-excluded mailboxes.
 *   - Track Sent mailbox ROWIDs (used to derive the account's own address + is_from_me).
 *
 * @param {Array<{ROWID:number|string, url:string}>} mailboxRows
 * @returns {{ includedRowIds:Set<number>, sentRowIds:Set<number>, urlById:Map<number,string> }}
 */
function selectMailboxes(mailboxRows) {
  const urlById = new Map();
  const byAccount = new Map(); // uuid -> [{ id, url }]
  const sentRowIds = new Set();

  for (const row of mailboxRows || []) {
    const id = Number(row.ROWID);
    const url = String(row.url || '');
    if (!Number.isFinite(id)) continue;
    urlById.set(id, url);
    if (isSentMailbox(url)) sentRowIds.add(id);
    if (isExcludedMailbox(url)) continue;
    const uuid = accountUuidFromUrl(url) || '(none)';
    if (!byAccount.has(uuid)) byAccount.set(uuid, []);
    byAccount.get(uuid).push({ id, url });
  }

  const includedRowIds = new Set();
  for (const boxes of byAccount.values()) {
    const allMail = boxes.filter((b) => isAllMail(b.url));
    const chosen = allMail.length ? allMail : boxes;
    for (const b of chosen) includedRowIds.add(b.id);
  }
  return { includedRowIds, sentRowIds, urlById };
}

/** Build `?,?,…` placeholders for an IN clause of length n. */
function placeholders(n) {
  return new Array(n).fill('?').join(',');
}

/**
 * Derive the set of the user's OWN email addresses: any address passed in (owner identity handles)
 * unioned with the DISTINCT senders seen in the store's Sent mailboxes (the account owners). Best
 * effort — a query hiccup just yields whatever was passed in.
 */
function deriveSelfAddresses(db, sentRowIds, extra = []) {
  const self = new Set((extra || []).map(normEmail).filter(Boolean));
  const ids = [...sentRowIds];
  if (ids.length === 0) return self;
  try {
    const rows = db
      .prepare(
        `SELECT DISTINCT a.address AS address
         FROM messages m JOIN addresses a ON m.sender = a.ROWID
         WHERE m.mailbox IN (${placeholders(ids.length)}) AND a.address IS NOT NULL`,
      )
      .all(...ids);
    for (const r of rows) {
      const e = normEmail(r.address);
      if (e) self.add(e);
    }
  } catch {
    /* best-effort — keep the passed-in set */
  }
  return self;
}

/**
 * Map a parsed `.emlx` + its Envelope Index metadata to a candidate, or null when it carries no
 * decodable text, is bulk/outreach, lacks a family/birthday keyword, or has no usable counterparty.
 *
 * @returns {{id, source:'email', text, handle, date, is_from_me}|null}
 */
function buildCandidate({ rowid, parsed, mailboxUrl, dateReceivedUnix, selfAddresses }) {
  const text = parsed && parsed.text ? String(parsed.text).trim() : '';
  if (!text) return null;
  if (parsed.bulk) return null; // newsletters/auto-mail: not relationship signal
  if (isDunbarOutreach(text)) return null;
  if (!matchesKeywords(text)) return null;

  const self = selfAddresses instanceof Set ? selfAddresses : new Set((selfAddresses || []).map(normEmail));
  const from = normEmail(parsed.from && parsed.from[0]);
  const fromIsSelf = Boolean(from && self.has(from));
  const isFromMe = isSentMailbox(mailboxUrl) || fromIsSelf ? 1 : 0;

  let handle;
  if (isFromMe) {
    const recipients = [...(parsed.to || []), ...(parsed.cc || [])].map(normEmail).filter(Boolean);
    handle = recipients.find((a) => !self.has(a)) || '';
  } else {
    handle = from;
  }
  if (!handle) return null;

  const date = unixToIsoDate(dateReceivedUnix);
  return {
    id: String(rowid),
    source: 'email',
    text: text.length > MAX_TEXT_CHARS ? text.slice(0, MAX_TEXT_CHARS) : text,
    handle,
    date,
    is_from_me: isFromMe,
  };
}

/** Merge every account folder's `.emlx` index into one { full:Map<rowid,path>, partial:Set }. */
function buildFileIndex(versionDir, fsImpl = fs) {
  const full = new Map();
  const partial = new Set();
  for (const acct of accountFolders(versionDir, fsImpl)) {
    const idx = indexAccountEmlx(acct.dir, fsImpl);
    for (const [id, p] of idx.full) full.set(id, p);
    for (const id of idx.partial) partial.add(id);
  }
  return { full, partial };
}

/**
 * Read the local Apple Mail store and return source-tagged `email` candidates, most-recent first.
 * Bounded by a time window (`since`: a Date lower bound on `date_received`, or null); `cap` defaults
 * to Infinity (no count cap). See the SOFT-FAIL contract at the top of the file.
 *
 * @param {object} [o]
 * @param {string} [o.mailRoot]        `~/Library/Mail` override (tests point at a synthetic store)
 * @param {Date|null} [o.since]        lower time bound (default null → no time bound)
 * @param {number} [o.cap]             max candidates to emit (default Infinity → no cap; bound via `since`)
 * @param {string[]} [o.selfAddresses] the user's own email addresses (owner identity) for is_from_me
 * @param {typeof fs} [o.fsImpl]       fs override (tests)
 * @param {(p:string)=>object} [o.openDb]  read handle factory (tests inject a synthetic DB)
 * @returns {Array<{id, source:'email', text, handle, date, is_from_me}>}
 */
function scanCandidates({
  mailRoot = DEFAULT_MAIL_ROOT,
  since = null,
  cap = Infinity,
  selfAddresses = [],
  fsImpl = fs,
  openDb,
} = {}) {
  const active = findActiveVersionDir(mailRoot, fsImpl);
  if (!active) return []; // Mail.app unused (no store) — soft, never throws.

  const open = openDb || ((p) => require('dunbar-app/src/sqlite').openReadonly(p));
  let db;
  try {
    db = open(active.envelopeIndexPath);
  } catch (err) {
    // The Envelope Index EXISTS (findActiveVersionDir verified it) but couldn't be opened — a genuine
    // failure (Full Disk Access revoked, locked/corrupt DB, or a native-driver ABI mismatch). Surface
    // it so the Assistant shows a real error rather than a misleading empty result.
    throw new Error(`Could not open the Mail database (Envelope Index): ${err && err.message ? err.message : String(err)}`);
  }

  try {
    const mailboxRows = db.prepare('SELECT ROWID, url FROM mailboxes').all();
    const { includedRowIds, sentRowIds, urlById } = selectMailboxes(mailboxRows);
    if (includedRowIds.size === 0) return [];

    const self = deriveSelfAddresses(db, sentRowIds, selfAddresses);
    const fileIndex = buildFileIndex(active.dir, fsImpl);

    const cutoff = since instanceof Date ? Math.floor(since.getTime() / 1000) : null;
    const includedIds = [...includedRowIds];
    const dateClause = cutoff === null ? '' : ' AND date_received >= ?';
    const sql =
      `SELECT ROWID AS rowid, mailbox, date_received AS date_received
       FROM messages
       WHERE mailbox IN (${placeholders(includedIds.length)})${dateClause}
       ORDER BY date_received DESC`;
    const args = cutoff === null ? includedIds : [...includedIds, cutoff];
    const rows = db.prepare(sql).all(...args);

    const candidates = [];
    for (const r of rows) {
      const rowid = Number(r.rowid);
      const p = fileIndex.full.get(rowid);
      if (!p) continue; // body not fully downloaded (partial) or missing — skip
      let raw;
      try {
        raw = fsImpl.readFileSync(p);
      } catch {
        continue; // vanished / unreadable single file — skip, don't fail the whole scan
      }
      const parsed = parseEmlx(raw);
      const candidate = buildCandidate({
        rowid,
        parsed,
        mailboxUrl: urlById.get(Number(r.mailbox)) || '',
        dateReceivedUnix: r.date_received,
        selfAddresses: self,
      });
      if (!candidate) continue;
      candidates.push(candidate);
      if (candidates.length >= cap) break;
    }
    return candidates;
  } finally {
    db.close();
  }
}

module.exports = {
  DEFAULT_MAIL_ROOT,
  MAX_TEXT_CHARS,
  normEmail,
  unixToIsoDate,
  selectMailboxes,
  deriveSelfAddresses,
  buildCandidate,
  buildFileIndex,
  scanCandidates,
};
