'use strict';

// ANTHROPIC (CLAUDE) CLOUD provider — Anthropic's Messages API is NOT OpenAI-compatible (different
// URL, `x-api-key` auth, `anthropic-version` header, `system` param, and a content-block response),
// so it gets its own transport rather than riding on BYO. It reuses BYO's prompt + tolerant JSON
// extraction so the guard-shaped { family[], birthdays[] } output is byte-for-byte the same.
//
// Like the OpenAI provider this is a DELIBERATE cloud egress path: only surfaced when a key is found
// on this Mac (aiKeyScan), gated behind the UI's data-leaves-your-Mac warning, key injected by
// main.js from the scan (never from the renderer / synced settings).

const byo = require('./byo');

const ANTHROPIC_ENDPOINT = 'https://api.anthropic.com/v1';
const ANTHROPIC_VERSION = '2023-06-01';
const DEFAULT_MODEL = 'claude-3-5-haiku-latest';
const DEFAULT_TIMEOUT_MS = 60 * 1000;
const MAX_TOKENS = 512;

// One-shot few-shot example (mirrors byo's, but supplied as the USER turn since Anthropic takes the
// instruction via the top-level `system` param).
const FEWSHOT_IN = "my wife Sarah's birthday is March 3rd, and our son Leo just turned 2";
const FEWSHOT_OUT = {
  family: [
    { name: 'Sarah', relationship: 'wife', birthday: 'March 3' },
    { name: 'Leo', relationship: 'son', birthday: null },
  ],
  birthdays: [{ person: 'Sarah', date: 'March 3' }],
};

/** Build the per-message user turn (example + the message), instruction lives in `system`. */
function buildUser(text) {
  return `Example message:\n${FEWSHOT_IN}\nJSON:\n${JSON.stringify(FEWSHOT_OUT)}\n\n`
    + `Message:\n${text}\nJSON:\n`;
}

/** Concatenate the text blocks of an Anthropic Messages response into a single string. */
function textFromContent(json) {
  const blocks = json && Array.isArray(json.content) ? json.content : [];
  return blocks
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('');
}

/**
 * @param {{ apiKey?: string, model?: string, fetchImpl?: typeof fetch, timeoutMs?: number }} [config]
 */
