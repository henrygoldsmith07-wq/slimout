'use strict';

/**
 * SLIMOUT Context History and Novelty — knowing what the agent has already seen.
 *
 * ------------------------------------------------------------------
 * WHY THIS EXISTS
 * ------------------------------------------------------------------
 * Every existing compression decision is made from ONE buffer in isolation.
 * `npm test` followed by `npm test` again produces two unrelated results, even
 * though the second is ~95% the first and the agent can only act on the delta.
 * Compression decides how to represent a buffer; it has no concept of novelty.
 *
 * Novelty is the missing input. The same line is worth a great deal the first
 * time it appears and close to nothing the fourth — but Slimout treats both
 * identically. This module supplies that input and nothing else: it does not
 * decide, it measures, and the caller decides.
 *
 * ------------------------------------------------------------------
 * DELIBERATE DESIGN CHOICES
 * ------------------------------------------------------------------
 * * MULTISET DIFF, NOT LCS.
 *   The textbook line diff is O(n·m). A 10,000-line log against a 10,000-line
 *   previous log is 100M operations — seconds of latency, paid on every command,
 *   to produce an answer the agent mostly does not read. A multiset
 *   intersection by line hash is O(n) and answers the question actually being
 *   asked: "which lines are new?". It cannot say *where* they moved, and it
 *   does not pretend to.
 *
 * * HONEST ABOUT REPEATED LINES.
 *   Multiset accounting means N copies of a line are N occurrences. That is
 *   correct: a log containing the same error 40 times contains 40 events.
 *   Set-based dedup would report "0 new lines" and hide all 40.
 *
 * * NEVER LOSES THE ORIGINAL.
 *   A near-duplicate is not replaced by its delta. The delta is what the agent
 *   reads; the full text is what a reference resolves to. Recovery is the whole
 *   reason a delta is acceptable.
 *
 * Pure: no I/O in the similarity logic, so it is directly testable.
 */

const { contentHash } = require('./store');

/** Default number of items retained per project. */
const DEFAULT_HISTORY_LIMIT = 200;

/**
 * Similarity below which two outputs are unrelated and the delta would be
 * bigger than the text.
 *
 * 0.5 is chosen from the shape of the question, not tuned on a benchmark: below
 * half, "here is what changed" describes more lines than "here is everything",
 * and the delta stops being a compression.
 */
const NEAR_DUPLICATE_THRESHOLD = 0.5;

/**
 * @typedef {object} ContextItem
 * @property {string}  id          content address of the raw text
 * @property {string}  kind        command-output | diff | test | file | json | ...
 * @property {string|null} source  tool/command that produced it
 * @property {string|null} command  argv as given
 * @property {string|null} parser  parser that handled it
 * @property {number}   exitCode
 * @property {number}   bytes
 * @property {number}   lines
 * @property {string}   createdAt
 */

/** Build a ContextItem. Pure; the caller decides when to persist it. */
function createContextItem(rawText, meta = {}) {
  const text = String(rawText == null ? '' : rawText);
  return {
    id: contentHash(text).slice(0, 16),
    kind: meta.kind || 'command-output',
    source: meta.source || null,
    command: meta.command || null,
    parser: meta.parser || null,
    cwd: meta.cwd || null,
    exitCode: typeof meta.exitCode === 'number' ? meta.exitCode : null,
    bytes: Buffer.byteLength(text, 'utf8'),
    lines: text ? text.split('\n').length : 0,
    createdAt: meta.createdAt || null,
  };
}

