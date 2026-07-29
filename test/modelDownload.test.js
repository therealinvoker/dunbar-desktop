'use strict';

// Unit tests for lib/modelDownload — the resumable, checksum-pinned MLX weights downloader. These
// NEVER hit the network or the real 1.7 GB model: the fetch client is dependency-injected and a tiny
// synthetic manifest (bytes generated + hashed in-process) stands in for the real files.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const {
  MLX_MODEL,
  fileUrl,
  modelDir,
  totalBytes,
  verifyFile,
  isModelDownloaded,
  downloadModel,
} = require('../lib/modelDownload');

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

// A synthetic two-file manifest with real content + hashes, so verification is meaningful.
function makeFixture() {
  const a = Buffer.from('config: hello world\n');
  const b = Buffer.from('X'.repeat(5000));
  const model = {
    id: 'test-model',
    repo: 'test/repo',
    revision: 'rev1',
    files: [
      { name: 'config.json', size: a.length, sha256: sha256(a) },
      { name: 'weights.bin', size: b.length, sha256: sha256(b) },
    ],
  };
  return { model, bytes: { 'config.json': a, 'weights.bin': b } };
}

// A fake fetch honoring (optionally) Range, and able to inject a corruption for a named file.
function makeFetch(bytesByName, { honorRange = true, corrupt = null, chunkSize = 512 } = {}) {
  return async (url, { headers = {} } = {}) => {
    const name = url.split('/').pop();
    let content = bytesByName[name];
    if (!content) return { ok: false, status: 404, body: (async function* () {})() };
    if (corrupt === name) content = Buffer.concat([content.subarray(0, content.length - 1), Buffer.from('!')]);

    let status = 200;
    let start = 0;
    const range = headers.Range || headers.range;
    if (honorRange && range) {
      const m = /bytes=(\d+)-/.exec(range);
      if (m) {
        start = parseInt(m[1], 10);
        status = 206;
      }
    }
    const slice = content.subarray(start);
    async function* body() {
      for (let i = 0; i < slice.length; i += chunkSize) {
        yield slice.subarray(i, i + chunkSize);
      }
    }
    return { ok: true, status, headers: { get: () => null }, body: body() };
  };
}

async function tmpDir() {
  return fsp.mkdtemp(path.join(os.tmpdir(), 'dunbar-mlx-'));
}

test('MLX_MODEL manifest is well-formed (pinned sizes + 64-hex sha256 per file)', () => {
  assert.ok(MLX_MODEL.files.length >= 5);
  for (const f of MLX_MODEL.files) {
    assert.ok(typeof f.name === 'string' && f.name.length > 0);
    assert.ok(Number.isInteger(f.size) && f.size > 0);
    assert.match(f.sha256, /^[0-9a-f]{64}$/);
  }
  assert.ok(totalBytes(MLX_MODEL) > 1_000_000_000); // ~1.8 GB
  assert.strictEqual(fileUrl(MLX_MODEL, 'config.json'),
    `https://huggingface.co/${MLX_MODEL.repo}/resolve/${MLX_MODEL.revision}/config.json`);
});

test('modelDir composes <userData>/models/<id>', () => {
  const dir = modelDir('/tmp/ud', MLX_MODEL);

  assert.strictEqual(dir, path.join('/tmp/ud', 'models', 'llama-3.2-3b-4bit'));
});

test('downloadModel fetches every file, verifies checksums, and reports progress to 100%', async () => {
  const { model, bytes } = makeFixture();
  const dir = await tmpDir();
  const progress = [];

  const res = await downloadModel({
    destDir: dir,
    model,
    fetchImpl: makeFetch(bytes),
    onProgress: (p) => progress.push(p),
  });

  assert.strictEqual(res.ok, true);
  const downloaded = await isModelDownloaded(dir, { model, verifyChecksums: true });
  assert.strictEqual(downloaded, true);
  const last = progress[progress.length - 1];
  assert.strictEqual(last.percent, 100);
  assert.strictEqual(last.phase, 'done');
});

