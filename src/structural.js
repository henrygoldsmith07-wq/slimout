'use strict';

const { stripAnsi } = require('./ansi');

/**
 * Structural helpers used by parsers in err mode when exitCode != 0.
 * Each helper is conservative: it preserves every error/warn file:line.
 * Opt-out via config.structural.*  New: ndjson, xml, sarif, annotations.
 */

function dedupLines(lines) {
  const seen = new Set();
  const out = [];
  for (const l of lines) {
    const key = l.trim();
    if (!key) continue;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(l);
  }
  return out;
}

/**
 * Frequency-preserving dedup + near-duplicate run collapsing.
 *
 * Old dedup silently DROPPED every repeat — losing how often an error fired
 * (evidence weight agents act on). collapseRuns instead:
 *  1. keeps the FIRST occurrence of each line and appends `×N` when the same
 *     trimmed line appears N>1 times anywhere in the input (any position);
 *  2. collapses CONSECUTIVE near-duplicates — lines differing only in numbers
 *     (ports, timestamps, addresses, frame offsets) — into `×N~` runs, keeping
 *     the first variant and the last distinct variant. Only fires on runs of
 *     >=3 digit-bearing lines so ordinary prose is never touched.
 */
// A line that names a failing test is an IDENTITY, not noise. Pass 2 below
// normalizes digits to collapse things like ports and frame offsets, but that
// same rule turns "case 10", "case 20" and "case 30" into one key -- three
// different tests silently becoming one `×N~` run. failed_test_name is a
// critical retention field, so these lines are exempt from near-collapsing.
// Exact repeats are unaffected: pass 1 already counts those as `×N`.
// ANSI is stripped first because colourized runners put an SGR escape before
// the FAIL marker, which would otherwise defeat the check.
const TEST_IDENTITY_RE = /(?:^|\s)(?:FAIL|FAILED)\b|^\s*(?:✕|✖|●)\s/i;

