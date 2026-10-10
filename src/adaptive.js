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
const { subjectRetention, subjectVetoed, DEFAULT_SUBJECT_FLOOR } = require('./subject');

// ---------------------------------------------------------------------------
// Empirical risk policy (additive layer on top of the confidence ladder).
//
// After a rung clears its confidence bar, a trained model
// (src/lib/generated/riskModel.json, built by benchmark/train-risk-model.mjs)
// predicts P(information loss | features) from the RAW text. The rung is only
// accepted if that prediction sits inside the level's loss ceiling. Bands,
// per the user-facing policy:
//
//   predicted risk ≤ 0.1%  → aggressive allowed
//   ≤ 0.5%                 → balanced allowed
//   ≤ 2%                   → conservative allowed
//   above that             → minimal / passthrough only
//
// If the model file is missing or malformed the risk gate is silently inert
// and behavior is exactly the pre-risk confidence ladder (documented
// fallback). Ceilings can be overridden via `riskBands` in src/thresholds.json.
// ---------------------------------------------------------------------------

const DEFAULT_RISK_BANDS = { aggressive: 0.001, balanced: 0.005, conservative: 0.02 };

let _classifierConfig;
function loadClassifierConfig() {
  if (_classifierConfig !== undefined) return _classifierConfig;
  try {
    const { resolveClassifierConfig } = require('./classifier');
    const { loadConfig } = require('./config');
    const cfg = loadConfig(process.cwd()).config;
    _classifierConfig = resolveClassifierConfig(cfg);
  } catch {
    _classifierConfig = { enabled: false };
  }
  return _classifierConfig;
}


let _riskModel; // undefined = not yet tried; null = absent/malformed
function loadRiskModel(modelPath) {
  if (!modelPath && _riskModel !== undefined) return _riskModel;
  const file = modelPath || path.join(__dirname, 'lib', 'generated', 'riskModel.json');
  let m = null;
  try {
    const { loadModel } = require('./risk-model');
    m = loadModel(JSON.parse(fs.readFileSync(file, 'utf8')));
  } catch {}
  if (!modelPath) _riskModel = m;
  return m;
}

/** Risk ceilings for this call: thresholds.json `riskBands` override defaults. */
function riskCeilings(thresholds) {
  const rb = thresholds && thresholds.riskBands;
  if (
    rb &&
    typeof rb === 'object' &&
    [rb.aggressive, rb.balanced, rb.conservative].every((v) => typeof v === 'number' && Number.isFinite(v))
  ) {
    return { aggressive: rb.aggressive, balanced: rb.balanced, conservative: rb.conservative };
  }
  return DEFAULT_RISK_BANDS;
}

/**
 * Predict P(loss | features) for raw output under the given parser. Returns
 * null on any failure — feature extraction or prediction must never be able to
 * break filtering itself.
 */
/**
 * Predict P(loss | features) for raw output under the given parser. Returns
 * null on any failure — feature extraction or prediction must never be able to
 * break filtering itself.
 *
 * UNKNOWN-CONTENT GUARD: when more than half the non-empty lines match
 * nothing the machinery recognizes (no parser rule, no severity keyword, no
 * source-file mention), there is no measurable loss history for this profile —
 * the training labels are undefined there. Claiming safety would be a guess,
 * so the effective risk is treated as maximal and only passthrough survives.
 */
const UNKNOWN_CONTENT_PCT = 0.5;

/**
 * Parsers the learned risk model has NO training history for.
 *
 * `src/lib/generated/riskModel.json` was fitted on a corpus of build, test,
 * lint and log failures. The navigation parsers added here (search, listing,
 * diff, status) postdate it, so every one of them falls through the feature
 * encoder into the `generic` bucket — a bucket whose training examples were
 * unknown-tool FAILURE logs. The model then rates a correctly grouped `rg`
 * result as 7.3% loss risk and refuses every rung, and the agent gets 28,000
 * characters of unfiltered output.
 *
 * That is not a safety signal, it is an extrapolation across disjoint data. The
 * model already documents its own fallback for this situation ("if the artifact
 * is missing or malformed the risk gate is silently inert"); an input profile
 * the artifact has never seen belongs to the same category. So these parsers are
 * reported as unmeasurable, the gate goes inert for them, and the ladder falls
 * back to the confidence and subject-retention evidence it does have.
 *
 * This deliberately does NOT weaken the gate for parsers the model HAS trained
 * on. `vitest` with 800 passing lines must still be routed cautiously because
 * the model's history says so — see test/adaptive.test.js, "risk layer refuses
 * profiles with measured loss history but never loses needles".
 */
