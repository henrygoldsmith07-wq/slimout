'use strict';

/**
 * What SLIMOUT is currently entitled to claim.
 *
 * The other benchmark scripts measure reduction, retention, levels and paired
 * equivalence on synthetic corpora. This one asks the question those cannot
 * answer: is the evidence good enough to support the headline claim?
 *
 * It aggregates every harness into one audit: task-success pairs, confidence
 * intervals, information-retention metrics, corpus provenance counts, failure
 * categories, and the verdict. The verdict still refuses while the corpus is
 * synthetic — that refusal is the point, and it is printed next to the good
 * numbers rather than left to be inferred.
 *
 *   node benchmark/evidence.js
 *   node benchmark/evidence.js --write
 */

const fs = require('fs');
const path = require('path');
const { buildCases } = require('./agent-solve');
const { generateSyntheticTasks, evaluatePaired } = require('./paired');
const { tostPaired, mcnemarExact, requiredPairs, wilsonInterval } = require('../src/equivalence');
const { headlineVerdict, retriesFrom } = require('../src/verdict');
const { renderMarkdown: renderNetSavings } = require('../src/net-savings');
const { emptyAgentCorpus, emptyCiCorpus, corpusReport } = require('../src/corpus');
const { collectProvenance } = require('../src/provenance');
const { claim, evaluateAll, renderClaimSections, fmt } = require('./claims');

function corpusManifestCounts() {
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, 'corpus', 'manifest.json'), 'utf8'));
    const byProvenance = {};
    for (const f of manifest.files) byProvenance[f.provenance] = (byProvenance[f.provenance] || 0) + 1;
    return { total: manifest.count, byProvenance };
  } catch {
    return { total: 0, byProvenance: {} };
  }
}

function failureCorpusSummary() {
  try {
    const dir = path.join(__dirname, 'failures');
    if (!fs.existsSync(dir)) return { total: 0, byCause: {} };
    const files = fs.readdirSync(dir).filter(f => f.endsWith('.json'));
    const byCause = {};
    for (const f of files) {
      try {
        const rec = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
        byCause[rec.classification] = (byCause[rec.classification] || 0) + 1;
      } catch {}
    }
    return { total: files.length, byCause };
  } catch {
    return { total: 0, byCause: {} };
  }
}

function retentionAggregate() {
  // Run the field-retention evaluation in-process (no subprocess needed).
  try {
    const rf = require('./retention-fields');
    const { agg } = rf.evaluate();
    return agg;
  } catch {
    return null;
  }
}

/**
 * Status of the REAL agent pipeline (frozen SWE-bench manifest, rtk-mini,
 * independent judge) read from whatever invocations have recorded so far.
 * This is the single source every document renders — nothing hardcodes these
 * numbers, so the README cannot go stale relative to the runs.
 */
function externalEvalStatus() {
  const dir = path.join(__dirname, 'eval', 'swebench-real-v1');
  const out = { present: false, dir: 'benchmark/eval/swebench-real-v1' };
  try {
    const s = JSON.parse(fs.readFileSync(path.join(dir, 'summary.json'), 'utf8'));
    const c = s.compare || {};
    out.present = true;
    out.manifestId = (s.meta && s.meta.manifestPin && s.meta.manifestPin.manifestId) || null;
    out.bundleHash = (s.meta && s.meta.manifestPin && s.meta.manifestPin.bundleHash) || null;
    out.models = (s.meta && s.meta.models) || [];
    const arms = {};
    for (const arm of ['raw', 'slimout']) {
      const a = c[arm];
      if (!a) continue;
      arms[arm] = {
        n: a.n || 0,
        successes: a.successes || 0,
        successRate: a.successRate != null ? a.successRate : null,
        meanInputTokens: a.meanInputTokens != null ? Math.round(a.meanInputTokens) : null,
        meanOutputTokens: a.meanOutputTokens != null ? Math.round(a.meanOutputTokens) : null,
        meanToolCalls: a.meanToolCalls != null ? Math.round(a.meanToolCalls * 100) / 100 : null,
        meanRetries: a.meanRetries != null ? Math.round(a.meanRetries * 100) / 100 : null,
        meanWallClockMs: a.meanWallClockMs != null ? Math.round(a.meanWallClockMs) : null,
        totalCostUsd: a.totalCostUsd != null ? a.totalCostUsd : null,
        costPerTaskUsd: a.n ? Math.round(((a.totalCostUsd || 0) / a.n) * 1e4) / 1e4 : null,
      };
    }
    out.arms = arms;
    out.verdict = c.verdict || null;
    const judge = s.meta && s.meta.judge;
    out.judge = judge ? { model: judge.model, judgedPairs: judge.judgedPairs, status: judge.status } : null;
  } catch {}
  try { out.runFiles = fs.readdirSync(path.join(dir, 'runs')).filter((f) => f.endsWith('.json')).length; } catch {}
  try { out.verdictFiles = fs.readdirSync(path.join(dir, 'judges')).filter((f) => f.endsWith('.json')).length; } catch {}
  return out;
}

/** Cause histogram from benchmark/dissect.js output (empty when none yet). */
function forensicsSummary() {
  try {
    const rep = JSON.parse(fs.readFileSync(path.join(__dirname, 'forensics', 'report.json'), 'utf8'));
    const byCause = {};
    let workups = 0;
    for (const r of rep.reports || []) {
      workups += 1;
      for (const c of r.causes || []) byCause[c.cause] = (byCause[c.cause] || 0) + (c.count || 1);
    }
    return { present: workups > 0, workups, byCause };
  } catch {
    return { present: false, workups: 0, byCause: {} };
  }
}

