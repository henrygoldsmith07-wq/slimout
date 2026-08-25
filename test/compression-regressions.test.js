'use strict';

// Compression-regression fixtures (P1d).
//
// Every fixture in test/fixtures/compression-failures/<taskId>.json records a
// CONFIRMED compression-caused failure from real agent runs:
//   { taskId, rawOutput, slimoutOutput, missingNeedles[] }
//
// This suite replays each fixture's rawOutput through the CURRENT slimout
// pipeline and asserts every recorded missingNeedle survives. The suite FAILS
// while such a real-world compression bug remains unfixed — that red is the
// point. Fixtures are seeded by:
//   node benchmark/failure-taxonomy.js --runs <dir> --judges <dir> \
//        --fixtures-out test/fixtures/compression-failures
// which only exports categories starting with compression_/parser_/truncation,
// so an honest "no compression-caused failures" dataset seeds zero fixtures
// and this suite passes trivially.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const FIXTURES_DIR = path.join(__dirname, 'fixtures', 'compression-failures');

/**
 * Replay rawOutput through the CURRENT pipeline exactly as the SLIMOUT arm of
 * benchmark/mini-agent.js sees tool output: adaptive confidence ladder via
 * src/api.filterOutput. Keep in lockstep with mini-agent.slimoutFilter.
 */
function currentPipelineFilter(rawOutput) {
  const api = require('../src/api');
  const r = api.filterOutput({ output: rawOutput, exitCode: 1, argv: ['npm', 'test'], level: 'adaptive' });
  return r.output;
}

/** Returns {output, lost[]} — lost needles under the given filter. */
function replayFixture(fixture, filterFn = currentPipelineFilter) {
  const output = filterFn(String(fixture.rawOutput ?? ''));
  const lost = (fixture.missingNeedles || []).filter((n) => !output.includes(n));
  return { output, lost };
}

function loadFixtures(dir = FIXTURES_DIR) {
  let files = [];
  try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.json')); } catch { /* dir absent */ }
  return files.map((f) => {
    const p = path.join(dir, f);
    try {
      return { file: f, path: p, fixture: JSON.parse(fs.readFileSync(p, 'utf8')) };
    } catch (e) {
      return { file: f, path: p, parseError: e.message };
    }
  });
}

test('compression fixtures (if any) are well-formed', () => {
  const entries = loadFixtures();
  if (!entries.length) return; // no confirmed compression-caused failures yet
  for (const e of entries) {
    assert.equal(e.parseError, undefined, `${e.file} is not valid JSON: ${e.parseError}`);
    assert.ok(e.fixture.taskId, `${e.file}: missing taskId`);
    assert.equal(typeof e.fixture.rawOutput, 'string', `${e.file}: missing rawOutput`);
    assert.equal(typeof e.fixture.slimoutOutput, 'string', `${e.file}: missing slimoutOutput`);
    assert.ok(Array.isArray(e.fixture.missingNeedles), `${e.file}: missingNeedles must be an array`);
    assert.ok(
      /compression_|parser_|^truncation$/.test(String(e.fixture.taxonomyCategory || '')),
      `${e.file}: only compression-caused categories may seed fixtures (got ${e.fixture.taxonomyCategory})`,
    );
  }
});

test('every committed compression-caused failure is FIXED under the current pipeline', () => {
  const entries = loadFixtures();
  if (!entries.length) return; // nothing to replay — honest empty state

  const stillBroken = [];
  for (const e of entries) {
    if (e.parseError) continue; // reported by the schema test above
    const { lost } = replayFixture(e.fixture);
    if (lost.length) stillBroken.push(`${e.fixture.taskId}: ${lost.length} needle(s) still lost (${JSON.stringify(lost.slice(0, 3))})`);
  }
  assert.deepEqual(
    stillBroken,
    [],
    `REAL COMPRESSION BUGS REMAIN UNFIXED — the current pipeline still drops needles recorded in fixtures:\n${stillBroken.join('\n')}`,
  );
});

test('mechanism check: the replay detects loss when the filter actually loses needles', () => {
  // Negative control with an injected lossy filter — proves the assertion
  // above can fail, i.e. this suite genuinely guards against regressions.
  const lossyFilter = () => '';
  const { lost } = replayFixture(
    { rawOutput: 'Error: boom at src/app.ts:10:5\n', missingNeedles: ['Error: boom at src/app.ts:10:5'] },
    lossyFilter,
  );
  assert.equal(lost.length, 1);
});
