'use strict';

/**
 * SLIMOUT Importance — "if this disappears, how likely is the agent to decide
 * worse?"
 *
 * ------------------------------------------------------------------
 * WHAT THIS IS NOT
 * ------------------------------------------------------------------
 * This is NOT a probability, and it must never be reported as one. The signals
 * below are hand-written heuristics; they have not been calibrated against
 * outcomes, so a score of 0.8 does not mean "80% likely to matter". Calling it
 * a confidence would be the same error the risk model avoids — presenting a
 * ranking as if it were a measurement.
 *
 * So the output is a BAND (high / medium / low) plus the named signals that
 * produced it. A band is a claim the evidence supports: "this ranks above that".
 * The reasons are what make it auditable, and they are the part a human or an
 * agent should actually read.
 *
 * ------------------------------------------------------------------
 * WHY IT IS SEPARATE FROM THE RISK MODEL
 * ------------------------------------------------------------------
 * `src/risk-model.js` answers a different question — "how likely is this
 * compression to lose something?" — from parser confidence and historical
 * outcomes. This answers "how much would it matter if it did?". A log line that
 * is very likely to survive compression can still be the most important line in
 * the output, and vice versa. Keeping the two apart means neither has to
 * compromise its own calibration.
 *
 * Pure. No I/O. Deterministic for a given input.
 */

/**
 * Signal weights.
 *
 * These are ORDINAL, not probabilistic. Each weight says "this signal is
 * stronger evidence of importance than that one" — nothing more. They are
 * deliberately round numbers so nobody mistakes them for fitted coefficients.
 */
