'use strict';

// Tests for the macOS Messages background-SEND bridge (lib/messagesSend.js). `osascript` is MOCKED (an
// injected `spawnImpl`) so CI never spawns a real process, never shows the Automation prompt, and NEVER
// sends a real message. Covers the full result mapping:
//   * success → { ok:true, via:'imessage' } (and { via:'sms' } when the script fell back to SMS)
//   * the Automation-denied error number (-1743 / -600) → code:'denied'
//   * any other non-zero exit → code:'failed'
//   * a hung osascript (timeout) → failure
//   * empty handle/body → code:'unsupported' (no spawn)
// It also asserts the handle + body are passed as ARGV (never interpolated into the script source).

const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('node:events');

const messagesSend = require('../lib/messagesSend');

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
      // A real SIGKILL makes the OS emit 'close'; mirror that so the timeout path can resolve.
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

test('sendMessage: success returns { ok:true, via:"imessage" } and passes handle+body as ARGV', async () => {
  const captured = {};
  const spawnImpl = makeFakeSpawn({ stdout: 'imessage\n', code: 0 }, captured);

  const body = 'Hi Jane — please update your info: https://thedunbar.app/u/abc?x=1&y="q"';
  const result = await messagesSend.sendMessage({ handle: '+15551234567', body }, { spawnImpl });

  assert.deepStrictEqual(result, { ok: true, via: 'imessage' });
  assert.strictEqual(captured.cmd, 'osascript');
  // `-` (script on stdin), then handle + body + (empty) attachment path + (empty) service as argv —
  // NEVER interpolated into the script. A body-only send passes '' for the attachment path so the
  // script skips the file; an empty service keeps the iMessage-first, SMS-fallback behaviour.
  assert.deepStrictEqual(captured.args, ['-', '+15551234567', body, '', '']);
  assert.strictEqual(captured.stdin, messagesSend.SEND_SCRIPT);
  // The unsafe characters live only in argv, not in the script source we fed on stdin.
  assert.ok(!captured.stdin.includes('thedunbar.app'), 'body must not be interpolated into the script');
});

test('sendMessage: an SMS-service fallback send reports via:"sms"', async () => {
  const spawnImpl = makeFakeSpawn({ stdout: 'sms\n', code: 0 });

  const result = await messagesSend.sendMessage({ handle: 'friend@example.com', body: 'hello' }, { spawnImpl });

  assert.deepStrictEqual(result, { ok: true, via: 'sms' });
});

test('sendMessage: the Automation-denied error number (-1743) maps to code:"denied"', async () => {
  const stderr = 'execution error: Not authorized to send Apple events to Messages. (-1743)';
  const spawnImpl = makeFakeSpawn({ stderr, code: 1 });

  const result = await messagesSend.sendMessage({ handle: '+15551234567', body: 'hi' }, { spawnImpl });

  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.code, 'denied');
  assert.match(result.error, /-1743/);
});

test('sendMessage: procNotFound (-600) also maps to code:"denied"', async () => {
  const spawnImpl = makeFakeSpawn({ stderr: 'execution error: Application isn’t running. (-600)', code: 1 });

  const result = await messagesSend.sendMessage({ handle: '+15551234567', body: 'hi' }, { spawnImpl });

  assert.strictEqual(result.code, 'denied');
});

test('sendMessage: any other non-zero exit maps to code:"failed"', async () => {
  const spawnImpl = makeFakeSpawn({ stderr: 'execution error: Can’t get participant. (-1728)', code: 1 });

  const result = await messagesSend.sendMessage({ handle: '+15551234567', body: 'hi' }, { spawnImpl });

  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.code, 'failed');
});

test('sendMessage: a hung osascript (timeout) resolves as a failure', async () => {
  const spawnImpl = makeFakeSpawn({ hang: true });

  const result = await messagesSend.sendMessage(
    { handle: '+15551234567', body: 'hi' },
    { spawnImpl, timeoutMs: 20 },
  );

  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.code, 'failed');
  assert.match(result.error, /timed out/i);
});

test('sendMessage: empty handle or body is unsupported and never spawns', async () => {
  let spawned = false;
  const spawnImpl = () => {
    spawned = true;
    throw new Error('should not spawn');
  };

  const noHandle = await messagesSend.sendMessage({ handle: '  ', body: 'hi' }, { spawnImpl });
  const noBody = await messagesSend.sendMessage({ handle: '+15551234567', body: '' }, { spawnImpl });

  assert.deepStrictEqual(noHandle, { ok: false, code: 'unsupported', error: noHandle.error });
  assert.strictEqual(noHandle.code, 'unsupported');
  assert.strictEqual(noBody.code, 'unsupported');
  assert.strictEqual(spawned, false);
});

