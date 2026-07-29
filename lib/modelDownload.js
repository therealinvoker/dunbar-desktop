'use strict';

// ONE-CLICK MLX MODEL DOWNLOAD (WS-D) — resumable, checksum-pinned fetch of the MLX weights the
// 'mlx' provider runs (mlx-community/Llama-3.2-3B-Instruct-4bit, the exact model the spike
// validated). This downloads WEIGHTS ONLY — the runner itself is bundled with the app.
//
// Design goals (see plan §F.1 / risk L4):
//   * checksum-pinned: every file has a SHA-256 baked into MLX_MODEL below, verified before a file is
//     accepted, so a corrupt/tampered download can never be run.
//   * resumable: a partial `<file>.part` is continued with an HTTP Range request; a server that
//     ignores Range (200 instead of 206) transparently restarts that file.
//   * progress: `onProgress` fires with per-file + overall byte counts so the UI can show a bar.
//   * destination: app.getPath('userData')/models/llama-3.2-3b-4bit/ (NOT bundled — keeps the DMG
//     small and side-steps redistribution). The caller passes the resolved dir.
//
// The network client (`fetchImpl`, default global fetch) and filesystem are injectable so the whole
// flow is unit-testable WITHOUT the 1.7 GB fetch — see test/modelDownload.test.js.

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

// The pinned MLX model. SHA-256 + sizes are the real content hashes of
// mlx-community/Llama-3.2-3B-Instruct-4bit (revision below), so verification is meaningful and a
// manual smoke check against already-local weights matches. Total ≈ 1.82 GB.
const MLX_MODEL = {
  id: 'llama-3.2-3b-4bit',
  repo: 'mlx-community/Llama-3.2-3B-Instruct-4bit',
  revision: '7f0dc925e0d0afb0322d96f9255cfddf2ba5636e',
  files: [
    { name: 'config.json', size: 1122, sha256: 'c546925585e48f43890d9dc5150df4fec73dd3780d92961c5ace451934cc4cd6' },
    { name: 'model.safetensors', size: 1807496278, sha256: 'd75e1ee0ea653cc5b76191ec934c7c0d568e94d4e47846619f1f4bc715b7b265' },
    { name: 'model.safetensors.index.json', size: 45720, sha256: '2ef31fa0b9dcda01f87835851d5e1d5a39ab6258ae618af6ea864c3747e556e4' },
    { name: 'special_tokens_map.json', size: 296, sha256: '6f38c73729248f6c127296386e3cdde96e254636cc58b4169d3fd32328d9a8ec' },
    { name: 'tokenizer.json', size: 17209920, sha256: '6b9e4e7fb171f92fd137b777cc2714bf87d11576700a1dcd7a399e7bbe39537b' },
    { name: 'tokenizer_config.json', size: 54558, sha256: '022d5ae3df4737998ab97d8f31ac2bcb4c06dd8ebe5a8aba2b4aceef1e5ea7d3' },
  ],
};

/** The Hugging Face `resolve` URL for one file at the pinned revision. */
function fileUrl(model, name) {
  return `https://huggingface.co/${model.repo}/resolve/${model.revision}/${name}`;
}

/** The on-disk model directory: `<userData>/models/<model.id>`. */
function modelDir(userDataPath, model = MLX_MODEL) {
  return path.join(userDataPath, 'models', model.id);
}

/** Total byte size of every file in the manifest (for overall progress + free-space checks). */
function totalBytes(model = MLX_MODEL) {
  return model.files.reduce((sum, f) => sum + f.size, 0);
}

/** Stream-hash a file → hex SHA-256. */
function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

/** Byte size of a file, or -1 when it does not exist / is unreadable. */
async function fileSize(filePath) {
  try {
    const st = await fsp.stat(filePath);
    return st.size;
  } catch {
    return -1;
  }
}

/**
 * Verify one downloaded file matches its manifest entry (size THEN sha256). Returns
 * { ok, reason? }. Never throws — a read error maps to ok:false.
 */
async function verifyFile(filePath, entry) {
  const size = await fileSize(filePath);
  if (size !== entry.size) return { ok: false, reason: 'size-mismatch' };
  try {
    const hash = await sha256File(filePath);
    if (hash !== entry.sha256) return { ok: false, reason: 'checksum-mismatch' };
  } catch {
    return { ok: false, reason: 'read-error' };
  }
  return { ok: true };
}

/**
 * Is the model fully present + valid on disk? By default this is a FAST check (every file exists at
 * exactly its manifest size) suitable for the availability gate. Pass `{ verifyChecksums: true }` to
 * additionally re-hash every file (slow — reads ~1.8 GB). Never throws.
 * @param {string} destDir
 * @param {{ model?, verifyChecksums?: boolean }} [o]
 */
