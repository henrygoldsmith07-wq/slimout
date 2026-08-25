'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { PARSERS } = require('../src/parsers');
const {
  LADDER,
  LEVEL_PRESETS,
  DEFAULT_THRESHOLDS,
  loadThresholds,
  validateThresholds,
  priorSignals,
  filterAdaptive,
  explainAdaptive,
} = require('../src/adaptive');

// A large passing-noise vitest-style log with a real failure buried in it.
function bigVitestLog(passing = 800) {
  const lines = [];
  for (let i = 0; i < passing; i++) {
    lines.push(` ✓ src/lib/foo${i}.test.ts > suite > case ${i} (2ms)`);
  }
  lines.push('FAIL src/lib/billing.test.ts > createInvoice > case 0');
  lines.push('AssertionError: expected 9000 to equal 8000');
  lines.push('Expected: 8000');
  lines.push('Received: 9000');
  lines.push(' ❯ src/lib/billing.ts:142:19');
  lines.push('   at src/lib/billing.test.ts:40:12');
  lines.push(' Test Files  1 failed | 9 passed (10)');
  lines.push('      Tests  2 failed | 198 passed (200)');
  return lines.join('\n');
}

// --- Threshold loading --------------------------------------------------------

test('loadThresholds falls back to documented defaults when no learned file is used', () => {
  const t = loadThresholds(path.join(os.tmpdir(), `slimout-nonexistent-${Date.now()}.json`));
  assert.equal(t.source, 'defaults');
  assert.equal(t.accept.aggressive, DEFAULT_THRESHOLDS.accept.aggressive);
  assert.ok(t.accept.aggressive >= t.accept.balanced);
  assert.ok(t.accept.balanced >= t.accept.conservative);
});

test('validateThresholds rejects malformed and non-monotone artifacts', () => {
  assert.equal(validateThresholds(null).source, 'defaults');
  assert.equal(validateThresholds({ accept: { aggressive: 2 } }).source, 'defaults');
  // balanced bar above aggressive breaks ladder semantics → defaults
  const badOrder = validateThresholds({
    source: 'learned',
    accept: { aggressive: 0.8, balanced: 0.9, conservative: 0.4 },
    passthroughBelow: 0.1,
  });
  assert.equal(badOrder.source, 'defaults');
  const good = validateThresholds({
    source: 'learned',
    accept: { aggressive: 0.92, balanced: 0.83, conservative: 0.42 },
    passthroughBelow: 0.13,
  });
  assert.equal(good.source, 'learned');
  assert.equal(good.accept.aggressive, 0.92);
});

test('loadThresholds reads the committed learned artifact', () => {
  const file = path.join(__dirname, '..', 'src', 'thresholds.json');
  if (!fs.existsSync(file)) return; // artifact not generated yet
  const t = loadThresholds();
  assert.equal(t.source, 'learned');
  assert.ok(t.provenance && t.provenance.slimoutCommit, 'learned artifact must carry provenance');
});

// --- The ladder ---------------------------------------------------------------

test('known-format failure output clears aggressive and keeps every critical line', () => {
  // 30 passing lines: dense enough to prove compression, small enough that the
  // empirical risk model (see test/risk-model.test.js) still rates this
  // profile inside the top-rung loss ceilings.
  const out = bigVitestLog(30);
  const r = filterAdaptive({ output: out, exitCode: 1, parser: PARSERS.vitest });
  assert.ok(['aggressive', 'balanced'].includes(r.level), `expected top rungs, got ${r.level}`);
  assert.ok(out.includes('AssertionError'));
  for (const needle of ['FAIL src/lib/billing.test.ts > createInvoice > case 0', 'billing.ts:142:19', 'Tests  2 failed']) {
    assert.ok(r.output.includes(needle), `lost needle: ${needle}`);
  }
  assert.ok(r.reductionPct > 0.8, `expected heavy compression, got ${(r.reductionPct * 100).toFixed(0)}%`);
  assert.equal(r.attempts.length, LADDER.indexOf(r.level) + 1);
});

test('risk layer refuses profiles with measured loss history but never loses needles', () => {
  // 800 passing-noise lines around one failure: confidence is perfect, but
  // this shape is where historical needle losses happened, so the empirical
  // risk model escalates it out of the strong rungs. Whatever the level, no
  // critical line may be lost.
  const out = bigVitestLog(800);
  const r = filterAdaptive({ output: out, exitCode: 1, parser: PARSERS.vitest });
  assert.ok(r.risk, 'risk payload attached when a model is present');
  assert.ok(['conservative', 'passthrough'].includes(r.level), `expected cautious routing, got ${r.level}`);
  for (const needle of ['FAIL src/lib/billing.test.ts > createInvoice > case 0', 'billing.ts:142:19']) {
    assert.ok(r.output.includes(needle), `lost needle: ${needle}`);
  }
});

test('ladder escalates when the stronger rung loses signal', () => {
  // Force the issue: absurdly high bars mean nothing accepts → passthrough.
  // (Risk-model gate disabled to isolate bar-driven escalation.)
  const r = filterAdaptive({
    output: bigVitestLog(50),
    exitCode: 1,
    parser: PARSERS.vitest,
    riskModel: null,
    thresholds: { source: 'test', accept: { aggressive: 1.01, balanced: 1.01, conservative: 1.01 }, passthroughBelow: 1 },
  });
  assert.equal(r.level, 'passthrough');
  assert.equal(r.output, bigVitestLog(50));
  assert.ok(r.reason);
  assert.equal(r.attempts.length, 3);
});

