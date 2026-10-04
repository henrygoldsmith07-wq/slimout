'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { tempDir: mkTemp } = require('./helpers/tempdir.js');
const cp = require('child_process');
const { wilsonInterval } = require('../src/equivalence');
const lib = require('../benchmark/external-eval-lib');
const runner = require('../benchmark/external-eval');
const tasksLib = require('../benchmark/tasks-lib');
const judgesLib = require('../benchmark/judges-lib');
const reviewsLib = require('../benchmark/reviews-lib');
const pipeline = require('../benchmark/eval-pipeline-lib');

function validTask(overrides = {}) {
  return {
    id: 't1',
    source: 'independent',
    origin: 'https://example.org/bench/t1',
    prompt: 'fix the failing test',
    tests: { pass: 'echo ok', fail: 'echo ko' },
    frozenVersions: { slimout: 'abc123', corpus: 'corpus-1-x', harness: '0.3.0' },
    notes: 'n',
    ...overrides,
  };
}

// --- Manifest validation ---------------------------------------------------

test('manifest accepts an array of complete tasks', () => {
  const v = lib.validateTasksManifest([validTask(), validTask({ id: 't2' })]);
  assert.equal(v.ok, true);
  assert.equal(v.tasks.length, 2);
});

test('manifest accepts the {tasks: []} wrapper shape', () => {
  const v = lib.validateTasksManifest({ tasks: [validTask()] });
  assert.equal(v.ok, true);
});

test('manifest rejects non-array garbage', () => {
  for (const bad of [null, undefined, {}, { tasks: 'nope' }, 42]) {
    assert.equal(lib.validateTasksManifest(bad).ok, false);
  }
});

test('manifest rejects duplicate ids', () => {
  const v = lib.validateTasksManifest([validTask(), validTask()]);
  assert.equal(v.ok, false);
  assert.match(v.errors.join('\n'), /duplicate id 't1'/);
});

test('manifest rejects missing ids and empty ids', () => {
  const v = lib.validateTasksManifest([{ ...validTask(), id: undefined }, { ...validTask(), id: '   ' }]);
  assert.equal(v.ok, false);
  assert.equal(v.errors.filter((e) => /missing id/.test(e)).length, 2);
});

test('manifest rejects tasks missing frozenVersions pins, tests or provenance', () => {
  const noPin = validTask({ id: 'no-pin', frozenVersions: { slimout: 'a', corpus: 'b' } });
  const noTests = validTask({ id: 'no-tests', tests: {} });
  const noOrigin = validTask({ id: 'no-origin', origin: undefined, url: null });
  const noSource = validTask({ id: 'no-source', source: '' });
  const v = lib.validateTasksManifest([noPin, noTests, noOrigin, noSource]);
  assert.equal(v.ok, false);
  const joined = v.errors.join('\n');
  assert.match(joined, /frozenVersions\.harness pin missing/);
  assert.match(joined, /missing tests pass\/fail commands/);
  assert.match(joined, /missing url or origin/);
  assert.match(joined, /missing source/);
});

test('internal sources are accepted but never counted independent', () => {
  const t = validTask({ source: 'internal-sample' });
  const v = lib.validateTasksManifest([t]);
  assert.equal(v.ok, true);
  assert.equal(lib.isIndependentTask(t), false);
  assert.equal(lib.isIndependentTask(validTask()), true);
});

// --- Deterministic randomization -------------------------------------------

test('same seed yields identical shuffle; different seed differs', () => {
  const arr = Array.from({ length: 24 }, (_, i) => `item-${i}`);
  const a = lib.shuffleWithSeed(arr, 1234);
  const b = lib.shuffleWithSeed(arr, 1234);
  const c = lib.shuffleWithSeed(arr, 5678);
  assert.deepEqual(a.order, b.order);
  assert.notDeepEqual(a.order, c.order);
  assert.deepEqual([...arr], Array.from({ length: 24 }, (_, i) => `item-${i}`));
  assert.deepEqual([...a.order].sort(), [...arr].sort());
  assert.equal(a.seed, 1234);
});

test('assignArmOrder is seed-deterministic and covers both arms', () => {
  const items = Array.from({ length: 40 }, (_, i) => i);
  const first = lib.assignArmOrder(items, 99).map((x) => x.first);
  const again = lib.assignArmOrder(items, 99).map((x) => x.first);
  assert.deepEqual(first, again);
  assert.ok(first.includes('raw') && first.includes('slimout'));
});

