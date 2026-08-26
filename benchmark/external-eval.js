'use strict';

/**
 * External-benchmark runner — raw-vs-SLIMOUT on independently-sourced coding-agent
 * tasks across model tiers and agent frameworks.
 *
 * Infrastructure only until pointed at real task sources: --plan/--dry-run
 * prints the full planned matrix (tasks x arms x models x frameworks) with
 * availability and executes nothing; --gen-sample writes clearly-marked
 * synthetic placeholder tasks that can never support an external claim.
 *
 * Roadmap capabilities wired here:
 *   frozen manifests (--manifest / --gen-manifest / --import-swebench /
 *   --import-generic), independent LLM judging (--judge-model), human spot
 *   checks (--spot-check / --merge-reviews), predefined non-inferiority
 *   margins with preregistration (--margin-delta / --preregister), regression-
 *   rate metrics from test stdout, host-OS task matrix + coverage reporting,
 *   a local tier for out-of-registry models (--tier local --model <id>), and
 *   failure-corpus publication next to wins.
 *
 * Usage:
 *   node benchmark/external-eval.js --help
 *   node benchmark/external-eval.js --gen-sample
 *   node benchmark/external-eval.js --tasks benchmark/tasks.sample.jsonl --arm both \
 *     --tier medium --framework generic --framework-cmd 'node script.js {model} {task} {outdir}' --plan
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const cp = require('child_process');
const { execSync } = cp;
const lib = require('./external-eval-lib');
const tasksLib = require('./tasks-lib');
const pipeline = require('./eval-pipeline-lib');
const { MODEL_REGISTRY } = require('../src/providers');
const { getSlimoutCommit, getBenchmarkVersion, getCorpusVersion } = require('../src/provenance');
const { PARSER_BEHAVIOR_VERSION } = require('../src/parsers');

let countTokens;
try { ({ countTokens } = require('../src/tokens')); }
catch { countTokens = (s) => Math.round(String(s).length / 4); }

const DEFAULT_TIMEOUT_MS = 15_000;
// Post-fix test stdout kept on each record: enough for failing-test parsing,
// bounded so 1k-task sweeps do not balloon summary/run files.
const TEST_OUTPUT_CLIP = 8000;

const sanitizeName = pipeline.sanitizeName;

/** PRIMARY ENDPOINT rendering — paired 2x2 + McNemar + NI, above everything else. */
function renderPrimaryEndpointMd(pe) {
  if (!pe || !pe.nPairs) return '## Primary endpoint\n\nNo complete pairs — nothing to report honestly.\n';
  const o = pe.outcomes;
  return [
    '## PRIMARY ENDPOINT — paired task success',
    '',
    `| | slimout PASS | slimout FAIL |`,
    `|---|---|---|`,
    `| **raw PASS** | ${o.bothPass} | ${o.rawOnly} |`,
    `| **raw FAIL** | ${o.slimoutOnly} | ${o.bothFail} |`,
    '',
    `- n pairs: **${pe.nPairs}** · discordant: rawOnly=${pe.discordant.rawOnly}, slimoutOnly=${pe.discordant.slimoutOnly}`,
    `- Exact McNemar p = **${pe.mcnemarExact.p}** (${pe.mcnemarExact.estimator})`,
    pe.nonInferiority.applicable
      ? `- Non-inferiority (margin ${(pe.nonInferiority.margin * 100).toFixed(0)}pp): diff ${pe.nonInferiority.diff}, CI lower ${pe.nonInferiority.ciLower} → ${pe.nonInferiority.nonInferior ? 'NON-INFERIOR' : 'NOT non-inferior'}`
      : '- Non-inferiority: margin not configured',
    '',
    '_' + pe.honestyNote + '_',
  ].join('\n');
}
const { agentTokenReport, renderAgentTokensMd } = require('./agent-tokens');
const { outcomeTable, mcnemarExact, pairedNonInferiority } = require('./paired-stats');

// On Windows most CLIs ship as .cmd/.exe shims spawnSync cannot resolve
// without a shell — probe candidates like benchmark/capture.js does.
function binCandidates(bin) {
  return process.platform === 'win32' ? [`${bin}.cmd`, `${bin}.exe`, bin] : [bin];
}

/** Availability probe: `<bin> --version` must exit 0. Never throws. */
function probeAvailability(frameworkId) {
  if (frameworkId === 'slimout-mini') {
    const provs = require('../src/providers').providersAvailable().filter((p) => p !== 'mock');
    return provs.length
      ? { framework: frameworkId, available: true, bin: `builtin:${provs[0]}` }
      : { framework: frameworkId, available: false, reason: 'slimout-mini needs OPENROUTER_API_KEY (or another provider key)' };
  }
  const entry = lib.FRAMEWORKS[frameworkId];
  if (!entry || !entry.bin) return { framework: frameworkId, available: false, reason: entry ? 'generic adapter needs --framework-cmd' : 'unknown framework' };
  for (const bin of binCandidates(entry.bin)) {
    const res = cp.spawnSync(bin, ['--version'], {
      encoding: 'utf8', timeout: DEFAULT_TIMEOUT_MS, windowsHide: true,
      shell: process.platform === 'win32', stdio: ['ignore', 'pipe', 'ignore'],
    });
    if (!res.error && res.status === 0) return { framework: frameworkId, available: true, bin };
  }
  return { framework: frameworkId, available: false, reason: `${entry.bin} --version not found` };
}

// ---------------------------------------------------------------------------
// Task loading + sample generation
// ---------------------------------------------------------------------------

/** Loads a .jsonl (one task per line) or .json manifest from disk. */
function loadTasks(file) {
  const text = fs.readFileSync(file, 'utf8');
  let input;
  if (file.endsWith('.jsonl')) {
    input = text.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => JSON.parse(l));
  } else {
    input = JSON.parse(text);
  }
  const validated = lib.validateTasksManifest(input);
  if (!validated.ok) throw new Error(`invalid task manifest:\n${validated.errors.map((e) => `  - ${e}`).join('\n')}`);
  return validated.tasks;
}

function makeFrozenVersions() {
  return {
    slimout: getSlimoutCommit(path.join(__dirname, '..')),
    corpus: getCorpusVersion(),
    harness: getBenchmarkVersion(),
  };
}

function sampleTask(i) {
  const n = String(i).padStart(2, '0');
  return {
    id: `ext-sample-${n}`,
    source: 'internal-sample',
    origin: 'SYNTHETIC PLACEHOLDER generated by --gen-sample — NOT independent evidence',
    url: null,
    prompt: `SYNTHETIC PLACEHOLDER ${n}: fix the intentionally broken fixture so "npm test" passes. This task proves harness plumbing only.`,
    taskDir: null,
    tests: { pass: 'echo ok', fail: 'echo failing-fixtures-not-run' },
    frozenVersions: makeFrozenVersions(),
    notes: 'Placeholder. Replace with independently-sourced tasks (source:"independent") before claiming external validity.',
  };
}

function genSample(outFile) {
  const lines = Array.from({ length: 12 }, (_, i) => JSON.stringify(sampleTask(i + 1)));
  fs.writeFileSync(outFile, `${lines.join('\n')}\n`);
  return outFile;
}

// ---------------------------------------------------------------------------
// Plan matrix — pure; availability injected so plan works with zero CLIs
// ---------------------------------------------------------------------------