// A number is a QUANTITY when it counts something (a port, a byte offset, a
// retry, an elapsed millisecond) and an IDENTITY when it is part of a name.
//
// Pass 2 cannot tell them apart — it replaces every digit run — so it folds
// distinct entities into one line whenever the only thing separating them is a
// number. That has now destroyed three different things: git log subjects
// (`×50~`), grouped search headers (`×40~`), and Kubernetes object names, where
// 200 pods whose records differ only by `"name":"app-N"` collapsed to `×3~` and
// 180 pods vanished at a reported 90% reduction with nothing marking the loss.
//
// The discriminator is shape, not position, and it is narrow enough not to blunt
// the pass: `app-0`, `node_12` and `pod-3` are identifiers because the digits sit
// behind a word and a separator inside one token, and `"name":"app-0"` is a
// structured record whose key holds such a token. `GET /api/v1/users 200` and
// `2024-01-15 10:30:00` do NOT match — `v1` has no separator and the timestamp
// has no word before its first digit — so ordinary log collapsing is unaffected.
//
// Exact repeats are unaffected regardless: pass 1 already counts those, and two
// byte-identical lines do carry identical information.
const IDENTITY_DIGIT_RE = /\b[A-Za-z][A-Za-z0-9]*[-_]\d+[A-Za-z0-9_-]*\b|"[^"]*[A-Za-z][A-Za-z0-9]*[-_]\d[^"]*"\s*:/;
const identityBearing = (line) => IDENTITY_DIGIT_RE.test(stripAnsi(line));

/**
 * Is this document an ENUMERATION rather than a log?
 *
 * Enumerations — `ls -R`, `find`, a file tree, `git status` — are lists of
 * distinct named entities. Their lines are short, bare and carry no sentence
 * punctuation. Two such lines that differ only in digits are still two different
 * entities: `src/module1:` and `src/module2:` are two directories, not one
 * directory seen twice, and `file0.ts` / `file1.ts` are two files.
 *
 * The near-duplicate pass below normalizes digits to collapse repeating LOG
 * records (heartbeats, connection-pool rows, `attempt 1/2/3`), and applied to an
 * enumeration it destroys the enumeration: an `ls -R` of 480 files collapsed to
 * `file0.ts ×60 ×8~`, which names two files and accounts for none of the rest.
 *
 * So pass 2 is skipped when the document looks like an enumeration. Pass 1
 * (exact duplicates → `×N`) still runs: identical lines carry identical
 * information, so collapsing their multiplicity loses nothing.
 */
function looksLikeEnumeration(lines) {
  const considered = lines.filter((l) => l && l.trim());
  if (considered.length < 8) return false;
  const bare = considered.filter((l) => /^\s{0,8}[\w.@-][^\s]*\s*:?\s*$/.test(l));
  if (bare.length / considered.length >= 0.7) return true;
  // `git log --oneline`: `<hash> <subject>`, one independent commit per line.
  // Near-duplicate collapsing folds these into `… ×50~` and destroys the commit
  // history, which is the entire content of the command.
  const logRows = considered.filter((l) => /^\s*[0-9a-f]{7,40}\s+\S/.test(l));
  if (logRows.length / considered.length >= 0.7) return true;
  // Search results: `path:line: text`, one independent hit per line.
  const hitRows = considered.filter((l) => /^\S+\.\w{1,6}:\d+[:\t]/.test(l));
  if (hitRows.length / considered.length >= 0.7) return true;
  return false;
}

function collapseRuns(lines, opts = {}) {
  // Pass 1: global frequency per trimmed key.
  const counts = new Map();
  const keys = lines.map((l) => l.trim());
  for (const k of keys) {
    if (!k) continue;
    counts.set(k, (counts.get(k) || 0) + 1);
  }
  const seen = new Set();
  const once = [];
  for (let i = 0; i < lines.length; i++) {
    const k = keys[i];
    if (!k) { once.push(lines[i]); continue; }
    if (seen.has(k)) continue;
    seen.add(k);
    const n = counts.get(k);
    once.push(n > 1 ? `${lines[i]}  ×${n}` : lines[i]);
  }
  // A diff's `+`/`-` markers are load-bearing syntax, and annotating a line with
  // `×N` puts text after the marker so the line no longer reads as a change.
  // Repeating the same change across several files is normal in a refactor, so
  // frequency-collapsing it actively misreports the patch.
  if (opts.isDiff) return once;
  // An enumeration's lines are all distinct entities; near-duplicate collapsing
  // would fold them into each other and delete the list.
  if (looksLikeEnumeration(once)) return once;
  // Pass 2: consecutive near-duplicates (digit-normalized equality).
  const norm = (s) => s.replace(/\d+/g, '#');
  const out = [];
  let i = 0;
  while (i < once.length) {
    let j = i + 1;
    const collapsible = /\d/.test(once[i])
      && !TEST_IDENTITY_RE.test(stripAnsi(once[i]))
      && !identityBearing(once[i]);
    while (j < once.length && collapsible && norm(once[j]) === norm(once[i])) j++;
    const runLen = j - i;
    if (runLen >= 3) {
      out.push(`${once[i]}  ×${runLen}~`);
      const last = once[j - 1];
      if (last !== once[i]) out.push(last); // keep the final variant for freshness
    } else {
      for (let t = i; t < j; t++) out.push(once[t]);
    }
    i = j;
  }
  return out;
}

// Framework/internal frames that are collapsed (counted, not shown).
// JS tooling internals, mocha + any node_modules frame, Java reflect/surefire,
// Spring/AOP proxies and .NET System./Microsoft. frames.
const INTERNAL_FRAME_RE = /node:internal|\/node_modules\/|\\node_modules\\|node_modules\/(vitest|jest|typescript|mocha)\/|\bat jdk\.internal\.reflect\.|\bat org\.apache\.maven\.surefire\.|\bat org\.springframework\.|\bat org\.aspectj\.|\bat System\.|\bat Microsoft\./;
const FRAME_LINE_RE = /^\s*at\s+/;
const ROOT_EXCEPTION_RE = /^[\w.$]*(?:Error|Exception)\b|panicked at|Traceback/;

function compressStack(lines) {
  const isFrame = (l) => FRAME_LINE_RE.test(l);
  const isInternal = (l) => INTERNAL_FRAME_RE.test(l);
  const isUserFrame = (l) => isFrame(l) && !isInternal(l);
  // First & last USER frames are load-bearing (where the bug entered user
  // code); the root exception line carries the failure identity.
  let firstUser = -1;
  let lastUser = -1;
  for (let i = 0; i < lines.length; i++) {
    if (isUserFrame(lines[i])) {
      if (firstUser === -1) firstUser = i;
      lastUser = i;
    }
  }
  const out = [];
  let droppedInternal = 0;
  let runLine = null;
  let runCount = 0;
  function flushRun() {
    if (runLine === null) return;
    out.push(runCount > 1 ? `${runLine} ×${runCount}` : runLine);
    runLine = null;
    runCount = 0;
  }
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (isInternal(l) && !isUserFrame(l) && !ROOT_EXCEPTION_RE.test(l.trim()) && i !== firstUser && i !== lastUser) {
      flushRun();
      droppedInternal++;
      continue;
    }
    if (droppedInternal) {
      out.push(`  … ${droppedInternal} internal frame(s) omitted …`);
      droppedInternal = 0;
    }
    if (isFrame(l)) {
      // Collapse runs of IDENTICAL repeated frames into one ×N line.
      if (runLine !== null && runLine.trim() === l.trim()) { runCount++; continue; }
      flushRun();
      runLine = l;
      runCount = 1;
      continue;
    }
    flushRun();
    out.push(l);
  }
  flushRun();
  if (droppedInternal) out.push(`  … ${droppedInternal} internal frame(s) omitted …`);
  return out;
}

