'use strict';

/**
 * SLIMOUT Context Intelligence — the layer between "a buffer arrived" and "the
 * agent decides what it was told".
 *
 * This module is deliberately thin. It does not compress, does not detect, and
 * does not score importance — the canonical pipeline (src/pipeline.js) already
 * owns all three. Its job is to answer two questions the pipeline could not
 * answer while looking at a single buffer:
 *
 *   1. What can no longer be seen?  → a RecoveryReference
 *   2. What was already seen?       → a NoveltyAssessment
 *
 * Keeping it thin is the point. The whole failure mode of a "context
 * intelligence layer" is becoming a second, parallel compressor that drifts
 * from the real one. This layer produces *evidence about* the canonical
 * decision; it never makes one.
 */

const { ContextStore, formatRef, extractRefs, normalizeRef, isRefLike, shortId, contextDir, REF_PREFIX, REF_SUFFIX } = require('./store');
const { ContextHistory, createContextItem, diffLines, assessNovelty, formatDelta, NEAR_DUPLICATE_THRESHOLD } = require('./history');

/** Below this, a "dropped" buffer is not worth a disk write or a reference. */
const MIN_RECOVERABLE_BYTES = 256;

/**
 * Create a reference for information the compression dropped.
 *
 * REDACTION IS APPLIED HERE, AND THAT IS THE WHOLE POINT.
 *
 * The text handed to the store is the redacted form. The raw log store keeps
 * unredacted bytes because a human opts into that diagnostic; a reference is
 * read by a model, so writing pre-redaction text to disk would create a
 * credential file the moment any agent command printed one. Storing the
 * redacted form means an expanded reference can never return something
 * redaction deliberately removed — the secret was never persisted.
 *
 * Returns null whenever a reference cannot be produced. Callers must treat that
 * as normal: recovery is an enhancement, and a full disk must never change what
 * the agent receives.
 *
 * @returns {{ref: string, id: string, bytes: number, lines: number}|null}
 */
function createRecoveryReference(rawText, options = {}) {
  try {
    const text = String(rawText == null ? '' : rawText);
    if (!text.trim() || Buffer.byteLength(text, 'utf8') < MIN_RECOVERABLE_BYTES) return null;
    if (options.enabled === false) return null;

    // Store what was redacted, not what arrived.
    let storable = text;
    if (options.redact !== false) {
      try {
        const { redact } = require('../redact');
        storable = redact(text).text;
      } catch { /* redaction is best-effort; the caller's own redaction still applies to output */ }
    }

    const store = options.store || new ContextStore({ cwd: options.cwd, maxBytes: options.maxBytes });
    const ref = store.put(storable, {
      kind: options.kind || 'command-output',
      command: options.command || null,
      parser: options.parser || null,
      exitCode: options.exitCode,
      note: options.note || null,
      seenAtExact: options.startedExact || null,
    });
    if (!ref) return null;

    return {
      ref,
      id: normalizeRef(ref),
      bytes: Buffer.byteLength(storable, 'utf8'),
      lines: storable.split('\n').length,
    };
  } catch {
    return null;
  }
}

/**
 * How much of `rawText` can no longer be seen in `emittedText`.
 *
 * This is the number behind the product claim. "We removed 90% of your tokens"
 * is only reassuring if the removed 90% is still reachable; without this the
 * reduction is indistinguishable from data loss.
 */
function recoveryFootprint(rawText, emittedText) {
  const raw = String(rawText == null ? '' : rawText);
  const emitted = String(emittedText == null ? '' : emittedText);
  const rawLines = raw ? raw.split('\n').length : 0;
  if (rawLines === 0) return { rawLines: 0, rawBytes: 0, recoverable: false };
  return {
    rawLines,
    rawBytes: Buffer.byteLength(raw, 'utf8'),
    emittedLines: emitted ? emitted.split('\n').length : 0,
    droppedBytes: Math.max(0, Buffer.byteLength(raw, 'utf8') - Buffer.byteLength(emitted, 'utf8')),
    recoverable: true,
  };
}

/**
 * A compact, honest description of what happened, for the result object.
 * Sized for an agent to read in one line.
 */
function describeRecovery(recovery) {
  if (!recovery) return null;
  const lines = recovery.lines >= 1000 ? `${Math.round(recovery.lines / 100) / 10}k` : String(recovery.lines);
  return `${recovery.ref} — ${lines} lines recoverable (\`slimout expand ${recovery.ref}\`)`;
}

