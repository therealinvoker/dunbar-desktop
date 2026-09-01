#!/usr/bin/env bash
#
# Launch the desktop app with a NON-DESTRUCTIVE run log.
#
# WHY THIS EXISTS: the habitual dev launch was
#
#     DUNBAR_DEBUG=1 npm start 2>&1 | tee /tmp/dunbar-cal.log
#
# `tee` without `-a` TRUNCATES its target, so every restart destroyed the previous run's log. That cost
# a real diagnostic window during a sync outage: the evidence for why the reusable sync port moved was
# overwritten by the very restart performed to investigate it.
#
# Each run here gets its OWN timestamped file under $DUNBAR_LOG_DIR, and the familiar stable path
# (/tmp/dunbar-cal.log) becomes a symlink to the current run — so `tail -f /tmp/dunbar-cal.log` still
# works while a restart can no longer erase history. Growth is bounded by pruning old run logs on both
# COUNT and TOTAL SIZE.
#
# Usage:  npm run start:log            (add DUNBAR_DEBUG=1 for verbose diagnostics)
# Env:    DUNBAR_LOG_DIR (default /tmp/dunbar-logs), DUNBAR_LOG (stable symlink path),
#         DUNBAR_LOG_KEEP (runs to keep, default 10), DUNBAR_LOG_MAX_BYTES (dir cap, default 200MB).

set -euo pipefail

LOG_DIR="${DUNBAR_LOG_DIR:-/tmp/dunbar-logs}"
STABLE_LOG="${DUNBAR_LOG:-/tmp/dunbar-cal.log}"
KEEP_RUNS="${DUNBAR_LOG_KEEP:-10}"
MAX_TOTAL_BYTES="${DUNBAR_LOG_MAX_BYTES:-209715200}"

mkdir -p "$LOG_DIR"

# A plain file at the stable path is a leftover from the legacy truncating `tee` launch. Archive it
# rather than clobbering it when we replace that path with a symlink — the whole point is to stop
# losing logs.
if [ -f "$STABLE_LOG" ] && [ ! -L "$STABLE_LOG" ]; then
  mv "$STABLE_LOG" "$LOG_DIR/dunbar-legacy-$(date +%Y%m%d-%H%M%S).log"
fi

# PID-suffixed so two launches in the same SECOND get separate files, and created with `touch` rather
# than a truncating redirect — this script must never be able to destroy an existing log.
RUN_LOG="$LOG_DIR/dunbar-$(date +%Y%m%d-%H%M%S)-$$.log"
touch "$RUN_LOG"
ln -sfn "$RUN_LOG" "$STABLE_LOG"

# Prune by count first, then keep deleting the oldest until the directory fits under the byte cap, so a
# few very long runs can't fill the disk. The in-flight run log is never a prune candidate.
prune_logs() {
  local old
  ls -1t "$LOG_DIR"/dunbar-*.log 2>/dev/null | tail -n "+$((KEEP_RUNS + 1))" | while IFS= read -r old; do
    [ "$old" = "$RUN_LOG" ] || rm -f "$old"
  done
  while true; do
    local total
    total=$(find "$LOG_DIR" -name 'dunbar-*.log' -type f -print0 2>/dev/null | xargs -0 stat -f%z 2>/dev/null | awk '{s+=$1} END {print s+0}')
    [ "$total" -le "$MAX_TOTAL_BYTES" ] && break
    old=$(ls -1tr "$LOG_DIR"/dunbar-*.log 2>/dev/null | grep -v -F -x "$RUN_LOG" | head -1)
    [ -n "$old" ] || break
    rm -f "$old"
  done
}
prune_logs

echo "[dev-log] run log: $RUN_LOG" >&2
echo "[dev-log] stable path: $STABLE_LOG -> $RUN_LOG (previous runs kept in $LOG_DIR)" >&2

APP="node_modules/electron/dist/Electron.app"

