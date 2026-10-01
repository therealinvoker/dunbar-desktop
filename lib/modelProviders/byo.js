'use strict';

// BRING-YOUR-OWN-LLM provider (WS-D) — talks to a LOCAL, OpenAI-compatible
// /v1/chat/completions endpoint (Ollama, LM Studio, llama.cpp server, …). It sends the same
// instruction/few-shot prompt the spike validated (run_mlx.py) asking for strict JSON, parses with a
// tolerant extractor, and emits the SAME { family[], birthdays[] } shape the guards expect.
//
// SECURITY POSTURE (plan §I / risk L5 — an arbitrary endpoint is a data-egress vector):
//   * DEFAULT-RESTRICTED to loopback / private-range hosts. Message text is NEVER sent to a
//     non-loopback host unless the caller passes `allowNonLoopback: true` (an explicit user confirm
//     surfaced in the UI as a warning). isAvailable() reports 'non-loopback-blocked' until confirmed.
//   * Only the endpoint URL + model name are persisted (in the synced `settings`), never message text.
//
// The network client (`fetchImpl`, default global fetch) is injectable so the whole flow —
// host-policy guard, request shape, JSON parsing — is unit-testable without a live server.

// The system + few-shot prompt (behaviorally identical to run_mlx.py so guard fidelity carries over).
const SYSTEM = 'You extract family information from a short chat message. Return ONLY JSON with this '
  + 'exact shape: {"family":[{"name":str,"relationship":str,"birthday":str|null}],'
  + '"birthdays":[{"person":str,"date":str}]}. relationship is like wife, husband, son, daughter, '
  + 'mom, dad, brother, sister. Copy names EXACTLY as written. Only include family members you can '
  + 'name — skip generic "mom"/"dad" with no given name. Only include a relationship when the message '
  + 'TEXT explicitly states it ("my wife Paola", "her brother Sam", "Joyce, my mom"); NEVER infer one '
  + 'from a birthday wish, an event/party mention, or the mere presence of a name ("Happy Birthday, '
  + 'James" does NOT make James a husband) — leave relationship empty if none is stated. Put a birthday in '
  + '\'birthdays\' (and on the family member if known). Use a date string like \'March 3\'. Extract '
  + 'ONLY what is stated; never invent names or dates. If nothing relevant, use empty arrays. '
  + 'No prose, no markdown, JSON only.';
const FEWSHOT_IN = "my wife Sarah's birthday is March 3rd, and our son Leo just turned 2";
const FEWSHOT_OUT = {
  family: [
    { name: 'Sarah', relationship: 'wife', birthday: 'March 3' },
    { name: 'Leo', relationship: 'son', birthday: null },
  ],
  birthdays: [{ person: 'Sarah', date: 'March 3' }],
};

const DEFAULT_TIMEOUT_MS = 60 * 1000;

/** Build the per-message user prompt (system + one few-shot example + the message). */
function buildPrompt(text) {
  return `${SYSTEM}\n\nExample message:\n${FEWSHOT_IN}\nJSON:\n${JSON.stringify(FEWSHOT_OUT)}\n\n`
    + `Message:\n${text}\nJSON:\n`;
}

/**
 * Account-owner preamble appended to the system prompt so the model knows WHO the user is and never
 * labels the owner as a contact's relative (e.g. a friend's "Happy birthday Ryan…" where Ryan is the
 * user). Empty when no owner name is known. The deterministic self-guard remains the authority.
 * @param {{displayName?:string}|null} identity
 */
function ownerPreamble(identity) {
  const name = identity && identity.displayName ? String(identity.displayName).trim() : '';
  if (!name) return '';
  return ` The account owner (the user) is "${name}". A message addressed TO ${name} (a vocative or `
    + `second-person "you") is talking to the user, not describing a relative — NEVER output a `
    + `relationship whose subject is ${name} (the user).`;
}

// ---------------------------------------------------------------- host policy (data-egress guard)
/** True for loopback hosts (localhost, 127.0.0.0/8, ::1). */
function isLoopbackHost(host) {
  if (!host) return false;
  const h = String(host).toLowerCase().replace(/^\[|\]$/g, ''); // strip IPv6 brackets
  if (h === 'localhost' || h === '::1') return true;
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h);
}

