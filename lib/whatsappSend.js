'use strict';

// AGGRESSIVE-PREFILL WhatsApp auto-SEND for the Information Assistant's "Request updated information"
// flow, the WhatsApp sibling of lib/messagesSend.js. WhatsApp has no scripting dictionary and no
// "send this text" API, so there is exactly one way to deliver a message without the user touching the
// keyboard: open the chat with the body prefilled (`whatsapp://send?phone=…&text=…`), then press
// Return via System Events. That keystroke needs macOS ACCESSIBILITY (assistive) access — a DIFFERENT
// grant from the Messages "Automation" one.
//
// This module is the ONLY WhatsApp send path, and it is used ONLY by the AUTOMATIC request (the manual
// request-info flow deep-links a prefill the user sends themselves). Two consequences shape the design:
//
//   • FAIL-FAST WHEN UNTRUSTED. If Accessibility isn't granted we CANNOT complete the send, so we do
//     NOT open WhatsApp at all — otherwise every 30-minute background retry would pop WhatsApp to the
//     foreground with an unsent draft. We return `prefilled-only` + `needsAccessibilityPermission` so
//     the caller HOLDS the request (never crossing to iMessage) and the startup Accessibility prompt
//     gets the grant. Nothing is typed and nothing is opened.
//   • ARGV, NEVER INTERPOLATION. The URL (which contains the free-text body) is passed as ARGV to
//     osascript (`on run argv`), exactly like messagesSend, so quotes / newlines / `&` in the body
//     can't break or inject the AppleScript.
//
// Everything effectful (`spawnImpl`, the Accessibility `isTrusted` probe, the clock delay) is injected
// so the URL building, trust gating and result mapping unit-test without spawning osascript, opening
// WhatsApp, or touching the real permission state — see test/whatsappSend.test.js.

const { spawn } = require('node:child_process');

// A send is: open the URL scheme, wait for WhatsApp to switch to the chat + focus the composer, then
// one keystroke. The ceiling bounds a hung osascript (a stuck System Events Automation prompt, WhatsApp
// wedged) so it can't wedge the IPC — a never-answered prompt trips this and is treated as a failure.
const SEND_TIMEOUT_MS = 20000;

// How long to wait after opening `whatsapp://send?…` before pressing Return, giving WhatsApp time to
// come forward, switch to the chat, and focus the prefilled composer. Empirically ~1s is the floor on
// a warm app; we use a little more headroom since a cold WhatsApp launch is slower.
const SEND_DELAY_SECONDS = 1.5;

// The AppleScript source (argv-driven). `-` on the osascript command line reads the program from stdin;
// the trailing argv (the whatsapp:// URL, the delay in seconds) arrive as `on run argv`, never
// interpolated. `open location` launches the URL scheme (prefilling the chat); `keystroke return` sends
// it. A failure inside System Events (Accessibility/Automation denied, WhatsApp not frontmost) errors
// out and is classified by the caller.
const SEND_SCRIPT = `on run argv
	set waUrl to item 1 of argv
	set waDelay to (item 2 of argv) as real
	open location waUrl
	delay waDelay
	tell application "System Events"
		keystroke return
	end tell
	return "sent"
end run
`;

/**
 * Digits-only phone for the WhatsApp deep link. WhatsApp keys chats on the full international number,
 * so we keep every digit (including the country code) and drop separators / `+` / spaces. Mirrors the
 * app's `whatsappDigits`, minus the E.164 normalization (the app already stores canonical numbers).
 *
 * @param {string} phone
 * @returns {string} digits only ('' when there was nothing usable)
 */
function whatsappDigits(phone) {
  return typeof phone === 'string' ? phone.replace(/\D/g, '') : '';
}

/**
 * Build the `whatsapp://send?phone=…&text=…` deep link. The body is percent-encoded so quotes,
 * newlines, `&` and a full URL survive intact.
 *
 * @param {string} phone
 * @param {string} body
 * @returns {string}
 */
function buildWhatsappUrl(phone, body) {
  const digits = whatsappDigits(phone);
  const text = body ? `&text=${encodeURIComponent(body)}` : '';
  return `whatsapp://send?phone=${digits}${text}`;
}

