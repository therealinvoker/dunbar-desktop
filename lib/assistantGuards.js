'use strict';

// Deterministic name/date GUARDS for the Assistant feature — the product's trust anchor.
//
// This is a faithful behavioral port of the validated spike's `postprocess.py`
// (~/dunbar-chatdb-poc/postprocess.py). These are PURE, side-effect-free functions that sit
// AFTER the (external) model step and BEFORE anything is written: they never trust raw model
// output. The guards drop:
//   * empty / pronoun / non-alpha "names",
//   * any family name that is NOT literally present in the source message text (hallucinations),
//   * any relationship not in the FAMILY_REL whitelist,
//   * any birthday date that is NOT literally derivable from the source text (few-shot leakage).
// Then it aggregates the survivors per contact (keyed by handle), tagging which model(s) found
// each fact, the source (imessage|whatsapp), and short snippets.
//
// In the spike these guards dropped 667/1660 fabricated names + 218 leaked birthdays; any
// regression here re-admits fabricated data, so the co-located tests derive from those measured
// failures and must stay green.

// ---------------------------------------------------------------- date parsing
const MONTH_NAMES = [
  'january', 'february', 'march', 'april', 'may', 'june',
  'july', 'august', 'september', 'october', 'november', 'december',
];

// name/abbrev -> month number (1-12). Full names first, then 3-letter abbreviations (matching
// postprocess.py's `MONTHS.update({m[:3]: v ...})`).
const MONTHS = {};
MONTH_NAMES.forEach((m, i) => {
  MONTHS[m] = i + 1;
});
MONTH_NAMES.forEach((m, i) => {
  MONTHS[m.slice(0, 3)] = i + 1;
});

// month number -> capitalized full name (built from full names only, like the spike).
const MONTH_NAME = {};
MONTH_NAMES.forEach((m, i) => {
  MONTH_NAME[i + 1] = m.charAt(0).toUpperCase() + m.slice(1);
});

/** Stable key for a {month, day} pair, used for Set membership + dedupe. */
function dateKey(md) {
  return md ? `${md.month}-${md.day}` : null;
}

/**
 * Parse a free-text date into {month, day} or null. Mirrors postprocess.py `parse_date`:
 * tries 'march 3', then '22nd of august', then '3/3' — in order, first match wins (re.search
 * semantics; it does NOT keep scanning for a later month word if the first hit isn't a month).
 */
function parseDate(s) {
  if (!s) return null;
  const t = String(s).trim().toLowerCase();

  let m = t.match(/([a-z]+)\.?\s+(\d{1,2})/); // 'march 3'
  if (m && MONTHS[m[1]] !== undefined) {
    const d = parseInt(m[2], 10);
    if (d >= 1 && d <= 31) return { month: MONTHS[m[1]], day: d };
  }

  m = t.match(/(\d{1,2})(?:st|nd|rd|th)?\s+of\s+([a-z]+)/); // '22nd of august'
  if (m && MONTHS[m[2]] !== undefined) {
    const d = parseInt(m[1], 10);
    if (d >= 1 && d <= 31) return { month: MONTHS[m[2]], day: d };
  }

  m = t.match(/\b(\d{1,2})[/-](\d{1,2})\b/); // '3/3'
  if (m) {
    const mo = parseInt(m[1], 10);
    const d = parseInt(m[2], 10);
    if (mo >= 1 && mo <= 12 && d >= 1 && d <= 31) return { month: mo, day: d };
  }

  return null;
}

/** Canonical "Mon D" string for a {month, day} pair (or null). */
function canonDate(md) {
  return md ? `${MONTH_NAME[md.month]} ${md.day}` : null;
}

/**
 * All (month, day) pairs literally derivable from the SOURCE text, as a Set of dateKey strings.
 * This is the date-presence guard's source of truth: a model's birthday date is only trusted if
 * it appears here. Mirrors postprocess.py `dates_in_text` (finditer over all three patterns).
 */
