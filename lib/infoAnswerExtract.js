'use strict';

// INFO-ANSWER EXTRACTOR (pure) — turn a friend's TEXTED reply into a validated
// `InfoAnswers` payload for the four requestable `InfoField`s (mailing_address,
// birthday, email, phone). Applied on-device only; the extracted answer is then
// forwarded to the app view (`window.__dunbarApplyInfoAnswer`) and lands through
// the SAME repository seam as the website poll.
//
// TRUST MODEL — the on-device model is the PRIMARY extractor, grounded in the
// friend's own words (never format):
//
//   • mailing_address / birthday — FUZZY, country-specific fields. When the model
//     (Apple Foundation Models, or any configured provider) returns a value we
//     treat IT as authoritative: normalize it (collapse whitespace, trim, strip a
//     "my address is …" preamble) and accept it as long as it is GROUNDED in the
//     reply text. Grounding — not a country-specific format regex — is the
//     anti-hallucination gate: we only emit a value the friend actually wrote.
//     Format regexes were whack-a-mole (a US-centric address regex vetoed a valid
//     Canadian "V8E 0G6"), so they are demoted to the NO-LLM fallback below.
//   • When there is NO usable model value for a fuzzy field (no provider, or the
//     model returned nothing for it), we fall back to the DETERMINISTIC parser
//     (`extractMailingAddress` / `extractBirthday`). That fallback recognizes a
//     broad set of INTERNATIONAL postal-code shapes (see POSTAL_RES) so it isn't
//     US-only. It is robust and unit-testable; a miss (null) is safer than a wrong
//     grab because a human CONFIRMS every parsed answer before it's applied.
//   • email / phone — UNIVERSAL shapes. These stay format-VALIDATED (a model or
//     text value must still pass `extractEmail` / `extractPhone`). We do NOT trust
//     raw model email/phone; a bad address/number is dropped like any junk.
//
// Birthday grounding reuses `assistantGuards.parseDate` / `datesInText` so
// text-back and Discover agree on date grounding.

const { parseDate, datesInText, dateKey, MONTH_NAME } = require('./assistantGuards');

// ---------------------------------------------------------------- email
// Deliberately conservative: a single-token local@domain.tld with a real TLD.
const EMAIL_RE = /\b[a-z0-9](?:[a-z0-9._%+-]*[a-z0-9])?@[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9-]+)*\.[a-z]{2,}\b/i;

/** The first valid-looking email in `text`, lowercased, or null. */
function extractEmail(text) {
  const m = String(text || '').match(EMAIL_RE);
  return m ? m[0].toLowerCase() : null;
}

// ---------------------------------------------------------------- phone
// Grab a plausible phone run (digits with the usual separators, optional +CC),
// then validate the digit count. US/intl friendly without a full libphonenumber.
const PHONE_RE = /(\+?\d[\d\s().-]{6,}\d)/;

/**
 * The first plausible phone number in `text`, normalized to `+<digits>` when it
 * carries a country code (leading `+`) or is an 11-digit US number, else the
 * bare national digits. Returns null when no 10–15 digit run is present. Kept
 * "light" (the app's `toE164` canonicalizes again on apply).
 */
function extractPhone(text) {
  const m = String(text || '').match(PHONE_RE);
  if (!m) return null;
  const raw = m[1];
  const hadPlus = /\+/.test(raw);
  const digits = raw.replace(/[^\d]/g, '');
  if (digits.length < 10 || digits.length > 15) return null;
  if (hadPlus) return `+${digits}`;
  if (digits.length === 11 && digits.startsWith('1')) return `+${digits}`;
  return digits;
}

// ---------------------------------------------------------------- birthday
// A YEAR that may accompany the month/day (kept only when plausibly a birth year).
function extractYear(text) {
  const m = String(text || '').match(/\b(19\d{2}|20\d{2})\b/);
  if (!m) return null;
  const y = parseInt(m[1], 10);
  const nowYear = new Date().getFullYear();
  return y >= 1900 && y <= nowYear ? y : null;
}

/**
 * A birthday `{ month, day, year? }` parsed from `text`, or null. Reuses
 * `assistantGuards.parseDate` for the month/day (so grounding matches Discover)
 * and adds an optional 4-digit year. Unlike Discover we do NOT require birthday
 * CUE words here: the reply is a direct answer to a birthday request, so a bare
 * "March 3" / "3/3" is the answer. Year is attached only when present.
 */
function extractBirthday(text) {
  const md = parseDate(text);
  if (!md) return null;
  const year = extractYear(text);
  return year != null ? { month: md.month, day: md.day, year } : { month: md.month, day: md.day };
}

