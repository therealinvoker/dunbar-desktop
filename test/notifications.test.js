'use strict';

// Tests for the desktop notification wiring (lib/notifications.js): the DB reader that mirrors
// mobile's getDailyNudgeNotificationData, the rotation-persisting resolveNudgeContent, the
// settings gates (hour / paused), next-fire computation, and the in-process scheduler (timed fire +
// once-per-day catch-up when launched/woke after the hour). The Electron Notification surface itself
// (initDesktopNudges) is exercised manually — see the task report — since it needs the Electron runtime.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const appdb = require('../lib/appdb');
const notifications = require('../lib/notifications');
const { DAY_MS } = require('../lib/nudge');

const BUILTIN_CIRCLES = [
  ['inner', 'Inner', 'Inner', 0, 7, 0],
  ['close', 'Close', 'Close', 1, 30, 0],
  ['friends', 'Friends', 'Friends', 2, 90, 0],
  ['acquaintances', 'Acquaintances', 'Acq', 3, 365, 0],
  ['network', 'Network', 'Network', 4, 0, 1],
];

async function freshDb() {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar-notif-')), 'dunbar.db');
  await appdb.initAppDb(file);
  for (const [key, label, shortLabel, position, cadenceDays, isTerminal] of BUILTIN_CIRCLES) {
    appdb.handle({
      op: 'exec',
      sql: 'INSERT INTO circles (key, label, short_label, position, cadence_days, is_terminal, is_builtin, created_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?)',
      params: [key, label, shortLabel, position, cadenceDays, isTerminal, Date.now()],
    });
  }
}

function insertPerson(now, p) {
  appdb.handle({
    op: 'exec',
    sql:
      'INSERT INTO people (id, name, initials, circle, cadence, last_contact_at, created_at, score, contact_anchor_real, anchor_phase_zero, hidden) ' +
      'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0)',
    params: [
      p.id,
      p.name,
      p.initials || 'XX',
      p.circle,
      p.cadence || 'Weekly',
      now - (p.lastContactDays || 0) * DAY_MS,
      now,
      p.score || 0,
      p.hasRealContact ? 1 : 0,
    ],
  });
}

test('getDailyNudgeNotificationData: names the rhythm-due people (reading the real appdb)', async () => {
  await freshDb();
  const now = Date.now();
  // Inner cadence 7d: 10d since contact ⇒ progress ~1.43 (overdue/due).
  insertPerson(now, { id: 'p1', name: 'Ada Lovelace', circle: 'inner', lastContactDays: 10, hasRealContact: true });
  // In rhythm (3d/7d ⇒ 0.43) — not due.
  insertPerson(now, { id: 'p2', name: 'In Rhythm', circle: 'inner', lastContactDays: 3, hasRealContact: true });

  const dbApi = notifications.makeDbApi(appdb);
  const data = notifications.getDailyNudgeNotificationData(dbApi, now);

  assert.deepStrictEqual(data.dueNames, ['Ada Lovelace']);
  assert.strictEqual(data.fallbackPerson, null);
});

test('getDailyNudgeNotificationData: falls back to the top high-signal person when nobody is due', async () => {
  await freshDb();
  const now = Date.now();
  // Network is a "Never" cadence (interval 0) → nobody is due; the high-score one is the fallback.
  insertPerson(now, { id: 'hi', name: 'Grace Hopper', circle: 'network', cadence: 'Yearly', lastContactDays: 40, score: 90, hasRealContact: true });
  insertPerson(now, { id: 'lo', name: 'Low Signal', circle: 'network', cadence: 'Yearly', lastContactDays: 40, score: 5, hasRealContact: true });

  const dbApi = notifications.makeDbApi(appdb);
  const data = notifications.getDailyNudgeNotificationData(dbApi, now);

  assert.deepStrictEqual(data.dueNames, []);
  assert.deepStrictEqual(data.fallbackPerson, { id: 'hi', name: 'Grace Hopper' });
});

test('makeDbApi.getCircles: excludes soft-deleted circles', async () => {
  await freshDb();
  // A tombstoned circle keeps a stale `position` that collides with a live circle's once the delete
  // re-sequenced the survivors — including it would scramble the order the nudge selectors rank by.
  appdb.handle({
    op: 'exec',
    sql: 'UPDATE circles SET deleted_at = ?, updated_at = ? WHERE key = ?',
    params: [1785905160271, 1785905160271, 'close'],
  });

  const keys = notifications.makeDbApi(appdb).getCircles().map((c) => c.key);

  assert.deepStrictEqual(keys, ['inner', 'friends', 'acquaintances', 'network']);
});

test('resolveNudgeContent: builds the fallback deep-link + persists the rotating variant', async () => {
  await freshDb();
  const now = Date.now();
  insertPerson(now, { id: 'hi', name: 'Grace Hopper', circle: 'network', cadence: 'Yearly', lastContactDays: 40, score: 90, hasRealContact: true });

  const dbApi = notifications.makeDbApi(appdb);
  const first = notifications.resolveNudgeContent(dbApi, now);
  const storedAfterFirst = dbApi.getSetting(notifications.SETTING_LAST_VARIANT);
  const second = notifications.resolveNudgeContent(dbApi, now);

  assert.deepStrictEqual(first.data, { focusPerson: 'hi' });
  assert.ok(first.title.includes('Grace'));
  assert.strictEqual(storedAfterFirst, '0'); // first single-person variant persisted
  assert.notStrictEqual(second.title, first.title); // rotated forward → no immediate repeat
  assert.strictEqual(dbApi.getSetting(notifications.SETTING_LAST_VARIANT), '1');
});

