'use strict';

// ---------------------------------------------------------------------------
// Feature extraction for the empirical risk model (src/risk-model.js).
//
// Pure: text in, numbers out. No I/O, no clock; the same input always yields
// the same vector, which is what makes training reproducible and the runtime
// decision auditable.
//
// The vector feeds a hand-rolled logistic regression that predicts
// P(information loss | features) — see README "Empirical risk policy".
// ---------------------------------------------------------------------------

const { extractAllFields } = require('./fields');
const { scoreLine, SEVERITY } = require('./prioritize');

// Tool families. One-hot encoded; anything unmapped lands on 'generic'.
const TOOL_FAMILIES = [
  'js-test', 'tsc', 'linter', 'pkg-mgr', 'compiler-test', 'infra', 'git', 'generic',
];

// parserName → family. Names not listed here (plugins, future parsers) fall
// back to 'generic' rather than guessing.
const FAMILY_BY_PARSER = {
  vitest: 'js-test',
  jest: 'js-test',
  mocha: 'js-test',
  nodeTest: 'js-test',
  'node-test': 'js-test',
  'npm-test': 'js-test',
  tsc: 'tsc',
  eslint: 'linter',
  ruff: 'linter',
  mypy: 'linter',
  'npm-install': 'pkg-mgr',
  pm: 'pkg-mgr',
  npm: 'pkg-mgr',
  cargo: 'compiler-test',
  gotest: 'compiler-test',
  go: 'compiler-test',
  maven: 'compiler-test',
  gradle: 'compiler-test',
  dotnet: 'compiler-test',
  javac: 'compiler-test',
  pytest: 'compiler-test',
  nextBuild: 'compiler-test',
  next: 'compiler-test',
  'npm-build': 'pkg-mgr',
  docker: 'infra',
  k8s: 'infra',
  terraform: 'infra',
  gha: 'infra',
  git: 'git',
  generic: 'generic',
};

const STRUCTURAL_TYPES = ['json', 'xml', 'sarif', 'diff', 'ndjson', 'stack', 'annotations', 'none'];

const STACK_LINE_RE = /^\s*at\s+/;
const ERROR_WORD_RE = /\b(error|fail(?:ed)?|exception|panic|assertion)\b/i;
const WARNING_RE = /warning/i;
// Any mention of a source/config file marks a line as tool vocabulary, even
// when no parser rule or severity keyword fires (e.g. vitest ✓ passing lines).
const CODE_FILE_MENTION_RE = /[\w./\\-]+\.(?:ts|tsx|js|jsx|mjs|cjs|py|rs|go|java|kt|cs|fs|vb|tf|yaml|yml|json|toml|xml)\b/i;

/** Family for a parser name; unknown names are honestly 'generic'. */
function toolFamily(parserName) {
  const key = String(parserName == null ? 'generic' : parserName);
  return FAMILY_BY_PARSER[key] || 'generic';
}

/**
 * parserConfidence — DOCUMENTED APPROXIMATION.
 *
 * The probe-confidence path (priorSignals + computeConfidence in adaptive.js)
 * measures a *post-filter* attempt: it needs the parser's filtered emission,
 * which makes it neither cheap nor side-effect-free inside a pure feature
 * extractor. We approximate instead with parserKnown ∈ {0,1} scaled by how
 * much of the text the parser's own rules recognize:
 *
 *   parserConfidence = parserKnown * (1 - unknownLinePct)
 *
 * 1.0 for a known parser facing fully-recognized output, 0.0 for a generic
 * parser staring at unrecognizable text. The stronger post-filter evidence is
 * exactly what the ladder already measures downstream; this scalar only has
 * to be a correlated prior for the risk model.
 */

/**
 * Fraction of non-empty lines matched by NO rule of the chosen parser (0..1).
 *
 * DOCUMENTED CHOICE: parser.rules list the lines a parser KEEPS ON FAILURE,
 * so passing-noise lines (✓ cases) match no rule even for logs the parser
 * knows perfectly — rules alone cannot tell "known tool, quiet section" from
 * alien text. A line therefore also counts as recognized when either the
 * shared semantic scorer (prioritize.scoreLine) ranks it above noise or it
 * mentions any source/config file — both are vocabulary every tool's output
 * shares. Truly alien text matches none of the three. An empty input yields 0.
 */
function unknownLineFraction(text, lines, parserName) {
  const nonEmpty = lines.filter((l) => l.trim());
  if (!nonEmpty.length) return 0;
  let rules = null;
  try {
    const { PARSERS } = require('./parsers');
    const p = PARSERS[String(parserName == null ? 'generic' : parserName)];
    rules = Array.isArray(p && p.rules) ? p.rules : null;
  } catch {}
  const known = (line) => {
    if (rules && rules.some((r) => r && r.re instanceof RegExp && r.re.test(line))) return true;
    if (scoreLine(line) > SEVERITY.noise) return true;
    return CODE_FILE_MENTION_RE.test(line);
  };
  let unknown = 0;
  for (const line of nonEmpty) if (!known(line)) unknown++;
  return unknown / nonEmpty.length;
}