test('sendMessage: a spawn error resolves as a failure (nothing sent)', async () => {
  const spawnImpl = () => {
    throw new Error('spawn osascript ENOENT');
  };

  const result = await messagesSend.sendMessage({ handle: '+15551234567', body: 'hi' }, { spawnImpl });

  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.code, 'failed');
  assert.match(result.error, /ENOENT/);
});

test('classifyError: recognizes the "not permitted" phrasing', () => {
  const denied = messagesSend.classifyError('AppleEvent handler failed: not permitted');
  const other = messagesSend.classifyError('some unrelated failure');

  assert.strictEqual(denied, 'denied');
  assert.strictEqual(other, 'failed');
});

// ── Attachment path: command construction ─────────────────────────────────────────────────────────
// A readable file is validated (via an injected fs) then its POSIX path is passed as the THIRD argv
// item — never interpolated into the script — so the AppleScript `send (POSIX file …)` attaches it.
test('sendMessage: passes a validated attachment path as the third argv item (body + file)', async () => {
  const captured = {};
  const spawnImpl = makeFakeSpawn({ stdout: 'imessage\n', code: 0 }, captured);
  const okFs = { statSync: () => ({ isFile: () => true }), accessSync: () => {}, constants: { R_OK: 4 } };

  const result = await messagesSend.sendMessage(
    { handle: '+15551234567', body: 'Look at this', attachmentPath: '/tmp/dunbar/photo.jpg' },
    { spawnImpl, fsImpl: okFs },
  );

  assert.deepStrictEqual(result, { ok: true, via: 'imessage' });
  assert.deepStrictEqual(captured.args, ['-', '+15551234567', 'Look at this', '/tmp/dunbar/photo.jpg', '']);
  assert.strictEqual(captured.stdin, messagesSend.SEND_SCRIPT);
});

// ── Service selection (argv item 4) ───────────────────────────────────────────────────────────────
// When a caller resolves the friend's live thread to SMS, it pins the SMS account: item 4 is "sms" so
// the script never attempts iMessage (which is what silently queued an undeliverable blue bubble).
test('sendMessage: service:"sms" passes "sms" as the fourth argv item', async () => {
  const captured = {};
  const spawnImpl = makeFakeSpawn({ stdout: 'sms\n', code: 0 }, captured);

  const result = await messagesSend.sendMessage(
    { handle: '+15551234567', body: 'hi', service: 'sms' },
    { spawnImpl },
  );

  assert.deepStrictEqual(result, { ok: true, via: 'sms' });
  assert.deepStrictEqual(captured.args, ['-', '+15551234567', 'hi', '', 'sms']);
});

test('sendMessage: service:"imessage" is NOT a directive — item 4 stays empty (iMessage-first path)', async () => {
  const captured = {};
  const spawnImpl = makeFakeSpawn({ stdout: 'imessage\n', code: 0 }, captured);

  const result = await messagesSend.sendMessage(
    { handle: '+15551234567', body: 'hi', service: 'imessage' },
    { spawnImpl },
  );

  assert.deepStrictEqual(result, { ok: true, via: 'imessage' });
  // Only "sms" pins a service; anything else keeps the historical iMessage-first behaviour (item 4 '').
  assert.deepStrictEqual(captured.args, ['-', '+15551234567', 'hi', '', '']);
});

test('sendMessage: allows an attachment-only send (no body) with a validated path', async () => {
  const captured = {};
  const spawnImpl = makeFakeSpawn({ stdout: 'imessage\n', code: 0 }, captured);
  const okFs = { statSync: () => ({ isFile: () => true }), accessSync: () => {}, constants: { R_OK: 4 } };

  const result = await messagesSend.sendMessage(
    { handle: '+15551234567', body: '', attachmentPath: '/tmp/dunbar/clip.mov' },
    { spawnImpl, fsImpl: okFs },
  );

  assert.deepStrictEqual(result, { ok: true, via: 'imessage' });
  // Empty body argv → the script skips the text send and only sends the file. Trailing '' = default service.
  assert.deepStrictEqual(captured.args, ['-', '+15551234567', '', '/tmp/dunbar/clip.mov', '']);
});

