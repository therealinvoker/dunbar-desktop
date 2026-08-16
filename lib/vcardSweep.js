'use strict';

// vCARD SWEEP orchestrator — the "Share My Info" sibling of infoReplySweep. When a FRIEND shares a
// contact card in Messages (a `.vcf` / `public.vcard` attachment), we detect it, parse it, and route
// the CHANGED fields into the SAME confirm-then-apply review surface as the text-back path (a toast →
// the friend's card "Suggested updates"). Because a vCard is STRUCTURED there is no LLM here.
//
//   inbound chat.db vcard attachments ─► whose card is this? ─► extractVcardFields ─► re-validate
//                                                            ─► diff vs stored ─► proposals
//
// "Whose card is this?" is a question in its own right (`resolveCardSubject`), because the answer is
// often "not the sender's": people forward a brother's, a plumber's, a colleague's card. Attributing to
// the sender by default wrote a third party's email and phone number onto the sender's record.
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

const { extractVcardFields, extractVcardIdentity } = require('./vcard');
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

/**
 * Collapse a person's name to a comparison key — letters and digits only, lowercased.
 *
 * Spacing and punctuation are discarded rather than normalized because the SAME person is written
 * inconsistently across an address book and a shared card: "Mary-Jane O'Hara", "mary jane ohara",
 * "MaryJane OHara". Treating a hyphen or apostrophe as a word break would make those different people.
 * Names that differ in their actual LETTERS still differ, which is all that matters here — "Ethan Reid"
 * never collapses onto "Ryan Reid".
 */
function nameKey(value) {
  return String(value == null ? '' : value)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, '');
}

/**
 * Decide WHO a shared contact card is about — the crux of not writing one person's details onto
 * another's record.
 *
 * A card arriving in a conversation says nothing about whose details it holds. People share their own
 * card to pass on a new address; they equally share a friend's, a plumber's, or a brother's. Attributing
 * by SENDER alone (the original bug) took a card for "Ethan Reid" and proposed Ethan's email and phone
 * number as updates to Ryan, the brother who forwarded it.
 *
 * So identify the card's SUBJECT, in order of how much the evidence is worth:
 *
 *   1. CONTACT POINTS. Every email/phone on the card is looked up in the same handle index the sweep
 *      already uses. A hit is near-proof: these are the values Dunbar reaches that person on. This
 *      settles both cases at once — matching the SENDER means they shared their own card, matching
 *      SOMEONE ELSE means the card is about that other friend, and the update belongs on their record.
 *      All the card's contact points are consulted, not the best-picked one, so a friend announcing a
 *      new number is still recognized by the old one listed beside it.
 *   2. NAME, but only as a fallback and only when it is UNAMBIGUOUS. Needed for the genuine case where
 *      every contact point on the card is new — precisely the update worth having. A name matching
 *      exactly one known person identifies them; matching several identifies nobody.
 *
 * Anything else returns null and the card is dropped. That is the point: misattributing personal
 * details is a worse failure than missing an update, so absent real evidence this FAILS CLOSED rather
 * than guessing at the sender.
 *
 * @param {{name?:string, values?:string[]}} identity  from `extractVcardIdentity`
 * @param {Map<string,string>} index                   handle key → personId (`buildHandleIndex`)
 * @param {Array<{personId:string, name?:string}>} roster
 * @returns {{personId:string, via:'handle'|'name'}|null}
 */
function resolveCardSubject(identity, index, roster) {
  const values = identity && Array.isArray(identity.values) ? identity.values : [];
  for (const value of values) {
    const personId = resolvePersonId(value, index);
    if (personId) return { personId, via: 'handle' };
  }

  const key = nameKey(identity && identity.name);
  if (!key) return null;
  const named = [];
  for (const person of Array.isArray(roster) ? roster : []) {
    if (person && person.personId && nameKey(person.name) === key) named.push(person.personId);
  }
  // Exactly one, or we cannot say who is meant. Two friends named "Chris Taylor" and a card for one of
  // them is a coin flip, and this is not a place to flip coins.
  if (named.length === 1) return { personId: named[0], via: 'name' };
  return null;
}

/**
 * A short, single-line excerpt describing the shared card, shown on the friend card for context.
 *
 * Names the SHARER whenever they aren't the subject, because the excerpt sits on the subject's card
 * and would otherwise read as though they sent it themselves — the same misattribution in prose that
 * `resolveCardSubject` prevents in the data.
 */
function vcardExcerpt(name, sharerName) {
  const who = String(name || '').trim();
  const sharer = String(sharerName || '').trim();
  if (sharer && sharer !== who) {
    return who ? `${sharer} shared a contact card for ${who}` : `${sharer} shared a contact card`;
  }
  return who ? `Shared a contact card for ${who}` : 'Shared a contact card';
}

