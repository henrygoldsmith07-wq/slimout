'use strict';

/**
 * Learns the adaptive-compression acceptance thresholds from the benchmark
 * corpus instead of hand-picking them.
 *
 * Method:
 *   1. Build the evaluation set — every paired task (deterministic seed) plus
 *      every fixture case. Each task is filtered ONCE per ladder level; the
 *      attempts (confidence, reduction, needle retention) are cached, so the
 *      grid search below re-uses measurements instead of re-filtering.
 *   2. Sweep candidate threshold tuples (aggressive / balanced / conservative
 *      accept bars + passthrough floor).
 *   3. A candidate is FEASIBLE only if the resulting policy causes zero
 *      critical-needle losses across the whole set and every accepted attempt
 *      clears its bar by at least MIN_CUSHION — a policy that sits exactly on
 *      a cliff edge is one noisy tokenizer away from a regression.
 *   4. Among feasible candidates, maximize total characters saved; tie-break
 *      on larger safety cushion, then on higher (more conservative) bars.
 *
 * Usage:
 *   node benchmark/thresholds.js            # print report, exit 1 if infeasible
 *   node benchmark/thresholds.js --write    # also write src/thresholds.json + thresholds.md
 *   node benchmark/thresholds.js --force    # allow overwriting a learned artifact
 *
 * Write policy (study versioning): src/thresholds.json feeds the runtime
 * ladder, so it is pinned by studies via its provenance. A --write that would
 * replace an existing artifact with a DIFFERENT learnedAt timestamp is refused
 * unless --force is passed — silent retuning of shipped behavior is how
 * benchmark results stop matching what ships.
 */

const fs = require('fs');
const path = require('path');
const { PARSERS } = require('../src/parsers');
const { pickParser } = require('../src/parsers');
const { LADDER, DEFAULT_THRESHOLDS, attemptAtLevel } = require('../src/adaptive');
const { generateSyntheticTasks } = require('./paired');
const { buildCases } = require('./agent-solve');
const { collectProvenance } = require('../src/provenance');

const MIN_CUSHION = 0.01;

// Grid: coarse pass over wide ranges, then a local refine around the winner.
const COARSE_GRID = {
  aggressive: { from: 0.9, to: 1.0, step: 0.02 },
  balanced: { from: 0.65, to: 0.95, step: 0.05 },
  conservative: { from: 0.35, to: 0.7, step: 0.05 },
  passthroughBelow: { from: 0.15, to: 0.3, step: 0.05 },
};
const REFINE_RADIUS = 0.02;
const REFINE_STEP = 0.01;

function evalTasks() {
  const tasks = generateSyntheticTasks({ count: 300 }).map((t) => ({
    id: t.taskId || t.id,
    output: t.output,
    exitCode: t.exitCode,
    parser: t.parser || pickParser([t.tool], t.output),
    fixNeedles: t.fixNeedles || [],
  }));
  const fixtures = buildCases().map((c, i) => ({
    id: `fixture-${i}`,
    output: c.output,
    exitCode: c.exitCode,
    parser: c.parser,
    fixNeedles: c.fixNeedles || [],
  }));
  return [...fixtures, ...tasks];
}

/** Filter every task at every ladder level once; cache the measurements. */
function measureAttempts(tasks) {
  const rows = [];
  for (const t of tasks) {
    const rawFixable = t.fixNeedles.every((n) => t.output.includes(n));
    const attempts = {};
    for (const level of LADDER) {
      const a = attemptAtLevel({
        output: t.output, exitCode: t.exitCode, parser: t.parser, level,
        structural: null, // structural already reflected in parser outputs for these corpora; keep attempts cheap + deterministic
      });
      attempts[level] = {
        confidence: a.confidence,
        chars: a.chars,
        lostNeedles: rawFixable ? t.fixNeedles.filter((n) => !a.emitted.includes(n)) : [],
      };
    }
    rows.push({ id: t.id, rawChars: t.output.length, rawFixable, fixNeedles: t.fixNeedles, attempts });
  }
  return rows;
}

/**
 * Evaluate one candidate tuple against cached attempts. Pure arithmetic —
 * this is what makes the grid sweep affordable.
 */
