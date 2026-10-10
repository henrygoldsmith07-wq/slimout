'use strict';

// Lightweight OTel/metrics hook: if OTEL_EXPORTER_OTLP_ENDPOINT or SLIMOUT_OTEL is set,
// emit a span-like JSON line to stderr or to a file. No deps, never blocks.

const fs = require('fs');
const path = require('path');

function emitMetrics({ cwd, parser, rawChars, emittedChars, tokensSaved, durationMs, exitCode, config, result }) {
  const enabled = !!(process.env.OTEL_EXPORTER_OTLP_ENDPOINT || process.env.SLIMOUT_OTEL || (config && config.otel && config.otel.enabled));
  if (!enabled) return;
  // The size attributes alone cannot answer the question an operator actually
  // has about a compression tool: "did this reduce, and was the reduction safe?"
  // A 98% reduction that dropped the failing assertion and a 98% reduction that
  // dropped 800 passing rows are indistinguishable in rawChars/emittedChars.
  //
  // These attributes carry the decision and its evidence, so a dashboard can
  // alert on the unsafe case (low subject retention, or a safety fail-open)
  // rather than on size alone.
  const ad = (result && result.adaptiveDetail) || {};
  const conf = (result && result.confidence) || {};
  const subj = (result && result.subject) || null;
  const attributes = {
    'slimout.parser': parser,
    'slimout.rawChars': rawChars,
    'slimout.emittedChars': emittedChars,
    'slimout.tokensSaved': tokensSaved,
    'slimout.durationMs': durationMs,
    'slimout.exitCode': exitCode,
    'slimout.reductionPct': rawChars ? Math.round((1 - emittedChars / rawChars) * 100) : 0,
    'slimout.aggressiveness': (config && config.aggressiveness) || 'balanced',
  };

  if (ad.level) attributes['slimout.level'] = ad.level;
  if (conf.confidence != null) {
    attributes['slimout.confidence'] = conf.confidence;
    // The distinction that matters most: a 1.00 with nothing to measure is not
    // a good result, it is an absent one. Emitting both without this flag lets a
    // dashboard average a vacuous certainty in with a real one.
    attributes['slimout.confidenceMeasurable'] = conf.measurable === false ? false : true;
  }
  if (subj && subj.measurable) {
    attributes['slimout.subjectHardCoverage'] = subj.hardCoverage;
    attributes['slimout.subjectHardRetained'] = subj.hardRetained;
    attributes['slimout.subjectHardTotal'] = subj.hardTotal;
    // Coverage on its own is not the number to alert on. A `kubectl get -o json`
    // array capped to 21 records behind `… 180 items omitted …` measures 0.11 and
    // is entirely correct; the same 0.11 with nothing declared is silent loss.
    // An alert keyed on coverage alone fires constantly on correct behaviour and
    // is therefore an alert nobody keeps. `unaccounted` is the signal: it is zero
    // for every disclosed reduction and non-zero only when facts vanished without
    // the output saying so.
    if (subj.silentLoss != null) attributes['slimout.subjectSilentLoss'] = subj.silentLoss;
    if (subj.silentMissing != null) attributes['slimout.subjectUnaccounted'] = subj.silentMissing;
    if (subj.disclosed != null) attributes['slimout.subjectDeclaredOmissions'] = subj.disclosed;
  }
  // What the BEST attempt managed, which on a safety refusal is the opposite of
  // the figure above: the emitted text is the raw passthrough so its coverage is
  // 1.0, while the rungs that were refused were losing most of the output. Only
  // this pair shows that a compression was declined for a reason.
  if (ad.bestSubjectHardCoverage != null) {
    attributes['slimout.subjectBestAttemptCoverage'] = ad.bestSubjectHardCoverage;
  }
  if (ad.failOpen) {
    attributes['slimout.failOpen'] = true;
    attributes['slimout.failOpenKind'] = ad.failOpenKind || 'unspecified';
  } else if (ad.failOpen === false) {
    attributes['slimout.failOpen'] = false;
  }
  if (result && result.fallbackUsed) attributes['slimout.fallbackUsed'] = true;

  const payload = {
    name: 'slimout.filter',
    timestamp: new Date().toISOString(),
    attributes,
  };
  const dest = (config && config.otel && config.otel.file) || process.env.SLIMOUT_OTEL_FILE;
  const line = JSON.stringify(payload);
  if (dest) {
    try { fs.mkdirSync(path.dirname(path.resolve(cwd, dest)), { recursive: true }); fs.appendFileSync(path.resolve(cwd, dest), line + '\n'); } catch {}
  } else {
    // OTLP stub: write to stderr so collectors can scrape; do not write to stdout (that's for filtered output)
    try { process.stderr.write(`[slimout:otel] ${line}\n`); } catch {}
  }
}

module.exports = { emitMetrics };
