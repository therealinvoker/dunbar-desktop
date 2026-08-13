'use strict';

// Tests for AUTO-APPLYING a friend's texted-back answer — the change that removed the human Accept from
// the middle of the request → reply → extract → thank-you round trip.
//
// The stakes moved with that change. Accepting a suggestion used to be the moment a person looked at a
// value before it was written and before their friend was told about it; now the confidence gates in
// `extractInfoAnswers` are the ONLY thing in that position. So the tests that matter most here are the
// negative ones: the reply that shouldn't be believed must produce no write and no message, and the
// value a user takes back must not quietly return on the next sweep.
//
// The last block runs the REAL extractor + proposal builder so the gates are exercised as shipped, not
// as a stub of them.

const test = require('node:test');
const assert = require('node:assert');

const { autoApplyProposals } = require('../lib/autoApplyInfoAnswers');
const { buildInfoAnswerProposals } = require('../lib/infoReplySweep');
const { fieldHandledSignature } = require('../lib/infoHandledSignature');
const { isDunbarOutreach } = require('../lib/dunbarOutreach');

/**
 * A harness standing in for the ledger + the write bridge + the acknowledgement, recording what each
 * would have done. `applied` mirrors the real seam: an apply is what triggers the thank-you, so a
 * recorded apply IS a recorded acknowledgement attempt.
 */
function harness({ applyResult = { ok: true }, claimed = new Set() } = {}) {
  const h = {
    ledger: new Map(), // signature → { prior, undone }
    applies: [],
    acks: [],
    released: [],
    claimed,
  };
  h.claim = (signature, meta) => {
    if (h.ledger.has(signature)) return false; // already applied OR deliberately undone
    h.ledger.set(signature, { prior: meta.prior, undone: false, field: meta.field, personId: meta.personId });
    return true;
  };
  h.release = (signature) => {
    h.ledger.delete(signature);
    h.released.push(signature);
  };
  h.undo = (signature) => {
    const row = h.ledger.get(signature);
    if (row) row.undone = true; // KEPT, not deleted — that is what refuses the re-apply
  };
  h.apply = async ({ token, personId, answers, replyHandle }) => {
    const res = typeof applyResult === 'function' ? applyResult() : applyResult;
    if (res && res.ok) {
      h.applies.push({ token, personId, answers, replyHandle });
      // The real applyInfoAnswerAndAcknowledge sends the thank-you off the back of a successful write.
      h.acks.push({ token, personId, fields: Object.keys(answers) });
    }
    return res;
  };
  h.run = (proposals, currentFields = () => ({})) =>
    autoApplyProposals({
      proposals,
      currentFields,
      fieldSignature: fieldHandledSignature,
      claim: h.claim,
      release: h.release,
      apply: h.apply,
    });
  return h;
}

function proposal(over = {}) {
  const answers = over.answers || { mailing_address: '2 New Road' };
  const token = over.token || 'tok-1';
  return {
    token,
    personId: over.personId || 'p1',
    fields: Object.keys(answers),
    answers,
    reply: over.reply || { handle: '+15551234567', text: 'here you go' },
    fieldSignatures: Object.fromEntries(
      Object.keys(answers).map((f) => [f, fieldHandledSignature(token, f, answers[f])]),
    ),
    ...(over.omitToken ? { token: '' } : {}),
  };
}

test('auto-apply: a grounded answer is written and acknowledged with NO Accept step', async () => {
  const h = harness();

  const { remaining, applied } = await h.run([proposal()]);

  assert.strictEqual(applied, 1);
  assert.strictEqual(h.applies.length, 1, 'the field was written');
  assert.deepStrictEqual(h.applies[0].answers, { mailing_address: '2 New Road' });
  assert.strictEqual(h.acks.length, 1, 'and the thank-you followed from the write');
  assert.deepStrictEqual(remaining, [], 'nothing was left waiting for the user');
});

test('auto-apply: the thank-you replies to the handle the friend actually wrote from', async () => {
  const h = harness();

  await h.run([proposal({ reply: { handle: '+15559998888', text: '2 New Road' } })]);

  assert.strictEqual(h.applies[0].replyHandle, '+15559998888');
});

test('auto-apply: records the PRIOR value so the write can be taken back', async () => {
  const h = harness();

  await h.run([proposal()], () => ({ mailing_address: '1 Old Road' }));

  const row = h.ledger.get(fieldHandledSignature('tok-1', 'mailing_address', '2 New Road'));
  assert.strictEqual(row.prior, '1 Old Road', 'the pre-write value is what undo will restore');
});