# A dev instance that outlived its shell keeps the SINGLE-INSTANCE LOCK, and a new launch then quits
# itself with "another Dunbar instance holds the single-instance lock". That failure is nearly silent —
# the terminal looks like a normal boot — so a stale orphan can absorb a whole debugging session while
# every "relaunch" quietly keeps testing the OLD build. Clear it before launching.
#
# Scoped to the DEV binary under node_modules on purpose: a packaged /Applications Dunbar.app is the
# user's real app and is never in scope for a dev script to kill.
if pgrep -f "$PWD/$APP/Contents/MacOS/Electron" >/dev/null 2>&1; then
  echo "[dev-log] a previous dev instance is still running — quitting it so this launch isn't" >&2
  echo "[dev-log] silently rejected by the single-instance lock." >&2
  pkill -f "$PWD/$APP/Contents/MacOS/Electron" 2>/dev/null || true
  sleep 2
  pkill -9 -f "$PWD/$APP/Contents/MacOS/Electron" 2>/dev/null || true
fi

# ── Launch via LaunchServices (`open`), NOT as a child of npm ────────────────────────────────────
#
# WHY: `npm start` spawns electron as a subprocess of the terminal, which makes the TERMINAL the
# "responsible process" for the launch. macOS attributes notification authorization to that responsible
# process, so the app bundle itself is never authorized — and an unauthorized app's Dock badge is
# dropped silently. `app.setBadgeCount()` returns success, the log shows the badge being set, and the
# tile stays empty. That is exactly the symptom that survived every in-app badge fix: the bug was in
# HOW dev launched, not in the badge code.
#
# `open` hands the launch to LaunchServices, so the app is its own responsible process with its own
# bundle identity (see resign-dev-electron.sh, which gives dev "Dunbar (Dev)" / com.dunbar.desktop.dev)
# and badges paint the same way they do for the packaged build.
#
# TRADE-OFF: the app is now DETACHED, so Ctrl-C here stops the log tail, not the app — quit it with
# Cmd-Q like a normal app. That detachment is also a fix in its own right: a dev run no longer dies
# when its shell closes.
if [ ! -d "$APP" ]; then
  echo "[dev-log] $APP missing — run npm install first." >&2
  exit 1
fi

# The prestart chain (dev re-sign, theme codegen, `build:web`, native helper builds) used to run
# implicitly because this script shelled out to `npm start`, and npm fires `prestart` around `start`.
# Launching the bundle directly skips that hook entirely, so it has to be invoked by hand — otherwise a
# dev run silently serves a STALE web bundle, which is the single easiest way to "fix" a bug and see no
# change. Note npm fires `prestart:log`, not `prestart`, for `npm run start:log`, so this is the only
# thing keeping the chain alive.
echo "[dev-log] running prestart (re-sign, theme, build:web, native helpers)…" >&2
npm run prestart 2>&1 | tee -a "$RUN_LOG"

# `open` starts a clean environment, so anything the app should see has to be forwarded explicitly.
# DUNBAR_* covers the dev toggles (DUNBAR_DEBUG, DUNBAR_NO_DOCK_ICON, …) without hardcoding a list.
ENV_ARGS=()
while IFS='=' read -r k v; do
  [ -n "$k" ] && ENV_ARGS+=(--env "$k=$v")
done < <(env | grep -E '^DUNBAR_[A-Z_]*=' || true)

echo "===== dunbar-desktop run started $(date -u +%Y-%m-%dT%H:%M:%SZ) =====" >> "$RUN_LOG"
if [ ${#ENV_ARGS[@]} -gt 0 ]; then
  echo "[dev-log] forwarding env: ${ENV_ARGS[*]}" >&2
fi

# --stdout/--stderr keep the run log working across the detached launch.
open -n -a "$PWD/$APP" --stdout "$RUN_LOG" --stderr "$RUN_LOG" "${ENV_ARGS[@]+"${ENV_ARGS[@]}"}" --args "$PWD"

echo "[dev-log] launched detached via LaunchServices (badges need this; see comment above)." >&2
echo "[dev-log] tailing $RUN_LOG — Ctrl-C stops the TAIL, the app keeps running (Cmd-Q to quit it)." >&2

# Follow the log so the terminal still behaves like the old foreground launch. `--pid` is not used:
# the app is detached and should outlive this tail.
tail -f "$RUN_LOG"
