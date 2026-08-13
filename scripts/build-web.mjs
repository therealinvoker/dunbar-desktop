// Build the embedded Expo Web export WITH the friend-update mint secret — loudly.
//
// WHY THIS EXISTS: the desktop app embeds a prebuilt Expo Web export of dunbar-app and talks to the
// live friend-update backend. That backend round-trip (mint → poll → apply) is GATED on a non-empty
// `MINT_API_SECRET`, injected into `expo.extra.mintApiSecret` by dunbar-app/app.config.js from
// `process.env.MINT_API_SECRET`. On mobile that value comes from the EAS environment; on DESKTOP the
// only source is dunbar-app/.env.local.
//
// The old `build:web` was a bare `expo export`, which relies on Expo IMPLICITLY loading .env.local. If
// that file is missing/empty the export still SUCCEEDS but bakes in an EMPTY secret — a "dormant"
// bundle. And dormant is silently treated as "registration not required" by the app, so it composes +
// sends friend-update links that were NEVER minted server-side: dead links that then 404 the answer
// poll forever. That is exactly the bug this guards against (the 2026-07-16 dead-token batch).
//
// This wrapper makes the secret a BUILD-TIME GUARANTEE, not a silent maybe:
//   1. it reads dunbar-app/.env.local and FAILS the build (exit 1) if MINT_API_SECRET is missing/empty;
//   2. it passes the secret explicitly on the child env (belt-and-suspenders over Expo's own loading);
//   3. it VERIFIES the freshly-exported bundle actually contains a non-empty mintApiSecret, failing the
//      build otherwise — so a desktop build can never again ship a dead-link-minting bundle.
//
// It guards a SECOND embedded-bundle contract for the same reason: the only off switch for the
// desktop's crash reporting (`lib/errorReport/`, ON by default) is the app's own Settings ▸ Privacy ▸
// Diagnostics row, which ships INSIDE this bundle. A stale export therefore transmits with no way for
// the user to stop it, and `dist/` is git-ignored so nothing else would notice. See
// `bundleHasDiagnosticsOptOut` and docs/error-reporting.md.

import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Reuse the existing, unit-tested shell-env parser instead of a second dotenv variant.
const require = createRequire(import.meta.url);
const { parseEnvFile } = require('../lib/loadLocalEnv.js');

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const APP_DIR = path.join(__dirname, '..', '..', 'dunbar-app');
const ENV_LOCAL = path.join(APP_DIR, '.env.local');
const DIST_DIR = path.join(APP_DIR, 'dist');
const JS_WEB_DIR = path.join(DIST_DIR, '_expo', 'static', 'js', 'web');