test('auto-apply: a field that was EMPTY is recorded as empty, so undo clears it', async () => {
  const h = harness();

  await h.run([proposal({ answers: { birthday: { month: 4, day: 12 } } })], () => ({}));

  const row = h.ledger.get(fieldHandledSignature('tok-1', 'birthday', { month: 4, day: 12 }));
  assert.strictEqual(row.prior, undefined, 'nothing was there — undo must clear, not restore');
});

test('auto-apply: partial answers write only what arrived', async () => {
  // The friend sent an address but no birthday. We write the address and — via the ack builder's own
  // partial handling — thank them for that, without nagging about the field they skipped.
  const h = harness();

  await h.run([proposal({ answers: { mailing_address: '2 New Road' } })]);

  assert.deepStrictEqual(Object.keys(h.applies[0].answers), ['mailing_address']);
  assert.deepStrictEqual(h.acks[0].fields, ['mailing_address']);
});

test('auto-apply: EXACTLY ONCE across a repeated sweep — one write, one thank-you', async () => {
  const h = harness();

  // The reply stays in chat.db, so every later pass re-derives the identical proposal.
  for (let i = 0; i < 10; i += 1) await h.run([proposal()]);

  assert.strictEqual(h.applies.length, 1, 'written once');
  assert.strictEqual(h.acks.length, 1, 'and the friend is thanked once');
});

test('auto-apply: an already-applied proposal is NOT pushed back to the review surface', async () => {
  const h = harness();

  await h.run([proposal()]);
  const second = await h.run([proposal()]);

  assert.deepStrictEqual(second.remaining, [], 'it is applied, so it is not a suggestion either');
});

test('auto-apply: a value the user UNDID is never re-applied, and never re-acknowledged', async () => {
  // Without this the reply is still sitting in chat.db, so the next pass would re-extract the same
  // answer and silently reverse the undo — the single worst outcome of removing the review step.
  const h = harness();
  await h.run([proposal()]);
  h.undo(fieldHandledSignature('tok-1', 'mailing_address', '2 New Road'));

  for (let i = 0; i < 5; i += 1) await h.run([proposal()]);

  assert.strictEqual(h.applies.length, 1, 'still just the original write');
  assert.strictEqual(h.acks.length, 1, 'and no second thank-you');
});

test('auto-apply: a CORRECTED answer still gets through', async () => {
  // The guard must suppress repeats without freezing the friend out of fixing a typo.
  const h = harness();
  await h.run([proposal({ answers: { mailing_address: '123 Main St' } })]);

  await h.run([proposal({ answers: { mailing_address: '125 Main St' } })]);

  assert.strictEqual(h.applies.length, 2);
  assert.strictEqual(h.applies[1].answers.mailing_address, '125 Main St');
});

test('auto-apply: formatting-only differences are NOT treated as a correction', async () => {
  const h = harness();
  await h.run([proposal({ answers: { mailing_address: '123 Main St.' } })]);

  await h.run([proposal({ answers: { mailing_address: '123 main st' } })]);

  assert.strictEqual(h.applies.length, 1, 'same value, differently punctuated → one write');
});

test('auto-apply: a FAILED write releases its claims and falls back to manual review', async () => {
  const h = harness({ applyResult: { ok: false, error: 'app view is not ready' } });

  const { remaining, applied } = await h.run([proposal()]);

  assert.strictEqual(applied, 0);
  assert.strictEqual(h.acks.length, 0, 'nothing was written, so nobody is thanked');
  assert.strictEqual(remaining.length, 1, 'the answer is not lost — the user can still accept it');
  assert.strictEqual(h.released.length, 1, 'and the claim was handed back for a retry');
});

test('auto-apply: a released claim is retryable, and only then sends the thank-you', async () => {
  let ok = false;
  const h = harness({ applyResult: () => (ok ? { ok: true } : { ok: false, error: 'not ready' }) });

  await h.run([proposal()]);
  assert.strictEqual(h.acks.length, 0);

  ok = true;
  await h.run([proposal()]);

  assert.strictEqual(h.applies.length, 1);
  assert.strictEqual(h.acks.length, 1, 'thanked once the write actually landed');
});

