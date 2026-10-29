'use strict';

/**
 * Shared helpers for per-tool parsers.
 * Every parser used to copy-paste this logic with drift: CRLF output left a
 * `\r` glued to the last token of each line (breaking FAIL/error regexes on
 * Windows CI), tail-fallback sizes were inconsistent, `lines:` was sometimes
 * hardcoded to 1, and some parsers returned an empty emit with no tail
 * fallback at all. Centralizing keeps the result shape uniform.
 */

// Ruff-style rule codes: E501, F401 but also multi-letter families like
// TID252, SIM117, PLR2004. `[A-Z]\d{3}` missed all of those.
const RULE_CODE_RE = /\b[A-Z]{1,4}\d{2,4}\b/;

// Actionable remediation clues ("run npm install", "did you mean", doc links).
// Shared keep-rule so no parser silently drops the one line that tells the
// agent how to fix the failure.
const REMEDIATION_RE = /\b(try|fix|hint|suggestion|did you mean|to resolve|run\s+(npm|yarn|pnpm|cargo|go|mvn|gradle)\b|see\s+https?:\/\/)/i;

// Root-cause lines: Java `Caused by:`/`Suppressed:` chains and bare
// exception/error headlines (with or without an `at ...` frame prefix).
const ROOT_CAUSE_RE = /(^\s*(?:Caused by|Suppressed):)|(^\s*at\s+[\w.$]+.*\))?\b(?:Exception|Error)\b(?![\w])/;

// Cap kept lines keeping head AND tail: builds emit hundreds of repeated
// errors and then one distinct FINAL error — head-only capping dropped it.
// When over budget, the head portion is chosen by SIGNAL (prioritize.scoreLine)
// instead of first-come-first-served, so a header spam of low-value FAIL lines
// can't evict the one assertion/root-cause line further down. Order preserved.
/**
 * @param {string[]} kept lines already selected by the parser's keep rules
 * @param {number|null} maxLines line budget; null/undefined means uncapped
 * @param {number} [tail=5] how many of the final lines are always kept
 * @returns {string[]}
 */
function capHeadTail(kept, maxLines, tail = 5) {
  if (maxLines == null || kept.length <= maxLines) return kept;
  const headCount = Math.max(1, maxLines - tail);
  const headCandidates = kept.slice(0, Math.max(0, kept.length - tail));
  let scoreLine;
  try { ({ scoreLine } = require('../prioritize')); } catch {}
  if (typeof scoreLine === 'function' && headCount < headCandidates.length) {
    const ranked = headCandidates.map((l, i) => ({ i, s: scoreLine(l) }));
    ranked.sort((a, b) => b.s - a.s || a.i - b.i);
    const chosen = new Set(ranked.slice(0, headCount).map((x) => x.i));
    return [
      ...headCandidates.filter((_, i) => chosen.has(i)),
      ...kept.slice(-tail),
    ];
  }
  return [...kept.slice(0, headCount), ...kept.slice(-tail)];
}

/**
 * @param {string} output raw command output (any line-ending style)
 * @returns {string[]} non-empty lines with CRLF/CR normalized to LF
 */
function splitLines(output) {
  return String(output).replace(/\r\n?/g, '\n').split('\n').filter((l) => l.length > 0);
}

/**
 * @param {string[]} kept lines the parser decided to keep (may be empty)
 * @param {string[]} lines the full input line list, for the tail fallback
 * @param {number} [n=20] tail size used when nothing was kept
 * @returns {string[]} `kept` when non-empty, else the last `n` input lines
 */
function tailFallback(kept, lines, n = 20) {
  if (kept.length) return kept;
  return lines.slice(-Math.min(n, lines.length));
}

/**
 * The uniform parser-result shape every parser in this directory returns.
 *
 * @param {string} emitted compressed output ('' allowed)
 * @param {string} parserName the parser's `name`
 * @param {number} rawLines non-empty input line count
 * @returns {{ emitted: string, parser: string, lines: number, rawLines: number }}
 */
function result(emitted, parserName, rawLines) {
  const text = emitted || '';
  return { emitted: text, parser: parserName, lines: text ? text.split('\n').length : 0, rawLines };
}

/**
 * A parser must never make output LARGER.
 *
 * Every reformatting parser adds framing: a `3 matches in 2 files` summary, a
 * `modified (2):` group heading, a `diff: 1 file changed, +1/-1` line. On a
 * five-line input that framing can exceed the content it describes — a
 * 178-character search result reformatted to 407 characters with its own header.
 * The agent pays that in tokens and gains nothing.
 *
 * So framing is only worth emitting when it bought a real reduction. If the
 * reformatted text is not smaller than what came in, the honest answer is the
 * original text.
 *
 * Applies to the framing, not to the content: a parser that removed lines and
 * happens to tie on length still returns its version, because the removal is
 * what the agent wants.
 *
 * @param {string} original raw input text
 * @param {string} emitted the parser's reformatted output
 * @returns {string} `emitted` unless it grew past `original`, then `original`
 */
function notLarger(original, emitted) {
  const o = String(original == null ? '' : original);
  const e = String(emitted == null ? '' : emitted);
  return e.length <= o.length ? e : o;
}

module.exports = { splitLines, tailFallback, result, notLarger, RULE_CODE_RE, REMEDIATION_RE, ROOT_CAUSE_RE, capHeadTail };
