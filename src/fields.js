'use strict';

// Extractors for information-retention benchmark.
// Each extractor returns array of strings found in raw output (unique).
// Retention measures whether each raw field instance survives filtering.
//
// HARDENING RULE: every extractor derives its matches from the single declared
// `re` below. The old copy-pasted inline regexes drifted (extract dropped
// `E\d{4}`, `FAIL\b`, `- "..."` and `✖ … warning` variants that `re` declared,
// so benchmarked retention overstated what filtering actually preserved).
// Post-filters (internal-frame exclusion, length caps) are applied ON TOP of
// the shared match, never instead of it.

const FILENAME_RE = /\b[\w./\\-]+\.(?:ts|tsx|js|jsx|mjs|cjs|py|rs|go|java|kt|cs|fs|vb|tf|yaml|yml|json|toml)\b/gi;
const PATH_RE = /(?:^|\s)(?:\.{1,2}\/|\/|src\/|tests?\/|[A-Za-z]:\\|\\|\/home\/|\/workspace\/)[\w./\\-]+\.(?:ts|tsx|js|jsx|py|rs|go|java|kt|cs|fs|vb|tf)/gi;
const LINE_NUMBER_RE = /:\d+(?::\d+)?/g;
const COLUMN_RE = /:\d+:\d+/g;
// Visual-Studio style `file(line,col)` positional refs incl. drive letters
// and UNC targets: `C:\src\App.cs(12,34)`, `\\server\share\Foo.fs(3,4)`.
const POSITIONAL_REF_RE = /(?:[A-Za-z]:)?[^\s():]*\.\w+\(\d+,\d+\)/g;
const ERROR_TYPE_RE = /error TS\d+|error\[E\d+\]|error CS\d{4}|AssertionError|TypeError|ReferenceError|F\d{3}|E\d{3}|E\d{4}|BUILD (?:FAILURE|FAILED)|CrashLoopBackOff|ImagePullBackOff|Error:|FAIL\b/gi;
const FAILED_TEST_NAME_RE = /FAIL\s+.*|FAILED\s+.*|--- FAIL:.*|✕\s+.*|×\s+.*/g;
const EXPECTED_VALUE_RE = /Expected:\s*.*|-\s*".*".*,|E\s+assert.*==|Expected\s+.*to equal/gi;
const ACTUAL_VALUE_RE = /Received:\s*.*|\+\s*".*".*,|E\s+assert \d+ ==/gi;
// Stack-frame shapes: JS/TS `at f (f.ts:1:2)`, Java `at f.Foo.bar(Foo.java:42)`,
// .NET `at Foo.Bar() in C:\src\File.cs:line 42`, Python `File "f.py", line 9`,
// vitest `❯ src/f.ts:1:2`.
const STACK_FRAME_RE = /at\s+.*:\d+:\d+|at\s+.*\.java:\d+\)|at\s+.*in\s+\S+:line \d+|File ".*", line \d+|❯\s+.*:\d+:\d+/g;
// Frames intentionally collapsed by structural.compressStack are excluded from
// RAW extraction too — collapsing them must not count as information loss.
const INTERNAL_FRAME_FILTER = /node:internal|node_modules[\\/]|at\s+(?:System\.|Microsoft\.|jdk\.internal\.reflect\.|org\.apache\.maven\.surefire\.|org\.springframework\.|org\.aspectj\.)/i;
const EXIT_STATUS_RE = /exit code \d+|BUILD (?:FAILURE|FAILED|SUCCESS)|Process completed|Tests?\s+\d+ (?:failed|passed)|Failed! - Failed: \d+|Passed! - Failed: \d+/gi;
const COMMAND_RE = /npm (?:test|run|ci)|yarn|pnpm|cargo test|go test|pytest|tsc|eslint|gradle|mvn|dotnet build|dotnet test|javac|docker|kubectl|terraform/gi;
const WARNING_TYPE_RE = /warning:\s*.*|WARN.*|Warning\s+.*|✖.*warning/gi;
const ROOT_CAUSE_FIELD_RE = /Caused by:.*|note:.*|help:.*|Fix the.*|Try:.*/gi;
const REMEDIATION_FIELD_RE = /Fix.*|--force|--legacy-peer-deps|--fix|Try.*|help:.*|hint:.*/gi;

function uniqMatches(text, re, map = (s) => s.trim()) {
  const m = text.match(re);
  return m ? [...new Set(m.map(map))] : [];
}

