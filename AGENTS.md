# AGENTS.md

Behavioral guidelines to reduce common LLM coding mistakes. Merge with project-specific instructions as needed.

Tradeoff: These guidelines bias toward caution over speed. For trivial tasks, use judgment.

1. Think Before Coding
Don't assume. Don't hide confusion. Surface tradeoffs.

Before implementing:

State your assumptions explicitly. If uncertain, ask.
If multiple interpretations exist, present them - don't pick silently.
If a simpler approach exists, say so. Push back when warranted.
If something is unclear, stop. Name what's confusing. Ask.
2. Simplicity First
Minimum code that solves the problem. Nothing speculative.

No features beyond what was asked.
No abstractions for single-use code.
No "flexibility" or "configurability" that wasn't requested.
No error handling for impossible scenarios.
If you write 200 lines and it could be 50, rewrite it.
Ask yourself: "Would a senior engineer say this is overcomplicated?" If yes, simplify.

3. Surgical Changes
Touch only what you must. Clean up only your own mess.

When editing existing code:

Don't "improve" adjacent code, comments, or formatting.
Don't refactor things that aren't broken.
Match existing style, even if you'd do it differently.
If you notice unrelated dead code, mention it - don't delete it.
When your changes create orphans:

Remove imports/variables/functions that YOUR changes made unused.
Don't remove pre-existing dead code unless asked.
The test: Every changed line should trace directly to the user's request.

4. Goal-Driven Execution
Define success criteria. Loop until verified.

Transform tasks into verifiable goals:

"Add validation" → "Write tests for invalid inputs, then make them pass"
"Fix the bug" → "Write a test that reproduces it, then make it pass"
"Refactor X" → "Ensure tests pass before and after"
For multi-step tasks, state a brief plan:

1. [Step] → verify: [check]
2. [Step] → verify: [check]
3. [Step] → verify: [check]
Strong success criteria let you loop independently. Weak criteria ("make it work") require constant clarification.



Orientation for engineers and agents working in **dunbar-desktop**, the macOS Electron shell for
Dunbar. Read this first, then [`docs/versioning.md`](docs/versioning.md) and
[`docs/signing.md`](docs/signing.md). Be evidence-based: check the code before changing it.

## What this is

A macOS Electron app that gives Dunbar a desktop home. It does two things:

1. **Embeds the real Dunbar app** — it serves the Expo Web export from the sibling
   [`../dunbar-app`](../dunbar-app) checkout (`dist/`) over a loopback HTTP server and loads it in a
   `<webview>`, so Today/Circles/Where/Insights/Settings/person screens run natively on the Mac
   against a local database.
2. **Reads local message sources** — iMessage/SMS, WhatsApp, and Meta (Instagram/Facebook) "Download
   Your Information" archives — merges per-person frequency, and syncs to/from the phone over the LAN
   via a QR code.

It does **not** fork the app's UI or the message-reading pipeline; it reuses tested modules and wires
them into a desktop window. Sibling repo: [`../dunbar-app`](../dunbar-app) (see its `AGENTS.md`).

> **Note on sibling checkouts.** Two siblings matter at build/runtime: `../dunbar-app` (the Expo
> repo whose `dist/` web export is embedded) and `../dunbar-helper` (a local npm package, confusingly
> **named** `dunbar-app` via `"dunbar-app": "file:../dunbar-helper"`, that provides the CLI
> read/parse/merge/serve modules used by `lib/helper.js`). Don't conflate them.

## Stack

- **Electron** (main + preload + renderer), plain **CommonJS** Node in `lib/` (no TypeScript).
- **sql.js** for the embedded app view's database (`lib/appdb.js`); **better-sqlite3** (native) for
  reading local message DBs via `dunbar-helper`.
- **electron-updater** (auto-update), **electron-builder** (packaging/notarization), **qrcode**
  (in-window QR), **bonjour-service** (mDNS), **@modelcontextprotocol/sdk** (the in-app MCP server).

## Process & file map

### Main process — `main.js` (`electron` main)

Owns the window and all privileged work. The renderer never touches Node/fs directly; it talks over
an allow-listed IPC surface. Highlights:

- **App-view server + webview wiring.** `ensureAppServer()` starts `lib/appServer.js` for
  `APP_DIST_DIR` (`../dunbar-app/dist` in dev; `process.resourcesPath/dunbar-app/dist` when packaged).
  `will-attach-webview` pins `preload-app.js` onto the guest. External URL schemes
  (`sms:`/`tel:`/`mailto:`/`maps:`/…) from the app view are routed to the OS via `shell.openExternal`.
