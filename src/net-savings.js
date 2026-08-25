'use strict';

// ---------------------------------------------------------------------------
// Net agent savings — the primary metric and its four adjustments.
//
// A compression percentage is not the thing an agent operator buys. "95.51%
// smaller tool output" is a property of a string; what the buyer pays for is
// the whole agent run. Those are different quantities, and they can move in
// opposite directions: a filter that deletes the line the model needed makes
// the *output* tiny while making the *run* more expensive — the agent re-runs
// the command, asks for the raw log, or burns a reasoning turn recovering.
// A benchmark that measures only the filtered string cannot see any of that,
// which is how a tool reports record compression alongside a net loss.
//
// So the primary metric here is measured over entire agent runs, both arms,
// identical tasks/model/prompt/environment:
//
//   Net Agent Token Reduction = 1 − (Σ agent INPUT tokens with SLIMOUT)
//                                   / (Σ agent INPUT tokens without SLIMOUT)
//
// Every token entering the model context counts — system prompt, history,
// every tool result across every turn — because that is the quantity billed
// by the API. Compression % is kept as a diagnostic, never as the headline.
//
// The primary ratio is then stress-tested along four independent dimensions.
// Each adjustment answers one question: do the savings survive X?
//
//   retry-adjusted   do they survive the extra round trips SLIMOUT causes?
//   cost-adjusted    do they survive dollar pricing (output tokens included)?
//   latency-adjusted do they survive end-to-end wall-clock effects?
//   success-adjusted do they survive task-success differences?
//
// A tool can look good on the primary metric and bad on an adjustment; that
// is the point of reporting all five. Pure. No I/O.
// ---------------------------------------------------------------------------

const { COST_TABLE } = require('./tokens');

const PRIMARY_METRIC_NAME = 'Net Agent Token Reduction';

/**
 * The primary metric.
 *
 * `ratio` below 1 means the SLIMOUT run was cheaper; `reductionPct` is the same
 * thing expressed the way reduction is usually quoted. Returns `ratio: null`
 * when the baseline is zero — there is no honest percentage without a
 * denominator, and inventing one is how compression tools flatter themselves.
 */
function netAgentTokenReduction(rawInputTokens, slimoutInputTokens) {
  const raw = Number(rawInputTokens) || 0;
  const slimout = Number(slimoutInputTokens) || 0;
  if (raw <= 0) {
    return {
      name: PRIMARY_METRIC_NAME,
      rawInputTokens: raw,
      slimoutInputTokens: slimout,
      ratio: null,
      reductionPct: null,
      savedTokens: raw - slimout,
      note: 'No baseline input tokens measured — reduction undefined.',
    };
  }
  const ratio = slimout / raw;
  return {
    name: PRIMARY_METRIC_NAME,
    rawInputTokens: raw,
    slimoutInputTokens: slimout,
    ratio,
    reductionPct: 1 - ratio,
    savedTokens: raw - slimout,
    note: `SLIMOUT runs used ${(ratio * 100).toFixed(1)}% of the input tokens raw runs used (${(ratio).toFixed(3)}×).`,
  };
}

function round(n) {
  return Math.round(n * 1000) / 1000;
}

/** Dollars for one arm given measured usage, else priced from tokens. */
function armCostUsd(arm, pricing) {
  if (typeof arm.costUsd === 'number' && Number.isFinite(arm.costUsd)) {
    return { usd: arm.costUsd, source: 'measured' };
  }
  const rates = resolvePricing(pricing);
  if (!rates) {
    return { usd: null, source: 'unavailable' };
  }
  const input = (Number(arm.inputTokens) || 0) * rates.input / 1_000_000;
  const output = (Number(arm.outputTokens) || 0) * rates.output / 1_000_000;
  return { usd: input + output, source: 'priced' };
}

function resolvePricing(pricing) {
  if (pricing && typeof pricing.model === 'string' && COST_TABLE[pricing.model]) {
    const row = COST_TABLE[pricing.model];
    return { input: row.input, output: row.output, model: pricing.model };
  }
  if (pricing && typeof pricing.inputUsdPerMTok === 'number' && typeof pricing.outputUsdPerMTok === 'number') {
    return { input: pricing.inputUsdPerMTok, output: pricing.outputUsdPerMTok, model: 'explicit rates' };
  }
  // Default headline model so $ figures always exist; labelled in the note,
  // never presented as measured spend.
  const row = COST_TABLE['gpt-4o'];
  return { input: row.input, output: row.output, model: 'gpt-4o (default)' };
}

