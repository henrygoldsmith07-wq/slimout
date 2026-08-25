'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { netAgentTokenReduction, agentSavings, renderMarkdown, PRIMARY_METRIC_NAME } = require('../src/net-savings');

// --- Primary metric ----------------------------------------------------------

test('primary metric: ratio and reduction over whole-run input tokens', () => {
  const p = netAgentTokenReduction(12000, 800);
  assert.equal(p.name, PRIMARY_METRIC_NAME);
  assert.ok(Math.abs(p.ratio - 800 / 12000) < 1e-12);
  assert.ok(Math.abs(p.reductionPct - (1 - 800 / 12000)) < 1e-12);
});

test('primary metric: SLIMOUT more expensive than raw yields negative reduction', () => {
  const p = netAgentTokenReduction(1000, 14000);
  assert.ok(p.reductionPct < 0);
  assert.ok(p.ratio > 1);
});

test('primary metric: zero baseline refuses to invent a percentage', () => {
  const p = netAgentTokenReduction(0, 500);
  assert.equal(p.ratio, null);
  assert.equal(p.reductionPct, null);
});

// --- Retry adjustment --------------------------------------------------------

test('retry adjustment: extra retries charged at a full raw round trip', () => {
  const ns = agentSavings({
    raw: { inputTokens: 120000, retries: 0, attempts: 10 },
    slimout: { inputTokens: 12000, retries: 2, attempts: 10 },
  });
  // unit = 120000/10 = 12000 per retry; extraRetries=2 → cost 24000
  assert.equal(ns.retryAdjusted.available, true);
  assert.equal(ns.retryAdjusted.extraRetries, 2);
  assert.equal(ns.retryAdjusted.retryUnitCostTokens, 12000);
  assert.equal(ns.retryAdjusted.netSavedTokens, 108000 - 24000);
  assert.equal(ns.retryAdjusted.profitable, true);
});

test('retry adjustment: enough retries flip savings into a loss', () => {
  const ns = agentSavings({
    raw: { inputTokens: 120000, retries: 0, attempts: 10 },
    slimout: { inputTokens: 8000, retries: 12, attempts: 10 },
  });
  // gross saved 112000; 12 retries × 12000 = 144000 → net LOSS
  assert.equal(ns.retryAdjusted.profitable, false);
  assert.ok(ns.retryAdjusted.netSavedTokens < 0);
});

test('retry adjustment: fewer retries than raw credit the avoided round trips', () => {
  const ns = agentSavings({
    raw: { inputTokens: 100000, outputTokens: 5000, retries: 4, attempts: 10 },
    slimout: { inputTokens: 30000, outputTokens: 5000, retries: 2, attempts: 10 },
  });
  assert.equal(ns.retryAdjusted.extraRetries, -2);
  assert.ok(ns.retryAdjusted.netSavedTokens > 70000);
});

test('retry adjustment: unavailable when either arm lacks retry counts', () => {
  const ns = agentSavings({ raw: { inputTokens: 100 }, slimout: { inputTokens: 50 } });
  assert.equal(ns.retryAdjusted.available, false);
  assert.equal(ns.retryAdjusted.netSavedTokens, null);
});

// --- Cost adjustment ---------------------------------------------------------

test('cost adjustment: measured usage costs take precedence over priced', () => {
  const ns = agentSavings({
    raw: { inputTokens: 100000, outputTokens: 4000, costUsd: 0.5 },
    slimout: { inputTokens: 20000, outputTokens: 6000, costUsd: 0.2 },
  });
  assert.equal(ns.costAdjusted.source, 'measured');
  assert.ok(Math.abs(ns.costAdjusted.savedUsd - 0.3) < 1e-9);
});

test('cost adjustment: priced path bills input AND output at table rates', () => {
  const ns = agentSavings({
    raw: { inputTokens: 1000000, outputTokens: 100000 },
    slimout: { inputTokens: 200000, outputTokens: 200000 },
  });
  assert.equal(ns.costAdjusted.source, 'priced');
  // gpt-4o: in $2.50/M, out $10/M
  const rawUsd = 1_000_000 * 2.5 / 1e6 + 100_000 * 10 / 1e6;
  const slimoutUsd = 200_000 * 2.5 / 1e6 + 200_000 * 10 / 1e6;
  assert.ok(Math.abs(ns.costAdjusted.rawCostUsd - rawUsd) < 1e-9);
  assert.ok(Math.abs(ns.costAdjusted.savedUsd - (rawUsd - slimoutUsd)) < 1e-9);
});

test('cost adjustment: output growth can erode dollar savings even when inputs shrink', () => {
  const ns = agentSavings({
    raw: { inputTokens: 100000, outputTokens: 1000 },
    slimout: { inputTokens: 10000, outputTokens: 50000 },
  });
  // raw $260 vs slimout $525 at gpt-4o rates → SLIMOUT LOSES money despite 90% input cut
  assert.ok(ns.primary.reductionPct > 0.89);
  assert.ok(ns.costAdjusted.savedUsd < 0);
});

