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

# `pipefail` (set above) makes the pipeline exit with npm's status, not tee's.
{
  echo "===== dunbar-desktop run started $(date -u +%Y-%m-%dT%H:%M:%SZ) ====="
  npm start 2>&1
} | tee -a "$RUN_LOG"
