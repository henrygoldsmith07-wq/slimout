'use strict';

// Study metrics: Effective Context Reduction and the exclusion taxonomy.
//
// The accounting rules under test:
//   - effectiveTokens = initial + expanded + rerun (a rerun's full output)
//   - both arms account identically
//   - infrastructure failures are EXCLUDED with a reason, never failed
//   - a task excluded in either arm leaves the paired comparison
//   - the stats reader tolerates missing/zero fields

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const metrics = require('../benchmark/study-metrics.js');
const { tempDir: mkTemp } = require('./helpers/tempdir');

test('effectiveTokens sums initial + expanded + rerun exactly', () => {
  assert.equal(metrics.effectiveTokens({ initialTokens: 300, expandedTokens: 40, rerunTokens: 0 }), 340);
  assert.equal(metrics.effectiveTokens({ initialTokens: 300, expandedTokens: 40, rerunTokens: 2000 }), 2340);
  // Missing fields are zeros, not NaN.
  assert.equal(metrics.effectiveTokens({}), 0);
  assert.equal(metrics.effectiveTokens({ initialTokens: 10 }), 10);
  assert.equal(metrics.effectiveTokens({ initialTokens: NaN }), 0);
});

test('infra failures are classified as exclusions, real failures are not', () => {
  assert.equal(metrics.classifyInfraFailure('Error: 429 Too Many Requests').code, 'provider-rate-limit');
  assert.equal(metrics.classifyInfraFailure('rate limit exceeded for gpt-4o').code, 'provider-rate-limit');
  assert.equal(metrics.classifyInfraFailure('503 Service Unavailable').code, 'provider-outage');
  assert.equal(metrics.classifyInfraFailure('connect ECONNRESET api.openai.com').code, 'provider-outage');
  assert.equal(metrics.classifyInfraFailure('malformed provider response: missing choices').code, 'malformed-provider-response');
  assert.equal(metrics.classifyInfraFailure('SyntaxError: Unexpected end of JSON input (response)').code, 'malformed-provider-response');
  assert.equal(metrics.classifyInfraFailure('harness crash: test runner exited unexpectedly').code, 'harness-crash');
  assert.equal(metrics.classifyInfraFailure('heap out of memory').code, 'harness-crash');

  // A genuine task failure is NOT an infrastructure exclusion.
  assert.equal(metrics.classifyInfraFailure('tests still failing: expected 200 got 500'), null);
  assert.equal(metrics.classifyInfraFailure('the patch did not compile'), null);
  assert.equal(metrics.classifyInfraFailure(''), null);
  assert.equal(metrics.classifyInfraFailure(null), null);
});

test('aggregateArm separates excluded runs and never counts them as outcomes', () => {
  const runs = [
    { id: 1, success: true, initialTokens: 100, expandedTokens: 0, rerunTokens: 0, expansions: 0 },
    { id: 2, success: false, initialTokens: 100, expandedTokens: 50, rerunTokens: 500, expansions: 2, expandedChars: 200 },
    { id: 3, success: false, exclusion: { code: 'provider-rate-limit', reason: '429' } },
    { id: 4, success: true, exclusion: { code: 'harness-crash', reason: 'EPIPE' } },
  ];
  const agg = metrics.aggregateArm(runs);
  assert.equal(agg.runs, 2, 'excluded runs must not count');
  assert.equal(agg.excluded.count, 2);
  assert.equal(agg.excluded.byCode['provider-rate-limit'], 1);
  assert.equal(agg.excluded.byCode['harness-crash'], 1);
  assert.equal(agg.taskSuccesses, 1);
  assert.equal(agg.effectiveTokens, 100 + 150 + 500);
  assert.equal(agg.expansions, 2);
  assert.equal(agg.tasksRequiringExpansion, 1);
  assert.equal(agg.expandedContentChars, 200);
});

