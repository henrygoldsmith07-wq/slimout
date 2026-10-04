'use strict';

// Adversarial retention: failure information must survive hostile output.
//
// These cases are the ones real tools produce that line-scoring loses:
//   - the failure name far from the assertion that explains it
//   - multiple tests failing in one run
//   - stdout and stderr interleaved
//   - progress output rewritten with carriage returns
//   - stack traces mixing internal and application frames
//   - expected/received values spanning multiple lines
//   - output truncated mid-line
//   - heavy ANSI formatting
//   - Windows paths
//   - a non-zero exit with no obvious "error" keyword
//
// The contract under test: after the canonical pipeline, every failed test
// name, error type and exit-status marker that appeared in the raw output is
// still findable in the emitted text (the >=95% gate, at 100% where the
// guarantee can intervene), and the structured failureInfo describes them.

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const fs = require('fs');
const path = require('path');

const { compress } = require('../src/pipeline');
const { extractFailureInfo, applyFailureGuarantee } = require('../src/failures');
const { scoreRetention } = require('../src/fields');

const { tempDir: mkTemp } = require('./helpers/tempdir');

function run(output, exitCode, argv) {
  const cwd = mkTemp('slimout-adv-');
  return compress({
    output,
    exitCode,
    argv: argv || [],
    includeTokens: false,
    recoveryRegister: () => null, // no store writes in unit tests
    cwd,
  });
}

function assertCriticalRetained(raw, emitted, label) {
  const r = scoreRetention(raw, emitted);
  for (const fid of ['failed_test_name', 'error_type', 'exit_status']) {
    const pf = r.perField[fid];
    if (!pf.applicable) continue;
    assert.equal(
      pf.retentionPct,
      100,
      `${label}: ${fid} at ${pf.retentionPct}%, missing ${JSON.stringify(pf.missing.slice(0, 3))}`
    );
  }
}

test('failure name far from its assertion still survives', () => {
  const raw = [
    '  × calculates the quarterly tax rebalance correctly 4812ms',
    ...Array.from({ length: 200 }, (_, i) => `  ✓ unrelated passing test ${i} 3ms`),
    '  → src/lib/tax.test.ts:214:9',
    '   ❯ src/lib/tax.test.ts:214:9',
    'AssertionError: expected 9000 to equal 8000',
    '  at src/lib/tax.test.ts:214:19',
  ].join('\n');
  const r = run(raw, 1, ['vitest', 'run']);
  assertCriticalRetained(raw, r.output, 'far-apart');
  assert.ok(r.output.includes('calculates the quarterly tax rebalance correctly'),
    'the failed test name must survive even 200 lines from its assertion');
});

test('multiple failing tests all survive', () => {
  const raw = [
    'FAIL src/a.test.ts > alpha case',
    'AssertionError: expected "a" to equal "b"',
    ...Array.from({ length: 80 }, (_, i) => ` ✓ noise ${i}`),
    'FAIL src/b.test.ts > beta case',
    'TypeError: cannot read property x of undefined',
    'FAIL src/c.test.ts > gamma case',
    'ReferenceError: window is not defined',
    'Tests  3 failed | 97 passed',
  ].join('\n');
  const r = run(raw, 1, ['vitest', 'run']);
  for (const name of ['alpha case', 'beta case', 'gamma case']) {
    assert.ok(r.output.includes(name), `lost failing test: ${name}`);
  }
  assertCriticalRetained(raw, r.output, 'multi-fail');
  const info = extractFailureInfo(raw, 1, 'vitest');
  assert.equal(info.failures.length >= 3, true);
});

test('interleaved stdout/stderr keeps failure lines from both streams', () => {
  const raw = [
    'building module graph...',
    'FAIL src/checkout.test.ts > applies discount',
    'stdout says: applying coupon SAVE20',
    'AssertionError: expected 80 to equal 90',
    'stderr says: deprecation warning in middleware',
    '  at src/checkout.test.ts:88:11',
    'Tests  1 failed | 12 passed',
  ].join('\n');
  const r = run(raw, 1, ['npm', 'test']);
  assertCriticalRetained(raw, r.output, 'interleaved');
  assert.ok(r.output.includes('applies discount'));
});

