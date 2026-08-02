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

// Errors that are the EXPECTED consequence of killing the child while we're still feeding its stdin
// (cancel/kill): the pipe is torn down under in-flight writes. These must never surface as an
// uncaught exception ("write EPIPE" at WriteWrap.onWriteComplete) — the 'close' handler still
// resolves whatever results already arrived. ECONNRESET can appear on a socket-backed stdio too.
function isBrokenPipeError(err) {
  const code = err && err.code;
  return code === 'EPIPE' || code === 'ERR_STREAM_DESTROYED' || code === 'ECONNRESET';
}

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
 * Normalize one raw stdout JSON object from the INFO-response mode (`--info-jsonl`) into a canonical
 * per-reply result (or null if invalid). Mirrors `normalizeResultLine` but carries an `info` object
 * ({ email?, phone?, mailing_address?, birthday? }) instead of the Discover `extraction`. An OLDER
 * native binary that doesn't understand the info mode emits no `id`-keyed line here (its output has a
 * different shape), so this returns null → the caller gets `no-output` → no guess → graceful (no
 * proposal), matching the "no LLM → no review" gate.
 */
function normalizeInfoLine(obj) {
  if (!obj || typeof obj !== 'object' || typeof obj.id !== 'string') return null;
  const ok = obj.ok === true;
  const info = ok && obj.info && typeof obj.info === 'object' ? obj.info : null;
  return {
    id: obj.id,
    ok,
    info,
    ms: typeof obj.ms === 'number' ? obj.ms : null,
    error: typeof obj.error === 'string' ? obj.error : null,
  };
}

/** Default stdin serializer: one {id,text,is_from_me} JSON line per candidate (the Discover shape). */
function serializeCandidate(c) {
  // `is_from_me` gives the extractor SPEAKER CONTEXT (who sent the message) so it can attribute
  // first-person possessives ("my wife") to the sender, not blindly to the contact. Additive +
  // optional in the Swift/MLX InputLine; the deterministic guards remain the authority.
  return `${JSON.stringify({
    id: String(c.id),
    text: String(c.text || ''),
    is_from_me: c.is_from_me === undefined || c.is_from_me === null ? null : Number(c.is_from_me),
  })}\n`;
}

/**
 * Spawn `binaryPath args...`, stream `candidates` through its stdin/stdout JSONL protocol, and
 * resolve one result per candidate in INPUT ORDER.
 *
 * @param {string} binaryPath
 * @param {string[]} args
 * @param {Array<{id, text}>} candidates
 * `pause` is an optional feed gate ({ isPaused(), wait(), release() }): while `isPaused()` is true the
 * loop suspends BETWEEN lines (awaiting `wait()`) keeping the child alive; `release()` (called on abort)
 * wakes it so a cancel-while-paused breaks promptly.
 *
 * @param {{ spawnImpl?: typeof spawn, timeoutMs?: number, onResult?: (r)=>void, signal?: AbortSignal,
 *           pause?: { isPaused:()=>boolean, wait:()=>Promise<void>, release:()=>void } }} [o]
 * @returns {Promise<Array<{id, ok, extraction, ms, error}>>}
 */
