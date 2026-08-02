'use strict';

// TEXT-BACK MODEL EXTRACTOR SEAM — builds the async `extractModel(text, fields)` that
// `infoReplySweep.buildInfoAnswerProposals` calls on each matched reply, backed by the SAME model
// provider layer Discover uses (lib/modelProviders). It mirrors how assistantJob obtains + calls a
// provider (getProvider(id, config) → provider.<method>), but calls the dedicated per-reply
// `extractInfoAnswer(text, fields)` (the info-response prompt/schema) rather than the Discover
// `extract()` batch. The provider's structured guess is returned verbatim; every value is
// re-validated downstream by lib/infoAnswerExtract before it can become a proposal.
//
// Injectable (getProvider defaults to the WS-D registry) so unit tests can supply a fake provider.

const modelProviders = require('./modelProviders');

/**
 * Build the reply extractor for the selected provider, or `null` when the provider can't do
 * per-reply info extraction (an unknown id, or a provider without `extractInfoAnswer`). Returning
 * `null` propagates cleanly: buildInfoAnswerProposals treats "no extractor" as "no review".
 *
 * @param {object} o
 * @param {string} o.providerId  the selected provider id ('apple-fm' | 'mlx' | 'byo')
 * @param {object} [o.config]    the provider config (from buildProviderConfig)
 * @param {(id:string,config:object)=>object} [o.getProvider]  provider factory (default WS-D registry)
 * @param {AbortSignal} [o.signal]  optional cancel signal threaded to the provider
 * @returns {((text:string, fields:string[])=>Promise<object|null>)|null}
 */
function createInfoExtractor({ providerId, config = {}, getProvider = modelProviders.getProvider, signal } = {}) {
  let provider;
  try {
    provider = getProvider(providerId, config);
  } catch {
    return null; // unknown/misconfigured provider → no extractor → no review
  }
  if (!provider || typeof provider.extractInfoAnswer !== 'function') return null;

  return async (text, fields) => {
    try {
      return await provider.extractInfoAnswer(text, fields, { signal });
    } catch {
      // A per-reply extraction failure yields no guess for THIS reply (the deterministic
      // re-validation then simply finds nothing) — never throws out of the sweep.
      return null;
    }
  };
}

module.exports = { createInfoExtractor };