test('resolveNudgeContent: generic fallback title when there is no one to name', async () => {
  await freshDb();
  const dbApi = notifications.makeDbApi(appdb);

  const content = notifications.resolveNudgeContent(dbApi, Date.now());

  assert.strictEqual(content.title, 'A few friends would love to hear from you.');
  assert.strictEqual(content.body, 'A quick note is plenty to stay close.');
});

// ── Settings gates ────────────────────────────────────────────────────────────────────────────────
function fakeDb(settings = {}) {
  const s = {};
  for (const k of Object.keys(settings)) s[k] = String(settings[k]);
  return {
    getPeople: () => [],
    getCircles: () => [],
    getSetting: (k) => s[k],
    setSetting: (k, v) => {
      s[k] = String(v);
    },
    _settings: s,
  };
}

test('getReachoutHour: defaults to 9, clamps to 0-23, reads the setting', () => {
  assert.strictEqual(notifications.getReachoutHour(fakeDb()), 9);
  assert.strictEqual(notifications.getReachoutHour(fakeDb({ daily_reachout_hour: '7' })), 7);
  assert.strictEqual(notifications.getReachoutHour(fakeDb({ daily_reachout_hour: '99' })), 23);
  assert.strictEqual(notifications.getReachoutHour(fakeDb({ daily_reachout_hour: 'nope' })), 9);
});

test('isPaused: true only when the paused setting is exactly "1"', () => {
  assert.strictEqual(notifications.isPaused(fakeDb({ paused: '1' })), true);
  assert.strictEqual(notifications.isPaused(fakeDb({ paused: '0' })), false);
  assert.strictEqual(notifications.isPaused(fakeDb()), false);
});

test('computeNextFireTime: today when the hour is still ahead, tomorrow once it has passed', () => {
  const beforeHour = new Date(2026, 6, 22, 8, 0, 0, 0);
  const afterHour = new Date(2026, 6, 22, 10, 0, 0, 0);

  const next1 = notifications.computeNextFireTime(9, beforeHour);
  const next2 = notifications.computeNextFireTime(9, afterHour);

  assert.strictEqual(next1.getFullYear(), 2026);
  assert.strictEqual(next1.getDate(), 22);
  assert.strictEqual(next1.getHours(), 9);
  assert.strictEqual(next2.getDate(), 23);
  assert.strictEqual(next2.getHours(), 9);
});

// ── Scheduler (injected clock + timers) ──────────────────────────────────────────────────────────
function makeHarness(nowDate, settings) {
  const db = fakeDb(settings);
  const shown = [];
  let pending = null;
  const scheduler = notifications.createScheduler({
    dbApi: db,
    showNotification: (c) => shown.push(c),
    now: () => nowDate.getTime(),
    setTimeoutFn: (fn, ms) => {
      pending = { fn, ms };
      return 1;
    },
    clearTimeoutFn: () => {
      pending = null;
    },
  });
  return { db, shown, scheduler, fireTimer: () => pending && pending.fn(), getPending: () => pending };
}

test('scheduler: fires a once-per-day catch-up when started after the hour', () => {
  const now = new Date(2026, 6, 22, 14, 0, 0, 0); // 2pm, past the 9am slot
  const h = makeHarness(now, { daily_reachout_hour: '9' });

  h.scheduler.start();

  assert.strictEqual(h.shown.length, 1); // caught up on the missed 9am nudge
  assert.strictEqual(h.db.getSetting(notifications.SETTING_LAST_FIRED_DAY), now.toDateString());
  // Next timer is set for tomorrow's 9am slot.
  assert.strictEqual(new Date(h.scheduler.getNextFireAt()).getDate(), 23);
});

test('scheduler: does NOT double-fire the catch-up across relaunches within a day', () => {
  const now = new Date(2026, 6, 22, 14, 0, 0, 0);
  const h = makeHarness(now, { daily_reachout_hour: '9', desktop_last_nudge_fired_day: now.toDateString() });

  h.scheduler.start();

  assert.strictEqual(h.shown.length, 0); // already fired today → only schedules tomorrow
  assert.strictEqual(new Date(h.scheduler.getNextFireAt()).getDate(), 23);
});

test('scheduler: before the hour, schedules for today and fires when the timer elapses', () => {
  const now = new Date(2026, 6, 22, 7, 0, 0, 0); // 7am, before the 9am slot
  const h = makeHarness(now, { daily_reachout_hour: '9' });

  h.scheduler.start();
  assert.strictEqual(h.shown.length, 0); // not yet
  assert.strictEqual(new Date(h.scheduler.getNextFireAt()).getHours(), 9);

  h.fireTimer(); // simulate reaching 9am
  assert.strictEqual(h.shown.length, 1);
  assert.strictEqual(h.db.getSetting(notifications.SETTING_LAST_FIRED_DAY), now.toDateString());
});

test('scheduler: paused suppresses the notification but still marks the day handled', () => {
  const now = new Date(2026, 6, 22, 14, 0, 0, 0);
  const h = makeHarness(now, { daily_reachout_hour: '9', paused: '1' });

  h.scheduler.start();

  assert.strictEqual(h.shown.length, 0); // paused → no banner
  assert.strictEqual(h.db.getSetting(notifications.SETTING_LAST_FIRED_DAY), now.toDateString());
});
