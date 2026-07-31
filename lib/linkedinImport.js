'use strict';

// LinkedIn IMPORT (via the user's own data EXPORT — NOT the LinkedIn API).
//
// WHY the export, not the API: LinkedIn's API cannot serve a consumer app's own connections or
// messages, so the only way to bring a user's LinkedIn network + message history into Dunbar is the
// personal data archive they download themselves (Settings ▸ Data privacy ▸ Get a copy of your data ▸
// the LARGER archive, so `Connections.csv`, `messages.csv` and `Profile.csv` are all present). The
// user points us at that `.zip` (or a bare `Connections.csv`) and everything is parsed locally —
// nothing is uploaded and no OAuth is involved.
//
// This module mirrors lib/selfUpdatePoll.js:
//   * Part A — CONNECTIONS become contacts through the SAME app-view write bridge friends use
//     (mcpWriteBridge.forwardWrite → __dunbarCreateFriend / __dunbarUpdateFriend), so identity
//     normalization + fill-empty-only invariants hold. A connection's role/employer is captured as
//     TAGS (Position + Company) via the bridge's `tags` passthrough — the app UNIONs them onto the
//     person's tag set. See buildConnectionWrite / buildConnectionTags.
//   * Part B — the full MESSAGE history becomes INTERACTION touchpoints, written straight to appdb
//     with DETERMINISTIC ids (lib/touchpointId) so a re-import / phone↔desktop union never
//     double-counts. The message BODY is NEVER stored (only frequency + last-contact), exactly like
//     the iMessage/WhatsApp miner. See deriveMessageTouchpoints.
//
// Electron-free core: the CSV parsing, owner detection, name index, write-policy and touchpoint
// derivation are all pure / injectable so they unit-test under `node --test` without any native
// addon. The only heavy dependency is the pure-JS unzipper (`fflate`), which is LAZILY required
// inside loadArchive so importing this module never loads it.

const crypto = require('node:crypto');
const path = require('node:path');

const { isEmail, normalizeEmail, nameMatchKey } = require('dunbar-app/src/utils');
const { touchpointIdFor } = require('./touchpointId');
// Reuse the SAME normalized phone/email key scheme + handle index the self-update poll matches on, so
// a LinkedIn connection resolves to the same friend the app would.
const { handleKey, buildHandleIndex } = require('./selfUpdatePoll');
const { isDunbarOutreach } = require('./dunbarOutreach');

// The miner source tag — used for both the deterministic touchpoint id (touchpointIdFor) and the
// stored touchpoint `source` column, and as the namespace for the connection idempotency markers.
const SOURCE = 'linkedin';

// ── CSV parsing (RFC-4180-ish, streaming-safe) ─────────────────────────────────────────────────────
//
// A push parser that accepts text in arbitrary chunks and emits one array-of-strings RECORD per row.
// It handles quoted fields containing commas / newlines and the doubled-quote (`""`) escape, and
// tolerates both LF and CRLF line endings. Streaming matters because a full LinkedIn `messages.csv`
// can be large (a whole message history); main pipes the file through this so it never holds the
// entire CONTENT column in memory at once.

/**
 * Create a streaming CSV parser. Feed it text with `write(chunk)` (any chunking is fine) and call
 * `end()` when done; `onRecord(fields)` fires once per complete row with an array of field strings.
 * @param {(fields:string[]) => void} onRecord
 * @returns {{ write:(chunk:string)=>void, end:()=>void }}
 */