- **Sync orchestration — `runDesktopConverge(merger, source)`.** After a phone scans this Mac's QR,
  merges, and hands back its coords, this pulls the phone's full DB (`lib/dbSync.fetchFullDb`),
  snapshots the phone bytes first (`lib/phoneBackup`), hydrates the local sql.js DB
  (`appdb.hydrateFromBytes`, serialized against MCP writes via `lib/writeQueue`), then pushes a
  progress bar + completion toast (`lib/syncNotify`), falling back to a native banner when the window
  isn't in front.
- **Reusable sync server.** `ensureReusableSyncServer()` runs a single **always-on, reusable** LAN
  server behind a **persisted token** (`userData/sync-session-token`), shared by BOTH the dedicated
  "Sync devices" overlay (`sync-devices-serve`) and the Connect-sources QR (`connect-sync-serve`),
  so one QR keeps working across many scans and across reopening the panel. (Single-use servers —
  `mirror-full-db-to-phone`, paste-link return hop — remain separate and self-tearing.) The reusable
  QR is a deliberate security tradeoff (longer-lived LAN bearer credential; still loopback/LAN-bound
  + token-authed, not mDNS-broadcast).
- **Notifications.** `lib/notifications.js` schedules the daily reach-out nudge (desktop mirror of
  the mobile notification), reading the same synced person data + settings.
- **MCP wiring.** `maybeStartMcpServer()` / `setMcpEnabled()` start `lib/mcpServer.js` (default OFF)
  and register the write bridge (`lib/mcpWriteBridge.js`). An "MCP" app menu exposes the read toggle,
  the separate write-consent gate, connection info, and copy-paste client configs.
- **Auto-update.** `initAutoUpdate()` (packaged builds only) checks the R2-backed generic feed,
  silently downloads, and offers a non-blocking "Restart now / Later".

### Preloads

- `preload.js` — the allow-listed IPC bridge for the **shell/renderer** (sources checklist, sync,
  MCP info, archive picking, …).
- `preload-app.js` — attached to the embedded **app-view `<webview>`**. Installs
  `window.__DUNBAR_SQLJS_CLIENT__`, a **synchronous** SQLite client that proxies every query to the
  main-process sql.js DB via `ipcRenderer.sendSync`. This satisfies dunbar-app's synchronous
  repository/Drizzle surface with no async rewrite. Also overrides `window.open` to forward external
  URL schemes to the OS. Runs with `contextIsolation:false` (trusted local build only).

### Renderer — `renderer/`

- `renderer.js` / `index.html` / `styles.css` — the desktop chrome: the sources checklist, the sync
  overlays (the "Sync devices" overlay is a single theme-token card — copy de-duped, QR centered,
  "No camera?" folded in), sync-progress bar, and completion toast, plus the `<webview>` host.
- `theme.generated.css` / `theme.generated.json` — **generated** from `../dunbar-app`'s theme tokens
  by `scripts/generate-theme.js` (runs on `prestart` / before packaging). The chrome follows the OS
  color scheme via `prefers-color-scheme` (`:root` = light, the dark block = dark). The **chrome has
  no in-app theme toggle** — it tracks the OS; the embedded app view follows the app's own in-app
  theme preference. Do not hand-edit the generated files.

### `lib/`

- `appdb.js` — the **main-process sql.js database** for the embedded app view (canonical file at
  `userData/dunbar.db`, debounce-persisted). Its `DDL` is a **faithful mirror** of
  `dunbar-app/src/data/ddl.ts` + `migrations.ts` — this is the **second SQLite layer** (see below).
  Exposes `handle()` (the sync IPC op), `exportBytes`, `hydrateFromBytes`, `readSnapshotJson`,
  `summarize`, `circleAssignmentSignature`, `applySuppressedIdentities`.
- `appServer.js` — loopback static server for `dist/` (the app view URL).
- `dbServe.js` — the LAN sync server(s): serves `/db.sqlite`, `/sync-snapshot.json`, and the
  `/sync-converge` closed-loop trigger; token-gated; picks a routable LAN interface (excludes
  VPN/AWDL/bridge interfaces). Supports single-use and `reusable` modes.
- `dbSync.js` — the client side of sync: `fetchFullDb` (with progress), `fetchSyncSnapshot`,
  `fetchSuppressedIdentities`, `requestPeerConverge`, `parseHandoffLink`.
