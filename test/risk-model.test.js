'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  extractionFeatures,
  toVector,
  FEATURE_ORDER,
  TOOL_FAMILIES,
  toolFamily,
} = require('../src/features');
const {
  trainLogistic,
  predictRisk,
  chooseBands,
  riskBand,
  serializeModel,
  loadModel,
  sigmoid,
  lcg,
  auc,
  RISK_BAND_TARGETS,
} = require('../src/risk-model');
const { PARSERS } = require('../src/parsers');
const { filterAdaptive } = require('../src/adaptive');

// --- Feature extraction -------------------------------------------------------

test('stackDepth counts "at " lines, errorCount counts error/fail words', () => {
  const text = [
    'Error: boom',
    '    at foo (/x/y.ts:1:2)',
    '    at bar (/x/z.ts:3:4)',
    'at topless',
    'random text line',
  ].join('\n');
  const f = extractionFeatures(text, { parserName: 'vitest' });
  assert.equal(f.stackDepth, 3);
  assert.equal(f.errorCount, 1);
});

test('unknownLinePct is the fraction of non-empty lines no parser rule matches', () => {
  // vitest rules recognize FAIL headers, assertion/error lines, stacks, summaries.
  const recognized = ['FAIL src/a.test.ts > x', 'AssertionError: expected 1 to equal 2'].join('\n');
  const fKnown = extractionFeatures(recognized, { parserName: 'vitest' });
  assert.equal(fKnown.unknownLinePct, 0);
  const garbage = ['alpha beta gamma', 'delta epsilon zeta', 'omega'].join('\n');
  const fGarbage = extractionFeatures(garbage, { parserName: 'vitest' });
  assert.equal(fGarbage.unknownLinePct, 1);
  const mixed = [...recognized.split('\n'), ...garbage.split('\n')].join('\n');
  const fMixed = extractionFeatures(mixed, { parserName: 'vitest' });
  assert.ok(Math.abs(fMixed.unknownLinePct - 3 / 5) < 1e-12);
});

test('toolFamily groups parsers; unknown names land on generic', () => {
  assert.equal(toolFamily('vitest'), 'js-test');
  assert.equal(toolFamily('jest'), 'js-test');
  assert.equal(toolFamily('tsc'), 'tsc');
  assert.equal(toolFamily('eslint'), 'linter');
  assert.equal(toolFamily('ruff'), 'linter');
  assert.equal(toolFamily('mypy'), 'linter');
  assert.equal(toolFamily('npm-install'), 'pkg-mgr');
  assert.equal(toolFamily('pm'), 'pkg-mgr');
  for (const p of ['cargo', 'gotest', 'maven', 'gradle', 'dotnet', 'javac']) {
    assert.equal(toolFamily(p), 'compiler-test', p);
  }
  for (const p of ['docker', 'k8s', 'terraform', 'gha']) {
    assert.equal(toolFamily(p), 'infra', p);
  }
  assert.equal(toolFamily('git'), 'git');
  assert.equal(toolFamily('generic'), 'generic');
  assert.equal(toolFamily('some-plugin-nobody-knows'), 'generic');
});

test('feature object carries documented scalar fields and a deterministic vector', () => {
  const text = 'FAIL src/a.test.ts\nwarning: deprecated\nwarning: slow\n at x (/y.ts:1:2)';
  const f = extractionFeatures(text, { parserName: 'vitest', exitCode: 1 });
  assert.equal(f.warningDensity, 2 / 4);
  assert.equal(f.exitCodeBucket, 'one');
  assert.equal(f.structuralType, 'none');
  assert.ok(f.sizeLog10 > 0);
  assert.ok(f.lineCountLog10 === Math.log10(4));
  assert.ok(Number.isFinite(f.criticalFieldCount) && f.criticalFieldCount >= 0);
  assert.equal(extractionFeatures('', { exitCode: 0 }).exitCodeBucket, 'zero');
  assert.equal(extractionFilesOtherBucket(), 'other');
  function extractionFilesOtherBucket() {
    return extractionFeatures('x', { exitCode: 127 }).exitCodeBucket;
  }

  const v1 = toVector(f);
  const v2 = toVector(extractionFeatures(text, { parserName: 'vitest', exitCode: 1 }));
  assert.deepEqual(v1, v2);
  assert.equal(v1.length, FEATURE_ORDER.length);
  assert.ok(v1.every((x) => Number.isFinite(x)));
});

