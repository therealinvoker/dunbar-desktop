'use strict';

// CIRCLE TEXT BROADCAST — the pure, testable core behind the agent-chat `message_circle` tool. Main
// resolves the recipients (id + name + phone) and injects a `send` function (the real one wraps
// resolveComposeTarget + lib/messagesSend.sendMessage); this module personalizes the body per person,
// drives the sends one at a time, and tallies the outcome. No electron / osascript / DB here, so the
// personalization + skip/fail/stop logic is unit-tested without sending a single real message.
//
// Parity with the app's own "Message all" (dunbar-app/src/app/message-circle.tsx):
//   • {firstname} in the body is replaced per person (see personalize / firstNameOf below);
//   • a recipient with no phone is SKIPPED (and reported), never silently dropped;
//   • text only — email is deliberately not auto-sent (it needs the user's mail composer).
// Unlike the app loop, delivery is a TRUE background send (macOS Messages via AppleScript), so there's
// no per-person compose window — which is exactly why it's gated behind the chat's confirmation step.

const FALLBACK_FIRST_NAME = 'there';

/**
 * A person's first name for a greeting, cleaned of the noise Dunbar names can carry (a trailing
 * "@ place" location suffix, a parenthetical, a "Last, First" comma form). Mirrors the spirit of
 * dunbar-app's broadcast.firstNameOf closely enough for a {firstname} swap, and never returns '' —
 * falls back to "there" so a message never reads "Hi ,".
 */
function firstNameOf(name) {
  let n = typeof name === 'string' ? name.trim() : '';
  if (!n) return FALLBACK_FIRST_NAME;
  n = n.replace(/\s*@.*$/, ''); // drop a "Tara @ Vancouver" location suffix
  n = n.replace(/\s*\([^)]*\)\s*/g, ' ').trim(); // drop "(nickname)" parentheticals
  if (!n) return FALLBACK_FIRST_NAME;
  if (n.includes(',')) {
    // "Finnegan, Tara" is Last, First — the given name is after the comma.
    const after = n.split(',')[1];
    const token = (after || '').trim().split(/\s+/)[0];
    if (token) return token;
  }
  const first = n.split(/\s+/)[0];
  return first || FALLBACK_FIRST_NAME;
}

/**
 * Replace every `{firstname}` token (case-insensitive) in `template` with `name`'s first name. Any
 * other text is left untouched — the same dead-simple single-placeholder model the compose box uses.
 */
function personalize(template, name) {
  const t = typeof template === 'string' ? template : '';
  return t.replace(/\{firstname\}/gi, firstNameOf(name));
}

/**
 * Send `body` (personalized per person) as a text to each recipient, one at a time, via the injected
 * `send`. Never throws — returns a structured, serializable tally the agent turns into a plain-language
 * summary.
 *
 * @param {{
 *   recipients: Array<{ id:string, name?:string, phone?:string }>,
 *   body: string,
 *   send: (p:{ handle:string, body:string }) => Promise<{ ok:true, via?:string } | { ok:false, code?:string, error?:string, needsAutomationPermission?:boolean }>,
 * }} params
 * @returns {Promise<{
 *   total:number,
 *   sentIds:string[],
 *   sent:Array<{ id:string, name:string, via:string }>,
 *   skippedNoPhone:Array<{ id:string, name:string }>,
 *   failed:Array<{ id:string, name:string, error:string }>,
 *   needsAutomationPermission:boolean,
 * }>}
 */
async function runCircleBroadcast({ recipients, body, send } = {}) {
  const list = Array.isArray(recipients) ? recipients : [];
  const text = typeof body === 'string' ? body : '';
  const out = {
    total: list.length,
    sentIds: [],
    sent: [],
    skippedNoPhone: [],
    failed: [],
    needsAutomationPermission: false,
  };
  if (typeof send !== 'function' || !text.trim()) {
    // Nothing we can do — report everyone with a phone as a failure so the caller doesn't claim success.
    for (const r of list) {
      const name = (r && r.name) || '(unknown)';
      if (r && r.phone) out.failed.push({ id: r.id, name, error: 'no sender available or empty message' });
      else out.skippedNoPhone.push({ id: (r && r.id) || '', name });
    }
    return out;
  }

  for (const r of list) {
    const id = (r && r.id) || '';
    const name = (r && r.name) || '(unknown)';
    const phone = r && typeof r.phone === 'string' ? r.phone.trim() : '';
    if (!phone) {
      out.skippedNoPhone.push({ id, name });
      continue;
    }
    let res;
    try {
      res = await send({ handle: phone, body: personalize(text, name) });
    } catch (err) {
      res = { ok: false, error: err && err.message ? err.message : String(err) };
    }
    if (res && res.ok) {
      out.sent.push({ id, name, via: res.via || 'imessage' });
      out.sentIds.push(id);
      continue;
    }
    const error = (res && res.error) || 'send failed';
    out.failed.push({ id, name, error });
    // A permission denial affects EVERY send on this Mac — stop rather than firing a prompt per person.
    if (res && (res.needsAutomationPermission || res.code === 'denied')) {
      out.needsAutomationPermission = true;
      break;
    }
  }
  return out;
}

module.exports = { firstNameOf, personalize, runCircleBroadcast, FALLBACK_FIRST_NAME };
