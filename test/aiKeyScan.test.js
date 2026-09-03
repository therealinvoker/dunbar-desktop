'use strict';

// Unit tests for the AI-tool scan (lib/aiKeyScan): key discovery across env / dedicated key files /
// shell rc, local-runner detection, and — critically — that toPublic() NEVER leaks a raw key across
// the (would-be) IPC boundary. Everything is driven off an injected temp home + fake env, so no real
// dotfile or environment is read.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const scanner = require('../lib/aiKeyScan');

const OPENAI = 'sk-proj-ABCDEFGHIJKLMNOPQRSTUVWX0123456789';
const ANTHROPIC = 'sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUVWX0123456789';

function mkHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar-aiscan-'));
}
function write(home, rel, contents) {
  const full = path.join(home, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, contents);
  return full;
}

// ------------------------------------------------------------------ key-shape matchers
test('OPENAI_KEY_RE matches sk- / sk-proj- but NOT sk-ant-', () => {
  assert.ok(scanner.OPENAI_KEY_RE.test(OPENAI));
  assert.ok(scanner.OPENAI_KEY_RE.test('sk-ABCDEFGHIJKLMNOPQRSTUVWX'));
  assert.strictEqual(scanner.OPENAI_KEY_RE.test(ANTHROPIC), false, 'must not cross-detect an Anthropic key');
});

test('ANTHROPIC_KEY_RE matches sk-ant- only', () => {
  assert.ok(scanner.ANTHROPIC_KEY_RE.test(ANTHROPIC));
  assert.strictEqual(scanner.ANTHROPIC_KEY_RE.test(OPENAI), false);
});

// ------------------------------------------------------------------ env assignment parsing
test('parseEnvAssignment reads export / quoted forms but skips command substitution', () => {
  assert.strictEqual(scanner.parseEnvAssignment('export OPENAI_API_KEY=abc123', 'OPENAI_API_KEY'), 'abc123');
  assert.strictEqual(scanner.parseEnvAssignment('OPENAI_API_KEY="qq ww"', 'OPENAI_API_KEY'), 'qq ww');
  assert.strictEqual(scanner.parseEnvAssignment("export X='literal'", 'X'), 'literal');
  assert.strictEqual(scanner.parseEnvAssignment('export X=$(op read foo)', 'X'), '', 'command substitution is not a usable literal');
  assert.strictEqual(scanner.parseEnvAssignment('export X=$OTHER', 'X'), '', 'var reference is not a usable literal');
  assert.strictEqual(scanner.parseEnvAssignment('nothing here', 'X'), '');
});

// ------------------------------------------------------------------ scan: env
test('scan finds keys from the injected environment (source: environment)', () => {
  const home = mkHome();
  const res = scanner.scan({ home, env: { OPENAI_API_KEY: OPENAI, ANTHROPIC_API_KEY: ANTHROPIC }, binDirs: [] });

  assert.strictEqual(res.openai.found, true);
  assert.strictEqual(res.openai.key, OPENAI);
  assert.strictEqual(res.openai.source, 'environment');
  assert.strictEqual(res.anthropic.found, true);
  assert.strictEqual(res.anthropic.key, ANTHROPIC);
});

// ------------------------------------------------------------------ scan: dedicated key file
test('scan finds an OpenAI key in a dedicated file and Codex auth.json', () => {
  const home = mkHome();
  write(home, '.codex/auth.json', JSON.stringify({ OPENAI_API_KEY: OPENAI }));
  const res = scanner.scan({ home, env: {}, binDirs: [] });

  assert.strictEqual(res.openai.found, true);
  assert.strictEqual(res.openai.key, OPENAI);
  assert.strictEqual(res.openai.source, '~/.codex/auth.json');
});

// ------------------------------------------------------------------ scan: shell rc
test('scan finds keys from a shell rc export (GUI apps do not inherit shell env)', () => {
  const home = mkHome();
  write(home, '.zshrc', `# my profile\nexport ANTHROPIC_API_KEY=${ANTHROPIC}\n`);
  const res = scanner.scan({ home, env: {}, binDirs: [] });

  assert.strictEqual(res.anthropic.found, true);
  assert.strictEqual(res.anthropic.key, ANTHROPIC);
  assert.strictEqual(res.anthropic.source, '~/.zshrc');
});

test('scan reports not-found cleanly when nothing is present', () => {
  const home = mkHome();
  const res = scanner.scan({ home, env: {}, binDirs: [] });

  assert.strictEqual(res.openai.found, false);
  assert.strictEqual(res.openai.key, null);
  assert.strictEqual(res.anthropic.found, false);
  assert.strictEqual(res.ollama.found, false);
});

// ------------------------------------------------------------------ scan: local runners
test('scan detects Ollama / LM Studio by marker dir and reports the loopback endpoint', () => {
  const home = mkHome();
  fs.mkdirSync(path.join(home, '.ollama'), { recursive: true });
  fs.mkdirSync(path.join(home, '.cache', 'lm-studio'), { recursive: true });
  const res = scanner.scan({ home, env: {}, binDirs: [] });

  assert.strictEqual(res.ollama.found, true);
  assert.strictEqual(res.ollama.endpoint, 'http://127.0.0.1:11434/v1');
  assert.strictEqual(res.lmstudio.found, true);
  assert.strictEqual(res.lmstudio.endpoint, 'http://127.0.0.1:1234/v1');
});

test('scan detects a runner by its binary on a provided bin dir', () => {
  const home = mkHome();
  const binDir = mkHome();
  write(binDir, 'ollama', '#!/bin/sh\n');
  const res = scanner.scan({ home, env: {}, binDirs: [binDir] });

  assert.strictEqual(res.ollama.found, true);
  assert.strictEqual(res.ollama.source, path.join(binDir, 'ollama'));
});

// ------------------------------------------------------------------ toPublic: no key leakage
test('toPublic masks keys and NEVER exposes the raw value', () => {
  const raw = scanner.scan({ home: mkHome(), env: { OPENAI_API_KEY: OPENAI, ANTHROPIC_API_KEY: ANTHROPIC }, binDirs: [] });
  const pub = scanner.toPublic(raw);

  assert.strictEqual(pub.openai.found, true);
  assert.strictEqual(pub.openai.keyPreview, `sk-…${OPENAI.slice(-4)}`);
  assert.strictEqual(pub.anthropic.keyPreview, `sk-ant-…${ANTHROPIC.slice(-4)}`);
  assert.strictEqual(pub.anyFound, true);

  // The whole point: the serialized public shape must not contain the raw secret anywhere.
  const serialized = JSON.stringify(pub);
  assert.strictEqual(serialized.includes(OPENAI), false, 'raw OpenAI key must not appear in the public shape');
  assert.strictEqual(serialized.includes(ANTHROPIC), false, 'raw Anthropic key must not appear in the public shape');
  assert.strictEqual('key' in pub.openai, false, 'public shape must not carry a `key` field');
});

test('toPublic tolerates a null/empty scan', () => {
  const pub = scanner.toPublic(null);
  assert.strictEqual(pub.openai.found, false);
  assert.strictEqual(pub.anyFound, false);
});