/**
 * All five metrics for a paired run.
 *
 * `raw` / `slimout` are arm-level aggregates over whole agent runs:
 *   { inputTokens, outputTokens?, retries?, costUsd?, wallClockMs?, attempts? }
 * `pairs` optionally carries per-task outcomes for the exact form of the
 * success adjustment: [{ taskId, rawSuccess, slimoutSuccess, rawInputTokens?,
 * slimoutInputTokens? }]. When per-pair token counts are missing, arm totals are
 * spread evenly and the result is flagged `estimated`.
 */
function agentSavings(input = {}) {
  const raw = normalizeArm(input.raw);
  const slimout = normalizeArm(input.slimout);
  const pairs = Array.isArray(input.pairs) ? input.pairs : null;
  const attempts = Math.max(1, pairs ? pairs.length : raw.attempts || slimout.attempts || 1);

  const primary = netAgentTokenReduction(raw.inputTokens, slimout.inputTokens);

  return {
    primary,
    retryAdjusted: retryAdjusted(primary, raw, slimout, attempts),
    costAdjusted: costAdjusted(primary, raw, slimout, input.pricing),
    latencyAdjusted: latencyAdjusted(primary, raw, slimout, attempts),
    successAdjusted: successAdjusted(primary, raw, slimout, pairs, attempts),
  };
}

function normalizeArm(a = {}) {
  return {
    inputTokens: Number(a.inputTokens) || 0,
    outputTokens: Number(a.outputTokens) || 0,
    retries: typeof a.retries === 'number' && Number.isFinite(a.retries) ? a.retries : null,
    costUsd: typeof a.costUsd === 'number' && Number.isFinite(a.costUsd) ? a.costUsd : null,
    wallClockMs: typeof a.wallClockMs === 'number' && Number.isFinite(a.wallClockMs) ? a.wallClockMs : null,
    attempts: typeof a.attempts === 'number' && a.attempts > 0 ? a.attempts : null,
    latencyScope: typeof a.latencyScope === 'string' ? a.latencyScope : null,
  };
}

// ---------------------------------------------------------------------------
// Adjustment 1: retries
// ---------------------------------------------------------------------------

/**
 * Do the savings survive the round trips SLIMOUT causes?
 *
 * A retry is charged a full raw round trip — the mean raw-arm input per task
 * (the agent re-reads everything) plus its completion. Charging less would be
 * assuming the filter is innocent; charging more would be punishing it twice.
 * Negative extraRetries (SLIMOUT needed fewer recoveries than raw) credit the
 * saved round trips rather than silently flooring them away.
 */
function retryAdjusted(primary, raw, slimout, attempts) {
  const grossSaved = primary.savedTokens;
  if (raw.retries === null || slimout.retries === null) {
    return {
      available: false,
      grossSavedTokens: grossSaved,
      netSavedTokens: null,
      savingsPct: null,
      extraRetries: null,
      note: 'Retry counts not recorded for both arms — retry adjustment unavailable.',
    };
  }
  const unit =
    raw.inputTokens / attempts +
    raw.outputTokens / attempts;
  const extraRetries = slimout.retries - raw.retries;
  const retryCost = extraRetries * unit;
  const netSaved = grossSaved - retryCost;
  const pct = raw.inputTokens > 0 ? netSaved / raw.inputTokens : null;
  return {
    available: true,
    extraRetries,
    retryUnitCostTokens: Math.round(unit),
    retryCostTokens: Math.round(retryCost),
    grossSavedTokens: grossSaved,
    netSavedTokens: Math.round(netSaved),
    savingsPct: pct,
    profitable: netSaved > 0,
    note:
      extraRetries > 0
        ? `${fmt(grossSaved)} tokens saved gross; ${extraRetries} extra round trip${extraRetries === 1 ? '' : 's'} cost ${fmt(Math.round(retryCost))} — net ${netSaved > 0 ? fmt(Math.round(netSaved)) + ' saved' : 'LOSS of ' + fmt(Math.abs(Math.round(netSaved)))}.`
        : extraRetries < 0
          ? `${fmt(grossSaved)} tokens saved gross, plus ${-extraRetries} round trip${-extraRetries === 1 ? '' : 's'} avoided vs raw — net ${fmt(Math.round(netSaved))} saved.`
          : `${fmt(grossSaved)} tokens saved gross with no additional round trips.`,
  };
}

