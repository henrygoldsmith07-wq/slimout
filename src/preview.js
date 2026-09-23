'use strict';

// slimout preview — dry compression report. Mirrors the `slimout err` pipeline
// (filter → structural → preservation → context → critical-line guarantee →
// confidence → redact → raw fallback) but is strictly read-only: it never
// records stats, never writes .slimout, never writes raw logs.
//
// NOTE: kept deliberately in lockstep with the err path in cli.js — if you
// change pipeline order here, change it there (and vice versa).

const fs = require('fs');
const { pickParser, PARSERS } = require('./parsers');
const { applyStructural } = require('./structural');
const { explainLines } = require('./explain');
const { redact } = require('./redact');
const {
  computeConfidence,
  applyCriticalGuarantee,
  resolveRawFallback,
  shouldFallbackToRaw,
} = require('./confidence');

function loadTokens() {
  try { return require('./tokens'); } catch {}
  return { countTokens: (s) => Math.round(String(s).length / 4), encodingName: () => 'chars/4' };
}

function pickPreviewParser(parserName, commandArgv, outputStripped) {
  if (parserName) {
    const key = parserName === 'next' ? 'nextBuild' : parserName;
    const p = PARSERS[key];
    if (!p) return null;
    return p;
  }
  return pickParser(commandArgv.length ? commandArgv : ['npm', 'test'], outputStripped);
}