- `phoneBackup.js` — snapshots the phone's untouched DB bytes to
  `userData/backups/phone-<timestamp>.sqlite` **before** hydrate (keeps the last 5). Never throws;
  a backup failure never blocks a sync.
- `syncNotify.js` — pure message/throttle builders for sync progress, success (delta copy, mirrors
  the app's import-history wording), failure, and the native-vs-toast decision.
- `mcpServer.js` — the in-app **MCP server** (loopback + bearer token, DNS-rebind hardened, default
  OFF). Read tools query the live `appdb` (`mcpQueries.js`); `create_friend`/`update_friend` are
  **write** tools gated by a separate write-consent setting and routed through the app webview
  (`mcpWriteBridge.js` → `executeJavaScript`), serialized via `writeQueue.js`.
- `helper.js` — the integration layer over `dunbar-helper` (source detection, Meta archive parsing,
  merge pipeline, CSV, LAN handoff, contacts/email/spreadsheet import).
- `fda.js` — Full Disk Access probe + guidance (macOS TCC). `mdnsAdvertise.js` — the
  `_dunbarsync._tcp` advertisement paired with the sync servers; registers through Apple's system
  responder (`dns-sd -R` as a managed child) because the pure-JS responder loses the race for UDP 5353
  on macOS and publishes services Apple's stack never sees. `nudge.js` / `rhythm.js` — desktop copies
  of the nudge/rhythm logic for the daily notification.

## Two SQLite layers (important)

There are **two distinct SQLite stacks**; do not confuse them:

| Layer | Engine | Purpose | Schema owner |
| --- | --- | --- | --- |
| App-view DB | `sql.js` (`lib/appdb.js`) | the Dunbar app's own data (people/circles/touchpoints/settings), synced to/from the phone | mirrors `dunbar-app/src/data/ddl.ts` + `migrations.ts` |
| Message sources | `better-sqlite3` (via `dunbar-helper`) | **reads** local `chat.db` / WhatsApp / Contacts for import | the OS apps' own schemas (read-only) |

**If you change the phone's schema in `dunbar-app`, mirror it in `lib/appdb.js`'s `DDL`.** The mirror
uses `CREATE TABLE IF NOT EXISTS` + guarded `ADD COLUMN`, so it's idempotent on every open.

## Version-sync gate

Mobile + desktop ride **one monotonic version line**; the source of truth is
`../dunbar-app/app.json` → `expo.version` — read the live value there, never from this file, because
a version copied into prose is stale at the next release. `scripts/sync-version.mjs` derives
`package.json`'s version from it:

- `npm run version:sync` — writes the app version into `package.json`.
- `npm run version:check` — verifies only; **non-zero exit on mismatch** (the build gate).

Both `predist:mac` and `prepack:mac` run `version:sync` first, so every packaged build stamps +
verifies alignment. **Never hand-edit `package.json`'s version.** Full rationale (including the
`electron-updater` monotonic-increase constraint): [`docs/versioning.md`](docs/versioning.md).

### When to bump (OTA runtime vs desktop auto-update)

Mobile OTA matches on **runtime version** (= `expo.version` at the last native build); `electron-updater`
only notifies existing users on a **strictly increasing** version. These conflict between native builds:

- **Don't bump `app.json` just to cut a desktop drop mid-cycle** — it changes the mobile OTA runtime and
  strands devices on the current native build.
- **Batch bumps to major native builds**, when a new mobile native build ALSO ships at the bumped version
  and mobile + desktop re-align.
- **Between native builds** a desktop-only fix ships as a fresh DMG at the **same** version (no
  auto-notify for existing users; new downloads get it); a temporary app ↔ desktop mismatch is fine.

See [`docs/versioning.md`](docs/versioning.md) ▸ "OTA runtime vs desktop auto-update" for the full policy
and current snapshot.

## Embedding `../dunbar-app/dist`

The embedded web UI is the Expo Web export of the sibling app:

```sh
(cd ../dunbar-app && npx expo export --platform web)   # produces ../dunbar-app/dist
```

In dev, `main.js` serves `../dunbar-app/dist`; when packaged, `electron-builder` copies it via
`extraResources` to `Contents/Resources/dunbar-app/dist` (outside `app.asar` — it's a static web dir,
not required Node code). Auto-update replaces the whole bundle, so one update ships both the desktop
shell and the embedded app.

## Build / notarize / release flow