function datesInText(text) {
  const t = String(text || '').toLowerCase();
  const found = new Set();

  for (const m of t.matchAll(/([a-z]+)\.?\s+(\d{1,2})/g)) {
    if (MONTHS[m[1]] !== undefined) {
      const d = parseInt(m[2], 10);
      if (d >= 1 && d <= 31) found.add(`${MONTHS[m[1]]}-${d}`);
    }
  }
  for (const m of t.matchAll(/(\d{1,2})(?:st|nd|rd|th)?\s+of\s+([a-z]+)/g)) {
    if (MONTHS[m[2]] !== undefined) {
      const d = parseInt(m[1], 10);
      if (d >= 1 && d <= 31) found.add(`${MONTHS[m[2]]}-${d}`);
    }
  }
  for (const m of t.matchAll(/\b(\d{1,2})[/-](\d{1,2})\b/g)) {
    const mo = parseInt(m[1], 10);
    const d = parseInt(m[2], 10);
    if (mo >= 1 && mo <= 12 && d >= 1 && d <= 31) found.add(`${mo}-${d}`);
  }

  return found;
}

// ---------------------------------------------------------------- birthday-vs-date-in-text
// A grounded DATE is NOT automatically a birthday. The extraction model emits a "birthday" finding for
// ANY date it sees in a message ("coming June 18th", "December 11th after school", "meeting on 3/3"), so
// the date-presence guard alone lets a mere date-in-text through as a "birthday". THIS is the guard that
// tells the two apart: a date is only treated AS a birthday when the message text also carries explicit
// birthday language. Everything else is just a date the message mentioned, and the review layer must say
// so — we never ASSERT a birthday we can't evidence in the words the sender actually wrote.
const BIRTHDAY_CUE_RE = /(birthdays?|b-?days?|\bborn\b|turns?\s+\d|turning\s+\d)/i;

/**
 * True when the message `text` carries explicit birthday language ("birthday", "bday", "born",
 * "turns 30", "turning 5"). A date alone never qualifies — "coming here around June 18th- July 10th"
 * mentions a date but is NOT a birthday. Case-insensitive, stateless (no /g flag).
 */
function hasBirthdayCue(text) {
  return BIRTHDAY_CUE_RE.test(String(text || ''));
}

// ---------------------------------------------------------------- guards
const PRONOUN_STOP = new Set([
  'me', 'them', 'us', 'i', 'you', 'he', 'she', 'they', 'we',
  'someone', 'my', 'our', 'your', 'his', 'her', 'their', 'mine',
]);

const FAMILY_REL = new Set([
  'wife', 'husband', 'spouse', 'fiance', 'fiancee', 'fiancé', 'fiancée',
  'son', 'daughter', 'child', 'kid', 'kids', 'children', 'baby',
  'mom', 'mother', 'mum', 'dad', 'father', 'parent', 'parents',
  'brother', 'sister', 'sibling', 'siblings',
  'boyfriend', 'girlfriend',
  'grandmother', 'grandfather', 'grandma', 'grandpa', 'granddaughter', 'grandson',
  'aunt', 'uncle', 'cousin', 'nephew', 'niece', 'in-law', 'stepson', 'stepdaughter',
]);

// Colloquial kinship/role variants NOT already in FAMILY_REL. A bare kinship word is worthless as
// a contact name ("mom"/"dad" with no given name — user feedback: "no value unless we have a name"),
// so KINSHIP_ROLE_STOP is FAMILY_REL plus these variants and is used to reject role words posing as
// names. Kept as a shared constant so the two lists stay in sync.
const KINSHIP_ROLE_EXTRA = new Set([
  'mommy', 'momma', 'mama', 'daddy', 'papa', 'pa', 'ma',
  'bro', 'sis', 'auntie', 'granny', 'nana', 'grandad', 'grandpa', 'gramps',
  'grandparent', 'grandparents', 'grandkid', 'grandkids', 'grandchild', 'grandchildren',
  'stepmom', 'stepdad', 'stepmother', 'stepfather', 'stepbrother', 'stepsister',
  'stepchild', 'stepkid', 'stepkids',
  'mother-in-law', 'father-in-law', 'sister-in-law', 'brother-in-law',
  'son-in-law', 'daughter-in-law', 'grandpa', 'twin', 'twins', 'godmother', 'godfather',
]);