/**
 * Turn inbound vCard `cards` into confirm-then-apply proposals for the friends the cards are ABOUT.
 *
 * Two independent questions, and conflating them was the bug this guards against:
 *   * WHO SENT IT decides whether we look at the card at all. The sender handle is resolved through the
 *     miner's handle index (`buildHandleIndex` over `people`, the SAME `listContactsForSearch`-shaped
 *     rows the self-update poll uses); a card from a stranger is ignored.
 *   * WHO IT IS ABOUT decides whose record may be updated, and is answered separately by
 *     {@link resolveCardSubject}. A card that cannot be tied to a known person updates nobody.
 *
 * So a friend sharing their own card still updates their details — the feature's purpose — while a
 * friend forwarding someone else's card either updates THAT person, if Dunbar knows them, or is
 * dropped. It never lands on the sender by default.
 *
 * NO pending request/token is required. The parsed values are re-validated by `extractInfoAnswers` (so
 * a malformed field is dropped exactly like in the text-back path) and only fields that DIFFER from the
 * stored value are proposed. A card that changes nothing produces no proposal. Pure — no side effects.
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

  // Newest card per SUBJECT wins (a friend may re-share; take the latest snapshot). Keyed by who the
  // card is about, not who sent it, so two people forwarding the same person's card don't fight.
  const bestByPerson = new Map();
  let unattributed = 0;
  for (const card of list) {
    if (!card || !card.vcard) continue;
    const senderId = resolvePersonId(card.handle, index);
    if (!senderId) continue; // sender isn't a known friend → skip (no strangers)
    const subject = resolveCardSubject(extractVcardIdentity(card.vcard), index, roster);
    if (!subject) {
      // A card we can't tie to anyone — typically a third party Dunbar doesn't know. Dropped rather
      // than pinned on the sender.
      unattributed += 1;
      continue;
    }
    const personId = subject.personId;
    const at = Number(card.timestampMs);
    const existing = bestByPerson.get(personId);
    if (!existing || (Number.isFinite(at) && at > Number(existing.card.timestampMs))) {
      // The sender rides along with the card: once the subject turns out to be someone else, the copy
      // has to name who did the sharing, and only this loop knows which card won.
      bestByPerson.set(personId, { card, senderId });
    }
  }
  diag({ event: 'resolved', cards: list.length, matchedSenders: bestByPerson.size, unattributed });

  const proposals = [];
  for (const [personId, { card, senderId }] of bestByPerson) {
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

    // Who forwarded it, when that isn't the person it's about. Present ONLY for a third-party share,
    // so every surface can branch on its mere existence and self-share copy stays exactly as it was.
    const sharer = senderId !== personId ? byId.get(senderId) : null;
    const sharedBy = sharer ? { personId: senderId, name: String(sharer.name || '').trim() } : null;

    proposals.push({
      personId,
      fields,
      answers: changed,
      ...(sharedBy ? { sharedBy } : null),
      reply: { text: vcardExcerpt(parsed.name || person.name, sharedBy && sharedBy.name) },
    });
  }
  diag({ event: 'proposals', count: proposals.length });
  return proposals;
}

/**
 * Turn inbound vCard `cards` into fill-empty PHOTO fills for the friends the cards are ABOUT
 * (Capability B). Kept SEPARATE from `buildVcardProposals` because a photo isn't a reviewable text
 * field — it rides the token-less `applyInfoAnswerToPerson` seam directly (auto-pickup), where the app
 * applies it FILL-EMPTY (never clobbering an existing avatar) and stamps `info_updated_at`.
 *
 * Subject attribution matters MORE here than on the text path, because there is no review step: a
 * misattributed photo is written straight to a friend's avatar. So the same {@link resolveCardSubject}
 * gate applies — a forwarded card of someone else can never become the sender's face — and an
 * unattributable card is dropped.
 *
 * Newest card per subject wins; only cards with a renderable, size-capped photo (see
 * `extractVcardPhoto` — HEIC/remote/oversized already dropped) are emitted. The fill-empty +
 * no-op-when-present decision lives app-side, so re-sweeps are idempotent (once the friend has a photo
 * the apply no-ops — no re-stamp). Pure; no side effects.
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
    if (!resolvePersonId(card.handle, index)) continue; // sender isn't a known friend → skip (no strangers)
    const subject = resolveCardSubject(extractVcardIdentity(card.vcard), index, roster);
    if (!subject) continue; // can't say whose face this is → never guess at the sender
    const personId = subject.personId;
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
  resolveCardSubject,
  nameKey,
  keepChangedFields,
  birthdayChanged,
  addressKey,
  resolveAttachmentPath,
  isVcardAttachment,
  buildVcardScanQuery,
  scanVcardAttachments,
};
