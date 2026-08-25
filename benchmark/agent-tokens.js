'use strict';

/**
 * Effective agent-token reduction — THE primary success metric.
 *
 * Compression % per command is a supporting stat. What matters is whether the
 * AGENT spends fewer total tokens completing a task when tool output is
 * compressed:
 *
 *   effectiveReduction = 1 − (slimoutTotalTokens / rawTotalTokens)
 *
 * where totals sum INPUT + OUTPUT tokens across every turn of the attempt —
 * capturing the costs compression can silently create: extra reasoning over
 * missing information, repeated commands, raw-output requests, extra turns.
 * A system saving 90% per command but adding 5% total consumption has failed.
 */

const FAIL_THRESHOLD = 0.05;      // slimout > raw by 5% ⇒ failed
const MIN_PAIRS_FOR_VERDICT = 8;  // below this: report, no verdict

function pairRuns(runs) {
  const pairs = new Map();
  for (const r of runs || []) {
    if (!r || !r.taskId || !r.arm) continue;
    if (r.arm !== 'raw' && r.arm !== 'rtk') continue;
    const key = `${r.taskId}|${r.model}|${r.framework}`;
    if (!pairs.has(key)) pairs.set(key, {});
    pairs.get(key)[r.arm] = r;
  }
  return [...pairs.entries()]
    .filter(([, p]) => p.raw && p.rtk)
    .map(([key, p]) => ({ key, ...p }));
}

function armTotals(run) {
  const m = run.metrics || {};
  const input = m.inputTokens ?? 0;
  const output = m.outputTokens ?? 0;
  return {
    inputTokens: input,
    outputTokens: output,
    totalTokens: input + output,
    turns: m.turns ?? null,
    toolCalls: m.toolCalls ?? 0,
    retries: m.retries ?? 0,
    success: !!m.success,
  };
}

/**
 * @param {Array} runs completed run records (both arms)
 * @param {Object} [opts] { verdict?: {correct:'correct'} map arm→verdict to weight success }
 * @returns aggregate + per-pair detail
 */
function agentTokenReport(runs, opts = {}) {
  const pairs = pairRuns(runs).map(({ key, raw, rtk }) => {
    const R = armTotals(raw);
    const S = armTotals(rtk);
    const reduction = R.totalTokens > 0 ? 1 - S.totalTokens / R.totalTokens : null;
    return {
      key,
      taskId: raw.taskId,
      model: raw.model,
      framework: raw.framework,
      raw: R,
      slimout: S,
      effectiveReductionPct: reduction == null ? null : +(reduction * 100).toFixed(1),
      deltaTurns: (S.turns ?? 0) - (R.turns ?? 0),
      deltaToolCalls: S.toolCalls - R.toolCalls,
      deltaRetries: S.retries - R.retries,
      bothSolved: R.success && S.success,
    };
  });

  const complete = pairs.filter((p) => p.effectiveReductionPct != null);
  const sum = (arr, f) => arr.reduce((s, x) => s + f(x), 0);
  const totalsRaw = sum(complete, (p) => p.raw.totalTokens);
  const totalsSlim = sum(complete, (p) => p.slimout.totalTokens);
  const solvedSlim = complete.filter((p) => p.slimout.success);
  const solvedRaw = complete.filter((p) => p.raw.success);

  const tokensPerSolved = {
    raw: solvedRaw.length ? Math.round(sum(solvedRaw, (p) => p.raw.totalTokens) / solvedRaw.length) : null,
    slimout: solvedSlim.length ? Math.round(sum(solvedSlim, (p) => p.slimout.totalTokens) / solvedSlim.length) : null,
  };

  const aggregateReduction = totalsRaw > 0 ? +((1 - totalsSlim / totalsRaw) * 100).toFixed(1) : null;

  let verdict = 'insufficient-pairs';
  if (complete.length >= MIN_PAIRS_FOR_VERDICT && totalsRaw > 0) {
    if (totalsSlim <= totalsRaw) verdict = 'win';
    else if ((totalsSlim - totalsRaw) / totalsRaw <= FAIL_THRESHOLD) verdict = 'within-fail-threshold';
    else verdict = 'failed';
  }

  return {
    metric: 'effective-agent-token-reduction',
    definition: '1 − (slimout total input+output tokens / raw total input+output tokens), all turns included',
    failRule: `slimout totals exceed raw by more than ${FAIL_THRESHOLD * 100}% ⇒ failed`,
    minPairsForVerdict: MIN_PAIRS_FOR_VERDICT,
    nPairs: complete.length,
    totals: {
      raw: totalsRaw,
      slimout: totalsSlim,
      effectiveReductionPct: aggregateReduction,
    },
    meanPerPairReductionPct: complete.length
      ? +(sum(complete, (p) => p.effectiveReductionPct) / complete.length).toFixed(1)
      : null,
    tokensPerSolvedTask: tokensPerSolved,
    behaviorCost: {
      pairsWhereSlimoutUsedMoreTurns: complete.filter((p) => p.deltaTurns > 0).length,
      pairsWhereSlimoutMadeMoreToolCalls: complete.filter((p) => p.deltaToolCalls > 0).length,
      pairsWhereSlimoutRetriedMore: complete.filter((p) => p.deltaRetries > 0).length,
    },
    solvedCounts: { raw: solvedRaw.length, slimout: solvedSlim.length },
    verdict,
    pairs,
  };
}

/** Markdown section for summary.md. */
function renderAgentTokensMd(report) {
  const t = report.totals;
  const lines = [
    '## Effective agent-token reduction (primary metric)',
    '',
    `\`${report.definition}\``,
    '',
    `- Pairs evaluated: **${report.nPairs}** (verdict needs ≥${report.minPairsForVerdict}) → verdict: **${report.verdict}**`,
    `- Total tokens — RAW: ${t.raw.toLocaleString()} · SLIMOUT: ${t.slimout.toLocaleString()} · reduction: **${t.effectiveReductionPct == null ? '—' : t.effectiveReductionPct + '%'}**`,
    `- Mean per-pair reduction: ${report.meanPerPairReductionPct == null ? '—' : report.meanPerPairReductionPct + '%'}`,
    `- Tokens per SOLVED task — raw: ${report.tokensPerSolvedTask.raw ?? '—'} · slimout: ${report.tokensPerSolvedTask.slimout ?? '—'}`,
    `- Behavior cost — more turns: ${report.behaviorCost.pairsWhereSlimoutUsedMoreTurns} · more tool calls: ${report.behaviorCost.pairsWhereSlimoutMadeMoreToolCalls} · more retries: ${report.behaviorCost.pairsWhereSlimoutRetriedMore}`,
    '',
    '_Compression % is now a supporting metric; this table decides success._',
  ];
  return lines.join('\n');
}

module.exports = { pairRuns, armTotals, agentTokenReport, renderAgentTokensMd, FAIL_THRESHOLD, MIN_PAIRS_FOR_VERDICT };
