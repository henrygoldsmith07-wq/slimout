'use strict';

/**
 * Resumable LOCKED confirmatory runner over the frozen task ordering.
 *
 *   node benchmark/locked-runner.cjs --n 2 --minutes 30 \
 *     --freeze benchmark/study-freeze-v1.json --out out/study-locked-v1
 *
 * Governance enforced here:
 *   - walks ONLY benchmark/study-freeze-v1.json taskOrderingLocked, in order;
 *   - never reruns an attempted task (cursor records every attempt's state);
 *   - one external-eval invocation per pair on a single-task JSONL so runs are
 *     isolated and the frozen bundle integrity gate still applies;
 *   - refreshes artifacts-manifest.json after every pair;
 *   - writes checkpoint-report.md/json (paired endpoint + denominators).
 */

const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');
const { STATE } = require('./outcome-states');

const ROOT = path.join(__dirname, '..');
const arg = (k, d = null) => { const i = process.argv.indexOf('--' + k); return i >= 0 ? (process.argv[i + 1] ?? true) : d; };

const FREEZE_PATH = path.resolve(arg('freeze', 'benchmark/study-freeze-v1.json'));
const OUT_DIR = path.resolve(arg('out', 'out/study-locked-v1'));
const N = parseInt(arg('n', '2'), 10);
const BUDGET_MIN = parseFloat(arg('minutes', '30'));
const MODEL_ID = arg('model', null);
const JUDGE_ID = arg('judge', null);

function loadJson(p) { return JSON.parse(fs.readFileSync(p, 'utf8')); }

const freeze = loadJson(FREEZE_PATH);
const bundlePath = path.join(ROOT, freeze.manifest.path);
const bundle = loadJson(bundlePath);
const taskById = new Map(bundle.tasks.map((t) => [t.id, t]));

const CURSOR = path.join(OUT_DIR, 'cursor.json');
fs.mkdirSync(path.join(OUT_DIR, 'runs'), { recursive: true });
const cursor = fs.existsSync(CURSOR) ? loadJson(CURSOR) : { attempted: {}, order: freeze.taskOrderingLocked };
if (!Array.isArray(cursor.order)) cursor.order = freeze.taskOrderingLocked;

// Integrity gate mirrors study.cjs: refuse drift before anything runs.
const pipeline = require('./eval-pipeline-lib');
const loaded = pipeline.loadFrozenBundle(bundlePath);
if (!loaded.ok) {
  console.error('[locked] FROZEN MANIFEST REJECTED:', loaded.errors);
  if (loaded.driftedTaskIds.length) console.error('  drifted:', loaded.driftedTaskIds.join(','));
  process.exit(1);
}
console.log(`[locked] integrity gate ok: ${loaded.manifest.manifestId} @ ${loaded.pin.bundleHash.slice(0, 12)}…`);

const started = Date.now();
const REPORT_ONLY = process.argv.includes('--report-only');
let donePairs = Object.values(cursor.attempted).filter((s) => s.pairComplete || [STATE.PASS, STATE.FAIL, STATE.RAW_ONLY_PASS, STATE.SLIMOUT_ONLY_PASS].includes(s.state)).length;

if (REPORT_ONLY) {
  console.log('[locked] report-only: skipping execution loop.');
} else for (let idx = 0; idx < cursor.order.length; idx++) {
  const taskId = cursor.order[idx];
  if (cursor.attempted[taskId]) continue; // never rerun
  if (donePairs >= N) { console.log(`[locked] reached --n=${N} complete pairs.`); break; }
  if ((Date.now() - started) / 60000 >= BUDGET_MIN) { console.log('[locked] wall-clock budget exhausted.'); break; }

  const task = taskById.get(taskId);
  if (!task) { cursor.attempted[taskId] = { state: 'PARTIAL_PAIR', note: 'not in bundle' }; continue; }

  const tmpTasks = path.join(OUT_DIR, `.task-${taskId}.jsonl`);
  fs.writeFileSync(tmpTasks, JSON.stringify(task) + '\n');

  const cmdArgs = [
    path.join('benchmark', 'external-eval.js'),
    '--manifest', bundlePath,
    '--only', taskId,
    '--arm', 'both',
    '--tier', freeze.model.tier,
    '--model', MODEL_ID || freeze.model.modelId,
    '--framework', 'slimout-mini',
    ...(JUDGE_ID ? ['--judge-model', JUDGE_ID] : []),
    '--margin-delta', String(freeze.judgePolicy?.margin ?? 0.05),
    '--preregister', path.join(OUT_DIR, `prereg-${taskId}.json`),
    '--out', OUT_DIR,
  ];
  console.log(`\n[locked] (${idx + 1}/${cursor.order.length}) running ${taskId} …`);
  // Record the attempt BEFORE spawning: a session kill must never cause a
  // rerun (preregistered retry policy = none). Overwritten after completion.
  cursor.attempted[taskId] = { state: 'PARTIAL_PAIR', note: 'in-flight', startedAt: new Date().toISOString() };
  fs.writeFileSync(CURSOR, JSON.stringify(cursor, null, 2));
  const t0 = Date.now();
  let res;
  try {
    res = require('child_process').spawnSync(process.execPath, cmdArgs, {
      cwd: ROOT, encoding: 'utf8', timeout: 30 * 60 * 1000, windowsHide: true,
      env: { ...process.env, SLIMOUT_STUDY_META: JSON.stringify({ datasetHash: loaded.pin.bundleHash }) },
    });
    console.log((res.stdout || '').split('\n').filter((l) => l.includes('[slimout external-eval] ran') || l.includes('wrote')).join('\n'));
    if (res.status !== 0 && (res.stderr || '').trim()) console.error(res.stderr.trim().split('\n')[0]);
  } catch (e) {
    console.error(`[locked] spawn failed: ${e.message}`);
  }
  void t0;

  // Classify this pair from whatever records materialized.
  const { classifyPair } = require('./outcome-states');
  const rawF = path.join(OUT_DIR, 'runs', `${sanitize(taskId)}.raw.${sanitize(MODEL_ID || 'model')}.slimout-mini.1.json`);
  const slimF = path.join(OUT_DIR, 'runs', `${sanitize(taskId)}.slimout.${sanitize(MODEL_ID || 'model')}.slimout-mini.1.json`);
  const rawRun = fs.existsSync(rawF) ? loadJson(rawF) : null;
  const slimRun = fs.existsSync(slimF) ? loadJson(slimF) : null;
  // Attach the independent judge verdicts — deterministic testPass is absent
  // for SWE tasks, so the judge is the success signal (frozen judge policy).
  const jf = path.join(OUT_DIR, 'judges', `${sanitize(taskId)}.${sanitize(MODEL_ID || 'model')}.slimout-mini.json`);
  if (fs.existsSync(jf)) {
    try {
      const v = loadJson(jf).verdicts || {};
      if (rawRun && v.raw?.verdict) rawRun.metrics.judgeVerdict = v.raw.verdict;
      if (slimRun && v.slimout?.verdict) slimRun.metrics.judgeVerdict = v.slimout.verdict;
    } catch {}
  }
  const cls = classifyPair({ rawRun, slimRun });
  cursor.attempted[taskId] = {
    state: cls.state,
    successRaw: cls.successRaw,
    successSlimout: cls.successSlimout,
    attemptedAt: new Date().toISOString(),
    seconds: Math.round((Date.now() - t0) / 1000),
  };
  if (cls.state !== 'PARTIAL_PAIR') donePairs++;
  fs.writeFileSync(CURSOR, JSON.stringify(cursor, null, 2));

  // Preserve immutable snapshot of this pair's raw artifacts.
  try {
    const freezeMod = require('./freeze-study');
    freezeMod.writeArtifactsManifest(OUT_DIR);
  } catch {}
}

