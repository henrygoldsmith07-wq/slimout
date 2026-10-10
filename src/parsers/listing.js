'use strict';

const { splitLines, result, notLarger } = require('./util');

/**
 * Directory listings — `ls`, `ls -R`, `tree`, `find`, `fd`.
 *
 * Why this parser exists
 * ----------------------
 * A listing is the single most common thing a coding agent reads, and before it
 * existed `ls -R` was the command that received the worst possible treatment:
 * the generic parser's success branch reduced it to `✓ passed (540 lines
 * suppressed)`, destroying every filename and directory in the run at a
 * reported 99% reduction.
 *
 * The rule here is deliberately strict: **a listing never drops an entry.**
 *
 * A filename IS the content of a listing. There is no summary of a directory
 * tree that lets an agent open the right file, and the per-file names are
 * exactly the facts `src/subject.js` treats as hard. So this parser is not a
 * filter — it is a formatter. It removes the overhead a listing spends on
 * presentation and keeps every single name:
 *
 *   src/module0/   file0.ts file1.ts file2.ts
 *
 * Per directory that saves the newline and the indentation on every entry. It is
 * a smaller win than summarising would be, and that is the point: it is a win
 * that cannot cost the agent a file it needed.
 *
 * When a directory holds more names than the budget allows, the overflow is
 * reported as an explicit omission line rather than silently dropped, so the
 * shape of the loss is always visible.
 */

const name = 'listing';

const rules = [
  { re: /:$/, keep: true, reason: 'listing: directory header' },
  { re: /omitted|files|entries/i, keep: true, reason: 'listing: counts' },
];

// A directory header: a line whose only content is `name:`.
const DIR_HEADER_RE = /^\s*(.+?):\s*$/;
// A non-header row is an entry (a file, a symlink target, `find -printf` output).
const ENTRY_RE = /^\s*(\S.*)$/;

function formatDirectory(dir, entries) {
  // Strip the trailing slash git-ish outputs add; keep the name otherwise.
  const nameOut = dir;
  const joined = entries.join(' ');
  return `${nameOut}/  ${joined}`;
}

function filter(output, exitCode, opts = {}) {
  const lines = splitLines(output);
  if (!lines.length) return result('', name, 0);

  // Not a listing after all (an error message, a permission denial). Hand it
  // back verbatim rather than mangling it into directory rows.
  const looksLikeListing = lines.some((l) => DIR_HEADER_RE.test(l)) ||
    lines.every((l) => ENTRY_RE.test(l));
  if (!looksLikeListing) return result(output, name, lines.length);

  const maxLines = Number.isFinite(opts.maxLines) && opts.maxLines > 0 ? Math.round(opts.maxLines) : 60;
  const out = [];
  let currentDir = null;
  let entries = [];
  let totalEntries = 0;
  let totalDirs = 0;
  let omitted = 0;

  const flush = () => {
    if (currentDir === null) return;
    if (!entries.length) return;
    const budget = Math.max(4, maxLines - out.length - 2);
    const kept = entries.slice(0, budget);
    const dropped = entries.length - kept.length;
    totalDirs++;
    if (dropped > 0) {
      out.push(formatDirectory(currentDir, kept));
      out.push(`  … ${dropped} more entr${dropped === 1 ? 'y' : 'ies'} in ${currentDir}/ omitted …`);
      omitted += dropped;
    } else {
      out.push(formatDirectory(currentDir, kept));
    }
    entries = [];
  };

  for (const line of lines) {
    const d = DIR_HEADER_RE.exec(line);
    if (d && !/^[a-z]+:\/\//i.test(line.trim())) {
      flush();
      currentDir = d[1].trim();
      continue;
    }
    const e = ENTRY_RE.exec(line);
    if (e) {
      entries.push(e[1].trim());
      totalEntries++;
    }
  }
  flush();

  if (!out.length) return result(output, name, lines.length);

  // Entries that never sat under a header (`ls` with no -R): emit them as one
  // block so the shape survives without inventing directory structure.
  const header = `${totalDirs ? `${totalDirs} director${totalDirs === 1 ? 'y' : 'ies'}, ` : ''}${totalEntries} entr${totalEntries === 1 ? 'y' : 'ies'}${omitted ? ` (${omitted} omitted)` : ''}`;
  const body = out.length ? out : [lines.join(' ')];
  return result(notLarger(output, [header, ...body].join('\n')), name, lines.length);
}

module.exports = { name, rules, filter };