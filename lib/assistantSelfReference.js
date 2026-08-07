'use strict';

// SELF-REFERENCE + SIGN-OFF logic for Assistant family findings. PURE + text-only, so the whole thing
// is unit-testable with no DB, no model, and no Electron. Two independent concerns live here:
//
//   1. THE SELF-REFERENCE GUARD (`subjectResolvesToContact`) — a safety net. A family finding attached
//      to contact C asserts "C's <relationship> is <name>". If <name> resolves to C ITSELF the claim is
//      nonsense on its face ("Rick Holmes's uncle is Rick Holmes") and must never reach the review
//      list, no matter how it arose. The shape that slipped through in the wild was a KINSHIP-PREFIXED
//      first name — subject "Uncle Rick" on contact "Rick Holmes" — so plain string equality is not
//      enough.
//
//   2. SIGN-OFF SELF-IDENTIFICATION (`detectSignoffRelation`) — the reason that finding existed. An
//      INBOUND message ending "Uncle Rick." is the SENDER telling the RECIPIENT how they are related.
//      The recipient is the app owner, so the real fact is "Rick Holmes is YOUR uncle" — a relationship
//      on the owner's You card, not a family member of Rick's.
//
// The two are deliberately separate: the guard drops the bad row even when sign-off detection doesn't
// fire (a different phrasing, a model quirk), and sign-off detection emits the good row even when the
// guard has already dropped the bad one.

// This module is imported BY lib/assistantGuards, so it deliberately imports nothing from it (a cycle
// would leave FAMILY_REL undefined at load time). The one invariant that spans the two — every
// canonical relationship below must be a member of the guard's FAMILY_REL vocabulary — is asserted in
// test/assistantSelfReference.test.js instead.

// The reserved handle an owner-targeted finding is bucketed under. It is the SAME `me/unknown` sentinel
// the candidate scanners emit for a note-to-self, which lib/assistantJob's `handleIsOwner` already
// recognises — so an owner-targeted finding lands on the ONE existing "You" review card (real name,
// avatar, self-person link, never offered as "create as new", never auto-applied) with no new plumbing.
const OWNER_FINDING_HANDLE = 'me/unknown';

