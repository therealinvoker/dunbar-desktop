# Versioning: one unified product line

Dunbar ships a **single version number** across mobile and desktop. There is one line, it only
ever goes up, and every release (mobile *or* desktop) advances it.

## Single source of truth

The product version lives in **`dunbar-app/app.json` → `expo.version`** (currently `1.3.1`).

- The mobile app owns this number.
- The desktop `dunbar-desktop/package.json` `version` is **derived** from it automatically.
- **Never hand-edit `dunbar-desktop/package.json` version.** It is stamped by the sync script and
  overwritten on every build.

## How the desktop stays aligned

`scripts/sync-version.mjs` reads `../dunbar-app/app.json` (the sibling checkout the desktop build
already depends on) and:

- **default mode** (`npm run version:sync`) — writes the app version into `package.json` and logs
  `old → new`.
- **`--check` mode** (`npm run version:check`) — verifies only; exits non-zero if the two versions
  disagree. This is the **build gate**.

Both `predist:mac` and `prepack:mac` run `version:sync` before `electron-builder`, so every packaged
build stamps and verifies alignment. If the sibling `../dunbar-app` checkout or `expo.version` is
missing, the script exits non-zero with a clear error rather than silently defaulting — the build
fails loudly instead of shipping a drifted version.

## Monotonic-increase constraint (why downgrades are forbidden)

Desktop auto-updates run through **`electron-updater`, which only updates *upward***. If a published
build has a **lower** version than what a user already has, their app will not update to it — and a
version that goes backwards can strand users on a broken or stale release. Therefore the shared line
must **only ever increase**. (The one-time realignment from desktop `0.2.1` → `1.3.1` is an
increase, so the updater treats it as a normal upgrade.)

## Cutting a release

To advance the line, **bump `dunbar-app/app.json` `expo.version`** (the single source of truth):

1. Mobile ships that version via OTA update and/or a native build.
2. Desktop derives its version from `app.json` at build time (via `version:sync`), then publishes to
   R2 with a bumped `latest-mac.yml` so `electron-updater` can pick it up.

No other file should carry an independent version. Keep the number moving forward, never backward.

## Where the version shows up

The **mobile footer displays this version dynamically** via `expo-constants`
(`Constants.expoConfig?.version`), so it always reflects `app.json` without a manual edit.