function compressJson(output) {
  const trimmed = output.trim();
  if (!((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']')))) return null;
  let parsed;
  try { parsed = JSON.parse(trimmed); } catch { return null; }
  if (parsed === null || typeof parsed !== 'object') return null;
  function prune(v) {
    if (Array.isArray(v)) {
      const arr = v.map(prune).filter((x) => x !== undefined);
      if (arr.length > 30) {
        const head = arr.slice(0, 15);
        const tail = arr.slice(-5);
        return [...head, `… ${arr.length - 20} items omitted …`, ...tail];
      }
      return arr;
    }
    if (v && typeof v === 'object') {
      const out = {};
      for (const [k, val] of Object.entries(v)) {
        if (val === null || val === '' || (Array.isArray(val) && val.length === 0)) {
          if (!/error|fail|warn|message|reason/i.test(k)) continue;
        }
        const pruned = prune(val);
        if (pruned !== undefined) out[k] = pruned;
      }
      return out;
    }
    if (typeof v === 'string' && v.length > 400) return v.slice(0, 400) + '\u2026 [truncated]';
    return v;
  }
  const pruned = prune(parsed);
  const compact = JSON.stringify(pruned);
  if (compact.length >= JSON.stringify(parsed).length) return null;
  const pretty = JSON.stringify(pruned, null, 2);
  // Deep nesting makes 2-space indent bloat quadratically; keep the pruned
  // compact form when pretty-printing would be meaningfully larger (memory).
  return pretty.length > compact.length * 1.5 ? compact : pretty;
}

// NDJSON: many JSON lines (e.g. jsonl logs). Compress per-line.
//
// Returns the compressed document as a string, or null when the input is not
// compressible as NDJSON (fewer than two lines, not mostly JSON objects, or
// the reduction would be negligible). A null return means "leave the document
// alone", never "the document is empty".
/**
 * @param {string} output raw NDJSON document
 * @returns {string|null}
 */
