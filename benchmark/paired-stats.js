'use strict';

/**
 * Paired statistics for the frozen raw-vs-slimout study.
 *
 * PRIMARY ENDPOINT: task success. The unit is the PAIR (same task, both arms).
 * Discordant pairs drive McNemar; independent-sample tests are not used.
 */

/** Build the paired 2x2 outcome table from run records.
 *  Returns {bothPass, rawOnly, slimoutOnly, bothFail}. */
function outcomeTable(pairs) {
  const t = { bothPass: 0, rawOnly: 0, slimoutOnly: 0, bothFail: 0 };
  for (const p of pairs || []) {
    const r = !!p.rawSuccess;
    const s = !!p.slimoutSuccess;
    if (r && s) t.bothPass++;
    else if (r && !s) t.rawOnly++;
    else if (!r && s) t.slimoutOnly++;
    else t.bothFail++;
  }
  return t;
}

/**
 * Exact McNemar test on discordant counts (b=rawOnly, c=slimoutOnly).
 * Two-sided p = 2 * P(X <= min(b,c)) under Binomial(min+max, 0.5),
 * computed with exact rational-free log-gamma to survive large n.
 */
function mcnemarExact(b, c) {
  const n = b + c;
  if (n === 0) return { b, c, p: 1, note: 'no discordant pairs' };
  const k = Math.min(b, c);
  // log-choose via lgamma
  const lgamma = (z) => {
    const g = [76.18009172947146, -86.50532032941677, 24.01409824083091,
      -1.231739572450155, 0.1208650973866179e-2, -0.5395239384953e-5];
    let x = z, y = z, tmp = x + 5.5;
    tmp -= (x + 0.5) * Math.log(tmp);
    let ser = 1.000000000190015;
    for (let j = 0; j < 6; j++) ser += g[j] / ++y;
    return -tmp + Math.log(2.5066282746310005 * ser / x);
  };
  const logPgeK = () => { // P(X >= k) for X~Bin(n, .5)
    let acc = 0;
    for (let i = k; i <= n; i++) acc += Math.exp(lgamma(n + 1) - lgamma(i + 1) - lgamma(n - i + 1)) * Math.pow(0.5, n);
    return Math.min(1, acc);
  };
  const oneSided = logPgeK(); // includes P(X==k)
  void oneSided;
  // Exact two-sided: sum all pmf <= pmf(k)
  let tail = 0;  for (let i = 0; i <= n; i++) {
    const pmf = Math.exp(lgamma(n + 1) - lgamma(i + 1) - lgamma(n - i + 1)) * Math.pow(0.5, n);
    if (pmf <= Math.exp(lgamma(n + 1) - lgamma(k + 1) - lgamma(n - k + 1)) * Math.pow(0.5, n) + 1e-15) tail += pmf;
  }
  const p = Math.min(1, tail);
  return { b, c, p: +p.toFixed(6), estimator: b > c ? 'raw-favoring' : b < c ? 'slimout-favoring' : 'symmetric' };
}

/**
 * Non-inferiority for paired success: slimout succeeds whenever raw does,
 * allowing at most `margin` extra slimout failures per 100 pairs.
 * Uses the Newcombe-MOVER style lower bound on the paired difference via
 * Wilson intervals of each arm plus the correlation-agnostic conservative
 * bound: diffLower ≈ (p_s - p_r) - sqrt((p_r - l_r)^2 + (u_s - p_s)^2).
 */
function wilson(x, n, z = 1.959963985) {
  if (!n) return { p: null, lo: null, hi: null };
  const p = x / n;
  const z2 = z * z;
  const denom = 1 + z2 / n;
  const centre = (p + z2 / (2 * n)) / denom;
  const half = (z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / denom;
  return { p, lo: centre - half, hi: centre + half };
}

function pairedNonInferiority(rawPassRawN, slimPassSlimN, margin = 0.05) {
  const pr = wilson(rawPassRawN[0], rawPassRawN[1]);
  const ps = wilson(slimPassSlimN[0], slimPassSlimN[1]);
  if (pr.p == null || ps.p == null) return { applicable: false };
  const diff = ps.p - pr.p;
  // Conservative (uncorrelated) MOVER lower bound:
  const ciLower = (diff) - Math.sqrt(((pr.p - pr.lo) ** 2) + ((ps.hi - ps.p) ** 2));
  return {
    applicable: true,
    margin,
    pRaw: pr.p,
    pSlim: ps.p,
    diff: +diff.toFixed(4),
    ciLower: +ciLower.toFixed(4),
    nonInferior: ciLower >= -margin,
    method: 'newcombe-mover-paired',
  };
}

/**
 * Pair-level bootstrap CI for total-token reduction (secondary telemetry).
 * pairs: [{raw:{totalTokens}, slimout:{totalTokens}}]
 */
function bootstrapTokenReduction(pairs, { iterations = 4000, seed = 42 } = {}) {
  let a = seed >>> 0;
  const rnd = () => { a |= 0; a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const stats = [];
  const usable = (pairs || []).filter((p) => p.raw && p.slimout
    && Number.isFinite(p.raw.totalTokens) && Number.isFinite(p.slimout.totalTokens)
    && p.raw.totalTokens > 0);
  if (!usable.length) return { reductionPct: null, ci: null, method: 'pair-bootstrap' };
  const red = (arr) => {
    let tr = 0, ts = 0;
    for (const p of arr) { tr += p.raw.totalTokens; ts += p.slimout.totalTokens; }
    return tr > 0 ? (1 - ts / tr) * 100 : 0;
  };
  const point = +red(usable).toFixed(2);
  for (let it = 0; it < iterations; it++) {
    const sample = [];
    for (let i = 0; i < usable.length; i++) sample.push(usable[Math.floor(rnd() * usable.length)]);
    stats.push(red(sample));
  }
  stats.sort((x, y) => x - y);
  const q = (qq) => +(stats[Math.floor(qq * (stats.length - 1))]).toFixed(2);
  return { reductionPct: point, ci: [q(0.025), q(0.975)], method: 'pair-bootstrap', iterations, n: usable.length };
}

module.exports = { outcomeTable, mcnemarExact, pairedNonInferiority, bootstrapTokenReduction };
