'use strict';

const { stripAnsi } = require('./ansi');

// Semantic error prioritization + causal context + cross-command dedup + configurable windows.
// Usage: prioritizeLines(linesWithMeta, { window: 2, maxLines, dedupAcross: Map })

const FILE_REF_RE = /(?:^|\s)((?:[A-Za-z]:)?[A-Za-z0-9_./\\-]+\.(?:ts|js|tsx|jsx|py|rs|go|java|kt|tf|yaml|yml|json|toml)):(\d+)(?::(\d+))?/;
const SEVERITY = {
  error: 100,
  fail: 90,
  assertion: 85,
  typeError: 80,
  reference: 75,
  warn: 50,
  info: 10,
  noise: 0,
};

// scoreLine is pure: the same string always scores the same. It is also the
// single hottest function in the product - it runs up to 12 regex tests per
// line, and the pipeline asks the same question about the same lines from
// several places: computeConfidence ranks every raw line, fieldRetention
// re-scores every line to find the critical ones, applyCriticalGuarantee ranks
// them again, and the adaptive ladder repeats the whole measurement for each
// rung it tries. Measured 103.7ms of a 172ms single-rung pass on a 2000-line
// log, nearly all of it re-deriving answers already computed.
//
// Memoising is exact - not an approximation - and the cache is bounded so a
// huge log cannot grow it without limit.
const SCORE_CACHE_LIMIT = 50000;
const _scoreCache = new Map();

function scoreLine(line) {
  const key = typeof line === 'string' ? line : String(line == null ? '' : line);
  const hit = _scoreCache.get(key);
  if (hit !== undefined) return hit;
  const score = scoreLineUncached(key);
  if (_scoreCache.size >= SCORE_CACHE_LIMIT) _scoreCache.clear();
  _scoreCache.set(key, score);
  return score;
}

/** Drop memoised line scores. Exposed for tests and long-lived processes. */
function clearScoreCache() {
  _scoreCache.clear();
}

function scoreLineUncached(line) {
  // Score the *plain* text. Several rules below anchor at line start, and
  // colourized CI output puts an SGR escape there first, so a coloured
  // "FAIL src/a.test.ts > case 20" scored noise (0) instead of fail (90).
  // capHeadTail ranks by this score when it has to drop lines, so the single
  // most important line in a failing test log was the first thing evicted --
  // but only when the tool emitted colour, which is the default for
  // vitest/jest on most CI providers.
  const raw = stripAnsi(line);
  const t = raw.trim();
  if (!t) return SEVERITY.noise;
  if (/^FAIL\b| FAIL /i.test(raw) || /\bFAILED\b/i.test(raw)) return SEVERITY.fail;
  if (/error TS\d+/i.test(raw) || /Type error:/i.test(raw) || /\berror\b.*TS\d+/i.test(raw)) return SEVERITY.typeError;
  if (/AssertionError|Expected:|Received:|toEqual|toBe\(/.test(raw)) return SEVERITY.assertion;
  if (/^.+:\d+:\d+\s*-\s*error/i.test(raw) || /\bError:/i.test(raw)) return SEVERITY.error;
  if (FILE_REF_RE.test(raw) && /error|fail/i.test(raw)) return SEVERITY.error;
  if (FILE_REF_RE.test(raw)) return SEVERITY.reference;
  if (/\bWARN(ING)?\b/i.test(raw)) return SEVERITY.warn;
  if (/at\s+.+:\d+:\d+/.test(raw) || /❯/.test(raw)) return SEVERITY.reference;
  if (/passed|ok\b/i.test(raw)) return SEVERITY.info;
  return SEVERITY.noise;
}

function withContext(lines, keepIdxSet, windowSize) {
  const out = new Set(keepIdxSet);
  for (const idx of keepIdxSet) {
    for (let d = 1; d <= windowSize; d++) {
      if (idx - d >= 0) out.add(idx - d);
      if (idx + d < lines.length) out.add(idx + d);
    }
  }
  return [...out].sort((a, b) => a - b);
}

function prioritizeLines(lines, opts = {}) {
  const windowSize = opts.window ?? 2;
  const maxLines = opts.maxLines ?? 60;
  const scored = lines.map((line, i) => ({ i, line, score: scoreLine(line) }));
  // Sort by score desc, then original order for tie
  scored.sort((a, b) => b.score - a.score || a.i - b.i);
  // Collect top until maxLines, always include highest scored + totals
  const keep = new Set();
  const MIN_KEEP_SCORE = SEVERITY.warn;
  for (const s of scored) {
    if (keep.size >= maxLines) break;
    if (s.score >= MIN_KEEP_SCORE) keep.add(s.i);
  }
  // Budget left over? Fill with the best remaining lines regardless of
  // threshold so summaries ("5 passed") and references survive when possible.
  // Ties break toward later lines: tails carry the freshest state.
  if (keep.size < maxLines) {
    const rest = scored.filter((s) => !keep.has(s.i));
    rest.sort((a, b) => b.score - a.score || b.i - a.i);
    for (const s of rest) {
      if (keep.size >= maxLines) break;
      keep.add(s.i);
    }
  }
  // If nothing scored high (e.g. unknown tool), fallback to tail
  if (!keep.size) {
    const tail = Math.min(lines.length, maxLines);
    for (let i = lines.length - tail; i < lines.length; i++) keep.add(i);
    return { indices: [...keep].sort((a,b)=>a-b), scored };
  }
  const expanded = withContext(lines, keep, windowSize);
  // Cap after expansion: drop lowest-scored among expanded if over max
  if (expanded.length > maxLines) {
    const keepSet = new Set(expanded);
    const expandedScored = scored.filter(s => keepSet.has(s.i));
    expandedScored.sort((a,b) => b.score - a.score || a.i - b.i);
    const top = new Set(expandedScored.slice(0, maxLines).map(s => s.i));
    return { indices: [...top].sort((a,b)=>a-b), scored };
  }
  return { indices: expanded, scored };
}

// Cross-command dedup: given array of { label, lines }, drop lines already seen in earlier commands
function crossCommandDedup(commandOutputs, opts = {}) {
  const seen = new Set();
  const threshold = opts.threshold ?? 1; // exact trim match
  void threshold;
  const result = [];
  for (const entry of commandOutputs) {
    const { label, lines } = entry;
    const unique = [];
    const dropped = [];
    for (const line of lines) {
      const key = line.trim();
      if (!key) { unique.push(line); continue; }
      if (seen.has(key)) dropped.push(line);
      else { seen.add(key); unique.push(line); }
    }
    result.push({ label, lines: unique, droppedCount: dropped.length });
  }
  return result;
}

module.exports = { scoreLine, clearScoreCache, withContext, prioritizeLines, crossCommandDedup, SEVERITY, FILE_REF_RE };
