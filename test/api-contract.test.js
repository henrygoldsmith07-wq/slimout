'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { tempDir } = require('./helpers/tempdir');

const { API_VERSION, filterOutput } = require('../src/api');

const SAMPLE = [
  'FAIL src/example.test.js > preserves useful failure context',
  'AssertionError: expected 4 to equal 5',
  '  at src/example.test.js:12:5',
  'Tests: 1 failed, 4 passed',
].join('\n');

test('public API version is 2 (config inheritance)', () => {
  // v2: when a caller omits `level`, the effective value is INHERITED from the
  // project/global config (documented default 'adaptive') instead of silently
  // falling back to 'balanced'. v1 forced 'balanced' here, so the API and the
  // CLI compressed the same project differently.
  assert.equal(API_VERSION, 2);
});

test('safe and maximum aliases match conservative and aggressive API tiers', () => {
  const common = { output: SAMPLE, exitCode: 1, parserName: 'generic', maxLines: 20, redactSecrets: false };

  const safe = filterOutput({ ...common, level: 'safe' });
  const conservative = filterOutput({ ...common, level: 'conservative' });
  assert.equal(safe.output, conservative.output);

  const maximum = filterOutput({ ...common, level: 'maximum' });
  const aggressive = filterOutput({ ...common, level: 'aggressive' });
  assert.equal(maximum.output, aggressive.output);
});

test('adaptive is honoured and exposes adaptive metadata', () => {
  const result = filterOutput({
    output: SAMPLE,
    exitCode: 1,
    parserName: 'generic',
    level: 'adaptive',
    redactSecrets: false,
  });

  assert.ok(result.meta.adaptive);
  assert.ok(typeof result.meta.adaptive.level === 'string');
  assert.ok(typeof result.meta.adaptive.confidence === 'number');
});

function optedInProject(t) {
  const dir = tempDir(t, 'slimout-api-');
  fs.mkdirSync(path.join(dir, '.slimout'), { recursive: true });
  return dir;
}

function compressibleOutput() {
  return Array.from({ length: 1200 }, (_, i) => `PASS case ${i} passed`).join('\n')
    + '\nFAIL weird failure with assertion\n';
}

test('recoverable:false keeps API output off disk, as documented', (t) => {
  const dir = optedInProject(t);
  const result = filterOutput({
    output: compressibleOutput(),
    exitCode: 1,
    cwd: dir,
    recoverable: false,
  });

  assert.ok(result.reductionPct > 0, 'fixture must actually remove bytes');
  assert.equal(result.recovery, undefined);
  assert.equal(fs.existsSync(path.join(dir, '.slimout', 'context')), false);
});

test('API recovery stays enabled by default when storage is opted in', (t) => {
  const dir = optedInProject(t);
  const result = filterOutput({ output: compressibleOutput(), exitCode: 1, cwd: dir });

  assert.ok(result.reductionPct > 0);
  assert.ok(result.recovery && result.recovery.ref);
  assert.equal(fs.existsSync(path.join(dir, '.slimout', 'context')), true);
});

test('invalid API levels preserve the documented balanced default rather than throwing', () => {
  const invalid = filterOutput({
    output: SAMPLE,
    exitCode: 1,
    parserName: 'generic',
    level: 'definitely-not-real',
    redactSecrets: false,
  });
  const balanced = filterOutput({
    output: SAMPLE,
    exitCode: 1,
    parserName: 'generic',
    level: 'balanced',
    redactSecrets: false,
  });

  assert.equal(invalid.output, balanced.output);
  assert.equal(invalid.meta.degraded, false);
});
