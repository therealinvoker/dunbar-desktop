# Versioning: one unified product line

Dunbar ships a **single display version number** across mobile and desktop. There is one line, it
only ever goes up, and every release (mobile *or* desktop) advances it. The mobile **OTA runtime
version is decoupled** from this line — it is pinned explicitly and only advances at native mobile
builds (see [OTA runtime vs desktop auto-update](#ota-runtime-vs-desktop-auto-update-decoupled)).

## Single source of truth

The product version lives in **`dunbar-app/app.json` → `expo.version`**. Read the current value there,
not from this document: a number written into prose here goes stale at the next release and nobody
remembers to come back for it. The only concrete versions in this file are in the **dated snapshot**
below, which is explicit about being a point-in-time reading and can therefore be trusted to be what it
says it is.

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

To advance the line, **bump `dunbar-app/app.json` `expo.version`** (the single source of truth). This
is safe on **every** release — desktop-only, JS-only mobile, or native mobile — because the mobile OTA
runtime is pinned separately and no longer moves when `expo.version` moves:

1. Mobile ships that version via OTA update (at the **pinned** `runtimeVersion`) and/or a native build.
2. Desktop derives its version from `app.json` at build time (via `version:sync`), then publishes to
   R2 with a bumped `latest-mac.yml` so `electron-updater` can pick it up.

No other file should carry an independent **display** version. Keep the number moving forward, never
backward. The pinned `runtimeVersion` is the one field allowed to diverge from `expo.version` — see below.

## OTA runtime vs desktop auto-update (decoupled)

Two update mechanisms read versions differently, so we keep them on **separate** fields:

- **`expo.version` — the unified display version.** Advances on **every** release (desktop or mobile),
  monotonic (never backward). Desktop derives its `package.json` version from it via `version:sync`, and
  **desktop auto-update (`electron-updater`)** notifies existing users because it sees a strictly
  increasing version. The mobile footer also shows this value.
- **`runtimeVersion` — an explicit pinned string, independent of `expo.version`.** Mobile OTA
  (EAS Update) matches published updates to installed native builds on this value. It **only advances
  when a native mobile build ships**, at which point it is set to match the then-current `expo.version`.
  Between native builds it stays pinned, so OTA keeps flowing continuously to existing installs no matter
  how many times `expo.version` bumps for desktop releases.

**Policy:** bump `expo.version` freely on every release — it no longer strands mobile, because the OTA
runtime is pinned separately. It is **expected** for `version` and `runtimeVersion` to diverge between
native builds; that divergence is the whole point (desktop advances, mobile OTA keeps flowing at the
pinned runtime). Only touch `runtimeVersion` when you ship a new native mobile build.

### How to ship (cheat-sheet)

- **Desktop-only or JS-only mobile release** → bump `dunbar-app/app.json` `expo.version`; leave
  `runtimeVersion` **pinned**. Ship the mobile change via OTA at the pinned runtime and/or cut a new
  desktop DMG + R2 upload. Existing phones keep receiving OTA; existing desktops get auto-updated.
- **Native mobile build** → bump `expo.version` **and** set `runtimeVersion` to match it, then
  rebuild + resubmit the native app (App Store / Play), and cut a matching desktop release
  (new DMG + R2 upload). Versions re-align at this point.

**Snapshot (2026-08-19):** `expo.version` = `1.5.0` (unified display version; desktop derives from it),
`runtimeVersion` = `1.5.0` — **re-aligned**, because 1.5.0 IS a native mobile build (it adds
`expo-localization`, `expo-store-review` and `@sentry/react-native`). Before it, `expo.version` had
run ahead to `1.4.25` while the runtime stayed pinned at `1.3.1` across many OTAs; the last native
build was **TestFlight build 35 @ appVersion `1.4.13`, runtime `1.3.1`** (`eas build:list`), and every
update on the `production` branch was published at runtime `1.3.1` (`eas update:list`).

**Transition:** every user installed before 1.5.0 is on runtime `1.3.1` and will receive **no further
OTAs** until they install the new binary from the App Store. To keep serving them meanwhile, publish
from a commit that still pins `runtimeVersion: "1.3.1"` (the `ota/fix-forward-1.3.1-safe` branch) —
`scripts/publish-ota.mjs` takes the runtime from committed HEAD, and the `production` channel maps
unconditionally to the `production` branch, so both runtimes coexist there. See `dunbar-app/AGENTS.md`
▸ "Moving `runtimeVersion` strands the old binary".

## Where the version shows up

The **mobile footer displays this version dynamically** via `expo-constants`
(`Constants.expoConfig?.version`), so it always reflects `app.json` without a manual edit.
