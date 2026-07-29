#!/usr/bin/env bash
#
# Build the native Apple Intelligence helper (native/fm-helper → the `fm-extractor` Mach-O binary).
#
# This is the FIRST native (Swift) build in the desktop repo. `fm-extractor` wraps Apple's on-device
# FoundationModels framework; `main.js` spawns it (via lib/fmHelper.js) for the `check-apple-
# intelligence` availability probe (WS-A) and, later, the JSONL extraction path (WS-E). It builds
# only on macOS 26+ with a Swift 6 toolchain (that is where FoundationModels + guided generation
# ship); on anything older `swift build` fails and this script exits non-zero.
#
# Packaging (electron-builder.cjs) copies the built binary into Contents/Resources/fm-helper/ via
# `extraResources`, so the `prepack:mac` / `predist:mac` hooks run this first to embed a fresh binary.
# The output `.build/` tree is git-ignored — the binary is a build artifact, rebuilt on demand.
#
# Usage:  bash scripts/build-fm-helper.sh
# Prints the absolute path to the built binary on success.
set -euo pipefail

# Resolve the helper dir relative to this script, so it works from any cwd (npm hooks run from root).
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HELPER_DIR="$(cd "${SCRIPT_DIR}/../native/fm-helper" && pwd)"

if ! command -v swift >/dev/null 2>&1; then
  echo "[build-fm-helper] ERROR: 'swift' toolchain not found. Install Xcode / the Swift toolchain (macOS 26+)." >&2
  exit 1
fi

echo "[build-fm-helper] Building fm-extractor (release) in ${HELPER_DIR} …" >&2
# Route compiler progress to stderr so stdout stays clean for the final binary path.
swift build -c release --package-path "${HELPER_DIR}" 1>&2

# Ask SwiftPM where it put the release products, then locate the executable by name.
BIN_DIR="$(swift build -c release --package-path "${HELPER_DIR}" --show-bin-path 2>/dev/null)"
BIN_PATH="${BIN_DIR}/fm-extractor"

if [[ ! -x "${BIN_PATH}" ]]; then
  echo "[build-fm-helper] ERROR: expected binary not found at ${BIN_PATH}" >&2
  exit 1
fi

echo "[build-fm-helper] Built: ${BIN_PATH}" >&2
# stdout = just the path, so callers can capture it.
echo "${BIN_PATH}"