/** Fold diacritics so "José" and "Jose" compare equal. */
function deaccent(s) {
  return String(s == null ? '' : s).normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

/**
 * Comparable form of a person name: diacritics folded, lowercased, surrounding punctuation dropped,
 * internal whitespace collapsed. Keeps internal hyphens/apostrophes ("mary-kate", "o'brien").
 */
function normalizeName(name) {
  return deaccent(name)
    .toLowerCase()
    .replace(/[.,!?;:"“”()]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Normalize a handle for equality: emails lowercased, phones reduced to their last 10 digits. */
function handleKey(raw) {
  const s = deaccent(raw).trim().toLowerCase();
  if (!s) return null;
  if (s.includes('@')) return `email:${s}`;
  const digits = s.replace(/\D/g, '');
  if (digits.length < 7) return null;
  return `phone:${digits.slice(-10)}`;
}

// ---------------------------------------------------------------- kinship address forms
// Kinship words that can prefix a given name as a FORM OF ADDRESS ("Uncle Rick", "Grandma Rose") and
// that can therefore also appear in a sign-off. Each maps to the canonical relationship word written to
// the repository — every value is a member of the guard's FAMILY_REL, so a detected relationship
// always survives `relOk`.
const KINSHIP_ADDRESS_FORMS = new Map([
  ['uncle', 'uncle'],
  ['aunt', 'aunt'], ['auntie', 'aunt'], ['aunty', 'aunt'],
  ['grandma', 'grandmother'], ['grandmother', 'grandmother'], ['granny', 'grandmother'],
  ['nana', 'grandmother'], ['grandmom', 'grandmother'], ['gramma', 'grandmother'],
  ['grandpa', 'grandfather'], ['grandfather', 'grandfather'], ['grandad', 'grandfather'],
  ['granddad', 'grandfather'], ['gramps', 'grandfather'], ['grampa', 'grandfather'],
  ['mom', 'mom'], ['mum', 'mom'], ['mommy', 'mom'], ['momma', 'mom'], ['mama', 'mom'],
  ['mother', 'mother'],
  ['dad', 'dad'], ['daddy', 'dad'], ['papa', 'dad'], ['pops', 'dad'], ['father', 'father'],
  ['bro', 'brother'], ['brother', 'brother'],
  ['sis', 'sister'], ['sister', 'sister'],
  ['cousin', 'cousin'],
  ['nephew', 'nephew'], ['niece', 'niece'],
  ['son', 'son'], ['daughter', 'daughter'],
  ['grandson', 'grandson'], ['granddaughter', 'granddaughter'],
]);

/**
 * Strip a leading kinship address form from a normalized name.
 * "uncle rick" → "rick"; "great grandma rose" → "rose"; "rick" → null (no prefix to strip).
 * @param {string} normalized  output of normalizeName
 * @returns {{prefix:string, rest:string}|null}
 */
function stripKinshipPrefix(normalized) {
  const tokens = String(normalized || '').split(' ').filter(Boolean);
  if (tokens.length < 2) return null;
  let i = 0;
  // Tolerate the "great"/"great-great" intensifier the address form sometimes carries.
  while (i < tokens.length && /^great-?$/.test(tokens[i])) i += 1;
  if (i >= tokens.length) return null;
  const prefix = KINSHIP_ADDRESS_FORMS.get(tokens[i]);
  if (!prefix) return null;
  const rest = tokens.slice(i + 1).join(' ');
  return rest ? { prefix, rest } : null;
}

/**
 * Does a finding's SUBJECT name resolve to the CONTACT the finding is attributed to?
 *
 * Accepts four shapes, in order of strength:
 *   a. the whole display name          — "Rick Holmes"  vs contact "Rick Holmes"
 *   b. the contact's first name        — "Rick"         vs contact "Rick Holmes"
 *   c. either of the above behind a kinship address form
 *                                      — "Uncle Rick"   vs contact "Rick Holmes"
 *   d. one of the contact's own handles — "rick@x.com"  vs contact handle rick@x.com
 *
 * This answers ONLY "do these two strings name the same person". It deliberately does NOT decide
 * whether to suppress the finding — a bare first-name overlap (b) is also exactly what a genuine
 * same-first-name relative looks like ("my son Rick" from Rick Holmes). See `isSelfReferentialSubject`
 * for the signal that separates the two.
 *
 * @param {string} name  the finding's subject name
 * @param {{contactName?:string|null, contactHandle?:string|null}} [contact]
 * @returns {boolean}
 */
function subjectResolvesToContact(name, { contactName = null, contactHandle = null } = {}) {
  const subject = normalizeName(name);
  if (!subject) return false;

  if (contactHandle) {
    const subjectHandle = handleKey(name);
    if (subjectHandle && subjectHandle === handleKey(contactHandle)) return true;
  }

  const contact = normalizeName(contactName);
  if (!contact) return false;
  const contactTokens = contact.split(' ').filter(Boolean);
  const firstName = contactTokens[0] || '';

  const matches = (candidate) => Boolean(candidate)
    && (candidate === contact || (contactTokens.length > 1 && candidate === firstName));

  if (matches(subject)) return true;
  const stripped = stripKinshipPrefix(subject);
  return Boolean(stripped && matches(stripped.rest));
}

/**
 * Should this family finding be dropped as SELF-REFERENTIAL — i.e. does it claim the contact is their
 * own relative?
 *
 * Two conditions, both required:
 *   1. the subject names the contact (`subjectResolvesToContact`), and
 *   2. the text does NOT explicitly claim the subject as the SPEAKER'S OWN relative — the governing
 *      possessive (from assistantGuards.governingPossessive) is anything other than first-person.
 *
 * Condition 2 is what keeps a genuine same-first-name relative alive. "my son Rick", sent BY Rick
 * Holmes, is a first-person possessive: the sender is explicitly pointing at somebody OTHER than
 * themselves who happens to share their first name, so the finding stands. A sign-off ("…roll by.
 * Uncle Rick.") carries no possessive at all — nothing in the words claims a second person exists —
 * so a subject that names the contact is the contact, and the finding is a self-loop.
 *
 * The caller supplies the possessive kind so this module stays independent of assistantGuards' text
 * analysis (and so both halves are separately testable).
 *
 * ACCEPTED RESIDUAL COST: a relative who shares the contact's first name AND is introduced with no
 * possessive at all ("Grandma Anna passed away", from contact Anna Lee) is suppressed. That is a lost
 * suggestion; the alternative is asserting somebody is their own grandmother, which is visibly wrong
 * and erodes trust in every other row on the list.
 *
 * @param {string} name  the finding's subject name
 * @param {{contactName?:string|null, contactHandle?:string|null, possessive?:string}} [opts]
 * @returns {boolean}
 */
function isSelfReferentialSubject(name, { contactName = null, contactHandle = null, possessive = 'unmarked' } = {}) {
  if (possessive === 'first') return false;
  return subjectResolvesToContact(name, { contactName, contactHandle });
}

// ---------------------------------------------------------------- sign-off self-identification
// A sign-off is a SHORT trailing fragment that is nothing but an optional courtesy lead-in plus a
// kinship address form plus a name. Anything with additional words ("Say hi to Uncle Rick", "my uncle
// Rick came by") is a sentence ABOUT a third party and is rejected — the whole value of this detector
// is that it only fires on the narrow shape that can only mean "this is who I am to you".

/** Longest trailing fragment still plausibly a sign-off; anything longer is prose. */
const SIGNOFF_MAX_LEN = 48;

// An optional courtesy lead-in: "Love,", "Lots of love", "xoxo", "— from", "Sincerely,", …
const SIGNOFF_LEADIN_RE = /^(?:(?:lots\s+of\s+|so\s+much\s+|much\s+)?love(?:\s+(?:you|ya|always))?|xo+|xoxo+|hugs(?:\s+and\s+kisses)?|kisses|cheers|sincerely|regards|best|always|from|thanks|thank\s+you)\b/i;

// "<kinship> <Name>" (a one- or two-token name), and NOTHING else, with optional trailing punctuation.
const SIGNOFF_BODY_RE = /^([a-z]+(?:-?[a-z]+)?)\s+([a-z][a-z'’\-]*(?:\s+[a-z][a-z'’\-]*)?)[.!?,\s]*$/i;

/**
 * Parse ONE trailing fragment as a sign-off. Returns the canonical relationship the sender claimed and
 * the name they signed with, or null when the fragment is anything other than a bare sign-off.
 *
 * Accepted:  "Uncle Rick."  "Love, Uncle Rick"  "- Grandma Rose"  "Your Aunt Sue"  "xoxo Mom Karen"
 * Rejected:  "Uncle Rick came by"  "Say hi to Uncle Rick."  "my uncle Rick"  "Mom"  "Rick"
 *
 * @param {string} fragment
 * @returns {{relationship:string, name:string}|null}
 */
function parseSignoff(fragment) {
  let s = String(fragment == null ? '' : fragment).trim();
  if (!s || s.length > SIGNOFF_MAX_LEN) return null;
  s = s.replace(/^[\s\-–—~*_]+/, '');
  s = s.replace(SIGNOFF_LEADIN_RE, '');
  s = s.replace(/^[\s,;:.\-–—]+/, '');
  s = s.replace(/^(?:your|ur|yer)\s+/i, '');
  s = s.replace(/^(?:great[-\s]+)+/i, ''); // "Great Grandma Rose" → "Grandma Rose"

  const m = s.match(SIGNOFF_BODY_RE);
  if (!m) return null;
  const relationship = KINSHIP_ADDRESS_FORMS.get(deaccent(m[1]).toLowerCase());
  if (!relationship) return null;
  const name = m[2].trim().replace(/[.,!?]+$/, '');
  if (!name) return null;
  return { relationship, name };
}

/**
 * The trailing fragments of a message worth testing as a sign-off: the last non-empty LINE (the
 * canonical form — a sign-off on its own line) and, when that line is itself prose, its last sentence
 * (so a single-line message that ends "…as the years roll by. Uncle Rick." is still caught).
 * @param {string} text
 * @returns {string[]}
 */
function signoffFragments(text) {
  const lines = String(text == null ? '' : text).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return [];
  const last = lines[lines.length - 1];
  const fragments = [last];
  const sentences = last.split(/(?<=[.!?])\s+/);
  if (sentences.length > 1) {
    const tail = sentences[sentences.length - 1].trim();
    if (tail) fragments.push(tail);
  }
  return fragments;
}

/** Does the name in a sign-off belong to the CONTACT who sent the message? Full name or first name. */
function signoffNameMatchesContact(signedName, contactName) {
  const signed = normalizeName(signedName);
  const contact = normalizeName(contactName);
  if (!signed || !contact) return false;
  if (signed === contact) return true;
  const tokens = contact.split(' ').filter(Boolean);
  return tokens.length > 1 && signed === tokens[0];
}

/**
 * Detect an inbound message whose sign-off declares the SENDER'S relationship to the RECIPIENT, and
 * turn it into the relationship to record on the OWNER'S card.
 *
 * The recipient of an inbound message is the app owner, so "Uncle Rick." from contact Rick Holmes
 * means "Rick Holmes is the owner's uncle" — which is exactly how a relationship row on the owner's
 * card reads (`{ name, relationship }` on person P means "<name> is P's <relationship>"), so the
 * kinship word is carried through UNCHANGED; nothing needs inverting.
 *
 * Every one of these is required, and each one is load-bearing:
 *   • the message is INBOUND with a known direction (`isFromMe` explicitly falsy) — an outbound
 *     message signed by the user says nothing about the contact;
 *   • the contact is RESOLVED to a name — without one there is nothing to bind the sign-off name to,
 *     and an unbound kinship term could be about anyone;
 *   • the trailing fragment is a bare sign-off (`parseSignoff`) — a kinship term inside a sentence is
 *     about a third party ("my uncle Rick came by");
 *   • the signed name IS the contact's name — this is what makes the sign-off a SELF-identification
 *     rather than a mention of someone else.
 *
 * @param {string} text
 * @param {{isFromMe?:number|boolean|null, contactName?:string|null}} [opts]
 * @returns {{name:string, relationship:string}|null}  the owner-card relationship, or null
 */
function detectSignoffRelation(text, { isFromMe = null, contactName = null } = {}) {
  if (isFromMe === undefined || isFromMe === null) return null; // unknown direction → never guess
  if (isFromMe === 1 || isFromMe === true) return null; // outbound
  const contact = String(contactName == null ? '' : contactName).trim();
  if (!contact) return null;

  for (const fragment of signoffFragments(text)) {
    const parsed = parseSignoff(fragment);
    if (!parsed) continue;
    if (!signoffNameMatchesContact(parsed.name, contact)) continue;
    // Record the contact's full display name, not the sign-off's short form ("Rick" → "Rick Holmes").
    return { name: contact, relationship: parsed.relationship };
  }
  return null;
}

module.exports = {
  OWNER_FINDING_HANDLE,
  KINSHIP_ADDRESS_FORMS,
  SIGNOFF_MAX_LEN,
  normalizeName,
  handleKey,
  stripKinshipPrefix,
  subjectResolvesToContact,
  isSelfReferentialSubject,
  parseSignoff,
  signoffFragments,
  signoffNameMatchesContact,
  detectSignoffRelation,
};
