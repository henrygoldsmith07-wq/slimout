'use strict';

/**
 * Omission references: the stage that makes compression reversible.
 *
 * Runs AFTER all preservation guarantees and BEFORE redaction. It compares the
 * compressed text against the raw source line by line (one linear multiset
 * pass, no quadratic scans) and, for every significant block of raw lines the
 * compressor dropped, ensures the emitted text carries a compact reference:
 *
 *   … 214 lines omitted [slimout:7f2a:L41-L254]
 *
 * Two behaviours:
 *   1. Upgrade — when the compressor already wrote a generic placeholder
 *      (`… 214 lines omitted …`, `… 5 json lines omitted …`, …), the
 *      placeholder is paired with its dropped block and rewritten in place
 *      into the reference form. The wording keeps its original prefix so
 *      anything matching the old text still matches.
 *   2. Insert — when a significant block was dropped silently, a reference
 *      line is inserted at the point of omission.
 *
 * The reference never changes what is kept: this stage can only add marker
 * lines or rewrite placeholder lines, so every preservation guarantee that
 * held before it still holds after.
 *
 * Exactness contract (see src/recover.js): the id is derived from the raw
 * source text, and L41-L254 are 1-based line numbers OF THAT SOURCE. Expanding
 * a reference returns exactly those lines. A reference can never reach outside
 * its own source or its own block.
 */

const recover = require('./recover');

// Generic placeholders the compressors emit today. Only lines matching this
// are eligible for in-place upgrade; a raw log that happens to contain such a
// line is consumed by the kept-matching pass first and never upgraded.
const PLACEHOLDER_RE = /^…\s*[\d,]*\s*[a-z()\/-]*\s*(?:lines?|items?|frames?|results?|testcases?)\s*(?:\)?\s*)?(?:omitted|suppressed)\b/i;

const DEFAULTS = {
  enabled: true,
  // A dropped block is "significant" at this many lines. Smaller gaps are
  // usually adjacent noise and the critical-line guarantee already re-adds
  // anything failure-critical that lived there.
  minRun: 3,
  // Upper bound on reference lines added to one output. Beyond it the blocks
  // still appear in the structured `omissions` metadata (their refs are
  // deterministic and recoverable) but no more marker lines are inserted.
  maxMarkers: 40,
};

function resolveOmissionPolicy(config) {
  const o = (config && config.recoverOmissions) || {};
  const num = (v, d) => {
    const n = typeof v === 'number' ? v : parseFloat(v);
    return Number.isFinite(n) ? n : d;
  };
  return {
    enabled: o.enabled === undefined || o.enabled === null ? DEFAULTS.enabled : !!o.enabled,
    minRun: Math.max(1, Math.round(num(o.minRun, DEFAULTS.minRun))),
    maxMarkers: Math.max(1, Math.round(num(o.maxMarkers, DEFAULTS.maxMarkers))),
  };
}

/**
 * Align emitted lines against raw lines and return the kept mask.
 * Multiset semantics: an emitted line marks ONE raw occurrence kept, so
 * duplicate lines cannot over-claim. Lines the compressor rewrote (headers,
 * summary rewrites, structural transforms, placeholders) match nothing and
 * claim nothing. `posOfRaw` maps each claimed raw index to its emitted index.
 */
function align(rawLines, emittedLines) {
  const posOfRaw = new Map();
  const index = new Map(); // trimmed key -> raw indices (FIFO)
  for (let i = 0; i < rawLines.length; i++) {
    const key = rawLines[i].trim();
    if (!key) continue;
    let list = index.get(key);
    if (!list) { list = []; index.set(key, list); }
    list.push(i);
  }
  for (let j = 0; j < emittedLines.length; j++) {
    const key = emittedLines[j].trim();
    if (!key || PLACEHOLDER_RE.test(key)) continue;
    const list = index.get(key);
    if (list && list.length) posOfRaw.set(list.shift(), j);
  }
  return posOfRaw;
}

function keptMask(rawLines, emittedLines) {
  const posOfRaw = align(rawLines, emittedLines);
  const kept = new Uint8Array(rawLines.length);
  for (const rawIdx of posOfRaw.keys()) kept[rawIdx] = 1;
  return kept;
}

/** Dropped runs of >= minRun raw lines, in document order. */
function droppedRuns(rawLines, kept, minRun) {
  const runs = [];
  let i = 0;
  while (i < rawLines.length) {
    if (kept[i]) { i++; continue; }
    const start = i;
    while (i < rawLines.length && !kept[i]) i++;
    const end = i - 1; // inclusive
    if (end - start + 1 >= minRun) runs.push({ start, end, count: end - start + 1 });
  }
  return runs;
}

/**
 * Where a marker for `run` belongs in the emitted text: just after the emitted
 * line that consumed the nearest kept raw line above the run (the point where
 * the block was dropped). Returns an insertion index into emittedLines.
 */
function insertIndexFor(run, rawLines, posOfRaw) {
  for (let i = run.start - 1; i >= 0; i--) {
    const p = posOfRaw[i];
    if (p !== undefined) return p + 1;
  }
  return 0;
}

