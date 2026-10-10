#!/usr/bin/env node

/**
 * Trains the empirical risk model: P(information loss | features).
 *
 * Dataset:
 *   - For every corpus log (benchmark/corpus/manifest.json): run the FULL
 *     runtime pipeline — parser.filter → structural → applyCriticalGuarantee →
 *     redact — at `aggressive` and `balanced`, with the SAME pipeline at
 *     `conservative` as the reference. Label y=1 when any critical field or
 *     fail-grade line present in the reference is missing at the tested level
 *     (needle-loss logic adapted from benchmark/thresholds.js).
 *   - SWE failure-corpus entries (out/pilot-n5/failures/corpus.jsonl) are
 *     appended as positive examples from their minimalRepro.raw text.
 *
 * Output: src/lib/generated/riskModel.json + an honest metrics report.
 *
 * Overwrite policy: the trained model gates shipped compression levels, so a
 * retrain that would replace an artifact whose trainedAt differs is REFUSED
 * unless --force — silent retuning must never masquerade as a no-op rerun.
 *
 * Usage: node benchmark/train-risk-model.mjs [--out=src/lib/generated/riskModel.json] [--force]
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

const { PARSERS, pickParser } = require(path.join(ROOT, 'src', 'parsers', 'index.js'));
const { LADDER, LEVEL_PRESETS, attemptAtLevel } = require(path.join(ROOT, 'src', 'adaptive.js'));
const { applyCriticalGuarantee } = require(path.join(ROOT, 'src', 'confidence.js'));
const { extractAllFields } = require(path.join(ROOT, 'src', 'fields.js'));
const { scoreLine, SEVERITY } = require(path.join(ROOT, 'src', 'prioritize.js'));
const { redact } = require(path.join(ROOT, 'src', 'redact.js'));
const { extractionFeatures, toVector, FEATURE_ORDER } = require(path.join(ROOT, 'src', 'features.js'));
const {
  trainLogistic,
  predictRisk,
  chooseBands,
  holdoutSplit,
  serializeModel,
  RISK_BAND_TARGETS,
} = require(path.join(ROOT, 'src', 'risk-model.js'));

const FAIL_LINE_MIN_SCORE = SEVERITY.warn; // failure-grade lines, same bar confidence.js uses
const DATASET_LEVELS = ['aggressive', 'balanced'];

// Optimization schedule. The defaults in trainLogistic underfit this dataset:
// with ~27 positives in ~1600 rows the separating weights need many epochs to
// push clean rows' risk toward 0 so the tiny aggressive ceiling (0.1%) is
// reachable. Convergence is verified by training log-loss + holdout AUC below.
const HYPER = { iters: 6000, lr: 3, l2: 1e-5, seed: 42 };

// Mirror adaptive.js defaultStructural so training measures what ships.
let _structuralFn;
function structuralFn() {
  if (_structuralFn) return _structuralFn;
  const { applyStructural } = require(path.join(ROOT, 'src', 'structural.js'));
  _structuralFn = (lines, original) => applyStructural(lines, original, {
    structural: { json: true, diff: true, stack: true, dedup: true, ndjson: true, xml: true, sarif: true, annotations: true },
  });
  return _structuralFn;
}

/** Corpus tool label → argv for runtime parser detection. */
function argvForTool(tool) {
  const map = {
    vitest: ['vitest'],
    jest: ['jest'],
    tsc: ['tsc'],
    next: ['next', 'build'],
    gha: [],
    git: ['git', 'status'],
    eslint: ['eslint', '.'],
    pytest: ['pytest'],
    cargo: ['cargo', 'test'],
    go: ['go', 'test'],
    maven: ['mvn', 'test'],
    gradle: ['./gradlew', 'build'],
    docker: ['docker', 'build', '.'],
    k8s: ['kubectl', 'get', 'pods'],
    terraform: ['terraform', 'apply'],
    generic: [],
    'npm-install': ['npm', 'install'],
    'npm-test': ['npm', 'test'],
    'npm-build': ['npm', 'run', 'build'],
    mocha: ['mocha'],
    pm: ['npm', 'install'],
  };
  const argv = map[tool] || [tool];
  return argv;
}

function parserForEntry(entry, output) {
  return pickParser(argvForTool(entry.tool), output);
}