function createCsvStreamParser(onRecord) {
  let field = '';
  let record = [];
  let inQuotes = false;
  // We saw a `"` while inside a quoted field and don't yet know if it CLOSES the field or is the
  // first half of an escaped `""`. Resolved on the next character.
  let pendingQuote = false;
  // True once the current record has any content (a field char, a field separator, or an opening
  // quote), so a trailing newline doesn't emit a spurious empty final record.
  let recordDirty = false;

  const endField = () => {
    record.push(field);
    field = '';
    recordDirty = true;
  };
  const endRecord = () => {
    endField();
    const out = record;
    record = [];
    recordDirty = false;
    onRecord(out);
  };

  const feedChar = (c) => {
    if (pendingQuote) {
      pendingQuote = false;
      if (c === '"') {
        // Escaped quote inside a quoted field.
        field += '"';
        inQuotes = true;
        return;
      }
      // The quote CLOSED the quoted section; leave quoted mode and handle `c` unquoted below.
      inQuotes = false;
    }
    if (inQuotes) {
      if (c === '"') pendingQuote = true;
      else field += c;
      return;
    }
    if (c === '"') {
      inQuotes = true;
      recordDirty = true;
    } else if (c === ',') {
      endField();
    } else if (c === '\n') {
      endRecord();
    } else if (c === '\r') {
      // Swallow CR; the paired LF (CRLF) ends the record. A lone CR is ignored.
    } else {
      field += c;
    }
  };

  return {
    write(chunk) {
      const s = String(chunk);
      for (let i = 0; i < s.length; i += 1) feedChar(s[i]);
    },
    end() {
      // Flush a trailing record that wasn't terminated by a newline.
      if (field !== '' || record.length > 0 || recordDirty) endRecord();
    },
  };
}

/**
 * Parse a whole CSV string into an array of RECORDS (each an array of field strings). Thin wrapper
 * over the streaming parser for callers that already have the full text (parsing Connections.csv /
 * Profile.csv, and every unit test).
 * @param {string} text
 * @returns {string[][]}
 */
function parseCsvRecords(text) {
  const records = [];
  const parser = createCsvStreamParser((r) => records.push(r));
  parser.write(text == null ? '' : String(text));
  parser.end();
  return records;
}

/** Map a data record to an object keyed by the (trimmed) header fields. Extra cells are ignored. */
function recordToObject(header, record) {
  const obj = {};
  for (let i = 0; i < header.length; i += 1) {
    obj[header[i]] = i < record.length ? record[i] : '';
  }
  return obj;
}

/** A record is "blank" when it has no field or a single empty field (LinkedIn preamble spacer rows). */
function isBlankRecord(record) {
  return !record || record.length === 0 || (record.length === 1 && String(record[0]).trim() === '');
}

// ── Connections.csv ────────────────────────────────────────────────────────────────────────────────
//
// LinkedIn prepends a "Notes:" PREAMBLE (a couple of note lines + a blank spacer) BEFORE the real
// header row `First Name,Last Name,URL,Email Address,Company,Position,Connected On`. We locate the
// header by scanning for the first record that carries both "First Name" and "Last Name", so the
// preamble (however many lines it is) is skipped without hard-coding a row count.

/** Index of the real header record in a Connections.csv, or -1 when none looks like the header. */
function findConnectionsHeaderIndex(records) {
  for (let i = 0; i < records.length; i += 1) {
    const cells = (records[i] || []).map((c) => String(c).trim().toLowerCase());
    if (cells.includes('first name') && cells.includes('last name')) return i;
  }
  return -1;
}

/**
 * Parse a Connections.csv (with or without the leading "Notes:" preamble) into normalized rows:
 * `{ firstName, lastName, name, url, email, company, position, connectedOn }`. Rows past the header
 * that are blank are skipped. Returns [] when no header is found.
 * @param {string} text
 * @returns {Array<object>}
 */
function parseConnectionsCsv(text) {
  const records = parseCsvRecords(text);
  const headerIdx = findConnectionsHeaderIndex(records);
  if (headerIdx === -1) return [];
  const header = records[headerIdx].map((c) => String(c).trim());
  const out = [];
  for (let i = headerIdx + 1; i < records.length; i += 1) {
    const rec = records[i];
    if (isBlankRecord(rec)) continue;
    const obj = recordToObject(header, rec);
    const firstName = String(obj['First Name'] || '').trim();
    const lastName = String(obj['Last Name'] || '').trim();
    const email = String(obj['Email Address'] || '').trim();
    out.push({
      firstName,
      lastName,
      name: `${firstName} ${lastName}`.trim(),
      url: String(obj.URL || '').trim(),
      email,
      company: String(obj.Company || '').trim(),
      position: String(obj.Position || '').trim(),
      connectedOn: String(obj['Connected On'] || '').trim(),
    });
  }
  return out;
}