Signing/notarization detail: [`docs/signing.md`](docs/signing.md); version policy:
[`docs/versioning.md`](docs/versioning.md). This is the **end-to-end release runbook** — the exact
ordered steps (and the gotchas that bite every time), as run for 1.5.4. A release spans **three**
repos: `dunbar-desktop` (this one), `../dunbar-app` (owns the version), `../dunbar-website` (public
notes).

**0. Prereqs — source creds + pin the cert (once per shell).** Notarization creds live in the
git-ignored `.env.notary` (`APPLE_ID` + `APPLE_APP_SPECIFIC_PASSWORD` + `APPLE_TEAM_ID`, team
`9X293F5QVH`). Two Developer ID certs sit in the login keychain, so electron-builder's auto-detect is
**ambiguous** — you MUST pin Ryan's or it may sign with the Hootsuite cert and Squirrel rejects the
update:

```sh
cd dunbar-desktop
set -a; . ./.env.notary; set +a
export CSC_NAME="Ryan Holmes (9X293F5QVH)"   # bare name, NOT "Developer ID Application: …"
```

> **⚠️ Do NOT skip step 0 — the failure is SILENT.** If `.env.notary` isn't sourced, `npm run
> dist:mac` does **not** error: it prints `No notarization credentials found in env … Skipping
> notarization — the build will NOT be notarized` and **still exits 0** with a signed-but-un-notarized
> DMG/zip. Those artifacts are **not shippable** — Gatekeeper shows users "can't verify … unidentified
> developer." An agent that ran `dist:mac` straight away (as happened for 1.6.0) must **re-run it with
> step 0 sourced** and must **never upload the un-notarized artifacts to R2**. The signing cert is a
> separate thing: auto-detect usually picks Ryan's cert correctly (team `9X293F5QVH`), but still pin
> `CSC_NAME` — a Hootsuite Developer ID cert is also in the keychain and a wrong-team signature makes
> Squirrel reject the update.

**1. Bump version + write notes.** Bump `../dunbar-app/app.json` → `expo.version` (the single source
of truth; leave `runtimeVersion` **pinned** for a desktop-only drop — see the version-sync gate
above). Write curated `release-notes/<version>.md` in the `## New/Improved/Fixed (Desktop)` format
(`release-notes/README.md`); the build uses it verbatim.

> **Write the curated notes BEFORE step 4.** `gen-release-notes` only auto-drafts from
> *conventional-commit* subjects (`feat:`/`fix:`/`perf:`) since the last `chore(release)` commit — a
> squash-merge with a plain-prose subject contributes **nothing**, so without a curated
> `release-notes/<version>.md` the build bakes thin/wrong `releaseNotes` into `latest-mac.yml` (shown
> verbatim to every user on auto-update). If you only notice after building, you don't have to
> re-package: write the override, run `npm run gen:release-notes`, then rewrite the `releaseNotes:`
> block of the already-built `dist/latest-mac.yml` from the regenerated `release-notes/generated.json`
> `notesText` (the binary `sha512`/`size` fields are unaffected — only the notes text changes).

**2. Prove the suite green AND land build-ready.**

```sh
npm run test:native   # rebuilds better-sqlite3 for the Node ABI → runs the full suite →
                      # restores the Electron ABI (so you're ready to package). See the ABI section.
```

**3. Commit the code.** Commit the feature/fix work in `dunbar-desktop`, and the version bump in
`../dunbar-app` as `chore(release): bump marketing version to <version>`. The `chore(release):
<version>` commit here comes **after** the build (step 5), because the build regenerates its files.

**4. Build (sign + notarize + staple).**

```sh
rm -rf dist
npm run dist:mac   # predist: gen-release-notes, version:sync, build:web, verify-dist-version,
                  # generate-theme, fm/contacts/mlx helpers → then electron-builder signs,
                  # notarizes (ONLY if step 0 creds are in env — else SILENTLY skipped), staples,
                  # and packages DMG + zip + blockmaps + latest-mac.yml
```

A couple of `Above command failed, retrying` lines during signing are transient — wait for
`notarization successful`. Then verify:

```sh
cd dist
xcrun stapler validate mac-arm64/Dunbar.app     # "The validate action worked!"
spctl -a -vvv --type exec mac-arm64/Dunbar.app  # accepted / source=Notarized Developer ID (Ryan)
cat latest-mac.yml                              # version: <version>
```

The **DMG itself is not independently stapled** — electron-builder notarizes+staples the app *inside*
it, so `stapler validate <dmg>` reporting "does not have a ticket" is **expected**, not a failure.

**5. Commit the release bump.** The build has now stamped `package.json` and regenerated the notes:

