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

const selfRef = require('./assistantSelfReference');
const binding = require('./assistantKinshipBinding');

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
 * Every (month, day) pair literally derivable from the SOURCE text, WITH the character offset it was
 * written at — `[{ key: '3-3', index: 17 }, …]`, in no particular order. The offsets are what lets a
 * caller ask "which words surround THIS date?" (see birthdayPossessive, which attributes a birthday
 * using the cue nearest the date it is about). Mirrors postprocess.py `dates_in_text`'s three
 * finditer patterns; `datesInText` is the set-only view of the same scan.
 * @param {string} text
 * @returns {Array<{key:string,index:number}>}
 */
function dateOccurrences(text) {
  const t = String(text || '').toLowerCase();
  const found = [];

  for (const m of t.matchAll(/([a-z]+)\.?\s+(\d{1,2})/g)) {
    if (MONTHS[m[1]] !== undefined) {
      const d = parseInt(m[2], 10);
      if (d >= 1 && d <= 31) found.push({ key: `${MONTHS[m[1]]}-${d}`, index: m.index });
    }
  }
  for (const m of t.matchAll(/(\d{1,2})(?:st|nd|rd|th)?\s+of\s+([a-z]+)/g)) {
    if (MONTHS[m[2]] !== undefined) {
      const d = parseInt(m[1], 10);
      if (d >= 1 && d <= 31) found.push({ key: `${MONTHS[m[2]]}-${d}`, index: m.index });
    }
  }
  for (const m of t.matchAll(/\b(\d{1,2})[/-](\d{1,2})\b/g)) {
    const mo = parseInt(m[1], 10);
    const d = parseInt(m[2], 10);
    if (mo >= 1 && mo <= 12 && d >= 1 && d <= 31) found.push({ key: `${mo}-${d}`, index: m.index });
  }

  return found;
}

/**
 * All (month, day) pairs literally derivable from the SOURCE text, as a Set of dateKey strings.
 * This is the date-presence guard's source of truth: a model's birthday date is only trusted if
 * it appears here. Mirrors postprocess.py `dates_in_text` (finditer over all three patterns).
 */