function evaluateCandidate(rows, candidate) {
  // Ladder semantics require descending bars: the more compressive the rung,
  // the more evidence it demands. Non-monotone tuples would route mid-range
  // outputs to heavier rungs than high ones — nonsense the optimizer must not
  // be allowed to exploit.
  if (!(
    candidate.accept.aggressive >= candidate.accept.balanced &&
    candidate.accept.balanced >= candidate.accept.conservative &&
    candidate.accept.conservative >= candidate.passthroughBelow
  )) {
    return { feasible: false, losses: 0, savedChars: -1, minCushion: 0, levelCounts: {} };
  }
  let savedChars = 0;
  let losses = 0;
  let minCushion = Infinity;
  const levelCounts = { aggressive: 0, balanced: 0, conservative: 0, passthrough: 0 };
  for (const row of rows) {
    let accepted = null;
    for (const level of LADDER) {
      const a = row.attempts[level];
      if (a.confidence >= candidate.accept[level]) { accepted = { level, ...a }; break; }
    }
    if (!accepted || accepted.confidence < candidate.passthroughBelow) {
      levelCounts.passthrough += 1;
      continue; // passthrough: nothing saved, nothing lost
    }
    levelCounts[accepted.level] += 1;
    minCushion = Math.min(minCushion, accepted.confidence - candidate.accept[accepted.level]);
    savedChars += Math.max(0, row.rawChars - accepted.chars);
    losses += accepted.lostNeedles.length ? 1 : 0;
  }
  return {
    feasible: losses === 0 && minCushion >= MIN_CUSHION && Number.isFinite(minCushion),
    losses,
    savedChars,
    minCushion: Number.isFinite(minCushion) ? minCushion : 0,
    levelCounts,
  };
}

function gridRange({ from, to, step }) {
  const out = [];
  for (let v = from; v <= to + 1e-9; v += step) out.push(Math.round(v * 100) / 100);
  return out;
}

function* combinations(gridSpec) {
  const grid = {
    aggressive: Array.isArray(gridSpec.aggressive) ? gridSpec.aggressive : gridRange(gridSpec.aggressive),
    balanced: Array.isArray(gridSpec.balanced) ? gridSpec.balanced : gridRange(gridSpec.balanced),
    conservative: Array.isArray(gridSpec.conservative) ? gridSpec.conservative : gridRange(gridSpec.conservative),
    passthroughBelow: Array.isArray(gridSpec.passthroughBelow) ? gridSpec.passthroughBelow : gridRange(gridSpec.passthroughBelow),
  };
  for (const aggressive of grid.aggressive)
    for (const balanced of grid.balanced)
      for (const conservative of grid.conservative)
        for (const passthroughBelow of grid.passthroughBelow)
          yield { accept: { aggressive, balanced, conservative }, passthroughBelow };
}

function refineAround(best) {
  const g = {
    aggressive: neighbors(best.accept.aggressive),
    balanced: neighbors(best.accept.balanced),
    conservative: neighbors(best.accept.conservative),
    passthroughBelow: neighbors(best.passthroughBelow),
  };
  return g;
}

function neighbors(v) {
  const out = new Set();
  for (const d of [-REFINE_RADIUS, -REFINE_STEP, 0, REFINE_STEP, REFINE_RADIUS]) {
    const x = Math.round((v + d) * 100) / 100;
    if (x >= 0 && x <= 1) out.add(x);
  }
  return [...out];
}

/** Better = more saved; ties → bigger cushion → higher (safer) bars. */
function better(a, b) {
  if (!b) return true;
  if (a.savedChars !== b.savedChars) return a.savedChars > b.savedChars;
  if (a.minCushion !== b.minCushion) return a.minCushion > b.minCushion;
  const sumA = a.candidate.accept.aggressive + a.candidate.accept.balanced + a.candidate.accept.conservative;
  const sumB = b.candidate.accept.aggressive + b.candidate.accept.balanced + b.candidate.accept.conservative;
  return sumA > sumB;
}

function learn() {
  const tasks = evalTasks();
  const rows = measureAttempts(tasks);

  let best = null;
  let evaluated = 0;
  for (const candidate of combinations(COARSE_GRID)) {
    evaluated++;
    const result = evaluateCandidate(rows, candidate);
    if (!result.feasible) continue;
    const entry = { candidate, ...result };
    if (better(entry, best)) best = entry;
  }
  if (best) {
    for (const candidate of combinations(refineAround(best.candidate))) {
      evaluated++;
      const result = evaluateCandidate(rows, candidate);
      if (!result.feasible) continue;
      const entry = { candidate, ...result };
      if (better(entry, best)) best = entry;
    }
  }

  const defaultsResult = evaluateCandidate(rows, DEFAULT_THRESHOLDS);
  return { tasks: rows.length, rows, best, defaultsResult, evaluated };
}

