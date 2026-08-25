'use strict';

// ---------------------------------------------------------------------------
// Adaptive compression — the core algorithm.
//
// Design principle: compress as much as the evidence says is safe.
//
// conservative / balanced / aggressive stop being three products the user must
// choose between. Every call walks a ladder from most to least compressive,
// measuring each attempt with the same evidence machinery the benchmarks are
// graded on (criticalCoverage + fieldRetention from src/confidence.js), and
// accepts the first rung whose measured confidence clears that rung's
// threshold. Unknown structure lands on the conservative rung by measurement,
// not by guesswork; output whose signal cannot be retained even gently is
// passed through raw, because a filter that loses the line an agent needed is
// more expensive than no filter at all.
//
//   aggressive    confidence ≥ accept.aggressive      (≈ known format, fields intact)
//   balanced      confidence ≥ accept.balanced        (partially recognised)
//   conservative  confidence ≥ accept.conservative      (unknown structure)
//   passthrough   below passthroughBelow              (possible information loss)
//
// The thresholds are NOT hand-picked. `benchmark/thresholds.js` sweeps
// candidate thresholds across the paired corpus + fixture set under a
// zero-critical-loss constraint and commits the winners to
// `src/thresholds.json`; this module loads that file at runtime and falls
// back to documented defaults only when it is missing or malformed.
//
// Pure. No clock, no randomness; the same input always yields the same trace.
// ---------------------------------------------------------------------------

const fs = require('fs');
const path = require('path');
const { computeConfidence } = require('./confidence');

// Most → least compressive. The walk order IS the policy: always try to
// compress harder first, and let measured evidence — not optimism — decide
// when to stop.
const LADDER = ['aggressive', 'balanced', 'conservative'];

// Per-level filter budgets. Same numbers the levels harness (benchmark/
// levels.js) and the paired benchmark test against, so what ships is what
// was measured.
const LEVEL_PRESETS = {
  aggressive: { headLines: 12, tailLines: 3, maxLines: 25 },
  balanced: { headLines: 20, tailLines: 5, maxLines: 60 },
  conservative: { headLines: 30, tailLines: 10, maxLines: 80 },
};

// Fallback thresholds, used only when no valid learned file exists. These are
// the values the design doc example uses; the learner normally replaces them.
const DEFAULT_THRESHOLDS = {
  source: 'defaults',
  accept: { aggressive: 0.99, balanced: 0.82, conservative: 0.55 },
  passthroughBelow: 0.2,
};

let _cached = null;

/**
 * Load learned thresholds. Validating here rather than trusting the file:
 * a corrupted or hand-edited artifact must degrade to honest defaults, not
 * to whatever numbers happen to be in it.
 */
function loadThresholds(thresholdsPath) {
  if (!thresholdsPath && _cached) return _cached;
  const file = thresholdsPath || path.join(__dirname, 'thresholds.json');
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    const t = clone(DEFAULT_THRESHOLDS);
    if (!thresholdsPath) _cached = t;
    return t;
  }
  const t = validateThresholds(parsed);
  if (!thresholdsPath) _cached = t;
  return t;
}

function clone(t) {
  return {
    source: t.source,
    accept: { ...t.accept },
    passthroughBelow: t.passthroughBelow,
    provenance: t.provenance || undefined,
  };
}

/** Shape/range/order validation; returns defaults-shaped object on any violation. */
function validateThresholds(parsed) {
  const ok =
    parsed &&
    typeof parsed === 'object' &&
    parsed.accept &&
    inUnit(parsed.accept.aggressive) &&
    inUnit(parsed.accept.balanced) &&
    inUnit(parsed.accept.conservative) &&
    inUnit(parsed.passthroughBelow) &&
    parsed.accept.aggressive >= parsed.accept.balanced &&
    parsed.accept.balanced >= parsed.accept.conservative &&
    parsed.accept.conservative >= parsed.passthroughBelow;
  if (!ok) return clone(DEFAULT_THRESHOLDS);
  return {
    source: typeof parsed.source === 'string' ? parsed.source : 'unknown',
    accept: {
      aggressive: parsed.accept.aggressive,
      balanced: parsed.accept.balanced,
      conservative: parsed.accept.conservative,
    },
    passthroughBelow: parsed.passthroughBelow,
    provenance: parsed.provenance || undefined,
  };
}

function inUnit(v) {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1;
}

/**
 * Cheap pre-filter signals about the INPUT (no filtering performed).
 * Reported for explainability; the ladder itself runs on post-filter
 * measurements, which are strictly stronger evidence.
 */
function priorSignals({ parserName, argvMatched, rawText }) {
  const text = String(rawText == null ? '' : rawText);
  let criticalLines = 0;
  try {
    const { rankedLines } = require('./confidence');
    criticalLines = rankedLines(text).length;
  } catch {}
  let criticalFields = 0;
  try {
    const { extractAllFields } = require('./fields');
    const f = extractAllFields(text);
    for (const id of ['filename', 'path', 'line_number', 'column', 'error_type']) {
      if (Array.isArray(f[id])) criticalFields += f[id].length;
    }
  } catch {}
  return {
    formatKnown: !!parserName && parserName !== 'generic',
    argvMatched: !!argvMatched,
    criticalLines,
    criticalFields,
  };
}

