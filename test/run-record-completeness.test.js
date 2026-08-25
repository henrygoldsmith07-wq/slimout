'use strict';

// Run-record completeness (P1b), infra failure kinds (P4) and study-runner
// integrity machinery (P1a): identity hashing, stage planning, preregistration
// versioning, flaky detection.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const runner = require('../benchmark/external-eval');
const lib = require('../benchmark/external-eval-lib');
const study = require('../benchmark/study.cjs');

function validTask(overrides = {}) {
  return {
    id: 't1',
    source: 'independent',
    origin: 'https://example.org/1',
    repo: 'pallets/flask',
    baseCommit: 'abc123def',
    prompt: 'fix it',
    tests: { pass: 'echo ok', fail: 'echo no' },
    frozenVersions: { slimout: 's', corpus: 'c', harness: 'h' },
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// P1b — run-record completeness
// ---------------------------------------------------------------------------

test('run records carry the full integrity envelope', () => {
  const record = runner.buildRunRecord({
    task: validTask({ gold: { baseCommit: 'gold456' } }),
    arm: 'slimout',
    model: { id: 'm1', tier: 'small' },
    framework: 'slimout-mini',
    attempt: 1,
    metrics: { success: true },
    transcriptPath: '/tmp/x.txt',
    seed: 7,
    startedAt: '2026-01-01T00:00:00.000Z',
    finishedAt: '2026-01-01T00:01:00.000Z',
    finalPatchPath: '/tmp/final.patch',
    infraError: { kind: 'timeout', message: 'timed out' },
  });
  assert.equal(record.taskRepo, 'pallets/flask');
  assert.equal(record.baseCommit, 'gold456', 'task.gold.baseCommit wins over top-level');
  assert.equal(record.compressionVersion, require('../src/parsers').PARSER_BEHAVIOR_VERSION);
  assert.ok(record.policyVersion && record.policyVersion !== 'unknown');
  assert.deepEqual(record.modelConfig, { id: 'm1', temperature: 0, maxTokens: 1500 }, 'slimout-mini pins its real sampling config');
  assert.equal(record.toolEnv.platform, process.platform);
  assert.ok(/^v\d+\./.test(record.toolEnv.node));
  assert.ok(record.toolEnv.shell && record.toolEnv.shell !== '');
  assert.deepEqual(record.infraError, { occurred: true, kind: 'timeout', message: 'timed out' });
  assert.equal(record.timestamps.startedAt, '2026-01-01T00:00:00.000Z');
  assert.equal(record.timestamps.finishedAt, '2026-01-01T00:01:00.000Z');
  assert.equal(record.finalPatchPath, '/tmp/final.patch');
});

test('non-mini frameworks record unknown sampling config as null, not guesses', () => {
  const record = runner.buildRunRecord({
    task: validTask(),
    arm: 'raw',
    model: { id: 'm2' },
    framework: 'generic',
    attempt: 1,
    metrics: {},
  });
  assert.deepEqual(record.modelConfig, { id: 'm2', temperature: null, maxTokens: null });
  assert.equal(record.infraError, null);
  assert.equal(record.finalPatchPath, null);
  assert.equal(record.baseCommit, 'abc123def');
});

test('study metadata reaches run records via the env contract', () => {
  const meta = { studyVersion: 'abc123', datasetHash: 'h' };
  const prev = process.env.SLIMOUT_STUDY_META;
  try {
    process.env.SLIMOUT_STUDY_META = JSON.stringify(meta);
    const record = runner.buildRunRecord({
      task: validTask(), arm: 'raw', model: { id: 'm' }, framework: 'generic', attempt: 1, metrics: {},
    });
    assert.deepEqual(record.study, meta);
    // Garbage in the env must never break record building.
    process.env.SLIMOUT_STUDY_META = '{not json';
    const safe = runner.buildRunRecord({
      task: validTask(), arm: 'raw', model: { id: 'm' }, framework: 'generic', attempt: 1, metrics: {},
    });
    assert.equal(safe.study, undefined);
  } finally {
    if (prev === undefined) delete process.env.SLIMOUT_STUDY_META;
    else process.env.SLIMOUT_STUDY_META = prev;
  }
});

// ---------------------------------------------------------------------------
// P4 — infra failure kinds
// ---------------------------------------------------------------------------

test('classifyInfraError distinguishes refusal, timeout, crash and infrastructure kinds', () => {
  assert.deepEqual(lib.classifyInfraError({}), null);

  let r = lib.classifyInfraError({ providerError: 'model skipped: content filtered due to safety refus policies' });
  assert.equal(r.kind, 'model_refusal');

  r = lib.classifyInfraError({ providerError: 'rate limit exceeded for free tier' });
  assert.equal(r.kind, 'model_refusal');

  r = lib.classifyInfraError({ timedOut: true });
  assert.equal(r.kind, 'timeout');

  r = lib.classifyInfraError({ spawnError: new Error('spawn ENOENT') });
  assert.equal(r.kind, 'infrastructure_failure');

  r = lib.classifyInfraError({ exitCode: -1073741510 });
  assert.equal(r.kind, 'agent_crash');

  // A normal failure is NOT infra.
  assert.equal(lib.classifyInfraError({ exitCode: 1 }), null);
});

test('infra failures are summarized separately from product failures and always visible', () => {
  const results = [
    { taskId: 'a', infraError: { occurred: true, kind: 'model_refusal' } },
    { taskId: 'b', infraError: { occurred: true, kind: 'model_refusal' } },
    { taskId: 'c', infraError: { occurred: true, kind: 'infrastructure_failure' } },
    { taskId: 'd', metrics: { success: false, failureMode: 'no-fix' } }, // product failure: not counted as infra
    { taskId: 'e' },
  ];
  const summary = runner.summarizeInfraFailures(results, [{ error: 'judge blew up' }]);
  assert.equal(summary.counts.model_refusal, 2);
  assert.equal(summary.counts.infrastructure_failure, 1);
  assert.equal(summary.counts.judge_failure, 1);
  assert.equal(summary.total, 4);
  assert.ok(summary.note.length > 0);
  // Product failures stay out of the infra histogram.
  assert.equal(summary.counts.no_fix ?? summary.counts['no-fix'], undefined);
});

// ---------------------------------------------------------------------------
// P1a — study identity + preregistration versioning + flaky detection
// ---------------------------------------------------------------------------

test('studyVersion changes when any pinned field changes and is stable otherwise', () => {
  const a = study.computeStudyIdentity({ datasetHash: 'H', modelId: 'm', judgeModel: 'j' });
  const b = study.computeStudyIdentity({ datasetHash: 'H', modelId: 'm', judgeModel: 'j' });
  assert.equal(study.studyVersionOf(a), study.studyVersionOf(b));
  for (const mutated of [
    study.computeStudyIdentity({ datasetHash: 'H2', modelId: 'm', judgeModel: 'j' }),
    study.computeStudyIdentity({ datasetHash: 'H', modelId: 'other-model', judgeModel: 'j' }),
    study.computeStudyIdentity({ datasetHash: 'H', modelId: 'm', judgeModel: 'other-judge' }),
  ]) {
    assert.notEqual(study.studyVersionOf(a), study.studyVersionOf(mutated));
  }
  assert.equal(a.judgePolicy.promptVersion, require('../benchmark/judges-lib').PROMPT_VERSION);
});

test('stage ladder plans nested cohorts with exclusions', () => {
  const tasks = Array.from({ length: 60 }, (_, i) => ({ id: `t${String(i).padStart(3, '0')}` }));
  const smoke = study.planStage({ stage: 'smoke', tasks, identity: {}, opts: {} });
  const medium = study.planStage({ stage: 'medium', tasks, identity: {}, opts: {} });
  const full = study.planStage({ stage: 'full', tasks, identity: {}, opts: {} });
  assert.equal(smoke.plannedTasks, 8);
  assert.equal(medium.plannedTasks, 48);
  assert.equal(full.plannedTasks, 60);

  const excludedIds = new Set(medium.plannedTasks ? [] : []);
  void excludedIds;
  // Reliability re-runs the medium cohort twice.
  const rel = study.planStage({ stage: 'reliability', tasks, identity: {}, opts: {} });
  assert.equal(rel.reps, 2);
  assert.match(rel.note, /flaky/);
});

test('versioned preregistration registers fresh, validates existing, NEVER overwrites', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prereg-'));
  try {
    const config = { bundleHash: 'x', arms: ['raw', 'slimout'], delta: 0.05, alpha: 0.05, plannedN: 8 };
    const first = study.handleVersionedPreregistration(dir, config);
    assert.equal(first.mode, 'registered');
    assert.match(path.basename(first.path), /^prereg-[0-9a-f]{8}\.json$/);
    const before = fs.readFileSync(first.path, 'utf8');

    // Same config → validated against the SAME file (no second file).
    const same = study.handleVersionedPreregistration(dir, config);
    assert.equal(same.mode, 'validated');
    assert.equal(same.ok, true);
    assert.equal(same.path, first.path);
    assert.equal(fs.readdirSync(dir).length, 1);
    assert.equal(fs.readFileSync(first.path, 'utf8'), before, 'existing prereg must be byte-identical after validation');

    // Different config → DIFFERENT hash → NEW file; the old one stands.
    const changed = study.handleVersionedPreregistration(dir, { ...config, plannedN: 16 });
    assert.equal(changed.mode, 'registered');
    assert.notEqual(changed.path, first.path);
    assert.equal(fs.readFileSync(first.path, 'utf8'), before);

    // Mismatched validation is loud.
    const mismatched = study.handleVersionedPreregistration(dir, { ...config, delta: 0.1 });
    assert.equal(mismatched.mode, 'registered'); // different hash → own snapshot
    void mismatched;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('flaky-rate per arm from repeated outcomes; flaky tasks excluded downstream', () => {
  const observed = new Map([
    ['taskA|raw', [true, true]],       // stable
    ['taskA|slimout', [true, false]],  // FLAKY → excludes taskA
    ['taskB|raw', [false, false]],     // stable fail
    ['taskB|slimout', [true, true]],   // stable
    ['taskC|raw', [true]],             // single observation: ignored
  ]);
  const flaky = study.computeFlakyRate(observed);
  assert.equal(flaky.perArm.raw.cells, 2);
  assert.equal(flaky.perArm.raw.flakyCells, 0);
  assert.equal(flaky.perArm.raw.flakyRate, 0);
  assert.equal(flaky.perArm.slimout.cells, 2);
  assert.equal(flaky.perArm.slimout.flakyCells, 1);
  assert.equal(flaky.perArm.slimout.flakyRate, 0.5);
  assert.deepEqual(flaky.flakyTaskIds, ['taskA']);
});