/**
 * Is the SHIPPED artifact still the policy it claims to be?
 *
 * `learn()` proves a feasible zero-loss policy EXISTS. It says nothing about the
 * one in src/thresholds.json, and that artifact is what every runtime decision
 * uses. Between two runs the pipeline can change in ways that move what a rung
 * does at a given confidence — a new parser, a change to what gets collapsed —
 * and the shipped bars keep being applied at their old values.
 *
 * So this evaluates the artifact as shipped. It is a gate that can only tighten:
 * it passes wherever the existing checks pass, and additionally fails when the
 * artifact that is actually in use has stopped meeting the zero-loss constraint
 * it was learned under.
 */
function evaluateShipped(rows) {
  let artifact;
  try {
    artifact = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'src', 'thresholds.json'), 'utf8'));
  } catch (e) {
    return { present: false, error: String(e && e.message) };
  }
  if (!artifact || !artifact.accept) return { present: false, error: 'artifact has no accept bars' };
  const candidate = { accept: artifact.accept, passthroughBelow: artifact.passthroughBelow };
  const result = evaluateCandidate(rows, candidate);
  return {
    present: true,
    candidate,
    learnedAt: artifact.provenance && artifact.provenance.learnedAt,
    learnedCommit: artifact.provenance && artifact.provenance.slimoutCommit,
    claimedLosses: artifact.provenance && artifact.provenance.result && artifact.provenance.result.losses,
    ...result,
  };
}

