'use strict';

// Shared SIGNATURE scheme for per-match Assistant rejections. There is exactly ONE definition of the
// signature here, imported by BOTH main-process consumers:
//   • the WRITE path (lib/appdb.js → addAssistantRejection) that persists a rejection, and
//   • the FILTER path (lib/assistantJob.js) that drops a finding whose signature matches a rejection.
// Keeping the normalization in one place guarantees the write-time and filter-time signatures always
// agree — so a rejected match never reappears on the current view, on rehydrate, or on a future scan.
// The renderer never mirrors this logic either: lib/assistantJob stamps each staged finding with its
// signature + component fields (`finding.rejection`) on the way out, and the review card just echoes
// those back on the reject IPC.
//
// GRANULARITY — one signature per DISTINCT RECOMMENDATION, exactly as the reviewer sees it:
//   family   → contact identity + relationship + relative's name   ("Sarah · wife")
//   birthday → contact identity + whether the text CONFIRMS a birthday + the normalized date +
//              the DISPLAYED subject                               ("Date mentioned · December 11")
// The birthday form deliberately keys on the *displayed* subject (`birthdaySubjectName`, which is
// empty for a pronoun/role word like "them"/"mom") rather than the model's raw `person` word, so two
// rows a reviewer cannot tell apart are one recommendation and one rejection clears both. It does NOT
// key on the source message id: a rejection means "this claim about this contact is wrong", not "this
// one message is wrong" — keying on evidence would let the same wrong claim return from a different
// message on the next scan, which is the whole thing this feature exists to prevent. (A finding also
// already aggregates several source messages, so it is not 1:1 with a message.)
//
// VERSIONING + MIGRATION. v1 keyed every non-family finding on (identity, '', raw person word) — the
// date was NOT part of it, so a contact's "June 18" and "December 11" mentions collapsed to one
// signature and rejecting either suppressed both. v2 (the `v2|` prefix below) fixes that. Rows already
// stored under v1 stay honoured: `isRejectedFinding` matches a finding against BOTH forms, so a
// previously-dismissed finding never comes back. The two namespaces are disjoint (a v1 string can
// never equal a v2 string), so dual-matching can't create false hits. A legacy row keeps its original
// coarse reach — the same suppression the user already experienced when they clicked it — while every
// NEW rejection is written at the precise v2 granularity.

const SIGNATURE_VERSION = 'v2';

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
 * Normalize a finding's date into a stable "m-d" key so "6-18", "06-18" and " 6-18 " are one date.
 * Anything that isn't already an m-d pair is lowercased/trimmed and used verbatim (a finding with an
 * unparseable date just keys on whatever it has, including '').
 */
function normalizeDateKey(dateKey) {
  const raw = String(dateKey == null ? '' : dateKey).trim().toLowerCase();
  const m = raw.match(/^(\d{1,2})-(\d{1,2})$/);
  return m ? `${parseInt(m[1], 10)}-${parseInt(m[2], 10)}` : raw;
}

/** The contact half of a signature: the resolved personId when matched, else the normalized handle. */
function identityOf(fields) {
  const pid = fields && fields.personId != null ? String(fields.personId).trim() : '';
  return pid ? `person:${pid}` : `handle:${normalizeHandle(fields && fields.handle)}`;
}

/** The finding kind a signature is for. Explicit `kind` wins; otherwise a non-empty relationship
 *  means a family match (how v1 payloads were shaped). */
function kindOf(fields) {
  const kind = String((fields && fields.kind) || '').trim().toLowerCase();
  if (kind) return kind === 'family' ? 'family' : 'birthday';
  return normalizeRelationship(fields && fields.relationship) ? 'family' : 'birthday';
}

/**
 * Build the CURRENT (v2) rejection SIGNATURE from its component fields. Uses personId when present
 * (a matched contact), else the normalized handle — so re-matching the same handle to the same person
 * on a later scan still resolves to the same signature.
 * @param {{ personId?:string|null, handle?:string|null, kind?:string, relationship?:string|null,
 *           subjectName?:string|null, dateKey?:string|null, birthdayConfirmed?:boolean }} [fields]
 * @returns {string}
 */
