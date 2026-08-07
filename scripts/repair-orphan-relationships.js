#!/usr/bin/env node
'use strict';

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// REPAIR / INSPECT relationships anchored to the synthetic self ("You") person id.
//
// WHAT WENT WRONG: the "You" card is built from the profile settings, not from a `people` row — it
// carries the reserved id `'you'`. The Assistant's owner card used that id as a write target and the
// `addRelationships` bridge write had no existence check on it (the birthday write on the same apply
// flow did), so accepting "Ellie is your daughter" inserted a relationship anchored to a person that
// does not exist. Success toast, row invisible forever. See lib/selfRelationshipRepair.js.
//
// THE CODE FIX ships as a STARTUP MIGRATION (lib/appdb.js createSchema + dunbar-app
// migrations.REHOME_SELF_RELATIONSHIPS_SQL), so an ordinary user is healed on next launch and never
// has to run anything. This script exists to INSPECT a database before/after that lands, and to
// perform the same repair on demand — it executes the exact same SQL, so the two cannot diverge.
//
// WHAT IT DOES: re-points sentinel-anchored rows onto the `people` row the user designated as
// themselves (`settings.user_self_person_id`), RE-KEYING each row's deterministic id so the
// fill-empty dedupe and the device-sync union keep converging. A sentinel row whose fact the self row
// already records is collapsed as a duplicate.
//
// SAFETY:
//   • DRY RUN BY DEFAULT — prints the plan and writes nothing unless `--apply` is passed.
//   • BACKUP OR REFUSE — `--apply` copies the DB to `<db>.bak-<timestamp>` first and aborts if that
//     copy fails or can't be verified.
//   • Only rows anchored to the sentinel `'you'` are touched. A row anchored to some OTHER missing
//     person (a contact deleted after the fact) is REPORTED and left alone: `'you'` is the only id
//     that provably means "the owner", and re-homing a deleted contact's family onto the user's own
//     card would invent data.
//   • The owner is resolved BY DESIGNATION, never by name — a real database holds mail-derived junk
//     people sharing the owner's name, which is exactly what a name match would pick.
//   • REFUSES TO GUESS: no designated self row (or one that's missing/hidden) → reports and exits
//     without writing.
//   • IDEMPOTENT — after a successful apply nothing is anchored to the sentinel, so a re-run is a
//     no-op.
//   • No native modules — drives the system `sqlite3` CLI.
//
// PRE-FLIGHT for `--apply` (the caller does this, NOT the script): FULLY QUIT the Dunbar desktop app.
// The live app persists its in-memory sql.js DB back over this file, so an edit made while it runs
// will be clobbered on the next persist.
//
// USAGE:
//   node scripts/repair-orphan-relationships.js                 # DRY RUN against the default DB
//   node scripts/repair-orphan-relationships.js --db /path/to/dunbar.db
//   node scripts/repair-orphan-relationships.js --apply         # back up, then repair
// ─────────────────────────────────────────────────────────────────────────────────────────────────

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const {
  SELF_PERSON_ID_SETTING,
  SELF_SENTINEL_PERSON_ID,
  REPAIR_ORPHAN_SELF_RELATIONSHIPS_SQL,
  ORPHAN_REPORT_SQL,
  REPAIR_DETAIL_SQL,
} = require('../lib/selfRelationshipRepair');

const DEFAULT_DB = path.join(os.homedir(), 'Library', 'Application Support', 'Dunbar', 'dunbar.db');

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

/** Parse `name|count` lines into a plain object of numbers. */
function parseCounts(out) {
  const counts = {};
  for (const line of out.trim().split('\n')) {
    if (!line) continue;
    const [k, v] = line.split('|');
    counts[k] = Number(v);
  }
  return counts;
}

