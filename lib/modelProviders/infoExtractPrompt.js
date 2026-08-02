'use strict';

// INFO-RESPONSE EXTRACTION PROMPT/SCHEMA (text-back) — the provider-agnostic prompt + tolerant JSON
// parser used to turn a friend's FREEFORM reply ("yeah I moved, it's 412 Main St apt 3, and my
// birthday's actually next week on the 14th") into a structured guess at the four requestable
// `InfoField`s (mailing_address, birthday, email, phone).
//
// This is DELIBERATELY separate from the Discover family/birthday prompt (lib/modelProviders/byo.js
// SYSTEM + the native fm-extractor/mlx-runner instructions): the task here is not "find relatives in
// a message" but "extract THESE specific requested fields from this reply, and return null for
// anything not clearly stated". The output is a structured guess that lib/infoAnswerExtract.js treats
// as PRIMARY for the fuzzy fields (address/birthday) but accepts only when GROUNDED in the reply text,
// so a hallucinated value is dropped; email/phone are still format-validated. Nothing here is ever
// applied without that grounding/validation + the user's explicit per-field Accept.
//
// PURE + unit-tested (no network, no child process): the BYO provider uses these directly; the
// native providers embed the equivalent schema in their Swift helpers (fm-extractor/mlx-runner
// `--info-jsonl`) and reuse `parseInfoExtraction` to normalize the line back.

const { extractJson } = require('./byo');

/** The four requestable info fields this extractor understands (mirrors infoAnswerExtract.INFO_FIELDS). */
const INFO_FIELDS = ['mailing_address', 'birthday', 'email', 'phone'];

// The system instruction. It states the JSON contract explicitly and — crucially — insists on `null`
// for anything the reply does not clearly state, so the model never fabricates a value to "fill" a
// requested field. Birthday is a structured {month,day,year?} so the re-validators can consume it
// without re-parsing a date string.
const INFO_SYSTEM =
  'You read a person\'s SHORT chat reply and extract only the specific contact details they were '
  + 'asked for. You are given (1) the reply text and (2) the LIST of fields that were requested. '
  + 'Return ONLY JSON with this exact shape: '
  + '{"email":string|null,"phone":string|null,"mailing_address":string|null,'
  + '"birthday":{"month":number,"day":number,"year":number|null}|null}. '
  + 'For EACH requested field, extract the value the reply CLEARLY states; if the reply does not '
  + 'clearly state it, use null. NEVER guess or invent a value to fill a field. '
  + 'email: a single email address, lowercased. '
  + 'phone: the phone number as digits (keep a leading + and country code if present). '
  + 'mailing_address: the full postal/mailing address exactly as written (street, unit, city, '
  + 'state, ZIP as given). '
  + 'birthday: month 1-12, day 1-31, year only if a 4-digit year is stated (else null). Do not '
  + 'output a birthday unless BOTH a month and a day are clearly stated. '
  + 'Only populate fields that were requested; leave the others null. No prose, no markdown, JSON only.';

// One worked example so the model locks onto the shape + the "null when not stated" rule. The
// requested fields are threaded in the user prompt so the example generalizes across field sets.
const FEWSHOT_FIELDS = ['mailing_address', 'email', 'phone'];
const FEWSHOT_IN = 'Sure — new place is 88 Oak Ave, Denver CO 80203 and you can reach me at sam@work.com';
const FEWSHOT_OUT = {
  email: 'sam@work.com',
  phone: null,
  mailing_address: '88 Oak Ave, Denver CO 80203',
  birthday: null,
};

/** Human-readable list of the requested field keys for the prompt (falls back to all four). */
function requestedFieldList(requestedFields) {
  const list = Array.isArray(requestedFields) && requestedFields.length
    ? requestedFields.filter((f) => INFO_FIELDS.includes(f))
    : INFO_FIELDS;
  return (list.length ? list : INFO_FIELDS).join(', ');
}

/**
 * Build the per-reply user prompt: the system contract + one few-shot example + the requested fields
 * and the reply text. Kept as a single string so it drops into either an OpenAI-style `user` message
 * (BYO) or a native helper's prompt.
 * @param {string} text  the friend's reply
 * @param {string[]} [requestedFields]  restrict extraction to these fields
 */
function buildInfoPrompt(text, requestedFields = INFO_FIELDS) {
  return `${INFO_SYSTEM}\n\n`
    + `Example — requested fields: ${FEWSHOT_FIELDS.join(', ')}\n`
    + `Reply:\n${FEWSHOT_IN}\nJSON:\n${JSON.stringify(FEWSHOT_OUT)}\n\n`
    + `Requested fields: ${requestedFieldList(requestedFields)}\n`
    + `Reply:\n${String(text || '')}\nJSON:\n`;
}

/** Coerce a raw birthday value into {month,day[,year]} or null (no guessing — needs both m + d). */
function coerceBirthday(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const month = Number(raw.month);
  const day = Number(raw.day);
  if (!Number.isInteger(month) || !Number.isInteger(day)) return null;
  const year = Number.isInteger(Number(raw.year)) ? Number(raw.year) : null;
  return year != null ? { month, day, year } : { month, day };
}

/**
 * Parse a model's (possibly chatty / fenced) response into a normalized info guess. Reuses the BYO
 * tolerant `extractJson` (brace-match + trailing-comma retry), then keeps ONLY the recognized keys
 * with a plausible type. Returns an object shaped `{ email?, phone?, mailing_address?, birthday? }`
 * (a subset — only clearly-present values), or `null` when nothing parseable was found. Every value is
 * still grounded/validated by infoAnswerExtract before it can become a proposal.
 * @param {string} content  the raw model text
 * @returns {{email?:string, phone?:string, mailing_address?:string, birthday?:object}|null}
 */
function parseInfoExtraction(content) {
  const parsed = extractJson(content);
  if (!parsed || typeof parsed !== 'object') return null;
  const out = {};
  if (typeof parsed.email === 'string' && parsed.email.trim()) out.email = parsed.email.trim();
  if (typeof parsed.phone === 'string' && parsed.phone.trim()) out.phone = parsed.phone.trim();
  if (typeof parsed.mailing_address === 'string' && parsed.mailing_address.trim()) {
    out.mailing_address = parsed.mailing_address.trim();
  }
  const bday = coerceBirthday(parsed.birthday);
  if (bday) out.birthday = bday;
  return out;
}

module.exports = {
  INFO_FIELDS,
  INFO_SYSTEM,
  FEWSHOT_FIELDS,
  FEWSHOT_IN,
  FEWSHOT_OUT,
  requestedFieldList,
  buildInfoPrompt,
  coerceBirthday,
  parseInfoExtraction,
};
