'use strict';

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

module.exports = {
  OUTREACH_SIGNATURES,
  isDunbarOutreach,
};
