'use strict';

// Compression confidence: a deterministic [0..1] score for how much of the
// signal in raw output survived a filtering pass. Pure — no I/O, no clock.
// Two signals:
//   criticalCoverage — fraction of the top-K highest-scored raw lines
//                      (scoreLine from prioritize) present in emitted text
//   fieldRetention   — fraction of critical fields (filenames/paths,
//                      line:col refs, error codes) still findable in emitted

const { scoreLine } = require('./prioritize');
const { extractAllFields } = require('./fields');

// K for critical-line coverage.
const TOP_K = 15;

// K for the post-filter critical-line guarantee (append missing top lines).
const GUARANTEE_K = 10;

// Field categories whose loss makes output useless for an agent fixing code.
const CRITICAL_FIELD_IDS = ['filename', 'path', 'line_number', 'column', 'error_type'];

function rankedLines(rawText) {
  const lines = String(rawText == null ? '' : rawText).split('\n');
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) continue;
    const score = scoreLine(line);
    if (score > 0) out.push({ i, line, score });
  }
  // Highest semantic score first; ties keep original document order.
  out.sort((a, b) => b.score - a.score || a.i - b.i);
  return out;
}

function topCriticalLines(rawText, k = TOP_K) {
  return rankedLines(rawText).slice(0, k);
}

function emittedSet(emittedText) {
  return new Set(String(emittedText == null ? '' : emittedText).split('\n').map((l) => l.trim()));
}

function criticalCoverage(rawText, emittedText, k = TOP_K) {
  const have = emittedSet(emittedText);
  const top = topCriticalLines(rawText, k);
  if (!top.length) return 1;
  let found = 0;
  for (const c of top) if (have.has(c.line.trim())) found++;
  return found / top.length;
}

function fieldRetention(rawText, emittedText) {
  const emitted = String(emittedText == null ? '' : emittedText);
  let fields;
  try {
    fields = extractAllFields(String(rawText == null ? '' : rawText));
  } catch {
    return 1;
  }
  const values = [];
  for (const id of CRITICAL_FIELD_IDS) {
    const arr = fields[id];
    if (Array.isArray(arr)) for (const v of arr) values.push(v);
  }
  if (!values.length) return 1;
  let retained = 0;
  for (const v of values) if (emitted.includes(v)) retained++;
  return retained / values.length;
}

function computeConfidence({ rawText, emittedText, topK } = {}) {
  const cov = criticalCoverage(rawText, emittedText, topK || TOP_K);
  const ret = fieldRetention(rawText, emittedText);
  return {
    confidence: (cov + ret) / 2,
    details: { criticalCoverage: cov, fieldRetention: ret },
  };
}

// Top-K scored raw lines missing from emitted, capped at `k`, returned in
// original document order so appended context reads naturally.
function guaranteeCriticalLines(rawText, emittedText, k = GUARANTEE_K) {
  const have = emittedSet(emittedText);
  const seen = new Set();
  const picked = [];
  for (const c of rankedLines(rawText)) {
    if (picked.length >= k) break;
    const key = c.line.trim();
    if (have.has(key) || seen.has(key)) continue;
    seen.add(key);
    picked.push(c);
  }
  picked.sort((a, b) => a.i - b.i);
  return picked.map((c) => c.line);
}

function applyCriticalGuarantee(rawText, emittedText, k = GUARANTEE_K) {
  const extra = guaranteeCriticalLines(rawText, emittedText, k);
  if (!extra.length) return { text: emittedText, appended: [] };
  const base = emittedText ? String(emittedText).replace(/\n+$/, '') : '';
  return { text: base ? `${base}\n${extra.join('\n')}` : extra.join('\n'), appended: extra };
}

// Raw-output fallback policy defaults. Enabled by default with safe caps so a
// filtering pass that loses signal falls back to honest raw output.
const RAW_FALLBACK_DEFAULTS = { enabled: true, maxRawChars: 20000, minConfidence: 0.4, minReductionPct: 10 };

function resolveRawFallback(config) {
  const rf = config && typeof config.rawFallback === 'object' && config.rawFallback !== null ? config.rawFallback : {};
  const num = (v, dflt) => {
    const n = typeof v === 'number' ? v : parseFloat(v);
    return Number.isFinite(n) ? n : dflt;
  };
  return {
    enabled: rf.enabled !== undefined && rf.enabled !== null ? !!rf.enabled : RAW_FALLBACK_DEFAULTS.enabled,
    maxRawChars: Math.max(0, num(rf.maxRawChars, RAW_FALLBACK_DEFAULTS.maxRawChars)),
    minConfidence: Math.min(1, Math.max(0, num(rf.minConfidence, RAW_FALLBACK_DEFAULTS.minConfidence))),
    minReductionPct: Math.max(0, num(rf.minReductionPct, RAW_FALLBACK_DEFAULTS.minReductionPct)),
  };
}

function shouldFallbackToRaw({ reductionPct, confidence, rawChars, rawFallback }) {
  if (!rawFallback || !rawFallback.enabled) return false;
  if (!(Number.isFinite(rawChars) && rawChars > 0 && rawChars <= rawFallback.maxRawChars)) return false;
  return reductionPct < rawFallback.minReductionPct || confidence < rawFallback.minConfidence;
}

module.exports = {
  TOP_K,
  GUARANTEE_K,
  CRITICAL_FIELD_IDS,
  RAW_FALLBACK_DEFAULTS,
  rankedLines,
  topCriticalLines,
  criticalCoverage,
  fieldRetention,
  computeConfidence,
  guaranteeCriticalLines,
  applyCriticalGuarantee,
  resolveRawFallback,
  shouldFallbackToRaw,
};
