'use strict';

// The navigation parsers exist because of one measured failure mode: output a
// developer runs routinely (git diff, rg, ls -R, git status) that exits 0,
// carries no error-shaped lines, and therefore measured as "nothing critical
// here" — and was then reduced to a summary line. `git diff` reached the agent
// as `✓ passed (27 lines suppressed)` at 96% reduction with confidence 1.00.
//
// Each test below pins the specific guarantee that makes the reduction safe.

const test = require('node:test');
const assert = require('node:assert/strict');

const { PARSERS } = require('../src/parsers/index.js');
const { compress } = require('../src/api.js');
const { subjectRetention } = require('../src/subject.js');

function searchHits(files = 40, perFile = 10) {
  const lines = [];
  for (let f = 0; f < files; f++) {
    for (let j = 0; j < perFile; j++) {
      lines.push(`src/modules/mod${f}/service.ts:${f * perFile + j + 3}: const user = await getUserById(${f});`);
    }
  }
  return lines.join('\n');
}

test('search keeps every matching file and every line number', () => {
  const raw = searchHits();
  const r = compress({ output: raw, exitCode: 0, argv: ['rg', '-n', 'getUserById'] });
  assert.equal(r.parser, 'search');
  assert.equal(r.adaptiveDetail.failOpen, false, 'must not fall back to raw');
  for (let f = 0; f < 40; f++) {
    assert.ok(
      r.output.includes(`src/modules/mod${f}/service.ts`),
      `mod${f} must survive grouping`
    );
  }
  // The first and last line numbers must both be recoverable.
  assert.match(r.output, /lines 3-12/);
  assert.match(r.output, /lines 393-402/);
});

test('search compresses substantially rather than passing through', () => {
  const raw = searchHits();
  const r = compress({ output: raw, exitCode: 0, argv: ['rg', '-n', 'getUserById'] });
  assert.ok(r.reductionPct >= 70, `expected real reduction, got ${r.reductionPct}%`);
  assert.ok(r.emittedChars < raw.length);
});

test('search subject facts are fully retained despite reformatting', () => {
  const raw = searchHits();
  const emitted = PARSERS.search.filter(raw, 0, { maxLines: 25 }).emitted;
  const s = subjectRetention(raw, emitted);
  assert.equal(s.hardCoverage, 1, 'every file is still named');
});

test('listing never drops an entry', () => {
  const lines = [];
  for (let d = 0; d < 30; d++) {
    lines.push(`src/mod${d}:`);
    for (let f = 0; f < 6; f++) lines.push(`  file${f}.ts`);
  }
  const raw = lines.join('\n');
  const emitted = PARSERS.listing.filter(raw, 0, { maxLines: 25 }).emitted;
  // A filename IS the content of a listing, so nothing may be dropped.
  for (let d = 0; d < 30; d++) {
    assert.ok(emitted.includes(`src/mod${d}`), `directory src/mod${d} must survive`);
  }
  assert.ok(subjectRetention(raw, emitted).hardCoverage === 1);
});

test('listing passes a flat ls through untouched', () => {
  // `ls -la` has no per-directory structure. The parser must recognise that and
  // decline rather than invent a grouping.
  const raw = 'total 32\ndrwxr-xr-x  build  package.json  src  test';
  assert.equal(PARSERS.listing.filter(raw, 0, { maxLines: 25 }).emitted, raw);
});

test('diff keeps every added and removed line', () => {
  const raw = [
    'diff --git a/src/a.ts b/src/a.ts',
    '--- a/src/a.ts',
    '+++ b/src/a.ts',
    '@@ -10,7 +10,7 @@',
    '-  const x: number = "oops";',
    '+  const x: number = 1;',
  ].join('\n');
  const r = compress({ output: raw, exitCode: 0, argv: ['git', 'diff'] });
  assert.equal(r.parser, 'diff');
  assert.ok(r.output.includes('+  const x: number = 1;'));
  assert.ok(r.output.includes('-  const x: number = "oops";'));
  assert.equal(r.adaptiveDetail.failOpen, false);
});

test('diff is never collapsed to a summary line', () => {
  // The exact regression this parser was added for.
  const raw = [
    'diff --git a/src/a.ts b/src/a.ts',
    '--- a/src/a.ts',
    '+++ b/src/a.ts',
    '@@ -10,7 +10,7 @@',
    '-  const x: number = "oops";',
    '+  const x: number = 1;',
  ].join('\n');
  const r = compress({ output: raw, exitCode: 0, argv: ['git', 'diff'] });
  assert.doesNotMatch(r.output, /passed \(\d+ lines suppressed\)/);
});

