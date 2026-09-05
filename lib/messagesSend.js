'use strict';

// TRUE background send through macOS Messages for (a) the Information Assistant's "Request updated
// information" flow and (b) the single-friend "Messages" compose sending a photo/video from the
// desktop app. Unlike the clipboard+open hand-off (dunbar-app/src/lib/desktop-text.ts →
// openDesktopTextComposer), this drives Messages via AppleScript so the composed message (and, when
// present, a file attachment) is SENT with no compose window and no paste.
//
// SECURITY / ROBUSTNESS — never string-interpolate into the AppleScript:
//   The `handle` (phone/email), `body` (free text incl. a URL, quotes, newlines, `&`), and the
//   attachment PATH are passed as ARGV to the script (`osascript - <script on stdin> handle body
//   attachmentPath`, consumed via `on run argv`). They never touch the script SOURCE, so a
//   quote/newline/URL — or an odd file name — can't break the script or inject AppleScript. Validated
//   empirically on macOS 26.4: a body with newlines, `"`, `&` and a full URL round-trips as literal
//   argv, and `send (POSIX file <path>) to participant …` delivers a file (the Messages scripting
//   dictionary types the `send` direct parameter as `file` OR `text`, so body + file are two sends).
//
// SERVICE SELECTION (argv item 4, `forceService`):
//   - "sms"  → send over the SMS/text account (used when the friend's live thread is a GREEN service —
//              SMS/RCS/MMS — or the number isn't iMessage-deliverable), so we don't queue an
//              undeliverable blue bubble that reports success and then silently fails. GRACEFUL
//              FALLBACK: if this Mac has NO text account (Text Message Forwarding off), text is
//              impossible, so it drops to iMessage as a best-effort last resort rather than sending
//              nothing. The fallback fires ONLY when no SMS account exists — never after one is found —
//              so a send never goes out twice.
//   - ""      → the historical behaviour: try iMessage first, fall back to SMS within the SAME run.
// It returns "imessage" / "sms" on stdout so we can report which path delivered it. Within a service it
// sends the body first (when non-empty) and then the file (when a path is given). Callers resolve the
// right handle + service from the live conversation (lib/outboundTarget.js) before sending.
//
// Everything is dependency-injectable (`spawnImpl`, `fsImpl`) so the result mapping + path/handle
// validation are unit-tested WITHOUT spawning osascript, writing real files, or touching Messages —
// see test/messagesSend.test.js (mirrors lib/contactsWrite).

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// A send is a fast local AppleEvent to Messages; keep a ceiling so a hung osascript (e.g. Messages
// wedged, or a stuck Automation prompt) can't wedge the IPC forever. The FIRST invocation also shows
// the one-time "Dunbar wants to control Messages" Automation prompt — that resolves quickly once the
// user answers, and a never-answered prompt is bounded by this timeout → treated as a failure so the
// app falls back to clipboard+open.
const SEND_TIMEOUT_MS = 15000;