// ---------------------------------------------------------------- mailing address (fallback parser)
// Light heuristic used ONLY when the model returned no address: an address line
// typically starts with a street number and has at least one more token, OR carries
// a postal code. We take the tightest such line/segment so we don't swallow the
// whole message. The street number may carry a trailing unit letter ("8999B", "412A").
const STREET_LINE_RE = /\b\d{1,6}[A-Za-z]?\s+[A-Za-z0-9.,'\- ]{3,}/;

// INTERNATIONAL postal-code shapes for the "addressy line" test. This is only the
// no-LLM fallback and a HUMAN confirms every parsed field, so we err toward
// permissive. Two tiers curb false positives on chatty numbers:
//
//   STRONG_POSTAL_RES  — shapes that carry LETTERS or a distinctive HYPHEN layout,
//                        so they almost never collide with ordinary numbers in a
//                        chatty reply. A line matching any of these is "addressy".
//   NUMERIC_POSTAL_RES — bare digit runs (4/5/6) used by dozens of countries. These
//                        DO collide with ordinary numbers ("I have 12345 followers"),
//                        so a numeric run is treated as a postal code ONLY when the
//                        line is already ADDRESS-ISH (has a comma, or the run sits
//                        right next to letters — typical of "City 12345" / "12345 City").
//                        Tradeoff: a chatty number inside an address-shaped line can
//                        still slip through; acceptable because this is the fallback
//                        and the value is human-confirmed before use.
const STRONG_POSTAL_RES = [
  /\b\d{5}-\d{4}\b/,                                  // US ZIP+4          12345-6789
  /\b[A-Za-z]\d[A-Za-z]\s?\d[A-Za-z]\d\b/,           // Canada            A1A 1A1 / A1A1A1
  /\b[A-Za-z]{1,2}\d[A-Za-z\d]?\s?\d[A-Za-z]{2}\b/,  // UK  SW1A 1AA, M1 1AE, B33 8TH, CR2 6XH, DN55 1PT, EC1A 1BB, W1A 0AX
  /\b\d{4}\s?[A-Za-z]{2}\b/,                          // Netherlands       1234 AB
  /\b\d{3}-\d{4}\b/,                                  // Japan             123-4567
  /\b\d{5}-\d{3}\b/,                                  // Brazil            12345-678
  /\b\d{4}-\d{3}\b/,                                  // Portugal          1234-567
  /\b\d{2}-\d{3}\b/,                                  // Poland            12-345
];
const NUMERIC_POSTAL_RES = [
  /\b\d{4}\b/,  // AU, AT, BE, DK, NO, CH, NZ, HU, …  (4-digit)
  /\b\d{5}\b/,  // DE, FR, IT, ES, FI, US, …          (5-digit; also a bare US ZIP)
  /\b\d{6}\b/,  // IN, RU, CN, SG                      (6-digit)
];

// A line is "address-ish" (numeric postal codes only count here): it has a comma,
// a street number, or a 4–6 digit run sitting directly beside letters ("Berlin, 10115").
function isAddressIsh(line) {
  if (line.includes(',')) return true;
  if (STREET_LINE_RE.test(line)) return true;
  return /[A-Za-z]{2,}[ ,]+\d{4,6}\b/.test(line) || /\b\d{4,6}[ ,]+[A-Za-z]{2,}/.test(line);
}

function looksAddressy(line) {
  if (STREET_LINE_RE.test(line)) return true;
  if (STRONG_POSTAL_RES.some((re) => re.test(line))) return true;
  if (isAddressIsh(line) && NUMERIC_POSTAL_RES.some((re) => re.test(line))) return true;
  return false;
}

/**
 * A mailing address parsed from `text`, or null. Scans lines (then comma-segments)
 * for a street-number line or a line containing an international postal code, and
 * returns the trimmed, whitespace-collapsed match. Conservative by design — a human
 * confirms before apply, so a miss (null) is safer than a wrong grab. Used only as
 * the NO-LLM fallback; when the model returns an address we ground it directly.
 */
function extractMailingAddress(text) {
  const raw = String(text || '');
  if (!raw.trim()) return null;

  // Prefer a whole line that looks like an address (street number OR postal code).
  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);

  const addressLines = lines.filter(looksAddressy);
  if (addressLines.length) {
    // Multi-line block (street line followed by a city/postal line) → join the addressy lines. A
    // SINGLE addressy line is trimmed to start at the street number so a "my address is …" preamble
    // on the same line isn't swallowed (falls back to the whole line when there's no street number
    // to anchor on — e.g. a bare postal code).
    if (addressLines.length === 1) {
      const only = addressLines[0];
      const idx = only.search(STREET_LINE_RE);
      return (idx !== -1 ? only.slice(idx) : only).replace(/\s+/g, ' ').trim();
    }
    return addressLines.join(', ').replace(/\s+/g, ' ').trim();
  }

  // No addressy line: pull from the street number to the end (drops any preamble).
  const streetIdx = raw.search(STREET_LINE_RE);
  if (streetIdx !== -1) {
    return raw.slice(streetIdx).replace(/\s+/g, ' ').trim();
  }
  return null;
}