function streamJsonl(binaryPath, args, candidates, {
  spawnImpl = spawn,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  onResult,
  signal,
  pause,
  // The stdin line serializer + stdout line normalizer are injectable so the SAME streaming machinery
  // drives both the Discover family/birthday protocol (default) and the text-back info-response
  // protocol (serializeInfoCandidate + normalizeInfoLine). Defaults preserve the original behavior.
  serialize = serializeCandidate,
  normalize = normalizeResultLine,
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
    let aborted = false;
    let stdoutBuf = '';
    let timer = null;

    const stdin = child.stdin;

    // Safe to keep writing? Guards every write behind the stream still being open, so a write that
    // races the kill is skipped rather than throwing/EPIPE-ing. Tolerates the injected fake stdin,
    // whose `writable`/`destroyed` are undefined (treated as "open").
    const stdinWritable = () => Boolean(stdin) && stdin.destroyed !== true && stdin.writable !== false;

    // End (not destroy) stdin so the child sees EOF; never throw if it's already torn down.
    const endStdin = () => {
      if (!stdin || typeof stdin.end !== 'function') return;
      try {
        if (stdin.destroyed !== true) stdin.end();
      } catch { /* already gone */ }
    };

    const onAbort = () => {
      aborted = true;
      // A cancel that arrives while PAUSED must wake the feed loop so it can observe `aborted` and
      // break — otherwise it would sit forever awaiting a resume that will never come.
      if (pause && typeof pause.release === 'function') pause.release();
      // Stop feeding the pipe BEFORE the kill so in-flight writes don't slam a broken pipe as loudly,
      // then hard-kill; the resulting 'close' resolves whatever results already streamed in.
      endStdin();
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
    };
    const finish = (fn, arg) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      fn(arg);
    };

    // EPIPE-safe: a killed child tears down stdin under our in-flight writes; without this listener
    // that becomes an uncaught 'error' on the stream ("write EPIPE"). Absorb pipe errors (expected on
    // cancel/kill); any other stdin error is non-fatal here too (the 'close' handler resolves the
    // results we have), so swallow it rather than crashing the whole extraction.
    if (stdin && typeof stdin.on === 'function') {
      stdin.on('error', () => { /* swallowed — see note above */ });
    }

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
      const result = normalize(obj);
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

    child.on('error', (err) => {
      // A broken pipe racing the kill is not a spawn failure — swallow it (the 'close' handler
      // resolves the results). A genuine spawn error (ENOENT, EACCES, …) still rejects.
      if (isBrokenPipeError(err)) return;
      finish(reject, err);
    });
    child.on('close', () => {
      if (stdoutBuf.trim()) handleLine(stdoutBuf); // trailing line without a newline
      const results = list.map((c) => byId.get(String(c.id)) || {
        id: String(c.id), ok: false, extraction: null, ms: null, error: 'no-output',
      });
      finish(resolve, results);
    });

    // Wait for the stream to drain (backpressure), but resolve PROMPTLY on cancel/close/error too so
    // a killed child never leaves this awaiting a 'drain' that will never come.
    const waitDrainOrStop = () => new Promise((res) => {
      if (aborted || settled || !stdin || typeof stdin.once !== 'function') { res(); return; }
      const done = () => {
        stdin.removeListener('drain', done);
        stdin.removeListener('close', done);
        stdin.removeListener('error', done);
        res();
      };
      stdin.once('drain', done);
      stdin.once('close', done);
      stdin.once('error', done);
    });

    // Feed candidates one JSONL line at a time. This is an async loop (not a tight synchronous one) so
    // a cancel between lines is observed PROMPTLY via the `aborted` flag, and backpressure is honoured
    // instead of unboundedly buffering into a pipe we might be about to kill.
    const writeCandidates = async () => {
      if (!stdin || typeof stdin.write !== 'function') return;
      for (const c of list) {
        if (aborted || settled || !stdinWritable()) break;
        // PAUSE: suspend the feed BETWEEN lines while paused — the child stays ALIVE (idle, waiting on
        // stdin) so resume is instant and never re-spawns or loses in-flight results. Mirrors the
        // `aborted`-flag pattern: cancel releases the gate (onAbort → pause.release) so we wake here,
        // re-check the loop guards, and break cleanly instead of writing to a killed helper.
        while (pause && typeof pause.isPaused === 'function' && pause.isPaused() && !aborted && !settled) {
          await pause.wait();
        }
        if (aborted || settled || !stdinWritable()) break;
        // Serialize this candidate to its stdin JSONL line (Discover shape by default; the info-mode
        // caller injects a serializer that also carries the requested `fields`).
        const payload = serialize(c);
        let flushed;
        try {
          flushed = stdin.write(payload);
        } catch {
          // The pipe was torn down between the guard and the write; the stdin 'error' listener (and
          // the 'close' handler) cover it. Stop writing.
          break;
        }
        if (flushed === false) {
          await waitDrainOrStop(); // honour backpressure; bail out at once if cancel/close intervened
          if (aborted || settled) break;
        }
      }
      // Close stdin so the child sees EOF and finishes — but only if we weren't cancelled (onAbort
      // already ended it before the kill) and the stream is still open.
      if (!aborted && !settled && stdinWritable()) endStdin();
    };

    // Fire-and-forget: the outer Promise settles on child 'close'/'error', never on this loop. A
    // rejection here would be an unhandled rejection, so guard it (pipe errors are already swallowed).
    writeCandidates().catch(() => { /* pipe teardown — handled by the stdin/child error listeners */ });
  });
}

module.exports = {
  DEFAULT_TIMEOUT_MS,
  normalizeResultLine,
  normalizeInfoLine,
  serializeCandidate,
  streamJsonl,
};
