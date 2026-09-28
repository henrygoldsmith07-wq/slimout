'use strict';

/**
 * Evidence freshness.
 *
 * Guards the rule that a release must not present benchmark claims generated
 * from materially different code. These tests exercise the gate's decision
 * logic against synthetic fixtures, so they do not depend on the repository's
 * own artifacts being fresh.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const {
  checkEvidenceFreshness,
  artifactCommit,
  formatFreshnessReport,
  currentCommit,
} = require('../src/evidence-freshness');

const { tempDir: mkTemp } = require('./helpers/tempdir');

function fixtureRepo(artifacts) {
  const root = mkTemp('slimout-evidence-');
  for (const [file, body] of Object.entries(artifacts)) {
    const abs = path.join(root, file);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, typeof body === 'string' ? body : JSON.stringify(body));
  }
  return root;
}

test('a fresh artifact does not fail the gate', () => {
  const sha = 'a'.repeat(40);
  const root = fixtureRepo({
    'benchmark/evidence.json': { provenance: { slimoutCommit: sha } },
  });
  const r = checkEvidenceFreshness({ root, commit: sha, only: 'evidence' });
  assert.equal(r.ok, true);
  assert.equal(r.stale.length, 0);
  assert.equal(r.fresh.length, 1);
});

test('evidence generated from a different commit fails the gate', () => {
  const root = fixtureRepo({
    'benchmark/evidence.json': { provenance: { slimoutCommit: 'b'.repeat(40) } },
  });
  const r = checkEvidenceFreshness({ root, commit: 'a'.repeat(40), only: 'evidence' });
  assert.equal(r.ok, false, 'a release must not ship stale release-critical evidence');
  assert.equal(r.stale.length, 1);
  assert.equal(r.stale[0].evidenceCommit, 'b'.repeat(40));
  assert.equal(r.stale[0].currentCommit, 'a'.repeat(40));
});

test('non-critical staleness is reported but does not fail the gate by default', () => {
  const root = fixtureRepo({
    'benchmark/paired.json': { provenance: { slimoutCommit: 'c'.repeat(40) } },
  });
  const r = checkEvidenceFreshness({ root, commit: 'a'.repeat(40), only: 'paired' });
  assert.equal(r.stale.length, 1, 'staleness must still be visible');
  assert.equal(r.ok, true, 'non-critical staleness is a warning, not a blocker');
});

test('an artifact with no recorded provenance is reported separately, never as fresh', () => {
  // "Unparseable" and "records no commit" must both be visible, and neither
  // may read like "nothing to check".
  const root = fixtureRepo({ 'benchmark/paired.json': 'not json at all' });
  const r = checkEvidenceFreshness({ root, commit: 'a'.repeat(40), only: 'paired' });
  assert.equal(r.fresh.length, 0);
  assert.equal(r.unattributed.length, 1);
  assert.match(formatFreshnessReport(r), /NO-PROV/);
});

test('an artifact that exists but records no commit is unattributed', () => {
  const root = fixtureRepo({ 'benchmark/retention.json': { results: [] } });
  const r = checkEvidenceFreshness({ root, commit: 'a'.repeat(40), only: 'retention' });
  assert.equal(r.fresh.length, 0, 'must never be treated as fresh');
  assert.equal(r.unattributed.length, 1);
});

test('a missing artifact is reported as absent', () => {
  const root = fixtureRepo({});
  const r = checkEvidenceFreshness({ root, commit: 'a'.repeat(40), only: 'paired' });
  assert.equal(r.missing.length, 1);
  assert.equal(r.fresh.length, 0);
});

test('the report names the stale commit and the regeneration command', () => {
  const root = fixtureRepo({
    'benchmark/evidence.json': { provenance: { slimoutCommit: 'd'.repeat(40) } },
  });
  const text = formatFreshnessReport(checkEvidenceFreshness({ root, commit: 'a'.repeat(40), only: 'evidence' }));
  assert.match(text, /STALE/);
  assert.match(text, /ddddddd/, 'must name the commit the evidence came from');
  assert.match(text, /benchmark\/evidence\.js --write/, 'must say how to regenerate');
  assert.match(text, /Never hand-edit/, 'must forbid faking numbers');
});

test('artifactCommit reads the provenance commit and tolerates junk', () => {
  const root = fixtureRepo({ 'benchmark/evidence.json': { provenance: { slimoutCommit: 'e'.repeat(40) } } });
  assert.equal(artifactCommit('benchmark/evidence.json', root), 'e'.repeat(40));
  assert.equal(artifactCommit('benchmark/does-not-exist.json', root), null);
});

test('a commit that touches only docs does not invalidate evidence', () => {
  // The gate must be satisfiable: committing the regenerated evidence itself
  // moves HEAD, so a bare SHA comparison could never go green. Only runtime
  // changes (src/, mcp/, bin/) actually change a measured number.
  const { runtimeChanged } = require('../src/evidence-freshness');
  const head = require('../src/evidence-freshness').currentCommit();
  const prev = require('child_process')
    .execSync('git rev-parse HEAD~1', { encoding: 'utf8' }).trim();
  const paths = require('../src/evidence-freshness').changedPaths(prev, head);
  const docsOnly = Array.isArray(paths) && paths.every((p) => !/^(src|mcp|bin)\//.test(p));
  if (docsOnly) {
    assert.equal(runtimeChanged(prev, head), false);
  } else {
    // This commit did change runtime code, so the gate must say so.
    assert.notEqual(runtimeChanged(prev, head), false);
  }
});

test('every declared benchmark artifact generator stamps commit provenance', () => {
  // Regression guard: results/retention/detection/competitor/agent-solve used to
  // write artifacts with only a `generatedAt` timestamp, so the freshness gate
  // reported them as NO-PROV — evidence that could not be tied to any commit
  // and therefore could not be verified. Each generator must record provenance.
  const GENERATORS = [
    'benchmark/run.js',
    'benchmark/retention.js',
    'benchmark/detection.js',
    'benchmark/competitor.js',
    'benchmark/agent-solve.js',
  ];
  const root = path.join(__dirname, '..');
  for (const rel of GENERATORS) {
    const src = fs.readFileSync(path.join(root, rel), 'utf8');
    assert.match(src, /collectProvenance/,
      `${rel} writes a generated artifact but never stamps provenance`);
    assert.match(src, /provenance:/,
      `${rel} collects provenance but does not attach it to its output`);
  }
});

test('the repository itself reports a computable current commit', () => {
  assert.match(currentCommit(), /^[0-9a-f]{40}$/);
});