test('mulberry32 matches benchmark/paired.js sequence', () => {
  const rand = lib.mulberry32(42);
  const seq = [rand(), rand(), rand()];
  let s = 42;
  const next = () => {
    s += 0x6D2B79F5;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  assert.deepEqual(seq, [next(), next(), next()]);
});

// --- Blind-judging scrubber --------------------------------------------------

test('scrubber removes every identifier class', () => {
  const dirty = [
    '[slimout] compressed 70% of tool tokens',
    'ran under claude-code with model gpt-4o-mini',
    'the RAW arm vs FILTERED arm vs SLIMOUT arm',
    'codex and opencode and deepseek-harness agents',
    'Anthropic Claude 3 Haiku, GPT-3.5-Turbo, Gemini Flash',
    'slimout filtered output retained needles',
  ].join('\n');
  const clean = lib.scrubForBlindJudging(dirty, { arm: 'slimout', model: 'gpt-4o-mini', framework: 'claude-code' });
  for (const tell of ['slimout', 'filtered', 'raw arm', 'claude', 'codex', 'opencode', 'deepseek', 'gpt-4o', 'gpt-3.5', 'haiku', 'gemini', 'anthropic']) {
    assert.ok(!clean.toLowerCase().includes(tell), `scrubbed text still contains '${tell}':\n${clean}`);
  }
});

test('scrubber preserves non-identifying content', () => {
  const out = lib.scrubForBlindJudging('Fixed billing.ts:14 discount math; all 12 tests pass.', {});
  assert.ok(out.includes('billing.ts:14'));
  assert.ok(out.includes('all 12 tests pass'));
});

test('scrubber handles custom identities and repeated placeholders', () => {
  const out = lib.scrubForBlindJudging('custom-model wrote [slimout] [slimout] twice', { model: 'CUSTOM-MODEL' });
  assert.ok(!/custom-model/i.test(out));
  assert.equal((out.match(/\[AGENT\]/gi) || []).length >= 1, true);
  assert.ok(!/\[\s*AGENT\s*\]\s*\[\s*AGENT\s*\]/i.test(out.replace(/\[AGENT\] $/, '')));
});

// --- Metrics aggregation -----------------------------------------------------

function fixtureRun(overrides = {}) {
  return {
    taskId: overrides.taskId || 't1',
    success: overrides.success ?? false,
    metrics: {
      testPass: overrides.testPass ?? false,
      retries: overrides.retries ?? 0,
      toolCalls: overrides.toolCalls ?? 0,
      wallClockMs: overrides.wallClockMs ?? 0,
      inputTokens: overrides.inputTokens ?? 0,
      outputTokens: overrides.outputTokens ?? 0,
      contextTokens: overrides.contextTokens ?? 0,
      costUsd: overrides.costUsd ?? 0,
      failureMode: overrides.failureMode ?? null,
    },
  };
}

test('aggregateMetrics computes exact means, rates and cost total', () => {
  const runs = [
    fixtureRun({ taskId: 'a', success: true, retries: 1, toolCalls: 4, wallClockMs: 1000, inputTokens: 100, outputTokens: 50, costUsd: 0.01 }),
    fixtureRun({ taskId: 'b', success: false, retries: 3, toolCalls: 8, wallClockMs: 3000, inputTokens: 300, outputTokens: 150, costUsd: 0.03, failureMode: 'timeout' }),
  ];
  const agg = lib.aggregateMetrics(runs);
  assert.equal(agg.n, 2);
  assert.equal(agg.successes, 1);
  assert.equal(agg.successRate, 0.5);
  assert.equal(agg.testPassRate, 0);
  assert.equal(agg.meanRetries, 2);
  assert.equal(agg.meanToolCalls, 6);
  assert.equal(agg.meanWallClockMs, 2000);
  assert.equal(agg.meanInputTokens, 200);
  assert.equal(agg.meanOutputTokens, 100);
  assert.equal(agg.totalCostUsd, 0.04);
});

test('compareArms reports net agent savings (primary + four adjustments)', () => {
  const rec = (arm, taskId, success, retries) => ({
    taskId, arm, model: 'm', framework: 'f',
    metrics: {
      success, retries,
      toolCalls: 3, wallClockMs: 5000,
      inputTokens: arm === 'raw' ? 10000 : 4000,
      outputTokens: arm === 'raw' ? 1000 : 1200,
      costUsd: arm === 'raw' ? 0.05 : 0.03,
      failureMode: success ? null : 'no-fix',
    },
  });
  const rawRuns = [rec('raw', 't1', true, 0), rec('raw', 't2', false, 1)];
  const slimRuns = [rec('slimout', 't1', true, 0), rec('slimout', 't2', false, 1)];
  const c = lib.compareArms(rawRuns, slimRuns);

  assert.ok(c.netSavings, 'netSavings block required in every comparison');
  const ns = c.netSavings;
  assert.equal(ns.primary.name, 'Net Agent Token Reduction');
  assert.ok(ns.primary.ratio > 0 && ns.primary.ratio < 1);
  assert.ok(ns.retryAdjusted.available && ns.retryAdjusted.extraRetries === 0);
  assert.ok(ns.costAdjusted.available);
  assert.ok(ns.latencyAdjusted.available);
  // No paired outcomes were passed, so success adjustment reports unavailable
  // rather than inventing a number.
  // compareArms always passes the paired outcomes it can match, so success
  // adjustment is available and counts only pairs BOTH arms solved.
  assert.equal(ns.successAdjusted.available, true);
  assert.equal(ns.successAdjusted.solvedPairs, 1); // t2 failed in both arms
});

test('failure modes enforce the taxonomy enum; unknown maps to other', () => {
  const runs = [
    fixtureRun({ failureMode: 'timeout' }),
    fixtureRun({ failureMode: 'context-overflow' }),
    fixtureRun({ failureMode: 'mystery-mode' }),
    fixtureRun({}),
  ];
  const agg = lib.aggregateMetrics(runs);
  assert.deepEqual(Object.keys(agg.failureModes).sort(), [...lib.FAILURE_TAXONOMY].sort());
  assert.equal(agg.failureModes.timeout, 1);
  assert.equal(agg.failureModes['context-overflow'], 1);
  assert.equal(agg.failureModes.other, 2);
  assert.equal(agg.failureModes.crash, 0);
});

test('empty run set aggregates to zeros without dividing by zero', () => {
  const agg = lib.aggregateMetrics([]);
  assert.equal(agg.n, 0);
  assert.equal(agg.successRate, 0);
  assert.equal(agg.meanWallClockMs, 0);
});

// --- Statistical comparison ----------------------------------------------------

test('wilsonCI delegates to src/equivalence.js', () => {
  assert.deepEqual(lib.wilsonCI(14, 14), wilsonInterval(14, 14));
  const ci = lib.wilsonCI(0, 10);
  assert.equal(ci.lower, 0);
  assert.ok(ci.upper > 0 && ci.upper < 0.35);
});

test('compareArms returns CIs plus TOST/McNemar fields over paired taskIds', () => {
  const rawRuns = [
    fixtureRun({ taskId: 'a', success: true }),
    fixtureRun({ taskId: 'b', success: true }),
    fixtureRun({ taskId: 'c', success: false, failureMode: 'timeout' }),
    fixtureRun({ taskId: 'd', success: false }),
  ];
  const slimoutRuns = [
    fixtureRun({ taskId: 'a', success: true }),
    fixtureRun({ taskId: 'b', success: false, failureMode: 'wrong-fix' }),
    fixtureRun({ taskId: 'c', success: false }),
    fixtureRun({ taskId: 'd', success: false }),
  ];
  const cmp = lib.compareArms(rawRuns, slimoutRuns);
  assert.ok(cmp.raw.wilson.lower <= cmp.raw.wilson.point && cmp.raw.wilson.point <= cmp.raw.wilson.upper);
  assert.ok(cmp.slimout.wilson.lower <= cmp.slimout.wilson.point && cmp.slimout.wilson.point <= cmp.slimout.wilson.upper);
  assert.equal(cmp.pairs.n, 4);
  assert.equal(cmp.pairs.a, 1);
  assert.equal(cmp.pairs.b, 1);
  assert.equal(cmp.pairs.c, 0);
  assert.equal(cmp.pairs.discordant, 1);
  assert.equal(cmp.tost.equivalent, false);
  assert.equal(typeof cmp.tost.margin, 'number');
  assert.equal(typeof cmp.mcnemar.p, 'number');
  assert.ok(['equivalent', 'not-demonstrated', 'no-paired-data'].includes(cmp.verdict));
  assert.ok(Math.abs(cmp.difference.point - (-0.25)) < 1e-9);
});

test('compareArms with disjoint taskIds reports no paired data', () => {
  const cmp = lib.compareArms(
    [fixtureRun({ taskId: 'x', success: true })],
    [fixtureRun({ taskId: 'y', success: true })],
  );
  assert.equal(cmp.verdict, 'no-paired-data');
  assert.equal(cmp.pairs.n, 0);
});

// --- Transcript heuristics -------------------------------------------------------

test('estimateRetries counts repeated identical commands as estimates', () => {
  const lines = [
    '$ npm test',
    'some agent narration',
    '> npm test',
    '$ npm test',
    '$ npm run lint',
    '$ npm test',
  ];
  assert.equal(lib.estimateRetries(lines), 3);
  assert.equal(lib.estimateRetries(['just prose']), 0);
  assert.equal(lib.estimateRetries([]), 0);
});

test('countToolCalls matches marker styles across frameworks', () => {
  const lines = [
    '[tool] read_file(src/index.ts)',
    'plain narration line',
    '⏺ bash -lc "npm test"',
    '{"type":"function_call","name":"edit"}',
    'Tool use: grep',
    'another plain line',
  ];
  assert.equal(lib.countToolCalls(lines), 4);
});

// --- Cost ------------------------------------------------------------------------

test('computeCost prices known models and flags unknown ones', () => {
  const known = lib.computeCost(1_000_000, 500_000, { id: 'gpt-4o', costKey: 'gpt-4o' });
  assert.equal(known.estimated, false);
  assert.ok(Math.abs(known.usd - (2.5 + 5)) < 1e-9);
  const unknown = lib.computeCost(12345, 6789, { id: 'definitely-not-priced', costKey: 'nope' });
  assert.deepEqual(unknown, { usd: 0, estimated: true, priceKey: null });
});

// --- Command resolution -------------------------------------------------------------

test('resolveCommand substitutes placeholders; custom templates win', () => {
  const builtIn = lib.resolveCommand('claude-code', { model: 'm1', task: 'T', outdir: '/o' }, null);
  assert.ok(builtIn.includes('m1') && builtIn.includes('/o'));
  const custom = lib.resolveCommand('generic', { model: 'm1', task: 'T', outdir: '/o' }, 'run.sh {model} {task} {outdir}');
  assert.equal(custom, 'run.sh m1 T /o');
  assert.throws(() => lib.resolveCommand('generic', { model: 'm', task: 't', outdir: 'o' }, null));
});

// --- Plan matrix ----------------------------------------------------------------------

function tinyTasks(n) {
  return Array.from({ length: n }, (_, i) => validTask({ id: `p${i}`, source: 'internal-sample' }));
}

const MEDIUM_MODEL = [{ id: 'gpt-4o-mini', provider: 'openai', tier: 'medium' }];

test('plan matrix is tasks x arms x models x frameworks', () => {
  const plan = runner.buildPlan({
    tasks: tinyTasks(3),
    arms: ['raw', 'slimout'],
    models: MEDIUM_MODEL,
    frameworks: ['claude-code', 'codex'],
    availability: {},
  });
  assert.equal(plan.counts.total, 12);
  assert.equal(plan.rows.length, 12);
  assert.equal(plan.rows.filter((r) => r.available).length, 0);
  const combos = new Set(plan.rows.map((r) => `${r.taskId}|${r.arm}|${r.model}|${r.framework}`));
  assert.equal(combos.size, 12);
});

test('plan matrix marks available rows when probed and mock never available', () => {
  const plan = runner.buildPlan({
    tasks: tinyTasks(1),
    arms: ['raw', 'slimout'],
    models: [{ id: 'mock', provider: 'mock', tier: 'small' }],
    frameworks: ['generic'],
    availability: { generic: true },
  });
  assert.equal(plan.rows.length, 2);
  assert.equal(plan.rows.every((r) => r.available === false), true);
});

test('plan CLI subprocess prints 12-row matrix offline with zero CLIs assumed', () => {
  const dir = mkTemp('ext-eval-test-');
  const tasksFile = path.join(dir, 'tasks.jsonl');
  fs.writeFileSync(tasksFile, tinyTasks(3).map((t) => JSON.stringify(t)).join('\n'));
  const res = cp.spawnSync(process.execPath, [
    path.join(__dirname, '..', 'benchmark', 'external-eval.js'),
    '--tasks', tasksFile,
    '--arm', 'both',
    '--model', 'gpt-4o-mini',
    '--framework', 'claude-code,codex',
    '--framework-cmd', 'noop {model} {task} {outdir}',
    '--plan',
  ], { encoding: 'utf8', timeout: 120000 });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /12 runs \(3 tasks x 2 arms x 1 models x 2 frameworks\)/);
  assert.equal(res.stdout.split('\n').filter((l) => /^p\d\t/.test(l)).length, 12);
  fs.rmSync(dir, { recursive: true, force: true });
});