// ── Profile.csv (owner detection) ────────────────────────────────────────────────────────────────

/** Parse Profile.csv into header-keyed row objects (the archive owner's own profile). */
function parseProfileCsv(text) {
  const records = parseCsvRecords(text);
  if (records.length === 0) return [];
  const header = records[0].map((c) => String(c).trim());
  const rows = [];
  for (let i = 1; i < records.length; i += 1) {
    if (isBlankRecord(records[i])) continue;
    rows.push(recordToObject(header, records[i]));
  }
  return rows;
}

// ── messages.csv ─────────────────────────────────────────────────────────────────────────────────
//
// Columns (full archive):
//   CONVERSATION ID, CONVERSATION TITLE, FROM, SENDER PROFILE URL, TO, RECIPIENT PROFILE URLS,
//   DATE, SUBJECT, CONTENT, FOLDER

/** Normalize one messages.csv header-keyed record into the shape the derivation consumes. */
function normalizeMessageRow(obj) {
  return {
    conversationId: String(obj['CONVERSATION ID'] || '').trim(),
    conversationTitle: String(obj['CONVERSATION TITLE'] || '').trim(),
    from: String(obj.FROM || '').trim(),
    senderProfileUrl: String(obj['SENDER PROFILE URL'] || '').trim(),
    to: String(obj.TO || '').trim(),
    recipientProfileUrls: String(obj['RECIPIENT PROFILE URLS'] || '').trim(),
    date: String(obj.DATE || '').trim(),
    subject: String(obj.SUBJECT || '').trim(),
    content: String(obj.CONTENT || '').trim(),
    folder: String(obj.FOLDER || '').trim(),
  };
}

/**
 * Parse a messages.csv string into normalized message rows (non-streaming; for tests + small files).
 * The main-process path uses parseMessagesStream over a read stream instead.
 * @param {string} text
 * @returns {Array<object>}
 */
function parseMessagesCsv(text) {
  const records = parseCsvRecords(text);
  if (records.length === 0) return [];
  const header = records[0].map((c) => String(c).trim());
  const rows = [];
  for (let i = 1; i < records.length; i += 1) {
    if (isBlankRecord(records[i])) continue;
    rows.push(normalizeMessageRow(recordToObject(header, records[i])));
  }
  return rows;
}

/**
 * Stream a messages.csv (a Node Readable of text) into normalized rows, invoking `onRow(row)` per
 * message so a large archive never materializes every CONTENT cell at once. Resolves when the stream
 * ends. The first record is taken as the header. `readable` must emit strings (set encoding 'utf8').
 * @param {import('node:stream').Readable} readable
 * @param {(row:object) => void} onRow
 * @returns {Promise<void>}
 */
function parseMessagesStream(readable, onRow) {
  return new Promise((resolve, reject) => {
    let header = null;
    const parser = createCsvStreamParser((rec) => {
      if (header === null) {
        header = rec.map((c) => String(c).trim());
        return;
      }
      if (isBlankRecord(rec)) return;
      onRow(normalizeMessageRow(recordToObject(header, rec)));
    });
    readable.setEncoding('utf8');
    readable.on('data', (chunk) => {
      try {
        parser.write(chunk);
      } catch (err) {
        reject(err);
      }
    });
    readable.on('error', reject);
    readable.on('end', () => {
      try {
        parser.end();
        resolve();
      } catch (err) {
        reject(err);
      }
    });
  });
}

// ── Owner ("me") detection ─────────────────────────────────────────────────────────────────────────