function main() {
  const write = process.argv.includes('--write');
  const force = process.argv.includes('--force');
  const prov = collectProvenance({ benchmarkName: 'thresholds' });
  const { tasks, best, defaultsResult, evaluated, rows } = learn();
  const shipped = evaluateShipped(rows);

  // Overwrite guard (study versioning): a learned artifact whose learnedAt
  // differs from what this run would write is refused without --force.
  if (write && !force) {
    try {
      const existing = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'src', 'thresholds.json'), 'utf8'));
      const existingAt = existing && existing.provenance && existing.provenance.learnedAt;
      if (existingAt && existingAt !== prov.executionDate) {
        console.error(`[thresholds] refusing to overwrite src/thresholds.json (learned ${existingAt}, would write ${prov.executionDate}).`);
        console.error('[thresholds] Re-tuning changes shipped filtering behavior; pass --force if you really mean it.');
        process.exitCode = 1;
        return;
      }
    } catch { /* no existing artifact — first write is fine */ }
  }

  const lines = [];
  lines.push('# Learned adaptive-compression thresholds');
  lines.push('');
  lines.push(`Generated: ${prov.executionDate} | slimout commit: ${prov.slimoutCommit} | corpus: ${prov.corpusVersion}`);
  lines.push(`Evaluation set: ${tasks} paired tasks + fixture cases | candidates evaluated: ${evaluated.toLocaleString()}`);
  lines.push('');
  lines.push('> Constraint: zero critical-needle losses across the set, every acceptance clearing its bar by ≥ ' + (MIN_CUSHION * 100).toFixed(0) + ' point. Objective: maximize characters saved; tie-break on cushion then on higher bars.');
  lines.push('');
  if (!best) {
    lines.push('**No feasible threshold combination found.** The corpus contains losses the ladder cannot avoid at any tested setting — this is a parser regression to fix, not a number to tune.');
    console.log(lines.join('\n'));
    process.exitCode = 1;
    return;
  }

  lines.push('| Level | Learned bar | Hand-picked default | Tasks routed |');
  lines.push('| --- | ---: | ---: | ---: |');
  for (const level of ['aggressive', 'balanced', 'conservative']) {
    lines.push(`| ${level} | ${best.candidate.accept[level].toFixed(2)} | ${DEFAULT_THRESHOLDS.accept[level].toFixed(2)} | ${best.levelCounts[level]} |`);
  }
  lines.push(`| passthrough floor | ${best.candidate.passthroughBelow.toFixed(2)} | ${DEFAULT_THRESHOLDS.passthroughBelow.toFixed(2)} | ${best.levelCounts.passthrough} |`);
  lines.push('');
  lines.push(`Saved under learned thresholds: **${best.savedChars.toLocaleString()} chars** (min cushion ${(best.minCushion * 100).toFixed(1)} pts, losses ${best.losses}).`);
  lines.push(`Saved under hand-picked defaults: ${defaultsResult.savedChars.toLocaleString()} chars (losses ${defaultsResult.losses}).`);
  lines.push('');

  // ---- the artifact that is actually shipped -----------------------------
  if (shipped.present) {
    const bars = `aggressive ${shipped.candidate.accept.aggressive} / balanced ${shipped.candidate.accept.balanced} / conservative ${shipped.candidate.accept.conservative} (floor ${shipped.candidate.passthroughBelow})`;
    lines.push(`## Shipped artifact (src/thresholds.json)`);
    lines.push('');
    lines.push(`Learned at \`${shipped.learnedCommit || '?'}\`; bars ${bars}.`);
    lines.push('');
    lines.push(`Re-evaluated against today's pipeline: losses **${shipped.losses}**, saved ${shipped.savedChars.toLocaleString()} chars, min cushion ${(shipped.minCushion * 100).toFixed(1)} pts — ${shipped.feasible ? 'still feasible' : '**NO LONGER FEASIBLE**'}.`);
    lines.push('');
    lines.push(`| aggressive | balanced | conservative | passthrough |`);
    lines.push(`| ---: | ---: | ---: | ---: |`);
    lines.push(`| ${shipped.levelCounts.aggressive} | ${shipped.levelCounts.balanced} | ${shipped.levelCounts.conservative} | ${shipped.levelCounts.passthrough} |`);
    lines.push('');
    if (!shipped.feasible) {
      lines.push('> The artifact in src/ no longer satisfies the zero-critical-needle-loss constraint it was learned under. Either a parser or ladder change made these bars unsafe, or they have become unnecessarily restrictive. Re-learn with `--write --force` — do not hand-edit the numbers.');
    } else {
      lines.push('> This is a drift check, not a tuning target: it passes whenever the shipped policy still causes zero critical-needle losses under current behavior. A change that breaks it fails here rather than in production.');
    }
  } else {
    lines.push('## Shipped artifact');
    lines.push('');
    lines.push(`> Not evaluable: ${shipped.error || 'src/thresholds.json missing or malformed'}.`);
  }

  console.log(lines.join('\n'));

  // The artifact in src/ is what every runtime decision uses. If it no longer
  // meets the constraint it was learned under, that is a failure regardless of
  // how good the freshly-learned optimum looks — the optimum is not what ships.
  if (shipped.present && !shipped.feasible) {
    console.error(`[thresholds] FAIL — the shipped artifact (learned at ${shipped.learnedCommit || '?'}) now causes ${shipped.losses} critical-needle loss(es) under current behavior.`);
    console.error('[thresholds] Re-learn with `node benchmark/thresholds.js --write --force`, and investigate the parser/ladder change that broke it.');
    process.exitCode = 1;
  } else if (shipped.present) {
    console.log(`[thresholds] shipped artifact still feasible: ${shipped.losses} losses, cushion ${(shipped.minCushion * 100).toFixed(1)} pts.`);
  }

  if (write) {
    const payload = {
      source: 'learned',
      accept: best.candidate.accept,
      passthroughBelow: best.candidate.passthroughBelow,
      provenance: {
        learnedAt: prov.executionDate,
        slimoutCommit: prov.slimoutCommit,
        benchmarkVersion: prov.benchmarkVersion,
        corpusVersion: prov.corpusVersion,
        operatingSystem: prov.operatingSystem,
        evaluationSet: { size: tasks },
        constraint: { maxNeedleLosses: 0, minCushion: MIN_CUSHION },
        result: {
          losses: best.losses,
          savedChars: best.savedChars,
          minCushion: Math.round(best.minCushion * 1000) / 1000,
          levelCounts: best.levelCounts,
        },
        defaultsComparison: {
          accept: DEFAULT_THRESHOLDS.accept,
          passthroughBelow: DEFAULT_THRESHOLDS.passthroughBelow,
          savedChars: defaultsResult.savedChars,
          losses: defaultsResult.losses,
        },
      },
    };
    fs.writeFileSync(path.join(__dirname, '..', 'src', 'thresholds.json'), `${JSON.stringify(payload, null, 2)}\n`);
    fs.writeFileSync(path.join(__dirname, 'thresholds.md'), `${lines.join('\n')}\n`);
    console.log(`\nWrote src/thresholds.json and benchmark/thresholds.md (${tasks} tasks, ${evaluated.toLocaleString()} candidates)`);
  }
}

if (require.main === module) main();

module.exports = { learn, evaluateCandidate, evaluateShipped, measureAttempts, evalTasks, MIN_CUSHION, COARSE_GRID };
