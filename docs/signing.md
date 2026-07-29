# macOS code-signing & notarization

This produces a **signed, notarized, Gatekeeper-clean** `Dunbar.dmg` (and `.zip`) with
`electron-builder`. All credentials are read at **build time** from your environment / login
keychain — nothing secret is committed.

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
| Signing override | `CSC_NAME` | optional | Exact identity name, e.g. `Developer ID Application: … (TEAMID)`. |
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

# 3. Set your notarization creds (method A shown; or use method B).
export APPLE_ID="you@example.com"
export APPLE_APP_SPECIFIC_PASSWORD="abcd-efgh-ijkl-mnop"
export APPLE_TEAM_ID="XXXXXXXXXX"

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

## Dev / unsigned builds (no creds needed)

```sh
npm run pack:mac   # electron-builder --dir : packages an unsigned .app, no notarization
```

With no `APPLE_*` creds in the environment, `dist:mac` also still runs — electron-builder skips
signing when it can't find a Developer ID cert, and this config skips notarization with a warning.
