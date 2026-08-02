'use strict';

// MLX provider (WS-D) — a one-click-downloadable local model (Llama-3.2-3B-Instruct-4bit) run
// through a BUNDLED native `mlx-runner` (native/mlx-runner, built on mlx-swift). "One-click" means
// the DOWNLOAD fetches WEIGHTS ONLY (lib/modelDownload.js); the runner ships with the app, exactly
// like the Apple FM `fm-extractor` helper.
//
// availability has TWO independent gates, reported distinctly so the UI can act on each:
//   * weights present on disk? (the one-click download target) — reason 'weights-missing',
//     downloadable:true → the settings UI shows a Download button.
//   * runner binary present?  (bundled; absent only in a dev tree that hasn't built it, or if the
//     mlx-swift build was timeboxed out) — reason 'runner-missing', downloadable:false.
//
// The runner speaks the SAME JSONL protocol as fm-extractor, so extraction reuses jsonlStream and the
// output flows into the shared guards unchanged. If the runner isn't built yet, extract() throws a
// clearly-documented error rather than silently returning nothing — this is the timeboxed seam the
// mlx-swift build leaves behind (see native/mlx-runner/README.md).

const path = require('node:path');
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const modelDownload = require('../modelDownload');
const { streamJsonl, normalizeInfoLine } = require('./jsonlStream');
const { serializeInfoCandidate } = require('./appleFm');

// Electron's `app` is only present in the packaged/dev main process. Requiring it from plain Node
// (e.g. `node --test`) degrades to null so path resolution falls back to the dev locations.
let electronApp = null;
try {
  electronApp = require('electron').app || null;
} catch {
  electronApp = null;
}

// Dev: the staged runner in native/mlx-runner/dist/ (binary + its required mlx-swift_Cmlx.bundle,
// produced by scripts/build-mlx-runner.sh via xcodebuild — plain `swift build` cannot compile MLX's
// Metal shaders, so it is NOT used). Prod: extraResources-embedded binary under
// Contents/Resources/mlx-runner/ (see electron-builder.cjs). In both cases the required resource
// bundles sit next to the binary so MLX finds default.metallib relative to the executable.
const DEV_RUNNER = path.join(__dirname, '..', '..', 'native', 'mlx-runner', 'dist', 'mlx-runner');

function isPackaged() {
  return Boolean(electronApp && electronApp.isPackaged);
}

/** Resolve the `mlx-runner` binary path for the current context (dev vs packaged). */
function resolveRunnerPath({ packaged = isPackaged() } = {}) {
  if (packaged) return path.join(process.resourcesPath || '', 'mlx-runner', 'mlx-runner');
  return DEV_RUNNER;
}

/** The default weights directory: `<userData>/models/llama-3.2-3b-4bit` (null outside Electron). */
function defaultModelDir() {
  if (electronApp && typeof electronApp.getPath === 'function') {
    try {
      return modelDownload.modelDir(electronApp.getPath('userData'));
    } catch {
      return null;
    }
  }
  return null;
}

function fileExists(p) {
  try {
    return Boolean(p) && fs.existsSync(p);
  } catch {
    return false;
  }
}

/**
 * Build the MLX provider instance.
 * @param {{ modelDir?: string, runnerPath?: string, spawnImpl?: typeof spawn,
 *           isModelDownloaded?: typeof modelDownload.isModelDownloaded }} [config]
 */