const SIGNALS = [
  {
    id: 'failure',
    weight: 5,
    reason: 'records a failure or error',
    // `\b(error|fail)\b` misses the two most common forms in real build output:
    // `npm ERR!` (an abbreviation with punctuation) and `BUILD FAILURE` /
    // `FAILED` (an inflection, which a word boundary does not match). The
    // validation gate caught both — `npm ERR! code ENOENT` was banded NOISE,
    // which is the worst possible answer for a dependency failure.
    test: (l) => /\b(fail|fails|failed|failing|failure|error|errors|exception|panic|fatal|crash|abort)\b/i.test(l)
      || /\bERR!/.test(l)
      || /\bERR\b/.test(l),
  },
  {
    id: 'assertion',
    weight: 4,
    reason: 'states an expected-vs-actual mismatch',
    // Matches a bare `Expected:` / `Received:` label as well as a full
    // comparison. Jest prints them on their own lines, so requiring the
    // `to equal` clause on the same line missed the value being compared.
    test: (l) => /\b(expected|actual|received)\b\s*:/i.test(l)
      || /\b(expected|actual)\b.*\b(to (be|equal|match)|but)\b/i.test(l)
      || /\bassert(ion)?(error|failed)?\b/i.test(l),
  },
  {
    id: 'diagnostic',
    weight: 4,
    reason: 'carries a compiler or linter diagnostic with a location',
    test: (l) => /:\d+:\d+/.test(l) && /\b(error|warning|TS\d{3,}|E\d{3,})\b/i.test(l),
  },
  {
    id: 'stack-frame',
    weight: 2,
    reason: 'is a stack frame locating the fault',
    test: (l) => /^\s*at\s+\S+/.test(l) || /^\s*File "[^"]+", line \d+/.test(l),
  },
  {
    id: 'change',
    weight: 5,
    reason: 'is a changed line in a diff',
    test: (l) => /^[+-](?![+-]{2})/.test(l),
  },
  {
    id: 'counts',
    weight: 3,
    reason: 'reports a test or build tally',
    // Both orderings occur in real output. `1 failed` puts the number first;
    // Maven's `Tests run: 1, Failures: 1` and Jest's `Tests: 3 failed` put the
    // label first. Only the first form was matched, so a Maven failure summary
    // — the line that says how many tests broke — scored zero.
    test: (l) => /\b\d+\s+(passed|failed|skipped|todo|errors?|warnings?|failures?)\b/i.test(l)
      || /\b(tests?|suites?|specs?|failures?|errors?|passed|failed|skipped)\b\s*:?\s*\d+/i.test(l),
  },
  {
    id: 'security',
    weight: 5,
    reason: 'mentions a credential, permission or vulnerability',
    test: (l) => /\b(secret|token|password|credential|api[_-]?key|unauthorized|forbidden|permission denied|vulnerab|CVE-\d{4})\b/i.test(l),
  },
  {
    id: 'exit-status',
    weight: 4,
    reason: 'records a non-zero exit or process status',
    test: (l) => /\b(exit(ed)?( with)?( code| status)?\s*[:=]?\s*[1-9]\d*|segmentation fault|killed|timed out|timeout)\b/i.test(l),
  },
  {
    id: 'location',
    weight: 2,
    reason: 'names a file path or line number',
    // The extension list is the one place this model has to be broad: a file
    // reference is a strong importance signal in every tool family, and an
    // unlisted extension silently loses it. `.tf` was missing, which made
    // `on main.tf line 10` — the only locator in a Terraform error — invisible.
    test: (l) => /(^|\s)([\w./\\-]+\/[\w./\\-]+|[\w.-]+\.(js|mjs|cjs|ts|tsx|jsx|py|pyi|go|rs|java|kt|kts|rb|php|cs|c|cc|cpp|cxx|h|hpp|m|mm|swift|scala|sql|json|jsonc|ya?ml|toml|tf|tfvars|gradle|xml|html|css|scss|vue|svelte|astro|dart|lua|pl|r|jl|ex|exs|sh|bash|ps1|bat))\b/.test(l),
  },
  {
    id: 'navigation',
    weight: 1,
    reason: 'is a navigation or listing entry',
    test: (l) => /^\s*([\w./\\-]+\/|\S+\s*->\s*\S+|[\w.-]+\.(js|ts|py|go|rs|java))\s*$/.test(l),
  },
  {
    id: 'noise',
    weight: -3,
    reason: 'looks like progress or timing chatter',
    test: (l) => /^\s*(\d+%|\|\s*[\d.]+|.*\b(elapsed|duration|took|downloading|installing|fetching|compiling|building)\b.*)$/i.test(l)
      && !/\b(error|fail|warn)\b/i.test(l),
  },
  {
    id: 'passing',
    weight: -4,
    reason: 'records a passing test or a success line',
    // The build/test SUMMARY is excluded: `✓ Compiled successfully` is a pass
    // marker AND the outcome of the whole run, and letting the negative signal
    // fire on it cancelled the outcome-summary signal, scoring the one line that
    // answers "did this work?" as net-negative.
    test: (l) => {
      if (/\b(compiled successfully|build (completed|succeeded|successful)|built in|all tests passed)\b/i.test(l)) return false;
      return /^\s*(✓|✔|√|PASS|ok\b|passed\b)/i.test(l)
        || /\b\d+\s+passed\b/i.test(l) && !/\b\d+\s+failed\b/i.test(l);
    },
  },
  {
    id: 'outcome-summary',
    weight: 3,
    reason: 'is the build or test outcome summary',
    // A passing run's only important line is the one that says it passed. Without
    // this the summary of a green build ranked as noise, so an agent asking "did
    // this succeed?" got no signal from the one line that answers it.
    //
    // Kept at weight 3, below the failure signals: a summary is worth reading but
    // never outranks an actual diagnostic.
    test: (l) => /\b(compiled successfully|build (completed|succeeded|successful)|built in|all tests passed|tests? passed)\b/i.test(l),
  },
];

const HIGH_THRESHOLD = 5;
const MEDIUM_THRESHOLD = 2;

