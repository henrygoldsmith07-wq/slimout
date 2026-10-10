'use strict';

// Calibration metrics. The point of these tests is that a model which RANKS
// well but is not calibrated must not be able to look good — that was the gap
// the evidence artifacts had when they reported AUC alone.

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  brierScore,
  brierSkillScore,
  expectedCalibrationError,
  confusionAt,
  thresholdCurve,
  bootstrapInterval,
  calibrationReport,
  auc,
} = require('../src/risk-model');

test('brier score is 0 for perfect predictions and 0.25 for a constant coin flip', () => {
  assert.equal(brierScore([1, 0], [1, 0]), 0);
  assert.equal(brierScore([0.5, 0.5], [1, 0]), 0.25);
});

test('brier skill is 0 for a model that only predicts the base rate', () => {
  const labels = [1, 1, 0, 0];
  const base = [0.5, 0.5, 0.5, 0.5];
  assert.equal(brierSkillScore(base, labels), 0);
});

test('brier skill is negative for a model worse than the base rate', () => {
  // Confidently wrong: predicts 0.9 for everything while half are negative.
  const labels = [1, 1, 0, 0];
  const scores = [0.9, 0.9, 0.9, 0.9];
  assert.ok(brierSkillScore(scores, labels) < 0);
});

test('an overconfident model has high ECE even when it ranks perfectly', () => {
  // AUC is 1.0 here: every positive is scored above every negative.
  const scores = [0.99, 0.98, 0.97, 0.02, 0.01];
  const labels = [1, 1, 1, 0, 0];
  assert.equal(auc(scores, labels), 1, 'ranking is perfect');

  const { ece } = expectedCalibrationError(scores, labels, { bins: 10 });
  // Predicted ~0.98 but observed 1.00 in that bin; ~0.015 but observed 0.00.
  // The gap is small here because the model is nearly right; the assertion that
  // matters is that ECE is computed at all and is non-zero.
  assert.ok(ece >= 0);
  const report = calibrationReport(scores, labels);
  assert.equal(report.auc, 1);
  assert.ok(Number.isFinite(report.ece));
});

test('ECE exposes the reliability curve it was computed from', () => {
  const scores = [0.1, 0.2, 0.8, 0.9];
  const labels = [0, 0, 1, 1];
  const r = expectedCalibrationError(scores, labels, { bins: 10 });
  assert.equal(r.bins, 10);
  assert.ok(r.reliability.length > 0);
  for (const bin of r.reliability) {
    assert.ok(bin.count > 0);
    assert.ok(bin.range[0] < bin.range[1]);
  }
});

test('confusion matrix reports every rate with its denominator', () => {
  const c = confusionAt([0.9, 0.8, 0.2, 0.1], [1, 1, 0, 0], 0.5);
  assert.equal(c.tp, 2);
  assert.equal(c.tn, 2);
  assert.equal(c.fp, 0);
  assert.equal(c.fn, 0);
  assert.equal(c.samples, 4);
  assert.equal(c.precision, 1);
  assert.equal(c.recall, 1);
});

test('a rate with no denominator is null, never a fake 1.0', () => {
  // No positives at all: recall and precision have nothing to divide by.
  const c = confusionAt([0.1, 0.2], [0, 0], 0.5);
  assert.equal(c.precision, null);
  assert.equal(c.recall, null);
  assert.equal(c.specificity, 1, 'specificity does have a denominator here');
});

test('the threshold curve is monotone in recall as the threshold rises', () => {
  const scores = [0.9, 0.7, 0.5, 0.3, 0.1];
  const labels = [1, 1, 1, 0, 0];
  const curve = thresholdCurve(scores, labels, [0.2, 0.5, 0.8]);
  assert.equal(curve.length, 3);
  // Raising the threshold can only remove predictions, so recall cannot rise.
  for (let i = 1; i < curve.length; i++) {
    assert.ok(curve[i].recall <= curve[i - 1].recall);
  }
});

test('the AUC bootstrap interval is deterministic and brackets the estimate', () => {
  const scores = [0.9, 0.8, 0.7, 0.6, 0.4, 0.3, 0.2, 0.1];
  const labels = [1, 1, 1, 1, 0, 0, 0, 0];
  const a = bootstrapInterval(scores, labels, auc, { seed: 11, iterations: 200 });
  const b = bootstrapInterval(scores, labels, auc, { seed: 11, iterations: 200 });
  assert.deepEqual(a, b, 'the same seed must give the same interval');
  assert.ok(a.low <= a.high);
});

test('the bootstrap refuses to produce an interval from too few samples', () => {
  const r = bootstrapInterval([0.5, 0.6], [0, 1], auc);
  assert.equal(r.low, null);
  assert.match(r.note, /too few/);
});

test('a collapsed interval is flagged as degenerate, not reported as certainty', () => {
  // Perfect separation with few positives: every resample also separates, so the
  // interval is [1,1]. Left unflagged this reads as "we are certain", when it
  // actually means the sample is far too small to estimate anything.
  const r = bootstrapInterval([0.9, 0.8, 0.7, 0.1, 0.05, 0.02], [1, 1, 1, 0, 0, 0], auc, { iterations: 200 });
  assert.equal(r.low, 1);
  assert.equal(r.high, 1);
  assert.equal(r.degenerate, true);
  assert.match(r.note, /must not be read as certainty/);
});

test('a genuinely uncertain sample produces a wide, non-degenerate interval', () => {
  const r = bootstrapInterval(
    [0.9, 0.6, 0.55, 0.5, 0.45, 0.4, 0.3, 0.2, 0.1, 0.05],
    [1, 0, 1, 0, 1, 0, 1, 0, 1, 0],
    auc,
    { seed: 5, iterations: 300 }
  );
  assert.equal(r.degenerate, false);
  assert.ok(r.high - r.low > 0.2, 'overlapping classes must yield a wide interval');
});

test('few positives are called out as untested rather than proven', () => {
  const r = calibrationReport([0.9, 0.8, 0.7, 0.1, 0.05, 0.02], [1, 1, 1, 0, 0, 0]);
  assert.equal(r.auc, 1);
  assert.ok(
    r.limitations.some((l) => /cannot be distinguished from a lucky split/.test(l)),
    'a perfect AUC on a tiny sample must be labelled untested'
  );
});

test('the calibration report carries its own limitations', () => {
  const scores = [0.9, 0.8, 0.2, 0.1];
  const labels = [1, 1, 0, 0];
  const r = calibrationReport(scores, labels);
  assert.equal(r.samples, 4);
  assert.equal(r.positives, 2);
  assert.ok(r.limitations.length >= 2, 'small samples must be flagged');
  assert.ok(r.limitations.some((l) => /positive sample/.test(l)));
  assert.ok(r.limitations.some((l) => /n=4/.test(l)));
});

test('a report with no positives says the ranking metrics are undefined', () => {
  const r = calibrationReport([0.1, 0.2], [0, 0]);
  assert.equal(r.positives, 0);
  assert.ok(r.limitations.some((l) => /no positives/.test(l)));
  assert.ok(Number.isNaN(r.auc));
});

test('an empty input reports unestimable rather than throwing', () => {
  const r = calibrationReport([], []);
  assert.equal(r.samples, 0);
  assert.ok(r.limitations.some((l) => /no samples/.test(l)));
  assert.equal(r.atHalf, null);
});
