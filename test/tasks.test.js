'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const lib = require('../benchmark/tasks-lib');

function validTask(overrides = {}) {
  return {
    id: 't1',
    source: { kind: 'independent', origin: 'https://example.org/bench/t1' },
    repo: 'example/repo.js',
    language: 'js',
    os: ['linux'],
    difficulty: 3,
    prompt: 'fix the failing test',
    tests: { pass: 'npm test' },
    ...overrides,
  };
}

function validManifest(overrides = {}, taskOverrides = [{}]) {
  return {
    manifestId: 'm-2026-08',
    schemaVersion: '1.0.0',
    frozenAt: '2026-08-01T00:00:00Z',
    sourceRegistry: { name: 'example-corpus', url: 'https://example.org/corpus', pinnedRef: 'v1' },
    generator: 'tasks-lib tests',
    tasks: taskOverrides.map((o, i) => validTask({ id: `t${i + 1}`, ...o })),
    ...overrides,
  };
}

// --- Canonicalization --------------------------------------------------------

test('canonicalizeTask sorts keys recursively regardless of input order', () => {
  const a = lib.canonicalizeTask({ b: 1, a: { d: 2, c: [{ z: 1, y: 2 }] } });
  const b = lib.canonicalizeTask({ a: { c: [{ y: 2, z: 1 }], d: 2 }, b: 1 });
  assert.equal(a, b);
});

test('canonicalizeTask output is stable LF JSON (no whitespace, no CR)', () => {
  const s = lib.canonicalizeTask(validTask());
  assert.equal(s.includes('\r'), false);
  assert.equal(s.trim(), s);
  assert.equal(JSON.parse(s).id, 't1');
});