/** Read-only plan: the counts, the designated self row, and the rows that would move. */
function inspect(dbPath) {
  const counts = parseCounts(sqlite(dbPath, ORPHAN_REPORT_SQL, { ro: true }));
  const self = sqlite(
    dbPath,
    `SELECT coalesce((SELECT value FROM settings WHERE key = '${SELF_PERSON_ID_SETTING}'), '')
         || '|' || coalesce((SELECT name FROM people
                              WHERE id = (SELECT value FROM settings WHERE key = '${SELF_PERSON_ID_SETTING}')
                                AND hidden = 0), '')`,
    { ro: true },
  ).trim();
  const [selfId, selfName] = self.split('|');
  const detail = sqlite(dbPath, REPAIR_DETAIL_SQL, { ro: true }).trim();
  return { counts, selfId: selfId || '', selfName: selfName || '', detail };
}

/** Copy the DB aside before any write. Returns the backup path, or throws if it can't be verified. */
function backup(dbPath) {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+$/, '').replace('T', '-');
  const dest = `${dbPath}.bak-${stamp}`;
  fs.copyFileSync(dbPath, dest);
  const src = fs.statSync(dbPath);
  const copy = fs.statSync(dest);
  if (copy.size !== src.size || copy.size === 0) {
    throw new Error(`backup verification failed (${dest}: ${copy.size} bytes vs ${src.size})`);
  }
  return dest;
}

function main() {
  const args = parseArgs(process.argv);
  if (args.help) {
    console.log('Usage: node scripts/repair-orphan-relationships.js [--db <path>] [--apply]');
    return;
  }
  if (!fs.existsSync(args.db)) {
    console.error(`No database at ${args.db}`);
    process.exitCode = 1;
    return;
  }

  console.log(`DB: ${args.db}`);
  console.log(`Mode: ${args.apply ? 'APPLY (will modify the DB)' : 'DRY RUN (no changes)'}\n`);

  const plan = inspect(args.db);
  console.log('Plan:');
  for (const [k, v] of Object.entries(plan.counts)) console.log(`  ${k.padEnd(22)} ${v}`);
  console.log(
    `\nDesignated self person (${SELF_PERSON_ID_SETTING}): ` +
      (plan.counts.self_person_id_set
        ? `${plan.selfId}  (“${plan.selfName}”)`
        : `${plan.selfId || '<unset>'}  — NOT a visible people row`),
  );
  if (plan.detail) {
    console.log(`\nRows anchored to '${SELF_SENTINEL_PERSON_ID}' (id | name | relationship):`);
    for (const line of plan.detail.split('\n')) console.log(`  ${line}`);
  }
  if (plan.counts.other_orphan_rows) {
    console.log(
      `\nNOTE: ${plan.counts.other_orphan_rows} relationship row(s) are anchored to some OTHER ` +
        'missing person. Those are NOT touched — only the self sentinel is unambiguously the owner.',
    );
  }

  if (!plan.counts.sentinel_rows) {
    console.log('\nNothing anchored to the self sentinel. (Idempotent no-op.)');
    return;
  }
  if (!plan.counts.self_person_id_set) {
    console.log(
      '\nREFUSING TO RUN: the owner has no designated self person row, so there is nowhere ' +
        'unambiguous to re-point these rows. Open the app ▸ Profile and pick the contact that is ' +
        'you, then re-run.',
    );
    process.exitCode = 1;
    return;
  }

  if (!args.apply) {
    console.log(
      `\nDry run only. Re-run with --apply to re-point ${plan.counts.rows_to_repoint} row(s) onto ` +
        `${plan.selfId}` +
        (plan.counts.rows_to_collapse ? ` and collapse ${plan.counts.rows_to_collapse} duplicate(s)` : '') +
        '.',
    );
    console.log('First: fully QUIT the Dunbar app. (--apply takes its own backup.)');
    return;
  }

  const dest = backup(args.db);
  console.log(`\nBacked up to: ${dest}`);
  console.log('Applying…');
  sqlite(args.db, `BEGIN IMMEDIATE;\n${REPAIR_ORPHAN_SELF_RELATIONSHIPS_SQL.join(';\n')};\nCOMMIT;`);

  const after = inspect(args.db);
  console.log(`Done. Rows still anchored to the sentinel (should be 0): ${after.counts.sentinel_rows}`);
  console.log(`relationships_total now: ${after.counts.relationships_total}`);
}

main();
