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

const { autoApplyProposals, isAutoApplicableAddress, CONFIRM_FIELDS } = require('../lib/autoApplyInfoAnswers');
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

test('auto-guard: conversational prose is NOT auto-applied, and nobody is thanked for it', async () => {
  // The gap that made this guard necessary. "sure thing" clears `isPlausibleAddress` (≥4 chars, ≥2
  // letters — sized for the bare "2"), so it becomes a legitimate proposal. Under review that was
  // harmless; unattended it would be written as someone's mailing address and the friend told we saved
  // it. The auto-path guard refuses it, and — crucially — the answer is not thrown away: it falls back
  // to the review surface where a human can still accept it.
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
  assert.strictEqual(proposals.length, 1, 'the upstream gates still admit it — unchanged, by design');

  const h = harness();
  const { remaining, applied } = await h.run(proposals);

  assert.strictEqual(applied, 0, 'nothing written');
  assert.strictEqual(h.applies.length, 0);
  assert.strictEqual(h.acks.length, 0, 'and no thank-you claiming we saved it');
  assert.strictEqual(remaining.length, 1, 'still offered to the user as a suggestion');
  assert.deepStrictEqual(Object.keys(remaining[0].answers), ['mailing_address']);
  assert.strictEqual(h.ledger.size, 0, 'and nothing was claimed, so a better answer can still land');
});

test('auto-guard: "sounds good" is refused too', async () => {
  const h = harness();

  const { applied } = await h.run([proposal({ answers: { mailing_address: 'sounds good' } })]);

  assert.strictEqual(applied, 0);
  assert.strictEqual(h.acks.length, 0);
});

test('auto-guard: ACCEPTS a city/region/country answer with no street number', async () => {
  // The case worth protecting against an over-eager guard: a perfectly good address that carries no
  // digits at all.
  const h = harness();

  const { applied, remaining } = await h.run([proposal({ answers: { mailing_address: 'Vancouver, BC, Canada' } })]);

  assert.strictEqual(applied, 1);
  assert.strictEqual(h.applies[0].answers.mailing_address, 'Vancouver, BC, Canada');
  assert.strictEqual(h.acks.length, 1, 'and the friend is thanked');
  assert.deepStrictEqual(remaining, []);
});

test('auto-guard: ACCEPTS a full street address with a postal code', async () => {
  const h = harness();
  const address = "8999B Trudy's Lndg, Whistler, BC, V8E 0G6";

  const { applied } = await h.run([proposal({ answers: { mailing_address: address } })]);

  assert.strictEqual(applied, 1);
  assert.strictEqual(h.applies[0].answers.mailing_address, address);
  assert.strictEqual(h.acks.length, 1);
});

test('auto-guard: applies the GOOD field and defers only the doubtful one', async () => {
  // A friend answers both asks, but the address extraction is prose. The birthday is real, so it is
  // written and thanked for; the address alone goes to review. The thank-you names only what landed.
  const h = harness();

  const { remaining, applied } = await h.run([
    proposal({ answers: { mailing_address: 'sure thing', birthday: { month: 4, day: 12 } } }),
  ]);

  assert.strictEqual(applied, 1);
  assert.deepStrictEqual(Object.keys(h.applies[0].answers), ['birthday'], 'only the birthday was written');
  assert.deepStrictEqual(h.acks[0].fields, ['birthday'], 'and only the birthday was acknowledged');
  assert.strictEqual(remaining.length, 1);
  assert.deepStrictEqual(
    Object.keys(remaining[0].answers),
    ['mailing_address'],
    'review is offered the deferred field ONLY — not the one already written',
  );
});

test('auto-guard: does not touch birthdays', async () => {
  // Their own validator already requires a real month/day, so prose cannot reach this point as one.
  const h = harness();

  const { applied } = await h.run([proposal({ answers: { birthday: { month: 12, day: 25, year: 1984 } } })]);

  assert.strictEqual(applied, 1);
  assert.strictEqual(h.acks.length, 1);
});

test('auto-guard: does not touch email or phone', async () => {
  // Both are format-validated upstream; the guard is about free-text addresses only.
  const h = harness();

  const { applied } = await h.run([
    proposal({ answers: { email: 'sam@example.com' } }),
    proposal({ token: 'tok-2', answers: { phone: '+15551234567' } }),
  ]);

  assert.strictEqual(applied, 2);
});