/**
 * Apply omission references to one compression result.
 *
 * @param {string} rawText    sanitized raw source (the exact text compressed)
 * @param {string} emittedText compressed result (post-guarantee, pre-redaction)
 * @param {object} opts
 *   cwd      string  project root; the recovery source is recorded under
 *                    <cwd>/.slimout/raw/sources/ so the reference resolves
 *   label    string  command label for diagnostics
 *   config   object  user config (recoverOmissions section)
 *   register (text, label) => descriptor | null   injectable store (tests)
 * @returns {{ text, omissions, source }} — `text` is the emitted text with
 *   references in place (identical to the input when nothing qualifies),
 *   `omissions` lists every referenced block with its ref and range, and
 *   `source` is the registered recovery descriptor (or null when nothing was
 *   recorded / store disabled).
 */
function applyOmissions(rawText, emittedText, opts = {}) {
  const policy = resolveOmissionPolicy(opts.config);
  const raw = String(rawText == null ? '' : rawText);
  let emitted = String(emittedText == null ? '' : emittedText);
  const empty = {
    text: emitted,
    omissions: [],
    source: null,
    policy: { minRun: policy.minRun, maxMarkers: policy.maxMarkers },
  };
  if (!policy.enabled || !raw || !emitted) return empty;

  const rawLines = raw.split('\n');
  const emittedLines = emitted.split('\n');

  // 1. kept mask + dropped runs
  const posOfRaw = align(rawLines, emittedLines);
  const kept = new Uint8Array(rawLines.length);
  for (const rawIdx of posOfRaw.keys()) kept[rawIdx] = 1;

  // Placeholders that survived the kept pass (they matched no raw line), with
  // their emitted positions, in document order.
  const placeholders = [];
  for (let j = 0; j < emittedLines.length; j++) {
    const key = emittedLines[j].trim();
    if (key && PLACEHOLDER_RE.test(key)) placeholders.push(j);
  }

  let runs = droppedRuns(rawLines, kept, policy.minRun);
  // A run backed by a placeholder always gets a reference, no matter how
  // short: the compressor itself declared the block omitted.
  if (placeholders.length) {
    const minRunRuns = droppedRuns(rawLines, kept, 1);
    const covered = new Set(runs.map((r) => r.start));
    for (const r of minRunRuns) if (!covered.has(r.start)) runs.push(r);
    runs.sort((a, b) => a.start - b.start);
  }
  if (!runs.length) return empty;

  // 2. one source id for the whole raw text; refs share it, ranges differ.
  const register = typeof opts.register === 'function'
    ? opts.register
    : (text, label) => recover.registerSource(opts.cwd, text, label);
  let source = null;
  try { source = register(raw, opts.label || ''); } catch { source = null; }
  if (!source) {
    // No store, no references: fail open to the current emitted text rather
    // than emitting refs that cannot resolve.
    return { ...empty, omissions: runs.map((r) => ({ startLine: r.start + 1, endLine: r.end + 1, count: r.count, ref: null })) };
  }

  // 3. build the edit plan: upgrade placeholders first, then insert markers.
  const ops = new Map(); // emitted index -> replacement text
  const inserts = [];   // { at, text } inserted AFTER index `at`
  const usedPlaceholders = new Set();
  const omissions = [];

  let markerBudget = policy.maxMarkers;
  for (const run of runs) {
    const startLine = run.start + 1;
    const endLine = run.end + 1;
    const ref = recover.formatRef(source.id, startLine, endLine);
    const marker = recover.omissionMarker(run.count, source.id, startLine, endLine);
    const at = insertIndexFor(run, rawLines, posOfRaw);

    // Pair with a placeholder sitting at (or within ±2 lines of) the point of
    // omission — the compressor's own marker for this block.
    let paired = -1;
    for (const p of placeholders) {
      if (usedPlaceholders.has(p)) continue;
      if (Math.abs(p - at) <= 2) { paired = p; break; }
    }
    if (paired >= 0) {
      usedPlaceholders.add(paired);
      ops.set(paired, marker);
      omissions.push({ ref, id: source.id, startLine, endLine, count: run.count, marker, replacedPlaceholder: true });
      continue;
    }
    if (markerBudget <= 0) {
      omissions.push({ ref, id: source.id, startLine, endLine, count: run.count, marker, replacedPlaceholder: false, markerOmitted: true });
      continue;
    }
    markerBudget--;
    inserts.push({ at, text: marker });
    omissions.push({ ref, id: source.id, startLine, endLine, count: run.count, marker, replacedPlaceholder: false });
  }

  // 4. render: walk emitted lines, applying replacements and insertions.
  const out = [];
  const insertsByAt = new Map();
  for (const ins of inserts) {
    let list = insertsByAt.get(ins.at);
    if (!list) { list = []; insertsByAt.set(ins.at, list); }
    list.push(ins.text);
  }
  for (let j = 0; j < emittedLines.length; j++) {
    const repl = ops.get(j);
    if (repl !== undefined) out.push(repl);
    else out.push(emittedLines[j]);
    const insHere = insertsByAt.get(j);
    if (insHere) out.push(...insHere);
  }
  // Insertions before the first emitted line.
  const insTop = insertsByAt.get(-1);
  if (insTop) out.unshift(...insTop);

  return {
    text: out.join('\n'),
    omissions,
    source: {
      id: source.id,
      sha256: source.sha256,
      path: source.path,
      linesStored: source.linesStored != null ? source.linesStored : rawLines.length,
      truncated: !!source.truncated,
    },
    policy: { minRun: policy.minRun, maxMarkers: policy.maxMarkers },
  };
}

module.exports = {
  PLACEHOLDER_RE,
  DEFAULTS,
  resolveOmissionPolicy,
  keptMask,
  droppedRuns,
  applyOmissions,
};