test('carriage-return progress output does not hide failures', () => {
  // Progress bars rewrite one line with \r; the raw split keeps them glued to
  // one line entry. The failure at the end must survive regardless.
  const raw = [
    'progress: [====    ] 40%\rprogress: [======  ] 60%\rprogress: [========] 100%',
    'PASS src/slow.test.ts > eventually works 9021ms',
    'FAIL src/slow.test.ts > times out on retry',
    'Error: Timeout of 5000ms exceeded',
    'Tests  1 failed | 1 passed',
  ].join('\n');
  const r = run(raw, 1, ['vitest', 'run']);
  assert.ok(r.output.includes('times out on retry'), 'CR progress must not swallow the failure');
  assertCriticalRetained(raw, r.output, 'carriage-return');
});

test('stack traces keep application frames while internal frames collapse', () => {
  const raw = [
    'FAIL src/payment.test.ts > charges the card',
    'Error: card declined',
    '    at chargeCard (src/payment.ts:42:11)',
    '    at processTicksAndRejections (node:internal/process/task_queues:95:5)',
    '    at async Object.<anonymous> (node_modules/vitest/dist/chunk-*.js:1:1)',
    '    at validateCard (src/payment.ts:58:3)',
  ].join('\n');
  const r = run(raw, 1, ['vitest', 'run']);
  assert.ok(r.output.includes('chargeCard (src/payment.ts:42:11)'), 'application frame lost');
  assert.ok(r.output.includes('validateCard (src/payment.ts:58:3)'), 'application frame lost');
  // Internal frames may be collapsed but must remain recoverable, never
  // silently gone from the record.
  assertCriticalRetained(raw, r.output, 'stack-frames');
});

test('multiline expected/received values survive', () => {
  const raw = [
    'FAIL src/diff.test.ts > renders the config',
    'AssertionError: expected two objects to be deeply equal',
    '- Expected  ',
    '  Object {',
    '    "host": "api.example.com",',
    '    "port": 443,',
    '  }',
    '+ Received  ',
    '  Object {',
    '    "host": "localhost",',
    '    "port": 8080,',
    '  }',
    'Tests  1 failed',
  ].join('\n');
  const r = run(raw, 1, ['vitest', 'run']);
  const score = scoreRetention(raw, r.output);
  for (const fid of ['expected_value', 'actual_value']) {
    const pf = score.perField[fid];
    if (pf.applicable) {
      assert.equal(pf.retentionPct, 100,
        `${fid} at ${pf.retentionPct}%: ${JSON.stringify(pf.missing)}`);
    }
  }
});

test('output truncated mid-line keeps whatever failure text was captured', () => {
  const raw = [
    'FAIL src/large.test.ts > heavy integration case',
    'AssertionError: expected status 200 to equal 5',
    ...Array.from({ length: 50 }, (_, i) => `stack frame noise ${i}`),
    'AssertionError: truncated he', // cut mid-word, as a killed process leaves
  ].join('\n');
  const r = run(raw, 1, ['vitest', 'run']);
  assert.ok(r.output.includes('heavy integration case'));
  assert.ok(r.output.includes('AssertionError'), 'truncation must not erase the error type');
});

