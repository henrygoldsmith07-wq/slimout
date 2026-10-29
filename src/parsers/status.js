'use strict';

const { splitLines, result, notLarger } = require('./util');

/**
 * Working-tree status — `git status`, `git status --porcelain`, `gh pr status`.
 *
 * Why this parser exists
 * ----------------------
 * `git status` output is almost pure signal and was being destroyed by the
 * generic success branch: an agent asking "what changed?" received
 * `✓ passed (4 lines suppressed)`.
 *
 * The output has two parts and they have opposite value:
 *
 *   SIGNAL      the file list and its state — `modified:`, `new file:`,
 *               `deleted:`, and porcelain's `XY path` codes. This is the answer.
 *   BOILERPLATE the advice git repeats under every heading —
 *               `(use "git add <file>..." to update what will be committed)`.
 *               It is identical for every heading, adds nothing an agent can act
 *               on, and in a large repo accounts for a third of the output.
 *
 * So this parser removes only the boilerplate and compresses the state list into
 * grouped counts plus the paths. Every path survives — the paths are the content.
 */

const name = 'status';

const BOILERPLATE_RE = /^\s*\(\s*use\s+"/;
const PORCELAIN_RE = /^([ MADRCU?!]{2})\s+(.+)$/;
// git indents long-format state rows with a literal TAB (`\tmodified:   a.ts`);
// earlier revisions required exactly eight whitespace characters, which a single
// tab does not satisfy (`\s{8}` means eight whitespace chars, and a tab is one).
// Real `git status` output therefore routed every state row into `other`, the
// parser's grouped form never fired, and the command shipped unfiltered. The
// porcelain misroute the ordering below guards against is unaffected: `\t` is
// not in PORCELAIN_RE's `[ MADRCU?!]` class, so a tab-indented row can only be a
// long-state row.
const LONG_STATE_RE = /^(?:\t|\s{8})((?:(?:both|ours|theirs)\s+)?(?:modified|added|deleted|renamed|copied|typechange|unmerged|unknown)|new file):\s+(.+?)\s*$/;
const SECTION_RE = /^(Changes to be committed|Changes not staged for commit|Untracked files|Unmerged paths|Your branch is|You are currently|HEAD detached|Ignored files|Not to be committed|Branches and refs):/;

// Keep-rules for `--explain`: every path row survives; git's repeated advice
// boilerplate does not.
const rules = [
  { re: PORCELAIN_RE, keep: true, reason: 'status: porcelain path' },
  { re: LONG_STATE_RE, keep: true, reason: 'status: changed path' },
  { re: SECTION_RE, keep: true, reason: 'status: section header' },
];

function filter(output, exitCode, opts = {}) {
  const lines = splitLines(output);
  if (!lines.length) return result('', name, 0);

  const boilerplate = [];
  const porcelain = [];
  const byState = new Map();
  const sections = [];
  const other = [];

  for (const line of lines) {
    if (BOILERPLATE_RE.test(line)) { boilerplate.push(line); continue; }

    // Long-state rows are checked BEFORE porcelain. A row like
    // `        modified:   src/api/handler.ts` satisfies BOTH patterns — the
    // 8-space indent plus a two-letter token (`mo`) is read as a porcelain
    // `XY` code — and porcelain is checked first here sent every real
    // `git status` path into the porcelain bucket, which then took the
    // "already compact, report as-is" early return and discarded the branch,
    // section and advice lines entirely.
    //
    // The patterns are still disjoint in practice: porcelain rows use a
    // 1-space indent plus a code character, which `^\s{8}` cannot match, and
    // git's actual tab indentation is not in the porcelain class either.
    const l = LONG_STATE_RE.exec(line);
    if (l) {
      const list = byState.get(l[1]) || [];
      list.push(l[2]);
      byState.set(l[1], list);
      continue;
    }

    const p = PORCELAIN_RE.exec(line);
    if (p) { porcelain.push(line); continue; }

    const s = SECTION_RE.exec(line);
    if (s) { sections.push(s[1]); continue; }

    other.push(line);
  }

  // Porcelain mode (and any `gh`/`git` status that uses it) is already compact;
  // report it as-is with a count. Reformatting it would be pure risk.
  if (porcelain.length && !byState.size) {
    const summary = `${porcelain.length} changed path${porcelain.length === 1 ? '' : 's'}`;
    return result([summary, ...porcelain].join('\n'), name, lines.length);
  }

  if (!byState.size && !porcelain.length) return result(output, name, lines.length);

  const out = [];
  if (sections.length) out.push(sections.join(' / '));
  for (const [state, paths] of byState) {
    out.push(`${state} (${paths.length}):`);
    for (const p of paths) out.push(`  ${p}`);
  }
  if (porcelain.length) {
    out.push(`porcelain (${porcelain.length}):`);
    for (const p of porcelain) out.push(`  ${p}`);
  }
  // Non-boilerplate, non-file prose (branch tracking lines, the closing summary)
  // is still real information; keep it.
  out.push(...other.filter((l) => l.trim() && !SECTION_RE.test(l)));

  const total = [...byState.values()].reduce((a, v) => a + v.length, 0) + porcelain.length;
  const summary = `${total} path${total === 1 ? '' : 's'} changed` +
    (boilerplate.length ? ` (${boilerplate.length} advice line${boilerplate.length === 1 ? '' : 's'} omitted)` : '');
  return result(notLarger(output, [summary, ...out].join('\n')), name, lines.length);
}

module.exports = { name, rules, filter };