/**
 * Context-aware deduplication.
 *
 * Answers: "has this agent already been shown this command's output, and how
 * much of it is new?" Uses the store as the history so there is no second index
 * to keep in sync.
 *
 * This is deliberately a *measurement plus a rendering*, not a mutation of the
 * compression decision. The pipeline decides what to emit; this says what part
 * of that emission is not new. Conflating the two is how a "context layer"
 * turns into a second compressor that drifts from the first.
 *
 * @returns {{status, similarity, diff, previous, delta}|null}
 *   null when there is no prior run of this command to compare against.
 */
function dedupeAgainstHistory(rawText, options = {}) {
  try {
    const store = options.store || new ContextStore({ cwd: options.cwd, maxBytes: options.maxBytes });
    const command = options.command || null;
    if (!command) return null;

    const text = String(rawText == null ? '' : rawText);

    // Same command first: the strongest signal, because the agent asked the same
    // question. `crossCommand` widens this to any stored output, which is what
    // catches the same information arriving through a different tool (a `cat`
    // of a file the agent already read with `rg`, a `git show` of a commit
    // already seen in `git log -p`).
    //
    // `notAfter` excludes this run's own just-written entry: a content-addressed
    // store collapses identical content onto one address, so the only reliable
    // line between "history" and "this run" is the time the run started.
    let previous = store.findPrevious(command, options.notAfter);
    let basis = previous ? 'same-command' : null;

    if (!previous && options.crossCommand) {
      // Same timestamp discipline as `store.findPrevious`: an exact stamp is
      // compared in its own domain; legacy ISO callers keep Date.parse. A
      // Date.parse on a hi-res stamp yields NaN, so the two formats must be
      // told apart before either comparison is made.
      const notAfterExact = options.notAfter != null && /^\d{14,}$/.test(String(options.notAfter))
        ? String(options.notAfter)
        : null;
      const cutoff = !notAfterExact && options.notAfter ? Date.parse(options.notAfter) : null;
      for (const meta of store.list({ limit: 50 })) {
        if (meta.present === false) continue;
        if (notAfterExact != null) {
          if (meta.createdAtExact != null) {
            if (String(meta.createdAtExact) >= notAfterExact) continue;
          } else if (!Number.isNaN(Date.parse(meta.createdAt)) && Date.parse(meta.createdAt) >= Number(String(notAfterExact).slice(0, 13))) {
            continue;
          }
        } else if (cutoff != null && Date.parse(meta.createdAt) >= cutoff) {
          continue;
        }
        const candidate = store.get(meta.id);
        if (candidate == null) continue;
        const probe = assessNovelty(candidate, text, { threshold: options.threshold });
        // Only adopt a different command's output when it genuinely explains
        // most of this one; otherwise every large output would be "mostly
        // similar" to every other large output and the signal would be noise.
        if (probe.status !== 'novel') {
          previous = meta;
          basis = 'cross-command';
          break;
        }
      }
    }

    if (!previous) return null;

    const previousText = store.get(previous.id);
    // A prior run whose content was evicted cannot be diffed. Reporting "all
    // new" would be wrong; reporting nothing keeps the agent's view honest.
    if (previousText == null) return null;

    const assessment = assessNovelty(previousText, text, {
      threshold: options.threshold,
    });
    if (assessment.status === 'novel') {
      return {
        status: 'novel',
        basis,
        similarity: assessment.similarity,
        previous: { id: previous.id, ref: formatRef(previous.id), command: previous.command || null },
        diff: assessment.diff,
        delta: null,
      };
    }
    return {
      status: assessment.status,
      basis,
      similarity: assessment.similarity,
      previous: { id: previous.id, ref: formatRef(previous.id), command: previous.command || null },
      diff: assessment.diff,
      delta: assessment.diff ? formatDelta(assessment.diff, { ref: formatRef(previous.id) }) : null,
    };
  } catch {
    return null;
  }
}

module.exports = {
  // store
  ContextStore,
  formatRef,
  extractRefs,
  normalizeRef,
  isRefLike,
  shortId,
  contextDir,
  REF_PREFIX,
  REF_SUFFIX,
  // history / novelty
  ContextHistory,
  createContextItem,
  diffLines,
  assessNovelty,
  formatDelta,
  NEAR_DUPLICATE_THRESHOLD,
  // integration
  createRecoveryReference,
  dedupeAgainstHistory,
  recoveryFootprint,
  describeRecovery,
  MIN_RECOVERABLE_BYTES,
  // importance (explainable bands, never probabilities)
  importance: require('./importance'),
  policies: require('./policy'),
  capabilities: require('./capabilities'),
  profile: require('./profile'),
};