function compressNdjson(output) {
  const lines = output.split('\n');
  if (lines.length < 2) return null;
  // Parse each line once up front and reuse — re-parsing in the emit loop,
  // plus a full stringify per line just to substring-test for errors, made
  // this quadratic on large NDJSON logs.
  const parsedLines = new Array(lines.length);
  let jsonLines = 0;
  // Cheap structural pre-check before parsing.
  //
  // The previous version called JSON.parse on every line and only afterwards
  // asked whether the document was really NDJSON, so a document that was not
  // NDJSON paid a full failed parse per line to learn that. On a 4000-frame
  // stack trace that was 45% of the entire pipeline's runtime — a 2.1 second
  // penalty on a command whose output compresses in microseconds.
  //
  // A record worth compressing is a STRUCTURED one. Objects and arrays are
  // where the keys, and therefore the signal, live; a bare scalar has nothing
  // to prune. Requiring `{` or `[` also stops the pre-check from waving through
  // a log line that merely starts with a digit or a word — `8f3a21c fix(auth):
  // handle null` is a git log subject, not a JSON number, and treating it as a
  // candidate put 61% of a 320KB log's runtime back into failed parses.
  const JSON_START = /^[{[]/;
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim();
    if (!t || !JSON_START.test(t)) continue;
    try { parsedLines[i] = JSON.parse(lines[i]); jsonLines++; } catch { /* not json */ }
  }
  if (jsonLines < Math.max(2, Math.min(lines.length * 0.6, lines.length - 1))) return null;
  const out = [];
  let omittedInRun = 0;
  function flushRun() {
    if (omittedInRun > 0) { out.push(`… ${omittedInRun} json lines omitted …`); omittedInRun = 0; }
  }
  // The NDJSON budget is a HEAD sample: the first NDJSON_KEEP of a run of ok
  // records is emitted and every record after that is dropped. `shownInRun`
  // counts what was actually emitted from the current run, so the flushed
  // marker can be exactly "run size minus what is visible". It used to be
  // assumed to be 6 (3 shown + 3 "kept tail"), which both under-counted the
  // marker and, when a run was interrupted by an error record, dropped the
  // tail entirely without any marker at all.
  const NDJSON_KEEP = 3;
  let shownInRun = 0;
  // Keep errors, cap long runs of ok lines
  let okRun = 0;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (!l.trim()) { flushRun(); shownInRun = 0; out.push(l); continue; }
    const parsed = parsedLines[i];
    if (!parsed) { flushRun(); shownInRun = 0; out.push(l); continue; }
    // Heuristic: error-ish json is always kept (test the raw line — the
    // keys themselves are often the signal, e.g. "errorCount":1)
    const isError = /error|fail|warn/i.test(l);
    if (isError) {
      // Close the run FIRST, with the marker describing exactly the records
      // this run dropped. The comment below the old code said "keep tail of
      // run" but kept nothing: records 4..N of the interrupted run vanished
      // without a marker, so a reader could not even tell that anything had
      // been removed.
      const dropped = okRun - shownInRun;
      if (dropped > 0) { out.push(`… ${dropped} ok json lines omitted …`); }
      okRun = 0;
      shownInRun = 0;
      // Render compact error json, prune empties
      let pruned = parsed;
      try { const pretty = compressJson(l); if (pretty) pruned = JSON.parse(pretty); } catch {}
      out.push(JSON.stringify(pruned));
      okRun = 0;
    } else {
      okRun++;
      if (okRun <= NDJSON_KEEP) { out.push(l); shownInRun++; }
      else { /* collapse: accounted for by the marker flushed when the run ends */ }
    }
  }
  {
    const dropped = okRun - shownInRun;
    if (dropped > 0) out.push(`… ${dropped} ok json lines omitted …`);
  }
  if (out.length >= lines.length * 0.9) return null;
  return out.join('\n');
}

// XML / JUnit: keep <failure> / <error> / <testcase> with failures, collapse long success runs
//
// The XML_HEAD sample budget below is a contract as well as a cap: every
// passing testcase that is not visible in the output must be declared by an
// "N passing testcases omitted" marker whose number is exactly the number of
// passing testcases that are not visible. The old flush arithmetic ("run - 6"
// on interruption, "run - 3" at end of input) assumed the run had shown 3
// testcases AND kept a 3-testcase tail; it kept neither. When a run was
// interrupted by a failure block or a non-testcase element, its tail vanished
// without a marker, and the marker it did write under-counted by the size of
// the head sample.
const XML_HEAD = 3;

/**
 * Compress a JUnit-style XML document.
 *
 * @param {string} output raw XML/JUnit document
 * @returns {string|null} the compressed document, or null when the input is
 *   not a compressible JUnit report (no testcase/failure structure, or the
 *   reduction would be negligible). Null means "leave the document alone".
 */
