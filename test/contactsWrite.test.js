'use strict';

// Tests for the native Contacts WRITE bridge (lib/contactsWrite.js). The native binary is MOCKED (an
// injected `spawnImpl`) so CI never touches real Contacts and never needs the Swift build. Covers:
//   * buildWritePayload maps ONLY the provided fields (string or { value, previous }); empties dropped.
//   * writeContactFields forwards that exact payload on stdin and parses the helper's JSON result.
//   * writeContactFields is a safe no-op (no spawn) when no fields are provided.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const contactsWrite = require('../lib/contactsWrite');

// A real file so binaryExists() passes; the fake spawn never actually executes it.
function fakeBinary() {
  const p = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar-cw-')), 'contacts-writer');
  fs.writeFileSync(p, '#!/bin/sh\n');
  return p;
}

// Fake child_process.spawn: captures stdin, then emits one stdout JSON line and closes. Records the
// stdin payload on `captured` so the test can assert the exact bytes handed to the helper.
function makeFakeSpawn(outLine, captured, { code = 0 } = {}) {
  return () => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    child.stdin = {
      write: (d) => {
        captured.payload = (captured.payload || '') + d.toString();
      },
      end: () => {},
    };
    setImmediate(() => {
      if (outLine != null) child.stdout.emit('data', Buffer.from(outLine + '\n'));
      child.emit('close', code);
    });
    return child;
  };
}

test('buildWritePayload: includes only provided fields, drops empties, keeps previous', () => {
  const payload = contactsWrite.buildWritePayload({
    contactId: 'ABC:ABPerson',
    name: 'Jane Doe',
    phone: { value: '+14155550123', previous: '+14155550000' },
    email: '   ', // whitespace → dropped
  });

  const obj = JSON.parse(payload);

  assert.deepStrictEqual(obj, {
    contactId: 'ABC:ABPerson',
    name: { value: 'Jane Doe' },
    phone: { value: '+14155550123', previous: '+14155550000' },
  });
  assert.ok(!('email' in obj), 'empty field is not sent (so the card field is never touched)');
});

test('buildWritePayload: a bare string field becomes { value } with no previous', () => {
  const obj = JSON.parse(contactsWrite.buildWritePayload({ contactId: 'x', phone: '+15551234567' }));

  assert.deepStrictEqual(obj.phone, { value: '+15551234567' });
});

// ── parsePostalAddress (single-line → structured, inverse of formatDeviceAddress/formatPostalAddress) ─

test('parsePostalAddress: a full US line splits into all components', () => {
  const parsed = contactsWrite.parsePostalAddress('1600 Pennsylvania Ave, Washington, DC 20500, USA');

  assert.deepStrictEqual(parsed, {
    street: '1600 Pennsylvania Ave',
    city: 'Washington',
    state: 'DC',
    postalCode: '20500',
    country: 'USA',
  });
});

test('parsePostalAddress: a Canadian line (region + spaced postal, no country) splits cleanly', () => {
  const parsed = contactsWrite.parsePostalAddress('123 Main St, Vancouver, BC V6B 1A1');

  assert.deepStrictEqual(parsed, {
    street: '123 Main St',
    city: 'Vancouver',
    state: 'BC',
    postalCode: 'V6B 1A1',
  });
});

test('parsePostalAddress: street + city only (no region/postal/country)', () => {
  const parsed = contactsWrite.parsePostalAddress('500 Oak Rd, Springfield');

  assert.deepStrictEqual(parsed, { street: '500 Oak Rd', city: 'Springfield' });
});

test('parsePostalAddress: a single token falls back to street (never wipes other fields)', () => {
  const parsed = contactsWrite.parsePostalAddress('Grandma’s cabin');

  assert.deepStrictEqual(parsed, { street: 'Grandma’s cabin' });
});

test('parsePostalAddress: an unclassifiable multi-part line falls back to the whole line as street', () => {
  const line = 'Apt 4, back building, near the big oak, ring twice';
  const parsed = contactsWrite.parsePostalAddress(line);

  assert.deepStrictEqual(parsed, { street: line });
});

test('parsePostalAddress: empty / whitespace input yields an empty object', () => {
  assert.deepStrictEqual(contactsWrite.parsePostalAddress('   '), {});
  assert.deepStrictEqual(contactsWrite.parsePostalAddress(null), {});
});

test('buildWritePayload: address is sent as PARSED components with the composed previous baseline', () => {
  const payload = contactsWrite.buildWritePayload({
    contactId: 'ABC',
    address: { value: '123 Main St, Vancouver, BC V6B 1A1', previous: '9 Old Rd, Reno, NV 89501' },
  });

  const obj = JSON.parse(payload);

  assert.deepStrictEqual(obj.address, {
    value: { street: '123 Main St', city: 'Vancouver', state: 'BC', postalCode: 'V6B 1A1' },
    previous: '9 Old Rd, Reno, NV 89501',
  });
});

