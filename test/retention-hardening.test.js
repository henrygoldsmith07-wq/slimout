'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { PARSERS } = require('../src/parsers');
const { compressStack } = require('../src/structural');
const { retentionGuarantee, FIELD_DEFS } = require('../src/fields');

// Cross-parser hardening contract:
//   1. remediation clues ("run npm install", "did you mean", doc links) survive
//   2. capping keeps head AND tail — the LAST/root-cause error always survives
//   3. retentionGuarantee finds nothing lost on a realistic vitest failure
//   4. identical stack frames collapse to one ×N line; first/last USER frames
//      and the root exception line are always retained

const { generic, tsc, cargo, maven, gradle, dotnet, javac, vitest } = PARSERS;

test('user preservation rules remain stateless even when configured with g/y flags', () => {
  const { loadPreservationRules } = require('../src/plugins');
  const rules = loadPreservationRules(process.cwd(), {
    preservation: [{ pattern: '^KEEP:', flags: 'gi', reason: 'must keep' }],
  });
  assert.equal(rules.length, 1);
  const re = rules[0].re;
  assert.equal(re.global, false);
  assert.equal(re.sticky, false);
  for (const line of ['KEEP: one', 'KEEP: two', 'KEEP: three']) {
    assert.equal(re.test(line), true, `preservation regex skipped ${line}`);
  }
});


// --- 1. Remediation hints survive everywhere ---------------------------------
test('remediation: generic keeps hint-only lines (no error keyword)', () => {
  const output = ['Error: build failed', 'To resolve this, see https://example.com/fix-docs'].join('\n');
  const { emitted } = generic.filter(output, 1);
  assert.ok(emitted.includes('see https://example.com/fix-docs'), 'generic dropped remediation link');
});

test('remediation: tsc keeps standalone "did you mean" hint line', () => {
  const output = [
    "src/a.ts:5:20 - error TS2551: Property 'foo' does not exist",
    "  Did you mean to write 'food'?",
  ].join('\n');
  const { emitted } = tsc.filter(output, 1);
  assert.ok(emitted.includes("Did you mean"), 'tsc dropped remediation hint');
});

test('remediation: cargo keeps hint line', () => {
  const output = ['error[E0382]: use of moved value', 'hint: run cargo clippy --fix to see suggestions'].join('\n');
  const { emitted } = cargo.filter(output, 1);
  assert.ok(emitted.includes('hint: run cargo clippy'), 'cargo dropped remediation hint');
});

test('remediation: maven keeps "to resolve / run mvn" line', () => {
  const output = ['[ERROR] BUILD FAILURE', '[INFO] To resolve this, run mvn -U clean install'].join('\n');
  const { emitted } = maven.filter(output, 1);
  assert.ok(emitted.includes('run mvn -U clean install'), 'maven dropped remediation hint');
});

test('remediation: gradle keeps "Try:" advice block', () => {
  const output = ['FAILURE: Build failed with an exception.', '* Try:', 'Run with --stacktrace option'].join('\n');
  const { emitted } = gradle.filter(output, 1);
  assert.ok(emitted.includes('Try:'), 'gradle dropped Try: advice');
});

test('remediation: dotnet keeps "Try running ... to resolve" guidance', () => {
  const output = ['Build FAILED.', 'Try running dotnet restore to resolve the missing packages.'].join('\n');
  const { emitted } = dotnet.filter(output, 1);
  assert.ok(emitted.includes('dotnet restore to resolve'), 'dotnet dropped remediation hint');
});

// --- 2. Head+tail capping: final/root-cause errors survive --------------------
function manyThenFinal(n, filler, finale) {
  return [...Array.from({ length: n }, (_, i) => filler(i)), finale].join('\n');
}

test('capping: generic (>40) keeps the final distinct error', () => {
  const res = generic.filter(manyThenFinal(
    60,
    (i) => `Error: transient failure ${i}`,
    'Error: FINAL ROOT CAUSE — database connection refused'
  ), 1);
  assert.ok(res.emitted.includes('FINAL ROOT CAUSE'), 'generic lost the final error under capping');
});

