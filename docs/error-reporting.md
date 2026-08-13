# Crash and error reporting (Sentry)

Anonymous crash reporting for the desktop app. **On by default, opt-out-able, and currently dormant**
— no `SENTRY_DSN` is configured, so the whole subsystem is inert.

> Not to be confused with [`docs/diagnostics.md`](diagnostics.md), which is the **local** CPU/IPC/DB
> profiler (`DUNBAR_PROFILE=1`). That one writes a file to your own disk and transmits nothing. This
> one is the thing that transmits, which is why it lives in `lib/errorReport/` rather than
> `lib/diagnostics/`.

## Why it exists

`main.js` has always logged `uncaughtException` and `unhandledRejection` to the console and shown a
dialog. That is useful on a developer's own Mac and useless everywhere else: a fault on someone else's
machine produced no evidence anyone could act on. The user's call was to fix that.

## What it can send, and what it cannot

The payload is assembled by an **allowlist** in `buildEvent` (`lib/errorReport/index.js`) — a field
that is not written out there cannot appear, regardless of what the thrown value contained:

| Sent | Not sent |
| --- | --- |
| Error type (`TypeError`) and a **scrubbed** message | Message text, contact names, notes |
| Stack frames: our filenames, line/column, function names | Local variables, source context |
| App version, Electron version, macOS **release** version, packaged/dev | Email addresses, phone numbers |
| An anonymous install id (the existing `anon_id`) | Any account identity, any IP |
| `origin` tag (`uncaughtException`, `renderer.error`, …) | Breadcrumbs, console output, requests |

Every free-form string first goes through `lib/errorReport/scrub.js`, which is a **mirror** of
`dunbar-app/src/lib/diagnostics/scrub.ts` (and of `dunbar-website/src/diagnostics-scrub.js`). The
rules must stay identical across all three; each repo's suite asserts the same behaviour on the same
fixtures, so a drift fails that side immediately. In summary:

| Input | Becomes |
| --- | --- |
| `jane.smith@example.com` | `[email]` |
| `+14155550123`, `(415) 555-0123` | `[phone]` |
| `Jane Smith`, or `for Jane` | `[name]` |
| Any person name in **this** database, however capitalized | `[name]` |
| `/Users/jane/…` | `/Users/[user]/…` |
| `…/api/circle/<id>/members?token=…` | `…/api/circle/[id]/members?[redacted]` |
| UUIDs, hex runs, long tokens, long digit runs | `[id]` / `[token]` / `[num]` |
| Any quoted span that is not a code identifier | `'[redacted]'` |
| A thrown object | `(Object keys=4)` — never walked |

The name vocabulary deserves a note, because it reads backwards at first: the reporter asks `appdb`
for the real names in the database. It uses them **only to recognize and delete them** from outgoing
strings, which is the strongest rule in the file precisely because it does not guess. Names are never
part of a payload as a result.

## Why there is no `@sentry/electron`

It ships a native module and a `crashpad` handler, which would mean rebuilding native deps against
the Electron ABI on every version bump — the exact maintenance this repo already fights with
`better-sqlite3` (see `npm run rebuild`). More importantly its value is automatic context capture, and
automatic context is what must NOT happen here. `lib/errorReport/index.js` speaks Sentry's documented
envelope HTTP API over `fetch` in ~200 lines, so the payload is only ever what the allowlist writes,
and the dependency count stays at zero.

## The opt-out

**Settings ▸ Privacy ▸ Diagnostics**, on by default (the section header renders as `PRIVACY`; the
row is the last one in it, under "Export my data"). The desktop does not implement its own toggle:
the left-nav Settings tab routes the embedded `<webview>` to the app's `/(tabs)/settings` route, so
the control a desktop user sees is `DiagnosticsCard` in `dunbar-app/src/app/(tabs)/settings.tsx`.