// --- Sample generation + provenance ------------------------------------------------------

test('--gen-sample writes 12 clearly-marked internal-sample placeholder tasks', () => {
  const dir = mkTemp('ext-eval-gen-');
  const file = path.join(dir, 'sample.jsonl');
  runner.genSample(file);
  const tasks = runner.loadTasks(file);
  assert.equal(tasks.length, 12);
  assert.ok(tasks.every((t) => t.source === 'internal-sample'));
  assert.ok(tasks.every((t) => !lib.isIndependentTask(t)));
  assert.ok(tasks.every((t) => /SYNTHETIC PLACEHOLDER/.test(t.prompt)));
  assert.ok(tasks.every((t) => t.frozenVersions.slimout && t.frozenVersions.corpus && t.frozenVersions.harness));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('run records carry provenance commit/version fields and seed', () => {
  const record = runner.buildRunRecord({
    task: validTask(),
    arm: 'slimout',
    model: { id: 'gpt-4o-mini', tier: 'medium', provider: 'openai', contextWindow: 128000 },
    framework: 'generic',
    attempt: 3,
    metrics: { success: true },
    transcriptPath: '/tmp/x.txt',
    seed: 7,
  });
  assert.equal(record.taskId, 't1');
  assert.equal(record.arm, 'slimout');
  assert.equal(record.attempt, 3);
  assert.equal(record.provenance.seed, 7);
  assert.equal(typeof record.provenance.slimoutCommit, 'string');
  assert.ok(record.provenance.slimoutCommit.length > 0);
  assert.match(record.provenance.corpusVersion, /^corpus-|unknown|empty/);
  assert.match(record.provenance.benchmarkVersion, /^\d+\.\d+\.\d+|unknown/);
  const fv = record.provenance.frozenVersions;
  assert.ok(fv.slimout && fv.corpus && fv.harness);
});

test('honesty banner refuses external wording without independent tasks', () => {
  const internalOnly = runner.honestyBanner(tinyTasks(3));
  assert.match(internalOnly, /NOT external evidence/);
  assert.match(internalOnly, /3 internal\/synthetic, 0 independent/);
  const mixed = runner.honestyBanner([...tinyTasks(2), validTask({ source: 'independent', id: 'ind1' })]);
  assert.match(mixed, /1 independent/);
  assert.match(mixed, /2 internal\/synthetic/);
  assert.doesNotMatch(mixed, /refused/i);
});

test('summary markdown includes CI columns and the banner', () => {
  const cmp = lib.compareArms(
    [fixtureRun({ taskId: 'a', success: true })],
    [fixtureRun({ taskId: 'a', success: true })],
  );
  const md = runner.renderSummaryMd(cmp, {
    generatedAt: '2026-01-01T00:00:00Z', seed: 1, frameworks: ['generic'], models: ['mock'],
    banner: runner.honestyBanner(tinyTasks(1)),
  });
  assert.match(md, /Wilson 95% CI/);
  assert.match(md, /HONESTY BANNER/);
  assert.match(md, /Verdict:/);
});

// ===========================================================================
// Roadmap capabilities — frozen manifests, judging, spot checks, margins,
// regression rates, OS matrix, local tier, failure corpus.
// ===========================================================================

function tmpdir(label) {
  return mkTemp(`ext-eval-${label}-`);
}

function spawnCli(args) {
  return cp.spawnSync(process.execPath, [path.join(__dirname, '..', 'benchmark', 'external-eval.js'), ...args], {
    encoding: 'utf8',
    // Generous bound, deliberately: this spawns REAL runs (4 of them in the
    // end-to-end test) and each pays Node startup + tokenizer load. A tight
    // timeout measured machine load, not correctness — the child used to die
    // mid-run at 60s on a loaded runner and the assertion blamed the code.
    // The timeout stays only as a hang guard, far above any healthy run.
    timeout: 300000,
  });
}

// --- Local tier -------------------------------------------------------------

test('--tier local synthesizes out-of-registry local models from explicit --model', () => {
  const locals = runner.resolveModels({ tier: 'local', model: 'llama-70b, gpt-4o-mini' });
  assert.equal(locals.length, 2);
  const llama = locals.find((m) => m.id === 'llama-70b');
  assert.equal(llama.provider, 'local');
  assert.equal(llama.tier, 'local');
  assert.equal(llama.costEstimated, true);
  assert.ok(locals.some((m) => m.id === 'gpt-4o-mini'));
});

test('--tier local without --model is refused', () => {
  assert.throws(() => runner.resolveModels({ tier: 'local' }), /--model/);
});

// --- Frozen manifests ---------------------------------------------------------

test('gen-manifest roundtrip: frozen bundle verifies and pins {manifestId, bundleHash}', () => {
  const bundle = pipeline.buildSampleManifest(6, 42);
  assert.equal(tasksLib.validateManifest(bundle).ok, true);
  assert.equal(tasksLib.verifyFrozen(bundle, bundle).ok, true);
  const dir = tmpdir('frozen');
  const file = path.join(dir, 'bundle.json');
  pipeline.writeFrozenBundle(bundle, file);
  const loaded = pipeline.loadFrozenBundle(file);
  assert.equal(loaded.ok, true);
  assert.deepEqual(loaded.pin, { manifestId: bundle.manifestId, bundleHash: bundle.bundleHash });
  assert.equal(loaded.tasks.length, 6);
});

test('frozen-bundle drift is rejected with the drifted task ids listed', () => {
  const dir = tmpdir('drift');
  const file = path.join(dir, 'bundle.json');
  const bundle = pipeline.buildSampleManifest(6, 42);
  fs.writeFileSync(file, JSON.stringify(bundle, null, 2));
  assert.equal(pipeline.loadFrozenBundle(file).ok, true);

  const tampered = JSON.parse(fs.readFileSync(file, 'utf8'));
  tampered.tasks[0].prompt += ' TAMPERED AFTER FREEZE';
  fs.writeFileSync(file, JSON.stringify(tampered, null, 2));
  const bad = pipeline.loadFrozenBundle(file);
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.join(' ').match(/hash mismatch/));
  assert.deepEqual(bad.driftedTaskIds, [tampered.tasks[0].id]);
  // The recorded pin still names what the bundle claims to be; main() only trusts it when ok.
  assert.equal(bad.pin.manifestId, bundle.manifestId);

  // Missing recorded bundleHash — nothing to verify against.
  const noBundleHash = { ...tampered };
  delete noBundleHash.bundleHash;
  const noHashFile = path.join(dir, 'no-hash.json');
  fs.writeFileSync(noHashFile, JSON.stringify(noBundleHash, null, 2));
  const noHash = pipeline.loadFrozenBundle(noHashFile);
  assert.equal(noHash.ok, false);
  assert.match(noHash.errors[0], /no recorded bundleHash/);

  // CLI: drift exits 1 listing the drifted ids on stderr.
  fs.writeFileSync(file, JSON.stringify(tampered, null, 2));
  const res = spawnCli(['--manifest', file, '--plan', '--arm', 'both', '--tier', 'medium']);
  assert.equal(res.status, 1);
  assert.match(res.stderr, /hash mismatch/);
  assert.match(res.stderr, new RegExp(`drifted task ids: ${tampered.tasks[0].id}`));
});

test('--import-generic builds a schema-valid draft; bad rows become errors not crashes', () => {
  const text = [
    JSON.stringify({ id: 'g1', prompt: 'fix it', language: 'js', repo: 'a/b', os: ['linux'], difficulty: 2, tests: { pass: 'npm t' } }),
    '{not json',
    JSON.stringify({ id: '', prompt: 'no id' }),
    JSON.stringify({ id: 'g2', prompt: 'fix too', language: 'py', repo: 'c/d', os: ['linux'], difficulty: 4, tests: 'pytest' }),
  ].join('\n');
  const { rowErrors, draft, validation } = pipeline.buildDraftManifest({ kind: 'generic', text, origin: 'https://example.org/import' });
  assert.equal(draft.tasks.length, 2);
  assert.equal(rowErrors.length, 2);
  assert.equal(validation.ok, true);
  assert.equal(tasksLib.verifyFrozen(draft, draft).ok, true);
});

test('--import-swebench requires --origin and never fabricates independent provenance', () => {
  const withUrl = tasksLib.importSwebenchJsonl(JSON.stringify({ instance_id: 'i1', repo: 'a/b.py', url: 'https://github.com/a/b', base_commit: 'abc', problem_statement: 'p' }));
  assert.equal(withUrl.tasks[0].source.kind, 'independent');
  const noUrl = tasksLib.importSwebenchJsonl(JSON.stringify({ instance_id: 'i2', repo: 'a/b.py', base_commit: 'abc', problem_statement: 'p' }));
  assert.equal(noUrl.tasks[0].source.kind, 'internal-sample');

  const dir = tmpdir('swe');
  const src = path.join(dir, 'swe.jsonl');
  fs.writeFileSync(src, JSON.stringify({ instance_id: 'i1', repo: 'a/b.py', base_commit: 'abc', problem_statement: 'p' }));
  const noOrigin = spawnCli(['--import-swebench', src]);
  assert.equal(noOrigin.status, 1);
  assert.match(noOrigin.stderr, /requires --origin/);
  const okRun = spawnCli(['--import-swebench', src, '--origin', 'https://github.com/a/b', '--out', path.join(dir, 'draft.json')]);
  assert.equal(okRun.status, 0, okRun.stderr);
  assert.equal(pipeline.loadFrozenBundle(path.join(dir, 'draft.json')).ok, true);
});

test('--gen-manifest writes a verifiable frozen sample bundle via the CLI', () => {
  const dir = tmpdir('genman');
  const out = path.join(dir, 'bundle.json');
  const res = spawnCli(['--gen-manifest', '12', '--seed', '9', '--freeze-out', out]);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /froze 12 synthetic internal-sample task/);
  const loaded = pipeline.loadFrozenBundle(out);
  assert.equal(loaded.ok, true);
  assert.equal(loaded.manifest.manifestId, 'slimout-sample-12-seed9');
  assert.equal(loaded.tasks.length, 12);
});

