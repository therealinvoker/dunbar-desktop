'use strict';

// vCARD SWEEP orchestrator — the "Share My Info" sibling of infoReplySweep. When a FRIEND shares a
// contact card in Messages (a `.vcf` / `public.vcard` attachment), we detect it, parse it, and route
// the CHANGED fields into the SAME confirm-then-apply review surface as the text-back path (a toast →
// the friend's card "Suggested updates"). Because a vCard is STRUCTURED there is no LLM here.
//
//   inbound chat.db vcard attachments ─► extractVcardFields ─► re-validate ─► diff vs stored ─► proposals
//
//   proposals = [{ personId, fields, answers, reply:{text} }]   (NO token — the card is unsolicited)
//
// Two seams, mirroring infoReplySweep: `buildVcardProposals` is PURE (parser + matcher + diff, all
// injected) so it unit-tests with synthetic rows and no driver; `scanVcardAttachments` is the one
// impure entry point (lazy-requires the SQLite driver + chat.db, READ-ONLY, and reads the attachment
// files off disk).

const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');

const { extractVcardFields } = require('./vcard');
const { extractInfoAnswers, INFO_FIELDS } = require('./infoAnswerExtract');
const { buildHandleIndex, resolvePersonId } = require('./selfUpdatePoll');
const { normalizeEmail, phoneMatchKey } = require('dunbar-app/src/utils');
const { appleDateToMs } = require('./infoReplySweep');

const DEFAULT_CHAT_DB = path.join(os.homedir(), 'Library', 'Messages', 'chat.db');

/** Collapse an address to a stable comparison key (case/format-insensitive) for change detection. */
function addressKey(value) {
  return String(value == null ? '' : value)
    .toLowerCase()
    .replace(/[\s,]+/g, ' ')
    .trim();
}

/** True when the parsed birthday differs from the stored one (a new value, month/day, or added year). */
function birthdayChanged(next, current) {
  if (!next) return false;
  if (!current) return true;
  if (next.month !== current.month || next.day !== current.day) return true;
  // Same month/day: a newly-supplied year that differs is a change; a card WITHOUT a year never
  // downgrades a stored year.
  if (next.year != null && next.year !== current.year) return true;
  return false;
}

/**
 * Keep only the validated fields whose value DIFFERS from the friend's currently-stored value. `answers`
 * is the re-validated payload (from extractInfoAnswers); `current` is `{ email, phone, mailingAddress,
 * birthday }` for the matched person. Returns a `{ answers, fields }` restricted to real changes.
 */
function keepChangedFields(answers, current = {}) {
  const changed = {};
  if (answers.email && normalizeEmail(answers.email) !== normalizeEmail(current.email || '')) {
    changed.email = answers.email;
  }
  if (answers.phone && phoneMatchKey(answers.phone) !== phoneMatchKey(current.phone || '')) {
    changed.phone = answers.phone;
  }
  if (answers.mailing_address && addressKey(answers.mailing_address) !== addressKey(current.mailingAddress || '')) {
    changed.mailing_address = answers.mailing_address;
  }
  if (answers.birthday && birthdayChanged(answers.birthday, current.birthday || null)) {
    changed.birthday = answers.birthday;
  }
  return { answers: changed, fields: Object.keys(changed) };
}

/** A short, single-line excerpt describing the shared card, shown on the friend card for context. */
function vcardExcerpt(name) {
  const who = String(name || '').trim();
  return who ? `Shared a contact card for ${who}` : 'Shared a contact card';
}

/**
 * Turn inbound vCard `cards` into confirm-then-apply proposals for the friends they were sent BY. Each
 * card's sender handle is resolved to a personId via the miner's handle index (`buildHandleIndex` over
 * `people`, the SAME `listContactsForSearch`-shaped rows the self-update poll uses) — a card from an
 * unknown sender is skipped (no suggestions for strangers). NO pending request/token is required. The
 * parsed values are re-validated by `extractInfoAnswers` (so a malformed field is dropped exactly like
 * in the text-back path) and only fields that DIFFER from the stored value are proposed. A card that
 * changes nothing produces no proposal. Pure — no side effects.
 *
 * @param {object} o
 * @param {Array<{handle:string, vcard:string, timestampMs?:number}>} o.cards  inbound cards (from scan)
 * @param {Array<{personId:string, name?:string, values:string[],
 *          current:{email?:string,phone?:string,mailingAddress?:string,
 *                   birthday?:{month:number,day:number,year?:number}|null}}>} o.people
 * @param {(event:object)=>void} [o.onDiag]  optional NON-PII diagnostics sink (counts + field NAMES
 *   only — never card contents or values) for observability. Never affects behavior.
 * @returns {Array<{personId:string, fields:string[], answers:object, reply:{text:string}}>}
 */
