'use strict';

// Unit tests for lib/debugFlag.js — the DUNBAR_DEBUG gate that keeps the verbose assistant/sweep
// diagnostics silent by default. isDebugEnabled() reads process.env.DUNBAR_DEBUG, so we set/restore it
// per case.

const test = require('node:test');
const assert = require('node:assert');

const { isDebugEnabled } = require('../lib/debugFlag');

function withEnv(value, fn) {
  const had = Object.prototype.hasOwnProperty.call(process.env, 'DUNBAR_DEBUG');
  const prev = process.env.DUNBAR_DEBUG;
  if (value === undefined) delete process.env.DUNBAR_DEBUG;
  else process.env.DUNBAR_DEBUG = value;
  try {
    fn();
  } finally {
    if (had) process.env.DUNBAR_DEBUG = prev;
    else delete process.env.DUNBAR_DEBUG;
  }
}

test('isDebugEnabled: OFF (silent) when the env var is unset', () => {
  withEnv(undefined, () => assert.equal(isDebugEnabled(), false));
});

test('isDebugEnabled: OFF for empty / "0" / "false"', () => {
  withEnv('', () => assert.equal(isDebugEnabled(), false));
  withEnv('0', () => assert.equal(isDebugEnabled(), false));
  withEnv('false', () => assert.equal(isDebugEnabled(), false));
  withEnv('FALSE', () => assert.equal(isDebugEnabled(), false));
});

test('isDebugEnabled: ON for "1" / "true" / any other non-empty value', () => {
  withEnv('1', () => assert.equal(isDebugEnabled(), true));
  withEnv('true', () => assert.equal(isDebugEnabled(), true));
  withEnv('yes', () => assert.equal(isDebugEnabled(), true));
});