test('auto-guard: a deferred answer is left CLAIMABLE, so a corrected reply can still auto-apply', async () => {
  const h = harness();
  await h.run([proposal({ answers: { mailing_address: 'sure thing' } })]);

  // The friend follows up with the real thing.
  const { applied } = await h.run([proposal({ answers: { mailing_address: '123 Main St, Springfield IL 62704' } })]);

  assert.strictEqual(applied, 1);
  assert.strictEqual(h.acks.length, 1);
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

test('auto-guard: the accept/reject boundary, case by case', () => {
  // The guard in isolation, so a future change to it fails here with an obvious message rather than
  // somewhere downstream. Accepts on a digit, on three comma-separated parts, or on two whose last is
  // place-shaped; refuses everything else.
  for (const good of [
    '123 Main St, Springfield IL 62704',
    "8999B Trudy's Lndg, Whistler, BC, V8E 0G6",
    'Vancouver, BC, Canada',
    'Vancouver, BC',
    'Paris, France',
    'V8E 0G6',
    'NW1 6XE',
  ]) {
    assert.strictEqual(isAutoApplicableAddress(good), true, `should accept: ${good}`);
  }
  for (const bad of ['sure thing', 'sounds good', 'yes, sure', 'Sure, thanks', 'ok', '', null, undefined]) {
    assert.strictEqual(isAutoApplicableAddress(bad), false, `should reject: ${JSON.stringify(bad)}`);
  }
});

test('loop safety: our own outbound messages are still never mistaken for a reply', async () => {
  // Auto-apply widens what an inbound message can cause, so the filter that keeps Dunbar's own words
  // out of the reply stream matters more, not less. Guarded here as well as in the ack tests.
  assert.strictEqual(isDunbarOutreach('◎ Thank you Sam. I have updated your information with Ryan.'), true);
  assert.strictEqual(isDunbarOutreach('123 Main St, Springfield IL 62704'), false);
});

// ── AI FINAL-CONFIRMATION gate ─────────────────────────────────────────────────────────────────────
// The second half of the Andrew fix: before the automatic thank-you, an independent model pass must
// sign off on the fuzzy prose fields. A field it won't confirm is moved to review — never written,
// never thanked — while the format-validated universals (email/phone) are not gated at all.

/** Run the auto-apply with a `confirm` seam wired to the harness's real claim/apply/release. */
function runWithConfirm(h, proposals, confirm, currentFields = () => ({})) {
  return autoApplyProposals({
    proposals,
    currentFields,
    fieldSignature: fieldHandledSignature,
    claim: h.claim,
    release: h.release,
    apply: h.apply,
    confirm,
  });
}

test('confirm gate: mailing_address + birthday require confirmation; email/phone do not', () => {
  assert.deepStrictEqual([...CONFIRM_FIELDS].sort(), ['birthday', 'mailing_address']);
});

test('confirm gate: a CONFIRMED address is written and thanked, and confirm sees (field, value, reply)', async () => {
  const h = harness();
  const seen = [];
  const confirm = async (field, value, reply) => { seen.push({ field, value, reply }); return true; };

  const { remaining, applied } = await runWithConfirm(
    h,
    [proposal({ answers: { mailing_address: '2 New Road' }, reply: { handle: '+1', text: 'sure, 2 New Road' } })],
    confirm,
  );

  assert.strictEqual(applied, 1);
  assert.strictEqual(h.acks.length, 1, 'thank-you sent after a confirmed write');
  assert.deepStrictEqual(remaining, []);
  assert.deepStrictEqual(seen[0], { field: 'mailing_address', value: '2 New Road', reply: 'sure, 2 New Road' });
});

test('confirm gate: an UNCONFIRMED address is NOT written and NOT thanked — it defers to review', async () => {
  const h = harness();
  const confirm = async () => false; // the model declines to vouch for it

  const { remaining, applied } = await runWithConfirm(
    h,
    [proposal({ answers: { mailing_address: '2 New Road' }, reply: { handle: '+1', text: 'meh' } })],
    confirm,
  );

  assert.strictEqual(applied, 0, 'nothing written');
  assert.strictEqual(h.applies.length, 0);
  assert.strictEqual(h.acks.length, 0, 'and crucially, NO thank-you texted to the friend');
  assert.strictEqual(remaining.length, 1, 'it is left for manual review instead');
  assert.deepStrictEqual(remaining[0].fields, ['mailing_address']);
});

test('confirm gate: email is a format-validated universal — it applies WITHOUT a confirm call', async () => {
  const h = harness();
  let confirmCalls = 0;
  const confirm = async () => { confirmCalls += 1; return false; };

  const { applied } = await runWithConfirm(
    h,
    [proposal({ answers: { email: 'sam@work.com' }, reply: { handle: '+1', text: 'sam@work.com' } })],
    confirm,
  );

  assert.strictEqual(applied, 1, 'email auto-applies');
  assert.strictEqual(h.acks.length, 1);
  assert.strictEqual(confirmCalls, 0, 'confirm is never consulted for email/phone');
});

test('confirm gate: a mixed proposal writes+thanks the confirmed email while deferring the unconfirmed address', async () => {
  const h = harness();
  const confirm = async (field) => field !== 'mailing_address'; // decline only the address

  const { remaining, applied } = await runWithConfirm(
    h,
    [proposal({
      answers: { email: 'sam@work.com', mailing_address: '22k usd in August from 5k in July' },
      reply: { handle: '+1', text: 'we jumped Claude usage to 22k usd in August' },
    })],
    confirm,
  );

  assert.strictEqual(applied, 1);
  assert.deepStrictEqual(Object.keys(h.applies[0].answers), ['email'], 'only the email was written');
  assert.deepStrictEqual(h.acks[0].fields, ['email']);
  assert.strictEqual(remaining.length, 1);
  assert.deepStrictEqual(remaining[0].fields, ['mailing_address'], 'the address waits for a human');
});

test("REGRESSION (Andrew): a chatty message parsed as an address is NOT auto-thanked once AI can't confirm it", async () => {
  // These are the exact inbound messages that produced the false "I've updated your information" text.
  // The extractor still grabs each as an "address" (that regex is unchanged here), but the confirm gate
  // — standing in for the model saying "no, that's software spend" — stops the write and the thank-you.
  const andrew = [
    '- Ai Innovation Program with 2 hours of content delivered each month',
    'We jumped Claude usage in August to 22k usd in August from 5k in July. ChatGPT is 365 per user',
  ];
  const confirm = async (field, _value, reply) => {
    // A faithful model verdict: none of these replies is intentionally sharing a mailing address.
    if (field === 'mailing_address') return false;
    return true;
  };

  for (const text of andrew) {
    const h = harness();
    const { remaining, applied } = await runWithConfirm(
      h,
      [proposal({ answers: { mailing_address: text }, reply: { handle: '+15551110000', text } })],
      confirm,
    );
    assert.strictEqual(applied, 0, `no write for: ${text}`);
    assert.strictEqual(h.acks.length, 0, `NO thank-you for: ${text}`);
    assert.strictEqual(remaining.length, 1, 'left for manual review');
  }
});