// The single-token kinship/role stop-set: a name whose normalized form is exactly one of these is a
// generic relationship word, not a real given name, and is dropped.
const KINSHIP_ROLE_STOP = new Set([...FAMILY_REL, ...KINSHIP_ROLE_EXTRA]);

/**
 * True when `name` is itself a bare kinship/role word (e.g. "mom", "Dad", "my mother") rather than a
 * real given name. Only a SINGLE-token exact match counts, so multi-word names ("Mom Susan") and
 * real names that merely resemble words are NOT rejected here. Tolerates a leading "my "/"the " the
 * model sometimes emits ("my mom").
 */
function isGenericRoleName(name) {
  if (!name) return false;
  const n = String(name).trim().toLowerCase().replace(/^(?:my|the)\s+/, '');
  return KINSHIP_ROLE_STOP.has(n);
}

/**
 * The name-presence guard. Drops empty names, pronoun/relationship-word "names", bare kinship/role
 * words ("mom"/"dad" with no given name), names that don't start with a letter, and — crucially —
 * any name that does not literally appear in the source text. Mirrors postprocess.py `name_ok` plus
 * the kinship/role-word rejection added for the "no value unless we have a name" feedback.
 */
function nameOk(name, text) {
  if (!name) return false;
  const n = String(name).trim();
  if (!n) return false;
  if (PRONOUN_STOP.has(n.toLowerCase())) return false;
  if (isGenericRoleName(n)) return false;
  if (!/^[A-Za-z]/.test(n)) return false;
  return String(text).toLowerCase().includes(n.toLowerCase());
}

/**
 * The clean display SUBJECT for a birthday finding, or null. The model's `person` word is noisy —
 * pronouns ("them"), bare kinship roles ("mom"), and non-alpha junk are not real given names — so a
 * date mention must never surface one of those as if it were a name. Returns the trimmed name only when
 * it's an actual given name (not a pronoun, not a kinship/role word, starts with a letter). Shared by
 * makeFinding (review card) and buildTeaser (live teaser) so both agree on when a name is trustworthy.
 */
function birthdaySubjectName(person) {
  const raw = String(person || '').trim();
  if (!raw) return null;
  if (PRONOUN_STOP.has(raw.toLowerCase())) return null;
  if (isGenericRoleName(raw)) return null;
  if (!/^[A-Za-z]/.test(raw)) return null;
  return raw;
}

/** Relationship whitelist guard. Mirrors postprocess.py `rel_ok`. */
function relOk(rel) {
  if (!rel) return false;
  return FAMILY_REL.has(String(rel).trim().toLowerCase());
}

// ---------------------------------------------------------------- grounding (relationship-in-text)
// THE CORE PRECISION GUARD. The model hallucinates a kinship label for any named person in a
// birthday wish or event mention ("Happy Birthday, James" → James·husband; "Matt turns 49 today"
// → Matt·dad). Wishing someone a happy birthday does NOT make them your husband/mom/dad. So a family
// finding may ONLY survive if the message TEXT explicitly contains a kinship term in the SAME synonym
// family as the finding's relationship. If the text carries no such term, the relationship is
// fabricated and is dropped. This is a necessary condition ON TOP OF sender-aware attribution.
//
// Each inner array is one synonym family: the surface words that ground a finding whose relationship
// falls in that family (matched whole-word, case-insensitive, diacritics folded).
const REL_SYNONYM_FAMILIES = [
  ['wife', 'wifey', 'husband', 'hubby', 'spouse'],
  ['fiance', 'fiancee'], // diacritics are folded before matching, so this covers fiancé/fiancée
  ['mom', 'mum', 'mommy', 'mummy', 'momma', 'mama', 'mother'],
  ['dad', 'daddy', 'father', 'papa', 'pop', 'pops', 'poppa'],
  ['parent', 'parents', 'mom', 'mum', 'mother', 'dad', 'father'],
  ['son'],
  ['daughter'],
  ['kid', 'kids', 'child', 'children', 'kiddo', 'baby'],
  ['brother', 'bro', 'sibling', 'siblings'],
  ['sister', 'sis', 'sibling', 'siblings'],
  ['grandmother', 'grandma', 'granny', 'nana', 'grandmom'],
  ['grandfather', 'grandpa', 'grandad', 'gramps', 'grampa'],
  ['granddaughter', 'grandkid', 'grandkids', 'grandchild', 'grandchildren'],
  ['grandson', 'grandkid', 'grandkids', 'grandchild', 'grandchildren'],
  ['aunt', 'auntie', 'aunty'],
  ['uncle'],
  ['niece'],
  ['nephew'],
  ['cousin'],
  ['girlfriend'],
  ['boyfriend'],
  ['in-law', 'in-laws', 'mother-in-law', 'father-in-law', 'sister-in-law',
    'brother-in-law', 'son-in-law', 'daughter-in-law'],
  ['stepson', 'stepdaughter', 'stepchild', 'stepkid', 'stepkids', 'stepmom', 'stepdad',
    'stepmother', 'stepfather', 'stepbrother', 'stepsister'],
];

