'use strict';

/**
 * Vitest/Jest-aware parser.
 * Success: keep only the summary + duration.
 * Failure: keep FAIL headers, assertion lines, stack frames, and the totals/duration,
 *          discard passing noise. Preserve every critical-info line (fails, errors, stacks, totals).
 */

const { capHeadTail } = require('./util');

const SUMMARY_RE = /(?:Test Files|Tests|Suites|Snapshots|Duration|Time)[^:\n]*:?[^\\n]*\d+[^\\n]*/i;
const SUMMARY_LINE_RE = /^\s*(?:Test Files|Tests|Suites|Snapshots|Duration|Time|Start at|Coverage)\b/i;
const FAIL_HEADER_RE = /^\s*FAIL\b|^\s*×\s|^\s*✕\s|^\s*✖\s|^FAIL\s/i;
const ERROR_RE = /AssertionError|Expected|Received|Error:|TypeError|ReferenceError|FAIL|ERR_[A-Z_]+|❯|●\s|not to be|toBe\(|toEqual\(|TIMEOUT|Timeout/i;
const STACK_RE = /^\s*at\s.+:\d+:\d+|^\s*❯\s|node_modules\/vitest|src\/.+:\d+/;
const DURATION_RE = /Duration|Time:/i;

const MAX_LINES = 60;

const name = 'vitest';

const rules = [
  { re: FAIL_HEADER_RE, keep: true, reason: 'vitest: FAIL header' },
  { re: ERROR_RE, keep: true, reason: 'vitest: assertion/error line' },
  { re: STACK_RE, keep: true, reason: 'vitest: stack frame' },
  { re: SUMMARY_LINE_RE, keep: true, reason: 'vitest: summary/duration line' },
];

function successLines(lines) {
  const kept = [];
  for (const l of lines) {
    if (SUMMARY_LINE_RE.test(l) || DURATION_RE.test(l)) kept.push(l);
  }
  if (kept.length) return kept;
  const summary = lines.find((l) => /passed|passing/i.test(l));
  if (summary) return [summary.trim()];
  return [`✓ passed (${lines.length} lines suppressed)`];
}

// A per-test status row: `     × should render simple output 13ms`.
const CASE_ROW_RE = /^\s*[×✕✖✗]\s+(.+?)(?:\s+[\d.]+m?s)?\s*$/;
// A failure header: `FAIL  |main| src/helper/dev/index.test.ts > showRoutes() > should render simple output`.
const FAIL_HEADER_LINE_RE = /^\s*FAIL\b.*$/;
// Vitest reports each failure TWICE — once as a per-test row carrying the
// duration, once as a FAIL header carrying file and suite path. The last `>`
// segment of the header is the same test name the row shows.
const failTail = (line) => {
  // Strip a per-test marker so the row form and the header form are comparable.
  const bare = line.replace(/^\s*[×✕✖✗]\s+/, '');
  const i = bare.lastIndexOf('>');
  const tail = (i === -1 ? bare : bare.slice(i + 1)).trim();
  return tail.replace(/\s+[\d.]+m?s\s*$/, '').trim();
};

/**
 * Merge each per-test status row into the FAIL header that names the same test.
 *
 * Both lines are information, and dropping either loses something:
 *   - the row has the duration and the marker that identifies it visually,
 *   - the header has the file and suite path that makes the name actionable.
 *
 * Kept separately they also compete for the line budget — on a real captured log
 * (`vitest-hono-test.log`) `capHeadTail` was spending the budget on the row form
 * and truncating header form away, or the reverse, and `failed_test_name`
 * retention measured 50% on a log where every failing test WAS named.
 *
 * Merging keeps both representations, verbatim, on one line. It also frees the
 * budget, so more distinct failures survive.
 *
 * BUT it only earns its keep under budget pressure. When the kept set already
 * fits inside the line budget, nothing would have been dropped, and appending
 * the row to every header just makes the output LONGER — measured at -12% on a
 * run of 30 failures, where the agent paid for 30 extra lines and got nothing
 * for them. So the merge is applied only when `capHeadTail` would otherwise have
 * to truncate.
 */
function mergeCaseRows(kept, maxLines) {
  // No pressure, no need to fold: keep the cheaper representation of each fact.
  if (kept.length <= maxLines) return kept;
  const headers = [];
  const rows = [];
  for (const l of kept) {
    if (FAIL_HEADER_LINE_RE.test(l)) headers.push(l);
    else if (CASE_ROW_RE.test(l)) rows.push(l);
  }
  if (!headers.length || !rows.length) return kept;

  const consumed = new Set();
  const mergedHeaders = headers.map((h) => {
    const tail = failTail(h);
    if (!tail) return h;
    const row = rows.find((r, idx) => !consumed.has(idx) && failTail(r) === tail);
    if (!row) return h;
    consumed.add(rows.indexOf(row));
    return `${h}  [${row.trim()}]`;
  });

  const out = [];
  for (const l of kept) {
    if (CASE_ROW_RE.test(l) && consumed.has(rows.indexOf(l))) continue;
    if (FAIL_HEADER_LINE_RE.test(l)) out.push(mergedHeaders[headers.indexOf(l)]);
    else out.push(l);
  }
  return out;
}

function failureLines(lines, maxLines = MAX_LINES) {
  const kept = [];
  for (const l of lines) {
    if (FAIL_HEADER_RE.test(l) || ERROR_RE.test(l) || STACK_RE.test(l) || SUMMARY_LINE_RE.test(l)) {
      kept.push(l);
    }
  }
  // Merge first when the budget would force truncation, so the rows that would
  // have been dropped are folded into headers that survive — then cap.
  if (kept.length) return capHeadTail(mergeCaseRows(kept, maxLines), maxLines);
  return lines.slice(-Math.min(20, maxLines));
}

function filter(output, exitCode, opts = {}) {
  const maxLines = opts.maxLines ?? MAX_LINES;
  const lines = output.split('\n').filter((l) => l.length > 0);
  if (exitCode === 0) {
    const emitted = successLines(lines).join('\n');
    return { emitted, parser: name, lines: emitted.split('\n').length, rawLines: lines.length };
  }
  let emitted = failureLines(lines, maxLines).join('\n') || lines.slice(-Math.min(20, maxLines)).join('\n');
  // Same invariant the reformatting parsers carry: a parser must never hand back
  // more than it was given. On a short failure log every kept line is already in
  // the input, so any framing this parser adds is pure cost.
  if (emitted.length > output.length) emitted = output;
  return { emitted, parser: name, lines: emitted.split('\n').length, rawLines: lines.length };
}

module.exports = { name, rules, filter, successLines, failureLines, MAX_LINES };
