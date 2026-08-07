'use strict';

// REPAIR for relationship rows anchored to the synthetic self/"You" person id.
//
// WHAT WENT WRONG: dunbar-app renders the owner's "You" card from a SYNTHETIC person built out of
// the profile settings — it carries the reserved id `'you'` (SELF_COLUMN_KEY / SELF_PROFILE_PERSON_ID)
// and there is NO `people` row behind it. The Assistant's owner review card reused that id as its
// write target, and the `addRelationships` bridge write had no existence check on its target (unlike
// the birthday write on the same apply flow, which did). So accepting "Ellie is your daughter" or a
// sign-off suggestion ("Rick Holmes is your uncle") inserted a relationship anchored to `'you'`, the
// user got a success toast, and the row rendered nowhere — relationships are only ever read back
// through their owner's card (`getRelationships(personId)`), and no card has that id.
//
// WHAT THIS FIXES: re-points those rows onto the user's REAL self `people` row and RE-KEYS their
// deterministic id so the dedupe invariant holds afterwards.
//
// THE OWNER IS RESOLVED BY DESIGNATION, NEVER BY NAME. `settings.user_self_person_id` is the id the
// user explicitly picked in Settings ▸ Profile (dunbar-app hooks/use-self-person.ts). Name matching
// is deliberately not used: a real database carries mail-derived junk rows sharing the owner's name
// ("Ryan Holmes via TestFlight", "Atlassian via Ryan H…") that would win a name match. With no
// designation — or a designation whose row is gone/hidden — this repair does NOTHING; it never
// guesses, and never deletes an unrepairable row.
//
// SCOPE — ONLY the sentinel. A relationship anchored to some OTHER missing id (say a person deleted
// after the row was written) is NOT touched: `'you'` is the only id that provably means "the owner",
// and re-homing a deleted contact's family onto the user's own card would invent data. Those rows
// are reported by scripts/repair-orphan-relationships.js and left alone.
//
// IDEMPOTENT: after a successful pass nothing matches `person_id = 'you'` any more, so a re-run is a
// no-op. Safe to run on every open/hydrate (that is how appdb.createSchema uses it).

/** The reserved synthetic id of the "You" card (dunbar-app SELF_COLUMN_KEY / SELF_PROFILE_PERSON_ID). */
const SELF_SENTINEL_PERSON_ID = 'you';

/** The synced settings key holding the id of the `people` row the user designated as themselves. */
const SELF_PERSON_ID_SETTING = 'user_self_person_id';

// The designated self id, as a scalar subquery — '' (matching no person) when the key is absent.
const SELF_ID = `(SELECT value FROM settings WHERE key = '${SELF_PERSON_ID_SETTING}')`;

// True only when the designation names a VISIBLE people row that still exists. Every statement below
// is gated on this, so a fresh install / cleared designation / deleted row is a clean no-op.
const SELF_ROW_EXISTS = `EXISTS (SELECT 1 FROM people WHERE people.id = ${SELF_ID} AND people.hidden = 0)`;

// The rows this repair may touch: anchored to the sentinel, and the sentinel really is not a person
// (a hypothetical install that somehow owns a `people` row with id 'you' is left completely alone).
const REPAIRABLE = `relationships.person_id = '${SELF_SENTINEL_PERSON_ID}'
       AND NOT EXISTS (SELECT 1 FROM people WHERE people.id = '${SELF_SENTINEL_PERSON_ID}')`;

// The self row already records this exact fact (same normalized name + relationship). The orphan is a
// duplicate of a visible row, so collapsing it loses nothing — and it is what lets the re-key below
// stay collision-free.
const DUPLICATE_OF_SELF_ROW = `EXISTS (
             SELECT 1 FROM relationships keeper
              WHERE keeper.person_id = ${SELF_ID}
                AND keeper.normalized_name = relationships.normalized_name
                AND lower(trim(keeper.relationship)) = lower(trim(relationships.relationship)))`;