function compressXml(output) {
  if (!/<\?xml|<\w+[^>]*>/.test(output)) return null;
  const hasJUnit = /<testsuite|<testcase|<failure|<error|\bJUnit/i.test(output);
  if (!hasJUnit && !/<failure|<error/i.test(output)) return null;
  // Keep failure/error blocks + nearest testcase wrapper; collapse success testcase runs
  const lines = output.split('\n');
  const kept = [];
  const pushedIdx = new Set();
  // Per-run visibility accounting. `runTotal` counts the passing testcases of
  // the run in progress; `runShown` counts how many of THOSE are visible in
  // the output — as a head sample now or later through a failure context
  // window. The flush marker is `runTotal - runShown`, which is why the
  // window-overlap counting matters: a testcase copied verbatim by the window
  // is visible, and must not be reported as omitted.
  let runTotal = 0;
  let runShown = 0;
  const flushRun = () => {
    const dropped = runTotal - runShown;
    if (dropped > 0) kept.push(`  … ${dropped} passing testcases omitted …`);
    runTotal = 0;
    runShown = 0;
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const isFailureLine = /<failure|<error/i.test(line);
    const isTestcase = /<testcase/i.test(line);
    const isSuccessCase = isTestcase && !isFailureLine && !/<failure|<error/i.test(lines.slice(i, Math.min(i+6, lines.length)).join('\n'));
    if (isFailureLine) {
      // The context window copies whole lines verbatim; whatever passing
      // testcases land inside it are visible, so count them before flushing.
      const start = Math.max(0, i - 2);
      const end = Math.min(lines.length, i + 8);
      for (let j = start; j < end; j++) {
        const near = lines[j];
        if (/<testcase/i.test(near) && !/<failure|<error/i.test(near) && !pushedIdx.has(j)) runShown++;
      }
      flushRun();
      // Include context: previous testcase line if near. Track by index —
      // value-based `includes` both went quadratic and swallowed a second
      // occurrence of identical content from a different testcase.
      for (let j = start; j < end; j++) {
        if (!pushedIdx.has(j)) { pushedIdx.add(j); kept.push(lines[j]); }
      }
      i += 7;
    } else if (isSuccessCase) {
      runTotal++;
      if (runTotal <= XML_HEAD) { kept.push(line); pushedIdx.add(i); runShown++; }
    } else {
      flushRun();
      // Keep class/testsuite headers
      if (/^<\?xml|<testsuite|<testsuites/i.test(line.trim())) { kept.push(line); pushedIdx.add(i); }
      else if (!isSuccessCase) { kept.push(line); pushedIdx.add(i); }
    }
  }
  flushRun();
  if (kept.length >= lines.length * 0.9) return null;
  return kept.join('\n');
}

// SARIF: JSON with runs[].results[] — keep only rule failures
function compressSarif(output) {
  let parsed;
  try { parsed = JSON.parse(output.trim()); } catch { return null; }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.runs)) return null;
  const hasSarif = parsed.version && parsed.runs;
  if (!hasSarif) return null;
  const out = JSON.parse(JSON.stringify(parsed));
  for (const run of out.runs) {
    if (!Array.isArray(run.results)) continue;
    const origLen = run.results.length;
    const failures = run.results.filter(r => {
      const lvl = (r.level || '').toLowerCase();
      return lvl === 'error' || lvl === 'warning' || !lvl;
    });
    if (failures.length < origLen) {
      run.results = failures.length > 30
        ? [...failures.slice(0, 15), { _omitted: `… ${failures.length - 20} results omitted …` }, ...failures.slice(-5)]
        : failures;
      run._slimoutSarifNote = `${origLen - failures.length} non-error results omitted; ${failures.length} failures kept`;
    }
    // Drop tool.driver notifications, keep tool
    if (run.tool && run.tool.driver && run.tool.driver.notifications) delete run.tool.driver.notifications;
  }
  const pretty = JSON.stringify(out, null, 2);
  if (pretty.length >= output.length * 0.95) return null;
  return pretty;
}

