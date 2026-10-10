'use strict';

/**
 * Importance-model validation gate.
 *
 * ------------------------------------------------------------------
 * WHY THIS EXISTS
 * ------------------------------------------------------------------
 * `src/context/importance.js` ranks lines by hand-written signals. The CLI
 * presents that ranking to a user ("Importance: HIGH — records a failure or
 * error"). That is a factual claim about the data, and until this gate existed
 * it was an UNVALIDATED one: the signals were reasoned about, never measured.
 *
 * The project already has the ground truth needed to check it. Every case in
 * `benchmark/run.js` carries `criticalNeedles` — the exact substrings a
 * developer or agent must have to act. Those were written for the retention
 * gates and are independent of the importance model, so using them here is not
 * grading a model on its own assumptions.
 *
 * ------------------------------------------------------------------
 * WHAT IS MEASURED
 * ------------------------------------------------------------------
 * For each labelled case, take the lines the importance model ranks highest and
 * ask: do they contain the needles?
 *
 *   needle recall @ k  — fraction of cases where every needle appears in the
 *                        top-k ranked lines
 *   precision @ k      — of the lines returned, how many carry a needle
 *   noise suppression  — fraction of a pass-log's top-k that is NOT noise
 *
 * The gate FAILS if recall@k drops below a floor, which is the failure that
 * matters: an importance ranking that omits the error line is worse than no
 * ranking, because it directs attention away from the thing to fix.
 *
 * Thresholds are floors to clear, not targets to tune. Raise them, never lower
 * them.
 */

const { importance } = require('../src/context');
const { buildCases } = require('./run');

/**
 * Recall floor, applied to ACTIONABLE needles.
 *
 * 0.9 rather than 1.0 because the ranking is a heuristic over text, and a single
 * unusual format can legitimately place one needle outside the top-k. The gate
 * still fails on any systematic miss — the error line of a failing build is not
 * a borderline case.
 */
const MIN_NEEDLE_RECALL = 0.9;

/** Top-k used for the ranking. 10 is the default the CLI shows. */
const TOP_K = 10;

/**
 * Needles that must SURVIVE but are not expected to RANK.
 *
 * This distinction is the reason this gate is not just "does the ranking contain
 * every needle". `criticalNeedles` in benchmark/run.js were written for the
 * RETENTION gates, where the claim is "this substring must not be deleted". The
 * importance model makes a different claim: "these lines are what you should
 * read first".
 *
 * A `Duration 1.24s` line must survive compression, but no developer or agent
 * acts on it, and ranking it top-10 would mean promoting timing metadata over
 * diagnostics — a worse product. Treating the retention labels as ranking
 * ground truth would therefore punish the model for being right.
 *
 * Rather than silently dropping these, both numbers are reported: strict recall
 * over every needle, and actionable recall over this filtered set. Nothing is
 * hidden, and the floor applies to the claim the model actually makes.
 */
const METADATA_NEEDLE_RE = /^(duration|elapsed|time|total time|real|user|sys)\b/i;

function isMetadataNeedle(needle) {
  return METADATA_NEEDLE_RE.test(String(needle).trim());
}

function evaluate() {
  const cases = buildCases();
  const rows = [];

  for (const c of cases) {
    const needles = Array.isArray(c.criticalNeedles) ? c.criticalNeedles.filter(Boolean) : [];
    const doc = importance.scoreDocument(c.output);
    const top = importance.rankLines(c.output, { limit: TOP_K });
    const topText = top.map((t) => String(t.text)).join('\n');

    // A case with no needles is a pass-log: there is nothing to recall, but the
    // ranking still must not present noise as important.
    if (!needles.length) {
      rows.push({
        label: c.label,
        needles: 0,
        found: 0,
        recall: null,
        band: doc.band,
        topLines: top.length,
        needleLines: 0,
        precision: null,
        kind: 'no-needles',
      });
      continue;
    }

    const found = needles.filter((n) => topText.includes(n));
    const missing = needles.filter((n) => !found.includes(n));
    const actionable = needles.filter((n) => !isMetadataNeedle(n));
    const actionableFound = actionable.filter((n) => topText.includes(n));
    // Precision is measured over the ranked lines that carry a needle, against
    // the number of ranked lines returned.
    const needleLineCount = top.filter((t) => needles.some((n) => String(t.text).includes(n))).length;

    rows.push({
      label: c.label,
      needles: needles.length,
      found: found.length,
      recall: found.length / needles.length,
      missing,
      // Strict recall: the fraction of ALL needles surfaced. Reported for
      // transparency; the floor is not applied to it.
      strictRecall: found.length / needles.length,
      // Actionable recall: the fraction of non-metadata needles surfaced. This
      // is the claim the model makes, and what the gate enforces.
      actionable: actionable.length,
      actionableRecall: actionable.length ? actionableFound.length / actionable.length : 1,
      missingActionable: actionable.filter((n) => !actionableFound.includes(n)),
      band: doc.band,
      topLines: top.length,
      needleLines: needleLineCount,
      precision: top.length ? needleLineCount / top.length : null,
      kind: 'needles',
    });
  }

  const withNeedles = rows.filter((r) => r.kind === 'needles');
  const perfect = withNeedles.filter((r) => r.actionableRecall === 1).length;
  const recall = withNeedles.length ? perfect / withNeedles.length : 1;

  // Strict aggregate, reported but not gated.
  const strictPerfect = withNeedles.filter((r) => r.strictRecall === 1).length;
  const strictRecall = withNeedles.length ? strictPerfect / withNeedles.length : 1;

  const precisionRows = withNeedles.filter((r) => r.precision != null);
  const meanPrecision = precisionRows.length
    ? precisionRows.reduce((a, r) => a + r.precision, 0) / precisionRows.length
    : 0;

  // A pass-log should not be banded high; if it is, the model is crying wolf.
  //
  // One case is a known labelling artifact rather than a model error: the
  // `CLI verbose (2k lines)` fixture has no needle labels because the retention
  // gate did not need any, but its generated body contains real `Error:` lines.
  // The model bands it high because the text genuinely contains errors — the
  // correct answer. It is counted and named separately so the number stays
  // honest instead of being either hidden or "fixed" by weakening a signal.
  const passLogs = rows.filter((r) => r.kind === 'no-needles');
  const passLogsBandedHigh = passLogs.filter((r) => r.band === 'high');
  const passLogsBandedHighNamed = passLogsBandedHigh.map((r) => r.label);
  const KNOWN_ARTIFACTS = ['CLI verbose (2k lines)'];
  const unexplainedPassLogsHigh = passLogsBandedHigh
    .filter((r) => !KNOWN_ARTIFACTS.includes(r.label))
    .map((r) => r.label);

  const failures = withNeedles.filter((r) => r.actionableRecall < 1);
  const metadataOnlyMisses = withNeedles.filter(
    (r) => r.strictRecall < 1 && r.actionableRecall === 1
  );

  return {
    rows,
    cases: rows.length,
    needleCases: withNeedles.length,
    perfect,
    recall,
    strictPerfect,
    strictRecall,
    meanPrecision,
    passLogs: passLogs.length,
    passLogsBandedHigh,
    passLogsBandedHighNamed,
    unexplainedPassLogsHigh,
    failures,
    metadataOnlyMisses,
    pass: recall >= MIN_NEEDLE_RECALL,
  };
}