// ---------------------------------------------------------------------------
// Adjustment 2: dollars
// ---------------------------------------------------------------------------

/**
 * Do the savings survive pricing?
 *
 * Input compression does not shrink output tokens, and a confused agent can
 * emit more of them. Measured usage costs are used whenever the harness
 * recorded them; otherwise both arms are priced from the same rate table and
 * the result is flagged `priced`.
 */
function costAdjusted(primary, raw, slimout, pricing) {
  const rawCost = armCostUsd(raw, pricing);
  const slimoutCost = armCostUsd(slimout, pricing);
  const source = rawCost.source === 'measured' && slimoutCost.source === 'measured'
    ? 'measured'
    : rawCost.usd !== null && slimoutCost.usd !== null ? 'priced' : 'unavailable';
  if (source === 'unavailable') {
    return {
      available: false,
      source,
      rawCostUsd: null,
      slimoutCostUsd: null,
      savedUsd: null,
      savingsPct: null,
      note: 'No usage costs and no rate table entry — dollar adjustment unavailable.',
    };
  }
  const saved = rawCost.usd - slimoutCost.usd;
  const pct = rawCost.usd > 0 ? saved / rawCost.usd : null;
  const rates = resolvePricing(pricing);
  return {
    available: true,
    source,
    model: rates.model,
    rawCostUsd: rawCost.usd,
    slimoutCostUsd: slimoutCost.usd,
    savedUsd: saved,
    savingsPct: pct,
    note: `${source === 'measured' ? 'Measured provider costs' : `Priced at ${rates.model} rates`}: raw $${rawCost.usd.toFixed(4)} vs SLIMOUT $${slimoutCost.usd.toFixed(4)} — ${saved >= 0 ? 'saved' : 'LOST'} $${Math.abs(saved).toFixed(4)} per matched run set.`,
  };
}

// ---------------------------------------------------------------------------
// Adjustment 3: latency
// ---------------------------------------------------------------------------

/**
 * Do the savings survive end-to-end time?
 *
 * Fewer tokens should mean faster turns; a heavier filter pipeline can give
 * some of that back. The adjustment scales the token reduction by the ratio
 * of mean wall-clock times: a run that is slower end-to-end shrinks the
 * credited savings proportionally, a faster one grows them. Wall-clock here
 * is the whole agent run, including filtering — measuring filter time alone
 * would hide exactly the overhead this adjustment exists to expose.
 */
function latencyAdjusted(primary, raw, slimout, attempts) {
  if (raw.wallClockMs === null || slimout.wallClockMs === null || raw.wallClockMs <= 0) {
    return {
      available: false,
      note: 'Wall-clock time not recorded for both arms — latency adjustment unavailable.',
    };
  }
  const rawMs = raw.wallClockMs / attempts;
  const slimoutMs = slimout.wallClockMs / attempts;
  const factor = rawMs / slimoutMs;
  const scope = raw.latencyScope && slimout.latencyScope
    ? ` Timers measure ${raw.latencyScope}, not whole-agent wall clock.`
    : '';
  const ms = (x) => (x >= 10 ? x.toFixed(0) : x.toFixed(2));
  return {
    available: true,
    rawMsPerTask: round(rawMs),
    slimoutMsPerTask: round(slimoutMs),
    deltaMsPerTask: round(rawMs - slimoutMs),
    latencyFactor: round(factor),
    faster: slimoutMs < rawMs,
    latencyAdjustedReductionPct: primary.reductionPct === null ? null : primary.reductionPct * factor,
    note: `SLIMOUT averaged ${ms(slimoutMs)}ms vs raw ${ms(rawMs)}ms (${factor.toFixed(2)}×); reduction adjusted to ${primary.reductionPct === null ? 'n/a' : ((primary.reductionPct * factor) * 100).toFixed(1)}%.${scope}`,
  };
}

// ---------------------------------------------------------------------------
// Adjustment 4: task success
// ---------------------------------------------------------------------------

/**
 * Do the savings survive task success?
 *
 * Tokens saved on a task SLIMOUT failed are not savings — the run produced
 * nothing. With paired outcomes the adjustment counts savings only where BOTH
 * arms solved the task, and reports separately how much of the gross figure
 * came from pairs SLIMOUT lost (savings that a success-blind benchmark books
 * anyway). Without pairs, savings are scaled by the success-rate ratio and
 * flagged estimated.
 */