// ---------------------------------------------------------------- grounding (model-primary gate)
// Minimum share of a model address value's meaningful tokens that must appear in the
// reply for us to accept it. 0.7 tolerates legitimate reformatting ("St." ↔ "Street",
// reordering, an added province/country) while dropping a value the friend never wrote.
const GROUNDING_MIN_OVERLAP = 0.7;

/** Strip a leading "(my) address is/:" preamble, then collapse whitespace. */
function normalizeAddress(s) {
  return String(s || '')
    .replace(/^\s*(?:my\s+|your\s+)?(?:mailing\s+|home\s+|current\s+|new\s+)?address\s*(?:is|:)?\s*/i, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Lowercase, strip punctuation (keep Unicode letters/digits), collapse whitespace. */
function normalizeForGrounding(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Is the model's address value substantiated by the friend's reply `text`? The
 * anti-hallucination gate for the model-primary path. Lenient by design (the model
 * may legitimately reformat), so we key on the tokens the friend actually wrote:
 *   1. token-overlap — a strong majority (≥ GROUNDING_MIN_OVERLAP) of the model
 *      value's tokens appear in the reply, OR
 *   2. a HIGH-SIGNAL anchor is present — the street-number token, or a distinctive
 *      (letters/hyphen) postal code from the model value, also appears in the reply.
 * A value essentially absent from the reply (hallucinated/echoed prompt) → false.
 */
function isAddressGrounded(modelValue, text) {
  const normText = normalizeForGrounding(text);
  const normModel = normalizeForGrounding(modelValue);
  if (!normModel || !normText) return false;

  const textTokens = new Set(normText.split(' ').filter(Boolean));
  const modelTokens = normModel.split(' ').filter(Boolean);
  if (!modelTokens.length) return false;

  const present = modelTokens.filter((t) => textTokens.has(t)).length;
  if (present / modelTokens.length >= GROUNDING_MIN_OVERLAP) return true;

  // Anchor: the street-number token from the model value is in the reply.
  if (modelTokens.some((t) => /^\d{1,6}[a-z]?$/.test(t) && textTokens.has(t))) return true;

  // Anchor: a distinctive (letters/hyphen) postal code from the model value is in the
  // reply. Numeric-only runs are excluded here to avoid anchoring on a stray number.
  for (const re of STRONG_POSTAL_RES) {
    const m = normModel.match(re);
    if (m && normText.includes(m[0])) return true;
  }
  return false;
}

/**
 * Coerce a model birthday (structured {month,day,year?} or a date string) into a
 * normalized {month,day,year?} in range, or null. Keeps the existing range checks
 * (month 1-12, day 1-31) and only keeps a year that is a plausible birth year.
 */
function normalizeModelBirthday(b) {
  if (b && typeof b === 'object' && Number.isInteger(b.month) && Number.isInteger(b.day)) {
    if (b.month < 1 || b.month > 12 || b.day < 1 || b.day > 31) return null;
    const nowYear = new Date().getFullYear();
    const yearOk = Number.isInteger(b.year) && b.year >= 1900 && b.year <= nowYear;
    return yearOk ? { month: b.month, day: b.day, year: b.year } : { month: b.month, day: b.day };
  }
  if (typeof b === 'string') return extractBirthday(b);
  return null;
}

/**
 * Is the model's birthday grounded in the reply `text`? Primary signal: the exact
 * month/day appears as a parseable date ("March 14", "3/14", "14th of March").
 * Lenient fallback: the month NAME/abbrev and the day number both appear even if not
 * adjacent ("14th of next month (June)"), which the friend clearly wrote.
 */
function isBirthdayGrounded(bday, text) {
  if (datesInText(text).has(dateKey(bday))) return true;
  const t = String(text || '').toLowerCase();
  const monthName = MONTH_NAME[bday.month] ? MONTH_NAME[bday.month].toLowerCase() : null;
  const monthPresent = monthName ? new RegExp(`\\b${monthName.slice(0, 3)}`).test(t) : false;
  const dayPresent = new RegExp(`\\b0?${bday.day}(?:st|nd|rd|th)?\\b`).test(t);
  return monthPresent && dayPresent;
}

// ---------------------------------------------------------------- per-field resolvers
// Each resolver returns { value } on success or { reason } when the field is dropped:
//   'no-value'       — nothing available (no model value AND the fallback found none)
//   'not-grounded'   — a model value was present but isn't substantiated by the reply
//   'invalid-format' — a model value was present but failed a format validator / range
function hasModelString(model, key) {
  return model && typeof model[key] === 'string' && model[key].trim() ? model[key] : null;
}

// email/phone stay format-validated (universal shapes): text first, then a model value.
function resolveEmail(text, model) {
  const fromText = extractEmail(text);
  if (fromText) return { value: fromText };
  const raw = hasModelString(model, 'email');
  if (raw == null) return { reason: 'no-value' };
  const v = extractEmail(raw);
  return v ? { value: v } : { reason: 'invalid-format' };
}

function resolvePhone(text, model) {
  const fromText = extractPhone(text);
  if (fromText) return { value: fromText };
  const raw = hasModelString(model, 'phone');
  if (raw == null) return { reason: 'no-value' };
  const v = extractPhone(raw);
  return v ? { value: v } : { reason: 'invalid-format' };
}

// A grounding check only makes sense when there IS a reply to ground against. The vCard path
// (lib/vcardSweep.js) reuses this extractor with an EMPTY `text` because the shared contact card —
// structured data the user chose to share — is itself the authority; there's no freeform reply that
// could hallucinate. So with a blank reply we skip grounding and accept the normalized/range-validated
// model value. Every text-back reply is non-empty, so this never weakens the anti-hallucination gate.
function hasReplyToGroundAgainst(text) {
  return Boolean(String(text || '').trim());
}

// mailing_address: MODEL-PRIMARY, grounded in the reply. No model value → fallback parser.
function resolveAddress(text, model) {
  const raw = hasModelString(model, 'mailing_address');
  if (raw != null) {
    const normalized = normalizeAddress(raw);
    if (!normalized) return { reason: 'invalid-format' };
    if (!hasReplyToGroundAgainst(text) || isAddressGrounded(normalized, text)) return { value: normalized };
    return { reason: 'not-grounded' };
  }
  const fallback = extractMailingAddress(text);
  return fallback ? { value: fallback } : { reason: 'no-value' };
}

// birthday: MODEL-PRIMARY, grounded in the reply. No model value → fallback parser.
function resolveBirthday(text, model) {
  const rawPresent = model != null && model.birthday != null && model.birthday !== '';
  if (rawPresent) {
    const norm = normalizeModelBirthday(model.birthday);
    if (!norm) return { reason: 'invalid-format' };
    if (!hasReplyToGroundAgainst(text) || isBirthdayGrounded(norm, text)) return { value: norm };
    return { reason: 'not-grounded' };
  }
  const fallback = extractBirthday(text);
  return fallback ? { value: fallback } : { reason: 'no-value' };
}

// ---------------------------------------------------------------- combine
/** The four requestable fields this extractor understands. */
const INFO_FIELDS = ['mailing_address', 'birthday', 'email', 'phone'];

const RESOLVERS = {
  email: resolveEmail,
  phone: resolvePhone,
  mailing_address: resolveAddress,
  birthday: resolveBirthday,
};

/**
 * Build a validated `InfoAnswers` payload from a friend's reply `text`, limited to
 * the `requestedFields` (default: all four). An optional `modelExtraction` (a
 * provider's structured guess, keyed by InfoField) is the PRIMARY source for the
 * fuzzy fields (mailing_address, birthday): its value is normalized and accepted so
 * long as it is GROUNDED in the reply — never forced through a country-specific
 * format regex. email/phone stay format-validated. When the model has no value for a
 * fuzzy field, the deterministic parser is the fallback. A hallucinated (ungrounded)
 * value is dropped, so nothing the friend didn't write is ever surfaced.
 *
 * @param {string} text  the friend's reply
 * @param {InfoField[]} [requestedFields]  restrict extraction to these fields
 * @param {object} [modelExtraction]  optional provider guess ({ email?, phone?, mailing_address?, birthday? })
 * @returns {{ answers: object, fields: string[], dropped: object }}  the answers, which fields
 *   were filled, and a { field: reason } map for requested fields that produced no value
 */
function extractInfoAnswers(text, requestedFields = INFO_FIELDS, modelExtraction = null) {
  const wanted = Array.isArray(requestedFields) && requestedFields.length ? requestedFields : INFO_FIELDS;
  const answers = {};
  const dropped = {};

  for (const field of INFO_FIELDS) {
    if (!wanted.includes(field)) continue;
    const { value, reason } = RESOLVERS[field](text, modelExtraction);
    if (value != null) answers[field] = value;
    else dropped[field] = reason;
  }

  return { answers, fields: Object.keys(answers), dropped };
}

module.exports = {
  INFO_FIELDS,
  EMAIL_RE,
  STRONG_POSTAL_RES,
  NUMERIC_POSTAL_RES,
  extractEmail,
  extractPhone,
  extractYear,
  extractBirthday,
  extractMailingAddress,
  isAddressGrounded,
  isBirthdayGrounded,
  normalizeForGrounding,
  extractInfoAnswers,
};
