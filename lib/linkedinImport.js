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

// CREATE-POLICY TOKEN — folded into connectionFingerprint so a change to the create rule invalidates
// EVERY previously-stored marker exactly once. The importer is idempotent by marking skipped rows too
// (see runLinkedinImport), so a policy change alone would otherwise never take effect: rows skipped
// under the old rule ("not messaged"/"no email") would stay marker-skipped forever on re-import.
// Bumping this constant changes every row's fingerprint, so the NEXT import re-evaluates all rows
// under the current policy (enriched/created rows get re-marked; emailless-unmatched get re-skipped) —
// idempotent and safe. Bump it whenever the create/skip decision in buildConnectionWrite changes.
//   'email-v2' — dropped the "messaged" gate: any unmatched connection with an email + a name is
//                now created (previously only messaged-cohort connections were).
const CREATE_POLICY = 'email-v2';

// ── LinkedIn profile-URL normalization (shared: storage + matching) ────────────────────────────────
//
// A single canonical form for a LinkedIn profile URL so the SAME person's URL — however it was written
// in Connections.csv, a message SENDER/RECIPIENT PROFILE URL, or already stored in people.linkedin_url
// — collapses to ONE comparable key. This must stay byte-identical to the app-side `normalizeLinkedinUrl`
// (dunbar-app/src/lib/linkedin.ts): the desktop matches connection/message URLs against the value the
// app stored, so a drift between the two would silently break URL attribution.
//
// Rules: lowercase; strip the scheme; strip the query + fragment; reduce the host to a bare
// `linkedin.com` (dropping `www.` and any locale subdomain like `ca.` / `uk.`); strip a trailing slash;
// keep the `/in/<slug>` (or `/pub/...`) path. Returns '' for a blank/nullish input. The stored form is
// exactly this normalized string, so a re-open link is simply `https://www.<stored>`.
function normalizeLinkedinUrl(url) {
  const raw = String(url == null ? '' : url).trim();
  if (!raw) return '';
  let s = raw.toLowerCase();
  s = s.replace(/^https?:\/\//, ''); // strip scheme
  s = s.split('#')[0].split('?')[0]; // strip fragment + query
  const slash = s.indexOf('/');
  let host = slash === -1 ? s : s.slice(0, slash);
  let path = slash === -1 ? '' : s.slice(slash);
  // Reduce any *.linkedin.com host (www., ca., uk., fr., …) to a bare linkedin.com.
  if (/(^|\.)linkedin\.com$/.test(host)) host = 'linkedin.com';
  path = path.replace(/\/+$/, ''); // strip trailing slash(es)
  if (!host && !path) return '';
  return host ? `${host}${path}` : path.replace(/^\/+/, '');
}

// ── Name normalization + nickname equivalence (unique-name enrichment tier) ─────────────────────────
//
// The Phase-3 unique-name enrichment tier resolves an emailless connection to an EXISTING Dunbar person
// by name — but ONLY when the match is unambiguous on both sides. `linkedinNameKey` produces the key it
// dedupes on: diacritics folded (NFKD), lowercased, punctuation dropped, whitespace collapsed, common
// suffixes removed, and the FIRST name canonicalized through a small curated nickname set (Bob→Robert)
// so "Bob Smith" and "Robert Smith" share a key — while the LAST name must still match EXACTLY (it's
// part of the key verbatim). No fuzzy / edit-distance matching. The bare `nameMatchKey` (from the shared
// utils) is still used for message attribution + the messaged-cohort set, so this only layers the
// nickname/last-name-exact behaviour where the strategy calls for it.

/** Suffix tokens dropped from a name before keying (generational + common credentials). */
const NAME_SUFFIXES = new Set([
  'jr', 'jnr', 'sr', 'snr', 'ii', 'iii', 'iv', 'v',
  'phd', 'md', 'mba', 'pmp', 'esq', 'cpa', 'jd', 'dds', 'rn', 'pe', 'msc', 'bsc', 'ba', 'ma',
]);

/**
 * Curated nickname → canonical first-name map (SMALL + explicit, no fuzzy matching). Applied to the
 * FIRST name only; the last name must still match exactly (it's keyed verbatim). Kept deliberately
 * conservative — a wrong equivalence would wrongly fuse two different people, so only well-known pairs.
 */
const NICKNAMES = {
  bob: 'robert', bobby: 'robert', rob: 'robert', robbie: 'robert',
  bill: 'william', billy: 'william', will: 'william', willie: 'william',
  mike: 'michael', mikey: 'michael', mick: 'michael',
  jim: 'james', jimmy: 'james', jamie: 'james',
  tom: 'thomas', tommy: 'thomas',
  dick: 'richard', rick: 'richard', rich: 'richard', richie: 'richard',
  dave: 'david', davey: 'david',
  chris: 'christopher',
  steve: 'stephen', stevie: 'stephen',
  joe: 'joseph', joey: 'joseph',
  dan: 'daniel', danny: 'daniel',
  tony: 'anthony',
  ed: 'edward', eddie: 'edward', ted: 'edward', teddy: 'edward',
  ben: 'benjamin', benny: 'benjamin',
  sam: 'samuel', sammy: 'samuel',
  nick: 'nicholas',
  alex: 'alexander',
  andy: 'andrew', drew: 'andrew',
  matt: 'matthew',
  greg: 'gregory',
  jeff: 'jeffrey',
  ken: 'kenneth', kenny: 'kenneth',
  ron: 'ronald', ronnie: 'ronald',
  don: 'donald', donnie: 'donald',
  kate: 'katherine', katie: 'katherine', kathy: 'katherine', kat: 'katherine',
  liz: 'elizabeth', lizzie: 'elizabeth', beth: 'elizabeth', betty: 'elizabeth',
  sue: 'susan', suzie: 'susan', suzy: 'susan',
  jen: 'jennifer', jenny: 'jennifer',
  becky: 'rebecca',
  abby: 'abigail',
  cindy: 'cynthia',
  deb: 'deborah', debbie: 'deborah',
  maggie: 'margaret', meg: 'margaret', peggy: 'margaret',
  trish: 'patricia', patty: 'patricia',
  pat: 'patrick',
};

/**
 * Fold a name to a lowercase match form: NFKD, Latin diacritics removed, punctuation → spaces.
 *
 * The character class keeps any Unicode LETTER, not just `a-z`. `[^a-z0-9\s]` did not mean
 * "punctuation", it meant "not an ASCII letter", so it blanked every Cyrillic, CJK, Arabic, Greek
 * and Hebrew character. A wholly non-Latin name folded to '' and keyed as '', and a MIXED name was
 * worse than empty: "Anna Иванова" lost its surname and keyed as the single token `anna`, colliding
 * with every unrelated "Anna" in the graph.
 *
 * Latin accents were already handled and still are: NFKD splits "é" into `e` + U+0301 and the
 * combining-mark strip removes the mark, so "José" folds to `jose` and matches "Jose". Marks
 * OUTSIDE that Latin range are kept rather than blanked, because for Devanagari, Arabic and similar
 * scripts a combining mark is part of the word, not an accent on it — but a token left holding ONLY
 * marks (a stray variation selector U+FE0F trailing an emoji) is dropped.
 *
 * MUST stay byte-identical to the app's copy in `dunbar-app/src/lib/linkedin.ts`; both suites pin
 * the shared `NAME_KEY_VECTORS`.
 */
function foldName(raw) {
  return String(raw == null ? '' : raw)
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '') // strip Latin combining diacritical marks
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\p{M}\s]/gu, ' ') // punctuation/emoji → space; keep letters, digits, marks
    .split(/\s+/)
    .filter((t) => /[\p{L}\p{N}]/u.test(t)) // drop mark-only debris (e.g. a lone U+FE0F)
    .join(' ');
}