> **The toggle therefore lives in the PREBUILT bundle, not in this repo.** The desktop serves a
> prebuilt Expo Web export from `../dunbar-app/dist/` (git-ignored), so a checkout whose export
> predates the app's diagnostics commit renders a Settings screen with **no Diagnostics row at all** —
> reporting would be on by default with no reachable off switch. `npm run build:web` fixes it, and
> `prestart`/`predist:mac` run it for you; `npm run start:log` does **not**. `scripts/build-web.mjs`
> now fails the build if the freshly-exported bundle does not contain the opt-out control, so this
> cannot ship silently. If you ever see diagnostics with no toggle, the bundle is stale.

It persists as the `diagnostics_opt_out` row in the `settings` table. Three things about that row:

- **The stored value is the opt-OUT** (`'1'` means off), so an absent row means ON. That is what "on
  by default" has to mean for an install that predates the setting.
- **It is one table.** The embedded web app writes through the `sqljs` IPC bridge into the same sql.js
  handle `appdb.getSetting` reads, so the app's write and main's read are the same row — no sync step.
- **It is not device-local** (not in `lib/deviceLocalSettings.js`), so it rides the phone↔Mac snapshot
  sync. Opting out on the phone opts out the Mac. A privacy preference is a decision about the person,
  not about one machine.

`isEnabled` re-reads the row on **every** report rather than caching at startup, so flipping the
toggle stops transmission on the next line, not on the next launch.

## What is wired

| Source | Where |
| --- | --- |
| Main-process uncaught exceptions | `main.js`, `process.on('uncaughtException')` |
| Main-process unhandled rejections | `main.js`, `process.on('unhandledRejection')` |
| Renderer (chrome) errors and rejections | `renderer/renderer.js` → `preload.js` → `main.js` IPC `diagnostics-renderer-error` |

The renderer path forwards only; **main does all the deciding.** Consent, scrubbing and the budget are
enforced in main, so a buggy page cannot widen what leaves the Mac. The listeners are installed as the
first statement in `renderer.js` so a throw during module evaluation — the blank-window failure with
no trace anywhere — is still caught.

The embedded app `<webview>` is **not** covered by this: it has its own reporting path
(`dunbar-app/src/lib/diagnostics/`), which returns early on `Platform.OS === 'web'` and so is
currently inert inside the desktop shell. See "Deferred", below.

## Turning it on

Reports land in the **`dunbar-desktop`** project in org **`loi-27`** (separate from `dunbar-mobile`,
so the two surfaces do not share an issue stream). It is an **EU-region** project, so its ingest host
is `…ingest.de.sentry.io` — `parseDsn` handles that with no special casing, but a DSN copied from the
mobile project will file desktop crashes in the wrong place.

Set `SENTRY_DSN` before launching:

```bash
SENTRY_DSN='https://<publicKey>@o<org>.ingest.de.sentry.io/<projectId>' npm start
```

For a packaged build, put it in `.env.diagnostics` next to `main.js` (git-ignored, loaded by
`loadLocalEnv`). A DSN is a public write-only credential, but it is **not committed** so the repo
carries no account binding.

Verify with a deliberate throw and confirm the event arrives with `[name]`/`[email]` placeholders
rather than real values. To turn it back off, unset the variable — the subsystem goes fully inert:
no event built, no request attempted.

## Budgets and failure behaviour

- **20 reports per run**, then silence. A hot error path must not become the outage.
- Every path is swallowed. `report()` returns immediately and never throws or rejects, so the existing
  console line and error dialog happen exactly as before whether or not a report was sent, attempted,
  or possible. A reporter that can fail its caller is a bug generator, not a bug finder.

## Deferred

- **The embedded app `<webview>`.** Its JS errors are not reported from the desktop. Covering it means
  either a web build of the app's reporter or a bridge from the app view into this one; both are
  larger than this change and neither is blocked by it.
- **Native crashes** (`crashReporter` / Crashpad minidumps). Out of scope here; a minidump is a memory
  image, which is the one artifact that could contain message text by construction, so it would need
  its own analysis before it could be turned on.
