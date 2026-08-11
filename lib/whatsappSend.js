'use strict';

// "Aggressive prefill" WhatsApp auto-SEND for the desktop shell.
//
// Today Dunbar can only PREFILL WhatsApp: it opens `whatsapp://send?phone=…&text=…` so the draft lands
// in the composer and the user taps send. This module does "Option 1 aggressive prefill" — it opens
// that SAME deep link (draft lands in the composer) and then drives a single Return keystroke through
// macOS System Events so the message actually SENDS, with a clean fall back to plain prefill whenever it
// can't (no Accessibility grant, WhatsApp missing, send unconfirmable).
//
// Modeled on lib/messagesSend.js: an argv-driven `osascript` invocation fed on stdin, an INJECTABLE
// `spawnImpl` so the logic is unit-testable WITHOUT spawning a real osascript / touching WhatsApp, a
// timeout ceiling, and STRUCTURED result codes. See test/whatsappSend.test.js.
//
// SECURITY / ROBUSTNESS — never string-interpolate into the AppleScript:
//   The deep-link URL is built HERE (digits-only phone, URL-encoded body — mirroring
//   dunbar-app/src/lib/text-client.ts `buildWhatsAppUrl`) and passed as a single ARGV item to the
//   script (`osascript - <script on stdin> <url>`, consumed via `on run argv`). It never touches the
//   script SOURCE, so a body with quotes / newlines / `&` — or an odd phone — can't break the script or
//   inject AppleScript. `whatsappDigits` additionally strips the phone to digits only, so nothing but
//   `[0-9]` ever reaches the `phone=` field.
//
// PERMISSION REALITY: driving `keystroke return` via System Events requires the macOS Accessibility
// (assistive access) grant for the app. Unlike Automation control of a NAMED app, Accessibility is a
// process-wide "control your computer" grant. We PROBE it first (probeAccessibility) and, when it's
// absent, skip the keystroke entirely and just prefill — so the caller always gets a draft in the
// composer and can fall back to "user taps send".

const { spawn } = require('node:child_process');

// The full round-trip is: open the deep link → activate WhatsApp → wait for the composer → keystroke
// return. Keep a ceiling so a hung osascript (WhatsApp wedged, a stuck TCC prompt, a composer that
// never focuses) can't wedge the IPC forever. The FIRST send may also surface the one-time Accessibility
// prompt; a never-answered prompt is bounded by this timeout → treated as a failure so the caller falls
// back to plain prefill.
const WHATSAPP_SEND_TIMEOUT_MS = 15000;

// The accessibility probe is a trivial local AppleEvent; keep its own (short) ceiling so a wedged
// System Events can't stall the whole send behind the probe.
const ACCESSIBILITY_PROBE_TIMEOUT_MS = 5000;

// Seconds to let WhatsApp bring its window forward and focus the composer before we press Return. The
// deep link populates the composer asynchronously; pressing Return too early sends nothing (or worse,
// hits the wrong field). Tuned conservatively — the timeout ceiling above still bounds the worst case.
const COMPOSER_SETTLE_SECONDS = 1.2;

// Deep link to System Settings ▸ Privacy & Security ▸ Accessibility (Ventura/Sonoma+), plus the broader
// Privacy & Security root as a fallback if the specific anchor ever fails. Mirrors lib/fda.js's
// FDA_SETTINGS_URL pair. main.js performs the actual `shell.openExternal`. Accessibility (unlike some
// TCC permissions) can't be popped programmatically, so guiding the user to this pane is the max
// achievable.
const ACCESSIBILITY_SETTINGS_URL =
  'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility';
const ACCESSIBILITY_SETTINGS_FALLBACK_URL =
  'x-apple.systempreferences:com.apple.preference.security?Privacy';

// One-time guidance surfaced to the user when the Accessibility grant is missing (the helper returns
// `prefilled-only` until they grant it). Kept here so the IPC layer and any UI share one string.
const ACCESSIBILITY_GUIDANCE =
  'To let Dunbar send WhatsApp messages automatically, grant Accessibility control: System Settings ▸ ' +
  'Privacy & Security ▸ Accessibility, then enable Dunbar. Until then, WhatsApp opens with your message ' +
  'pre-filled and you tap send.';