/**
 * Spawn `osascript - <url> <delaySeconds>`, feed {@link SEND_SCRIPT} on stdin, collect stdout/stderr,
 * enforce a timeout, resolve `{ code, stdout, stderr, timedOut }`. Rejects only on a spawn/`error`
 * event. Injecting `spawnImpl` keeps it unit-testable without spawning a real osascript.
 *
 * @param {string} url the whatsapp:// deep link
 * @param {number} delaySeconds seconds to wait before the Return keystroke
 * @param {{ spawnImpl?: typeof spawn, timeoutMs?: number }} [o]
 * @returns {Promise<{ code: number|null, stdout: string, stderr: string, timedOut: boolean }>}
 */
function runOsascript(url, delaySeconds, { spawnImpl = spawn, timeoutMs = SEND_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawnImpl('osascript', ['-', url, String(delaySeconds)], {
        stdio: ['pipe', 'pipe', 'pipe'],
      });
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
 * Classify an osascript FAILURE. `denied` = macOS blocked the keystroke because System Events control
 * (Automation) isn't authorized — errAEEventNotPermitted (-1743) / procNotFound (-600) / the
 * "not authorized"/"not permitted" phrasing. Everything else is `failed` (the safe default the caller
 * also holds on). Note the ACCESSIBILITY grant is checked up front by the injected `isTrusted` probe,
 * so a stderr `denied` here specifically means the System-Events Apple-Events prompt was refused.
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
 * Aggressive-prefill WhatsApp send of `body` to `phone`. Never rejects — every outcome is a structured,
 * serializable result the app's `normalizeWhatsappResult` understands:
 *   sent            → { ok:true,  status:'sent' }
 *   held (no a11y)  → { ok:true,  status:'prefilled-only', reason, needsAccessibilityPermission:true }
 *   failure         → { ok:false, status:'failed', code, error }
 *
 * The Accessibility gate is FAIL-FAST: when `isTrusted()` is false we return `prefilled-only` WITHOUT
 * opening WhatsApp, so a background retry loop never pops WhatsApp with an unsent draft (see the module
 * header). A missing phone or empty body → `failed`/`unsupported`-shaped `{ ok:false }`.
 *
 * @param {{ phone?: string, body?: string }} params
 * @param {{
 *   spawnImpl?: typeof spawn,
 *   timeoutMs?: number,
 *   delaySeconds?: number,
 *   isTrusted?: () => boolean,   // macOS Accessibility (assistive) trust probe — injected from main
 * }} [o]
 * @returns {Promise<object>}
 */
async function sendWhatsapp(
  { phone, body } = {},
  { spawnImpl = spawn, timeoutMs = SEND_TIMEOUT_MS, delaySeconds = SEND_DELAY_SECONDS, isTrusted } = {},
) {
  const digits = whatsappDigits(phone);
  const b = typeof body === 'string' ? body : '';
  if (!digits || !b) {
    return {
      ok: false,
      status: 'failed',
      code: 'unsupported',
      error: 'whatsapp-send requires a phone number and a non-empty body.',
    };
  }

  // FAIL-FAST: without Accessibility we can't press Return, so we don't open WhatsApp at all. Report
  // it so the caller HOLDS (never crossing to iMessage) and the startup prompt gets the grant.
  const trusted = typeof isTrusted === 'function' ? isTrusted() !== false : true;
  if (!trusted) {
    return {
      ok: true,
      status: 'prefilled-only',
      reason: 'accessibility-not-granted',
      needsAccessibilityPermission: true,
    };
  }

  const url = buildWhatsappUrl(digits, b);
  let res;
  try {
    res = await runOsascript(url, delaySeconds, { spawnImpl, timeoutMs });
  } catch (err) {
    return { ok: false, status: 'failed', code: 'failed', error: err && err.message ? err.message : String(err) };
  }

  if (res.timedOut) {
    return { ok: false, status: 'failed', code: 'failed', error: 'The WhatsApp send timed out.' };
  }
  if (res.code === 0) {
    return { ok: true, status: 'sent' };
  }
  const stderr = typeof res.stderr === 'string' ? res.stderr.trim() : '';
  const code = classifyError(stderr);
  const result = { ok: false, status: 'failed', code, error: stderr || `osascript exited with code ${res.code}` };
  if (code === 'denied') result.needsAccessibilityPermission = true;
  return result;
}

module.exports = {
  SEND_TIMEOUT_MS,
  SEND_DELAY_SECONDS,
  SEND_SCRIPT,
  whatsappDigits,
  buildWhatsappUrl,
  runOsascript,
  classifyError,
  sendWhatsapp,
};
