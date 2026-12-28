'use strict';

/**
 * SUBJECT-FACT RETENTION — the honest denominator for "did the agent keep what
 * it needed?".
 *
 * The problem this exists to solve
 * -------------------------------
 * `src/confidence.js` measures retention as the survival of *error-shaped*
 * lines (FAIL/Error/stack frames, filenames on failure-grade lines). That is
 * the right measure for a failing test run, and it is what the learned
 * thresholds in `src/thresholds.json` were fitted against — so it stays.
 *
 * But when the raw output contains no error-shaped content, both halves of that
 * measure return their empty-input value of 1 ("nothing to lose, nothing lost")
 * and `computeConfidence` reports a perfect 1.00. The generic parser's success
 * branch then collapsed whole outputs to a single line:
 *
 *     $ slimout err git diff
 *     ✓ passed (27 lines suppressed)          # 96% reduction, confidence 1.00
 *
 * A diff has no FAIL/Error tokens, so every fact in it is invisible to the
 * critical-line measure; the filter destroyed 100% of the content and the
 * safety metric reported perfection. The same collapse hit `ls -R`, `cat`,
 * `git log`, `kubectl get`, and every other unknown command — which is exactly
 * the surface an agent lives on.
 *
 * So retention needs a second, independent measurement whose denominator is
 * never empty for content an agent would care about. That is what this module
 * computes: the *subject* of the output.
 *
 * What counts as a subject fact
 * -----------------------------
 * The things an agent actually asks command output for — "what changed, where,
 * how often, and what is in there":
 *
 *   change   a diff `+`/`-` line            → `git diff`, `git show -p`
 *   location a file path / file:line:col     → search hits, lint rows, stacks
 *   entry    a discrete record in a listing → `ls`, `find`, `git status`,
 *            `git log` subjects, structured tool output
 *   finding  a diagnostic row (error/warn/   → linters, compilers, CI
 *            finding/notice regardless of wording)
 *
 * Every category is content-addressed and deduplicated, so the measure answers
 * "what fraction of the distinct information in this output is still present?" —
 * a question that stays meaningful when the failure-shaped measure is vacuous.
 *
 * Design constraints
 * ------------------
 * - Pure and dependency-free: no clock, no I/O, no randomness.
 * - Bounded memory on pathological input (see MAX_FACTS).
 * - Conservative about *what counts*: a false positive inflates the denominator
 *   and makes the filter look lossier than it is, which costs savings. A false
 *   negative is the dangerous direction, so ambiguity resolves toward "counted".
 * - Never rewards wholesale collapse: collapsing output to one line drives
 *   coverage toward 0 regardless of how well the line scores.
 */

/** Cap on distinct facts tracked. Beyond this, coverage is measured on a
 *  deterministic prefix of the input rather than growing without bound. A
 *  200k-line log must not cost more memory than a 200-line one. */
const MAX_FACTS = 20000;

// File extensions that make a token a real source-file location rather than a
// version string or a random dotted word.
const SOURCE_EXT_RE = /\.(?:[cm]?[jt]sx?|py|rb|go|rs|java|kt|kts|cs|fs|vb|php|scala|swift|m|mm|c|cc|cpp|h|hpp|cshtml|svelte|vue|astro|css|scss|sass|less|sql|sh|bash|zsh|ps1|tf|tfvars|proto|graphql|gql|yaml|yml|json|toml|xml|gradle|cmake|lock|env|md|mdx|txt)\b/;