// ── Checkpoint report over everything attempted ──────────────────────────────
const { outcomeTable, mcnemarExact, pairedNonInferiority } = require('./paired-stats');
const states = { PASS: 0, FAIL: 0, RAW_ONLY_PASS: 0, SLIMOUT_ONLY_PASS: 0, UNEVALUABLE_INFRA: 0, UNEVALUABLE_JUDGE: 0, PARTIAL_PAIR: 0 };
const evaluable = [];
for (const [id, rec] of Object.entries(cursor.attempted)) {
  states[rec.state] = (states[rec.state] || 0) + 1;
  if ([STATE.PASS, STATE.FAIL, STATE.RAW_ONLY_PASS, STATE.SLIMOUT_ONLY_PASS].includes(rec.state)) {
    evaluable.push({
      taskId: id,
      rawSuccess: rec.successRaw,
      slimoutSuccess: rec.successSlimout,
      raw: { totalTokens: rec.tokensRaw ?? null },
      slimout: { totalTokens: rec.tokensSlimout ?? null },
    });
  }
}
const table = outcomeTable(evaluable.map((e) => ({ rawSuccess: e.rawSuccess, slimoutSuccess: e.slimoutSuccess })));
const mac = mcnemarExact(table.rawOnly, table.slimoutOnly);
const rp = table.bothPass + table.rawOnly;
const sp = table.bothPass + table.slimoutOnly;
const ni = pairedNonInferiority([rp, evaluable.length], [sp, evaluable.length], 0.05);

const report = {
  studyVersionHint: freeze.studyVersionHint,
  frozenAt: freeze.frozenAt,
  attempted: Object.keys(cursor.attempted).length,
  evaluable: evaluable.length,
  states,
  outcomes: table,
  mcnemarExact: mac,
  nonInferiority: ni,
  decisionRule: evaluable.length >= 100
    ? (ni.nonInferior && tokSaving() > 0 ? 'A candidate — verify token reduction' : 'B candidate — success harm')
    : 'C — INSUFFICIENT evidence',
};
function tokSaving() { return -1; } // token totals live in agent-tokens report; conservative here
void tokSaving;

fs.writeFileSync(path.join(OUT_DIR, 'checkpoint-report.json'), JSON.stringify(report, null, 2));
const md = [
  '# Locked checkpoint report',
  '',
  `- attempted: ${report.attempted} · evaluable pairs: ${report.evaluable}`,
  `- outcomes: PASS ${states.PASS} · RAW_ONLY ${states.RAW_ONLY_PASS} · SLIMOUT_ONLY ${states.SLIMOUT_ONLY_PASS} · FAIL ${states.FAIL} · PARTIAL ${states.PARTIAL_PAIR} · UNEVALUABLE_INFRA ${states.UNEVALUABLE_INFRA} · UNEVALUABLE_JUDGE ${states.UNEVALUABLE_JUDGE}`,
  evaluable.length ? `- Exact McNemar p = ${mac.p} (${mac.estimator})` : '- No discordant/evaluable pairs yet',
  evaluable.length ? `- Non-inferiority (5pp): diff ${ni.diff}, CI lower ${ni.ciLower}, nonInferior=${ni.nonInferior}` : '',
  `- DECISION RULE: **${report.decisionRule}**`,
].filter(Boolean).join('\n');
fs.writeFileSync(path.join(OUT_DIR, 'checkpoint-report.md'), md + '\n');
console.log('\n' + md);

function sanitize(s) { return String(s).replace(/[^\w.-]+/g, '_'); }
