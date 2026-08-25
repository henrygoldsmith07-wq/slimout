'use strict';

/**
 * Non-inferiority testing for raw-vs-SLIMOUT success rates.
 *
 * TOST (src/equivalence.js) answers "are the arms within ±Δ of each other?"
 * Non-inferiority answers the cheaper, one-sided question the product actually
 * needs: "is SLIMOUT at most Δ WORSE than raw?" A token-reduction tool does not
 * need to prove it can also be better; it needs to bound how much worse it can
 * be. One-sided claims get one-sided tests.
 *
 * The interval is Newcombe's hybrid-score (MOVER) method: two Wilson intervals
 * combined on the square-root scale. Unlike Wald differences it stays sane at
 * extremes (0/10 vs 0/10 does not produce a zero-width lie), and unlike a
 * paired TOST it applies when the two arms are independent samples — different
 * task subsets, different models, different runs.
 *
 * Pure. No I/O. Wilson intervals delegated to src/equivalence.js.
 */

const { wilsonInterval, DEFAULT_ALPHA } = require('../src/equivalence');

function validateCounts(label, successes, n) {
  if (!Number.isInteger(successes) || successes < 0) throw new Error(`${label} successes must be a non-negative integer`);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`${label} n must be a positive integer`);
  if (successes > n) throw new Error(`${label} successes cannot exceed n`);
}

/**
 * One-sided non-inferiority: H0 is p_slimout <= p_raw - delta; we pass when the
 * lower confidence bound of (p_slimout - p_raw) clears -delta. The MOVER width
 * combines each arm's distance from its own Wilson bound:
 *   lower = diff - sqrt((p_raw - l_raw)^2 + (u_slimout - p_slimout)^2)
 * alpha defaults to 0.05 per arm (a 95% two-sided Wilson => one-sided 97.5%),
 * matching the repo's TOST convention of paying for the claim being made.
 */
function nonInferiority(rawS, rawN, slimoutS, slimoutN, delta, opts = {}) {
  validateCounts('raw', rawS, rawN);
  validateCounts('slimout', slimoutS, slimoutN);
  if (!Number.isFinite(delta) || delta < 0) throw new Error('delta must be a non-negative finite number');
  const alpha = opts.alpha ?? DEFAULT_ALPHA;
  const wRaw = wilsonInterval(rawS, rawN, alpha);
  const wSlimout = wilsonInterval(slimoutS, slimoutN, alpha);
  const diff = wSlimout.point - wRaw.point;
  const ciLower = diff - Math.sqrt((wRaw.point - wRaw.lower) ** 2 + (wSlimout.upper - wSlimout.point) ** 2);
  const ciUpper = diff + Math.sqrt((wRaw.upper - wRaw.point) ** 2 + (wSlimout.point - wSlimout.lower) ** 2);
  return {
    delta,
    diff,
    ciLower,
    ciUpper,
    passes: ciLower >= -delta,
    method: 'newcombe-mover',
  };
}

// ---------------------------------------------------------------------------
// Preregistration
// ---------------------------------------------------------------------------

function deepFreeze(value) {
  if (value && typeof value === 'object') {
    for (const v of Object.values(value)) deepFreeze(v);
    Object.freeze(value);
  }
  return value;
}

/**
 * Freezes an analysis plan before data collection: deep clone, deep freeze.
 * After this returns there is no in-memory way to quietly widen a margin or
 * swap a judge — rerunning with new settings means preregistering again, and
 * the old object stands as evidence of what was promised.
 */
function preregister(config) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw new TypeError('preregistration config must be a plain object');
  }
  return deepFreeze(JSON.parse(JSON.stringify(config)));
}

function deepEqual(a, b) {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((v, i) => deepEqual(v, b[i]));
  }
  const plain = (v) => v && typeof v === 'object' && !Array.isArray(v);
  if (plain(a) && plain(b)) {
    const ka = Object.keys(a).sort();
    const kb = Object.keys(b).sort();
    return ka.length === kb.length && ka.every((k, i) => k === kb[i] && deepEqual(a[k], b[k]));
  }
  return false;
}

/**
 * Field-by-field audit of what was promised vs what was run. Every key of the
 * preregistration gets a boolean; missing fields count as mismatches and extra
 * fields in actual are ignored (adding diagnostics post hoc is fine — changing
 * promises is not).
 */
function validatePreregistration(prereq, actualConfig) {
  const fields = {};
  for (const [key, expected] of Object.entries(prereq || {})) {
    fields[key] = deepEqual(expected, (actualConfig || {})[key]);
  }
  const mismatches = Object.keys(fields).filter((k) => !fields[k]);
  return { ok: mismatches.length === 0, fields, mismatches };
}

module.exports = {
  nonInferiority,
  preregister,
  validatePreregistration,
};
