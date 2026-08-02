'use strict';

// INFO-ANSWER EXTRACTOR (pure) — turn a friend's TEXTED reply into a validated
// `InfoAnswers` payload for the four requestable `InfoField`s (mailing_address,
// birthday, email, phone). Applied on-device only; the extracted answer is then
// forwarded to the app view (`window.__dunbarApplyInfoAnswer`) and lands through
// the SAME repository seam as the website poll.
//
// TRUST MODEL (mirrors assistantGuards): never emit a field we can't ground in
// the words the friend actually wrote. A friend answering a targeted request
// ("can you send your birthday + mailing address?") almost always replies with
// the values written plainly, so deterministic validators are both robust and
// unit-testable — and, per the locked D3 default, a human CONFIRMS every parsed
// answer before it's applied (confirm-then-apply), so this is the extraction
// layer, not the authority. Birthday parsing reuses `assistantGuards.parseDate`
// so text-back and Discover agree on date grounding.
//
// An OPTIONAL model extraction (from a provider's `extract()`) can be merged in
// to fill fields the validators missed; every model-supplied value is re-run
// through the SAME validators, so raw model output is never trusted directly.

const { parseDate } = require('./assistantGuards');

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

// ---------------------------------------------------------------- mailing address
// Light heuristic: an address line typically starts with a street number and has
// at least one more token, OR carries a postal code. We take the tightest such
// line/segment so we don't swallow the whole message. The street number may carry
// a trailing unit letter ("8999B", "412A"), and a postal code is a US ZIP OR a
// Canadian postal code ("V8E 0G6") — without the latter, Canadian addresses whose
// street number is alphanumeric and whose postal code isn't a 5-digit ZIP were
// silently dropped (no street match AND no ZIP match → null), so no field/proposal.
const STREET_LINE_RE = /\b\d{1,6}[A-Za-z]?\s+[A-Za-z0-9.,'\- ]{3,}/;
const ZIP_RE = /\b\d{5}(?:-\d{4})?\b/;
// Canadian postal code: A1A 1A1 (letter-digit-letter, optional space, digit-letter-digit).
const CA_POSTAL_RE = /\b[A-Za-z]\d[A-Za-z]\s?\d[A-Za-z]\d\b/;

/**
 * A mailing address parsed from `text`, or null. Scans lines (then
 * comma-segments) for a street-number line or a line containing a ZIP, and
 * returns the trimmed, whitespace-collapsed match. Conservative by design — a
 * human confirms before apply, so a miss (null) is safer than a wrong grab.
 */
function extractMailingAddress(text) {
  const raw = String(text || '');
  if (!raw.trim()) return null;

  // Prefer a whole line that looks like an address (street number OR postal code).
  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const looksAddressy = (l) => STREET_LINE_RE.test(l) || ZIP_RE.test(l) || CA_POSTAL_RE.test(l);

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

// ---------------------------------------------------------------- combine
/** The four requestable fields this extractor understands. */
const INFO_FIELDS = ['mailing_address', 'birthday', 'email', 'phone'];

/**
 * Build a validated `InfoAnswers` payload from a friend's reply `text`, limited
 * to the `requestedFields` (default: all four). An optional `modelExtraction`
 * (a provider's structured guess, keyed by InfoField) is merged in to fill gaps,
 * but EVERY value — deterministic or model — passes the field validator, so a
 * hallucinated value is dropped exactly like an ungrounded one.
 *
 * @param {string} text  the friend's reply
 * @param {InfoField[]} [requestedFields]  restrict extraction to these fields
 * @param {object} [modelExtraction]  optional provider guess ({ email?, phone?, mailing_address?, birthday? })
 * @returns {{ answers: object, fields: string[] }}  the answers + which fields were filled
 */
function extractInfoAnswers(text, requestedFields = INFO_FIELDS, modelExtraction = null) {
  const wanted = new Set(
    Array.isArray(requestedFields) && requestedFields.length ? requestedFields : INFO_FIELDS,
  );
  const answers = {};

  if (wanted.has('email')) {
    const email = extractEmail(text) || validateModelEmail(modelExtraction);
    if (email) answers.email = email;
  }
  if (wanted.has('phone')) {
    const phone = extractPhone(text) || validateModelPhone(modelExtraction);
    if (phone) answers.phone = phone;
  }
  if (wanted.has('mailing_address')) {
    const addr = extractMailingAddress(text) || validateModelAddress(modelExtraction);
    if (addr) answers.mailing_address = addr;
  }
  if (wanted.has('birthday')) {
    const bday = extractBirthday(text) || validateModelBirthday(modelExtraction);
    if (bday) answers.birthday = bday;
  }

  return { answers, fields: Object.keys(answers) };
}

// Model values are re-validated with the same deterministic validators (never trusted raw).
function validateModelEmail(model) {
  return model && typeof model.email === 'string' ? extractEmail(model.email) : null;
}
function validateModelPhone(model) {
  return model && typeof model.phone === 'string' ? extractPhone(model.phone) : null;
}
function validateModelAddress(model) {
  return model && typeof model.mailing_address === 'string'
    ? extractMailingAddress(model.mailing_address)
    : null;
}
function validateModelBirthday(model) {
  if (!model) return null;
  const b = model.birthday;
  if (b && typeof b === 'object' && Number.isInteger(b.month) && Number.isInteger(b.day)) {
    const withinRange = b.month >= 1 && b.month <= 12 && b.day >= 1 && b.day <= 31;
    if (withinRange) return Number.isInteger(b.year) ? { month: b.month, day: b.day, year: b.year } : { month: b.month, day: b.day };
    return null;
  }
  if (typeof b === 'string') return extractBirthday(b);
  return null;
}

module.exports = {
  INFO_FIELDS,
  EMAIL_RE,
  extractEmail,
  extractPhone,
  extractYear,
  extractBirthday,
  extractMailingAddress,
  extractInfoAnswers,
};
