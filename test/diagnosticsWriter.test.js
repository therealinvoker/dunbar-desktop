'use strict';

// Unit tests for lib/diagnostics/writer.js — the rotating, size-capped JSON-lines session writer.
//
// A diagnostics feature that fills a user's disk is a worse bug than the one it was meant to find, so
// the boundedness properties (rotate at the cap, prune old parts, prune old sessions) are tested
// against real files in a temp directory rather than taken on trust.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  sessionDirName,
  partFileName,
  profileFileName,
  shouldRotate,
  namesToPrune,
  createSessionWriter,
} = require('../lib/diagnostics/writer');

function tmpBase() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar-diag-'));
}

// ── Pure naming / rotation decisions ─────────────────────────────────────────────────────────────

test('session and part names sort lexicographically in chronological order', () => {
  const earlier = sessionDirName(new Date('2026-08-07T05:40:12.000Z'), 42);
  const later = sessionDirName(new Date('2026-08-07T06:00:00.000Z'), 42);
  assert.ok(earlier < later, `${earlier} should sort before ${later}`);
  assert.ok(!earlier.includes(':'), 'colons are not filesystem-safe');
  assert.deepEqual([partFileName(10), partFileName(2)].sort(), ['metrics-002.jsonl', 'metrics-010.jsonl']);
});

test('profile file names are DevTools-loadable and sanitized', () => {
  const name = profileFileName('app view/../etc', new Date('2026-08-07T05:40:12.000Z'));
  assert.ok(name.endsWith('.cpuprofile'));
  assert.ok(!name.includes('/'));
});

test('shouldRotate respects the cap but never rotates an empty part', () => {
  assert.equal(shouldRotate(0, 10_000_000, 1000), false, 'an oversized single record still has to land');
  assert.equal(shouldRotate(900, 50, 1000), false);
  assert.equal(shouldRotate(900, 200, 1000), true);
});

test('namesToPrune keeps the newest N', () => {
  const names = ['session-a', 'session-c', 'session-b'];
  assert.deepEqual(namesToPrune(names, 2), ['session-a']);
  assert.deepEqual(namesToPrune(names, 5), []);
  assert.deepEqual(namesToPrune(names, 0), ['session-a', 'session-b', 'session-c']);
});

// ── Real filesystem behaviour ────────────────────────────────────────────────────────────────────

test('writes one JSON object per line, each independently parseable and timestamped', () => {
  const base = tmpBase();
  const writer = createSessionWriter({ baseDir: base, pid: 1234 });
  writer.write({ t: 'proc', pid: 1234, role: 'appview', cpu: 99.4, memMb: 512 });
  writer.write({ t: 'ipc', rows: [{ key: 'sqljs', count: 5000, ratePerSec: 500 }] });
  writer.close();

  const lines = fs
    .readFileSync(path.join(writer.dir, 'metrics-000.jsonl'), 'utf8')
    .split('\n')
    .filter(Boolean);
  assert.equal(lines.length, 2);
  const first = JSON.parse(lines[0]);
  assert.equal(first.t, 'proc');
  assert.equal(first.role, 'appview');
  assert.equal(first.cpu, 99.4);
  assert.ok(typeof first.at === 'string' && !Number.isNaN(Date.parse(first.at)), 'every line carries wall-clock time');
  assert.equal(JSON.parse(lines[1]).rows[0].key, 'sqljs');
});

test('rotates parts at the byte cap and prunes to maxParts', () => {
  const base = tmpBase();
  const writer = createSessionWriter({ baseDir: base, pid: 1, maxPartBytes: 200, maxParts: 3 });
  for (let i = 0; i < 60; i += 1) writer.write({ t: 'proc', pid: 1, role: 'appview', cpu: i, memMb: i });
  writer.close();

  const parts = fs.readdirSync(writer.dir).filter((n) => n.endsWith('.jsonl')).sort();
  assert.ok(parts.length > 1, 'expected rotation to have happened');
  assert.ok(parts.length <= 3, `expected at most 3 parts, got ${parts.join(', ')}`);
  // Pruning removes the OLDEST, so the surviving parts are the most recent indices.
  assert.ok(parts[parts.length - 1] !== 'metrics-000.jsonl');
  for (const part of parts) {
    const bytes = fs.statSync(path.join(writer.dir, part)).size;
    assert.ok(bytes <= 400, `part ${part} is ${bytes} bytes — the cap is not holding`);
  }
});

test('prunes old sessions so the diagnostics directory stays bounded', () => {
  const base = tmpBase();
  const dirs = [];
  for (let i = 0; i < 5; i += 1) {
    // Distinct pids keep the directory names unique even within the same millisecond.
    const writer = createSessionWriter({ baseDir: base, pid: 100 + i, keepSessions: 3 });
    writer.write({ t: 'session', pid: 100 + i });
    writer.close();
    dirs.push(path.basename(writer.dir));
  }
  const remaining = fs.readdirSync(base).filter((n) => n.startsWith('session-'));
  assert.equal(remaining.length, 3, `expected 3 sessions to survive, found ${remaining.join(', ')}`);
  assert.ok(remaining.includes(dirs[dirs.length - 1]), 'the newest session must always survive');
});

test('writeProfile lands a .cpuprofile next to the metrics', () => {
  const base = tmpBase();
  const writer = createSessionWriter({ baseDir: base, pid: 7 });
  const file = writer.writeProfile('appview', JSON.stringify({ nodes: [], samples: [], timeDeltas: [] }));
  writer.close();
  assert.ok(file.endsWith('.cpuprofile'));
  assert.equal(path.dirname(file), writer.dir);
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(file, 'utf8'))), ['nodes', 'samples', 'timeDeltas']);
});

test('an unserializable record degrades to an error line instead of throwing', () => {
  const base = tmpBase();
  const writer = createSessionWriter({ baseDir: base, pid: 8 });
  const cyclic = { t: 'proc' };
  cyclic.self = cyclic;
  writer.write(cyclic);
  writer.close();
  const line = JSON.parse(fs.readFileSync(path.join(writer.dir, 'metrics-000.jsonl'), 'utf8').trim());
  assert.equal(line.t, 'error');
});

test('writes after close() are dropped rather than throwing', () => {
  const base = tmpBase();
  const writer = createSessionWriter({ baseDir: base, pid: 9 });
  writer.close();
  writer.write({ t: 'proc' });
  assert.equal(writer.writeProfile('main', '{}'), null);
  assert.equal(fs.readFileSync(path.join(writer.dir, 'metrics-000.jsonl'), 'utf8'), '');
});