function successAdjusted(primary, raw, slimout, pairs, attempts) {
  if (!pairs || pairs.length === 0) {
    return {
      available: false,
      note: 'No paired outcomes provided — success adjustment unavailable.',
    };
  }
  const solved = [];
  const lostBySlimout = [];
  let havePairTokens = true;
  for (const p of pairs) {
    const rs = !!p.rawSuccess;
    const ks = !!p.slimoutSuccess;
    if (p.rawInputTokens == null || p.slimoutInputTokens == null) havePairTokens = false;
    if (rs && ks) solved.push(p);
    else if (rs && !ks) lostBySlimout.push(p);
  }
  const rawSuccessRate = pairs.filter((p) => !!p.rawSuccess).length / pairs.length;
  const slimoutSuccessRate = pairs.filter((p) => !!p.slimoutSuccess).length / pairs.length;

  if (!havePairTokens) {
    // Evenly spread arm totals across pairs; flag clearly.
    const meanSaving = (primary.savedTokens || 0) / pairs.length;
    const estimatedSavings = meanSaving * solved.length;
    return {
      available: true,
      estimated: true,
      rawSuccessRate,
      slimoutSuccessRate,
      solvedPairs: solved.length,
      lostPairs: lostBySlimout.length,
      savingsOnSolvedPairs: Math.round(estimatedSavings),
      grossSavingFromLostPairs: null,
      savingsPct: raw.inputTokens > 0 ? estimatedSavings / raw.inputTokens : null,
      note: `Estimated (per-pair token counts absent): savings counted on ${solved.length}/${pairs.length} pairs both arms solved; ${lostBySlimout.length} pair${lostBySlimout.length === 1 ? '' : 's'} lost by SLIMOUT excluded.`,
    };
  }
  const sum = (arr, k) => arr.reduce((s, p) => s + (Number(p[k]) || 0), 0);
  const solvedRaw = sum(solved, 'rawInputTokens');
  const solvedSlimout = sum(solved, 'slimoutInputTokens');
  const lostSlimoutTokens = sum(lostBySlimout, 'slimoutInputTokens');
  const savingsOnSolved = solvedRaw - solvedSlimout;
  const grossFromLost = sum(lostBySlimout, 'rawInputTokens') - lostSlimoutTokens;
  const total = savingsOnSolved;
  return {
    available: true,
    estimated: false,
    rawSuccessRate,
    slimoutSuccessRate,
    solvedPairs: solved.length,
    lostPairs: lostBySlimout.length,
    savingsOnSolvedPairs: total,
    grossSavingFromLostPairs: grossFromLost,
    slimoutTokensSpentOnLostPairs: lostSlimoutTokens,
    savingsPct: raw.inputTokens > 0 ? total / raw.inputTokens : null,
    note: `Savings counted only where both arms solved the task: ${fmt(total)} of ${fmt(primary.savedTokens)} gross survives (${solved.length}/${pairs.length} pairs); SLIMOUT spent ${fmt(lostSlimoutTokens)} input tokens on ${lostBySlimout.length} pair${lostBySlimout.length === 1 ? '' : 's'} it failed.`,
  };
}

function fmt(n) {
  const v = Math.round(n);
  if (Math.abs(v) >= 1000) return `${(v / 1000).toFixed(1)}k`;
  return String(v);
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

/** Markdown lines for benchmark reports; primary first, then the four gates. */
function renderMarkdown(ns) {
  if (!ns || !ns.primary) return [];
  const lines = [];
  const p = ns.primary;
  lines.push(`- **Primary — ${p.name}: ${p.ratio == null ? 'undefined' : `${(p.reductionPct * 100).toFixed(1)}%`}** (SLIMOUT ${p.slimoutInputTokens.toLocaleString()} input tokens vs raw ${p.rawInputTokens.toLocaleString()}; ratio ${p.ratio == null ? 'n/a' : p.ratio.toFixed(3)}).`);
  lines.push(`  Compression is reported separately as a diagnostic, never as the headline.`);
  for (const [label, adj] of [['Retry-adjusted', ns.retryAdjusted], ['Cost-adjusted', ns.costAdjusted], ['Latency-adjusted', ns.latencyAdjusted], ['Success-adjusted', ns.successAdjusted]]) {
    lines.push(`- ${label}: ${adj.note}`);
  }
  return lines;
}

module.exports = {
  PRIMARY_METRIC_NAME,
  netAgentTokenReduction,
  agentSavings,
  renderMarkdown,
};