test('buildWritePayload: a blank address is dropped (card address never touched)', () => {
  const obj = JSON.parse(contactsWrite.buildWritePayload({ contactId: 'ABC', address: '   ' }));

  assert.ok(!('address' in obj));
});

test('writeContactFields: forwards the payload on stdin and parses the ok result', async () => {
  const binaryPath = fakeBinary();
  const captured = {};
  const spawnImpl = makeFakeSpawn(
    JSON.stringify({ ok: true, updated: ['phone'], contactId: 'ABC' }),
    captured,
  );

  const res = await contactsWrite.writeContactFields(
    { contactId: 'ABC', phone: { value: '+14155550123', previous: '+14155550000' } },
    { binaryPath, spawnImpl },
  );

  assert.deepStrictEqual(res, { ok: true, updated: ['phone'], contactId: 'ABC' });
  const sent = JSON.parse(captured.payload);
  assert.deepStrictEqual(sent, {
    contactId: 'ABC',
    phone: { value: '+14155550123', previous: '+14155550000' },
  });
});

test('writeContactFields: an address-only edit spawns and forwards the parsed address payload', async () => {
  const binaryPath = fakeBinary();
  const captured = {};
  const spawnImpl = makeFakeSpawn(
    JSON.stringify({ ok: true, updated: ['address'], contactId: 'ABC' }),
    captured,
  );

  const res = await contactsWrite.writeContactFields(
    { contactId: 'ABC', address: { value: '123 Main St, Vancouver, BC V6B 1A1', previous: '9 Old Rd, Reno, NV 89501' } },
    { binaryPath, spawnImpl },
  );

  assert.deepStrictEqual(res, { ok: true, updated: ['address'], contactId: 'ABC' });
  const sent = JSON.parse(captured.payload);
  assert.deepStrictEqual(sent.address, {
    value: { street: '123 Main St', city: 'Vancouver', state: 'BC', postalCode: 'V6B 1A1' },
    previous: '9 Old Rd, Reno, NV 89501',
  });
});

test('writeContactFields: maps a helper error result to { ok:false, code, error }', async () => {
  const binaryPath = fakeBinary();
  const spawnImpl = makeFakeSpawn(JSON.stringify({ ok: false, code: 'not-found', error: 'no match' }), {});

  const res = await contactsWrite.writeContactFields({ contactId: 'ZZZ', name: 'X' }, { binaryPath, spawnImpl });

  assert.strictEqual(res.ok, false);
  assert.strictEqual(res.code, 'not-found');
});

test('writeContactFields: no provided fields is a no-op that never spawns', async () => {
  let spawned = false;
  const spawnImpl = () => {
    spawned = true;
    throw new Error('should not spawn');
  };

  const res = await contactsWrite.writeContactFields({ contactId: 'ABC' }, { binaryPath: '/nope', spawnImpl });

  assert.deepStrictEqual(res, { ok: true, updated: [], contactId: 'ABC' });
  assert.strictEqual(spawned, false);
});

test('writeContactFields: missing contactId is rejected before any spawn', async () => {
  const res = await contactsWrite.writeContactFields({ phone: '+15551234567' }, { binaryPath: '/nope' });

  assert.strictEqual(res.ok, false);
  assert.strictEqual(res.code, 'bad-input');
});

test('writeContactFields: a missing helper binary reports helper-missing (never throws)', async () => {
  const res = await contactsWrite.writeContactFields(
    { contactId: 'ABC', name: 'X' },
    { binaryPath: path.join(os.tmpdir(), 'definitely-not-here-contacts-writer') },
  );

  assert.strictEqual(res.ok, false);
  assert.strictEqual(res.code, 'helper-missing');
});

test('getAuthStatus: parses the helper status line', async () => {
  const binaryPath = fakeBinary();
  const spawnImpl = makeFakeSpawn(JSON.stringify({ status: 'authorized' }), {});

  const status = await contactsWrite.getAuthStatus({ binaryPath, spawnImpl });

  assert.strictEqual(status, 'authorized');
});

test('normalizeStatus: unknown strings collapse to "unknown"', () => {
  assert.strictEqual(contactsWrite.normalizeStatus('authorized'), 'authorized');
  assert.strictEqual(contactsWrite.normalizeStatus('weird'), 'unknown');
  assert.strictEqual(contactsWrite.normalizeStatus(undefined), 'unknown');
});
