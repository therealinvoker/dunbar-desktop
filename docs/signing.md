# macOS code-signing & notarization

This produces a **signed, notarized, Gatekeeper-clean** `Dunbar.dmg` (and `.zip`) with
`electron-builder`. All credentials are read at **build time** from your environment / login
keychain — nothing secret is committed.

> **Where the creds already live on Ryan's build machine.** The notarization creds are stored in
> the git-ignored **`dunbar-desktop/.env.notary`** (Method A: `APPLE_ID` +
> `APPLE_APP_SPECIFIC_PASSWORD` + `APPLE_TEAM_ID`, team `9X293F5QVH`). Source it before building:
> `set -a; . ./.env.notary; set +a`. The signing cert (`Developer ID Application: Ryan Holmes
> (9X293F5QVH)`) is in the login keychain — but a **second** Developer ID cert (Hootsuite) is also
> present, so electron-builder's auto-detect is ambiguous: pin the right one with
> `export CSC_NAME="Ryan Holmes (9X293F5QVH)"` (bare name, no `Developer ID Application:` prefix).
> This must match the installed app's team or Squirrel auto-update rejects the download.
> (`.env.notary` is auto-loaded at **runtime** by `main.js` via `loadLocalEnv`, but the **build**
> reads `process.env` directly, so it must be sourced into the build shell.)

The build config lives in [`electron-builder.cjs`](../electron-builder.cjs) (not in `package.json`).
It enables the **hardened runtime**, applies the entitlements under [`build/`](../build), leaves the
signing identity on auto-detect, and enables notarization **only** when credentials are present
(otherwise it prints a warning and skips notarization so dev/unsigned builds still succeed).

## What gets signed

- App bundle is signed with your **Developer ID Application** certificate (Developer ID
  distribution — **not** the App Store), hardened runtime on, `gatekeeperAssess: false`.
- Entitlements: [`build/entitlements.mac.plist`](../build/entitlements.mac.plist) for the main app,
  [`build/entitlements.mac.inherit.plist`](../build/entitlements.mac.inherit.plist) inherited by the
  Electron helper (renderer / GPU / utility) processes.
- After signing, electron-builder submits the app to Apple's notary service and **staples** the
  ticket, then packages the DMG/ZIP.

### The native `fm-extractor` helper (Apple Intelligence)

`native/fm-helper` builds a small **Swift Mach-O binary**, `fm-extractor`, that wraps Apple's
on-device FoundationModels framework (the Assistant feature's availability probe today; message
extraction later). It is **not** JavaScript, so it can't live in `app.asar`; `electron-builder.cjs`
embeds it via `extraResources` at **`Contents/Resources/fm-helper/fm-extractor`**, and
`lib/fmHelper.js` resolves it there in packaged builds (and at
`native/fm-helper/.build/release/fm-extractor` in dev).

- **Fresh binary every build.** `prepack:mac` / `predist:mac` run `scripts/build-fm-helper.sh`
  (`swift build -c release`) **before** electron-builder packages, so the embedded binary always
  matches the source. Building requires **macOS 26+ and a Swift 6 toolchain** (Xcode) — the same
  machine that produces the notarized build.
- **It must be signed.** electron-builder code-signs nested Mach-O executables it finds under the
  bundle — including this one — with the **same Developer ID + hardened runtime** as the app, which
  is what the notary service and Gatekeeper require for a spawned child executable. No extra config
  is needed beyond the `extraResources` entry; just don't add it to `signIgnore`.
- **Why it can load FoundationModels.** Dunbar spawns `fm-extractor` as a **separate process**, and
  the app bundle already declares `com.apple.security.cs.disable-library-validation`
  (`build/entitlements.mac.plist`), so the helper — signed by the same Team ID — loads the system
  framework without a library-validation rejection.

## One-time setup

