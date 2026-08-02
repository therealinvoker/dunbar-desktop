'use strict';

// TRUE background send through macOS Messages for the Information Assistant's "Request updated
// information" flow (desktop Apple-Messages channel). Unlike the clipboard+open hand-off
// (dunbar-app/src/lib/desktop-text.ts → openDesktopTextComposer), this drives Messages via AppleScript
// so the composed message (which carries the private friend-update link) is SENT with no compose window
// and no paste. The app falls back to the clipboard+open composer whenever this returns not-ok.
//
// SECURITY / ROBUSTNESS — never string-interpolate into the AppleScript:
//   The `handle` (phone/email) and `body` (free text incl. a URL, quotes, newlines, `&`) are passed as
//   ARGV to the script (`osascript - <script on stdin> handle body`, consumed via `on run argv`). They
//   never touch the script SOURCE, so a quote/newline/URL in the body can't break the script or inject
//   AppleScript. Validated empirically on macOS 26.4: a body with newlines, `"`, `&` and a full URL
//   round-trips as literal argv.
//
// The script tries the iMessage service first, then falls back to the SMS service within the SAME run,
// returning "imessage" / "sms" on stdout so we can report which path delivered it.
//
// Everything is dependency-injectable (`spawnImpl`) so the result mapping is unit-tested WITHOUT
// spawning osascript or touching Messages — see test/messagesSend.test.js (mirrors lib/contactsWrite).

const { spawn } = require('node:child_process');

// A send is a fast local AppleEvent to Messages; keep a ceiling so a hung osascript (e.g. Messages
// wedged, or a stuck Automation prompt) can't wedge the IPC forever. The FIRST invocation also shows
// the one-time "Dunbar wants to control Messages" Automation prompt — that resolves quickly once the
// user answers, and a never-answered prompt is bounded by this timeout → treated as a failure so the
// app falls back to clipboard+open.
const SEND_TIMEOUT_MS = 15000;

// The AppleScript source (argv-driven). `-` on the osascript command line reads the program from
// stdin; the trailing argv (handle, body) arrive as `on run argv` items, never interpolated here.
const SEND_SCRIPT = `on run argv
	set targetHandle to item 1 of argv
	set messageBody to item 2 of argv
	tell application "Messages"
		try
			set imService to 1st account whose service type = iMessage
			send messageBody to participant targetHandle of imService
			return "imessage"
		on error errMsg number errNum
			try
				set smsService to 1st account whose service type = SMS
				send messageBody to participant targetHandle of smsService
				return "sms"
			on error errMsg2 number errNum2
				error errMsg2 number errNum2
			end try
		end try
	end tell
end run
`;

/**
 * Spawn `osascript - <handle> <body>`, feed {@link SEND_SCRIPT} on stdin, collect stdout/stderr,
 * enforce a timeout, and resolve `{ code, stdout, stderr, timedOut }`. Rejects only on a spawn/`error`
 * event. Injecting `spawnImpl` keeps this unit-testable without spawning a real osascript.
 *
 * @param {string} handle phone number or email of the participant
 * @param {string} body the full message text (may contain quotes / newlines / a URL)
 * @param {{ spawnImpl?: typeof spawn, timeoutMs?: number }} [o]
 * @returns {Promise<{ code: number|null, stdout: string, stderr: string, timedOut: boolean }>}
 */
function runOsascript(handle, body, { spawnImpl = spawn, timeoutMs = SEND_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      // `-` → read the script from stdin; the rest become argv for `on run argv`.
      child = spawnImpl('osascript', ['-', handle, body], { stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (err) {
      reject(err);
      return;
    }

    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    let timer = null;

    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    };

    if (timeoutMs && timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        try {
          child.kill('SIGKILL');
        } catch {
          /* already gone */
        }
      }, timeoutMs);
    }

    if (child.stdout) child.stdout.on('data', (d) => { stdout += d.toString(); });
    if (child.stderr) child.stderr.on('data', (d) => { stderr += d.toString(); });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ code, stdout, stderr, timedOut });
    });

    if (child.stdin) {
      try {
        child.stdin.write(SEND_SCRIPT);
        child.stdin.end();
      } catch {
        /* ignore — the child may have exited already */
      }
    }
  });
}

/**
 * Classify an osascript FAILURE (non-zero exit or a spawn error) into one of the structured codes.
 * The important one is `denied`: macOS blocks Apple events to Messages until the user approves the
 * one-time Automation prompt, surfacing as errAEEventNotPermitted (-1743) — and, when the target app
 * can't be reached at all, procNotFound (-600). We match those numbers AND the human-readable
 * "not authorized" / "not permitted" phrasing so the app can fall back to clipboard+open. Everything
 * else is `failed` (the safe default the fallback also covers).
 *
 * @param {string} stderr
 * @returns {'denied'|'failed'}
 */
function classifyError(stderr) {
  const s = typeof stderr === 'string' ? stderr : '';
  if (/-1743\b/.test(s) || /-600\b/.test(s) || /not authori[sz]ed/i.test(s) || /not permitted/i.test(s) || /errAEEventNotPermitted/i.test(s)) {
    return 'denied';
  }
  return 'failed';
}

/**
 * TRUE background-send `body` to `handle` via macOS Messages (iMessage first, SMS fallback). Never
 * rejects — every outcome is a structured, serializable result the renderer can branch on:
 *   success → { ok:true, via:'imessage'|'sms' }
 *   failure → { ok:false, code:'denied'|'unsupported'|'not-found'|'failed', error }
 * A `denied` code means the user hasn't granted Automation control of Messages (or declined it); the
 * app then falls back to the clipboard+open composer. Empty/invalid input → `unsupported`.
 *
 * @param {{ handle?: string, body?: string }} params
 * @param {{ spawnImpl?: typeof spawn, timeoutMs?: number }} [o]
 * @returns {Promise<{ ok:true, via:'imessage'|'sms' } | { ok:false, code:string, error:string }>}
 */
async function sendMessage({ handle, body } = {}, { spawnImpl = spawn, timeoutMs = SEND_TIMEOUT_MS } = {}) {
  const h = typeof handle === 'string' ? handle.trim() : '';
  const b = typeof body === 'string' ? body : '';
  if (!h || !b) {
    return { ok: false, code: 'unsupported', error: 'messages-send requires a non-empty handle and body.' };
  }

  let res;
  try {
    res = await runOsascript(h, b, { spawnImpl, timeoutMs });
  } catch (err) {
    // A spawn failure (osascript missing / not executable) — nothing was sent.
    return { ok: false, code: 'failed', error: err && err.message ? err.message : String(err) };
  }

  if (res.timedOut) {
    return { ok: false, code: 'failed', error: 'The Messages send timed out.' };
  }
  if (res.code === 0) {
    const via = res.stdout.trim() === 'sms' ? 'sms' : 'imessage';
    return { ok: true, via };
  }
  const stderr = typeof res.stderr === 'string' ? res.stderr.trim() : '';
  return { ok: false, code: classifyError(stderr), error: stderr || `osascript exited with code ${res.code}` };
}

module.exports = {
  SEND_TIMEOUT_MS,
  SEND_SCRIPT,
  runOsascript,
  classifyError,
  sendMessage,
};
