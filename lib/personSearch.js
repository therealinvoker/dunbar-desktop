'use strict';

// PURE matching + ranking for "which of my friends is this?" type-ahead, with no DB, no Electron and
// no DOM — the decision half of the Assistant review row's friend picker. appdb supplies the rows,
// main calls `rankPeople` and hands the renderer only the capped, ordered slice, so a roster of
// several thousand people never crosses the IPC boundary.
//
// This is a FAITHFUL PORT of the two decisions dunbar-app already makes, not a third ordering:
//   • WHICH people match  — `src/utils/person-search.ts` personMatchesQuery: a trimmed, lowercased
//     SUBSTRING found anywhere across the union of the person's searchable fields. A blank query
//     matches everyone.
//   • IN WHAT ORDER       — `src/lib/birthday-assign.ts` rankBirthdayMatches: by how well the NAME
//     answers the query (exact ▸ name prefix ▸ word prefix ▸ substring ▸ matched on a non-name
//     field), then name, then id.
//
// The one deliberate difference is the HAYSTACK. The app folds in a person's note, mailing address
// and family labels; the desktop mirror carries the identity values it actually holds — name, primary
// phone/email and every stored contact point — so a friend's second number finds them here too.
// Everything else (normalization, substring semantics, rank tiers, tie-breaks, cap) is the same, and
// test/personSearch.test.js pins the tiers against the app's nameRank.

/** The app's cap on a type-ahead menu (birthday-assign MAX_BIRTHDAY_MATCHES), kept identical. */
const MAX_MATCHES = 8;

/** Trim + lowercase a value to a comparable token, or '' when it isn't a usable string. */
function normalize(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

/**
 * The case-insensitive union of a person's searchable text, joined by spaces. Blank/absent fields
 * contribute nothing, so a sparse row never picks up a stray space that could false-match.
 * @param {{name?:string, values?:string[]}} person
 * @returns {string}
 */
function buildPersonHaystack(person) {
  const p = person || {};
  const parts = [p.name, ...(Array.isArray(p.values) ? p.values : [])];
  return parts.map(normalize).filter((part) => part.length > 0).join(' ');
}

/**
 * Does `person` match `query` — a trimmed, case-insensitive substring found anywhere across its
 * searchable fields? A blank query matches EVERYONE, exactly as the app's personMatchesQuery does.
 */
function personMatchesQuery(person, query) {
  const trimmed = normalize(query);
  if (trimmed === '') return true;
  return buildPersonHaystack(person).includes(trimmed);
}

/**
 * How well a person's NAME answers `query`, LOWEST IS BEST. Rank 4 means they only surfaced through a
 * non-name field (a phone number, an email), so every name hit outranks them.
 * @param {string} name
 * @param {string} query  already trimmed + lowercased
 */
function nameRank(name, query) {
  const n = normalize(name);
  if (n === query) return 0;
  if (n.startsWith(query)) return 1;
  if (n.split(/\s+/).some((word) => word.startsWith(query))) return 2;
  if (n.includes(query)) return 3;
  return 4;
}

/** Stable tie-break: name, then id. */
function byNameThenId(a, b) {
  return String(a.name || '').localeCompare(String(b.name || ''))
    || String(a.personId || '').localeCompare(String(b.personId || ''));
}

/**
 * The friends to offer, best first, capped at `limit`.
 *
 * A BLANK query returns NOTHING. The app's blank-query worklist ("people still missing a birthday",
 * alphabetically) has no analogue here — the first eight friends alphabetically out of thousands are
 * not a useful answer to "who is this person?" — so the picker asks the user to type instead of
 * offering an arbitrary eight.
 *
 * `blocked` is the self-link guard: repository.linkRelationship refuses `personId ===
 * relatedPersonId`, so the contact whose card this is can never be their own relative. They are
 * MARKED (`blocked:true`) rather than filtered out — searching "Sharam" on Sharam's card and getting
 * a list that silently omits him reads as a broken search; a visibly unpickable row explains itself.
 *
 * @param {Array<{personId:string,name:string,values?:string[]}>} people
 * @param {string} query
 * @param {{ limit?:number, blocked?:Iterable<string> }} [opts]
 * @returns {Array<{personId:string,name:string,blocked:boolean}>}
 */
function rankPeople(people, query, { limit = MAX_MATCHES, blocked = null } = {}) {
  const q = normalize(query);
  if (q === '') return [];
  const noLink = blocked instanceof Set ? blocked : new Set(blocked || []);
  const cap = Number.isInteger(limit) && limit > 0 ? limit : MAX_MATCHES;
  return (Array.isArray(people) ? people : [])
    .filter((p) => p && p.personId && personMatchesQuery(p, q))
    .sort((a, b) => nameRank(a.name, q) - nameRank(b.name, q) || byNameThenId(a, b))
    .slice(0, cap)
    .map((p) => ({ personId: p.personId, name: p.name, blocked: noLink.has(p.personId) }));
}

module.exports = {
  MAX_MATCHES,
  buildPersonHaystack,
  personMatchesQuery,
  nameRank,
  rankPeople,
};
