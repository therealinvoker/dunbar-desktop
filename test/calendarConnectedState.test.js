'use strict';

// Unit tests for lib/calendarConnectedState.js — the pure parser/formatter behind the desktop
// chrome's Google Calendar connected pill. It (1) rehydrates the connected state from the persisted
// `connected_cal_google` marker so a reload/restart no longer reverts the row to "Connect…", and
// (2) shortens the pill label so a long email — or a Google shared/group-calendar resource id
// (…@group.calendar.google.com) — can't overflow, while keeping the full list in the tooltip. Pure,
// so this runs headless (no Electron, no DB).

const test = require('node:test');
const assert = require('node:assert');

const {
  isGroupCalendarId,
  friendlyAccountName,
  parseConnectedAccounts,
  formatConnectedAccountsLabel,
  formatConnectedAccountsTitle,
  summarizeCalendarConnection,
} = require('../lib/calendarConnectedState');

// Serialize accounts the SAME way dunbar-app persists them (serializeCalendarAccounts = JSON.stringify).
function marker(...accounts) {
  return JSON.stringify(accounts.map((a) => (typeof a === 'string' ? { email: a, message: '' } : a)));
}

test('isGroupCalendarId: detects the shared/group-calendar resource suffix (case-insensitive)', () => {
  const group = isGroupCalendarId('family1102497299716633697@group.calendar.google.com');
  const groupUpper = isGroupCalendarId('FAMILY123@GROUP.CALENDAR.GOOGLE.COM');
  const human = isGroupCalendarId('mrholmes@gmail.com');
  const blank = isGroupCalendarId('');

  assert.strictEqual(group, true);
  assert.strictEqual(groupUpper, true);
  assert.strictEqual(human, false);
  assert.strictEqual(blank, false);
});

test('friendlyAccountName: group ids become "Shared calendar"; real emails pass through', () => {
  const group = friendlyAccountName('family1102497299716633697@group.calendar.google.com');
  const human = friendlyAccountName('mrholmes@gmail.com');
  const blank = friendlyAccountName('');

  assert.strictEqual(group, 'Shared calendar');
  assert.strictEqual(human, 'mrholmes@gmail.com');
  assert.strictEqual(blank, '');
});

test('parseConnectedAccounts: parses the JSON list, lower-casing emails', () => {
  const accounts = parseConnectedAccounts(marker({ email: 'MrHolmes@Gmail.com', message: 'Sorted 4 people' }));

  assert.deepStrictEqual(accounts, [{ email: 'mrholmes@gmail.com', message: 'Sorted 4 people' }]);
});

test('parseConnectedAccounts: a legacy plain-string marker reads as one anonymous account', () => {
  const accounts = parseConnectedAccounts('Sorted 12 people from your meetings');

  assert.deepStrictEqual(accounts, [{ email: '', message: 'Sorted 12 people from your meetings' }]);
});

test('parseConnectedAccounts: empty / nullish / whitespace → []', () => {
  assert.deepStrictEqual(parseConnectedAccounts(undefined), []);
  assert.deepStrictEqual(parseConnectedAccounts(null), []);
  assert.deepStrictEqual(parseConnectedAccounts(''), []);
  assert.deepStrictEqual(parseConnectedAccounts('   '), []);
});

test('formatConnectedAccountsLabel: single human account shows the email', () => {
  const label = formatConnectedAccountsLabel([{ email: 'mrholmes@gmail.com', message: '' }]);

  assert.strictEqual(label, 'mrholmes@gmail.com');
});

test('formatConnectedAccountsLabel: single shared calendar shows the friendly name, not the raw id', () => {
  const label = formatConnectedAccountsLabel([
    { email: 'family1102497299716633697@group.calendar.google.com', message: '' },
  ]);

  assert.strictEqual(label, 'Shared calendar');
});

test('formatConnectedAccountsLabel: the exact reported case → primary email + "+1 more" (no raw group id)', () => {
  const accounts = parseConnectedAccounts(
    marker(
      { email: 'mrholmes@gmail.com', message: 'Sorted 4 people' },
      { email: 'family1102497299716633697@group.calendar.google.com', message: 'Connected' },
    ),
  );

  const label = formatConnectedAccountsLabel(accounts);

  assert.strictEqual(label, 'mrholmes@gmail.com +1 more');
  assert.ok(!label.includes('group.calendar.google.com'), 'the ugly group id never appears in the pill');
});

test('formatConnectedAccountsLabel: prefers a human email as primary even when a group id is listed first', () => {
  const accounts = [
    { email: 'family1102497299716633697@group.calendar.google.com', message: '' },
    { email: 'mrholmes@gmail.com', message: '' },
  ];

  const label = formatConnectedAccountsLabel(accounts);

  assert.strictEqual(label, 'mrholmes@gmail.com +1 more');
});

test('formatConnectedAccountsLabel: all-shared falls back to the friendly primary', () => {
  const accounts = [
    { email: 'a1234@group.calendar.google.com', message: '' },
    { email: 'b5678@group.calendar.google.com', message: '' },
  ];

  const label = formatConnectedAccountsLabel(accounts);

  assert.strictEqual(label, 'Shared calendar +1 more');
});

test('formatConnectedAccountsLabel: legacy anonymous marker reuses its stored summary; [] → ""', () => {
  const legacy = formatConnectedAccountsLabel([{ email: '', message: 'Sorted 9 people' }]);
  const empty = formatConnectedAccountsLabel([]);

  assert.strictEqual(legacy, 'Sorted 9 people');
  assert.strictEqual(empty, '');
});

test('formatConnectedAccountsTitle: keeps the full raw account list (group id included) for the tooltip', () => {
  const accounts = parseConnectedAccounts(
    marker(
      { email: 'mrholmes@gmail.com', message: '' },
      { email: 'family1102497299716633697@group.calendar.google.com', message: '' },
    ),
  );

  const title = formatConnectedAccountsTitle(accounts);

  assert.strictEqual(
    title,
    '2 Google accounts · mrholmes@gmail.com, family1102497299716633697@group.calendar.google.com',
  );
});

test('formatConnectedAccountsTitle: a single account is just its address (no count prefix)', () => {
  const title = formatConnectedAccountsTitle([{ email: 'mrholmes@gmail.com', message: '' }]);

  assert.strictEqual(title, 'mrholmes@gmail.com');
});

test('summarizeCalendarConnection: connected marker → { connected, count, compact label, full title }', () => {
  const summary = summarizeCalendarConnection(
    marker(
      { email: 'mrholmes@gmail.com', message: 'Sorted 4 people' },
      { email: 'family1102497299716633697@group.calendar.google.com', message: 'Connected' },
    ),
  );

  assert.strictEqual(summary.connected, true);
  assert.strictEqual(summary.count, 2);
  assert.strictEqual(summary.label, 'mrholmes@gmail.com +1 more');
  assert.match(summary.title, /^2 Google accounts · /);
});

test('summarizeCalendarConnection: no marker → not connected (drives the "Connect…" default)', () => {
  const summary = summarizeCalendarConnection(undefined);

  assert.deepStrictEqual(summary, { connected: false, count: 0, label: '', title: '' });
});

test('summarizeCalendarConnection: a legacy string marker still reads as connected (returning user)', () => {
  const summary = summarizeCalendarConnection('Sorted 5 people from your meetings');

  assert.strictEqual(summary.connected, true);
  assert.strictEqual(summary.count, 0);
  assert.strictEqual(summary.label, 'Sorted 5 people from your meetings');
});