function runPreview({ output, commandArgv = [], level = 'balanced', parserName = null, redactEnabled = true, config }) {
  const tokens = loadTokens();
  const rawFallback = resolveRawFallback(config);

  let outputStripped = String(output == null ? '' : output);
  try {
    const { stripAnsi, safeDecode } = require('./ansi');
    outputStripped = stripAnsi(safeDecode(outputStripped));
  } catch {}

  // Failure-mode semantics: previews of logs are previews of failures, so the
  // structural pass and causal-context expansion behave like a failed run.
  const exitCode = 1;

  const effectiveParser = pickPreviewParser(parserName, commandArgv, outputStripped);
  if (!effectiveParser) return { error: `unknown parser "${parserName}"`, availableParsers: Object.keys(PARSERS) };

  let preservationRules = [];
  try {
    const { loadPreservationRules } = require('./plugins');
    preservationRules = loadPreservationRules(process.cwd(), config);
  } catch {}

  let pluginParser = null;
  try {
    const { loadPlugins } = require('./plugins');
    for (const p of loadPlugins(process.cwd(), config)) {
      if (typeof p.detect === 'function' && p.detect(commandArgv.length ? commandArgv : ['stdin'], outputStripped)) { pluginParser = p; break; }
      if (!p.detect && p.name && outputStripped.includes(p.name)) { pluginParser = p; break; }
    }
  } catch {}

  const chosen = pluginParser || effectiveParser;
  const rules = (chosen.rules || []).concat(preservationRules.map((r) => ({ re: r.re, keep: r.keep, reason: r.reason })));

  let emitted;
  let adaptiveResult = null;
  try {
    if (level === 'adaptive') {
      // Same core algorithm as `slimout err`: the preview shows what would ship.
      const { filterAdaptive } = require('./adaptive');
      adaptiveResult = filterAdaptive({
        output: outputStripped, exitCode, parser: chosen,
        contextWindow: config.contextWindow, preservationRules,
        classifier: config.classifierDev,
      });
      emitted = adaptiveResult.output;
    } else {
      const maxLines = (config.parsers[chosen.name] && config.parsers[chosen.name].maxLines) || 60;
      emitted = chosen.filter(outputStripped, exitCode, { maxLines, contextWindow: config.contextWindow, preservationRules }).emitted;
    }
  } catch {
    emitted = outputStripped.split('\n').slice(-30).join('\n');
  }
  const effectiveLevel = adaptiveResult ? adaptiveResult.level : level;
  const failOpenInfo = adaptiveResult
    ? { failOpen: !!adaptiveResult.failOpen, failOpenReason: adaptiveResult.failOpenReason || null }
    : null;
  const classifierInfo = adaptiveResult && adaptiveResult.classifier
    ? adaptiveResult.classifier
    : null;

  const lines = emitted.split('\n').filter(Boolean);
  try {
    const structured = applyStructural(lines, outputStripped, config);
    if (structured && structured.length) emitted = structured.join('\n');
  } catch {}

  if (preservationRules.length) {
    try {
      const emittedSet = new Set(emitted.split('\n').map((l) => l.trim()));
      const missing = [];
      for (const r of preservationRules) {
        for (const line of outputStripped.split('\n')) if (r.re.test(line) && !emittedSet.has(line.trim())) missing.push(line);
      }
      if (missing.length) emitted = `${emitted}\n${missing.slice(0, 20).join('\n')}`;
    } catch {}
  }

  if (config.contextWindow > 0) {
    try {
      const { withContext } = require('./prioritize');
      const srcLines = outputStripped.split('\n');
      const emittedSet = new Set(emitted.split('\n').map((l) => l.trim()).filter(Boolean));
      const keepIdx = new Set();
      srcLines.forEach((l, i) => { if (emittedSet.has(l.trim())) keepIdx.add(i); });
      if (keepIdx.size) {
        const expanded = withContext(srcLines, keepIdx, config.contextWindow);
        if (expanded.length <= ((config.parsers[chosen.name] && config.parsers[chosen.name].maxLines) || 60) * 1.2) {
          emitted = expanded.map((i) => srcLines[i]).join('\n');
        }
      }
    } catch {}
  }

  // Critical-line guarantee BEFORE redaction/fallback so confidence reflects
  // the guaranteed state.
  try {
    emitted = applyCriticalGuarantee(outputStripped, emitted).text;
  } catch {}

  const conf = computeConfidence({ rawText: outputStripped, emittedText: emitted });

  const { text: redactedText, redactions } = redact(emitted, { enabled: redactEnabled });

  // Raw-output fallback simulation (same policy as the err path).
  const filteredChars = redactedText.length;
  const reductionPct = outputStripped.length ? Math.round((1 - filteredChars / outputStripped.length) * 100) : 0;
  const canFallback = shouldFallbackToRaw({
    reductionPct,
    confidence: conf.confidence,
    rawChars: outputStripped.length,
    rawFallback,
  });
  let finalText = redactedText;
  let fallbackUsed = false;
  let truncatedRaw = false;
  if (canFallback) {
    fallbackUsed = true;
    try {
      const { truncate } = require('./truncate');
      const { text: rawRedacted } = redact(outputStripped, { enabled: redactEnabled });
      const t = truncate(rawRedacted, config.truncate);
      finalText = t.emitted;
      truncatedRaw = !!t.truncated;
    } catch {
      // Redaction is a safety boundary. If fallback processing itself fails,
      // retain the already-redacted candidate rather than exposing raw input.
      finalText = redactedText;
      fallbackUsed = false;
    }
  }

  const rawTokens = tokens.countTokens(outputStripped);
  const emittedTokens = tokens.countTokens(finalText);

  // Kept samples + dropped reasons from the rule-based trace.
  const rawNonEmpty = outputStripped.split('\n').filter((l) => l.length > 0);
  let explained = [];
  try { explained = explainLines(rawNonEmpty, rules); } catch {}
  const droppedReasonsMap = new Map();
  for (const e of explained) {
    if (e.kept) continue;
    const reason = e.reason || 'dropped';
    droppedReasonsMap.set(reason, (droppedReasonsMap.get(reason) || 0) + 1);
  }
  const droppedReasons = [...droppedReasonsMap.entries()]
    .map(([reason, count]) => ({ reason, count }))
    .sort((a, b) => b.count - a.count || (a.reason < b.reason ? -1 : 1))
    .slice(0, 6);
  const keptSamples = finalText.split('\n').filter((l) => l.trim().length > 0).slice(0, 12);

  return {
    parser: chosen.name,
    level: ({conservative:'safe',aggressive:'maximum'}[effectiveLevel]||effectiveLevel),
    exitCode,
    source: 'preview',
    rawChars: outputStripped.length,
    emittedChars: finalText.length,
    rawTokens,
    emittedTokens,
    tokensSaved: Math.max(0, rawTokens - emittedTokens),
    tokenizer: tokens.encodingName ? tokens.encodingName() : 'chars/4',
    reductionPct,
    compression: {
      confidence: conf.confidence,
      criticalCoverage: conf.details.criticalCoverage,
      fieldRetention: conf.details.fieldRetention,
      fallbackUsed,
      level: ({conservative:'safe',aggressive:'maximum'}[effectiveLevel]||effectiveLevel),
      ...(failOpenInfo ? { adaptive: failOpenInfo } : {}),
      ...(classifierInfo ? { classifier: classifierInfo } : {}),
    },
    redactions,
    truncatedRaw,
    keptSamples,
    droppedReasons,
    output: finalText,
  };
}

module.exports = { runPreview };
