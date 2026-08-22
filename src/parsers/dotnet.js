'use strict';

/**
 * .NET toolchain parser (dotnet build / dotnet test / msbuild / vstest).
 * Failure: keep file(line,col) diagnostics with CS/MSB codes, `Build FAILED.`
 * summary, test-runner failure summaries (xunit/VSTest/NUnit), assertion
 * messages and USER stack frames; collapse `at System.`/`at Microsoft.`
 * framework frames into a count line.
 * Success: one-line summary from `Build succeeded.` / the test result line.
 */

const { splitLines, tailFallback, result, REMEDIATION_RE, ROOT_CAUSE_RE, capHeadTail } = require('./util');

const DIAG_RE = /\(\d+,\d+\):\s*(?:error|warning)\s+[A-Z]+\d+/i;
const MSBUILD_CODE_RE = /:\s+(?:error|warning)\s+MSB\d+/i;
const BUILD_STATUS_RE = /^Build (?:FAILED|succeeded(?: with warnings)?\.)/;
const WARN_ERR_COUNT_RE = /^\s*\d+\s+(?:Warning|Error)s?\s*$/;
const TEST_SUMMARY_RE = /^(?:Failed|Passed|Skipped)!?\s*-\s*Failed:\s*\d+/i;
const TEST_CASE_FAIL_RE = /^\s{2}Failed\s+\S+/;
const ASSERTION_RE = /^\s*(?:Error Message|Stack Trace):|^\s*(?:Expected|Actual):|Assert(?:ion)?\./i;
const STACK_MARKER_RE = /^\s*(?:Error Message|Stack Trace|Standard Output Messages):/i;
const FRAME_RE = /^\s+at\s+/;
const FRAMEWORK_FRAME_RE = /^\s*at\s+(System\.|Microsoft\.)/;
const PROGRESS_RE = /\d+%\s*\|/;

const MAX_LINES = 60;

const name = 'dotnet';

const rules = [
  { re: DIAG_RE, keep: true, reason: 'dotnet: file(line,col) diagnostic' },
  { re: MSBUILD_CODE_RE, keep: true, reason: 'dotnet: MSBuild MSB code' },
  { re: BUILD_STATUS_RE, keep: true, reason: 'dotnet: build status' },
  { re: TEST_SUMMARY_RE, keep: true, reason: 'dotnet: test summary' },
  { re: ASSERTION_RE, keep: true, reason: 'dotnet: assertion message' },
  { re: /^\s+at\s+/, keep: true, reason: 'dotnet: stack frame (framework frames count-collapsed)' },
];

function isUserFrame(l) {
  return FRAME_RE.test(l) && !FRAMEWORK_FRAME_RE.test(l);
}

// Count-collapse runs of framework frames (compressStack style)
function collapseFrameworkFrames(lines) {
  const out = [];
  let dropped = 0;
  for (const l of lines) {
    if (FRAMEWORK_FRAME_RE.test(l)) { dropped++; continue; }
    if (dropped) { out.push(`  … ${dropped} framework frame(s) omitted …`); dropped = 0; }
    out.push(l);
  }
  if (dropped) out.push(`  … ${dropped} framework frame(s) omitted …`);
  return out;
}

function filter(output, exitCode, opts = {}) {
  const maxLines = opts.maxLines ?? MAX_LINES;
  const lines = splitLines(output);
  if (exitCode === 0) {
    const summary = lines.find((l) => TEST_SUMMARY_RE.test(l)) || lines.find((l) => BUILD_STATUS_RE.test(l));
    const emitted = summary ? summary.trim() : `✓ dotnet — ok (${lines.length} lines suppressed)`;
    return result(emitted, name, lines.length);
  }
  const kept = lines.filter((l) => (
    DIAG_RE.test(l)
    || MSBUILD_CODE_RE.test(l)
    || BUILD_STATUS_RE.test(l)
    || WARN_ERR_COUNT_RE.test(l)
    || TEST_SUMMARY_RE.test(l)
    || TEST_CASE_FAIL_RE.test(l)
    || ASSERTION_RE.test(l)
    || STACK_MARKER_RE.test(l)
    || FRAME_RE.test(l)
    || REMEDIATION_RE.test(l)
    || ROOT_CAUSE_RE.test(l)
  ));
  // Drop progress-bar churn before capping — never a diagnostic.
  const useful = kept.filter((l) => !PROGRESS_RE.test(l));
  const keptCapped = capHeadTail(useful.length ? useful : kept, maxLines);
  const collapsed = collapseFrameworkFrames(keptCapped);
  const emitted = tailFallback(collapsed, lines, 30).join('\n');
  return result(emitted, name, lines.length);
}

module.exports = { name, rules, filter, MAX_LINES };
