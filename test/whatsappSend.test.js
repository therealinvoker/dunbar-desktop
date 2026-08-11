'use strict';

// Tests for the "aggressive prefill" WhatsApp auto-SEND bridge (lib/whatsappSend.js). `osascript` is
// MOCKED (an injected `spawnImpl`) so CI never spawns a real process, never shows the Accessibility
// prompt, and NEVER sends a real WhatsApp message or touches the app. Covers:
//   * URL building (digits-only phone, URL-encoded body) — mirrors dunbar-app text-client.buildWhatsAppUrl
//   * the deep-link URL is passed as ARGV (never interpolated into the script source)
//   * Accessibility PRESENT  → { ok:true, status:'sent' }
//   * Accessibility ABSENT   → prefill-only fallback { ok:true, status:'prefilled-only', reason,
//                              needsAccessibilityPermission:true } and NO keystroke script is run
//   * a mid-run Accessibility denial (-1719 / -25211 / not-permitted) → prefilled-only (draft still landed)
//   * empty phone → code:'unsupported' (no spawn)
//   * a hung osascript (timeout) → failure
//   * a failed deep-link open (WhatsApp missing) → code:'open-failed'
//   * classifyError + probeAccessibility mapping

const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('node:events');

const whatsappSend = require('../lib/whatsappSend');

// Fake child_process.spawn: records the argv + the script fed on stdin, then (unless `hang`) emits the
// given stdout/stderr and closes with `code`. In `hang` mode it never closes on its own — it only closes
// when `kill()` is called, modelling how SIGKILL on a real timeout ends the process. Mirrors
// test/messagesSend.test.js.
function makeFakeSpawn({ stdout = '', stderr = '', code = 0, hang = false } = {}, captured = {}) {
  return (cmd, args, opts) => {
    captured.cmd = cmd;
    captured.args = args;
    captured.opts = opts;
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {
      child.emit('close', null);
    };
    child.stdin = {
      write: (d) => {
        captured.stdin = (captured.stdin || '') + d.toString();
      },
      end: () => {},
    };
    if (!hang) {
      setImmediate(() => {
        if (stdout) child.stdout.emit('data', Buffer.from(stdout));
        if (stderr) child.stderr.emit('data', Buffer.from(stderr));
        child.emit('close', code);
      });
    }
    return child;
  };
}

// A probe stub so sendWhatsApp tests can pin the Accessibility decision without a second osascript call.
const trustedProbe = async () => ({ trusted: true });
const untrustedProbe = async () => ({ trusted: false });

// ── URL building (mirrors dunbar-app/src/lib/text-client.ts) ──────────────────────────────────────
test('buildWhatsAppUrl: digits-only phone and URL-encoded body', () => {
  const url = whatsappSend.buildWhatsAppUrl('+1 (604) 626-7072', 'Hi Jane — see https://x.io?a=1&b="q"');
  assert.strictEqual(
    url,
    'whatsapp://send?phone=16046267072&text=Hi%20Jane%20%E2%80%94%20see%20https%3A%2F%2Fx.io%3Fa%3D1%26b%3D%22q%22',
  );
});

test('buildWhatsAppUrl: no body omits the &text= param', () => {
  assert.strictEqual(whatsappSend.buildWhatsAppUrl('604-626-7072'), 'whatsapp://send?phone=6046267072');
});

test('whatsappDigits: strips every non-digit, empty when nothing usable', () => {
  assert.strictEqual(whatsappSend.whatsappDigits('+44 20 7946 0018'), '442079460018');
  assert.strictEqual(whatsappSend.whatsappDigits('not a phone'), '');
  assert.strictEqual(whatsappSend.whatsappDigits(undefined), '');
});