// The AppleScript source (argv-driven). `-` on the osascript command line reads the program from
// stdin; the trailing argv (handle, body, attachmentPath, forceService) arrive as `on run argv` items,
// never interpolated here. An empty `messageBody` / `attachmentPath` argv item means "skip that send",
// so a body-only, file-only, or body+file send all run through this one script. `forceService` = "sms"
// pins the SMS account (no iMessage attempt); "" keeps the iMessage-first, SMS-fallback behaviour.
const SEND_SCRIPT = `on run argv
	set targetHandle to item 1 of argv
	set messageBody to item 2 of argv
	set attachmentPath to item 3 of argv
	set forceService to ""
	if (count of argv) > 3 then set forceService to item 4 of argv
	tell application "Messages"
		if forceService is "sms" then
			-- Prefer the SMS/text account (this is where RCS/SMS/MMS green messages go). It may not
			-- exist when Text Message Forwarding is OFF, so ACQUIRE it defensively rather than letting a
			-- missing account throw the whole send.
			set smsService to missing value
			try
				set smsService to 1st account whose service type = SMS
			end try
			if smsService is not missing value then
				if messageBody is not "" then send messageBody to participant targetHandle of smsService
				if attachmentPath is not "" then send (POSIX file attachmentPath) to participant targetHandle of smsService
				return "sms"
			end if
			-- GRACEFUL FALLBACK: no text account is available on this Mac, so text (the intended path)
			-- is impossible. Rather than hard-failing and sending nothing, fall back to iMessage as a
			-- best-effort last resort so the message still leaves the Mac. This is only reached when SMS
			-- is genuinely unavailable — never after a real SMS account was found — so there is no
			-- double-send. (If the number isn't iMessage-deliverable either, Messages still surfaces the
			-- usual "Not Delivered", which is the honest outcome when neither path can reach them.)
			set imService to 1st account whose service type = iMessage
			if messageBody is not "" then send messageBody to participant targetHandle of imService
			if attachmentPath is not "" then send (POSIX file attachmentPath) to participant targetHandle of imService
			return "imessage"
		end if
		try
			set imService to 1st account whose service type = iMessage
			if messageBody is not "" then send messageBody to participant targetHandle of imService
			if attachmentPath is not "" then send (POSIX file attachmentPath) to participant targetHandle of imService
			return "imessage"
		on error errMsg number errNum
			try
				set smsService to 1st account whose service type = SMS
				if messageBody is not "" then send messageBody to participant targetHandle of smsService
				if attachmentPath is not "" then send (POSIX file attachmentPath) to participant targetHandle of smsService
				return "sms"
			on error errMsg2 number errNum2
				error errMsg2 number errNum2
			end try
		end try
	end tell
end run
`;

/**
 * Spawn `osascript - <handle> <body> <attachmentPath>`, feed {@link SEND_SCRIPT} on stdin, collect
 * stdout/stderr, enforce a timeout, and resolve `{ code, stdout, stderr, timedOut }`. Rejects only on a
 * spawn/`error` event. Injecting `spawnImpl` keeps this unit-testable without spawning a real osascript.
 *
 * @param {string} handle phone number or email of the participant
 * @param {string} body the full message text (may contain quotes / newlines / a URL); '' to skip
 * @param {string} attachmentPath absolute POSIX path to a file to send; '' to skip
 * @param {string} service "sms" to pin the SMS account; '' for iMessage-first with SMS fallback
 * @param {{ spawnImpl?: typeof spawn, timeoutMs?: number }} [o]
 * @returns {Promise<{ code: number|null, stdout: string, stderr: string, timedOut: boolean }>}
 */