/** Folded name tokens with suffix tokens (Jr/Sr/III/PhD/MBA…) removed. */
function nameTokens(raw) {
  const folded = foldName(raw);
  if (!folded) return [];
  return folded.split(' ').filter((t) => t && !NAME_SUFFIXES.has(t));
}

/**
 * Stable equivalence key for the unique-name tier: `<canonicalFirst>\u0000<last>` for a multi-token
 * name (first name canonicalized through {@link NICKNAMES}, last name kept verbatim so it must match
 * exactly), or the single token for a one-word name. Returns '' when there's no usable name.
 *
 * What an EMPTY key means: `buildUniqueNameIndex` skips falsy keys outright, so '' means "this
 * person can never be matched by name" — reachable only by email (Tier 1) or profile URL (Tier 2).
 * That is the correct answer for a BLANK name and the wrong one for a name that is merely not
 * written in Latin script, which is why the fold no longer empties those.
 *
 * MUST stay byte-identical to the app's copy in `dunbar-app/src/lib/linkedin.ts`.
 */
function linkedinNameKey(raw) {
  const tokens = nameTokens(raw);
  if (tokens.length === 0) return '';
  if (tokens.length === 1) return tokens[0];
  const first = NICKNAMES[tokens[0]] || tokens[0];
  const last = tokens[tokens.length - 1];
  return `${first}\u0000${last}`;
}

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

