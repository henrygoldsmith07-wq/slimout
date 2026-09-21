'use strict';

/**
 * Adversarial evaluation + measurement for classifier.dev integration.
 *
 * Measures:
 *   - token reduction (% of raw tokens saved)
 *   - critical-information recall (fraction of needles surviving)
 *   - false deletion rate (critical lines dropped despite preservation rules)
 *   - latency (ms per classification call)
 *   - passthrough rate (fraction of inputs that fell through to raw passthrough)
 *
 * Prioritises near-zero information loss over compression.
 *
 * Usage:
 *   node benchmark/measure-classifier.js [--enabled] [--endpoint=...] [--json]
 *
 * --enabled forces classifier.dev on even if not in config (useful for benchmarking
 * with a local endpoint). --json emits machine-readable results.
 */

const { FIXTURES } = require('../test/fixtures/classifier-fixtures');
const { filterAdaptive } = require('../src/adaptive');
const { PARSERS } = require('../src/parsers');
const { extractAllFields } = require('../src/fields');
const { stripAnsi, safeDecode } = require('../src/ansi');

async function countTokens(text) {
  try {
    const { countTokens } = require('../src/tokens');
    return countTokens(text);
  } catch {
    return Math.round(String(text).length / 4);
  }
}

function resolveConfig(argv) {
  const config = { classifierDev: { enabled: false } };
  const enabledFlag = argv.find((a) => a === '--enabled' || a === '--classifier-enabled');
  const endpointFlag = argv.find((a) => a.startsWith('--endpoint='));
  const jsonFlag = argv.find((a) => a === '--json');

  if (enabledFlag) {
    config.classifierDev = {
      enabled: true,
      endpoint: endpointFlag ? endpointFlag.split('=')[1] : 'http://localhost:8765/classify',
      apiKey: null,
      timeoutMs: 500,
    };
  } else {
    try {
      const { loadConfig } = require('../src/config');
      const cfg = loadConfig(process.cwd()).config;
      if (cfg.classifierDev && cfg.classifierDev.enabled) {
        config.classifierDev = cfg.classifierDev;
      }
    } catch {}
  }

  return { config, json: !!jsonFlag };
}

async function evaluateFixture(fixture, config) {
  const raw = stripAnsi(safeDecode(fixture.input || ''));
  const parser = PARSERS.generic;
  const entry = { fixture: fixture.id, category: fixture.category, description: fixture.description, enabled: config.classifierDev.enabled };

  // Skip the pathological-size fixture in the measure script — it's tested
  // directly in test/adversarial.test.js. Including a 1MB single-line input
  // here would make the benchmark itself slow without adding signal about
  // the classifier.dev behavior.
  if (raw.length > 200_000) {
    entry.skipped = true;
    entry.skipReason = 'input too large for measure harness (>200KB)';
    entry.tokenReductionPct = 0;
    entry.criticalRecall = 1;
    entry.falseDeletionRate = 0;
    entry.passthrough = false;
    entry.usedClassifier = false;
    entry.level = 'passthrough';
    entry.latencyMs = 0;
    entry.fieldRetention = 1;
    return entry;
  }

  const start = performance.now();
  const result = await filterAdaptive({
    output: raw,
    exitCode: fixture.input ? 1 : 0,
    parser,
    classifier: config.classifierDev,
    thresholds: {
      source: 'eval',
      accept: { aggressive: 0.99, balanced: 0.82, conservative: 0.55 },
      passthroughBelow: 0.13,
      riskBands: { aggressive: 0.001, balanced: 0.005, conservative: 0.02 },
    },
    riskModel: null,
  });
  entry.latencyMs = Math.round((performance.now() - start) * 1000) / 1000;

  const rawTokens = countTokens(raw);
  const emittedTokens = countTokens(result.output);
  entry.tokenReductionPct = rawTokens > 0 ? Math.round(((1 - emittedTokens / rawTokens) * 100) * 1000) / 1000 : 0;

  let needlesFound = 0;
  let needlesLost = [];
  for (const needle of fixture.needles) {
    if (result.output.includes(needle)) {
      needlesFound++;
    } else {
      needlesLost.push(needle);
    }
  }
  entry.criticalRecall = fixture.needles.length > 0
    ? Math.round((needlesFound / fixture.needles.length) * 1000) / 1000
    : 1;
  entry.falseDeletionRate = fixture.needles.length > 0
    ? Math.round((needlesLost.length / fixture.needles.length) * 1000) / 1000
    : 0;
  entry.needlesLost = needlesLost;

  entry.passthrough = result.level === 'passthrough' || result.level !== 'classifier-dev';
  entry.usedClassifier = result.level === 'classifier-dev';
  entry.level = result.level;

  const fields = extractAllFields(raw);
  let totalFields = 0;
  let retainedFields = 0;
  for (const id of ['filename', 'error_type', 'stack_frame', 'failed_test_name', 'expected_value', 'actual_value']) {
    if (Array.isArray(fields[id])) {
      totalFields += fields[id].length;
      for (const v of fields[id]) if (result.output.includes(v)) retainedFields++;
    }
  }
  entry.fieldRetention = totalFields > 0 ? Math.round((retainedFields / totalFields) * 1000) / 1000 : 1;

  if (entry.latencyMs > 300) entry.timeoutRisk = true;

  return entry;
}