// PROBE: does this process have the Accessibility grant needed to drive System Events? `UI elements
// enabled` is a System Events property that reports whether assistive access is enabled for the calling
// process — reading it does NOT itself require the grant, so it's a safe, side-effect-free probe. Returns
// "true"/"false" on stdout. Passed on stdin, no argv.
const ACCESSIBILITY_PROBE_SCRIPT = `tell application "System Events"
	return (UI elements enabled) as text
end tell
`;

// PREFILL-ONLY: just open the deep link so the draft lands in the composer (the current behavior). Used
// when Accessibility is absent. The URL is argv item 1 — never interpolated.
const PREFILL_SCRIPT = `on run argv
	set targetUrl to item 1 of argv
	open location targetUrl
	return "prefilled"
end run
`;

// AGGRESSIVE PREFILL + SEND: open the deep link (draft lands), bring WhatsApp forward, wait for the
// composer, then press Return via System Events so the message SENDS. The URL is argv item 1 (never
// interpolated) and the settle delay is argv item 2 (a plain number we format ourselves). `open
// location` runs FIRST, so even if the System Events block later errors (Accessibility revoked
// mid-flight), the draft is already prefilled — the caller can treat that as prefilled-only.
const SEND_SCRIPT = `on run argv
	set targetUrl to item 1 of argv
	set settleDelay to (item 2 of argv) as number
	open location targetUrl
	tell application "WhatsApp" to activate
	delay settleDelay
	tell application "System Events"
		tell application process "WhatsApp"
			set frontmost to true
		end tell
		keystroke return
	end tell
	return "sent"
end run
`;

/**
 * Digits-only phone for the WhatsApp deep link. WhatsApp keys chats on the full international number;
 * this strips every non-digit (a leading `+`, spaces, dashes, parens) so ONLY `[0-9]` reaches the
 * `phone=` field. Mirrors dunbar-app/src/lib/text-client.ts `whatsappDigits` (the app canonicalizes to
 * E.164 first; the desktop caller hands us an already-canonical number, so we just strip). An empty
 * string means we had nothing usable.
 *
 * @param {string} phone
 * @returns {string}
 */
function whatsappDigits(phone) {
  return (typeof phone === 'string' ? phone : '').replace(/\D/g, '');
}

/**
 * Build the WhatsApp app deep link (`whatsapp://send`) for a number + optional body. Mirrors
 * dunbar-app/src/lib/text-client.ts `buildWhatsAppUrl`: digits-only phone, URL-encoded body.
 *
 * @param {string} phone
 * @param {string} [body]
 * @returns {string}
 */
function buildWhatsAppUrl(phone, body) {
  const digits = whatsappDigits(phone);
  const text = body ? `&text=${encodeURIComponent(body)}` : '';
  return `whatsapp://send?phone=${digits}${text}`;
}

/**
 * Spawn `osascript - <args…>`, feed `script` on stdin, collect stdout/stderr, enforce a timeout, and
 * resolve `{ code, stdout, stderr, timedOut }`. Rejects only on a spawn/`error` event. Injecting
 * `spawnImpl` keeps this unit-testable without spawning a real osascript. Mirrors
 * lib/messagesSend.js `runOsascript`, generalized to take the script source + argv so the probe, the
 * prefill and the send can all share it.
 *
 * @param {string} script the AppleScript source (fed on stdin)
 * @param {string[]} args argv passed after `-` (consumed via `on run argv`)
 * @param {{ spawnImpl?: typeof spawn, timeoutMs?: number }} [o]
 * @returns {Promise<{ code: number|null, stdout: string, stderr: string, timedOut: boolean }>}
 */
function runOsascript(script, args, { spawnImpl = spawn, timeoutMs = WHATSAPP_SEND_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      // `-` → read the script from stdin; the rest become argv for `on run argv`.
      child = spawnImpl('osascript', ['-', ...args], { stdio: ['pipe', 'pipe', 'pipe'] });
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
        child.stdin.write(script);
        child.stdin.end();
      } catch {
        /* ignore — the child may have exited already */
      }
    }
  });
}

/**
 * Classify an osascript FAILURE (non-zero exit or spawn error) into one of the structured codes. The
 * important one is `denied`: macOS blocks System Events keystrokes/`frontmost` until the app has the
 * Accessibility grant, surfacing as errAEEventNotPermitted (-1743), the classic assistive-access errors
 * (-1719 / -25211), procNotFound (-600 — the app couldn't be reached), and the human-readable
 * "not authorized" / "not permitted" / "not allowed assistive access" phrasings. A `denied` send still
 * leaves the draft prefilled (open location ran first), so the caller degrades to prefilled-only rather
 * than a hard failure. Everything else is `failed`.
 *
 * @param {string} stderr
 * @returns {'denied'|'failed'}
 */
