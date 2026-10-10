'use strict';

/**
 * Generic fallback parser — the original filter logic, kept as a proper parser.
 * Powers `slimout <cmd>` (truncation path) and unknown tools via `slimout err`.
 */

const { REMEDIATION_RE } = require('./util');
const { notLarger } = require('./util');

const SUMMARY_RE = /\b\d+\s*(passed|passing|tests?\s+passed|failed|failing)\b/i;
const FAILURE_RE = /FAIL|Error|✗|✖|×|AssertionError|Expected:|Received:|❯|●\s|TIMEOUT|Timeout|not to be|toBe\(|toEqual\(|^[\s]*at\s.+:\d+:\d+|diff --git|^@@|^[+-]|"level"\s*:\s*"error"|failed to solve|^Caused by:/i;
const TOTALS_RE = /Test Files|Tests\s+\d|Suites:|Snapshots:|Time:/;
const MAX_LINES = 40;

// Set by applyStructural/pipeline as the document-level shape (diff/json/...).
// The generic parser cannot detect these itself: it sees only lines, and a diff
// or an NDJSON stream is recognisable as a whole, not line by line.
let documentShape = null;
function setDocumentShape(shape) { documentShape = shape || null; }

const name = 'generic';

const rules = [
  { re: FAILURE_RE, keep: true, reason: 'generic: failure/error line' },
  { re: TOTALS_RE, keep: true, reason: 'generic: totals/duration line' },
  { re: REMEDIATION_RE, keep: true, reason: 'generic: remediation hint' },
];

/**
 * Success-path summary.
 *
 * The generic parser must never emit `✓ passed (N lines suppressed)` for
 * arbitrary output. That branch is safe in a tool-specific parser, which knows
 * the tool's success output really is nothing but noise (`cargo build`, `tsc`
 * clean). Applied generically it destroys the two most common things a coding
 * agent asks for:
 *
 *   $ git diff   →  ✓ passed (27 lines suppressed)   # which lines changed?
 *   $ ls -R      →  ✓ passed (540 lines suppressed)  # what is here?
 *
 * so success output is summarised by SHAPE instead: a header stating the line
 * count, then head, tail and every line that carries information (a path, a
 * change, a diagnostic). Lossless shapes (diff/json) are delegated entirely to
 * the structural compressor, which can reduce them without losing anything.
 */
function successSummary(lines, opts) {
  const maxLines = (opts && opts.maxLines) || MAX_LINES;
  const shape = documentShape;
  const text = lines.join('\n');

  // A document we can reduce losslessly (diff/json/ndjson/xml/sarif) is not
  // summarised at all: the caller runs the structural compressor over these exact
  // lines next, and it keeps every change / record while collapsing only
  // unchanged context and repeats. Returning them untouched here is what hands
  // the document to the compressor in the right shape — returning empty (or a
  // summary line) before it ran is what threw the diff away.
  if (shape === 'diff' || shape === 'json' || shape === 'ndjson' || shape === 'xml' || shape === 'sarif') {
    return text;
  }

  // Success output carrying real summary lines: those lines ARE the answer, but
  // only when they actually report something.
  //
  // ALL of them are kept, not just the first. Test runners report several
  // distinct totals and each answers a different question: `Test Files  10
  // passed (10)` says nothing about `Tests  200 passed (200)`, and a reader
  // asked "how much actually ran" needs the second one. Keeping only the first
  // match dropped it and measurably failed the `exit_status` field-retention
  // gate (80% -> recovering) on `vitest-pass.log`.
  const summaries = lines.filter((l) => SUMMARY_RE.test(l) || TOTALS_RE.test(l));
  if (summaries.length) return summaries.map((l) => `✓ ${l.trim()}`).join('\n');

  if (lines.length <= maxLines) return text;

  // Keep the informative lines plus the head and tail of the remainder, so an
  // agent sees both the shape of the output and its ending.
  const headN = Math.max(3, Math.floor(maxLines / 2));
  const tailN = Math.max(2, Math.floor(maxLines / 4));
  const head = lines.slice(0, headN);
  const tail = lines.slice(-tailN);
  const middle = lines.slice(headN, lines.length - tailN);

  // Middle survivors are chosen by INFORMATION rather than position: among the
  // lines the head/tail did not already cover, keep the ones that carry a hard
  // subject fact (a path, a change, a diagnostic). An arbitrary prefix of the
  // middle would keep whatever happened to be there first — often decoration.
  const budget = Math.max(0, maxLines - headN - tailN);
  let informative = middle.slice(0, budget);
  try {
    const { collectSubjectFacts, SOFT_CATEGORIES } = require('../subject');
    const facts = collectSubjectFacts(middle.join('\n'));
    const hardValues = [];
    for (const [key, cat] of facts) {
      if (!SOFT_CATEGORIES.has(cat)) hardValues.push(key.slice(cat.length + 1));
    }
    if (hardValues.length) {
      informative = [];
      for (const l of middle) {
        if (informative.length >= budget) break;
        if (hardValues.some((v) => l.includes(v))) informative.push(l);
      }
    }
  } catch { /* subject extraction is optional; positional fallback stands */ }

  const droppedMiddle = middle.length - informative.length;
  const body = [
    ...head,
    ...(droppedMiddle > 0 ? [`… ${droppedMiddle} lines omitted …`] : []),
    ...informative,
    ...tail,
  ];
  return body.join('\n');
}

function filter(output, exitCode, opts) {
  const lines = output.split('\n').filter((l) => l.length > 0);
  if (exitCode === 0) {
    const emitted = successSummary(lines, opts);
    return { emitted: emitted == null ? '' : notLarger(output, emitted), parser: name, lines: (emitted || '').split('\n').length, rawLines: lines.length };
  }
  const matched = lines.filter((l) => FAILURE_RE.test(l) || REMEDIATION_RE.test(l));
  // Cap keeps head AND tail: a build can emit hundreds of repeated errors and
  // then one distinct final error — head-only capping dropped exactly that.
  const keptMatched = matched.length > MAX_LINES
    ? [...matched.slice(0, MAX_LINES - 10), ...matched.slice(-10)]
    : matched;
  const totals = lines.filter((l) => TOTALS_RE.test(l) && !matched.includes(l));
  // Ensure diff headers are kept even when capped by MAX_LINES
  const diffHeaders = lines.filter((l) => /^diff --git|^@@|^--- |^\+\+\+ /.test(l) && !matched.includes(l)).slice(0, 12);
  const kept = [...keptMatched, ...totals, ...diffHeaders];
  const emitted = kept.length ? kept.join('\n') : lines.slice(-15).join('\n');
  return { emitted, parser: name, lines: emitted.split('\n').length, rawLines: lines.length };
}

module.exports = { name, rules, filter, setDocumentShape };