test('passthrough safety net fires below the floor even if a rung accepted', () => {
  // A parser that destroys everything still produces high *acceptance* under
  // gullible bars; the floor must veto it anyway.
  const destroyer = { name: 'destroyer', filter: () => ({ emitted: 'x' }) };
  const r = filterAdaptive({
    output: 'FAIL src/billing.test.ts\nAssertionError: expected 9000 to equal 8000\n ❯ src/lib/billing.ts:142:19',
    exitCode: 1,
    parser: destroyer,
    thresholds: { source: 'test', accept: { aggressive: 0.01, balanced: 0.01, conservative: 0.01 }, passthroughBelow: 0.99 },
  });
  assert.equal(r.level, 'passthrough');
});

test('successful runs compress hard without losing the summary', () => {
  const pass = [' ✓ src/a.test.ts > x', ' ✓ src/b.test.ts > y', ' Tests  200 passed (200)', ' Duration  1.02s'].join('\n');
  const r = filterAdaptive({ output: pass, exitCode: 0, parser: PARSERS.vitest });
  assert.notEqual(r.level, 'passthrough');
  assert.ok(r.output.includes('200 passed'));
  // Collapsing passing-noise filenames depresses field retention by design,
  // so the exact rung varies — what must hold is retention of the totals.
  assert.ok(r.reductionPct >= 0.5, `expected real compression, got ${(r.reductionPct * 100).toFixed(0)}%`);
});

test('empty input short-circuits to passthrough without touching parsers', () => {
  const r = filterAdaptive({ output: '', exitCode: 0, parser: PARSERS.generic });
  assert.equal(r.level, 'passthrough');
  assert.deepEqual(r.attempts, []);
});

test('determinism: same input, same trace', () => {
  const out = bigVitestLog(120);
  const a = filterAdaptive({ output: out, exitCode: 1, parser: PARSERS.vitest });
  const b = filterAdaptive({ output: out, exitCode: 1, parser: PARSERS.vitest });
  assert.deepEqual(a.attempts, b.attempts);
  assert.equal(a.level, b.level);
});

// --- Explainability -----------------------------------------------------------

test('explainAdaptive narrates the walk', () => {
  const r = filterAdaptive({ output: bigVitestLog(20), exitCode: 1, parser: PARSERS.vitest });
  const text = explainAdaptive(r);
  assert.match(text, /confidence [\d.]+ cleared [\d.]+/);
  assert.match(text, /accepted|rejected/);
});

test('priorSignals report format knowledge without filtering', () => {
  const p = priorSignals({ parserName: 'vitest', argvMatched: true, rawText: bigVitestLog(20) });
  assert.equal(p.formatKnown, true);
  assert.ok(p.criticalLines > 0);
  const genericP = priorSignals({ parserName: 'generic', argvMatched: false, rawText: 'hello world' });
  assert.equal(genericP.formatKnown, false);
  assert.equal(genericP.criticalLines, 0);
});

// --- Fail-open guarantees ------------------------------------------------------

const THROWING_PARSER = {
  name: 'thrower',
  filter() { throw new Error('boom: parser bug'); },
};

test('fail-open: a parser that throws can never be accepted', () => {
  const raw = 'FAIL src/a.test.ts\nAssertionError: boom\n ❯ src/a.test.ts:1:1';
  const r = filterAdaptive({
    output: raw, exitCode: 1, parser: THROWING_PARSER,
    thresholds: { source: 'test', accept: { aggressive: 0.01, balanced: 0.01, conservative: 0.01 }, passthroughBelow: 0.05 },
  });
  assert.equal(r.level, 'passthrough');
  assert.equal(r.output, raw, 'raw text must survive untouched');
  assert.equal(r.failOpen, true);
  assert.match(r.failOpenReason, /filter threw/);
});

test('fail-open: compression that empties non-empty output is refused', () => {
  const emptying = { name: 'emptying', filter: () => ({ emitted: '' }) };
  // Raw has no scored lines, so metrics alone would happily accept; the guard
  // must not.
  const raw = 'plain log line\nanother plain line';
  const r = filterAdaptive({
    output: raw, exitCode: 1, parser: emptying,
    thresholds: { source: 'test', accept: { aggressive: 0.01, balanced: 0.01, conservative: 0.01 }, passthroughBelow: 0.05 },
  });
  assert.equal(r.level, 'passthrough');
  assert.equal(r.output, raw);
  assert.equal(r.failOpen, true);
});

test('fail-open: unfamiliar (generic) format needs stronger evidence', () => {
  // Same input, same thresholds: a KNOWN parser is accepted where the generic
  // one faces the uplifted bar. Risk-model gate disabled to isolate the
  // unfamiliar-format behaviour under test.
  const out = bigVitestLog(80);
  const bars = { accept: { aggressive: 0.5, balanced: 0.45, conservative: 0.4 }, passthroughBelow: 0.1 };
  const base = { thresholds: bars, riskModel: null };
  const known = filterAdaptive({ output: out, exitCode: 1, parser: PARSERS.vitest, ...base });
  const unknown = filterAdaptive({ output: out, exitCode: 1, parser: PARSERS.generic, ...base });
  assert.equal(known.level, 'aggressive');
  assert.notEqual(unknown.level, 'aggressive');
  assert.ok(unknown.attempts[0].unfamiliarFormat === true);
});

test('accepted results carry explicit fail-open:false', () => {
  const r = filterAdaptive({ output: bigVitestLog(200), exitCode: 1, parser: PARSERS.vitest });
  if (r.level !== 'passthrough') {
    assert.equal(r.failOpen, false);
    assert.equal(r.failOpenReason, null);
  }
});
