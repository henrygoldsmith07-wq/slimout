#!/usr/bin/env node
'use strict';

/**
 * Progressive study runner over the frozen 1,024-task SWE-bench manifest.
 *
 * Stages, in order:
 *   smoke         8 tasks — plumbing proof, cheap
 *   review        print disagreement pairs + judge verdicts for human
 *                 eyeballing; --review-out writes a review pack (offline)
 *   medium        48 tasks
 *   reliability   re-run the medium tasks twice; report flaky-rate per arm;
 *                 flaky-marked tasks are EXCLUDED from the frozen run
 *   preregistered N tasks (--n, default 128) under a NEW preregistration file
 *                 versioned by content hash — never overwrites an existing one
 *   full          the whole 1,024-task manifest (minus exclusions)
 *
 * Integrity gate, before ANY stage runs: the frozen manifest bundle is
 * hash-verified, and a study identity is computed from
 *   {datasetHash, parserBehaviorVersion, policyVersion(commit),
 *    modelConfig(id, temperature, maxTokens), judgePolicy(judgeModel+promptVersion)}
 * studyVersion = sha256(canonical JSON of those fields). Any change to any of
 * them ⇒ a new studyVersion ⇒ new out/study-<stage>-<hash8> directories and a
 * fresh study-version.json. Every spawned run record carries the identity via
 * the SLIMOUT_STUDY_META env contract in external-eval.js buildRunRecord.
 *
 * Each stage writes out/study-<stage>-<hash8>/stage-state.json so stages are
 * resumable/skippable (--from-stage marks earlier stages skipped).
 *
 * Offline safety: --dry-run prints the plan and executes nothing — no API
 * calls, no network. Live stages shell out to benchmark/external-eval.js,
 * which owns all execution and resume logic.
 *
 * Usage:
 *   node benchmark/study.cjs <stage> [--dry-run] [--from-stage <stage>]
 *        [--manifest <bundle>] [--model <id>] [--judge-model <id>]
 *        [--n <tasks>] [--delta d] [--alpha a] [--timeout-ms ms]
 *        [--concurrency n] [--max-turns n] [--review-out <dir>]
 */

const fs = require('fs');
const path = require('path');
const cp = require('child_process');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..');
const pipeline = require('./eval-pipeline-lib');
const tasksLib = require('./tasks-lib');
const lib = require('./external-eval-lib');
const reviewsLib = require('./reviews-lib');
const judgesLib = require('./judges-lib');
const { PARSER_BEHAVIOR_VERSION } = require('../src/parsers');
const { getSlimoutCommit } = require('../src/provenance');

const STAGES = ['smoke', 'review', 'medium', 'reliability', 'preregistered', 'full'];
const RUN_STAGES = new Set(['smoke', 'medium', 'reliability', 'preregistered', 'full']);
const STAGE_TASKS = { smoke: 8, medium: 48 };
const DEFAULT_PREREGISTERED_N = 128;
const DEFAULT_MANIFEST = path.join(__dirname, 'manifests', 'swebench-real-v1.json');
const DEFAULT_MODEL = process.env.SLIMOUT_STUDY_MODEL || 'nvidia/nvidia-nemotron-nano-9b-v2';
const DEFAULT_JUDGE = process.env.SLIMOUT_STUDY_JUDGE || 'z-ai/glm-5.2:free';
const DEFAULT_DELTA = 0.05;

// ---------------------------------------------------------------------------
// Identity + paths
// ---------------------------------------------------------------------------

function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(canonicalJson);
  const out = {};
  for (const k of Object.keys(value).sort()) {
    if (value[k] !== undefined) out[k] = canonicalJson(value[k]);
  }
  return out;
}

function sha256(text) {
  return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex');
}

/**
 * The frozen promise set for this study. Changing ANY field changes
 * studyVersion, which re-keys every output directory.
 */
function computeStudyIdentity({ datasetHash, modelId, temperature = 0, maxTokens = 1500, judgeModel }) {
  return {
    schema: 'slimout-study-identity/1',
    datasetHash,
    parserBehaviorVersion: PARSER_BEHAVIOR_VERSION,
    policyVersion: getSlimoutCommit(ROOT),
    modelConfig: { id: modelId, temperature, maxTokens },
    judgePolicy: { judgeModel, promptVersion: judgesLib.PROMPT_VERSION },
  };
}