test('FEATURE_ORDER one-hot columns are consistent with the categorical fields', () => {
  const f = extractionFeatures('FAIL a\n b', { parserName: 'cargo', exitCode: 2, structuralType: 'json' });
  const v = toVector(f);
  const col = (name) => v[FEATURE_ORDER.indexOf(name)];
  assert.equal(col('fam_compiler_test'), 1);
  for (const fam of TOOL_FAMILIES.filter((x) => x !== 'compiler-test')) {
    assert.equal(col(`fam_${fam.replace(/[^a-z]+/gi, '_')}`), 0);
  }
  assert.equal(col('exit_other'), 1);
  assert.equal(col('struct_json'), 1);
  assert.equal(col('struct_none'), 0);
});

// --- Logistic regression ------------------------------------------------------

/** Deterministic linearly-separable synthetic set in 2D. */
function separableSet() {
  const X = [];
  const y = [];
  const rng = lcg(7);
  for (let i = 0; i < 120; i++) {
    const cls = i % 2;
    X.push([
      cls === 1 ? 2 + rng() * 2 : -2 - rng() * 2,
      cls === 1 ? 1.5 + rng() * 2 : -1.5 - rng() * 2,
    ]);
    y.push(cls);
  }
  return { X, y };
}

test('trainLogistic separates a linearly-separable set (AUC > 0.95)', () => {
  const { X, y } = separableSet();
  const model = trainLogistic(X, y, { iters: 600, lr: 0.5, l2: 1e-4, seed: 42 });
  assert.ok(Number.isFinite(model.holdoutAUC), 'holdout AUC must be finite');
  assert.ok(model.holdoutAUC > 0.95, `expected AUC>0.95, got ${model.holdoutAUC}`);
  assert.ok(model.trainLogLoss < 0.5, `expected low training loss, got ${model.trainLogLoss}`);
  // Determinism: same seed → identical weights.
  const again = trainLogistic(X, y, { iters: 600, lr: 0.5, l2: 1e-4, seed: 42 });
  assert.deepEqual(model.weights, again.weights);
  assert.equal(model.intercept, again.intercept);
});

test('predictRisk stays in [0,1] and is monotone in a positive weight', () => {
  const model = { featureOrder: ['a'], means: [0], stds: [1], intercept: 0, weights: [1.5], bands: {} };
  for (const v of [-50, -10, 0, 10, 50]) {
    const p = predictRisk(model, [v]);
    assert.ok(p >= 0 && p <= 1, `p=${p} out of bounds at x=${v}`);
  }
  assert.ok(predictRisk(model, [-10]) < predictRisk(model, [0]));
  assert.ok(predictRisk(model, [0]) < predictRisk(model, [10]));
  assert.ok(Math.abs(predictRisk(model, [0]) - 0.5) < 1e-9);
});

test('predictRisk honors stored standardization parameters', () => {
  // Same geometry as the previous test, shifted/scaled: x=5 with mean=5,std=2
  // must predict identically to x=0 with mean=0,std=1.
  const a = { means: [0], stds: [1], intercept: 0, weights: [1.5] };
  const b = { means: [5], stds: [2], intercept: 0, weights: [1.5] };
  assert.ok(Math.abs(predictRisk(a, [0]) - predictRisk(b, [5])) < 1e-12);
});

// --- Band selection -----------------------------------------------------------

