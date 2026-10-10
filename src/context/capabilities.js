'use strict';

/**
 * SLIMOUT Model Capabilities — one place that knows what a model is.
 *
 * ------------------------------------------------------------------
 * WHY THIS EXISTS
 * ------------------------------------------------------------------
 * Compression decisions are currently model-blind. A 10% reduction is
 * irrelevant on a 1M-token window and decisive on a 32k one; the same bytes
 * cost 20× more on one model than another. `src/tokens.js` has a COST_TABLE,
 * but it (a) prices with a single blended rate, which cannot answer "what did
 * THIS call cost", (b) knows nothing about context windows, and (c) mixes
 * volatile vendor pricing into the tokenizer module.
 *
 * So this module owns model facts and `tokens.js` keeps owning tokenization.
 * That separation matters because pricing changes monthly and tokenizers do
 * not: a provider update should touch exactly one file.
 *
 * ------------------------------------------------------------------
 * HONESTY RULES
 * ------------------------------------------------------------------
 * 1. Pricing here is a SNAPSHOT with a date, not a live feed. Every value is
 *    labelled with when it was recorded, and `estimateCost` reports the
 *    provenance so a stale number is visible rather than silently trusted.
 * 2. An unknown model is NOT guessed into a known one. It resolves to an
 *    explicit `unknown` capability with a null window and null price, and
 *    callers must handle that. Silently pricing an unrecognised model as
 *    `generic` is how a cost report becomes fiction.
 * 3. Numbers that are not verifiable are absent rather than approximate.
 *
 * Pure. No I/O, no network.
 */

/** When the pricing snapshot below was recorded. Reported with every estimate. */
const PRICING_SNAPSHOT = '2026-10';

/**
 * Context windows and pricing, in USD per million tokens.
 *
 * `input`/`output` are separate on purpose: a blended rate cannot answer "what
 * did this call cost", which is the only question a cost-aware compression
 * decision actually needs.
 */
const MODEL_CAPABILITIES = {
  // ── OpenAI ──
  'gpt-4o': { window: 128000, input: 2.50, output: 10.00, tokenizer: 'o200k', caching: true },
  'gpt-4o-mini': { window: 128000, input: 0.15, output: 0.60, tokenizer: 'o200k', caching: true },
  'gpt-4-turbo': { window: 128000, input: 10.00, output: 30.00, tokenizer: 'cl100k', caching: false },
  'gpt-4': { window: 8192, input: 30.00, output: 60.00, tokenizer: 'cl100k', caching: false },
  'gpt-3.5-turbo': { window: 16385, input: 0.50, output: 1.50, tokenizer: 'cl100k', caching: false },
  'o200k': { window: null, input: null, output: null, tokenizer: 'o200k', caching: true },

  // ── Anthropic ──
  'claude-3.5-sonnet': { window: 200000, input: 3.00, output: 15.00, tokenizer: 'cl100k', caching: true },
  'claude-3-opus': { window: 200000, input: 15.00, output: 75.00, tokenizer: 'cl100k', caching: true },
  'claude-3-haiku': { window: 200000, input: 0.25, output: 1.25, tokenizer: 'cl100k', caching: true },

  // ── Google ──
  'gemini-1.5-pro': { window: 1000000, input: 1.25, output: 5.00, tokenizer: 'cl100k', caching: true },
  'gemini-1.5-flash': { window: 1000000, input: 0.075, output: 0.30, tokenizer: 'cl100k', caching: true },

  // ── OpenAI legacy (kept because the cost table already referenced them) ──
  'code-davinci-002': { window: 8001, input: 0.12, output: 0.12, tokenizer: 'p50k', caching: false },
  'text-davinci-003': { window: 4097, input: 2.00, output: 2.00, tokenizer: 'r50k', caching: false },
};

/** A deliberately named fallback, so "unknown" is never confused with "cheap". */
const UNKNOWN_CAPABILITY = {
  id: 'unknown',
  window: null,
  input: null,
  output: null,
  tokenizer: null,
  caching: null,
  known: false,
};

/**
 * Resolve a model id to its capabilities.
 *
 * Matching is exact first, then longest-prefix, so `gpt-4o-2024-08-06` resolves
 * to `gpt-4o` without a table entry per snapshot. An unrecognised id returns
 * the explicit unknown record — never a guess.
 */
