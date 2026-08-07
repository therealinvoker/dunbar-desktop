#!/usr/bin/env node
'use strict';

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// REPAIR / INSPECT family rows that name somebody Dunbar already knows, but only as TEXT.
//
// WHAT WENT WRONG: accepting an Assistant family finding always wrote the relative's name as a
// STRING, even when the subject was demonstrably one of the user's own people. The reported case is a
// sign-off — an inbound iMessage from contact "Rick Holmes" ending "Uncle Rick.", correctly turned
// into "Rick Holmes is your uncle" on the You card and then written as free text, while the visible
// `Rick Holmes` person whose thread produced the finding sat unlinked. The row opens nothing, and
// Rick's own card never learns he has a nephew.
//
// THE CODE FIX (lib/assistantJob) stops NEW findings from doing this: a sign-off now carries the
// contact's person id through to the write, and any family row whose name matches exactly one visible
// person opens pre-linked in the review card's friend picker. This script repairs the rows that were
// already written, and is the ONLY thing that touches them.
//
// WHAT IT DOES: rewrites a free-text row as the LINKED PAIR it should have been — the forward row
// carrying `related_person_id`, the reciprocal row on the related person's card carrying the inverse
// label — filed under the app's own ten-label vocabulary so the reciprocal is meaningful
// (`uncle` → `Aunt/Uncle`, inverse `Niece/Nephew`; writing "uncle" verbatim would put "· Other" on
// their card). Then it drops the free-text row it replaced. See lib/freeTextRelationshipLink.js.
//
// SAFETY:
//   • DRY RUN BY DEFAULT — prints the plan and writes nothing unless `--apply` is passed.
//   • BACKUP OR REFUSE — `--apply` copies the DB to `<db>.bak-<timestamp>` first and aborts if that
//     copy fails or can't be verified.
//   • REFUSES TO GUESS: the match is EXACT full-name equality against VISIBLE people, and a name
//     carried by two or more of them links nothing. This database holds thousands of near-duplicate
//     contacts; a wrong link writes a false relationship onto an innocent third party's card.
//     Ambiguous rows are listed by name so they can be settled by hand in the app.
//   • Rows that already carry a `related_person_id` are out of scope entirely.
//   • Self-matches are excluded — nobody is their own relative, the same refusal
//     repository.linkRelationship makes.
//   • IDEMPOTENT — the ids are dunbar-app's deterministic `linkedRelationshipId`, the inserts are
//     INSERT OR IGNORE, and the free-text row is only dropped once its replacement exists. A re-run
//     after a successful apply writes nothing.
//   • No native modules — drives the system `sqlite3` CLI.
//
// WHY THIS IS NOT A STARTUP MIGRATION (unlike scripts/repair-orphan-relationships.js, which ships as
// one): that repair re-points rows anchored to the synthetic `'you'` id, which render NOWHERE — it can
// only make invisible data visible, and `'you'` provably means the owner, so there is nothing to get
// wrong and nothing for the user to notice going wrong. THIS repair is a different animal on all three
// counts. It infers identity from a NAME, in a database whose whole hazard is duplicate names. It
// CHANGES rows the user can currently see, including the label displayed on them ("uncle" becomes
// "Aunt/Uncle"). And it WRITES NEW ROWS ONTO OTHER PEOPLE'S CARDS. Doing that silently, in bulk, on
// launch, with no notice and no undo is exactly the surprise worth avoiding — so it stays a deliberate,
// inspect-then-apply act. If it is ever wired up, it should be per-row and reviewable in the app, not
// a migration.
//
// PRE-FLIGHT for `--apply` (the caller does this, NOT the script): FULLY QUIT the Dunbar desktop app.
// The live app persists its in-memory sql.js DB back over this file, so an edit made while it runs
// will be clobbered on the next persist.
//
// USAGE:
//   node scripts/link-free-text-relationships.js                 # DRY RUN against the default DB
//   node scripts/link-free-text-relationships.js --db /path/to/dunbar.db
//   node scripts/link-free-text-relationships.js --apply         # back up, then repair
// ─────────────────────────────────────────────────────────────────────────────────────────────────

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const {
  LINK_FREE_TEXT_RELATIONSHIPS_SQL,
  LINK_REPORT_SQL,
  LINK_DETAIL_SQL,
  AMBIGUOUS_DETAIL_SQL,
} = require('../lib/freeTextRelationshipLink');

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

/** Read-only plan: the counts, the rows that would be linked, and the ones too ambiguous to touch. */
function inspect(dbPath) {
  return {
    counts: parseCounts(sqlite(dbPath, LINK_REPORT_SQL, { ro: true })),
    detail: sqlite(dbPath, LINK_DETAIL_SQL, { ro: true }).trim(),
    ambiguous: sqlite(dbPath, AMBIGUOUS_DETAIL_SQL, { ro: true }).trim(),
  };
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
    console.log('Usage: node scripts/link-free-text-relationships.js [--db <path>] [--apply]');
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
  for (const [k, v] of Object.entries(plan.counts)) console.log(`  ${k.padEnd(20)} ${v}`);

  if (plan.detail) {
    console.log('\nWould link (card | relative | relationship | linked person id):');
    for (const line of plan.detail.split('\n')) console.log(`  ${line}`);
  }
  if (plan.ambiguous) {
    console.log('\nSKIPPED as ambiguous — settle these by hand in the app (card | name | rel | why):');
    for (const line of plan.ambiguous.split('\n')) console.log(`  ${line}`);
  }
  if (plan.counts.first_name_only) {
    console.log(
      `\n${plan.counts.first_name_only} free-text relative(s) are named by FIRST NAME only ` +
        '("Ellie", "kim"). Never linked automatically: one person happening to have that one-word ' +
        'display name is not an identification. Link those in the app’s friend picker.',
    );
  }
  if (plan.counts.no_match) {
    console.log(
      `\n${plan.counts.no_match} full-name relative(s) match nobody on this device — a relative who ` +
        'simply has no contact record. Correctly left as text.',
    );
  }

  if (!plan.counts.rows_to_link) {
    console.log('\nNothing to link. (Idempotent no-op.)');
    return;
  }

  if (!args.apply) {
    console.log(
      `\nDry run only. Re-run with --apply to link ${plan.counts.rows_to_link} row(s), each writing ` +
        'the reciprocal relationship onto the linked person’s card' +
        (plan.counts.reciprocal_dupes
          ? ` and collapsing ${plan.counts.reciprocal_dupes} free-text duplicate(s) there`
          : '') +
        '.',
    );
    console.log('First: fully QUIT the Dunbar app. (--apply takes its own backup.)');
    return;
  }

  const dest = backup(args.db);
  console.log(`\nBacked up to: ${dest}`);
  console.log('Applying…');
  sqlite(args.db, `BEGIN IMMEDIATE;\n${LINK_FREE_TEXT_RELATIONSHIPS_SQL.join(';\n')};\nCOMMIT;`);

  const after = inspect(args.db);
  console.log(`Done. Rows still awaiting a link (should be 0): ${after.counts.rows_to_link}`);
  console.log(`Linked rows now: ${after.counts.already_linked}`);
  console.log(`relationships_total now: ${after.counts.relationships_total}`);
}

main();