test('capping: tsc keeps the final error beyond 80 diagnostics', () => {
  const res = tsc.filter(manyThenFinal(
    80,
    (i) => `src/f${i}.ts:${i}:1 - error TS2322: boom ${i}`,
    'src/final.ts:99:9 - error TS9999: THE ACTUAL BLOCKER'
  ), 1);
  assert.ok(res.emitted.includes('THE ACTUAL BLOCKER'), 'tsc lost the final error');
});

test('capping: cargo (>MAX_LINES) keeps final error and respects MAX_LINES', () => {
  const res = cargo.filter(manyThenFinal(
    90,
    (i) => `error[E0001]: repeated failure ${i} --> src/lib.rs:${i}:1`,
    'error[E0455]: link failure — FINAL ROOT CAUSE'
  ), 1);
  assert.ok(res.emitted.split('\n').length <= cargo.MAX_LINES, 'cargo emit exceeds MAX_LINES');
  assert.ok(res.emitted.includes('FINAL ROOT CAUSE'), 'cargo lost the final error under capping');
});

test('capping: maven (>MAX_LINES) keeps the Caused-by root chain', () => {
  const res = maven.filter(manyThenFinal(
    120,
    (i) => `[ERROR] Compilation failure in module-${i}`,
    'Caused by: com.example.RootCauseException: the real problem'
  ), 1);
  assert.ok(res.lines <= maven.MAX_LINES, 'maven emit exceeds MAX_LINES');
  assert.ok(res.emitted.includes('Caused by: com.example.RootCauseException'), 'maven lost the Caused-by chain');
});

test('capping: gradle (>MAX_LINES) keeps the trailing root cause', () => {
  const res = gradle.filter(manyThenFinal(
    120,
    (i) => `Task :module${i}:test FAILED`,
    'Caused by: org.gradle.api.GradleException: root cause at the very end'
  ), 1);
  assert.ok(res.lines <= gradle.MAX_LINES, 'gradle emit exceeds MAX_LINES');
  assert.ok(res.emitted.includes('root cause at the very end'), 'gradle lost the trailing root cause');
});

test('capping: dotnet (>MAX_LINES) keeps the last CS diagnostic', () => {
  const res = dotnet.filter(manyThenFinal(
    100,
    (i) => `Mod${i}.cs(1,1): error CS1002: ; expected`,
    'C:\\src\\Final\\Last.cs(99,9): error CS9000: the actual blocker'
  ), 1);
  assert.ok(res.lines <= dotnet.MAX_LINES, 'dotnet emit exceeds MAX_LINES');
  assert.ok(res.emitted.includes('the actual blocker'), 'dotnet lost the final diagnostic');
});

test('capping: javac (>MAX_LINES) keeps the last diagnostic and summary', () => {
  const res = javac.filter(manyThenFinal(
    150,
    (i) => `Gen${i}.java:${i + 1}: error: boom ${i}`,
    'Zed.java:500: error: cannot find symbol — FINAL ERROR'
  ), 1);
  assert.ok(res.lines <= javac.MAX_LINES, 'javac emit exceeds MAX_LINES');
  assert.ok(res.emitted.includes('FINAL ERROR'), 'javac lost the final diagnostic');
});

// --- 3. retentionGuarantee ------------------------------------------------------
const VITEST_FAIL_FIXTURE = [
  'FAIL src/services/user.test.ts > getUser > returns the profile',
  'AssertionError: expected 1 to equal 2',
  '',
  'Expected: 2',
  'Received: 1',
  ' ❯ src/services/user.test.ts:12:28',
  '     at getUser (src/services/user.ts:30:10)',
  ' Tests  1 failed',
].join('\n');

test('retentionGuarantee: nothing measurable is lost filtering a vitest failure', () => {
  const { emitted } = vitest.filter(VITEST_FAIL_FIXTURE, 1);
  const { missing } = retentionGuarantee(VITEST_FAIL_FIXTURE, emitted);
  assert.deepEqual(missing, [], `filter lost field instances: ${JSON.stringify(missing)}`);
});

test('retentionGuarantee: actually detects loss (not vacuously green)', () => {
  const { missing } = retentionGuarantee(VITEST_FAIL_FIXTURE, 'FAIL src/services/user.test.ts');
  assert.ok(missing.length > 0, 'guarantee found nothing wrong with a lossy emit');
  assert.ok(missing.some((m) => m.field === 'expected_value'));
  assert.ok(missing.every((m) => typeof m.field === 'string' && typeof m.value === 'string'));
});