/**
 * Determine the archive owner's display name. Preferred source: Profile.csv (the owner's own
 * `First Name` + `Last Name`). When Profile.csv is absent/unparseable, `fallbackFromMessages` picks
 * the name that appears as FROM/TO across the MOST conversations (the owner is party to every 1:1
 * thread, so they dominate). Returns `{ name, key }` where `key` is the nameMatchKey, or null when no
 * owner can be determined (name attribution then can't run).
 * @param {Array<object>} profileRows  parseProfileCsv output (may be empty)
 * @param {Array<object>} [messageRows]  optional messages for the fallback
 * @returns {{ name:string, key:string } | null}
 */
function detectOwner(profileRows, messageRows) {
  const rows = Array.isArray(profileRows) ? profileRows : [];
  for (const row of rows) {
    const first = String(row['First Name'] || '').trim();
    const last = String(row['Last Name'] || '').trim();
    const name = `${first} ${last}`.trim();
    const key = nameMatchKey(name);
    if (key) return { name, key };
  }
  return detectOwnerFromMessages(messageRows);
}

/** Owner fallback: the participant name present in the most conversations across FROM + TO. */
function detectOwnerFromMessages(messageRows) {
  const rows = Array.isArray(messageRows) ? messageRows : [];
  if (rows.length === 0) return null;
  // name key → Set of conversation ids it appears in (a participant present in the most threads is
  // the owner, since the owner is a party to every one of their own conversations).
  const convosByName = new Map();
  const displayByKey = new Map();
  const note = (name, convId) => {
    const key = nameMatchKey(name);
    if (!key) return;
    if (!displayByKey.has(key)) displayByKey.set(key, String(name).trim());
    if (!convosByName.has(key)) convosByName.set(key, new Set());
    convosByName.get(key).add(convId || '');
  };
  for (const row of rows) {
    note(row.from, row.conversationId);
    note(row.to, row.conversationId);
  }
  let bestKey = null;
  let bestCount = -1;
  for (const [key, convos] of convosByName) {
    if (convos.size > bestCount) {
      bestCount = convos.size;
      bestKey = key;
    }
  }
  if (!bestKey) return null;
  return { name: displayByKey.get(bestKey) || '', key: bestKey };
}

// ── Name index (for message attribution) ─────────────────────────────────────────────────────────

/**
 * Build a normalized-NAME → personId index for attributing message counterparties. Sources, in
 * priority order (first writer wins on a name-key collision):
 *   1. `existingFriends` — the app's known people (`[{ personId, name }]` from
 *      appdb.listContactsForSearch(), which also carries per-person identity `values`).
 *   2. `connections` — the LinkedIn connections just imported in Part A, resolved to a personId via
 *      the shared handle index (their normalized email → the friend that connection created/enriched).
 * A connection with no resolvable personId contributes nothing (we NEVER create a contact from a
 * message counterparty — they have no email/phone).
 * @param {Array<object>} connections  parseConnectionsCsv rows
 * @param {Array<{personId:string, name:string, values?:string[]}>} existingFriends
 * @param {Map<string,string>} handleIndex  buildHandleIndex(appdb.listContactsForSearch())
 * @returns {Map<string,string>} nameMatchKey → personId
 */
function buildNameIndex(connections, existingFriends, handleIndex) {
  const index = new Map();
  const add = (name, personId) => {
    const key = nameMatchKey(name);
    if (key && personId && !index.has(key)) index.set(key, personId);
  };
  for (const f of Array.isArray(existingFriends) ? existingFriends : []) {
    if (f && f.personId && f.name) add(f.name, f.personId);
  }
  for (const c of Array.isArray(connections) ? connections : []) {
    if (!c || !c.email) continue;
    const key = handleKey(c.email);
    const personId = key && handleIndex ? handleIndex.get(key) : null;
    if (personId) add(c.name, personId);
  }
  return index;
}

// ── Part A: connection write policy ───────────────────────────────────────────────────────────────

/**
 * The TAGS to attach to a connection: the non-empty, de-duplicated list of [Position (job title),
 * Company]. These flow through the write bridge's `tags` passthrough, which UNIONs them onto the
 * person's tag set (dedupe case-insensitive) — so a connection's role/employer is captured as tags
 * rather than folded into a freeform note. Skills/experience are NOT in the per-connection export,
 * so we never fabricate them. Returns [] when both fields are empty (→ no `tags` sent).
 * @param {object} row  a parseConnectionsCsv row
 * @returns {string[]}
 */
