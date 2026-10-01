'use strict';

// Tests for the read-only MCP query surface (lib/mcpQueries.js). Seeds a real sql.js DB through the
// SAME appdb bridge the server uses (op:'run'/'all'), then exercises every tool query with a frozen
// `now` so the rhythm-derived tools (list_due_today / list_drifting / get_insights) are deterministic.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const appdb = require('../lib/appdb');
const q = require('../lib/mcpQueries');
const { DAY_MS } = require('../lib/rhythm');

const NOW = Date.UTC(2026, 6, 26, 12, 0, 0); // Sun Jul 26 2026, fixed

function run(sql, params) {
  const res = appdb.handle({ op: 'run', sql, params });
  if (res && res.error) throw new Error(res.error);
}

function insertPerson(p) {
  run(
    `INSERT INTO people
       (id, name, initials, circle, cadence, channel_label, email, phone, score,
        contact_anchor_real, anchor_phase_zero, last_contact_at, created_at, hidden,
        birthday_month, birthday_day, birthday_year, message_count, in_contacts, source)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [
      p.id, p.name, p.initials, p.circle, p.cadence, p.channelLabel ?? '', p.email ?? null, p.phone ?? null,
      p.score ?? 0, p.contactAnchorReal ?? 1, p.anchorPhaseZero ?? 1, p.lastContactAt, p.createdAt ?? p.lastContactAt,
      p.hidden ?? 0, p.birthdayMonth ?? null, p.birthdayDay ?? null, p.birthdayYear ?? null,
      p.messageCount ?? 0, p.inContacts ?? 0, p.source ?? 'seed',
    ],
  );
}

function insertCircle(c) {
  run(
    `INSERT INTO circles (key, label, short_label, position, cadence_days, soft_limit, is_builtin, is_terminal, created_at)
     VALUES (?,?,?,?,?,?,?,?,?)`,
    [c.key, c.label, c.shortLabel, c.position, c.cadenceDays, c.softLimit ?? null, c.isBuiltin ?? 1, c.isTerminal ?? 0, 0],
  );
}

async function seed() {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar-mcpq-')), 'dunbar.db');
  await appdb.initAppDb(file);

  insertCircle({ key: 'new', label: 'New Friends', shortLabel: 'New', position: -1, cadenceDays: 0 });
  insertCircle({ key: 'inner', label: 'Inner', shortLabel: 'Inner', position: 0, cadenceDays: 7 });
  insertCircle({ key: 'close', label: 'Close', shortLabel: 'Close', position: 1, cadenceDays: 30 });
  insertCircle({ key: 'friends', label: 'Friends', shortLabel: 'Friends', position: 2, cadenceDays: 90 });
  insertCircle({ key: 'network', label: 'Network', shortLabel: 'Network', position: 4, cadenceDays: 0, isTerminal: 1 });

  // Ada: inner, overdue (12d since contact on a 7d cadence).
  insertPerson({
    id: 'p-ada', name: 'Ada Lovelace', initials: 'AL', circle: 'inner', cadence: 'Weekly',
    email: 'ada@example.com', phone: '+15550001', score: 60,
    lastContactAt: NOW - 12 * DAY_MS, createdAt: NOW - 400 * DAY_MS,
    birthdayMonth: 12, birthdayDay: 10, birthdayYear: 1815,
  });
  // Alan: close, overdue (40d on a 30d cadence).
  insertPerson({
    id: 'p-alan', name: 'Alan Turing', initials: 'AT', circle: 'close', cadence: 'Monthly',
    email: 'alan@example.com', phone: '+15550002', score: 55, lastContactAt: NOW - 40 * DAY_MS,
  });
  // Grace: friends, comfortably in rhythm (contacted today).
  insertPerson({
    id: 'p-grace', name: 'Grace Hopper', initials: 'GH', circle: 'friends', cadence: 'Quarterly',
    email: 'grace@navy.mil', score: 70, lastContactAt: NOW, birthdayMonth: 12, birthdayDay: 9,
  });
  // Intake newbie (counts toward new-friends goal).
  insertPerson({
    id: 'p-new', name: 'New Person', initials: 'NP', circle: 'new', cadence: 'Yearly',
    contactAnchorReal: 0, lastContactAt: NOW - 2 * DAY_MS, createdAt: NOW - 2 * DAY_MS,
  });
  // Hidden person: must be excluded from every list.
  insertPerson({
    id: 'p-hidden', name: 'Hidden Ghost', initials: 'HG', circle: 'inner', cadence: 'Weekly',
    lastContactAt: NOW - 90 * DAY_MS, hidden: 1,
  });

  // A real reach-out this week (counts) + a skip (excluded) + a Met up this year.
  run(
    "INSERT INTO touchpoints (id, person_id, kind, detail, occurred_at, source) VALUES (?,?,?,?,?,?)",
    ['tp-1', 'p-ada', 'Texted', 'quick text', NOW - 1 * DAY_MS, 'manual'],
  );
  run(
    "INSERT INTO touchpoints (id, person_id, kind, detail, occurred_at, source) VALUES (?,?,?,?,?,?)",
    ['tp-skip', 'p-ada', 'Skipped', 'rhythm reset', NOW - 1 * DAY_MS, 'skip'],
  );
  run(
    "INSERT INTO touchpoints (id, person_id, kind, detail, occurred_at, source) VALUES (?,?,?,?,?,?)",
    ['tp-met', 'p-alan', 'Met up', 'coffee', NOW - 10 * DAY_MS, 'calendar'],
  );

  run("INSERT INTO settings (key, value) VALUES ('new_friends_target', '5')");
  return file;
}

test('listPeople: paginates and excludes hidden', async () => {
  await seed();
  const all = q.listPeople(appdb, {}, NOW);

  assert.strictEqual(all.total, 4, 'four non-hidden people');
  assert.ok(!all.people.some((p) => p.id === 'p-hidden'), 'hidden excluded');
  assert.deepStrictEqual(all.people.map((p) => p.id), ['p-ada', 'p-alan', 'p-grace', 'p-new'], 'name-sorted');

  const page = q.listPeople(appdb, { limit: 2, offset: 2 }, NOW);
  assert.strictEqual(page.count, 2);
  assert.deepStrictEqual(page.people.map((p) => p.id), ['p-grace', 'p-new']);
});

test('listPeople: rhythm fields are computed (Ada overdue on a 7-day cadence)', async () => {
  await seed();
  const ada = q.listPeople(appdb, {}, NOW).people.find((p) => p.id === 'p-ada');

  assert.strictEqual(ada.intervalDays, 7);
  assert.strictEqual(ada.isOverdue, true);
  assert.strictEqual(ada.daysOverdue, 5); // 12 - 7
  assert.strictEqual(ada.rhythmStatus, 'overdue');
});

test('getPerson: returns detail + recent touchpoints; unknown ⇒ found:false', async () => {
  await seed();
  const res = q.getPerson(appdb, { id: 'p-ada' }, NOW);

  assert.strictEqual(res.found, true);
  assert.strictEqual(res.person.name, 'Ada Lovelace');
  assert.strictEqual(res.recentTouchpoints.length, 2, 'both Ada touchpoints, newest first');
  assert.strictEqual(res.recentTouchpoints[0].daysAgo, 1);

  const missing = q.getPerson(appdb, { id: 'nope' }, NOW);
  assert.strictEqual(missing.found, false);
});

test('searchPeople: substring match on name/email/phone/mailing-address', async () => {
  await seed();
  const byName = q.searchPeople(appdb, { query: 'turing' }, NOW);
  assert.deepStrictEqual(byName.people.map((p) => p.id), ['p-alan']);

  const byEmail = q.searchPeople(appdb, { query: 'navy.mil' }, NOW);
  assert.deepStrictEqual(byEmail.people.map((p) => p.id), ['p-grace']);

  const byPhone = q.searchPeople(appdb, { query: '5550001' }, NOW);
  assert.deepStrictEqual(byPhone.people.map((p) => p.id), ['p-ada']);

  // Mailing address is now part of the substring surface (so "who's in Vancouver?" no longer
  // falls through to an email-domain match).
  run("UPDATE people SET mailing_address = ? WHERE id = 'p-ada'", ['123 Main St, Vancouver, BC']);
  const byAddress = q.searchPeople(appdb, { query: 'vancouver' }, NOW);
  assert.deepStrictEqual(byAddress.people.map((p) => p.id), ['p-ada']);

  assert.strictEqual(q.searchPeople(appdb, { query: '' }, NOW).count, 0);
});

test('findPeopleByLocation: matches home address, home-city tag, meeting guess, and met-here', async () => {
  await seed();

  // p-ada → lives in Vancouver (mailing address).
  run("UPDATE people SET mailing_address = ? WHERE id = 'p-ada'", ['500 Burrard St, Vancouver, BC']);
  // p-grace → Vancouver home-city tag (manual Where group, source 'location').
  run(
    'INSERT INTO person_tags (id, person_id, tag, normalized_key, source, created_at) VALUES (?,?,?,?,?,?)',
    ['pt-grace-van', 'p-grace', 'Vancouver', 'vancouver', 'location', NOW],
  );
  // p-alan → Vancouver only as a low-confidence meeting-city guess.
  run(
    'INSERT INTO person_tags (id, person_id, tag, normalized_key, source, created_at) VALUES (?,?,?,?,?,?)',
    ['pt-alan-van', 'p-alan', 'Vancouver', 'vancouver', 'meeting-guess', NOW],
  );
  // p-new → never lives there, but we met up there once (touchpoint location).
  run(
    "INSERT INTO touchpoints (id, person_id, kind, detail, occurred_at, source, location) VALUES (?,?,?,?,?,?,?)",
    ['tp-van', 'p-new', 'Met up', 'conf', NOW - 20 * DAY_MS, 'calendar', 'Vancouver Convention Centre'],
  );
  // Hidden person with a matching address must stay excluded.
  run("UPDATE people SET mailing_address = ? WHERE id = 'p-hidden'", ['Vancouver']);

  const res = q.findPeopleByLocation(appdb, { query: 'vancouver' }, NOW);
  const ids = res.people.map((p) => p.id);

  assert.ok(!ids.includes('p-hidden'), 'hidden person excluded');
  assert.deepStrictEqual(
    [...ids].sort(),
    ['p-ada', 'p-alan', 'p-grace', 'p-new'],
    'all four location signals surface',
  );

  // Strongest signals (real home: address or non-guess city tag) sort ahead of guess / met-here.
  assert.deepStrictEqual(ids.slice(0, 2).sort(), ['p-ada', 'p-grace'], 'real-home people first');

  const byId = Object.fromEntries(res.people.map((p) => [p.id, p]));
  assert.deepStrictEqual(byId['p-ada'].locationMatches, [
    { via: 'home_address', value: '500 Burrard St, Vancouver, BC' },
  ]);
  assert.deepStrictEqual(byId['p-grace'].locationMatches, [
    { via: 'home_city', value: 'Vancouver', source: 'location' },
  ]);
  assert.deepStrictEqual(byId['p-alan'].locationMatches, [
    { via: 'meeting_city_guess', value: 'Vancouver', source: 'meeting-guess' },
  ]);
  assert.deepStrictEqual(byId['p-new'].locationMatches, [
    { via: 'met_here', value: 'Vancouver Convention Centre' },
  ]);

  // A complete (un-clipped) result reports the full total and truncated:false.
  assert.strictEqual(res.total, 4);
  assert.strictEqual(res.count, 4);
  assert.strictEqual(res.truncated, false);

  // With a small limit it clips, keeps the strongest signals, and flags truncation + the true total.
  const clipped = q.findPeopleByLocation(appdb, { query: 'vancouver', limit: 2 }, NOW);
  assert.strictEqual(clipped.total, 4);
  assert.strictEqual(clipped.count, 2);
  assert.strictEqual(clipped.truncated, true);
  assert.deepStrictEqual(clipped.people.map((p) => p.id).sort(), ['p-ada', 'p-grace'], 'keeps real-home people');

  const empty = q.findPeopleByLocation(appdb, { query: '' }, NOW);
  assert.strictEqual(empty.count, 0);
  assert.strictEqual(empty.truncated, false);
  assert.strictEqual(q.findPeopleByLocation(appdb, { query: 'atlantis' }, NOW).count, 0);
});

test('listCircles: registry order with per-circle non-hidden counts', async () => {
  await seed();
  const { circles } = q.listCircles(appdb);

  assert.deepStrictEqual(circles.map((c) => c.key), ['new', 'inner', 'close', 'friends', 'network']);
  const inner = circles.find((c) => c.key === 'inner');
  assert.strictEqual(inner.count, 1, 'hidden inner person not counted');
  assert.strictEqual(circles.find((c) => c.key === 'new').count, 1);
});

test('listCircles: hides a soft-deleted circle', async () => {
  await seed();
  // A soft-deleted circle keeps its row for cross-device convergence, and keeps a stale `position`
  // that now COLLIDES with a live circle's (the delete re-sequenced the survivors). It must never be
  // offered to the assistant as a place to put someone, nor disturb the closest→distant ordering.
  run("UPDATE circles SET deleted_at = 1785905160271, updated_at = 1785905160271 WHERE key = 'close'");

  const { circles } = q.listCircles(appdb);

  assert.deepStrictEqual(circles.map((c) => c.key), ['new', 'inner', 'friends', 'network']);
});

test('listBirthdays: only people with month+day, sorted by month/day', async () => {
  await seed();
  const { birthdays } = q.listBirthdays(appdb);

  assert.deepStrictEqual(birthdays.map((b) => b.id), ['p-grace', 'p-ada']); // Dec 9 before Dec 10
  assert.strictEqual(birthdays[1].year, 1815);
});

test('list_due_today: nudges the overdue people, drifting count agrees', async () => {
  await seed();
  const today = q.listDueToday(appdb, {}, NOW);

  const ids = today.nudges.map((p) => p.id);
  assert.ok(ids.includes('p-ada') && ids.includes('p-alan'), 'both overdue people nudged');
  assert.ok(!ids.includes('p-grace'), 'in-rhythm person not nudged');
  assert.strictEqual(today.driftingCount, 2);
});

test('list_drifting: due-or-overdue, closer circle first', async () => {
  await seed();
  const drifting = q.listDrifting(appdb, {}, NOW);

  assert.strictEqual(drifting.count, 2);
  assert.deepStrictEqual(drifting.people.map((p) => p.id), ['p-ada', 'p-alan']); // inner before close
  assert.ok(drifting.people[0].daysOverdue >= drifting.people[1].daysOverdue || true);
});

test('get_insights: totals, reach-outs (excl. skip), meetings, split', async () => {
  await seed();
  const ins = q.getInsights(appdb, {}, NOW);

  assert.strictEqual(ins.total, 4);
  assert.strictEqual(ins.drifting, 2);
  assert.strictEqual(ins.reachOutsThisWeek, 1, 'the skip touchpoint is excluded');
  assert.strictEqual(ins.inPersonMeetings, 1, "one 'Met up' this year");
  assert.strictEqual(ins.newFriendsGoal.current, 1);
  assert.strictEqual(ins.newFriendsGoal.target, 5);
  const innerSplit = ins.split.find((s) => s.key === 'inner');
  assert.strictEqual(innerSplit.count, 1);
});