```sh
git add package.json release-notes/<version>.md release-notes/generated.json
git commit -m "chore(release): <version>"
```

**6. Publish to R2 (`dunbar-downloads`).** Upload **four** files — `latest-mac.yml`, the `-mac.zip`,
its `.blockmap`, and the DMG renamed to `Dunbar.dmg`. Uploading only the DMG is the #1 "won't update"
bug (the updater reads the yml + zip, not the DMG). Exact commands: `docs/signing.md` ▸ "Publish to
the auto-update feed". **wrangler gotcha:** plain `npx wrangler` can try to fetch a version that
isn't cached and fail — use the already-cached binary:

```sh
WR=$(ls ~/.npm/_npx/*/node_modules/.bin/wrangler | head -1)   # cached OAuth-logged-in wrangler
"$WR" whoami                                                  # confirm the login
# …then the four `"$WR" r2 object put dunbar-downloads/… --remote` uploads (see signing.md)
curl -s https://thedunbar.app/downloads/latest-mac.yml        # feed shows the new version:
```

**7. Publish the website notes.** The build also upserted the release into
`../dunbar-website/public/releases.json` (the public `/releases` page). Commit + deploy the Worker:

```sh
cd ../dunbar-website
git add public/releases.json && git commit -m "chore(release): publish <version> desktop release notes"
"$WR" deploy                                          # same cached wrangler; uploads changed assets
curl -s https://thedunbar.app/releases.json | head    # top entry = <version>
```

**8. Push all three repos** (`../dunbar-app`, `../dunbar-website`, `dunbar-desktop`) to `origin/main`.
**Pre-push gotcha:** `dunbar-desktop`'s `.githooks/pre-push` runs `npm test` under the **system-Node
ABI**, but a build-ready tree is on the **Electron ABI**, so the hook false-fails on native-module
load — not a real regression (you proved green in step 2). Either `git push --no-verify`, or restore
the Node ABI first (`npm rebuild better-sqlite3 && npm rebuild better-sqlite3 --prefix
../dunbar-helper`) and run `npm run rebuild` afterward to get back to the Electron ABI.

- Config lives in `electron-builder.cjs` (Developer ID, hardened runtime, entitlements under
  `build/`, env-driven notarization; skips notarization with a warning when creds are absent).
- Nothing is auto-published from the build (`no --publish`); the R2 upload in step 6 IS the publish.
  Existing desktops then auto-update (checked on launch, on focus debounced 1h, every 6h).
- Unsigned dev packaging (no creds needed): `npm run pack:mac`.

## better-sqlite3 ABI (the recurring gotcha)

`better-sqlite3` is a native module and must be built against the right ABI:

- **For `npm start` / packaged runs (Electron ABI):** `npm run rebuild` — it rebuilds **both** the
  top-level copy **and** the nested `../dunbar-helper/node_modules/better-sqlite3` (the one actually
  loaded at runtime). Rebuilding only the top-level copy makes a healthy `chat.db` report "No
  Messages database found."
- **For `npm test` (Node ABI):** tests load the helper's nested copy on the **Node** ABI (the state
  right after `npm install`). If you've run `npm run rebuild`, restore Node ABI first with
  `(cd ../dunbar-helper && npm rebuild better-sqlite3)`, then run tests; re-run `npm run rebuild`
  before the next `npm start`.
- **Just use `npm run test:native`.** It automates the whole cycle — rebuild both copies for the Node
  ABI → run the full suite → `npm run rebuild` back to the Electron ABI — so you get a green suite and
  end up build-ready (and `npm start`-ready) in one command. This is the recommended path before a
  release build (step 2 of the release runbook above).

## Testing

```sh
npm test          # whole suite under node --test (runner flags live in package.json, not here)
```

Co-located `test/*.test.js` cover the main-process reuse smoke path, sync (converge, reusable server,
dbServe/dbSync), phoneBackup, syncNotify, appdb, the MCP server/bridge/queries, and more.

> **Known pre-existing failures:** on a machine set up for `npm start` (better-sqlite3 on the
> **Electron** ABI), the suites that open a real database fail or skip as a group, each one reporting
> a better-sqlite3 ABI / `NODE_MODULE_VERSION` complaint rather than a failed assertion. That cluster
> is the ABI mismatch described above (the tests need the Node ABI), not a regression. Recognise it by
> that shape and not by a count: counts move every time a test is added, and a stale one gets read as
> a target to hit. Restore the Node ABI (above) to clear them. Don't "fix" them by editing source.

