'use strict';

// Unit tests for lib/diagnostics/summarize.js — the pure reducer + formatter behind
// `node scripts/diagnose.mjs`.
//
// The last two tests are the ones that matter: they replay the recorded shape of each CPU spike Dunbar
// has actually hit and assert the report NAMES it. If those ever stop passing, this whole feature has
// quietly stopped earning its keep.

const test = require('node:test');
const assert = require('node:assert/strict');

const { summarizeSession, formatSummary } = require('../lib/diagnostics/summarize');

const at = (seconds) => new Date(Date.UTC(2026, 7, 7, 5, 40, seconds)).toISOString();

test('rolls per-process samples up into peak / mean CPU and peak memory by role', () => {
  const summary = summarizeSession({
    records: [
      { t: 'proc', at: at(0), pid: 10, role: 'main', cpu: 4, memMb: 200 },
      { t: 'proc', at: at(0), pid: 20, role: 'appview', cpu: 30, memMb: 400 },
      { t: 'proc', at: at(2), pid: 20, role: 'appview', cpu: 98, memMb: 900 },
    ],
  });
  const appview = summary.processes.find((p) => p.role === 'appview');
  assert.equal(appview.peakCpu, 98);
  assert.equal(appview.meanCpu, 64);
  assert.equal(appview.peakMemMb, 900);
  assert.deepEqual(appview.pids, [20]);
  assert.equal(summary.processes[0].role, 'appview', 'hottest role is listed first');
});

test('merges counter windows into totals and peak observed rates', () => {
  const summary = summarizeSession({
    records: [
      { t: 'ipc', at: at(0), rows: [{ key: 'sqljs', count: 100, ratePerSec: 10, totalMs: 50 }] },
      { t: 'ipc', at: at(10), rows: [{ key: 'sqljs', count: 900, ratePerSec: 90, totalMs: 450 }] },
      { t: 'db', at: at(10), rows: [{ key: 'SELECT * FROM people', count: 400, ratePerSec: 40, totalMs: 800 }] },
    ],
  });
  assert.deepEqual(summary.ipc[0], { key: 'sqljs', count: 1000, totalMs: 500, peakRatePerSec: 90, windows: 2 });
  assert.equal(summary.db[0].verb, 'select');
  assert.equal(summary.db[0].table, 'people');
  assert.equal(summary.db[0].meanMs, 2);
});

test('reports a clean session as clean', () => {
  const text = formatSummary(
    summarizeSession({
      records: [
        { t: 'session', at: at(0), pid: 1, version: '1.4.14' },
        { t: 'proc', at: at(2), pid: 1, role: 'main', cpu: 3, memMb: 180 },
      ],
      dirName: 'session-quiet',
    }),
  );
  assert.match(text, /VERDICT: nothing anomalous recorded/);
});

test('the report lists captured profile paths so they can be opened immediately', () => {
  const text = formatSummary(
    summarizeSession({
      records: [
        { t: 'session', at: at(0), pid: 1 },
        {
          t: 'profile',
          at: at(30),
          label: 'appview',
          reason: 'sustained-cpu',
          durationMs: 10000,
          path: '/tmp/diag/appview-x.cpuprofile',
        },
      ],
    }),
  );
  assert.match(text, /Load profile/);
  assert.match(text, /\/tmp\/diag\/appview-x\.cpuprofile/);
});

// ── Regression scenarios: the two CPU spikes this system was built for ───────────────────────────

