'use strict';

// Guards the onboarding "close = skip" behavior in renderer/renderer.js. During first-run onboarding
// the web `connect-sources` screen hands off to the desktop Connections overlay and renders only a
// bare background placeholder behind it, so dismissing the overlay (the ✕ button or Escape) must
// behave like "Skip for now" — hide the overlay AND drive the app view to Circles — otherwise the
// user is stranded on a BLANK screen (a dead end). The renderer is a DOM-coupled browser module with
// no headless-importable helper, so — like importSourcesDefaults.test.js — we assert on the source of
// the relevant wiring. Pure text checks, so this runs under `node --test` with no Electron/DOM.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const RENDERER = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'renderer.js'), 'utf8');

test('closeConnectOrSkip finishes onboarding by routing to Circles (not a bare hide)', () => {
  const helper = RENDERER.match(/function closeConnectOrSkip\(\)\s*{([\s\S]*?)\n  }/);
  assert.ok(helper, 'closeConnectOrSkip() should be defined');
  const body = helper[1];

  // Decides "onboarding" from the onboarding-only Skip affordance being visible…
  assert.match(body, /els\.skipOnboarding/, 'should gate on the onboarding Skip affordance visibility');
  // …still hides the overlay…
  assert.match(body, /closeConnect\(\)/, 'should still hide the overlay via closeConnect()');
  // …and, when onboarding, navigates the app view to Circles exactly like Skip/Continue.
  assert.match(
    body,
    /navigateApp\('\/\(tabs\)\/circles'\)/,
    'should navigate to Circles during onboarding',
  );
});

test('the ✕ close button routes through close-or-skip so onboarding never dead-ends on a blank screen', () => {
  assert.match(
    RENDERER,
    /getElementById\('close-connect'\)\.addEventListener\('click',\s*closeConnectOrSkip\)/,
    'the close (✕) button should be wired to closeConnectOrSkip',
  );
  assert.strictEqual(
    /getElementById\('close-connect'\)\.addEventListener\('click',\s*closeConnect\)/.test(RENDERER),
    false,
    'the close (✕) button should no longer be wired to the bare closeConnect',
  );
});

test('Escape dismissing the Connections overlay also routes through close-or-skip', () => {
  assert.match(
    RENDERER,
    /!overlay\.hidden\)\s*{\s*closeConnectOrSkip\(\);/,
    'Escape on the Connections overlay should call closeConnectOrSkip',
  );
});
