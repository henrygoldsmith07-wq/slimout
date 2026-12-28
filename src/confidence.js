'use strict';

// Compression confidence: a deterministic [0..1] score for how much of the
// signal in raw output survived a filtering pass. Pure — no I/O, no clock.
// Two signals:
//   criticalCoverage — fraction of the top-K highest-scored raw lines
//                      (scoreLine from prioritize) present in emitted text
//   fieldRetention   — fraction of critical fields (filenames/paths,
//                      line:col refs, error codes) still findable in emitted

const { scoreLine } = require('./prioritize');
const { extractAllFields } = require('./fields');

// K for critical-line coverage.
const TOP_K = 15;

// K for the post-filter critical-line guarantee (append missing top lines).
const GUARANTEE_K = 10;

// Field categories whose loss makes output useless for an agent fixing code.
const CRITICAL_FIELD_IDS = ['filename', 'path', 'line_number', 'column', 'error_type'];

// Fields count toward retention only when they sit on a FAILURE-GRADE line
// (FAIL header, assertion, stack frame). Mere path mentions (✓ passing lines
// score ~10 in prioritize) are noise by definition; counting their filenames
// made large well-parsed logs look untrustworthy and starved the adaptive
// ladder of evidence.
const FIELD_LINE_MIN_SCORE = 50;

function rankedLines(rawText) {
  const lines = String(rawText == null ? '' : rawText).split('\n');
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) continue;
    const score = scoreLine(line);
    if (score > 0) out.push({ i, line, score });
  }
  // Highest semantic score first; ties keep original document order.
  out.sort((a, b) => b.score - a.score || a.i - b.i);
  return out;
}

function topCriticalLines(rawText, k = TOP_K) {
  return rankedLines(rawText).slice(0, k);
}

function emittedSet(emittedText) {
  return new Set(String(emittedText == null ? '' : emittedText).split('\n').map((l) => l.trim()));
}

function criticalCoverage(rawText, emittedText, k = TOP_K, ranked) {
  const have = emittedSet(emittedText);
  const top = (ranked || rankedLines(rawText)).slice(0, k);
  if (!top.length) return 1;
  let found = 0;
  for (const c of top) if (have.has(c.line.trim())) found++;
  return found / top.length;
}

function fieldRetention(rawText, emittedText, scored) {
  const raw = String(rawText == null ? '' : rawText);
  const emitted = String(emittedText == null ? '' : emittedText);
  // Only fields that appear on semantically critical lines are worth counting.
  // A filename inside a ✓ passing-noise line is not information an agent needs
  // back — counting it made every large, well-parsed log look untrustworthy
  // and drowned the ladder in false conservatism. Failure-relevant retention
  // is the quantity the retention benchmarks grade, so measure that here too.
  const criticalLines = scored
    ? scored.filter((r) => r.score >= FIELD_LINE_MIN_SCORE).map((r) => r.line)
    : raw.split('\n').filter((line) => scoreLine(line) >= FIELD_LINE_MIN_SCORE);
  // Which candidate values actually occur on a critical-grade line.
  //
  // Asked as `unique.filter((v) => criticalLines.some((l) => l.includes(v)))`
  // this is one full substring scan per field per line - ~10^6 searches on a
  // 2000-line log, and it dominated the whole pipeline (1654ms against 5ms for
  // the parser itself: a 1865x overhead). Joining the lines first only moved
  // the quadratic term onto the field count, which grows with the input too
  // (4x input still cost 20x).
  //
  // Answered the other way round: run the extractor over the critical lines
  // alone. The values found there are exactly the ones being asked for, by
  // construction, and extraction is linear in what it scans.
  const criticalBlob = criticalLines.join('\n');
  let onCritical = {};
  try { onCritical = extractAllFields(criticalBlob); } catch { onCritical = {}; }
  const onCriticalSet = new Set();
  for (const id of CRITICAL_FIELD_IDS) {
    const arr = onCritical[id];
    if (Array.isArray(arr)) for (const v of arr) onCriticalSet.add(v);
  }
  // If the extractor recognises nothing in the critical lines, fall back to
  // the direct scan: a parser that understands no field syntax must not be
  // reported as having retained everything.
  let relevant;
  if (onCriticalSet.size) {
    relevant = [...onCriticalSet];
  } else {
    // Nothing recognisable in the critical lines, so fall back to a direct scan
    // of the whole document. Only this branch needs every field in the raw
    // text; running that extractor unconditionally put a full regex pass over
    // the document in front of every confidence computation, and the profile
    // attributed 24% of the whole pipeline to it.
    let fields = {};
    try { fields = extractAllFields(raw); } catch { fields = {}; }
    const candidates = [];
    for (const id of CRITICAL_FIELD_IDS) {
      const arr = fields[id];
      if (Array.isArray(arr)) candidates.push(...arr);
    }
    relevant = [...new Set(candidates)].filter((v) => criticalBlob.includes(v));
  }
  if (!relevant.length) return 1;
  let kept = 0;
  for (const v of relevant) if (emitted.includes(v)) kept++;
  return kept / relevant.length;
}

