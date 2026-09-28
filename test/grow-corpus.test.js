'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { tempDir: mkTemp } = require('./helpers/tempdir.js');

const grow = require('../benchmark/grow-lib.cjs');
const lib = require('../benchmark/capture-lib');

// --- planOpsFor ------------------------------------------------------------

test('planOpsFor plans install first and gates every other op on repo signals', () => {
  const pkg = {
    scripts: { test: 'vitest run', build: 'tsup src/index.ts' },
    devDependencies: { eslint: '^9' },
    workspaces: ['packages/*'],
  };
  const files = ['package.json', 'tsconfig.json', 'eslint.config.js', 'src/index.ts'];
  const plan = grow.planOpsFor(files, pkg);
  assert.deepEqual(plan.map((p) => p.op), ['install', 'lint', 'types', 'test', 'build']);
  assert.equal(plan.find((p) => p.op === 'test').runner, 'vitest');
});

test('planOpsFor omits ops whose signals are absent', () => {
  const plan = grow.planOpsFor(['package.json'], { scripts: {} });
  assert.deepEqual(plan.map((p) => p.op), ['install']);
});

test('planOpsFor suppresses build for native repos (binding.gyp / node-gyp lifecycle)', () => {
  const gypFiles = ['package.json', 'binding.gyp'];
  const gypScripts = { scripts: { build: 'node-gyp rebuild', install: 'node-gyp rebuild' } };
  assert.deepEqual(grow.planOpsFor(gypFiles, { scripts: { build: 'echo hi' } }).map((p) => p.op), ['install']);
  assert.equal(grow.planOpsFor(['package.json'], gypScripts).some((p) => p.op === 'build'), false);
});

test('planOpsFor detects lint via package.json eslintConfig and needs a non-empty test script', () => {
  const viaPkg = grow.planOpsFor(['package.json'], { eslintConfig: {}, scripts: { test: '' } });
  assert.deepEqual(viaPkg.map((p) => p.op), ['install', 'lint']);
});

// --- detectRunner ---------------------------------------------------------------

test('detectRunner maps common test scripts to runners', () => {
  assert.equal(grow.detectRunner('vitest run --coverage'), 'vitest');
  assert.equal(grow.detectRunner('jest --ci'), 'jest');
  assert.equal(grow.detectRunner('mocha test/*.spec.js'), 'mocha');
  assert.equal(grow.detectRunner('node --test test/'), 'node-test');
  assert.equal(grow.detectRunner('tape ./test/*.js | tap-spec'), 'npm-test');
  assert.equal(grow.detectRunner(undefined), 'npm-test');
});

// --- tag classifiers ---------------------------------------------------------------

test('classifyTags marks tiny outputs under 400B', () => {
  const tags = grow.classifyTags({ content: 'v1.2.3\n', exitCode: 0 });
  assert.ok(tags.includes('tiny'));
});

test('classifyTags marks huge outputs over 200KB by explicit byte count', () => {
  const tags = grow.classifyTags({ content: 'x', bytes: 300 * 1024, exitCode: 0 });
  assert.ok(tags.includes('huge'));
  assert.equal(tags.includes('tiny'), false);
});

test('classifyTags separates warnings-only from errors-only', () => {
  assert.ok(grow.classifyTags({ content: 'warning: deprecated flag\n', exitCode: 0 }).includes('warnings-only'));
  assert.ok(grow.classifyTags({ content: 'error TS2322: nope\nFound 1 error\n', exitCode: 2 }).includes('errors-only'));
  const mixed = grow.classifyTags({ content: 'warning x\nerror y\n', exitCode: 1 });
  assert.ok(mixed.every((t) => !['warnings-only', 'errors-only'].includes(t)), 'both present -> neither exclusive tag');
});

test('classifyTags detects ansi-rich output at 3+ escape sequences', () => {
  const ansi = '\x1b[31merr\x1b[0m \x1b[32mok\x1b[0m';
  assert.ok(grow.classifyTags({ content: ansi, exitCode: 1 }).includes('ansi'));
  assert.equal(grow.classifyTags({ content: '\x1b[31mone only', exitCode: 0 }).includes('ansi'), false);
});

test('classifyTags flags unicode-heavy output but not ascii', () => {
  const uni = '✖ ✖ ✖ ✖ ✔ ✔ ✔ ✔ ✔ ✔\n';
  assert.ok(grow.classifyTags({ content: uni, exitCode: 1 }).includes('unicode'));
  assert.equal(grow.classifyTags({ content: 'plain ascii report\n', exitCode: 0 }).includes('unicode'), false);
});

