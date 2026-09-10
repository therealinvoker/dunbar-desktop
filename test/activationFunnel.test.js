'use strict';

// Unit tests for lib/activationFunnel.js — the PURE once-per-launch latches behind the two desktop
// ACTIVATION milestones (FDA granted, first thread read) that complete the funnel the pairing funnel
// couldn't measure. The Electron wiring (probe + captureAppViewEvent) lives in main.js; this covers
// the "emit exactly once" contract and the stable event names main.js forwards.
//
// Run:  node --test test/activationFunnel.test.js

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  EVENT_FDA_GRANTED,
  EVENT_THREAD_OPENED,
  noteFdaGranted,
  noteThreadOpened,
  __resetActivationFunnel,
} = require('../lib/activationFunnel');

test('event names are the stable desktop_* funnel keys main.js forwards', () => {
  assert.equal(EVENT_FDA_GRANTED, 'desktop_fda_granted');
  assert.equal(EVENT_THREAD_OPENED, 'desktop_thread_opened');
});

test('noteFdaGranted returns true exactly once, then false', () => {
  __resetActivationFunnel();
  assert.equal(noteFdaGranted(), true, 'first granted observation emits');
  assert.equal(noteFdaGranted(), false, 'a repeat poll does not double-emit');
  assert.equal(noteFdaGranted(), false);
});

test('noteThreadOpened returns true exactly once, then false', () => {
  __resetActivationFunnel();
  assert.equal(noteThreadOpened(), true, 'first thread read emits');
  assert.equal(noteThreadOpened(), false, 'later thread opens do not re-emit this launch');
});

test('the two latches are independent', () => {
  __resetActivationFunnel();
  assert.equal(noteThreadOpened(), true, 'opening a thread first must not consume the FDA latch');
  assert.equal(noteFdaGranted(), true, 'FDA can still emit even though a thread already fired');
  assert.equal(noteThreadOpened(), false);
  assert.equal(noteFdaGranted(), false);
});

test('__resetActivationFunnel re-arms both latches (simulates a fresh launch)', () => {
  __resetActivationFunnel();
  noteFdaGranted();
  noteThreadOpened();
  __resetActivationFunnel();
  assert.equal(noteFdaGranted(), true, 'a new launch re-emits FDA granted');
  assert.equal(noteThreadOpened(), true, 'a new launch re-emits first thread read');
});