test('diff collapses context but never a change line', () => {
  const lines = ['diff --git a/src/a.ts b/src/a.ts', '--- a/src/a.ts', '+++ b/src/a.ts', '@@ -1,60 +1,60 @@'];
  for (let i = 0; i < 50; i++) lines.push(`   const context${i} = ${i};`);
  lines.push('-  const removed = 1;');
  lines.push('+  const added = 2;');
  for (let i = 0; i < 50; i++) lines.push(`   const tail${i} = ${i};`);
  const raw = lines.join('\n');
  const emitted = PARSERS.diff.filter(raw, 0, { maxLines: 25 }).emitted;
  assert.ok(emitted.includes('-  const removed = 1;'));
  assert.ok(emitted.includes('+  const added = 2;'));
  assert.ok(emitted.length < raw.length, 'context should be collapsed');
});

test('status keeps every changed path and drops only advice boilerplate', () => {
  const raw = [
    'On branch main',
    'Your branch is up to date with origin/main.',
    'Changes not staged for commit:',
    '  (use "git add <file>..." to update what will be committed)',
    '        modified:   src/a.ts',
    '        modified:   src/b.ts',
    '        modified:   package.json',
    'Untracked files:',
    '        src/new.ts',
    'no changes added to commit',
  ].join('\n');
  const r = compress({ output: raw, exitCode: 0, argv: ['git', 'status'] });
  assert.equal(r.parser, 'status');
  for (const p of ['src/a.ts', 'src/b.ts', 'package.json', 'src/new.ts']) {
    assert.ok(r.output.includes(p), `${p} must be retained`);
  }
  assert.doesNotMatch(r.output, /use "git add/, 'advice boilerplate may go');
});

test('status long-state rows are not mistaken for porcelain', () => {
  // `        modified:   src/a.ts` satisfies BOTH the porcelain `XY` pattern
  // (the indent plus `mo`) and the long-state pattern. Checking porcelain first
  // sent every real `git status` path into the porcelain bucket, which then took
  // the "already compact" early return and dropped the branch and section lines.
  const raw = [
    'On branch main',
    'Changes not staged for commit:',
    '        modified:   src/a.ts',
    'no changes added to commit',
  ].join('\n');
  const emitted = PARSERS.status.filter(raw, 0, { maxLines: 25 }).emitted;
  assert.ok(emitted.includes('src/a.ts'));
  assert.ok(emitted.includes('On branch main'), 'prose must not be lost to a misroute');
});

// ---------------------------------------------------------------------------
// Regressions found by the end-to-end evidence table, where the parser alone was
// correct and the loss happened AFTER it — in the pipeline stages that consume it.
// ---------------------------------------------------------------------------

test('the raw fallback may not replace reformatted output with less information', () => {
  // `ls -R` exits 0 and carries no error-shaped lines, so its line-survival
  // confidence is low BY DESIGN once the listing parser has grouped it. Acting on
  // that score replaced the grouped output with raw text — and the truncation cap
  // then cut that raw text to 25 lines, so 57 of the 60 directories vanished.
  // A preservation guarantee had become the mechanism of the loss.
  const ls = [];
  for (let d = 0; d < 60; d++) {
    ls.push(`src/mod${d}:`);
    for (let f = 0; f < 8; f++) ls.push(`  file${f}.ts`);
  }
  const r = compress({ output: ls.join('\n'), exitCode: 0, argv: ['ls', '-R'] });
  const missing = [];
  for (let d = 0; d < 60; d++) if (!r.output.includes(`src/mod${d}`)) missing.push(d);
  assert.deepEqual(missing, [], 'every directory must survive the whole pipeline');
  assert.equal(r.subject.hardCoverage, 1);
});

test('a reformatted listing must not be traded for truncated raw text', () => {
  const ls = [];
  for (let d = 0; d < 60; d++) {
    ls.push(`src/mod${d}:`);
    for (let f = 0; f < 8; f++) ls.push(`  file${f}.ts`);
  }
  const raw = ls.join('\n');
  const r = compress({ output: raw, exitCode: 0, argv: ['ls', '-R'] });
  // Whichever way the decision went, the emitted text must not be a head-truncated
  // copy of the raw tree: that is what dropped 57 directories.
  const { truncate } = require('../src/truncate.js');
  const truncated = truncate(raw, { headLines: 12, tailLines: 3 }).emitted;
  assert.notEqual(r.output, truncated, 'emitted must not be the truncated raw fallback');
});

test('every diff change line survives the whole pipeline', () => {
  const diff = ['diff --git a/src/a.ts b/src/a.ts', '--- a/src/a.ts', '+++ b/src/a.ts', '@@ -10,7 +10,7 @@'];
  for (let i = 0; i < 12; i++) diff.push(`-  const removed${i} = "${i}";`, `+  const added${i} = ${i};`);
  const needles = diff.filter((l) => l.startsWith('+') || l.startsWith('-'));
  const r = compress({ output: diff.join('\n'), exitCode: 0, argv: ['git', 'diff'] });
  const missing = needles.filter((n) => !r.output.includes(n));
  assert.deepEqual(missing, [], 'no +/- line may be dropped after the parser returns');
});

test('no reformatting parser may make output larger', () => {
  // Framing (a `3 matches in 2 files` header) can exceed the content it
  // describes on a short input. The agent pays that in tokens and gains nothing.
  const cases = [
    [PARSERS.search, 'src/a.ts:12:  const x = f();\nsrc/b.ts:3:  return f(y);'],
    [PARSERS.listing, 'src:\n  index.ts\nlib:\n  util.ts'],
    [PARSERS.status, 'On branch main\nChanges not staged for commit:\n        modified:   src/a.ts'],
    [PARSERS.diff, 'diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-a\n+b'],
  ];
  for (const [parser, raw] of cases) {
    for (const maxLines of [25, 60, 80]) {
      const out = parser.filter(raw, 0, { maxLines }).emitted;
      assert.ok(
        out.length <= raw.length,
        `${parser.name} grew ${raw.length} -> ${out.length} chars at maxLines=${maxLines}`
      );
    }
  }
});

// ---------------------------------------------------------------------------
// git indents long-format state rows with a literal TAB. The parser required
// exactly eight whitespace characters (`\s{8}` counts one tab as ONE), so every
// real `git status` row fell through to `other`: the grouped form never fired,
// the subject veto measured the reformatted form against facts the label had
// been folded into, and 100-path `git status` shipped as raw text at 0%
// reduction. These tests pin the real output shape end to end.
// ---------------------------------------------------------------------------

function realGitStatus(paths, dirs = []) {
  const rows = ['On branch main', '', 'Changes not staged for commit:'];
  for (const p of paths) rows.push(`\tmodified:   ${p}`);
  if (dirs.length) {
    rows.push('', 'Untracked files:');
    for (const d of dirs) rows.push(`\t${d}`);
  }
  return rows.join('\n');
}

test('status parses git TAB-indented long-format rows into the grouped form', () => {
  // exitCode 0 keeps the causal-context expansion out of the way (it only runs on
  // failure); this test pins the parser's grouped form end to end. Six paths, not
  // three: the pipeline's raw fallback honestly returns output the filter barely
  // shrinks (<10%), and a 3-row status is under that bar by design — pinning the
  // grouping at that size would fight a preservation guarantee, not a bug.
  const paths = ['src/a.ts', 'src/b.ts', 'src/c.ts', 'src/d.ts', 'package.json', 'README.md'];
  const raw = realGitStatus(paths);
  const r = compress({ output: raw, exitCode: 0, argv: ['git', 'status'] });
  assert.equal(r.parser, 'status');
  assert.ok(r.output.includes('modified (6):'), `grouped form must fire, got: ${r.output.slice(0, 200)}`);
  for (const p of paths) {
    assert.ok(r.output.includes(p), `${p} must be retained`);
  }
  assert.ok(r.reductionPct > 0, 'grouping must actually compress, not pass through');
});

test('a small status the grouped form barely shrinks is honestly passed through', () => {
  // The 3-row case: grouping saves ~7%, under the pipeline's raw-fallback bar.
  // The raw text IS the correct emission there — this pins that the fallback
  // fires (rather than emitting a form that lost anything) and loses no path.
  const paths = ['src/a.ts', 'src/b.ts', 'package.json'];
  const raw = realGitStatus(paths);
  const r = compress({ output: raw, exitCode: 0, argv: ['git', 'status'] });
  for (const p of paths) assert.ok(r.output.includes(p), `${p} must survive the fallback`);
});

test('a large tab-indented status keeps every path through the whole pipeline', () => {
  const paths = Array.from({ length: 60 }, (_, i) => `src/app${i}.ts`);
  const dirs = Array.from({ length: 40 }, (_, i) => `new-dir-${i}/`);
  const raw = realGitStatus(paths, dirs);
  const r = compress({ output: raw, exitCode: 1, argv: ['git', 'status'] });
  const missing = [...paths, ...dirs].filter((p) => !r.output.includes(p));
  assert.deepEqual(missing, [], 'no path may be lost to any pipeline stage');
  assert.ok(r.reductionPct > 0, `expected real reduction, got ${r.reductionPct}%`);
  assert.equal(r.subject.silentLoss, false, 'the emitted form must not silently lose facts');
});

test('status still recognises the 8-space form and the unmerged both-modified row', () => {
  const raw = [
    'On branch main',
    'Unmerged paths:',
    '\tboth modified:   c.ts',
    'Changes not staged for commit:',
    '        modified:   src/a.ts',
    '        modified:   src/b.ts',
    '        deleted:    src/gone.ts',
  ].join('\n');
  const emitted = PARSERS.status.filter(raw, 1, { maxLines: 25 }).emitted;
  assert.ok(emitted.includes('c.ts'), 'unmerged row must be grouped, not left in prose');
  for (const p of ['src/a.ts', 'src/b.ts', 'src/gone.ts']) assert.ok(emitted.includes(p));
  assert.ok(emitted.includes('both modified (1):'), `state name must survive: ${emitted}`);
  assert.ok(emitted.includes('deleted (1):'), `the deleted state must be grouped too: ${emitted}`);
});