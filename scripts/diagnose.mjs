// Read back a recorded Dunbar diagnostics session.
//
//   DUNBAR_PROFILE=1 npm start        # record (see lib/diagnostics/index.js)
//   node scripts/diagnose.mjs         # summarize the NEWEST session
//   node scripts/diagnose.mjs --list  # list every session on disk
//   node scripts/diagnose.mjs --session session-2026-08-07T05-40-12-123Z-004321
//   node scripts/diagnose.mjs --dir /some/other/diagnostics
//   node scripts/diagnose.mjs --json  # machine-readable summary instead of the report
//
// Output is ordered for someone skimming during an incident: verdict, then which process was hot,
// then what was firing too often, then the .cpuprofile paths to open in Chrome DevTools.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { summarizeSession, formatSummary } from '../lib/diagnostics/summarize.js';

/** Where the Electron app writes sessions: ~/Library/Application Support/Dunbar/diagnostics. */
const DEFAULT_DIR = path.join(os.homedir(), 'Library', 'Application Support', 'Dunbar', 'diagnostics');

function parseArgs(argv) {
  const args = { list: false, json: false, dir: DEFAULT_DIR, session: null };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--list') args.list = true;
    else if (a === '--json') args.json = true;
    else if (a === '--dir') args.dir = argv[++i] || args.dir;
    else if (a === '--session') args.session = argv[++i] || null;
    else if (a === '--help' || a === '-h') args.help = true;
  }
  return args;
}

function listSessions(baseDir) {
  if (!fs.existsSync(baseDir)) return [];
  return fs
    .readdirSync(baseDir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && e.name.startsWith('session-'))
    .map((e) => e.name)
    .sort();
}

/** Read every metrics part in chronological order; skip (and count) any unparsable trailing line. */
function readRecords(sessionDir) {
  const parts = fs
    .readdirSync(sessionDir)
    .filter((n) => /^metrics-\d+\.jsonl$/.test(n))
    .sort();
  const records = [];
  let skipped = 0;
  for (const part of parts) {
    const text = fs.readFileSync(path.join(sessionDir, part), 'utf8');
    for (const line of text.split('\n')) {
      if (line.trim() === '') continue;
      try {
        records.push(JSON.parse(line));
      } catch {
        skipped += 1; // a torn last line after a hard kill — expected, not a problem
      }
    }
  }
  return { records, parts, skipped };
}

function main() {
  const args = parseArgs(process.argv.slice(2));

  if (args.help) {
    console.log(
      [
        'Usage: node scripts/diagnose.mjs [--list] [--json] [--session <name>] [--dir <path>]',
        '',
        `Default diagnostics directory: ${DEFAULT_DIR}`,
        'Record a session first with:  DUNBAR_PROFILE=1 npm start',
      ].join('\n'),
    );
    return;
  }

  const sessions = listSessions(args.dir);

  if (args.list) {
    if (sessions.length === 0) {
      console.log(`No sessions in ${args.dir}. Record one with: DUNBAR_PROFILE=1 npm start`);
      return;
    }
    for (const name of sessions) {
      const dir = path.join(args.dir, name);
      const profiles = fs.readdirSync(dir).filter((n) => n.endsWith('.cpuprofile'));
      console.log(`${name}  (${profiles.length} cpuprofile${profiles.length === 1 ? '' : 's'})`);
    }
    return;
  }

  const name = args.session || sessions[sessions.length - 1];
  if (!name) {
    console.log(
      `No diagnostics sessions found in ${args.dir}.\n` +
        'Record one with:  DUNBAR_PROFILE=1 npm start   (then press ⌃⇧D to capture a CPU profile)',
    );
    process.exitCode = 1;
    return;
  }

  const sessionDir = path.join(args.dir, name);
  if (!fs.existsSync(sessionDir)) {
    console.error(`No such session: ${sessionDir}`);
    process.exitCode = 1;
    return;
  }

  const { records, skipped } = readRecords(sessionDir);
  const summary = summarizeSession({ records, dirName: name });

  // Trust the filesystem over the log for profile paths: a hard kill can lose the record line while
  // the .cpuprofile itself is safely on disk, and during an incident that file is the payoff.
  const onDisk = fs
    .readdirSync(sessionDir)
    .filter((n) => n.endsWith('.cpuprofile'))
    .map((n) => path.join(sessionDir, n));
  for (const file of onDisk) {
    if (!summary.profiles.some((p) => p.path === file)) {
      summary.profiles.push({ label: '(unlogged)', reason: 'found on disk', durationMs: 0, path: file });
    }
  }

  if (args.json) {
    console.log(JSON.stringify(summary, null, 2));
    return;
  }

  console.log(formatSummary(summary));
  console.log(`\nsession dir: ${sessionDir}`);
  if (skipped > 0) console.log(`(${skipped} unparsable line(s) skipped — usually a torn tail after a hard quit)`);
}

main();
