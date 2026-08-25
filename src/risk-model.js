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

  return {
    featureOrder: undefined, // filled in by callers that know it (serializeModel)
    weights: w,
    intercept: b,
    means: stats.map((s) => s.mean),
    stds: stats.map((s) => s.std),
    trainLogLoss,
    holdoutAUC,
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
};