function createProvider(config = {}) {
  const modelDir = config.modelDir || defaultModelDir();
  const runnerPath = config.runnerPath || resolveRunnerPath();
  const spawnImpl = config.spawnImpl || spawn;
  const isModelDownloaded = config.isModelDownloaded || modelDownload.isModelDownloaded;

  return {
    id: 'mlx',

    async isAvailable() {
      const runnerPresent = fileExists(runnerPath);
      let weightsPresent = false;
      if (modelDir) {
        try {
          weightsPresent = await isModelDownloaded(modelDir);
        } catch {
          weightsPresent = false;
        }
      }

      if (!weightsPresent) {
        return {
          available: false,
          reason: 'weights-missing',
          detail: 'The local MLX model is not downloaded yet (~1.8 GB, one time).',
          weightsPresent: false,
          runnerPresent,
          downloadable: true,
        };
      }
      if (!runnerPresent) {
        return {
          available: false,
          reason: 'runner-missing',
          detail: 'The MLX runner is not installed in this build. Rebuild it with '
            + 'scripts/build-mlx-runner.sh (dev), or reinstall Dunbar (packaged).',
          weightsPresent: true,
          runnerPresent: false,
          downloadable: false,
        };
      }
      return {
        available: true,
        reason: null,
        detail: 'Local MLX model ready — runs entirely on this Mac.',
        weightsPresent: true,
        runnerPresent: true,
        downloadable: false,
      };
    },

    async extract(candidates, { onProgress, signal, pause, identity } = {}) {
      const list = Array.isArray(candidates) ? candidates : [];
      if (list.length === 0) return [];
      if (!modelDir || !fileExists(path.join(modelDir, 'config.json'))) {
        throw new Error('MLX weights are not present — download the model before extracting.');
      }
      if (!fileExists(runnerPath)) {
        // Timeboxed seam: the mlx-swift runner build did not produce a binary. WS-D fully wires the
        // provider + download + UI; when the runner is built, this path activates with no changes.
        throw new Error(
          `MLX runner not found at ${runnerPath}. Build it with scripts/build-mlx-runner.sh `
            + '(see native/mlx-runner/README.md). The provider, download, and UI are wired; only the '
            + 'native runner binary is missing.',
        );
      }
      let processed = 0;
      const total = list.length;
      // `--owner <name>` gives the runner's prompt preamble the user's identity (see appleFm). An
      // older runner build ignores the unknown flag + its value, so passing it is always safe.
      const ownerName = identity && identity.displayName ? String(identity.displayName).trim() : '';
      const args = ownerName
        ? ['--model', modelDir, '--jsonl', '--owner', ownerName]
        : ['--model', modelDir, '--jsonl'];
      return streamJsonl(runnerPath, args, list, {
        spawnImpl,
        signal,
        pause,
        onResult: (result) => {
          processed += 1;
          if (typeof onProgress === 'function') {
            // ADDITIVE index/extraction (see appleFm) so assistantJob can guard + tease each result as
            // it streams. Input-order streaming makes index = processed-1.
            onProgress({
              processed,
              total,
              index: processed - 1,
              id: result.id,
              extraction: result && result.ok ? result.extraction : null,
              result,
            });
          }
        },
      });
    },

    /**
     * TEXT-BACK info extraction for ONE reply via the native `--info-jsonl` mode. Returns a
     * structured guess ({ email?, phone?, mailing_address?, birthday? }) or null. Mirrors the Apple FM
     * provider; every value is re-validated downstream before it can become a proposal. Requires the
     * MLX runner to be built with the info mode (npm run build:mlx-runner).
     * @param {string} text  the friend's reply
     * @param {string[]} [requestedFields]  restrict extraction to these fields
     * @param {{ signal?: AbortSignal }} [opts]
     */
    async extractInfoAnswer(text, requestedFields, { signal } = {}) {
      const reply = String(text || '').trim();
      if (!reply) return null;
      if (!modelDir || !fileExists(path.join(modelDir, 'config.json'))) {
        throw new Error('MLX weights are not present — download the model before extracting.');
      }
      if (!fileExists(runnerPath)) {
        throw new Error(
          `MLX runner not found at ${runnerPath}. Build it with scripts/build-mlx-runner.sh.`,
        );
      }
      const fields = Array.isArray(requestedFields) && requestedFields.length ? requestedFields : [];
      const results = await streamJsonl(
        runnerPath,
        ['--model', modelDir, '--info-jsonl'],
        [{ id: '0', text: reply, fields }],
        { spawnImpl, signal, serialize: serializeInfoCandidate, normalize: normalizeInfoLine },
      );
      const r = Array.isArray(results) ? results[0] : null;
      return r && r.ok && r.info ? r.info : null;
    },
  };
}

module.exports = {
  DEV_RUNNER,
  isPackaged,
  resolveRunnerPath,
  defaultModelDir,
  createProvider,
};
