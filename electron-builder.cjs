// electron-builder configuration (CommonJS).
//
// electron-builder auto-discovers `electron-builder.{yml,json,js,cjs,ts,...}` in the project
// root, so this file replaces the old `build` block in package.json. (If a `build` key exists in
// package.json it WINS over this file, so it must stay removed.)
//
// It exists as JS (not JSON) purely so macOS notarization credentials can be read from the
// environment at build time — nothing secret is ever committed. Signing identity and notarization
// creds are all supplied via env vars / the login keychain when a real `dist:mac` build is run.
//
// Credential env vars (see docs/signing.md):
//   Signing identity (Developer ID Application) — auto-detected from the login keychain, or
//     overridden with CSC_NAME / CSC_LINK + CSC_KEY_PASSWORD (read natively by electron-builder).
//   Notarization, either method:
//     • Apple ID:       APPLE_ID, APPLE_APP_SPECIFIC_PASSWORD, APPLE_TEAM_ID
//     • App Store API:  APPLE_API_KEY (path to .p8), APPLE_API_KEY_ID, APPLE_API_ISSUER
//
// With no notarization creds present this config sets `mac.notarize = false` and prints a warning,
// so unsigned/dev builds (`npm run pack:mac`, or `dist:mac` on a machine without creds) still
// succeed — they're just signed-only or unsigned, never notarized.

const fs = require('node:fs');
const path = require('node:path');

const env = process.env;

// The native MLX runner (native/mlx-runner → mlx-runner) is embedded next to fm-extractor ONLY when
// it has been built. mlx-swift is a heavy, timeboxed build; keeping this conditional means `dist:mac`
// still succeeds before the runner exists, and lib/modelProviders/mlx.js degrades to a clear,
// tested "runner-missing" seam at runtime until the binary ships.
//
// scripts/build-mlx-runner.sh stages the binary AND its required resource bundles (chiefly
// mlx-swift_Cmlx.bundle, which holds default.metallib) into native/mlx-runner/dist/. The whole
// directory ships together so MLX finds the Metal library relative to the executable.
const MLX_RUNNER_DIR = path.join(__dirname, 'native', 'mlx-runner', 'dist');
const hasMlxRunner = (() => {
  try {
    return fs.existsSync(path.join(MLX_RUNNER_DIR, 'mlx-runner'));
  } catch {
    return false;
  }
})();

// Native Contacts WRITE helper (native/contacts-writer → contacts-writer). Built by
// scripts/build-contacts-writer.sh and embedded next to the other native helpers ONLY when present, so
// packaging never fails before it is built (same conditional-spread story as the MLX runner). It is a
// Mach-O binary, so it MUST live OUTSIDE app.asar (extraResources); lib/contactsWrite.js resolves it
// via process.resourcesPath. electron-builder code-signs the nested Mach-O with the app's Developer ID.
const CONTACTS_WRITER_BIN = path.join(__dirname, 'native', 'contacts-writer', '.build', 'release', 'contacts-writer');
const hasContactsWriter = (() => {
  try {
    return fs.existsSync(CONTACTS_WRITER_BIN);
  } catch {
    return false;
  }
})();

const hasApiKeyCreds = Boolean(env.APPLE_API_KEY && env.APPLE_API_KEY_ID && env.APPLE_API_ISSUER);
const hasAppleIdCreds = Boolean(env.APPLE_ID && env.APPLE_APP_SPECIFIC_PASSWORD && env.APPLE_TEAM_ID);

// Customer-facing release notes for THIS build. `predist:mac`/`prepack:mac` run
// scripts/gen-release-notes.mjs first, which writes release-notes/generated.json (a curated
// override wins; otherwise the notes are auto-drafted from conventional commits). We read the
// precomputed `notesText` here and hand it to electron-builder as `releaseInfo.releaseNotes`, which
// lands verbatim in latest-mac.yml → reaches electron-updater as `UpdateInfo.releaseNotes` → is
// shown in the "A Dunbar update is ready" dialog. Absent/empty is fine: the dialog just shows the
// plain restart message, exactly as it did before this feature.
const GENERATED_NOTES = path.join(__dirname, 'release-notes', 'generated.json');
function resolveReleaseNotes() {
  try {
    if (!fs.existsSync(GENERATED_NOTES)) return '';
    const parsed = JSON.parse(fs.readFileSync(GENERATED_NOTES, 'utf8'));
    return typeof parsed.notesText === 'string' ? parsed.notesText.trim() : '';
  } catch (err) {
    // eslint-disable-next-line no-console
    console.warn(`[electron-builder] could not read ${GENERATED_NOTES}: ${err.message}. Shipping without releaseNotes.`);
    return '';
  }
}
const releaseNotes = resolveReleaseNotes();