async function isModelDownloaded(destDir, { model = MLX_MODEL, verifyChecksums = false } = {}) {
  for (const entry of model.files) {
    const target = path.join(destDir, entry.name);
    if (verifyChecksums) {
      const res = await verifyFile(target, entry);
      if (!res.ok) return false;
    } else if ((await fileSize(target)) !== entry.size) {
      return false;
    }
  }
  return true;
}

/**
 * Download one manifest file to `<destDir>/<name>`, resuming a prior `.part` when present and
 * verifying the SHA-256 before promoting it to the final name. Emits per-chunk progress via
 * `onChunk(receivedForThisFile)`. Skips work when the final file already verifies.
 *
 * @returns {Promise<{ skipped: boolean }>}
 */
async function downloadFile(destDir, entry, {
  model = MLX_MODEL,
  fetchImpl,
  onChunk,
  signal,
} = {}) {
  const finalPath = path.join(destDir, entry.name);
  const partPath = `${finalPath}.part`;

  // Already downloaded + valid → skip (idempotent re-runs / resume-after-restart).
  if ((await fileSize(finalPath)) === entry.size) {
    const res = await verifyFile(finalPath, entry);
    if (res.ok) {
      if (typeof onChunk === 'function') onChunk(entry.size);
      return { skipped: true };
    }
    await fsp.rm(finalPath, { force: true }); // corrupt final — redownload
  }

  let existing = await fileSize(partPath);
  if (existing < 0) existing = 0;
  if (existing > entry.size) { // stale/oversized part — start over
    await fsp.rm(partPath, { force: true });
    existing = 0;
  }
  if (existing > 0 && typeof onChunk === 'function') onChunk(existing);

  const headers = {};
  if (existing > 0) headers.Range = `bytes=${existing}-`;

  const doFetch = fetchImpl || globalThis.fetch;
  const response = await doFetch(fileUrl(model, entry.name), { headers, signal });
  if (!response || (!response.ok && response.status !== 206)) {
    const status = response ? response.status : 'no-response';
    throw new Error(`Download failed for ${entry.name}: HTTP ${status}`);
  }

  // If we requested a Range but the server sent a full 200, it ignored the resume — restart the file.
  let append = existing > 0;
  if (existing > 0 && response.status === 200) {
    append = false;
    existing = 0;
    await fsp.rm(partPath, { force: true });
  }

  await fsp.mkdir(destDir, { recursive: true });
  const out = fs.createWriteStream(partPath, { flags: append ? 'a' : 'w' });
  try {
    for await (const chunk of response.body) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      await new Promise((resolve, reject) => out.write(buf, (err) => (err ? reject(err) : resolve())));
      existing += buf.length;
      if (typeof onChunk === 'function') onChunk(existing);
    }
  } finally {
    await new Promise((resolve) => out.end(resolve));
  }

  const verified = await verifyFile(partPath, entry);
  if (!verified.ok) {
    await fsp.rm(partPath, { force: true }); // don't leave a poisoned part to "resume"
    throw new Error(`Verification failed for ${entry.name}: ${verified.reason}`);
  }
  await fsp.rename(partPath, finalPath);
  return { skipped: false };
}

/**
 * Download the whole model to `destDir`, resumable + checksum-pinned. Emits `onProgress` with
 * overall + per-file byte counts throughout; resolves { ok:true, dir } on success. Rejects on the
 * first fatal error (bad HTTP, checksum mismatch) or when aborted via `signal`.
 *
 * @param {{ destDir: string, model?, fetchImpl?, onProgress?: (p)=>void, signal?: AbortSignal }} o
 */
async function downloadModel({ destDir, model = MLX_MODEL, fetchImpl, onProgress, signal } = {}) {
  if (!destDir) throw new Error('downloadModel requires a destDir');
  await fsp.mkdir(destDir, { recursive: true });

  const overallTotal = totalBytes(model);
  // Bytes fully accounted for by completed files, so per-file progress can add on top.
  let completedBytes = 0;

  const emit = (fileEntry, fileReceived) => {
    if (typeof onProgress !== 'function') return;
    const received = completedBytes + fileReceived;
    onProgress({
      phase: 'downloading',
      file: fileEntry.name,
      fileReceived,
      fileTotal: fileEntry.size,
      received,
      total: overallTotal,
      percent: overallTotal > 0 ? Math.min(100, Math.round((received / overallTotal) * 100)) : 0,
    });
  };

  for (const entry of model.files) {
    if (signal && signal.aborted) throw new Error('Download cancelled');
    await downloadFile(destDir, entry, {
      model,
      fetchImpl,
      signal,
      onChunk: (fileReceived) => emit(entry, fileReceived),
    });
    completedBytes += entry.size;
  }

  if (typeof onProgress === 'function') {
    onProgress({ phase: 'done', received: overallTotal, total: overallTotal, percent: 100 });
  }
  return { ok: true, dir: destDir };
}

module.exports = {
  MLX_MODEL,
  fileUrl,
  modelDir,
  totalBytes,
  sha256File,
  fileSize,
  verifyFile,
  isModelDownloaded,
  downloadFile,
  downloadModel,
};