test('auto-apply: an apply that THROWS is contained, not fatal to the pass', async () => {
  const h = harness();
  h.apply = async () => {
    throw new Error('bridge exploded');
  };

  const { remaining, applied } = await h.run([proposal(), proposal({ token: 'tok-2' })]);

  assert.strictEqual(applied, 0);
  assert.strictEqual(remaining.length, 2, 'both fall back to review rather than vanishing');
});

test('auto-apply: leaves the TOKEN-LESS branch alone (vCard / free text)', async () => {
  // No token means no request of ours behind it. There is nothing to auto-apply on the strength of, and
  // nobody to thank for answering something we never asked.
  const h = harness();
  const vcard = { token: '', personId: 'p9', answers: { email: 'sam@example.com' }, fieldSignatures: {} };

  const { remaining, applied } = await h.run([vcard]);

  assert.strictEqual(applied, 0);
  assert.strictEqual(h.applies.length, 0);
  assert.strictEqual(h.acks.length, 0);
  assert.deepStrictEqual(remaining, [vcard], 'still a suggestion for the user to accept');
});

test('auto-apply: a proposal with no personId is left for review, never written blind', async () => {
  const h = harness();
  const orphan = { token: 'tok-x', personId: '', answers: { phone: '+15551112222' }, fieldSignatures: {} };

  const { remaining } = await h.run([orphan]);

  assert.strictEqual(h.applies.length, 0);
  assert.deepStrictEqual(remaining, [orphan]);
});

test('auto-apply: independent requests do not interfere', async () => {
  const h = harness();

  const { applied } = await h.run([
    proposal({ token: 'tok-a', personId: 'pa' }),
    proposal({ token: 'tok-b', personId: 'pb' }),
  ]);

  assert.strictEqual(applied, 2);
  assert.deepStrictEqual(h.acks.map((a) => a.personId).sort(), ['pa', 'pb']);
});

// ── The gates, exercised for real ──────────────────────────────────────────────────────────────────
// Everything above hands `autoApplyProposals` a proposal. These build proposals the way the sweep does,
// through the REAL extractor, so what's under test is the actual boundary between "believed" and not.

/** The sweep's inputs for one pending request and one inbound reply. */
function sweepInputs(text, { fields = ['mailing_address', 'birthday'] } = {}) {
  const now = Date.now();
  return {
    replies: [{ rowid: 1, handle: '+15551234567', text, timestampMs: now, isFromMe: 0, associatedMessageType: 0 }],
    requests: [{ token: 'tok-live', personId: 'p1', fields, handles: ['+15551234567'], sentAt: now - 60_000 }],
  };
}

test('gates: an UNGROUNDED model answer is never written and never acknowledged', async () => {
  // The model hallucinates an address the reply does not contain. `isAddressGrounded` rejects it, so no
  // proposal is produced — and therefore nothing to auto-apply and nothing to say.
  const { replies, requests } = sweepInputs('2');
  const proposals = await buildInfoAnswerProposals({
    replies,
    requests,
    extractModel: async () => ({ mailing_address: '742 Evergreen Terrace, Springfield' }),
  });

  assert.deepStrictEqual(proposals, [], 'the ungrounded value never became a proposal');

  const h = harness();
  const { remaining, applied } = await h.run(proposals);

  assert.strictEqual(applied, 0);
  assert.strictEqual(h.applies.length, 0, 'nothing was written');
  assert.strictEqual(h.acks.length, 0, 'and the friend correctly hears nothing');
  assert.deepStrictEqual(remaining, []);
});

test('gates: the bare "2" reply — the case these gates were built for — is never written', async () => {
  // The original reported bug: a friend answering "one burner or two?" in a different conversation gets
  // matched to a pending address request by handle + recency, and the model echoes "2" as the address.
  // Grounding PASSES (it is a token of the reply); `isPlausibleAddress` is what rejects it. That gate
  // now carries this alone, with no human review behind it, so it is worth a test of its own.
  const { replies, requests } = sweepInputs('2');
  const proposals = await buildInfoAnswerProposals({
    replies,
    requests,
    extractModel: async () => ({ mailing_address: '2' }),
  });

  assert.deepStrictEqual(proposals, [], 'no proposal, so nothing to apply');

  const h = harness();
  const { applied } = await h.run(proposals);

  assert.strictEqual(applied, 0);
  assert.strictEqual(h.applies.length, 0, 'nothing written');
  assert.strictEqual(h.acks.length, 0, 'and nobody told their information was updated');
});