// --- Independent judging --------------------------------------------------------

test('judge overlapping a candidate model aborts startup (unit + CLI)', () => {
  assert.throws(() => judgesLib.selectJudge({ judgeModel: 'gpt-4o-mini', candidateModels: ['mock', 'gpt-4o-mini'] }), /independence violated/);
  assert.throws(() => judgesLib.selectJudge({ judgeModel: '' }), /non-empty string/);
  assert.throws(() => pipeline.setupJudge({ judgeModel: 'claude-3-haiku', models: [{ id: 'claude-3-haiku' }, { id: 'mock' }] }), /independence violated/);

  const dir = tmpdir('judge-abort');
  const f = path.join(dir, 'tasks.jsonl');
  fs.writeFileSync(f, tinyTasks(1).map((t) => JSON.stringify(t)).join('\n'));
  const res = spawnCli(['--tasks', f, '--model', 'gpt-4o-mini', '--judge-model', 'gpt-4o-mini', '--plan']);
  assert.equal(res.status, 1);
  assert.match(res.stderr, /independence violated/);
});

test('judge without API credentials is marked unavailable, never a crash', () => {
  const savedKey = process.env.OPENAI_API_KEY;
  delete process.env.OPENAI_API_KEY;
  try {
    const setup = pipeline.setupJudge({ judgeModel: 'gpt-4o', models: [{ id: 'gpt-4o-mini' }] });
    assert.equal(setup.judge.independent, true);
    assert.equal(setup.available, false);
    assert.match(setup.reason, /credentials/);
    assert.equal(setup.callModel, null);
    const section = pipeline.buildJudgeSection(setup, []);
    assert.equal(section.status, 'unavailable');
    assert.equal(section.judgedPairs, 0);
    // mock provider can never judge either
    assert.equal(pipeline.judgeProviderStatus({ model: 'mock' }).available, false);
  } finally {
    if (savedKey !== undefined) process.env.OPENAI_API_KEY = savedKey;
  }
});

