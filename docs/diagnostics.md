# Performance diagnostics (`DUNBAR_PROFILE=1`)

Opt-in instrumentation for diagnosing sustained CPU spikes from **recorded evidence** instead of
reconstructing them from symptoms afterwards. It is **OFF by default** and installs nothing at all
when off.

## Why it exists

Dunbar has hit two sustained-CPU incidents, and both took hours to explain after the fact:

1. **App-view effect loop.** A `?focus=new` deep-link `useEffect` in `dunbar-app`'s
   `(tabs)/circles.tsx` re-fired forever, because `router.setParams({ focus: undefined })` doesn't
   clear the param on Expo Router web.
2. **Duplicate-creation churn.** The macOS Contacts self-update poll re-created emailless address-book
   cards as new `source='manual'` people on every pass, taking the DB from ~4k to ~14k rows.

Both are obvious in a recording. Nothing was recording.

## Turning it on

```sh
cd dunbar-desktop
DUNBAR_PROFILE=1 npm run start:log     # or: DUNBAR_PROFILE=1 npm start
```

While it runs:

- **⌃⇧D** captures a V8 CPU profile of the app view right now (works whichever pane has focus — the
  combo is claimed in the main process via `before-input-event`, same as ⌃⇧P).
- A process that holds **>70% of one core for 15s** auto-captures a profile with nobody watching.
- Anything over a rate threshold prints a `[profile] BREACH …` line.

## Reading it back

```sh
node scripts/diagnose.mjs            # summarize the newest session
node scripts/diagnose.mjs --list     # every session on disk
node scripts/diagnose.mjs --json     # machine-readable
```

Sessions live in `~/Library/Application Support/Dunbar/diagnostics/session-<timestamp>-<pid>/`:

- `metrics-000.jsonl` — one JSON record per line; rotates at 8 MB, keeps 8 parts, keeps 5 sessions.
- `*.cpuprofile` — open with **Chrome DevTools ▸ Performance ▸ "Load profile…"**.

Because it's JSON Lines, ad-hoc questions don't need the summarizer:

```sh
cd ~/Library/Application\ Support/Dunbar/diagnostics/session-*/
grep '"role":"appview"' metrics-000.jsonl | jq -c '[.at, .cpu, .memMb]'
grep '"t":"breach"' metrics-000.jsonl
```

## What it records

| Signal | Source | Catches |
| --- | --- | --- |
| Per-process CPU + working-set memory | `app.getAppMetrics()` every 2s | which process is hot |
| V8 CPU profiles | `webContents.debugger` (CDP `Profiler.*`) / `node:inspector` | which **function** is hot |
| IPC channel rates + handler durations | `ipcMain` registration patch | `sqljs` structured-clone storms |
| DB query counts + durations, by SQL shape | `appdb.handle` wrapper | a query being re-run in a loop |
| Write-bridge op counts | `mcpWriteBridge.forwardWrite` wrapper | `createFriend` churn |
| Self-update passes + created/edited per pass | the poll's existing `log` seam | a backfill that never converges |
| App-view long tasks + runaway `requestAnimationFrame` | `PerformanceObserver` in `preload-app.js` | a blocked/looping renderer |
| Runaway store version bumps | parsed from the app's own `console.warn` | write → bump → re-render → write |

### CPU is reported as percent of **one core**

Measured on Electron 43 / macOS: `app.getAppMetrics()` normalizes CPU across the whole machine, so a
thread pegged at 100% of one core reads as **5.5%** on an 18-core Mac (100 ÷ 18). Every runaway here is
single-threaded JavaScript, so the sampler multiplies by the core count and reports "% of one core" —
a pegged JS thread reads ~100%. The raw Electron figure is kept alongside it as `cpuRaw`, and if a
future Electron ever reports >100 the rescaling switches itself off and says so.

## Privacy

Counts, durations, pids, channel names, SQL **shapes** (string and numeric literals replaced with `?`)
and code stacks. Never bound parameters, IPC payloads, contact names, emails, phone numbers or message
bodies.

## Cost

| | Overhead |
| --- | --- |
| Disabled (default) | Nothing installed: no timers, no wrappers, no files. One boolean check per self-update log line. |
| Enabled, idle | ~4 log lines / 2s; counter windows with no events write nothing. |
| Enabled, per IPC message | ~50 ns |
| Enabled, per DB query | ~54 ns (SQL shapes are memoized) |

## Knobs

All optional; sane defaults in [`lib/diagnostics/config.js`](../lib/diagnostics/config.js).

| Env var | Default | Meaning |
| --- | --- | --- |
| `DUNBAR_PROFILE` | off | master switch |
| `DUNBAR_PROFILE_AUTOCAPTURE` | on | auto-capture on a sustained spike |
| `DUNBAR_PROFILE_INTERVAL_MS` | 2000 | sampling period |
| `DUNBAR_PROFILE_CPU_PCT` | 70 | breach threshold, % of one core |
| `DUNBAR_PROFILE_CPU_SUSTAIN_MS` | 15000 | how long it must be held |
| `DUNBAR_PROFILE_DURATION_MS` | 10000 | profile length |
| `DUNBAR_PROFILE_KEEP_SESSIONS` | 5 | sessions retained on disk |
| `DUNBAR_PROFILE_CPU_SCALE` | `cores` | `raw` to see Electron's own numbers |

## Layout

Pure, unit-tested logic is separated from the Electron wiring, per the `lib/` convention:

| File | Role |
| --- | --- |
| `lib/diagnostics/config.js` | env → config (pure) |
| `lib/diagnostics/detectors.js` | CPU rescaling, sustained-CPU watch, rate tracker, non-decay watch (pure) |
| `lib/diagnostics/redact.js` | SQL shaping, PII scrubbing, log-line parsers (pure) |
| `lib/diagnostics/writer.js` | rotating JSONL session writer |
| `lib/diagnostics/hooks.js` | the ipcMain / appdb / write-bridge wrappers |
| `lib/diagnostics/profiler.js` | CDP + `node:inspector` capture |
| `lib/diagnostics/rendererProbe.js` | guest-side long-task / rAF probe |
| `lib/diagnostics/summarize.js` | records → report (pure) |
| `lib/diagnostics/index.js` | Electron wiring + session lifecycle |
| `scripts/diagnose.mjs` | the reader |

`main.js` holds only five additive lines: `installEarly()` after the requires (it patches ipcMain
*registration*, so it must precede the first handler), `start()` in `whenReady`, `attachWebContents()`
for the shell and the app view, the `log`/`wrapSelfUpdatePoll` seams on the poll, and `shutdown()` on
`before-quit`.