/**
 * Build a normalized-profile-URL → personId index from the app's existing people (those that already
 * carry a `people.linkedin_url`). Used to attribute a connection / message counterparty by URL BEFORE
 * falling back to name. First writer wins on a collision. `existingFriends` is appdb.listContactsForSearch()
 * (each entry may carry `linkedinUrl`). Entries without a URL contribute nothing.
 * @param {Array<{personId:string, linkedinUrl?:string}>} existingFriends
 * @returns {Map<string,string>} normalizedUrl → personId
 */
function buildLinkedinUrlIndex(existingFriends) {
  const index = new Map();
  for (const f of Array.isArray(existingFriends) ? existingFriends : []) {
    if (!f || !f.personId) continue;
    const key = normalizeLinkedinUrl(f.linkedinUrl);
    if (key && !index.has(key)) index.set(key, f.personId);
  }
  return index;
}

/**
 * Build the Phase-3 UNIQUE-NAME index: `linkedinNameKey` → personId, but ONLY for keys that resolve to
 * EXACTLY ONE existing Dunbar person AND appear on EXACTLY ONE LinkedIn connection. Any key ambiguous on
 * either side is omitted (skipped silently), so the enrichment never guesses. Never creates — the value
 * is always an existing personId. `existingFriends` is appdb.listContactsForSearch(); `connections` is
 * parseConnectionsCsv output (used only to measure per-key uniqueness among the imported connections).
 * @param {Array<object>} connections
 * @param {Array<{personId:string, name:string}>} existingFriends
 * @returns {Map<string,string>} nameKey → personId (unique on both sides)
 */
function buildUniqueNameIndex(connections, existingFriends) {
  const existingByKey = new Map(); // key → Set(personId)
  for (const f of Array.isArray(existingFriends) ? existingFriends : []) {
    if (!f || !f.personId || !f.name) continue;
    const key = linkedinNameKey(f.name);
    if (!key) continue;
    if (!existingByKey.has(key)) existingByKey.set(key, new Set());
    existingByKey.get(key).add(f.personId);
  }
  const connCount = new Map(); // key → how many connections share it
  for (const c of Array.isArray(connections) ? connections : []) {
    if (!c || !c.name) continue;
    const key = linkedinNameKey(c.name);
    if (!key) continue;
    connCount.set(key, (connCount.get(key) || 0) + 1);
  }
  const index = new Map();
  for (const [key, ids] of existingByKey) {
    if (ids.size !== 1) continue; // ambiguous among existing people → skip
    if ((connCount.get(key) || 0) !== 1) continue; // ambiguous among connections → skip
    index.set(key, [...ids][0]);
  }
  return index;
}

/**
 * The set of counterparties the owner actually MESSAGED (Phase 5 create-cohort gate). Scans the 1:1
 * message threads and collects, for each single non-owner counterparty, their `nameMatchKey` and (when
 * present) their normalized profile URL. A connection is then in the auto-create cohort iff it has an
 * email AND matches one of these — so we only ever create contacts the user has interacted with.
 * @param {{ rows:Array<object>, owner:{ key:string }|null }} o
 * @returns {{ nameKeys:Set<string>, urls:Set<string> }}
 */
function buildMessagedCounterparties({ rows, owner } = {}) {
  const nameKeys = new Set();
  const urls = new Set();
  const list = Array.isArray(rows) ? rows : [];
  const ownerKey = owner && owner.key ? owner.key : '';

  const byConvo = new Map();
  for (const row of list) {
    const id = row.conversationId || '';
    if (!byConvo.has(id)) byConvo.set(id, []);
    byConvo.get(id).push(row);
  }

  for (const [, msgs] of byConvo) {
    const others = new Map(); // nameKey → normalized url (or '')
    for (const m of msgs) {
      for (const [name, url] of [
        [m.from, m.senderProfileUrl],
        [m.to, m.recipientProfileUrls],
      ]) {
        const key = nameMatchKey(name);
        if (!key || key === ownerKey) continue;
        const norm = normalizeLinkedinUrl(url);
        if (!others.has(key)) others.set(key, norm);
        else if (norm && !others.get(key)) others.set(key, norm);
      }
    }
    if (others.size !== 1) continue; // only 1:1 threads count as "messaged"
    for (const [key, url] of others) {
      nameKeys.add(key);
      if (url) urls.add(url);
    }
  }
  return { nameKeys, urls };
}

