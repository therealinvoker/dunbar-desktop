'use strict';

// Unit tests for the desktop web-build guard (scripts/build-web.mjs). We care about the two pure
// pieces that make the friend-update mint secret a BUILD-TIME GUARANTEE rather than a silent maybe:
//   * secretFromEnvText — reads MINT_API_SECRET out of a .env.local (quotes/comments/export prefix),
//   * extractBakedSecret — confirms the exported bundle actually baked a NON-EMPTY mintApiSecret.
// The guard is ESM; these CJS tests load it with dynamic import(). Nothing here spawns expo or touches
// the real repos — the env text and bundle text are passed in as fixtures — so it runs under plain
// `node --test`.

const test = require('node:test');
const assert = require('node:assert');

const guard = () => import('../scripts/build-web.mjs');

test('secretFromEnvText: reads a plain MINT_API_SECRET line', async () => {
  const { secretFromEnvText } = await guard();
  assert.equal(secretFromEnvText('MINT_API_SECRET=abc123'), 'abc123');
});

test('secretFromEnvText: strips quotes and an export prefix, ignores comments', async () => {
  const { secretFromEnvText } = await guard();
  const text = ['# secret for the desktop build', 'export MINT_API_SECRET="s3cr3t/with+chars"'].join('\n');
  assert.equal(secretFromEnvText(text), 's3cr3t/with+chars');
});

test('secretFromEnvText: empty string when the key is absent or blank', async () => {
  const { secretFromEnvText } = await guard();
  assert.equal(secretFromEnvText('OTHER=1\n'), '');
  assert.equal(secretFromEnvText('MINT_API_SECRET=\n'), '');
});

test('extractBakedSecret: pulls the escaped-JSON value out of an entry bundle', async () => {
  const { extractBakedSecret } = await guard();
  // Mirrors how expo bakes expo.extra into the bundle: escaped quotes around the JSON string.
  const js = 'x=\\"friendUpdateBaseUrl\\":\\"https://thedunbar.app\\",\\"mintApiSecret\\":\\"abc123\\",y';
  assert.equal(extractBakedSecret(js), 'abc123');
});

test('extractBakedSecret: distinguishes an EMPTY baked secret (dormant bundle) from a present one', async () => {
  const { extractBakedSecret } = await guard();
  // An empty baked secret is the exact dead-link-minting failure the guard must reject.
  assert.equal(extractBakedSecret('a\\"mintApiSecret\\":\\"\\",b'), '');
});

test('extractBakedSecret: null when the key is not in the bundle at all', async () => {
  const { extractBakedSecret } = await guard();
  assert.equal(extractBakedSecret('no secret baked here'), null);
});

// ── The Diagnostics opt-out guard ────────────────────────────────────────────────────────────────
// Desktop crash reporting (lib/errorReport/) is ON by default and its ONLY off switch is the app's
// Settings ▸ Privacy ▸ Diagnostics row, which ships inside this prebuilt bundle. An export taken from
// an app checkout older than that work yields the one state that must never ship: transmitting with
// no reachable opt-out. `dist/` is git-ignored, so this guard is the only thing that would notice.

test('bundleHasDiagnosticsOptOut: true when the opt-out setting key is baked in', async () => {
  const { bundleHasDiagnosticsOptOut } = await guard();
  assert.equal(bundleHasDiagnosticsOptOut('x=setSetting(\\"diagnostics_opt_out\\",v);y'), true);
});

test('bundleHasDiagnosticsOptOut: false for an export that predates the diagnostics toggle', async () => {
  const { bundleHasDiagnosticsOptOut } = await guard();
  // A real stale bundle: it still has its Privacy section and Export row, just no Diagnostics.
  const stale = 'Eyebrow("Privacy");row("Export my data");row("Backup & sync");';
  assert.equal(bundleHasDiagnosticsOptOut(stale), false);
});

test('bundleHasDiagnosticsOptOut: false for non-string input rather than throwing the build', async () => {
  const { bundleHasDiagnosticsOptOut } = await guard();
  assert.equal(bundleHasDiagnosticsOptOut(undefined), false);
  assert.equal(bundleHasDiagnosticsOptOut(null), false);
});

test('the opt-out key the guard checks is the one main actually reads', async () => {
  const { DIAGNOSTICS_OPT_OUT_SETTING } = await guard();
  const { DIAGNOSTICS_OPT_OUT_SETTING: fromReporter } = require('../lib/errorReport');
  // A drift here would make the guard pass while the consent gate reads a different row.
  assert.equal(DIAGNOSTICS_OPT_OUT_SETTING, fromReporter);
});