function computeConfidence({ rawText, emittedText, topK } = {}) {
  // One scored pass over the document feeds coverage, retention and the
  // measurable flag; scoring the same lines three times cost the rest of the
  // confidence stage.
  const ranked = rankedLines(rawText);
  const cov = criticalCoverage(rawText, emittedText, topK || TOP_K, ranked);
  const ret = fieldRetention(rawText, emittedText, ranked);
  // A confidence number is only evidence if it had something to measure.
  //
  // `criticalCoverage` scores the top-K highest-priority raw lines, and
  // `fieldRetention` scores critical fields found on those lines. When the raw
  // output contains no error-shaped lines there IS no top-K and there are no
  // fields, so both return their empty-input value of 1 and the average reports
  // a perfect score.
  //
  // That is not a rounding artefact, it is the whole failure this module had:
  // `git diff` and `ls -R` exit 0, contain nothing that looks like an error, and
  // were reported at confidence 1.00 while being reduced to
  // `✓ passed (27 lines suppressed)` — every changed line destroyed, at a
  // confidence of certainty. A caller that reads 1.00 as "safe" is reading a
  // number with no denominator behind it.
  //
  // `measurable` says whether there was a denominator. It does NOT change the
  // score: `src/thresholds.json` was learned by sweeping this value alone, so
  // altering its meaning would silently invalidate the artifact every adaptive
  // decision rests on. The flag is reported alongside so a reader can tell a
  // measured 1.00 from an empty one.
  return {
    confidence: (cov + ret) / 2,
    measurable: ranked.length > 0,
    criticalLinesFound: ranked.length,
    details: { criticalCoverage: cov, fieldRetention: ret },
  };
}

// Top-K scored raw lines missing from emitted, capped at `k`, returned in
// original document order so appended context reads naturally.
//
// Membership is SUBSTRING containment, not whole-line equality.
//
// The question this answers is "does the output still carry this line's
// information?", and whole-line equality answers a stricter, wrong question.
// A parser that legitimately reformats — the vitest parser merging a per-test
// row into the FAIL header that names the same test — produces output lines that
// do not exist in the input. Exact matching sees every constituent as missing and
// appends it back, which both undoes the reformatting and makes the output
// LARGER than the raw text it was compressing: a 30-failure run came out at
// -12% reduction for that reason alone.
//
// Containment is the correct semantics here rather than a loosening of them: if
// a raw line is a substring of something emitted, its information is present.
//
// It does need a token boundary, or a shorter identifier swallows a longer one:
// `FAIL unique-case-1` is a prefix of `FAIL unique-case-15`, and treating that as
// "already retained" silently drops a real failure from the guarantee. So a
// containment hit only counts when the surrounding characters cannot continue the
// same token.
const TOKEN_CHAR = /[\w-]/;
function carriesLine(haystack, key) {
  let from = 0;
  for (;;) {
    const at = haystack.indexOf(key, from);
    if (at < 0) return false;
    const after = haystack[at + key.length];
    const before = haystack[at - 1];
    if ((after === undefined || !TOKEN_CHAR.test(after))
      && (before === undefined || !TOKEN_CHAR.test(before))) return true;
    from = at + 1;
  }
}