test('classifyTags flags windows paths including drive letters and multi-segment relatives', () => {
  const abs = 'at C:\\Users\\henry\\proj\\src\\app.js:10:5\nat C:\\Users\\henry\\proj\\src\\b.js:2:1';
  assert.ok(grow.classifyTags({ content: abs, exitCode: 1 }).includes('windows-paths'));
  const rel = 'src\\parser\\index.ts:3:1 - error TS2304\nlib\\util\\x.ts:9:9';
  assert.ok(grow.classifyTags({ content: rel, exitCode: 2 }).includes('windows-paths'));
  const escapesOnly = 'regex /\\d{2}\\/\\d{2}/ and \\n \\t literals here';
  assert.equal(grow.classifyTags({ content: escapesOnly, exitCode: 0 }).includes('windows-paths'), false,
    'escape sequences must never count as windows paths');
});

test('classifyTags combines stream info, progress bars and unusual exits', () => {
  const both = grow.classifyTags({
    content: 'stdout line\nstderr line', stream: 'combined',
    hadBothStreams: true, exitCode: 0,
  });
  assert.ok(both.includes('mixed-streams'));

  const bars = `${'\r'.repeat(12)}done`;
  assert.ok(grow.classifyTags({ content: bars, exitCode: 0 }).includes('progress-bars'));

  assert.ok(grow.classifyTags({ content: 'eslint found problems', exitCode: 2 }).includes('unusual-exit'));
  assert.ok(grow.classifyTags({ content: 'killed', exitCode: null }).includes('unusual-exit'),
    'signal death (null status) is unusual');
  assert.equal(grow.classifyTags({ content: 'fine', exitCode: 0 }).includes('unusual-exit'), false);
  assert.equal(grow.classifyTags({ content: 'failed normally', exitCode: 1 }).includes('unusual-exit'), false);
});

test('classifyTags passes through validated extras and marks truncation', () => {
  const tags = grow.classifyTags({
    content: 'output', exitCode: 0, truncated: true,
    extras: ['version-drift', 'flaky-check', 'fixtures', 'monorepo', 'BAD TAG!', '42starts-with-digit'],
  });
  for (const good of ['version-drift', 'flaky-check', 'fixtures', 'monorepo', 'truncated']) {
    assert.ok(tags.includes(good), `expected ${good}`);
  }
  assert.equal(tags.includes('BAD TAG!'), false);
  assert.equal(tags.includes('42starts-with-digit'), false);
  assert.deepEqual(tags, [...tags].sort(), 'tags come back sorted');
});

// --- capping -----------------------------------------------------------------------

test('capContent passes small buffers through untouched', () => {
  const buf = Buffer.from('small output\n', 'utf8');
  const res = grow.capContent(buf);
  assert.equal(res.capped, false);
  assert.deepEqual(res.content, buf);
  assert.equal(res.originalBytes, buf.byteLength);
});

test('capContent truncates oversized buffers to CAP_BYTES and reports original size', () => {
  const big = Buffer.alloc(6 * 1024 * 1024, 0x61);
  const res = grow.capContent(big);
  assert.equal(res.capped, true);
  assert.equal(res.content.byteLength, grow.CAP_BYTES);
  assert.equal(res.originalBytes, big.byteLength);
});

// --- state decisions ------------------------------------------------------------------

test('shouldRunOp is true when the op has never run', () => {
  assert.equal(grow.shouldRunOp(grow.freshState('2026-01-01T00:00:00Z'), 'express#install', []), true);
});

test('shouldRunOp resumes as done when every prior file still exists', () => {
  const state = grow.freshState('2026-01-01T00:00:00Z');
  state.opsDone['express#install'] = { files: ['a.log', 'b.log'] };
  assert.equal(grow.shouldRunOp(state, 'express#install', [
    { file: 'a.log', exists: true }, { file: 'b.log', exists: true },
  ]), false);
});

test('shouldRunOp re-runs when a prior file went missing (manifest regression)', () => {
  const state = grow.freshState('2026-01-01T00:00:00Z');
  state.opsDone['express#install'] = { files: ['a.log', 'b.log'] };
  assert.equal(grow.shouldRunOp(state, 'express#install', [
    { file: 'a.log', exists: true }, { file: 'b.log', exists: false },
  ]), true);
});

// --- duplicate-sha skip -----------------------------------------------------------------

test('dedupeBySha drops items already known or repeated in-batch, preserving order', () => {
  const items = [
    { name: 'a', sha256: 'aa' },
    { name: 'b', sha256: 'bb' },
    { name: 'a2', sha256: 'AA' },
    { name: 'c', sha256: 'cc' },
    { name: 'nul', sha256: '' },
  ];
  const { kept, dropped } = grow.dedupeBySha(items, ['bb']);
  assert.deepEqual(kept.map((i) => i.name), ['a', 'c', 'nul']);
  assert.deepEqual(dropped.map((i) => i.name), ['b', 'a2']);
});

// --- budget + command safety -------------------------------------------------------------

