'use strict';

/**
 * The notice an agent sees when slimout declined to compress its input.
 *
 * WHY THIS EXISTS
 *
 * Fail-open is the right default: when compression would destroy information
 * the agent needs, slimout emits the raw text. But raw text alone is a silent
 * experience for a model. The agent receives a wall of output with nothing
 * telling it WHY, and the natural reading is "the tool was sloppy" rather than
 * "the tool protected you".
 *
 * That matters in the exact case this notice is for. A refused compression is
 * the ONLY situation where the output in front of the agent is larger than it
 * would otherwise have been, so it is also the only situation where the agent
 * benefits from being told the size was a decision. Everything else — a normal
 * reduction, an ordinary passthrough — is business as usual and gets no notice,
 * because a marker on every healthy run is noise the model learns to skip.
 *
 * The notice is bounded to a single short line and carries no output content:
 * it must never become a place where the rejected text leaks back in.
 *
 * Gated on the reduction actually achieved, not on the level chosen. The ladder
 * and the structural passes are separate: a run can be refused by the adaptive
 * ladder and still lose 99% of its characters to structural compression, because
 * the passes the ladder refused were dropping *passing* test rows and other
 * noise while the failure needles survived. In that case the agent is not staring
 * at a wall of raw text and the notice would be actively misleading — it would
 * claim "showing the complete output" about an output 1% the size of the input.
 *
 * @param {object} result  pipeline result
 * @param {string|null} rawPath  where the full output was written, if it was
 * @returns {string} one line, or '' when no notice is warranted
 */
const MIN_REDUCTION_TO_STAY_QUIET = 10;

function failOpenNotice(result, rawPath) {
  if (!result) return '';
  const adaptive = result.adaptiveDetail || (result.meta && result.meta.adaptive) || null;
  const failOpen = adaptive ? adaptive.failOpen : result.meta && result.meta.failOpen;
  // Only a SAFETY refusal is news. `budget` means no rung cleared its learned
  // bar, which is the normal outcome for already-compact output.
  const kind = adaptive && (adaptive.failOpenKind || (result.meta && result.meta.adaptive && result.meta.adaptive.failOpenKind));
  if (!failOpen || kind !== 'safety') return '';
  // Still compressed a lot → the agent is not looking at the complete output.
  if (Number(result.reductionPct) >= MIN_REDUCTION_TO_STAY_QUIET) return '';

  const reason = (adaptive && adaptive.failOpenReason) || (result.meta && result.meta.adaptive && result.meta.adaptive.failOpenReason) || '';
  const where = rawPath ? ` Full output: ${rawPath}.` : '';
  return `[slimout] not compressed — ${describeRefusal(reason)}. Showing the complete output.${where}`;
}

// The full, numeric reason belongs in `--explain` and in the JSON payload; this
// is the one-clause version an agent reads inline. Derived from the reason text
// rather than the raw reason so the sentence is stable, bounded, and never
// truncates mid-parenthesis into something that reads as broken output.
function describeRefusal(reason) {
  const r = String(reason);
  if (/subject-fact retention/i.test(r)) {
    return 'compressing it would have dropped the paths and diagnostics it is about';
  }
  if (/loss risk/i.test(r)) {
    return 'compressing it was predicted to lose information';
  }
  if (/unrecognized|unfamiliar|no measurable loss history/i.test(r)) {
    return 'this output format is not recognized';
  }
  if (/filter threw|filter emptied/i.test(r)) {
    return 'the parser failed on this output';
  }
  return 'compression would have dropped information';
}

