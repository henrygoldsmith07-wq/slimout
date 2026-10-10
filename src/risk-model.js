'use strict';

// ---------------------------------------------------------------------------
// Empirical risk model: P(information loss | features), hand-rolled logistic
// regression. Zero dependencies; every statistic here is implemented by hand.
//
// Why logistic regression and not a bigger hammer: the training set is small
// (hundreds of rows, few dozen positives), the features are mostly monotone
// counts, and the runtime consumer must be a single deterministic dot product
// with no native deps. A linear model with L2 is the honest tool for that job.
//
// Determinism: gradient descent on a fixed seed (LCG) 70/30 split — identical
// inputs produce byte-identical models, so the committed artifact is auditable.
// ---------------------------------------------------------------------------

const RISK_BAND_TARGETS = { aggressive: 0.001, balanced: 0.005, conservative: 0.02 };
const BAND_LEVELS = ['aggressive', 'balanced', 'conservative'];

function sigmoid(z) {
  if (z >= 0) return 1 / (1 + Math.exp(-z));
  const t = Math.exp(z);
  return t / (1 + t);
}

/**
 * Tiny deterministic PRNG (linear congruential, Numerical Recipes constants).
 * Seeded from an integer; returns floats in [0,1). Used only for the holdout
 * split so results reproduce across runs and machines.
 */