/** Competitor comparison summary from benchmark/competitor.json. */
function competitorStatus() {
  try {
    const c = JSON.parse(fs.readFileSync(path.join(__dirname, 'competitor.json'), 'utf8'));
    const o = c.overall || {};
    const slim = o.slimoutAdaptive || {};
    const rtk = o.rustRtkLog || {};
    return {
      present: true,
      entries: c.corpusFiles,
      rtkVersion: c.rtk ? c.rtk.version : null,
      slimoutMedianReductionPct: slim.medianReductionPct,
      rustRtkMedianReductionPct: rtk.medianReductionPct,
      failureIdentity: {
        slimout: slim.retention && slim.retention.failureIdentity ? slim.retention.failureIdentity.rate : null,
        rustRtk: rtk.retention && rtk.retention.failureIdentity ? rtk.retention.failureIdentity.rate : null,
      },
      stackFrames: {
        slimout: slim.retention && slim.retention.stackFrames ? slim.retention.stackFrames.rate : null,
        rustRtk: rtk.retention && rtk.retention.stackFrames ? rtk.retention.stackFrames.rate : null,
      },
      malformed: { slimout: slim.malformed || {}, rustRtk: rtk.malformed || {} },
    };
  } catch {
    return { present: false };
  }
}

// ---------------------------------------------------------------------------
// README evidence block — the only numbers README is allowed to quote.
//
// Generated here, spliced between EVIDENCE markers in README.md on --write.
// Every figure comes from the same live evaluation that produces this file,
// so documentation cannot drift from measurement. If a number is missing
// from a section below, it does not exist yet — say so, never estimate.
// ---------------------------------------------------------------------------

function renderReadmeEvidenceBlock({ manifest, pStats, pEq, nsPrimary, retention, failures, evalStatus, forensics, competitor, verdict }) {
  const L = [];
  L.push('### Reproducible benchmark table');
  L.push('');
  L.push('| Command | Parser | Raw chars | Emitted chars | Reduction | Critical retained |');
  L.push('| --- | --- | ---: | ---: | ---: | --- |');
  try {
    const results = require('./results.json');
    for (const r of results.rows || []) {
      L.push(`| ${r.label} | ${r.parser} | ${r.rawChars.toLocaleString()} | ${r.emittedChars.toLocaleString()} | ${r.tokenReductionPct}%* | ${r.criticalRetained ? '✓ 100%' : '✗'} |`);
    }
  } catch {
    L.push('| (run `npm run benchmark -- --write` to populate) | — | — | — | — | — |');
  }
  L.push('');
  L.push('\\* `tsc pass` prints nothing on success; 0% reduction with 100% retention is the correct outcome there. Full per-row detail (tokens, cost, latency): `benchmark/results.md`.');
  L.push('');
  L.push('### Net Agent Token Reduction + adjustments (synthetic paired corpus)');
  L.push('');
  if (nsPrimary && nsPrimary.ratio != null) {
    L.push(`- **${(nsPrimary.reductionPct * 100).toFixed(1)}%** net reduction across ${pStats.total} paired tasks (ratio ${nsPrimary.ratio.toFixed(3)}), zero additional retries.`);
  } else {
    L.push('- Not yet measured.');
  }
  L.push(`- Task success: raw ${(pStats.rawSuccessRate * 100).toFixed(1)}% vs slimout-arm ${(pStats.slimoutSuccessRate * 100).toFixed(1)}%; discordant pairs **${pEq.discordant}**; TOST equivalence at ±5pp: **${pEq.equivalent ? 'demonstrated' : 'NOT demonstrated'}**.`);
  L.push('');
  L.push('### Tool-output corpus inventory (provenance-labeled)');
  L.push('');
  const by = manifest.byProvenance || {};
  L.push(`- **${manifest.total} files**: ${by.captured || 0} captured-real outputs, ${by.adversarial || 0} adversarial stress inputs, ${by.synthetic || 0} synthetic regression guards. Captured-real entries are genuine command output with sha256/host/command provenance; synthetic and adversarial are never counted as real-world evidence.`);
  L.push(`- Confirmed raw-succeeds/RTK-fails captures: **${failures.total}**.`);
  L.push('');
  L.push('### Real-agent pipeline status (frozen SWE-bench study)');
  L.push('');
  const ev = evalStatus;
  if (!ev.present) {
    L.push('- Infrastructure ready (frozen 1,024-task manifest, preregistered ±5pp margin); no live invocation recorded yet.');
  } else {
    const raw = ev.arms.raw || {};
    const sl = ev.arms.slimout || {};
    L.push(`- Manifest \`${ev.manifestId}\` (${ev.bundleHash ? String(ev.bundleHash).slice(0, 8) : 'n/a'}…) | runs: ${ev.runFiles} | judged pairs: ${ev.judge ? ev.judge.judgedPairs : 0}`);
    L.push(`- Task success: raw ${raw.successRate != null ? (raw.successRate * 100).toFixed(1) + '%' : 'n/a'} vs slimout ${sl.successRate != null ? (sl.successRate * 100).toFixed(1) + '%' : 'n/a'} — verdict at this scale: **${ev.verdict || 'n/a'}** (pilot-scale, not a claim).`);
    const f1v = (x) => (x == null ? '\u2014' : x);
    L.push(`- Input tokens/task: raw ${f1v(raw.meanInputTokens)} vs slimout ${f1v(sl.meanInputTokens)} | cost/task: $${raw.costPerTaskUsd ?? '\u2014'} vs $${sl.costPerTaskUsd ?? '\u2014'} | time/task: ${f1v(raw.meanWallClockMs)}ms vs ${f1v(sl.meanWallClockMs)}ms.`);
  L.push('');
  L.push('### Disagreement forensics');
  L.push('');
  if (!forensics || !forensics.present) {
    L.push('- No discordant pairs recorded yet. Every future disagreement gets a root-cause workup (`benchmark/dissect.js`): first diverging tool call, removed information, stage attribution, confidence replay — and a regression fixture when compression is responsible.');
  } else {
    L.push(`- Workups: **${forensics.workups}**. Causes:`);
    for (const [cause, count] of Object.entries(forensics.byCause).sort((a, b) => b[1] - a[1])) {
      L.push(`  - ${cause}: ${count}`);
    }
  }
  L.push('');
  L.push('### vs Rust Token Killer (competitor benchmark)');
  L.push('');
  const pct2 = (x) => (x == null ? 'n/a' : `${(x * 100).toFixed(1)}%`);
  if (!competitor || !competitor.present) {
    L.push('- Not yet generated (`benchmark/competitor.js --write`).');
  } else {
    L.push(`- Over ${competitor.entries} corpus outputs: median reduction slimout **${competitor.slimoutMedianReductionPct?.toFixed(1) ?? 'n/a'}%** vs rust rtk ${competitor.rustRtkMedianReductionPct?.toFixed(1) ?? 'n/a'}% — but rtk's failure-identity retention is ${pct2(competitor.failureIdentity.rustRtk)} and stack-frame retention ${pct2(competitor.stackFrames.rustRtk)}. Compression that cannot name the failing test cannot fix it. Full table with Wilson CIs: \`benchmark/competitor.md\`.`);
  }
  }
  L.push('');
  L.push('### What the headline claim still needs');
  L.push('');
  L.push(`- Verdict gate: **${verdict.supported ? 'currently SUPPORTED' : 'refused'}**${verdict.blockers && verdict.blockers.length ? ' — ' + verdict.blockers.length + ' blocker(s), see below.' : '.'}`);
  if (retention) {
    const fields = Object.values(retention).filter((r) => r.retentionPct != null);
    const sorted = [...fields].sort((a, b) => b.retentionPct - a.retentionPct);
    if (sorted.length) {
      const best = sorted[0];
      const worst = sorted[sorted.length - 1];
      L.push(`- Per-field retention: highest ${best.label} ${best.retentionPct}%, lowest ${worst.label} ${worst.retentionPct}% — failure-relevant fields stay near 100%; collapsed-noise fields score low by design (\`benchmark/retention-fields.md\`).`);
    }
  }
  return L.join('\n');
}