test('cost adjustment: explicit pricing honoured', () => {
  const ns = agentSavings({
    raw: { inputTokens: 1000 },
    slimout: { inputTokens: 500 },
    pricing: { inputUsdPerMTok: 1, outputUsdPerMTok: 1 },
  });
  assert.equal(ns.costAdjusted.model, 'explicit rates');
  assert.ok(Math.abs(ns.costAdjusted.savedUsd - 0.0005) < 1e-9);
});

// --- Latency adjustment ------------------------------------------------------

test('latency adjustment: slower end-to-end shrinks credited savings', () => {
  const ns = agentSavings({
    raw: { inputTokens: 100000, wallClockMs: 100000 },
    slimout: { inputTokens: 20000, wallClockMs: 200000 },
  });
  assert.equal(ns.latencyAdjusted.available, true);
  assert.equal(ns.latencyAdjusted.faster, false);
  assert.ok(Math.abs(ns.latencyAdjusted.latencyFactor - 0.5) < 1e-9);
  assert.ok(Math.abs(ns.latencyAdjusted.latencyAdjustedReductionPct - 0.8 * 0.5) < 1e-9);
});

test('latency adjustment: faster end-to-end grows credited savings', () => {
  const ns = agentSavings({
    raw: { inputTokens: 100000, wallClockMs: 200000 },
    slimout: { inputTokens: 20000, wallClockMs: 50000 },
  });
  assert.equal(ns.latencyAdjusted.faster, true);
  assert.ok(Math.abs(ns.latencyAdjusted.latencyFactor - 4) < 1e-9);
});

// --- Success adjustment ------------------------------------------------------

test('success adjustment: exact pairs count savings only where both arms solved', () => {
  const pairs = [
    { taskId: 'a', rawSuccess: true, slimoutSuccess: true, rawInputTokens: 1000, slimoutInputTokens: 100 },
    { taskId: 'b', rawSuccess: true, slimoutSuccess: true, rawInputTokens: 1000, slimoutInputTokens: 100 },
    { taskId: 'c', rawSuccess: true, slimoutSuccess: false, rawInputTokens: 1000, slimoutInputTokens: 50 },
    { taskId: 'd', rawSuccess: false, slimoutSuccess: false, rawInputTokens: 1000, slimoutInputTokens: 60 },
  ];
  const ns = agentSavings({ raw: { inputTokens: 4000 }, slimout: { inputTokens: 310 }, pairs });
  const sa = ns.successAdjusted;
  assert.equal(sa.available, true);
  assert.equal(sa.estimated, false);
  assert.equal(sa.solvedPairs, 2);
  assert.equal(sa.lostPairs, 1);
  assert.equal(sa.savingsOnSolvedPairs, 1800); // (1000-100)*2
  assert.equal(sa.grossSavingFromLostPairs, 950); // the pair SLIMOUT lost "saved" 950 on paper
  assert.equal(sa.slimoutTokensSpentOnLostPairs, 50);
});

test('success adjustment: estimated fallback when pairs lack token counts', () => {
  const pairs = [
    { taskId: 'a', rawSuccess: true, slimoutSuccess: true },
    { taskId: 'b', rawSuccess: true, slimoutSuccess: false },
  ];
  const ns = agentSavings({ raw: { inputTokens: 2000 }, slimout: { inputTokens: 200 }, pairs });
  const sa = ns.successAdjusted;
  assert.equal(sa.estimated, true);
  assert.equal(sa.solvedPairs, 1);
  assert.equal(sa.savingsOnSolvedPairs, 900); // mean saving 900 × 1 solved pair
});

// --- Rendering ---------------------------------------------------------------

test('renderMarkdown leads with the primary metric then the four gates', () => {
  const ns = agentSavings({
    raw: { inputTokens: 120000, retries: 0, wallClockMs: 10000, attempts: 10 },
    slimout: { inputTokens: 12000, retries: 0, wallClockMs: 8000, attempts: 10 },
    pairs: [{ taskId: 'a', rawSuccess: true, slimoutSuccess: true, rawInputTokens: 12000, slimoutInputTokens: 1200 }],
  });
  const md = renderMarkdown(ns).join('\n');
  assert.match(md, /Primary — Net Agent Token Reduction/);
  assert.match(md, /Retry-adjusted:/);
  assert.match(md, /Cost-adjusted:/);
  assert.match(md, /Latency-adjusted:/);
  assert.match(md, /Success-adjusted:/);
});

test('renderMarkdown tolerates an empty result', () => {
  assert.deepEqual(renderMarkdown(null), []);
});