/**
 * The repair, as two idempotent statements. Order matters: collapse the duplicates first so the
 * re-key can't collide.
 *
 * The re-key is not optional. `relationships.id` is DETERMINISTIC
 * (`rel_<personId>_<normalizedName>_<relationship>` — see dunbar-app repository.relationshipId), and
 * that is what makes the fill-empty dedupe and the device-sync union converge. Moving `person_id`
 * while leaving `rel_you_ellie_daughter` in place would leave a row whose id no longer derives from
 * its owner, so the next "Ellie / daughter" write would compute a different id, find nothing, and
 * insert a DUPLICATE. `UPDATE OR IGNORE` is a belt-and-braces guard behind the duplicate collapse.
 */
const REPAIR_ORPHAN_SELF_RELATIONSHIPS_SQL = [
  `DELETE FROM relationships
    WHERE ${REPAIRABLE}
      AND ${SELF_ROW_EXISTS}
      AND ${DUPLICATE_OF_SELF_ROW}`,
  `UPDATE OR IGNORE relationships
      SET person_id = ${SELF_ID},
          id = 'rel_' || ${SELF_ID} || '_' || normalized_name || '_' || lower(trim(relationship))
    WHERE ${REPAIRABLE}
      AND ${SELF_ROW_EXISTS}`,
];

/**
 * A single read-only query reporting exactly what the repair would do, as `name|count` lines:
 *
 *   relationships_total     every relationship row
 *   self_person_id_set      1 when `user_self_person_id` names a visible people row, else 0
 *   sentinel_rows           rows anchored to the synthetic 'you' id (the repair's whole scope)
 *   rows_to_repoint         sentinel rows that would move onto the self row (and be re-keyed)
 *   rows_to_collapse        sentinel rows the self row already records — deleted as duplicates
 *   other_orphan_rows       rows anchored to some OTHER missing person — REPORTED, never touched
 *   sentinel_related_rows   rows whose `related_person_id` is the sentinel — reported, never touched
 */
const ORPHAN_REPORT_SQL = `
  SELECT 'relationships_total',   COUNT(*) FROM relationships
  UNION ALL SELECT 'self_person_id_set', CASE WHEN ${SELF_ROW_EXISTS} THEN 1 ELSE 0 END
  UNION ALL SELECT 'sentinel_rows',      COUNT(*) FROM relationships WHERE ${REPAIRABLE}
  UNION ALL SELECT 'rows_to_repoint',    COUNT(*) FROM relationships
                                          WHERE ${REPAIRABLE} AND ${SELF_ROW_EXISTS}
                                            AND NOT ${DUPLICATE_OF_SELF_ROW}
  UNION ALL SELECT 'rows_to_collapse',   COUNT(*) FROM relationships
                                          WHERE ${REPAIRABLE} AND ${SELF_ROW_EXISTS}
                                            AND ${DUPLICATE_OF_SELF_ROW}
  UNION ALL SELECT 'other_orphan_rows',  COUNT(*) FROM relationships
                                          WHERE person_id <> '${SELF_SENTINEL_PERSON_ID}'
                                            AND NOT EXISTS (SELECT 1 FROM people WHERE people.id = relationships.person_id)
  UNION ALL SELECT 'sentinel_related_rows', COUNT(*) FROM relationships
                                          WHERE related_person_id = '${SELF_SENTINEL_PERSON_ID}'`;

/** The rows the repair would move, one `id|name|relationship` line each (read-only, for the report). */
const REPAIR_DETAIL_SQL = `
  SELECT id || '|' || name || '|' || relationship
    FROM relationships
   WHERE ${REPAIRABLE}
   ORDER BY created_at`;

module.exports = {
  SELF_SENTINEL_PERSON_ID,
  SELF_PERSON_ID_SETTING,
  REPAIR_ORPHAN_SELF_RELATIONSHIPS_SQL,
  ORPHAN_REPORT_SQL,
  REPAIR_DETAIL_SQL,
};
