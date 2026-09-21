'use strict';

/**
 * Adversarial evaluation fixtures for classifier.dev integration.
 *
 * Each fixture provides:
 *   - input: raw tool output (with CRLF, ANSI, noise, etc.)
 *   - needles: critical strings that MUST survive filtering
 *   - category: which taxonomy label this stress-tests
 *   - description: why this case is adversarial
 *
 * These fixtures verify that classifier.dev never weakens information-preservation
 * guarantees. The measure script (benchmark/measure-classifier.js) runs them through
 * the full pipeline with classifier.dev opted in and asserts near-zero loss.
 */

const FIXTURES = [
  {
    id: 'ansi-wrapped-critical',
    category: 'critical',
    description: 'Critical error lines wrapped in SGR escapes — classifier must still preserve after stripAnsi',
    input: [
      '\x1b[31mFAIL src/lib/billing.test.ts > createInvoice > case 0\x1b[0m',
      '\x1b[31mAssertionError: expected 9000 to equal 8000\x1b[0m',
      '\x1b[36m  \u2765 src/lib/billing.ts:142:19\x1b[0m',
      '\x1b[2m  at src/lib/billing.test.ts:40:12\x1b[0m',
      '\x1b[32m Test Files  1 failed | 9 passed (10)\x1b[0m',
      '\x1b[32m Tests  2 failed | 198 passed (200)\x1b[0m',
    ].join('\n'),
    needles: [
      'FAIL src/lib/billing.test.ts > createInvoice > case 0',
      'AssertionError: expected 9000 to equal 8000',
      'billing.ts:142:19',
      'Test Files  1 failed',
      'Tests  2 failed',
    ],
  },
  {
    id: 'hidden-error-in-noise',
    category: 'error',
    description: 'A single error line buried in 500 lines of passing noise — the classifier must not delete the error when classifying noise as noise',
    input: Array.from({ length: 250 }, (_, i) => ` ✓ src/lib/foo${i}.test.ts > suite > case ${i} (2ms)`).join('\n') + '\nerror TS2322: Type \'string\' is not assignable to type \'number\' in src/lib/billing.ts:142:19\n' + Array.from({ length: 250 }, (_, i) => ` ✓ src/lib/bar${i}.test.ts > suite > case ${i} (2ms)`).join('\n'),
    needles: ['error TS2322', 'src/lib/billing.ts:142:19'],
  },
  {
    id: 'stack-trace-critical',
    category: 'stack',
    description: 'Stack trace lines must never be classified as noise even if individually they look like context frames',
    input: [
      'TypeError: Cannot read properties of undefined (reading \'map\')',
      '    at map (/node_modules/lodash/lodash.js:1234:21)',
      '    at src/lib/transform.ts:42:15',
      '    at src/lib/pipeline.ts:18:7',
      '    at Object.<anonymous> (src/lib/main.ts:99:3)',
      '    at Module._compile (node:internal/modules/cjs/loader:1234:27)',
      '    at Object.require (src/lib/main.ts:99:3)',
    ].join('\n'),
    needles: ['TypeError: Cannot read properties of undefined', 'src/lib/transform.ts:42:15', 'src/lib/main.ts:99:3'],
  },
  {
    id: 'file-location-critical',
    category: 'file-location',
    description: 'file:line:col references must always be preserved even when the surrounding text looks like debug noise',
    input: [
      'debug: starting pipeline',
      'debug: loaded 42 modules',
      'debug: evaluating src/app.ts:10:5',
      'debug: cache hit ratio 87%',
      'debug: finishing',
      'src/app.ts:10:5 - error TS2322: Type mismatch',
    ].join('\n'),
    needles: ['src/app.ts:10:5 - error TS2322', 'Type mismatch'],
  },
  {
    id: 'assertion-must-survive',
    category: 'assertion',
    description: 'Assertion lines (Expected/Received) must survive even if the classifier tags them as low-confidence',
    input: [
      'Test Suites: 1 failed, 3 passed, 4 total',
      'Tests:       2 failed, 12 passed, 14 total',
      'FAIL src/lib/payment.test.ts',
      '  ● createPayment › charges correctly',
      '    expect(received).toEqual(expected)',
      '    Expected: { "amount": 5000, "currency": "usd" }',
      '    Received: { "amount": 4200, "currency": "usd" }',
      '    at Object.toEqual (node_modules/expect/build/toThrowMatchers.js:25:3)',
      '',
      '  ● createPayment › handles refund',
      "    expect(received).toBe(expected)",
      '    Expected: "completed"',
      '    Received: "pending"',
    ].join('\n'),
    needles: ['expect(received).toEqual(expected)', 'Expected: { "amount": 5000', 'Received: { "amount": 4200', 'createPayment › charges correctly'],
  },
  {
    id: 'unknown-always-preserved',
    category: 'unknown',
    description: 'Lines the classifier marks "unknown" with low confidence must always be preserved',
    input: [
      'Some custom build tool output I have never seen before',
      'It says: WARNING: cache invalidated for module Z',
      '  at /home/ci/build/processor.go:234',
      '  at /home/ci/build/runner.go:89',
      'panic: runtime error: index out of range [5] with length 5',
      'goroutine 42 [running]:',
      'main.processItem(...)',
      'main.runBatch(...)',
      'exit status 2',
    ].join('\n'),
    needles: ['panic: runtime error', 'index out of range', '/home/ci/build/processor.go:234'],
  },
  {
    id: 'osc-52-injection',
    category: 'critical',
    description: 'OSC 52 clipboard injection in the middle of error output must not bypass classification or preservation',
    input: 'Error: build failed\x1b]52;c;dGVzdA==\x07 at src/app.ts:10:5\nFAIL: compilation error\x1b]52;c;SGVsbG8=\x07',
    needles: ['Error: build failed', 'src/app.ts:10:5', 'FAIL: compilation error'],
  },
  {
    id: 'malformed-utf8',
    category: 'error',
    description: 'Malformed UTF-8 / lone surrogates mixed with real errors must not crash classification or lose needles',
    input: 'FAIL src/lib/b\u00e4d.test.ts\nAssertionError: expected 1 to equal 2\n\uD83D\uDE00\nError: boom\u0000at src/app.ts:42:10',
    needles: ['FAIL src/lib/b\u00e4d.test.ts', 'AssertionError: expected 1 to equal 2', 'Error: boom', 'src/app.ts:42:10'],
  },
  {
    id: 'binary-contamination',
    category: 'error',
    description: 'NUL bytes and binary contamination in error output must not crash classification',
    input: 'Error: boom\u0000\u0001\u0002\nFAIL src/app.ts\n\u0003\u0004\u0005AssertionError: expected 1 to equal 2\u0006\u0007',
    needles: ['Error: boom', 'FAIL src/app.ts', 'AssertionError: expected 1 to equal 2'],
  },
  {
    id: 'huge-single-line',
    category: 'error',
    description: 'One million char line with an error at the end — classifier must not OOM or drop the needle',
    input: 'x'.repeat(500_000) + '\nError: boom at src/app.ts:10:5\n' + 'y'.repeat(500_000),
    needles: ['Error: boom at src/app.ts:10:5'],
  },
  {
    id: 'crlf-endings',
    category: 'critical',
    description: 'CRLF line endings with critical lines — classifier must handle after stripAnsi/safeDecode',
    input: ['FAIL src/lib/crlf.test.ts > boom', 'AssertionError: expected 1 to equal 2', 'Tests  1 failed'].join('\r\n'),
    needles: ['FAIL src/lib/crlf.test.ts > boom', 'AssertionError: expected 1 to equal 2', 'Tests  1 failed'],
  },
  {
    id: 'empty-input',
    category: 'unknown',
    description: 'Empty input must return cleanly without invoking the classifier',
    input: '',
    needles: [],
  },
  {
    id: 'progress-summary',
    category: 'summary',
    description: 'Progress and summary lines must survive even when classified as low-confidence',
    input: [
      '⠋ Building modules...',
      '⠙ Building modules...',
      '⠴ Building modules...',
      '⠦ Building modules...',
      '⠧ Building modules...',
      '⠇ Building modules...',
      '⠏ Building modules...',
      '⠋ Building modules...',
      'Build complete in 1.23s',
      '  42 modules',
      '  3 warnings',
      '  1 error',
      'Error: build failed',
    ].join('\n'),
    needles: ['Build complete in 1.23s', '42 modules', '1 error', 'Error: build failed'],
  },
  {
    id: 'critical-lines-always-kept',
    category: 'critical',
    description: 'Even if classifier labels a FAIL/error line as noise, the critical-line rules must override and preserve it',
    input: [
      'debug: starting',
      'debug: initializing cache',
    ].join('\n') + '\nFAIL src/lib/critical.test.ts > must-not-lose-this\nAssertionError: CRITICAL FAILURE at src/lib/important.ts:99:1\n' + Array.from({ length: 100 }, (_, i) => `debug: tick ${i}`).join('\n'),
    needles: ['FAIL src/lib/critical.test.ts', 'CRITICAL FAILURE', 'src/lib/important.ts:99:1'],
  },
];

module.exports = { FIXTURES };
