'use strict';

// The PRE-SCAN HOUSEHOLD QUESTION's pure decision (renderer/assistantReview.js). Asked at most once,
// only when it can be answered and hasn't been. The panel itself is DOM and not exercised here; what
// matters and is pinned is that this can never nag and can never gate a scan.

const test = require('node:test');
const assert = require('node:assert/strict');

const { HOUSEHOLD_PROMPT_SEEN_KEY, shouldPromptForHousehold } = require('../renderer/assistantReview');

const unasked = { hasSelfPerson: true, household: [], seen: null };

test('household prompt: asks a user who has a self card, an empty household, and has not been asked', () => {
  const ask = shouldPromptForHousehold(unasked);

  assert.equal(ask, true);
});

test('household prompt: never asks twice — any stored value means asked', () => {
  const answers = ['1', String(Date.now()), 'true', 'skipped'].map((seen) =>
    shouldPromptForHousehold({ ...unasked, seen }));

  assert.deepEqual(answers, [false, false, false, false]);
});

test('household prompt: a blank or falsey stored value is NOT an answer', () => {
  const answers = [null, undefined, '', '   ', 'false', '0', false].map((seen) =>
    shouldPromptForHousehold({ ...unasked, seen }));

  assert.deepEqual(answers, [true, true, true, true, true, true, true]);
});

test('household prompt: does not ask a user who already named their household', () => {
  const ask = shouldPromptForHousehold({ ...unasked, household: ['Paola'] });

  assert.equal(ask, false);
});

test('household prompt: does not ask a user with no self card — there is nowhere to write one', () => {
  const ask = shouldPromptForHousehold({ ...unasked, hasSelfPerson: false });

  assert.equal(ask, false);
});

test('household prompt: an absent or malformed gate answer asks nothing', () => {
  const answers = [undefined, null, {}, { household: null }].map(shouldPromptForHousehold);

  assert.deepEqual(answers, [false, false, false, false]);
});

test('household prompt: the seen flag is a settings key, so the answer syncs between devices', () => {
  assert.equal(HOUSEHOLD_PROMPT_SEEN_KEY, 'assistant_household_prompt_seen');
});
