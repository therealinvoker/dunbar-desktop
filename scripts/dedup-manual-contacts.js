#!/usr/bin/env node
'use strict';

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// One-off CLEANUP for the emailless-contact duplicate churn (see lib/selfUpdatePoll.js fix).
//
// WHAT WENT WRONG: the Contacts self-update poll re-created a macOS contact that has NO phone AND NO
// email (e.g. a LinkedIn-synced card storing only a name + company) on every pass whose
// `contact_fingerprints` advance didn't durably stick, because such a card resolves to nothing on the
// phone/email dedupe index and `createOrRestoreManualPerson` never dedupes a name-only create. The
// result is many identical `source='manual'`, `circle='network'`, `channel_label='Added by you'`,
// identity-less person rows ("Vipesh Agarwal" ×14, …). The code fix stops NEW duplicates; this script
// collapses the EXISTING ones.
//
// WHAT IT DOES, per cluster of same-name (case-insensitive, trimmed) VISIBLE people:
//   • Chooses a KEEPER — ranked: a real ring (circle<>'network') first, then any identity
//     (email/phone/linkedin_url), then the most touchpoints, then the OLDEST created_at, then id.
//   • RE-POINTS the keeper's child rows from the losers: touchpoints.person_id, person_tags.person_id,
//     contact_points.person_id, relationships.person_id AND relationships.related_person_id.
//   • DELETES the loser rows — but ONLY rows that match the BUG SIGNATURE (manual / network /
//     'Added by you' / no email / no phone / no linkedin_url). A row with any real identity, a
//     non-network ring, or a different channel_label is NEVER deleted, so genuine data and two
//     distinct same-name people are preserved.
//
// SAFE + IDEMPOTENT + DRY-RUN BY DEFAULT:
//   • Prints the plan counts and does NOTHING unless `--apply` is passed.
//   • Re-running after `--apply` is a no-op (the losers are gone; each name has one keeper left).
//   • No native modules — drives the system `sqlite3` CLI (the same one used to inspect the DB).
//
// PRE-FLIGHT (the caller does this, NOT the script):
//   1. FULLY QUIT the Dunbar desktop app first. The live app persists its in-memory sql.js DB back to
//      this file, so editing it while the app runs will be CLOBBERED on the next persist.
//   2. BACK UP the DB:  cp "<db>" "<db>.bak-$(date +%Y%m%d-%H%M%S)"
//
// USAGE:
//   node scripts/dedup-manual-contacts.js            # DRY RUN against the default desktop DB
//   node scripts/dedup-manual-contacts.js --db /path/to/dunbar.db
//   node scripts/dedup-manual-contacts.js --apply    # actually collapse the duplicates
// ─────────────────────────────────────────────────────────────────────────────────────────────────

const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const DEFAULT_DB = path.join(
  os.homedir(),
  'Library',
  'Application Support',
  'Dunbar',
  'dunbar.db',
);

function parseArgs(argv) {
  const out = { db: DEFAULT_DB, apply: false };
  for (let i = 2; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--apply') out.apply = true;
    else if (a === '--db') out.db = argv[++i];
    else if (a.startsWith('--db=')) out.db = a.slice('--db='.length);
    else if (a === '-h' || a === '--help') out.help = true;
  }
  return out;
}

/** Run one SQL string through the sqlite3 CLI. `mode` 'ro' opens read-only (dry-run queries). */
function sqlite(dbPath, sql, { ro = false } = {}) {
  const uri = ro ? `file:${dbPath}?mode=ro` : dbPath;
  const args = ['-batch', '-noheader'];
  if (ro) args.push('-readonly'); // belt-and-suspenders alongside the ?mode=ro URI
  args.push(uri, sql);
  const res = spawnSync('sqlite3', args, { encoding: 'utf8' });
  if (res.error) {
    throw new Error(`could not run sqlite3 (${res.error.message}). Is the sqlite3 CLI installed?`);
  }
  if (res.status !== 0) {
    throw new Error(`sqlite3 exited ${res.status}: ${res.stderr || res.stdout}`);
  }
  return res.stdout;
}