async function runAll(config) {
  const results = [];
  for (const fixture of FIXTURES) {
    const entry = await evaluateFixture(fixture, config);
    results.push(entry);
  }

  const total = results.length;
  const withClassifier = results.filter((r) => r.usedClassifier).length;
  const passthroughRate = Math.round((results.filter((r) => r.passthrough).length / total) * 1000) / 1000;
  const avgTokenReduction = results.reduce((s, r) => s + r.tokenReductionPct, 0) / total;
  const avgCriticalRecall = results.reduce((s, r) => s + r.criticalRecall, 0) / total;
  const avgFalseDeletion = results.reduce((s, r) => s + r.falseDeletionRate, 0) / total;
  const avgLatency = results.reduce((s, r) => s + r.latencyMs, 0) / total;
  const avgFieldRetention = results.reduce((s, r) => s + r.fieldRetention, 0) / total;

  const needlesWithLoss = results.filter((r) => r.falseDeletionRate > 0);
  const infoLoss = needlesWithLoss.length > 0;

  const summary = {
    config: config.classifierDev.enabled
      ? { enabled: true, endpoint: config.classifierDev.endpoint, timeoutMs: config.classifierDev.timeoutMs }
      : { enabled: false },
    fixtures: results,
    aggregate: {
      totalFixtures: total,
      classifierEngaged: withClassifier,
      passthroughRate,
      avgTokenReductionPct: Math.round(avgTokenReduction * 1000) / 1000,
      avgCriticalRecall: Math.round(avgCriticalRecall * 1000) / 1000,
      avgFalseDeletionRate: Math.round(avgFalseDeletion * 1000) / 1000,
      avgFieldRetention: Math.round(avgFieldRetention * 1000) / 1000,
      avgLatencyMs: Math.round(avgLatency * 1000) / 1000,
      infoLossDetected: infoLoss,
      failures: needlesWithLoss.map((r) => ({ fixture: r.fixture, lostNeedles: r.needlesLost })),
    },
  };

  const pass = !infoLoss && avgCriticalRecall >= 0.95;
  summary.pass = pass;
  return summary;
}

if (require.main === module) {
  const argv = process.argv.slice(2);
  const { config, json } = resolveConfig(argv);

  runAll(config).then((summary) => {
    if (json) {
      console.log(JSON.stringify(summary, null, 2));
    } else {
      console.log('=== classifier.dev Adversarial Evaluation ===');
      console.log('');
      console.log('Configuration:');
      console.log(`  enabled: ${summary.config.enabled}`);
      if (summary.config.enabled) {
        console.log(`  endpoint: ${summary.config.endpoint}`);
        console.log(`  timeoutMs: ${summary.config.timeoutMs}`);
      }
      console.log('');
      console.log('Aggregate:');
      console.log(`  fixtures: ${summary.aggregate.totalFixtures}`);
      console.log(`  classifier engaged: ${summary.aggregate.classifierEngaged}`);
      console.log(`  passthrough rate: ${(summary.aggregate.passthroughRate * 100).toFixed(1)}%`);
      console.log(`  avg token reduction: ${(summary.aggregate.avgTokenReductionPct).toFixed(1)}%`);
      console.log(`  avg critical recall: ${(summary.aggregate.avgCriticalRecall * 100).toFixed(1)}%`);
      console.log(`  avg false deletion rate: ${(summary.aggregate.avgFalseDeletionRate * 100).toFixed(1)}%`);
      console.log(`  avg field retention: ${(summary.aggregate.avgFieldRetention * 100).toFixed(1)}%`);
      console.log(`  avg latency: ${summary.aggregate.avgLatencyMs}ms`);
      console.log(`  info loss detected: ${summary.aggregate.infoLossDetected ? 'YES' : 'no'}`);
      console.log('');
      if (summary.aggregate.infoLossDetected) {
        console.log('FAILURES (critical needles lost):');
        for (const f of summary.aggregate.failures) {
          console.log(`  - ${f.fixture}: ${f.lostNeedles.join(', ')}`);
        }
        console.log('');
      }
      console.log(`VERDICT: ${summary.pass ? 'PASS — near-zero information loss' : 'FAIL — information loss detected'}`);
      process.exitCode = summary.pass ? 0 : 1;
    }
  }).catch((e) => {
    console.error('Measure script error:', e.message);
    process.exit(1);
  });
}

module.exports = { evaluateFixture, runAll, resolveConfig };
