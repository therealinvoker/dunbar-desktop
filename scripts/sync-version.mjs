// Sync (or verify) the desktop package.json version against the single source of truth:
// the mobile app's version in ../dunbar-app/app.json (expo.version).
//
// The product ships a UNIFIED version line across mobile + desktop. The mobile app owns the
// number; the Electron shell DERIVES it so it can never drift again. See docs/versioning.md.
//
// Usage:
//   node scripts/sync-version.mjs           # write app version into package.json (default mode)
//   node scripts/sync-version.mjs --check   # verify only; non-zero exit if they mismatch (build gate)
//
// The desktop build already relies on the sibling ../dunbar-app checkout (theme gen, expo export),
// so reading ../dunbar-app/app.json is consistent. If the sibling or field is missing we exit
// non-zero with a clear error rather than silently defaulting.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const APP_JSON = path.join(__dirname, '..', '..', 'dunbar-app', 'app.json');
const PKG_JSON = path.join(__dirname, '..', 'package.json');

function fail(message) {
  console.error(`[sync-version] ERROR: ${message}`);
  process.exit(1);
}

function readAppVersion() {
  if (!fs.existsSync(APP_JSON)) {
    fail(
      `source-of-truth not found at ${APP_JSON} — is dunbar-app a sibling checkout? ` +
        `Expected ../dunbar-app next to dunbar-desktop.`,
    );
  }
  let raw;
  try {
    raw = fs.readFileSync(APP_JSON, 'utf8');
  } catch (err) {
    fail(`could not read ${APP_JSON}: ${err.message}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    fail(`could not parse ${APP_JSON} as JSON: ${err.message}`);
  }
  const version = parsed?.expo?.version;
  if (typeof version !== 'string' || version.trim() === '') {
    fail(`expo.version missing or not a string in ${APP_JSON} — cannot derive desktop version.`);
  }
  return version.trim();
}

function readPkg() {
  let raw;
  try {
    raw = fs.readFileSync(PKG_JSON, 'utf8');
  } catch (err) {
    fail(`could not read ${PKG_JSON}: ${err.message}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    fail(`could not parse ${PKG_JSON} as JSON: ${err.message}`);
  }
  return { raw, parsed };
}

function main() {
  const checkOnly = process.argv.includes('--check');
  const appVersion = readAppVersion();
  const { raw, parsed } = readPkg();
  const currentVersion = parsed.version;

  if (checkOnly) {
    if (currentVersion === appVersion) {
      console.log(`[sync-version] OK: desktop version ${currentVersion} matches app version ${appVersion}.`);
      process.exit(0);
    }
    console.error(
      `[sync-version] MISMATCH: desktop package.json version is ${currentVersion} ` +
        `but source-of-truth (dunbar-app app.json) is ${appVersion}. ` +
        `Run \`npm run version:sync\` (or fix dunbar-app) before building.`,
    );
    process.exit(1);
  }

  if (currentVersion === appVersion) {
    console.log(`[sync-version] already aligned at ${appVersion} — no change.`);
    process.exit(0);
  }

  // Preserve the original file's indentation and trailing newline as much as reasonable by
  // replacing only the version string value, rather than re-serializing the whole object.
  const versionLine = /("version"\s*:\s*")([^"]*)(")/;
  if (!versionLine.test(raw)) {
    fail(`could not locate the "version" field in ${PKG_JSON} to update.`);
  }
  const updated = raw.replace(versionLine, `$1${appVersion}$3`);
  fs.writeFileSync(PKG_JSON, updated);
  console.log(`[sync-version] desktop version ${currentVersion} → ${appVersion} (from dunbar-app app.json).`);
  process.exit(0);
}

main();