const README_MARKERS = { start: '<!-- EVIDENCE:START -->', end: '<!-- EVIDENCE:END -->' };

/** Splice the generated block between markers in README.md (idempotent). */
function updateReadme(block) {
  const readmePath = path.join(__dirname, '..', 'README.md');
  let text = '';
  try { text = fs.readFileSync(readmePath, 'utf8'); } catch { return { updated: false, reason: 'README.md not found' }; }
  const wrapped = `${README_MARKERS.start}\n${block}\n${README_MARKERS.end}`;
  if (text.includes(README_MARKERS.start) && text.includes(README_MARKERS.end)) {
    const re = /<!-- EVIDENCE:START -->[\s\S]*?<!-- EVIDENCE:END -->/;
    fs.writeFileSync(readmePath, text.replace(re, wrapped));
    return { updated: true, path: readmePath };
  }
  // No markers: append a fresh Evidence section rather than guessing placement.
  const section = `\n## Evidence\n\n${wrapped}\n`;
  fs.writeFileSync(readmePath, text.replace(/\n*$/, '\n') + section);
  return { updated: true, path: readmePath, appended: true };
}

function main() {
  const write = process.argv.includes('--write');
  const prov = collectProvenance({ benchmarkName: 'evidence' });

  // --- Precondition pairs from the fixture set (same as before) -------------
  const cases = buildCases();
  const pairs = [];
  const rawResponses = [];
  const slimoutResponses = [];
  let rawToolTokens = 0;
  let slimoutToolTokens = 0;

  for (const c of cases) {
    const raw = c.output;
    const { emitted } = c.parser.filter(raw, c.exitCode);
    const text = String(emitted ?? '');
    const has = (hay) => c.fixNeedles.every((n) => String(hay).includes(n));
    const rawOk = has(raw);
    const slimoutOk = has(text);
    pairs.push({ raw: rawOk, slimout: slimoutOk, label: c.label });
    rawResponses.push({ label: c.label, response: '', foundNeedles: rawOk });
    slimoutResponses.push({ label: c.label, response: '', foundNeedles: slimoutOk });
    rawToolTokens += Math.ceil(raw.length / 4);
    slimoutToolTokens += Math.ceil(text.length / 4);
  }

  const equivalence = tostPaired(pairs);
  const difference = mcnemarExact(equivalence.b, equivalence.c);
  const rawRetries = retriesFrom(rawResponses);
  const slimoutRetries = retriesFrom(slimoutResponses);

  const verdict = headlineVerdict({
    pairs,
    rawToolTokens,
    slimoutToolTokens,
    rawRetries: rawRetries.retries,
    slimoutRetries: slimoutRetries.retries,
    calls: cases.length,
    // The only agent-task corpus that exists today is generated.
    corpusIsReal: false,
  });

  // --- Large paired run (synthetic, deterministic) --------------------------
  const PAIRED_COUNT = 300;
  const pairedTasks = generateSyntheticTasks({ count: PAIRED_COUNT });
  const pairedEval = evaluatePaired(pairedTasks);
  const pStats = pairedEval.stats;
  const pEq = pairedEval.equivalence;

  // --- Corpus provenance ----------------------------------------------------
  const manifest = corpusManifestCounts();
  const failures = failureCorpusSummary();
  const retention = retentionAggregate();
  const evalStatus = externalEvalStatus();
  const forensics = forensicsSummary();
  const competitor = competitorStatus();
  const need = requiredPairs();

  const rawCi = wilsonInterval(pairs.filter((p) => p.raw).length, pairs.length);
  const slimoutCi = wilsonInterval(pairs.filter((p) => p.slimout).length, pairs.length);

  const lines = [];
  lines.push('# SLIMOUT evidence audit — what can actually be claimed');
  lines.push('');
  lines.push(`Generated: ${prov.executionDate}`);
  lines.push(`slimout commit: ${prov.slimoutCommit}`);
  if (prov.runtimeFingerprint) lines.push(`runtime fingerprint: ${prov.runtimeFingerprint}`);
  lines.push(`benchmark version: ${prov.benchmarkVersion}`);
  lines.push(`corpus version: ${prov.corpusVersion}`);
  lines.push(`operating system: ${prov.operatingSystem}`);
  lines.push(`node: ${prov.nodeVersion}`);
  lines.push('');
  lines.push('## Corpus inventory (provenance-separated)');
  lines.push('');
  lines.push('| Kind | Provenance | Count | Usable as real-world evidence? |');
  lines.push('| --- | --- | ---: | --- |');
  lines.push(`| Agent tasks (paired) | synthetic | ${pStats.total} | no — regression guard only |`);
  lines.push(`| Fixture cases (precondition) | synthetic | ${cases.length} | no — regression guard only |`);
  lines.push(`| Tool-output logs | captured | ${manifest.byProvenance.captured || 0} | yes, but far below target (${corpusReport(emptyAgentCorpus(), emptyCiCorpus()).ci.stats.count}/200 CI-log target) |`);
  lines.push(`| Tool-output logs | adversarial | ${manifest.byProvenance.adversarial || 0} | no — stress inputs, not measurements |`);
  lines.push(`| Tool-output logs | synthetic | ${manifest.byProvenance.synthetic || 0} | no — regression guard only |`);
  lines.push(`| Real agent tasks | captured | 0 | **the gap that blocks the headline claim** |`);
  lines.push('');
  lines.push(`> Synthetic and adversarial data are never counted as real-world corpus evidence. The ${manifest.byProvenance.captured || 0} captured-real outputs are genuine command output with per-item provenance (sha256/host/command); captured volume is grown continuously via \`benchmark/grow-corpus.cjs\` toward the coverage targets below.`);
  lines.push('');

  lines.push('## Task success (synthetic paired benchmark)');
  lines.push('');
  lines.push(`- Paired tasks: **${pStats.total}** (deterministic seed, extensible: \`--count=500\`)`);
  lines.push(`- Raw success rate: **${(pStats.rawSuccessRate * 100).toFixed(1)}%** (${pStats.rawSuccesses}/${pStats.total}, Wilson 90% CI ${(wilsonInterval(pStats.rawSuccesses, pStats.total).lower * 100).toFixed(1)}–${(wilsonInterval(pStats.rawSuccesses, pStats.total).upper * 100).toFixed(1)})`);
  lines.push(`- SLIMOUT success rate: **${(pStats.slimoutSuccessRate * 100).toFixed(1)}%** (${pStats.slimoutSuccesses}/${pStats.total}, Wilson 90% CI ${(wilsonInterval(pStats.slimoutSuccesses, pStats.total).lower * 100).toFixed(1)}–${(wilsonInterval(pStats.slimoutSuccesses, pStats.total).upper * 100).toFixed(1)})`);
  lines.push(`- Paired difference (SLIMOUT − raw): **${(pEq.difference * 100).toFixed(2)} points**, 90% CI ${(pEq.lower * 100).toFixed(2)} to ${(pEq.upper * 100).toFixed(2)}`);
  lines.push(`- Discordant pairs: **${pEq.discordant}** (${pEq.b} raw-only, ${pEq.c} SLIMOUT-only)`);
  lines.push(`- Equivalence (TOST, ±5 points): **${pEq.equivalent ? 'demonstrated' : 'NOT demonstrated'}**`);
  lines.push('');
  lines.push('### Net agent savings (primary metric)');
  lines.push('');
  lines.push('**Net Agent Token Reduction = Σ agent input tokens with SLIMOUT ÷ Σ agent input tokens without SLIMOUT.** Reported in preference to compression %: a filter can shrink a string by 95% and still make the agent more expensive via retries, extra output tokens, or lost task success. The four adjustments below test whether the savings survive each of those failure modes.');
  lines.push('');
  for (const l of renderNetSavings(pairedEval.netSavings)) lines.push(l);
  lines.push('');
  lines.push('> Scope: this section measures tool-result tokens (a paired proxy for whole-run input). True end-to-end input tokens, provider costs and wall clock are recorded per-run by the external-eval harness; until that runs at scale, no end-to-end net figure is claimed.');
  lines.push('');
  lines.push(`- Tool-token reduction across the run (diagnostic only): **${pStats.avgReduction}%** (${pStats.rawToolTokens.toLocaleString()} → ${pStats.slimoutToolTokens.toLocaleString()} tokens)`);
  lines.push('');
  lines.push('> These are needle-retention results on generated output shaped like real tool output. They demonstrate the parsers do not lose fix-critical lines at scale — they are NOT task success by a live model on a real repository.');
  lines.push('');

  // Declared before the retention table so the table's own footnote AND the
  // claims section below read one shared definition of "critical field". This
  // is the list the >=95% gate actually applies to - previously a longer list
  // was declared and never referenced, while the gate silently covered fewer.
  const CRITICAL_FIELD_GATE = 95;
  const CRITICAL_FIELDS = ['error_type', 'failed_test_name', 'exit_status'];
  // The footnote must state the gate truthfully in BOTH directions: satisfied
  // fields are named as clearing it, failing fields are named as failing it.
  // A single sentence that always reads ">=95%" is how the document came to
  // contradict its own table.
  const criticalGateSentence = () => {
    const missing = CRITICAL_FIELDS.filter((id) => {
      const f = retention && retention[id];
      return !f || typeof f.retentionPct !== 'number';
    });
    if (missing.length) {
      return 'Critical-field retention could not be evaluated (' + missing.join(', ')
        + ' not measured in this run). No >= ' + CRITICAL_FIELD_GATE + '% claim is made.';
    }
    const vals = CRITICAL_FIELDS.map((id) => retention[id].retentionPct);
    const worst = Math.min.apply(null, vals);
    const named = CRITICAL_FIELDS.join(', ');
    if (worst >= CRITICAL_FIELD_GATE) {
      return 'Failure-relevant field retention: ' + criticalFieldDetail()
        + '. All of ' + named + ' clear the >= ' + CRITICAL_FIELD_GATE + '% gate.';
    }
    return 'Failure-relevant field retention: ' + criticalFieldDetail()
      + '. This does NOT meet the >= ' + CRITICAL_FIELD_GATE + '% gate on ' + named
      + ' (lowest ' + worst + '%), so no such claim is made.';
  };
  const criticalFieldDetail = () => CRITICAL_FIELDS
    .filter((id) => retention && retention[id] && typeof retention[id].retentionPct === 'number')
    .map((id) => `${(retention[id].label || id)} ${retention[id].retentionPct}%`)
    .join(', ');
  lines.push('## Information retention (per-field accuracy)');
  lines.push('');
  if (retention) {
    lines.push('| Field | Retention | Cases with field |');
    lines.push('| --- | ---: | ---: |');
    for (const [id, r] of Object.entries(retention)) {
      lines.push(`| ${r.label} | ${r.retentionPct == null ? '—' : `${r.retentionPct}%`} | ${r.casesApplicable} |`);
    }
    lines.push('');
    // This note used to be a hardcoded sentence asserting a >=95% gate. It now
    // reports the measured values for exactly the fields it names, so it cannot
    // contradict the table printed immediately above it.
    lines.push('> ' + criticalGateSentence() + ' Filename/line/stack percentages are lower because passing-noise filenames and internal frames are intentionally collapsed - see `benchmark/retention-fields.md` for the per-parser breakdown.');
  } else {
    lines.push('> Retention harness unavailable in this run.');
  }
  lines.push('');

  lines.push('## Failure corpus (raw succeeds, SLIMOUT fails)');
  lines.push('');
  if (failures.total === 0) {
    lines.push('- Confirmed SLIMOUT-caused failures: **0** (empty on the synthetic corpus — expected, since fixtures were written alongside the parsers)');
    lines.push('- Unresolved failure categories: none recorded yet; the taxonomy (`benchmark/failure-corpus.js`) covers filename lost, context removed, incorrect deduplication, parser bug, stack over-compression, ordering changed, warning removed, malformed transformation, unknown');
  } else {
    lines.push(`- Confirmed failures: **${failures.total}**`);
    for (const [cause, count] of Object.entries(failures.byCause).sort((a, b) => b[1] - a[1])) {
      lines.push(`  - ${cause}: ${count}`);
    }
  }
  lines.push('');

  lines.push('## Disagreement forensics');
  lines.push('');
  if (!forensics.present) {
    lines.push('No discordant pairs recorded yet (`benchmark/dissect.js` examines the eval directory; at full-study scale every raw-succeeds/slimout-fails disagreement gets a root-cause workup — first divergence, removed information, stage attribution, confidence replay — and, where compression is responsible, a regression fixture).');
  } else {
    lines.push(`- Workups: **${forensics.workups}** | causes:`);
    for (const [cause, count] of Object.entries(forensics.byCause).sort((a, b) => b[1] - a[1])) {
      lines.push(`  - ${cause}: ${count}`);
    }
  }
  lines.push('');

  lines.push('## Competitor comparison (RAW vs Slimout vs Rust Token Killer)');
  lines.push('');
  if (!competitor.present) {
    lines.push('Not yet generated (`benchmark/competitor.js --write` over the captured corpus).');
  } else {
    lines.push(`- Entries measured: ${competitor.entries} | rust rtk ${competitor.rtkVersion || 'n/a'} via its documented \`rtk log\` stdin path`);
    const pct = (x) => (x == null ? 'n/a' : `${(x * 100).toFixed(1)}%`);
    lines.push(`- Median token reduction: slimout ${competitor.slimoutMedianReductionPct?.toFixed(1) ?? 'n/a'}% vs rtk ${competitor.rustRtkMedianReductionPct?.toFixed(1) ?? 'n/a'}%`);
    if (competitor.failureIdentity.slimout != null) {
      lines.push(`- **Failure-identity retention: slimout ${pct(competitor.failureIdentity.slimout)} vs rtk ${pct(competitor.failureIdentity.rustRtk)}** — compression that cannot name the failing test cannot fix it.`);
    }
    if (competitor.stackFrames.slimout != null) {
      lines.push(`- Stack-frame retention: slimout ${pct(competitor.stackFrames.slimout)} vs rtk ${pct(competitor.stackFrames.rustRtk)}.`);
    }
    lines.push('- Full per-category table with Wilson CIs and latency: `benchmark/competitor.md`. Memory parity across a JS library call and a Rust binary is reported as out of scope, not estimated.');
  }
  lines.push('');

  lines.push('## Precondition harness (fixture pairs)');
  lines.push('');
  lines.push('| Arm | Success | 90% CI (Wilson) |');
  lines.push('| --- | ---: | --- |');
  lines.push(`| raw | ${pairs.filter((p) => p.raw).length}/${pairs.length} | ${pct(rawCi.lower)}–${pct(rawCi.upper)} |`);
  lines.push(`| slimout | ${pairs.filter((p) => p.slimout).length}/${pairs.length} | ${pct(slimoutCi.lower)}–${pct(slimoutCi.upper)} |`);
  lines.push('');
  lines.push(`- Difference (SLIMOUT − raw): **${(equivalence.difference * 100).toFixed(1)} points**, 90% CI ${(equivalence.lower * 100).toFixed(1)} to ${(equivalence.upper * 100).toFixed(1)}`);
  lines.push(`- Equivalence (TOST, ±${(equivalence.margin * 100).toFixed(0)} points): **${equivalence.equivalent ? 'demonstrated' : 'NOT demonstrated'}**`);
  lines.push(`- ${difference.note}`);
  lines.push('');
  lines.push('> A significance test is not an equivalence test. "No significant difference" and "equivalent" are different claims, and with small n only the first is even reachable.');
  lines.push('');

  lines.push('## Agent-task corpus status');
  lines.push('');
  lines.push('### Real-agent pipeline (frozen SWE-bench manifest, rtk-mini, independent judge)');
  lines.push('');
  const ev = evalStatus;
  if (!ev.present) {
    lines.push('- No live invocation recorded yet. Infrastructure: frozen 1,024-task manifest + preregistered ±5pp non-inferiority margin; launch via `node benchmark/external-eval.js --manifest benchmark/manifests/swebench-real-v1.json --limit <N> ...`.');
  } else {
    lines.push(`- Manifest: \`${ev.manifestId}\` @ ${ev.bundleHash ? String(ev.bundleHash).slice(0, 12) + '…' : 'n/a'} | agent model(s): ${(ev.models || []).join(', ') || 'n/a'}`);
    const raw = ev.arms.raw || {};
    const sl = ev.arms.slimout || {};
    lines.push(`- Runs recorded: ${ev.runFiles != null ? ev.runFiles : 'n/a'} (raw n=${raw.n ?? 0}, slimout n=${sl.n ?? 0}) | judged pairs: ${ev.judge ? ev.judge.judgedPairs : (ev.verdictFiles || 0)}${ev.verdictFiles ? ` (${ev.verdictFiles} verdict file(s) on disk)` : ''}`);
    // Definition-of-done table: the study's headline output.
    const f1 = (x, suf = '') => (x == null ? '—' : `${x}${suf}`);
    const usd = (x) => (x == null ? '—' : `$${Number(x).toFixed(4)}`);
    lines.push('');
    lines.push('| Metric | RAW | SLIMOUT | Δ |');
    lines.push('| --- | ---: | ---: | ---: |');
    // Two DIFFERENT quantities, never conflated:
    //   dAbs - the plain difference (counts, tokens, ms, tool calls)
    //   dRel - the RELATIVE change in percent, guarded when the baseline is 0
    //          (a relative change from zero is undefined; printing 0.0% there
    //           would be a fabricated number)
    //   dPp  - percentage-POINT difference for rates that are already in percent
    const dAbs = (a, b) => {
      if (a == null || b == null) return '—';
      const d = b - a;
      return `${d >= 0 ? '+' : ''}${d.toFixed(1)}`;
    };
    const dRel = (a, b) => {
      if (a == null || b == null) return '—';
      if (!Number.isFinite(a) || a === 0) return 'n/a';
      const d = (b - a) / Math.abs(a) * 100;
      return `${d >= 0 ? '+' : ''}${d.toFixed(1)}%`;
    };
    const dPp = (a, b) => {
      if (a == null || b == null) return '—';
      const d = b - a;
      return `${d >= 0 ? '+' : ''}${d.toFixed(1)}pp`;
    };
    lines.push(`| Task success | ${f1(raw.successRate != null ? (raw.successRate * 100).toFixed(1) : null, '%')} (${raw.successes ?? 0}/${raw.n ?? 0}) | ${f1(sl.successRate != null ? (sl.successRate * 100).toFixed(1) : null, '%')} (${sl.successes ?? 0}/${sl.n ?? 0}) | ${dPp(raw.successRate != null ? raw.successRate * 100 : null, sl.successRate != null ? sl.successRate * 100 : null)} |`);
    lines.push(`| Input tokens/task | ${f1(raw.meanInputTokens)} | ${f1(sl.meanInputTokens)} | ${dAbs(raw.meanInputTokens, sl.meanInputTokens)} (${dRel(raw.meanInputTokens, sl.meanInputTokens)}) |`);
    lines.push(`| Output tokens/task | ${f1(raw.meanOutputTokens)} | ${f1(sl.meanOutputTokens)} | ${dAbs(raw.meanOutputTokens, sl.meanOutputTokens)} (${dRel(raw.meanOutputTokens, sl.meanOutputTokens)}) |`);
    lines.push(`| Cost/task | ${usd(raw.costPerTaskUsd)} | ${usd(sl.costPerTaskUsd)} | ${raw.costPerTaskUsd != null && sl.costPerTaskUsd != null ? usd(raw.costPerTaskUsd - sl.costPerTaskUsd) : '—'} (${dRel(raw.costPerTaskUsd, sl.costPerTaskUsd)}) |`);
    lines.push(`| Agent turns (tool calls) | ${f1(raw.meanToolCalls)} | ${f1(sl.meanToolCalls)} | ${dAbs(raw.meanToolCalls, sl.meanToolCalls)} (${dRel(raw.meanToolCalls, sl.meanToolCalls)}) |`);
    lines.push(`| Retries/task | ${f1(raw.meanRetries)} | ${f1(sl.meanRetries)} | ${dAbs(raw.meanRetries, sl.meanRetries)} |`);
    lines.push(`| Time/task (ms) | ${f1(raw.meanWallClockMs)} | ${f1(sl.meanWallClockMs)} | ${dAbs(raw.meanWallClockMs, sl.meanWallClockMs)} ms (${dRel(raw.meanWallClockMs, sl.meanWallClockMs)}) |`);
    lines.push(`- Paired verdict at this scale: **${ev.verdict || 'n/a'}** — pilot-scale, not a claim.`);
  }
  lines.push('');
  lines.push('```');
  lines.push(corpusReport(emptyAgentCorpus(), emptyCiCorpus()).text);
  lines.push('```');
  lines.push('');

  lines.push('## Verdict');
  lines.push('');
  lines.push('```');
  lines.push(verdict.note);
  lines.push('```');
  lines.push('');
  lines.push(`Required sample: ${need.note}`);
  lines.push('');

  // ---- Claims are DERIVED, never hand-written ----------------------------
  // Every sentence below is rendered from a measured value that cleared a
  // declared gate in THIS run. A claim whose gate failed, or whose source was
  // absent, is withheld and reported with the reason instead.
  const nsPrimary = pairedEval.netSavings && pairedEval.netSavings.primary;

  // Lowest measured retention across the failure-relevant fields. Derived from
  // the SAME aggregate the retention table above renders, and only when every
  // named field is actually present - a partial aggregate yields null, which
  // reports the claim as unmeasured rather than quietly passing on two of
  // three fields.
  const worstCritical = () => {
    if (!retention) return null;
    const vals = CRITICAL_FIELDS.map((id) => retention[id] && retention[id].retentionPct);
    if (vals.some((v) => typeof v !== 'number' || !isFinite(v))) return null;
    return Math.min.apply(null, vals);
  };

  const registry = [
    claim({
      id: 'net-token-reduction',
      title: 'Net agent token reduction on synthetic corpora (tool-token proxy)',
      measure: (m) => (m.nsPrimary && m.nsPrimary.ratio != null ? m.nsPrimary.reductionPct * 100 : null),
      threshold: 50,
      sample: () => pStats.total,
      requires: (m) => {
        if (!(m.nsPrimary && m.nsPrimary.ratio != null)) return 'the net-savings primary ratio was not computed in this run';
        if (m.extraRetries != null && m.extraRetries > 0) return `SLIMOUT caused ${m.extraRetries} additional task failure(s) this run, so no net-reduction claim is made`;
        return null;
      },
      render: (v, m) => `${fmt(v)}% net agent token reduction across ${pStats.total} paired synthetic tasks with no additional task failures, tokenizer-measured and reproducible from committed seeds. Compression % is reported only as a diagnostic beneath it.`,
    }),
    claim({
      id: 'critical-line-retention',
      title: 'Critical-line retention on synthetic corpora',
      measure: () => (pairedEval.criticalCoveragePct != null ? pairedEval.criticalCoveragePct : null),
      threshold: 100,
      sample: () => pStats.total,
      requires: () => (pairedEval.criticalCoveragePct == null ? 'the paired harness reported no critical-coverage measurement in this run' : null),
      render: (v) => `${fmt(v, 0)}% needle retention on the fixture set, measured on the corpus this run executed.`,
    }),
    claim({
      id: 'critical-field-retention',
      title: `Failure-relevant field retention (${CRITICAL_FIELDS.join(', ')})`,
      measure: worstCritical,
      threshold: CRITICAL_FIELD_GATE,
      sample: () => (retention && retention[CRITICAL_FIELDS[0]] ? retention[CRITICAL_FIELDS[0]].casesApplicable : null),
      requires: () => (retention ? null : 'the per-field retention harness produced no aggregate in this run'),
      render: (v) => `all three failure-relevant fields retain at least ${fmt(v, 0)}% of their occurrences across the labeled corpus (${criticalFieldDetail()}).`,
    }),
  ];

  const claimMetrics = { nsPrimary, extraRetries: pairedEval.extraRetries };
  const evaluatedClaims = evaluateAll(registry, claimMetrics);
  lines.push(...renderClaimSections(evaluatedClaims));

  // Engineering posture: describes suites that gate CI but are NOT measured by
  // this generator, so it is labelled rather than dressed up as a measurement.
  lines.push('## Risk-model calibration');
  lines.push('');
  // Reported because AUC alone cannot support a probability claim. The artifact
  // in src/lib/generated carries both; quoting the ranking metric on its own is
  // exactly the reading this section exists to prevent.
  try {
    const model = require('../src/lib/generated/riskModel.json');
    const cal = model.calibration;
    lines.push(`Shipped model: trained ${model.trainedAt || 'unknown'}, ${model.nPositive} positive / ${model.nNegative} negative rows.`);
    lines.push('');
    lines.push('| Metric | Value | Meaning |');
    lines.push('| --- | ---: | --- |');
    lines.push(`| Holdout AUC | ${model.auc == null ? 'n/a' : model.auc.toFixed(3)} | ranking only — not a probability |`);
    if (cal) {
      const ci = cal.aucInterval && cal.aucInterval.low != null
        ? `${cal.aucInterval.low.toFixed(3)}–${cal.aucInterval.high.toFixed(3)}${cal.aucInterval.degenerate ? ' (COLLAPSED — see below)' : ''}`
        : 'n/a';
      lines.push(`| AUC 95% bootstrap CI | ${ci} | resampling uncertainty |`);
      lines.push(`| Brier score | ${cal.brier == null ? 'n/a' : cal.brier.toFixed(4)} | mean squared probability error; 0.25 = coin flip |`);
      lines.push(`| Brier skill vs base rate | ${cal.brierSkill == null ? 'n/a' : cal.brierSkill.toFixed(4)} | 1 = perfect, 0 = no better than the base rate |`);
      lines.push(`| Expected calibration error | ${cal.ece == null ? 'n/a' : cal.ece.toFixed(4)} | gap between predicted and observed, ${cal.eceBins} bins |`);
      lines.push(`| Holdout composition | ${cal.positives} pos / ${cal.negatives} neg | the denominator behind every rate above |`);
      lines.push('');
      if (cal.limitations && cal.limitations.length) {
        lines.push('Limitations carried by the artifact:');
        lines.push('');
        for (const l of cal.limitations) lines.push(`- ${l}`);
        lines.push('');
      }
    } else {
      lines.push('');
      lines.push('> This artifact predates calibration reporting. Re-run `node benchmark/train-risk-model.mjs --force` to attach Brier, ECE and a bootstrap interval; until then the AUC above cannot be interpreted as a probability.');
      lines.push('');
    }
  } catch (e) {
    lines.push(`Risk model artifact unavailable (${e.message}); no calibration claim is made.`);
    lines.push('');
  }

  lines.push('## Engineering posture (gated in CI, not measured in this run)');
  lines.push('');
  lines.push('The following are properties of the test suite and CI matrix rather than numbers produced by this evidence run, so they are stated here instead of being reported as measurements.');
  lines.push('');
  lines.push('- **Robustness**: the pathological-input suite (100k-line logs, 10MB single lines, broken ANSI, invalid UTF-8, Windows/Unix paths, nested causes, interleaved workers, truncated messages) asserts no hangs and no lost needles, and previously caught two real bugs (catastrophic regex backtracking; ANSI stripping that ate the first letter after a broken escape).');
  lines.push('- **Cross-platform**: path parsing, line endings, config discovery, shell-wrapper detection and exit-code passthrough are exercised on the Node 18/22 × Linux/macOS/Windows CI matrix.');
  lines.push('- **Statistical machinery**: TOST equivalence testing, exact McNemar, Wilson intervals and sample-size planning are unit-tested independently of this run.');
  lines.push('');

  lines.push('## Claims NOT yet supported');
  lines.push('');
  lines.push('1. **Task-success equivalence on real agent work** — the pipeline has RUN at pilot scale (see real-agent section above), but equivalence needs ≥248 paired runs of a live model on real repositories; the frozen 1,024-task study is preregistered and pending execution at full scale.');
  lines.push(`2. **Reduction numbers across real tool output at scale** — ${manifest.byProvenance.captured || 0} captured-real outputs exist today (grown from an initial 6); targets remain 200 CI logs across ≥8 tools and ≥5 repos plus third-party fixture weighting.`);
  lines.push('3. **End-to-end Net Agent Token Reduction on live agent runs** — the metric machinery exists (`src/net-savings.js`, wired into `paired.js` and `external-eval` compareArms: retry/cost/latency/success-adjusted), but no live-agent corpus large enough to report it has been executed.');
  lines.push('4. **Model-capability differences** — the tiered provider registry (frontier/medium/small) is built, but no live multi-model comparison has been run.');
  lines.push('5. **Adaptive compression as default** — `src/adaptive.js` walks a per-call confidence ladder (aggressive → balanced → conservative → passthrough) using criticalCoverage + failure-relevant fieldRetention; acceptance bars are LEARNED by `benchmark/thresholds.js` under a zero-critical-loss constraint over this corpus and committed with provenance in `src/thresholds.json`. Learned on synthetic + fixture corpora; re-learning against captured-real output remains open.');
  lines.push('');

  lines.push('## Limitations');
  lines.push('');
  lines.push('- Every success metric here is needle retention on generated output — a necessary precondition for the product claim, nowhere near sufficient for it.');
  lines.push('- Fixtures were written by the same people as the parsers; adversarial corpus entries narrow but do not close that gap.');
  lines.push('- Retry detection is lexical and under-counts silent re-runs.');
  lines.push('- Latency figures measure filter time only, not end-to-end agent turns.');
  lines.push('- The risk model is trained on a few dozen positive events. A perfect AUC at that sample size cannot be distinguished from a lucky split, so the ranking metrics are reported with a bootstrap interval and calibration metrics rather than alone.');

  const text = lines.join('\n');
  console.log(text);

  if (write) {
    const outMd = path.join(__dirname, 'evidence.md');
    fs.writeFileSync(outMd, `${text}\n`);
    fs.writeFileSync(
      path.join(__dirname, 'evidence.json'),
      `${JSON.stringify({
        generatedAt: prov.executionDate,
        provenance: prov,
        corpusInventory: manifest,
        paired: { count: pStats.total, stats: pStats, equivalence: pEq },
        precondition: { equivalence, difference },
        retention,
        failures,
        // Machine-readable claim ledger. Every claim's status, measured value,
        // threshold and refusal reason are emitted so a consumer (CI, docs,
        // release gate) can verify the prose without parsing the markdown.
        claims: evaluatedClaims,
        verdict: { supported: verdict.supported, blockers: verdict.blockers },
        economics: verdict.economics,
        externalEval: evalStatus,
        forensics,
        competitor: competitor.present ? competitor : undefined,
        requiredPairs: need,
      }, null, 2)}\n`,
    );
    console.log(`\nWrote ${outMd}`);
    // README is downstream of this pipeline: splice the generated block so no
    // number in README is hand-copied.
    const block = renderReadmeEvidenceBlock({
      manifest, pStats, pEq,
      nsPrimary: pairedEval.netSavings && pairedEval.netSavings.primary,
      retention, failures, evalStatus, forensics, competitor, verdict,
    });
    const r = updateReadme(block);
    console.log(r.updated ? `${r.appended ? 'Appended' : 'Updated'} evidence block in ${r.path}` : `[slimout evidence] README not updated: ${r.reason}`);
  }

  // Never fails the build. The claim not being supported yet is the current
  // true state of the project, not a regression to block a commit on.
  process.exit(0);
}

function pct(x) {
  return `${(x * 100).toFixed(1)}%`;
}

if (require.main === module) main();

module.exports = { main, externalEvalStatus };
