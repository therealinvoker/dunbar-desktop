// Anti-staleness build gate for the embedded Expo Web export.
//
// WHY THIS EXISTS: the packaged desktop bundles the sibling app's Expo Web export
// (../dunbar-app/dist) via electron-builder `extraResources`. That dist is gitignored and produced
// out-of-band, so packaging historically embedded WHATEVER happened to be sitting in dist/ — which
// is exactly how a 1.4.2 desktop build shipped a stale 1.3.1 web bundle (its embedded manifest still
// read "version":"1.3.1"). This script FAILS the build (exit 1) unless the freshly-exported dist's
// embedded manifest version matches the desktop package.json version, so a stale/missing export can
// never silently ship again. It runs right after `build:web` (expo export) in prepack:mac/predist:mac.
//
// It also sanity-checks that the export preserved the maplibre workers and the key routes, since a
// broken/partial export would otherwise package cleanly.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const PKG_JSON = path.join(__dirname, '..', 'package.json');
const DIST_DIR = path.join(__dirname, '..', '..', 'dunbar-app', 'dist');
const JS_WEB_DIR = path.join(DIST_DIR, '_expo', 'static', 'js', 'web');

// Files the export MUST preserve. maplibre workers back the Where map; the routes are core screens.
const REQUIRED_FILES = [
  'maplibre-gl-worker.mjs',
  'maplibre-gl-shared.mjs',
  'where.html',
  'circles.html',
  'request-info.html',
];

// The runtimeVersion is pinned so mobile OTA keeps flowing to existing native builds (see
// docs/versioning.md). Not a hard failure here (a native build may legitimately advance it), but we
// surface it loudly so a desktop release can't silently strand mobile.
const EXPECTED_RUNTIME_VERSION = '1.3.1';

function fail(message) {
  console.error(`[verify-dist-version] ERROR: ${message}`);
  process.exit(1);
}

function readPkgVersion() {
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(PKG_JSON, 'utf8'));
  } catch (err) {
    fail(`could not read/parse ${PKG_JSON}: ${err.message}`);
  }
  const v = parsed?.version;
  if (typeof v !== 'string' || v.trim() === '') {
    fail(`no usable "version" in ${PKG_JSON}.`);
  }
  return v.trim();
}

function findEntryJs() {
  if (!fs.existsSync(DIST_DIR)) {
    fail(
      `no export found at ${DIST_DIR}. The packaging pipeline must run \`build:web\` ` +
        `(npx expo export --platform web) before this guard.`,
    );
  }
  if (!fs.existsSync(JS_WEB_DIR)) {
    fail(`expected web JS dir missing: ${JS_WEB_DIR} — the export looks incomplete.`);
  }
  const entries = fs.readdirSync(JS_WEB_DIR).filter((f) => /^entry-.*\.js$/.test(f));
  if (entries.length === 0) {
    fail(`no entry-*.js bundle in ${JS_WEB_DIR} — the export looks incomplete.`);
  }
  if (entries.length > 1) {
    // Multiple entry bundles usually means a dirty/merged dist; refuse to guess which is authoritative.
    fail(`expected exactly one entry-*.js in ${JS_WEB_DIR}, found ${entries.length}: ${entries.join(', ')}`);
  }
  return path.join(JS_WEB_DIR, entries[0]);
}

// The Expo manifest is baked into the entry bundle as an ESCAPED JSON string, e.g.
//   ...version\":\"1.4.2\",\"runtimeVersion\":\"1.3.1\",\"updates\"...
// so we tolerate an optional backslash before each quote (\\? in this source = one optional literal
// backslash). We anchor on `version":"<semver>","runtimeVersion":"..."` — a sequence distinctive
// enough that it only matches the expoConfig manifest.
function extractManifestVersions(entryJsPath) {
  const js = fs.readFileSync(entryJsPath, 'utf8');
  const re = /version\\?"\s*:\s*\\?"(\d+\.\d+\.\d+)\\?"\s*,\s*\\?"runtimeVersion\\?"\s*:\s*\\?"([^"\\]+)/;
  const m = js.match(re);
  if (!m) {
    fail(
      `could not locate the embedded manifest version in ${path.basename(entryJsPath)}. ` +
        `The export format may have changed — inspect the bundle and update the guard.`,
    );
  }
  return { version: m[1], runtimeVersion: m[2] };
}

function checkRequiredFiles() {
  const missing = REQUIRED_FILES.filter((f) => !fs.existsSync(path.join(DIST_DIR, f)));
  if (missing.length > 0) {
    fail(`export is missing required file(s): ${missing.join(', ')} — the export did not preserve them.`);
  }
}

function main() {
  const pkgVersion = readPkgVersion();
  const entryJs = findEntryJs();
  const { version, runtimeVersion } = extractManifestVersions(entryJs);

  if (version !== pkgVersion) {
    fail(
      `STALE DIST: embedded Expo web manifest version is ${version} but desktop package.json is ` +
        `${pkgVersion}. The packaged app would ship the wrong app JS (this is the 1.4.2→1.3.1 bug). ` +
        `Re-run \`npm run build:web\` (expo export) so the fresh export matches ${pkgVersion}.`,
    );
  }

  checkRequiredFiles();

  if (runtimeVersion !== EXPECTED_RUNTIME_VERSION) {
    console.warn(
      `[verify-dist-version] WARNING: embedded runtimeVersion is ${runtimeVersion}, expected ` +
        `${EXPECTED_RUNTIME_VERSION} (pinned for mobile OTA). If you did NOT ship a new native mobile ` +
        `build, this will strand existing phones — see docs/versioning.md.`,
    );
  }

  console.log(
    `[verify-dist-version] OK: embedded dist version ${version} matches desktop ${pkgVersion} ` +
      `(runtimeVersion ${runtimeVersion}); maplibre workers + where/circles/request-info routes present.`,
  );
  process.exit(0);
}

main();