test('sha256 is the well-known digest of its input', () => {
  assert.equal(lib.sha256('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});

// --- Manifest validation -------------------------------------------------------

test('valid manifest passes with zero errors', () => {
  const v = lib.validateManifest(validManifest({}, [{}, { id: undefined, prompt: undefined }].slice(0, 0)));
  assert.equal(v.ok, true);
  assert.deepEqual(v.errors, []);
});

test('envelope problems are each reported', () => {
  const m = validManifest();
  delete m.manifestId;
  m.schemaVersion = '9.9.9';
  m.frozenAt = 'not-a-date';
  delete m.sourceRegistry;
  delete m.generator;
  const v = lib.validateManifest(m);
  assert.equal(v.ok, false);
  const j = v.errors.join('\n');
  for (const needle of ['manifestId', "schemaVersion must be '1.0.0'", 'frozenAt must be an ISO timestamp', 'sourceRegistry', 'generator']) {
    assert.match(j, new RegExp(needle));
  }
});

test('sourceRegistry requires name, url and pinnedRef', () => {
  const m = validManifest();
  m.sourceRegistry = { name: 'x', url: '', pinnedRef: null };
  const v = lib.validateManifest(m);
  const j = v.errors.join('\n');
  assert.match(j, /sourceRegistry\.url missing/);
  assert.match(j, /sourceRegistry\.pinnedRef missing/);
});

test('duplicate ids are rejected', () => {
  const v = lib.validateManifest(validManifest({}, [{ id: 'dup' }, { id: 'dup' }]));
  assert.equal(v.ok, false);
  assert.match(v.errors.join('\n'), /duplicate id 'dup'/);
});

test('task-level validation covers provenance, enums, difficulty and tests', () => {
  const bad = [
    validTask({ id: 'b1', source: { kind: 'self-made', origin: 'x' } }),
    validTask({ id: 'b2', source: { kind: 'independent', origin: '' } }),
    validTask({ id: 'b3', language: 'cobol' }),
    validTask({ id: 'b4', os: ['linux', 'plan9'] }),
    validTask({ id: 'b5', os: [] }),
    validTask({ id: 'b6', difficulty: 0 }),
    validTask({ id: 'b7', difficulty: 6 }),
    validTask({ id: 'b8', prompt: undefined, taskDir: undefined }),
    validTask({ id: 'b9', tests: {} }),
    validTask({ id: 'b10', timeoutMs: -5 }),
  ];
  const v = lib.validateManifest(validManifest({}, bad));
  assert.equal(v.ok, false);
  const j = v.errors.join('\n');
  for (const needle of [
    'source.kind must be one of',
    'missing source.origin',
    'language must be one of',
    'os must be a non-empty array',
    'difficulty must be an integer 1-5',
    'missing prompt or taskDir',
    'missing tests.pass command',
    'timeoutMs must be a positive number',
  ]) {
    assert.match(j, new RegExp(needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  }
});

// --- Freezing + drift detection -------------------------------------------------

test('freezeManifest is deterministic and hashes each task', () => {
  const m = validManifest({}, [{ id: 'a' }, { id: 'b', language: 'py', repo: 'x/y.py' }]);
  const f1 = lib.freezeManifest(m);
  const f2 = lib.freezeManifest(m);
  assert.deepEqual(f1, f2);
  assert.equal(f1.bundleHash.length, 64);
  assert.equal(Object.keys(f1.taskHashes).length, 2);
  assert.equal(f1.taskHashes.a.length, 64);
  assert.equal(f1.frozenAt, '2026-08-01T00:00:00Z');
});

test('freezing ignores previously attached freeze fields (idempotent re-freeze)', () => {
  const m = validManifest();
  const f1 = lib.freezeManifest(m);
  const f2 = lib.freezeManifest({ ...m, bundleHash: 'stale', taskHashes: { t1: 'stale' } });
  assert.equal(f1.bundleHash, f2.bundleHash);
});

test('verifyFrozen detects drift and localizes the drifted task', () => {
  const m = validManifest({}, [{ id: 'a' }, { id: 'b' }]);
  const frozen = lib.freezeManifest(m);
  assert.deepEqual(lib.verifyFrozen(m, frozen), { ok: true, driftedTaskIds: [] });

  const tampered = validManifest({}, [{ id: 'a' }, { id: 'b', prompt: 'CHANGED' }]);
  const result = lib.verifyFrozen(tampered, frozen);
  assert.equal(result.ok, false);
  assert.deepEqual(result.driftedTaskIds, ['b']);
});

test('verifyFrozen flags newly added tasks when taskHashes are available', () => {
  const m = validManifest({}, [{ id: 'a' }]);
  const frozen = lib.freezeManifest(m);
  const bigger = validManifest({}, [{ id: 'a' }, { id: 'new-kid' }]);
  const result = lib.verifyFrozen(bigger, frozen);
  assert.equal(result.ok, false);
  assert.deepEqual(result.driftedTaskIds, ['new-kid']);
});

test('verifyFrozen with only the bare hash reports mismatch without localization', () => {
  const m = validManifest({}, [{ id: 'a' }, { id: 'b' }]);
  const frozen = lib.freezeManifest(m);
  const tampered = validManifest({}, [{ id: 'a', prompt: 'CHANGED' }, { id: 'b' }]);
  const result = lib.verifyFrozen(tampered, frozen.bundleHash);
  assert.equal(result.ok, false);
  assert.deepEqual(result.driftedTaskIds, []);
});

// --- Importers -------------------------------------------------------------------

test('importSwebenchJsonl maps records; origin URL controls independence', () => {
  const text = [
    JSON.stringify({ instance_id: 'repo.js__i1', repo: 'org/repo.js', base_commit: 'abc123', problem_statement: 'fix it', url: 'https://example.org/i1' }),
    JSON.stringify({ instance_id: 'django__i2', repo: 'django/django.py', base_commit: 'def456', problem_statement: 'also fix', test_patch: 'diff here' }),
  ].join('\n');
  const { tasks, errors } = lib.importSwebenchJsonl(text);
  assert.deepEqual(errors, []);
  assert.equal(tasks.length, 2);

  const [withUrl, withoutUrl] = tasks;
  assert.equal(withUrl.source.kind, 'independent');
  assert.equal(withUrl.source.origin, 'https://example.org/i1');
  assert.equal(withUrl.language, 'js');
  assert.deepEqual(withUrl.os, ['linux']);
  assert.equal(withUrl.tests.pass, 'npm test');
  assert.equal(withUrl.baseCommit, 'abc123');

  assert.equal(withoutUrl.source.kind, 'internal-sample');
  assert.equal(withoutUrl.source.origin, 'https://github.com/django/django.py/commit/def456');
  assert.equal(withoutUrl.language, 'py');
  assert.equal(withoutUrl.testPatch, 'diff here');

  const v = lib.validateManifest(validManifest({}, tasks));
  assert.equal(v.ok, true, v.errors.join('; '));
});

test('importSwebenchJsonl collects per-line errors instead of throwing', () => {
  const text = [
    '{not json at all',
    JSON.stringify({ instance_id: 'x', repo: 'r/r.go', base_commit: 'c', problem_statement: 'p' }),
    JSON.stringify({ instance_id: '', repo: 'r/r.go', base_commit: 'c', problem_statement: 'p' }),
    '',
  ].join('\n');
  const { tasks, errors } = lib.importSwebenchJsonl(text);
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].language, 'go');
  assert.equal(errors.length, 2);
  assert.match(errors[0].error, /invalid JSON/);
  assert.match(errors[1].error, /missing instance_id/);
});

test('importSwebenchJsonl falls back to language other for suffix-less repos', () => {
  const { tasks } = lib.importSwebenchJsonl(`${JSON.stringify({ instance_id: 'i', repo: 'rails/rails', base_commit: 'c', problem_statement: 'p' })}\n`);
  assert.equal(tasks[0].language, 'other');
  assert.equal(tasks[0].tests.pass, lib.TEST_PASS_PLACEHOLDERS.other);
});

test('importGenericJsonl default mapper validates every row through the schema', () => {
  const good = JSON.stringify({ id: 'g1', prompt: 'do it', language: 'rs', tests: { pass: 'cargo test' }, origin: 'https://ex.org/g1' });
  const bad = JSON.stringify({ id: 'g2', language: 'rs', tests: { pass: 'cargo test' } });
  const { tasks, errors } = lib.importGenericJsonl([good, bad, '{oops'].join('\n'));
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].source.kind, 'independent');
  assert.equal(errors.length, 2);
  assert.match(errors[0].error, /missing prompt or taskDir/);
  assert.match(errors[1].error, /invalid JSON/);
});

test('importGenericJsonl accepts a custom mapper and rejects a non-function one', () => {
  const { tasks, errors } = lib.importGenericJsonl(
    `${JSON.stringify({ key: 'k1' })}\n${JSON.stringify({})}\n`,
    (rec) => (rec.key ? { ...validTask({ id: rec.key }), __row: rec.key } : null),
  );
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].id, 'k1');
  assert.equal(errors.length, 1);
  assert.match(errors[0].error, /mapper returned nothing usable/);
  assert.throws(() => lib.importGenericJsonl('{}', 'nope'), TypeError);
});