function buildConnectionTags(row) {
  if (!row) return [];
  const tags = [];
  const seen = new Set();
  // Order: Position (job title) first, then Company.
  for (const value of [row.position, row.company]) {
    const tag = String(value || '').trim();
    if (!tag) continue;
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    tags.push(tag);
  }
  return tags;
}

/**
 * A stable content fingerprint of the fields a connection import writes (name + company + email),
 * NUL-delimited so distinct rows can't collide by concatenation. Re-importing an UNCHANGED row yields
 * the same fingerprint → the orchestrator skips it (idempotency). Any change to name/company/email
 * yields a new fingerprint → the row is re-evaluated.
 * @param {object} row
 * @returns {string} `linkedin:<sha1hex>`
 */
function connectionFingerprint(row) {
  const r = row || {};
  const key = [
    nameMatchKey(r.name),
    String(r.company || '').trim().toLowerCase(),
    r.email ? normalizeEmail(r.email) : '',
  ].join('\u0000');
  return `${SOURCE}:${crypto.createHash('sha1').update(key, 'utf8').digest('hex')}`;
}

/**
 * Decide how ONE connection is written through the app-view bridge:
 *   * matched to an existing friend by normalized EMAIL (via the handle index) → UPDATE
 *     ({ id, email?, tags? }; email is fill-empty-only, tags are UNIONed — NEVER clobbers user data);
 *   * unmatched WITH an email → CREATE ({ name, email, tags? });
 *   * unmatched WITHOUT an email → SKIP (we don't flood circles with contactless rows).
 * A row with no name can't be created (createFriend rejects an empty name) → SKIP.
 * The export carries no phone, so matching + creation are email-only. Enrichment flows through the
 * `tags` passthrough (Position + Company); a build that predates tags ignores the field gracefully,
 * so we always send it when present.
 * @param {object} row  a parseConnectionsCsv row
 * @param {Map<string,string>} handleIndex  buildHandleIndex(appdb.listContactsForSearch())
 * @returns {{ op:'create'|'update'|'skip', input?:object, reason?:string }}
 */
function buildConnectionWrite(row, handleIndex) {
  if (!row) return { op: 'skip', reason: 'empty row' };
  const email = row.email && isEmail(row.email) ? row.email.trim() : '';
  const tags = buildConnectionTags(row);
  const key = email ? handleKey(email) : '';
  const personId = key && handleIndex ? handleIndex.get(key) : null;

  if (personId) {
    const input = { id: personId };
    if (email) input.email = email;
    if (tags.length) input.tags = tags;
    return { op: 'update', input };
  }

  if (!email) return { op: 'skip', reason: 'no email' };
  if (!row.name) return { op: 'skip', reason: 'no name' };

  const input = { name: row.name, email };
  if (tags.length) input.tags = tags;
  return { op: 'create', input };
}

// ── Part B: message → interaction touchpoints ─────────────────────────────────────────────────────