test('downloadModel resumes a partial .part via a Range request', async () => {
  const { model, bytes } = makeFixture();
  const dir = await tmpDir();
  // Pre-seed a partial weights.bin.part (first 2000 bytes already fetched).
  await fsp.mkdir(dir, { recursive: true });
  const partial = bytes['weights.bin'].subarray(0, 2000);
  await fsp.writeFile(path.join(dir, 'weights.bin.part'), partial);

  let sawRange = false;
  const baseFetch = makeFetch(bytes, { honorRange: true });
  const fetchImpl = async (url, opts) => {
    if ((opts.headers.Range || opts.headers.range) && url.endsWith('weights.bin')) sawRange = true;
    return baseFetch(url, opts);
  };

  await downloadModel({ destDir: dir, model, fetchImpl });

  assert.strictEqual(sawRange, true, 'expected a Range request to resume the partial file');
  const finalBuf = await fsp.readFile(path.join(dir, 'weights.bin'));
  assert.strictEqual(finalBuf.length, model.files[1].size);
  assert.strictEqual(sha256(finalBuf), model.files[1].sha256);
});

test('downloadModel restarts a file when the server ignores Range (200 not 206)', async () => {
  const { model, bytes } = makeFixture();
  const dir = await tmpDir();
  await fsp.mkdir(dir, { recursive: true });
  await fsp.writeFile(path.join(dir, 'weights.bin.part'), bytes['weights.bin'].subarray(0, 2000));

  await downloadModel({ destDir: dir, model, fetchImpl: makeFetch(bytes, { honorRange: false }) });

  const finalBuf = await fsp.readFile(path.join(dir, 'weights.bin'));
  assert.strictEqual(sha256(finalBuf), model.files[1].sha256);
});

test('downloadModel rejects on a checksum mismatch and leaves no poisoned .part', async () => {
  const { model, bytes } = makeFixture();
  const dir = await tmpDir();

  await assert.rejects(
    () => downloadModel({ destDir: dir, model, fetchImpl: makeFetch(bytes, { corrupt: 'weights.bin' }) }),
    /Verification failed for weights\.bin: checksum-mismatch/,
  );
  assert.strictEqual(fs.existsSync(path.join(dir, 'weights.bin.part')), false);
  assert.strictEqual(fs.existsSync(path.join(dir, 'weights.bin')), false);
});

test('downloadModel skips already-complete files on a re-run (idempotent)', async () => {
  const { model, bytes } = makeFixture();
  const dir = await tmpDir();
  await downloadModel({ destDir: dir, model, fetchImpl: makeFetch(bytes) });

  let fetches = 0;
  const countingFetch = async (url, opts) => { fetches += 1; return makeFetch(bytes)(url, opts); };
  await downloadModel({ destDir: dir, model, fetchImpl: countingFetch });

  assert.strictEqual(fetches, 0, 'a second run should fetch nothing when all files already verify');
});

test('downloadModel aborts promptly when the signal is already aborted', async () => {
  const { model, bytes } = makeFixture();
  const dir = await tmpDir();
  const controller = new AbortController();
  controller.abort();

  await assert.rejects(
    () => downloadModel({ destDir: dir, model, fetchImpl: makeFetch(bytes), signal: controller.signal }),
    /cancelled/i,
  );
});

test('verifyFile flags size + checksum mismatches distinctly', async () => {
  const dir = await tmpDir();
  const p = path.join(dir, 'f.bin');
  const content = Buffer.from('abc');
  await fsp.writeFile(p, content);

  const good = await verifyFile(p, { size: 3, sha256: sha256(content) });
  const badSize = await verifyFile(p, { size: 4, sha256: sha256(content) });
  const badHash = await verifyFile(p, { size: 3, sha256: 'f'.repeat(64) });

  assert.deepStrictEqual(good, { ok: true });
  assert.strictEqual(badSize.reason, 'size-mismatch');
  assert.strictEqual(badHash.reason, 'checksum-mismatch');
});