/** PURE: extract MINT_API_SECRET from a .env file's contents (empty string when absent). */
export function secretFromEnvText(contents) {
  const parsed = parseEnvFile(contents);
  const value = parsed.MINT_API_SECRET;
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * PURE: pull the baked `mintApiSecret` out of an exported entry bundle's JS text. The value is baked
 * as an ESCAPED JSON string, e.g. ...\"mintApiSecret\":\"<v>\"... — tolerate the optional backslash
 * before each quote and capture the value (no quote/backslash chars). Returns the captured string
 * (possibly empty) or `null` when the key is not present at all.
 */
export function extractBakedSecret(js) {
  if (typeof js !== 'string') return null;
  const m = js.match(/mintApiSecret\\?"\s*:\s*\\?"([^"\\]*)/);
  return m ? m[1] : null;
}

/**
 * The setting key behind the Diagnostics opt-out. Must match `DIAGNOSTICS_OPT_OUT_SETTING` in
 * `lib/errorReport/index.js` and in dunbar-app's `src/lib/diagnostics/consent.ts`.
 */
export const DIAGNOSTICS_OPT_OUT_SETTING = 'diagnostics_opt_out';

/**
 * PURE: whether an exported bundle contains the Diagnostics OPT-OUT control.
 *
 * WHY THIS IS A BUILD GATE and not a nice-to-have: the desktop's only off switch for crash reporting
 * is the app's own `DiagnosticsCard`, which lives in this bundle — `lib/errorReport/` deliberately
 * adds no toggle of its own. Reporting is ON by default. So a bundle exported from an app checkout
 * that predates the diagnostics work produces the one combination that must never ship: transmitting
 * by default with NO WAY for the user to stop it, while the public privacy page tells them where to
 * find a switch that isn't there. That is exactly the state this repo was in before this guard
 * (`dist/` is git-ignored, so a stale export is invisible to git).
 *
 * Checked by the setting KEY rather than the visible label, because the key is the contract main
 * reads and a label is copy that may be reworded.
 */
export function bundleHasDiagnosticsOptOut(js) {
  return typeof js === 'string' && js.includes(DIAGNOSTICS_OPT_OUT_SETTING);
}

function fail(message) {
  console.error(`[build-web] ERROR: ${message}`);
  process.exit(1);
}

function findEntryJs() {
  if (!fs.existsSync(JS_WEB_DIR)) {
    fail(`expected web JS dir missing after export: ${JS_WEB_DIR} — the export looks incomplete.`);
  }
  const entries = fs.readdirSync(JS_WEB_DIR).filter((f) => /^entry-.*\.js$/.test(f));
  if (entries.length === 0) fail(`no entry-*.js bundle in ${JS_WEB_DIR} — the export looks incomplete.`);
  if (entries.length > 1) {
    fail(`expected exactly one entry-*.js in ${JS_WEB_DIR}, found ${entries.length}: ${entries.join(', ')}`);
  }
  return path.join(JS_WEB_DIR, entries[0]);
}

function assertSecretBaked(entryJsPath) {
  const baked = extractBakedSecret(fs.readFileSync(entryJsPath, 'utf8'));
  if (baked === null) {
    fail(
      `could not locate mintApiSecret in ${path.basename(entryJsPath)}. The export format may have ` +
        `changed, or the secret wasn't injected — inspect the bundle and this guard.`,
    );
  }
  if (baked.trim() === '') {
    fail(
      `the exported bundle baked an EMPTY mintApiSecret — the desktop app would silently send dead ` +
        `(never-registered) friend-update links. Ensure ${path.relative(process.cwd(), ENV_LOCAL)} ` +
        `sets a non-empty MINT_API_SECRET and re-run.`,
    );
  }
  console.log(`[build-web] OK: bundle contains a non-empty mintApiSecret (${baked.length} chars).`);
}

function assertDiagnosticsOptOutPresent(entryJsPath) {
  if (bundleHasDiagnosticsOptOut(fs.readFileSync(entryJsPath, 'utf8'))) {
    console.log('[build-web] OK: bundle contains the Diagnostics opt-out (Settings ▸ Privacy).');
    return;
  }
  fail(
    `the exported bundle has no Diagnostics opt-out ("${DIAGNOSTICS_OPT_OUT_SETTING}" absent from ` +
      `${path.basename(entryJsPath)}). Desktop crash reporting is ON by default and its ONLY off ` +
      `switch is the app's Settings ▸ Privacy ▸ Diagnostics row, so this bundle would transmit with ` +
      `no way for the user to stop it. The dunbar-app checkout being exported is probably older than ` +
      `its diagnostics work — update ${path.relative(process.cwd(), APP_DIR)} and re-run.`,
  );
}

function main() {
  let envText;
  try {
    envText = fs.readFileSync(ENV_LOCAL, 'utf8');
  } catch {
    fail(
      `no ${path.relative(process.cwd(), ENV_LOCAL)} found. The desktop build needs MINT_API_SECRET ` +
        `there to register friend-update links (see dunbar-app/.env.example). Create it, then re-run.`,
    );
  }
  const secret = secretFromEnvText(envText);
  if (!secret) {
    fail(
      `MINT_API_SECRET is missing or empty in ${path.relative(process.cwd(), ENV_LOCAL)}. Without it ` +
        `the desktop build would ship a dormant bundle that sends dead friend-update links. Set it and ` +
        `re-run.`,
    );
  }

  console.log('[build-web] exporting dunbar-app web bundle with MINT_API_SECRET injected…');
  const result = spawnSync('npx', ['expo', 'export', '--platform', 'web', '--clear'], {
    cwd: APP_DIR,
    stdio: 'inherit',
    env: { ...process.env, MINT_API_SECRET: secret },
  });
  if (result.error) fail(`failed to launch expo export: ${result.error.message}`);
  if (result.status !== 0) fail(`expo export exited with code ${result.status}.`);

  const entryJs = findEntryJs();
  assertSecretBaked(entryJs);
  assertDiagnosticsOptOutPresent(entryJs);
  process.exit(0);
}

const invokedDirectly = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;
if (invokedDirectly) main();