test('judgeRun degrades to unverifiable when callModel fails or lies', async () => {
  const judge = { model: 'judge-x', provider: null, independent: true };
  const boom = await judgesLib.judgeRun({ taskId: 't', transcriptScrubbed: 'log' }, { callModel: () => { throw new Error('provider down'); }, judge });
  assert.equal(boom.verdict, 'unverifiable');
  assert.match(boom.error, /provider down/);
  const garbage = await judgesLib.judgeRun({ taskId: 't', transcriptScrubbed: 'log' }, { callModel: () => 'I refuse to answer in JSON', judge });
  assert.equal(garbage.verdict, 'unverifiable');
  const good = await judgesLib.judgeRun({ taskId: 't', transcriptScrubbed: 'log' }, {
    callModel: () => '```json\n{"verdict": "correct", "reason": "tests pass", "evidenceSpan": "pass"}\n```',
    judge,
  });
  assert.equal(good.verdict, 'correct');
});

test('judgeOnePair scrubs transcripts BEFORE prompting and counts verdicts per arm', async () => {
  const dir = tmpdir('scrub');
  const rawTx = path.join(dir, 'raw.txt');
  fs.writeFileSync(rawTx, 'model gpt-4o-mini under claude-code framework leaked identity');
  const seen = [];
  const bundle = await pipeline.judgeOnePair(
    {
      taskId: 't1', model: 'm', framework: 'generic',
      task: { prompt: 'do the thing' },
      raw: { metrics: { success: true }, transcriptPath: rawTx },
      slimout: { metrics: { success: false, failureMode: 'timeout' }, transcriptPath: null },
    },
    { judge: { model: 'j', provider: null, independent: true }, callModel: (id, prompt) => { seen.push(prompt); return '{"verdict":"correct","reason":"ok","evidenceSpan":"x"}'; } },
  );
  assert.equal(seen.length, 2);
  for (const p of seen) {
    assert.ok(!/gpt-4o|claude-code/i.test(p), 'judge saw an unsanitized transcript');
  }
  assert.equal(bundle.verdicts.raw.verdict, 'correct');
  assert.equal(bundle.verdicts.slimout.verdict, 'correct');
  const section = pipeline.buildJudgeSection(
    { judge: { model: 'j' }, provider: null, available: true },
    [bundle],
  );
  assert.equal(section.status, 'ok');
  assert.equal(section.judgedPairs, 1);
  assert.equal(section.verdictCounts.raw.correct, 1);
  assert.equal(section.verdictCounts.slimout.correct, 1);
  assert.equal(typeof section.agreement.overall.rate, 'number');
});

// --- Human spot checks -----------------------------------------------------------

