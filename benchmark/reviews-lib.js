'use strict';

/**
 * Human spot checks over judge verdicts.
 *
 * Automated judging is cheap enough to run everywhere and wrong often enough
 * that a human must sample it. pickSpotChecks stratifies across arm x verdict x
 * model so the queue reviews WINS and FAILURES in proportion to their cells —
 * a queue of only successes would flatter the judge, only failures would
 * slander it. Review artifacts are JSONL on disk (the one place these helpers
 * touch fs) and merge back by reviewId with fail-loud validation.
 */

const fs = require('fs');
const path = require('path');
const { wilsonInterval } = require('../src/equivalence');
const { mulberry32, shuffleWithSeed } = require('./external-eval-lib');
const { VERDICT_ENUM } = require('./judges-lib');

/** Ordinal scale for verdict comparisons: unverifiable < incorrect < partial < correct. */
const VERDICT_RANK = { unverifiable: -1, incorrect: 0, partial: 1, correct: 2 };

// ---------------------------------------------------------------------------
// Spot-check selection
// ---------------------------------------------------------------------------

/**
 * Picks records for human review, stratified across arm x verdict x model.
 * Cells are round-robinned in seeded-shuffled order so every cell contributes
 * before any cell is drained twice — wins AND failures both make the queue.
 * target = max(min, ceil(rate * n)), capped at n. Deterministic under seed;
 * input never mutated.
 */
function pickSpotChecks(records, { rate = 0.1, min = 20, seed = 42 } = {}) {
  const rows = (records || []).filter(Boolean);
  if (!rows.length) return [];
  const target = Math.min(rows.length, Math.max(min ?? 20, Math.ceil((rate ?? 0.1) * rows.length)));
  const cells = new Map();
  for (const r of rows) {
    const key = `${r.arm ?? 'unknown'}|${r.verdict ?? 'unknown'}|${r.model ?? 'unknown'}`;
    if (!cells.has(key)) cells.set(key, []);
    cells.get(key).push(r);
  }
  const sortedKeys = [...cells.keys()].sort();
  sortedKeys.forEach((key, i) => {
    cells.set(key, shuffleWithSeed(cells.get(key), seed + i + 1).order);
  });
  const cellOrder = shuffleWithSeed(sortedKeys, seed).order;
  const cursors = new Map(sortedKeys.map((k) => [k, 0]));
  const picked = [];
  while (picked.length < target) {
    let progressed = false;
    for (const key of cellOrder) {
      if (picked.length >= target) break;
      const members = cells.get(key);
      const cursor = cursors.get(key);
      if (cursor < members.length) {
        const r = members[cursor];
        cursors.set(key, cursor + 1);
        picked.push({
          ...r,
          reviewId: `spot-${String(picked.length + 1).padStart(4, '0')}-${r.taskId ?? 'task'}-${r.arm ?? 'arm'}`,
        });
        progressed = true;
      }
    }
    if (!progressed) break;
  }
  return picked;
}

// ---------------------------------------------------------------------------
// JSONL review queue
// ---------------------------------------------------------------------------

/** Writes items as JSONL (one object per line, trailing newline included). */
function writeReviewQueue(items, outPath) {
  const dir = path.dirname(outPath);
  if (dir && dir !== '.') fs.mkdirSync(dir, { recursive: true });
  const body = (items || []).map((item) => JSON.stringify(item)).join('\n');
  fs.writeFileSync(outPath, body ? body + '\n' : '');
  return { written: (items || []).length, path: outPath };
}

function readJsonl(filePath, label) {
  const lines = String(fs.readFileSync(filePath, 'utf8')).split(/\r?\n/);
  const out = [];
  lines.forEach((line, idx) => {
    if (!line.trim()) return;
    try {
      out.push(JSON.parse(line));
    } catch (e) {
      throw new Error(`${label}: line ${idx + 1} is not valid JSON (${e.message})`);
    }
  });
  return out;
}

