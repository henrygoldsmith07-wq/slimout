'use strict';

const { splitLines, result, notLarger } = require('./util');

/**
 * Unified diffs — `git diff`, `git show -p`, `diff -u`, `patch`.
 *
 * Why this parser exists
 * ----------------------
 * `git diff` exits 0. Every structural compressor in slimout was gated behind
 * `exitCode !== 0`, so the one document shape they handle best — a diff, whose
 * entire value is its `+`/`-` lines and whose bulk is unchanged context — was
 * unreachable. Combined with the generic parser reducing a successful command
 * to one line, the net effect was that the most-requested command an agent runs
 * lost 100% of its content at a reported 96% reduction.
 *
 * What is safe to remove from a diff
 * ----------------------------------
 * A diff's information is entirely in the `-`/`+` lines and the file/hunk
 * headers. The leading-space context lines exist for humans reading the patch;
 * an agent needs to know WHAT changed and WHERE, and can re-read the file for
 * context. So context runs are collapsed with a count, and nothing else is
 * touched:
 *
 *   - every `-` and `+` line is kept, in order
 *   - every `diff --git` / `@@` header is kept
 *   - runs of unchanged context are replaced by ` … N unchanged lines omitted …`
 *
 * `src/subject.js` scores a diff's changes and paths as hard facts, so this
 * reduction measures at full retention — it is compression, not loss.
 */

// Context lines: a leading space (or a bare blank line inside a hunk).
const CONTEXT_RE = /^ /;
const HEADER_RE = /^(?:diff --git |index [0-9a-f]{7,}|--- |\+\+\+ |@@ |new file mode|deleted file mode|old mode|new mode|similarity index|rename (?:from|to)|Binary files |GIT binary patch)/;
const CHANGE_RE = /^[-+][^-+]/;

const name = 'diff';

// Keep-rules for `--explain`: every change and header survives; context does not.
const rules = [
  { re: CHANGE_RE, keep: true, reason: 'diff: changed line' },
  { re: HEADER_RE, keep: true, reason: 'diff: file/hunk header' },
];

function filter(output, exitCode, opts = {}) {
  const lines = splitLines(output);
  if (!lines.length) return result('', name, 0);

  // Confirm this really is a diff. Requiring a header or hunk marker keeps
  // ordinary output that happens to contain `-`/`+` lines out.
  const hasDiff = lines.some((l) => /^(?:diff --git |@@ -\d+|index [0-9a-f]{7,}\.\.)/.test(l));
  if (!hasDiff) return result(output, name, lines.length);

  const maxLines = Number.isFinite(opts.maxLines) && opts.maxLines > 0 ? Math.round(opts.maxLines) : 60;
  const contextWindow = Number.isFinite(opts.contextWindow) ? opts.contextWindow : 1;

  const out = [];
  let contextRun = [];

  const flushContext = () => {
    if (!contextRun.length) return;
    // Keep a short window of context so the change still reads in place; a diff
    // where every changed line is an orphan loses its meaning.
    const keep = contextWindow + 1;
    if (contextRun.length <= keep * 2 + 2) {
      out.push(...contextRun);
    } else {
      out.push(...contextRun.slice(0, keep));
      out.push(` … ${contextRun.length - keep * 2} unchanged lines omitted …`);
      out.push(...contextRun.slice(-keep));
    }
    contextRun = [];
  };

  let added = 0;
  let removed = 0;
  let files = 0;
  for (const l of lines) {
    if (/^diff --git /.test(l)) files++;
    if (CHANGE_RE.test(l)) {
      if (l[0] === '+') added++;
      else removed++;
      flushContext();
      out.push(l);
      continue;
    }
    if (HEADER_RE.test(l)) {
      flushContext();
      out.push(l);
      continue;
    }
    if (CONTEXT_RE.test(l) || l.trim() === '') {
      contextRun.push(l);
      continue;
    }
    // Anything else (a commit message line, `\` No newline at end of file):
    // not context, keep it.
    flushContext();
    out.push(l);
  }
  flushContext();

  // Cap by signal: keep every change and header, trim context first.
  if (out.length > maxLines) {
    const essential = out.filter((l) => CHANGE_RE.test(l) || HEADER_RE.test(l));
    const budget = Math.max(essential.length, maxLines);
    const kept = [];
    let contextUsed = 0;
    const contextBudget = Math.max(0, budget - essential.length);
    for (const l of out) {
      if (CHANGE_RE.test(l) || HEADER_RE.test(l)) { kept.push(l); continue; }
      if (contextUsed < contextBudget) { kept.push(l); contextUsed++; }
    }
    // Restore document order (essential.filter lost interleaving).
    const keptSet = new Set(kept);
    const capped = out.filter((l) => keptSet.has(l));
    const dropped = out.length - capped.length;
    if (dropped > 0) capped.push(` … ${dropped} lines omitted (context) …`);
    return result(capped.join('\n'), name, lines.length);
  }

  const summary = files
    ? `diff: ${files} file${files === 1 ? '' : 's'} changed, +${added}/-${removed}`
    : `diff: +${added}/-${removed}`;
  return result(notLarger(output, [summary, ...out].join('\n')), name, lines.length);
}

module.exports = { name, rules, filter };