test('spot-check queue is stratified AND includes failing cells (seeded fixture)', () => {
  const rows = [];
  for (let i = 0; i < 18; i += 1) rows.push({ taskId: `win-${i}`, arm: i % 2 ? 'raw' : 'slimout', model: 'm', verdict: 'correct', success: true });
  rows.push({ taskId: 'fail-a', arm: 'raw', model: 'm', verdict: 'incorrect', success: false });
  rows.push({ taskId: 'fail-b', arm: 'slimout', model: 'm', verdict: 'incorrect', success: false });

  const picked = reviewsLib.pickSpotChecks(rows, { rate: 0.5, min: 1, seed: 7 });
  assert.equal(picked.length, 10);
  assert.ok(picked.some((p) => !p.success), 'queue omitted failures');
  assert.ok(picked.every((p) => /^spot-\d{4}/.test(p.reviewId)));

  const dir = tmpdir('spot');
  const artifacts = pipeline.writeSpotCheckArtifacts({ records: rows, rate: 0.5, min: 1, seed: 7, outDir: dir });
  const queueLines = fs.readFileSync(artifacts.queuePath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(queueLines.length, 10);
  assert.ok(queueLines.some((q) => q.success === false));
  const readme = fs.readFileSync(artifacts.readmePath, 'utf8');
  assert.match(readme, /"verdict": "correct\|partial\|incorrect\|unverifiable"/);

  // Merge decisions back: one confirmed, one upgraded.
  const decisions = [
    { reviewId: queueLines[0].reviewId, verdict: queueLines[0].verdict, notes: 'agreed' },
    { reviewId: queueLines.find((q) => !q.success).reviewId, verdict: 'partial', notes: 'partially fixed actually' },
  ];
  const decPath = path.join(dir, 'decisions.jsonl');
  fs.writeFileSync(decPath, decisions.map((d) => JSON.stringify(d)).join('\n'));
  const merged = pipeline.mergeReviewDecisions({ queuePath: artifacts.queuePath, decisionsPath: decPath });
  assert.equal(merged.mergedCount, 2);
  assert.equal(merged.agreement.pairs, 2);
  assert.equal(merged.agreement.confusion.confirmed, 1);
  assert.equal(merged.agreement.confusion.upgraded, 1);
  assert.equal(merged.errors.length, 0);
});

// --- Non-inferiority + preregistration ----------------------------------------------

test('margin-delta produces PASS/FAIL non-inferiority sections in summary.md', () => {
  const cmp = lib.compareArms(
    Array.from({ length: 8 }, (_, i) => fixtureRun({ taskId: `t${i}`, success: true })),
    Array.from({ length: 8 }, (_, i) => fixtureRun({ taskId: `t${i}`, success: i < 7 })),
  );
  const ni = pipeline.nonInferioritySection(cmp, 0.05);
  assert.equal(ni.applicable, true);
  assert.equal(ni.delta, 0.05);
  assert.equal(ni.method, 'newcombe-mover');
  assert.equal(typeof ni.successRate.passes, 'boolean');
  assert.equal(typeof ni.testPassRate.passes, 'boolean');
  const md = pipeline.renderSummaryMd(cmp, {
    generatedAt: '2026-01-01T00:00:00Z', seed: 0, frameworks: [], models: [], banner: '',
    nonInferiority: ni,
  });
  assert.match(md, /Non-inferiority vs predefined margin δ = 5\.0%/);
  assert.match(md, /\*\*(PASS|FAIL)\*\*/);
  assert.match(md, /predefined margin/);
  assert.throws(() => pipeline.nonInferioritySection(cmp, -1), /margin/);
});

test('preregistration registers pre-data and fires loud mismatch warnings on change', () => {
  const dir = tmpdir('prereg');
  const preregPath = path.join(dir, 'analysis.lock.json');
  const config = () => pipeline.buildPreregistrationConfig({ pin: { manifestId: 'm', bundleHash: 'h1' }, arms: ['raw', 'slimout'], tiers: ['medium'], frameworks: ['generic'], delta: 0.05 });

  const first = pipeline.handlePreregistration(preregPath, config());
  assert.equal(first.mode, 'registered');
  const same = pipeline.handlePreregistration(preregPath, config());
  assert.equal(same.mode, 'validated');
  assert.equal(same.ok, true);

  const changed = pipeline.handlePreregistration(
    preregPath,
    pipeline.buildPreregistrationConfig({ pin: { manifestId: 'm', bundleHash: 'h1' }, arms: ['raw', 'slimout'], tiers: ['medium'], frameworks: ['generic'], delta: 0.5 }),
  );
  assert.equal(changed.mode, 'validated');
  assert.equal(changed.ok, false);
  assert.deepEqual(changed.mismatches.map((m) => m.field), ['delta']);
  assert.equal(changed.mismatches[0].promised, 0.05);
  assert.equal(changed.mismatches[0].actual, 0.5);

  const md = pipeline.renderSummaryMd(lib.compareArms([], []), {
    generatedAt: '', seed: 0, frameworks: [], models: [], banner: '',
    preregistration: changed,
  });
  assert.match(md, /PRE-REGISTRATION MISMATCH/);
  assert.match(md, /exploratory/);
});

// --- Regression rate -----------------------------------------------------------------

test('regression rate: newly-failing share vs failProbe baseline; unknown baseline stays null+estimated', () => {
  const task = { tests: { pass: 'npm t', failProbe: ['tests/a.test.js'] } };
  const out = ['FAIL tests/a.test.js', 'FAIL tests/b.test.js'].join('\n');
  assert.deepEqual(lib.computeRegressionRate(task, out), { rate: 0.5, estimated: false, newlyFailing: ['tests/b.test.js'], baselineKnown: true });
  assert.equal(lib.computeRegressionRate(task, 'all quiet').rate, 0);
  const unknown = lib.computeRegressionRate({ tests: { pass: 'npm t' } }, out);
  assert.equal(unknown.rate, null);
  assert.equal(unknown.estimated, true);
  assert.equal(unknown.baselineKnown, false);
  const stringProbe = lib.computeRegressionRate({ tests: { pass: 'npm t', failProbe: 'tests/c.test.js\r\ntests/d.test.js' } }, 'FAIL tests/e.test.js');
  assert.deepEqual(stringProbe.newlyFailing, ['tests/e.test.js']);
});

test('regression aggregation: mean over known baselines only, estimated flag propagates into compareArms', () => {
  const regRun = (taskId, rate) => {
    const run = fixtureRun({ taskId });
    run.metrics.regressionRate = rate;
    return run;
  };
  const runs = [regRun('a', 0.25), regRun('b', 0.75), regRun('c', null)];
  runs[2].metrics.regressionEstimated = true;
  const agg = lib.aggregateMetrics(runs);
  assert.equal(agg.meanRegressionRate, 0.5);
  assert.equal(agg.regressionRateEstimated, true);

  const rawRuns = [regRun('a', 0.5), regRun('b', 0.5)];
  const slimoutRuns = [regRun('a', 0.25), regRun('b', 0.25)];
  const cmp = lib.compareArms(rawRuns, slimoutRuns);
  assert.equal(cmp.regressionRate.raw, 0.5);
  assert.equal(cmp.regressionRate.slimout, 0.25);
  assert.equal(cmp.regressionRate.delta, -0.25);
  assert.equal(cmp.difference.regressionRateDelta, -0.25);
  assert.equal(cmp.regressionRate.estimated, false);
  const md = pipeline.renderSummaryMd(cmp, { generatedAt: '', seed: 0, frameworks: [], models: [], banner: '' });
  assert.match(md, /Mean regression rate .*raw 50\.0% \| slimout 25\.0%/);
  // Unknown baselines flip the estimated flag rather than reading as zero.
  const unknownAgg = lib.aggregateMetrics([regRun('a', null)]);
  assert.equal(unknownAgg.meanRegressionRate, null);
  assert.equal(unknownAgg.regressionRateEstimated, true);
});

// --- Failure corpus -------------------------------------------------------------------

test('failure corpus publishes discordant pairs sanitized, both directions, leak-refusing', () => {
  const dir = tmpdir('corpus');
  const rawTx = path.join(dir, 'raw.txt');
  const slimoutTx = path.join(dir, 'slimout.txt');
  fs.writeFileSync(rawTx, 'progress made; config at C:\\Users\\henry\\secrets\\key.pem and /home/henry/x/y.js');
  fs.writeFileSync(slimoutTx, 'crashed while reading /tmp/w/z.bin');

  const mk = (arm, success, failureMode, transcriptPath) => ({
    taskId: 't1', arm, model: 'm', framework: 'generic', transcriptPath,
    metrics: { success, failureMode: failureMode ?? null },
  });

  // SLIMOUT regressed where raw succeeded.
  let entries = pipeline.buildFailureEntries([
    mk('raw', true), mk('slimout', false, 'wrong-fix', slimoutTx),
  ], { readFileSync: fs.readFileSync }).entries;
  assert.equal(entries.length, 1);
  assert.equal(entries[0].direction, 'slimout-regression');
  assert.equal(entries[0].loserArm, 'slimout');
  assert.equal(entries[0].category, 'wrong-fix');
  assert.ok(entries[0].minimalRepro.slimout.includes('[LOCAL-PATH]'));
  assert.ok(!JSON.stringify(entries[0]).match(/henry/i), 'unsanitized local path survived');
  assert.equal(require('../benchmark/export-failure-corpus').entryHasLeak(entries[0]), false);

  // Reverse direction is published as a win.
  entries = pipeline.buildFailureEntries([mk('raw', false, 'timeout', rawTx), mk('slimout', true)], { readFileSync: fs.readFileSync }).entries;
  assert.equal(entries[0].direction, 'slimout-win');
  assert.equal(entries[0].loserArm, 'raw');

  // Concordant pairs are never published.
  assert.equal(pipeline.buildFailureEntries([mk('raw', true), mk('slimout', true)]).entries.length, 0);

  // Summary section inputs + JSONL persistence.
  const compare = lib.compareArms(
    [mk('raw', true), mk('slimout', false)],
    [mk('raw', false), mk('slimout', true)],
  );
  const regressionPair = [
    { taskId: 't1', arm: 'raw', model: 'm', framework: 'g', transcriptPath: null, metrics: { success: true, failureMode: null } },
    { taskId: 't1', arm: 'slimout', model: 'm', framework: 'g', transcriptPath: slimoutTx, metrics: { success: false, failureMode: 'timeout' } },
  ];
  const winPair = [
    { taskId: 't2', arm: 'raw', model: 'm', framework: 'g', transcriptPath: rawTx, metrics: { success: false, failureMode: 'timeout' } },
    { taskId: 't2', arm: 'slimout', model: 'm', framework: 'g', transcriptPath: null, metrics: { success: true, failureMode: null } },
  ];
  const mixed = pipeline.buildFailureEntries([...regressionPair, ...winPair]);
  const crashWinPair = [
    { taskId: 't3', arm: 'raw', model: 'm', framework: 'g', transcriptPath: null, metrics: { success: false, failureMode: 'crash' } },
    { taskId: 't3', arm: 'slimout', model: 'm', framework: 'g', transcriptPath: null, metrics: { success: true, failureMode: null } },
  ];
  const failures = pipeline.summarizeFailures(compare, [...mixed.entries, ...pipeline.buildFailureEntries(crashWinPair).entries]);
  assert.equal(failures.wins, 2);
  assert.equal(failures.regressions, 1);
  assert.equal(failures.histogram.timeout, 1);
  const corpusPath = path.join(dir, 'corpus.jsonl');
  const written = pipeline.appendFailureCorpus(mixed.entries, corpusPath);
  assert.equal(written, mixed.entries.length);
  assert.equal(fs.readFileSync(corpusPath, 'utf8').trim().split('\n').length, written);
});

// --- Host OS matrix ----------------------------------------------------------------------

test('host-OS matrix: incompatible tasks are skipped with reasons and coverage is embedded', () => {
  const plan = runner.buildPlan({
    tasks: [
      { id: 'linux-only', source: 'independent', os: ['linux'], prompt: 'p', tests: { pass: 'echo ok' } },
      { id: 'any-os', source: 'independent', prompt: 'p', tests: { pass: 'echo ok' } },
    ],
    arms: ['raw'],
    models: MEDIUM_MODEL,
    frameworks: ['generic'],
    availability: { generic: true },
    hostOs: 'windows',
  });
  const linuxRow = plan.rows.find((r) => r.taskId === 'linux-only');
  const anyRow = plan.rows.find((r) => r.taskId === 'any-os');
  assert.equal(linuxRow.available, false);
  assert.match(linuxRow.skipReason, /excludes host 'windows'/);
  assert.equal(anyRow.available, true);
  assert.equal(anyRow.skipReason, undefined);
  assert.equal(lib.hostOsEnum('win32'), 'windows');
  assert.equal(lib.hostOsEnum('sunos'), null);
  assert.equal(lib.osCompatible({ os: [] }, 'linux'), true);
});

// --- CLI combined-flag smoke ----------------------------------------------------------------

test('combined flags: --manifest --plan --spot-check --margin-delta works fully offline', () => {
  const dir = tmpdir('combo');
  const bundlePath = path.join(dir, 'bundle.json');
  pipeline.writeFrozenBundle(pipeline.buildSampleManifest(30, 7), bundlePath);
  const res = spawnCli([
    '--manifest', bundlePath,
    '--plan', '--arm', 'both',
    '--tier', 'medium',
    // Pin models explicitly — the tier must not grow when new providers are registered.
    '--model', 'gpt-4o-mini,claude-3-haiku,gemini-1.5-flash',
    '--framework', 'generic',
    '--spot-check', '0.1',
    '--margin-delta', '0.05',
    '--seed', '7',
  ]);
  assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`);
  assert.match(res.stdout, /planned matrix: 180 runs \(30 tasks x 2 arms x 3 models x 1 frameworks\)/);
  assert.match(res.stdout, /skip-reason/);
  assert.match(res.stdout, /excludes host/);
  assert.match(res.stdout, /dry-run: nothing was executed/);
});

// --- Live-run integration (fully offline via --framework-cmd echo) -----------------------------

test('live run end-to-end: margin payload, preregistration, spot checks, records carry hostOS + pin', () => {
  const dir = tmpdir('live');
  const outDir = path.join(dir, 'out');
  const tasksFile = path.join(dir, 'tasks.jsonl');
  const tasks = [tinyTasks(1)[0], validTask({ id: 't2', source: 'internal-sample' })];
  fs.writeFileSync(tasksFile, tasks.map((t) => JSON.stringify(t)).join('\n'));
  const preregPath = path.join(dir, 'prereg.json');

  const first = spawnCli([
    '--tasks', tasksFile, '--out', outDir,
    '--arm', 'both', '--model', 'gpt-4o-mini',
    '--framework', 'generic', '--framework-cmd', 'echo ran {model}',
    '--margin-delta', '0.05', '--preregister', preregPath,
    '--spot-check', '0.5', '--seed', '3',
  ]);
  assert.equal(first.status, 0, `${first.stdout}\n${first.stderr}`);

  const payload = JSON.parse(fs.readFileSync(path.join(outDir, 'summary.json'), 'utf8'));
  assert.equal(payload.nonInferiority.delta, 0.05);
  assert.equal(payload.nonInferiority.applicable, true);
  assert.equal(payload.preregistration.mode, 'registered');
  assert.ok(payload.spotChecks.sampled >= 1);
  assert.equal(payload.meta.skips instanceof Array, true);
  assert.equal(typeof payload.meta.coverage.total, 'number');
  assert.equal(payload.meta.failures.discordantPairs, 0);
  assert.ok(fs.existsSync(path.join(outDir, 'human-review', 'queue.jsonl')));
  assert.ok(fs.existsSync(path.join(outDir, 'human-review', 'README.txt')));

  const runFiles = fs.readdirSync(path.join(outDir, 'runs')).filter((f) => f.endsWith('.json'));
  assert.equal(runFiles.length, 4); // 2 tasks x 2 arms
  const record = JSON.parse(fs.readFileSync(path.join(outDir, 'runs', runFiles[0]), 'utf8'));
  assert.equal(record.hostOS, process.platform);
  assert.equal(record.manifest, null);
  assert.equal(record.metrics.testOutput.length > 0, true);
  assert.equal(record.metrics.regressionRate, null);
  assert.equal(record.metrics.regressionEstimated, true);

  const md = fs.readFileSync(path.join(outDir, 'summary.md'), 'utf8');
  assert.match(md, /Non-inferiority vs predefined margin δ = 5\.0%/);
  assert.match(md, /Mean regression rate: not computable/);
  assert.match(md, /Wins and failures/);

  // Re-running against the locked preregistration with a different delta mismatches loudly.
  const second = spawnCli([
    '--tasks', tasksFile, '--out', path.join(dir, 'out2'),
    '--arm', 'both', '--model', 'gpt-4o-mini',
    '--framework', 'generic', '--framework-cmd', 'echo ran {model}',
    '--margin-delta', '0.5', '--preregister', preregPath,
  ]);
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stderr, /PRE-REGISTRATION MISMATCH/);
  const payload2 = JSON.parse(fs.readFileSync(path.join(dir, 'out2', 'summary.json'), 'utf8'));
  assert.equal(payload2.preregistration.ok, false);
  assert.deepEqual(payload2.preregistration.mismatches.map((m) => m.field), ['delta']);

  // Human decisions merge back into the summary standalone.
  const queuePath = path.join(outDir, 'human-review', 'queue.jsonl');
  const queueLine = JSON.parse(fs.readFileSync(queuePath, 'utf8').split('\n')[0]);
  const decisionsPath = path.join(dir, 'decisions.jsonl');
  fs.writeFileSync(decisionsPath, JSON.stringify({ reviewId: queueLine.reviewId, verdict: queueLine.verdict, notes: 'spot check ok' }));
  const merged = spawnCli(['--merge-reviews', decisionsPath, '--out', outDir]);
  assert.equal(merged.status, 0, merged.stderr);
  assert.match(merged.stdout, /exact agreement/);
  const payloadAfterMerge = JSON.parse(fs.readFileSync(path.join(outDir, 'summary.json'), 'utf8'));
  assert.equal(payloadAfterMerge.meta.reviews.mergedCount, 1);
  assert.equal(payloadAfterMerge.meta.reviews.agreement.confusion.confirmed, 1);

  // Merging without a queue fails loudly instead of silently.
  const noQueueDir = path.join(dir, 'empty-out');
  fs.mkdirSync(noQueueDir, { recursive: true });
  const noQueue = spawnCli(['--merge-reviews', decisionsPath, '--out', noQueueDir]);
  assert.equal(noQueue.status, 1);
});

// --- Infrastructure failures are not task failures --------------------------

// The pilot scored 20 raw and 19 slimout "crash" failures. Inspecting the
// transcripts, those were HTTP 429 rate limits and a 503 - the provider, not
// the arm. They were in the success denominator as if they measured something
// about Slimout.

test('provider rate limits are excluded from the success denominator', () => {
  const runs = [
    { id: 'a', metrics: { success: true } },
    { id: 'b', metrics: { success: false, failureMode: 'no-fix' } },
    { id: 'c', metrics: { success: false, error: 'HTTP 429 Too Many Requests' } },
    { id: 'd', metrics: { success: false, httpStatus: 503 } },
  ];
  const agg = lib.aggregateMetrics(runs);
  assert.equal(agg.recorded, 4, 'every run is still recorded');
  assert.equal(agg.n, 2, 'only the two scoreable runs count toward success');
  assert.equal(agg.excluded.infrastructure, 2);
  assert.deepEqual(agg.excluded.ids, ['c', 'd'], 'the exclusion names what it dropped');
  assert.equal(agg.successRate, 0.5, '1 success of 2 scoreable runs');
  assert.equal(agg.failureModes['no-fix'], 1);
  assert.equal(agg.failureModes.crash, 0, 'a rate limit is not a crash');
});

test('a SUCCESSFUL run is never excluded, even with error text on it', () => {
  // The bug this catches: classifying on the error text alone would drop
  // successes whose record carries a stale error field, which biases the
  // success rate upward - the exact distortion being removed.
  const runs = [
    { id: 'a', metrics: { success: true, error: 'rate_limit exceeded earlier' } },
    { id: 'b', metrics: { success: false, failureMode: 'wrong-fix' } },
  ];
  const agg = lib.aggregateMetrics(runs);
  assert.equal(agg.n, 2, 'both runs are scoreable');
  assert.equal(agg.excluded.infrastructure, 0);
  assert.equal(agg.successRate, 0.5);
});

test('genuine task failures are kept and not mistaken for infrastructure', () => {
  const runs = [
    { id: 'a', metrics: { success: false, failureMode: 'wrong-fix' } },
    { id: 'b', metrics: { success: false, failureMode: 'no-fix' } },
    { id: 'c', metrics: { success: false, failureMode: 'timeout' } },
  ];
  const agg = lib.aggregateMetrics(runs);
  assert.equal(agg.n, 3);
  assert.equal(agg.excluded.infrastructure, 0);
  assert.equal(agg.failureModes['wrong-fix'], 1);
  assert.equal(agg.failureModes['no-fix'], 1);
  assert.equal(agg.failureModes.timeout, 1);
});

test('an explicit infrastructureFailure flag is honoured', () => {
  const runs = [
    { id: 'a', metrics: { success: false, infrastructureFailure: true } },
    { id: 'b', metrics: { success: false, failureMode: 'no-fix' } },
  ];
  const agg = lib.aggregateMetrics(runs);
  assert.equal(agg.n, 1);
  assert.equal(agg.excluded.infrastructure, 1);
});

test('the excluded count never exceeds the recorded count', () => {
  const agg = lib.aggregateMetrics([
    { id: 'a', metrics: { success: false, httpStatus: 500 } },
  ]);
  assert.ok(agg.excluded.infrastructure <= agg.recorded);
  assert.equal(agg.n + agg.excluded.infrastructure, agg.recorded,
    'scored + excluded must account for every recorded run');
});