/** True when a connection matches the messaged-counterparty set by normalized URL or name. */
function connectionIsMessaged(row, messaged) {
  if (!row || !messaged) return false;
  const url = normalizeLinkedinUrl(row.url);
  if (url && messaged.urls && messaged.urls.has(url)) return true;
  const nk = nameMatchKey(row.name);
  if (nk && messaged.nameKeys && messaged.nameKeys.has(nk)) return true;
  return false;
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
    // Include the normalized profile URL so a connection whose only NEW signal is its URL (e.g. a
    // previously-skipped emailless row now URL/name-enrichable) gets a fresh fingerprint and is
    // re-evaluated rather than perpetually marker-skipped. Empty when the row carries no URL.
    normalizeLinkedinUrl(r.url),
    // The active create-policy token. Baking it into the fingerprint means a policy change (e.g. the
    // 'email-v2' broadening below) invalidates every stored marker at once, so rows skipped under an
    // OLD policy are re-evaluated on the next import rather than staying marker-skipped forever.
    CREATE_POLICY,
  ].join('\u0000');
  return `${SOURCE}:${crypto.createHash('sha1').update(key, 'utf8').digest('hex')}`;
}

/**
 * Decide how ONE connection is written through the app-view bridge, applying the tiered matching order:
 *
 *   TIER 1 — normalized EMAIL match (handle index)      → UPDATE existing (may also flow URL/tags).
 *   TIER 2 — normalized profile-URL match (url index)   → UPDATE existing (ENRICH only; never creates).
 *   TIER 3 — unique-name match (unique-name index)      → UPDATE existing (ENRICH only; never creates).
 *   CREATE — no match AND has email AND has a name      → CREATE new person.
 *   else                                                → SKIP.
 *
 * All UPDATE/CREATE inputs carry fill-empty-only signals: `email` (only when present), `linkedinUrl`
 * (normalized, only when present) and UNIONed `tags` (Position + Company). The app side treats email +
 * linkedinUrl as fill-empty and tags as a union, so this NEVER clobbers user-set data. A row with no
 * name can't be created (createFriend rejects an empty name) → SKIP.
 *
 * Creation is EMAIL-gated (only): we CREATE any unmatched connection that has an email address AND a
 * name. Emailless rows are never created (they can still ENRICH an existing person via URL/name). The
 * former "messaged cohort" gate was dropped ('email-v2' create policy) so the whole address-bearing
 * network imports, not just the people the owner had already messaged.
 *
 * @param {object} row  a parseConnectionsCsv row
 * @param {Map<string,string>} handleIndex  buildHandleIndex(appdb.listContactsForSearch())
 * @param {{ urlIndex?:Map<string,string>, uniqueNameIndex?:Map<string,string> }} [opts]
 * @returns {{ op:'create'|'update'|'skip', input?:object, reason?:string, tier?:string }}
 */