function classifyError(stderr) {
  const s = typeof stderr === 'string' ? stderr : '';
  if (
    /-1743\b/.test(s) ||
    /-1719\b/.test(s) ||
    /-25211\b/.test(s) ||
    /-600\b/.test(s) ||
    /not authori[sz]ed/i.test(s) ||
    /not permitted/i.test(s) ||
    /assistive access/i.test(s) ||
    /errAEEventNotPermitted/i.test(s) ||
    /accessibility/i.test(s)
  ) {
    return 'denied';
  }
  return 'failed';
}

/**
 * Probe whether this process can drive System Events (the Accessibility grant). Runs
 * {@link ACCESSIBILITY_PROBE_SCRIPT} and maps the result:
 *   - stdout "true"  → { trusted: true }
 *   - stdout "false" → { trusted: false } (grant not given)
 *   - error / timeout / spawn failure → { trusted: false, error } (treat unknown as untrusted so we
 *     degrade to prefill rather than firing a keystroke we're not sure is allowed)
 * Never rejects. Injecting `spawnImpl` keeps it unit-testable without spawning osascript.
 *
 * @param {{ spawnImpl?: typeof spawn, timeoutMs?: number }} [o]
 * @returns {Promise<{ trusted: boolean, error?: string }>}
 */
async function probeAccessibility({ spawnImpl = spawn, timeoutMs = ACCESSIBILITY_PROBE_TIMEOUT_MS } = {}) {
  let res;
  try {
    res = await runOsascript(ACCESSIBILITY_PROBE_SCRIPT, [], { spawnImpl, timeoutMs });
  } catch (err) {
    return { trusted: false, error: err && err.message ? err.message : String(err) };
  }
  if (res.timedOut) return { trusted: false, error: 'The Accessibility probe timed out.' };
  if (res.code === 0) {
    return { trusted: res.stdout.trim().toLowerCase() === 'true' };
  }
  const stderr = typeof res.stderr === 'string' ? res.stderr.trim() : '';
  return { trusted: false, error: stderr || `osascript exited with code ${res.code}` };
}

/**
 * "Aggressive prefill" WhatsApp send. Opens the deep link so the draft lands in the composer and, when
 * the Accessibility grant allows it, presses Return via System Events so the message SENDS. NEVER
 * rejects on the happy path — every outcome is a structured, serializable result the caller can branch
 * on:
 *
 *   SENT           → { ok:true,  status:'sent' }
 *                    The draft landed and Return was pressed (fire-and-forget: we can't truly confirm
 *                    WhatsApp delivered it — see the module limitation note).
 *   PREFILLED-ONLY → { ok:true,  status:'prefilled-only', reason, needsAccessibilityPermission? }
 *                    The draft landed in the composer but we did NOT (or couldn't confirm we) sent it,
 *                    so the caller falls back to "user taps send". `reason`:
 *                      'no-accessibility'  → the Accessibility grant is missing/denied (also sets
 *                                            needsAccessibilityPermission:true so the caller can surface
 *                                            the one-time grant guidance).
 *   FAILED         → { ok:false, status:'failed', code, error }
 *                    Nothing usable happened. `code`: 'unsupported' (no phone), 'open-failed' (the deep
 *                    link couldn't open — e.g. WhatsApp not installed), 'timeout', or 'failed'.
 *
 * The deep-link URL is built here and passed as ARGV to the AppleScript (never interpolated), so the
 * phone/body can't inject AppleScript. Injecting `spawnImpl` / `probeImpl` keeps every branch unit-
 * testable without spawning osascript or touching WhatsApp.
 *
 * @param {{ phone?: string, body?: string }} params
 * @param {{
 *   spawnImpl?: typeof spawn,
 *   timeoutMs?: number,
 *   probeImpl?: (o: object) => Promise<{ trusted: boolean, error?: string }>,
 *   settleSeconds?: number,
 * }} [o]
 * @returns {Promise<
 *   { ok:true, status:'sent' } |
 *   { ok:true, status:'prefilled-only', reason:string, needsAccessibilityPermission?:boolean } |
 *   { ok:false, status:'failed', code:string, error:string }
 * >}
 */
