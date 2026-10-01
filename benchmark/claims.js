'use strict';

/**
 * Claim registry + evaluator for the generated evidence.
 *
 * THE RULE THIS MODULE EXISTS TO ENFORCE
 * --------------------------------------
 * A claim may only be printed as supported when its own gate passed on the
 * numbers in the very same metrics object the document reports. There is
 * exactly one way to produce a supported claim: build it from a measure()
 * result, compare it to a declared threshold, and let evaluateClaim decide the
 * status. Hand-written claim sentences are the bug this replaces - they
 * drifted away from the tables above them until the document asserted
 * thresholds its own measurements failed.
 *
 * Every claim resolves to one of three statuses:
 *
 *   supported      measured, gate passed. text is rendered from value.
 *   not-supported  measured, gate FAILED. text is null - the sentence is
 *                  withheld, never softened, and reason carries the measured
 *                  value so the reader sees exactly how far short it fell.
 *   not-measured   the source produced no value (benchmark absent, harness
 *                  unavailable, corpus empty). text is null. A claim with no
 *                  measurement is never "supported" and never "failed"; it
 *                  is unmeasured, and saying so is the honest output.
 *
 * Because claim text is DERIVED rather than written, the same string can
 * never disagree with the metric row it summarises: both read value.
 */

/**
 * Declare a claim.
 *
 * @param {object} spec
 *   id        string  stable identifier, emitted into evidence.json
 *   title     string  short human label used in the "not supported" list
 *   measure   (metrics) => number|null  THE number the claim is about
 *   threshold number  the gate the number must clear
 *   direction 'gte' (default) | 'lte'
 *   render    (value, metrics) => string  the sentence, built from value
 *   requires  (metrics) => string|null  precondition; a returned string
 *             blocks support and becomes the refusal reason
 *   sample    (metrics) => number|null  sample size the claim rests on
 */
function claim(spec) {
  const {
    id, title, measure, threshold,
    direction = 'gte', render, requires = null, sample = null,
  } = spec;
  if (typeof id !== 'string' || !id) throw new TypeError('claim requires an id');
  if (typeof measure !== 'function') throw new TypeError(`claim ` + id + ': measure must be a function');
  if (typeof threshold !== 'number') throw new TypeError(`claim ` + id + ': threshold must be a number');
  if (typeof render !== 'function') throw new TypeError(`claim ` + id + ': render must be a function');
  return Object.freeze({ id, title, measure, threshold, direction, render, requires, sample });
}

/**
 * Evaluate one claim against one metrics object.
 *
 * Never throws: a measure() that blows up is treated as "not measured", which
 * is the fail-open direction - the claim is withheld, nothing is asserted.
 */
function evaluateClaim(c, metrics) {
  const m = metrics || {};
  const base = {
    id: c.id,
    title: c.title || c.id,
    threshold: c.threshold,
    direction: c.direction,
    status: 'not-measured',
    value: null,
    text: null,
    reason: null,
    sample: null,
  };

  let value;
  try { value = c.measure(m); } catch (e) {
    return { ...base, reason: 'measurement failed: ' + String((e && e.message) || e) };
  }
  if (value == null || typeof value !== 'number' || !isFinite(value)) {
    return { ...base, reason: 'not measured in this run (source absent)' };
  }

  base.value = value;
  try { base.sample = c.sample ? c.sample(m) : null; } catch { base.sample = null; }

  if (c.requires) {
    let unmet;
    try { unmet = c.requires(m); } catch { unmet = null; }
    if (unmet) return { ...base, status: 'not-supported', reason: unmet };
  }

  const ok = c.direction === 'lte' ? value <= c.threshold : value >= c.threshold;
  if (!ok) {
    return {
      ...base,
      status: 'not-supported',
      reason: c.direction === 'lte'
        ? `measured ` + fmt(value) + ', above the required <= ' + fmt(c.threshold)
        : `measured ` + fmt(value) + ', below the required >= ' + fmt(c.threshold),
    };
  }

  let text;
  try { text = c.render(value, m); } catch (e) {
    return { ...base, status: 'not-supported', reason: 'render failed: ' + String((e && e.message) || e) };
  }
  if (typeof text !== 'string' || !text.trim()) {
    return { ...base, status: 'not-supported', reason: 'claim produced no text' };
  }
  return { ...base, status: 'supported', text };
}

/** Evaluate a whole registry. */
function evaluateAll(claims, metrics) {
  return (claims || []).map((c) => evaluateClaim(c, metrics));
}

/**
 * Render the two evidence sections from evaluated claims.
 *
 * The supported list can only ever contain entries whose gate passed, because
 * it is built by filtering on status === 'supported'. There is no code path
 * that prints a claim sentence without the gate behind it.
 */
function renderClaimSections(evaluated, numbering) {
  const numberingCfg = numbering || { supported: 1, unsupported: 1 };
  const supported = evaluated.filter((e) => e.status === 'supported');
  const other = evaluated.filter((e) => e.status !== 'supported');
  const out = [];

  out.push('## Claims currently supported');
  out.push('');
  if (!supported.length) {
    out.push('_None. Every declared claim failed its gate or was unmeasured in this run._');
  } else {
    supported.forEach((e, i) => {
      const n = e.sample != null ? ` (n=` + e.sample + ')' : '';
      out.push(`` + (i + numberingCfg.supported) + '. **' + e.title + '**' + n + ': ' + e.text);
    });
  }
  out.push('');
  out.push('## Claims NOT yet supported');
  out.push('');
  if (!other.length) {
    out.push('_None._');
  } else {
    other.forEach((e, i) => {
      const n = e.sample != null ? ` (n=` + e.sample + ')' : '';
      out.push(`` + (i + numberingCfg.unsupported) + '. **' + e.title + '**' + n + ': ' + e.reason);
    });
  }
  out.push('');
  return out;
}

/**
 * Format a number for prose. Claims and their metric rows share this so the
 * same value can never be printed two different ways in one document.
 */
function fmt(n, dp) {
  const places = dp == null ? 1 : dp;
  if (n == null || typeof n !== 'number' || !isFinite(n)) return '—';
  return String(Number(n.toFixed(places)));
}

module.exports = { claim, evaluateClaim, evaluateAll, renderClaimSections, fmt };
