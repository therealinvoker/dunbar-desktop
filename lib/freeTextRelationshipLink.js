'use strict';

// REPAIR for family rows that name a person Dunbar already knows, but only as TEXT.
//
// WHAT WENT WRONG. A relationship row can name its subject two ways: as free text (`name` +
// `relationship`, `related_person_id` NULL) or as a LINK (`related_person_id` pointing at a `people`
// row, with the inverse relationship auto-written onto that person's own card). Accepting an Assistant
// family finding always took the first path, even when the subject demonstrably WAS one of the user's
// people. The reported case: an inbound iMessage from contact "Rick Holmes" signed off "Uncle Rick.",
// which the sign-off detector correctly turned into "Rick Holmes is your uncle" on the You card — and
// then wrote as the string "Rick Holmes", while the visible `Rick Holmes` person whose thread produced
// the finding sat unlinked. The row renders as plain text, opens nothing, and Rick's own card never
// learns he has a nephew.
//
// WHAT THIS FIXES. Rewrites such a row as the LINKED PAIR it should always have been: the forward row
// on the owner's card carrying `related_person_id`, and the reciprocal row on the related person's
// card carrying the inverse label. The free-text row is then dropped, because leaving it would show
// the same relative twice on one card.
//
// ═══ THE THREE RULES THAT KEEP THIS HONEST ═══════════════════════════════════════════════════════
//
// 1. A FULL NAME, MATCHING EXACTLY ONE PERSON. The match is whole-name equality (the stored
//    `normalized_name` against `lower(trim(people.name))`) and it must be a MULTI-TOKEN name that
//    exactly one visible person carries. Two refusals, both load-bearing, both measured against the
//    real database:
//
//      • two or more matches → nothing. This roster holds thousands of near-duplicate contacts —
//        "Rick Singh" twice, three separate "Sophena" rows — and a name that hits two of them says
//        nothing about which one the message meant.
//      • a BARE FIRST NAME → nothing, however few people carry it. Dropping this rule turns one
//        correct repair into six: "Kristen Valnicek · luke · husband" matched a calendar-derived
//        person literally named `luke` (from luke@cnbinnovation.com), "Mark Sander · kim · sister"
//        matched `kim` (kim@thesnackapp.com), and Sean, sara and Ashley the same way — five strangers
//        who merely share a first name, each about to receive a fabricated spouse or sibling on their
//        own card. "Exactly one person is called Kim" is a fact about who happens to have a one-word
//        display name, not an identification.
//
//    A wrong link is not a cosmetic error; it writes a false relationship onto an innocent third
//    party's card. Rows that fail either test are COUNTED and REPORTED so a human can settle them in
//    the app's picker, never guessed. Substring/fuzzy matching (lib/personSearch.rankPeople) is
//    deliberately not used — that ranking exists to populate a menu a human chooses from, and there is
//    no human here.
//
// 2. THE APP'S OWN LABEL, OR NOTHING. `repository.linkRelationship` derives the reciprocal row through
//    `reverseRelationship`, which understands exactly ten gender-neutral labels and degrades anything
//    else to the uninformative 'Other'. So a link must be FILED under the app label
//    (`uncle` → `Aunt/Uncle`, whose inverse is `Niece/Nephew`) — writing "uncle" verbatim would put
//    "Ryan · Other" on Rick's card, defeating the entire point. Both mappings come from
//    lib/relationshipEquivalence, the module that already owns them; a relationship with no app label
//    (an in-law) is not linkable at all and is left as text.
//
// 3. NOTHING THAT IS ALREADY LINKED, AND NOTHING THAT WOULD LOSE DATA. Rows with a
//    `related_person_id` are out of scope entirely. So are self-matches (nobody is their own relative
//    — the same refusal `linkRelationship` makes) and rows carrying their own birthday, since a linked
//    relative's birthday lives on their `people` row and moving it is a different decision than this
//    one; those are reported and left alone.
//
// IDEMPOTENT. The ids are the app's own deterministic
// `linkedRelationshipId` (`rel_<personId>_link_<relatedPersonId>_<label>`), the inserts are
// `INSERT OR IGNORE`, and the free-text row is only deleted once its linked replacement exists. After
// a successful pass nothing matches the candidate predicate, so a re-run writes nothing.
//
// NOT WIRED INTO STARTUP, deliberately — see scripts/link-free-text-relationships.js for the
// reasoning. lib/selfRelationshipRepair.js runs on every open because it re-points rows that render
// NOWHERE onto the one id that provably means "the owner"; this one infers identity from a name and
// CHANGES rows the user can currently see (including the displayed label) while adding rows to other
// people's cards. That is not something to do to somebody in bulk while they are making coffee.