/**
 * Resolve the electron-builder `mac.notarize` option from whatever credentials are in the
 * environment. electron-builder itself reads the individual APPLE_* vars when notarize is enabled;
 * we only decide *whether* to enable it (and pick the Team ID for the Apple ID method) so the
 * behaviour is explicit and greppable rather than hidden in electron-builder internals.
 */
function resolveNotarize() {
  if (hasApiKeyCreds) {
    // App Store Connect API key: electron-builder reads APPLE_API_KEY / _KEY_ID / _ISSUER from env.
    return true;
  }
  if (hasAppleIdCreds) {
    // Apple ID + app-specific password: Team ID comes from APPLE_TEAM_ID.
    return { teamId: env.APPLE_TEAM_ID };
  }
  // eslint-disable-next-line no-console
  console.warn(
    '[electron-builder] No notarization credentials found in env ' +
      '(need APPLE_ID + APPLE_APP_SPECIFIC_PASSWORD + APPLE_TEAM_ID, or ' +
      'APPLE_API_KEY + APPLE_API_KEY_ID + APPLE_API_ISSUER). ' +
      'Skipping notarization — the build will NOT be notarized. See docs/signing.md.',
  );
  return false;
}

/** @type {import('electron-builder').Configuration} */
module.exports = {
  appId: 'com.dunbar.desktop',
  productName: 'Dunbar',
  copyright: 'Copyright © Dunbar',
  // Custom URL scheme (deep linking). electron-builder writes this into the PACKAGED app's Info.plist
  // as CFBundleURLTypes, so macOS routes `dunbar://…` links to Dunbar (e.g. the website's
  // circle-invite handoff → dunbar://circle-invite?token=<token>). This is the packaged half; the
  // runtime `app.setAsDefaultProtocolClient('dunbar')` in main.js is the dev/complementary half. Only
  // affects scheme registration — it does NOT touch signing/notarization.
  protocols: [
    {
      name: 'Dunbar Deep Link',
      schemes: ['dunbar'],
    },
  ],
  // Auto-update feed (electron-updater "generic" provider). This does two things at build time:
  //   1. bakes `app-update.yml` into the packaged app (Contents/Resources) so the shipped binary
  //      knows where to look for updates, and
  //   2. emits `latest-mac.yml` (+ the `-mac.zip` and `.blockmap`) into the output dir.
  // The URL is the SAME base the current DMG is already served from — the Cloudflare Worker streams
  // `https://thedunbar.app/downloads/*` out of the `dunbar-downloads` R2 bucket with
  // `Cache-Control: public, no-cache` (see dunbar-website/src/index.js). So `latest-mac.yml`, the
  // `Dunbar-<version>-*-mac.zip`, and its `.blockmap` MUST all be uploaded to that same base for the
  // updater to resolve them. Nothing is published from here (no `--publish`); artifacts are produced
  // locally and uploaded to R2 by hand.
  publish: [
    {
      provider: 'generic',
      url: 'https://thedunbar.app/downloads/',
    },
  ],
  // Customer-facing "what's new" for this version. electron-builder writes this into the update
  // metadata (latest-mac.yml), so electron-updater surfaces it as UpdateInfo.releaseNotes and the
  // desktop update dialog can show it. Only set when we actually generated notes (see above).
  ...(releaseNotes ? { releaseInfo: { releaseNotes } } : {}),
  directories: {
    output: 'dist',
    buildResources: 'assets',
  },
  files: [
    'main.js',
    'preload.js',
    'preload-app.js',
    'lib/**/*',
    // Bundled MCP stdio↔HTTP bridge (bin/dunbar-mcp-bridge.js). Packed into app.asar and covered by
    // the app's code signature; Claude Desktop launches it via the Dunbar binary as Node
    // (ELECTRON_RUN_AS_NODE=1), which keeps asar support so it resolves the bundled MCP SDK.
    'bin/**/*',
    'renderer/**/*',
    'scripts/**/*',
    'assets/**/*',
    // Bundled release-notes fallback (release-notes/generated.json): main.js reads it to show
    // "what's new" if a feed ever lacks releaseNotes. Only the generated JSON ships — the curated
    // <version>.md sources and README stay out of the packaged app.
    'release-notes/generated.json',
    '!**/*.test.js',
    '!test/**',
  ],
  extraResources: [
    {
      from: '../dunbar-app/dist',
      to: 'dunbar-app/dist',
    },
    {
      // Native Apple Intelligence helper (native/fm-helper → fm-extractor). It is a Mach-O binary, so
      // it MUST live OUTSIDE app.asar (asar can't hold an executable) — extraResources places it at
      // Contents/Resources/fm-helper/fm-extractor, which lib/fmHelper.js resolves via
      // process.resourcesPath. The `prepack:mac` / `predist:mac` hooks run scripts/build-fm-helper.sh
      // first so a FRESH release binary is embedded on every packaged build.
      //
      // SIGNING: electron-builder code-signs nested Mach-O files it finds under the bundle (this one
      // included) with the same Developer ID + hardened runtime as the app, so the notary service
      // accepts it and Gatekeeper runs it. The app already ships `com.apple.security.cs.disable-
      // library-validation` (build/entitlements.mac.plist), which lets the separately-spawned helper
      // load the system FoundationModels framework. See docs/signing.md for verification steps.
      from: 'native/fm-helper/.build/release/fm-extractor',
      to: 'fm-helper/fm-extractor',
    },
    // Native MLX runner (native/mlx-runner → mlx-runner) for the 'mlx' provider. Same nested-Mach-O
    // signing story as fm-extractor. Included ONLY when built (see hasMlxRunner above) so packaging
    // never fails on a missing timeboxed binary. Spread so it contributes zero entries when absent.
    // The ENTIRE staged dist/ dir is copied (binary + mlx-swift_Cmlx.bundle + swift-transformers_Hub
    // .bundle) into Contents/Resources/mlx-runner/, so default.metallib sits next to the executable
    // and electron-builder signs the nested Mach-O binary with the app's Developer ID.
    ...(hasMlxRunner
      ? [{
        from: 'native/mlx-runner/dist',
        to: 'mlx-runner',
      }]
      : []),
    // Native Contacts WRITE helper → Contents/Resources/contacts-writer/contacts-writer. Included ONLY
    // when built (see hasContactsWriter) so packaging never fails on a missing binary. Spread so it
    // contributes zero entries when absent. electron-builder signs the nested Mach-O with the app cert
    // (Developer ID + hardened runtime) using `entitlementsInherit` (build/entitlements.mac.inherit.plist)
    // — NOT the root `entitlements` — so that inherit plist MUST carry
    // `com.apple.security.personal-information.addressbook` for the packaged helper to be allowed to
    // request Contacts under the hardened runtime (it now does). The usage string comes from the app
    // Info.plist (extendInfo below) + the helper's own linked __info_plist section.
    ...(hasContactsWriter
      ? [{
        from: 'native/contacts-writer/.build/release/contacts-writer',
        to: 'contacts-writer/contacts-writer',
      }]
      : []),
  ],
  mac: {
    category: 'public.app-category.productivity',
    icon: 'assets/icon.icns',
    target: ['dmg', 'zip'],
    // Contacts write-back (Phase B step 1): the macOS Contacts permission prompt requires a usage
    // string in the app's Info.plist. electron-builder merges `extendInfo` into the packaged
    // Info.plist. (The spawned `contacts-writer` helper also embeds its own NSContactsUsageDescription
    // via a linked __info_plist section — see scripts/build-contacts-writer.sh.)
    extendInfo: {
      NSContactsUsageDescription:
        'Dunbar updates the name, phone, and email you edited in Dunbar on the matching card in your Contacts. This is off by default and only affects contacts you’ve edited in Dunbar.',
    },
    // Developer ID (not App Store): hardened runtime + entitlements, no provisioning profile.
    hardenedRuntime: true,
    gatekeeperAssess: false,
    // identity intentionally left unset -> electron-builder auto-detects the "Developer ID
    // Application" cert from the login keychain (override via CSC_NAME / CSC_LINK env vars).
    entitlements: 'build/entitlements.mac.plist',
    entitlementsInherit: 'build/entitlements.mac.inherit.plist',
    notarize: resolveNotarize(),
  },
};