/** Split into lines and drop the trailing empty one produced by a final \n. */
function splitLines(text) {
  const lines = String(text == null ? '' : text).split('\n');
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

/**
 * Multiset difference between two line sequences.
 *
 * @returns {{added: string[], removed: string[], unchangedCount: number,
 *            addedCount: number, removedCount: number, similarity: number}}
 */
function diffLines(previousText, currentText) {
  const prev = splitLines(previousText);
  const cur = splitLines(currentText);

  // Counts rather than a Set: identical repeated lines are separate events.
  const prevCounts = new Map();
  for (const l of prev) prevCounts.set(l, (prevCounts.get(l) || 0) + 1);

  const added = [];
  let unchangedCount = 0;
  for (const l of cur) {
    const c = prevCounts.get(l) || 0;
    if (c > 0) { prevCounts.set(l, c - 1); unchangedCount++; }
    else added.push(l);
  }

  const removed = [];
  for (const [line, count] of prevCounts) {
    for (let i = 0; i < count; i++) removed.push(line);
  }

  // Overlap relative to the larger side, so a shrunken re-run of a big log
  // is not scored as completely different just because it is shorter.
  //
  // Only `unchangedCount` is overlap. An added line is one with no remaining
  // occurrence in the previous multiset, and a removed line is one with no
  // remaining occurrence in the current multiset, so those two groups are
  // DISJOINT by construction. Counting min(added, removed) as similarity made
  // two wholly unrelated outputs of the same length score 1.0 ("near
  // duplicate, 0 lines already seen"), which could make cross-command dedupe
  // replace a full output with an empty delta.
  const denom = Math.max(prev.length, cur.length, 1);
  const similarity = unchangedCount / denom;

  return {
    added,
    removed,
    unchangedCount,
    addedCount: added.length,
    removedCount: removed.length,
    similarity,
    prevLines: prev.length,
    curLines: cur.length,
  };
}

/**
 * Compare a new output against what has been seen.
 *
 * Returns a novelty assessment. `duplicate` is exact repetition; `near` is
 * structural repetition; `novel` means no useful prior context.
 */
function assessNovelty(previousText, currentText, options = {}) {
  const threshold = typeof options.threshold === 'number' ? options.threshold : NEAR_DUPLICATE_THRESHOLD;

  if (previousText == null) {
    return { status: 'novel', reason: 'no previous context', similarity: 0, diff: null };
  }

  const currentHash = contentHash(currentText).slice(0, 16);
  const previousHash = contentHash(previousText).slice(0, 16);
  if (currentHash === previousHash) {
    return {
      status: 'duplicate',
      reason: 'byte-identical to the previous output',
      similarity: 1,
      identical: true,
      diff: null,
    };
  }

  const diff = diffLines(previousText, currentText);
  const changed = diff.addedCount + diff.removedCount;

  if (diff.similarity >= threshold && changed > 0) {
    return {
      status: 'near',
      reason: `${diff.unchangedCount} of ${diff.curLines} lines already seen`,
      similarity: diff.similarity,
      changedLines: changed,
      diff,
    };
  }
  if (changed === 0) {
    return { status: 'duplicate', reason: 'no line differs from the previous output', similarity: 1, diff };
  }
  return {
    status: 'novel',
    reason: `only ${Math.round(diff.similarity * 100)}% overlaps the previous output`,
    similarity: diff.similarity,
    diff,
  };
}

/**
 * Render the delta the brief asks for, in the shape an agent can act on.
 *
 * The counts come first because that is the decision the agent is making: "is
 * this worth reading at all?" Only then does it get the new lines.
 */
function formatDelta(diff, options = {}) {
  const ref = options.ref || null;
  const maxAdded = typeof options.maxAdded === 'number' ? options.maxAdded : 200;
  const out = [];
  out.push(
    `Previously seen ${diff.prevLines} lines; ${diff.addedCount} new, ${diff.removedCount} removed.`
  );
  if (ref) out.push(`Full output: ${ref}`);
  if (diff.addedCount === 0) {
    out.push('No new lines.');
  } else {
    out.push('');
    out.push('New lines:');
    for (const l of diff.added.slice(0, maxAdded)) out.push(`  ${l}`);
    if (diff.addedCount > maxAdded) out.push(`  … ${diff.addedCount - maxAdded} more new line(s) not shown …`);
  }
  return out.join('\n');
}

/**
 * Bounded per-project ring of what the agent has been shown.
 *
 * Bounded on purpose: this is an optimisation input, not an archive. The
 * authoritative copy of anything important is the recovery store, which is
 * content-addressed and therefore deduplicates across runs anyway.
 */
class ContextHistory {
  constructor(options = {}) {
    this.limit = typeof options.limit === 'number' && options.limit > 0 ? options.limit : DEFAULT_HISTORY_LIMIT;
    this.items = [];
  }

  /** Record an item plus the text it came from (kept only for diffing). */
  record(item, rawText) {
    this.items.push({ item, text: rawText });
    if (this.items.length > this.limit) this.items.splice(0, this.items.length - this.limit);
    return item;
  }

  get size() { return this.items.length; }

  /** Most recent recorded item, optionally filtered by kind or source. */
  latest(filter = {}) {
    for (let i = this.items.length - 1; i >= 0; i--) {
      const { item } = this.items[i];
      if (filter.kind && item.kind !== filter.kind) continue;
      if (filter.source && item.source !== filter.source) continue;
      return item;
    }
    return null;
  }

  /** Previous text for the same command/tool, if the agent has run it before. */
  previousFor(item) {
    for (let i = this.items.length - 1; i >= 0; i--) {
      const prev = this.items[i];
      if (prev.item.id === item.id) continue;
      // Match on the strongest signal available: same command, else same tool.
      if (item.command && prev.item.command && prev.item.command === item.command) return prev;
      if (item.source && prev.item.source && prev.item.source === item.source) return prev;
    }
    return null;
  }

  /** All recorded items, newest first. */
  entries() {
    return this.items.slice().reverse().map((e) => e.item);
  }

  clear() { this.items = []; }
}

module.exports = {
  ContextItem: createContextItem,
  ContextHistory,
  createContextItem,
  splitLines,
  diffLines,
  assessNovelty,
  formatDelta,
  NEAR_DUPLICATE_THRESHOLD,
  DEFAULT_HISTORY_LIMIT,
};