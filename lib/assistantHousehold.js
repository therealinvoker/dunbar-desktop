'use strict';

// THE USER'S HOUSEHOLD — their spouse/partner and their children — as a list of names the Assistant's
// subject rules use as a suppression BACKSTOP.
//
// WHERE IT IS STORED: nowhere new. The household is exactly the owner's own `Partner/Spouse` and
// `Child` relationship rows on their "You" person — the rows the family picker writes and the app
// already syncs and reloads. A separate household record would be a second copy of the same fact, free
// to drift from the cards the user actually edits; deriving it means answering the pre-scan prompt and
// adding your spouse on your own card are the same action, and removing them there removes them here.
//
// WHAT IT IS FOR: a household member is somebody the user mentions constantly, in every thread, beside
// every kinship word in the language — which is precisely the shape that produces "Paola · mom" on a
// stranger's card. So they are never offered as ANOTHER contact's relative unless the message
// explicitly binds them to the kinship word.
//
// IT IS A BACKSTOP, NOT THE FIX. assistantGuards' grammatical binding kills those rows on its own,
// with no household data at all (test/assistantFamilySubject.test.js pins that). This only narrows the
// residual: a household member who IS grammatically bound to a kinship word by a mis-typed or
// mis-parsed message. Inert until the user tells us who lives with them.

const relationshipEquivalence = require('./relationshipEquivalence');

// The app labels that mean "lives in the user's household". Partner and children only: a parent or a
// sibling is family without sharing the house, and suppressing them would cost real findings.
const HOUSEHOLD_APP_LABELS = new Set(['Partner/Spouse', 'Child']);

/**
 * True when a relationship word (free text from the Assistant, or one of the app's ten labels) places
 * somebody in the household. Folded through `appRelationshipLabel` so "wife", "husband", "daughter"
 * and "kids" are recognised alongside "Partner/Spouse" and "Child".
 * @param {string} relationship
 * @returns {boolean}
 */
function isHouseholdRelationship(relationship) {
  return HOUSEHOLD_APP_LABELS.has(relationshipEquivalence.appRelationshipLabel(relationship));
}

/**
 * The names in the OWNER's household, read off their own relationship rows.
 *
 * @param {Array<{personId?:string, name?:string, relationship?:string}>} relationships  every
 *   relationship row in the DB, as assistantJob's `listRelationships()` supplies them
 * @param {string|null} selfPersonId  the `people` row the user designated as themselves
 *   (`settings.user_self_person_id`). Without one there is no You card to read, so the result is
 *   empty and the backstop stays inert — it never guesses which card is the user's.
 * @returns {string[]}  de-duplicated, in row order
 */
function householdNames(relationships, selfPersonId) {
  const selfId = String(selfPersonId || '').trim();
  if (!selfId) return [];
  const seen = new Set();
  const out = [];
  for (const row of relationships || []) {
    if (!row || String(row.personId || '') !== selfId) continue;
    const name = String(row.name || '').trim();
    if (!name || !isHouseholdRelationship(row.relationship)) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(name);
  }
  return out;
}

module.exports = {
  HOUSEHOLD_APP_LABELS,
  isHouseholdRelationship,
  householdNames,
};
