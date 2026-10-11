'use strict';

/**
 * SLIMOUT Delta-Only Mode — the opt-in "show me only what changed" rendering.
 *
 * ------------------------------------------------------------------
 * WHY THIS IS A SEPARATE MODULE
 * ------------------------------------------------------------------
 * Delta-only is the one place Slimout replaces what the agent receives with
 * something that is NOT the command's output. Everywhere else the pipeline
 * compresses and reports; here it substitutes. That asymmetry deserves its own
 * module with its own tests, rather than thirty lines inside a pipeline stage
 * whose invariants are about compression.
 *
 * ------------------------------------------------------------------
 * THE SAFETY ARGUMENT
 * ------------------------------------------------------------------
 * Silently swapping a tool result for a delta is the kind of cleverness that
 * breaks a workflow the first time a model needs a line that was "unchanged".
 * Three properties make this version acceptable instead:
 *
 *   1. IT IS OPT-IN. The caller asks (`deltaOnly: true`); nothing turns it on
 *      on the agent's behalf.
 *   2. THE FULL TEXT IS STILL REACHABLE. The emitted header carries the
 *      recovery reference, so the delta is a *view* of a stored original and
 *      never the last copy of it.
 *   3. IT ANNOUNCES ITSELF. The first line says it is a delta against a named
 *      previous run, so a model reading it cannot mistake it for the output.
 *
 * And it fires only on `near`/`duplicate` assessments. Novel output is returned
 * untouched — a delta that is larger than the text it replaces is not a
 * compression, and `NEAR_DUPLICATE_THRESHOLD` is where that stops being true.
 *
 * Pure: no I/O, no clock, no store access. Everything needed is in the
 * assessment it is handed, so it is directly testable.
 */

const { formatDelta, NEAR_DUPLICATE_THRESHOLD } = require('./context/history');

/**
 * Statuses that describe repetition rather than new information. `novel` is
 * deliberately absent: a novel buffer is emitted as-is.
 */
const REPEAT_STATUSES = ['duplicate', 'near'];

/**
 * The one-line verdict an agent reads first.
 *
 * The reference is always present because the delta is only safe when the
 * original is reachable; a header without one would be advertising a
 * substitution the caller cannot undo.
 *
 * @param {{status: string, previousRef: string|null, addedLines: number,
 *          removedLines: number, unchangedLines: number}} novelty
 * @returns {string}
 */
function deltaVerdict(novelty) {
  const ref = novelty.previousRef || null;
  const added = novelty.addedLines || 0;
  const removed = novelty.removedLines || 0;
  const unchanged = novelty.unchangedLines || 0;
  const total = unchanged + added;

  // An identical re-run must still say something. An empty tool result reads as
  // "the command produced nothing", which is a different and wrong claim.
  const identical = novelty.status === 'duplicate' && added === 0 && removed === 0;

  const body = identical
    ? 'identical output, nothing new'
    : `${added} new, ${removed} removed of ${total} lines; unchanged lines omitted`
      + (ref ? `, full output: \`slimout expand ${ref}\`` : '');

  return `[slimout] delta vs previous run (${ref || 'previous run'}) — ${body}`;
}

/**
 * Render the delta-only emission.
 *
 * The new lines come from the structured diff when one is supplied, and are
 * otherwise recovered from the rendered delta text. The structured path is
 * preferred because parsing a rendered string to recover data that already
 * exists in object form is a bug waiting for a formatting change.
 *
 * @param {object} novelty  the pipeline's novelty summary
 * @param {object} [options]
 * @param {object|null} [options.diff]  the raw assessment diff, when available
 * @param {number} [options.maxNewLines] cap on emitted new lines
 * @returns {{output: string, identical: boolean, emittedNewLines: number}}
 */
function deltaOnlyEmit(novelty, options = {}) {
  const verdict = deltaVerdict(novelty);
  const identical = novelty.status === 'duplicate'
    && (novelty.addedLines || 0) === 0
    && (novelty.removedLines || 0) === 0;

  if (identical) return { output: verdict, identical: true, emittedNewLines: 0 };

  const maxNewLines = typeof options.maxNewLines === 'number' ? options.maxNewLines : 200;
  const added = extractNewLines(novelty, options.diff);

  if (!added.length) return { output: verdict, identical: false, emittedNewLines: 0 };

  const shown = added.slice(0, maxNewLines);
  const lines = [verdict, '', ...shown];
  if (added.length > maxNewLines) {
    lines.push(`… ${added.length - maxNewLines} more new line(s) not shown …`);
  }
  return { output: lines.join('\n'), identical: false, emittedNewLines: shown.length };
}

/**
 * The new lines, from the structured diff when present.
 *
 * Exported because "which lines are new" is the question the agent is actually
 * asking, and tests should be able to ask it directly.
 *
 * @returns {string[]}
 */
function extractNewLines(novelty, diff) {
  // Preferred: the assessment's own diff, before any rendering.
  const structured = diff || novelty.diff;
  if (structured && Array.isArray(structured.added)) {
    return structured.added.filter((l) => l.trim());
  }
  // Fallback: recover them from the rendered delta. Only reached when a caller
  // assembled a novelty summary without carrying the diff through.
  const text = typeof novelty.delta === 'string' ? novelty.delta : '';
  const marker = text.indexOf('New lines:');
  if (marker === -1) return [];
  return text
    .slice(marker + 'New lines:'.length)
    .split('\n')
    .map((l) => l.replace(/^\s{2}/, ''))
    .filter((l) => l.trim());
}

/**
 * Whether delta-only applies to this assessment at all.
 *
 * `novel` output is never rewritten, and neither is output with no prior run to
 * compare against — there is nothing to be a delta *of*.
 */
function shouldEmitDelta(novelty, options = {}) {
  if (options.deltaOnly !== true) return false;
  if (!novelty) return false;
  if (!REPEAT_STATUSES.includes(novelty.status)) return false;
  return true;
}

/**
 * Full assessment plus rendering, for callers that have the raw texts.
 *
 * Convenience wrapper so an integration (MCP server, API, CLI) does not have to
 * re-derive the pipeline's summary shape to use this module.
 */
function computeDelta(previousText, currentText, options = {}) {
  const { assessNovelty } = require('./context/history');
  const assessment = assessNovelty(previousText, currentText, {
    threshold: options.threshold != null ? options.threshold : NEAR_DUPLICATE_THRESHOLD,
  });
  if (assessment.status === 'novel') {
    return { applicable: false, status: assessment.status, assessment, output: currentText };
  }
  const novelty = {
    status: assessment.status,
    previousRef: options.ref || null,
    addedLines: assessment.diff ? assessment.diff.addedCount : 0,
    removedLines: assessment.diff ? assessment.diff.removedCount : 0,
    unchangedLines: assessment.diff ? assessment.diff.unchangedCount : 0,
    delta: assessment.diff ? formatDelta(assessment.diff, { ref: options.ref || null }) : null,
    diff: assessment.diff,
  };
  const rendered = deltaOnlyEmit(novelty, { diff: assessment.diff, maxNewLines: options.maxNewLines });
  return { applicable: true, status: assessment.status, assessment, novelty, ...rendered };
}

module.exports = {
  REPEAT_STATUSES,
  deltaVerdict,
  deltaOnlyEmit,
  extractNewLines,
  shouldEmitDelta,
  computeDelta,
};