// The BUG-SIGNATURE predicate — the ONLY rows this cleanup is ever allowed to delete.
const BUG_SIGNATURE = `
      hidden = 0
  AND source = 'manual'
  AND circle = 'network'
  AND coalesce(channel_label, '') = 'Added by you'
  AND coalesce(email, '') = ''
  AND coalesce(phone, '') = ''
  AND coalesce(linkedin_url, '') = ''`;

// The plan CTEs, shared by the dry-run report and the apply transaction. Builds temp tables:
//   _bug    — loser-eligible rows (bug signature) + their name key,
//   _keeper — the chosen keeper id per name cluster,
//   _loser  — (loser_id → keeper_id) for every bug row that isn't its cluster's keeper.
const PLAN_SETUP = `
DROP TABLE IF EXISTS _bug;
DROP TABLE IF EXISTS _ranked;
DROP TABLE IF EXISTS _keeper;
DROP TABLE IF EXISTS _loser;

CREATE TEMP TABLE _bug AS
  SELECT id, lower(trim(name)) AS nkey
  FROM people
  WHERE ${BUG_SIGNATURE};

-- Rank EVERY visible person that shares a name key with a bug row, so a real (identity-bearing /
-- non-network / touchpoint-rich) same-name person is preferred as the keeper when one exists.
CREATE TEMP TABLE _ranked AS
  SELECT
    p.id AS pid,
    lower(trim(p.name)) AS nkey,
    CASE WHEN p.circle <> 'network' THEN 1 ELSE 0 END AS real_ring,
    CASE WHEN coalesce(p.email,'')<>'' OR coalesce(p.phone,'')<>'' OR coalesce(p.linkedin_url,'')<>''
         THEN 1 ELSE 0 END AS has_identity,
    (SELECT COUNT(*) FROM touchpoints t WHERE t.person_id = p.id) AS tp,
    p.created_at AS created_at
  FROM people p
  WHERE p.hidden = 0
    AND lower(trim(p.name)) IN (SELECT nkey FROM _bug);

CREATE TEMP TABLE _keeper AS
  SELECT nkey, pid AS keeper_id FROM (
    SELECT *, ROW_NUMBER() OVER (
      PARTITION BY nkey
      ORDER BY real_ring DESC, has_identity DESC, tp DESC, created_at ASC, pid ASC
    ) AS rn
    FROM _ranked
  ) WHERE rn = 1;

-- Losers: bug rows that aren't their cluster's keeper. (A non-bug row is never a loser — it can be a
-- keeper, but it is never deleted, so two genuinely-distinct same-name people are both preserved.)
CREATE TEMP TABLE _loser AS
  SELECT b.id AS loser_id, k.keeper_id
  FROM _bug b
  JOIN _keeper k ON k.nkey = b.nkey
  WHERE b.id <> k.keeper_id;
`;

