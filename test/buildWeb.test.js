'use strict';

// Unit tests for the desktop web-build guard (scripts/build-web.mjs). We care about the two pure
// pieces that make the friend-update mint secret a BUILD-TIME GUARANTEE rather than a silent maybe:
//   * secretFromEnvText — reads MINT_API_SECRET out of a .env.local (quotes/comments/export prefix),
//   * extractBakedSecret — confirms the exported bundle actually baked a NON-EMPTY mintApiSecret.
// The guard is ESM; these CJS tests load it with dynamic import(). Nothing here spawns expo or touches
// the real repos — the env text and bundle text are passed in as fixtures — so it runs under plain
// `node --test`.

const test = require('node:test');
const assert = require('node:assert');

const guard = () => import('../scripts/build-web.mjs');

test('secretFromEnvText: reads a plain MINT_API_SECRET line', async () => {
  const { secretFromEnvText } = await guard();
  assert.equal(secretFromEnvText('MINT_API_SECRET=abc123'), 'abc123');
});

test('secretFromEnvText: strips quotes and an export prefix, ignores comments', async () => {
  const { secretFromEnvText } = await guard();
  const text = ['# secret for the desktop build', 'export MINT_API_SECRET="s3cr3t/with+chars"'].join('\n');
  assert.equal(secretFromEnvText(text), 's3cr3t/with+chars');
});

test('secretFromEnvText: empty string when the key is absent or blank', async () => {
  const { secretFromEnvText } = await guard();
  assert.equal(secretFromEnvText('OTHER=1\n'), '');
  assert.equal(secretFromEnvText('MINT_API_SECRET=\n'), '');
});

test('extractBakedSecret: pulls the escaped-JSON value out of an entry bundle', async () => {
  const { extractBakedSecret } = await guard();
  // Mirrors how expo bakes expo.extra into the bundle: escaped quotes around the JSON string.
  const js = 'x=\\"friendUpdateBaseUrl\\":\\"https://thedunbar.app\\",\\"mintApiSecret\\":\\"abc123\\",y';
  assert.equal(extractBakedSecret(js), 'abc123');
});

test('extractBakedSecret: distinguishes an EMPTY baked secret (dormant bundle) from a present one', async () => {
  const { extractBakedSecret } = await guard();
  // An empty baked secret is the exact dead-link-minting failure the guard must reject.
  assert.equal(extractBakedSecret('a\\"mintApiSecret\\":\\"\\",b'), '');
});

test('extractBakedSecret: null when the key is not in the bundle at all', async () => {
  const { extractBakedSecret } = await guard();
  assert.equal(extractBakedSecret('no secret baked here'), null);
});
