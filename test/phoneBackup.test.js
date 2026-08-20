'use strict';

// Pre-hydrate phone snapshots: filename shape, retention/pruning selection, and the write itself
// (against a temp dir — never the user's real Application Support directory). No Electron involved.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const phoneBackup = require('../lib/phoneBackup');

/** Collect log/warn output instead of printing it, so failure paths can be asserted on. */
function fakeLog() {
  const lines = [];
  return {
    lines,
    log: (m) => lines.push(m),
    warn: (m) => lines.push(m),
  };
}

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar-backup-test-'));
}

test('backupFileName renders a filename-safe, sortable ISO timestamp', () => {
  const name = phoneBackup.backupFileName(new Date('2026-07-28T04:33:01.123Z'));

  assert.strictEqual(name, 'phone-2026-07-28T04-33-01-123Z.sqlite');
  assert.ok(phoneBackup.isBackupFileName(name));
  // Lexicographic order must equal chronological order — the pruner depends on it.
  const later = phoneBackup.backupFileName(new Date('2026-07-28T04:33:01.124Z'));
  assert.ok(later > name);
});

test('isBackupFileName accepts only names this module produces', () => {
  assert.ok(phoneBackup.isBackupFileName('phone-2026-01-02T03-04-05-006Z.sqlite'));
  assert.strictEqual(phoneBackup.isBackupFileName('dunbar.db'), false);
  assert.strictEqual(phoneBackup.isBackupFileName('phone-2026-01-02.sqlite'), false);
  assert.strictEqual(phoneBackup.isBackupFileName('phone-2026-01-02T03-04-05-006Z.sqlite.bak'), false);
  assert.strictEqual(phoneBackup.isBackupFileName(undefined), false);
});

test('selectBackupsToPrune keeps the newest N and returns the older ones', () => {
  const names = [
    'phone-2026-01-01T00-00-00-000Z.sqlite',
    'phone-2026-01-02T00-00-00-000Z.sqlite',
    'phone-2026-01-03T00-00-00-000Z.sqlite',
    'phone-2026-01-04T00-00-00-000Z.sqlite',
    'phone-2026-01-05T00-00-00-000Z.sqlite',
    'phone-2026-01-06T00-00-00-000Z.sqlite',
    'phone-2026-01-07T00-00-00-000Z.sqlite',
  ];

  const prune = phoneBackup.selectBackupsToPrune(names, 5);
  const underLimit = phoneBackup.selectBackupsToPrune(names.slice(0, 3), 5);

  assert.deepStrictEqual(prune, [
    'phone-2026-01-01T00-00-00-000Z.sqlite',
    'phone-2026-01-02T00-00-00-000Z.sqlite',
  ]);
  assert.deepStrictEqual(underLimit, []);
});

test('selectBackupsToPrune ignores files it did not write', () => {
  const names = [
    'dunbar.db',
    'notes.txt',
    'phone-2026-01-01T00-00-00-000Z.sqlite',
    'phone-2026-01-02T00-00-00-000Z.sqlite',
  ];

  const prune = phoneBackup.selectBackupsToPrune(names, 1);

  assert.deepStrictEqual(prune, ['phone-2026-01-01T00-00-00-000Z.sqlite']);
});

test('selectBackupsToPrune falls back to the default retention for a nonsense keep', () => {
  const names = [
    'phone-2026-01-01T00-00-00-000Z.sqlite',
    'phone-2026-01-02T00-00-00-000Z.sqlite',
  ];

  // A bad argument must never mean "delete everything".
  const zero = phoneBackup.selectBackupsToPrune(names, 0);
  const negative = phoneBackup.selectBackupsToPrune(names, -3);

  assert.deepStrictEqual(zero, []);
  assert.deepStrictEqual(negative, []);
});

test('savePhoneSnapshot creates the directory, writes the exact bytes, and logs the path + size', () => {
  const dir = path.join(tempDir(), 'backups');
  const bytes = Buffer.from('SQLite format 3\u0000 pretend phone database');
  const log = fakeLog();

  const file = phoneBackup.savePhoneSnapshot({
    dir,
    bytes,
    now: new Date('2026-07-28T04:33:01.123Z'),
    log,
  });

  assert.strictEqual(file, path.join(dir, 'phone-2026-07-28T04-33-01-123Z.sqlite'));
  assert.deepStrictEqual(fs.readFileSync(file), bytes);
  assert.ok(log.lines.some((l) => l.includes('[sync] backup saved') && l.includes(String(bytes.length))));
});