function studyVersionOf(identity) {
  return sha256(JSON.stringify(canonicalJson(identity)));
}

function stageDirFor(outRoot, stage, hash8) {
  return path.join(outRoot, `study-${stage}-${hash8}`);
}

function readStageState(stageDir) {
  try { return JSON.parse(fs.readFileSync(path.join(stageDir, 'stage-state.json'), 'utf8')); } catch { return null; }
}

function writeStageState(stageDir, state) {
  fs.mkdirSync(stageDir, { recursive: true });
  const file = path.join(stageDir, 'stage-state.json');
  const prev = readStageState(stageDir) || {};
  const merged = { ...prev, ...state, updatedAt: new Date().toISOString() };
  fs.writeFileSync(file, `${JSON.stringify(merged, null, 2)}\n`);
  return merged;
}

function writeStudyVersion(stageDir, identity, studyVersion) {
  fs.mkdirSync(stageDir, { recursive: true });
  const file = path.join(stageDir, 'study-version.json');
  if (!fs.existsSync(file)) {
    fs.writeFileSync(file, `${JSON.stringify({ studyVersion, ...identity }, null, 2)}\n`);
  }
  return file;
}

// ---------------------------------------------------------------------------
// Preregistration — versioned by content hash, never overwritten
// ---------------------------------------------------------------------------

function buildStudyPreregistration({ identity, arms, tiers, frameworks, delta, alpha, plannedN }) {
  return {
    bundleHash: identity.datasetHash,
    arms: [...arms].sort(),
    tiers: [...new Set(tiers)].sort(),
    frameworks: [...frameworks].sort(),
    delta,
    alpha,
    plannedN,
    studyVersion: studyVersionOf(identity),
    modelConfig: identity.modelConfig,
    judgePolicy: identity.judgePolicy,
    note: 'Study preregistration. Filename carries the content hash; an existing file is validated, NEVER overwritten.',
  };
}

/**
 * Register-or-validate with content-hash filenames: prereg-<sha8>.json.
 * A different config produces a different hash → a NEW file; an existing file
 * is validated field-by-field and mismatches come back loudly.
 */
function handleVersionedPreregistration(dir, config) {
  const hash8 = sha256(JSON.stringify(canonicalJson(config))).slice(0, 8);
  const file = path.join(dir, `prereg-${hash8}.json`);
  if (!fs.existsSync(file)) {
    pipeline.ensureDirFor(file);
    const snapshot = JSON.parse(JSON.stringify(config));
    fs.writeFileSync(file, `${JSON.stringify(snapshot, null, 2)}\n`);
    return { mode: 'registered', path: file, hash8, snapshot };
  }
  let saved;
  try { saved = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) {
    return { mode: 'error', path: file, hash8, error: `cannot parse existing preregistration: ${e.message}` };
  }
  const result = require('./noninferior-lib').validatePreregistration(saved, config);
  return {
    mode: 'validated',
    path: file,
    hash8,
    ok: result.ok,
    mismatches: result.mismatches.map((field) => ({ field, promised: saved[field], actual: config[field] })),
    snapshot: saved,
  };
}

// ---------------------------------------------------------------------------
// Stage planning
// ---------------------------------------------------------------------------

/** Deterministic per-study task order (stratified), independent of stage. */
function orderedTaskSample(tasks, n, seed) {
  return tasksLib.sampleStratified(tasks, Math.min(n, tasks.length), seed);
}

function planStage({ stage, tasks, identity, opts }) {
  const total = tasks.length;
  let n = total;
  if (stage === 'smoke' || stage === 'medium') n = Math.min(STAGE_TASKS[stage], total);
  else if (stage === 'preregistered') n = Math.min(opts.n || DEFAULT_PREREGISTERED_N, total);
  // reliability re-runs the medium cohort; full takes everything.
  const cohort = stage === 'reliability'
    ? orderedTaskSample(tasks, Math.min(STAGE_TASKS.medium, total), opts.seed)
    : orderedTaskSample(tasks, n, opts.seed);
  const excluded = opts.excludedTaskIds ? cohort.filter((t) => opts.excludedTaskIds.has(t.id)) : [];
  return {
    stage,
    plannedTasks: cohort.length - excluded.length,
    excludedFromCohort: excluded.length,
    reps: stage === 'reliability' ? 2 : 1,
    note: stage === 'reliability'
      ? 'medium cohort run twice more into rep1/ rep2/ subdirectories for flaky detection'
      : undefined,
  };
}