const { CLASS_WORDS, CLASS_TO_APP_LABEL, APP_LABEL_REVERSE } = require('./relationshipEquivalence');

/** SQL string literal (single quotes doubled). Every value below is module-local, never user input. */
function q(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

/**
 * The (relationship word → app label → inverse app label) correspondence, as a SQL `VALUES` list.
 * DERIVED from lib/relationshipEquivalence rather than restated, so the repair can never file a link
 * under a label the review path wouldn't have used. `word` is already in the normalized form the
 * comparison uses (lowercased); the 'in-law' class has no app label and so contributes no rows, which
 * is exactly what makes an in-law unlinkable here.
 * @returns {string}
 */
function buildLabelValuesSql() {
  const rows = [];
  for (const [cls, words] of Object.entries(CLASS_WORDS)) {
    const appLabel = CLASS_TO_APP_LABEL[cls];
    if (!appLabel) continue;
    const inverse = APP_LABEL_REVERSE[appLabel] || 'Other';
    for (const word of words) rows.push(`(${q(word)}, ${q(appLabel)}, ${q(inverse)})`);
  }
  return rows.join(', ');
}

const LABEL_VALUES = buildLabelValuesSql();

// Every free-text row that COULD be linked if a person matched: unlinked, no birthday of its own, on a
// visible owner card, and stating a relationship the app has a label for. `lower(trim(relationship))`
// mirrors relationshipEquivalence.normalizeRelationshipWord for the plain single-word forms these rows
// hold; a row phrased any other way simply fails the join and is left alone.
const CANDIDATE_CTE = `
  candidate AS (
    SELECT r.id            AS rel_id,
           r.person_id     AS owner_id,
           r.normalized_name,
           r.relationship,
           r.source,
           r.created_at,
           lbl.app_label,
           lbl.inverse
      FROM relationships r
      JOIN (SELECT column1 AS word, column2 AS app_label, column3 AS inverse
              FROM (VALUES ${LABEL_VALUES})) lbl
        ON lbl.word = lower(trim(r.relationship))
     WHERE (r.related_person_id IS NULL OR trim(r.related_person_id) = '')
       AND r.birthday_month IS NULL AND r.birthday_day IS NULL AND r.birthday_year IS NULL
       AND EXISTS (SELECT 1 FROM people o WHERE o.id = r.person_id AND o.hidden = 0)
       -- A FULL name only. normalized_name is already trimmed + whitespace-collapsed, so a space in
       -- it means two or more tokens; a bare first name is not an identification (rule 1 above).
       AND instr(r.normalized_name, ' ') > 0
  )`;

// How many VISIBLE people carry this row's name, excluding the card's own person (the self-link
// `linkRelationship` refuses). 1 → repairable. 0 → a genuine free-text relative (the user's "Ellie",
// who has no contact record) and correctly left as text. ≥2 → ambiguous, reported and skipped.
const MATCH_COUNT = `
  (SELECT COUNT(*) FROM people p
    WHERE p.hidden = 0
      AND p.id <> candidate.owner_id
      AND lower(trim(p.name)) = candidate.normalized_name)`;

const MATCHED_ID = `
  (SELECT p.id FROM people p
    WHERE p.hidden = 0
      AND p.id <> candidate.owner_id
      AND lower(trim(p.name)) = candidate.normalized_name)`;

const MATCHED_NAME = `
  (SELECT p.name FROM people p
    WHERE p.hidden = 0
      AND p.id <> candidate.owner_id
      AND lower(trim(p.name)) = candidate.normalized_name)`;

// The candidates that resolve to exactly one person, with both ends of the pair spelled out. The ids
// are dunbar-app's `linkedRelationshipId` verbatim — keyed on the (owner, related person, label)
// triple rather than the display name, so the pair stays stable across devices and a later re-sync
// dedupes against it instead of duplicating it.
const PLAN_CTE = `${CANDIDATE_CTE},
  planned AS (
    SELECT candidate.*,
           ${MATCHED_ID}   AS related_id,
           ${MATCHED_NAME} AS related_name,
           (SELECT name FROM people WHERE id = candidate.owner_id) AS owner_name
      FROM candidate
     WHERE ${MATCH_COUNT} = 1
  )`;

/**
 * The repair, as three idempotent statements. ORDER MATTERS: both halves of the pair are written
 * before the free-text row is dropped, and the drop is conditional on the forward row existing — so an
 * interrupted run can only ever leave MORE data, never less.
 *
 * `source` and `created_at` are carried across from the row being replaced rather than restamped:
 * this is the same fact the user already accepted, re-filed, and its provenance and place in the
 * card's ordering should survive that.
 */
// A free-text row on the RELATED person's card stating the same reciprocal fact the link just wrote
// properly — Rick's card already saying "Ryan Holmes · nephew" while the pair puts "Ryan Holmes ·
// Niece/Nephew" beside it. Two rows for one relationship on one card is the visible cost of this
// repair if it is not collapsed, and the surviving row strictly dominates: same relative, same
// kinship in the app's own vocabulary, plus the link. Matched by (card, relative's name, same app
// label), never by row id, so it holds however the duplicate was originally phrased.
const RECIPROCAL_DUPLICATE_IDS = `
  SELECT dup.id
    FROM relationships dup
    JOIN (SELECT column1 AS word, column2 AS app_label
            FROM (VALUES ${LABEL_VALUES})) dl
      ON dl.word = lower(trim(dup.relationship))
    JOIN planned ON planned.related_id = dup.person_id
   WHERE (dup.related_person_id IS NULL OR trim(dup.related_person_id) = '')
     AND dup.normalized_name = lower(trim(planned.owner_name))
     AND dl.app_label = planned.inverse`;

const LINK_FREE_TEXT_RELATIONSHIPS_SQL = [
  // 1. the forward row, on the card that already held the free-text relative.
  `WITH ${PLAN_CTE}
   INSERT OR IGNORE INTO relationships
     (id, person_id, name, normalized_name, relationship, related_person_id,
      birthday_month, birthday_day, birthday_year, source, created_at)
   SELECT 'rel_' || owner_id || '_link_' || related_id || '_' || lower(app_label),
          owner_id, related_name, lower(trim(related_name)), app_label, related_id,
          NULL, NULL, NULL, source, created_at
     FROM planned`,
  // 2. the reciprocal row, on the related person's card, under the INVERSE app label.
  `WITH ${PLAN_CTE}
   INSERT OR IGNORE INTO relationships
     (id, person_id, name, normalized_name, relationship, related_person_id,
      birthday_month, birthday_day, birthday_year, source, created_at)
   SELECT 'rel_' || related_id || '_link_' || owner_id || '_' || lower(inverse),
          related_id, owner_name, lower(trim(owner_name)), inverse, owner_id,
          NULL, NULL, NULL, source, created_at
     FROM planned`,
  // 3. collapse a free-text duplicate of that reciprocal on the related person's card. BEFORE step 4,
  //    because `planned` is recomputed per statement and step 4 removes the rows it is built from.
  `WITH ${PLAN_CTE}
   DELETE FROM relationships
    WHERE id IN (${RECIPROCAL_DUPLICATE_IDS}
     AND EXISTS (SELECT 1 FROM relationships rv
                  WHERE rv.id = 'rel_' || planned.related_id || '_link_' || planned.owner_id
                                || '_' || lower(planned.inverse)))`,
  // 4. drop the free-text row this all started from — ONLY now that its linked replacement is on file.
  `WITH ${PLAN_CTE}
   DELETE FROM relationships
    WHERE id IN (
      SELECT rel_id FROM planned
       WHERE EXISTS (SELECT 1 FROM relationships f
                      WHERE f.id = 'rel_' || planned.owner_id || '_link_' || planned.related_id
                                   || '_' || lower(planned.app_label)))`,
];

/**
 * A single read-only query reporting exactly what the repair would do, as `name|count` lines:
 *
 *   relationships_total    every relationship row
 *   already_linked         rows that already carry a related_person_id — never touched
 *   free_text_rows         unlinked rows, the universe this repair looks at
 *   linkable               unlinked rows whose relationship HAS an app label + no birthday + visible
 *                          owner (the candidate set the three counts below partition)
 *   rows_to_link           candidates matching EXACTLY ONE visible person — what --apply would rewrite
 *   ambiguous              candidates matching TWO OR MORE — reported and skipped, never guessed
 *   no_match               candidates matching NOBODY — a genuine free-text relative, left alone
 *   not_linkable           unlinked rows the repair can't consider at all: a BARE FIRST NAME (by far
 *                          the largest group, and deliberately out of reach — see rule 1), no app
 *                          label for the relationship (an in-law), a birthday stored on the row, or a
 *                          hidden/missing owner card
 *   reciprocal_dupes       free-text rows on the OTHER card that the new reciprocal row supersedes,
 *                          collapsed so one relationship doesn't render twice
 */
const LINK_REPORT_SQL = `
  WITH ${PLAN_CTE}
  SELECT 'relationships_total', COUNT(*) FROM relationships
  UNION ALL SELECT 'already_linked', COUNT(*) FROM relationships
             WHERE related_person_id IS NOT NULL AND trim(related_person_id) <> ''
  UNION ALL SELECT 'free_text_rows', COUNT(*) FROM relationships
             WHERE related_person_id IS NULL OR trim(related_person_id) = ''
  UNION ALL SELECT 'linkable',     COUNT(*) FROM candidate
  UNION ALL SELECT 'rows_to_link', COUNT(*) FROM planned
  UNION ALL SELECT 'ambiguous',    COUNT(*) FROM candidate WHERE ${MATCH_COUNT} > 1
  UNION ALL SELECT 'no_match',     COUNT(*) FROM candidate WHERE ${MATCH_COUNT} = 0
  UNION ALL SELECT 'not_linkable', (
      SELECT COUNT(*) FROM relationships
       WHERE (related_person_id IS NULL OR trim(related_person_id) = '')
    ) - (SELECT COUNT(*) FROM candidate)
  UNION ALL SELECT 'first_name_only', (
      SELECT COUNT(*) FROM relationships
       WHERE (related_person_id IS NULL OR trim(related_person_id) = '')
         AND instr(normalized_name, ' ') = 0)
  UNION ALL SELECT 'reciprocal_dupes', (SELECT COUNT(*) FROM (${RECIPROCAL_DUPLICATE_IDS}))`;

/** Every row --apply would rewrite, one `owner|name|from → to|relatedId` line each (read-only). */
const LINK_DETAIL_SQL = `
  WITH ${PLAN_CTE}
  SELECT owner_name || '|' || related_name || '|' || relationship || ' → ' || app_label
         || ' (their card: ' || inverse || ')|' || related_id
    FROM planned
   ORDER BY owner_name, related_name`;

/** Every AMBIGUOUS row, one `owner|name|relationship|candidates` line each (read-only, for the report). */
const AMBIGUOUS_DETAIL_SQL = `
  WITH ${CANDIDATE_CTE}
  SELECT (SELECT name FROM people WHERE id = candidate.owner_id) || '|' || normalized_name
         || '|' || relationship || '|' || ${MATCH_COUNT} || ' people share this name'
    FROM candidate
   WHERE ${MATCH_COUNT} > 1
   ORDER BY normalized_name`;

module.exports = {
  buildLabelValuesSql,
  CANDIDATE_CTE,
  PLAN_CTE,
  LINK_FREE_TEXT_RELATIONSHIPS_SQL,
  LINK_REPORT_SQL,
  LINK_DETAIL_SQL,
  AMBIGUOUS_DETAIL_SQL,
};
