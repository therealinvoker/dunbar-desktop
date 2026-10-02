'use strict';

// TRUE background send through macOS Mail.app — the email counterpart to lib/messagesSend.js, used by
// the `message_circle` broadcast when a recipient is routed to email (channel 'email', or channel
// 'auto' for someone with no phone). Unlike the user-driven web-compose hand-off (lib/mailCompose.js,
// which only lets a Gmail/Outlook compose URL open in the browser), this drives Mail via AppleScript so
// the message is composed and SENT with no visible compose window — mirroring the Messages path.
//
// SECURITY / ROBUSTNESS — never string-interpolate into the AppleScript:
//   The `to` address, `subject`, and `body` (free text incl. quotes, newlines, `&`, URLs) are passed
//   as ARGV to the script (`osascript - <script on stdin> address subject body`, consumed via
//   `on run argv`). They never touch the script SOURCE, so a quote/newline/URL can't break the script
//   or inject AppleScript — the same argv discipline proven in lib/messagesSend.js.
//
// ACCOUNT / DELIVERY:
//   `send` goes out through Mail's default outgoing account, so Mail must be configured with at least
//   one account. When it isn't (or the user declines the Automation prompt), the send fails and we
//   return a structured error — never a false success.
//
// PERMISSION:
//   The first invocation shows the one-time "Dunbar wants to control Mail" Automation prompt. A denial
//   surfaces as errAEEventNotPermitted (-1743) / procNotFound (-600) → code 'denied' /
//   needsMailAutomationPermission:true, distinct from the Messages Automation grant.
//
// Everything is dependency-injectable (`spawnImpl`) so the result mapping is unit-tested WITHOUT
// spawning osascript or touching Mail — see test/mailSend.test.js (mirrors test/messagesSend.test.js).

const { spawn } = require('node:child_process');

// A send is a fast local AppleEvent to Mail; keep a ceiling so a hung osascript (e.g. Mail wedged, or a
// stuck Automation prompt) can't wedge the IPC forever. The first invocation also shows the one-time
// "Dunbar wants to control Mail" Automation prompt — bounded by this timeout → treated as a failure.
const SEND_TIMEOUT_MS = 15000;

// The AppleScript source (argv-driven). `-` on the osascript command line reads the program from stdin;
// the trailing argv (address, subject, body, fromAccount) arrive as `on run argv` items, never
// interpolated here. `visible:false` keeps the composed message off-screen; `send` delivers it. When
// `fromAccount` (argv 4) is non-empty, Mail sends from THAT account instead of its default.
//
// IMPORTANT (empirically verified on macOS 26): a bare-email `sender` ("x@gmail.com") makes Mail PARK
// the message in the Outbox for a long time instead of sending; the reliable form is the account's
// "Full Name <email>". So we look up the account whose addresses include fromAccount and build that
// string at runtime from the `fromAccount` argv var (still never interpolated into the script source).
// If no account matches, we fall back to the raw value.
const SEND_SCRIPT = `on run argv
	set targetAddress to item 1 of argv
	set theSubject to item 2 of argv
	set theBody to item 3 of argv
	set fromAccount to ""
	if (count of argv) > 3 then set fromAccount to item 4 of argv
	tell application "Mail"
		if fromAccount is not "" then
			set senderString to fromAccount
			repeat with acct in accounts
				try
					if fromAccount is in (email addresses of acct) then
						set senderString to (full name of acct) & " <" & fromAccount & ">"
						exit repeat
					end if
				end try
			end repeat
			set newMessage to make new outgoing message with properties {sender:senderString, subject:theSubject, content:theBody, visible:false}
		else
			set newMessage to make new outgoing message with properties {subject:theSubject, content:theBody, visible:false}
		end if
		tell newMessage
			make new to recipient at end of to recipients with properties {address:targetAddress}
		end tell
		send newMessage
	end tell
	return "mail"
end run
`;