function buildVcardProposals({ cards, people, onDiag } = {}) {
  const diag = typeof onDiag === 'function' ? onDiag : () => {};
  const list = Array.isArray(cards) ? cards : [];
  const roster = Array.isArray(people) ? people : [];
  if (!list.length || !roster.length) {
    diag({ event: 'skip', cards: list.length, people: roster.length });
    return [];
  }

  const index = buildHandleIndex(roster); // handle → personId (miner's matcher, reused verbatim)
  const byId = new Map(roster.map((p) => [p.personId, p]));

  // Newest card per person wins (a friend may re-share; take the latest snapshot).
  const bestByPerson = new Map();
  for (const card of list) {
    if (!card || !card.vcard) continue;
    const personId = resolvePersonId(card.handle, index);
    if (!personId) continue; // sender isn't a known friend → skip (no strangers)
    const at = Number(card.timestampMs);
    const existing = bestByPerson.get(personId);
    if (!existing || (Number.isFinite(at) && at > Number(existing.timestampMs))) {
      bestByPerson.set(personId, card);
    }
  }
  diag({ event: 'resolved', cards: list.length, matchedSenders: bestByPerson.size });

  const proposals = [];
  for (const [personId, card] of bestByPerson) {
    const person = byId.get(personId);
    if (!person) continue;
    const parsed = extractVcardFields(card.vcard);
    if (!parsed) continue;

    // Re-validate the STRUCTURED values through the same validators the text-back path uses (empty
    // reply text → the deterministic extractors no-op and only the vCard-supplied values are checked).
    const modelExtraction = {
      email: parsed.email || null,
      phone: parsed.phone || null,
      mailing_address: parsed.mailing_address || null,
      birthday: parsed.birthday || null,
    };
    const { answers } = extractInfoAnswers('', INFO_FIELDS, modelExtraction);

    // Only surface fields that actually CHANGED versus what Dunbar already stores.
    const { answers: changed, fields } = keepChangedFields(answers, person.current || {});
    if (!fields.length) continue;

    proposals.push({
      personId,
      fields,
      answers: changed,
      reply: { text: vcardExcerpt(parsed.name || person.name) },
    });
  }
  diag({ event: 'proposals', count: proposals.length });
  return proposals;
}

/**
 * Turn inbound vCard `cards` into fill-empty PHOTO fills for the friends who shared them (Capability B).
 * Kept SEPARATE from `buildVcardProposals` because a photo isn't a reviewable text field — it rides
 * the token-less `applyInfoAnswerToPerson` seam directly (auto-pickup), where the app applies it
 * FILL-EMPTY (never clobbering an existing avatar) and stamps `info_updated_at`. Each card's sender is
 * resolved to a friend via the SAME handle index; newest card per person wins; only cards with a
 * renderable, size-capped photo (see `extractVcardPhoto` — HEIC/remote/oversized already dropped) are
 * emitted. The fill-empty + no-op-when-present decision lives app-side, so re-sweeps are idempotent
 * (once the friend has a photo the apply no-ops — no re-stamp). Pure; no side effects.
 *
 * @param {{cards?:Array<{handle:string,vcard:string,timestampMs?:number}>,
 *          people?:Array<{personId:string,values:string[]}>}} o
 * @returns {Array<{personId:string, photo:string}>}
 */
function buildVcardPhotoFills({ cards, people } = {}) {
  const list = Array.isArray(cards) ? cards : [];
  const roster = Array.isArray(people) ? people : [];
  if (!list.length || !roster.length) return [];

  const index = buildHandleIndex(roster);
  const bestByPerson = new Map();
  for (const card of list) {
    if (!card || !card.vcard) continue;
    const personId = resolvePersonId(card.handle, index);
    if (!personId) continue; // sender isn't a known friend → skip (no strangers)
    const at = Number(card.timestampMs);
    const existing = bestByPerson.get(personId);
    if (!existing || (Number.isFinite(at) && at > Number(existing.timestampMs))) {
      bestByPerson.set(personId, card);
    }
  }

  const fills = [];
  for (const [personId, card] of bestByPerson) {
    const parsed = extractVcardFields(card.vcard);
    if (!parsed || !parsed.photo) continue;
    fills.push({ personId, photo: parsed.photo });
  }
  return fills;
}

/** Apple-attachment path → absolute path, expanding a leading `~` to the home directory. */
function resolveAttachmentPath(filename) {
  const f = String(filename == null ? '' : filename).trim();
  if (!f) return '';
  if (f === '~') return os.homedir();
  if (f.startsWith('~/')) return path.join(os.homedir(), f.slice(2));
  return f;
}

