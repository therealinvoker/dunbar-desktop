'use strict';

// Shared JSONL streaming runner for the native extractors (Apple FM's `fm-extractor` and the MLX
// `mlx-runner`). Both speak the SAME line protocol:
//   * stdin:  one {"id","text"} JSON line per candidate; stdin is closed to end the run.
//   * stdout: one {"id","ok","extraction","ms"} JSON line per candidate (logs go to stderr).
//
// This reads stdout incrementally (splitting on newlines) so each finished candidate fires
// `onResult` the moment its line arrives — enabling live progress — and always resolves an array of
// results 1:1 with the input (missing lines become { ok:false, error:'no-output' }). The
// child_process is injectable (`spawnImpl`) so callers are unit-testable without the real binaries.

const { spawn } = require('node:child_process');

// Safety net against a wedged child for a whole batch (NOT a per-candidate deadline). On-device
// inference is ~0.3–0.9s/candidate; WS-E bounds candidate counts via the scan scope.
const DEFAULT_TIMEOUT_MS = 30 * 60 * 1000;

/** Normalize one raw stdout JSON object into a canonical per-candidate result (or null if invalid). */
function normalizeResultLine(obj) {
  if (!obj || typeof obj !== 'object' || typeof obj.id !== 'string') return null;
  const ok = obj.ok === true;
  const extraction = ok && obj.extraction && typeof obj.extraction === 'object'
    ? {
      family: Array.isArray(obj.extraction.family) ? obj.extraction.family : [],
      birthdays: Array.isArray(obj.extraction.birthdays) ? obj.extraction.birthdays : [],
    }
    : null;
  return {
    id: obj.id,
    ok,
    extraction,
    ms: typeof obj.ms === 'number' ? obj.ms : null,
    error: typeof obj.error === 'string' ? obj.error : null,
  };
}

/**
 * Spawn `binaryPath args...`, stream `candidates` through its stdin/stdout JSONL protocol, and
 * resolve one result per candidate in INPUT ORDER.
 *
 * @param {string} binaryPath
 * @param {string[]} args
 * @param {Array<{id, text}>} candidates
 * @param {{ spawnImpl?: typeof spawn, timeoutMs?: number, onResult?: (r)=>void, signal?: AbortSignal }} [o]
 * @returns {Promise<Array<{id, ok, extraction, ms, error}>>}
 */
function streamJsonl(binaryPath, args, candidates, {
  spawnImpl = spawn,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  onResult,
  signal,
} = {}) {
  return new Promise((resolve, reject) => {
    const list = Array.isArray(candidates) ? candidates : [];
    const byId = new Map();
    let child;
    try {
      child = spawnImpl(binaryPath, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (err) {
      reject(err);
      return;
    }

    let settled = false;
    let stdoutBuf = '';
    let timer = null;

    const onAbort = () => {
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
    };
    const finish = (fn, arg) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      fn(arg);
    };

    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort);
    }
    if (timeoutMs && timeoutMs > 0) {
      timer = setTimeout(onAbort, timeoutMs);
    }

    const handleLine = (line) => {
      const trimmed = line.trim();
      if (!trimmed.startsWith('{')) return;
      let obj;
      try { obj = JSON.parse(trimmed); } catch { return; }
      const result = normalizeResultLine(obj);
      if (!result) return;
      byId.set(result.id, result);
      if (typeof onResult === 'function') {
        try { onResult(result); } catch { /* a progress-callback throw must not abort the run */ }
      }
    };

    if (child.stdout) {
      child.stdout.on('data', (d) => {
        stdoutBuf += d.toString();
        let nl = stdoutBuf.indexOf('\n');
        while (nl !== -1) {
          handleLine(stdoutBuf.slice(0, nl));
          stdoutBuf = stdoutBuf.slice(nl + 1);
          nl = stdoutBuf.indexOf('\n');
        }
      });
    }

    child.on('error', (err) => finish(reject, err));
    child.on('close', () => {
      if (stdoutBuf.trim()) handleLine(stdoutBuf); // trailing line without a newline
      const results = list.map((c) => byId.get(String(c.id)) || {
        id: String(c.id), ok: false, extraction: null, ms: null, error: 'no-output',
      });
      finish(resolve, results);
    });

    if (child.stdin) {
      try {
        for (const c of list) {
          // `is_from_me` gives the extractor SPEAKER CONTEXT (who sent the message) so it can attribute
          // first-person possessives ("my wife") to the sender, not blindly to the contact. Additive +
          // optional in the Swift/MLX InputLine; the deterministic guards remain the authority.
          child.stdin.write(`${JSON.stringify({
            id: String(c.id),
            text: String(c.text || ''),
            is_from_me: c.is_from_me === undefined || c.is_from_me === null ? null : Number(c.is_from_me),
          })}\n`);
        }
        child.stdin.end();
      } catch {
        /* child may have exited; close handler still resolves what we have */
      }
    }
  });
}

module.exports = {
  DEFAULT_TIMEOUT_MS,
  normalizeResultLine,
  streamJsonl,
};
