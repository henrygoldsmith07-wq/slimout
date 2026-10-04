'use strict';

/**
 * Failure information: the structured objects a compression pass exists to
 * protect.
 *
 * Line scoring is a heuristic — it can and does drop a failed test name whose
 * line looks like progress output, or a summary line that carries the exit
 * status. This module makes the important fields explicit:
 *
 *   extractFailureInfo(output, exitCode, parserName)
 *     -> {
 *          exitCode, summary, statusLines,
 *          failures: [{
 *            testName, errorType, message,
 *            expected, actual,
 *            sourceLocation, relevantFrames
 *          }]
 *        }
 *
 * Recognised shapes: vitest/jest (×, ✕, FAIL path > test), pytest
 * (FAILED test::name - Error), go (--- FAIL: Name), mocha (1) suite: test),
 * tsc (file:line:col - error TSnnnn: msg), cargo (error[Ennnn] + --> loc),
 * and a generic fallback for anything carrying an error type on a
 * failure-grade line.
 *
 *   applyFailureGuarantee(rawText, emittedText)
 *     -> { text, appended, missing }
 *
 * The guarantee is the enforcement half: every raw field instance the
 * benchmark grades as critical (failed test names, error types, exit-status
 * evidence, expected/actual values) must be findable in the emitted text.
 * When the filter dropped one, the exact original line is appended — verbatim,
 * never re-rendered, so substring-level retention checks and humans both see
 * the same text the tool produced. Supporting fields (stack frames, source
 * paths, root cause, remediation) are guaranteed to a smaller budget.
 *
 * The guarantee only ever ADDS lines. It runs after every other preservation
 * stage, so nothing it adds can be removed downstream, and it is bounded so a
 * pathological log degrades to recoverability references rather than an
 * uncompressed echo.
 */

const { extractAllFields } = require('./fields');

// Fields whose every unique value must survive. These are the gates the
// retention benchmark enforces and the fields an agent cannot fix a failure
// without.
const CRITICAL_FIELDS = [
  'failed_test_name',
  'error_type',
  'exit_status',
  'expected_value',
  'actual_value',
];

// Worth keeping, but bounded: a 500-frame stack or a path on every passing
// line must not turn the guarantee into a raw echo. Recoverability references
// cover whatever the budget cuts.
const SUPPORTING_FIELDS = [
  'root_cause',
  'remediation',
  'stack_frame',
  'filename',
  'path',
  'line_number',
  'column',
  'positional_ref',
  'command',
];

const DEFAULTS = {
  enabled: true,
  criticalBudget: 200,   // appended lines across CRITICAL_FIELDS
  supportingBudget: 40,  // appended lines across SUPPORTING_FIELDS
};

function resolveFailurePolicy(config) {
  const f = (config && config.failureGuarantee) || {};
  const num = (v, d) => {
    const n = typeof v === 'number' ? v : parseFloat(v);
    return Number.isFinite(n) ? n : d;
  };
  return {
    enabled: f.enabled === undefined || f.enabled === null ? DEFAULTS.enabled : !!f.enabled,
    criticalBudget: Math.max(0, Math.round(num(f.criticalBudget, DEFAULTS.criticalBudget))),
    supportingBudget: Math.max(0, Math.round(num(f.supportingBudget, DEFAULTS.supportingBudget))),
  };
}

// --------------------------------------------------------------------------
// structured extraction
// --------------------------------------------------------------------------

const SOURCE_REF_RE = /(?:[A-Za-z]:)?[^\s:()]+\.[A-Za-z]{1,5}:\d+(?::\d+)?/;

function firstMatch(re, s) {
  const m = re.exec(s);
  return m ? m[0] : null;
}

function framesOf(lines) {
  const frames = [];
  for (const l of lines) {
    const t = l.trim();
    if (/^\s*at\s.+:\d+:\d+|^\s*❯\s|^\s*at\s.+\(.+:\d+:\d+\)|^\s*File ".+", line \d+/.test(l)) {
      frames.push(t.slice(0, 300));
      if (frames.length >= 8) break;
    }
  }
  return frames;
}