1. **Developer ID Application certificate → login keychain.** In Xcode
   (*Settings → Accounts → Manage Certificates → + → Developer ID Application*) or from the Apple
   Developer portal, create/download the **Developer ID Application** cert and double-click the
   `.cer`/`.p12` so it lands in your **login** keychain with its private key. Verify:

   ```sh
   security find-identity -v -p codesigning
   # look for: "Developer ID Application: Your Name (TEAMID)"
   ```

   electron-builder auto-detects this identity — you do **not** need to set anything for signing.
   (CI/headless alternative: export a `.p12` and pass it via `CSC_LINK` + `CSC_KEY_PASSWORD`, or
   pin the name with `CSC_NAME`.)

2. **Find your Team ID.** The 10-character ID in parentheses above, or at
   <https://developer.apple.com/account> → *Membership details*. This is `APPLE_TEAM_ID`.

3. **Pick ONE notarization credential method:**

   **A) Apple ID + app-specific password (simplest)**
   - Create an app-specific password at <https://account.apple.com> → *Sign-In and Security →
     App-Specific Passwords*.
   - Env vars:
     ```sh
     export APPLE_ID="you@example.com"
     export APPLE_APP_SPECIFIC_PASSWORD="abcd-efgh-ijkl-mnop"
     export APPLE_TEAM_ID="XXXXXXXXXX"
     ```

   **B) App Store Connect API key (best for CI)**
   - In App Store Connect → *Users and Access → Integrations → App Store Connect API*, create a key
     with the *Developer* role and download the `AuthKey_XXXXXXXXXX.p8` (downloadable once).
   - Env vars:
     ```sh
     export APPLE_API_KEY="/absolute/path/to/AuthKey_XXXXXXXXXX.p8"
     export APPLE_API_KEY_ID="XXXXXXXXXX"          # the key's Key ID
     export APPLE_API_ISSUER="xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"  # Issuer ID (UUID)
     ```

   If **both** method A and B env vars are set, the Apple ID method (A) wins.

## Environment variables reference

| Purpose | Variable | Required | Notes |
| --- | --- | --- | --- |
| Signing identity | *(none)* | — | Auto-detected from login keychain (Developer ID Application). |
| Signing override | `CSC_NAME` | optional | **Bare** identity name only, e.g. `Ryan Holmes (TEAMID)` — electron-builder **rejects** the `Developer ID Application:` prefix. |
| Signing override | `CSC_LINK` / `CSC_KEY_PASSWORD` | optional | `.p12` path (or base64) + its password, for CI. |
| Notarize (A) | `APPLE_ID` | method A | Apple ID email. |
| Notarize (A) | `APPLE_APP_SPECIFIC_PASSWORD` | method A | App-specific password. |
| Notarize (A) | `APPLE_TEAM_ID` | method A | 10-char Team ID. |
| Notarize (B) | `APPLE_API_KEY` | method B | Absolute path to the `.p8` key file. |
| Notarize (B) | `APPLE_API_KEY_ID` | method B | Key ID. |
| Notarize (B) | `APPLE_API_ISSUER` | method B | Issuer ID (UUID). |

## Build the signed DMG

```sh
cd dunbar-desktop

# 1. Rebuild the native module (better-sqlite3) for Electron's ABI.
npm run rebuild

# 2. Produce the embedded web UI that gets bundled via extraResources.
(cd ../dunbar-app && npx expo export --platform web)

# 3. Set your notarization creds. On Ryan's machine they're already in .env.notary — just source it
#    and pin the signing identity (two Developer ID certs are in the keychain):
set -a; . ./.env.notary; set +a
export CSC_NAME="Ryan Holmes (9X293F5QVH)"
#    (or set them by hand — method A shown; or use method B)
#    export APPLE_ID="you@example.com"
#    export APPLE_APP_SPECIFIC_PASSWORD="abcd-efgh-ijkl-mnop"
#    export APPLE_TEAM_ID="9X293F5QVH"

# 4. Sign + notarize + staple + package. `predist:mac` first rebuilds the native fm-extractor helper
#    (swift build -c release) so a fresh, source-matching binary is embedded + signed.
npm run dist:mac
```