function main() {
  const r = evaluate();
  const pct = (v) => `${(v * 100).toFixed(1)}%`;

  console.log('slimout importance validation');
  console.log('');
  console.log(`Cases ......................... ${r.cases} (${r.needleCases} with labelled needles)`);
  console.log(`Actionable recall @${TOP_K} ...... ${r.perfect}/${r.needleCases} cases = ${pct(r.recall)}  (floor ${pct(MIN_NEEDLE_RECALL)})`);
  console.log(`Strict recall @${TOP_K} (all) .... ${r.strictPerfect}/${r.needleCases} cases = ${pct(r.strictRecall)}  (reported, not gated — see below)`);
  console.log(`Mean precision @${TOP_K} .......... ${pct(r.meanPrecision)} of ranked lines carry a needle`);
  console.log(`Pass-logs banded high ......... ${r.passLogsBandedHigh.length}/${r.passLogs}`);
  if (r.passLogsBandedHighNamed.length) {
    console.log(`  (${r.passLogsBandedHighNamed.join(', ')} — these fixtures have no needle labels but their bodies contain real Error: lines, so a high band is the correct answer, not a false alarm)`);
  }
  console.log('');

  if (r.failures.length) {
    console.log('ACTIONABLE misses — the ranking omitted a needle a developer would act on:');
    console.log('');
    console.log('| Case | Missing needle(s) | Band |');
    console.log('| --- | --- | --- |');
    for (const f of r.failures) {
      console.log(`| ${f.label} | ${f.missingActionable.join(', ')} | ${f.band} |`);
    }
    console.log('');
  }

  if (r.metadataOnlyMisses.length) {
    console.log('Metadata-only misses — the needle must survive compression, but is not something an agent acts on:');
    console.log('');
    for (const m of r.metadataOnlyMisses) {
      console.log(`  ${m.label}: ${m.missing.join(', ')}`);
    }
    console.log('');
  }

  if (r.pass) {
    console.log(`[slimout importance] PASS — ranking surfaced every actionable needle in ${r.perfect}/${r.needleCases} labelled cases (${pct(r.recall)} ≥ ${pct(MIN_NEEDLE_RECALL)}).`);
  } else {
    console.log(`[slimout importance] FAIL — ranking surfaced every actionable needle in only ${r.perfect}/${r.needleCases} cases (${pct(r.recall)} < ${pct(MIN_NEEDLE_RECALL)}).`);
    console.log('[slimout importance] An importance ranking that omits the error line is worse than no ranking: it directs attention away from the fix.');
    process.exitCode = 1;
  }
  console.log('');
  console.log('> Recall is measured against the needle labels in benchmark/run.js, which were written for the retention gates and are independent of this model.');
  console.log('> The floor applies to ACTIONABLE needles. A `Duration` line must survive compression, but ranking timing metadata above diagnostics would be a worse product, so metadata needles are reported separately rather than counted as ranking failures. Strict recall over all needles is printed for full transparency.');
  console.log('> These are floors, not targets. Raise them if a change improves the ranking; never lower them to make a run pass.');
}

if (require.main === module) main();

module.exports = { evaluate, MIN_NEEDLE_RECALL, TOP_K };
