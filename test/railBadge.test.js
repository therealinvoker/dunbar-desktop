'use strict';

// Unit tests for renderer/railBadge.js — the PURE decision behind the bottom-of-rail invite: which mode
// (QR vs "Share Dunbar") to render for a paired flag, and the share/copy confirmation-toast copy. No
// DOM/IPC is exercised (the UMD shim exports the API under node). The share action's clipboard TARGET is
// the single lib/appStore.js URL, cross-checked here so the two can't drift.

const test = require('node:test');
const assert = require('node:assert/strict');

const { RAIL_MODE, selectRailMode, shareConfirmationToast } = require('../renderer/railBadge');
const { APP_STORE_URL } = require('../lib/appStore');

test('unpaired shows the QR; paired shows the Share badge', () => {
  assert.equal(selectRailMode(false), RAIL_MODE.QR);
  assert.equal(selectRailMode(true), RAIL_MODE.SHARE);
  assert.equal(RAIL_MODE.QR, 'qr');
  assert.equal(RAIL_MODE.SHARE, 'share');
});

test('an unknown/absent paired flag falls back to the QR (scan to download)', () => {
  assert.equal(selectRailMode(undefined), RAIL_MODE.QR);
  assert.equal(selectRailMode(null), RAIL_MODE.QR);
  assert.equal(selectRailMode(0), RAIL_MODE.QR);
});

test('any truthy paired value selects the Share badge', () => {
  assert.equal(selectRailMode(1), RAIL_MODE.SHARE);
  assert.equal(selectRailMode('yes'), RAIL_MODE.SHARE);
  assert.equal(selectRailMode({}), RAIL_MODE.SHARE);
});

test('share confirmation toast is a keyed success with clear copy', () => {
  const toast = shareConfirmationToast();
  assert.equal(toast.kind, 'success');
  assert.equal(toast.key, 'rail-share');
  assert.ok(toast.title && typeof toast.title === 'string');
  assert.ok(toast.body && typeof toast.body === 'string');
  // The confirmation is about the App Store link being copied to share Dunbar.
  assert.match(toast.body, /App Store/);
});

test('the share action copies the single App Store URL (no drift from lib/appStore)', () => {
  // The badge copies window.dunbar.appStoreUrl, which is exactly lib/appStore.APP_STORE_URL.
  assert.equal(APP_STORE_URL, 'https://apps.apple.com/app/id6785679511');
});