test('compareArms computes effective reduction with identical accounting', () => {
  const raw = [
    { id: 't1', success: true, initialTokens: 1000, outputTokens: 300 },
    { id: 't2', success: true, initialTokens: 2000, outputTokens: 300 },
    { id: 't3', success: false, initialTokens: 1500, exclusion: { code: 'provider-outage', reason: '502' } },
  ];
  const slim = [
    { id: 't1', success: true, initialTokens: 120, expandedTokens: 0, rerunTokens: 0, expansions: 0 },
    { id: 't2', success: true, initialTokens: 150, expandedTokens: 60, rerunTokens: 0, expansions: 1 },
    { id: 't3', success: true, initialTokens: 150, exclusion: { code: 'provider-outage', reason: '502' } },
  ];
  const cmp = metrics.compareArms({ raw, slimout: slim });

  assert.equal(cmp.paired.tasks, 2, 'the excluded pair must leave the comparison');
  assert.equal(cmp.paired.excludedFromPairs, 1);
  assert.equal(cmp.paired.bothSucceeded, 2);
  assert.equal(cmp.raw.excluded.count, 1);
  assert.equal(cmp.slimout.excluded.count, 1);

  // paired raw effective = 3000; paired slim effective = 120 + 210 = 330.
  const expected = (1 - 330 / 3000) * 100;
  assert.ok(Math.abs(cmp.effectiveReductionPct - expected) < 1e-9,
    `effectiveReductionPct ${cmp.effectiveReductionPct} != ${expected}`);
  assert.equal(cmp.accounting.formula, 'effectiveTokens = initialTokens + expandedTokens + rerunTokens');
});

test('a Slimout-attributable rerun is charged in full to the slimout arm', () => {
  const raw = [{ id: 't1', success: true, initialTokens: 1000 }];
  const slim = [{ id: 't1', success: true, initialTokens: 100, rerunTokens: 1000, reruns: 1, expandUnavailable: true }];
  const cmp = metrics.compareArms({ raw, slimout: slim });
  assert.equal(cmp.slimout.effectiveTokens, 1100, 'a rerun costs its full output');
  assert.ok(cmp.effectiveReductionPct < 0,
    'when recovery forces a rerun the effective reduction must reflect the loss');
  assert.equal(cmp.slimout.expandUnavailable, 1);
});

test('readStatsRows tolerates missing and zero fields', () => {
  const dir = mkTemp('slimout-study-metrics-');
  const file = path.join(dir, 'stats.json');
  fs.writeFileSync(file, JSON.stringify({
    commands: {
      'npm test': { invocations: 2, rawChars: 1000, emittedChars: 100, expandedChars: 20, expansionRequests: 1, reruns: 0, effectiveChars: 120 },
      'cargo build': { invocations: 1, rawChars: 500, emittedChars: 50 },
      'git diff': { invocations: 1 },
      broken: null,
    },
  }));
  const { rows, ok } = metrics.readStatsRows(file);
  assert.equal(ok, true);
  assert.equal(rows.length, 3, 'unparseable rows are skipped, not fatal');
  const npm = rows.find((r) => r.label === 'npm test');
  assert.equal(npm.expandedChars, 20);
  const cargo = rows.find((r) => r.label === 'cargo build');
  assert.equal(cargo.expandedChars, 0);
  assert.equal(cargo.effectiveChars, 50, 'effectiveChars falls back to emitted+expanded');
  const git = rows.find((r) => r.label === 'git diff');
  assert.equal(git.rawChars, 0);

  const missing = metrics.readStatsRows(path.join(dir, 'nope.json'));
  assert.equal(missing.ok, false);
  assert.deepEqual(missing.rows, []);
});

test('exclusion codes are exactly the four documented classes', () => {
  assert.deepEqual([...metrics.EXCLUSION_CODES].sort(), [
    'harness-crash', 'malformed-provider-response', 'provider-outage', 'provider-rate-limit',
  ]);
});