/**
 * Split the output into failure sections. Each recognised framework groups its
 * failure detail under a header line; everything until the next header (or a
 * summary line) belongs to that failure.
 */
function failureSections(output) {
  const lines = String(output == null ? '' : output).split('\n');
  const sections = [];
  let current = null;
  const headerRe = /^\s*(?:FAIL|✕|×|✖)\s+(?:.*?>\s*)?(.+?)\s*(?:\d+(?:\.\d+)?m?s)?\s*$|^\s*--- FAIL:\s*(.+?)\s*\(|^\s*FAILED\s+(\S+)\s+-\s+(.*)$|^\s*\d+\)\s+(.+)$/;
  const summaryRe = /^\s*(?:Test Files|Tests|Suites|Snapshots|Duration|Time|Start at|Coverage|PASS|failed|passed)\b/i;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const m = headerRe.exec(line);
    if (m) {
      if (current) sections.push(current);
      const testName = (m[1] || m[2] || m[3] || m[5] || '').trim();
      current = {
        testName: testName || null,
        headerLine: i,
        lines: [line],
        inlineMessage: m[4] ? m[4].trim() : null,
      };
      continue;
    }
    if (current) {
      if (summaryRe.test(line) && current.lines.length > 1) {
        sections.push(current);
        current = null;
        continue;
      }
      current.lines.push(line);
    }
  }
  if (current) sections.push(current);
  return sections;
}

function sectionRecord(section) {
  const text = section.lines.join('\n');
  const rec = {
    testName: section.testName,
    errorType: null,
    message: section.inlineMessage || null,
    expected: null,
    actual: null,
    sourceLocation: null,
    relevantFrames: [],
  };

  const err = /(AssertionError|TypeError|ReferenceError|SyntaxError|RangeError|Error|error TS\d+|error\[E\d+\]|error CS\d{4}|F\d{3}|E\d{4})\b[:\s]*/.exec(text);
  if (err) {
    rec.errorType = err[1];
    if (!rec.message) {
      const after = text.slice(err.index + err[0].length).split('\n')[0];
      rec.message = after.trim().slice(0, 400) || null;
    }
  }
  const exp = /(?:Expected|-\s*expected)[^\n]*?:?\s*([^\n]*)/i.exec(text);
  if (exp) rec.expected = exp[0].trim().slice(0, 400);
  const act = /(?:Received|-\s*received|\+\s*received)[^\n]*?:?\s*([^\n]*)/i.exec(text);
  if (act) rec.actual = act[0].trim().slice(0, 400);

  const loc = SOURCE_REF_RE.exec(text);
  if (loc) rec.sourceLocation = loc[0];
  rec.relevantFrames = framesOf(section.lines);
  return rec;
}

/**
 * Recognise the failure blocks in raw output and return the structured view.
 * Best-effort by contract: unrecognised formats yield fewer fields, never an
 * error, and the guarantee below protects the raw text regardless.
 */
function extractFailureInfo(output, exitCode = 1, parserName = null) {
  const raw = String(output == null ? '' : output);
  const lines = raw.split('\n');

  const statusLines = [];
  const statusRe = /(?:^|\s)(?:Tests?\s+\d+\s+(?:failed|passed)|Passed!\s*-\s*Failed:\s*\d+|Failed!\s*-\s*Failed:\s*\d+|exit code \d+|BUILD (?:FAILURE|FAILED|SUCCESS)|Process completed with exit code \d+)/i;
  for (const l of lines) {
    if (statusRe.test(l)) {
      statusLines.push(l.trim().slice(0, 300));
      if (statusLines.length >= 3) break;
    }
  }

  const failures = [];
  for (const section of failureSections(raw)) {
    const rec = sectionRecord(section);
    if (rec.testName || rec.errorType) failures.push(rec);
    if (failures.length >= 25) break;
  }

  // A non-zero exit with no recognised failure still deserves an explicit
  // record — the "command failed without an obvious error keyword" case.
  if (!failures.length && exitCode !== 0) {
    const tail = lines.filter((l) => l.trim()).slice(-3);
    failures.push({
      testName: null,
      errorType: null,
      message: tail.join(' | ').slice(0, 400) || null,
      expected: null,
      actual: null,
      sourceLocation: firstMatch(SOURCE_REF_RE, raw),
      relevantFrames: framesOf(lines.slice(-20)),
    });
  }

  const summary = exitCode === 0
    ? (statusLines[0] || 'passed')
    : (failures.filter((f) => f.testName).length
      ? `${failures.filter((f) => f.testName).length} test(s) failed`
      : `command failed (exit ${exitCode})`);

  return {
    exitCode,
    parser: parserName || null,
    summary,
    statusLines,
    failures,
  };
}