/** True when a chat.db attachment row looks like a shared contact card (by UTI, mime, or filename). */
function isVcardAttachment(row) {
  const uti = String(row.uti || '').toLowerCase();
  const mime = String(row.mime || '').toLowerCase();
  const name = String(row.transfer_name || row.filename || '').toLowerCase();
  return uti === 'public.vcard' || mime === 'text/vcard' || mime === 'text/x-vcard' || name.endsWith('.vcf');
}

/**
 * The inbound-vCard-attachment scan query: INBOUND (is_from_me = 0) messages joined to their
 * attachments, filtered to contact cards (vCard UTI / mime / `.vcf` name), optionally bounded by a
 * Mac-seconds cutoff, most-recent first.
 */
function buildVcardScanQuery(cutoffMacSeconds) {
  const { macDateSecondsExpr } = require('dunbar-app/src/utils');
  const dateSecs = macDateSecondsExpr('m.date');
  const conds = ['m.is_from_me = 0'];
  if (cutoffMacSeconds !== null && cutoffMacSeconds !== undefined) {
    conds.push(`${dateSecs} >= ${cutoffMacSeconds}`);
  }
  conds.push(
    "(lower(a.uti) = 'public.vcard' OR lower(a.mime_type) IN ('text/vcard','text/x-vcard') " +
      "OR lower(a.filename) LIKE '%.vcf' OR lower(a.transfer_name) LIKE '%.vcf')",
  );
  const where = `WHERE ${conds.join('\n  AND ')}\n`;
  return `
SELECT m.ROWID          AS rowid,
       m.date           AS date,
       m.is_from_me     AS is_from_me,
       h.id             AS handle,
       a.filename       AS filename,
       a.mime_type      AS mime,
       a.uti            AS uti,
       a.transfer_name  AS transfer_name
FROM message m
JOIN message_attachment_join maj ON maj.message_id = m.ROWID
JOIN attachment a ON a.ROWID = maj.attachment_id
LEFT JOIN handle h ON m.handle_id = h.ROWID
${where}ORDER BY m.date DESC
`;
}

/**
 * Read chat.db READ-ONLY for INBOUND vCard attachments, resolve each attachment file off disk, and
 * return normalized cards `{ handle, vcard, timestampMs, filename }` for `buildVcardProposals`. Missing
 * DB → [] (soft); an EXISTING-but-unreadable DB throws (FDA revoked / driver ABI) so the caller can
 * surface it. Unreadable/oversized/binary attachment files are skipped (best-effort per row).
 *
 * @param {{chatDb?:string, sinceMs?:number|null, cap?:number, readFile?:Function}} [o]
 */
function scanVcardAttachments({
  chatDb = DEFAULT_CHAT_DB,
  sinceMs = null,
  cap = 500,
  readFile = fs.readFileSync,
} = {}) {
  if (!fs.existsSync(chatDb)) return [];

  const { openReadonly } = require('dunbar-app/src/sqlite');
  const { dateToMacSeconds } = require('dunbar-app/src/utils');
  const cutoff = Number.isFinite(sinceMs) ? dateToMacSeconds(new Date(sinceMs)) : null;

  let db;
  try {
    db = openReadonly(chatDb);
  } catch (err) {
    throw new Error(
      `Could not open the Messages database (chat.db): ${err && err.message ? err.message : String(err)}`,
    );
  }

  const cards = [];
  try {
    for (const row of db.prepare(buildVcardScanQuery(cutoff)).iterate()) {
      if (!isVcardAttachment(row)) continue;
      const filePath = resolveAttachmentPath(row.filename);
      if (!filePath) continue;
      let vcard = '';
      try {
        // Contact cards are tiny text files; a huge file is almost certainly not a vCard, so skip it.
        const stat = fs.statSync(filePath);
        if (stat.size > 512 * 1024) continue;
        vcard = String(readFile(filePath, 'utf8'));
      } catch {
        continue; // file moved/purged/unreadable — nothing to propose from this row
      }
      if (!vcard.toUpperCase().includes('BEGIN:VCARD')) continue;
      cards.push({
        handle: row.handle || '',
        vcard,
        timestampMs: appleDateToMs(row.date),
        filename: row.filename || '',
      });
      if (cards.length >= cap) break;
    }
  } finally {
    db.close();
  }
  return cards;
}

module.exports = {
  DEFAULT_CHAT_DB,
  buildVcardProposals,
  buildVcardPhotoFills,
  keepChangedFields,
  birthdayChanged,
  addressKey,
  resolveAttachmentPath,
  isVcardAttachment,
  buildVcardScanQuery,
  scanVcardAttachments,
};