test('sendMessage: a missing attachment file maps to not-found and never spawns', async () => {
  let spawned = false;
  const spawnImpl = () => {
    spawned = true;
    throw new Error('should not spawn');
  };
  const missingFs = {
    statSync: () => {
      throw new Error('ENOENT');
    },
    accessSync: () => {},
    constants: { R_OK: 4 },
  };

  const result = await messagesSend.sendMessage(
    { handle: '+15551234567', body: 'hi', attachmentPath: '/tmp/gone.jpg' },
    { spawnImpl, fsImpl: missingFs },
  );

  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.code, 'not-found');
  assert.match(result.error, /not found/i);
  assert.strictEqual(spawned, false);
});

test('sendMessage: an unreadable attachment file maps to not-found', async () => {
  const unreadableFs = {
    statSync: () => ({ isFile: () => true }),
    accessSync: () => {
      throw new Error('EACCES');
    },
    constants: { R_OK: 4 },
  };

  const result = await messagesSend.sendMessage(
    { handle: '+15551234567', attachmentPath: '/tmp/secret.jpg' },
    { spawnImpl: makeFakeSpawn(), fsImpl: unreadableFs },
  );

  assert.strictEqual(result.code, 'not-found');
  assert.match(result.error, /not readable/i);
});

test('sendMessage: a denied send flags needsAutomationPermission for the app prompt', async () => {
  const stderr = 'execution error: Not authorized to send Apple events to Messages. (-1743)';
  const spawnImpl = makeFakeSpawn({ stderr, code: 1 });

  const result = await messagesSend.sendMessage(
    { handle: '+15551234567', body: 'hi' },
    { spawnImpl },
  );

  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.code, 'denied');
  assert.strictEqual(result.needsAutomationPermission, true);
});

test('validateAttachmentPath: null for a readable regular file, message for a directory', () => {
  const fileFs = { statSync: () => ({ isFile: () => true }), accessSync: () => {}, constants: { R_OK: 4 } };
  const dirFs = { statSync: () => ({ isFile: () => false }), accessSync: () => {}, constants: { R_OK: 4 } };

  assert.strictEqual(messagesSend.validateAttachmentPath('/tmp/ok.jpg', fileFs), null);
  assert.match(messagesSend.validateAttachmentPath('/tmp/adir', dirFs), /not a file/i);
});

// ── Temp attachment materialization (renderer bytes → disk) ───────────────────────────────────────
test('writeTempAttachment: writes decoded bytes under a unique dir with a sanitized name', () => {
  const writes = [];
  const fakeFs = {
    mkdtempSync: (prefix) => `${prefix}XXXX`,
    writeFileSync: (p, buf) => writes.push({ p, buf }),
  };

  const filePath = messagesSend.writeTempAttachment(
    { base64: Buffer.from('hello bytes').toString('base64'), filename: '../weird name!.JPG' },
    { fsImpl: fakeFs, tmpDir: '/tmp' },
  );

  assert.match(filePath, /dunbar-attach-XXXX\/weird_name_\.JPG$/);
  assert.strictEqual(writes.length, 1);
  assert.strictEqual(writes[0].buf.toString('utf8'), 'hello bytes');
});

test('writeTempAttachment: throws without base64 data (nothing to write)', () => {
  assert.throws(() => messagesSend.writeTempAttachment({ filename: 'x.jpg' }, { fsImpl: {} }), /base64/i);
});

test('cleanupTempAttachment: removes the temp dir and never throws', () => {
  const removed = [];
  const fakeFs = { rmSync: (p, opts) => removed.push({ p, opts }) };

  messagesSend.cleanupTempAttachment('/tmp/dunbar-attach-abcd/photo.jpg', { fsImpl: fakeFs });
  // A blank path is a no-op; a throwing fs is swallowed.
  messagesSend.cleanupTempAttachment('', { fsImpl: fakeFs });
  messagesSend.cleanupTempAttachment('/tmp/x/y.jpg', {
    fsImpl: {
      rmSync: () => {
        throw new Error('boom');
      },
    },
  });

  assert.strictEqual(removed.length, 1);
  assert.strictEqual(removed[0].p, '/tmp/dunbar-attach-abcd');
  assert.deepStrictEqual(removed[0].opts, { recursive: true, force: true });
});