async function sendWhatsApp(
  { phone, body } = {},
  {
    spawnImpl = spawn,
    timeoutMs = WHATSAPP_SEND_TIMEOUT_MS,
    probeImpl = probeAccessibility,
    settleSeconds = COMPOSER_SETTLE_SECONDS,
  } = {},
) {
  const digits = whatsappDigits(phone);
  if (!digits) {
    return {
      ok: false,
      status: 'failed',
      code: 'unsupported',
      error: 'whatsapp-send requires a phone number with at least one digit.',
    };
  }

  const url = buildWhatsAppUrl(digits, typeof body === 'string' ? body : '');

  // Decide up front whether we can drive System Events. When we can't, degrade to a plain prefill so the
  // draft still lands and the caller can fall back to "user taps send".
  const probe = await probeImpl({ spawnImpl, timeoutMs: ACCESSIBILITY_PROBE_TIMEOUT_MS });
  if (!probe.trusted) {
    return prefillOnly(url, 'no-accessibility', { spawnImpl, timeoutMs });
  }

  // Accessibility is granted — do the aggressive prefill + send.
  let res;
  try {
    res = await runOsascript(SEND_SCRIPT, [url, String(settleSeconds)], { spawnImpl, timeoutMs });
  } catch (err) {
    // A spawn failure (osascript missing / not executable) — nothing opened.
    return { ok: false, status: 'failed', code: 'failed', error: err && err.message ? err.message : String(err) };
  }

  if (res.timedOut) {
    return { ok: false, status: 'failed', code: 'timeout', error: 'The WhatsApp send timed out.' };
  }
  if (res.code === 0) {
    return { ok: true, status: 'sent' };
  }

  const stderr = typeof res.stderr === 'string' ? res.stderr.trim() : '';
  const code = classifyError(stderr);
  if (code === 'denied') {
    // `open location` ran before the System Events block errored, so the draft is prefilled — degrade
    // to prefilled-only and flag the missing grant instead of reporting a hard failure.
    return {
      ok: true,
      status: 'prefilled-only',
      reason: 'no-accessibility',
      needsAccessibilityPermission: true,
    };
  }
  return {
    ok: false,
    status: 'failed',
    code: 'failed',
    error: stderr || `osascript exited with code ${res.code}`,
  };
}

/**
 * Open the deep link WITHOUT pressing Return (the plain-prefill fallback). Resolves prefilled-only on a
 * successful open, or failed('open-failed') when the deep link can't open (e.g. WhatsApp not installed).
 * Internal helper for {@link sendWhatsApp}.
 *
 * @param {string} url
 * @param {string} reason
 * @param {{ spawnImpl?: typeof spawn, timeoutMs?: number }} o
 */
async function prefillOnly(url, reason, { spawnImpl, timeoutMs }) {
  let res;
  try {
    res = await runOsascript(PREFILL_SCRIPT, [url], { spawnImpl, timeoutMs });
  } catch (err) {
    return { ok: false, status: 'failed', code: 'open-failed', error: err && err.message ? err.message : String(err) };
  }
  if (res.timedOut) {
    return { ok: false, status: 'failed', code: 'timeout', error: 'Opening WhatsApp timed out.' };
  }
  if (res.code === 0) {
    const result = { ok: true, status: 'prefilled-only', reason };
    if (reason === 'no-accessibility') result.needsAccessibilityPermission = true;
    return result;
  }
  const stderr = typeof res.stderr === 'string' ? res.stderr.trim() : '';
  return { ok: false, status: 'failed', code: 'open-failed', error: stderr || `osascript exited with code ${res.code}` };
}

module.exports = {
  WHATSAPP_SEND_TIMEOUT_MS,
  ACCESSIBILITY_PROBE_TIMEOUT_MS,
  COMPOSER_SETTLE_SECONDS,
  ACCESSIBILITY_SETTINGS_URL,
  ACCESSIBILITY_SETTINGS_FALLBACK_URL,
  ACCESSIBILITY_GUIDANCE,
  ACCESSIBILITY_PROBE_SCRIPT,
  PREFILL_SCRIPT,
  SEND_SCRIPT,
  whatsappDigits,
  buildWhatsAppUrl,
  runOsascript,
  classifyError,
  probeAccessibility,
  sendWhatsApp,
};