// GitHub annotation output: ::error::, ::warning::, ::notice::
function compressAnnotations(output) {
  if (!/::(error|warning|notice).*::/i.test(output)) return null;
  const lines = output.split('\n');
  // GitHub writes its own markers as `##[error]` / `##[group]`, which the
  // `Error:`-with-a-colon pattern below never matched. The process-completion
  // line (`##[error]Process completed with exit code 1.`) is the one line that
  // tells an agent the build died, so it is in `kept` unconditionally. This
  // mattered as soon as structural compression became reachable on exit-0
  // output, where a GHA summary line arrives with a successful command.
  const kept = lines.filter(l =>
    /::(error|warning|notice).*::/i.test(l) ||
    /::(group|endgroup)::/i.test(l) ||
    /^##\[(?:error|warning|notice|group|endgroup|debug|command)\]/i.test(l) ||
    /Process completed with exit code/i.test(l) ||
    /Error:|Failed/i.test(l));
  if (!kept.length) return null;
  // Keep surrounding group context for each annotation + critical Error/Failed lines nearby
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    if (/::(error|warning|notice).*::/i.test(lines[i])) {
      if (i > 0 && /::group::/.test(lines[i-1])) out.push(lines[i-1]);
      out.push(lines[i]);
      // Keep immediate next line if it is a stack frame or a critical process failure line
      if (i + 1 < lines.length && (/at\s+.*:\d+:\d+/.test(lines[i+1]) || /Error:.*exit code/i.test(lines[i+1]))) out.push(lines[i+1]);
      // Also keep the next Error: line within 2 lines if it is the process completion marker
      if (i + 2 < lines.length && /Error:.*exit code/i.test(lines[i+2]) && !out.includes(lines[i+2])) out.push(lines[i+2]);
    }
  }
  // Ensure any exit-code / process-completion lines are never lost
  for (const l of kept) {
    if (/Error:.*exit code|Process completed with exit code/i.test(l) && !out.includes(l)) out.push(l);
  }
  // Deduplicate while preserving order, then restore original input order.
  // Precompute first-occurrence indices once — `indexOf` per comparison was
  // O(n²) on large CI logs and unstable for duplicate lines.
  const seen = new Set();
  const deduped = out.filter(l => { const k=l.trim(); if(seen.has(k)) return false; seen.add(k); return true; });
  const firstIdx = new Map();
  for (let i = lines.length - 1; i >= 0; i--) firstIdx.set(lines[i], i);
  deduped.sort((a, b) => (firstIdx.get(a) ?? -1) - (firstIdx.get(b) ?? -1));
  const merged = deduped.length ? deduped : kept;
  if (merged.length >= lines.length * 0.9) return null;
  // Final safety: if kept has an Error:.*exit code line missing from merged, use kept
  const hasCritical = kept.some(l => /Error:.*exit code/i.test(l));
  const mergedHasCritical = merged.some(l => /Error:.*exit code/i.test(l));
  if (hasCritical && !mergedHasCritical) return kept.join('\n');
  return merged.join('\n');
}

function compressDiff(lines) {
  const isDiffHeader = /^diff --git|^@@|^--- |^\+\+\+ /;
  const isChange = /^[+-][^ +-]/;
  let hasDiff = false;
  for (const l of lines) if (isDiffHeader.test(l) || isChange.test(l)) { hasDiff = true; break; }
  if (!hasDiff) return null;
  const out = [];
  let unchangedRun = [];
  function flushUnchanged() {
    if (!unchangedRun.length) return;
    if (unchangedRun.length <= 6) out.push(...unchangedRun);
    else {
      out.push(...unchangedRun.slice(0, 3), ` … ${unchangedRun.length - 6} unchanged lines omitted …`, ...unchangedRun.slice(-3));
    }
    unchangedRun = [];
  }
  for (const l of lines) {
    if (isDiffHeader.test(l) || isChange.test(l)) {
      flushUnchanged();
      out.push(l);
    } else if (/^ /.test(l)) {
      unchangedRun.push(l);
    } else {
      flushUnchanged();
      out.push(l);
    }
  }
  flushUnchanged();
  if (out.length >= lines.length * 0.9) return null;
  return out;
}

/**
 * Identify the losslessly-compressible document shape of a whole output block.
 *
 * Shape is a property of the DOCUMENT, not of any single line: a diff is
 * recognisable from its header/hunk markers, NDJSON from every line parsing as
 * JSON, SARIF from its `runs` array. Line-at-a-time parsers cannot see any of
 * this, which is why the generic parser used to collapse a diff and an NDJSON
 * stream the same way it collapses anything else.
 *
 * Returns one of: 'diff' | 'json' | 'ndjson' | 'xml' | 'sarif' | null.
 */