/**
 * The notice that makes recovery discoverable.
 *
 * WHY THIS EXISTS
 *
 * The store, the references and the novelty engine are worthless if the agent
 * never learns they exist. Until this notice, the pipeline attached a
 * `§slimout:ref:…§` handle to its result object and then dropped it on the
 * floor: the MCP tools returned `output` without it, the CLI printed the
 * compressed text without it, and the JSON payload omitted it. An agent using
 * slimout had no way to know that anything had been removed, let alone that the
 * removed bytes were one command away. The feature existed; its last mile did
 * not.
 *
 * The block is bounded and appends AFTER the output, in the same style as the
 * fail-open notice: one line for recovery, and — only when this output is
 * mostly a repeat of something the agent has already seen — a short delta
 * header plus the genuinely new lines. It never echoes removed content beyond
 * those new lines, and it disappears entirely when there is nothing to report,
 * so a healthy passthrough stays clean.
 *
 * @param {object} result  pipeline result (needs `recovery` / `novelty`)
 * @param {object} [opts]
 *   maxNewLines  cap on new lines echoed in the novelty block (default 10)
 *   chars        include the raw→emitted char counts (default true)
 * @returns {string} '' when there is nothing worth saying
 */
const DEFAULT_MAX_NEW_LINES = 10;

function recoveryNotice(result, opts = {}) {
  if (!result) return '';
  const maxNewLines = typeof opts.maxNewLines === 'number' && opts.maxNewLines > 0
    ? opts.maxNewLines
    : DEFAULT_MAX_NEW_LINES;
  const showChars = opts.chars !== false;

  const parts = [];

  const rec = result.recovery;
  if (rec && rec.ref) {
    const size = showChars && typeof result.rawChars === 'number' && typeof result.emittedChars === 'number'
      ? ` (${result.rawChars.toLocaleString()} → ${result.emittedChars.toLocaleString()} chars) `
      : ' ';
    parts.push(`[slimout] ${Number(result.reductionPct) || 0}% removed${size}— full output: \`slimout expand ${rec.ref}\``);
  }

  const nov = result.novelty;
  if (nov && (nov.status === 'near' || nov.status === 'duplicate')) {
    const seen = typeof nov.unchangedLines === 'number' ? nov.unchangedLines : null;
    // A byte-identical rerun has nothing new to say beyond "you have seen this",
    // so the delta arithmetic is omitted entirely: "0 new, 0 removed of 0"
    // would read as a bug rather than as the claim it is.
    const identical = nov.status === 'duplicate' && !(nov.addedLines || nov.removedLines);
    const header = `[slimout] ${typeof nov.similarity === 'number' ? Math.round(nov.similarity * 100) : '?'}% of this was already seen`
      + (nov.previousRef ? ` (previous run: ${nov.previousRef})` : '')
      + (!identical && seen != null
        ? ` — ${nov.addedLines || 0} new, ${nov.removedLines || 0} removed of ${seen + (nov.addedLines || 0)}`
        : (identical ? ' — identical to the previous run' : ''));
    parts.push(header);
    // New lines are the only thing the agent cannot reconstruct from what it
    // has already seen, so they are the part worth echoing. Bounded: a run
    // that added 400 lines must not turn the notice into a second full output.
    const delta = typeof nov.delta === 'string' ? nov.delta.split('\n') : [];
    const start = delta.indexOf('New lines:');
    if (start !== -1) {
      const newLines = delta.slice(start + 1).filter((l) => l.trim());
      if (newLines.length) {
        parts.push(...newLines.slice(0, maxNewLines).map((l) => `${l}`));
        if (newLines.length > maxNewLines) {
          // The hidden lines are part of THIS run's raw output, so the handle
          // that can actually return them is this run's recovery reference —
          // not the previous run's, which by definition cannot contain them.
          const rest = rec && rec.ref
            ? ` — slimout expand ${rec.ref} for everything`
            : ' not shown';
          parts.push(`  … ${newLines.length - maxNewLines} more new line(s)${rest}`);
        }
      }
    }
  }

  return parts.join('\n');
}

module.exports = { failOpenNotice, describeRefusal, recoveryNotice, MIN_REDUCTION_TO_STAY_QUIET, DEFAULT_MAX_NEW_LINES };