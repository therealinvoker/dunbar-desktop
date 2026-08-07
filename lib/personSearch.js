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

const { normalizeName } = require('./assistantSelfReference');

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

/**
 * Index the roster by comparable NAME, for the identity question below. Returns
 * `Map<normalizedName, personId[]>`; the array length IS the ambiguity count.
 * @param {Array<{personId:string,name:string}>} people
 * @returns {Map<string,string[]>}
 */
function buildNameIndex(people) {
  const byName = new Map();
  for (const p of Array.isArray(people) ? people : []) {
    if (!p || !p.personId) continue;
    const key = normalizeName(p.name);
    if (!key) continue;
    if (!byName.has(key)) byName.set(key, []);
    const ids = byName.get(key);
    if (!ids.includes(p.personId)) ids.push(p.personId);
  }
  return byName;
}

/**
 * WHO does this name refer to, when the answer has to be certain enough to WRITE? Returns the ONE
 * person this name identifies, or `null` when it identifies nobody, more than one person, or —
 * crucially — only a first name.
 *
 * DELIBERATELY NOT {@link rankPeople}. That function answers "who might the reviewer mean?" and is
 * built to be generous: a substring anywhere across the haystack, ranked, for a menu a human chooses
 * from. Generosity is wrong here, where there is no human in the loop. So this is EXACT-NAME-EQUALITY
 * after the project's own name normalization (diacritics folded, punctuation dropped, whitespace
 * collapsed) — the same comparison
 * {@link module:assistantSelfReference.subjectResolvesToContact} makes.
 *
 * TWO REFUSALS, and the second is the one that matters most in practice:
 *
 *   • MORE THAN ONE MATCH → null. This roster holds thousands of near-duplicate people ("Rick Singh"
 *     twice, three separate "Sophena" contacts); a name that hits two of them says nothing about which
 *     one was meant.
 *
 *   • A ONE-TOKEN NAME → null, however few people carry it. A bare first name is not an
 *     identification, and "exactly one person is called Kim" is a fact about who happens to have a
 *     one-word display name, not evidence that this Kim is that Kim. Measured against the real
 *     database, this is what separates a correct answer from five wrong ones: "Kristen's husband
 *     luke" matched a single calendar-derived person literally named `luke` (from
 *     luke@cnbinnovation.com), "Mark's sister kim" matched `kim` (kim@thesnackapp.com), and the same
 *     for Sean, sara and Ashley — every one of them a different person who merely shares a first name.
 *     Only the full name "Rick Holmes" survived, which is precisely the case that should. A first name
 *     can still be linked, by a human, in the picker.
 *
 * `exclude` drops ids that must never win — the card's own person (nobody is their own relative).
 *
 * @param {Array<{personId:string,name:string}>|Map<string,string[]>} people  roster, or a prebuilt
 *   {@link buildNameIndex}
 * @param {string} name
 * @param {{ exclude?:Iterable<string>, nameOf?:(personId:string)=>string }} [opts]
 * @returns {{personId:string, name:string}|{ambiguous:true, count:number}|null}
 */
function resolveUniquePersonByName(people, name, { exclude = null, nameOf = null } = {}) {
  const key = normalizeName(name);
  if (!key || !key.includes(' ')) return null;
  const index = people instanceof Map ? people : buildNameIndex(people);
  const skip = exclude instanceof Set ? exclude : new Set(exclude || []);
  const ids = (index.get(key) || []).filter((id) => !skip.has(id));
  if (!ids.length) return null;
  if (ids.length > 1) return { ambiguous: true, count: ids.length };
  const personId = ids[0];
  const display = typeof nameOf === 'function' ? nameOf(personId) : null;
  return { personId, name: display || String(name).trim() };
}

module.exports = {
  MAX_MATCHES,
  buildPersonHaystack,
  personMatchesQuery,
  nameRank,
  rankPeople,
  buildNameIndex,
  resolveUniquePersonByName,
};
