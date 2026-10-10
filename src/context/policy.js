'use strict';

/**
 * SLIMOUT Context Policies — declarative rules about information handling.
 *
 * ------------------------------------------------------------------
 * WHY THIS EXISTS
 * ------------------------------------------------------------------
 * Compression settings are global: "be adaptive". But the right answer is often
 * per-artifact. A database migration plan must never be summarised. A `.env`
 * read must never be written to a recovery store. A `git status` is safe to
 * squeeze hard. Today the only way to express any of that is to stop using
 * adaptive mode and pin a level for the whole project.
 *
 * ------------------------------------------------------------------
 * WHERE IT SITS
 * ------------------------------------------------------------------
 * ABOVE the compression engine, never inside it. A policy does not parse
 * anything and does not know what a vitest failure looks like. It answers two
 * questions and hands the answers to the code that already knows how to act:
 *
 *   1. which rung should this call use?          -> `level` / `adaptive`
 *   2. what must happen to this content?         -> `actions`
 *
 * The actions map onto mechanisms that already exist, which is the point:
 *
 *   preserve        raise the effective level (compression refuses to be harsh)
 *   aggressive      lower the effective level
 *   never_persist   force `recoverable: false` — nothing is written to disk
 *   never_compress  emit raw text (delegates to the existing fail-open path)
 *   always_redact   force redaction on even when the caller disabled it
 *
 * Because these delegate, a policy can never produce output the pipeline could
 * not already produce. That is what keeps the feature safe: the worst a bad
 * policy can do is choose a setting the user could have typed.
 *
 * Matching is substring-or-glob on a caller-supplied "subject" string (the
 * command line, or a filename). Deliberately not a regex: user config should
 * not be able to hand the hot path a catastrophic backtrack.
 */

/** Ordered so the most protective action wins when several match. */
const ACTION_PRECEDENCE = [
  'never_compress',
  'never_persist',
  'preserve',
  'always_redact',
  'aggressive',
  'adaptive',
];

/** Actions that are mutually exclusive in their effect on compression. */
const COMPRESSION_ACTIONS = new Set(['never_compress', 'preserve', 'aggressive', 'adaptive']);

const VALID_ACTIONS = new Set(ACTION_PRECEDENCE);

/**
 * Compile one pattern into a matcher.
 *
 * Supports `*` as a wildcard. Everything else is literal, so a pattern like
 * `src/[a].js` cannot accidentally become a character class, and a user cannot
 * write a regex that backtracks exponentially.
 */
function compilePattern(pattern) {
  const text = String(pattern == null ? '' : pattern).trim().toLowerCase();
  if (!text) return null;
  if (!text.includes('*')) {
    return { test: (subject) => subject.includes(text), source: text, literal: true };
  }
  const parts = text.split('*').map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  let re;
  try {
    re = new RegExp(parts.join('[\\s\\S]*'));
  } catch {
    return null;
  }
  return { test: (subject) => re.test(subject), source: text, literal: false };
}

/**
 * Normalise the `policies` array from config.
 *
 * Anything malformed is dropped rather than throwing: a broken policy file must
 * degrade to "no policy", never to "no compression" or a crashed command.
 */
function normalizePolicies(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const match = entry.match;
    const action = entry.action;
    if (typeof match !== 'string' || typeof action !== 'string') continue;
    const act = action.trim().toLowerCase();
    if (!VALID_ACTIONS.has(act)) continue;
    const compiled = compilePattern(match);
    if (!compiled) continue;
    out.push({
      match,
      action: act,
      matcher: compiled,
      reason: typeof entry.reason === 'string' ? entry.reason : null,
    });
  }
  return out;
}

/**
 * Evaluate every policy against a subject.
 *
 * @param {object} opts
 *   policies  raw array from config (already normalised is fine too)
 *   subject   the string to match — a command line, or a filename
 * @returns {{matched: Array, actions: Set, level: string|null, redact: boolean|null,
 *            persist: boolean|null, compress: boolean|null, reasons: string[]}}
 */
function evaluatePolicies(opts = {}) {
  const policies = Array.isArray(opts.policies) && opts.policies.length && opts.policies[0].matcher
    ? opts.policies
    : normalizePolicies(opts.policies);

  const subject = String(opts.subject == null ? '' : opts.subject).toLowerCase();
  const matched = [];
  const actions = new Set();
  const reasons = [];

  if (subject) {
    for (const p of policies) {
      let hit = false;
      try { hit = p.matcher.test(subject); } catch { hit = false; }
      if (!hit) continue;
      matched.push({ match: p.match, action: p.action, reason: p.reason });
      actions.add(p.action);
      if (p.reason) reasons.push(p.reason);
    }
  }

  // Resolve to concrete settings. Precedence matters: `never_compress` must beat
  // a co-matching `aggressive`, or a policy written to protect a file could be
  // overridden by a broader convenience rule.
  let level = null;
  if (actions.has('never_compress')) level = 'conservative';
  else if (actions.has('preserve')) level = 'conservative';
  else if (actions.has('aggressive')) level = 'aggressive';
  else if (actions.has('adaptive')) level = 'adaptive';

  return {
    matched,
    actions,
    level,
    // `never_compress` and `preserve` both mean "do not be clever here"; only
    // never_compress additionally means "emit the raw text".
    compress: actions.has('never_compress') ? false : null,
    redact: actions.has('always_redact') ? true : null,
    persist: actions.has('never_persist') ? false : null,
    reasons,
  };
}

/**
 * Apply an evaluation to a resolved policy/input pair.
 *
 * Returns the adjustments to make. Kept separate from `evaluatePolicies` so the
 * decision is inspectable (`--explain`) without also being applied.
 */
function applyPolicies(evaluation, current = {}) {
  const out = {};
  if (!evaluation || !evaluation.matched.length) return out;

  if (evaluation.level && current.level == null) out.level = evaluation.level;
  // An explicit `--level` from the caller always wins over a policy: a human who
  // typed a flag outranks a config file.
  if (evaluation.persist === false) out.recoverable = false;
  if (evaluation.redact === true) out.redactSecrets = true;
  if (evaluation.compress === false) out.neverCompress = true;
  return out;
}

/** One-line summary for explain output. */
function describePolicies(evaluation) {
  if (!evaluation || !evaluation.matched.length) return 'no policy matched';
  return evaluation.matched
    .map((m) => `${m.match} -> ${m.action}${m.reason ? ` (${m.reason})` : ''}`)
    .join('; ');
}

module.exports = {
  ACTION_PRECEDENCE,
  VALID_ACTIONS,
  COMPRESSION_ACTIONS,
  compilePattern,
  normalizePolicies,
  evaluatePolicies,
  applyPolicies,
  describePolicies,
};
