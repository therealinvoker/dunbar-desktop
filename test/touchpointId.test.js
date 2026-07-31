'use strict';

// Unit tests for the DETERMINISTIC, single-source touchpoint id (lib/touchpointId). This id is the
// contract the phone↔desktop union relies on (paired-sync-plan.md §7.1): the SAME interaction must
// always yield the SAME id (so it collapses to one row), and a different message must yield a
// different id (so distinct interactions don't collide).

const test = require('node:test');
const assert = require('node:assert');

const { touchpointIdFor } = require('../lib/touchpointId');

test('touchpointIdFor: same source + guid → same id (deterministic)', () => {
  const a = touchpointIdFor('imessage', 'GUID-123');
  const b = touchpointIdFor('imessage', 'GUID-123');

  assert.strictEqual(a, b);
});

test('touchpointIdFor: different guid → different id', () => {
  const a = touchpointIdFor('imessage', 'GUID-123');
  const b = touchpointIdFor('imessage', 'GUID-124');

  assert.notStrictEqual(a, b);
});

test('touchpointIdFor: different source with the same guid → different id', () => {
  const imessage = touchpointIdFor('imessage', 'SHARED');
  const whatsapp = touchpointIdFor('whatsapp', 'SHARED');

  assert.notStrictEqual(imessage, whatsapp);
});

test('touchpointIdFor: shape is a tp_ + 40-hex-char sha1 digest', () => {
  const id = touchpointIdFor('imessage', 42);

  assert.match(id, /^tp_[0-9a-f]{40}$/);
});

test('touchpointIdFor: numeric and string guids of the same value collapse to one id', () => {
  const numeric = touchpointIdFor('whatsapp', 100);
  const string = touchpointIdFor('whatsapp', '100');

  assert.strictEqual(numeric, string);
});