const FIELD_DEFS = [
  {
    id: 'filename',
    label: 'filename',
    re: FILENAME_RE,
    extract(text) { return uniqMatches(text, this.re); }
  },
  {
    id: 'path',
    label: 'path',
    re: PATH_RE,
    extract(text) { return uniqMatches(text, this.re); }
  },
  {
    id: 'line_number',
    label: 'line number',
    re: LINE_NUMBER_RE,
    extract(text) { return uniqMatches(text, this.re, (s) => s); }
  },
  {
    id: 'column',
    label: 'column',
    re: COLUMN_RE,
    extract(text) { return uniqMatches(text, this.re, (s) => s); }
  },
  {
    id: 'positional_ref',
    label: 'VS-style positional ref',
    re: POSITIONAL_REF_RE,
    extract(text) { return uniqMatches(text, this.re); }
  },
  {
    id: 'error_type',
    label: 'error type',
    re: ERROR_TYPE_RE,
    extract(text) { return uniqMatches(text, this.re); }
  },
  {
    id: 'failed_test_name',
    label: 'failed test name',
    re: FAILED_TEST_NAME_RE,
    extract(text) {
      return uniqMatches(text, this.re).filter((s) => s.length < 200);
    }
  },
  {
    id: 'expected_value',
    label: 'expected value',
    re: EXPECTED_VALUE_RE,
    extract(text) { return uniqMatches(text, this.re); }
  },
  {
    id: 'actual_value',
    label: 'actual value',
    re: ACTUAL_VALUE_RE,
    extract(text) { return uniqMatches(text, this.re); }
  },
  {
    id: 'stack_frame',
    label: 'relevant stack frame',
    re: STACK_FRAME_RE,
    extract(text) {
      // Exclude internal/framework frames — those are intentionally collapsed
      return uniqMatches(text, this.re).filter((s) => !INTERNAL_FRAME_FILTER.test(s));
    }
  },
  {
    id: 'exit_status',
    label: 'exit status',
    re: EXIT_STATUS_RE,
    extract(text) { return uniqMatches(text, this.re); }
  },
  {
    id: 'command',
    label: 'command',
    re: COMMAND_RE,
    extract(text) { return uniqMatches(text, this.re); }
  },
  {
    id: 'warning_type',
    label: 'warning type',
    re: WARNING_TYPE_RE,
    extract(text) { return uniqMatches(text, this.re); }
  },
  {
    id: 'root_cause',
    label: 'root-cause context',
    re: ROOT_CAUSE_FIELD_RE,
    extract(text) { return uniqMatches(text, this.re); }
  },
  {
    id: 'remediation',
    label: 'actionable remediation clues',
    re: REMEDIATION_FIELD_RE,
    extract(text) { return uniqMatches(text, this.re, (s) => s.trim().slice(0, 120)); }
  },
];

function extractAllFields(text) {
  const out = {};
  for (const def of FIELD_DEFS) {
    out[def.id] = def.extract(text);
  }
  return out;
}

function retentionForField(rawValues, emittedText) {
  if (!rawValues.length) return { applicable: false, total: 0, retained: 0, retentionPct: null, missing: [] };
  let retained = 0;
  const missing = [];
  for (const v of rawValues) {
    if (emittedText.includes(v)) retained++;
    else missing.push(v);
  }
  return { applicable: true, total: rawValues.length, retained, retentionPct: Math.round((retained / rawValues.length)*100), missing };
}

function scoreRetention(rawText, emittedText) {
  const rawFields = extractAllFields(rawText);
  const perField = {};
  for (const def of FIELD_DEFS) {
    perField[def.id] = retentionForField(rawFields[def.id], emittedText);
    perField[def.id].label = def.label;
  }
  return { rawFields, perField };
}

// Preservation guarantee: list every raw field instance that did NOT survive
// into the emitted text. Empty `missing` means the filter provably dropped
// nothing the benchmark knows how to measure.
function retentionGuarantee(rawText, emittedText) {
  const missing = [];
  for (const def of FIELD_DEFS) {
    for (const value of def.extract(rawText)) {
      if (!String(emittedText).includes(value)) missing.push({ field: def.id, value });
    }
  }
  return { missing };
}

module.exports = { FIELD_DEFS, extractAllFields, retentionForField, scoreRetention, retentionGuarantee };