// --------------------------------------------------------------------------
// guarantee enforcement
// --------------------------------------------------------------------------

/**
 * Append any critical/supporting field value the filter dropped, as the exact
 * raw line that carried it.
 *
 * Presence is decided by SET DIFFERENCE over the extractor's own output —
 * extracting the fields from the emitted text and comparing value sets — not
 * by one substring scan per value. The substring form is quadratic in the
 * number of field values (thousands of filenames in a large log × the emitted
 * length) and is exactly the trap this codebase has had to remove before.
 * A value the extractor finds in the emitted text is provably present; a value
 * it does not find may still be present as a substring, in which case we
 * append one redundant line — the fail-open direction, bounded by the budget.
 *
 * Order of appended lines follows the raw document, so the addition reads
 * naturally next to what survived. Duplicate source lines are appended once.
 */
function applyFailureGuarantee(rawText, emittedText, opts = {}) {
  const policy = resolveFailurePolicy(opts.config);
  const raw = String(rawText == null ? '' : rawText);
  const emitted = String(emittedText == null ? '' : emittedText);
  if (!policy.enabled || !raw) {
    return { text: emitted, appended: [], missing: [] };
  }

  let rawFields;
  try { rawFields = extractAllFields(raw); } catch {
    return { text: emitted, appended: [], missing: [] };
  }
  let emittedFields;
  try { emittedFields = extractAllFields(emitted); } catch { emittedFields = {}; }

  // Line-start offsets for carrier-line lookup by char position.
  const rawLines = raw.split('\n');
  const lineStarts = [0];
  for (let i = raw.indexOf('\n'); i !== -1; i = raw.indexOf('\n', i + 1)) lineStarts.push(i + 1);
  const lineAt = (pos) => {
    let lo = 0;
    let hi = lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (lineStarts[mid] <= pos) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  };

  const needed = new Map(); // line index -> raw line
  const missingByField = {};
  const addField = (id, budget) => {
    const values = rawFields[id];
    if (!Array.isArray(values) || !values.length) return budget;
    const have = new Set(emittedFields[id] || []);
    for (const v of values) {
      if (have.has(v)) continue;
      if (budget <= 0) {
        (missingByField[id] = missingByField[id] || []).push(v);
        continue;
      }
      const pos = raw.indexOf(v);
      if (pos < 0) continue;
      const idx = lineAt(pos);
      if (needed.has(idx)) continue;
      needed.set(idx, rawLines[idx]);
      budget--;
    }
    return budget;
  };

  let criticalBudget = policy.criticalBudget;
  for (const id of CRITICAL_FIELDS) criticalBudget = addField(id, criticalBudget);
  let supportingBudget = policy.supportingBudget;
  for (const id of SUPPORTING_FIELDS) supportingBudget = addField(id, supportingBudget);

  if (!needed.size) return { text: emitted, appended: [], missing: missingByField };

  const byLine = [...needed.keys()].sort((a, b) => a - b);
  const appended = byLine.map((idx) => needed.get(idx));

  const base = emitted ? emitted.replace(/\n+$/, '') : '';
  return {
    text: base ? `${base}\n${appended.join('\n')}` : appended.join('\n'),
    appended,
    missing: missingByField,
  };
}

module.exports = {
  CRITICAL_FIELDS,
  SUPPORTING_FIELDS,
  DEFAULTS,
  resolveFailurePolicy,
  extractFailureInfo,
  failureSections,
  applyFailureGuarantee,
};
