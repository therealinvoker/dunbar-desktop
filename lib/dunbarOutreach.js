'use strict';

// CANDIDATE-NOISE filters shared by the iMessage + WhatsApp producers: text-level predicates that
// drop messages which are not real relationship signal before they ever reach the model.
//   • isDunbarOutreach  — Dunbar's OWN automated request-info / friend-update templates.
//   • isTapbackText     — iMessage tapback/reaction messages ("Reacted ❤️ to \"…\"", "Loved \"…\"").
//
// Dunbar-generated OUTREACH filter: drops the app's OWN automated request-info / friend-update
// messages from the candidate set so the on-device model never mines a relationship out of Dunbar's
// templated copy (a false positive — e.g. "Ryan Holmes · husband" extracted from
// "…this is Ryan Holmes's assistant Dunbar. Ryan Holmes asked me to reach out…").
//
// The canonical template lives in dunbar-app `src/lib/info-request.ts`
// (`buildInfoRequestMessage`), which emits:
//   "Hi {firstname}, this is {userName}'s assistant Dunbar.\n\n
//    {firstName} asked me to reach out so I can help them keep in better touch with you.
//    They were hoping to get your {fields}.\n\n…"
// and the iMessage-extension variant ("This is {name}'s assistant Dunbar. {name} asked me to help
// them keep in better touch.").
//
// We match on a SMALL set of distinctive, name-INDEPENDENT signature phrases (the templated user
// name is interpolated around them, so we deliberately avoid it). Matching any one is enough. These
// phrases don't occur in ordinary human messages, so legitimate messages ("my wife Paola…") are
// never dropped.

/** Distinctive invariant fragments of the Dunbar outreach templates (lowercased, space-normalized). */
const OUTREACH_SIGNATURES = [
  // "…this is {name}'s assistant Dunbar." — the assistant's self-identification (both templates).
  'assistant dunbar',
  // The request-info body's invariant middle (the leading first name is interpolated BEFORE this).
  'asked me to reach out so i can help them keep in better touch',
  // The CLOSING ACKNOWLEDGEMENT ("◎ Thank you Brian. I've updated your information with Ryan.") —
  // see lib/infoAckMessage.js ACK_SIGNATURE. Unlike the two above, this one is load-bearing for LOOP
  // SAFETY, not just extraction quality: the acknowledgement is an OUTBOUND message that lands in the
  // same thread the reply sweep reads, so without this signature it could be matched as the friend's
  // reply and acknowledged in turn — the assistant thanking itself. Kept apostrophe-free so a
  // straight-vs-typographic quote can never break the match.
  'updated your information',
];

/** Lowercase + collapse all whitespace runs to single spaces so line-wrapped copy still matches. */
function normalize(text) {
  return String(text || '').toLowerCase().replace(/\s+/g, ' ').trim();
}

/**
 * True when `text` is one of Dunbar's own automated outreach/request-info messages (and must NOT be
 * fed to the extractor). Case-insensitive and resilient to the interpolated name + line wrapping.
 * @param {string} text
 * @returns {boolean}
 */
function isDunbarOutreach(text) {
  const norm = normalize(text);
  if (!norm) return false;
  return OUTREACH_SIGNATURES.some((sig) => norm.includes(sig));
}

// ------------------------------------------------ tapback / reaction filter
// An iMessage tapback's body is the SYSTEM-GENERATED "<verb> <quoted copy of someone else's original
// message>" — e.g. `Reacted ❤️ to "Hi you guys!!"`, `Loved "see you Sunday"`, `Laughed at "…"`.
// The quoted text is NOT the reactor's own words (wrong words AND wrong speaker), so mining a
// relationship from it is always wrong. The authoritative signal is chat.db's
// `associated_message_type` (non-zero → tapback); this TEXT fallback covers decode-only paths.
//
// Tightness: we anchor on the reaction-QUOTE SHAPE, not just the leading verb — the verb must be
// immediately followed by an opening quote (classic tapbacks) or by "<reaction> to \"" (modern
// "Reacted … to" form). So a legitimate message like `Liked the restaurant we went to` (no quoted
// segment right after the verb) is never dropped.
const TAPBACK_RE = new RegExp(
  '^(?:'
    // Modern: "Reacted <emoji/word> to \"…\"" — bounded run before the required "to \"".
    + 'reacted\\b[^\\n]{0,40}?\\bto\\s+[“"”]'
    // Classic: "<verb> \"…\"" — the verb is immediately followed by the opening quote.
    + '|(?:loved|liked|disliked|emphasized|questioned|laughed at)\\s+[“"”]'
    + ')',
  'iu',
);

/**
 * True when `text` is an iMessage tapback/reaction message (system-generated "<verb> \"<quote>\"").
 * Anchored on the reaction-quote shape so ordinary human messages that merely start with a similar
 * word (e.g. "Liked the restaurant we went to") are NOT dropped. Case-insensitive; tolerates leading
 * whitespace.
 * @param {string} text
 * @returns {boolean}
 */
function isTapbackText(text) {
  const t = String(text || '').trimStart();
  if (!t) return false;
  return TAPBACK_RE.test(t);
}

/**
 * True when a chat.db `associated_message_type` marks the row as a tapback (add: 2000–2005,
 * remove: 3000–3005). Normal messages are 0; NULL is treated as 0. This is the AUTHORITATIVE signal.
 * @param {number|string|null|undefined} associatedMessageType
 * @returns {boolean}
 */
function isReactionMessageType(associatedMessageType) {
  const n = Number(associatedMessageType);
  return Number.isFinite(n) && n !== 0;
}

module.exports = {
  OUTREACH_SIGNATURES,
  isDunbarOutreach,
  isTapbackText,
  isReactionMessageType,
};
