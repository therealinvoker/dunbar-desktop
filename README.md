# Dunbar Desktop (Phase 2)

Dunbar for Mac. The iPhone app and the importer live in their own repos:

- **iPhone:** [dunbar-app](https://github.com/therealinvoker/dunbar-app)
- **Importer:** [dunbar-helper](https://github.com/therealinvoker/dunbar-helper)

An Electron GUI for the Dunbar Messages Helper. Pick your local message sources (and Instagram /
Facebook data archives), merge per-person message frequency, and hand the result off to your phone
by scanning a **QR shown in the window** — all on your Mac, over your local Wi-Fi only.

It reuses the tested [`dunbar-helper`](https://github.com/therealinvoker/dunbar-helper) modules (it does **not** reimplement any of
the reading / parse / merge / serve logic) and wires them into a desktop window. Runs **unsigned**
via `npm start` (signing/notarization is Phase 3).

## What it does

- **Sources checklist:**
  - **iMessage / SMS** and **WhatsApp** read a local database now (Phase 1).
  - **Instagram** and **Facebook** merge from a Meta **“Download Your Information”** archive
    (Phase 2). Each row offers two actions:
    - **I have the ZIP** — pick the downloaded `.zip` (or an already-unzipped folder); it's parsed
      immediately and the row shows e.g. `214 people from archive`.
    - **Request my data** — opens the platform's Accounts Center DYI page in your browser
      (Instagram: `accountscenter.instagram.com/info_and_permissions/dyi/`, Facebook:
      `accountscenter.facebook.com/info_and_permissions/dyi/`). Choose **Messages**, format **JSON**,
      request; it arrives by email in a few hours, then come back and pick the ZIP.
- **Sync to phone:** reads the enabled + available DB sources' `fetchContacts(since)` (5-year
  lookback), folds in any parsed IG/FB archive contacts, merges **everything** with a
  `ContactResolver` through the same `mergeContacts`, writes one CSV, and starts the single-use LAN
  server → **one QR** covering all four sources.
- **Name-keyed caveat:** Meta archives are **name-only** (no phone/email). An IG/FB person merges
  into an iMessage/WhatsApp person **only** when a Contact name ties them together; otherwise they
  appear as their own CSV rows (source `instagram` / `facebook`). This is expected.
- **In-window QR:** renders the `dunbar://import?host=…&port=…&token=…` deep link as a QR image
  (via the `qrcode` package). This is the **exact** contract the Dunbar iPhone app already scans —
  the phone fetches `GET /messages.csv?token=…` from `0.0.0.0:<free port>`; single-use + 5-minute
  idle timeout, unchanged from the CLI.
- **Full Disk Access guidance:** if a source's database exists but can't be read, a guided panel
  explains how to grant Full Disk Access and relaunch (instead of failing silently). A WhatsApp DB
  that isn't present (app not installed / history not synced) is simply shown as unavailable.

## How it reuses `dunbar-helper`

`dunbar-helper` is consumed as a local dependency: `"dunbar-app": "file:../dunbar-helper"` (that is
the helper package's own npm name). The integration layer in [`lib/helper.js`](lib/helper.js)
requires the helper's published modules directly:

- `dunbar-app/src/sources/imessage.js`, `dunbar-app/src/sources/whatsapp.js`
- `dunbar-app/src/sources/metaArchive.js` (`parseMetaArchive` — Instagram/Facebook DYI archives)
- `dunbar-app/src/pipeline.js` (`mergeContacts`)
- `dunbar-app/src/contacts.js` (`ContactResolver`)
- `dunbar-app/src/csvWriter.js`, `dunbar-app/src/sqlite.js`, `dunbar-app/src/utils.js`
- `dunbar-app/src/serve.js` (`createHandoffServer`, `detectLanIPv4`, `generateToken`,
  `buildDeepLink`)

A `file:` dependency (rather than a copy or a bare relative import) is what `electron-builder` will
bundle cleanly in Phase 3.

## Native module (better-sqlite3) + Electron ABI

The helper reads SQLite via `better-sqlite3`, a **native** module. It must be rebuilt against
Electron's ABI (not the system Node ABI) before the app can open any database. The `rebuild` script
does this with `@electron/rebuild`.

> **Important:** at runtime the app loads the copy the helper resolves — `../dunbar-helper/node_modules/better-sqlite3`
> (the linked `dunbar-app` package's own nested copy), **not** `dunbar-desktop`'s top-level copy. So
> `npm run rebuild` rebuilds **both** copies for Electron (the second `electron-rebuild` invocation
> targets `../dunbar-helper`). Rebuilding only the top-level copy leaves the nested one on the Node ABI,
> which loads fine outside Electron but throws under Electron — and because `isAvailable()` swallows
> that throw, a perfectly healthy `chat.db` then reports **"No Messages database found."**

## Run it (unsigned, Phase 1)

```sh
cd dunbar-desktop
npm install         # installs Electron + deps and links ../dunbar-helper
npm run rebuild     # one-time: rebuild better-sqlite3 for Electron's ABI
npm start           # launches the Electron window (electron .)
```

> The one-time `npm run rebuild` is required after `npm install` (and after any Electron upgrade).
> If you ever see `Error: The module '…better_sqlite3.node' was compiled against a different Node.js
> version`, just re-run `npm run rebuild`.

### Verbose debug logging

Normal `npm start` runs are quiet. To print the verbose assistant/sweep diagnostics
(`[assistant]` / `[textback]` / `[vcard]` gate + count lines) and the app-side `[linkedin-geo] resolve`
trace, launch with the `DUNBAR_DEBUG` env var set:

```sh
DUNBAR_DEBUG=1 npm start
```

The flag is read on the main process (see [`lib/debugFlag.js`](lib/debugFlag.js)) and mirrored into
the embedded app view as `globalThis.__dunbarDebug` by [`preload-app.js`](preload-app.js). Genuine
error logging is never gated. Unset / `0` / `false` = off.

To keep those logs across restarts, launch through `start:log` instead of piping to `tee` yourself:

```sh
DUNBAR_DEBUG=1 npm run start:log
```

Each run writes its own timestamped file under `/tmp/dunbar-logs/`, and `/tmp/dunbar-cal.log` symlinks
to the current run (so `tail -f /tmp/dunbar-cal.log` still works). Old runs are pruned by count and
total size — see [`scripts/dev-log.sh`](scripts/dev-log.sh).

> **Don't** use `npm start 2>&1 | tee /tmp/dunbar-cal.log`. `tee` without `-a` truncates, so every
> restart destroys the previous run's log — which has already cost a diagnostic window during a sync
> outage.

### Prerequisites

- **macOS** with **Full Disk Access** granted to the app that launches Dunbar Desktop (your
  terminal when running `npm start`, or the packaged app later). Messages' `chat.db` requires it.
- **WhatsApp** signal requires the **native WhatsApp Mac app installed with history synced** (so
  `~/Library/Group Containers/group.net.whatsapp.WhatsApp.shared/ChatStorage.sqlite` exists). If not,
  WhatsApp simply shows as unavailable.

## Test

```sh
npm test            # node --test — main-process reuse smoke test against the helper fixtures
```

The smoke test builds `dunbar-helper`'s synthetic fixtures (including a Meta archive zip), runs the
full read → parse → merge → CSV → serve path, and asserts the cross-source
(`imessage,whatsapp,instagram`) merge plus the served CSV bytes and the `dunbar://import` contract.
The exhaustive per-module tests (Meta parser, timestamp math, etc.) live in `dunbar-helper` and are
not duplicated here.

> `npm test` runs under **Node**, so it needs `better-sqlite3` on the **Node** ABI (the state right
> after `npm install`). The tests load the helper's nested copy, so if you've already run
> `npm run rebuild` (Electron ABI, for `npm start`), restore the Node ABI on that copy first with
> `(cd ../dunbar-helper && npm rebuild better-sqlite3)`, then run the tests. Run `npm run rebuild`
> again before the next `npm start`.

### Pre-push hook — one-time setup per clone

There's no CI, so [`.githooks/pre-push`](.githooks/pre-push) is the only thing stopping a red suite
reaching origin. It's tracked, but **it does not install itself**: `core.hooksPath` is local config
and local config isn't cloned, so a fresh clone has the script and runs nothing until you opt in:

```sh
git config core.hooksPath .githooks   # once per clone
git config core.hooksPath             # verify: must print .githooks
```

Until you do, pushes are unguarded and silent about it. The everyday tell is the hook's own output:
a guarded push prints `pre-push: running the test suite …` and the pass counts before it uploads
anything, so **a push that prints nothing is a push nobody checked.** Bypass a live hook
deliberately with `git push --no-verify`.

## Package a signed DMG (Phase 3)

Developer-ID signing + notarization is configured in [`electron-builder.cjs`](electron-builder.cjs)
(hardened runtime, entitlements under [`build/`](build), auto-detected signing identity, and
env-driven notarization). Credentials are read at build time from your environment / login keychain
— nothing secret is committed. See **[docs/signing.md](docs/signing.md)** for the full one-time
setup and env-var reference.

```sh
cd dunbar-desktop
npm run rebuild                                   # native module for Electron's ABI
(cd ../dunbar-app && npx expo export --platform web)  # embedded web UI (bundled via extraResources)
# set notarization creds, e.g. APPLE_ID + APPLE_APP_SPECIFIC_PASSWORD + APPLE_TEAM_ID
npm run dist:mac                                  # sign + notarize + staple + DMG/ZIP
```

Unsigned/dev packaging still works with no credentials:

```sh
npm run pack:mac   # electron-builder --dir : unsigned .app, no notarization
```