function guaranteeCriticalLines(rawText, emittedText, k = GUARANTEE_K) {
  const haystack = String(emittedText == null ? '' : emittedText);
  const have = emittedSet(haystack);
  const seen = new Set();
  const picked = [];
  for (const c of rankedLines(rawText)) {
    if (picked.length >= k) break;
    const key = c.line.trim();
    if (!key) continue;
    if (have.has(key) || seen.has(key)) continue;
    seen.add(key);
    // Reformatting can carry the line inside a longer one, so fall back to
    // containment before declaring it lost. Bounded by k plus the scan.
    if (haystack.includes(key) && carriesLine(haystack, key)) continue;
    picked.push(c);
  }
  picked.sort((a, b) => a.i - b.i);
  return picked.map((c) => c.line);
}

function applyCriticalGuarantee(rawText, emittedText, k = GUARANTEE_K) {
  const extra = guaranteeCriticalLines(rawText, emittedText, k);
  if (!extra.length) return { text: emittedText, appended: [] };
  const base = emittedText ? String(emittedText).replace(/\n+$/, '') : '';
  return { text: base ? `${base}\n${extra.join('\n')}` : extra.join('\n'), appended: extra };
}

// Raw-output fallback policy defaults. Enabled by default with safe caps so a
// filtering pass that loses signal falls back to honest raw output.
const RAW_FALLBACK_DEFAULTS = { enabled: true, maxRawChars: 20000, minConfidence: 0.4, minReductionPct: 10 };

function resolveRawFallback(config) {
  const rf = config && typeof config.rawFallback === 'object' && config.rawFallback !== null ? config.rawFallback : {};
  const num = (v, dflt) => {
    const n = typeof v === 'number' ? v : parseFloat(v);
    return Number.isFinite(n) ? n : dflt;
  };
  return {
    enabled: rf.enabled !== undefined && rf.enabled !== null ? !!rf.enabled : RAW_FALLBACK_DEFAULTS.enabled,
    maxRawChars: Math.max(0, num(rf.maxRawChars, RAW_FALLBACK_DEFAULTS.maxRawChars)),
    minConfidence: Math.min(1, Math.max(0, num(rf.minConfidence, RAW_FALLBACK_DEFAULTS.minConfidence))),
    minReductionPct: Math.max(0, num(rf.minReductionPct, RAW_FALLBACK_DEFAULTS.minReductionPct)),
  };
}

/**
 * Raw-fallback policy. Two distinct triggers with different caps:
 *
 *   confidence trigger (safety)  — output was NOT understood; the raw text is
 *                                  the honest answer, so maxRawChars does NOT
 *                                  apply. Too much output beats silently
 *                                  removed critical information.
 *   reduction trigger (cosmetic) — filtering barely helped; emitting the raw
 *                                  body is polite, not protective, so the
 *                                  size cap DOES apply.
 */
function shouldFallbackToRaw({ reductionPct, confidence, rawChars, rawFallback }) {
  if (!rawFallback || !rawFallback.enabled) return false;
  if (!(Number.isFinite(rawChars) && rawChars > 0)) return false;
  const safetyFail = Number.isFinite(confidence) && confidence < rawFallback.minConfidence;
  if (safetyFail) return true;
  if (!(Number.isFinite(rawChars) && rawChars <= rawFallback.maxRawChars)) return false;
  return reductionPct < rawFallback.minReductionPct;
}

module.exports = {
  TOP_K,
  GUARANTEE_K,
  CRITICAL_FIELD_IDS,
  FIELD_LINE_MIN_SCORE,
  RAW_FALLBACK_DEFAULTS,
  rankedLines,
  topCriticalLines,
  criticalCoverage,
  fieldRetention,
  computeConfidence,
  // Exported so the scaling of this stage can be gated directly: it is the
  // hottest thing the pipeline runs, and it once scanned every critical line
  // once per field value.
  fieldRetention,
  criticalCoverage,
  guaranteeCriticalLines,
  applyCriticalGuarantee,
  resolveRawFallback,
  shouldFallbackToRaw,
};
