'use strict';

// Pure-math tests for src/confidence.js — compression confidence scoring,
// critical-line guarantee helpers, and the raw-output fallback policy.

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  TOP_K,
  GUARANTEE_K,
  computeConfidence,
  topCriticalLines,
  criticalCoverage,
  fieldRetention,
  guaranteeCriticalLines,
  applyCriticalGuarantee,
  resolveRawFallback,
  shouldFallbackToRaw,
  RAW_FALLBACK_DEFAULTS,
} = require('../src/confidence');

const HIGH_SIGNAL = [
  'FAIL tests/app.test.ts',
  'AssertionError: expected 300 to equal 310',
  '    at fixup (tests/app.test.ts:12:5)',
  'tests/app.test.ts:12:5 - error TS2341: Property is private',
].join('\n');

test('pass-through of high-signal output scores full confidence', () => {
  const c = computeConfidence({ rawText: HIGH_SIGNAL, emittedText: HIGH_SIGNAL });
  assert.equal(c.confidence, 1);
  assert.equal(c.details.criticalCoverage, 1);
  assert.equal(c.details.fieldRetention, 1);
});

test('emitting nothing from high-signal raw scores zero', () => {
  const c = computeConfidence({ rawText: HIGH_SIGNAL, emittedText: 'lorem ipsum dolor sit amet' });
  assert.equal(c.details.criticalCoverage, 0);
  assert.equal(c.details.fieldRetention, 0);
  assert.equal(c.confidence, 0);
});

test('confidence is the mean of coverage and retention', () => {
  // Keep every critical line (coverage 1) but lose half the fields (retention 0.5)
  const halfFields = HIGH_SIGNAL.split('\n').slice(0, 2).join('\n'); // drops :12:5 stack-frame refs
  const c = computeConfidence({ rawText: HIGH_SIGNAL, emittedText: halfFields });
  const { criticalCoverage, fieldRetention } = c.details;
  assert.ok(criticalCoverage > 0 && criticalCoverage < 1);
  assert.equal(c.confidence, (criticalCoverage + fieldRetention) / 2);
});

test('field retention measures exact fractions of critical fields kept', () => {
  // Fields only count when they sit on a failure-grade line. Each fixture
  // line contributes its filename plus the shared `FAIL` error_type token,
  // so five distinct field values exist across the four lines.
  const raw = ['FAIL a/src/one.ts', 'FAIL b/src/two.ts', 'FAIL c/src/three.ts', 'FAIL d/src/four.ts'].join('\n');
  assert.equal(fieldRetention(raw, 'only a/src/one.ts survives'), 0.2);   // 1 of 5
  assert.equal(fieldRetention(raw, 'a/src/one.ts and d/src/four.ts survive'), 0.4);
  assert.equal(fieldRetention(raw, 'a/src/one.ts b/src/two.ts c/src/three.ts d/src/four.ts'), 0.8);
  assert.equal(fieldRetention(raw, 'nothing survived here'), 0);
});

test('fields confined to passing-noise lines are vacuous, not lost', () => {
  const noiseOnly = ['✓ ok src/passing-one.ts', '✓ ok src/passing-two.ts'].join('\n');
  assert.equal(fieldRetention(noiseOnly, ''), 1);
});

test('empty or signal-free raw is vacuously confident', () => {
  assert.deepEqual(computeConfidence({ rawText: '', emittedText: '' }), {
    confidence: 1,
    details: { criticalCoverage: 1, fieldRetention: 1 },
  });
  const noisy = Array.from({ length: 30 }, (_, i) => `compiling module-${i} done`).join('\n');
  const c = computeConfidence({ rawText: noisy, emittedText: '' });
  assert.equal(c.details.criticalCoverage, 1); // no scored lines exist to lose
});

test('coverage considers exactly the top-K scored lines', () => {
  const fails = [];
  for (let i = 1; i <= 20; i++) fails.push(`FAIL suite-${i} crashed hard`);
  fails.push('totally quiet build step');
  const raw = fails.join('\n');
  // Keep the first three FAIL lines (ties break toward original order).
  const kept = fails.slice(0, 3).join('\n');

  assert.equal(topCriticalLines(raw).length, TOP_K);
  assert.equal(criticalCoverage(raw, kept), 3 / TOP_K);          // default K = 15
  assert.equal(criticalCoverage(raw, kept, 3), 1);               // same kept set, K = 3
  const c = computeConfidence({ rawText: raw, emittedText: kept, topK: 3 });
  assert.equal(c.details.criticalCoverage, 1);
});

test('scoring is deterministic and repeatable', () => {
  const a = computeConfidence({ rawText: HIGH_SIGNAL, emittedText: 'FAIL tests/app.test.ts' });
  const b = computeConfidence({ rawText: HIGH_SIGNAL, emittedText: 'FAIL tests/app.test.ts' });
  assert.deepEqual(a, b);
  assert.ok(Number.isFinite(a.confidence));
  assert.ok(a.confidence >= 0 && a.confidence <= 1);
});

test('guarantee appends missing top-scored lines in original document order', () => {
  const raw = [
    'FAIL early-fail',                       // idx 0, score 90
    'quiet compile step',                    // idx 1, noise
    'src/boot.ts:42:7 - error TS2345: boom', // idx 2, score 100
  ].join('\n');
  const emitted = 'quiet compile step';
  const appended = guaranteeCriticalLines(raw, emitted);
  assert.deepEqual(appended, ['FAIL early-fail', 'src/boot.ts:42:7 - error TS2345: boom']);

  const merged = applyCriticalGuarantee(raw, emitted);
  assert.equal(
    merged.text,
    'quiet compile step\nFAIL early-fail\nsrc/boot.ts:42:7 - error TS2345: boom'
  );
  assert.equal(merged.appended.length, 2);
});