/** True for RFC1918 / link-local / unique-local ranges we treat as "on this machine's network". */
function isPrivateHost(host) {
  if (!host) return false;
  const h = String(host).toLowerCase().replace(/^\[|\]$/g, '');
  if (/^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
  if (/^192\.168\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
  if (/^172\.(1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
  if (/^169\.254\.\d{1,3}\.\d{1,3}$/.test(h)) return true; // link-local
  if (/^fe80:/.test(h)) return true; // IPv6 link-local
  if (/^f[cd][0-9a-f]{2}:/.test(h)) return true; // IPv6 unique-local fc00::/7
  return false;
}

/**
 * Classify an endpoint URL against the egress policy.
 * @param {string} endpoint
 * @param {{ allowNonLoopback?: boolean }} [o]
 * @returns {{ ok: boolean, host: string|null, loopback: boolean, private: boolean,
 *            allowed: boolean, reason: string|null }}
 */
function hostPolicy(endpoint, { allowNonLoopback = false } = {}) {
  let url;
  try {
    url = new URL(endpoint);
  } catch {
    return { ok: false, host: null, loopback: false, private: false, allowed: false, reason: 'bad-endpoint' };
  }
  const host = url.hostname;
  const loopback = isLoopbackHost(host);
  const priv = isPrivateHost(host);
  const local = loopback || priv;
  const allowed = local || allowNonLoopback === true;
  return {
    ok: true,
    host,
    loopback,
    private: priv,
    allowed,
    reason: allowed ? null : 'non-loopback-blocked',
  };
}

// ---------------------------------------------------------------- endpoint URL helpers
/** Normalize the configured endpoint into a full /chat/completions URL. */
function completionsUrl(endpoint) {
  const e = String(endpoint || '').trim();
  if (!e) return '';
  if (e.includes('/chat/completions')) return e;
  return `${e.replace(/\/+$/, '')}/chat/completions`;
}

/** Derive the sibling /models URL (used for the reachability probe) from the configured endpoint. */
function modelsUrl(endpoint) {
  const c = completionsUrl(endpoint);
  return c.replace(/\/chat\/completions$/, '/models');
}

// ---------------------------------------------------------------- error detail
/**
 * Best-effort: pull a human-readable reason out of a non-OK OpenAI-compatible response so a bare
 * `http-400` becomes actionable (e.g. `model 'llama3.2' not found`, `messages: required`). Reads the
 * body once, prefers the standard `{error:{message}}` / `{message}` envelopes, and never throws.
 * @param {Response} res
 * @returns {Promise<string>}
 */
async function readErrorDetail(res) {
  try {
    const raw = await res.text();
    if (!raw) return '';
    try {
      const j = JSON.parse(raw);
      const msg = (j && j.error && (j.error.message || j.error)) || (j && j.message) || '';
      const s = typeof msg === 'string' ? msg : JSON.stringify(msg);
      return (s || raw).slice(0, 300).trim();
    } catch {
      return raw.slice(0, 300).trim();
    }
  } catch {
    return '';
  }
}

// ---------------------------------------------------------------- tolerant JSON extraction
/**
 * Pull the first balanced JSON object out of a model's (possibly chatty / fenced) text. Mirrors
 * run_mlx.py `extract_json`: strips ``` fences, brace-matches from the first '{', and retries after
 * removing trailing commas. Returns the parsed object or null.
 */
function extractJson(text) {
  if (!text) return null;
  let t = String(text).trim();
  t = t.replace(/^```(?:json)?/i, '').replace(/```$/i, '').trim();
  const start = t.indexOf('{');
  if (start < 0) return null;
  let depth = 0;
  for (let i = start; i < t.length; i += 1) {
    if (t[i] === '{') depth += 1;
    else if (t[i] === '}') {
      depth -= 1;
      if (depth === 0) {
        const frag = t.slice(start, i + 1);
        try {
          return JSON.parse(frag);
        } catch {
          try {
            return JSON.parse(frag.replace(/,\s*([}\]])/g, '$1'));
          } catch {
            return null;
          }
        }
      }
    }
  }
  return null;
}

/** Coerce a parsed object into the guard-expected extraction shape. */
function toExtraction(parsed) {
  if (!parsed || typeof parsed !== 'object') return null;
  return {
    family: Array.isArray(parsed.family) ? parsed.family : [],
    birthdays: Array.isArray(parsed.birthdays) ? parsed.birthdays : [],
  };
}

// ---------------------------------------------------------------- provider
/**
 * Build the BYO provider instance.
 * @param {{ endpoint?: string, model?: string, allowNonLoopback?: boolean,
 *           fetchImpl?: typeof fetch, timeoutMs?: number }} [config]
 */
function createProvider(config = {}) {
  const endpoint = config.endpoint || '';
  const model = config.model || '';
  const allowNonLoopback = config.allowNonLoopback === true;
  const apiKey = config.apiKey || '';
  const doFetch = config.fetchImpl || globalThis.fetch;
  const timeoutMs = config.timeoutMs || DEFAULT_TIMEOUT_MS;

  // Bearer auth is only added when an API key is configured. Local runners (Ollama / LM Studio) need
  // none; the same code path serves a cloud OpenAI-compatible endpoint (see modelProviders/openai.js)
  // once the caller supplies a key + allowNonLoopback (cloud egress is intentional there).
  const authHeaders = () => (apiKey ? { Authorization: `Bearer ${apiKey}` } : {});

  return {
    id: 'byo',

    async isAvailable() {
      if (!endpoint) {
        return { available: false, reason: 'not-configured', detail: 'Enter a local endpoint URL (e.g. http://127.0.0.1:11434/v1).' };
      }
      const policy = hostPolicy(endpoint, { allowNonLoopback });
      if (!policy.ok) {
        return { available: false, reason: 'bad-endpoint', detail: 'That endpoint URL is not valid.' };
      }
      if (!policy.allowed) {
        return {
          available: false,
          reason: 'non-loopback-blocked',
          detail: `'${policy.host}' is not a local address. Confirm you trust it before Dunbar sends `
            + 'any message text there.',
          host: policy.host,
          requiresConfirm: true,
        };
      }
      // Reachability probe — GET /models (never carries message content). Tolerant: a failure maps to
      // 'unreachable' so the Discover gate stays closed, but never throws.
      try {
        const res = await doFetch(modelsUrl(endpoint), { method: 'GET', headers: authHeaders(), signal: AbortSignal.timeout(timeoutMs) });
        if (res && (res.ok || res.status === 200)) {
          return { available: true, reason: null, detail: `Connected to ${policy.host}.`, host: policy.host };
        }
        return { available: false, reason: 'unreachable', detail: `No local model server responded at ${policy.host}.`, host: policy.host };
      } catch (err) {
        return {
          available: false,
          reason: 'unreachable',
          detail: `Couldn't reach ${policy.host}: ${err && err.message ? err.message : String(err)}`,
          host: policy.host,
        };
      }
    },

    async extract(candidates, { onProgress, signal, pause, identity } = {}) {
      const list = Array.isArray(candidates) ? candidates : [];
      if (list.length === 0) return [];

      // Owner context is a per-RUN constant → fold it into the system message once.
      const systemContent = SYSTEM + ownerPreamble(identity);

      // HARD egress guard: never send message content unless the host policy allows it. A
      // non-loopback host must be explicitly confirmed (allowNonLoopback) first.
      const policy = hostPolicy(endpoint, { allowNonLoopback });
      if (!policy.ok) throw new Error('BYO endpoint URL is not valid.');
      if (!policy.allowed) {
        throw new Error(
          `Refusing to send message text to non-local host '${policy.host}'. Confirm the endpoint `
            + '(allowNonLoopback) before running extraction.',
        );
      }

      const url = completionsUrl(endpoint);
      const total = list.length;
      const results = [];
      let processed = 0;

      for (const cand of list) {
        if (signal && signal.aborted) break;
        // PAUSE: suspend BETWEEN requests while paused (no in-flight HTTP call is torn down); a cancel
        // releases the gate (release()) so we wake and the aborted check below breaks the loop.
        while (pause && typeof pause.isPaused === 'function' && pause.isPaused() && !(signal && signal.aborted)) {
          await pause.wait();
        }
        if (signal && signal.aborted) break;
        const t0 = Date.now();
        let result;
        try {
          const res = await doFetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...authHeaders() },
            body: JSON.stringify({
              model,
              temperature: 0,
              messages: [
                { role: 'system', content: systemContent },
                { role: 'user', content: buildPrompt(String(cand.text || '')) },
              ],
            }),
            signal,
          });
          if (!res || !res.ok) {
            result = { id: String(cand.id), ok: false, extraction: null, ms: Date.now() - t0, error: `http-${res ? res.status : 'no-response'}` };
          } else {
            const json = await res.json();
            const content = json && json.choices && json.choices[0] && json.choices[0].message
              ? json.choices[0].message.content
              : '';
            const extraction = toExtraction(extractJson(content));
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
          // ADDITIVE index/extraction (see appleFm/mlx). This loop is strictly in input order, so
          // index = processed-1 maps back to `cand` for the live teaser guard in assistantJob.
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

    /**
     * TEXT-BACK info extraction: turn ONE friend's freeform reply into a structured guess at the
     * requested `InfoField`s ({ email?, phone?, mailing_address?, birthday? }), or null when the
     * reply yields nothing / the request fails. Uses the dedicated info-response prompt (NOT the
     * Discover family/birthday prompt). The value is a GUESS only — infoAnswerExtract re-validates
     * every field before it can become a proposal, and the user Accepts per field.
     * @param {string} text  the friend's reply
     * @param {string[]} [requestedFields]  restrict extraction to these fields
     * @param {{ signal?: AbortSignal }} [opts]
     */
    async extractInfoAnswer(text, requestedFields, { signal } = {}) {
      const reply = String(text || '').trim();
      if (!reply) return null;
      // Lazily required to avoid a static require cycle (infoExtractPrompt uses byo.extractJson).
      const { INFO_SYSTEM, buildInfoPrompt, parseInfoExtraction } = require('./infoExtractPrompt');

      // HARD egress guard (same posture as extract): never send reply text to a non-local host
      // unless it was explicitly confirmed.
      const policy = hostPolicy(endpoint, { allowNonLoopback });
      if (!policy.ok) throw new Error('BYO endpoint URL is not valid.');
      if (!policy.allowed) {
        throw new Error(
          `Refusing to send message text to non-local host '${policy.host}'. Confirm the endpoint `
            + '(allowNonLoopback) before running extraction.',
        );
      }

      const res = await doFetch(completionsUrl(endpoint), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders() },
        body: JSON.stringify({
          model,
          temperature: 0,
          messages: [
            { role: 'system', content: INFO_SYSTEM },
            { role: 'user', content: buildInfoPrompt(reply, requestedFields) },
          ],
        }),
        signal: signal || AbortSignal.timeout(timeoutMs),
      });
      if (!res || !res.ok) {
        const detail = res ? await readErrorDetail(res) : '';
        throw new Error(detail ? `http-${res.status}: ${detail}` : `http-${res ? res.status : 'no-response'}`);
      }
      const json = await res.json();
      const content = json && json.choices && json.choices[0] && json.choices[0].message
        ? json.choices[0].message.content
        : '';
      return parseInfoExtraction(content);
    },

    /**
     * FINAL CONFIRMATION (text-back): a second, independent yes/no pass that gates the AUTOMATIC
     * thank-you. Given the friend's reply, the requested `field`, and the candidate `value` we're
     * about to write, ask the model whether the value is genuinely that field, deliberately shared in
     * this reply. Returns `true` only on an explicit `confirmed: true`; ANY failure (bad response,
     * network error) returns `false` so a thank-you is never sent on an unconfirmed guess.
     * @param {string} text  the friend's reply
     * @param {string} field  one of INFO_FIELDS
     * @param {unknown} value  the candidate value about to be applied
     * @param {{ signal?: AbortSignal }} [opts]
     * @returns {Promise<boolean>}
     */
    async confirmInfoAnswer(text, field, value, { signal } = {}) {
      const reply = String(text || '').trim();
      if (!reply) return false;
      // Lazily required to avoid a static require cycle (infoExtractPrompt uses byo.extractJson).
      const { buildConfirmPrompt, parseConfirm, CONFIRM_SYSTEM } = require('./infoExtractPrompt');

      // HARD egress guard (same posture as extract/extractInfoAnswer): never send reply text to a
      // non-local host unless it was explicitly confirmed.
      const policy = hostPolicy(endpoint, { allowNonLoopback });
      if (!policy.ok || !policy.allowed) return false;

      try {
        const res = await doFetch(completionsUrl(endpoint), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...authHeaders() },
          body: JSON.stringify({
            model,
            temperature: 0,
            messages: [
              { role: 'system', content: CONFIRM_SYSTEM },
              { role: 'user', content: buildConfirmPrompt(reply, field, value) },
            ],
          }),
          signal: signal || AbortSignal.timeout(timeoutMs),
        });
        if (!res || !res.ok) return false;
        const json = await res.json();
        const content = json && json.choices && json.choices[0] && json.choices[0].message
          ? json.choices[0].message.content
          : '';
        return parseConfirm(content);
      } catch {
        return false; // fail safe: an unconfirmable value is never auto-thanked
      }
    },

    /**
     * GENERAL CHAT completion — powers the in-app agent chat (lib/agentChat). Sends a system message
     * plus the running conversation to /chat/completions and returns the assistant text. Same HARD
     * egress guard as extract: message content never leaves for a non-local host unless the endpoint
     * was explicitly confirmed (allowNonLoopback).
     * @param {{ system?:string, messages?:{role:string,content:string}[], signal?:AbortSignal,
     *          temperature?:number, maxTokens?:number }} opts
     * @returns {Promise<{ text:string }>}
     */
    async chat({ system, messages, signal, temperature = 0.2, maxTokens } = {}) {
      const policy = hostPolicy(endpoint, { allowNonLoopback });
      if (!policy.ok) throw new Error('BYO endpoint URL is not valid.');
      if (!policy.allowed) {
        throw new Error(
          `Refusing to send chat text to non-local host '${policy.host}'. Confirm the endpoint `
            + '(allowNonLoopback) before chatting.',
        );
      }
      // An empty model name is the most common cause of a first-turn http-400 from local servers
      // (Ollama / LM Studio reject a request with no `model`), so fail with a clear, fixable message.
      if (!model) {
        throw new Error('No model name is set for your local server. Add one in Assistant settings (e.g. "llama3.2").');
      }
      const chatMessages = [];
      if (system) chatMessages.push({ role: 'system', content: String(system) });
      for (const m of Array.isArray(messages) ? messages : []) {
        if (m && (m.role === 'user' || m.role === 'assistant' || m.role === 'system')) {
          chatMessages.push({ role: m.role, content: String(m.content == null ? '' : m.content) });
        }
      }
      const body = { model, temperature, messages: chatMessages };
      if (Number.isFinite(maxTokens)) body.max_tokens = maxTokens;
      const res = await doFetch(completionsUrl(endpoint), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders() },
        body: JSON.stringify(body),
        signal: signal || AbortSignal.timeout(timeoutMs),
      });
      if (!res || !res.ok) {
        const detail = res ? await readErrorDetail(res) : '';
        throw new Error(detail ? `http-${res.status}: ${detail}` : `http-${res ? res.status : 'no-response'}`);
      }
      const json = await res.json();
      const text = json && json.choices && json.choices[0] && json.choices[0].message
        ? json.choices[0].message.content
        : '';
      return { text: typeof text === 'string' ? text : '' };
    },
  };
}

module.exports = {
  SYSTEM,
  buildPrompt,
  ownerPreamble,
  isLoopbackHost,
  isPrivateHost,
  hostPolicy,
  completionsUrl,
  modelsUrl,
  readErrorDetail,
  extractJson,
  toExtraction,
  createProvider,
};