function buildConnectionWrite(row, handleIndex, opts = {}) {
  if (!row) return { op: 'skip', reason: 'empty row' };
  const { urlIndex, uniqueNameIndex } = opts || {};
  const email = row.email && isEmail(row.email) ? row.email.trim() : '';
  const tags = buildConnectionTags(row);
  const linkedinUrl = normalizeLinkedinUrl(row.url);

  // Attach the fill-empty enrichment payload common to every UPDATE / CREATE input.
  const withEnrichment = (base) => {
    const input = { ...base };
    if (email) input.email = email;
    if (linkedinUrl) input.linkedinUrl = linkedinUrl;
    if (tags.length) input.tags = tags;
    return input;
  };

  // TIER 1 — email.
  const emailKey = email ? handleKey(email) : '';
  const byEmail = emailKey && handleIndex ? handleIndex.get(emailKey) : null;
  if (byEmail) return { op: 'update', input: withEnrichment({ id: byEmail }), tier: 'email' };

  // TIER 2 — normalized profile URL (enrich existing only).
  const byUrl = linkedinUrl && urlIndex ? urlIndex.get(linkedinUrl) : null;
  if (byUrl) return { op: 'update', input: withEnrichment({ id: byUrl }), tier: 'url' };

  // TIER 3 — unique name on both sides (enrich existing only).
  const nameKey = linkedinNameKey(row.name);
  const byName = nameKey && uniqueNameIndex ? uniqueNameIndex.get(nameKey) : null;
  if (byName) return { op: 'update', input: withEnrichment({ id: byName }), tier: 'name' };

  // CREATE — email-gated only ('email-v2' policy). Any unmatched connection with an email AND a name
  // becomes a new person; the "messaged cohort" gate was removed.
  if (!email) return { op: 'skip', reason: 'no email' };
  if (!row.name) return { op: 'skip', reason: 'no name' };

  return { op: 'create', input: withEnrichment({ name: row.name }), tier: 'create' };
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
 *   * Attribute the single counterparty URL-FIRST: resolve their normalized SENDER/RECIPIENT PROFILE
 *     URL against `urlIndex` (people.linkedin_url), and only fall back to normalized NAME against
 *     `nameIndex` when the URL doesn't resolve. A counterparty that resolves neither way → the whole
 *     conversation's messages are counted as UNMATCHED (we never create a contact from a message).
 *   * When the counterparty resolves AND carried a profile URL, emit a fill-empty backfill
 *     ({ personId, linkedinUrl }) so people.linkedin_url is populated from message evidence too.
 *   * Drop Dunbar's OWN automated outreach text (isDunbarOutreach) and rows with an unparseable DATE.
 *   * Each surviving message becomes a deterministic touchpoint
 *     `{ id: touchpointIdFor('linkedin', `${CONVERSATION_ID}|${DATE}`), personId, occurredAt,
 *        kind:'Messaged', channel:'linkedin', source:'linkedin-import' }`.
 *
 * @param {object} o
 * @param {Array<object>} o.rows   normalized message rows
 * @param {{ name:string, key:string } | null} o.owner  detectOwner result
 * @param {Map<string,string>} o.nameIndex  buildNameIndex result
 * @param {Map<string,string>} [o.urlIndex]  buildLinkedinUrlIndex result (normalized URL → personId)
 * @returns {{ touchpoints:Array<object>, matchedConversations:number, skippedGroups:number,
 *            messagesUnmatched:number, urlBackfills:Array<{personId:string, linkedinUrl:string}> }}
 */
function deriveMessageTouchpoints({ rows, owner, nameIndex, urlIndex }) {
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
  const urlBackfills = [];
  const backfilledPersons = new Set();
  let matchedConversations = 0;
  let skippedGroups = 0;
  let messagesUnmatched = 0;

  for (const [convId, msgs] of byConvo) {
    // Distinct non-owner participants across FROM + TO, capturing each one's normalized profile URL.
    const others = new Map(); // key → { name, url }
    for (const m of msgs) {
      for (const [name, url] of [
        [m.from, m.senderProfileUrl],
        [m.to, m.recipientProfileUrls],
      ]) {
        const key = nameMatchKey(name);
        if (!key || key === ownerKey) continue;
        const norm = normalizeLinkedinUrl(url);
        if (!others.has(key)) others.set(key, { name: String(name).trim(), url: norm });
        else if (norm && !others.get(key).url) others.get(key).url = norm;
      }
    }

    // More than one distinct non-owner participant → group thread → skip the whole conversation.
    if (others.size !== 1) {
      skippedGroups += 1;
      messagesUnmatched += msgs.length;
      continue;
    }

    const [counterpartyKey] = [...others.keys()];
    const counterpartyUrl = others.get(counterpartyKey).url;
    // URL-first attribution, then unique-name fallback. Never create from a message counterparty.
    let personId = counterpartyUrl && urlIndex ? urlIndex.get(counterpartyUrl) : null;
    if (!personId) personId = nameIndex ? nameIndex.get(counterpartyKey) : null;
    if (!personId) {
      messagesUnmatched += msgs.length;
      continue;
    }

    // Fill-empty backfill of people.linkedin_url from the counterparty's message URL (once per person).
    if (counterpartyUrl && !backfilledPersons.has(personId)) {
      backfilledPersons.add(personId);
      urlBackfills.push({ personId, linkedinUrl: counterpartyUrl });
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

  return { touchpoints, matchedConversations, skippedGroups, messagesUnmatched, urlBackfills };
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
 *   @param {(p:{ phase:'connections'|'messages', processed:number, total:number, created:number,
 *            enriched:number, interactionsAdded:number })=>void} [o.onProgress]  OPTIONAL progress
 *          callback fired as the connections loop and the message pass run, so a UI can show a live
 *          bar. Throttled (≈every PROGRESS_STEP rows + at each phase boundary) so a large archive
 *          doesn't flood the caller/IPC. Any callback error is swallowed — progress never breaks import.
 *   @param {(msg:string)=>void} [o.log]
 *   @param {() => boolean} [o.shouldAbort]  OPTIONAL cooperative-cancel probe. Checked between
 *          connections (and before the message pass) so a user-initiated cancel stops the run cleanly
 *          — already-imported people/interactions are left intact and the returned summary carries
 *          `canceled:true`. Never throws; a probe error is treated as "not aborted".
 * @returns {Promise<{ created:number, enriched:number, skippedConnections:number,
 *            interactionsAdded:number, messagesUnmatched:number, connections:number, messages:number,
 *            canceled:boolean }>}
 */
async function runLinkedinImport({ archive, appdb, forwardWrite, runExclusive, onProgress, log, shouldAbort } = {}) {
  const warn = typeof log === 'function' ? log : () => {};
  // Cooperative-cancel probe. Wrapped so a throwing/absent probe can never break the import (it just
  // reads as "keep going").
  const aborted = () => {
    if (typeof shouldAbort !== 'function') return false;
    try {
      return shouldAbort() === true;
    } catch {
      return false;
    }
  };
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
    canceled: false,
  };

  // Emit a progress tick (best-effort). `phase` is the current pass and `processed`/`total` scope the
  // bar; the running create/enrich/interaction tallies ride along so the UI can narrate as it goes.
  const emit = typeof onProgress === 'function' ? onProgress : null;
  const emitProgress = (phase, processed, total) => {
    if (!emit) return;
    try {
      emit({
        phase,
        processed,
        total,
        created: summary.created,
        enriched: summary.enriched,
        interactionsAdded: summary.interactionsAdded,
      });
    } catch {
      /* progress is decorative — a listener error must never break the import */
    }
  };
  // Throttle interval for the per-row connections tick (plus we always emit at the phase boundary).
  const PROGRESS_STEP = 50;

  // Owner is needed for Part B (message → interaction attribution). Creation no longer depends on the
  // messaged-counterparty cohort ('email-v2' policy), so we no longer derive that set for Part A.
  const owner = detectOwner(profileRows, messages);

  // Enrichment indexes (built ONCE from the pre-import snapshot). A person created earlier in this
  // batch won't appear in these indexes for a later row — accepted trade-off; a re-import reconciles it.
  const preFriends = appdb.listContactsForSearch();
  const urlIndex = buildLinkedinUrlIndex(preFriends);
  const uniqueNameIndex = buildUniqueNameIndex(connections, preFriends);

  // ── Part A: connections → contacts (create/enrich/skip), idempotent by fingerprint marker ──
  emitProgress('connections', 0, connections.length);
  let processedConnections = 0;
  for (const row of connections) {
    // Cooperative cancel: stop BEFORE touching the next connection so already-imported people stay
    // intact. Surface the current progress + the canceled flag and return without running Part B.
    if (aborted()) {
      summary.canceled = true;
      emitProgress('connections', processedConnections, connections.length);
      warn(`[linkedin] import canceled (${summary.created} created · ${summary.enriched} enriched)`);
      return summary;
    }
    processedConnections += 1;
    // Throttled tick (the multiple `continue` paths below all count as processed). The phase boundary
    // is emitted after the loop so the final create/enrich tally is always surfaced.
    if (processedConnections % PROGRESS_STEP === 0) {
      emitProgress('connections', processedConnections, connections.length);
    }
    const fingerprint = connectionFingerprint(row);
    // Unchanged, already-imported row → no-op (don't re-tag / re-create).
    if (appdb.hasLinkedinMarker(fingerprint)) {
      summary.skippedConnections += 1;
      continue;
    }
    // Rebuild the handle index right before EACH decision so a create earlier in this batch is
    // visible as a match to a later duplicate row (and to existing friends).
    const handleIndex = buildHandleIndexFromAppdb(appdb);
    const { op, input, reason } = buildConnectionWrite(row, handleIndex, {
      urlIndex,
      uniqueNameIndex,
    });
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
      if (op === 'create') {
        summary.created += 1;
        // Log the SUCCESS (name only — never the message body or other PII) so a run's created rows
        // are visible in the desktop log alongside the existing skip lines.
        warn(`[linkedin] created ${row.name}`);
      } else {
        summary.enriched += 1;
        warn(`[linkedin] enriched ${row.name}`);
      }
      appdb.addLinkedinMarker(fingerprint);
    } else {
      // A failed write is NOT marked, so a later re-import retries it.
      summary.skippedConnections += 1;
    }
  }

  // Connections phase complete — emit the boundary tick with the final create/enrich tally.
  emitProgress('connections', connections.length, connections.length);

  // Cooperative cancel at the phase boundary: don't start the (potentially large) message pass if the
  // user canceled while connections were finishing. Everything written so far is already durable.
  if (aborted()) {
    summary.canceled = true;
    warn(`[linkedin] import canceled (${summary.created} created · ${summary.enriched} enriched)`);
    return summary;
  }

  // ── Part B: messages → interaction touchpoints ──
  emitProgress('messages', 0, messages.length);
  if (!owner) {
    warn('[linkedin] owner could not be determined — skipping message attribution');
    summary.messagesUnmatched += messages.length;
    emitProgress('messages', messages.length, messages.length);
    return summary;
  }

  const existingFriends = appdb.listContactsForSearch();
  const handleIndex = buildHandleIndex(existingFriends);
  const nameIndex = buildNameIndex(connections, existingFriends, handleIndex);
  // Rebuild the URL index post-Part-A so connections that just set a linkedin_url attribute messages too.
  const messageUrlIndex = buildLinkedinUrlIndex(existingFriends);
  const { touchpoints, messagesUnmatched, urlBackfills } = deriveMessageTouchpoints({
    rows: messages,
    owner,
    nameIndex,
    urlIndex: messageUrlIndex,
  });
  summary.messagesUnmatched += messagesUnmatched;

  // Fill-empty backfill of people.linkedin_url from message profile URLs (never overwrites).
  if (Array.isArray(urlBackfills) && urlBackfills.length && typeof appdb.fillLinkedinUrlIfEmpty === 'function') {
    for (const b of urlBackfills) {
      try {
        appdb.fillLinkedinUrlIfEmpty(b.personId, b.linkedinUrl);
      } catch (err) {
        warn(`[linkedin] linkedin_url backfill failed — ${err && err.message ? err.message : String(err)}`);
      }
    }
  }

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

  // Messages phase complete — final boundary tick with the interaction tally folded in.
  emitProgress('messages', messages.length, messages.length);

  return summary;
}

/** buildHandleIndex over the app's current contacts — a thin appdb-reading wrapper reused above. */
function buildHandleIndexFromAppdb(appdb) {
  return buildHandleIndex(appdb.listContactsForSearch());
}

/**
 * The exact in-progress copy for the desktop import toast's LinkedIn line, kept here (pure + tested)
 * so the wording + counts stay in one place. It intentionally says "reviewing" — a run REVIEWS the
 * whole export (every connection) but only IMPORTS the subset that create/enrich, so `imported` is the
 * REAL count so far (created + enriched), NOT the export total. `processed`/`total` scope the current
 * phase; `noun` follows the phase. The renderer mirrors this wording with its own thousands formatter.
 * @param {{ phase?:'connections'|'messages', processed?:number, total?:number, imported?:number }} o
 * @returns {string} e.g. "LinkedIn: reviewing 2,200 / 10,001 connections — 640 imported"
 */
function formatImportProgressLine({ phase, processed, total, imported } = {}) {
  const noun = phase === 'messages' ? 'messages' : 'connections';
  const fmt = (n) => Number(n || 0).toLocaleString('en-US');
  return `LinkedIn: reviewing ${fmt(processed)} / ${fmt(total)} ${noun} — ${fmt(imported)} imported`;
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
  // normalization helpers
  normalizeLinkedinUrl,
  linkedinNameKey,
  // owner + indexes
  detectOwner,
  buildNameIndex,
  buildLinkedinUrlIndex,
  buildUniqueNameIndex,
  buildMessagedCounterparties,
  connectionIsMessaged,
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
  formatImportProgressLine,
};