test('savePhoneSnapshot retains only the newest snapshots', () => {
  const dir = tempDir();
  for (let day = 1; day <= 6; day += 1) {
    fs.writeFileSync(path.join(dir, `phone-2026-01-0${day}T00-00-00-000Z.sqlite`), 'old');
  }
  fs.writeFileSync(path.join(dir, 'unrelated.txt'), 'keep me');

  phoneBackup.savePhoneSnapshot({
    dir,
    bytes: Buffer.from('new'),
    now: new Date('2026-02-01T00:00:00.000Z'),
    keep: 3,
    log: fakeLog(),
  });

  const remaining = fs.readdirSync(dir).sort();

  assert.deepStrictEqual(remaining, [
    'phone-2026-01-05T00-00-00-000Z.sqlite',
    'phone-2026-01-06T00-00-00-000Z.sqlite',
    'phone-2026-02-01T00-00-00-000Z.sqlite',
    'unrelated.txt',
  ]);
});

test('savePhoneSnapshot swallows an I/O failure and reports null so the sync can continue', () => {
  // A file where the backup directory should be — mkdir/write cannot succeed here.
  const blocked = path.join(tempDir(), 'blocked');
  fs.writeFileSync(blocked, 'not a directory');
  const log = fakeLog();

  const file = phoneBackup.savePhoneSnapshot({ dir: blocked, bytes: Buffer.from('data'), log });

  assert.strictEqual(file, null);
  assert.ok(log.lines.some((l) => l.includes('[sync] backup FAILED')));
});

test('savePhoneSnapshot refuses to write an empty snapshot', () => {
  const dir = path.join(tempDir(), 'backups');
  const log = fakeLog();

  const file = phoneBackup.savePhoneSnapshot({ dir, bytes: Buffer.alloc(0), log });

  assert.strictEqual(file, null);
  assert.ok(log.lines.some((l) => l.includes('[sync] backup skipped')));
});

// The backup write sits INSIDE the window the phone times for its push (20MB straight to disk before
// the hydrate even starts), so the push path needs to know what share of that window it costs before
// anyone argues for moving it off the critical path. Measurement only — see lib/syncPhaseTimer.js.

test('savePhoneSnapshot reports the write and the prune separately via onPhase', () => {
  const dir = tempDir();
  for (let day = 1; day <= 6; day += 1) {
    fs.writeFileSync(path.join(dir, `phone-2026-01-0${day}T00-00-00-000Z.sqlite`), 'old');
  }
  const phases = [];

  const file = phoneBackup.savePhoneSnapshot({
    dir,
    bytes: Buffer.from('SQLite format 3\u0000 pretend phone database'),
    log: fakeLog(),
    onPhase: (name, ms) => phases.push([name, ms]),
  });

  assert.ok(file);
  assert.deepStrictEqual(
    phases.map(([name]) => name),
    ['backupWrite', 'backupPrune'],
  );
  assert.ok(
    phases.every(([, ms]) => typeof ms === 'number' && Number.isFinite(ms) && ms >= 0),
    'each phase reports a finite, non-negative duration',
  );
});

test('savePhoneSnapshot survives a throwing onPhase — instrumentation never breaks a backup', () => {
  const dir = path.join(tempDir(), 'backups');
  const bytes = Buffer.from('SQLite format 3\u0000 pretend phone database');

  const file = phoneBackup.savePhoneSnapshot({
    dir,
    bytes,
    log: fakeLog(),
    onPhase: () => {
      throw new Error('bad instrumentation');
    },
  });

  assert.ok(file, 'the snapshot was still written');
  assert.deepStrictEqual(fs.readFileSync(file), bytes);
});

test('pruneBackups tolerates a missing directory', () => {
  const log = fakeLog();

  const pruned = phoneBackup.pruneBackups(path.join(tempDir(), 'does-not-exist'), 5, log);

  assert.deepStrictEqual(pruned, []);
  assert.ok(log.lines.some((l) => l.includes('[sync] backup prune skipped')));
});
