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

// ---------------------------------------------------------------- guards
const PRONOUN_STOP = new Set([
  'me', 'them', 'us', 'i', 'you', 'he', 'she', 'they', 'we',
  'someone', 'my', 'our', 'your', 'his', 'her', 'their', 'mine',
]);

const FAMILY_REL = new Set([
  'wife', 'husband', 'partner', 'spouse', 'fiance', 'fiancee', 'fiancé', 'fiancée',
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

/** Relationship whitelist guard. Mirrors postprocess.py `rel_ok`. */
function relOk(rel) {
  if (!rel) return false;
  return FAMILY_REL.has(String(rel).trim().toLowerCase());
}

/**
 * "partner" is dangerously ambiguous — it is just as often a BUSINESS partner as a spouse, and even
 * "my partner" is too ambiguous to trust (user feedback). So findings with relationship 'partner'
 * are DROPPED BY DEFAULT and only kept when the source text carries an UNAMBIGUOUS spousal/romantic
 * marker: "life partner", any "fianc*" (fiance/fiancée), "engaged to", or a co-occurring
 * married/husband/wife/spouse word. Business phrasings ("business partner", "partner at X",
 * "co-founder") lack these markers and are therefore dropped. Purely text-grounded, like the other
 * guards; the relationship type is never reclassified — this only decides keep vs. drop.
 */
function partnerIsSpousal(text) {
  const t = String(text || '').toLowerCase();
  if (t.includes('life partner')) return true;
  if (t.includes('fianc')) return true; // fiance / fiancee / fiancé / fiancée
  if (t.includes('engaged to')) return true;
  return /\b(?:married|husband|wife|spouse)\b/.test(t);
}

/**
 * Apply all guards to a SINGLE model extraction for one message. Never trusts raw model output:
 * tolerates null/garbage and always returns { family, birthdays } arrays. Mirrors the guard
 * portion of postprocess.py `clean_extraction`.
 *
 * @param {{family?: Array, birthdays?: Array}} extraction  raw model output for one candidate
 * @param {string} text  the source message text (the guard's ground truth)
 * @returns {{family: Array<{name,relationship,birthday}>, birthdays: Array<{person,date,md}>}}
 */
function guardExtraction(extraction, text) {
  const family = [];
  const birthdays = [];
  if (!extraction || typeof extraction !== 'object') return { family, birthdays };

  const presentDates = datesInText(text);

  const rawFamily = Array.isArray(extraction.family) ? extraction.family : [];
  for (const f of rawFamily) {
    if (!f || typeof f !== 'object') continue;
    const name = (f.name || '').toString().trim();
    const rel = (f.relationship || '').toString().trim();
    if (!nameOk(name, text)) continue;
    if (!relOk(rel)) continue;
    // "partner" is drop-by-default: only survives with an unambiguous spousal/romantic marker.
    if (rel.toLowerCase() === 'partner' && !partnerIsSpousal(text)) continue;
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
 * @param {Array} records
 * @returns {Object<string, {family: Array, birthdays: Array}>}  keyed by handle
 */
function aggregate(records) {
  const contacts = new Map();

  for (const rec of records || []) {
    if (!rec || !rec.candidate) continue;
    if (rec.ok === false) continue; // a model run that failed to produce valid JSON
    const cand = rec.candidate;
    const text = cand.text || '';
    const handle = cand.handle || 'unknown';
    const model = rec.model;
    const snippet = snippetOf(text);

    const { family, birthdays } = guardExtraction(rec.extraction, text);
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
  isGenericRoleName,
  nameOk,
  relOk,
  partnerIsSpousal,
  guardExtraction,
  snippetOf,
  aggregate,
};
