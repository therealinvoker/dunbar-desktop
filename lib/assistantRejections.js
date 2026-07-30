'use strict';

// Shared SIGNATURE scheme for per-match Assistant rejections. There is exactly ONE definition of the
// signature here, imported by BOTH main-process consumers:
//   • the WRITE path (lib/appdb.js → addAssistantRejection) that persists a rejection, and
//   • the FILTER path (lib/assistantJob.js) that drops a finding whose signature matches a rejection.
// Keeping the normalization in one place guarantees the write-time and filter-time signatures always
// agree — so a rejected match never reappears on the current view, on rehydrate, or on a future scan.
//
// A signature is keyed by:
//   • contact IDENTITY — the resolved personId when the match is `matched`, else the normalized handle,
//   • the RELATIONSHIP (empty for a bare birthday finding), and
//   • the normalized SUBJECT NAME (the relative's/person's name).
// The renderer sends the raw component fields ({ personId, handle, relationship, subjectName }); the
// signature is always computed HERE (main process), so the renderer never has to mirror this logic.

/** Normalize a subject/person name: trim, lowercase, collapse internal whitespace runs to one space. */
function normalizeName(name) {
  return String(name == null ? '' : name)
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

/** Normalize a raw handle used as the identity when there's no personId: trim + lowercase. */
function normalizeHandle(handle) {
  return String(handle == null ? '' : handle).trim().toLowerCase();
}

/** Lowercase + trim a relationship word (birthday findings carry an empty relationship). */
function normalizeRelationship(relationship) {
  return String(relationship == null ? '' : relationship).trim().toLowerCase();
}

/**
 * Build the stable rejection SIGNATURE string from its component fields. Uses personId when present
 * (a matched contact), else the normalized handle — so re-matching the same handle to the same person
 * on a later scan still resolves to the same signature.
 * @param {{ personId?:string|null, handle?:string|null, relationship?:string|null, subjectName?:string|null }} [fields]
 * @returns {string}
 */
function rejectionSignature(fields = {}) {
  const { personId, handle, relationship, subjectName } = fields || {};
  const pid = personId == null ? '' : String(personId).trim();
  const identity = pid ? `person:${pid}` : `handle:${normalizeHandle(handle)}`;
  return `${identity}|${normalizeRelationship(relationship)}|${normalizeName(subjectName)}`;
}

/**
 * Extract the rejection component fields from a staged contact + one of its findings — the SAME shape
 * the renderer sends in its reject payload, so both sides compute an identical signature:
 *   • family  → reject by (relationship, name)
 *   • birthday (or any non-family) → reject by ('' , person)
 * @param {{ personId?:string|null, handle?:string|null }} contact
 * @param {{ kind?:string, name?:string, relationship?:string, person?:string }} finding
 * @returns {{ personId:string|null, handle:string|null, relationship:string, subjectName:string }}
 */
function findingRejectionFields(contact, finding) {
  const personId = contact && contact.personId != null ? contact.personId : null;
  const handle = contact && contact.handle != null ? contact.handle : null;
  if (finding && finding.kind === 'family') {
    return { personId, handle, relationship: finding.relationship || '', subjectName: finding.name || '' };
  }
  return { personId, handle, relationship: '', subjectName: (finding && finding.person) || '' };
}

/** Convenience: the signature for a staged contact's finding (write- and filter-time consistent). */
function findingRejectionSignature(contact, finding) {
  return rejectionSignature(findingRejectionFields(contact, finding));
}

module.exports = {
  normalizeName,
  normalizeHandle,
  normalizeRelationship,
  rejectionSignature,
  findingRejectionFields,
  findingRejectionSignature,
};