test('fitsBudget enforces the total corpus budget', () => {
  assert.equal(grow.fitsBudget(79 * 1024 * 1024, grow.CAP_BYTES), true);
  assert.equal(grow.fitsBudget(79.5 * 1024 * 1024, grow.CAP_BYTES), false);
});

test('assertSafeTokens rejects shell metacharacters and spaces but allows npx version pins', () => {
  assert.equal(grow.assertSafeTokens(['npx', 'eslint@8.57.0', '.']), 'npx eslint@8.57.0 .');
  assert.equal(grow.assertSafeTokens(['npm', 'install', '--loglevel=info']), 'npm install --loglevel=info');
  assert.throws(() => grow.assertSafeTokens(['echo', 'a b']), /unsafe/);
  assert.throws(() => grow.assertSafeTokens(['echo', 'a;b']), /unsafe/);
  assert.throws(() => grow.assertSafeTokens(['echo', '$HOME']), /unsafe/);
});

test('fixtureSlug yields unique, scenario-safe slugs across directories', () => {
  const a = grow.fixtureSlug(7, 'baselines/diagnostics/ui/errors.ts.errors.txt');
  const b = grow.fixtureSlug(8, 'baselines/diagnostics/other/errors.ts.errors.txt');
  const slugRe = /^[a-z0-9][a-z0-9._-]*$/;
  for (const s of [a, b]) assert.match(s, slugRe);
  assert.notEqual(a, b);
  assert.match(a, /^baseline-0007-/);
});

// --- manifest integrity after simulated merge ---------------------------------------------

function legacyManifest() {
  return Object.freeze({
    generatedAt: '2026-08-21T14:56:34.068Z',
    count: 2,
    files: [
      Object.freeze({ file: 'vitest-fail.log', provenance: 'synthetic', tool: 'vitest', category: 'simple-failure', capturedAt: '2026-08-21T14:56:32.182Z' }),
      Object.freeze({ file: 'tsc-pass.log', provenance: 'synthetic', tool: 'tsc', category: 'successful', capturedAt: '2026-08-21T14:56:32.185Z' }),
    ],
  });
}

test('simulated growth merge keeps legacy rows byte-intact and appends full provenance', () => {
  const manifest = legacyManifest();
  const before = JSON.stringify(manifest.files[0]);
  const host = lib.buildHostInfo();
  const newEntries = [
    lib.buildEntry({
      file: 'npm-install-express-out.log', tool: 'npm-install', scenario: 'express-install-out',
      command: 'npm install --ignore-scripts', exitCode: 0, bytes: 1234, sha256: 'a'.repeat(64),
      capturedAt: '2026-08-22T00:00:00.000Z', host,
    }),
    lib.buildIngestEntry({
      file: 'tsc-baseline-0001-x.log', tool: 'tsc', scenario: 'baseline-0001-x',
      capturedAt: '2026-08-22T00:00:01.000Z', bytes: 555, sha256: 'b'.repeat(64), host,
      note: 'verbatim third-party fixture: microsoft/TypeScript tests/baselines/x @abc1234',
    }),
  ];
  newEntries[0].repo = 'express';
  newEntries[0].stream = 'stdout';
  newEntries[0].tags = ['tiny'];
  newEntries[1].source = 'third-party-fixture';
  newEntries[1].upstreamRepo = 'microsoft/TypeScript';

  const { result } = lib.mergeManifest(manifest, newEntries);

  // legacy rows untouched
  assert.strictEqual(result.files[0], manifest.files[0]);
  assert.strictEqual(result.files[1], manifest.files[1]);
  assert.equal(JSON.stringify(result.files[0]), before);
  assert.equal(result.count, 4);

  // appended rows carry complete provenance
  const [live, fixture] = result.files.slice(2);
  assert.equal(live.category, lib.CATEGORY_CAPTURED_REAL);
  assert.equal(live.source, 'live-run');
  for (const field of ['command', 'exitCode', 'bytes', 'sha256', 'capturedAt']) {
    assert.ok(field in live && live[field] !== undefined, `live entry carries ${field}`);
  }
  assert.equal(fixture.category, lib.CATEGORY_CAPTURED_REAL);
  assert.equal(fixture.source, 'third-party-fixture');
  assert.equal(fixture.upstreamRepo, 'microsoft/TypeScript');
  assert.equal(fixture.command, null);

  // round-trip through JSON like commitEntries does
  const dir = mkTemp('rtk-grow-test-');
  try {
    const p = path.join(dir, 'manifest.json');
    fs.writeFileSync(p, JSON.stringify(result, null, 2));
    const reparsed = JSON.parse(fs.readFileSync(p, 'utf8'));
    assert.equal(JSON.stringify(reparsed.files[0]), before, 'legacy row survives a disk round-trip verbatim');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
