'use strict';

// MODEL-PROVIDER ABSTRACTION (WS-D) — a thin, main-process interface that makes the Assistant's
// extraction step provider-agnostic. Three providers implement the SAME contract:
//
//   * 'apple-fm' — Apple's on-device FoundationModels via the bundled `fm-extractor` Swift helper
//                  (default; no download). See ./appleFm.js.
//   * 'mlx'      — a one-click-downloadable MLX 3B model (Llama-3.2-3B-Instruct-4bit) run through a
//                  bundled native mlx-swift runner. Weights download on demand. See ./mlx.js.
//   * 'byo'      — bring-your-own: a LOCAL, OpenAI-compatible /v1/chat/completions endpoint
//                  (Ollama / LM Studio). Default-restricted to loopback/private hosts. See ./byo.js.
//
// THE CONTRACT (every provider returns an object shaped exactly like this):
//
//   {
//     id: 'apple-fm' | 'mlx' | 'byo',
//
//     // Can this provider run right now? Never throws — every failure maps to a distinct
//     // available:false `reason` the UI can act on. `detail` is user-facing prose.
//     isAvailable(): Promise<{ available: boolean, reason: string|null, detail: string|null, ...extra }>,
//
//     // Extract family/birthday facts from candidates. `candidates` are the source-agnostic
//     // rows the producers emit: [{ id, text, source?, handle?, date?, is_from_me? }].
//     // `onProgress({ processed, total, id, result })` fires once per finished candidate.
//     // Resolves an array of per-candidate results in INPUT ORDER:
//     //   { id, ok, extraction: { family: [...], birthdays: [...] } | null, ms?, error? }
//     // where `extraction` is EXACTLY the shape lib/assistantGuards.js expects (per-candidate
//     // family: [{name, relationship, birthday?}], birthdays: [{person, date}]). Guards run
//     // downstream (WS-B) identically regardless of which provider produced the extraction.
//     extract(candidates, { onProgress, signal }): Promise<results[]>
//   }
//
// WS-E consumes this: pick a provider with getProvider(id, config), call extract(...), then feed
// each { candidate, model: id, ok, extraction } record to assistantGuards.aggregate(...).

const appleFm = require('./appleFm');
const mlx = require('./mlx');
const byo = require('./byo');
const openai = require('./openai');
const anthropic = require('./anthropic');

// The 'openai' / 'anthropic' providers are CLOUD (data-egress) paths, only surfaced by the Assistant
// when aiKeyScan finds a key on this Mac and the UI has shown the egress warning. See ./openai.js and
// ./anthropic.js. Their key is injected by main.js from the scan (never the renderer / synced settings).
/** The stable provider ids, in display/priority order. Matches the settings-select option values. */
const PROVIDER_IDS = ['apple-fm', 'mlx', 'byo', 'openai', 'anthropic'];

/** The default provider when none is chosen (Apple FM is bundled + needs no download). */
const DEFAULT_PROVIDER_ID = 'apple-fm';

// id → factory. Each factory takes a per-provider `config` (see the individual modules) and returns
// a provider instance conforming to the contract above.
const FACTORIES = {
  'apple-fm': appleFm.createProvider,
  mlx: mlx.createProvider,
  byo: byo.createProvider,
  openai: openai.createProvider,
  anthropic: anthropic.createProvider,
};

/** True when `id` is a known provider id. */
function isProviderId(id) {
  return typeof id === 'string' && Object.prototype.hasOwnProperty.call(FACTORIES, id);
}

/**
 * Build a provider instance for `id`. `config` is forwarded to the provider factory:
 *   * apple-fm: { binaryPath?, spawnImpl?, checkAvailability? }  (test seams)
 *   * mlx:      { modelDir?, runnerPath?, spawnImpl? }
 *   * byo:      { endpoint?, model?, allowNonLoopback?, fetchImpl? }
 * Throws on an unknown id so a typo fails loudly rather than silently no-op'ing.
 * @param {string} id
 * @param {object} [config]
 */
function getProvider(id, config = {}) {
  if (!isProviderId(id)) {
    throw new Error(`Unknown model provider '${id}'. Known: ${PROVIDER_IDS.join(', ')}.`);
  }
  return FACTORIES[id](config);
}

module.exports = {
  PROVIDER_IDS,
  DEFAULT_PROVIDER_ID,
  isProviderId,
  getProvider,
};