test('retentionGuarantee: covers VS-style positional refs and UNC paths', () => {
  const raw = [
    'Program.cs(12,34): error CS1002: ; expected',
    '\\\\server\\share\\a.ts:9:1: error TS2307: Cannot find module',
  ].join('\n');
  const fields = {};
  for (const def of FIELD_DEFS) fields[def.id] = def.extract(raw);
  assert.deepEqual(fields.positional_ref, ['Program.cs(12,34)']);
  assert.ok(fields.path.some((p) => p.replace(/^\s+/, '').startsWith('\\\\server\\share')), `UNC path missed: ${JSON.stringify(fields.path)}`);
  assert.ok(fields.line_number.includes(':9:1'));
});

// --- 4. Stack compression guarantees --------------------------------------------
test('compressStack: identical repeated frames collapse to one ×N line', () => {
  const out = compressStack([
    'TypeError: runaway recursion',
    '    at loop (rec.js:3:5)',
    '    at loop (rec.js:3:5)',
    '    at loop (rec.js:3:5)',
    '    at loop (rec.js:3:5)',
    '    at main (app.js:1:1)',
  ]);
  const recLines = out.filter((l) => l.includes('rec.js:3:5'));
  assert.equal(recLines.length, 1, `expected one collapsed line, got ${JSON.stringify(recLines)}`);
  assert.match(recLines[0], /×4$/);
});

test('compressStack: extended internal families collapse with counts', () => {
  const out = compressStack([
    'Error: x',
    '    at node:internal/modules/cjs/loader:1024:15',
    '    at Runner.run (node_modules/mocha/lib/runner.js:9:3)',
    '    at jdk.internal.reflect.DirectMethodHandleAccessor.invoke(DirectMethodHandleAccessor.java:103)',
    '    at org.apache.maven.surefire.booter.ForkedBooter.invoke(ForkedBooter.java:208)',
    '    at user.code (src/app.ts:7:3)',
  ]);
  const markers = out.filter((l) => l.includes('omitted'));
  assert.equal(markers.length, 1);
  assert.match(markers[0], /… 4 internal frame\(s\) omitted …/);
  assert.ok(out.some((l) => l.includes('src/app.ts:7:3')), 'lost the surviving user frame');
  assert.ok(!out.some((l) => /surefire|mocha\/lib|jdk\.internal/.test(l)), 'raw internal frame leaked');
});

test('compressStack: Spring/AOP and .NET framework frames collapse; user frames survive', () => {
  const java = compressStack([
    'java.lang.RuntimeException: boom',
    '\tat com.example.Service.run(Service.java:12)',
    '\tat org.springframework.aop.framework.CglibAopProxy.intercept(CglibAopProxy.java:679)',
    '\tat org.aspectj.weaver.MethodWeaver.invokeMethod(MethodWeaver.java:225)',
    '\tat com.example.App.main(App.java:8)',
  ]);
  assert.ok(java.some((l) => l.includes('com.example.Service.run')), 'lost FIRST user frame');
  assert.ok(java.some((l) => l.includes('com.example.App.main')), 'lost LAST user frame');
  assert.ok(java.some((l) => l.includes('omitted')), 'framework frames not counted');
  assert.ok(!java.some((l) => /org\.springframework|org\.aspectj/.test(l)), 'Spring/AOP frame leaked');

  const netfx = compressStack([
    'System.NullReferenceException: Object reference not set to an instance.',
    '   at MyApp.Core.Engine.Run() in C:\\src\\Engine.cs:line 88',
    '   at System.RuntimeMethodHandle.InvokeMethod(RuntimeMethodHandle.cs:1)',
    '   at Microsoft.Extensions.DependencyInjection.ActivatorUtilities.CreateInstance(ActivatorUtilities.cs:2)',
    '   at MyApp.Program.Main(String[] args) in C:\\src\\Program.cs:line 18',
  ]);
  assert.ok(netfx.some((l) => l.includes('MyApp.Core.Engine.Run')), 'lost FIRST .NET user frame');
  assert.ok(netfx.some((l) => l.includes('MyApp.Program.Main')), 'lost LAST .NET user frame');
  assert.ok(!netfx.some((l) => /\bat System\.|\bat Microsoft\./.test(l)), '.NET framework frame leaked');
});

