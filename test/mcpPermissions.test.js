'use strict';

// Unit tests for the pure permission report builder (lib/mcpPermissions.js) behind the MCP
// `check_permissions` tool: it maps an FDA probe + optional Accessibility read into the two macOS
// permissions Dunbar needs (Full Disk Access to READ iMessage/WhatsApp, Accessibility to SEND on
// WhatsApp), each with status + an agent-facing reason, and a top-level readReady flag.

const test = require('node:test');
const assert = require('node:assert');

const { buildPermissions, ACCESSIBILITY_SETTINGS_URL } = require('../lib/mcpPermissions');

function byId(report) {
  return Object.fromEntries(report.permissions.map((p) => [p.id, p]));
}

test('buildPermissions: FDA granted → readReady, FDA status granted, reasoning present', () => {
  const report = buildPermissions({ platform: 'darwin', fda: { granted: true }, accessibilityTrusted: true });
  const perms = byId(report);
  assert.strictEqual(report.readReady, true);
  assert.strictEqual(perms['full-disk-access'].status, 'granted');
  assert.strictEqual(perms['full-disk-access'].required, true);
  assert.ok(perms['full-disk-access'].reasoning.length > 20, 'FDA carries a shareable reason');
  assert.deepStrictEqual(perms['full-disk-access'].unlocks, ['imessage', 'whatsapp', 'calendar']);
  assert.strictEqual(perms['accessibility'].status, 'granted');
  assert.match(report.summary, /granted/i);
});

test('buildPermissions: FDA not granted → readReady false, FDA not-granted and required', () => {
  const report = buildPermissions({ platform: 'darwin', fda: { granted: false, blocked: true }, accessibilityTrusted: false });
  const perms = byId(report);
  assert.strictEqual(report.readReady, false);
  assert.strictEqual(perms['full-disk-access'].status, 'not-granted');
  assert.strictEqual(perms['accessibility'].status, 'not-granted');
  assert.strictEqual(perms['accessibility'].required, false);
  assert.match(report.summary, /NOT granted/i);
});

test('buildPermissions: Accessibility unknown when not probed (null)', () => {
  const report = buildPermissions({ platform: 'darwin', fda: { granted: true }, accessibilityTrusted: null });
  const perms = byId(report);
  assert.strictEqual(perms['accessibility'].status, 'unknown');
  assert.strictEqual(perms['accessibility'].settingsUrl, ACCESSIBILITY_SETTINGS_URL);
});

test('buildPermissions: non-macOS → everything not-applicable but readReady (no gate off-platform)', () => {
  const report = buildPermissions({ platform: 'linux', fda: { granted: false } });
  const perms = byId(report);
  assert.strictEqual(perms['full-disk-access'].status, 'not-applicable');
  assert.strictEqual(perms['accessibility'].status, 'not-applicable');
  assert.strictEqual(report.readReady, true);
  assert.match(report.summary, /Not macOS/i);
});

test('buildPermissions: tolerates a missing fda arg (defaults to not-granted on macOS)', () => {
  const report = buildPermissions({ platform: 'darwin' });
  assert.strictEqual(byId(report)['full-disk-access'].status, 'not-granted');
  assert.strictEqual(report.readReady, false);
});