/** Full runtime pipeline at one ladder level: filter → structural → guarantee → redact. */
function runPipeline({ output, exitCode, parser, level }) {
  let emitted;
  try {
    const filtered = parser.filter(output, exitCode, {
      maxLines: LEVEL_PRESETS[level].maxLines,
      contextWindow: 0,
      preservationRules: undefined,
    });
    emitted = String(filtered == null ? '' : filtered.emitted ?? '');
  } catch {
    emitted = output.split('\n').slice(-30).join('\n');
  }
  if (exitCode !== 0) {
    try {
      const lines = emitted.split('\n').filter(Boolean);
      const structured = structuralFn()(lines, output);
      if (structured && structured.length) emitted = structured.join('\n');
    } catch {}
  }
  emitted = applyCriticalGuarantee(output, emitted).text;
  try {
    emitted = redact(emitted, { enabled: true }).text;
  } catch {}
  return emitted;
}

/**
 * Needle universe of a raw log: every fail-grade line (score ≥ warn) plus the
 * field instances ON those lines. Field mentions inside passing noise are not
 * information an agent needs back — counting them made every large log look
 * lossy for purely mechanical reasons (the same reason confidence.js restricts
 * retention to failure-grade lines).
 */
function needlesOf(rawText) {
  const set = new Set();
  const failLines = [];
  for (const line of rawText.split('\n')) {
    if (scoreLine(line) >= FAIL_LINE_MIN_SCORE) {
      failLines.push(line);
      const t = line.trim();
      if (t) set.add(t);
    }
  }
  try {
    for (const line of failLines) {
      const fields = extractAllFields(line);
      for (const id of Object.keys(fields)) {
        for (const v of fields[id]) if (v && String(v).trim()) set.add(String(v));
      }
    }
  } catch {}
  return [...set];
}

/** y=1 iff a needle the reference kept was dropped at this level. */
function lostAtLevel(needles, refEmitted, levelEmitted) {
  for (const n of needles) {
    if (!levelEmitted.includes(n) && refEmitted.includes(n)) return true;
  }
  return false;
}

function buildDataset() {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'benchmark', 'corpus', 'manifest.json'), 'utf8'));
  const rows = [];
  const perLevelPositives = {};
  for (const lv of DATASET_LEVELS) perLevelPositives[lv] = 0;

  for (const entry of manifest.files) {
    const file = path.join(ROOT, 'benchmark', 'corpus', entry.file);
    let raw;
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch {
      continue; // manifest lists a log that isn't on disk; skip honestly
    }
    if (!raw.trim()) continue;
    const exitCode = entry.category === 'successful' ? 0 : 1;
    const parser = parserForEntry(entry, raw);
    const feats = extractionFeatures(raw, { parserName: parser.name, exitCode });
    const vector = toVector(feats);
    const needles = needlesOf(raw);
    // Unmeasurable inputs (nothing the machinery recognizes) carry no label:
    // calling them "safe" would teach the model that alien content is low-risk,
    // which is exactly the claim the evidence cannot support. They are excluded;
    // runtime handles them via the unknown-content guard instead.
    if (!needles.length) continue;
    const refEmitted = runPipeline({ output: raw, exitCode, parser, level: 'conservative' });
    for (const level of DATASET_LEVELS) {
      const levelEmitted = runPipeline({ output: raw, exitCode, parser, level });
      const y = lostAtLevel(needles, refEmitted, levelEmitted) ? 1 : 0;
      if (y === 1) perLevelPositives[level]++;
      rows.push({ id: `${entry.file}@${level}`, level, vector, y });
    }
  }

  // SWE failures as positives, exactly as they reached the agent.
  const swePath = path.join(ROOT, 'out', 'pilot-n5', 'failures', 'corpus.jsonl');
  let sweAdded = 0;
  if (fs.existsSync(swePath)) {
    for (const line of fs.readFileSync(swePath, 'utf8').split('\n')) {
      const t = line.trim();
      if (!t) continue;
      let entry;
      try {
        entry = JSON.parse(t);
      } catch {
        continue;
      }
      const rawText = entry && entry.minimalRepro && typeof entry.minimalRepro.raw === 'string'
        ? entry.minimalRepro.raw
        : null;
      if (!rawText || !rawText.trim()) continue;
      const feats = extractionFeatures(rawText, { parserName: 'generic', exitCode: 1 });
      rows.push({ id: `swe:${entry.id}`, level: 'aggressive', vector: toVector(feats), y: 1 });
      sweAdded++;
      perLevelPositives.aggressive++;
    }
  }

  return { rows, perLevelPositives, sweAdded, corpusFiles: manifest.files.length };
}