function capabilitiesFor(model) {
  if (typeof model !== 'string' || !model.trim()) return { ...UNKNOWN_CAPABILITY };
  const id = model.trim().toLowerCase();

  if (MODEL_CAPABILITIES[id]) {
    return { id, known: true, snapshot: PRICING_SNAPSHOT, ...MODEL_CAPABILITIES[id] };
  }

  // Longest matching prefix wins, so a more specific entry beats a general one.
  let best = null;
  for (const key of Object.keys(MODEL_CAPABILITIES)) {
    if (id.startsWith(key) && (!best || key.length > best.length)) best = key;
  }
  if (best) {
    return { id: best, requested: model, known: true, snapshot: PRICING_SNAPSHOT, ...MODEL_CAPABILITIES[best] };
  }
  return { ...UNKNOWN_CAPABILITY, requested: model };
}

/** Is this model one we can reason about? */
function isKnown(model) {
  return capabilitiesFor(model).known === true;
}

/**
 * Estimate the cost of a token count.
 *
 * @returns {{usd: number|null, estimated: boolean, known: boolean,
 *            snapshot: string|null, model: string, reason?: string}}
 *   `usd` is null when the model is unknown — callers must render that as
 *   "unknown", not as zero.
 */
function estimateCost(tokens, model, options = {}) {
  const caps = capabilitiesFor(model);
  const direction = options.direction === 'output' ? 'output' : 'input';
  if (!caps.known || caps[direction] == null) {
    return {
      usd: null,
      estimated: true,
      known: false,
      snapshot: null,
      model: caps.requested || model || null,
      reason: caps.known
        ? `no ${direction} price recorded for ${caps.id}`
        : `unknown model '${model}' — no price assumed`,
    };
  }
  const n = typeof tokens === 'number' && Number.isFinite(tokens) ? Math.max(0, tokens) : 0;
  return {
    usd: (n * caps[direction]) / 1_000_000,
    estimated: true,
    known: true,
    snapshot: PRICING_SNAPSHOT,
    model: caps.id,
    direction,
  };
}

/**
 * How much does a reduction actually matter for this model?
 *
 * This is the §9 question: a 10% cut on a 1M window is noise; the same cut on a
 * 32k window under pressure is the difference between fitting and not. Returns a
 * band plus the reason, in the same explainable style as the importance model —
 * no fabricated probabilities.
 *
 * @returns {{band, reason, fitsBefore, fitsAfter, headroomAfterPct}}
 */
function contextPressure(opts = {}) {
  const caps = capabilitiesFor(opts.model);
  const tokens = typeof opts.tokens === 'number' ? opts.tokens : null;
  const reductionPct = typeof opts.reductionPct === 'number' ? opts.reductionPct : 0;
  const budgetPct = typeof opts.budgetPct === 'number' ? opts.budgetPct : 80;

  if (!caps.known || caps.window == null || tokens == null) {
    return {
      band: 'unknown',
      reason: caps.known
        ? 'no context window recorded for this model'
        : `unknown model '${opts.model}' — cannot judge context pressure`,
      fitsBefore: null,
      fitsAfter: null,
      headroomAfterPct: null,
    };
  }

  const after = Math.round(tokens * (1 - reductionPct / 100));
  const budget = caps.window * (budgetPct / 100);
  const before = tokens / caps.window;
  const afterRatio = after / caps.window;
  const headroomAfterPct = Math.max(0, Math.round((1 - afterRatio) * 100));

  let band;
  let reason;
  if (tokens > caps.window) {
    band = 'critical';
    reason = `output (${tokens} tokens) already exceeds the ${caps.window}-token window; any reduction helps`;
  } else if (before > budgetPct / 100) {
    band = 'high';
    reason = after <= budget
      ? `reduction brings usage from ${Math.round(before * 100)}% to ${Math.round(afterRatio * 100)}% of the window, back under a ${budgetPct}% budget`
      : `usage is ${Math.round(before * 100)}% of the window and the reduction does not reach a ${budgetPct}% budget`;
  } else if (afterRatio > 0.5) {
    band = 'medium';
    reason = `usage stays at ${Math.round(afterRatio * 100)}% of the window after the reduction`;
  } else {
    band = 'low';
    reason = `usage is ${Math.round(afterRatio * 100)}% of a ${caps.window}-token window; the reduction is not context-critical`;
  }

  return { band, reason, fitsBefore: tokens <= caps.window, fitsAfter: after <= caps.window, headroomAfterPct };
}

/** Every model we can reason about, for docs and diagnostics. */
function listCapabilities() {
  return Object.entries(MODEL_CAPABILITIES).map(([id, caps]) => ({
    id,
    snapshot: PRICING_SNAPSHOT,
    ...caps,
  }));
}

module.exports = {
  PRICING_SNAPSHOT,
  MODEL_CAPABILITIES,
  UNKNOWN_CAPABILITY,
  capabilitiesFor,
  isKnown,
  estimateCost,
  contextPressure,
  listCapabilities,
};