function detectShape(output) {
  const text = String(output == null ? '' : output);
  if (!text.trim()) return null;

  // diff: needs a real header or hunk marker, not a stray `@@` in prose.
  if (/^(?:diff --git |index [0-9a-f]{7,}\.\.[0-9a-f]{7,}|--- )/m.test(text) && /^@@ /m.test(text)) return 'diff';
  if (/^@@ -\d+(,\d+)? \+\d+(,\d+)? @@/m.test(text)) return 'diff';

  const trimmed = text.trim();
  if (/^[[{]/.test(trimmed) && /[\]}]$/.test(trimmed)) {
    if (/\b"runs"\s*:/.test(trimmed) && /\b"tool"\s*:/.test(trimmed)) return 'sarif';
    if (/\b"version"\s*:\s*["']?[\d.]/.test(trimmed) && /\b"\$schema"\s*:/.test(trimmed)) return 'sarif';
    try { JSON.parse(trimmed); return 'json'; } catch { /* fall through */ }
  }

  // ndjson: most non-empty lines parse as JSON objects.
  const lines = text.split('\n').filter((l) => l.trim());
  if (lines.length >= 2) {
    let json = 0;
    const probe = Math.min(lines.length, 20);
    for (let i = 0; i < probe; i++) {
      const t = lines[i].trim();
      if (!(t.startsWith('{') || t.startsWith('['))) continue;
      try { JSON.parse(t); json++; } catch { /* not json */ }
    }
    if (json >= Math.max(2, Math.ceil(probe * 0.6))) return 'ndjson';
  }

  if (/^\s*<\?xml[\s\S]*<testsuite/i.test(text)) return 'xml';
  if (/<testsuites?\b|<testcase\b/i.test(text)) return 'xml';
  return null;
}

function applyStructural(lines, output, config) {
  let cur = lines.slice();
  const s = (config && config.structural) || {};
  // Curated-shape parsers (search/listing/diff/status) have already reduced the
  // document to its information in a chosen, ordered form. Running the
  // line-level passes over that output is actively harmful, not merely redundant:
  //
  //   - collapseRuns' near-duplicate pass normalizes digits, so 40 grouped search
  //     headers (`mod0/… line 3`, `mod1/… line 6`, …) collapse into one
  //     `×40~` line and the file list — the entire answer to "where?" — is
  //     destroyed. The subject guard then refuses the rung and the search passes
  //     through raw, i.e. a correct 89%-reduction compression is thrown away and
  //     replaced by no compression at all.
  //   - compressDiff would re-interpret a curated body as a patch.
  //
  // Their output is already the minimal information-preserving form, so the
  // structural passes are skipped. `s.dedup`/`s.diff`/`s.stack` still apply to
  // every other parser.
  if (s.skipLinePasses) return cur;
  const shape = detectShape(output);
  if (s.dedup !== false) cur = collapseRuns(cur, { isDiff: shape === 'diff' });
  if (s.stack !== false) cur = compressStack(cur);
  if (s.diff !== false) {
    const compressed = compressDiff(cur);
    if (compressed) cur = compressed;
  }
  // Document-level transforms (return early if they apply)
  if (s.sarif !== false) {
    const sarif = compressSarif(output);
    if (sarif) return sarif.split('\n');
  }
  if (s.xml !== false) {
    const xml = compressXml(output);
    if (xml) return xml.split('\n');
  }
  if (s.annotations !== false) {
    const ann = compressAnnotations(output);
    if (ann) return ann.split('\n');
  }
  if (s.ndjson !== false) {
    const nd = compressNdjson(output);
    if (nd) return nd.split('\n');
  }
  if (s.json !== false) {
    const jsonCompressed = compressJson(output);
    if (jsonCompressed) return jsonCompressed.split('\n');
  }
  return cur;
}

module.exports = { dedupLines, collapseRuns, looksLikeEnumeration, compressStack, compressJson, compressDiff, compressNdjson, compressXml, compressSarif, compressAnnotations, detectShape, applyStructural };
