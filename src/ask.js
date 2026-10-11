'use strict';

/**
 * Safe, opt-in access to a live model for the slimout product.
 *
 * Why a separate module (not a call to providers.js straight from the CLI):
 * the product's hot path (compressing tool output) must NEVER depend on a
 * network model call. `slimout ai` is an explicit, user-opted-in capability
 * that lives behind this boundary. It is wired into the CLI, API and MCP
 * surfaces, each of which treats absence of credentials as a clean, non-fatal
 * "skipped" result rather than a crash.
 *
 * Invariants enforced here:
 *  - Never throws to the caller on missing credentials/network failure. A live
 *    model call that cannot proceed resolves to `{ skipped: true, reason }`.
 *  - Degrades to no keys configured -> skipped with a human message that also
 *    tells the user exactly which env var to set.
 *  - Tier selection default is `small` (cheapest). Pay-per-use is on the user.
 *  - Model selection: explicit --model > SLIMOUT_AI_MODEL > tier (small) > mock.
 *
 * The underlying provider SDK/HTTP layer lives in ./providers.js. This module
 * only translates options to model ids and normalises the result shape so every
 * entry point speaks one contract.
 */

const {
  MODEL_REGISTRY,
  listModels,
  getModel,
  providersAvailable,
  callModel,
  TIER_ORDER,
} = require('./providers');

// Default tier for `slimout ai` when the caller did not ask for a tier. "small"
// keeps the pay-per-use surface cheap by default — the user opted in, not us.
const DEFAULT_TIER = 'small';
// Provider env var each lane actually consults (kept in sync with providers.js).
// Used only to build a precise "set this" hint in the no-keys message.
const PROVIDER_ENV_HINT = {
  nvidia: 'NVAPI_API_KEY or NVIDIA_API_KEY',
  openrouter: 'OPENROUTER_API_KEY',
  openai: 'OPENAI_API_KEY',
  anthropic: 'ANTHROPIC_API_KEY',
  gemini: 'GEMINI_API_KEY, GOOGLE_API_KEY or GOOGLE_GENERATIVE_AI_API_KEY',
};

function resolveTier(opt) {
  const t = (typeof opt === 'string' && opt) || DEFAULT_TIER;
  if (t === 'small' || t === 'medium' || t === 'frontier') return t;
  if (t === 'safe') return 'small';        // level alias -> cheap tier
  if (t === 'maximum') return 'medium';
  if (t === 'aggressive') return 'medium';
  if (t === 'balanced') return 'small';
  return DEFAULT_TIER;
}

/** Pick the model id for a call given explicit overrides. */
function pickModel(opts = {}) {
  const explicit = opts.model || process.env.SLIMOUT_AI_MODEL;
  if (explicit) return getModel(explicit) || { id: explicit, provider: 'mock', tier: resolveTier(opts.tier), label: explicit, contextWindow: 8192 };

  const tier = resolveTier(opts.tier || process.env.SLIMOUT_AI_TIER);
  const avail = providersAvailable();
  // Prefer a provider the environment actually has keys for; fall back to the
  // tier list (which includes the mock model) so the boundary is always
  // exercisable offline.
  const byTier = listModels({ tier });
  for (const p of avail) {
    const m = byTier.find((x) => x.provider === p);
    if (m) return m;
  }
  const m = byTier.find((x) => x.provider === 'mock') || byTier[0];
  return m || { id: 'mock', provider: 'mock', tier, label: 'mock', contextWindow: 8192 };
}

/** Read-only, offline-safe surface: what is configured right now. */
function inspect() {
  const providers = providersAvailable();
  const anyKeys = providers.length > 0 && providers[0] !== 'mock';
  const defaultModel = pickModel({});
  return {
    providers,
    anyConfigured: anyKeys,
    defaultTier: DEFAULT_TIER,
    defaultModel: {
      id: defaultModel.id,
      provider: defaultModel.provider,
      tier: defaultModel.tier,
      label: defaultModel.label,
      contextWindow: defaultModel.contextWindow,
    },
    // Env vars a user should set to enable each live provider. Cheap, honest
    // hint rather than a discovered secret.
    envHints: PROVIDER_ENV_HINT,
  };
}

/**
 * Ask a model a single-turn prompt. Always resolves; never rejects for missing
 * credentials or network failure — those surface as `{ skipped: true }`.
 *
 * @param {string} prompt
 * @param {object} [opts] { model?, tier?, maxTokens?, temperature?, nvidiaThinking? }
 * @returns {Promise<{text?,provider,model,skipped:boolean,reason?,latencyMs?,usage?}>}
 */
async function ask(prompt, opts = {}) {
  if (typeof prompt !== 'string' || prompt.length === 0) {
    return { skipped: true, reason: 'empty prompt', provider: 'mock', model: 'mock', skippedReason: 'empty_prompt' };
  }

  const model = pickModel(opts);

  // No live provider configured: degrade cleanly with a message that tells the
  // user how to enable one. This is the safe boundary the product requires.
  if (model.provider === 'mock') {
    const hint = PROVIDER_ENV_HINT[Object.keys(PROVIDER_ENV_HINT)[0]] || 'a model provider env var';
    const availableProviders = providersAvailable();
    const configured = availableProviders.filter((p) => p !== 'mock');
    const reason = configured.length === 0
      ? `No model provider credentials configured. Set ${hint} (or SLIMOUT_AI_MODEL) to enable slimout ai.`
      : `No provider with credentials matched the requested tier/model.`;
    return {
      skipped: true,
      reason,
      provider: 'mock',
      model: model.id,
      skippedReason: configured.length === 0 ? 'no_credentials' : 'no_matching_provider',
      text: reason,
    };
  }

  try {
    return await callModel(model.id, prompt, {
      maxTokens: opts.maxTokens,
      temperature: opts.temperature,
      nvidiaThinking: opts.nvidiaThinking,
    });
  } catch (e) {
    // Defensive: providers.js already catches network errors internally and
    // returns skipped:true, but if a future SDK throws synchronously we still
    // must never surface an unhandled rejection to the agent loop.
    return {
      skipped: true,
      reason: `model call failed: ${String((e && e.message) || e)}`,
      provider: model.provider,
      model: model.id,
      skippedReason: 'call_error',
      text: `slimout ai could not contact the model: ${String((e && e.message) || e)}`,
    };
  }
}

module.exports = {
  ask,
  inspect,
  pickModel,
  resolveTier,
  DEFAULT_TIER,
  TIER_ORDER,
  MODEL_REGISTRY,
};