/**
 * Extract the risk-model feature object from raw tool output.
 *
 * @param {string} rawText
 * @param {{parserName?: string, exitCode?: number, structuralType?: string}} opts
 */
function extractionFeatures(rawText, opts = {}) {
  const text = rawText == null ? '' : String(rawText);
  const parserName = opts.parserName == null ? 'generic' : String(opts.parserName);
  const exitCode = typeof opts.exitCode === 'number' ? opts.exitCode : 1;
  const structuralType = STRUCTURAL_TYPES.includes(opts.structuralType)
    ? opts.structuralType
    : 'none';

  const lines = text.split('\n');
  const family = toolFamily(parserName);
  const unknownLinePct = unknownLineFraction(text, lines, parserName);
  const parserKnown = parserName !== 'generic' ? 1 : 0;

  let criticalFieldCount = 0;
  try {
    const fields = extractAllFields(text);
    for (const id of Object.keys(fields)) {
      if (Array.isArray(fields[id])) criticalFieldCount += fields[id].length;
    }
  } catch {}

  let warningHits = 0;
  let stackDepth = 0;
  let errorCount = 0;
  for (const line of lines) {
    if (WARNING_RE.test(line)) warningHits++;
    if (STACK_LINE_RE.test(line)) stackDepth++;
    if (ERROR_WORD_RE.test(line)) errorCount++;
  }

  return {
    parserConfidence: Math.min(1, Math.max(0, parserKnown * (1 - unknownLinePct))),
    criticalFieldCount,
    sizeLog10: Math.log10(Math.max(Buffer.byteLength(text, 'utf8'), 1)),
    lineCountLog10: Math.log10(Math.max(lines.length, 1)),
    stackDepth,
    errorCount,
    unknownLinePct,
    warningDensity: lines.length ? warningHits / lines.length : 0,
    toolFamily: family,
    exitCodeBucket: exitCode === 0 ? 'zero' : exitCode === 1 ? 'one' : 'other',
    structuralType,
  };
}

/** Deterministic vector layout. Position i of a vector corresponds to FEATURE_ORDER[i]. */
const FEATURE_ORDER = [
  'parserConfidence',
  'criticalFieldCount',
  'sizeLog10',
  'lineCountLog10',
  'stackDepth',
  'errorCount',
  'unknownLinePct',
  'warningDensity',
  ...TOOL_FAMILIES.map((f) => `fam_${f.replace(/[^a-z]+/gi, '_')}`),
  'exit_zero',
  'exit_one',
  'exit_other',
  ...STRUCTURAL_TYPES.map((s) => `struct_${s}`),
];

/**
 * Feature object → numeric vector following FEATURE_ORDER.
 *
 * Unbounded count features (criticalFieldCount, stackDepth, errorCount) are
 * log1p-squashed in the VECTOR: a single corpus file with tens of thousands
 * of field matches otherwise owns the standardization statistics and every
 * mid-size log looks like an outlier. The feature OBJECT keeps raw counts;
 * only the model-facing encoding compresses the tail. Documented in README.
 */
function toVector(features) {
  const f = features || {};
  const squash = (v) => Math.log1p(Math.max(0, v));
  const byName = {
    parserConfidence: f.parserConfidence || 0,
    criticalFieldCount: squash(f.criticalFieldCount),
    sizeLog10: f.sizeLog10 || 0,
    lineCountLog10: f.lineCountLog10 || 0,
    stackDepth: squash(f.stackDepth),
    errorCount: squash(f.errorCount),
    unknownLinePct: f.unknownLinePct || 0,
    warningDensity: f.warningDensity || 0,
  };
  for (const fam of TOOL_FAMILIES) {
    const col = `fam_${fam.replace(/[^a-z]+/gi, '_')}`;
    byName[col] = f.toolFamily === fam ? 1 : 0;
  }
  byName.exit_zero = f.exitCodeBucket === 'zero' ? 1 : 0;
  byName.exit_one = f.exitCodeBucket === 'one' ? 1 : 0;
  byName.exit_other = f.exitCodeBucket === 'other' ? 1 : 0;
  for (const s of STRUCTURAL_TYPES) {
    byName[`struct_${s}`] = f.structuralType === s ? 1 : 0;
  }
  return FEATURE_ORDER.map((name) => {
    const v = byName[name];
    return Number.isFinite(v) ? v : 0;
  });
}

module.exports = {
  TOOL_FAMILIES,
  STRUCTURAL_TYPES,
  FEATURE_ORDER,
  toolFamily,
  extractionFeatures,
  toVector,
};