/** Score one line and report which signals fired. */
function scoreLine(line) {
  const text = String(line == null ? '' : line);
  const fired = [];
  let score = 0;
  if (text.trim()) {
    for (const s of SIGNALS) {
      let hit = false;
      try { hit = s.test(text); } catch { hit = false; }
      if (hit) { fired.push({ id: s.id, weight: s.weight, reason: s.reason }); score += s.weight; }
    }
  }
  return { score, signals: fired };
}

/** Band a numeric score. Ordinal, not probabilistic. */
function bandFor(score) {
  if (score >= HIGH_THRESHOLD) return 'high';
  if (score >= MEDIUM_THRESHOLD) return 'medium';
  if (score > 0) return 'low';
  return 'noise';
}

/**
 * Score a whole document.
 *
 * @returns {{band, score, signals, lineScores, summary}}
 *   `lineScores` is per-line so callers can rank, and `signals` is the aggregate
 *   reason list — deduplicated and ordered by total weight, so the explanation
 *   reads as "these are the kinds of things here", not as a wall of repeats.
 */
function scoreDocument(text, options = {}) {
  const lines = String(text == null ? '' : text).split('\n');
  const maxLines = typeof options.maxLines === 'number' ? options.maxLines : 20000;

  const lineScores = [];
  const tally = new Map();
  let total = 0;
  let peak = 0;

  const limit = Math.min(lines.length, maxLines);
  for (let i = 0; i < limit; i++) {
    const s = scoreLine(lines[i]);
    lineScores.push({ line: i + 1, score: s.score, signals: s.signals.map((f) => f.id) });
    total += s.score;
    if (s.score > peak) peak = s.score;
    for (const f of s.signals) {
      const cur = tally.get(f.id) || { id: f.id, weight: f.weight, reason: f.reason, count: 0, totalWeight: 0 };
      cur.count++;
      cur.totalWeight += f.weight;
      tally.set(f.id, cur);
    }
  }

  const signals = [...tally.values()].sort((a, b) => b.totalWeight - a.totalWeight || a.id.localeCompare(b.id));

  // The band is driven by the PEAK line, not the mean. A single assertion
  // failure in 10,000 lines of progress output is the most important thing in
  // the document, and averaging would bury it under the noise.
  const band = bandFor(peak);

  return {
    band,
    score: total,
    peakLineScore: peak,
    lines: limit,
    signals,
    lineScores,
    summary: explainBand(band, signals),
  };
}

/**
 * A one-line explanation.
 *
 * Deliberately says "signals" and "ranks", never "probability" or "confidence".
 */
function explainBand(band, signals) {
  const positive = signals.filter((s) => s.weight > 0).slice(0, 3);
  if (band === 'noise' || !positive.length) return 'no high-importance signal found';
  const kinds = positive.map((s) => s.reason).join('; ');
  return `${band} — ${kinds}`;
}

/**
 * Rank the most important lines in a document.
 *
 * Ties keep original order, so the output is stable and a reader can diff two
 * runs of the same command.
 *
 * The text is split ONCE. Re-splitting per entry (`.map(... => text.split('\n')[i])`)
 * made this O(lines²): every entry paid a fresh scan-and-copy of the whole
 * document, so ranking a 20k-line build log cost ~12s while scoring it cost
 * 54ms — and `slimout importance` runs both. The index into a single split is
 * identical text, identical order.
 */
function rankLines(text, options = {}) {
  const limit = typeof options.limit === 'number' ? options.limit : 20;
  const doc = scoreDocument(text, options);
  const lines = String(text == null ? '' : text).split('\n');
  return doc.lineScores
    .map((entry, index) => ({ ...entry, text: lines[index] }))
    .filter((e) => e.score > 0)
    .sort((a, b) => b.score - a.score || a.line - b.line)
    .slice(0, limit);
}

module.exports = {
  SIGNALS,
  HIGH_THRESHOLD,
  MEDIUM_THRESHOLD,
  scoreLine,
  bandFor,
  scoreDocument,
  rankLines,
  explainBand,
};
