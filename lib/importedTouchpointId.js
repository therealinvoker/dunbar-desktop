'use strict';

// DETERMINISTIC ids for a person's single "Imported" last-contact touchpoint — a byte-for-byte MIRROR
// of dunbar-app's repository.ts (`importedTouchpointId` / `selectImportedTouchpointId`), so the row
// the desktop writes for an email-derived last-contact anchor collapses to the SAME id the phone app
// mints for an imported anchor. That keeps the phone↔desktop touchpoint union (db-merge `mergeTouchpoints`,
// which unions BY id) idempotent, and lets a re-run advance the existing row rather than duplicate it.
//
// Scheme: base id `import_<personId>`, with a few suffixed fallbacks `import_<personId>__2..__N`. The
// fallbacks exist because ownership of an import touchpoint lives in `touchpoints.person_id`, not in
// its key: a dedupe merge can repoint `import_<personId>` onto a DIFFERENT surviving person while
// keeping the id, so a later person re-created under that id must be able to take a fresh slot instead
// of hijacking a stranger's timeline. See the app's comment for the full rationale.

const IMPORTED_TOUCHPOINT_ID_ATTEMPTS = 4;
const IMPORT_TOUCHPOINT_KIND = 'Imported';
const IMPORT_TOUCHPOINT_SOURCE = 'import';
const IMPORT_TOUCHPOINT_DETAIL = 'from your history';

/** Base deterministic id for a person's imported last-contact touchpoint. */
function importedTouchpointId(personId) {
  return `import_${personId}`;
}

/** The ids an imported touchpoint for `personId` may occupy, best first. */
function importedTouchpointCandidateIds(personId) {
  const base = importedTouchpointId(personId);
  const ids = [base];
  for (let n = 2; n <= IMPORTED_TOUCHPOINT_ID_ATTEMPTS; n += 1) ids.push(`${base}__${n}`);
  return ids;
}

/**
 * The first candidate id that is either free or ALREADY owned by this person, given who currently
 * holds each. Null when every candidate belongs to someone else — the caller must then write nothing
 * rather than hijack a stranger's row.
 *
 * @param {string} personId
 * @param {Map<string,string>|ReadonlyMap<string,string>} ownerByTouchpointId  id → current owner personId
 * @returns {string|null}
 */
function selectImportedTouchpointId(personId, ownerByTouchpointId) {
  for (const id of importedTouchpointCandidateIds(personId)) {
    const owner = ownerByTouchpointId.get(id);
    if (owner === undefined || owner === personId) return id;
  }
  return null;
}

module.exports = {
  IMPORT_TOUCHPOINT_KIND,
  IMPORT_TOUCHPOINT_SOURCE,
  IMPORT_TOUCHPOINT_DETAIL,
  importedTouchpointId,
  importedTouchpointCandidateIds,
  selectImportedTouchpointId,
};