test('gates: CHARACTERIZATION — conversational prose clears the address gate and IS auto-applied', async () => {
  // NOT an endorsement: this pins what the gates actually do today so the limit is visible here and not
  // only in a report. `isPlausibleAddress` asks for ≥4 characters and ≥2 letters — enough to reject the
  // bare "2" it was written for, but "sure thing" passes, and with the review step gone that value is
  // now WRITTEN as someone's mailing address and a thank-you is sent claiming so.
  //
  // Left as-is on purpose: the gates were specified as unchanged, and tightening this one would also
  // change the manual review path. Flagged for the product decision — see the release report.
  const { replies, requests } = sweepInputs('sure thing');
  const proposals = await buildInfoAnswerProposals({
    replies,
    requests,
    extractModel: async () => ({ mailing_address: 'sure thing' }),
  });
  for (const p of proposals) {
    p.fieldSignatures = Object.fromEntries(
      Object.keys(p.answers).map((f) => [f, fieldHandledSignature(p.token, f, p.answers[f])]),
    );
  }

  assert.strictEqual(proposals.length, 1, 'the gates admit it (this is the gap)');

  const h = harness();
  const { applied } = await h.run(proposals);

  assert.strictEqual(applied, 1);
  assert.strictEqual(h.acks.length, 1);
  // The saving grace, and why this is recoverable rather than a data-loss bug: it is undoable.
  const row = h.ledger.get(fieldHandledSignature('tok-live', 'mailing_address', 'sure thing'));
  assert.ok(row, 'recorded in the ledger, so the user can take it back from "Recently updated"');
});

test('gates: a malformed birthday is never written and never acknowledged', async () => {
  const { replies, requests } = sweepInputs('my birthday is the 45th of Smarch', { fields: ['birthday'] });
  const proposals = await buildInfoAnswerProposals({
    replies,
    requests,
    extractModel: async () => ({ birthday: '45/99' }),
  });

  assert.deepStrictEqual(proposals, []);

  const h = harness();
  await h.run(proposals);
  assert.strictEqual(h.applies.length, 0);
  assert.strictEqual(h.acks.length, 0);
});

test('gates: a junk email is never written and never acknowledged', async () => {
  const { replies, requests } = sweepInputs('reach me at not-an-email', { fields: ['email'] });
  const proposals = await buildInfoAnswerProposals({
    replies,
    requests,
    extractModel: async () => ({ email: 'not-an-email' }),
  });

  assert.deepStrictEqual(proposals, []);

  const h = harness();
  await h.run(proposals);
  assert.strictEqual(h.acks.length, 0);
});

test('gates: with NO model available nothing is applied — regex-only answers are not trusted', async () => {
  const { replies, requests } = sweepInputs('123 Main St, Springfield IL 62704');

  const proposals = await buildInfoAnswerProposals({ replies, requests }); // no extractModel

  assert.deepStrictEqual(proposals, [], 'the no-LLM gate holds for the automatic path too');

  const h = harness();
  await h.run(proposals);
  assert.strictEqual(h.applies.length, 0);
});

test('gates: a GROUNDED answer does flow all the way through to a write and a thank-you', async () => {
  // The positive control for the four negatives above: the same pipeline, an answer the gates accept.
  const { replies, requests } = sweepInputs('123 Main St, Springfield IL 62704');
  const proposals = await buildInfoAnswerProposals({
    replies,
    requests,
    extractModel: async () => ({ mailing_address: '123 Main St, Springfield IL 62704' }),
  });
  for (const p of proposals) {
    p.fieldSignatures = Object.fromEntries(
      Object.keys(p.answers).map((f) => [f, fieldHandledSignature(p.token, f, p.answers[f])]),
    );
  }

  assert.strictEqual(proposals.length, 1);

  const h = harness();
  const { applied } = await h.run(proposals);

  assert.strictEqual(applied, 1);
  assert.strictEqual(h.acks.length, 1);
  assert.match(h.applies[0].answers.mailing_address, /123 Main St/);
});

test('loop safety: our own outbound messages are still never mistaken for a reply', async () => {
  // Auto-apply widens what an inbound message can cause, so the filter that keeps Dunbar's own words
  // out of the reply stream matters more, not less. Guarded here as well as in the ack tests.
  assert.strictEqual(isDunbarOutreach('◎ Thank you Sam. I have updated your information with Ryan.'), true);
  assert.strictEqual(isDunbarOutreach('123 Main St, Springfield IL 62704'), false);
});
