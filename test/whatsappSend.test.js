'use strict';

// Tests for the WhatsApp aggressive-prefill background-SEND bridge (lib/whatsappSend.js). `osascript`
// is MOCKED (an injected `spawnImpl`) so CI never spawns a real process, never opens WhatsApp, and
// NEVER sends a real message. The macOS Accessibility trust probe is INJECTED (`isTrusted`) so the
// fail-fast gate is exercised without touching the real permission state. Covers:
//   * a trusted send → { ok:true, status:'sent' } (URL + delay passed as ARGV, never interpolated)
//   * an UNtrusted call → { ok:true, status:'prefilled-only', needsAccessibilityPermission } + NO spawn
//   * a System-Events-denied error (-1743) → status:'failed', needsAccessibilityPermission
//   * any other non-zero exit / timeout / spawn error → status:'failed'
//   * empty phone/body → status:'failed', code:'unsupported' (no spawn)
//   * URL + digit canonicalization helpers

const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('node:events');

const whatsappSend = require('../lib/whatsappSend');

// Fake child_process.spawn: records argv + the script fed on stdin, then (unless `hang`) emits the
// given stdout/stderr and closes with `code`. `hang` never closes on its own — only on kill(), like a
// SIGKILL on a real timeout.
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

test('whatsappDigits: keeps every digit (incl. country code) and drops separators / +', () => {
  assert.strictEqual(whatsappSend.whatsappDigits('+1 (415) 555-0100'), '14155550100');
  assert.strictEqual(whatsappSend.whatsappDigits('  '), '');
  assert.strictEqual(whatsappSend.whatsappDigits(undefined), '');
});

test('buildWhatsappUrl: percent-encodes the body so quotes / newlines / & survive', () => {
  const url = whatsappSend.buildWhatsappUrl('+1 415 555 0100', 'Hi "Jane" & co\nsee: https://x?y=1');
  assert.ok(url.startsWith('whatsapp://send?phone=14155550100&text='));
  assert.ok(url.includes(encodeURIComponent('Hi "Jane" & co\nsee: https://x?y=1')));
});

test('sendWhatsapp: a trusted send returns { ok:true, status:"sent" } and passes URL+delay as ARGV', async () => {
  const captured = {};
  const spawnImpl = makeFakeSpawn({ stdout: 'sent\n', code: 0 }, captured);
  const body = 'Please update your info: https://thedunbar.app/u/abc?x=1&y="q"';

  const result = await whatsappSend.sendWhatsapp(
    { phone: '+14155550100', body },
    { spawnImpl, isTrusted: () => true, delaySeconds: 0.1 },
  );

  assert.deepStrictEqual(result, { ok: true, status: 'sent' });
  assert.strictEqual(captured.cmd, 'osascript');
  // `-` (script on stdin), then the whatsapp:// URL and the delay as argv — NEVER interpolated.
  assert.strictEqual(captured.args[0], '-');
  assert.ok(captured.args[1].startsWith('whatsapp://send?phone=14155550100&text='));
  assert.strictEqual(captured.args[2], '0.1');
  assert.strictEqual(captured.stdin, whatsappSend.SEND_SCRIPT);
  // The body's unsafe chars live only in argv, not in the script source.
  assert.ok(!captured.stdin.includes('thedunbar.app'), 'body must not be interpolated into the script');
});

test('sendWhatsapp: an UNtrusted call fails fast — prefilled-only, needs-accessibility, NO spawn', async () => {
  let spawned = false;
  const spawnImpl = () => {
    spawned = true;
    throw new Error('should not spawn when untrusted');
  };

  const result = await whatsappSend.sendWhatsapp(
    { phone: '+14155550100', body: 'hi' },
    { spawnImpl, isTrusted: () => false },
  );

  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.status, 'prefilled-only');
  assert.strictEqual(result.needsAccessibilityPermission, true);
  assert.strictEqual(spawned, false); // WhatsApp is never opened when we can't complete the send
});

test('sendWhatsapp: a System-Events-denied error (-1743) maps to failed + needsAccessibilityPermission', async () => {
  const stderr = 'execution error: Not authorized to send Apple events to System Events. (-1743)';
  const spawnImpl = makeFakeSpawn({ stderr, code: 1 });

  const result = await whatsappSend.sendWhatsapp(
    { phone: '+14155550100', body: 'hi' },
    { spawnImpl, isTrusted: () => true },
  );

  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.status, 'failed');
  assert.strictEqual(result.code, 'denied');
  assert.strictEqual(result.needsAccessibilityPermission, true);
});

test('sendWhatsapp: any other non-zero exit maps to status:"failed"', async () => {
  const spawnImpl = makeFakeSpawn({ stderr: 'execution error: some UI failure (-1728)', code: 1 });

  const result = await whatsappSend.sendWhatsapp(
    { phone: '+14155550100', body: 'hi' },
    { spawnImpl, isTrusted: () => true },
  );

  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.status, 'failed');
  assert.strictEqual(result.code, 'failed');
});

test('sendWhatsapp: a hung osascript (timeout) resolves as a failure', async () => {
  const spawnImpl = makeFakeSpawn({ hang: true });

  const result = await whatsappSend.sendWhatsapp(
    { phone: '+14155550100', body: 'hi' },
    { spawnImpl, isTrusted: () => true, timeoutMs: 20, delaySeconds: 0.01 },
  );

  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.status, 'failed');
  assert.match(result.error, /timed out/i);
});

test('sendWhatsapp: empty phone or body is unsupported and never spawns', async () => {
  let spawned = false;
  const spawnImpl = () => {
    spawned = true;
    throw new Error('should not spawn');
  };

  const noPhone = await whatsappSend.sendWhatsapp({ phone: '  ', body: 'hi' }, { spawnImpl, isTrusted: () => true });
  const noBody = await whatsappSend.sendWhatsapp({ phone: '+14155550100', body: '' }, { spawnImpl, isTrusted: () => true });

  assert.strictEqual(noPhone.ok, false);
  assert.strictEqual(noPhone.code, 'unsupported');
  assert.strictEqual(noBody.code, 'unsupported');
  assert.strictEqual(spawned, false);
});

test('sendWhatsapp: a spawn error resolves as a failure (nothing sent)', async () => {
  const spawnImpl = () => {
    throw new Error('spawn osascript ENOENT');
  };

  const result = await whatsappSend.sendWhatsapp(
    { phone: '+14155550100', body: 'hi' },
    { spawnImpl, isTrusted: () => true },
  );

  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.status, 'failed');
  assert.match(result.error, /ENOENT/);
});

test('classifyError: recognizes the "not permitted" phrasing', () => {
  assert.strictEqual(whatsappSend.classifyError('AppleEvent handler failed: not permitted'), 'denied');
  assert.strictEqual(whatsappSend.classifyError('some unrelated failure'), 'failed');
});