/** Lenient variant for third-party files: corrupt rows become error strings. */
function readJsonlLenient(filePath) {
  const rows = [];
  const errors = [];
  String(fs.readFileSync(filePath, 'utf8')).split(/\r?\n/).forEach((line, idx) => {
    if (!line.trim()) return;
    try {
      rows.push(JSON.parse(line));
    } catch (e) {
      errors.push(`decision line ${idx + 1}: not valid JSON (${e.message})`);
    }
  });
  return { rows, errors };
}

function readReviewQueue(filePath) {
  return readJsonl(filePath, 'readReviewQueue');
}

// ---------------------------------------------------------------------------
// Merging human decisions
// ---------------------------------------------------------------------------

/**
 * Merges human decisions ({reviewId, verdict, notes?} per JSONL line) onto the
 * queued spot checks. Every decision must reference a known reviewId and carry
 * a verdict from VERDICT_ENUM; duplicates and unknown ids become errors rather
 * than being silently dropped or double-applied. Returns {merged, errors}.
 */
function mergeHumanReviews(queuePath, decisionsPath) {
  const items = readReviewQueue(queuePath);
  const { rows: decisions, errors: parseErrors } = readJsonlLenient(decisionsPath);
  const byId = new Map(items.map((it) => [it.reviewId, it]));
  const seenDecisions = new Set();
  const errors = [...parseErrors];
  const mergedById = new Map();
  decisions.forEach((d, idx) => {
    const lineNo = idx + 1;
    if (!d || typeof d !== 'object') {
      errors.push(`decision ${lineNo}: not an object`);
      return;
    }
    if (!d.reviewId || !byId.has(d.reviewId)) {
      errors.push(`decision ${lineNo}: unknown reviewId '${d.reviewId ?? ''}'`);
      return;
    }
    if (!VERDICT_ENUM.includes(d.verdict)) {
      errors.push(`decision ${lineNo}: verdict must be one of ${VERDICT_ENUM.join('|')} (got '${d.verdict ?? ''}')`);
      return;
    }
    if (seenDecisions.has(d.reviewId)) {
      errors.push(`decision ${lineNo}: duplicate decision for reviewId '${d.reviewId}'`);
      return;
    }
    seenDecisions.add(d.reviewId);
    mergedById.set(d.reviewId, { ...byId.get(d.reviewId), humanVerdict: d.verdict, humanNotes: d.notes ?? null });
  });
  return { merged: [...mergedById.values()], errors };
}

// ---------------------------------------------------------------------------
// Human-vs-judge agreement
// ---------------------------------------------------------------------------

/**
 * Exact agreement between judge and human verdicts joined on reviewId, plus a
 * confusion breakdown along the ordinal scale
 * unverifiable(-1) < incorrect(0) < partial(1) < correct(2):
 *   confirmed — identical verdicts
 *   upgraded  — human rated strictly higher than the judge
 *   overturned— human rated strictly lower than the judge
 * Wilson CI via src/equivalence.js.
 */
function humanAgreement(judgeRecords, humanRecords) {
  const judges = new Map((judgeRecords || []).filter(Boolean).map((r) => [r.reviewId, r.verdict]));
  let pairs = 0;
  let confirmed = 0;
  let upgraded = 0;
  let overturned = 0;
  for (const h of humanRecords || []) {
    if (!h || !judges.has(h.reviewId)) continue;
    const jv = judges.get(h.reviewId);
    const hv = h.humanVerdict ?? h.verdict;
    if (!VERDICT_ENUM.includes(jv) || !VERDICT_ENUM.includes(hv)) continue;
    pairs += 1;
    if (jv === hv) confirmed += 1;
    else if ((VERDICT_RANK[hv] ?? -99) > (VERDICT_RANK[jv] ?? 99)) upgraded += 1;
    else overturned += 1;
  }
  return {
    pairs,
    agreed: confirmed,
    exactRate: pairs ? confirmed / pairs : 0,
    wilson: wilsonInterval(confirmed, pairs),
    confusion: { confirmed, upgraded, overturned },
  };
}

module.exports = {
  VERDICT_RANK,
  pickSpotChecks,
  writeReviewQueue,
  readReviewQueue,
  mergeHumanReviews,
  humanAgreement,
};