test('BUG 1 (app-view effect loop) is named by the report', () => {
  // What the recorder would have captured: the app-view renderer pegged, the sqljs bridge hammered
  // because every re-render reloads the people list, a stream of long tasks, and the app store's own
  // runaway version-bump warning — all of which auto-triggered a profile.
  const summary = summarizeSession({
    records: [
      { t: 'session', at: at(0), pid: 100, version: '1.4.14' },
      { t: 'proc', at: at(2), pid: 200, role: 'appview', cpu: 99.6, memMb: 1200 },
      { t: 'proc', at: at(4), pid: 100, role: 'main', cpu: 22, memMb: 300 },
      { t: 'ipc', at: at(10), windowMs: 10000, rows: [{ key: 'sqljs', count: 41000, ratePerSec: 4100, totalMs: 8200 }] },
      {
        t: 'db',
        at: at(10),
        windowMs: 10000,
        rows: [{ key: 'SELECT * FROM people', count: 20500, ratePerSec: 2050, totalMs: 6100 }],
      },
      { t: 'longtask', at: at(10), count: 84, totalMs: 9100, maxMs: 480 },
      {
        t: 'bump',
        at: at(11),
        bumps: 412,
        stack: 'Error: runaway version bump\n    at fire (store.ts:378)\n    at circles.tsx:212',
      },
      { t: 'breach', at: at(11), kind: 'store-bump-loop', detail: '412 store version bumps in ~1s' },
      { t: 'breach', at: at(12), kind: 'sustained-cpu', detail: 'appview pid 200 held 99.6% for 15s' },
      {
        t: 'profile',
        at: at(22),
        label: 'appview',
        reason: 'store-bump-loop',
        durationMs: 10000,
        path: '/diag/appview.cpuprofile',
      },
    ],
    dirName: 'session-bug1',
  });
  const text = formatSummary(summary);

  assert.match(text, /appview peaked 99\.6% CPU/, 'the hot process is named');
  assert.match(text, /sqljs/, 'the hammered IPC channel is listed');
  assert.match(text, /SELECT \* FROM people/, 'the query being re-run is listed');
  assert.match(text, /store version bumps: 412/, 'the render loop is called out');
  assert.match(text, /circles\.tsx:212/, 'the offending call stack points at the file');
  assert.match(text, /appview\.cpuprofile/, 'a profile is waiting to be opened');
});

test('BUG 2 (Contacts duplicate creation) is named by the report', () => {
  // What the recorder would have captured: poll passes that keep creating people instead of decaying
  // to zero, a sustained createFriend rate on the write bridge, and INSERT INTO people at the top of
  // the DB table.
  const summary = summarizeSession({
    records: [
      { t: 'session', at: at(0), pid: 100 },
      { t: 'pollpass', at: at(1), pass: 1, reason: 'launch' },
      { t: 'poll', at: at(5), kind: 'contacts', created: 812, edited: 0, applied: 812 },
      { t: 'pollpass', at: at(20), pass: 2, reason: 'interval' },
      { t: 'poll', at: at(25), kind: 'contacts', created: 809, edited: 0, applied: 809 },
      { t: 'pollpass', at: at(40), pass: 3, reason: 'interval' },
      { t: 'poll', at: at(45), kind: 'contacts', created: 815, edited: 0, applied: 815 },
      { t: 'write', at: at(45), rows: [{ key: 'createFriend', count: 2436, ratePerSec: 54, totalMs: 0 }] },
      { t: 'db', at: at(45), rows: [{ key: 'insert into people (id, name) values (?, ?)', count: 2436, ratePerSec: 54, totalMs: 4000 }] },
      {
        t: 'breach',
        at: at(46),
        kind: 'contacts-create-non-decay',
        detail: 'contacts poll created 812/809/815 people over the last 3 passes',
      },
    ],
    dirName: 'session-bug2',
  });

  assert.deepEqual(summary.poll.createdPerPass, [812, 809, 815]);
  assert.equal(summary.poll.passes, 3);
  assert.equal(summary.poll.createdTotal, 2436);
  assert.equal(summary.db[0].verb, 'insert');
  assert.equal(summary.db[0].table, 'people');

  const text = formatSummary(summary);
  assert.match(text, /created per contacts pass: 812 → 809 → 815/, 'the flat, non-decaying trend is shown');
  assert.match(text, /should decay to 0/, 'and it says what the healthy shape looks like');
  assert.match(text, /createFriend/, 'the write-bridge churn is listed');
  assert.match(text, /contacts-create-non-decay/, 'the breach is called out');
});