// Map every surface word → its full synonym family, so a finding's relationship resolves to the set
// of words that can ground it.
const REL_TO_FAMILY = new Map();
for (const fam of REL_SYNONYM_FAMILIES) {
  for (const w of fam) if (!REL_TO_FAMILY.has(w)) REL_TO_FAMILY.set(w, fam);
}

/** Fold diacritics so "fiancé"/"fiancée" match "fiance"/"fiancee" (and vice-versa). */
function deaccent(s) {
  return String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

// Whole-word matcher cache: boundary lookarounds on [a-z0-9] so "son" is NOT found in "person"/
// "reason", "mom" not in "moment", etc., while "mom's"/"in-law" still match.
const WORD_RE_CACHE = new Map();
function wordRegex(word) {
  let re = WORD_RE_CACHE.get(word);
  if (!re) {
    re = new RegExp(`(?<![a-z0-9])${escapeRegExp(word)}(?![a-z0-9])`, 'i');
    WORD_RE_CACHE.set(word, re);
  }
  return re;
}

/** The synonym words that can ground a finding with relationship `rel` (its family, or itself). */
function relFamilyWords(rel) {
  const key = deaccent(String(rel || '').trim().toLowerCase());
  if (!key) return [];
  return REL_TO_FAMILY.get(key) || [key];
}

/**
 * GROUNDING GUARD: true only when the message `text` explicitly contains a kinship term in the same
 * synonym family as `relationship`. Whole-word, case-insensitive, diacritics folded. This is the gate
 * that kills fabricated relationships (a name in a birthday/event message with no stated kinship).
 * @param {string} relationship  the finding's (whitelisted) relationship word
 * @param {string} text  the source message — the guard's ground truth
 * @returns {boolean}
 */
function relationshipStatedInText(relationship, text) {
  const words = relFamilyWords(relationship);
  if (!words.length) return false;
  const hay = deaccent(String(text || '').toLowerCase());
  if (!hay) return false;
  return words.some((w) => wordRegex(w).test(hay));
}

// ---------------------------------------------------------------- self-guard (owner identity)
// The extraction agent sometimes labels the ACCOUNT OWNER (the Mac's user) as the contact's relative
// when a friend addresses them by name — e.g. contact "Noah" sends "Happy birthday Ryan…" and the
// model emits "Ryan · husband". Relationship findings describe the CONTACT's relatives; a finding
// whose SUBJECT is the owner is never valid, so it is dropped here (deterministic authority).
//
// KNOWN LIMITATION (follow-up — do NOT solve now): a contact genuinely stating "my husband Ryan"
// (Ryan = owner) actually implies the CONTACT is the owner's spouse. Because our data model attaches
// (name·relationship) to the CONTACT, we currently DROP the self-subject finding rather than invert
// it into "this contact is the owner's spouse". Inverting is tracked as a follow-up.

/** Normalize an owner handle to a comparable key: emails lowercased; phones last-10 digits. */
function ownerHandleKey(raw) {
  if (raw == null) return null;
  const s = deaccent(String(raw).trim().toLowerCase());
  if (!s) return null;
  if (s.includes('@')) return `email:${s}`;
  const digits = s.replace(/\D/g, '');
  if (digits.length < 7) return null; // too short to be a real phone number
  return `phone:${digits.slice(-10)}`;
}

/**
 * True when a finding's SUBJECT NAME resolves to the account owner (the user). Matches the owner's
 * full display name or first name (whole-string / first-token equality after case + diacritics
 * folding) or an owned handle (phone last-10 / email). Inert when `identity` is empty/absent, so a
 * run with no known owner never drops anything.
 * @param {string} name  the finding's subject name
 * @param {{displayName?:string, handles?:string[]}|null} identity
 * @returns {boolean}
 */
function subjectIsOwner(name, identity) {
  if (!identity) return false;
  const n = deaccent(String(name || '').trim().toLowerCase());
  if (!n) return false;

  const display = deaccent(String(identity.displayName || '').trim().toLowerCase());
  if (display) {
    if (n === display) return true; // exact full-name match ("Ryan Holmes")
    const first = display.split(/\s+/)[0];
    if (first && n === first) return true; // bare first-name match ("Ryan")
  }

  const handles = Array.isArray(identity.handles) ? identity.handles : [];
  if (handles.length) {
    const key = ownerHandleKey(name);
    if (key && handles.some((h) => ownerHandleKey(h) === key)) return true;
  }
  return false;
}

// "partner" is intentionally excluded from FAMILY_REL: from text alone a life partner is
// indistinguishable from a business partner ("my business partner Ravi" reads the same as "my
// partner Ravi"), so any finding whose relationship normalizes to "partner" (or variants like
// "life partner") fails relOk and is dropped. Spouse-type relationships (wife/husband/spouse/
// fiancé) are still extracted.

// ---------------------------------------------------------------- sender-aware attribution
// First-person possessives are attributed to WHOEVER SENT the message, not blindly to the thread
// contact. Example bug this fixes: the USER texts a contact "my wife Paola…" — "my wife" is the
// USER's relative, so it must NOT be attached to the contact. The model is ALSO given speaker
// context (see the Swift/MLX prompts), but this deterministic layer is the authority — we never
// trust the model alone (mirrors the name/date guards).
//
// We classify the *governing possessive* right before the relationship word (or the name, as a
// fallback) and combine it with `is_from_me` to decide whose relative a finding is:
//   • first person  ("my"/"our")            → the SENDER's relative
//   • second person ("your")                → the ADDRESSEE's relative
//   • third person  ("Anna's", "his/her")   → some named/other person's relative
// then resolve SENDER/ADDRESSEE to contact-vs-user via `is_from_me`.

/** RegExp-escape a literal string for safe interpolation into a dynamic pattern. */
function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Pronoun-ish "person" values a birthday finding uses for the MESSAGE AUTHOR's own birthday (the
// Swift/MLX prompts emit "them" for the author) or the addressee's.
const SELF_PERSON_WORDS = new Set([
  '', 'them', 'me', 'i', 'myself', 'my', 'self', 'mine', 'us', 'we', 'our', 'ourselves',
]);
const SECOND_PERSON_WORDS = new Set(['you', 'your', 'yours', 'yourself', 'u']);

/**
 * Find the possessive that governs the relationship word (or, failing that, the name) in `text` and
 * classify it. Scans a short window immediately BEFORE the anchor and takes the CLOSEST possessive:
 *   → { kind: 'first' }                    for "my"/"our"
 *   → { kind: 'second' }                   for "your"
 *   → { kind: 'third-other' }              for "his"/"her"/"their"/"its"
 *   → { kind: 'third-named', possessor }   for "Anna's"/"Louise's"
 *   → { kind: 'unmarked' }                 when no possessive is found (ambiguous)
 * Pure + text-only.
 */
function governingPossessive(text, relWord, name) {
  const lower = String(text || '').toLowerCase();
  if (!lower) return { kind: 'unmarked' };

  let anchor = -1;
  if (relWord) {
    const m = lower.match(new RegExp(`\\b${escapeRegExp(String(relWord).toLowerCase())}\\b`));
    if (m) anchor = m.index;
  }
  if (anchor === -1 && name) {
    const m = lower.match(new RegExp(`\\b${escapeRegExp(String(name).toLowerCase())}\\b`));
    if (m) anchor = m.index;
  }
  if (anchor === -1) return { kind: 'unmarked' };

  const before = lower.slice(Math.max(0, anchor - 30), anchor);
  // A "<word>'s" possessor OR a possessive determiner; the LAST (closest to the anchor) wins.
  const re = /([a-z][a-z'’-]*?)['’]s\b|\b(my|our|your|his|her|their|its)\b/g;
  let last = null;
  let m;
  while ((m = re.exec(before)) !== null) last = m;
  if (!last) return { kind: 'unmarked' };

  if (last[2]) {
    const det = last[2];
    if (det === 'my' || det === 'our') return { kind: 'first' };
    if (det === 'your') return { kind: 'second' };
    return { kind: 'third-other' }; // his/her/their/its → a different, unnamed party
  }
  return { kind: 'third-named', possessor: last[1] };
}

/** True when a "<possessor>'s" token plausibly names the thread contact (exact or first-name match). */
function possessorMatchesContact(possessor, contactName) {
  if (!possessor || !contactName) return false;
  const p = String(possessor).trim().toLowerCase();
  const c = String(contactName).trim().toLowerCase();
  if (!p || !c) return false;
  if (c === p) return true;
  return c.split(/\s+/)[0] === p; // "Louise" matches "Louise Smith"
}

/**
 * Whose relative is this family finding — resolved against the THREAD CONTACT. Returns 'contact'
 * (attach it to the contact), 'self' (the user's own relative), or 'other' (a different named party).
 * `isFromMe` is 1/true when the message was sent BY the user.
 */
function familyOwner({ text, name, relationship, isFromMe, contactName = null }) {
  const fromMe = isFromMe === 1 || isFromMe === true;
  const poss = governingPossessive(text, relationship, name);
  switch (poss.kind) {
    case 'first': // "my wife" → the sender's relative
      return fromMe ? 'self' : 'contact';
    case 'second': // "your daughter" → the addressee's relative
      return fromMe ? 'contact' : 'self';
    case 'third-other': // "his/her/their sister" → a different, unnamed party → don't pollute the contact
      return 'other';
    case 'third-named': // "Louise's husband" → Louise's relative
      if (possessorMatchesContact(poss.possessor, contactName)) return 'contact';
      // Named someone we can compare to and it ISN'T this contact → a third party → drop.
      // Named someone but we have no contact name to compare → best-effort keep on the thread.
      return contactName ? 'other' : 'contact';
    case 'unmarked':
    default:
      return 'contact'; // no possessive marker → ambiguous; keep prior behavior (attach to thread)
  }
}

/**
 * Whose birthday this is — resolved against the THREAD CONTACT, from the finding's `person` word.
 * "them"/"me"/… = the message author's own birthday; "you" = the addressee's; a name = that person.
 */
function birthdayOwner({ person, isFromMe }) {
  const fromMe = isFromMe === 1 || isFromMe === true;
  const p = String(person || '').trim().toLowerCase();
  if (SELF_PERSON_WORDS.has(p)) return fromMe ? 'self' : 'contact';
  if (SECOND_PERSON_WORDS.has(p)) return fromMe ? 'contact' : 'self';
  return 'contact'; // a named person's birthday → attach to the thread contact (best-effort)
}

/**
 * Apply all guards to a SINGLE model extraction for one message. Never trusts raw model output:
 * tolerates null/garbage and always returns { family, birthdays } arrays. Mirrors the guard
 * portion of postprocess.py `clean_extraction`.
 *
 * When `opts.isFromMe` is provided (0/1 or boolean), sender-aware attribution is ENFORCED: a family
 * or birthday finding is dropped unless it belongs to the thread contact (first-person "my wife"
 * from the USER is the user's own relative, not the contact's — see familyOwner/birthdayOwner).
 * `opts.contactName` lets "Louise's husband" attach to the contact named Louise. With no opts the
 * attribution step is skipped (back-compat: the teaser/tests that don't know the sender attach all).
 *
 * @param {{family?: Array, birthdays?: Array}} extraction  raw model output for one candidate
 * @param {string} text  the source message text (the guard's ground truth)
 * @param {{ isFromMe?: number|boolean, contactName?: string|null }} [opts]
 * @returns {{family: Array<{name,relationship,birthday}>, birthdays: Array<{person,date,md}>}}
 */
function guardExtraction(extraction, text, opts = {}) {
  const family = [];
  const birthdays = [];
  if (!extraction || typeof extraction !== 'object') return { family, birthdays };

  const enforceAttribution = opts.isFromMe !== undefined && opts.isFromMe !== null;
  const { isFromMe } = opts;
  const contactName = opts.contactName || null;
  const presentDates = datesInText(text);

  const rawFamily = Array.isArray(extraction.family) ? extraction.family : [];
  for (const f of rawFamily) {
    if (!f || typeof f !== 'object') continue;
    const name = (f.name || '').toString().trim();
    const rel = (f.relationship || '').toString().trim();
    if (!nameOk(name, text)) continue;
    if (!relOk(rel)) continue;
    // GROUNDING: the kinship term (or a synonym in its family) MUST literally appear in the message.
    // Never trust the model's label — this drops relationships hallucinated from a bare name in a
    // birthday wish / event mention ("Happy Birthday, James" is NOT "James · husband").
    if (!relationshipStatedInText(rel, text)) continue;
    // SELF-GUARD: never label the account OWNER as the contact's relative. When a friend addresses
    // the user by name ("Happy birthday Ryan…", "Ryan is my brother") the model can attach a kinship
    // to the owner; those subjects are the USER, not the contact's kin, so drop them outright. See
    // subjectIsOwner (and its documented known limitation about "my husband Ryan").
    if (subjectIsOwner(name, opts.owner)) continue;
    // Sender-aware attribution: only KEEP findings that belong to the thread contact.
    if (enforceAttribution
      && familyOwner({ text, name, relationship: rel.toLowerCase(), isFromMe, contactName }) !== 'contact') {
      continue;
    }
    let bd = parseDate(f.birthday);
    if (bd && !presentDates.has(dateKey(bd))) bd = null; // date-presence guard
    family.push({ name, relationship: rel.toLowerCase(), birthday: canonDate(bd) });
  }

  const rawBirthdays = Array.isArray(extraction.birthdays) ? extraction.birthdays : [];
  for (const b of rawBirthdays) {
    if (!b || typeof b !== 'object') continue;
    const md = parseDate(b.date);
    if (!md) continue;
    if (!presentDates.has(dateKey(md))) continue; // date-presence guard (few-shot leakage)
    const person = (b.person || '').toString().trim();
    // Sender-aware attribution: the author's own birthday ("them" from the USER) is not the contact's.
    if (enforceAttribution && birthdayOwner({ person, isFromMe }) !== 'contact') continue;
    birthdays.push({ person, date: canonDate(md), md: dateKey(md) });
  }

  return { family, birthdays };
}

// ---------------------------------------------------------------- aggregation
/** The source snippet kept for the review list (mirrors postprocess.py's 240-char cap). */
function snippetOf(text) {
  const t = String(text || '');
  return t.length <= 240 ? t : `${t.slice(0, 237)}...`;
}

/**
 * Aggregate guarded extractions across many candidates into per-contact results, keyed by the
 * candidate handle. Mirrors postprocess.py's per-contact aggregation (`add_family` / `add_bday`):
 * dedupes family by (name, relationship) and birthdays by (person, month/day), unions the
 * discovering model tags, and attaches source snippets tagged with their `source`.
 *
 * Each record wires the pipeline together: producers → (external model step) → guards here.
 *   record = { candidate: {id, source, handle, date, is_from_me, text}, model, ok?, extraction }
 *
 * Sender-aware attribution is enforced here per record via each candidate's `is_from_me`; an optional
 * `resolveName(handle)` supplies the contact's display name so third-person "Louise's husband" can be
 * attached to the contact named Louise (see familyOwner).
 *
 * @param {Array} records
 * @param {{ resolveName?: (handle:string)=>(string|null),
 *           owner?: {displayName?:string, handles?:string[]} }} [opts]
 * @returns {Object<string, {family: Array, birthdays: Array}>}  keyed by handle
 */
function aggregate(records, { resolveName, owner } = {}) {
  const contacts = new Map();

  for (const rec of records || []) {
    if (!rec || !rec.candidate) continue;
    if (rec.ok === false) continue; // a model run that failed to produce valid JSON
    const cand = rec.candidate;
    const text = cand.text || '';
    const handle = cand.handle || 'unknown';
    const model = rec.model;
    const snippet = snippetOf(text);

    const contactName = typeof resolveName === 'function' ? resolveName(handle) : null;
    const { family, birthdays } = guardExtraction(rec.extraction, text, {
      isFromMe: cand.is_from_me,
      contactName,
      owner,
    });
    if (!family.length && !birthdays.length) continue;

    if (!contacts.has(handle)) {
      contacts.set(handle, { family: new Map(), birthdays: new Map() });
    }
    const bucket = contacts.get(handle);

    const sourceEntry = {
      id: cand.id,
      source: cand.source,
      date: cand.date === undefined ? null : cand.date,
      is_from_me: cand.is_from_me === undefined ? null : cand.is_from_me,
      snippet,
      // Full, untruncated message text so the review card can show exactly what the model saw
      // (the reviewer needs the whole message to judge a finding). `snippet` is kept for any
      // consumer that wants the short form.
      text: String(text || ''),
    };
    // Dedupe sources by (id, source): the same candidate can be seen once per model, and two
    // sources can share a numeric id (iMessage ROWID vs WhatsApp Z_PK).
    const sameSource = (s) => s.id === cand.id && s.source === cand.source;

    for (const f of family) {
      const key = `${f.name.toLowerCase()}|${f.relationship}`;
      let slot = bucket.family.get(key);
      if (!slot) {
        slot = { name: f.name, relationship: f.relationship, birthday: f.birthday, models: new Set(), sources: [] };
        bucket.family.set(key, slot);
      }
      if (model) slot.models.add(model);
      if (f.birthday && !slot.birthday) slot.birthday = f.birthday;
      if (!slot.sources.some(sameSource)) slot.sources.push(sourceEntry);
    }

    for (const b of birthdays) {
      const key = `${b.person.toLowerCase()}|${b.md}`;
      let slot = bucket.birthdays.get(key);
      if (!slot) {
        slot = { person: b.person, date: b.date, models: new Set(), sources: [] };
        bucket.birthdays.set(key, slot);
      }
      if (model) slot.models.add(model);
      if (!slot.sources.some(sameSource)) slot.sources.push(sourceEntry);
    }
  }

  const out = {};
  for (const [handle, data] of contacts) {
    const family = [...data.family.values()].map((s) => ({
      name: s.name,
      relationship: s.relationship,
      birthday: s.birthday,
      models: [...s.models].sort(),
      sources: s.sources,
    }));
    const birthdays = [...data.birthdays.values()].map((s) => ({
      person: s.person,
      date: s.date,
      models: [...s.models].sort(),
      sources: s.sources,
    }));
    if (!family.length && !birthdays.length) continue;
    out[handle] = { family, birthdays };
  }
  return out;
}

module.exports = {
  MONTHS,
  MONTH_NAME,
  PRONOUN_STOP,
  FAMILY_REL,
  KINSHIP_ROLE_STOP,
  parseDate,
  canonDate,
  dateKey,
  datesInText,
  hasBirthdayCue,
  birthdaySubjectName,
  isGenericRoleName,
  nameOk,
  relOk,
  relationshipStatedInText,
  subjectIsOwner,
  governingPossessive,
  possessorMatchesContact,
  familyOwner,
  birthdayOwner,
  guardExtraction,
  snippetOf,
  aggregate,
};