function lcg(seed) {
  let s = (seed >>> 0) || 1;
  return function next() {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function meanStd(col) {
  const n = col.length;
  if (!n) return { mean: 0, std: 1 };
  let sum = 0;
  for (const v of col) sum += v;
  const mean = sum / n;
  let ss = 0;
  for (const v of col) ss += (v - mean) * (v - mean);
  const std = Math.sqrt(ss / n);
  return { mean, std: std > 1e-9 ? std : 1 };
}

function standardizeMatrix(X, stats) {
  return X.map((row) => row.map((v, j) => (v - stats[j].mean) / stats[j].std));
}

/** Mean cross-entropy; probabilities clamped to avoid log(0). */
function logLoss(Xs, y, w, b) {
  if (!Xs.length) return NaN;
  let loss = 0;
  for (let i = 0; i < Xs.length; i++) {
    const p = Math.min(1 - 1e-12, Math.max(1e-12, sigmoid(dot(w, Xs[i]) + b)));
    loss -= y[i] * Math.log(p) + (1 - y[i]) * Math.log(1 - p);
  }
  return loss / Xs.length;
}

function dot(w, x) {
  let s = 0;
  for (let j = 0; j < w.length; j++) s += w[j] * x[j];
  return s;
}

/**
 * Rank-based ROC AUC (Mann–Whitney U with tie credit).
 * @param {number[]} scores higher = more positive
 * @param {number[]} labels 0/1
 */
function auc(scores, labels) {
  const n = scores.length;
  let pos = 0;
  let neg = 0;
  for (const l of labels) {
    if (l === 1) pos++;
    else neg++;
  }
  if (!pos || !neg) return NaN;
  const idx = scores.map((s, i) => i).sort((a, b) => scores[a] - scores[b]);
  // Average ranks (1-based) over tie groups, ascending.
  const ranks = new Array(n);
  let i = 0;
  while (i < n) {
    let j = i;
    while (j + 1 < n && scores[idx[j + 1]] === scores[idx[i]]) j++;
    const avgRank = (i + j + 2) / 2; // mean of ranks i+1..j+1
    for (let k = i; k <= j; k++) ranks[idx[k]] = avgRank;
    i = j + 1;
  }
  let rankSumPos = 0;
  for (let k = 0; k < n; k++) if (labels[k] === 1) rankSumPos += ranks[k];
  const u = rankSumPos - (pos * (pos + 1)) / 2;
  return u / (pos * neg);
}

/**
 * Deterministic seeded 70/30 split (Fisher–Yates under the LCG). Shared by
 * trainLogistic and the trainer so "holdout" means exactly one thing.
 */
function holdoutSplit(n, { seed = 42, trainFrac = 0.7 } = {}) {
  const rng = lcg(seed);
  const idx = Array.from({ length: n }, (_, i) => i);
  for (let i = idx.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [idx[i], idx[j]] = [idx[j], idx[i]];
  }
  const nTrain = Math.max(1, Math.round(idx.length * trainFrac));
  return { trainIdx: idx.slice(0, nTrain), holdIdx: idx.slice(nTrain) };
}

/**
 * Train L2-regularized logistic regression by full-batch gradient descent.
 *
 * Standardization parameters are computed ON THE TRAIN SPLIT only and stored
 * in the model, so predictRisk at runtime applies exactly the same transform.
 *
 * @param {number[][]} X rows of feature vectors (all same length)
 * @param {number[]} y labels 0/1
 * @param {{iters?: number, lr?: number, l2?: number, seed?: number}} opts
 */
function trainLogistic(X, y, opts = {}) {
  const iters = typeof opts.iters === 'number' ? opts.iters : 600;
  const lr = typeof opts.lr === 'number' ? opts.lr : 0.5;
  const l2 = typeof opts.l2 === 'number' ? opts.l2 : 1e-4;
  const seed = typeof opts.seed === 'number' ? opts.seed : 42;
  if (!Array.isArray(X) || !Array.isArray(y) || X.length !== y.length || !X.length) {
    throw new Error('trainLogistic needs non-empty aligned X/y');
  }
  const d = X[0].length;
  if (!X.every((r) => r.length === d)) throw new Error('trainLogistic: ragged feature rows');

  const { trainIdx, holdIdx } = holdoutSplit(X.length, { seed });

  const stats = [];
  for (let j = 0; j < d; j++) {
    stats.push(meanStd(trainIdx.map((i) => X[i][j])));
  }
  const allStd = standardizeMatrix(X, stats);
  const Xt = trainIdx.map((i) => allStd[i]);
  const yt = trainIdx.map((i) => y[i]);
  const Xh = holdIdx.map((i) => allStd[i]);
  const yh = holdIdx.map((i) => y[i]);

  const w = new Array(d).fill(0);
  let b = 0;
  const m = Xt.length;
  for (let iter = 0; iter < iters; iter++) {
    const gw = new Array(d).fill(0);
    let gb = 0;
    for (let i = 0; i < m; i++) {
      const p = sigmoid(dot(w, Xt[i]) + b);
      const err = p - yt[i];
      for (let j = 0; j < d; j++) gw[j] += err * Xt[i][j];
      gb += err;
    }
    for (let j = 0; j < d; j++) w[j] -= lr * (gw[j] / m + l2 * w[j]);
    b -= lr * (gb / m); // intercept is not regularized
  }

  const trainLogLoss = logLoss(Xt, yt, w, b);
  const holdScores = Xh.map((r) => sigmoid(dot(w, r) + b));
  const holdoutAUC = holdScores.length && yh.some((v) => v === 1) && yh.some((v) => v === 0)
    ? auc(holdScores, yh)
    : NaN;

  // Calibration on the HOLDOUT, not the training set. A model's training-set
  // calibration is optimistic by construction, and reporting it would repeat the
  // mistake of quoting a number the model was fitted to produce.
  const holdoutCalibration = holdScores.length
    ? calibrationReport(holdScores, yh, { seed, iterations: 400 })
    : null;

  return {
    featureOrder: undefined, // filled in by callers that know it (serializeModel)
    weights: w,
    intercept: b,
    means: stats.map((s) => s.mean),
    stds: stats.map((s) => s.std),
    trainLogLoss,
    holdoutAUC,
    holdoutCalibration,
    nPositive: y.reduce((a, v) => a + (v === 1 ? 1 : 0), 0),
    nNegative: y.reduce((a, v) => a + (v === 0 ? 1 : 0), 0),
    nTrain: Xt.length,
    nHoldout: Xh.length,
    seed,
    hyper: { iters, lr, l2 },
  };
}

/**
 * Predict P(loss | features) for one raw (unstandardized) vector using a
 * trained/loaded model. Always lands in (0,1).
 */
function predictRisk(model, featureVector) {
  const z = model.intercept
    + dot(model.weights, featureVector.map((v, j) => (v - model.means[j]) / model.stds[j]));
  return sigmoid(z);
}

/**
 * Pick band cut-points on held-out rows so each band's realized loss rate
 * stays under its target ceiling. Greedy in ladder order, maximizing each
 * cut-point ("largest region") subject to the ceiling:
 *   risk ≤ cut.aggressive → aggressive; ≤ cut.balanced → balanced; etc.
 *
 * When a ceiling cannot be met even by the smallest prefix, the closest
 * achievable rate is used and the band is marked `approx: true` — an honesty
 * flag, not a pass.
 *
 * @param {{risk: number, loss: 0|1}[]} validationRows held-out predictions
 * @param {{aggressive?: number, balanced?: number, conservative?: number}} targets
 */
function chooseBands(validationRows, targets = RISK_BAND_TARGETS) {
  const tgt = { ...RISK_BAND_TARGETS, ...(targets || {}) };
  const pool = validationRows.slice().sort((a, b) => a.risk - b.risk);
  const bands = {};
  let start = 0;
  for (const level of BAND_LEVELS) {
    const ceiling = tgt[level];
    const seg = pool.slice(start);
    let bestK = -1;
    let bestRate = Infinity;
    let bestPos = 0;
    let pos = 0;
    for (let k = 1; k <= seg.length; k++) {
      pos += seg[k - 1].loss ? 1 : 0;
      const rate = pos / k;
      if (rate <= ceiling + 1e-12) {
        bestK = k;
        bestRate = rate;
        bestPos = pos;
      }
    }
    let approx = false;
    if (bestK < 0) {
      // Impossible even at k=1: take the largest prefix achieving the minimum
      // observed loss rate and mark the band as an approximation.
      approx = true;
      let minRate = Infinity;
      let minPos = 0;
      pos = 0;
      for (let k = 1; k <= seg.length; k++) {
        pos += seg[k - 1].loss ? 1 : 0;
        const rate = pos / k;
        if (rate < minRate - 1e-15) {
          minRate = rate;
          bestK = k;
          minPos = pos;
        }
      }
      bestRate = minRate;
      bestPos = minPos;
    }
    const cut = bestK > 0 ? seg[bestK - 1].risk : 0;
    bands[level] = {
      cut: Number.isFinite(cut) ? cut : 0,
      realizedLossRate: Number.isFinite(bestRate) ? bestRate : null,
      positives: bestPos,
      n: Math.max(0, bestK),
      approx,
    };
    start += Math.max(0, bestK);
  }
  return { bands, targets: tgt };
}

/** Which band label a predicted risk falls into given per-level ceilings. */
function riskBand(p, ceilings = RISK_BAND_TARGETS) {
  if (p <= ceilings.aggressive) return 'aggressive';
  if (p <= ceilings.balanced) return 'balanced';
  if (p <= ceilings.conservative) return 'conservative';
  return 'minimal';
}

/**
 * User-facing tiers — MEASURED risk levels, not arbitrary percentages.
 * Each tier binds to an empirical band ceiling from the trained model, and
 * its "measured" numbers come from the committed riskModel.json holdout
 * stats (realizedLossRate over n rows), never from constants.
 */
const TIERS = {
  maximum: { ceilingKey: 'aggressive', label: 'Maximum' },
  balanced: { ceilingKey: 'balanced', label: 'Balanced' },
  safe: { ceilingKey: 'conservative', label: 'Safe' },
};

/** Measured holdout stats per user tier from a serialized model. */
function tierStats(model) {
  const bands = (model && model.bands) || {};
  return Object.entries(TIERS).map(([tier, t]) => {
    const b = bands[t.ceilingKey] || {};
    return {
      tier,
      label: t.label,
      ceiling: (b.cut != null ? b.cut : RISK_BAND_TARGETS[t.ceilingKey]),
      realizedLossRate: b.realizedLossRate,
      n: b.n || 0,
      approx: !!b.approx,
    };
  });
}

/**
 * Serialize a trained model to a plain JSON object (the committed artifact's
 * shape). `featureOrder` pins the vector layout so a stale artifact fails
 * validation loudly instead of misreading columns.
 */
function serializeModel(model, extras = {}) {
  return {
    featureOrder: extras.featureOrder,
    means: model.means.map(round6),
    stds: model.stds.map(round6),
    weights: model.weights.map(round6),
    intercept: round6(model.intercept),
    bands: extras.bands || {},
    trainedAt: extras.trainedAt || new Date().toISOString(),
    nPositive: model.nPositive,
    nNegative: model.nNegative,
    auc: Number.isFinite(model.holdoutAUC) ? round6(model.holdoutAUC) : null,
    // Calibration travels WITH the AUC. Reporting a ranking metric on its own is
    // what let a 1.00 from a handful of positives read as proof of quality; a
    // reader now sees the Brier skill and ECE next to it, plus the sample sizes
    // and the limitations those numbers carry.
    calibration: model.holdoutCalibration ? {
      samples: model.holdoutCalibration.samples,
      positives: model.holdoutCalibration.positives,
      negatives: model.holdoutCalibration.negatives,
      aucInterval: model.holdoutCalibration.aucInterval,
      brier: model.holdoutCalibration.brier,
      brierSkill: model.holdoutCalibration.brierSkill,
      ece: model.holdoutCalibration.ece,
      eceBins: model.holdoutCalibration.eceBins,
      limitations: model.holdoutCalibration.limitations,
    } : null,
    source: 'corpus+swe-failures',
    provenance: extras.provenance || undefined,
  };
}

function round6(v) {
  return Math.round(v * 1e6) / 1e6;
}

/**
 * Validate + load a serialized model. Returns a runtime-ready model or null —
 * never throws, because a corrupt artifact must fall back to today's
 * confidence-only behavior, not crash the pipeline.
 */
function loadModel(json) {
  try {
    if (!json || typeof json !== 'object') return null;
    if (!Array.isArray(json.featureOrder) || !json.featureOrder.length) return null;
    const d = json.featureOrder.length;
    const vec = (arr) => Array.isArray(arr) && arr.length === d && arr.every((v) => typeof v === 'number' && Number.isFinite(v))
      ? arr
      : null;
    const means = vec(json.means);
    const stds = vec(json.stds);
    const weights = vec(json.weights);
    if (!means || !stds || !weights || typeof json.intercept !== 'number' || !Number.isFinite(json.intercept)) return null;
    if (stds.some((s) => s <= 0)) return null;
    return {
      featureOrder: json.featureOrder.slice(),
      means,
      stds,
      weights,
      intercept: json.intercept,
      bands: json.bands && typeof json.bands === 'object' ? json.bands : {},
      meta: {
        trainedAt: json.trainedAt || null,
        auc: json.auc == null ? null : json.auc,
        nPositive: json.nPositive == null ? null : json.nPositive,
        nNegative: json.nNegative == null ? null : json.nNegative,
        source: json.source || 'unknown',
      },
    };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Calibration
//
// AUC answers "can this model rank a loss above a non-loss?". It says nothing
// about whether the NUMBER is meaningful: a model that outputs 0.99 for
// everything it ranks highly has AUC 1.0 and is useless as a probability. The
// evidence artifacts reported AUC alone, which is why a small positive sample
// could look like proof of generalisation.
//
// These functions measure the other half. All are pure and take (scores,
// labels) in the same order convention as `auc`, so they compose with the
// existing holdout split.
// ---------------------------------------------------------------------------

/**
 * Brier score: mean squared error of the predicted probability.
 * Lower is better; 0 is perfect. Always report alongside a baseline, because
 * Brier is not scale-free — the score of the constant base rate is the number
 * to beat, and `brierSkillScore` computes exactly that comparison.
 */
function brierScore(scores, labels) {
  const n = Math.min(scores.length, labels.length);
  if (!n) return NaN;
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const p = clamp01(scores[i]);
    const y = labels[i] === 1 ? 1 : 0;
    sum += (p - y) ** 2;
  }
  return sum / n;
}

/**
 * Brier skill score relative to the constant base rate.
 * 1 = perfect, 0 = no better than always predicting the base rate, < 0 = worse.
 */
function brierSkillScore(scores, labels) {
  const n = Math.min(scores.length, labels.length);
  if (!n) return NaN;
  const base = labels.slice(0, n).filter((l) => l === 1).length / n;
  const ref = brierScore(new Array(n).fill(base), labels);
  const b = brierScore(scores, labels);
  if (!ref) return NaN;
  return 1 - b / ref;
}

/**
 * Expected calibration error: the average gap between predicted probability and
 * observed frequency, weighted by bin population.
 *
 * The number of bins is reported with the result because ECE is sensitive to it
 * and a reader cannot interpret the value without knowing the binning.
 */
function expectedCalibrationError(scores, labels, options = {}) {
  const bins = options.bins || 10;
  const n = Math.min(scores.length, labels.length);
  if (!n) return { ece: NaN, bins, samples: 0, reliability: [] };

  const groups = Array.from({ length: bins }, () => ({ count: 0, sumP: 0, sumY: 0 }));
  for (let i = 0; i < n; i++) {
    const p = clamp01(scores[i]);
    const y = labels[i] === 1 ? 1 : 0;
    // Index by the bin the probability falls in; p === 1 lands in the last bin.
    const b = Math.min(bins - 1, Math.floor(p * bins));
    groups[b].count++;
    groups[b].sumP += p;
    groups[b].sumY += y;
  }

  let ece = 0;
  const reliability = [];
  for (let b = 0; b < bins; b++) {
    const g = groups[b];
    if (!g.count) continue;
    const avgP = g.sumP / g.count;
    const avgY = g.sumY / g.count;
    const weight = g.count / n;
    ece += weight * Math.abs(avgP - avgY);
    reliability.push({
      bin: b,
      range: [b / bins, (b + 1) / bins],
      count: g.count,
      predicted: round4(avgP),
      observed: round4(avgY),
      gap: round4(avgP - avgY),
    });
  }
  return { ece: round4(ece), bins, samples: n, reliability };
}

/**
 * Confusion matrix at a decision threshold, with the derived rates.
 *
 * Every rate carries its denominator. A precision of 1.00 from 2 predictions is
 * a different claim from 1.00 from 200, and a report that hides the denominator
 * invites the first to be read as the second.
 */
function confusionAt(scores, labels, threshold = 0.5) {
  const n = Math.min(scores.length, labels.length);
  let tp = 0, fp = 0, tn = 0, fn = 0;
  for (let i = 0; i < n; i++) {
    const predicted = clamp01(scores[i]) >= threshold ? 1 : 0;
    const actual = labels[i] === 1 ? 1 : 0;
    if (predicted && actual) tp++;
    else if (predicted && !actual) fp++;
    else if (!predicted && !actual) tn++;
    else fn++;
  }
  const precision = tp + fp ? tp / (tp + fp) : null;
  const recall = tp + fn ? tp / (tp + fn) : null;
  const specificity = tn + fp ? tn / (tn + fp) : null;
  return {
    threshold,
    tp, fp, tn, fn,
    samples: n,
    precision,
    recall,
    specificity,
    f1: precision != null && recall != null && precision + recall > 0
      ? (2 * precision * recall) / (precision + recall)
      : null,
    accuracy: n ? (tp + tn) / n : null,
  };
}

/** Precision/recall/F1 at each threshold, for a threshold-selection table. */
function thresholdCurve(scores, labels, thresholds = [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9]) {
  return thresholds.map((t) => confusionAt(scores, labels, t));
}

/**
 * Bootstrap confidence interval for a statistic.
 *
 * Used for AUC, where a closed form is not available. The Wilson interval
 * already in src/equivalence.js applies to a *proportion*; applying it to AUC
 * would be a category error, so AUC gets a resampled interval instead.
 *
 * Deterministic: resamples come from the seeded LCG, so the interval does not
 * move between runs of the same data.
 *
 * @param {(scores:number[], labels:number[]) => number} statistic
 */
function bootstrapInterval(scores, labels, statistic, options = {}) {
  const n = Math.min(scores.length, labels.length);
  const iterations = options.iterations || 1000;
  const alpha = options.alpha || 0.05;
  if (n < 4) return { low: null, high: null, iterations: 0, note: 'too few samples to resample' };

  const nPos = labels.slice(0, n).filter((l) => l === 1).length;
  const nNeg = n - nPos;

  const rnd = lcg(options.seed == null ? 7 : options.seed);
  const values = [];
  for (let it = 0; it < iterations; it++) {
    const s = [];
    const l = [];
    for (let i = 0; i < n; i++) {
      const pick = Math.floor(rnd() * n);
      s.push(scores[pick]);
      l.push(labels[pick]);
    }
    let v;
    try { v = statistic(s, l); } catch { v = NaN; }
    // A resample can be single-class; the statistic is undefined there and must
    // be dropped rather than treated as zero.
    if (typeof v === 'number' && Number.isFinite(v)) values.push(v);
  }
  if (values.length < 10) return { low: null, high: null, iterations: values.length, note: 'too few usable resamples' };
  values.sort((a, b) => a - b);
  const lo = values[Math.floor((alpha / 2) * values.length)];
  const hi = values[Math.min(values.length - 1, Math.ceil((1 - alpha / 2) * values.length) - 1)];

  // A degenerate interval needs calling out, not reporting as certainty.
  //
  // With very few positives, every resample also separates the classes
  // perfectly, so the interval collapses to [1.000, 1.000]. That is arithmetically
  // correct and completely misleading: it measures resampling noise and is blind
  // to the fact that the estimate rests on a handful of events. Reported bare it
  // reads as "we are certain", which is the opposite of the truth.
  const degenerate = lo === hi;
  return {
    low: round4(lo),
    high: round4(hi),
    iterations: values.length,
    degenerate,
    ...(degenerate
      ? {
        note: `interval collapsed (${nPos} positive / ${nNeg} negative) — every resample separated the classes, so this bound reflects resampling noise only and must not be read as certainty`,
      }
      : {}),
  };
}

/**
 * The whole calibration report, with the sample sizes attached.
 *
 * `limitations` is populated deliberately. A metrics object that can be read
 * without its caveats is how "AUC 1.00" from four positives became a headline,
 * so the caveats travel with the numbers.
 */
function calibrationReport(scores, labels, options = {}) {
  const n = Math.min(scores.length, labels.length);
  const pos = labels.slice(0, n).filter((l) => l === 1).length;
  const neg = n - pos;
  const ece = expectedCalibrationError(scores, labels, options);

  const limitations = [];
  if (!n) limitations.push('no samples — no metric below is estimable');
  if (n && pos === 0) limitations.push('no positives — AUC, recall and Brier skill are undefined');
  if (pos > 0 && pos < 20) limitations.push(`only ${pos} positive sample(s); ranking metrics are unstable and intervals are wide`);
  if (neg > 0 && neg < 20) limitations.push(`only ${neg} negative sample(s); specificity estimates are unstable`);
  if (n < 100) limitations.push(`n=${n}; the interval below is the honest summary, not the point estimate`);
  if (n && pos > 0 && pos < 20) {
    // Stated explicitly because it is the single most likely misreading of this
    // report: a collapsed interval next to a perfect AUC.
    limitations.push(`with ${pos} positive(s) a perfect AUC cannot be distinguished from a lucky split; treat it as untested, not as proven`);
  }
  limitations.push('thresholds were not selected on this data; treat the curve as descriptive, not optimised');

  return {
    samples: n,
    positives: pos,
    negatives: neg,
    auc: n ? round4(auc(scores.slice(0, n), labels.slice(0, n))) : NaN,
    aucInterval: pos && neg ? bootstrapInterval(scores, labels, auc, options) : null,
    brier: n ? round4(brierScore(scores, labels)) : NaN,
    brierSkill: n ? round4(brierSkillScore(scores, labels)) : NaN,
    ece: ece.ece,
    eceBins: ece.bins,
    reliability: ece.reliability,
    atHalf: n ? confusionAt(scores, labels, 0.5) : null,
    limitations,
  };
}

function clamp01(v) {
  const x = typeof v === 'number' && Number.isFinite(v) ? v : 0;
  return x < 0 ? 0 : x > 1 ? 1 : x;
}

function round4(v) {
  return typeof v === 'number' && Number.isFinite(v) ? Math.round(v * 10000) / 10000 : v;
}

module.exports = {
  RISK_BAND_TARGETS,
  BAND_LEVELS,
  TIERS,
  tierStats,
  sigmoid,
  lcg,
  holdoutSplit,
  auc,
  trainLogistic,
  predictRisk,
  chooseBands,
  riskBand,
  serializeModel,
  loadModel,
  // calibration
  brierScore,
  brierSkillScore,
  expectedCalibrationError,
  confusionAt,
  thresholdCurve,
  bootstrapInterval,
  calibrationReport,
};
