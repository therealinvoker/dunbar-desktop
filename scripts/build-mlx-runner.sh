#!/usr/bin/env bash
#
# Build the native MLX extractor runner (native/mlx-runner → the `mlx-runner` Mach-O binary) and
# STAGE it (plus its required resource bundles) into native/mlx-runner/dist/.
#
# `mlx-runner` is the bundled runtime for the 'mlx' model provider (lib/modelProviders/mlx.js): it
# loads a DOWNLOADED MLX model directory and does family/birthday JSON extraction, speaking the same
# stdin/stdout JSONL protocol as the Apple FM helper.
#
# WHY xcodebuild (not `swift build`):
#   mlx-swift's Metal kernels are NOT compiled by plain SwiftPM — `swift build` links a binary that
#   crashes at first GPU use with `libc++abi: terminating` (mlx::core::metal::load_library can't find
#   `default.metallib`). Only Xcode's build system compiles the shaders into
#   `mlx-swift_Cmlx.bundle/Contents/Resources/default.metallib`. mlx-swift-examples ships an `mlx-run`
#   wrapper for exactly this reason. So we build the SwiftPM package's scheme with xcodebuild.
#
# WHAT SHIPS TOGETHER:
#   The binary is statically linked (no non-system dylibs), but it loads TWO resource bundles by
#   locating them next to the executable:
#     * mlx-swift_Cmlx.bundle       — holds default.metallib (REQUIRED for any GPU op)
#     * swift-transformers_Hub.bundle
#   This script copies the binary + both bundles into native/mlx-runner/dist/ so there is ONE stable
#   directory that both dev (lib/modelProviders/mlx.js DEV_RUNNER) and packaging (electron-builder.cjs
#   extraResources) reference. dist/ is git-ignored.
#
# The FIRST build fetches packages + compiles MLX + the Metal kernels and can take several minutes.
# Requires macOS 14+ and Xcode (full Xcode, not just the Command Line Tools — the Metal toolchain).
#
# Usage:  bash scripts/build-mlx-runner.sh
# Prints the absolute path to the staged binary (native/mlx-runner/dist/mlx-runner) on success.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RUNNER_DIR="$(cd "${SCRIPT_DIR}/../native/mlx-runner" && pwd)"
DERIVED_DIR="${RUNNER_DIR}/.build/xcode"
DIST_DIR="${RUNNER_DIR}/dist"
SCHEME="MLXRunner"

if ! command -v xcodebuild >/dev/null 2>&1; then
  echo "[build-mlx-runner] ERROR: 'xcodebuild' not found. Install full Xcode (the Metal toolchain is" >&2
  echo "                    required to compile mlx-swift's shaders — Command Line Tools is not enough)." >&2
  exit 1
fi

echo "[build-mlx-runner] Building ${SCHEME} (Release) via xcodebuild in ${RUNNER_DIR} —" >&2
echo "                   first build fetches packages + compiles MLX and its Metal kernels (slow) …" >&2
# xcodebuild resolves a SwiftPM package only from the package directory (no -project for a bare
# Package.swift), so run it there.
( cd "${RUNNER_DIR}" && xcodebuild \
  -scheme "${SCHEME}" \
  -configuration Release \
  -destination 'platform=macOS,arch=arm64' \
  -derivedDataPath "${DERIVED_DIR}" \
  build 1>&2 )

PRODUCTS_DIR="${DERIVED_DIR}/Build/Products/Release"
BIN_SRC="${PRODUCTS_DIR}/mlx-runner"
METAL_BUNDLE="${PRODUCTS_DIR}/mlx-swift_Cmlx.bundle"

if [[ ! -x "${BIN_SRC}" ]]; then
  echo "[build-mlx-runner] ERROR: expected binary not found at ${BIN_SRC}" >&2
  exit 1
fi
if [[ ! -f "${METAL_BUNDLE}/Contents/Resources/default.metallib" ]]; then
  echo "[build-mlx-runner] ERROR: default.metallib missing from ${METAL_BUNDLE} — the Metal shaders did" >&2
  echo "                    not compile. Ensure FULL Xcode (not just Command Line Tools) is selected:" >&2
  echo "                    sudo xcode-select -s /Applications/Xcode.app/Contents/Developer" >&2
  exit 1
fi

# Stage the binary + its resource bundles into a single stable directory.
rm -rf "${DIST_DIR}"
mkdir -p "${DIST_DIR}"
cp -f "${BIN_SRC}" "${DIST_DIR}/mlx-runner"
cp -Rf "${METAL_BUNDLE}" "${DIST_DIR}/"
if [[ -d "${PRODUCTS_DIR}/swift-transformers_Hub.bundle" ]]; then
  cp -Rf "${PRODUCTS_DIR}/swift-transformers_Hub.bundle" "${DIST_DIR}/"
fi

BIN_PATH="${DIST_DIR}/mlx-runner"
echo "[build-mlx-runner] Staged: ${BIN_PATH} (+ mlx-swift_Cmlx.bundle)" >&2
echo "${BIN_PATH}"