function rejectionSignature(fields = {}) {
  const f = fields || {};
  const identity = identityOf(f);
  const subject = normalizeName(f.subjectName);
  if (kindOf(f) === 'family') {
    return `${SIGNATURE_VERSION}|${identity}|family|${normalizeRelationship(f.relationship)}|${subject}`;
  }
  const assertion = f.birthdayConfirmed ? 'birthday' : 'mention';
  return `${SIGNATURE_VERSION}|${identity}|birthday|${assertion}|${normalizeDateKey(f.dateKey)}|${subject}`;
}

/**
 * The LEGACY (v1) signature — identity + relationship + subject name, with no kind, date or
 * birthday/mention distinction. Only used to keep already-stored rejections working (see the
 * migration note at the top); nothing writes this form any more.
 * @returns {string}
 */
function legacyRejectionSignature(fields = {}) {
  const f = fields || {};
  return `${identityOf(f)}|${normalizeRelationship(f.relationship)}|${normalizeName(f.subjectName)}`;
}

/**
 * Extract the CURRENT rejection component fields from a staged contact + one of its findings — the
 * same shape the renderer echoes back in its reject payload, so both sides compute an identical
 * signature:
 *   • family   → (relationship, relative's name)
 *   • birthday → (birthday-vs-mention, normalized date, DISPLAYED subject)
 * @param {{ personId?:string|null, handle?:string|null }} contact
 * @param {{ kind?:string, name?:string, relationship?:string, person?:string, subjectName?:string,
 *           md?:string, date?:string, birthdayConfirmed?:boolean }} finding
 * @returns {{ personId:string|null, handle:string|null, kind:string, relationship:string,
 *             subjectName:string, dateKey:string, birthdayConfirmed:boolean }}
 */
function findingRejectionFields(contact, finding) {
  const personId = contact && contact.personId != null ? contact.personId : null;
  const handle = contact && contact.handle != null ? contact.handle : null;
  if (finding && finding.kind === 'family') {
    return {
      personId,
      handle,
      kind: 'family',
      relationship: finding.relationship || '',
      subjectName: finding.name || '',
      dateKey: '',
      birthdayConfirmed: false,
    };
  }
  return {
    personId,
    handle,
    kind: 'birthday',
    relationship: '',
    // The CLEAN display subject (null for a pronoun/role word) — the review row shows this, not the
    // model's raw `person`, so two rows that read identically share one signature.
    subjectName: (finding && finding.subjectName) || '',
    dateKey: (finding && (finding.md || finding.date)) || '',
    birthdayConfirmed: Boolean(finding && finding.birthdayConfirmed),
  };
}

/** The v1 component fields for a finding (raw `person` word, no date) — migration matching only. */
function legacyFindingRejectionFields(contact, finding) {
  const personId = contact && contact.personId != null ? contact.personId : null;
  const handle = contact && contact.handle != null ? contact.handle : null;
  if (finding && finding.kind === 'family') {
    return { personId, handle, relationship: finding.relationship || '', subjectName: finding.name || '' };
  }
  return { personId, handle, relationship: '', subjectName: (finding && finding.person) || '' };
}

/** Convenience: the CURRENT signature for a staged contact's finding (write- and filter-time consistent). */
function findingRejectionSignature(contact, finding) {
  return rejectionSignature(findingRejectionFields(contact, finding));
}

/** Every signature form a stored rejection could have used for this finding: current first, then the
 *  legacy form so pre-v2 rows keep suppressing what they already suppressed. */
function findingRejectionSignatures(contact, finding) {
  return [
    findingRejectionSignature(contact, finding),
    legacyRejectionSignature(legacyFindingRejectionFields(contact, finding)),
  ];
}

/** Is this finding rejected by the stored signature set? Matches the current AND legacy forms. */
function isRejectedFinding(rejected, contact, finding) {
  if (!rejected || typeof rejected.has !== 'function') return false;
  return findingRejectionSignatures(contact, finding).some((sig) => rejected.has(sig));
}

module.exports = {
  SIGNATURE_VERSION,
  normalizeName,
  normalizeHandle,
  normalizeRelationship,
  normalizeDateKey,
  rejectionSignature,
  legacyRejectionSignature,
  findingRejectionFields,
  legacyFindingRejectionFields,
  findingRejectionSignature,
  findingRejectionSignatures,
  isRejectedFinding,
};