/** Parse a LinkedIn message DATE ("2020-01-02 15:04:05 UTC" / ISO) to epoch ms, or null. */
function parseLinkedinDate(raw) {
  const value = String(raw || '').trim();
  if (!value) return null;
  // LinkedIn stamps e.g. "2020-01-02 15:04:05 UTC". Date can't parse that verbatim, so normalize the
  // space separator to 'T' and the trailing " UTC" to 'Z'; ISO strings pass through unchanged.
  let normalized = value;
  if (/\sUTC$/i.test(normalized)) normalized = normalized.replace(/\sUTC$/i, 'Z');
  if (/^\d{4}-\d{2}-\d{2}\s\d{2}:\d{2}:\d{2}/.test(normalized)) normalized = normalized.replace(' ', 'T');
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Derive INTERACTION touchpoints from LinkedIn messages. The message BODY is never stored.
 *
 * Policy (Part B):
 *   * Group rows by CONVERSATION ID. The counterparty is the participant who ISN'T the owner. A
 *     conversation with MORE THAN ONE distinct non-owner participant is a group thread → SKIP it
 *     entirely (LinkedIn 1:1 attribution only).
 *   * Attribute the single counterparty by normalized NAME against `nameIndex` (Part-A connections +
 *     existing friends). A counterparty that doesn't confidently resolve → the whole conversation's
 *     messages are counted as UNMATCHED (we never create a contact from a message counterparty).
 *   * Drop Dunbar's OWN automated outreach text (isDunbarOutreach) and rows with an unparseable DATE.
 *   * Each surviving message becomes a deterministic touchpoint
 *     `{ id: touchpointIdFor('linkedin', `${CONVERSATION_ID}|${DATE}`), personId, occurredAt,
 *        kind:'Messaged', channel:'linkedin', source:'linkedin-import' }`.
 *
 * @param {object} o
 * @param {Array<object>} o.rows   normalized message rows
 * @param {{ name:string, key:string } | null} o.owner  detectOwner result
 * @param {Map<string,string>} o.nameIndex  buildNameIndex result
 * @returns {{ touchpoints:Array<object>, matchedConversations:number, skippedGroups:number,
 *            messagesUnmatched:number }}
 */
function deriveMessageTouchpoints({ rows, owner, nameIndex }) {
  const list = Array.isArray(rows) ? rows : [];
  const ownerKey = owner && owner.key ? owner.key : '';

  // Group messages by conversation id.
  const byConvo = new Map();
  for (const row of list) {
    const id = row.conversationId || '';
    if (!byConvo.has(id)) byConvo.set(id, []);
    byConvo.get(id).push(row);
  }

  const touchpoints = [];
  const seenIds = new Set();
  let matchedConversations = 0;
  let skippedGroups = 0;
  let messagesUnmatched = 0;

  for (const [convId, msgs] of byConvo) {
    // Distinct non-owner participant name keys across FROM + TO in this conversation.
    const others = new Map(); // key → display name
    for (const m of msgs) {
      for (const name of [m.from, m.to]) {
        const key = nameMatchKey(name);
        if (!key || key === ownerKey) continue;
        if (!others.has(key)) others.set(key, String(name).trim());
      }
    }

    // More than one distinct non-owner participant → group thread → skip the whole conversation.
    if (others.size !== 1) {
      skippedGroups += 1;
      messagesUnmatched += msgs.length;
      continue;
    }

    const [counterpartyKey] = [...others.keys()];
    const personId = nameIndex ? nameIndex.get(counterpartyKey) : null;
    if (!personId) {
      // 1:1 but the counterparty isn't a known friend — never create a contact from a message.
      messagesUnmatched += msgs.length;
      continue;
    }

    matchedConversations += 1;
    for (const m of msgs) {
      if (m.content && isDunbarOutreach(m.content)) continue;
      const occurredAt = parseLinkedinDate(m.date);
      if (occurredAt === null) {
        messagesUnmatched += 1;
        continue;
      }
      const id = touchpointIdFor(SOURCE, `${convId}|${m.date}`);
      // Two messages in the same conversation at the exact same DATE collapse to one deterministic
      // id (by design — CONVERSATION_ID + DATE is the stable key). Skip the in-batch duplicate so the
      // returned count reflects distinct touchpoints.
      if (seenIds.has(id)) continue;
      seenIds.add(id);
      touchpoints.push({
        id,
        personId,
        occurredAt,
        kind: 'Messaged',
        channel: 'linkedin',
        source: 'linkedin-import',
      });
    }
  }

  return { touchpoints, matchedConversations, skippedGroups, messagesUnmatched };
}

// ── Archive loading (lazy fflate) ──────────────────────────────────────────────────────────────────

/** Resolve the pure-JS unzipper. Lazy so importing this module under `node --test` never loads it. */
function loadFflate() {
  try {
    // eslint-disable-next-line global-require
    return require('fflate');
  } catch {
    // fflate is a dependency of the linked `dunbar-app` (→ dunbar-helper) package, not a direct
    // desktop dependency, so fall back to resolving it from there.
    // eslint-disable-next-line global-require
    const base = path.dirname(require.resolve('dunbar-app/package.json'));
    // eslint-disable-next-line global-require, import/no-dynamic-require
    return require(require.resolve('fflate', { paths: [base] }));
  }
}

/** Case-insensitive basename match for the three archive members we care about. */
function classifyEntry(name) {
  const base = String(name).split('/').pop().toLowerCase();
  if (base === 'connections.csv') return 'connections';
  if (base === 'messages.csv') return 'messages';
  if (base === 'profile.csv') return 'profile';
  return null;
}

/**
 * Load the three CSV texts from a LinkedIn export. Accepts either a `.zip` archive (path or Buffer)
 * or a bare `Connections.csv` (path). `fs` is lazy-required so the pure core stays node --test-safe.
 * Returns `{ connectionsText, messagesText, profileText }` (missing members are '').
 * @param {string|Buffer} input  archive path/buffer, or a Connections.csv path
 * @returns {{ connectionsText:string, messagesText:string, profileText:string }}
 */
function loadArchive(input) {
  // eslint-disable-next-line global-require
  const fs = require('node:fs');
  let bytes = null;
  let inputPath = null;
  if (Buffer.isBuffer(input)) {
    bytes = input;
  } else {
    inputPath = String(input);
    // A bare CSV the user pointed us at directly.
    if (/connections\.csv$/i.test(inputPath)) {
      return { connectionsText: fs.readFileSync(inputPath, 'utf8'), messagesText: '', profileText: '' };
    }
    bytes = fs.readFileSync(inputPath);
  }

  // A non-zip file that isn't a Connections.csv — treat its text as Connections.csv best-effort.
  if (bytes && bytes.length >= 2 && !(bytes[0] === 0x50 && bytes[1] === 0x4b)) {
    return { connectionsText: bytes.toString('utf8'), messagesText: '', profileText: '' };
  }

  const { unzipSync, strFromU8 } = loadFflate();
  const files = unzipSync(new Uint8Array(bytes), {
    filter: (file) => classifyEntry(file.name) !== null,
  });
  const out = { connectionsText: '', messagesText: '', profileText: '' };
  for (const name of Object.keys(files)) {
    const kind = classifyEntry(name);
    if (!kind) continue;
    const text = strFromU8(files[name]);
    if (kind === 'connections') out.connectionsText = text;
    else if (kind === 'messages') out.messagesText = text;
    else if (kind === 'profile') out.profileText = text;
  }
  return out;
}

// ── Orchestrator (injectable — no Electron / IPC) ──────────────────────────────────────────────────

/**
 * Run a full LinkedIn import end-to-end. All I/O is injected so this is testable without Electron:
 *   @param {object} o
 *   @param {{ connectionsText:string, messagesText:string, profileText:string }} o.archive
 *          the loaded CSV texts (from loadArchive).
 *   @param {object} o.appdb  lib/appdb (listContactsForSearch, recordDerivedTouchpoint, and the
 *          LinkedIn marker helpers hasLinkedinMarker / addLinkedinMarker).
 *   @param {(op:'create'|'update', input:object)=>Promise<{ok:boolean, id?:string}>} o.forwardWrite
 *          the app-view write bridge (mcpWriteBridge.forwardWrite). Already self-serialized under the
 *          writeQueue mutex, so connection writes must NOT be wrapped in runExclusive.
 *   @param {(fn:Function)=>Promise} o.runExclusive  lib/writeQueue.runExclusive (serializes the
 *          touchpoint batch against a full-DB sync).
 *   @param {(msg:string)=>void} [o.log]
 * @returns {Promise<{ created:number, enriched:number, skippedConnections:number,
 *            interactionsAdded:number, messagesUnmatched:number, connections:number, messages:number }>}
 */
async function runLinkedinImport({ archive, appdb, forwardWrite, runExclusive, log } = {}) {
  const warn = typeof log === 'function' ? log : () => {};
  const arc = archive || {};
  const connections = parseConnectionsCsv(arc.connectionsText || '');
  const messages = parseMessagesCsv(arc.messagesText || '');
  const profileRows = parseProfileCsv(arc.profileText || '');

  const summary = {
    created: 0,
    enriched: 0,
    skippedConnections: 0,
    interactionsAdded: 0,
    messagesUnmatched: 0,
    connections: connections.length,
    messages: messages.length,
  };

  // ── Part A: connections → contacts (create/enrich/skip), idempotent by fingerprint marker ──
  for (const row of connections) {
    const fingerprint = connectionFingerprint(row);
    // Unchanged, already-imported row → no-op (don't re-tag / re-create).
    if (appdb.hasLinkedinMarker(fingerprint)) {
      summary.skippedConnections += 1;
      continue;
    }
    // Rebuild the handle index right before EACH decision so a create earlier in this batch is
    // visible as a match to a later duplicate row (and to existing friends).
    const handleIndex = buildHandleIndexFromAppdb(appdb);
    const { op, input, reason } = buildConnectionWrite(row, handleIndex);
    if (op === 'skip') {
      summary.skippedConnections += 1;
      // Mark contactless/nameless rows so a re-import doesn't re-evaluate them every time.
      appdb.addLinkedinMarker(fingerprint);
      warn(`[linkedin] skip connection (${reason})`);
      continue;
    }
    let res;
    try {
      res = await forwardWrite(op, input);
    } catch (err) {
      warn(`[linkedin] ${op} failed — ${err && err.message ? err.message : String(err)}`);
      res = null;
    }
    if (res && res.ok) {
      if (op === 'create') summary.created += 1;
      else summary.enriched += 1;
      appdb.addLinkedinMarker(fingerprint);
    } else {
      // A failed write is NOT marked, so a later re-import retries it.
      summary.skippedConnections += 1;
    }
  }

  // ── Part B: messages → interaction touchpoints ──
  const owner = detectOwner(profileRows, messages);
  if (!owner) {
    warn('[linkedin] owner could not be determined — skipping message attribution');
    summary.messagesUnmatched += messages.length;
    return summary;
  }

  const existingFriends = appdb.listContactsForSearch();
  const handleIndex = buildHandleIndex(existingFriends);
  const nameIndex = buildNameIndex(connections, existingFriends, handleIndex);
  const { touchpoints, messagesUnmatched } = deriveMessageTouchpoints({
    rows: messages,
    owner,
    nameIndex,
  });
  summary.messagesUnmatched += messagesUnmatched;

  if (touchpoints.length > 0) {
    // Serialize the whole batch under the writeQueue mutex so it can't interleave with a
    // hydrateFromBytes swapping the live DB handle mid-insert.
    const applied = await runExclusive(() => {
      let n = 0;
      for (const tp of touchpoints) {
        const r = appdb.recordDerivedTouchpoint(tp);
        if (r && r.inserted) n += 1;
      }
      return n;
    });
    summary.interactionsAdded += applied;
  }

  return summary;
}

/** buildHandleIndex over the app's current contacts — a thin appdb-reading wrapper reused above. */
function buildHandleIndexFromAppdb(appdb) {
  return buildHandleIndex(appdb.listContactsForSearch());
}

module.exports = {
  SOURCE,
  // CSV core
  createCsvStreamParser,
  parseCsvRecords,
  // parsers
  parseConnectionsCsv,
  parseProfileCsv,
  parseMessagesCsv,
  parseMessagesStream,
  findConnectionsHeaderIndex,
  // owner + name index
  detectOwner,
  buildNameIndex,
  // Part A
  buildConnectionTags,
  connectionFingerprint,
  buildConnectionWrite,
  // Part B
  parseLinkedinDate,
  deriveMessageTouchpoints,
  // archive + orchestration
  loadArchive,
  runLinkedinImport,
};
