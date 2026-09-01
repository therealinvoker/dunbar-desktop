'use strict';

// CLOSING ACKNOWLEDGEMENT (pure) — the "◎ Thank you Brian. I've updated your information with Ryan."
// note Dunbar sends after a friend's reply to an Assistant Request has actually been stored.
//
// ── The one thing this must never do ────────────────────────────────────────────────────────────
// Claim an update that didn't happen. The acknowledgement is the ONLY part of this pipeline the
// FRIEND sees, so a thank-you sent after a failed or rejected extraction is a lie told on the user's
// behalf to someone they care about. {@link buildInfoAckMessage} therefore returns `null` — not a
// softened message — unless it is given at least one field that was genuinely applied. The caller is
// responsible for only passing fields the repository confirmed it wrote (see main.js
// `info-textback-apply`, which only acknowledges after the real write seam returns ok).
//
// This is not hypothetical: a reply of "2" was recently matched to an unrelated iMessage and nearly
// grounded as a mailing address. `isPlausibleAddress` in lib/infoAnswerExtract.js now rejects that,
// and this module is the second half of the same defence — if the plausibility gate drops everything,
// there is nothing to acknowledge and the friend correctly hears nothing at all.
//
// ── Why silence is the right answer to a failed extraction ──────────────────────────────────────
// The alternatives are worse. "Sorry, I didn't understand that" tells a friend their goodwill was
// wasted and invites a second reply that would fail the same way; asking again is nagging on the
// user's behalf. Staying silent leaves the request pending, so the friend's next real reply is still
// matched by the ordinary sweep and can still be applied — nothing is lost, and the user retains the
// option of following up as a human. Silence is also what the user would do.
//
// ── Partial answers ────────────────────────────────────────────────────────────────────────────
// Partial is the COMMON case: asked for a mailing address and a birthday, a friend typically sends
// one. We thank them for what arrived and never mention what didn't, because the request row stays
// `pending` (the app closes it on its own terms) — so the outstanding field is still covered by the
// normal flow without spending the friend's patience on a chaser. That also keeps the copy honest:
// enumerating what we still want would turn a thank-you into a second ask, which is precisely what
// the user asked not to do.

/** Honorifics dropped from the front of a name (mirrors dunbar-app `src/lib/format.ts` HONORIFICS). */
const HONORIFICS = new Set(['mr', 'mrs', 'ms', 'miss', 'mx', 'dr', 'prof', 'professor', 'sir', 'rev']);

/**
 * The invariant, apostrophe-free fragment of the acknowledgement copy.
 *
 * Registered in `lib/dunbarOutreach.js` OUTREACH_SIGNATURES so the acknowledgement is filtered out of
 * BOTH the on-device miner and the reply matcher. Without it the note we just sent could be read back
 * as a friend's reply and acknowledged in turn — an assistant talking to itself. Deliberately carries
 * no apostrophe so a straight/typographic quote difference can never break the match.
 */
const ACK_SIGNATURE = 'updated your information';

/**
 * The sign-off line, on its own after a blank line.
 *
 * Deliberately a plain, fully-qualified URL. This is plain text in Messages, so the link has to be
 * readable as written — any markup would be shown literally — and including the `https://` scheme lets
 * Messages auto-linkify it so a friend receiving an unexplained note about their details can tap
 * straight through to see where it came from. Kept separate from {@link ACK_SIGNATURE}, which is what
 * the loop filter keys on: the sign-off may be reworded freely without weakening our ability to
 * recognise our own messages.
 */
const ACK_SIGN_OFF = '— Dunbar · https://thedunbar.app';