test('chooseBands respects ceilings on synthetic rows', () => {
  // 1300 held-out rows sorted by risk; positives sparse at first (dilutable
  // into balanced), denser in the tail (only conservative can absorb them).
  const positives = new Set([350, 750, 900, 1000, 1100, 1200]);
  const N = 1300;
  const rows = [];
  for (let i = 0; i < N; i++) {
    rows.push({ risk: (i + 1) / N, loss: positives.has(i) ? 1 : 0 });
  }
  const { bands, targets } = chooseBands(rows);
  assert.equal(targets.aggressive, 0.001);
  let previousCut = -1;
  for (const level of ['aggressive', 'balanced', 'conservative']) {
    assert.equal(bands[level].approx, false, `${level} should hit its ceiling on this data`);
    assert.ok(
      bands[level].realizedLossRate <= targets[level] + 1e-12,
      `${level} realized ${bands[level].realizedLossRate} exceeds ceiling`,
    );
    assert.ok(bands[level].cut >= previousCut, 'cuts must be non-decreasing');
    previousCut = bands[level].cut;
  }
  assert.equal(bands.aggressive.positives, 0, 'aggressive band must be provably clean here');
  assert.ok(bands.aggressive.n >= 350, 'aggressive takes the clean prefix');
  assert.ok(bands.balanced.n >= 400 && bands.balanced.positives > 0);
  assert.ok(bands.conservative.n >= 50 && bands.conservative.positives > 0);
});

test('chooseBands marks approx when a ceiling is impossible', () => {
  const rows = [
    { risk: 0.1, loss: 1 },
    { risk: 0.2, loss: 1 },
    { risk: 0.3, loss: 1 },
    { risk: 0.4, loss: 1 },
  ];
  const { bands } = chooseBands(rows, RISK_BAND_TARGETS);
  for (const level of ['aggressive', 'balanced', 'conservative']) {
    assert.equal(bands[level].approx, true, `${level} must be flagged approx`);
    assert.equal(bands[level].realizedLossRate, 1);
  }
});

test('riskBand labels follow the user-facing band table', () => {
  assert.equal(riskBand(0.0005), 'aggressive');
  assert.equal(riskBand(0.003), 'balanced');
  assert.equal(riskBand(0.01), 'conservative');
  assert.equal(riskBand(0.05), 'minimal');
});

// --- Serialization round-trip ---------------------------------------------------

test('serialize/load round-trip yields identical predictions', () => {
  const { X, y } = separableSet();
  const trained = trainLogistic(X, y, { iters: 600, lr: 0.5, l2: 1e-4, seed: 42 });
  const artifact = serializeModel(trained, {
    featureOrder: ['a', 'b'],
    bands: { aggressive: { cut: 0.001, approx: false } },
    trainedAt: '2026-08-25T00:00:00.000Z',
  });
  assert.equal(artifact.source, 'corpus+swe-failures');
  const loaded = loadModel(JSON.parse(JSON.stringify(artifact)));
  assert.ok(loaded, 'round-trip artifact must validate');
  for (const row of X) {
    const a = predictRisk({ ...trained, intercept: trained.intercept }, row);
    const b = predictRisk(loaded, row);
    assert.ok(Math.abs(a - b) <= 1e-6, `prediction drift ${Math.abs(a - b)}`);
  }
  assert.deepEqual(loaded.bands.aggressive, { cut: 0.001, approx: false });
  assert.equal(loaded.meta.trainedAt, '2026-08-25T00:00:00.000Z');
});

test('loadModel rejects malformed artifacts instead of trusting them', () => {
  assert.equal(loadModel(null), null);
  assert.equal(loadModel({}), null);
  assert.equal(loadModel({ featureOrder: ['a'], means: [], stds: [], weights: [], intercept: 0 }), null);
  assert.equal(
    loadModel({ featureOrder: ['a'], means: [0], stds: [0], weights: [1], intercept: 0 }),
    null,
    'zero std would divide by zero',
  );
});

test('auc ranks perfectly separated scores at 1 and coin-flips near 0.5', () => {
  assert.equal(auc([1, 2, 3, 4], [0, 0, 1, 1]), 1);
  assert.equal(auc([4, 3, 2, 1], [0, 0, 1, 1]), 0);
  const tied = auc([1, 1, 1, 1], [0, 0, 1, 1]);
  assert.ok(Math.abs(tied - 0.5) < 1e-12);
});

