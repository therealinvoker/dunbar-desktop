'use strict';

// Stable PER-FIELD "handled" signatures for the Suggested-updates review flow (WS-F).
//
// Why per-field + normalized: `buildInfoAnswerProposals` returns ONE MERGED proposal per pending
// request (union across fields, latest-wins per field, near-duplicates collapsed), and its `reply` is
// "the latest message that contributed a field". A WHOLE-PROPOSAL signature is therefore UNSTABLE — a
// re-merge that adds a field, swaps which message is `reply`, or re-extracts a value that differs only
// in whitespace/case/punctuation yields a different signature, so an already accepted/dismissed value
// resurfaces on the next sweep. Keying the handled marker on `token` + `field` + the NORMALIZED value
// (the SAME `normalizeForGrounding` the extractor's grounding check uses) fixes this: the same value
// never re-surfaces regardless of how messages merge, while a genuinely NEW/corrected value still does.
//
// This runs in MAIN (Node) where `normalizeForGrounding` lives; main attaches the resulting
// `fieldSignatures` map to each swept proposal, and the renderer/infoReview.js consume those strings
// (the Electron renderer can't require Node libs). Kept pure + dependency-light for `node --test`.

const { normalizeForGrounding } = require('./infoAnswerExtract');

/**
 * Normalize ONE field's value into a stable comparison string.
 *   - birthday is STRUCTURED (`{ month, day, year? }`) → a canonical `m/d[/y]` (year-optional so a
 *     later year-completing correction is treated as a NEW value, which is the desired behavior).
 *   - every other field is a free-text string → `normalizeForGrounding` (lowercase, punctuation
 *     stripped, whitespace collapsed) so formatting-only differences never look like a new value.
 * @param {string} field
 * @param {unknown} value
 * @returns {string}
 */
function normalizeFieldValue(field, value) {
  if (value == null) return '';
  if (field === 'birthday' && typeof value === 'object') {
    const m = Number(value.month) || 0;
    const d = Number(value.day) || 0;
    return value.year != null ? `${m}/${d}/${value.year}` : `${m}/${d}`;
  }
  return normalizeForGrounding(String(value));
}

/**
 * The handled signature for one field's value. vCard proposals have no token → the token segment is
 * empty, which is fine (token + field + value still disambiguates a shared card's field).
 * @param {string} token
 * @param {string} field
 * @param {unknown} value
 * @returns {string}
 */
function fieldHandledSignature(token, field, value) {
  return `${token || ''}::${field}=${normalizeFieldValue(field, value)}`;
}

/**
 * Build the `{ [field]: signature }` map for a proposal — one entry per field that carries a non-null
 * value. Attached to each proposal in main so accept/dismiss (remember) and the sweep→toast→list
 * filter compare the SAME strings.
 * @param {{ token?: string, fields?: string[], answers?: Record<string, unknown> }} proposal
 * @returns {Record<string, string>}
 */
function proposalFieldSignatures(proposal) {
  const token = (proposal && proposal.token) || '';
  const fields = Array.isArray(proposal && proposal.fields) ? proposal.fields : [];
  const answers = (proposal && proposal.answers) || {};
  const out = {};
  for (const f of fields) {
    if (answers[f] == null) continue;
    out[f] = fieldHandledSignature(token, f, answers[f]);
  }
  return out;
}

module.exports = { normalizeFieldValue, fieldHandledSignature, proposalFieldSignatures };