function attemptAtLevel({ output, exitCode, parser, level, structural, contextWindow, preservationRules }) {
  const preset = LEVEL_PRESETS[level];
  let emitted;
  try {
    const filtered = parser.filter(output, exitCode, {
      maxLines: preset.maxLines,
      contextWindow: contextWindow || 0,
      preservationRules,
    });
    emitted = String(filtered == null ? '' : filtered.emitted ?? '');
  } catch {
    emitted = output.split('\n').slice(-30).join('\n');
  }
  if (exitCode !== 0 && structural) {
    try {
      const lines = emitted.split('\n').filter(Boolean);
      const structured = structural(lines, output);
      if (structured && structured.length) emitted = structured.join('\n');
    } catch {}
  }
  const conf = computeConfidence({ rawText: output, emittedText: emitted });
  const reductionPct = output.length ? 1 - emitted.length / output.length : 0;
  return {
    level,
    emitted,
    confidence: conf.confidence,
    criticalCoverage: conf.details.criticalCoverage,
    fieldRetention: conf.details.fieldRetention,
    reductionPct,
    chars: emitted.length,
  };
}

/**
 * Walk the ladder. Returns the accepted attempt, or a passthrough carrying
 * the raw text untouched.
 */
function filterAdaptive(opts = {}) {
  const output = typeof opts.output === 'string' ? opts.output : '';
  const exitCode = typeof opts.exitCode === 'number' ? opts.exitCode : 1;
  const parser = opts.parser;
  const thresholds = opts.thresholds || loadThresholds();
  const empty = { output: '', level: 'passthrough', confidence: 1, reductionPct: 0, attempts: [], thresholdsUsed: thresholds };
  if (!output || !parser) return empty;

  const structural = opts.structural === undefined ? defaultStructural() : opts.structural;
  const attempts = [];
  for (const level of LADDER) {
    const attempt = attemptAtLevel({
      output, exitCode, parser, level, structural,
      contextWindow: opts.contextWindow,
      preservationRules: opts.preservationRules,
    });
    const floor = thresholds.accept[level];
    attempt.threshold = floor;
    attempt.cushion = round3(attempt.confidence - floor);
    attempt.accepted = attempt.confidence >= floor;
    attempts.push(attempt);
    if (attempt.accepted) {
      // Safety net for exotic learned configs: an acceptance that still sits
      // below the passthrough floor is not an acceptance.
      if (attempt.confidence < thresholds.passthroughBelow) break;
      return {
        output: attempt.emitted,
        level,
        confidence: attempt.confidence,
        criticalCoverage: attempt.criticalCoverage,
        fieldRetention: attempt.fieldRetention,
        reductionPct: attempt.reductionPct,
        attempts,
        thresholdsUsed: thresholds,
        prior: opts.rawSignals !== false ? priorSignals({ parserName: parser.name, argvMatched: !!opts.argvMatched, rawText: output }) : undefined,
      };
    }
  }
  // No rung cleared its bar: the honest result is the unfiltered truth.
  return {
    output,
    level: 'passthrough',
    confidence: null,
    criticalCoverage: null,
    fieldRetention: null,
    reductionPct: 0,
    attempts,
    thresholdsUsed: thresholds,
    reason: `No level retained enough signal (best confidence ${attempts.length ? Math.max(...attempts.map((a) => a.confidence)).toFixed(2) : 'n/a'} < conservative floor ${thresholds.accept.conservative}).`,
    prior: opts.rawSignals !== false ? priorSignals({ parserName: parser.name, argvMatched: !!opts.argvMatched, rawText: output }) : undefined,
  };
}

let _structural = undefined;
function defaultStructural() {
  if (_structural !== undefined) return _structural;
  try {
    const { applyStructural } = require('./structural');
    _structural = (lines, original) => applyStructural(lines, original, {
      structural: { json: true, diff: true, stack: true, dedup: true, ndjson: true, xml: true, sarif: true, annotations: true },
    });
  } catch {
    _structural = null;
  }
  return _structural;
}

function round3(x) {
  return Math.round(x * 1000) / 1000;
}

/** One-line human explanation of a filterAdaptive result. */
function explainAdaptive(result) {
  if (!result) return '';
  const t = result.thresholdsUsed;
  const walked = (result.attempts || [])
    .map((a) => `${a.level}: conf ${a.confidence.toFixed(2)} vs ${a.threshold.toFixed(2)} → ${a.accepted ? 'accepted' : 'rejected'}`)
    .join('; ');
  if (result.level === 'passthrough') {
    return `passthrough — ${result.reason || 'below floor'} [${walked}]`;
  }
  return `${result.level} — confidence ${Number(result.confidence).toFixed(2)} cleared ${Number(result.attempts.find((a) => a.level === result.level).threshold).toFixed(2)} (source: ${t.source}) [${walked}]`;
}

module.exports = {
  LADDER,
  LEVEL_PRESETS,
  DEFAULT_THRESHOLDS,
  loadThresholds,
  validateThresholds,
  priorSignals,
  attemptAtLevel,
  filterAdaptive,
  explainAdaptive,
};