// --- Integration smoke (injected model fixture — offline) ----------------------

/**
 * Train a tiny model that separates vitest-shaped logs from unrecognizable
 * noise using ONLY real extracted features. Injected into filterAdaptive so
 * the smoke tests never depend on the committed artifact or network.
 */
function smokeModel() {
  const riskyTexts = [];
  for (let i = 0; i < 40; i++) {
    riskyTexts.push(`alpha beta gamma ${i}\ndelta epsilon zeta\nomicron kappa lambda mu`);
  }
  const cleanTexts = [];
  for (let i = 0; i < 40; i++) {
    cleanTexts.push([
      `FAIL src/lib/billing${i}.test.ts > case ${i}`,
      'AssertionError: expected 9000 to equal 8000',
      'Expected: 8000',
      'Received: 9000',
      ` ❯ src/lib/billing${i}.ts:142:19`,
      ' Test Files  1 failed | 9 passed (10)',
    ].join('\n'));
  }
  const X = [];
  const y = [];
  for (const t of riskyTexts) {
    X.push(toVector(extractionFeatures(t, { parserName: 'generic', exitCode: 1 })));
    y.push(1); // information loss expected on unrecognized text
  }
  for (const t of cleanTexts) {
    X.push(toVector(extractionFeatures(t, { parserName: 'vitest', exitCode: 1 })));
    y.push(0);
  }
  const trained = trainLogistic(X, y, { iters: 600, lr: 0.5, l2: 1e-4, seed: 42 });
  assert.ok(trained.holdoutAUC > 0.95, 'smoke fixture must separate cleanly');
  return trained;
}

test('integration: garbage input → high risk → minimal/passthrough', () => {
  const model = smokeModel();
  const garbage = 'lorem ipsum dolor sit amet\nconsectetur adipiscing elit sed do eiusmod';
  const r = filterAdaptive({
    output: garbage,
    exitCode: 1,
    parser: PARSERS.generic,
    riskModel: model,
  });
  assert.ok(r.risk, 'risk payload attached');
  assert.equal(r.risk.band, 'minimal');
  assert.ok(['passthrough', 'minimal'].includes(r.level));
  assert.match(r.reason || '', /unrecognized|loss history|risk|ceiling/i);
});

test('integration: clean vitest failure fixture → low risk → aggressive', () => {
  const model = smokeModel();
  const lines = [];
  for (let i = 0; i < 60; i++) lines.push(` ✓ src/lib/foo${i}.test.ts > suite > case ${i} (2ms)`);
  lines.push('FAIL src/lib/billing.test.ts > createInvoice > case 0');
  lines.push('AssertionError: expected 9000 to equal 8000');
  lines.push('Expected: 8000');
  lines.push('Received: 9000');
  lines.push(' ❯ src/lib/billing.ts:142:19');
  lines.push(' Test Files  1 failed | 9 passed (10)');
  const out = lines.join('\n');
  const r = filterAdaptive({
    output: out,
    exitCode: 1,
    parser: PARSERS.vitest,
    riskModel: model,
  });
  assert.equal(r.level, 'aggressive');
  assert.ok(r.risk, 'risk payload attached');
  assert.equal(r.risk.band, 'aggressive');
  assert.ok(r.output.includes('AssertionError'), 'no needle loss under risk policy');
});

test('integration: without a model the ladder behaves exactly as before', () => {
  const out = 'FAIL src/a.test.ts\nAssertionError: expected 1 to equal 2';
  const noModel = filterAdaptive({
    output: out, exitCode: 1, parser: PARSERS.vitest, riskModel: null,
  });
  // Same call with an explicitly absent model: no risk payload anywhere.
  assert.equal(noModel.risk, undefined);
  assert.ok(noModel.attempts.every((a) => !a.vetoReason && !a.risk));
  assert.ok(noModel.attempts.some((a) => a.accepted));
});
