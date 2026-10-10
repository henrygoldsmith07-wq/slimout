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

module.exports = { failOpenNotice, describeRefusal, MIN_REDUCTION_TO_STAY_QUIET };