'use strict';

// Unit tests for renderer/navHighlight.js — the PURE decision behind the left-rail active tab. No
// DOM/IPC is exercised (the UMD shim exports the API under node). These lock in the fix for the
// stale-highlight flash: a click's OPTIMISTIC pick must win over the lagging polled route until the
// webview's route actually moves, while webview-initiated navigation still lights straight from the
// route.

const test = require('node:test');
const assert = require('node:assert/strict');

const { pathMatchesName, isTabActive, shouldClearOptimistic } = require('../renderer/navHighlight');

test('pathMatchesName matches a tab by its trailing segment, grouped or not', () => {
  assert.equal(pathMatchesName('/insights', 'insights'), true);
  assert.equal(pathMatchesName('/(tabs)/insights', 'insights'), true);
  assert.equal(pathMatchesName('/settings', 'insights'), false);
  assert.equal(pathMatchesName('/insightsx', 'insights'), false);
});

test('pathMatchesName is safe for non-string / empty inputs', () => {
  assert.equal(pathMatchesName(undefined, 'insights'), false);
  assert.equal(pathMatchesName('/insights', ''), false);
  assert.equal(pathMatchesName(null, null), false);
});

test('an app tab lights from the polled route when nothing is optimistic or fronted', () => {
  const state = { currentPath: '/insights', openChromeView: null, optimisticName: null };
  assert.equal(isTabActive({ name: 'insights' }, state), true);
  assert.equal(isTabActive({ name: 'settings' }, state), false);
});

test('a chrome-view tab lights only when that chrome view is open', () => {
  assert.equal(
    isTabActive({ view: 'assistant' }, { currentPath: '/insights', openChromeView: 'assistant' }),
    true,
  );
  assert.equal(
    isTabActive({ view: 'assistant' }, { currentPath: '/insights', openChromeView: null }),
    false,
  );
});

test('while a chrome view is open, every app tab is off (the chrome view owns the selection)', () => {
  const state = { currentPath: '/insights', openChromeView: 'assistant', optimisticName: null };
  assert.equal(isTabActive({ name: 'insights' }, state), false);
  assert.equal(isTabActive({ name: 'settings' }, state), false);
});

test('an optimistic pick wins over a lagging polled route (the flash fix)', () => {
  // Clicked Settings; the webview route poll still reports the previous tab (Insights).
  const state = { currentPath: '/insights', openChromeView: null, optimisticName: 'settings' };
  assert.equal(isTabActive({ name: 'settings' }, state), true, 'clicked tab lights immediately');
  assert.equal(isTabActive({ name: 'insights' }, state), false, 'previous tab does not flash');
});

test('shouldClearOptimistic keeps the pick until the webview route leaves the pre-click path', () => {
  // Still catching up: polled route == pre-click path → keep the optimistic pick.
  assert.equal(shouldClearOptimistic('/insights', '/insights'), false);
  // Webview moved (to the clicked tab, or a redirect elsewhere) → trust the route again.
  assert.equal(shouldClearOptimistic('/settings', '/insights'), true);
  assert.equal(shouldClearOptimistic('/circles', '/insights'), true);
  // A dropped/absent poll read never clears the pick.
  assert.equal(shouldClearOptimistic(undefined, '/insights'), false);
});

test('regression: Insights → Assistant → Settings never re-lights Insights mid-transition', () => {
  // On Insights.
  let state = { currentPath: '/insights', openChromeView: null, optimisticName: null };
  assert.equal(isTabActive({ name: 'insights' }, state), true);

  // Open Assistant (a chrome view): it lights, app tabs go dark, optimistic pick is dropped.
  state = { currentPath: '/insights', openChromeView: 'assistant', optimisticName: null };
  assert.equal(isTabActive({ view: 'assistant' }, state), true);
  assert.equal(isTabActive({ name: 'insights' }, state), false);

  // Click Settings: chrome view closes, Settings is picked optimistically while the poll still lags
  // on /insights. Settings lights right away and Insights stays dark — the bug is gone.
  state = { currentPath: '/insights', openChromeView: null, optimisticName: 'settings' };
  assert.equal(isTabActive({ name: 'settings' }, state), true);
  assert.equal(isTabActive({ name: 'insights' }, state), false);
  assert.equal(isTabActive({ view: 'assistant' }, state), false);

  // Poll confirms the move to /settings and the optimistic pick retires — steady state matches.
  assert.equal(shouldClearOptimistic('/settings', '/insights'), true);
  state = { currentPath: '/settings', openChromeView: null, optimisticName: null };
  assert.equal(isTabActive({ name: 'settings' }, state), true);
});
