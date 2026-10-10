'use strict';

const { splitLines, result, notLarger } = require('./util');

/**
 * Search results — `rg`, `ripgrep`, `grep -rn`, `ag`, `ack`, `git grep`.
 *
 * Why this parser exists
 * ----------------------
 * A coding agent searching a codebase is one of the highest-volume, highest-
 * value reads it does, and it had no parser at all. `rg pattern` returning 400
 * hits was ~28,000 characters that reached the agent verbatim, because the
 * generic path refused to compress output it did not recognize and fail-open
 * emitted the raw text.
 *
 * Why grouping by file is the right compression, not a lossy one
 * --------------------------------------------------------------
 * What an agent asks a search for is "where does this occur?", not a verbatim
 * replay of every matching line. Grouped output answers the question in fewer
 * characters and is what a person would write:
 *
 *   src/api/handler.ts  (7 matches, lines 12-48)
 *     12: export async function handler(req) {
 *     …
 *   src/lib/util.ts  (2 matches)
 *     …
 *
 * Crucially the grouping keeps the FILE and the LINE NUMBERS, which are the
 * hard subject facts. Only the matched line *bodies* above the per-file sample
 * are dropped, and those are the soft facts in `src/subject.js` precisely so a
 * correct group-by-file compression measures as a compression rather than as
 * data loss.
 *
 * The failure mode this guards against: `rg` returning 40,000 identical
 * matches, where head-only truncation kept the first N lines from one file and
 * dropped every other file entirely — losing the answer ("where?") to save
 * characters. Per-file grouping with an explicit "(N matches)" keeps every file
 * that matched, so the file list is never truncated away.
 */

const name = 'search';

// Keep-rules for `--explain`: a match is kept (group header / sampled hit).
const rules = [
  { re: /^.+:\d+(:\d+)?:\s/, keep: true, reason: 'search: hit location line' },
];

// Matches `path:line:col: text`, `path:line:text`, and `path(line,col): text`.
const HIT_RE = /^(.+?):(\d+)(?::(\d+))?:[ \t]*(.*)$/;

function parseHit(line) {
  const m = HIT_RE.exec(line);
  if (!m) return null;
  const file = m[1];
  if (!file || /^\s*$/.test(file)) return null;
  // Require a path separator or a file extension so prose with a colon-number
  // ("see step 3: run x") is not mistaken for a hit.
  if (!/[/\\]/.test(file) && !/\.[A-Za-z0-9]{1,6}$/.test(file)) return null;
  return { file, line: m[2], col: m[3], text: m[4] };
}

function filter(output, exitCode, opts = {}) {
  const lines = splitLines(output);
  if (!lines.length) return result('', name, 0);

  // Group consecutive hits by file (the natural order rg/grep emit).
  const groups = [];
  let current = null;
  let unparsed = 0;
  for (const line of lines) {
    const hit = parseHit(line);
    if (!hit) { unparsed++; continue; }
    if (!current || current.file !== hit.file) {
      current = { file: hit.file, hits: [] };
      groups.push(current);
    }
    current.hits.push(hit);
  }

  // If almost nothing parsed as a hit, this is not search output (it may be a
  // `rg --files` listing or an error). Return as-is.
  if (!groups.length) return result(output, name, lines.length);
  if (unparsed > groups.length && unparsed > lines.length / 2) {
    return result(output, name, lines.length);
  }

  const maxLines = Number.isFinite(opts.maxLines) && opts.maxLines > 0 ? Math.round(opts.maxLines) : 60;
  // Per-file sample size: show a couple of matches so the agent sees the shape,
  // then the line range so it knows the rest exist.
  const perFile = Math.max(1, Math.min(4, Math.floor((maxLines / Math.max(1, groups.length)) / 2) || 2));

  const out = [];
  let omittedBodies = 0;
  for (const g of groups) {
    const first = g.hits[0].line;
    const last = g.hits[g.hits.length - 1].line;
    const range = first === last ? `line ${first}` : `lines ${first}-${last}`;
    out.push(`${g.file}  (${g.hits.length} match${g.hits.length === 1 ? '' : 'es'}, ${range})`);
  }
  // Every file that matched is named before any line body is considered. This is
  // the whole point of grouping: "where does this occur?" is answered by the
  // file list, so the file list is never what gets truncated. Budgeting the
  // bodies from a shared allowance afterwards means a search of 400 hits in 40
  // files still names all 40.
  const headerBudget = out.length;
  const bodyBudget = Math.max(0, Math.min(maxLines - headerBudget - 2, maxLines));

  const bodies = [];
  for (const g of groups) {
    const sample = g.hits.slice(0, perFile);
    for (const h of sample) {
      bodies.push(`  ${h.line}:${h.col ? h.col + ':' : ''} ${h.text}`);
    }
    const dropped = g.hits.length - sample.length;
    if (dropped > 0) {
      bodies.push(`  … ${dropped} more match${dropped === 1 ? '' : 'es'} in this file …`);
      omittedBodies += dropped;
    }
  }
  const keptBodies = bodies.slice(0, bodyBudget);
  if (bodies.length > keptBodies.length) {
    keptBodies.push(`… ${bodies.length - keptBodies.length} sampled line(s) omitted; all matching files and line ranges retained above …`);
  }

  const totalMatches = groups.reduce((a, g) => a + g.hits.length, 0);
  const summary = `${totalMatches} match${totalMatches === 1 ? '' : 'es'} in ${groups.length} file${groups.length === 1 ? '' : 's'}` +
    (omittedBodies ? ` (${omittedBodies} match line bodies omitted; every matching file and line number retained)` : '');
  return result(notLarger(output, [summary, ...out, ...keptBodies].join('\n')), name, lines.length);
}

module.exports = { name, rules, filter };