'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const { parseEnvFile, loadLocalEnv } = require('../lib/loadLocalEnv');

test('parseEnvFile: handles export prefix, quotes, comments and blank lines', () => {
  const contents = [
    '# a comment',
    '',
    'export APPLE_ID="ryanh@example.com"',
    "export SINGLE='sq value'",
    'PLAIN=novalue',
    '  export SPACED = ignored-because-key-has-space ', // invalid key ("SPACED " has trailing space? no — key becomes "SPACED" but value keeps leading space) -> still parsed
  ].join('\n');

  const parsed = parseEnvFile(contents);

  assert.strictEqual(parsed.APPLE_ID, 'ryanh@example.com');
  assert.strictEqual(parsed.SINGLE, 'sq value');
  assert.strictEqual(parsed.PLAIN, 'novalue');
});

test('parseEnvFile: ignores malformed lines and invalid keys', () => {
  const contents = ['noequalshere', '=leadingEquals', '1BAD=nope', 'GOOD=yes'].join('\n');

  const parsed = parseEnvFile(contents);

  assert.strictEqual(parsed.GOOD, 'yes');
  assert.strictEqual(Object.prototype.hasOwnProperty.call(parsed, '1BAD'), false);
  assert.strictEqual(Object.prototype.hasOwnProperty.call(parsed, ''), false);
});

test('parseEnvFile: non-string input returns an empty object', () => {
  assert.deepStrictEqual(parseEnvFile(undefined), {});
  assert.deepStrictEqual(parseEnvFile(null), {});
});

test('loadLocalEnv: fills only keys not already present', () => {
  const files = {
    '/tmp/.env.notary': 'export DUNBAR_GCAL_DESKTOP_CLIENT_ID="from-file"\nexport OTHER="filled"',
  };
  const fakeFs = {
    readFileSync(p) {
      if (files[p] != null) return files[p];
      const err = new Error('ENOENT');
      throw err;
    },
  };
  const env = { DUNBAR_GCAL_DESKTOP_CLIENT_ID: 'already-set' };

  const applied = loadLocalEnv(['/tmp/.env.notary'], { env, fs: fakeFs });

  // Existing key is NOT overwritten; the new key is filled.
  assert.strictEqual(env.DUNBAR_GCAL_DESKTOP_CLIENT_ID, 'already-set');
  assert.strictEqual(env.OTHER, 'filled');
  assert.deepStrictEqual(applied, ['OTHER']);
});

test('loadLocalEnv: treats empty-string existing value as unset (fills it)', () => {
  const fakeFs = { readFileSync: () => 'export KEY="value"' };
  const env = { KEY: '' };

  const applied = loadLocalEnv(['/tmp/whatever'], { env, fs: fakeFs });

  assert.strictEqual(env.KEY, 'value');
  assert.deepStrictEqual(applied, ['KEY']);
});

test('loadLocalEnv: silently skips missing/unreadable files and reads later ones', () => {
  const fakeFs = {
    readFileSync(p) {
      if (p === '/exists/.env.gcal') return 'export FROM_SECOND="ok"';
      throw new Error('ENOENT');
    },
  };
  const env = {};

  const applied = loadLocalEnv(['/missing/.env.notary', '/exists/.env.gcal'], { env, fs: fakeFs });

  assert.strictEqual(env.FROM_SECOND, 'ok');
  assert.deepStrictEqual(applied, ['FROM_SECOND']);
});

test('loadLocalEnv: no files (undefined) is a safe no-op', () => {
  const env = {};

  const applied = loadLocalEnv(undefined, { env, fs: { readFileSync: () => '' } });

  assert.deepStrictEqual(applied, []);
  assert.deepStrictEqual(env, {});
});