/**
 * Spawn `osascript - <address> <subject> <body>`, feed {@link SEND_SCRIPT} on stdin, collect
 * stdout/stderr, enforce a timeout, and resolve `{ code, stdout, stderr, timedOut }`. Rejects only on a
 * spawn/`error` event. Injecting `spawnImpl` keeps this unit-testable without spawning a real osascript.
 *
 * @param {string} address recipient email address
 * @param {string} subject the email subject (may contain quotes / newlines)
 * @param {string} body the full message text (may contain quotes / newlines / a URL)
 * @param {string} fromAccount the sender address to send from ('' → Mail's default outgoing account)
 * @param {{ spawnImpl?: typeof spawn, timeoutMs?: number }} [o]
 * @returns {Promise<{ code: number|null, stdout: string, stderr: string, timedOut: boolean }>}
 */
function runOsascript(address, subject, body, fromAccount, { spawnImpl = spawn, timeoutMs = SEND_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      // `-` → read the script from stdin; the rest become argv for `on run argv`.
      child = spawnImpl('osascript', ['-', address, subject, body, fromAccount], { stdio: ['pipe', 'pipe', 'pipe'] });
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
 * Classify an osascript FAILURE (non-zero exit or a spawn error) into a structured code. The important
 * one is `denied`: macOS blocks Apple events to Mail until the user approves the one-time Automation
 * prompt, surfacing as errAEEventNotPermitted (-1743) — and, when Mail can't be reached at all,
 * procNotFound (-600). We match those numbers AND the human-readable "not authorized" / "not permitted"
 * phrasing. Everything else is `failed` (the safe default).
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
 * TRUE background-send an email (`subject` + `body`) to `to` via macOS Mail. Never rejects — every
 * outcome is a structured, serializable result the caller can branch on:
 *   success → { ok:true, via:'email' }
 *   failure → { ok:false, code:'denied'|'unsupported'|'failed', error, needsMailAutomationPermission? }
 * A `denied` code (also surfaced as `needsMailAutomationPermission:true`) means the user hasn't granted
 * Automation control of Mail (or declined it). A missing address or body → `unsupported`.
 *
 * @param {{ to?: string, subject?: string, body?: string, fromAccount?: string }} params
 *        `fromAccount` sends from that address's Mail account; omit/'' for Mail's default account.
 * @param {{ spawnImpl?: typeof spawn, timeoutMs?: number }} [o]
 * @returns {Promise<{ ok:true, via:'email' } | { ok:false, code:string, error:string, needsMailAutomationPermission?:boolean }>}
 */
async function sendEmail({ to, subject, body, fromAccount } = {}, { spawnImpl = spawn, timeoutMs = SEND_TIMEOUT_MS } = {}) {
  const address = typeof to === 'string' ? to.trim() : '';
  const subj = typeof subject === 'string' ? subject : '';
  const b = typeof body === 'string' ? body : '';
  const from = typeof fromAccount === 'string' ? fromAccount.trim() : '';
  if (!address || !b) {
    return {
      ok: false,
      code: 'unsupported',
      error: 'mail-send requires a non-empty recipient address and a body.',
    };
  }

  let res;
  try {
    res = await runOsascript(address, subj, b, from, { spawnImpl, timeoutMs });
  } catch (err) {
    // A spawn failure (osascript missing / not executable) — nothing was sent.
    return { ok: false, code: 'failed', error: err && err.message ? err.message : String(err) };
  }

  if (res.timedOut) {
    return { ok: false, code: 'failed', error: 'The Mail send timed out.' };
  }
  if (res.code === 0) {
    return { ok: true, via: 'email' };
  }
  const stderr = typeof res.stderr === 'string' ? res.stderr.trim() : '';
  const code = classifyError(stderr);
  const result = { ok: false, code, error: stderr || `osascript exited with code ${res.code}` };
  if (code === 'denied') result.needsMailAutomationPermission = true;
  return result;
}

module.exports = {
  SEND_TIMEOUT_MS,
  SEND_SCRIPT,
  runOsascript,
  classifyError,
  sendEmail,
};