const PARSERS_WITHOUT_RISK_HISTORY = new Set(['search', 'listing', 'diff', 'status']);

function predictLossRisk(riskModel, rawText, parserName, exitCode, thresholds) {
  if (PARSERS_WITHOUT_RISK_HISTORY.has(parserName)) {
    return { p: 1, band: 'minimal', unmeasurable: true, noHistory: true };
  }
  try {
    const { extractionFeatures, toVector } = require('./features');
    const { predictRisk, riskBand } = require('./risk-model');
    const feats = extractionFeatures(rawText, { parserName, exitCode });
    if (feats.unknownLinePct > UNKNOWN_CONTENT_PCT) {
      return { p: 1, band: 'minimal', unmeasurable: true };
    }
    const p = predictRisk(riskModel, toVector(feats));
    return { p, band: riskBand(p, riskCeilings(thresholds)) };
  } catch {
    return null;
  }
}

// Most → least compressive. The walk order IS the policy: always try to
// compress harder first, and let measured evidence — not optimism — decide
// when to stop.
const LADDER = ['aggressive', 'balanced', 'conservative'];

// A refusal that says something was at risk of being lost, as opposed to one
// that says only "not understood" or "nothing cleared its bar".
const SAFETY_REFUSAL_RE = /loss risk|subject-fact retention|unaccounted|unmeasurable|silent loss|fail-open|emptied|filter threw/i;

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
  riskBands: DEFAULT_RISK_BANDS,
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
    riskBands: { ...(t.riskBands || DEFAULT_RISK_BANDS) },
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
  const riskBands = validRiskBands(parsed.riskBands)
    ? { aggressive: parsed.riskBands.aggressive, balanced: parsed.riskBands.balanced, conservative: parsed.riskBands.conservative }
    : { ...DEFAULT_RISK_BANDS };
  return {
    source: typeof parsed.source === 'string' ? parsed.source : 'unknown',
    accept: {
      aggressive: parsed.accept.aggressive,
      balanced: parsed.accept.balanced,
      conservative: parsed.accept.conservative,
    },
    passthroughBelow: parsed.passthroughBelow,
    riskBands,
    provenance: parsed.provenance || undefined,
  };
}