function runOsascript(handle, body, attachmentPath, service, { spawnImpl = spawn, timeoutMs = SEND_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      // `-` → read the script from stdin; the rest become argv for `on run argv`.
      child = spawnImpl('osascript', ['-', handle, body, attachmentPath, service], { stdio: ['pipe', 'pipe', 'pipe'] });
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
 * Validate that `attachmentPath` points at an existing, readable regular file, returning a
 * human-readable error string or `null` when it's fine. Injecting `fsImpl` keeps this testable without
 * touching the disk. A missing/unreadable/non-file path is a caller/programming error (the file was
 * just written by main, or handed in by the app), so it maps to `not-found` rather than `denied`.
 *
 * @param {string} attachmentPath
 * @param {typeof fs} fsImpl
 * @returns {string|null}
 */
function validateAttachmentPath(attachmentPath, fsImpl) {
  let stat;
  try {
    stat = fsImpl.statSync(attachmentPath);
  } catch {
    return `Attachment file not found: ${attachmentPath}`;
  }
  if (!stat.isFile()) {
    return `Attachment path is not a file: ${attachmentPath}`;
  }
  try {
    const R_OK = fsImpl.constants ? fsImpl.constants.R_OK : 4;
    fsImpl.accessSync(attachmentPath, R_OK);
  } catch {
    return `Attachment file is not readable: ${attachmentPath}`;
  }
  return null;
}

/** A filesystem-safe base name for a temp attachment, derived from the renderer's file name. */
function safeAttachmentName(filename) {
  const base = typeof filename === 'string' ? filename.split(/[\\/]/).pop() : '';
  const cleaned = (base || '').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80);
  return cleaned || 'attachment';
}

/**
 * Materialize an attachment that arrived from the sandboxed renderer as base64 bytes (the desktop
 * <webview> can only hand us a `blob:`/`data:` payload, never a real path) into a private temp file so
 * the AppleScript `send (POSIX file …)` has something on disk to attach. Returns the absolute path; the
 * caller MUST {@link cleanupTempAttachment} it after the send. Injecting `fsImpl`/`tmpDir` keeps it
 * testable without writing to the real temp dir.
 *
 * @param {{ base64?: string, filename?: string }} attachment
 * @param {{ fsImpl?: typeof fs, tmpDir?: string }} [o]
 * @returns {string} absolute path to the written temp file
 */
function writeTempAttachment({ base64, filename } = {}, { fsImpl = fs, tmpDir = os.tmpdir() } = {}) {
  if (typeof base64 !== 'string' || base64 === '') {
    throw new Error('writeTempAttachment requires non-empty base64 data.');
  }
  const dir = fsImpl.mkdtempSync(path.join(tmpDir, 'dunbar-attach-'));
  const filePath = path.join(dir, safeAttachmentName(filename));
  fsImpl.writeFileSync(filePath, Buffer.from(base64, 'base64'));
  return filePath;
}

/** Best-effort removal of a temp attachment (and its unique parent dir). Never throws. */
function cleanupTempAttachment(filePath, { fsImpl = fs } = {}) {
  if (typeof filePath !== 'string' || filePath === '') return;
  try {
    fsImpl.rmSync(path.dirname(filePath), { recursive: true, force: true });
  } catch {
    /* already gone / not removable — nothing more we can do */
  }
}

/**
 * TRUE background-send `body` and/or a file attachment to `handle` via macOS Messages (iMessage first,
 * SMS fallback). Never rejects — every outcome is a structured, serializable result the renderer can
 * branch on:
 *   success → { ok:true, via:'imessage'|'sms' }
 *   failure → { ok:false, code:'denied'|'unsupported'|'not-found'|'failed', error, needsAutomationPermission? }
 * A `denied` code (also surfaced as `needsAutomationPermission:true`) means the user hasn't granted
 * Automation control of Messages (or declined it); the app then shows an actionable permission prompt.
 * A missing handle, or neither a body nor an attachment, → `unsupported`; a bad attachment path →
 * `not-found`.
 *
 * @param {{ handle?: string, body?: string, attachmentPath?: string, service?: 'imessage'|'sms' }} params
 *        `service:'sms'` pins the SMS account (no iMessage attempt); omit/'' for iMessage-first with an
 *        SMS fallback. Callers resolve this from the friend's live thread — see lib/outboundTarget.js.
 * @param {{ spawnImpl?: typeof spawn, timeoutMs?: number, fsImpl?: typeof fs }} [o]
 * @returns {Promise<{ ok:true, via:'imessage'|'sms' } | { ok:false, code:string, error:string, needsAutomationPermission?:boolean }>}
 */
async function sendMessage(
  { handle, body, attachmentPath, service } = {},
  { spawnImpl = spawn, timeoutMs = SEND_TIMEOUT_MS, fsImpl = fs } = {},
) {
  const h = typeof handle === 'string' ? handle.trim() : '';
  const b = typeof body === 'string' ? body : '';
  const a = typeof attachmentPath === 'string' ? attachmentPath.trim() : '';
  // Only "sms" is a directive to the script; any other value keeps the historical iMessage-first path.
  const svc = String(service || '').trim().toLowerCase() === 'sms' ? 'sms' : '';
  if (!h || (!b && !a)) {
    return {
      ok: false,
      code: 'unsupported',
      error: 'messages-send requires a non-empty handle and a body or an attachment.',
    };
  }
  if (a) {
    const pathError = validateAttachmentPath(a, fsImpl);
    if (pathError) {
      return { ok: false, code: 'not-found', error: pathError };
    }
  }

  let res;
  try {
    res = await runOsascript(h, b, a, svc, { spawnImpl, timeoutMs });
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
  const code = classifyError(stderr);
  const result = { ok: false, code, error: stderr || `osascript exited with code ${res.code}` };
  if (code === 'denied') result.needsAutomationPermission = true;
  return result;
}

module.exports = {
  SEND_TIMEOUT_MS,
  SEND_SCRIPT,
  runOsascript,
  classifyError,
  validateAttachmentPath,
  safeAttachmentName,
  writeTempAttachment,
  cleanupTempAttachment,
  sendMessage,
};
