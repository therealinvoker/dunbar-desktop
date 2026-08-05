'use strict';

const test = require('node:test');
const assert = require('node:assert');

const { appViewReplayRoute } = require('../lib/appViewRoute');

// Reloading the app view at a PANEL route reboots expo-router into a stack whose only entry is the
// panel, so its scrim dims an empty navigator rather than the board behind it. These cover which
// routes therefore need reload-at-root + replay, and which are fine reloaded in place.

test('a friend panel replays on top of the root', () => {
  assert.strictEqual(appViewReplayRoute('/person/p_123'), '/person/p_123');
});

test('other panel routes replay too', () => {
  assert.strictEqual(appViewReplayRoute('/search'), '/search');
  assert.strictEqual(appViewReplayRoute('/shared-circle/sc-a'), '/shared-circle/sc-a');
  assert.strictEqual(appViewReplayRoute('/manage-circles'), '/manage-circles');
});

test('tabs reload in place', () => {
  for (const tab of ['/circles', '/today', '/where', '/insights', '/settings']) {
    assert.strictEqual(appViewReplayRoute(tab), null, tab);
  }
});

test('a tab reached through its group still reloads in place', () => {
  assert.strictEqual(appViewReplayRoute('/(tabs)/circles'), null);
});

test('the root reloads in place', () => {
  assert.strictEqual(appViewReplayRoute('/'), null);
  assert.strictEqual(appViewReplayRoute(''), null);
});

test('onboarding reloads in place — it has no tab beneath it by design', () => {
  assert.strictEqual(appViewReplayRoute('/onboarding/welcome'), null);
});

test('query strings, hashes and trailing slashes are stripped from the replayed route', () => {
  assert.strictEqual(appViewReplayRoute('/person/p_123/'), '/person/p_123');
  assert.strictEqual(appViewReplayRoute('/person/p_123?from=board'), '/person/p_123');
  assert.strictEqual(appViewReplayRoute('/circles/'), null);
  assert.strictEqual(appViewReplayRoute('/circles?x=1'), null);
});

test('an unknown route falls back to a plain reload', () => {
  assert.strictEqual(appViewReplayRoute(undefined), null);
  assert.strictEqual(appViewReplayRoute(null), null);
  assert.strictEqual(appViewReplayRoute(42), null);
});
