'use strict';

// Unit tests for renderer/railBadge.js — the PURE decision behind the bottom-of-rail invite: which mode
// (QR vs "Share Dunbar") to render for a paired flag, and the share/copy confirmation-toast copy. No
// DOM/IPC is exercised (the UMD shim exports the API under node). The share action's clipboard TARGET is
// the single lib/appStore.js URL, cross-checked here so the two can't drift.

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  RAIL_MODE,
  selectRailMode,
  selectRailCta,
  nextRailPreviewMode,
  shareConfirmationToast,
} = require('../renderer/railBadge');
const { APP_STORE_URL } = require('../lib/appStore');

test('unpaired shows the QR; paired shows the Share badge', () => {
  assert.equal(selectRailMode(false), RAIL_MODE.QR);
  assert.equal(selectRailMode(true), RAIL_MODE.SHARE);
  assert.equal(RAIL_MODE.QR, 'qr');
  assert.equal(RAIL_MODE.SHARE, 'share');
  assert.equal(RAIL_MODE.SETUP, 'setup');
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

// ── 3-state selector (selectRailCta) ────────────────────────────────────────────────────────────────

test('selectRailCta: not set up → setup, regardless of paired', () => {
  assert.equal(selectRailCta({ assistantSetUp: false, paired: false }), RAIL_MODE.SETUP);
  assert.equal(selectRailCta({ assistantSetUp: false, paired: true }), RAIL_MODE.SETUP);
});

test('selectRailCta: once set up, paired flag chooses qr (unpaired) vs share (paired)', () => {
  assert.equal(selectRailCta({ assistantSetUp: true, paired: false }), RAIL_MODE.QR);
  assert.equal(selectRailCta({ assistantSetUp: true, paired: true }), RAIL_MODE.SHARE);
});

test('the unpaired state stays the single "qr" mode (renderer.js expands it into the two-step download→pair block)', () => {
  // The two-step "download → pair" invite is a RENDER-time expansion of the SAME unpaired decision — the
  // pure selector still resolves the unpaired set-up user to exactly one mode, 'qr'. This locks the
  // contract renderer.js relies on: it toggles a single .rail-qr[data-rail-mode="qr"] container (which
  // now holds both QRs) rather than a new mode, so the state set stays setup|qr|share.
  assert.equal(RAIL_MODE.QR, 'qr');
  assert.equal(selectRailCta({ assistantSetUp: true, paired: false }), 'qr');
  // Adding the pairing step introduced NO new rail state.
  assert.deepEqual(
    Object.values(RAIL_MODE).sort(),
    ['qr', 'setup', 'share'],
  );
});

test('selectRailCta: previewOverride WINS over the real state', () => {
  // Real state would be SHARE (set up + paired), but the designer forces each of the three.
  assert.equal(selectRailCta({ assistantSetUp: true, paired: true, previewOverride: 'setup' }), RAIL_MODE.SETUP);
  assert.equal(selectRailCta({ assistantSetUp: true, paired: true, previewOverride: 'qr' }), RAIL_MODE.QR);
  assert.equal(selectRailCta({ assistantSetUp: true, paired: true, previewOverride: 'share' }), RAIL_MODE.SHARE);
  // Real state would be SETUP (not set up), but the override still wins.
  assert.equal(selectRailCta({ assistantSetUp: false, paired: false, previewOverride: 'share' }), RAIL_MODE.SHARE);
});

test('selectRailCta: an invalid/absent previewOverride is ignored (falls back to real state)', () => {
  assert.equal(selectRailCta({ assistantSetUp: false, previewOverride: null }), RAIL_MODE.SETUP);
  assert.equal(selectRailCta({ assistantSetUp: false, previewOverride: undefined }), RAIL_MODE.SETUP);
  assert.equal(selectRailCta({ assistantSetUp: true, paired: true, previewOverride: 'bogus' }), RAIL_MODE.SHARE);
  assert.equal(selectRailCta({ assistantSetUp: true, paired: true, previewOverride: '' }), RAIL_MODE.SHARE);
});

test('selectRailCta: sensible defaults for undefined inputs preserve today’s UX', () => {
  // No state at all → assistantSetUp defaults to true (existing user), paired falsy → QR.
  assert.equal(selectRailCta(), RAIL_MODE.QR);
  assert.equal(selectRailCta({}), RAIL_MODE.QR);
  // assistantSetUp undefined but paired → SHARE (never bumps a configured user back to setup).
  assert.equal(selectRailCta({ paired: true }), RAIL_MODE.SHARE);
  // Explicit falsy assistantSetUp (probed as not-set-up) → SETUP.
  assert.equal(selectRailCta({ assistantSetUp: null }), RAIL_MODE.SETUP);
  assert.equal(selectRailCta({ assistantSetUp: 0 }), RAIL_MODE.SETUP);
});

// ── Preview cycle helper (nextRailPreviewMode) ──────────────────────────────────────────────────────

test('nextRailPreviewMode: cycles real(off)→setup→qr→share→real, then repeats', () => {
  assert.equal(nextRailPreviewMode(null), RAIL_MODE.SETUP);
  assert.equal(nextRailPreviewMode(RAIL_MODE.SETUP), RAIL_MODE.QR);
  assert.equal(nextRailPreviewMode(RAIL_MODE.QR), RAIL_MODE.SHARE);
  assert.equal(nextRailPreviewMode(RAIL_MODE.SHARE), null);
  // A full loop returns to the start.
  assert.equal(nextRailPreviewMode(nextRailPreviewMode(RAIL_MODE.SHARE)), RAIL_MODE.SETUP);
});

test('nextRailPreviewMode: the designer cycle reaches the two-step unpaired invite (qr)', () => {
  // The two-step download→pair block is rendered under the 'qr' preview mode, so a designer can force it
  // (even while paired/already-set-up) by cycling to qr — real(off)→setup→qr.
  assert.equal(nextRailPreviewMode(nextRailPreviewMode(null)), RAIL_MODE.QR);
});

test('nextRailPreviewMode: unknown/invalid current is treated as off (first press → setup)', () => {
  assert.equal(nextRailPreviewMode(undefined), RAIL_MODE.SETUP);
  assert.equal(nextRailPreviewMode('bogus'), RAIL_MODE.SETUP);
  assert.equal(nextRailPreviewMode(0), RAIL_MODE.SETUP);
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