function createProvider(config = {}) {
  const apiKey = config.apiKey || '';
  const model = config.model || DEFAULT_MODEL;
  const doFetch = config.fetchImpl || globalThis.fetch;
  const timeoutMs = config.timeoutMs || DEFAULT_TIMEOUT_MS;

  const headers = () => ({
    'content-type': 'application/json',
    'x-api-key': apiKey,
    'anthropic-version': ANTHROPIC_VERSION,
  });

  /**
   * POST to /messages with a graceful `temperature` fallback. Newer Claude models (e.g. Claude Opus
   * 4.8) 400 with "temperature is deprecated for this model." — so when a 400 blames `temperature`,
   * retry ONCE with the param stripped rather than failing the whole request. Any OTHER 400 is rewrapped
   * (its already-read body preserved) so the caller's readErrorDetail still surfaces the real reason.
   * @param {object} body  the Messages request body (may include `temperature`)
   * @param {AbortSignal} [signal]
   */
  const sendMessages = async (body, signal) => {
    const post = (b) => doFetch(`${ANTHROPIC_ENDPOINT}/messages`, {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify(b),
      signal: signal || AbortSignal.timeout(timeoutMs),
    });
    let res = await post(body);
    if (res && !res.ok && res.status === 400 && Object.prototype.hasOwnProperty.call(body, 'temperature')) {
      let detail = '';
      try { detail = await byo.readErrorDetail(res); } catch { /* body unreadable → treat as no detail */ }
      if (/temperature/i.test(detail)) {
        const retry = { ...body };
        delete retry.temperature;
        res = await post(retry);
      } else {
        // Not a temperature problem: we've consumed the body, so rewrap the detail for the caller.
        res = { ok: false, status: res.status, text: async () => detail, json: async () => ({}) };
      }
    }
    return res;
  };

  return {
    id: 'anthropic',

    async isAvailable() {
      if (!apiKey) {
        return {
          available: false,
          reason: 'no-key',
          detail: 'No Claude (Anthropic) API key found on this Mac. Set ANTHROPIC_API_KEY (or add it to your shell profile), then rescan.',
          cloud: true,
        };
      }
      // Cheap, content-free probe: GET /models with the key. Confirms the key without sending any
      // message text.
      try {
        const res = await doFetch(`${ANTHROPIC_ENDPOINT}/models`, {
          method: 'GET',
          headers: headers(),
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (res && (res.ok || res.status === 200)) {
          return { available: true, reason: null, detail: 'Connected to Anthropic with your API key.', cloud: true };
        }
        const badKey = res && (res.status === 401 || res.status === 403);
        return {
          available: false,
          reason: badKey ? 'bad-key' : 'unreachable',
          detail: badKey ? 'Anthropic rejected that API key.' : `Anthropic returned ${res ? res.status : 'no response'}.`,
          cloud: true,
        };
      } catch (err) {
        return {
          available: false,
          reason: 'unreachable',
          detail: `Couldn't reach Anthropic: ${err && err.message ? err.message : String(err)}`,
          cloud: true,
        };
      }
    },

    async extract(candidates, { onProgress, signal, pause, identity } = {}) {
      const list = Array.isArray(candidates) ? candidates : [];
      if (list.length === 0) return [];
      if (!apiKey) throw new Error('No Anthropic API key configured.');

      const system = byo.SYSTEM + byo.ownerPreamble(identity);
      const total = list.length;
      const results = [];
      let processed = 0;

      for (const cand of list) {
        if (signal && signal.aborted) break;
        while (pause && typeof pause.isPaused === 'function' && pause.isPaused() && !(signal && signal.aborted)) {
          await pause.wait();
        }
        if (signal && signal.aborted) break;
        const t0 = Date.now();
        let result;
        try {
          const res = await sendMessages({
            model,
            max_tokens: MAX_TOKENS,
            temperature: 0,
            system,
            messages: [{ role: 'user', content: buildUser(String(cand.text || '')) }],
          }, signal);
          if (!res || !res.ok) {
            result = { id: String(cand.id), ok: false, extraction: null, ms: Date.now() - t0, error: `http-${res ? res.status : 'no-response'}` };
          } else {
            const json = await res.json();
            const extraction = byo.toExtraction(byo.extractJson(textFromContent(json)));
            result = extraction
              ? { id: String(cand.id), ok: true, extraction, ms: Date.now() - t0, error: null }
              : { id: String(cand.id), ok: false, extraction: null, ms: Date.now() - t0, error: 'unparseable' };
          }
        } catch (err) {
          result = { id: String(cand.id), ok: false, extraction: null, ms: Date.now() - t0, error: err && err.message ? err.message : String(err) };
        }
        results.push(result);
        processed += 1;
        if (typeof onProgress === 'function') {
          onProgress({
            processed,
            total,
            index: processed - 1,
            id: result.id,
            extraction: result && result.ok ? result.extraction : null,
            result,
          });
        }
      }
      return results;
    },

    async extractInfoAnswer(text, requestedFields, { signal } = {}) {
      const reply = String(text || '').trim();
      if (!reply) return null;
      if (!apiKey) throw new Error('No Anthropic API key configured.');
      const { INFO_SYSTEM, buildInfoPrompt, parseInfoExtraction } = require('./infoExtractPrompt');

      const res = await sendMessages({
        model,
        max_tokens: MAX_TOKENS,
        temperature: 0,
        system: INFO_SYSTEM,
        messages: [{ role: 'user', content: buildInfoPrompt(reply, requestedFields) }],
      }, signal);
      if (!res || !res.ok) {
        const detail = res ? await byo.readErrorDetail(res) : '';
        throw new Error(detail ? `http-${res.status}: ${detail}` : `http-${res ? res.status : 'no-response'}`);
      }
      const json = await res.json();
      return parseInfoExtraction(textFromContent(json));
    },

    /**
     * FINAL CONFIRMATION (text-back): the yes/no pass that gates the AUTOMATIC thank-you, mirroring
     * BYO's `confirmInfoAnswer` on Anthropic's transport (the instruction rides the top-level
     * `system` param). Returns `true` only on an explicit `confirmed: true`; ANY failure returns
     * `false`, so Dunbar never texts a thank-you for an unconfirmed value.
     */
    async confirmInfoAnswer(text, field, value, { signal } = {}) {
      const reply = String(text || '').trim();
      if (!reply || !apiKey) return false;
      const { buildConfirmPrompt, parseConfirm, CONFIRM_SYSTEM } = require('./infoExtractPrompt');
      try {
        const res = await sendMessages({
          model,
          max_tokens: MAX_TOKENS,
          temperature: 0,
          system: CONFIRM_SYSTEM,
          messages: [{ role: 'user', content: buildConfirmPrompt(reply, field, value) }],
        }, signal);
        if (!res || !res.ok) return false;
        const json = await res.json();
        return parseConfirm(textFromContent(json));
      } catch {
        return false; // fail safe: an unconfirmable value is never auto-thanked
      }
    },

    /**
     * GENERAL CHAT completion for the in-app agent chat (lib/agentChat), on Anthropic's Messages API:
     * the instruction rides the top-level `system` param and the running conversation is passed as
     * user/assistant turns. Returns the concatenated text blocks. This is a deliberate cloud-egress
     * path (surfaced only behind the UI's warning, key from the on-Mac scan).
     * @param {{ system?:string, messages?:{role:string,content:string}[], signal?:AbortSignal,
     *          temperature?:number, maxTokens?:number }} opts
     * @returns {Promise<{ text:string }>}
     */
    async chat({ system, messages, signal, temperature = 0.2, maxTokens = 1024 } = {}) {
      if (!apiKey) throw new Error('No Anthropic API key configured.');
      // Anthropic requires alternating user/assistant turns beginning with user; a leading system-role
      // turn isn't allowed, so we drop any (the instruction lives in `system`) and coerce roles.
      const turns = (Array.isArray(messages) ? messages : [])
        .filter((m) => m && (m.role === 'user' || m.role === 'assistant'))
        .map((m) => ({ role: m.role, content: String(m.content == null ? '' : m.content) }));
      const res = await sendMessages({
        model,
        max_tokens: Number.isFinite(maxTokens) ? maxTokens : 1024,
        temperature,
        ...(system ? { system: String(system) } : {}),
        messages: turns.length ? turns : [{ role: 'user', content: '' }],
      }, signal);
      if (!res || !res.ok) {
        const detail = res ? await byo.readErrorDetail(res) : '';
        throw new Error(detail ? `http-${res.status}: ${detail}` : `http-${res ? res.status : 'no-response'}`);
      }
      const json = await res.json();
      return { text: textFromContent(json) };
    },
  };
}

module.exports = {
  createProvider,
  textFromContent,
  buildUser,
  ANTHROPIC_ENDPOINT,
  ANTHROPIC_VERSION,
  DEFAULT_MODEL,
};
