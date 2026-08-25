'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { DEFAULT_ALPHA } = require('../src/equivalence');
const ni = require('../benchmark/noninferior-lib');

// --- Newcombe/MOVER non-inferiority ---------------------------------------------

test('hand-checked MOVER bounds: 5/10 vs 4/10 gives ciLower ~ -0.4898', () => {
  const r = ni.nonInferiority(5, 10, 4, 10, 0.6);
  assert.ok(Math.abs(r.ciLower - -0.4898) < 5e-3, `ciLower was ${r.ciLower}`);
  assert.ok(Math.abs(r.diff - -0.1) < 1e-12);
  assert.equal(r.passes, true);
  assert.equal(ni.nonInferiority(5, 10, 4, 10, 0.4).passes, false);
});

test('spec case: raw 0.90 vs slimout 0.88 at n=1600 passes delta .05, fails delta .01', () => {
  const passesWide = ni.nonInferiority(1440, 1600, 1408, 1600, 0.05);
  assert.equal(passesWide.passes, true);
  assert.ok(passesWide.ciLower > -0.05 && passesWide.ciLower < -0.03, `ciLower was ${passesWide.ciLower}`);

  const failsTight = ni.nonInferiority(1440, 1600, 1408, 1600, 0.01);
  assert.equal(failsTight.passes, false);
  assert.equal(failsTight.method, 'newcombe-mover');
});

test('equal arms with large n pass; a badly worse arm never passes', () => {
  const equal = ni.nonInferiority(450, 500, 450, 500, 0.05);
  assert.ok(Math.abs(equal.diff) < 1e-12);
  assert.equal(equal.passes, true);

  const muchWorse = ni.nonInferiority(900, 1000, 300, 1000, 0.5);
  assert.equal(muchWorse.passes, false);
});

test('MOVER stays sane where Wald would lie: 0/10 vs 0/10 has a non-degenerate bound', () => {
  const r = ni.nonInferiority(0, 10, 0, 10, 0.3);
  assert.ok(Math.abs(r.diff) < 1e-12);
  assert.ok(r.ciLower < 0 && r.ciLower > -0.75, `ciLower was ${r.ciLower}`);
  assert.equal(r.passes, true);

  const perfectVsPerfect = ni.nonInferiority(14, 14, 14, 14, 0.1);
  assert.ok(perfectVsPerfect.ciLower < 0 && perfectVsPerfect.ciLower > -0.6);
});

test('tighter alpha widens the interval and can flip the verdict', () => {
  const loose = ni.nonInferiority(1440, 1600, 1408, 1600, 0.04, { alpha: 0.2 });
  const tight = ni.nonInferiority(1440, 1600, 1408, 1600, 0.04, { alpha: 0.001 });
  assert.equal(loose.passes, true);
  assert.equal(tight.passes, false);
  assert.ok(tight.ciLower < loose.ciLower);
});

test('nonInferiority validates inputs at the boundary (fail loud)', () => {
  for (const bad of [
    [-1, 100, 50, 100, 0.05],
    [50.5, 100, 50, 100, 0.05],
    [50, 0, 50, 100, 0.05],
    [101, 100, 50, 100, 0.05],
    [50, 100, 50, 100, NaN],
    [50, 100, 50, 100, -0.01],
  ]) {
    assert.throws(() => ni.nonInferiority(...bad), Error, JSON.stringify(bad));
  }
  const zeroDelta = ni.nonInferiority(500, 500, 500, 500, 0);
  assert.equal(zeroDelta.delta, 0);
  assert.equal(zeroDelta.passes, false);
  assert.ok(zeroDelta.ciLower < 0);
});

// --- Preregistration ----------------------------------------------------------------

function preregConfig() {
  return {
    delta: 0.05,
    alpha: 0.05,
    judgeModel: 'claude-3-haiku',
    candidateModels: ['gpt-4o', 'mock'],
    sampleSize: 1200,
    seed: 42,
    tasksManifestHash: 'a'.repeat(64),
  };
}

test('preregister returns a deeply frozen snapshot', () => {
  const config = preregConfig();
  config.nested = { margin: 0.05 };
  const frozen = ni.preregister(config);
  assert.notEqual(frozen, config);
  assert.equal(Object.isFrozen(frozen), true);
  assert.equal(Object.isFrozen(frozen.nested), true);
  assert.equal(frozen.delta, 0.05);
  assert.deepEqual(frozen.candidateModels, ['gpt-4o', 'mock']);
  assert.throws(() => ni.preregister(null), TypeError);
  assert.throws(() => ni.preregister([1]), TypeError);
});

test('validatePreregistration matches field-by-field when nothing changed', () => {
  const prereq = ni.preregister(preregConfig());
  const actual = preregConfig();
  const result = ni.validatePreregistration(prereq, actual);
  assert.equal(result.ok, true);
  assert.deepEqual(result.mismatches, []);
  for (const ok of Object.values(result.fields)) assert.equal(ok, true);
});

test('validatePreregistration flags changed fields and missing ones', () => {
  const prereq = ni.preregister(preregConfig());
  const drifted = { ...preregConfig(), delta: 0.15, seed: 43 };
  delete drifted.sampleSize;
  const result = ni.validatePreregistration(prereq, drifted);
  assert.equal(result.ok, false);
  assert.deepEqual(result.mismatches.sort(), ['delta', 'sampleSize', 'seed']);
  assert.equal(result.fields.delta, false);
  assert.equal(result.fields.alpha, true);
});

test('extra fields in the actual config do not count against the promise', () => {
  const prereq = ni.preregister({ delta: 0.05 });
  const result = ni.validatePreregistration(prereq, { delta: 0.05, notes: 'added later', judgeModel: 'x' });
  assert.equal(result.ok, true);
});

test('deep structures must match exactly to pass validation', () => {
  const prereq = ni.preregister({ arms: ['raw', 'slimout'], thresholds: { low: 1, high: 5 } });
  assert.equal(ni.validatePreregistration(prereq, { arms: ['raw', 'slimout'], thresholds: { high: 5, low: 1 } }).ok, true);
  assert.equal(ni.validatePreregistration(prereq, { arms: ['slimout', 'raw'], thresholds: { low: 1, high: 5 } }).ok, false);
  assert.equal(ni.validatePreregistration(prereq, { arms: ['raw', 'slimout'], thresholds: { low: 1, high: 6 } }).ok, false);
});