/** riskBands override: three finite numbers, ceilings non-decreasing down the ladder. */
function validRiskBands(rb) {
  if (!rb || typeof rb !== 'object') return false;
  const v = [rb.aggressive, rb.balanced, rb.conservative];
  if (!v.every((x) => typeof x === 'number' && Number.isFinite(x) && x >= 0 && x <= 1)) return false;
  return rb.aggressive <= rb.balanced && rb.balanced <= rb.conservative;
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

// Unfamiliar-format guard: an unrecognized parser gets a stiffer evidence
// requirement at every rung. Generic shapes are where silent information loss
// lives, so "probably fine" is not fine enough there.
const UNFAMILIAR_FORMAT_UPLIFT = 0.05;

function attemptAtLevel({ output, exitCode, parser, level, structural, contextWindow, preservationRules, maxLines, subjectFloor }) {
  const preset = LEVEL_PRESETS[level];
  let emitted;
  let filterError = null;
  try {
    const filtered = parser.filter(output, exitCode, {
      // A per-parser maxLines from config (`parsers.<name>.maxLines`) is a
      // user decision about that tool's verbosity and must survive adaptive
      // mode; previously the ladder always used its own preset, so the setting
      // was silently ignored whenever adaptive was active.
      maxLines: Number.isFinite(maxLines) && maxLines > 0 ? Math.round(maxLines) : preset.maxLines,
      contextWindow: contextWindow || 0,
      preservationRules,
    });
    emitted = String(filtered == null ? '' : filtered.emitted ?? '');
  } catch (e) {
    // A thrown parser is a candidate for fail-open, NOT a compression source:
    // the tail-30 text below exists only so confidence can still be measured
    // for reporting. The attempt is marked errored and can never be accepted.
    filterError = String((e && e.message) || e);
    emitted = output.split('\n').slice(-30).join('\n');
  }
  // Structural compression runs on success as well as failure — see the note in
  // src/pipeline.js. `git diff`, `git show -p`, JSON/NDJSON dumps and CI
  // annotations all exit 0, and the document-level compressors here are the only
  // thing that reduces them without losing a fact.
  if (structural) {
    try {
      const lines = emitted.split('\n').filter(Boolean);
      const structured = structural(lines, output);
      if (structured && structured.length) emitted = structured.join('\n');
    } catch {}
  }
  const conf = computeConfidence({ rawText: output, emittedText: emitted });
  const reductionPct = output.length ? 1 - emitted.length / output.length : 0;
  // Subject-fact retention is measured PER RUNG, against that rung's own output.
  //
  // It cannot live in the confidence score: `src/thresholds.json` was learned by
  // sweeping confidence alone, so folding a new term into it would silently
  // invalidate the artifact every adaptive decision rests on. So this is an
  // independent guard, evaluated over hard subject facts, whose only job is to
  // make wholesale collapse unrepresentable no matter how the ladder voted.
  //
  // The case it exists for: `git diff` and `ls -R` have no error-shaped lines,
  // so criticalCoverage and fieldRetention both return their empty-input value
  // and the confidence score is a perfect 1.00 — while the generic parser's
  // success branch had reduced the whole output to `✓ passed (N lines
  // suppressed)`. Here that scores 0.00 and the rung is refused.
  let subject = null;
  try { subject = subjectRetention(output, emitted); } catch { subject = null; }
  return {
    level,
    emitted,
    confidence: conf.confidence,
    criticalCoverage: conf.details.criticalCoverage,
    fieldRetention: conf.details.fieldRetention,
    subject,
    subjectVeto: subject ? subjectVetoed(subject, subjectFloor) : null,
    reductionPct,
    chars: emitted.length,
    filterError,
    emptiedGuard: output.trim().length > 0 && emitted.trim().length === 0,
  };
}

/**
 * Walk the ladder. Returns the accepted attempt, or a passthrough carrying
 * the raw text untouched.
 */
function applyPreservationGuarantee(rawText, emittedText, preservationRules) {
  if (!Array.isArray(preservationRules) || !preservationRules.length) return String(emittedText || '');
  let emitted = String(emittedText || '');
  const emittedSet = new Set(emitted.split('\n').map((line) => line.trim()).filter(Boolean));
  const missing = [];

  for (const line of String(rawText || '').split('\n')) {
    for (const rule of preservationRules) {
      if (!rule || rule.keep === false || !(rule.re instanceof RegExp)) continue;
      // Be robust to directly injected global/sticky regexes as well as the
      // stateless regexes produced by loadPreservationRules().
      rule.re.lastIndex = 0;
      const matched = rule.re.test(line);
      rule.re.lastIndex = 0;
      if (matched && !emittedSet.has(line.trim())) {
        missing.push(line);
        emittedSet.add(line.trim());
        break;
      }
    }
  }

  if (missing.length) emitted += (emitted ? '\n' : '') + missing.join('\n');
  return emitted;
}

function filterAdaptive(opts = {}) {
  const output = typeof opts.output === 'string' ? opts.output : '';
  const exitCode = typeof opts.exitCode === 'number' ? opts.exitCode : 1;
  const parser = opts.parser;
  const thresholds = opts.thresholds || loadThresholds();
  const empty = { output: '', level: 'passthrough', confidence: 1, reductionPct: 0, attempts: [], thresholdsUsed: thresholds };
  if (!output || !parser) return empty;

  const structural = opts.structural === undefined ? defaultStructural(parser) : opts.structural;
  // Risk gate is active only when a valid model is available. Callers can
  // inject one (opts.riskModel) or disable it explicitly (riskModel: null).
  const riskModel = 'riskModel' in opts ? opts.riskModel : loadRiskModel();
  const ceilings = riskCeilings(thresholds);
  let lastRisk = null;
  const attempts = [];
  // Fail-open rule 3: an unrecognized format NEVER receives maximum
  // compression. The aggressive rung exists for outputs whose structure we
  // know; 'generic' means we do not.
  const unfamiliar = parser.name === 'generic';
  const ladder = unfamiliar ? LADDER.filter((l) => l !== 'aggressive') : LADDER;
  // Independent of the learned confidence thresholds: an attempt that destroys
  // the output's subject cannot be accepted at ANY rung, however confident the
  // confidence score claims to be.
  const subjectFloor = Number.isFinite(opts.subjectFloor)
    ? opts.subjectFloor
    : DEFAULT_SUBJECT_FLOOR;
  for (const level of ladder) {
    const attempt = attemptAtLevel({
      output, exitCode, parser, level, structural,
      contextWindow: opts.contextWindow,
      preservationRules: opts.preservationRules,
      // Per-parser cap from config, so `parsers.<name>.maxLines` is honoured in
      // adaptive mode too rather than being replaced by the ladder preset.
      maxLines: opts.maxLines,
      subjectFloor,
    });
    // Fail-open uplift for unfamiliar formats (clamped only when applied).
    const floor = unfamiliar
      ? Math.min(1, thresholds.accept[level] + UNFAMILIAR_FORMAT_UPLIFT)
      : thresholds.accept[level];
    if (unfamiliar) attempt.unfamiliarFormat = true;
    attempt.threshold = floor;
    attempt.cushion = round3(attempt.confidence - floor);
    // Fail-open rule 1: a rung whose filter threw can never be accepted —
    // too much output beats silently trusting an error fallback.
    if (attempt.filterError) {
      attempt.accepted = false;
      attempt.vetoReason = `filter threw (${attempt.filterError}) → fail-open`;
    } else if (attempt.emptiedGuard) {
      // Fail-open rule 2: compression that empties non-empty output is loss,
      // whatever the confidence metrics say about unscored content.
      attempt.accepted = false;
      attempt.vetoReason = 'filter emptied non-empty output → fail-open';
    } else if (attempt.subjectVeto) {
      // Fail-open rule 4 (new): the rung threw away the output's subject.
      //
      // Placed BEFORE the confidence comparison on purpose. The confidence score
      // is exactly what goes wrong here — output with no error-shaped lines
      // scores a vacuous 1.00 — so gating on it first is how `git diff` reached
      // the agent as `✓ passed (27 lines suppressed)` at 96% reduction.
      attempt.accepted = false;
      attempt.vetoReason = `${attempt.subjectVeto} → ${level} refused`;
    } else {
      // Acceptance has TWO sufficient paths, and this is what makes the ladder
      // able to use parsers that reformulate rather than merely delete.
      //
      // The legacy path — confidence ≥ floor — measures whether specific raw
      // LINES survived. It cannot see a parser that rewrites a document into a
      // better shape: 400 `rg` hits grouped as "40 files, 10 matches each, lines
      // a-b" keeps every file and every line number while failing to reproduce
      // 400 verbatim lines, so it scored near zero and the correct 89%-reduction
      // compression was refused in favour of emitting all 28k characters.
      //
      // The subject path measures the thing an agent actually consumes: which
      // files matched, what changed, where the error is, which paths are dirty.
      //
      // Both paths clear the SAME bar. Subject retention is an alternative
      // measure of the same quantity, not an exemption from the threshold: an
      // operator who pins `aggressive: 1.01` to force conservatism still gets
      // passthrough, because nothing clears a bar above 1.
      const subjectComplete = attempt.subject && attempt.subject.measurable &&
        attempt.subject.hardCoverage >= floor;
      attempt.accepted = attempt.confidence >= floor || subjectComplete;
      if (attempt.accepted && subjectComplete && attempt.confidence < floor) {
        attempt.acceptedVia = 'subject-retention';
      }
    }
    if (attempt.accepted && riskModel) {
      const risk = predictLossRisk(riskModel, output, parser.name, exitCode, thresholds);
      if (risk) {
        const ceiling = ceilings[level];
        lastRisk = { p: round6(risk.p), band: risk.band };
        attempt.risk = { ...lastRisk, ceiling, unmeasurable: !!risk.unmeasurable || undefined };
        if (risk.p > ceiling) {
          // Override scope is deliberately narrow: ONLY when the model had no
          // evidence for this profile at all (`unmeasurable` — unrecognized
          // content, or a parser postdating the artifact). There is no prior to
          // defer to, so the direct subject measurement stands in.
          //
          // A model prediction WITH training evidence still wins. Overriding it
          // on the strength of "subject retention looked fine" would discard the
          // entire empirical risk layer for exactly the profiles it was built to
          // police — a large test log whose failure needles have been lost
          // before is refused at the top rungs by measurement, not by taste, and
          // that refusal must survive.
          const measured = attempt.subject && attempt.subject.measurable && !attempt.subjectVeto;
          if (risk.unmeasurable && measured) {
            attempt.riskOverridden =
              `${risk.noHistory ? 'no risk-model history for this parser' : 'unrecognized content'}` +
              ` → gate inert; accepted on measured subject retention ` +
              `${(attempt.subject.hardCoverage * 100).toFixed(0)}% (${attempt.subject.hardRetained}/${attempt.subject.hardTotal} hard facts)`;
          } else {
            attempt.accepted = false;
            attempt.vetoReason = risk.unmeasurable
              ? `content unrecognized (no measurable loss history) → ${level} refused`
              : `predicted loss risk ${(risk.p * 100).toFixed(3)}% exceeds ${level} ceiling ${(ceiling * 100).toFixed(2)}%`;
          }
        }
      }
    }
    attempts.push(attempt);
    if (attempt.accepted) {
      // Safety net for exotic learned configs: an acceptance that still sits
      // below the passthrough floor is not an acceptance.
      //
      // This guards against a threshold set so low that a rung with almost no
      // measurable retention clears it. It must not fire on a rung accepted
      // through the subject path, where the line-survival score is low BY
      // DESIGN (the parser reformats rather than copies) while every hard fact
      // was measured present — treating that as a contradiction discarded the
      // whole search parser and sent 28k characters to the agent unfiltered.
      if (attempt.acceptedVia !== 'subject-retention' && attempt.confidence < thresholds.passthroughBelow) break;
      return {
        output: attempt.emitted,
        level,
        confidence: attempt.confidence,
        criticalCoverage: attempt.criticalCoverage,
        fieldRetention: attempt.fieldRetention,
        subject: attempt.subject,
        reductionPct: attempt.reductionPct,
        attempts,
        thresholdsUsed: thresholds,
        failOpen: false,
        failOpenReason: null,
        risk: attempt.risk ? { p: attempt.risk.p, band: attempt.risk.band } : undefined,
        prior: opts.rawSignals !== false ? priorSignals({ parserName: parser.name, argvMatched: !!opts.argvMatched, rawText: output }) : undefined,
      };
    }
  }
  // No rung cleared its bar (confidence, risk, or a fail-open guard): the
  // honest result is the unfiltered truth. Always prefer too much output over
  // silently removed critical information.
  const riskVetoed = attempts.some((a) => a.vetoReason);
  const failOpenReasons = attempts.filter((a) => a.vetoReason && /fail-open/.test(a.vetoReason)).map((a) => a.vetoReason);
  // A subject veto is a distinct, and much more informative, reason to pass
  // through than "confidence below bar": it says the rung was refused because it
  // discarded what the output was ABOUT. Reporting it matters because the
  // confidence number in that situation is misleadingly high.
  const subjectVetoes = attempts
    .filter((a) => a.vetoReason && /subject-fact retention/.test(a.vetoReason))
    .map((a) => a.vetoReason);
  const bestSubject = attempts.reduce(
    (acc, a) => (!a.subject || !a.subject.measurable ? acc : Math.max(acc, a.subject.hardCoverage)),
    0
  );

  return {
    output,
    level: 'passthrough',
    confidence: null,
    criticalCoverage: null,
    fieldRetention: null,
    // Best subject retention any rung achieved. On a passthrough this is 1.0 by
    // construction (raw text is emitted), but reporting the best ATTEMPT's score
    // is what tells an operator why compression was refused.
    subject: attempts.length && attempts[0].subject ? attempts[0].subject : null,
    bestSubjectHardCoverage: bestSubject,
    reductionPct: 0,
    attempts,
    thresholdsUsed: thresholds,
    failOpen: true,
    // WHY we passed the raw text through, in two grades.
    //
    // `safety` means a rung was refused because compressing it was judged to
    // LOSE something: a filter threw, the output was emptied, the subject facts
    // were not retained, or the learned risk model predicted loss above its
    // ceiling. That is worth telling the agent: the size of the text in front of
    // it is a safety decision, and it is the only case where the agent should
    // read a large output as "this was protected", not "this tool was sloppy".
    //
    // `budget` means nothing was at risk — either no rung cleared its learned
    // bar, or the format is simply not recognized. `git log --oneline` lands
    // here: 50 commit lines, no facts to lose, no gate objecting to anything,
    // just a parser that has no rule for commit lists. Announcing that to an
    // agent every time it reads a git log would be noise, and noise teaches a
    // model to ignore the message when it matters.
    //
    // The distinction is therefore "was anything at risk", not "was anything
    // refused" — both grades involve a refusal.
    failOpenKind: attempts.some((a) => a.vetoReason && SAFETY_REFUSAL_RE.test(a.vetoReason))
      ? 'safety'
      : 'budget',
    failOpenReason: failOpenReasons.length
      ? failOpenReasons.join('; ')
      : subjectVetoes.length
        ? `${subjectVetoes[0]}${subjectVetoes.length > 1 ? ` (+${subjectVetoes.length - 1} more rung(s))` : ''} → pass through full output`
        : unfamiliar
          ? `unfamiliar format (generic parser) with confidence below uplifted bars → pass through full output`
          : null,
    risk: lastRisk ? { p: lastRisk.p, band: lastRisk.band } : undefined,
    reason: riskVetoed
      ? `${attempts.filter((a) => a.vetoReason).map((a) => a.vetoReason).join('; ')} → minimal/passthrough.`
      : `No level retained enough signal (best confidence ${attempts.length ? Math.max(...attempts.map((a) => a.confidence)).toFixed(2) : 'n/a'} < conservative floor ${thresholds.accept.conservative}${unfamiliar ? `, +${(UNFAMILIAR_FORMAT_UPLIFT * 100).toFixed(0)}pt unfamiliar-format uplift` : ''}).`,
    prior: opts.rawSignals !== false ? priorSignals({ parserName: parser.name, argvMatched: !!opts.argvMatched, rawText: output }) : undefined,
  };
}

async function filterAdaptiveAsync(opts = {}) {
  // The stable synchronous path deliberately performs no network I/O.
  // Run all local parser/risk/preservation logic first and only consider the
  // optional classifier after the honest local result is passthrough.
  const base = filterAdaptive({ ...opts, classifier: false });
  const output = typeof opts.output === 'string' ? opts.output : '';
  const parser = opts.parser;
  if (
    !output ||
    !parser ||
    parser.name !== 'generic' ||
    base.level !== 'passthrough' ||
    opts.classifier === false
  ) return base;

  let classifierDev;
  try {
    const { resolveClassifierConfig } = require('./classifier');
    classifierDev = resolveClassifierConfig(opts.classifier || loadClassifierConfig());
  } catch {
    return base;
  }
  if (!classifierDev || !classifierDev.enabled) {
    return classifierDev && classifierDev.requested
      ? { ...base, classifierConfig: { enabled: false, requested: true } }
      : base;
  }

  try {
    const { classifyAndCompress, withCriticalGuarantee } = require('./classifier');
    const classified = await classifyAndCompress(output, classifierDev);
    if (!classified) return { ...base, classifierConfig: { enabled: true } };

    const criticalGuaranteed = withCriticalGuarantee(output, classified.emitted);
    const guaranteed = applyPreservationGuarantee(output, criticalGuaranteed, opts.preservationRules);
    const conf = computeConfidence({ rawText: output, emittedText: guaranteed });
    const thresholds = base.thresholdsUsed || opts.thresholds || loadThresholds();
    if (
      !guaranteed.trim() ||
      conf.confidence < thresholds.passthroughBelow
    ) {
      return { ...base, classifierConfig: { enabled: true } };
    }

    return {
      ...base,
      output: guaranteed,
      level: 'classifier-dev',
      confidence: conf.confidence,
      criticalCoverage: conf.details.criticalCoverage,
      fieldRetention: conf.details.fieldRetention,
      reductionPct: output.length ? 1 - guaranteed.length / output.length : 0,
      failOpen: false,
      failOpenReason: null,
      reason: 'classifier.dev fallback engaged on unrecognized output; preservation checks re-applied.',
      classifierConfig: { enabled: true },
      classifier: {
        enabled: true,
        source: 'classifier-dev',
        classification: classified.classification,
      },
    };
  } catch {
    return { ...base, classifierConfig: { enabled: true } };
  }
}

// Curated parsers emit their own final form; the generic line-level structural
// passes are skipped for them (see the note in src/structural.js).
const CURATED_PARSERS = new Set(['search', 'listing', 'diff', 'status']);

let _structural = undefined;
function defaultStructural(parser) {
  if (!parser || !CURATED_PARSERS.has(parser.name)) {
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
  try {
    const { applyStructural } = require('./structural');
    return (lines, original) => applyStructural(lines, original, {
      structural: { json: true, diff: true, stack: true, dedup: true, ndjson: true, xml: true, sarif: true, annotations: true, skipLinePasses: true },
    });
  } catch {
    return null;
  }
}

function round3(x) {
  return Math.round(x * 1000) / 1000;
}

function round6(x) {
  return Math.round(x * 1e6) / 1e6;
}

/** One-line human explanation of a filterAdaptive result. */
function explainAdaptive(result) {
  if (!result) return '';
  const t = result.thresholdsUsed;
  const walked = (result.attempts || [])
    .map((a) => `${a.level}: conf ${a.confidence.toFixed(2)} vs ${a.threshold.toFixed(2)} → ${a.accepted ? 'accepted' : 'rejected'}${a.vetoReason ? ' (risk)' : ''}`)
    .join('; ');
  const risk = result.risk ? ` — risk ${(result.risk.p * 100).toFixed(3)}% (${result.risk.band} band)` : '';
  if (result.level === 'classifier-dev') {
    const c = result.classifier && result.classifier.classification;
    const detail = c ? ` (kept ${c.kept}/${c.totalLines} lines, ${c.criticalKept} critical, ${c.unknownKept} unknown-preserved)` : '';
    return `classifier-dev — ${detail} [${walked}]${risk}`;
  }
  if (result.level === 'passthrough') {
    return `passthrough — ${result.reason || 'below floor'} [${walked}]${risk}`;
  }
  return `${result.level} — confidence ${Number(result.confidence).toFixed(2)} cleared ${Number(result.attempts.find((a) => a.level === result.level).threshold).toFixed(2)} (source: ${t.source})${risk} [${walked}]`;
}

module.exports = {
  LADDER,
  LEVEL_PRESETS,
  DEFAULT_THRESHOLDS,
  DEFAULT_RISK_BANDS,
  DEFAULT_SUBJECT_FLOOR,
  UNFAMILIAR_FORMAT_UPLIFT,
  loadThresholds,
  validateThresholds,
  loadRiskModel,
  riskCeilings,
  priorSignals,
  attemptAtLevel,
  applyPreservationGuarantee,
  filterAdaptive,
  filterAdaptiveAsync,
  explainAdaptive,
  loadClassifierConfig,
};