// --- Sampling + coverage ----------------------------------------------------------

test('sampleStratified balances skewed pools across strata deterministically', () => {
  const pool = [];
  for (let i = 0; i < 60; i++) pool.push(validTask({ id: `maj-${i}`, language: 'js', difficulty: 1 }));
  for (let i = 0; i < 40; i++) pool.push(validTask({ id: `min-${i}`, language: 'py', difficulty: 5 }));
  const sample = lib.sampleStratified(pool, 20, 7);
  assert.equal(sample.length, 20);
  const jsCount = sample.filter((t) => t.language === 'js').length;
  assert.equal(jsCount, 10);
  const again = lib.sampleStratified(pool, 20, 7);
  assert.deepEqual(sample.map((t) => t.id), again.map((t) => t.id));
  const otherSeed = lib.sampleStratified(pool, 20, 8);
  assert.notDeepEqual(sample.map((t) => t.id), otherSeed.map((t) => t.id));
});

test('sampleStratified caps at pool size and never mutates or repeats', () => {
  const pool = [validTask({ id: 'only' })];
  assert.equal(lib.sampleStratified(pool, 50, 1).length, 1);
  const big = Array.from({ length: 30 }, (_, i) => validTask({ id: `u${i}` }));
  const picked = lib.sampleStratified(big, 12, 3);
  assert.equal(new Set(picked.map((t) => t.id)).size, 12);
  assert.equal(big.length, 30);
});

test('coverageMatrix zero-fills enum buckets and counts correctly', () => {
  const tasks = [
    validTask(),
    validTask({ id: 'b', language: 'py', difficulty: 5, os: ['macos', 'windows'], source: { kind: 'internal-sample', origin: 'x' } }),
  ];
  const cov = lib.coverageMatrix(tasks);
  assert.equal(cov.total, 2);
  assert.equal(cov.byLanguage.js, 1);
  assert.equal(cov.byLanguage.py, 1);
  assert.equal(cov.byLanguage.rb, 0);
  assert.equal(cov.byOs.linux, 1);
  assert.equal(cov.byOs.macos, 1);
  assert.equal(cov.byOs.windows, 1);
  assert.equal(cov.bySourceKind.independent, 1);
  assert.equal(cov.bySourceKind['internal-sample'], 1);
  assert.equal(cov.byDifficulty['3'], 1);
  assert.equal(cov.byDifficulty['5'], 1);
  assert.deepEqual(Object.keys(cov.byDifficulty), ['1', '2', '3', '4', '5']);
});

// --- Synthetic generator ------------------------------------------------------------

test('generateSampleTasks spans >=8 languages x 5 difficulties x 3 OSes and validates', () => {
  const tasks = lib.generateSampleTasks(1200, 42);
  assert.equal(tasks.length, 1200);
  const cov = lib.coverageMatrix(tasks);
  assert.ok(Object.entries(cov.byLanguage).filter(([, n]) => n > 0).length >= 8);
  for (const d of [1, 2, 3, 4, 5]) assert.ok(cov.byDifficulty[String(d)] > 0, `difficulty ${d} missing`);
  for (const o of ['linux', 'macos', 'windows']) assert.ok(cov.byOs[o] > 0, `os ${o} missing`);
  const v = lib.validateManifest(validManifest({}, tasks));
  assert.equal(v.ok, true, v.errors.slice(0, 3).join('; '));
  for (const t of tasks.slice(0, 50)) {
    assert.equal(t.source.kind, 'internal-sample');
    assert.equal(t.source.origin, 'slimout://sample-generator/v1');
  }
});

test('generateSampleTasks is seed-deterministic; seeds differ', () => {
  const a = lib.generateSampleTasks(400, 42);
  const b = lib.generateSampleTasks(400, 42);
  const c = lib.generateSampleTasks(400, 43);
  assert.deepEqual(a, b);
  assert.notDeepEqual(a, c);
});