> The native `fm-extractor` helper (step: `predist:mac` → `scripts/build-fm-helper.sh`) needs a
> **Swift 6 toolchain on macOS 26+**. Build the DMG on that machine so the embedded binary compiles,
> signs, and notarizes alongside the app. You can pre-build/verify it in isolation with
> `npm run build:fm-helper` (prints the binary path) and
> `native/fm-helper/.build/release/fm-extractor --availability` (prints availability JSON).

Outputs land in `dist/` (`Dunbar-<version>-arm64.dmg`, `Dunbar-<version>-arm64-mac.zip`, plus the
signed `mac-arm64/Dunbar.app`).

> The `../dunbar-app/dist` export (step 2) is bundled to `Contents/Resources/dunbar-app/dist`. If
> you skip it, the app still packages but the embedded web view has nothing to serve.

## Verify the result

```sh
# Signature + hardened runtime + Developer ID
codesign -dv --verbose=4 "dist/mac-arm64/Dunbar.app"
codesign --verify --deep --strict --verbose=2 "dist/mac-arm64/Dunbar.app"

# Notarization ticket is stapled
xcrun stapler validate "dist/mac-arm64/Dunbar.app"
xcrun stapler validate "dist/Dunbar-<version>-arm64.dmg"

# Gatekeeper accepts it
spctl -a -vvv --type exec "dist/mac-arm64/Dunbar.app"
# expected: ... accepted / source=Notarized Developer ID

# The nested Apple Intelligence helper is embedded, signed (Developer ID + hardened runtime), and runs.
ls "dist/mac-arm64/Dunbar.app/Contents/Resources/fm-helper/fm-extractor"
codesign -dv --verbose=4 "dist/mac-arm64/Dunbar.app/Contents/Resources/fm-helper/fm-extractor"
# expected: Authority=Developer ID Application: … and flags=…(runtime) on the helper too
codesign --verify --strict --verbose=2 "dist/mac-arm64/Dunbar.app/Contents/Resources/fm-helper/fm-extractor"
```

## Publish to the auto-update feed (the manual R2 upload)

`dist:mac` does **not** publish (no `--publish`). To make `electron-updater` see the new version you
must hand-upload **four** files from `dist/` to the R2 bucket `dunbar-downloads` (served at
`https://thedunbar.app/downloads/`, `Cache-Control: no-cache`). Uploading only the DMG is the #1
reason "the app won't update" — the updater reads `latest-mac.yml` + the `-mac.zip`, not the DMG.

```sh
cd dunbar-desktop/dist
V=1.5.1   # match package.json / app.json

# 1) update feed (what electron-updater fetches): yml + zip + blockmap — keep these exact names
npx wrangler r2 object put dunbar-downloads/latest-mac.yml            --file latest-mac.yml            --remote --content-type text/yaml
npx wrangler r2 object put "dunbar-downloads/Dunbar-$V-arm64-mac.zip" --file "Dunbar-$V-arm64-mac.zip" --remote --content-type application/zip
npx wrangler r2 object put "dunbar-downloads/Dunbar-$V-arm64-mac.zip.blockmap" --file "Dunbar-$V-arm64-mac.zip.blockmap" --remote --content-type application/octet-stream

# 2) fresh-install download for the website — MUST be renamed to Dunbar.dmg
npx wrangler r2 object put dunbar-downloads/Dunbar.dmg --file "Dunbar-$V-arm64.dmg" --remote --content-type application/x-apple-diskimage
```

Verify the feed advanced: `curl -s https://thedunbar.app/downloads/latest-mac.yml` should show the
new `version:`. The running app checks on launch, on window-focus (debounced 1h), and every 6h.

## Dev / unsigned builds (no creds needed)

```sh
npm run pack:mac   # electron-builder --dir : packages an unsigned .app, no notarization
```

With no `APPLE_*` creds in the environment, `dist:mac` also still runs — electron-builder skips
signing when it can't find a Developer ID cert, and this config skips notarization with a warning.

## The native `contacts-writer` helper (Contacts write-back)

