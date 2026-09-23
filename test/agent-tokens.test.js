'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { agentTokenReport, renderAgentTokensMd, FAIL_THRESHOLD } = require('../benchmark/agent-tokens');

function run(taskId, arm, { input, output, turns = 3, toolCalls = 4, retries = 0, success = true }) {
  return {
    taskId, arm, model: 'm', framework: 'rtk-mini',
    metrics: { inputTokens: input, outputTokens: output, turns, toolCalls, retries, success },
  };
}

describe('agentTokenReport — effective end-to-end reduction', () => {
  it('computes totals across all turns of both arms', () => {
    const runs = [
      run('t1', 'raw', { input: 8000, output: 2000 }),
      run('t1', 'rtk', { input: 2500, output: 2500 }),
    ];
    const r = agentTokenReport(runs);
    assert.equal(r.nPairs, 1);
    assert.equal(r.totals.raw, 10000);
    assert.equal(r.totals.slimout, 5000);
    assert.equal(r.totals.effectiveReductionPct, 50);
  });

  it("the user's failure case: 90% per-command saving but +5% total ⇒ not a win", () => {
    // RAW: one turn, tiny tool view. SLIMOUT: same task but compression
    // starves the agent → extra reasoning + repeated commands + more turns.
    const runs = [
      run('f1', 'raw', { input: 1000, output: 300, turns: 2 }),
      run('f1', 'rtk', { input: 400, output: 1200, turns: 6, retries: 3 }), // 90% smaller per command…
    ];
    const r = agentTokenReport(runs);
    // …but total consumption went UP (1600 → 1600+? ensure > raw)
    const rawTotal = 1300;
    const slimTotal = 1600;
    assert.ok(slimTotal > rawTotal * (1 + FAIL_THRESHOLD - 0.001));
    assert.match(r.verdict, /insufficient-pairs/); // n=1 < min pairs: reported, no verdict
    // With enough pairs of the same shape, verdict must be failed:
    const many = [];
    for (let i = 0; i < 10; i++) many.push(run(`g${i}`, 'raw', { input: 1000, output: 300 }));
    for (let i = 0; i < 10; i++) many.push(run(`g${i}`, 'rtk', { input: 400, output: 1200, retries: 3 }));
    const r10 = agentTokenReport(many);
    assert.equal(r10.verdict, 'failed');
    assert.ok(r10.totals.effectiveReductionPct < 0);
    // Behavior cost attribution:
    assert.equal(r10.behaviorCost.pairsWhereSlimoutRetriedMore, 10);
  });

  it('counts extra reasoning/turns even when every command was smaller', () => {
    const runs = [
      run('e1', 'raw', { input: 6000, output: 1500, turns: 3 }),
      run('e1', 'rtk', { input: 900, output: 2600, turns: 7, toolCalls: 9 }), // smaller views, more thinking
    ];
    const r = agentTokenReport(runs);
    assert.equal(r.pairs[0].deltaTurns, 4);
    assert.equal(r.pairs[0].deltaToolCalls, 5);
    assert.ok(r.pairs[0].effectiveReductionPct < (1 - 900 / 7500) * 100); // output bloat eats the saving
  });

  it('tokens-per-solved-task only counts solved attempts', () => {
    const runs = [
      run('s1', 'raw', { input: 5000, output: 1000, success: true }),
      run('s1', 'rtk', { input: 1200, output: 600, success: true }),
      run('s2', 'raw', { input: 99999, output: 9999, success: false }),
      run('s2', 'rtk', { input: 88888, output: 888, success: false }),
    ];
    const r = agentTokenReport(runs);
    assert.equal(r.tokensPerSolvedTask.raw, 6000); // unsolved s2 excluded
    assert.equal(r.tokensPerSolvedTask.slimout, 1800);
  });

  it('verdict requires minimum pairs; below it stays insufficient', () => {
    const runs = [];
    for (let i = 0; i < 7; i++) runs.push(run(`h${i}`, 'raw', { input: 100, output: 10 }));
    for (let i = 0; i < 7; i++) runs.push(run(`h${i}`, 'rtk', { input: 10, output: 5 }));
    assert.equal(agentTokenReport(runs).verdict, 'insufficient-pairs');
  });

  it('pairs runs recorded under the current slimout arm name AND legacy rtk', () => {
    const modern = [run('m1', 'raw', { input: 1000, output: 500 }), run('m1', 'slimout', { input: 300, output: 200 })];
    assert.equal(agentTokenReport(modern).nPairs, 1);
    const legacy = [run('l1', 'raw', { input: 1000, output: 500 }), run('l1', 'rtk', { input: 300, output: 200 })];
    const rLegacy = agentTokenReport(legacy);
    assert.equal(rLegacy.nPairs, 1);
    assert.equal(rLegacy.pairs[0].slimout.totalTokens, 500);
    // Unknown arms never silently pair.
    const mixed = [run('x1', 'raw', { input: 10, output: 5 }), run('x1', 'banana', { input: 1, output: 1 })];
    assert.equal(agentTokenReport(mixed).nPairs, 0);
  });

  it('surfaces recoveryTokens only when measured — null is not zero', () => {
    const withRecovery = [
      run('r1', 'raw', { input: 1000, output: 400 }),
      run('r1', 'slimout', { input: 600, output: 900, retries: 3 }),
    ];
    // Attach recovery on the metrics directly (mini-agent shape).
    withRecovery[1].metrics.recoveryTokens = 700;
    withRecovery[0].metrics.recoveryTokens = 100;
    const r = agentTokenReport(withRecovery);
    assert.equal(r.totals.rawRecoveryTokens, 100);
    assert.equal(r.totals.slimoutRecoveryTokens, 700);
    assert.equal(r.totals.recoveryTokensMeasuredPairs, 1);
    assert.equal(r.behaviorCost.pairsWhereSlimoutSpentMoreRecoveryTokens, 1);

    // Without recovery data nothing is claimed.
    const plain = agentTokenReport([run('p1', 'raw', { input: 10, output: 5 }), run('p1', 'rtk', { input: 4, output: 2 })]);
    assert.equal(plain.totals.rawRecoveryTokens, null);
    assert.equal(plain.totals.slimoutRecoveryTokens, null);
    assert.equal(plain.behaviorCost.pairsWhereSlimoutSpentMoreRecoveryTokens, null);
    assert.doesNotMatch(renderAgentTokensMd(plain), /Recovery tokens/, 'no recovery claims without data');
  });
});

describe('renderAgentTokensMd', () => {
  it('renders headline + honesty line', () => {
    const md = renderAgentTokensMd(agentTokenReport([run('a', 'raw', { input: 100 }), run('a', 'rtk', { input: 50 })]));
    assert.match(md, /Effective agent-token reduction \(primary metric\)/);
    assert.match(md, /supporting metric/);
  });
});
