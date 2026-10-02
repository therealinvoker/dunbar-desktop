'use strict';

// CIRCLE BROADCAST — the pure, testable core behind the agent-chat / MCP `message_circle` tool. Main
// resolves the recipients (id + name + phone + email) and injects a `sendText` and a `sendEmail`
// function (the real ones wrap lib/messagesSend.sendMessage and lib/mailSend.sendEmail); this module
// picks a channel per person, personalizes the subject + body, drives the sends one at a time, and
// tallies the outcome. No electron / osascript / DB here, so the routing + personalization +
// skip/fail/stop logic is unit-tested without sending a single real message or email.
//
// CHANNELS (the `channel` arg):
//   • 'auto' (default) — TEXT if the person has a phone, else EMAIL if they have an address;
//   • 'text'           — text only (someone with no phone is skipped, reason 'no-phone');
//   • 'email'          — email only (someone with no email is skipped, reason 'no-email').
//   In 'auto', someone with NEITHER a phone nor an email is skipped (reason 'no-contact').
//
// Parity with the app's own "Message all" (dunbar-app/src/app/message-circle.tsx): {firstname} in the
// subject + body is replaced per person. Unlike the app loop, delivery is a TRUE background send (macOS
// Messages / Mail via AppleScript) with no per-person compose window — which is exactly why it's gated
// behind the write-consent toggle (and, in chat, a confirmation step).

const FALLBACK_FIRST_NAME = 'there';

// Used when a send is routed to email and the caller supplied no subject.
const DEFAULT_EMAIL_SUBJECT = 'A quick hello';

const VALID_CHANNELS = new Set(['auto', 'text', 'email']);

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

/** Normalize a caller-supplied channel to one of 'auto' | 'text' | 'email' (default 'auto'). */
function normalizeChannel(channel) {
  const c = typeof channel === 'string' ? channel.trim().toLowerCase() : '';
  return VALID_CHANNELS.has(c) ? c : 'auto';
}

/**
 * Decide which channel to use for one recipient under `channel`, given what contact info they have.
 * Returns 'text' | 'email' | null (null = skip), plus the skip `reason` when null.
 */
function routeRecipient(channel, { phone, email }) {
  const hasPhone = Boolean(phone);
  const hasEmail = Boolean(email);
  if (channel === 'text') return hasPhone ? { channel: 'text' } : { channel: null, reason: 'no-phone' };
  if (channel === 'email') return hasEmail ? { channel: 'email' } : { channel: null, reason: 'no-email' };
  // auto: prefer text, fall back to email, else skip.
  if (hasPhone) return { channel: 'text' };
  if (hasEmail) return { channel: 'email' };
  return { channel: null, reason: 'no-contact' };
}

/**
 * Send `body` (and, for email, `subject`) — both personalized per person — to each recipient, one at a
 * time, routing each to text or email per `channel`. Never throws — returns a structured, serializable
 * tally the agent turns into a plain-language summary.
 *
 * @param {{
 *   recipients: Array<{ id:string, name?:string, phone?:string, email?:string }>,
 *   body: string,
 *   subject?: string,
 *   channel?: 'auto'|'text'|'email',
 *   sendText?: (p:{ handle:string, body:string }) => Promise<{ ok:true, via?:string } | { ok:false, code?:string, error?:string, needsAutomationPermission?:boolean }>,
 *   sendEmail?: (p:{ to:string, subject:string, body:string }) => Promise<{ ok:true, via?:string } | { ok:false, code?:string, error?:string, needsMailAutomationPermission?:boolean }>,
 * }} params
 * @returns {Promise<{
 *   total:number,
 *   channel:'auto'|'text'|'email',
 *   sentIds:string[],
 *   sent:Array<{ id:string, name:string, channel:'text'|'email', via:string }>,
 *   skipped:Array<{ id:string, name:string, reason:'no-phone'|'no-email'|'no-contact' }>,
 *   failed:Array<{ id:string, name:string, channel:'text'|'email', error:string }>,
 *   needsAutomationPermission:boolean,
 *   needsMailAutomationPermission:boolean,
 * }>}
 */
async function runCircleBroadcast({ recipients, body, subject, channel, sendText, sendEmail } = {}) {
  const list = Array.isArray(recipients) ? recipients : [];
  const text = typeof body === 'string' ? body : '';
  const subjectTemplate = typeof subject === 'string' && subject.trim() ? subject : DEFAULT_EMAIL_SUBJECT;
  const ch = normalizeChannel(channel);
  const out = {
    total: list.length,
    channel: ch,
    sentIds: [],
    sent: [],
    skipped: [],
    failed: [],
    needsAutomationPermission: false,
    needsMailAutomationPermission: false,
  };
  const bodyReady = Boolean(text.trim());

  for (const r of list) {
    const id = (r && r.id) || '';
    const name = (r && r.name) || '(unknown)';
    const phone = r && typeof r.phone === 'string' ? r.phone.trim() : '';
    const email = r && typeof r.email === 'string' ? r.email.trim() : '';
    const route = routeRecipient(ch, { phone, email });
    if (!route.channel) {
      out.skipped.push({ id, name, reason: route.reason });
      continue;
    }
    const sender = route.channel === 'email' ? sendEmail : sendText;
    // No usable sender or an empty message → a failure (they HAD contact info, so it's not a skip).
    if (typeof sender !== 'function' || !bodyReady) {
      out.failed.push({ id, name, channel: route.channel, error: 'no sender available or empty message' });
      continue;
    }

    let res;
    try {
      res = route.channel === 'email'
        ? await sendEmail({ to: email, subject: personalize(subjectTemplate, name), body: personalize(text, name) })
        : await sendText({ handle: phone, body: personalize(text, name) });
    } catch (err) {
      res = { ok: false, error: err && err.message ? err.message : String(err) };
    }
    if (res && res.ok) {
      out.sent.push({ id, name, channel: route.channel, via: res.via || (route.channel === 'email' ? 'email' : 'imessage') });
      out.sentIds.push(id);
      continue;
    }
    const error = (res && res.error) || 'send failed';
    out.failed.push({ id, name, channel: route.channel, error });
    // A permission denial affects EVERY send of that kind on this Mac — stop rather than firing a prompt
    // per person. Record the right per-channel flag so the caller tells the user which grant is missing.
    const denied = Boolean(res && (res.code === 'denied' || res.needsAutomationPermission || res.needsMailAutomationPermission));
    if (denied) {
      if (route.channel === 'email') out.needsMailAutomationPermission = true;
      else out.needsAutomationPermission = true;
      break;
    }
  }
  return out;
}

module.exports = {
  firstNameOf,
  personalize,
  normalizeChannel,
  routeRecipient,
  runCircleBroadcast,
  FALLBACK_FIRST_NAME,
  DEFAULT_EMAIL_SUBJECT,
};
