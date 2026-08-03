'use strict';

// SOURCE-OF-TRUTH filter for swept "Suggested updates" proposals (WS-F). main.js runs this ONCE, in
// each sweep handler, BEFORE delivering proposals to EITHER review surface (the desktop chrome
// toast/list AND the app-view friend card pushed via `__dunbarReceiveInfoSuggestions`). Filtering here
// — not only in the renderer — is what keeps the two surfaces from ever disagreeing: the app card was
// previously fed the RAW proposals and so showed no-ops and cross-token duplicates (e.g. a friend who
// texted the same address twice → two identical rows whose struck-through "previous" equals the
// proposed value and equals what's already on the person).
//
// The pipeline, per field:
//   1. NO-OP drop — if normalize(proposedValue) === normalize(the person's CURRENT value), the update
//      changes nothing, so drop the field. This also closes the "responded twice" case: after the first
//      Accept the person's value equals the proposal, so a later identical proposal (even under a
//      different request token) becomes a no-op and disappears on its own.
//   2. HANDLED drop — if the field's stable per-field signature is in the accept/dismiss set (the
//      renderer's persisted `TEXTBACK_DISMISSED_KEY`, threaded into the sweep), drop it. This makes the
//      app payload respect a desktop-side accept/dismiss too.
//   3. CROSS-TOKEN de-dup — collapse the same person + field + normalized value to a single suggestion
//      even when it arrives under different request tokens.
// A proposal with no surviving fields is dropped; one with only some surviving is returned as a reduced
// clone. A genuinely new/corrected value (different from current) still surfaces.

const { normalizeFieldValue, fieldHandledSignature } = require('./infoHandledSignature');

/** Coerce a Map | plain object | undefined into a Map for uniform lookup. */
function asMap(value) {
  if (value instanceof Map) return value;
  return new Map(Object.entries(value || {}));
}

/** Coerce a Set | array | undefined into a Set. */
function asSet(value) {
  return value instanceof Set ? value : new Set(value || []);
}

/**
 * Filter swept proposals down to the genuinely-actionable field set (see the pipeline above).
 * @param {Array} proposals  swept proposals, each `{ token?, personId, fields, answers, fieldSignatures? }`
 * @param {object} [opts]
 * @param {Map<string,object>|Record<string,object>} [opts.currentByPerson]  personId → the person's
 *   current values keyed by PROPOSAL field (`{ mailing_address, email, phone, birthday }`).
 * @param {Set<string>|string[]} [opts.dismissed]  handled/dismissed per-field signatures.
 * @returns {Array} the filtered proposals (reduced clones where some fields were dropped)
 */
function filterProposalsForReview(proposals, opts = {}) {
  const currentByPerson = asMap(opts.currentByPerson);
  const dismissed = asSet(opts.dismissed);
  const seenCrossToken = new Set(); // `${personId}::${field}::${normalizedValue}` — token-agnostic
  const out = [];

  for (const p of Array.isArray(proposals) ? proposals : []) {
    if (!p) continue;
    const personId = String(p.personId || '');
    const current = currentByPerson.get(personId) || {};
    const fields = Array.isArray(p.fields) ? p.fields : [];
    const surviving = [];

    for (const field of fields) {
      const value = p.answers ? p.answers[field] : null;
      if (value == null) continue;
      const normValue = normalizeFieldValue(field, value);

      // 1. no-op: the proposed value already equals the person's current value for this field.
      if (normValue !== '' && normValue === normalizeFieldValue(field, current[field])) continue;

      // 2. handled: accepted/dismissed already (prefer the main-stamped signature, else recompute).
      const sig =
        (p.fieldSignatures && p.fieldSignatures[field]) || fieldHandledSignature(p.token, field, value);
      if (dismissed.has(sig)) continue;

      // 3. cross-token duplicate: same person + field + value seen already this pass.
      const dedupeKey = `${personId}::${field}::${normValue}`;
      if (seenCrossToken.has(dedupeKey)) continue;
      seenCrossToken.add(dedupeKey);

      surviving.push(field);
    }

    if (!surviving.length) continue;
    if (surviving.length === fields.length) {
      out.push(p);
      continue;
    }
    const answers = {};
    const fieldSignatures = {};
    for (const field of surviving) {
      if (p.answers && field in p.answers) answers[field] = p.answers[field];
      if (p.fieldSignatures && p.fieldSignatures[field]) fieldSignatures[field] = p.fieldSignatures[field];
    }
    out.push({ ...p, fields: surviving, answers, fieldSignatures });
  }

  return out;
}

module.exports = { filterProposalsForReview };