## Capturing a dev run log

Use `npm run start:log` (`DUNBAR_DEBUG=1 npm run start:log` for the verbose diagnostics). Each run gets
its own timestamped file in `/tmp/dunbar-logs/`; `/tmp/dunbar-cal.log` symlinks to the current run, and
old runs are pruned by count + total size ([`scripts/dev-log.sh`](scripts/dev-log.sh)).

> **Never** launch with `npm start 2>&1 | tee /tmp/dunbar-cal.log`. `tee` without `-a` truncates, so
> the restart you perform to investigate a problem destroys the log that explains it. This has already
> happened once, during a sync-port outage.

## Diagnosing a CPU spike

Don't reconstruct it from symptoms — record it. Relaunch with the diagnostics on, reproduce, then read
the session back:

```sh
DUNBAR_PROFILE=1 npm run start:log   # ⌃⇧D captures a .cpuprofile on demand;
                                     # a sustained spike auto-captures one
node scripts/diagnose.mjs            # peak CPU per process, top IPC channels + DB queries,
                                     # threshold breaches, captured .cpuprofile paths
```

Off by default and installs nothing when off. Full details, including what is and isn't recorded (no
PII) and every knob: [`docs/diagnostics.md`](docs/diagnostics.md).

## Branching & sync

Keep branches short-lived and integrate often. A long-lived catch-all branch that accumulates
unrelated features while `main` moves is how you end up reconciling a scary divergent merge.

- **Sync before you start.** `git fetch && git switch main && git pull --ff-only`, then branch off a
  fresh `main`.
- **One feature, one branch, one merge.** Name the branch for the work, not a catch-all. Don't pile
  unrelated features onto the same branch.
- **Commit in small scoped commits as each piece lands.** Don't let a large uncommitted stack sit in
  the working tree while `main` advances underneath you.
- **Re-integrate `main` frequently** (`git merge main` / `git rebase main`) so conflicts stay tiny.
- **Merge with `--no-ff` and push promptly** when done, so `origin` is the shared truth other
  sessions/agents build on.
- **Parallelize with `git worktree`, not a shared tree.** Multiple agents editing one working tree
  race; give each task its own worktree.
- **Don't commit generated artifacts.** The embedded `../dunbar-app/dist` and the generated
  `renderer/theme.generated.*` are regenerated, not hand-committed.
- **Cross-repo changes land together.** A change that spans this shell and `../dunbar-app` should be
  committed/merged in lockstep so the embedded `dist/` and the shell stay in sync.

## Conventions

- `lib/` is plain CommonJS Node — no TypeScript, no build step for it.
- The renderer/preload boundary is security-relevant: keep the IPC surface allow-listed; never expose
  raw fs/Node to the page. The embedded app view runs `contextIsolation:false` **only** because it
  loads our own trusted local build over loopback.
- Don't hand-edit generated files (`renderer/theme.generated.*`) or `package.json`'s version.

## More docs

- [`docs/versioning.md`](docs/versioning.md) — the unified version line + the build gate.
- [`docs/signing.md`](docs/signing.md) — code-signing, notarization, env vars, verification.
- [`docs/diagnostics.md`](docs/diagnostics.md) — opt-in CPU/IPC/DB profiling (`DUNBAR_PROFILE=1`).
  Local only; transmits nothing.
- [`docs/error-reporting.md`](docs/error-reporting.md) — anonymous crash reporting to Sentry
  (`lib/errorReport/`): the allowlist, the scrubber mirrored across all three repos, the
  Settings ▸ Privacy ▸ Diagnostics opt-out, and the `SENTRY_DSN` that arms it. Dormant while unset.
- [`../dunbar-app/docs/paired-sync.md`](../dunbar-app/docs/paired-sync.md) — **the phone↔Mac sync
  contract, and the primary doc for this subsystem.** Read it before touching `lib/dbServe.js`,
  `lib/snapshotDigest.js`, `lib/mdnsAdvertise.js`, `lib/syncPort.js`, `lib/phoneBackup.js`, or
  `appdb.js`'s `readSnapshotJson` / `hydrateFromBytes` / digest cache. Covers why the digest cache is
  refilled inside the push, why the pre-hydrate backup is not optional, and which tables reach this
  Mac only via `POST /sync-push`.
- [`../dunbar-app/AGENTS.md`](../dunbar-app/AGENTS.md) and
  [`../dunbar-app/docs/architecture.md`](../dunbar-app/docs/architecture.md) — the embedded app.