// ── Happy path: Accessibility present → SENT, URL passed as ARGV ───────────────────────────────────
test('sendWhatsApp: with Accessibility, sends and passes the deep link as ARGV (not interpolated)', async () => {
  const captured = {};
  const spawnImpl = makeFakeSpawn({ stdout: 'sent\n', code: 0 }, captured);

  const body = 'Hi Jane — update: https://thedunbar.app/u/abc?x=1&y="q"';
  const result = await whatsappSend.sendWhatsApp(
    { phone: '+15551234567', body },
    { spawnImpl, probeImpl: trustedProbe },
  );

  assert.deepStrictEqual(result, { ok: true, status: 'sent' });
  assert.strictEqual(captured.cmd, 'osascript');
  const expectedUrl = whatsappSend.buildWhatsAppUrl('+15551234567', body);
  // `-` (script on stdin), then the URL + settle-seconds as argv — NEVER interpolated into the script.
  assert.strictEqual(captured.args[0], '-');
  assert.strictEqual(captured.args[1], expectedUrl);
  assert.strictEqual(captured.stdin, whatsappSend.SEND_SCRIPT);
  // The unsafe characters live only in argv, not in the script source we fed on stdin.
  assert.ok(!captured.stdin.includes('thedunbar.app'), 'body must not be interpolated into the script');
});

// ── Accessibility ABSENT → prefill-only fallback (the core requirement) ────────────────────────────
test('sendWhatsApp: without Accessibility, falls back to prefill-only (no keystroke script run)', async () => {
  const captured = {};
  const spawnImpl = makeFakeSpawn({ stdout: 'prefilled\n', code: 0 }, captured);

  const result = await whatsappSend.sendWhatsApp(
    { phone: '+15551234567', body: 'hello' },
    { spawnImpl, probeImpl: untrustedProbe },
  );

  assert.deepStrictEqual(result, {
    ok: true,
    status: 'prefilled-only',
    reason: 'no-accessibility',
    needsAccessibilityPermission: true,
  });
  // It ran the PREFILL script (open location only), NOT the send/keystroke script.
  assert.strictEqual(captured.stdin, whatsappSend.PREFILL_SCRIPT);
  assert.ok(!captured.stdin.includes('keystroke'), 'prefill-only must never press Return');
});

// ── Mid-run Accessibility denial → still prefilled (open location ran first) ───────────────────────
test('sendWhatsApp: an assistive-access denial (-1719) degrades to prefilled-only', async () => {
  const stderr = 'execution error: System Events got an error: dunbar is not allowed assistive access. (-1719)';
  const spawnImpl = makeFakeSpawn({ stderr, code: 1 });

  const result = await whatsappSend.sendWhatsApp(
    { phone: '+15551234567', body: 'hi' },
    { spawnImpl, probeImpl: trustedProbe },
  );

  assert.deepStrictEqual(result, {
    ok: true,
    status: 'prefilled-only',
    reason: 'no-accessibility',
    needsAccessibilityPermission: true,
  });
});

test('sendWhatsApp: errAEEventNotPermitted (-1743) also degrades to prefilled-only', async () => {
  const spawnImpl = makeFakeSpawn({ stderr: 'execution error: Not authorized to send Apple events. (-1743)', code: 1 });
  const result = await whatsappSend.sendWhatsApp(
    { phone: '+15551234567', body: 'hi' },
    { spawnImpl, probeImpl: trustedProbe },
  );
  assert.strictEqual(result.status, 'prefilled-only');
  assert.strictEqual(result.needsAccessibilityPermission, true);
});

// ── Failure classification ────────────────────────────────────────────────────────────────────────
test('sendWhatsApp: any other non-zero exit maps to failed', async () => {
  const spawnImpl = makeFakeSpawn({ stderr: 'execution error: something unrelated broke. (-2700)', code: 1 });
  const result = await whatsappSend.sendWhatsApp(
    { phone: '+15551234567', body: 'hi' },
    { spawnImpl, probeImpl: trustedProbe },
  );
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.status, 'failed');
  assert.strictEqual(result.code, 'failed');
});

test('sendWhatsApp: a hung osascript (timeout) resolves as a failure', async () => {
  const spawnImpl = makeFakeSpawn({ hang: true });
  const result = await whatsappSend.sendWhatsApp(
    { phone: '+15551234567', body: 'hi' },
    { spawnImpl, probeImpl: trustedProbe, timeoutMs: 20 },
  );
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.status, 'failed');
  assert.strictEqual(result.code, 'timeout');
  assert.match(result.error, /timed out/i);
});

test('sendWhatsApp: empty phone is unsupported and never spawns', async () => {
  let spawned = false;
  const spawnImpl = () => {
    spawned = true;
    throw new Error('should not spawn');
  };
  const probeImpl = async () => {
    throw new Error('should not probe');
  };

  const result = await whatsappSend.sendWhatsApp({ phone: 'no digits here', body: 'hi' }, { spawnImpl, probeImpl });

  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.code, 'unsupported');
  assert.strictEqual(spawned, false);
});