/**
 * PURE: the greeting first name for a contact, or `''` when there isn't a usable one.
 *
 * Mirrors dunbar-app's `personNameParts` + `firstNameOf` cleaning (trailing "@ location" and
 * bracketed qualifiers stripped, a `Last, First` comma form reordered, honorifics dropped, edge
 * punctuation trimmed) so a friend is greeted the same way here as everywhere else in the product.
 *
 * It DIVERGES from the app on one point: where `firstNameOf` falls back to the literal "there" (which
 * reads fine as "Hi there"), this returns `''`, because "Thank you there" does not. The caller drops
 * the name from the sentence instead. Cases that intentionally yield `''`:
 *   - no name at all, or nothing left after cleaning;
 *   - a name that is really a HANDLE — a phone number or an email address — which is what an
 *     unmatched imported contact carries, and addressing someone as "Thank you +16045551212" is
 *     worse than not naming them.
 *
 * @param {unknown} rawName
 * @returns {string} the first name, or '' when none is usable
 */
function firstNameForGreeting(rawName) {
  let s = String(rawName == null ? '' : rawName).trim();
  if (!s) return '';

  // Strip a trailing " @ location" qualifier, then any trailing bracketed segment.
  const at = s.indexOf(' @ ');
  if (at >= 0) s = s.slice(0, at).trim();
  let prev;
  do {
    prev = s;
    s = s.replace(/[([{][^)\]}]*[)\]}]\s*$/, '').trim();
  } while (s !== prev);

  // "Chen, Brian" → "Brian Chen" (only the classic single-surname-before-comma form).
  const comma = s.indexOf(',');
  if (comma >= 0) {
    const before = s.slice(0, comma).trim();
    const after = s.slice(comma + 1).trim();
    if (before && after && !before.includes(' ')) s = `${after} ${before}`;
  }

  let parts = s
    .split(/\s+/)
    .filter((t) => !t.includes('@'))
    .map((t) => t.replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, ''))
    .filter(Boolean);
  while (parts.length > 1 && HONORIFICS.has(parts[0].toLowerCase().replace(/\./g, ''))) {
    parts = parts.slice(1);
  }
  const first = parts[0] || '';
  if (!first) return '';
  // A "name" with no letters is a handle (phone number, numeric id) — don't greet with it.
  if (!/[A-Za-z]/.test(first)) return '';
  // A lone initial ("R") is not a name worth using.
  if (first.replace(/[^A-Za-z]/g, '').length < 2) return '';
  return first;
}

/**
 * PURE: build the closing acknowledgement, or `null` when there is nothing honest to say.
 *
 * Returns `null` — meaning SEND NOTHING — when `appliedFields` is empty, which is the guard that
 * keeps the copy truthful (see the module header). Matches the outbound style of dunbar-app's
 * `buildInfoRequestMessage`: the "◎ " bullseye glyph on the greeting line and the same
 * first-person-assistant voice.
 *
 * The owner is referred to by FIRST name only ("with Ryan"), like the request template's later
 * mentions; an unknown owner name simply drops that clause rather than leaving a gap.
 *
 * @param {object} o
 * @param {string} [o.name]           the friend's stored display name
 * @param {string} [o.ownerName]      the user's display name (`user_display_name`)
 * @param {string[]} [o.appliedFields] field keys the repository CONFIRMED it wrote
 * @returns {string|null}
 */
function buildInfoAckMessage({ name, ownerName, appliedFields } = {}) {
  const applied = Array.isArray(appliedFields) ? appliedFields.filter((f) => typeof f === 'string' && f) : [];
  if (!applied.length) return null;

  const first = firstNameForGreeting(name);
  const owner = firstNameForGreeting(ownerName);

  const thanks = first ? `◎ Thank you ${first}.` : '◎ Thank you.';
  const updated = owner ? `I've updated your information with ${owner}.` : "I've updated your information.";
  return `${thanks} ${updated} Have a great day!\n\n${ACK_SIGN_OFF}`;
}

module.exports = {
  ACK_SIGNATURE,
  ACK_SIGN_OFF,
  HONORIFICS,
  firstNameForGreeting,
  buildInfoAckMessage,
};