function datesInText(text) {
  return new Set(dateOccurrences(text).map((o) => o.key));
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

/**
 * The character offsets of every birthday cue WORD in `text` ("birthday", "bday", "born", "turns
 * 30"). `hasBirthdayCue` answers "is this a birthday at all"; this answers "WHERE is it said", which
 * is what attribution needs — a message can say "birthday" twice about two different people, and the
 * one that governs a given date is the one written next to it.
 * @param {string} text
 * @returns {number[]}
 */
function birthdayCueOffsets(text) {
  const t = String(text || '').toLowerCase();
  const out = [];
  for (const m of t.matchAll(/(?<![a-z0-9])(?:birthdays?|b-?days?|born|turns?|turning)(?![a-z0-9])/g)) {
    out.push(m.index);
  }
  return out;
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
// so KINSHIP_ROLE_STOP is FAMILY_REL plus these variants and is used to classify role words posing as
// names. Kept as a shared constant so the two lists stay in sync.
//
// The second block is the words that only ever lived in REL_SYNONYM_FAMILIES (the GROUNDING vocabulary
// further down). Their absence here was a real bug: "kiddo" grounds the relationship "child", so the
// guard recognised it as a role word and then let it through AS the person's name — a review row
// offering to record a relative literally called "kiddo". Any word that can ground a relationship IS a
// relationship word and can never be a name, so the two lists must agree; assistantGuards.test.js pins
// that every REL_SYNONYM_FAMILIES word is in KINSHIP_ROLE_STOP, which fails loudly on the next drift.
const KINSHIP_ROLE_EXTRA = new Set([
  'mommy', 'momma', 'mamma', 'mama', 'daddy', 'papa', 'pa', 'ma',
  'bro', 'sis', 'auntie', 'granny', 'nana', 'grandad', 'grandpa', 'gramps',
  'grandparent', 'grandparents', 'grandkid', 'grandkids', 'grandchild', 'grandchildren',
  'stepmom', 'stepdad', 'stepmother', 'stepfather', 'stepbrother', 'stepsister',
  'stepchild', 'stepkid', 'stepkids',
  'mother-in-law', 'father-in-law', 'sister-in-law', 'brother-in-law',
  'son-in-law', 'daughter-in-law', 'grandpa', 'twin', 'twins', 'godmother', 'godfather',
  // grounding-only surface words (REL_SYNONYM_FAMILIES)
  'wifey', 'hubby', 'mummy', 'pop', 'pops', 'poppa', 'kiddo',
  'grandmom', 'grampa', 'aunty', 'in-laws',
]);

// The single-token kinship/role stop-set: a name whose normalized form is exactly one of these is a
// generic relationship word, not a real given name.
const KINSHIP_ROLE_STOP = new Set([...FAMILY_REL, ...KINSHIP_ROLE_EXTRA]);

// The full vocabulary of words that can never be a person's name — kinship/role words plus pronouns.
// Exported as a sorted, frozen array because it crosses the preload bridge to the sandboxed renderer
// (which can't require lib/) so the review card can tell a typed name from a typed role word. Both
// sides match it the same way; see isPlaceholderName and assistantReview.isPlaceholderName.
const PLACEHOLDER_NAME_SET = new Set([...KINSHIP_ROLE_STOP, ...PRONOUN_STOP]);
const PLACEHOLDER_NAME_WORDS = Object.freeze([...PLACEHOLDER_NAME_SET].sort());

/**
 * The comparable form of a candidate NAME for the role-word stop-sets: lowercased, trimmed, a leading
 * determiner/possessive dropped ("my mom", "our kids" — the model emits the whole phrase as the
 * "name"), and the spaced/en-dashed in-law spellings folded onto the hyphenated one the stop-set holds
 * ("mother in law" → "mother-in-law"). Shared by isGenericRoleName and isPlaceholderName, and mirrored
 * exactly by assistantReview.isPlaceholderName in the sandboxed renderer.
 */
function normalizeRoleWord(name) {
  return String(name == null ? '' : name)
    .trim()
    .toLowerCase()
    .replace(/[\u2010-\u2015]/g, '-')
    .replace(/\s*-\s*/g, '-')
    .replace(/([a-z])\s+in[\s-]+law\b/g, '$1-in-law')
    .replace(/^(?:my|our|your|the|a)\s+/, '');
}

/**
 * True when `name` is itself a bare kinship/role word (e.g. "mom", "Dad", "my mother", "our kids")
 * rather than a real given name. Only a SINGLE-token exact match counts, so multi-word names ("Mom
 * Susan") and real names that merely resemble words are NOT rejected here.
 */
function isGenericRoleName(name) {
  if (!name) return false;
  const n = normalizeRoleWord(name);
  return KINSHIP_ROLE_STOP.has(n) || KINSHIP_ROLE_STOP.has(String(name).trim().toLowerCase());
}

// Kinship words that are a FORM OF ADDRESS for one particular person rather than a way of naming the
// relationship. "The kiddo is born" picks out one child the way a nickname does; "my mom is visiting"
// picks out a relationship and stops there. The practical difference is what a reviewer can DO with
// the row: a name-shaped stand-in is something they can recognise and attach a person to, a bare
// relationship word is not. Deliberately tiny — a word earns its place here by being a diminutive the
// sender uses INSTEAD of a name, and the default for anything else is that it names nobody.
const KINSHIP_PET_NAMES = new Set(['kiddo']);

/**
 * True when a family "name" NAMES NOBODY: it is made of kinship words, so the row carries a
 * relationship and no referent at all — "mom · mom", "brother · brother", "our kids · children",
 * "mother in law · mom". Also true for the parse artefacts that bolt junk onto a kinship word
 * ("mother creation · mom"), because the kinship token is the only real content in them.
 *
 * ANY kinship token is enough. That is what separates "mother creation" (drops — "mother" is a
 * relationship word, "creation" is noise) from "skies" and "jj" (kept — not kinship at all, so
 * whatever they are, they point at one particular person the reviewer may well recognise).
 *
 * ONLY MEANINGFUL FOR A PLACEHOLDER. A name classified as a real name is never tested against this —
 * "Mom Susan" is a name, and callers gate on classifyFamilyName first.
 */
function namesNobody(name) {
  const normalized = normalizeRoleWord(name);
  if (!normalized) return true;
  const anonymous = (word) => KINSHIP_ROLE_STOP.has(word) && !KINSHIP_PET_NAMES.has(word);
  if (anonymous(normalized)) return true;
  return normalized.split(/[^a-z]+/).filter(Boolean).some(anonymous);
}

/**
 * True when `name` can never be a real given name because it is a kinship/role word or a pronoun —
 * "kiddo", "mom", "my mother", "them". This is the test the REVIEW LAYER needs: it runs on a name the
 * reviewer typed, so unlike classifyFamilyName it has no source text to ground against. The renderer
 * can't require lib/, so the vocabulary is re-exposed as PLACEHOLDER_NAME_WORDS over the preload
 * bridge and matched by the same normalization there (assistantReview.isPlaceholderName; a test pins
 * the two agree across the whole vocabulary).
 */
function isPlaceholderName(name) {
  const n = String(name == null ? '' : name).trim().toLowerCase();
  if (!n) return false;
  // Tolerates the determiner and the spaced in-law spelling a model (or a reviewer) types, exactly as
  // isGenericRoleName does.
  return PLACEHOLDER_NAME_SET.has(n) || PLACEHOLDER_NAME_SET.has(normalizeRoleWord(name));
}

/**
 * Classify a model-supplied family NAME against the message it came from:
 *
 *   'name'        — a real given name, written in the text the way a name is written: usable as-is.
 *   'placeholder' — SOMETHING stands where a name should be, but it isn't one. Two shapes: a
 *                   kinship/role word ("the kiddo is born", "my mom is visiting", "our kids"), and a
 *                   word the message doesn't write as a name at all ("Wish I had my wife skies" →
 *                   wife · "skies"; "petitioned mother creation" → mom · "mother creation"). In both
 *                   the RELATIONSHIP is real and grounded — this contact does have a wife — so the
 *                   finding is worth keeping; what it lacks is the name, and the review card asks for
 *                   it rather than offering the junk as a default.
 *   'reject'      — everything else: empty, non-alpha, a pronoun (no subject at all), or a name the
 *                   model invented that never appears in the message (the hallucination guard).
 *
 * THE CASING TEST is the same one birthday SUBJECTS have had since the attribution work
 * (nameWrittenAsNameInText): English writes names with a capital and common nouns without one, and it
 * is skipped entirely in an all-lowercase message where casing carries no information. Family names
 * never had it, which is how "skies", "jj" and "mother creation" reached the review list as names.
 *
 * Mirrors postprocess.py `name_ok`, split into three outcomes instead of two.
 */
function classifyFamilyName(name, text) {
  const n = String(name == null ? '' : name).trim();
  if (!n) return 'reject';
  if (!/^[A-Za-z]/.test(n)) return 'reject';
  if (!String(text).toLowerCase().includes(n.toLowerCase())) return 'reject';
  if (PRONOUN_STOP.has(n.toLowerCase())) return 'reject';
  if (isGenericRoleName(n)) return 'placeholder';
  if (!nameWrittenAsNameInText(n, text)) return 'placeholder';
  return 'name';
}

/**
 * The name-presence guard: true only for a real given name grounded in the source text. Thin wrapper
 * over classifyFamilyName so there is ONE implementation of the rule; a role word answers false here
 * (it is not a usable name) but survives extraction as a flagged placeholder — see guardExtraction.
 */
function nameOk(name, text) {
  return classifyFamilyName(name, text) === 'name';
}

/**
 * Is `name` written in `text` the way a NAME is written — i.e. present at all, and capitalised?
 *
 * Family findings have had a name-PRESENCE guard since the spike (`classifyFamilyName`); birthday
 * subjects never did, which is how a subject the message never contained ("Ryan", from a message that
 * says only "birthday for me") reached the review list. Presence alone is not enough either: the
 * model happily lifts an ordinary common noun out of the sentence and calls it the subject ("my
 * CHEATER birthday" → person "cheater"). Casing is the general signal that separates the two without
 * a dictionary — English writes names with a capital and common nouns without one — so an uncommon or
 * non-English given name is judged exactly like a common one.
 *
 * THE ALL-LOWERCASE ESCAPE HATCH: plenty of people text entirely in lower case, and in a message with
 * no capitals at all casing carries no information. Rather than suppress every subject in those
 * messages, we only apply the capitalisation test when the message is conventionally cased; otherwise
 * presence alone decides. The cost is that a sentence-initial common noun ("Cheater birthday was
 * fun.") can still pass — a visible, reviewable suggestion, not a silent write.
 *
 * @param {string} name
 * @param {string} text  the source message — the guard's ground truth
 * @returns {boolean}
 */
function nameWrittenAsNameInText(name, text) {
  const raw = String(name == null ? '' : name).trim();
  const hay = String(text == null ? '' : text);
  if (!raw || !hay) return false;
  // A trailing possessive is part of how a name is written, apostrophe or not — "Sarah's birthday"
  // and the very common "Sarahs birthday" both ground the name "Sarah".
  const re = new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(raw)}(?:['’]?s)?(?![A-Za-z0-9])`, 'gi');
  let present = false;
  let capitalized = false;
  let m;
  while ((m = re.exec(hay)) !== null) {
    present = true;
    if (/^[A-Z]/.test(m[0])) { capitalized = true; break; }
  }
  if (!present) return false;
  if (capitalized) return true;
  return !/[A-Z]/.test(hay); // an all-lowercase message can't be judged on casing
}

/**
 * The clean display SUBJECT for a birthday finding, or null. The model's `person` word is noisy —
 * pronouns ("them"), bare kinship roles ("mom"), and non-alpha junk are not real given names — so a
 * date mention must never surface one of those as if it were a name. Returns the trimmed name only when
 * it's an actual given name (not a pronoun, not a kinship/role word, starts with a letter). Shared by
 * makeFinding (review card) and buildTeaser (live teaser) so both agree on when a name is trustworthy.
 *
 * Two OPTIONAL, additive checks run when the caller can supply the context for them:
 *   • `opts.text` — the source message: the subject must be written there the way a name is written
 *     (present, and capitalised in a conventionally-cased message). See nameWrittenAsNameInText.
 *   • `opts.owner` — the account owner: the user's own name is not a third-party subject. The
 *     birthday still surfaces, on the owner's own card (see birthdayOwner); what it must never do is
 *     read as "Ryan's birthday" on a friend's card.
 * Omitting either keeps the original, weaker behaviour, so callers with no message in hand (the
 * renderer's shared vocabulary, a bare unit test) are unaffected.
 *
 * @param {string} person
 * @param {{ text?:string, owner?:{displayName?:string,handles?:string[]}|null }} [opts]
 * @returns {string|null}
 */
function birthdaySubjectName(person, { text = null, owner = null } = {}) {
  const raw = String(person || '').trim();
  if (!raw) return null;
  if (PRONOUN_STOP.has(raw.toLowerCase())) return null;
  if (isGenericRoleName(raw)) return null;
  if (!/^[A-Za-z]/.test(raw)) return null;
  if (owner && subjectIsOwner(raw, owner)) return null;
  if (text != null && !nameWrittenAsNameInText(raw, text)) return null;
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

/**
 * The kinship word that actually GROUNDS `relationship` in `text` — the earliest surface word of its
 * synonym family present there — lowercased, or null when the relationship isn't grounded at all.
 *
 * This is the honest stand-in for a name we could not attribute: when the message says somebody has a
 * mother but never says who she is, the finding keeps the relationship and carries the message's own
 * word ("mom") where the name would go. See familySubjectVerdict / guardExtraction.
 */
function groundingWordInText(relationship, text) {
  const hay = String(text || '');
  if (!hay) return null;
  let best = null;
  for (const word of relFamilyWords(relationship)) {
    for (const hit of binding.wordOccurrences(hay, word)) {
      if (!best || hit.index < best.index) best = { index: hit.index, word };
    }
  }
  return best ? best.word : null;
}

// ---------------------------------------------------------------- who is IN the conversation
// "If someone is talking to someone else and says 'My mom', the assumption is that mom is not in the
// conversation." A first-person possessive kinship reference inherently denotes a THIRD PARTY: the
// speaker's mother is not the speaker, not the person they are speaking to, and not the account owner
// reading the thread. So the subject of such a claim may never be a conversation participant.
//
// THE PARTICIPANT SIGNALS, in descending order of reliability:
//   • the OWNER — always a party to every thread the scanners read (subjectIsOwner);
//   • the SENDER / counterparty — the candidate's own handle, resolved to a name by aggregate's
//     `resolveName` (subjectResolvesToContact handles the handle and first-name forms);
//   • an ADDRESSEE named in the WORDS — "Hi Paola,", "Thanks Paola, …".
// The third is the only one that can see a party the thread metadata does not. It has to be: the
// iMessage producer joins each message to the SENDER's handle and carries no chat membership at all,
// and the WhatsApp producer excludes group chats outright, so in a group thread the other members are
// invisible to everything except the text. See lib/assistantKinshipBinding.addresseeNames.

/**
 * Do two name strings pick out the same person, for participant comparison? Whole-name equality, or a
 * bare first name against a full one ("Paola" vs "Paola Velasquez Holmes"). Deliberately looser than
 * the review layer's matching — a false MATCH here costs one unbound suggestion, a false miss lets a
 * wrong one through.
 */
function namesReferToSamePerson(a, b) {
  const left = selfRef.normalizeName(a);
  const right = selfRef.normalizeName(b);
  if (!left || !right) return false;
  if (left === right) return true;
  return left.split(' ')[0] === right.split(' ')[0];
}

/**
 * Is `name` a party to this conversation — the owner, the thread's counterparty, or somebody the
 * message addresses by name?
 * @param {string} name  the finding's subject name
 * @param {{text?:string, contactName?:string|null, contactHandle?:string|null,
 *          owner?:{displayName?:string,handles?:string[]}|null}} [ctx]
 * @returns {boolean}
 */
function subjectIsConversationParticipant(name, {
  text = '', contactName = null, contactHandle = null, owner = null,
} = {}) {
  if (!String(name || '').trim()) return false;
  if (subjectIsOwner(name, owner)) return true;
  if (selfRef.subjectResolvesToContact(name, { contactName, contactHandle })) return true;
  return binding.addresseeNames(text).some((addressee) => namesReferToSamePerson(addressee, name));
}

/**
 * Can `name` be read as the SUBJECT of this family finding — i.e. is it really the person the kinship
 * word is about? Four outcomes, most specific first:
 *
 *   'bound'       — the name and the kinship word are written as one phrase ("my sister Paola",
 *                   "Paola, my sister", "her mom Paola"). The message says so; nothing overrides that.
 *   'participant' — a FIRST-PERSON possessive claim ("my mom") whose subject is a party to the
 *                   conversation. Somebody's mother is not the person they are writing to.
 *   'household'   — the subject is a member of the OWNER's household, being offered as some other
 *                   contact's relative on proximity alone. A backstop, inert until household is known.
 *   'unbound'     — the pairing was inferred from nothing but proximity.
 *
 * ONLY 'bound' is a usable subject. Everything else means the message grounded a RELATIONSHIP but
 * never said whose — see guardExtraction, which keeps the relationship and drops the name.
 *
 * BINDING WINS OVER EXCLUSION, deliberately and in that order. "My mom Paola will be there" is odd
 * phrasing from someone writing to Paola, but it explicitly identifies the mother and we trust what
 * the sender wrote over what we inferred about who is in the room. Exclusion only ever applies to a
 * pairing we inferred ourselves.
 *
 * @param {{text?:string, name?:string, relationship?:string, contactName?:string|null,
 *          contactHandle?:string|null, owner?:object|null, householdNames?:string[]}} args
 * @returns {'bound'|'participant'|'household'|'unbound'}
 */
function familySubjectVerdict({
  text = '', name, relationship, contactName = null, contactHandle = null,
  owner = null, householdNames = [],
} = {}) {
  const relWords = relFamilyWords(relationship);
  if (binding.bindsToKinship(text, { name, relWords })) return 'bound';

  const possessive = governingPossessive(text, relationship, name).kind;
  if (possessive === 'first'
    && subjectIsConversationParticipant(name, { text, contactName, contactHandle, owner })) {
    return 'participant';
  }
  if ((householdNames || []).some((member) => namesReferToSamePerson(member, name))) {
    return 'household';
  }
  return 'unbound';
}

// ---------------------------------------------------------------- self-guard (owner identity)
// The extraction agent sometimes labels the ACCOUNT OWNER (the Mac's user) as the contact's relative
// when a friend addresses them by name — e.g. contact "Noah" sends "Happy birthday Ryan…" and the
// model emits "Ryan · husband". Relationship findings describe the CONTACT's relatives; a finding
// whose SUBJECT is the owner is never valid, so it is dropped here (deterministic authority).
//
// PARTIALLY LIFTED LIMITATION: a contact stating "my husband Ryan" (Ryan = owner) actually implies the
// CONTACT is the owner's spouse. This guard still DROPS such a finding rather than inverting it in the
// general case. The one inversion we DO perform is the unambiguous sign-off form ("… Uncle Rick." from
// contact Rick Holmes), which `aggregate` turns into a relationship on the OWNER's card — see
// lib/assistantSelfReference.detectSignoffRelation. General inversion remains a follow-up.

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
  return possessiveBefore(lower, anchor);
}

/**
 * The possessive classification for ONE anchor position: scan the short window immediately before it
 * and take the CLOSEST possessive. Shared by governingPossessive (anchored on a relationship word)
 * and birthdayPossessive (anchored on a birthday cue), so both read the sentence the same way.
 * @param {string} lower  the message, already lowercased
 * @param {number} anchor  character offset of the word being governed
 */
function possessiveBefore(lower, anchor) {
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

/**
 * The possessive that governs the BIRTHDAY a finding is about — the same classification
 * governingPossessive produces for a relationship word, anchored on a birthday cue instead.
 *
 * WHICH cue matters. A single message routinely says "birthday" more than once about more than one
 * person ("this was a cheater birthday for me … My actual birthday is December 30"), so anchoring on
 * the first occurrence attributes the wrong one. We anchor on the cue nearest the DATE being
 * attributed — the words wrapped around "December 30" are the words that say whose December 30 it is.
 * With no date supplied, or a date that isn't literally in the text, the first cue is used.
 *
 * @param {string} text
 * @param {string|null} [md]  the finding's dateKey ("12-30"), as produced by dateKey()
 * @returns {{kind:string, possessor?:string}}
 */
function birthdayPossessive(text, md = null) {
  const raw = String(text || '');
  if (!raw) return { kind: 'unmarked' };
  const offsets = birthdayCueOffsets(raw);
  if (!offsets.length) return { kind: 'unmarked' };

  let anchor = offsets[0];
  if (md) {
    const hits = dateOccurrences(raw).filter((o) => o.key === md);
    let closest = Infinity;
    for (const cue of offsets) {
      for (const hit of hits) {
        const distance = Math.abs(cue - hit.index);
        if (distance < closest) { closest = distance; anchor = cue; }
      }
    }
  }
  return possessiveBefore(raw.toLowerCase(), anchor);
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
 * Whose birthday this is — resolved against the THREAD CONTACT. Returns 'contact' (attach it to the
 * contact's card), 'self' (the account OWNER's own birthday → the You card) or 'other' (a third party
 * who is neither, so there is nowhere honest to put it).
 *
 * This is the birthday counterpart of `familyOwner`, and it reads the sentence with the same
 * vocabulary: a first-person possessive belongs to whoever SENT the message, a second-person one to
 * whoever RECEIVED it. It was previously decided from the model's `person` word alone, which meant a
 * message the USER sent saying "my real birthday is December 30" was attributed to the friend they
 * sent it to — the exact mistake the family rule exists to prevent.
 *
 * THE FULL MATRIX (direction × person marking):
 *
 *   marking                          inbound (contact → user)   outbound (user → contact)
 *   ────────────────────────────────────────────────────────────────────────────────────
 *   subject names the OWNER          self                       self
 *   subject names a known non-contact other                     other
 *   first  "my birthday"             contact                    self
 *   second "your birthday"           self                       contact
 *   third-named, names the contact   contact                    contact
 *   third-named, names the owner     self                       self
 *   third-named, names anyone else   other                      other
 *   third-other "her birthday"       other                      other
 *   unmarked, subject "me"/"them"    contact                    self
 *   unmarked, subject "you"          self                       contact
 *   unmarked, "Happy birthday Al!"   contact                    contact
 *
 * The two subject rules come FIRST because they are the strongest thing in the sentence. A birthday
 * finding sets the CARD PERSON's birthday, so a subject naming someone the card isn't ("Fraser's 1st
 * bday", from Fraser's dad) cannot belong there whatever the surrounding grammar says — that is how a
 * child's, a friend's, and a party host's birthday were all being written onto the wrong contact. Only
 * a subject GROUNDED in the message counts (see birthdaySubjectName), so the model inventing a name
 * can't cause a drop, and an unresolved contact keeps the thread attachment as familyOwner does.
 *
 * After that the words around the date decide, and only when nothing is marked do we fall back to the
 * model's own `person` word (the prompts emit "them" for the author, "you" for the addressee) — the
 * signal this function used to rely on alone, which is why an outbound "my real birthday is December
 * 30" carrying the subject word "cheater" was filed as the recipient's birthday.
 *
 * RESIDUAL, shared with the family self-guard: a relative who happens to share the owner's first name
 * ("my son Ryan's birthday", from a contact, owner Ryan Holmes) is read as the owner's. It surfaces as
 * a suggestion on the You card rather than being written anywhere, which is the same trade the
 * relationship guard already makes.
 *
 * @param {{ text?:string, person?:string, md?:string|null, isFromMe?:number|boolean,
 *           contactName?:string|null, contactHandle?:string|null,
 *           owner?:{displayName?:string,handles?:string[]}|null }} args
 * @returns {'contact'|'self'|'other'}
 */
function birthdayOwner({
  text = '', person, md = null, isFromMe, contactName = null, contactHandle = null, owner = null,
}) {
  const fromMe = isFromMe === 1 || isFromMe === true;

  // (a) The subject IS the account owner → the owner's own birthday, whoever typed the message. The
  // raw word is used (not the grounded subject) because the owner's name often isn't in the text at
  // all — the model supplies it from the conversation ("birthday for me", subject "Ryan").
  if (owner && subjectIsOwner(person, owner)) return 'self';

  // (b) The subject is a real name, written in this message, and it is NOT the contact whose card
  // this would land on. Nobody else's birthday belongs there.
  const subject = text ? birthdaySubjectName(person, { text }) : null;
  if (subject && contactName
    && !selfRef.subjectResolvesToContact(subject, { contactName, contactHandle })) {
    return 'other';
  }

  // (c) The possessive governing the birthday cue nearest this date.
  const poss = birthdayPossessive(text, md);
  switch (poss.kind) {
    case 'first': // "my birthday is December 30" → the sender's
      return fromMe ? 'self' : 'contact';
    case 'second': // "your birthday is March 3" → the addressee's
      return fromMe ? 'contact' : 'self';
    case 'third-other': // "her birthday" → a different, unnamed party
      return 'other';
    case 'third-named': // "Louise's birthday" → Louise's
      if (possessorMatchesContact(poss.possessor, contactName)) return 'contact';
      if (owner && subjectIsOwner(poss.possessor, owner)) return 'self';
      return contactName ? 'other' : 'contact';
    default:
      break;
  }

  // (d) Nothing in the sentence is marked → the model's own subject word.
  const p = String(person || '').trim().toLowerCase();
  if (SELF_PERSON_WORDS.has(p)) return fromMe ? 'self' : 'contact';
  if (SECOND_PERSON_WORDS.has(p)) return fromMe ? 'contact' : 'self';
  return 'contact'; // ambiguous → keep prior behavior (attach to thread)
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
 * `opts.contactName`/`opts.contactHandle` also feed the SELF-REFERENCE guard, which drops a family
 * finding whose subject is the very contact it would be attached to.
 *
 * THREE channels come back, not two. `family` and `birthdays` are facts about the THREAD CONTACT;
 * `ownerBirthdays` holds birthdays attribution resolved to the ACCOUNT OWNER ("my real birthday is
 * December 30", sent by the user). Those used to be dropped on the floor; they are the user's own
 * birthday and belong on the You card, which is what aggregate does with them.
 *
 * @param {{family?: Array, birthdays?: Array}} extraction  raw model output for one candidate
 * @param {string} text  the source message text (the guard's ground truth)
 * `opts.householdNames` (the user's own spouse/children, if they have told us) is the suppression
 * BACKSTOP behind grammatical binding: a household member is never offered as some other contact's
 * relative on proximity alone. It is inert when empty, and binding stands entirely without it.
 *
 * @param {{ isFromMe?: number|boolean, contactName?: string|null, contactHandle?: string|null,
 *           owner?: {displayName?:string,handles?:string[]}|null, householdNames?: string[] }} [opts]
 * @returns {{family: Array<{name,relationship,birthday}>, birthdays: Array<{person,date,md}>,
 *            ownerBirthdays: Array<{person,date,md}>}}
 */
function guardExtraction(extraction, text, opts = {}) {
  const family = [];
  const birthdays = [];
  // Birthdays that sender-aware attribution resolved to the ACCOUNT OWNER rather than the thread
  // contact. Kept in their own channel (never mixed into `birthdays`, which means "the contact's")
  // so aggregate can route them onto the You card — see the owner-birthday block there.
  const ownerBirthdays = [];
  if (!extraction || typeof extraction !== 'object') return { family, birthdays, ownerBirthdays };

  const enforceAttribution = opts.isFromMe !== undefined && opts.isFromMe !== null;
  const { isFromMe } = opts;
  const contactName = opts.contactName || null;
  const presentDates = datesInText(text);

  const rawFamily = Array.isArray(extraction.family) ? extraction.family : [];
  for (const f of rawFamily) {
    if (!f || typeof f !== 'object') continue;
    const name = (f.name || '').toString().trim();
    const rel = (f.relationship || '').toString().trim();
    // Three outcomes, not two: a kinship/role word posing as a name ("the kiddo", "my mom") keeps the
    // finding but marks it as needing one, because the relationship itself is real and grounded and
    // the reviewer can supply the name the message never contained. Every OTHER bad name still drops.
    const nameKind = classifyFamilyName(name, text);
    if (nameKind === 'reject') continue;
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
    // SELF-REFERENCE GUARD: a finding attached to contact C asserts "C's <rel> is <name>", so a
    // subject that resolves to C ITSELF is nonsense ("Rick Holmes's uncle is Rick Holmes") and is
    // dropped outright. The shape that reached the review list was a kinship-prefixed first name
    // ("Uncle Rick" on contact "Rick Holmes"), which plain equality misses — see
    // lib/assistantSelfReference for how sameness is decided, and why a first-person possessive
    // ("my son Rick", sent by Rick) is exempt so a genuine same-first-name relative survives.
    if (selfRef.isSelfReferentialSubject(name, {
      contactName,
      contactHandle: opts.contactHandle || null,
      possessive: governingPossessive(text, rel.toLowerCase(), name).kind,
    })) continue;
    // Sender-aware attribution: only KEEP findings that belong to the thread contact.
    if (enforceAttribution
      && familyOwner({ text, name, relationship: rel.toLowerCase(), isFromMe, contactName }) !== 'contact') {
      continue;
    }
    // GRAMMATICAL BINDING (+ participant exclusion). The model pairs any name in the message with any
    // kinship word in it, and proximity is not grammar: "Hi Paola, … My mom talked to him" is two
    // people. A subject that is not written as the referent of the kinship word is not the subject, so
    // the finding keeps the RELATIONSHIP the message grounded and loses the name it never gave — it
    // becomes the same placeholder the model itself produces for "my mom", and stageAggregate's
    // namesNobody drop takes it from there. See familySubjectVerdict for the four outcomes.
    const subject = familySubjectVerdict({
      text,
      name,
      relationship: rel.toLowerCase(),
      contactName,
      contactHandle: opts.contactHandle || null,
      owner: opts.owner,
      householdNames: opts.householdNames || [],
    });
    const unnamed = subject === 'bound' ? null : groundingWordInText(rel, text);
    let bd = parseDate(f.birthday);
    if (bd && !presentDates.has(dateKey(bd))) bd = null; // date-presence guard
    family.push({
      name: unnamed || name,
      relationship: rel.toLowerCase(),
      birthday: canonDate(bd),
      ...(unnamed || nameKind === 'placeholder' ? { namePlaceholder: true } : {}),
    });
  }

  const rawBirthdays = Array.isArray(extraction.birthdays) ? extraction.birthdays : [];
  for (const b of rawBirthdays) {
    if (!b || typeof b !== 'object') continue;
    const md = parseDate(b.date);
    if (!md) continue;
    if (!presentDates.has(dateKey(md))) continue; // date-presence guard (few-shot leakage)
    const person = (b.person || '').toString().trim();
    const entry = { person, date: canonDate(md), md: dateKey(md) };
    if (!enforceAttribution) { birthdays.push(entry); continue; }
    // Sender-aware attribution: an outbound "my real birthday is December 30" is the USER's, not the
    // friend's, exactly as an outbound "my wife Paola" is (see familyOwner). It used to be DROPPED
    // here; the owner's own birthday is a fact worth keeping, so it moves to the owner channel.
    const who = birthdayOwner({
      text,
      person,
      md: entry.md,
      isFromMe,
      contactName,
      contactHandle: opts.contactHandle || null,
      owner: opts.owner,
    });
    if (who === 'contact') {
      birthdays.push(entry);
    } else if (who === 'self' && hasBirthdayCue(text)) {
      // The owner channel carries BIRTHDAYS only, never bare date mentions: routing a date to the
      // user's own card asserts "this is your birthday", so it has to be evidenced in the words. The
      // subject word is deliberately dropped — it is the owner, and the model's guess at what to call
      // them ("cheater", "Ryan") is noise that would also split one birthday across two findings.
      ownerBirthdays.push({ person: '', date: entry.date, md: entry.md });
    }
    // 'other' (a third party who is neither the contact nor the owner) → dropped, as before.
  }

  return { family, birthdays, ownerBirthdays };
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
 * OWNER-TARGETED FINDINGS. Independently of anything the model produced, each INBOUND message is read
 * for a SIGN-OFF in which the sender names their own relationship to the recipient ("… Uncle Rick."
 * from contact Rick Holmes). The recipient is the account owner, so that is a fact about the OWNER, not
 * about the contact's family: it is emitted into the reserved `me/unknown` owner bucket as
 * "Rick Holmes · uncle", which lib/assistantJob stages onto the user's own "You" review card. Requires
 * a known owner profile (otherwise there is no You card to attach to) and a resolved contact name.
 *
 * OWNER-TARGETED BIRTHDAYS travel the same road: guardExtraction hands back the birthdays that
 * sender-aware attribution resolved to the user themselves, and they are bucketed onto that same You
 * card, keyed by date so one birthday said in five threads is ONE finding with five pieces of
 * evidence. Also requires an owner profile.
 *
 * @param {Array} records
 * @param {{ resolveName?: (handle:string)=>(string|null),
 *           owner?: {displayName?:string, handles?:string[]},
 *           householdNames?: string[] }} [opts]
 * @returns {Object<string, {family: Array, birthdays: Array}>}  keyed by handle
 */
function aggregate(records, { resolveName, owner, householdNames = [] } = {}) {
  const contacts = new Map();
  const bucketFor = (handle) => {
    if (!contacts.has(handle)) contacts.set(handle, { family: new Map(), birthdays: new Map() });
    return contacts.get(handle);
  };
  // The owner card only exists once the user has a profile; without one there is nothing to attach an
  // owner-targeted relationship to (see assistantJob.resolveOwnerProfile), so detection stays inert.
  const ownerHandleKeys = new Set(
    ((owner && owner.handles) || []).map(ownerHandleKey).filter(Boolean),
  );
  const ownerHasProfile = Boolean(owner
    && (String(owner.displayName || '').trim() || ownerHandleKeys.size || owner.photoUri));

  for (const rec of records || []) {
    if (!rec || !rec.candidate) continue;
    if (rec.ok === false) continue; // a model run that failed to produce valid JSON
    const cand = rec.candidate;
    const text = cand.text || '';
    const handle = cand.handle || 'unknown';
    const model = rec.model;
    const snippet = snippetOf(text);

    const contactName = typeof resolveName === 'function' ? resolveName(handle) : null;
    const { family, birthdays, ownerBirthdays } = guardExtraction(rec.extraction, text, {
      isFromMe: cand.is_from_me,
      contactName,
      contactHandle: handle,
      owner,
      householdNames,
    });

    // A sign-off is a fact about the OWNER, so it is detected even when the model found nothing here
    // (and even when the self-reference guard just dropped the model's mangled version of it). Never
    // from the owner's own thread — a note-to-self can't tell you how you're related to yourself.
    const fromOwnThread = handle === selfRef.OWNER_FINDING_HANDLE
      || ownerHandleKeys.has(ownerHandleKey(handle));
    const ownerRelation = (ownerHasProfile && !fromOwnThread)
      ? selfRef.detectSignoffRelation(text, { isFromMe: cand.is_from_me, contactName })
      : null;

    // An owner-targeted birthday needs somewhere to go: without a profile there is no You card (same
    // precondition the sign-off detector has), so it is dropped rather than invented a home for.
    const keptOwnerBirthdays = (ownerHasProfile && ownerBirthdays.length) ? ownerBirthdays : [];
    if (!family.length && !birthdays.length && !ownerRelation && !keptOwnerBirthdays.length) continue;

    const bucket = bucketFor(handle);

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
        slot = {
          name: f.name,
          relationship: f.relationship,
          birthday: f.birthday,
          // The name is a role word, not a name — carried through so the review row can ask for one.
          ...(f.namePlaceholder ? { namePlaceholder: true } : {}),
          models: new Set(),
          sources: [],
        };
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

    // An owner-targeted birthday lands on the SAME "You" bucket a sign-off relationship uses — except
    // in the owner's own thread (a note-to-self), where the thread bucket already IS the You card and
    // moving it would split one card in two.
    if (keptOwnerBirthdays.length) {
      const ownerBucket = fromOwnThread ? bucket : bucketFor(selfRef.OWNER_FINDING_HANDLE);
      for (const b of keptOwnerBirthdays) {
        // Keyed on the date alone (the subject word is empty by construction), so two different
        // messages about the same birthday merge into ONE finding carrying both as evidence.
        const key = `${b.person.toLowerCase()}|${b.md}`;
        let slot = ownerBucket.birthdays.get(key);
        if (!slot) {
          slot = { person: b.person, date: b.date, ownerBirthday: true, models: new Set(), sources: [] };
          ownerBucket.birthdays.set(key, slot);
        }
        if (model) slot.models.add(model);
        if (!slot.sources.some(sameSource)) slot.sources.push(sourceEntry);
      }
    }

    if (ownerRelation) {
      const ownerBucket = bucketFor(selfRef.OWNER_FINDING_HANDLE);
      const key = `${ownerRelation.name.toLowerCase()}|${ownerRelation.relationship}`;
      let slot = ownerBucket.family.get(key);
      if (!slot) {
        slot = {
          name: ownerRelation.name,
          relationship: ownerRelation.relationship,
          birthday: null,
          // Marks the row as "how this person is related to YOU" rather than a relative OF the card's
          // person, so the review layer can phrase it that way if it wants to.
          ownerRelation: true,
          // Every THREAD this sign-off was read from. A sign-off is the sender identifying THEMSELVES,
          // so the subject of the finding IS the party on the other end of the thread — the one piece
          // of identity the detector holds and the review layer would otherwise have to re-infer from
          // the name. Handles rather than person ids because this module never touches the DB; the
          // staging layer (assistantJob) owns the contact index and resolves them.
          subjectHandles: new Set(),
          models: new Set(),
          sources: [],
        };
        ownerBucket.family.set(key, slot);
      }
      if (model) slot.models.add(model);
      slot.subjectHandles.add(handle);
      if (!slot.sources.some(sameSource)) slot.sources.push(sourceEntry);
    }
  }

  const out = {};
  for (const [handle, data] of contacts) {
    const family = [...data.family.values()].map((s) => ({
      name: s.name,
      relationship: s.relationship,
      birthday: s.birthday,
      ...(s.namePlaceholder ? { namePlaceholder: true } : {}),
      ...(s.ownerRelation ? { ownerRelation: true } : {}),
      // Sorted so the resolution downstream is deterministic; only ever present on a sign-off slot.
      ...(s.subjectHandles && s.subjectHandles.size
        ? { subjectHandles: [...s.subjectHandles].sort() }
        : {}),
      models: [...s.models].sort(),
      sources: s.sources,
    }));
    const birthdays = [...data.birthdays.values()].map((s) => ({
      person: s.person,
      date: s.date,
      // "This is the CARD OWNER's own birthday", not a date about someone they mentioned. Only ever
      // set on the You bucket; the review layer uses it to phrase the row and to skip the subject.
      ...(s.ownerBirthday ? { ownerBirthday: true } : {}),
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
  // Exported so a test can pin the invariant the "kiddo" bug broke: every word that can GROUND a
  // relationship is a relationship word, and must therefore be in the name stop-set.
  REL_SYNONYM_FAMILIES,
  parseDate,
  canonDate,
  dateKey,
  datesInText,
  dateOccurrences,
  hasBirthdayCue,
  birthdayCueOffsets,
  birthdayPossessive,
  nameWrittenAsNameInText,
  birthdaySubjectName,
  normalizeRoleWord,
  isGenericRoleName,
  namesNobody,
  isPlaceholderName,
  PLACEHOLDER_NAME_WORDS,
  classifyFamilyName,
  nameOk,
  relOk,
  relFamilyWords,
  relationshipStatedInText,
  groundingWordInText,
  namesReferToSamePerson,
  subjectIsConversationParticipant,
  familySubjectVerdict,
  subjectIsOwner,
  // Re-exported from lib/assistantKinshipBinding so a caller holding the guards doesn't need a second
  // import for the two text rules the subject verdict is built out of.
  bindsToKinship: binding.bindsToKinship,
  addresseeNames: binding.addresseeNames,
  // Re-exported from lib/assistantSelfReference so callers that already depend on the guards don't
  // need a second import for the self-reference / sign-off pair.
  OWNER_FINDING_HANDLE: selfRef.OWNER_FINDING_HANDLE,
  subjectResolvesToContact: selfRef.subjectResolvesToContact,
  isSelfReferentialSubject: selfRef.isSelfReferentialSubject,
  detectSignoffRelation: selfRef.detectSignoffRelation,
  governingPossessive,
  possessiveBefore,
  possessorMatchesContact,
  familyOwner,
  birthdayOwner,
  guardExtraction,
  snippetOf,
  aggregate,
};
