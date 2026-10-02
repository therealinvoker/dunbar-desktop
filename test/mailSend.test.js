'use strict';

// Tests for the macOS Mail background-SEND bridge (lib/mailSend.js). `osascript` is MOCKED (an injected
// `spawnImpl`) so CI never spawns a real process, never shows the Automation prompt, and NEVER sends a
// real email. Covers the full result mapping:
//   * success → { ok:true, via:'email' }
//   * the Automation-denied error number (-1743 / -600) → code:'denied' + needsMailAutomationPermission
//   * any other non-zero exit → code:'failed'
//   * a hung osascript (timeout) → failure
//   * empty address/body → code:'unsupported' (no spawn)
// It also asserts the address + subject + body are passed as ARGV (never interpolated into the script).

const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('node:events');

const mailSend = require('../lib/mailSend');

// Fake child_process.spawn: records the argv + the script fed on stdin, then (unless `hang`) emits the
// given stdout/stderr and closes with `code`. In `hang` mode it never closes on its own — it only
// closes when `kill()` is called, modelling how SIGKILL on a real timeout ends the process.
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

test('sendEmail: success returns { ok:true, via:"email" } and passes address+subject+body as ARGV', async () => {
  const captured = {};
  const spawnImpl = makeFakeSpawn({ stdout: 'mail\n', code: 0 }, captured);

  const subject = 'Coffee this week?';
  const body = 'Hi Jane — long time! Grab a coffee? https://thedunbar.app/u/abc?x=1&y="q"';
  const result = await mailSend.sendEmail({ to: 'jane@example.com', subject, body }, { spawnImpl });

  assert.deepStrictEqual(result, { ok: true, via: 'email' });
  assert.strictEqual(captured.cmd, 'osascript');
  // `-` (script on stdin), then address + subject + body + (empty) fromAccount as argv — NEVER
  // interpolated into the script. An empty fromAccount keeps Mail's default outgoing account.
  assert.deepStrictEqual(captured.args, ['-', 'jane@example.com', subject, body, '']);
  assert.strictEqual(captured.stdin, mailSend.SEND_SCRIPT);
  assert.ok(!captured.stdin.includes('thedunbar.app'), 'body must not be interpolated into the script');
});

test('sendEmail: a fromAccount is passed as the 5th argv (the message sender), never interpolated', async () => {
  const captured = {};
  const spawnImpl = makeFakeSpawn({ stdout: 'mail\n', code: 0 }, captured);

  const result = await mailSend.sendEmail(
    { to: 'jane@example.com', subject: 's', body: 'hi', fromAccount: 'mrholmes@gmail.com' },
    { spawnImpl },
  );
  assert.deepStrictEqual(result, { ok: true, via: 'email' });
  assert.deepStrictEqual(captured.args, ['-', 'jane@example.com', 's', 'hi', 'mrholmes@gmail.com']);
  assert.ok(!captured.stdin.includes('mrholmes@gmail.com'), 'sender must not be interpolated into the script');
});

test('sendEmail: the Automation-denied error number (-1743) maps to code:"denied" + needsMailAutomationPermission', async () => {
  const stderr = 'execution error: Not authorized to send Apple events to Mail. (-1743)';
  const spawnImpl = makeFakeSpawn({ stderr, code: 1 });

  const result = await mailSend.sendEmail({ to: 'a@b.com', subject: 's', body: 'hi' }, { spawnImpl });

  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.code, 'denied');
  assert.strictEqual(result.needsMailAutomationPermission, true);
  assert.match(result.error, /-1743/);
});

test('sendEmail: procNotFound (-600) also maps to code:"denied"', async () => {
  const spawnImpl = makeFakeSpawn({ stderr: 'execution error: Application isn’t running. (-600)', code: 1 });

  const result = await mailSend.sendEmail({ to: 'a@b.com', subject: 's', body: 'hi' }, { spawnImpl });
  assert.strictEqual(result.code, 'denied');
  assert.strictEqual(result.needsMailAutomationPermission, true);
});

test('sendEmail: any other non-zero exit maps to code:"failed" (no permission flag)', async () => {
  const spawnImpl = makeFakeSpawn({ stderr: 'execution error: Mail got an error: something odd (-1728)', code: 1 });

  const result = await mailSend.sendEmail({ to: 'a@b.com', subject: 's', body: 'hi' }, { spawnImpl });
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.code, 'failed');
  assert.notStrictEqual(result.needsMailAutomationPermission, true);
});

test('sendEmail: a hung osascript is killed by the timeout and reported as a failure', async () => {
  const spawnImpl = makeFakeSpawn({ hang: true });

  const result = await mailSend.sendEmail({ to: 'a@b.com', subject: 's', body: 'hi' }, { spawnImpl, timeoutMs: 10 });
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.code, 'failed');
  assert.match(result.error, /timed out/i);
});

test('sendEmail: an empty address or body is unsupported and never spawns', async () => {
  let spawned = false;
  const spawnImpl = () => { spawned = true; throw new Error('should not spawn'); };

  const noAddr = await mailSend.sendEmail({ to: '', subject: 's', body: 'hi' }, { spawnImpl });
  assert.strictEqual(noAddr.code, 'unsupported');
  const noBody = await mailSend.sendEmail({ to: 'a@b.com', subject: 's', body: '' }, { spawnImpl });
  assert.strictEqual(noBody.code, 'unsupported');
  assert.strictEqual(spawned, false);
});

test('sendEmail: a spawn error (osascript missing) is a clean failure, not a throw', async () => {
  const spawnImpl = () => { throw new Error('spawn osascript ENOENT'); };
  const result = await mailSend.sendEmail({ to: 'a@b.com', subject: 's', body: 'hi' }, { spawnImpl });
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.code, 'failed');
  assert.match(result.error, /ENOENT/);
});
