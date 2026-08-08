'use strict';

// Unit tests for renderer/railBadge.js — the PURE decision behind the bottom-of-rail invite: which mode
// (QR vs "Share Dunbar") to render for a paired flag, and the share/copy confirmation-toast copy. No
// DOM/IPC is exercised (the UMD shim exports the API under node). The share action's clipboard TARGET is
// the single lib/appStore.js URL, cross-checked here so the two can't drift.

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  RAIL_MODE,
  RAIL_UNRESOLVED,
  RAIL_PAIRING_GRACE_MS,
  selectRailMode,
  isRailPairingResolved,
  settleRailPaired,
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
  // The legacy two-state helper CANNOT express "not known yet" — that conflation is why selectRailCta
  // below takes `paired` as a tri-state instead. Locked here so nobody "fixes" this one by accident.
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

test('selectRailCta: an unresolved assistantSetUp still lands a configured user on qr/share', () => {
  // assistantSetUp undefined → treated as set up, so a probed-unpaired user still gets the QR and a
  // paired one still gets the badge; only `paired` gates on being resolved.
  assert.equal(selectRailCta({ paired: false }), RAIL_MODE.QR);
  assert.equal(selectRailCta({ paired: true }), RAIL_MODE.SHARE);
  // Explicit falsy assistantSetUp (probed as not-set-up) → SETUP.
  assert.equal(selectRailCta({ assistantSetUp: null }), RAIL_MODE.SETUP);
  assert.equal(selectRailCta({ assistantSetUp: 0 }), RAIL_MODE.SETUP);
});

// ── Unresolved pairing status (the launch flash) ────────────────────────────────────────────────────

test('isRailPairingResolved: only undefined/null mean "not known yet"', () => {
  assert.equal(isRailPairingResolved(undefined), false);
  assert.equal(isRailPairingResolved(null), false);
  assert.equal(isRailPairingResolved(true), true);
  assert.equal(isRailPairingResolved(false), true);
  assert.equal(isRailPairingResolved(0), true);
});

test('selectRailCta: unresolved pairing status renders NO invite mode (no launch flash)', () => {
  // The bug: at boot `paired` is unknown, and treating that as "unpaired" rendered the two-step
  // download→pair QR block with full confidence before flipping to the Share badge a few frames later.
  // Unknown must now resolve to no mode at all so neither block is painted on a guess.
  assert.equal(selectRailCta({ assistantSetUp: true }), RAIL_UNRESOLVED);
  assert.equal(selectRailCta({ assistantSetUp: true, paired: undefined }), RAIL_UNRESOLVED);
  assert.equal(selectRailCta({ assistantSetUp: true, paired: null }), RAIL_UNRESOLVED);
  // No state at all is the same "nothing known yet" case.
  assert.equal(selectRailCta(), RAIL_UNRESOLVED);
  assert.equal(selectRailCta({}), RAIL_UNRESOLVED);
});

test('"no mode" is the ABSENCE of a mode, not a fourth one', () => {
  // renderer.js hides every block plus the container on null; nothing downstream has to learn a new
  // state name, and the renderable set stays exactly setup|qr|share.
  assert.equal(RAIL_UNRESOLVED, null);
  assert.deepEqual(Object.values(RAIL_MODE).sort(), ['qr', 'setup', 'share']);
});

test('selectRailCta: once resolved, the genuine paired/unpaired fallbacks are unchanged', () => {
  // The point of the unknown state is that it defers the SAME decision, not that it changes it.
  assert.equal(selectRailCta({ assistantSetUp: true, paired: true }), RAIL_MODE.SHARE);
  assert.equal(selectRailCta({ assistantSetUp: true, paired: false }), RAIL_MODE.QR);
  assert.equal(selectRailCta({ assistantSetUp: false, paired: false }), RAIL_MODE.SETUP);
});

test('selectRailCta: "not set up" outranks unresolved pairing (setup needs no paired flag)', () => {
  // Precedence rule 2 sits ABOVE the unresolved gate: 'setup' is already the right answer without
  // consulting pairing, so a pending probe must not blank a rail we can fill correctly right now.
  assert.equal(selectRailCta({ assistantSetUp: false }), RAIL_MODE.SETUP);
  assert.equal(selectRailCta({ assistantSetUp: false, paired: undefined }), RAIL_MODE.SETUP);
  assert.equal(selectRailCta({ assistantSetUp: false, paired: null }), RAIL_MODE.SETUP);
});

test('selectRailCta: previewOverride forces any mode even while pairing is unresolved', () => {
  // The ⌃⇧P designer cycle must work from the first frame, before any probe has answered.
  assert.equal(selectRailCta({ previewOverride: 'setup' }), RAIL_MODE.SETUP);
  assert.equal(selectRailCta({ previewOverride: 'qr' }), RAIL_MODE.QR);
  assert.equal(selectRailCta({ previewOverride: 'share' }), RAIL_MODE.SHARE);
  assert.equal(selectRailCta({ paired: null, assistantSetUp: undefined, previewOverride: 'qr' }), RAIL_MODE.QR);
  // An invalid override still falls through to the real state — which, unresolved, is no mode.
  assert.equal(selectRailCta({ previewOverride: 'bogus' }), RAIL_UNRESOLVED);
});

// ── Failure to resolve (settleRailPaired) ───────────────────────────────────────────────────────────

test('settleRailPaired: a resolved answer passes straight through, however long it took', () => {
  assert.equal(settleRailPaired(true, 0), true);
  assert.equal(settleRailPaired(false, 0), false);
  assert.equal(settleRailPaired(true, RAIL_PAIRING_GRACE_MS * 10), true);
  // Coerced to a real boolean so the selector sees a resolved value, not a truthy object.
  assert.equal(settleRailPaired({}, 0), true);
  assert.equal(settleRailPaired(0, 0), false);
});

test('settleRailPaired: stays unresolved inside the grace window', () => {
  assert.equal(settleRailPaired(undefined, 0), undefined);
  assert.equal(settleRailPaired(null, RAIL_PAIRING_GRACE_MS - 1), undefined);
  // A garbage/missing elapsed reading must not be mistaken for an expired wait.
  assert.equal(settleRailPaired(undefined, undefined), undefined);
  assert.equal(settleRailPaired(undefined, NaN), undefined);
});

test('settleRailPaired: a probe that never answers settles UNPAIRED, so the rail is never stranded', () => {
  // No LAN, a missing preload API, an unregistered handler, an IPC that hangs — after the grace window
  // the rail gives up and shows the QR block. Unpaired is the safe guess: someone with no phone paired
  // and no QR codes cannot onboard at all, while a paired user seeing them is only looking at the wrong
  // thing. That's the old always-'qr' fallback, now reached deliberately instead of instantly.
  assert.equal(settleRailPaired(undefined, RAIL_PAIRING_GRACE_MS), false);
  assert.equal(settleRailPaired(null, RAIL_PAIRING_GRACE_MS + 5000), false);
  assert.equal(settleRailPaired(undefined, Infinity), false);
  // End to end through the selector: an expired wait renders the QR, not a blank rail.
  assert.equal(
    selectRailCta({ assistantSetUp: true, paired: settleRailPaired(undefined, RAIL_PAIRING_GRACE_MS) }),
    RAIL_MODE.QR,
  );
});

test('the grace window is long enough to outlast a merely slow probe', () => {
  // main answers get-pairing-state with a directory read (milliseconds); the renderer re-polls every
  // 2s. Two full ticks of headroom keeps a slow answer from being mistaken for a missing one.
  assert.ok(RAIL_PAIRING_GRACE_MS >= 4000);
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