function buildPlan({ tasks, arms, models, frameworks, availability = {}, hostOs = lib.hostOsEnum() }) {
  const rows = [];
  for (const task of tasks) {
    // Host-OS matrix: a task pinned to other platforms is skipped, with the
    // reason carried on the row (and into summary skips[] for live runs).
    const osOk = lib.osCompatible(task, hostOs);
    for (const arm of arms) {
      for (const model of models) {
        for (const framework of frameworks) {
          const row = {
            taskId: task.id,
            source: task.source,
            arm,
            model: model.id,
            tier: model.tier,
            framework,
            available: osOk && availability[framework] === true && model.provider !== 'mock',
          };
          if (!osOk) {
            const allowed = (task.os || []).join(', ');
            row.skipReason = `task os [${allowed}] excludes host '${hostOs || process.platform}'`;
          }
          rows.push(row);
        }
      }
    }
  }
  return { rows, counts: { tasks: tasks.length, arms: arms.length, models: models.length, frameworks: frameworks.length, total: rows.length } };
}

function renderPlan(plan) {
  const lines = [];
  const showSkip = plan.rows.some((r) => r.skipReason);
  lines.push(`planned matrix: ${plan.counts.total} runs (${plan.counts.tasks} tasks x ${plan.counts.arms} arms x ${plan.counts.models} models x ${plan.counts.frameworks} frameworks)`);
  lines.push('');
  lines.push(`taskId\tarm\tmodel\ttier\tframework\tavailable${showSkip ? '\tskip-reason' : ''}`);
  for (const r of plan.rows) {
    lines.push(`${r.taskId}\t${r.arm}\t${r.model}\t${r.tier}\t${r.framework}\t${r.available ? 'yes' : 'NO'}${showSkip ? `\t${r.skipReason || ''}` : ''}`);
  }
  lines.push('');
  lines.push('dry-run: nothing was executed. Install a framework CLI or pass --framework-cmd to enable live runs.');
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Run records
// ---------------------------------------------------------------------------

/**
 * Sampling configuration actually used for an attempt. The slimout-mini agent
 * samples at fixed temperature/max-tokens (see mini-agent.js); other frameworks
 * do not expose those knobs to this harness, and honesty means null — not a
 * guessed default.
 */
function modelConfigOf(model, framework) {
  if (framework === 'slimout-mini') {
    const { MINI_AGENT_TEMPERATURE, MINI_AGENT_MAX_TOKENS } = require('./mini-agent');
    return {
      id: model.id,
      temperature: model.temperature ?? MINI_AGENT_TEMPERATURE,
      maxTokens: model.maxTokens ?? MINI_AGENT_MAX_TOKENS,
    };
  }
  return { id: model.id, temperature: model.temperature ?? null, maxTokens: model.maxTokens ?? null };
}

/** Study-integrity metadata injected by benchmark/study.cjs via env (if any). */
function studyMetaFromEnv(env = process.env) {
  if (!env.SLIMOUT_STUDY_META) return undefined;
  try {
    const parsed = JSON.parse(env.SLIMOUT_STUDY_META);
    return parsed && typeof parsed === 'object' ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function buildRunRecord({
  task, arm, model, framework, attempt, metrics, transcriptPath, seed, manifestPin,
  startedAt, finishedAt, finalPatchPath, infraError,
}) {
  const repo = task.repo ?? null;
  // SWE tasks carry baseCommit top-level; the generic schema nests it under
  // gold. Both are honored; neither is invented.
  const baseCommit = (task.gold && task.gold.baseCommit) || task.baseCommit || null;
  const infra = infraError ?? metrics?.infraError ?? null;
  const record = {
    taskId: task.id,
    arm,
    taskRepo: repo,
    baseCommit,
    model: model.id,
    tier: model.tier ?? null,
    framework,
    attempt,
    metrics,
    hostOS: process.platform,
    toolEnv: {
      platform: process.platform,
      node: process.version,
      shell: process.env.SHELL || process.env.ComSpec || 'unknown',
    },
    compressionVersion: PARSER_BEHAVIOR_VERSION,
    policyVersion: getSlimoutCommit(path.join(__dirname, '..')),
    modelConfig: modelConfigOf(model, framework),
    // {occurred, kind, message} when infrastructure (not the product) failed;
    // null otherwise. Kinds: external-eval-lib.INFRA_FAILURE_KINDS.
    infraError: infra ? { occurred: true, ...infra } : null,
    timestamps: {
      startedAt: startedAt || null,
      finishedAt: finishedAt || null,
    },
    // Path to the agent's final `git diff` when a repository was materialized
    // for the attempt; null otherwise (no repo → no patch to capture).
    finalPatchPath: finalPatchPath || null,
    // Frozen-manifest pin: {manifestId, bundleHash} when the run loaded a
    // bundle via --manifest; null for ad-hoc task lists.
    manifest: manifestPin || null,
    provenance: {
      frozenVersions: task.frozenVersions || makeFrozenVersions(),
      slimoutCommit: getSlimoutCommit(path.join(__dirname, '..')),
      corpusVersion: getCorpusVersion(),
      benchmarkVersion: getBenchmarkVersion(),
      seed,
    },
    transcriptPath: transcriptPath || null,
  };
  const study = studyMetaFromEnv();
  if (study) record.study = study;
  return record;
}

function nextAttemptNumber(runsDir, taskId, arm, modelId, framework) {
  const prefix = `${sanitizeName(taskId)}.${arm}.${sanitizeName(modelId)}.${sanitizeName(framework)}.`;
  let max = 0;
  if (fs.existsSync(runsDir)) {
    for (const f of fs.readdirSync(runsDir)) {
      const m = f.startsWith(prefix) && f.endsWith('.json') ? Number(f.slice(prefix.length, -'.json'.length)) : NaN;
      if (Number.isFinite(m)) max = Math.max(max, m);
    }
  }
  return max + 1;
}

// ---------------------------------------------------------------------------
// Live execution — never invoked in --plan/--dry-run mode
// ---------------------------------------------------------------------------

function seedWorkspace(task, workspace) {
  let seeded = false;
  if (task.taskDir && fs.existsSync(task.taskDir)) {
    for (const f of fs.readdirSync(task.taskDir)) {
      const src = path.join(task.taskDir, f);
      if (fs.statSync(src).isFile()) { fs.copyFileSync(src, path.join(workspace, f)); seeded = true; }
    }
  }
  if (task.prompt) { fs.writeFileSync(path.join(workspace, 'task.txt'), task.prompt); seeded = true; }
  return seeded;
}

function runTestsCommand(cmd, workspace) {
  const res = cp.spawnSync(cmd, { encoding: 'utf8', cwd: workspace, timeout: DEFAULT_TIMEOUT_MS, windowsHide: true, shell: true });
  return { ok: !res.error && res.status === 0, output: `${res.stdout || ''}${res.stderr || ''}` };
}

function classifyFailureMode(exitCode, timedOut) {
  if (timedOut) return 'timeout';
  if (exitCode < 0) return 'crash';
  return 'no-fix';
}

async function runOneAttempt({ task, arm, model, framework, outDir, seed, customTemplate, timeoutMs, manifestPin }) {
  // ── slimout-mini builtin terminal agent ──
  if (framework === 'slimout-mini') {
    return runMiniAttempt({ task, arm, model, outDir, seed, timeoutMs, manifestPin });
  }
  const attemptsDir = path.join(outDir, 'attempts');
  fs.mkdirSync(attemptsDir, { recursive: true });
  const workspace = fs.mkdtempSync(path.join(attemptsDir, `${sanitizeName(task.id)}-${arm}-`));
  const outSub = path.join(workspace, 'out');
  fs.mkdirSync(outSub, { recursive: true });
  seedWorkspace(task, workspace);
  const command = lib.resolveCommand(framework, { model: model.id, task: task.prompt || task.id, outdir: outSub }, customTemplate);
  const startedAt = new Date().toISOString();
  const started = Date.now();
  const res = cp.spawnSync(command, {
    encoding: 'utf8', cwd: workspace, timeout: timeoutMs || DEFAULT_TIMEOUT_MS,
    windowsHide: true, shell: true, maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, SLIMOUT_ARM: arm, SLIMOUT_MODEL: model.id, NO_COLOR: '1', CI: '1' },
  });
  const finishedAt = new Date().toISOString();
  const wallClockMs = Date.now() - started;
  const timedOut = !!res.error && res.error.code === 'ETIMEDOUT';
  const transcriptText = `${res.stdout || ''}\n${res.stderr || ''}`;
  const lines = transcriptText.split('\n');
  const testResult = runTestsCommand(typeof task.tests === 'string' ? task.tests : task.tests.pass, workspace);
  const success = !timedOut && res.status === 0 && testResult.ok;
  // Infrastructure failures are recorded separately from product failure
  // modes: a spawn error or provider refusal must stay visible as infra.
  const infraError = lib.classifyInfraError({
    spawnError: res.error && res.error.code !== 'ETIMEDOUT' ? res.error : null,
    timedOut,
    exitCode: timedOut ? -1 : res.status,
    transcriptClip: res.error ? transcriptText.slice(0, 2000) : '',
  });
  // Regression rate: newly-failing tests (baseline failProbe vs post-fix test
  // stdout). Unknown baseline -> null + estimated, never a guessed number.
  const regression = lib.computeRegressionRate(task, testResult.output);
  const tokensOut = countTokens(transcriptText);
  const tokensIn = countTokens(task.prompt || '');
  const cost = lib.computeCost(tokensIn, tokensOut, model);
  const metrics = {
    success,
    testPass: testResult.ok,
    exitCode: timedOut ? -1 : res.status,
    retries: lib.estimateRetries(lines),
    toolCalls: lib.countToolCalls(lines),
    wallClockMs,
    inputTokens: tokensIn,
    outputTokens: tokensOut,
    contextTokens: model.contextWindow ?? 0,
    costUsd: cost.usd,
    costEstimated: cost.estimated,
    testOutput: testResult.output.length > TEST_OUTPUT_CLIP ? testResult.output.slice(0, TEST_OUTPUT_CLIP) : testResult.output,
    regressionRate: regression.rate,
    regressionEstimated: regression.estimated,
    failureMode: success ? null : classifyFailureMode(timedOut ? -1 : res.status, timedOut),
  };
  const transcriptPath = path.join(outSub, 'transcript.txt');
  fs.writeFileSync(transcriptPath, transcriptText);
  return buildRunRecord({
    task, arm, model, framework, attempt: null, metrics, transcriptPath, seed, manifestPin,
    startedAt, finishedAt, infraError,
  });
}

// slimout-mini: builtin terminal agent driven through providers.callModel. The
// SLIMOUT arm routes every tool output through the slimout pipeline before it enters
// model context; RAW gets the window-capped full output. Real usage tokens,
// turns, tool calls and retries come from the agent loop itself.
async function runMiniAttempt({ task, arm, model, outDir, seed, timeoutMs, manifestPin }) {
  const { runMiniAgent } = require('./mini-agent');
  const attemptsDir = path.join(outDir, 'attempts');
  fs.mkdirSync(attemptsDir, { recursive: true });
  const workspace = fs.mkdtempSync(path.join(attemptsDir, `${sanitizeName(task.id)}-${arm}-`));
  fs.writeFileSync(path.join(workspace, 'ISSUE.md'), `# ${task.id} (${task.repo})\n\n${task.prompt}\n`);
  // Materialize the REAL repository at the task's base commit when possible
  // (blob-filtered partial clone keeps it small). Agents explore actual code;
  // fall back to the ISSUE.md-only scratch if cloning fails.
  let repoReady = false;
  if (process.env.SLIMOUT_MINI_REAL_REPO !== '0' && task.repo && task.gold?.baseCommit) {
    const url = `https://github.com/${task.repo}.git`;
    try {
      execSync('git init -q .', { cwd: workspace });
      execSync(`git remote add origin ${url}`, { cwd: workspace, stdio: 'ignore' });
      execSync(`git fetch --quiet --depth 1 --filter=blob:none origin ${task.gold.baseCommit}`, {
        cwd: workspace, timeout: 180000, stdio: 'ignore',
      });
      execSync('git checkout -q FETCH_HEAD', { cwd: workspace, stdio: 'ignore' });
      repoReady = true;
    } catch {}
  }
  const startedAt = new Date().toISOString();
  const started = Date.now();
  let r;
  try {
    r = await runMiniAgent({
      task, workspace, arm, model: model.id,
      maxTurns: parseInt(process.env.SLIMOUT_MINI_MAX_TURNS || '8', 10),
    });
  } catch (e) {
    r = { ok: false, error: String(e.message || e), submitted: null, metrics: {
      turns: 0, toolCalls: 0, retries: 0, inputTokens: 0, outputTokens: 0, costUsd: 0,
      wallClockMs: Date.now() - started, model: model.id, arm } };
  }
  const finishedAt = new Date().toISOString();
  // Final patch capture: only meaningful when a repository was materialized —
  // without a repo there is no diff to take and null is the honest record.
  const outSub = path.join(workspace, 'out');
  fs.mkdirSync(outSub, { recursive: true });
  let finalPatchPath = null;
  if (repoReady) {
    try {
      execSync('git add -A', { cwd: workspace, stdio: 'ignore' });
      const diff = execSync('git diff --cached', { cwd: workspace, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
      if (diff && diff.trim()) {
        finalPatchPath = path.join(outSub, 'final.patch');
        fs.writeFileSync(finalPatchPath, diff);
      }
    } catch {}
  }
  const infraError = lib.classifyInfraError({ providerError: r.error || '' }) || (r.error ? { kind: 'agent_crash', message: r.error } : null);
  const transcriptText = (r.transcript || [])
    .map((h) => `$ ${h.command}\n(exit ${h.code})\n${h.output}`)
    .join('\n\n') + `\n\n[submit] ${r.submitted ?? '(none)'}`;
  // SWE repos need their own envs — local test execution is infrastructure-bound.
  // Success here = the agent reached a submitted fix; correctness comes from
  // the independent judge verdicts attached to each pair.
  const metrics = {
    success: !!r.ok && !r.error,
    testPass: null,
    exitCode: r.ok ? 0 : 1,
    retries: r.metrics.retries,
    toolCalls: r.metrics.toolCalls,
    wallClockMs: Date.now() - started,
    inputTokens: r.metrics.inputTokens,
    outputTokens: r.metrics.outputTokens,
    contextTokens: model.contextWindow ?? 0,
    costUsd: r.metrics.costUsd,
    costEstimated: false,
    regressionRate: null,
    regressionEstimated: true,
    failureMode: r.ok ? null : (r.error ? 'crash' : classifyFailureMode(1, false)),
    submissionOnly: true,
    agentError: r.error || undefined,
  };
  const transcriptPath = path.join(outSub, 'transcript.txt');
  fs.writeFileSync(transcriptPath, `model=${model.id} arm=${arm} turns=${r.metrics.turns}\n\n${transcriptText}`);
  return buildRunRecord({
    task, arm, model, framework: 'slimout-mini', attempt: null, metrics, transcriptPath, seed, manifestPin,
    startedAt, finishedAt, finalPatchPath, infraError,
  });
}

async function executeAll(plan, opts) {
  const runsDir = path.join(opts.outDir, 'runs');
  fs.mkdirSync(runsDir, { recursive: true });
  const executable = plan.rows.filter((r) => r.available);
  const skipped = plan.rows.filter((r) => !r.available);
  const taskById = new Map(opts.tasks.map((t) => [t.id, t]));
  const modelById = new Map(opts.models.map((m) => [m.id, m]));
  const queue = executable.slice();
  const results = [];
  // Resume index: completed attempts from a previous invocation are loaded and
  // skipped, so the progressive ladder (32 -> 128 -> ... -> 1024) re-invokes
  // with a bigger --limit into the same --out without redoing finished pairs.
  const done = new Map();
  if (fs.existsSync(runsDir)) {
    for (const f of fs.readdirSync(runsDir)) {
      if (!f.endsWith('.json')) continue;
      try {
        const rec = JSON.parse(fs.readFileSync(path.join(runsDir, f), 'utf8'));
        if (!rec || !rec.taskId || !rec.arm || !rec.metrics) continue;
        const k = `${rec.taskId}|${rec.arm}|${rec.model}|${rec.framework}`;
        const prev = done.get(k);
        if (!prev || (Number(rec.attempt) || 0) >= (Number(prev.attempt) || 0)) done.set(k, rec);
      } catch {}
    }
  }
  // Pair-completion tracking for independent judging: a cell is judged once
  // BOTH its raw and slimout attempts exist (keyed by taskId|model|framework).
  const finished = new Map();
  const judgesDir = path.join(opts.outDir, 'judges');
  const verdictExists = (taskId, model, framework) =>
    fs.existsSync(path.join(judgesDir, `${sanitizeName(taskId)}.${sanitizeName(model)}.${sanitizeName(framework)}.json`));
  async function maybeJudge(key, { alreadyJudged = false } = {}) {
    const ctx = opts.judgeCtx;
    if (!ctx || !ctx.enabled) return;
    const entry = finished.get(key);
    if (!entry || !entry.raw || !entry.slimout || entry.judged) return;
    const [taskId, modelId, framework] = JSON.parse(key);
    if (alreadyJudged || verdictExists(taskId, modelId, framework)) { entry.judged = true; return; }
    entry.judged = true;
    try {
      const bundle = await pipeline.judgeOnePair(
        { raw: entry.raw, slimout: entry.slimout, taskId, model: modelId, framework, task: taskById.get(taskId) },
        { judge: ctx.setup.judge, callModel: ctx.setup.callModel },
      );
      bundle.verdictFile = pipeline.writeVerdictFile(path.join(opts.outDir, 'judges'), bundle);
      ctx.bundles.push(bundle);
    } catch (e) {
      ctx.bundles.push({
        taskId, model: modelId, framework,
        judgedAt: new Date().toISOString(), judge: ctx.setup.judge.model,
        error: String((e && e.message) || e), verdicts: {}, records: {},
      });
    }
  }
  async function worker() {
    while (queue.length) {
      const row = queue.shift();
      const dkey = `${row.taskId}|${row.arm}|${row.model}|${row.framework}`;
      const prior = done.get(dkey);
      if (prior) {
        results.push(prior);
        console.log(`[slimout external-eval] resume-skip ${row.taskId} ${row.arm}/${row.model}/${row.framework} (attempt ${prior.attempt ?? '?'})`);
        const key0 = JSON.stringify([row.taskId, row.model, row.framework]);
        if (!finished.has(key0)) finished.set(key0, {});
        finished.get(key0)[row.arm] = prior;
        await maybeJudge(key0);
        continue;
      }
      const attempt = nextAttemptNumber(runsDir, row.taskId, row.arm, row.model, row.framework);
      const record = await runOneAttempt({
        task: taskById.get(row.taskId), arm: row.arm, model: modelById.get(row.model),
        framework: row.framework, outDir: opts.outDir, seed: opts.seed,
        customTemplate: opts.frameworkCmd, timeoutMs: opts.timeoutMs,
        manifestPin: opts.manifestPin,
      });
      record.attempt = attempt;
      const file = path.join(runsDir, `${sanitizeName(row.taskId)}.${row.arm}.${sanitizeName(row.model)}.${sanitizeName(row.framework)}.${attempt}.json`);
      fs.writeFileSync(file, JSON.stringify(record, null, 2));
      if (opts.blindJudge && record.transcriptPath && fs.existsSync(record.transcriptPath)) {
        const judgeDir = path.join(opts.outDir, 'judge');
        fs.mkdirSync(judgeDir, { recursive: true });
        const scrubbed = lib.scrubForBlindJudging(fs.readFileSync(record.transcriptPath, 'utf8'), { arm: row.arm, model: row.model, framework: row.framework });
        fs.writeFileSync(path.join(judgeDir, path.basename(file).replace('.json', '.scrubbed.txt')), scrubbed);
      }
      results.push(record);
      console.log(`[slimout external-eval] ran ${row.taskId} ${row.arm}/${row.model}/${row.framework} -> ${path.basename(file)} (success=${record.metrics.success})`);
      const key = JSON.stringify([row.taskId, row.model, row.framework]);
      if (!finished.has(key)) finished.set(key, {});
      finished.get(key)[row.arm] = record;
      await maybeJudge(key);
    }
  }
  const workers = Array.from({ length: Math.max(1, opts.concurrency || 1) }, () => worker());
  await Promise.all(workers);
  return { results, skippedCount: skipped.length };
}

// ---------------------------------------------------------------------------
// Infrastructure & non-product failures — counted separately, always visible
// ---------------------------------------------------------------------------

/**
 * Aggregates infra-level problems across run records and judge bundles.
 * Product failures (no-fix / wrong-fix / ...) are NOT counted here: an
 * infrastructure outage must never inflate (or deflate) the product story,
 * and a product failure must never hide behind an infra label. Kinds:
 * external-eval-lib.INFRA_FAILURE_KINDS.
 */
function summarizeInfraFailures(results, judgeBundles = []) {
  const byKind = Object.fromEntries(lib.INFRA_FAILURE_KINDS.map((k) => [k, 0]));
  const samples = {};
  for (const r of results || []) {
    if (!r) continue;
    const kind = r.infraError && r.infraError.occurred !== false ? r.infraError.kind : null;
    if (kind && byKind[kind] !== undefined) {
      byKind[kind] += 1;
      if (!samples[kind]) samples[kind] = [];
      if (samples[kind].length < 5) samples[kind].push(r.taskId);
    }
  }
  for (const b of judgeBundles || []) {
    if (b && b.error) byKind.judge_failure += 1;
  }
  return {
    kinds: lib.INFRA_FAILURE_KINDS,
    counts: byKind,
    total: Object.values(byKind).reduce((s, n) => s + n, 0),
    sampleTaskIds: samples,
    note: 'Infrastructure/non-product failures are reported separately from product failures and are never silently dropped.',
  };
}

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------

/** Independence across BOTH task schemas: legacy string source and {source:{kind}}. */
function isIndependentAny(task) {
  if (lib.isIndependentTask(task)) return true;
  return !!task && typeof task.source === 'object' && task.source !== null && task.source.kind === 'independent';
}

function honestyBanner(tasks) {
  const independent = tasks.filter(isIndependentAny);
  const internal = tasks.length - independent.length;
  if (independent.length === 0) {
    return [
      '> ## HONESTY BANNER',
      `> **NOT external evidence.** Tasks by source: ${internal} internal/synthetic, ${independent.length} independent.`,
      '> The word "external" is refused for this run: no task has source \'independent\'.',
      '> Synthetic/internal samples prove plumbing, never external validity.',
    ].join('\n');
  }
  return [
    '> ## HONESTY BANNER',
    `> Task sources: ${independent.length} independent, ${internal} internal/synthetic.`,
    `> Only the ${independent.length} independent task(s) support external claims; internal rows are shown for plumbing diagnostics only.`,
  ].join('\n');
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

const HELP = `
slimout external-benchmark harness — raw vs SLIMOUT on independently-sourced agent tasks

Usage:
  node benchmark/external-eval.js --tasks <file.jsonl|json> [options]
  node benchmark/external-eval.js --manifest <bundle.json> --arm both --tier medium --plan
  node benchmark/external-eval.js --gen-manifest <n> [--seed S] [--freeze-out <path>]
  node benchmark/external-eval.js --import-swebench <swe.jsonl> --origin <url> [--out draft.json]
  node benchmark/external-eval.js --import-generic <tasks.jsonl> [--out draft.json]

Tasks:
  --tasks <file>          legacy task manifest (.jsonl or .json)
  --manifest <bundle>     frozen manifest bundle: schema-validated and hash-verified against its
                          recorded bundleHash; drift exits 1 listing the drifted task ids. Pins
                          {manifestId, bundleHash} into every run record and the summary.
  --gen-sample            write ~12 synthetic placeholder tasks to benchmark/tasks.sample.jsonl
  --out-tasks <file>      override sample destination
  --gen-manifest <n>      generate n deterministic internal-sample tasks and freeze them into a
                          verifiable bundle (offline harness exercise, never external evidence)
  --freeze-out <path>     destination for --gen-manifest (default benchmark/sample-manifest.frozen.json)
  --import-swebench <f>   SWE-bench-style JSONL -> validated frozen draft manifest
  --import-generic <f>    generic JSONL -> validated frozen draft manifest
  --origin <url>          registry provenance for imports (required for --import-swebench); it NEVER
                          upgrades a task to source 'independent'
  (in import modes --out is the draft FILE path)

Arms / models / frameworks:
  --framework <name>      claude-code|codex|opencode|deepseek-harness|generic (repeatable via comma)
  --framework-cmd '<tpl>' custom command template with {model},{task},{outdir}; overrides built-ins
  --tier <name>           frontier|medium|small — filters MODEL_REGISTRY
  --tier local            out-of-registry local models; requires explicit --model id(s);
                          cost reported with estimated:true, provider 'local'
  --model <id[,id...]>    explicit model ids from MODEL_REGISTRY
  --arm both|raw|slimout      which arms to run (default both)
  --shuffle-seed N        deterministic randomization of arm/task order (--seed is an alias)
  --concurrency N         parallel attempts (default 1)
  --timeout-ms N          per-attempt timeout (default 15000)

Judging / human review:
  --judge-model <id>      independent LLM judge; startup aborts if it matches a candidate model.
                          Transcripts are identity-scrubbed BEFORE judging; verdicts land in
                          out/judges/*.json; unconfigured judge providers are marked 'unavailable'
                          in the summary instead of failing the run.
  --spot-check <0..1>     write out/human-review/{queue.jsonl,README.txt}; stratified sampling so
                          failures are included alongside wins
  --merge-reviews <file>  merge decisions JSONL ({reviewId, verdict, notes}) against
                          out/human-review/queue.jsonl; prints human agreement + Wilson CI
  --blind-judge           write identity-scrubbed transcripts for manual blind judging

Statistics:
  --margin-delta <d>      one-sided non-inferiority of SLIMOUT vs raw for success rate AND test-pass
                          rate at margin d; summary.md shows PASS/FAIL vs the predefined margin
  --preregister <path>    register-or-validate analysis snapshot (bundleHash, arms, tiers,
                          frameworks, delta, alpha); mismatches print loud PRE-REGISTRATION
                          MISMATCH warnings and mark conclusions exploratory

Output:
  --out <dir>             output directory (default benchmark/external-eval-out)
  --dry-run|--plan        print the planned matrix with availability; execute nothing
  --help                  this help
`.trim();

function parseArgs(argv) {
  const flags = { frameworks: [], concurrency: 1, arm: 'both', seed: 0, out: path.join(__dirname, 'external-eval-out'), tier: null, model: null };
  const num = (name, raw, { min = -Infinity, max = Infinity, integer = false } = {}) => {
    const v = Number(raw);
    if (!Number.isFinite(v) || v < min || v > max || (integer && !Number.isInteger(v))) {
      throw new Error(`${name} must be a number in [${min}, ${max}]${integer ? ' (integer)' : ''}`);
    }
    return v;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const val = () => { i += 1; if (i >= argv.length) throw new Error(`missing value for ${a}`); return argv[i]; };
    // --- tasks -------------------------------------------------------------
    if (a === '--tasks') flags.tasks = val();
    else if (a === '--limit') flags.limit = parseInt(val(), 10);
    else if (a === '--only') flags.only = val();
    else if (a === '--manifest') flags.manifest = val();
    else if (a === '--exclude-tasks') flags.excludeTasks = val();
    else if (a === '--gen-sample') flags.genSample = true;
    else if (a === '--out-tasks') flags.outTasks = val();
    else if (a === '--gen-manifest') flags.genManifest = num('--gen-manifest', val(), { min: 1, integer: true });
    else if (a === '--freeze-out') flags.freezeOut = val();
    else if (a === '--import-swebench') flags.importSwebench = val();
    else if (a === '--import-generic') flags.importGeneric = val();
    else if (a === '--origin') flags.origin = val();
    // --- arms/models/frameworks ----------------------------------------------
    else if (a === '--framework') flags.frameworks.push(...val().split(',').map((s) => s.trim()).filter(Boolean));
    else if (a === '--framework-cmd') flags.frameworkCmd = val();
    else if (a === '--tier') flags.tier = val();
    else if (a === '--model') flags.model = val();
    else if (a === '--arm') { flags.arm = val(); if (!['both', 'raw', 'slimout'].includes(flags.arm)) throw new Error(`--arm must be both|raw|slimout`); }
    else if (a === '--shuffle-seed' || a === '--seed') { flags.seed = Number(val()); if (!Number.isFinite(flags.seed)) throw new Error('--seed must be a number'); }
    else if (a === '--concurrency') flags.concurrency = num('--concurrency', val(), { min: 1 });
    else if (a === '--timeout-ms') flags.timeoutMs = Number(val());
    // --- judging/review ------------------------------------------------------
    else if (a === '--judge-model') flags.judgeModel = val();
    else if (a === '--spot-check') flags.spotCheck = num('--spot-check', val(), { min: 0, max: 1 });
    else if (a === '--merge-reviews') flags.mergeReviews = val();
    else if (a === '--blind-judge') flags.blindJudge = true;
    // --- statistics ------------------------------------------------------------
    else if (a === '--margin-delta') flags.marginDelta = num('--margin-delta', val(), { min: 0 });
    else if (a === '--preregister') flags.preregister = val();
    // --- output ------------------------------------------------------------------
    else if (a === '--out') { flags.out = val(); flags.outProvided = true; }
    else if (a === '--dry-run' || a === '--plan') flags.plan = true;
    else if (a === '--help') flags.help = true;
    else throw new Error(`unknown flag: ${a}`);
  }
  if (flags.importSwebench && flags.importGeneric) throw new Error('--import-swebench and --import-generic are mutually exclusive');
  return flags;
}

function resolveModels(flags) {
  if (flags.model) {
    const ids = flags.model.split(',').map((s) => s.trim()).filter(Boolean);
    const found = MODEL_REGISTRY.filter((m) => ids.includes(m.id));
    // Local tier: out-of-registry models ONLY via explicit --model; they are
    // honestly priced as estimates (computeCost yields estimated:true).
    if (flags.tier === 'local') {
      const known = new Set(found.map((m) => m.id));
      const synthesized = ids.filter((id) => !known.has(id)).map((id) => ({
        id,
        provider: 'local',
        tier: 'local',
        contextWindow: null,
        costKey: null,
        label: `${id} (local, unpriced estimate)`,
        costEstimated: true,
      }));
      return [...found, ...synthesized];
    }
    return found;
  }
  if (flags.tier === 'local') {
    throw new Error('--tier local runs models outside MODEL_REGISTRY: pass explicit --model <id[,id...]>');
  }
  return flags.tier ? MODEL_REGISTRY.filter((m) => m.tier === flags.tier) : MODEL_REGISTRY.slice(0, 3);
}

/** Rewrites an existing run's summaries with merged human-review agreement. */
function patchSummaryWithReviews(outDir, reviews) {
  const summaryPath = path.join(outDir, 'summary.json');
  let payload;
  try { payload = JSON.parse(fs.readFileSync(summaryPath, 'utf8')); } catch { return false; }
  payload.meta = payload.meta || {};
  payload.meta.reviews = reviews;
  fs.writeFileSync(summaryPath, JSON.stringify(payload, null, 2));
  if (payload.compare) {
    fs.writeFileSync(path.join(outDir, 'summary.md'), pipeline.renderSummaryMd(payload.compare, payload.meta));
  }
  return true;
}

async function main() {
  let flags;
  try { flags = parseArgs(process.argv.slice(2)); } catch (e) { console.error(`[slimout external-eval] ${e.message}\n\n${HELP}`); process.exitCode = 1; return; }
  if (flags.help) { console.log(HELP); return; }

  // --- import modes: third-party JSONL -> validated frozen DRAFT manifest ---
  if (flags.importSwebench || flags.importGeneric) {
    const kind = flags.importSwebench ? 'swebench' : 'generic';
    if (kind === 'swebench' && !flags.origin) {
      console.error('[slimout external-eval] --import-swebench requires --origin <url> (registry provenance)');
      process.exitCode = 1;
      return;
    }
    try {
      const text = fs.readFileSync(flags.importSwebench || flags.importGeneric, 'utf8');
      const { rowErrors, draft, validation } = pipeline.buildDraftManifest({ kind, text, origin: flags.origin });
      const outPath = flags.outProvided ? flags.out : path.join(__dirname, `import-draft-${kind}.json`);
      pipeline.writeFrozenBundle(draft, outPath);
      for (const err of rowErrors) console.error(`[slimout external-eval] ${kind} line ${err.line}: ${err.error}`);
      console.log(`[slimout external-eval] wrote ${outPath}: ${draft.tasks.length} task(s), bundleHash ${draft.bundleHash.slice(0, 12)}…`);
      if (!draft.tasks.length || !validation.ok) {
        console.error(`[slimout external-eval] import produced no schema-valid manifest:\n${validation.errors.map((e) => `  - ${e}`).join('\n')}`);
        process.exitCode = 1;
        return;
      }
    } catch (e) {
      console.error(`[slimout external-eval] ${e.message}`);
      process.exitCode = 1;
      return;
    }
    return;
  }

  // --- frozen internal-sample bundle generation -------------------------------
  if (flags.genManifest) {
    const seed = flags.seed || 42;
    try {
      const outPath = flags.freezeOut || path.join(__dirname, 'sample-manifest.frozen.json');
      const bundle = pipeline.buildSampleManifest(flags.genManifest, seed);
      pipeline.writeFrozenBundle(bundle, outPath);
      const roundtrip = pipeline.loadFrozenBundle(outPath);
      if (!roundtrip.ok) throw new Error(`freshly written bundle failed verification: ${roundtrip.errors.join('; ')}`);
      console.log(`[slimout external-eval] froze ${bundle.tasks.length} synthetic internal-sample task(s) -> ${outPath}`);
      console.log(`[slimout external-eval] manifestId ${bundle.manifestId} | bundleHash ${bundle.bundleHash}`);
      console.log('[slimout external-eval] SYNTHETIC tasks: harness exercise only, never external evidence.');
    } catch (e) {
      console.error(`[slimout external-eval] ${e.message}`);
      process.exitCode = 1;
      return;
    }
    return;
  }

  // --- human review merge: never executes runs ---------------------------------
  if (flags.mergeReviews) {
    const queuePath = path.join(flags.out, 'human-review', 'queue.jsonl');
    try {
      const merged = pipeline.mergeReviewDecisions({ queuePath, decisionsPath: flags.mergeReviews });
      const { agreement } = merged;
      console.log(`[slimout external-eval] merged ${merged.mergedCount} decision(s) from ${flags.mergeReviews}`);
      console.log(`[slimout external-eval] human-vs-judge exact agreement ${(agreement.exactRate * 100).toFixed(0)}% Wilson [${agreement.wilson.lower}, ${agreement.wilson.upper}] over ${agreement.pairs} pair(s)`);
      console.log(`[slimout external-eval] confirmed ${agreement.confusion.confirmed}, upgraded ${agreement.confusion.upgraded}, overturned ${agreement.confusion.overturned}`);
      for (const err of merged.errors) console.error(`[slimout external-eval] decision error: ${err}`);
      patchSummaryWithReviews(flags.out, { mergedCount: merged.mergedCount, errors: merged.errors, agreement, decisionsPath: flags.mergeReviews });
    } catch (e) {
      console.error(`[slimout external-eval] ${e.message}`);
      process.exitCode = 1;
      return;
    }
    return;
  }

  if (flags.genSample) {
    const file = flags.outTasks || path.join(__dirname, 'tasks.sample.jsonl');
    genSample(file);
    console.log(`[slimout external-eval] wrote ${file} — SYNTHETIC placeholders, never external evidence`);
  }

  // --- task source: frozen verified manifest or legacy file ---------------------
  let tasks = null;
  let manifestPin = null;
  if (flags.manifest) {
    const loaded = pipeline.loadFrozenBundle(flags.manifest);
    if (!loaded.ok) {
      console.error('[slimout external-eval] frozen manifest rejected:');
      for (const err of loaded.errors) console.error(`  - ${err}`);
      if (loaded.driftedTaskIds.length) console.error(`  drifted task ids: ${loaded.driftedTaskIds.join(', ')}`);
      process.exitCode = 1;
      return;
    }
    tasks = loaded.tasks;
    manifestPin = loaded.pin;
    console.log(`[slimout external-eval] manifest '${loaded.manifest.manifestId}' verified @ ${String(manifestPin.bundleHash).slice(0, 12)}… (${tasks.length} task(s))`);
  } else if (flags.tasks) {
    try { tasks = loadTasks(flags.tasks); } catch (e) { console.error(`[slimout external-eval] ${e.message}`); process.exitCode = 1; return; }
  } else {
    console.error(`[slimout external-eval] a task source is required: --manifest <bundle> or --tasks <file> (or --gen-sample)\n\n${HELP}`);
    process.exitCode = 1;
    return;
  }
  if (flags.only) {
    const before = tasks.length;
    tasks = tasks.filter((t) => t.id === flags.only);
    if (!tasks.length) { console.error('[slimout external-eval] --only ' + flags.only + ': no such task'); process.exitCode = 1; return; }
    console.log('[slimout external-eval] --only=' + flags.only + ': isolated single task (was ' + before + ').');
  }
  // Deterministic subset for pilots: first N tasks in manifest order.
  if (flags.limit > 0 && flags.limit < tasks.length) {
    tasks = tasks.slice(0, flags.limit);
    console.log(`[slimout external-eval] --limit=${flags.limit}: using first ${tasks.length} task(s).`);
  }
  // Flaky/known-bad exclusions (study reliability stage writes the list).
  if (flags.excludeTasks) {
    let excluded = new Set();
    try {
      excluded = new Set(fs.readFileSync(flags.excludeTasks, 'utf8').split(/\r?\n/).map((s) => s.trim()).filter(Boolean));
    } catch (e) {
      console.error(`[slimout external-eval] cannot read --exclude-tasks file: ${e.message}`);
      process.exitCode = 1;
      return;
    }
    const before = tasks.length;
    tasks = tasks.filter((t) => !excluded.has(t.id));
    console.log(`[slimout external-eval] --exclude-tasks: removed ${before - tasks.length} of ${before} task(s) via ${flags.excludeTasks}`);
  }

  let models;
  try { models = resolveModels(flags); } catch (e) { console.error(`[slimout external-eval] ${e.message}`); process.exitCode = 1; return; }
  if (!models.length) { console.error('[slimout external-eval] no models match --tier/--model'); process.exitCode = 1; return; }

  // Independent judge: any overlap with candidate models aborts startup.
  let judgeSetup = null;
  if (flags.judgeModel) {
    try {
      judgeSetup = pipeline.setupJudge({ judgeModel: flags.judgeModel, models });
    } catch (e) {
      console.error(`[slimout external-eval] ${e.message}`);
      process.exitCode = 1;
      return;
    }
    if (!judgeSetup.available) {
      console.warn(`[slimout external-eval] judge '${flags.judgeModel}' unavailable (${judgeSetup.reason}) — recorded as unavailable; verdicts are not collected.`);
    }
  }

  let frameworks = flags.frameworks;
  if (!frameworks.length && flags.frameworkCmd) frameworks = ['generic'];
  if (!frameworks.length) frameworks = ['claude-code', 'codex', 'opencode'];

  const arms = flags.arm === 'both' ? lib.ARMS : [flags.arm];
  const orderedTasks = lib.shuffleWithSeed(tasks, flags.seed).order;

  const availability = {};
  for (const fw of frameworks) availability[fw] = flags.frameworkCmd ? true : probeAvailability(fw).available;
  const plan = buildPlan({ tasks: orderedTasks, arms, models, frameworks, availability });

  if (flags.plan) {
    console.log(renderPlan(plan));
    return;
  }

  const judgeCtx = judgeSetup ? { enabled: judgeSetup.available, setup: judgeSetup, bundles: [] } : null;
  // Resume: verdicts written by earlier invocations must appear in this run's
  // summary, otherwise a resumed ladder would under-report judged pairs.
  if (judgeCtx && judgeCtx.enabled) {
    const priorJudges = path.join(flags.out, 'judges');
    if (fs.existsSync(priorJudges)) {
      for (const f of fs.readdirSync(priorJudges)) {
        if (!f.endsWith('.json')) continue;
        try { judgeCtx.bundles.push(JSON.parse(fs.readFileSync(path.join(priorJudges, f), 'utf8'))); } catch {}
      }
      if (judgeCtx.bundles.length) console.log(`[slimout external-eval] resume: ${judgeCtx.bundles.length} existing verdict(s) loaded`);
    }
  }

  console.log(`[slimout external-eval] executing ${plan.rows.filter((r) => r.available).length}/${plan.counts.total} planned runs (${plan.rows.length - plan.rows.filter((r) => r.available).length} unavailable skipped)`);
  const { results } = await executeAll(plan, {
    ...flags,
    outDir: flags.out,
    tasks: orderedTasks,
    models,
    seed: flags.seed,
    manifestPin,
    judgeCtx,
  });

  const rawRuns = results.filter((r) => r.arm === 'raw');
  const slimoutRuns = results.filter((r) => r.arm === 'slimout');
  const compare = lib.compareArms(rawRuns, slimoutRuns);
  const meta = {
    generatedAt: new Date().toISOString(),
    seed: flags.seed,
    frameworks,
    models: models.map((m) => m.id),
    banner: honestyBanner(orderedTasks),
    hostOS: lib.hostOsEnum() || process.platform,
    manifestPin: manifestPin || null,
  };

  // Failures published beside wins: sanitized corpus entries + summary section.
  // Discordant pairs get a deterministic failure-taxonomy classification
  // (judge verdicts included when judging ran) — see benchmark/failure-taxonomy.js.
  const corpusPath = path.join(flags.out, 'failures', 'corpus.jsonl');
  const judgeBundles = judgeCtx ? judgeCtx.bundles : [];
  const taskById = new Map(orderedTasks.map((t) => [t.id, t]));
  const { entries, leaked } = pipeline.buildFailureEntries(results, {
    readFileSync: fs.readFileSync,
    taskById,
    judgeBundles,
  });
  const corpusWritten = pipeline.appendFailureCorpus(entries, corpusPath);
  if (corpusWritten || leaked.length) {
    console.log(`[slimout external-eval] failure corpus: appended ${corpusWritten} discordant entr(y/ies) -> ${corpusPath}${leaked.length ? `; REFUSED ${leaked.length} leak-suspect entr(y/ies)` : ''}`);
  }
  meta.failures = pipeline.summarizeFailures(compare, entries);

  // Infrastructure & non-product failures are counted SEPARATELY from product
  // failures and always visible — never silently dropped from the summary.
  meta.infraFailures = summarizeInfraFailures(results, judgeBundles);

  // Independent-judge section whenever --judge-model was requested.
  if (judgeSetup) meta.judge = pipeline.buildJudgeSection(judgeSetup, judgeCtx ? judgeCtx.bundles : []);

  // Predefined-margin non-inferiority on success rate + test-pass rate.
  if (flags.marginDelta !== undefined) {
    try {
      meta.nonInferiority = pipeline.nonInferioritySection(compare, flags.marginDelta);
    } catch (e) {
      console.error(`[slimout external-eval] ${e.message}`);
      process.exitCode = 1;
      return;
    }
  }

  // Preregistration: register-or-validate the analysis promise pre-data.
  if (flags.preregister) {
    const preregistration = pipeline.handlePreregistration(
      flags.preregister,
      pipeline.buildPreregistrationConfig({ pin: manifestPin, arms, tiers: models.map((m) => m.tier), frameworks, delta: flags.marginDelta }),
    );
    meta.preregistration = preregistration;
    if (preregistration.mode === 'error') {
      console.error(`[slimout external-eval] *** PRE-REGISTRATION MISMATCH *** ${preregistration.error}`);
    } else if (preregistration.mode === 'validated' && !preregistration.ok) {
      console.error('[slimout external-eval] *** PRE-REGISTRATION MISMATCH ***');
      for (const m of preregistration.mismatches) {
        console.error(`[slimout external-eval]   field '${m.field}': promised ${JSON.stringify(m.promised)} but ran ${JSON.stringify(m.actual)}`);
      }
      console.error('[slimout external-eval] conclusions below are EXPLORATORY, not confirmatory.');
    } else if (preregistration.mode === 'registered') {
      console.log(`[slimout external-eval] preregistration snapshot registered -> ${preregistration.path}`);
    }
  }

  // Human spot checks: stratified queue that includes failing cells.
  if (flags.spotCheck !== undefined) {
    const judgeRows = judgeCtx && judgeCtx.bundles.length ? pipeline.flattenVerdictRows(judgeCtx.bundles) : [];
    const reviewRows = judgeRows.length ? judgeRows : results.map((r) => ({
      taskId: r.taskId,
      arm: r.arm,
      model: r.model,
      verdict: r.metrics && r.metrics.success ? 'correct' : 'incorrect',
      success: !!(r.metrics && r.metrics.success),
    }));
    const artifacts = pipeline.writeSpotCheckArtifacts({ records: reviewRows, rate: flags.spotCheck, seed: flags.seed, outDir: flags.out });
    meta.spotChecks = { queue: artifacts.queuePath, readme: artifacts.readmePath, sampled: artifacts.picked.length };
    console.log(`[slimout external-eval] spot-check queue: ${artifacts.picked.length} item(s) -> ${artifacts.queuePath}`);
  }

  // Merge human decisions against THIS run's queue when asked together.
  if (flags.mergeReviews) {
    try {
      const merged = pipeline.mergeReviewDecisions({
        queuePath: path.join(flags.out, 'human-review', 'queue.jsonl'),
        decisionsPath: flags.mergeReviews,
      });
      meta.reviews = { mergedCount: merged.mergedCount, errors: merged.errors, agreement: merged.agreement, decisionsPath: flags.mergeReviews };
      console.log(`[slimout external-eval] human-vs-judge exact agreement ${(merged.agreement.exactRate * 100).toFixed(0)}% Wilson [${merged.agreement.wilson.lower}, ${merged.agreement.wilson.upper}]`);
    } catch (e) {
      console.error(`[slimout external-eval] review merge failed: ${e.message}`);
    }
  }

  // Host-OS coverage matrix + recorded skips.
  meta.coverage = tasksLib.coverageMatrix(orderedTasks);
  const seenSkips = new Set();
  meta.skips = [];
  for (const row of plan.rows) {
    if (!row.skipReason || seenSkips.has(row.taskId)) continue;
    seenSkips.add(row.taskId);
    meta.skips.push({ taskId: row.taskId, reason: row.skipReason });
  }

  fs.mkdirSync(flags.out, { recursive: true });
  const __agentTokens = agentTokenReport(results);

  // ── PRIMARY ENDPOINT: paired task success ────────────────────────────────
  // Unit of analysis is the PAIR (same task, both arms). Discordant pairs
  // drive exact McNemar; compression % is secondary telemetry.
  const __pairsByKey = new Map();
  for (const r of results) {
    if (!r || !r.taskId || (r.arm !== 'raw' && r.arm !== 'rtk')) continue;
    const k = `${r.taskId}|${r.model}|${r.framework}`;
    if (!__pairsByKey.has(k)) __pairsByKey.set(k, {});
    __pairsByKey.get(k)[r.arm] = r;
  }
  const __paired = [...__pairsByKey.values()].filter((p) => p.raw && p.rtk);
  const __outcome = outcomeTable(__paired.map((p) => ({
    rawSuccess: p.raw.metrics?.success === true,
    slimoutSuccess: p.rtk.metrics?.success === true,
  })));
  const __mcnemar = mcnemarExact(__outcome.rawOnly, __outcome.slimoutOnly);
  const __rawPass = __paired.filter((p) => p.raw.metrics?.success === true).length;
  const __slimPass = __paired.filter((p) => p.rtk.metrics?.success === true).length;
  const __ni = pairedNonInferiority([__rawPass, __paired.length], [__slimPass, __paired.length],
    Number(process.env.SLIMOUT_NI_MARGIN) || 0.05);
  const primaryEndpoint = {
    endpoint: 'paired task success (primary)',
    nPairs: __paired.length,
    outcomes: __outcome,
    discordant: { rawOnly: __outcome.rawOnly, slimoutOnly: __outcome.slimoutOnly },
    mcnemarExact: __mcnemar,
    nonInferiority: __ni.applicable ? __ni : { applicable: false, note: 'margin not configured (set SLIMOUT_NI_MARGIN)' },
    honestyNote: "not statistically significant != equivalent; discordant pairs are the evidence, see failure taxonomy",
  };

  fs.writeFileSync(path.join(flags.out, 'summary.json'), JSON.stringify({
    meta,
    compare,
    primaryEndpoint,
    agentTokens: __agentTokens,
    ...(meta.nonInferiority ? { nonInferiority: meta.nonInferiority } : {}),
    ...(meta.preregistration ? { preregistration: meta.preregistration } : {}),
    ...(meta.spotChecks ? { spotChecks: meta.spotChecks } : {}),
  }, null, 2));
  fs.writeFileSync(path.join(flags.out, 'summary.md'), renderPrimaryEndpointMd(primaryEndpoint)
    + '\n\n' + pipeline.renderSummaryMd(compare, meta)
    + '\n\n' + renderAgentTokensMd(__agentTokens));
  console.log(`[slimout external-eval] wrote ${path.join(flags.out, 'summary.json')} and summary.md — verdict: ${compare.verdict}`);
  console.log(meta.banner.split('\n')[1]);
}

if (require.main === module) main();

module.exports = { parseArgs, loadTasks, genSample, buildPlan, renderPlan, buildRunRecord, probeAvailability, honestyBanner, makeFrozenVersions, sampleTask, resolveModels, sanitizeName, renderSummaryMd: pipeline.renderSummaryMd, modelConfigOf, studyMetaFromEnv, summarizeInfraFailures };