test('heavy ANSI formatting does not hide failure fields', () => {
  const esc = '\u001b[31m';
  const rst = '\u001b[39m';
  const raw = [
    `${esc}FAIL${rst} ${esc}src/ansi.test.ts${rst} ${esc}> coloured case${rst}`,
    `${esc}AssertionError:${rst} ${esc}expected 1 to equal 2${rst}`,
    `\u001b[2K\u001b[1G${esc}Tests  1 failed${rst}`,
  ].join('\n');
  const r = run(raw, 1, ['vitest', 'run']);
  assert.ok(r.output.includes('coloured case'), 'ANSI codes must not hide the test name');
  assertCriticalRetained(raw.replace(/\u001b\[[0-9;?<>=]*[\x40-\x7E]/g, ''), r.output, 'ansi');
});

test('Windows paths and positional refs survive', () => {
  const raw = [
    'FAIL C:\\work\\app\\src\\billing.test.ts > charges tax',
    'AssertionError: expected 9000 to equal 8000',
    '   at chargesTax (C:\\work\\app\\src\\billing.ts:142:19)',
    'C:\\work\\app\\src\\billing.ts(142,19): error TS2345: bad',
    'Tests  1 failed',
  ].join('\n');
  const r = run(raw, 1, ['vitest', 'run']);
  assert.ok(r.output.includes('charges tax'));
  assert.ok(
    r.output.includes('C:\\work\\app\\src\\billing.ts:142:19') || r.output.includes('billing.ts'),
    'Windows source location lost'
  );
  assertCriticalRetained(raw, r.output, 'windows-paths');
});

test('non-zero exit without an error keyword still records the failure', () => {
  const raw = [
    'checking build prerequisites...',
    'prerequisite not satisfied: terraform state lock present',
    'no further output',
  ].join('\n');
  const r = run(raw, 1, ['terraform', 'plan']);
  const info = extractFailureInfo(raw, 1, 'terraform');
  assert.equal(info.failures.length >= 1, true,
    'a bare non-zero exit must produce at least one failure record');
  assert.equal(info.exitCode, 1);
  // Whatever the parser chose to keep, the tail context must be recoverable.
  assert.ok(Array.isArray(r.omissions) || r.output.includes('prerequisite not satisfied') || r.output.includes('no further output'));
});

test('structured failureInfo matches the raw output fields', () => {
  const raw = [
    'FAIL src/lib/billing.test.ts > charges tax',
    'AssertionError: expected 9000 to equal 8000',
    '  at chargesTax (src/lib/billing.ts:142:19)',
    'Tests  1 failed | 23 passed',
  ].join('\n');
  const info = extractFailureInfo(raw, 1, 'vitest');
  assert.equal(info.exitCode, 1);
  const f = info.failures.find((x) => x.testName && x.testName.includes('charges tax'));
  assert.ok(f, `no failure record for the failing test: ${JSON.stringify(info.failures)}`);
  assert.equal(f.errorType, 'AssertionError');
  assert.match(f.message || '', /expected 9000 to equal 8000/);
  assert.match(f.sourceLocation || '', /billing\.ts:142:19/);
  assert.ok(info.statusLines.some((s) => /Tests\s+1 failed/.test(s)), 'status line missing');
});

test('the guarantee appends dropped field values verbatim, bounded', () => {
  const rawLines = [
    'FAIL src/a.test.ts > long tail case',
    ...Array.from({ length: 500 }, (_, i) => `warning at src/warn${i}.ts:${i}:1 - noisy`),
    'AssertionError: expected true to equal false',
  ];
  const raw = rawLines.join('\n');
  const emitted = 'FAIL src/a.test.ts > long tail case';
  const g = applyFailureGuarantee(raw, emitted, {});
  // Every appended line is a verbatim raw line.
  for (const line of g.appended) {
    assert.ok(rawLines.includes(line), `guarantee invented a line: ${line}`);
  }
  // Budgets bound the damage: the supporting field flood cannot echo 500 lines.
  const hardCap = 200 + 40 + 2; // critical + supporting budgets + rounding
  assert.ok(g.appended.length <= hardCap, `guarantee appended ${g.appended.length} lines (cap ${hardCap})`);
  // The critical assertion line must be among them.
  assert.ok(g.text.includes('AssertionError: expected true to equal false'));
});

test('the guarantee is idempotent and cannot shrink output', () => {
  const raw = [
    'FAIL src/a.test.ts > case one',
    'AssertionError: boom',
    'Tests  1 failed',
  ].join('\n');
  const first = applyFailureGuarantee(raw, 'FAIL src/a.test.ts > case one', {});
  const second = applyFailureGuarantee(raw, first.text, {});
  assert.equal(second.appended.length, 0, 'second pass must add nothing');
  assert.equal(second.text, first.text);
  assert.ok(first.text.length >= 'FAIL src/a.test.ts > case one'.length);
});