function renderStageLadder(plans) {
  const lines = ['', 'Stage ladder:', ''];
  for (const p of plans) {
    lines.push(`  ${p.stage.padEnd(14)} ${String(p.plannedTasks).padStart(4)} task(s)` +
      `${p.reps > 1 ? ` x${p.reps} reps` : ''}${p.excludedFromCohort ? ` (${p.excludedFromCohort} excluded as flaky)` : ''}`);
  }
  lines.push('');
  lines.push('dry-run: nothing was executed and no API calls were made.');
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// External-eval invocation
// ---------------------------------------------------------------------------

function externalEvalArgs({ manifestPath, stageDir, identity, opts, limit, subdir }) {
  const args = [
    path.join(__dirname, 'external-eval.js'),
    '--manifest', manifestPath,
    '--arm', 'both',
    '--model', identity.modelConfig.id,
    '--framework', 'slimout-mini',
    '--judge-model', identity.judgePolicy.judgeModel,
    '--margin-delta', String(opts.delta),
    '--timeout-ms', String(opts.timeoutMs),
    '--concurrency', String(opts.concurrency),
    '--seed', String(opts.seed),
    '--limit', String(limit),
    '--out', subdir ? path.join(stageDir, subdir) : stageDir,
  ];
  return args;
}

function spawnExternalEval(args, identity, { dryRun, maxTurns }) {
  const env = {
    ...process.env,
    SLIMOUT_STUDY_META: JSON.stringify({ studyVersion: studyVersionOf(identity), ...identity }),
  };
  // Turn budget rides through the same env var the mini-agent reads.
  if (maxTurns != null) env.SLIMOUT_MINI_MAX_TURNS = String(maxTurns);
  if (dryRun) args.push('--plan');
  const res = cp.spawnSync(process.execPath, args, {
    encoding: 'utf8',
    cwd: ROOT,
    env,
    stdio: dryRun ? ['ignore', 'pipe', 'inherit'] : 'inherit',
  });
  if (dryRun && res.stdout) process.stdout.write(res.stdout);
  return res;
}

// ---------------------------------------------------------------------------
// Review stage — offline inspection of prior stages' data
// ---------------------------------------------------------------------------

function collectStudyRuns(outRoot, hash8) {
  const taxonomy = require('./failure-taxonomy');
  const runs = [];
  let dirs = [];
  try { dirs = fs.readdirSync(outRoot).filter((d) => d.startsWith(`study-`) && d.endsWith(`-${hash8}`)); } catch {}
  for (const d of dirs) {
    for (const sub of ['', 'rep1', 'rep2']) {
      const runsDir = path.join(outRoot, d, sub, 'runs');
      if (!sub && !fs.existsSync(runsDir)) continue;
      runs.push(...taxonomy.loadRunRecords(runsDir));
    }
  }
  return runs;
}

function collectStudyJudges(outRoot, hash8) {
  const taxonomy = require('./failure-taxonomy');
  const bundles = [];
  let dirs = [];
  try { dirs = fs.readdirSync(outRoot).filter((d) => d.startsWith(`study-`) && d.endsWith(`-${hash8}`)); } catch {}
  for (const d of dirs) {
    for (const sub of ['', 'rep1', 'rep2']) {
      const judgesDir = path.join(outRoot, d, sub, 'judges');
      bundles.push(...taxonomy.loadJudgeBundles(judgesDir));
    }
  }
  return bundles;
}

function runReviewStage({ outRoot, stageDir, hash8, reviewOut }) {
  const taxonomy = require('./failure-taxonomy');
  const runs = collectStudyRuns(outRoot, hash8);
  const judgeBundles = collectStudyJudges(outRoot, hash8);
  const rows = taxonomy.classifyAll(runs, { judgeBundles });
  const counts = {};
  for (const r of rows) counts[r.category] = (counts[r.category] || 0) + 1;

  const lines = [
    '# Study disagreement review pack',
    '',
    `Discordant pairs found across this study's stages: **${rows.length}**`,
    '',
    'Taxonomy counts:',
    ...Object.entries(counts).sort().map(([k, v]) => `- ${k}: ${v}`),
    '',
    'Pairs below are printed for HUMAN eyeballing — the classifier proposes, a human disposes.',
    '',
  ];
  for (const r of rows) {
    lines.push(`## ${r.taskId} — ${r.direction} (${r.category}${r.lowConfidence ? ', lowConfidence' : ''})`);
    lines.push('');
    if (r.signals) {
      for (const [k, v] of Object.entries(r.signals)) {
        if (k === 'missingNeedles') continue;
        lines.push(`- ${k}: ${JSON.stringify(v)}`);
      }
      if (r.signals.missingNeedles && r.signals.missingNeedles.length) {
        lines.push(`- missing needles (${r.signals.missingNeedles.length}):`);
        for (const n of r.signals.missingNeedles.slice(0, 10)) lines.push(`  - ${(typeof n === 'string' ? n : n.line).slice(0, 200)}`);
      }
    }
    lines.push('');
  }

  const queueRows = rows.map((r, i) => ({
    reviewId: `study-${String(i + 1).padStart(4, '0')}-${r.taskId}-${r.direction}`,
    taskId: r.taskId,
    arm: r.direction === 'slimout-regression' ? 'slimout' : 'raw',
    model: r.model,
    framework: r.framework,
    verdict: r.category,
    success: false,
    direction: r.direction,
    lowConfidence: !!r.lowConfidence,
  }));

  console.log(`[study] review: ${rows.length} discordant pair(s); taxonomy: ${JSON.stringify(counts)}`);
  if (reviewOut) {
    const abs = path.isAbsolute(reviewOut) ? reviewOut : path.join(ROOT, reviewOut);
    fs.mkdirSync(abs, { recursive: true });
    fs.writeFileSync(path.join(abs, 'REVIEW.md'), `${lines.join('\n')}\n`);
    reviewsLib.writeReviewQueue(queueRows, path.join(abs, 'queue.jsonl'));
    console.log(`[study] review pack written: ${path.join(abs, 'REVIEW.md')} + queue.jsonl`);
  } else if (rows.length) {
    console.log(lines.join('\n'));
  } else {
    console.log('[study] review: no disagreements recorded yet — run smoke/medium first.');
  }
  return { rows, counts };
}

// ---------------------------------------------------------------------------
// Reliability — flaky detection
// ---------------------------------------------------------------------------

function outcomeByKey(runs) {
  const map = new Map();
  for (const r of runs || []) {
    if (!r || !r.taskId) continue;
    const mapped = r.arm === 'raw' ? 'raw' : 'slimout';
    const k = `${r.taskId}|${mapped}`;
    const success = !!((r.metrics && r.metrics.success));
    if (!map.has(k)) map.set(k, []);
    map.get(k).push(success);
  }
  return map;
}

/**
 * Flaky-rate per arm + per-task marks from repeated measurements of the same
 * task/arm cell. Deterministic rule: a cell whose outcomes are not all equal
 * is flaky; a task with ANY flaky cell (either arm) is excluded downstream.
 */
function computeFlakyRate(observedByCell) {
  const perArm = { raw: { cells: 0, flakyCells: 0 }, slimout: { cells: 0, flakyCells: 0 } };
  const flakyTaskIds = new Set();
  for (const [key, outcomes] of observedByCell.entries()) {
    if (outcomes.length < 2) continue;
    const arm = key.split('|')[1];
    const stable = outcomes.every((o) => o === outcomes[0]);
    const armStats = perArm[arm];
    if (!armStats) continue;
    armStats.cells += 1;
    if (!stable) {
      armStats.flakyCells += 1;
      flakyTaskIds.add(key.split('|')[0]);
    }
  }
  const rate = (a) => (perArm[a].cells ? perArm[a].flakyCells / perArm[a].cells : null);
  return {
    perArm: {
      raw: { ...perArm.raw, flakyRate: rate('raw') },
      slimout: { ...perArm.slimout, flakyRate: rate('slimout') },
    },
    flakyTaskIds: [...flakyTaskIds].sort(),
    rule: 'a task/arm cell measured ≥2× with non-identical outcomes is flaky; any flaky cell excludes the task from later stages',
  };
}

function loadRunsFromDir(dir) {
  const taxonomy = require('./failure-taxonomy');
  return taxonomy.loadRunRecords(path.join(dir, 'runs'));
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const opts = {
    stage: null, dryRun: false, fromStage: null, manifest: DEFAULT_MANIFEST,
    model: DEFAULT_MODEL, judgeModel: DEFAULT_JUDGE, n: DEFAULT_PREREGISTERED_N,
    delta: DEFAULT_DELTA, alpha: 0.05, timeoutMs: 900000, concurrency: 1,
    seed: 42, maxTurns: null, reviewOut: null, outRoot: path.join(ROOT, 'out'),
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => { i += 1; if (i >= argv.length) throw new Error(`missing value for ${a}`); return argv[i]; };
    if (a.startsWith('--')) {
      if (RUN_STAGES.has(a.slice(2)) || a.slice(2) === 'review') opts.stage = a.slice(2);
      else if (a === '--dry-run') opts.dryRun = true;
      else if (a === '--from-stage') opts.fromStage = val();
      else if (a === '--manifest') opts.manifest = val();
      else if (a === '--model') opts.model = val();
      else if (a === '--judge-model') opts.judgeModel = val();
      else if (a === '--n') opts.n = Number(val());
      else if (a === '--delta') opts.delta = Number(val());
      else if (a === '--alpha') opts.alpha = Number(val());
      else if (a === '--timeout-ms') opts.timeoutMs = Number(val());
      else if (a === '--concurrency') opts.concurrency = Number(val());
      else if (a === '--seed') opts.seed = Number(val());
      else if (a === '--max-turns') opts.maxTurns = Number(val());
      else if (a === '--review-out') opts.reviewOut = val();
      else if (a === '--out-root') opts.outRoot = path.resolve(ROOT, val());
      else throw new Error(`unknown flag: ${a}`);
    } else if (!opts.stage) {
      opts.stage = a;
    } else {
      throw new Error(`unexpected argument: ${a}`);
    }
  }
  return opts;
}

async function main() {
  let opts;
  try { opts = parseArgs(process.argv.slice(2)); } catch (e) {
    console.error(`[study] ${e.message}\n\nUsage: node benchmark/study.cjs <${STAGES.join('|')}> --dry-run? [--from-stage s] [--n N] [--model id] [--judge-model id]`);
    process.exitCode = 2;
    return;
  }
  if (!opts.stage) {
    console.error(`[study] a stage is required: ${STAGES.join(' → ')}`);
    process.exitCode = 2;
    return;
  }
  if (!STAGES.includes(opts.stage)) {
    console.error(`[study] unknown stage '${opts.stage}' (expected one of: ${STAGES.join(', ')})`);
    process.exitCode = 2;
    return;
  }
  const fromIdx = opts.fromStage ? STAGES.indexOf(opts.fromStage) : STAGES.indexOf(opts.stage);
  if (fromIdx === -1) {
    console.error(`[study] unknown --from-stage '${opts.fromStage}'`);
    process.exitCode = 2;
    return;
  }

  // ── Integrity gate: frozen bundle verification BEFORE anything runs. ──────
  const loaded = pipeline.loadFrozenBundle(opts.manifest);
  if (!loaded.ok) {
    console.error('[study] FROZEN MANIFEST REJECTED — refusing to run:');
    for (const err of loaded.errors) console.error(`  - ${err}`);
    if (loaded.driftedTaskIds.length) console.error(`  drifted task ids: ${loaded.driftedTaskIds.join(', ')}`);
    process.exitCode = 1;
    return;
  }
  const tasks = loaded.tasks;
  console.log(`[study] integrity gate passed: manifest '${loaded.manifest.manifestId}' verified @ ${loaded.pin.bundleHash.slice(0, 12)}… (${tasks.length} tasks)`);

  const identity = computeStudyIdentity({
    datasetHash: loaded.pin.bundleHash,
    modelId: opts.model,
    judgeModel: opts.judgeModel,
  });
  const studyVersion = studyVersionOf(identity);
  const hash8 = studyVersion.slice(0, 8);
  console.log(`[study] studyVersion ${studyVersion} (hash8 ${hash8})`);

  // Flaky exclusions from the reliability stage state (if it ran).
  const excludedTaskIds = new Set();
  if (STAGES.indexOf(opts.stage) >= STAGES.indexOf('preregistered')) {
    const relDir = stageDirFor(opts.outRoot, 'reliability', hash8);
    const relState = readStageState(relDir);
    for (const id of (relState && relState.flakyTaskIds) || []) excludedTaskIds.add(id);
    if (excludedTaskIds.size) console.log(`[study] excluding ${excludedTaskIds.size} flaky-marked task(s) from reliability state`);
  }

  // Plan every remaining stage up to and including the target.
  const targetIdx = STAGES.indexOf(opts.stage);
  const plans = [];
  for (let i = fromIdx; i <= targetIdx; i++) {
    const stage = STAGES[i];
    if (!RUN_STAGES.has(stage)) continue; // review has no task plan
    plans.push(planStage({ stage, tasks, identity, opts: { ...opts, seed: opts.seed, excludedTaskIds } }));
  }

  const stageDirs = {};
  for (const stage of STAGES) stageDirs[stage] = stageDirFor(opts.outRoot, stage, hash8);

  if (opts.dryRun) {
    console.log(`[study] DRY RUN — stage ladder for studyVersion ${hash8}:`);
    console.log(renderStageLadder(plans));
    // Prove the offline plan end-to-end through the real planner for the
    // target stage (external-eval --plan executes nothing and calls nobody).
    if (RUN_STAGES.has(opts.stage)) {
      const res = spawnExternalEval(
        externalEvalArgs({ manifestPath: opts.manifest, stageDir: stageDirs[opts.stage], identity, opts, limit: plans[plans.length - 1].plannedTasks }),
        identity,
        { dryRun: true, maxTurns: opts.maxTurns },
      );
      if (res.status !== 0) {
        console.error(`[study] dry-run planner exited ${res.status}`);
        process.exitCode = res.status || 1;
        return;
      }
    }
    console.log(`[study] would write outputs under ${Object.values(stageDirs).join(', ')}`);
    return;
  }

  // ── Live execution, stage by stage. ───────────────────────────────────────
  for (let i = fromIdx; i <= targetIdx; i++) {
    const stage = STAGES[i];
    const dir = stageDirs[stage];

    if (stage === 'review') {
      writeStudyVersion(dir, identity, studyVersion);
      runReviewStage({ outRoot: opts.outRoot, stageDir: dir, hash8, reviewOut: opts.reviewOut });
      writeStageState(dir, { stage, status: 'done', discordantPairs: null });
      continue;
    }

    if (stage === 'reliability') {
      // Medium cohort × 2 extra repetitions into rep1/ rep2/.
      const mediumN = Math.min(STAGE_TASKS.medium, tasks.length);
      writeStudyVersion(dir, identity, studyVersion);
      writeStageState(dir, { stage, status: 'running', plannedTasks: mediumN, reps: 2 });
      const observed = new Map();
      // Fold in the original medium-stage outcomes so reps compare against them.
      const mediumRuns = loadRunsFromDir(stageDirs.medium);
      for (const [k, outs] of outcomeByKey(mediumRuns).entries()) observed.set(k, outs);
      for (const rep of ['rep1', 'rep2']) {
        const res = spawnExternalEval(
          externalEvalArgs({ manifestPath: opts.manifest, stageDir: dir, identity, opts, limit: mediumN, subdir: rep }),
          identity,
          { dryRun: false, maxTurns: opts.maxTurns },
        );
        if (res.status !== 0) {
          writeStageState(dir, { stage, status: `failed at ${rep}`, exitCode: res.status });
          process.exitCode = res.status || 1;
          return;
        }
        for (const [k, outs] of outcomeByKey(loadRunsFromDir(path.join(dir, rep))).entries()) {
          if (!observed.has(k)) observed.set(k, []);
          observed.get(k).push(...outs);
        }
      }
      const flaky = computeFlakyRate(observed);
      fs.writeFileSync(path.join(dir, 'flaky.jsonl'), `${flaky.flakyTaskIds.map((id) => JSON.stringify({ taskId: id })).join('\n')}${flaky.flakyTaskIds.length ? '\n' : ''}`);
      writeStageState(dir, { stage, status: 'done', flakyRatePerArm: flaky.perArm, flakyTaskIds: flaky.flakyTaskIds });
      console.log(`[study] reliability: flaky-rate raw=${fmtRate(flaky.perArm.raw.flakyRate)} slimout=${fmtRate(flaky.perArm.slimout.flakyRate)}; excluding ${flaky.flakyTaskIds.length} task(s)`);
      continue;
    }

    // smoke / medium / preregistered / full — single external-eval invocation.
    const plan = plans.find((p) => p.stage === stage);
    const limit = plan ? plan.plannedTasks : Math.min(STAGE_TASKS[stage] || tasks.length, tasks.length);

    // Exclusions ride along on the external-eval call when we have any.
    let excludeFile = null;
    if (excludedTaskIds.size && (stage === 'preregistered' || stage === 'full')) {
      excludeFile = path.join(dir, 'excluded-tasks.txt');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(excludeFile, `${[...excludedTaskIds].join('\n')}\n`);
    }

    writeStudyVersion(dir, identity, studyVersion);
    writeStageState(dir, { stage, status: 'running', plannedTasks: limit });

    if (stage === 'preregistered') {
      const reg = handleVersionedPreregistration(dir, buildStudyPreregistration({
        identity,
        arms: lib.ARMS,
        tiers: [tierOfModel(opts.model)],
        frameworks: ['slimout-mini'],
        delta: opts.delta,
        alpha: opts.alpha,
        plannedN: limit,
      }));
      if (reg.mode === 'error') {
        console.error(`[study] preregistration error: ${reg.error}`);
        process.exitCode = 1;
        return;
      }
      console.log(`[study] preregistration ${reg.mode} -> ${reg.path}`);
      if (reg.mode === 'validated' && !reg.ok) {
        console.error('[study] *** PRE-REGISTRATION MISMATCH vs existing snapshot ***');
        for (const m of reg.mismatches) console.error(`  field '${m.field}': promised ${JSON.stringify(m.promised)} but configured ${JSON.stringify(m.actual)}`);
        console.error('[study] conclusions from this stage are EXPLORATORY, not confirmatory.');
      }
      writeStageState(dir, { stage, status: 'running', preregPath: reg.path, preregMode: reg.mode });
    }

    const args = externalEvalArgs({ manifestPath: opts.manifest, stageDir: dir, identity, opts, limit });
    if (excludeFile) args.splice(args.indexOf('--out'), 0, '--exclude-tasks', excludeFile);
    const res = spawnExternalEval(args, identity, { dryRun: false, maxTurns: opts.maxTurns });
    if (res.status !== 0) {
      writeStageState(dir, { stage, status: `failed (external-eval exit ${res.status})` });
      process.exitCode = res.status || 1;
      return;
    }
    writeStageState(dir, { stage, status: 'done', finishedAt: new Date().toISOString() });
  }

  console.log(`[study] stage '${opts.stage}' complete.`);
}

function tierOfModel(modelId) {
  try {
    const { MODEL_REGISTRY } = require('../src/providers');
    const m = MODEL_REGISTRY.find((x) => x.id === modelId);
    return m ? m.tier : 'local';
  } catch { return 'local'; }
}

function fmtRate(r) {
  return r == null ? 'n/a' : `${(r * 100).toFixed(1)}%`;
}

if (require.main === module) main();

module.exports = {
  STAGES,
  STAGE_TASKS,
  computeStudyIdentity,
  studyVersionOf,
  canonicalJson,
  sha256,
  stageDirFor,
  readStageState,
  writeStageState,
  buildStudyPreregistration,
  handleVersionedPreregistration,
  planStage,
  renderStageLadder,
  computeFlakyRate,
  outcomeByKey,
  runReviewStage,
  collectStudyRuns,
  collectStudyJudges,
  parseArgs,
};