test('guarantee caps at GUARANTEE_K and never repeats kept lines', () => {
  const fails = [];
  for (let i = 1; i <= GUARANTEE_K + 5; i++) fails.push(`FAIL unique-case-${i}`);
  const raw = fails.join('\n');
  // Keep the last six FAIL lines; the remaining GUARANTEE_K must be restored.
  const keptLines = new Set(fails.slice(GUARANTEE_K));
  const emitted = fails.slice(GUARANTEE_K).join('\n');
  const merged = applyCriticalGuarantee(raw, emitted);
  assert.equal(merged.appended.length, GUARANTEE_K);
  for (const line of merged.appended) assert.ok(!keptLines.has(line));
  // Highest-scored missing ones win; all ties, so the earliest indexes.
  assert.equal(merged.appended[0], 'FAIL unique-case-1');
});

test('applyCriticalGuarantee leaves already-complete output untouched', () => {
  const out = applyCriticalGuarantee(HIGH_SIGNAL, HIGH_SIGNAL);
  assert.equal(out.text, HIGH_SIGNAL);
  assert.deepEqual(out.appended, []);
  // Trailing newlines are trimmed before appending.
  const trimmed = applyCriticalGuarantee('FAIL x\n\n\n', '');
  assert.equal(trimmed.text, 'FAIL x');
});

function rf(over = {}) {
  return resolveRawFallback({ rawFallback: over });
}

test('raw fallback policy defaults are safe caps with fallback enabled', () => {
  assert.deepEqual(rf(), RAW_FALLBACK_DEFAULTS);
  const r = rf();
  assert.equal(r.enabled, true);
  assert.equal(r.maxRawChars, 20000);
  assert.equal(r.minConfidence, 0.4);
  assert.equal(r.minReductionPct, 10);

  assert.deepEqual(resolveRawFallback(null), RAW_FALLBACK_DEFAULTS);
  assert.deepEqual(resolveRawFallback(undefined), RAW_FALLBACK_DEFAULTS);
  assert.deepEqual(resolveRawFallback({ rawFallback: 'garbage' }), RAW_FALLBACK_DEFAULTS);
});

test('raw fallback merges user overrides over defaults and sanitizes junk', () => {
  assert.deepEqual(rf({ enabled: false, maxRawChars: 500 }), {
    enabled: false, maxRawChars: 500, minConfidence: 0.4, minReductionPct: 10,
  });
  // Numeric strings coerce; nonsense falls back to defaults.
  assert.deepEqual(rf({ maxRawChars: '7500', minConfidence: '0.8' }), {
    enabled: true, maxRawChars: 7500, minConfidence: 0.8, minReductionPct: 10,
  });
  assert.deepEqual(rf({ maxRawChars: 'abc', minConfidence: -2 }), {
    enabled: true, maxRawChars: 20000, minConfidence: 0, minReductionPct: 10,
  });
});

test('fallback triggers only when enabled, within cap, and below a threshold', () => {
  const base = { enabled: true, maxRawChars: 20000, minConfidence: 0.4, minReductionPct: 10 };
  const call = (over = {}) => shouldFallbackToRaw({
    reductionPct: 0, confidence: 0, rawChars: 100, rawFallback: base, ...over,
  });

  assert.equal(call(), true, 'low reduction + zero confidence triggers');
  const healthy = { reductionPct: 50, confidence: 0.9 };
  assert.equal(call(healthy), false, 'healthy metrics do not trigger');
  assert.equal(call({ rawChars: 0 }), false, 'nothing to emit');
  // Size cap governs only the cosmetic (reduction) trigger:
  assert.equal(call({ rawChars: 20001, confidence: 1, reductionPct: 0 }), false, 'above cap with healthy confidence does not trigger');
  assert.equal(call({ rawChars: 20000, confidence: 1, reductionPct: 0 }), true, 'at cap, cosmetic no-reduction trigger still allowed');
  // Safety trigger ignores the size cap entirely — too much output beats
  // silently removed critical information:
  assert.equal(call({ rawChars: 20001, reductionPct: 99 }), true, 'low confidence above cap still triggers (safety)');
  assert.equal(call({ rawChars: 20000, confidence: 1, reductionPct: 9 }), true, 'exactly at the cap, cosmetic trigger allowed');
  // Boundary semantics: strictly-below thresholds trigger, equal does not.
  assert.equal(call({ reductionPct: 10, confidence: 1 }), false, 'reduction equal to threshold is not below it');
  assert.equal(call({ reductionPct: 9, confidence: 1 }), true, 'reduction just under threshold triggers');
  assert.equal(call({ reductionPct: 99, confidence: 0.4 }), false, 'confidence equal to threshold is not below it');
  assert.equal(call({ reductionPct: 99, confidence: 0.39 }), true, 'confidence just under threshold triggers');
  assert.equal(
    shouldFallbackToRaw({ reductionPct: 99, confidence: 1, rawChars: 10, rawFallback: { ...base, enabled: false } }),
    false,
    'disabled policy never triggers'
  );
});