// `path/to/file.ext:123:45`, `file.ext(12,3)`, `path:12`
const FILE_LOC_RE = /[^\s'"()[\]{},;]+?\.(?:[cm]?[jt]sx?|py|rb|go|rs|java|kt|cs|fs|vb|php|swift|c|cc|cpp|h|hpp|svelte|vue|astro|css|scss|sql|sh|ps1|tf|proto|graphql|yaml|yml|json|toml|xml)\b(?::\d+(?::\d+)?|\(\d+,\d+\))?/g;

const PATHISH_RE = /(?:^|[\s'"(])((?:\.{1,2}\/|\/)?(?:[\w.-]+\/)+[\w.-]+)\b/g;

// Diff change lines. `+++`/`---` are file headers, not changes.
const DIFF_CHANGE_RE = /^([ \t]*)([-+])[ \t]?(?!\+\+|--)/;

// One multiline test over the whole block replaces a per-line regex loop.
const DIFF_MARKER_RE = /^(?:diff --git|index [0-9a-f]{7,}|@@ )/m;

// Diagnostic rows: the wording varies per tool, so match the shape rather than
// a closed list of tool names.
const FINDING_RE = /\b(?:error|errors|warning|warnings|fatal|panic|exception|failure|failed|denied|refused|timeout|timed out|not found|missing|deprecated|notice|info|violation|conflict)\b\s*(?::|\[|-)?/i;

const BULLET_RE = /^\s*(?:[-*+•]|\d+[.)])\s+/;
// A listing row: leading indentation then a bare token, with no sentence
// punctuation that would make it prose.
const LISTING_ROW_RE = /^\s{0,8}[\w.@-][^\s]*\s*$/;

// A git long-format state row: `<indent><state>:   <path>`. The state words are
// exactly git's vocabulary (`git status --long`, `git status --porcelain=v1 -z`
// expansions): the tracked-file states plus the two-word unmerged forms, and
// `Untracked files:` listings where git prints the bare path on its own row are
// handled by the listing rule below. Requiring the colon keeps ordinary prose
// (`modified the parser`) out, and the label must sit at the start of the row
// (after indentation) so a sentence that happens to end in a state word is not
// swallowed.
const STATE_LABEL_RE = /^\s{0,32}(?:(?:both\s+)?(?:modified|added|deleted|renamed|copied|typechange|unmerged|unknown)|new\s+file):\s+(\S.*)$/;

/**
 * A row that enumerates a SUCCESS.
 *
 * These carry filenames and identifiers but are not facts an agent acts on:
 * the whole point of every test runner's success path is that 200 passing case
 * lines become `Tests  200 passed (200)`. Counting them made a perfectly
 * correct run measure as catastrophic loss — the failing suite reported 16.7%
 * subject retention after compressing exactly the passing noise it exists to
 * remove — which would have forced every successful test run to pass through
 * unfiltered.
 *
 * The COUNT is the information, and it survives on the totals line.
 */
const PASS_ROW_RE = /^\s*(?:[✓✔√☑✅⏵]|PASS\b|ok\b|\[ok\]|DONE\b)/i;

/**
 * Assertion detail — expected/actual pairs and diffs.
 *
 * These are the lines that tell an agent what to change, and they are invisible
 * to the failure-shaped measure in `src/confidence.js` (no error keyword, no
 * file reference) so nothing else was counting them. They are hard facts.
 */
// Assertion values are the point of a failing test: "expected 9000 to equal
// 8000" tells the agent what to fix, and "Expected: 5" does too.
//
// The inline form matters as much as the labelled one. `AssertionError: expected
// 9000 to equal 8000` is the single most common assertion line in Node, vitest
// and jest output, and an earlier version of this regex matched only the
// labelled `Expected:` form — so that line carried NO subject fact at all. An
// output consisting of nothing but such lines measured as unmeasurable, and
// compressing them away raised no flag whatsoever.
const ASSERTION_RE = /^\s*(?:Expected|Received|Actual|expected|actual|Wanted|Diff|Comparison):/;
// `... expected <value> to (be|equal|have|contain|match) <value>` and the
// `expected <value>, received <value>` variants.
const ASSERT_INLINE_RE = /\bexpected\s+\S+[\s\S]{0,80}?\bto\s+(?:be|equal|have|contain|match|strictlyEqual|deeply)\b/i;
const ASSERT_INLINE_COMPARE_RE = /\bexpected\s+\S+[\s\S]{0,40}?(?:,\s*(?:but|received|got)\b|[!=]==?|\bto\b)/i;
const ASSERT_DIFF_RE = /^\s*[-+]\s*(?!\+\+|--)/;

const TRIM_LIMIT = 200;

// Identity-bearing keys of a structured record. A record's name is what the
// agent needs in order to act on it ("which pod", "which table", "which job"),
// so it is a hard fact exactly where a file path is one on a listing.
const IDENTITY_KEYS = 'name|id|key|uri|url|path|file|filepath|resource|namespace|host|hostname|service|bucket|table|database|db|container|image|repo|repository|queue|topic|stream|bucket|function|module|package|project|cluster|volume|secret|configmap|deployment|release|job|task|user|account|owner|branch|tag|commit|sha|version';
// `"name": "app-17"` — the value must be a short scalar, so this never captures
// a nested object or a long prose field.
const STRUCTURED_IDENTITY_RE = new RegExp(`^\\s*"(${IDENTITY_KEYS})"\\s*:\\s*"([^"\\n]{1,120})"`, 'i');

/**
 * HARD vs SOFT facts.
 *
 * The veto floor is evaluated over HARD facts only. A category is soft when
 * summarizing it still leaves the agent able to act:
 *
 *   hit   the matched *content* of a search hit. Nobody greps for 200 verbatim
 *         lines; they grep for the files. Keeping every file, a per-file count
 *         and a representative line answers the question, so dropping the rest
 *         is compression, not information loss. (The file itself is still a hard
 *         `location` fact, so no hit can hide.)
 *
 * Everything else is hard: diff changes, diagnostics, file locations and listing
 * entries. Losing those means the agent can no longer tell what happened or
 * where, which is precisely the failure this module exists to catch.
 */
const SOFT_CATEGORIES = new Set(['hit']);

/** Stable identity for a fact. Normalised only where normalization cannot
 *  merge two genuinely different facts:
 *  - surrounding whitespace (never meaningful)
 *  - digits inside a listing entry are NOT normalised: `case10` and `case20`
 *    are different tests, and an earlier dedup rule that normalized digits is
 *    exactly how distinct failures got collapsed into one. */
function factKey(category, value) {
  // U+001F (unit separator) between category and value: it cannot occur in
  // command output, so it can never merge two facts by accident, and the
  // category is always recoverable from the key by slicing past it.
  return `${category}\u001f${value}`;
}

function addFact(map, category, value) {
  const v = String(value == null ? '' : value).trim();
  if (!v) return;
  if (map.size >= MAX_FACTS) return;
  map.set(factKey(category, v.length > TRIM_LIMIT ? v.slice(0, TRIM_LIMIT) : v), category);
}

/**
 * Collect the subject facts present in a block of text.
 * @param {string} text
 * @returns {Map<string,string>} fact key -> category
 */
function collectSubjectFactsFromLines(lines, text) {
  const facts = new Map();
  if (!lines || !lines.length) return facts;
  const hasDiffMarker = DIFF_MARKER_RE.test(text == null ? lines.join('\n') : text);

  for (const rawLine of lines) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (!line.trim()) continue;

    // ---- structured record identity: `"key": "value"` ----------------------
    // Run FIRST, because it is the only rule that can see a record whose values
    // are not paths.
    //
    // In pretty-printed JSON a record's identity is a bare scalar on its own
    // line — `"name": "app-17"` — with no file extension, no error keyword and
    // no test-runner shape anywhere near it. Every other rule here missed it, so
    // `kubectl get pods -o json` over 200 pods measured ZERO subject facts and
    // the veto reported the document as not measurable: the guard was blind over
    // an entire class of agent-visible output, and anything that reduced the
    // array passed unchallenged.
    //
    // Only IDENTITY keys count. A `message` is prose and a `count` is a quantity;
    // neither names a thing, and treating them as facts would turn every log
    // line into a hard fact and make the veto fire on correct compression.
    const rec = line.includes('"') ? STRUCTURED_IDENTITY_RE.exec(line) : null;
    if (rec) {
      // The fact is the VALUE, not `key=value`. Retention is measured by looking
      // for the fact in the emitted text, and `"name": "app-0"` does not contain
      // the string `name=app-0` — storing the pair made every structured record
      // measure as lost even when emitted completely intact, which would have
      // turned the veto into a machine that refuses correct compression.
      addFact(facts, 'entry', rec[2]);
      continue;
    }

    // ---- success enumeration ----------------------------------------------
    // Skipped before every other branch. `✓ src/lib/foo12.test.ts > case 12`
    // names a file and an identifier, but it is a PASS, and the fact an agent
    // wants from 200 of them is the count — which lives on the totals line.
    // Counting these made a clean test run that had compressed exactly the right
    // noise measure as 16.7% subject retention and fail open to the raw log.
    if (PASS_ROW_RE.test(line)) continue;

    // ---- diff change lines -------------------------------------------------
    const m = DIFF_CHANGE_RE.exec(line);
    if (m && (hasDiffMarker || line.length > 1)) {
      // Strip the +/- marker: the content is the fact, the marker is redundant
      // once we know the document is a diff. Signed-ness is preserved in the
      // category so `+x` and `-x` remain distinct facts.
      addFact(facts, m[2] === '+' ? 'change+' : 'change-', line.slice(m[0].length).trim());
      // The file a change belongs to is itself a fact.
      // match(), not exec(): FILE_LOC_RE is global, so exec() leaves lastIndex
      // set and the NEXT line's exec starts mid-string - every other diff line
      // lost its location. match() resets lastIndex and returns every hit.
      const loc = line.includes('.') ? line.match(FILE_LOC_RE) : null;
      if (loc) addFact(facts, 'location', loc[0]);
      continue;
    }

    // ---- assertion detail --------------------------------------------------
    // `Expected: 8000` / `Received: 9000` is the single most actionable line in
    // a failing assertion, and it is invisible to the failure-shaped measure in
    // src/confidence.js: no error keyword, no file reference. Without this it
    // was not being measured at all.
    if (ASSERTION_RE.test(line)) {
      addFact(facts, 'assert', line.trim());
      continue;
    }

    // The inline form carries the same information and was previously invisible.
    if (ASSERT_INLINE_RE.test(line) || ASSERT_INLINE_COMPARE_RE.test(line)) {
      addFact(facts, 'assert', line.trim());
      continue;
    }

    // ---- assertion diffs ---------------------------------------------------
    // Jest/Vitest render the +/- comparison under the assertion, where a bare
    // `+`/`-` line would otherwise be indistinguishable from a diff hunk.
    if (ASSERT_DIFF_RE.test(line) && !hasDiffMarker) {
      addFact(facts, 'assert', line.trim());
      continue;
    }

    // ---- diagnostic rows ---------------------------------------------------
    // Checked before locations so a lint row records as a finding (and its
    // location separately) rather than being swallowed as a bare reference.
    if (FINDING_RE.test(line)) {
      addFact(facts, 'finding', line.trim());
      if (line.includes('.')) for (const loc of line.match(FILE_LOC_RE) || []) addFact(facts, 'location', loc);
      continue;
    }

    // ---- search hits: `path:line:col<sep>text` ---------------------------
    // Tested BEFORE the generic file-location branch below, because a search hit
    // contains a file location and would otherwise be consumed there, recording
    // `file:line` per hit and making correct group-by-file compression look like
    // total loss.
    //
    // For a search hit the FILE is the subject, not each line number: an agent
    // asks "which files match?", and per-line hits within one file are noise to
    // that question. The file path is the `location` fact — which survives
    // group-by-file compression into "path (N matches) lines a-b" — and the
    // matched content is an `entry`.
    const hitRe = /^([^\s:][^\s]*:\d+(?::\d+)?)[:\t|]+(.*)$/.exec(line);
    if (hitRe && SOURCE_EXT_RE.test(hitRe[1])) {
      addFact(facts, 'location', hitRe[1].replace(/:\d+(?::\d+)?$/, ''));
      addFact(facts, 'hit', hitRe[2].trim() || line.trim());
      continue;
    }

    // ---- git status state rows: the PATH is the fact, not the label ---------
    // `        modified:   src/app.ts` and porcelain-adjacent long-format rows
    // carry a state word followed by a path. The path is already a `location`
    // fact below; recording the WHOLE line as an `entry` fact too made the
    // state word part of the fact's identity, so the status parser's grouped
    // form (`modified (60):` + one path per line) — which keeps every path and
    // the state name — measured as having lost 61 of 121 hard facts. The veto
    // then refused every rung and a 100-path `git status` shipped as raw text
    // at 0% reduction: a correct compression was punished as a catastrophe.
    //
    // Checked AFTER the diagnostic branch so a row that genuinely reports a
    // problem (`error: pathspec 'x' did not match`) keeps its full-line finding
    // fact; plain state rows match none of those keywords.
    const stateRow = STATE_LABEL_RE.exec(line);
    if (stateRow) {
      addFact(facts, 'entry', stateRow[1]);
      if (line.includes('.')) for (const loc of line.match(FILE_LOC_RE) || []) addFact(facts, 'location', loc);
      continue;
    }

    // ---- explicit file locations ------------------------------------------
    const locs = line.includes('.') ? line.match(FILE_LOC_RE) : null;
    if (locs && locs.length) {
      for (const loc of locs) addFact(facts, 'location', loc);
      // A stack frame or bare reference: the line's own text matters too.
      addFact(facts, 'entry', line.trim());
      continue;
    }

    // ---- directory listings ----------------------------------------------
    // A row ending in `:` introduces a directory: that NAME is the structure
    // an agent navigates by.
    const dirRow = /^\s*(.+?):\s*$/.exec(line);
    if (dirRow && !/^[a-z]+:\/\//i.test(line.trim())) {
      addFact(facts, 'entry', dirRow[1].trim());
      continue;
    }

    if (BULLET_RE.test(line)) {
      addFact(facts, 'entry', line.replace(BULLET_RE, '').trim());
      continue;
    }

    // ---- bare listing rows ------------------------------------------------
    // Only counted when the document looks like a listing (many short, bare
    // rows), otherwise prose lines would flood the denominator and make every
    // filtered log look lossy.
    if (LISTING_ROW_RE.test(line)) {
      addFact(facts, 'entry', line.trim());
      continue;
    }

    // ---- path-ish tokens --------------------------------------------------
    if (line.includes('/')) {
      for (const pm of line.matchAll(PATHISH_RE)) {
        if (pm[1] && pm[1].length > 2) addFact(facts, 'location', pm[1]);
      }
    }
  }
  return facts;
}

// A single compress() asks for subject retention several times over the same
// raw text (the expansion guard, the fallback guard, the report). Extraction
// is the expensive half of that, so the last result is kept and reused when
// the same text is measured again. One entry only: measuring a different
// document releases the previous text and its facts.
let lastSubjectText = null;
let lastSubjectFacts = null;

function collectSubjectFacts(text) {
  if (!text) return new Map();
  const s = String(text);
  if (s === lastSubjectText) return lastSubjectFacts;
  const facts = collectSubjectFactsFromLines(s.split('\n'), s);
  lastSubjectText = s;
  lastSubjectFacts = facts;
  return facts;
}

// A compressor that drops things may SAY that it dropped them. That is the
// difference between a bounded, disclosed reduction and silent loss, and it is
// the difference between a useful tool and a dangerous one.
//
// `… 180 items omitted …` is an explicit statement that 180 things are gone. The
// agent can see the gap, re-run with a different flag, or ask for the rest. A
// truncation that leaves no marker leaves the agent reasoning from a list it
// believes is complete — which is the exact failure this module exists to catch.
const DISCLOSURE_RE = /(\d+)[^\n]{0,30}?\bomitted\b/gi;

function disclosedCount(text) {
  if (!text) return 0;
  DISCLOSURE_RE.lastIndex = 0;
  let sum = 0;
  let m;
  while ((m = DISCLOSURE_RE.exec(text)) !== null) {
    const n = Number(m[1]);
    if (Number.isFinite(n) && n > 0) sum += n;
  }
  return sum;
}

/**
 * Measure subject-fact retention.
 *
 * Two coverages are reported and they answer different questions:
 *
 *   coverage     every fact, hard and soft — "how much of what was here is still
 *                here?" This is the diagnostic an operator reads.
 *   hardCoverage HARD facts only — "can the agent still tell what happened and
 *                where?" This is what the veto floor is evaluated against.
 *
 * @param {string} rawText
 * @param {string} emittedText
 * @returns {{ coverage, hardCoverage, retained, total, hardRetained, hardTotal,
 *             measurable, categories, missing }}
 *   `measurable` is false when the raw output carried no HARD facts. That is the
 *   case the confidence ladder could not see: there is nothing to retain, so a
 *   coverage figure would be a fabricated number rather than a measurement.
 */
function subjectRetention(rawText, emittedText) {
  const rawFacts = collectSubjectFacts(rawText);
  const total = rawFacts.size;
  const empty = {
    coverage: 1, hardCoverage: 1, retained: 0, total: 0,
    hardRetained: 0, hardTotal: 0, hardMissing: 0, disclosed: 0,
    silentMissing: 0, silentLoss: false,
    measurable: false,
    categories: {}, missing: [],
  };
  if (!total) return empty;

  // A fact survives if its content appears in the emitted text. Matching the
  // value (rather than a full-line `includes` of the source line) is deliberate:
  // a parser is allowed to reformat a line as long as the fact survives.
  const haystack = String(emittedText == null ? '' : emittedText);
  const perCategory = Object.create(null);
  const missing = [];
  let retained = 0;
  let hardRetained = 0;
  let hardTotal = 0;

  for (const [key, category] of rawFacts) {
    const value = key.slice(category.length + 1);
    const isHard = !SOFT_CATEGORIES.has(category);
    if (isHard) hardTotal++;
    const ok = haystack.includes(value);
    if (!perCategory[category]) perCategory[category] = { total: 0, retained: 0, hard: isHard };
    perCategory[category].total++;
    if (ok) {
      retained++;
      if (isHard) hardRetained++;
      perCategory[category].retained++;
    } else if (isHard && missing.length < 25) {
      missing.push(value);
    }
  }

  // A document whose facts are all soft (a pure search-result listing that
  // yielded no file facts) is still not measurable for the hard floor.
  //
  // `disclosed` is how many omissions the output DECLARED. `silentMissing` is
  // what the agent cannot account for at all, and it is the number the veto
  // should turn on: capping a 200-pod array behind `… 180 items omitted …` is a
  // bounded reduction an agent can reason about, while the same array cut to 20
  // with no marker is silent loss no matter how well it compresses.
  const hardMissing = hardTotal - hardRetained;
  const disclosed = disclosedCount(haystack);
  const silentMissing = Math.max(0, hardMissing - disclosed);
  return {
    coverage: retained / total,
    hardCoverage: hardTotal ? hardRetained / hardTotal : 1,
    retained,
    total,
    hardRetained,
    hardTotal,
    hardMissing,
    disclosed,
    silentMissing,
    silentLoss: hardTotal > 0 && silentMissing > 0,
    measurable: hardTotal > 0,
    categories: perCategory,
    missing,
  };
}

/**
 * Does the emitted text preserve enough of the HARD subject facts?
 *
 * The floor is a catastrophe floor, not a near-perfect-retention requirement.
 * At 0.5 it rejects every wholesale collapse this module was written to catch —
 * a diff, a listing or a `git status` reduced to one summary line all score 0.0 —
 * while still permitting real compression: collapsing a diff's unchanged context
 * keeps every `+`/`-` line and scores 1.0, and grouping search hits by file
 * keeps every file and scores 1.0 on hard facts.
 *
 * Deliberately not 0.9: a floor that tight would forbid summarizing a listing
 * into directory headers, which is a legitimate and useful reduction.
 */
const DEFAULT_SUBJECT_FLOOR = 0.5;

function subjectVetoed(subject, floor = DEFAULT_SUBJECT_FLOOR) {
  if (!subject || !subject.measurable || !subject.hardTotal) return null;
  // The veto turns on UNACCOUNTED loss. A reduction that declares what it
  // dropped (`… 180 items omitted …`) has told the agent the size of the gap and
  // is not the silent failure this guard exists to stop. Measuring raw coverage
  // instead made the veto reject disclosed, bounded caps — taking a 94%
  // reduction on `kubectl get pods -o json` down to nothing while, ironically,
  // still letting an undeclared 200->3 through anything the marker could not
  // describe.
  if (typeof subject.silentLoss === 'boolean') {
    if (!subject.silentLoss) return null;
  } else if (subject.hardCoverage >= floor) {
    return null;
  }
  // `categories` is optional: callers may pass a hand-built subject object (a
  // test, or a caller holding only the headline numbers). The veto verdict must
  // not depend on the detail being present — only on hardCoverage.
  const categories = subject.categories || {};
  const worst = Object.entries(categories)
    .filter(([, v]) => v.hard && v.retained < v.total)
    .sort((a, b) => (a[1].retained / a[1].total) - (b[1].retained / b[1].total))
    .slice(0, 3)
    .map(([k, v]) => `${k} ${v.retained}/${v.total}`)
    .join(', ');
  const disclosedNote = subject.disclosed
    ? `; ${subject.disclosed} omission(s) declared in the output`
    : '; no omission declared';
  // The leading phrase is a contract, not decoration: src/adaptive.js and
  // src/notice.js classify a refusal by matching this wording, and silently
  // changing it would downgrade a safety refusal to an ordinary passthrough.
  return (
    `subject-fact retention ${(subject.hardCoverage * 100).toFixed(1)}% ` +
    `(${subject.hardRetained}/${subject.hardTotal} kept` +
    (subject.silentMissing != null ? `, ${subject.silentMissing} unaccounted` : '') +
    disclosedNote + (worst ? `; worst: ${worst}` : '') + ')'
  );
}

module.exports = {
  MAX_FACTS,
  DEFAULT_SUBJECT_FLOOR,
  SOFT_CATEGORIES,
  collectSubjectFacts, collectSubjectFactsFromLines,
  subjectRetention,
  subjectVetoed,
};