`native/contacts-writer` builds a small **Swift Mach-O binary**, `contacts-writer`, that wraps Apple's
`Contacts.framework` (`CNContactStore` + `CNSaveRequest`) so Dunbar can push a user's manual
name/phone/email/address edits back onto the matching card. It is spawned as a separate process by
`lib/contactsWrite.js`. Packaging is the same story as `fm-extractor`: `electron-builder.cjs` embeds it
via `extraResources` at **`Contents/Resources/contacts-writer/contacts-writer`** and code-signs the
nested Mach-O — but with [`build/entitlements.mac.inherit.plist`](../build/entitlements.mac.inherit.plist)
(which carries `com.apple.security.personal-information.addressbook`), **not** the root entitlements.
The app Info.plist gets `NSContactsUsageDescription` via `mac.extendInfo` in `electron-builder.cjs`.

`scripts/build-contacts-writer.sh` builds + adhoc-signs the dev binary and embeds the usage string via a
linked `__TEXT,__info_plist` section. Verify it in isolation:

```sh
npm run build:contacts-writer            # prints the binary path; exits 0 on a bound signature
BIN=native/contacts-writer/.build/release/contacts-writer
codesign -dvvv "$BIN" 2>&1 | grep 'Info.plist entries='   # expect: Info.plist entries=2
otool -s __TEXT __info_plist "$BIN" | head              # the section is present in the Mach-O
```

### The Contacts prompt in `npm start` (dev): TCC "responsible process" + the disclaim fix

macOS TCC does not attribute a Contacts request to the process that makes the call; it attributes it to
the process tree's **responsible process** — normally the top-level app that started the tree. Two facts
about `npm start` dev make the naive setup fail:

1. The helper is spawned as a child of Electron (`child_process.spawn`, no responsibility disclaim), so
   it inherits Electron's TCC responsibility.
2. Electron itself is launched as a **child of the terminal/IDE** (`electron .`), so it inherits *that*
   app's responsibility rather than becoming its own root. The Contacts request therefore ends up
   attributed to the terminal/IDE — which usually has **no `NSContactsUsageDescription`** or is already
   **denied** Contacts — and `CNContactStore.requestAccess` returns `.denied` **instantly with no
   prompt** (`CNErrorDomain` code `100`). Re-signing Electron's Info.plist/entitlements does nothing,
   because Electron is not the responsibility root here.

**Fix (automatic, code-level — no manual dev step):** in DEV, `lib/contactsWrite.js` spawns the helper
with `DUNBAR_CW_DISCLAIM=1`. On startup the helper re-execs itself calling the libSystem private
`responsibility_spawnattrs_setdisclaim(...)` (with `POSIX_SPAWN_SETEXEC`, so same pid/fds), which makes
it its **own** TCC responsibility root. TCC then attributes the request to the helper's own **stable**
code identity (path `…/contacts-writer`, adhoc, with the bound `NSContactsUsageDescription` +
`com.apple.security.personal-information.addressbook` entitlement), and the prompt appears. The
**packaged** app deliberately does *not* set the env var (`isPackaged()` is true), so the helper keeps
inheriting `Dunbar.app` — a real LaunchServices-launched responsibility root with the usage string —
which is the correct, already-working path (and keeps the grant listed under "Dunbar" in System
Settings). The disclaim symbol is only *called* in dev; it's harmless for a Developer-ID + notarized
build (this is not App Store).

So in dev you just:

```sh
npm start
# Settings → turn ON "Let Dunbar update my Contacts" → the Contacts prompt appears
# (attributed to "contacts-writer"). Click OK. Edits then sync to the matching Mac Contacts card.
```

The grant is keyed to the helper's stable path/cdhash, so it persists across rebuilds. If you ever need
to re-trigger the prompt (e.g. after denying), reset it:

```sh
tccutil reset AddressBook            # clears Contacts grants for all clients, or:
tccutil reset AddressBook com.dunbar.desktop.contacts-writer
```

**Alternative — run the packaged app:**

```sh
npm run pack:mac
open dist/mac-arm64/Dunbar.app   # prompt appears attributed to "Dunbar"
```