test('compressStack: root exception line always retained', () => {
  const out = compressStack([
    'java.lang.IllegalStateException: cannot proceed',
    '    at node:internal/process/task_queues:95:5',
    '    at node_modules/vitest/dist/runner.js:1:1',
  ]);
  assert.ok(out.some((l) => l.startsWith('java.lang.IllegalStateException')));
  assert.ok(out.some((l) => l.includes('omitted')));
});

test('compressStack: first and last user frame retained amid internal runs', () => {
  const out = compressStack([
    '    at node_modules/left-pad/index.js:1:1',
    '    at userFirst (a.js:1:1)',
    '    at node:internal/x:1:1',
    '    at node_modules/mocha/lib/runnable.js:2:2',
    '    at userLast (b.js:2:2)',
    '    at node_modules/right-pad/index.js:3:3',
  ]);
  assert.ok(out.some((l) => l.includes('userFirst')), 'lost first user frame');
  assert.ok(out.some((l) => l.includes('userLast')), 'lost last user frame');
});

// --- 5. Near-duplicate collapsing must not eat failed test names -------------
// Regression: collapseRuns normalizes digits to fold numeric noise (ports,
// timestamps, frame offsets) into "xN~" runs. That rule also folded
// "case 10"/"case 20"/"case 30" -- three DIFFERENT tests -- into a single run,
// so benchmark/retention-fields.js measured failed_test_name at 68% against a
// 95% floor. Test identities are exempt now; genuine noise still collapses.
const { collapseRuns } = require('../src/structural');
const { scoreLine } = require('../src/prioritize');
const ESC = String.fromCharCode(27);

test('collapse: distinct failed test names differing only in digits all survive', () => {
  const lines = [10, 20, 30, 40].map((n) => `FAIL src/a.test.ts > case ${n}`);
  const out = collapseRuns(lines).join('\n');
  for (const n of [10, 20, 30, 40]) {
    assert.ok(out.includes(`case ${n}`), `collapseRuns dropped failed test "case ${n}"`);
  }
  assert.ok(!out.includes('~'), 'test identities must not be folded into a ~ run');
});

test('collapse: colourized FAIL lines are exempt too', () => {
  const lines = [10, 20, 30, 40].map((n) => `${ESC}[33mFAIL src/a.test.ts > case ${n}${ESC}[0m`);
  const out = collapseRuns(lines).join('\n');
  for (const n of [10, 20, 30, 40]) {
    assert.ok(out.includes(`case ${n}`), `collapseRuns dropped coloured failed test "case ${n}"`);
  }
});

test('collapse: genuine numeric noise still folds into a run', () => {
  const lines = [5001, 5002, 5003, 5004].map((p) => `connect ECONNREFUSED 127.0.0.1:${p}`);
  const out = collapseRuns(lines);
  assert.ok(out.length < lines.length, 'numeric noise should still collapse');
  assert.ok(out.join('\n').includes('~'), 'expected a ~ run marker for noise');
});

// --- 6. Line scoring must see through ANSI ----------------------------------
// Regression: scoreLine matched on the raw line, so anchored rules missed
// colourized output and a FAIL header scored noise (0) instead of fail (90).
// capHeadTail ranks by that score when it must drop lines, so the most
// important line in a failing log was the first evicted -- but only when the
// runner emitted colour, which is the default on most CI providers.
test('score: a colourized FAIL header scores the same as a plain one', () => {
  const plain = scoreLine('FAIL src/a.test.ts > case 20');
  const coloured = scoreLine(`${ESC}[33mFAIL src/a.test.ts > case 20`);
  assert.equal(coloured, plain, 'ANSI must not change a line score');
  assert.ok(coloured >= 90, `expected fail-severity score, got ${coloured}`);
});

test('score: colour does not promote ordinary lines', () => {
  assert.equal(scoreLine(`${ESC}[32msome ordinary line${ESC}[0m`), scoreLine('some ordinary line'));
});