function dryRun(dbPath) {
  // Everything read-only: build the plan in TEMP tables and just COUNT it.
  const report = sqlite(
    dbPath,
    `${PLAN_SETUP}
     SELECT 'people_total',        COUNT(*) FROM people
     UNION ALL SELECT 'people_visible',      COUNT(*) FROM people WHERE hidden = 0
     UNION ALL SELECT 'bug_rows',            COUNT(*) FROM _bug
     UNION ALL SELECT 'clusters_affected',   COUNT(*) FROM (SELECT keeper_id FROM _loser GROUP BY keeper_id)
     UNION ALL SELECT 'rows_to_delete',      COUNT(*) FROM _loser
     UNION ALL SELECT 'tp_to_repoint',       COUNT(*) FROM touchpoints   WHERE person_id IN (SELECT loser_id FROM _loser)
     UNION ALL SELECT 'tags_to_repoint',     COUNT(*) FROM person_tags   WHERE person_id IN (SELECT loser_id FROM _loser)
     UNION ALL SELECT 'cpoints_to_repoint',  COUNT(*) FROM contact_points WHERE person_id IN (SELECT loser_id FROM _loser)
     UNION ALL SELECT 'rel_person_repoint',  COUNT(*) FROM relationships  WHERE person_id IN (SELECT loser_id FROM _loser)
     UNION ALL SELECT 'rel_related_repoint', COUNT(*) FROM relationships  WHERE related_person_id IN (SELECT loser_id FROM _loser);`,
    { ro: true },
  );
  const counts = {};
  for (const line of report.trim().split('\n')) {
    if (!line) continue;
    const [k, v] = line.split('|');
    counts[k] = Number(v);
  }

  const top = sqlite(
    dbPath,
    `${PLAN_SETUP}
     SELECT (SELECT name FROM people WHERE id = k.keeper_id) AS name, COUNT(*) AS dupes_removed
     FROM _loser l JOIN _keeper k ON k.keeper_id = l.keeper_id
     GROUP BY l.keeper_id
     ORDER BY dupes_removed DESC
     LIMIT 15;`,
    { ro: true },
  );

  return { counts, top: top.trim() };
}

const APPLY_TX = `
${PLAN_SETUP}
BEGIN IMMEDIATE;
  UPDATE touchpoints
     SET person_id = (SELECT keeper_id FROM _loser WHERE loser_id = touchpoints.person_id)
   WHERE person_id IN (SELECT loser_id FROM _loser);
  UPDATE person_tags
     SET person_id = (SELECT keeper_id FROM _loser WHERE loser_id = person_tags.person_id)
   WHERE person_id IN (SELECT loser_id FROM _loser);
  UPDATE contact_points
     SET person_id = (SELECT keeper_id FROM _loser WHERE loser_id = contact_points.person_id)
   WHERE person_id IN (SELECT loser_id FROM _loser);
  UPDATE relationships
     SET person_id = (SELECT keeper_id FROM _loser WHERE loser_id = relationships.person_id)
   WHERE person_id IN (SELECT loser_id FROM _loser);
  UPDATE relationships
     SET related_person_id = (SELECT keeper_id FROM _loser WHERE loser_id = relationships.related_person_id)
   WHERE related_person_id IN (SELECT loser_id FROM _loser);
  DELETE FROM people WHERE id IN (SELECT loser_id FROM _loser);
COMMIT;
`;

function main() {
  const args = parseArgs(process.argv);
  if (args.help) {
    console.log('Usage: node scripts/dedup-manual-contacts.js [--db <path>] [--apply]');
    return;
  }

  console.log(`DB: ${args.db}`);
  console.log(`Mode: ${args.apply ? 'APPLY (will modify the DB)' : 'DRY RUN (no changes)'}\n`);

  const { counts, top } = dryRun(args.db);
  console.log('Plan:');
  for (const [k, v] of Object.entries(counts)) {
    console.log(`  ${k.padEnd(20)} ${v}`);
  }
  if (top) {
    console.log('\nTop clusters (keeper name → duplicates removed):');
    for (const line of top.split('\n')) {
      const [name, n] = line.split('|');
      console.log(`  ${String(n).padStart(4)}  ${name}`);
    }
  }

  if (!args.apply) {
    console.log('\nDry run only. Re-run with --apply to collapse these duplicates.');
    console.log('First: fully QUIT the Dunbar app and BACK UP the DB.');
    return;
  }

  if (!counts.rows_to_delete) {
    console.log('\nNothing to do — no duplicate loser rows found. (Idempotent no-op.)');
    return;
  }

  console.log(`\nApplying: re-pointing children and deleting ${counts.rows_to_delete} duplicate rows…`);
  sqlite(args.db, APPLY_TX);
  const after = dryRun(args.db);
  console.log(`Done. Remaining loser rows (should be 0): ${after.counts.rows_to_delete}`);
  console.log(`people_total now: ${after.counts.people_total}`);
}

main();