function bandOf(p, bands) {
  if (p <= (bands.aggressive ? bands.aggressive.cut : RISK_BAND_TARGETS.aggressive)) return 'aggressive';
  if (p <= (bands.balanced ? bands.balanced.cut : RISK_BAND_TARGETS.balanced)) return 'balanced';
  if (p <= (bands.conservative ? bands.conservative.cut : RISK_BAND_TARGETS.conservative)) return 'conservative';
  return 'minimal';
}

function main() {
  const outArg = process.argv.find((a) => a.startsWith('--out='));
  const force = process.argv.includes('--force');
  const outPath = outArg
    ? path.resolve(ROOT, outArg.slice('--out='.length))
    : path.join(ROOT, 'src', 'lib', 'generated', 'riskModel.json');

  // Overwrite guard: refuse to replace a trained artifact unless --force.
  // (Checked BEFORE training so a refused run costs nothing.)
  if (!force) {
    try {
      const existing = JSON.parse(fs.readFileSync(outPath, 'utf8'));
      if (existing && existing.trainedAt) {
        console.error(`[train-risk-model] refusing to overwrite ${path.relative(ROOT, outPath)} (trained ${existing.trainedAt}).`);
        console.error('[train-risk-model] Retraining changes shipped risk gating; pass --force if you really mean it.');
        process.exitCode = 1;
        return;
      }
    } catch { /* no existing artifact — first write is fine */ }
  }

  console.log('Building dataset from the real corpus…');
  const { rows, perLevelPositives, sweAdded, corpusFiles } = buildDataset();
  const X = rows.map((r) => r.vector);
  const y = rows.map((r) => r.y);
  const nPositive = y.filter((v) => v === 1).length;

  console.log(`Training on ${rows.length} rows (${nPositive} positives)…`);
  const trained = trainLogistic(X, y, HYPER);

  // Band calibration on the SAME deterministic holdout trainLogistic used.
  const { holdIdx } = holdoutSplit(rows.length, { seed: HYPER.seed });
  const validationRows = holdIdx.map((i) => ({
    risk: predictRisk(trained, X[i]),
    loss: y[i],
  }));
  const { bands } = chooseBands(validationRows, RISK_BAND_TARGETS);

  const artifact = serializeModel(trained, {
    featureOrder: FEATURE_ORDER,
    bands,
    trainedAt: new Date().toISOString(),
    provenance: {
      datasetRows: rows.length,
      positivesPerLevel: perLevelPositives,
      sweFailurePositives: sweAdded,
      corpusFiles,
      hyperparameters: trained.hyper,
      seed: trained.seed,
    },
  });

  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, `${JSON.stringify(artifact, null, 2)}\n`);

  // Calibration of the serialized artifact, computed from the holdout scores.
  // Reported next to the AUC because a ranking metric alone cannot show whether
  // the probability is meaningful — a model can rank perfectly and be badly
  // miscalibrated, and with 27 positives the ranking number is fragile anyway.
  const cal = trained.holdoutCalibration;
  const fmt = (v, d = 4) => (typeof v === 'number' && Number.isFinite(v) ? v.toFixed(d) : 'n/a');

  // ---- Honest report --------------------------------------------------------
  const bandStats = { aggressive: { n: 0, pos: 0 }, balanced: { n: 0, pos: 0 }, conservative: { n: 0, pos: 0 }, minimal: { n: 0, pos: 0 } };
  for (const row of validationRows) {
    const b = bandOf(row.risk, bands);
    bandStats[b].n++;
    bandStats[b].pos += row.loss ? 1 : 0;
  }

  const pct = (x) => `${(x * 100).toFixed(4)}%`;
  console.log(`
=== Empirical risk model — training report ===
Dataset:
  corpus files processed ........ ${corpusFiles}
  dataset rows .................. ${rows.length}  (file × level ∈ {aggressive, balanced})
  positives (needle loss) ....... ${nPositive} total
  positives @ aggressive ........ ${perLevelPositives.aggressive}
  positives @ balanced .......... ${perLevelPositives.balanced}
  SWE-failure positives ......... ${sweAdded}
Model:
  holdout AUC ................... ${Number.isFinite(trained.holdoutAUC) ? trained.holdoutAUC.toFixed(3) : 'n/a'}${cal && cal.aucInterval && cal.aucInterval.low != null ? `  (95% bootstrap CI ${fmt(cal.aucInterval.low, 3)}–${fmt(cal.aucInterval.high, 3)}, ${cal.aucInterval.iterations} resamples)` : ''}${cal && cal.aucInterval && cal.aucInterval.degenerate ? '\n    !! INTERVAL COLLAPSED — too few positives for this bound to mean anything; do not quote the AUC as evidence of generalisation' : ''}
  training log-loss ............. ${trained.trainLogLoss.toFixed(4)}
  holdout size .................. ${trained.nHoldout} rows
Calibration (holdout — ranking quality is not probability quality):
  Brier score ................... ${cal ? fmt(cal.brier) : 'n/a'}  (lower is better; 0.25 = a constant coin flip)
  Brier skill vs base rate ...... ${cal ? fmt(cal.brierSkill) : 'n/a'}  (1 = perfect, 0 = no better than always predicting the base rate)
  Expected calibration error .... ${cal ? fmt(cal.ece) : 'n/a'}  (${cal ? cal.eceBins : 'n/a'} bins, weighted by bin population)
  Holdout composition ........... ${cal ? `${cal.positives} positive / ${cal.negatives} negative` : 'n/a'}
  At threshold 0.5 .............. ${cal && cal.atHalf ? `precision ${cal.atHalf.precision == null ? 'n/a' : fmt(cal.atHalf.precision, 3)}, recall ${cal.atHalf.recall == null ? 'n/a' : fmt(cal.atHalf.recall, 3)}, F1 ${cal.atHalf.f1 == null ? 'n/a' : fmt(cal.atHalf.f1, 3)} (${cal.atHalf.tp} tp / ${cal.atHalf.fp} fp / ${cal.atHalf.fn} fn / ${cal.atHalf.tn} tn)` : 'n/a'}
${cal && cal.limitations && cal.limitations.length ? `  Limitations:\n${cal.limitations.map((l) => `    - ${l}`).join('\n')}` : ''}
Band cut-points vs targets:
  aggressive: cut ≤ ${(bands.aggressive.cut * 100).toFixed(4)}% (target ceiling ${pct(RISK_BAND_TARGETS.aggressive)}, realized ${pct(bands.aggressive.realizedLossRate)}${bands.aggressive.approx ? ', APPROX' : ''})
  balanced:   cut ≤ ${(bands.balanced.cut * 100).toFixed(4)}% (target ceiling ${pct(RISK_BAND_TARGETS.balanced)}, realized ${pct(bands.balanced.realizedLossRate)}${bands.balanced.approx ? ', APPROX' : ''})
  conservative: cut ≤ ${(bands.conservative.cut * 100).toFixed(4)}% (target ceiling ${pct(RISK_BAND_TARGETS.conservative)}, realized ${pct(bands.conservative.realizedLossRate)}${bands.conservative.approx ? ', APPROX' : ''})
Per-band realized loss rate on holdout:
  aggressive ....... ${bandStats.aggressive.pos}/${bandStats.aggressive.n} = ${bandStats.aggressive.n ? pct(bandStats.aggressive.pos / bandStats.aggressive.n) : 'n/a'}
  balanced ......... ${bandStats.balanced.pos}/${bandStats.balanced.n} = ${bandStats.balanced.n ? pct(bandStats.balanced.pos / bandStats.balanced.n) : 'n/a'}
  conservative ..... ${bandStats.conservative.pos}/${bandStats.conservative.n} = ${bandStats.conservative.n ? pct(bandStats.conservative.pos / bandStats.conservative.n) : 'n/a'}
  minimal .......... ${bandStats.minimal.pos}/${bandStats.minimal.n} = ${bandStats.minimal.n ? pct(bandStats.minimal.pos / bandStats.minimal.n) : 'n/a'}
Wrote ${path.relative(ROOT, outPath)}

Caveats (thin data — read before trusting):
  - Positives are needle-loss events relative to the CONSERVATIVE reference, not ground truth against raw; whatever conservative itself drops is invisible to this label.
  - The feature vector does not encode the level; the model estimates one risk score per output, and levels differ only by their ceilings.
  - The tsc-heavy corpus dominates tool families; per-family calibration is thin. Bands are recalibrated by rerunning this trainer.
  - AUC is a RANKING metric and does not show whether the probability is meaningful. Read it together with the Brier skill and ECE above: a high AUC with a poor Brier skill means the ordering is usable but the number is not.
  - The positives are few, so the AUC bootstrap interval is wide by construction. Where the interval spans most of [0,1], the point estimate should not be quoted alone.
`);
}

main();