test('sendWhatsApp: a spawn error resolves as a failure (nothing sent)', async () => {
  const spawnImpl = () => {
    throw new Error('spawn osascript ENOENT');
  };
  const result = await whatsappSend.sendWhatsApp(
    { phone: '+15551234567', body: 'hi' },
    { spawnImpl, probeImpl: trustedProbe },
  );
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.status, 'failed');
  assert.match(result.error, /ENOENT/);
});

test('sendWhatsApp: a failed deep-link open (WhatsApp missing) maps to open-failed', async () => {
  const spawnImpl = makeFakeSpawn({ stderr: 'execution error: Can’t get application "WhatsApp".', code: 1 });
  // Accessibility absent → prefill path; the open itself fails.
  const result = await whatsappSend.sendWhatsApp(
    { phone: '+15551234567', body: 'hi' },
    { spawnImpl, probeImpl: untrustedProbe },
  );
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.status, 'failed');
  assert.strictEqual(result.code, 'open-failed');
});

// ── classifyError ─────────────────────────────────────────────────────────────────────────────────
test('classifyError: recognizes assistive-access / not-permitted phrasing as denied', () => {
  assert.strictEqual(whatsappSend.classifyError('is not allowed assistive access'), 'denied');
  assert.strictEqual(whatsappSend.classifyError('AppleEvent handler failed: not permitted'), 'denied');
  assert.strictEqual(whatsappSend.classifyError('error -25211'), 'denied');
  assert.strictEqual(whatsappSend.classifyError('some unrelated failure'), 'failed');
});

// ── probeAccessibility ──────────────────────────────────────────────────────────────────────────
test('probeAccessibility: stdout "true" → trusted, and runs the probe script (no argv)', async () => {
  const captured = {};
  const spawnImpl = makeFakeSpawn({ stdout: 'true\n', code: 0 }, captured);
  const res = await whatsappSend.probeAccessibility({ spawnImpl });
  assert.deepStrictEqual(res, { trusted: true });
  assert.deepStrictEqual(captured.args, ['-']);
  assert.strictEqual(captured.stdin, whatsappSend.ACCESSIBILITY_PROBE_SCRIPT);
});

test('probeAccessibility: stdout "false" → not trusted', async () => {
  const spawnImpl = makeFakeSpawn({ stdout: 'false\n', code: 0 });
  const res = await whatsappSend.probeAccessibility({ spawnImpl });
  assert.strictEqual(res.trusted, false);
});

test('probeAccessibility: an error / timeout is treated as not trusted (degrade to prefill)', async () => {
  const errSpawn = makeFakeSpawn({ stderr: 'boom', code: 1 });
  const errRes = await whatsappSend.probeAccessibility({ spawnImpl: errSpawn });
  assert.strictEqual(errRes.trusted, false);
  assert.match(errRes.error, /boom/);

  const hungSpawn = makeFakeSpawn({ hang: true });
  const hungRes = await whatsappSend.probeAccessibility({ spawnImpl: hungSpawn, timeoutMs: 20 });
  assert.strictEqual(hungRes.trusted, false);
  assert.match(hungRes.error, /timed out/i);
});

// The real probe is used by default: sendWhatsApp without an injected probeImpl calls probeAccessibility,
// which spawns osascript. Verify the default wiring degrades to prefill when that probe reports "false".
test('sendWhatsApp: default probe wiring — a "false" probe leads to prefill-only', async () => {
  let call = 0;
  const captured = [];
  // First spawn = the probe (returns "false"); second spawn = the prefill open.
  const spawnImpl = (cmd, args, opts) => {
    const c = {};
    const inner = makeFakeSpawn(call === 0 ? { stdout: 'false\n', code: 0 } : { stdout: 'prefilled\n', code: 0 }, c);
    call += 1;
    captured.push(c);
    return inner(cmd, args, opts);
  };

  const result = await whatsappSend.sendWhatsApp({ phone: '+15551234567', body: 'hi' }, { spawnImpl });

  assert.strictEqual(result.status, 'prefilled-only');
  assert.strictEqual(captured[0].stdin, whatsappSend.ACCESSIBILITY_PROBE_SCRIPT);
  assert.strictEqual(captured[1].stdin, whatsappSend.PREFILL_SCRIPT);
});
