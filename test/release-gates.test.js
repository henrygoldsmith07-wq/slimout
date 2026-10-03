'use strict';

// Release gates: the checks that decide whether a package may publish.
//
// These tests prove the gates FAIL CLOSED — a release must not proceed with
// stale evidence, a tag that disagrees with package.json, inconsistent claims,
// missing benchmark artifacts, or an incomplete pack file list — and that the
// gate thresholds are the benchmark's own declared ones, never a weakened copy.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const gates = require('../scripts/release-gates.cjs');

const ROOT = path.join(__dirname, '..');

test('version-tag gate matches tag against package.json version', () => {
  const version = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
  assert.equal(gates.gateVersionTag(`v${version}`).ok, true);
  assert.equal(gates.gateVersionTag(version).ok, true);

  const bad = gates.gateVersionTag('v0.0.0-not-real');
  assert.equal(bad.ok, false);
  assert.match(bad.detail, /does not match package\.json version/);

  // No tag under test (a dispatch dry-run) is not a failure.
  assert.equal(gates.gateVersionTag(null).ok, true);
});

test('claims-consistency gate rejects a supported claim that fails its own threshold', () => {
  // The gate reads benchmark/evidence.json in place. For the adversarial case,
  // exercise the same arithmetic through a fabricated document written to a
  // scratch copy of the module's expectation — here validated directly against
  // the gate by temporarily swapping the file contents.
  const file = path.join(ROOT, 'benchmark', 'evidence.json');
  const original = fs.readFileSync(file, 'utf8');
  try {
    const doc = JSON.parse(original);
    doc.claims = [{
      id: 'fabricated',
      title: 'fabricated claim',
      threshold: 95,
      direction: 'gte',
      status: 'supported',
      value: 80,
      text: 'this claim lies',
    }];
    fs.writeFileSync(file, JSON.stringify(doc));
    const gate = gates.gateClaimsConsistency();
    assert.equal(gate.ok, false);
    assert.match(gate.detail, /marked supported but 80 fails its own threshold/);

    // A claim that is honestly withheld is fine.
    doc.claims[0].status = 'not-supported';
    doc.claims[0].text = null;
    fs.writeFileSync(file, JSON.stringify(doc));
    assert.equal(gates.gateClaimsConsistency().ok, true);
  } finally {
    fs.writeFileSync(file, original);
  }
});

test('retention gate enforces the benchmark-declared thresholds', () => {
  const { STRICT_CRITICAL, CRITICAL_RETENTION_PCT } = require('../benchmark/retention-fields.js');
  assert.equal(CRITICAL_RETENTION_PCT, 95, 'the gate must use the benchmark threshold');
  assert.deepEqual([...STRICT_CRITICAL].sort(), ['error_type', 'exit_status', 'failed_test_name']);

  // Against the CURRENT committed results the gate is a real gate: it reports
  // exactly what the benchmark reports. It must never pass a field the
  // benchmark measured below threshold.
  const gate = gates.gateRetention();
  const agg = JSON.parse(fs.readFileSync(path.join(ROOT, 'benchmark', 'retention-fields.json'), 'utf8')).agg;
  const expectFail = STRICT_CRITICAL.some((fid) => agg[fid] && agg[fid].retentionPct != null && agg[fid].retentionPct < CRITICAL_RETENTION_PCT);
  assert.equal(gate.ok, !expectFail,
    `retention gate disagrees with the benchmark data (gate ${gate.ok}, expected ${!expectFail})`);
});

test('benchmark-integrity gate rejects missing artifacts and stale provenance', () => {
  const gate = gates.gateBenchmarkIntegrity();
  // Either it passes with all artifacts attributed to HEAD, or it fails with a
  // reason — never silently.
  assert.equal(typeof gate.ok, 'boolean');
  if (!gate.ok) assert.ok(gate.detail.length > 0, 'a failing gate must explain why');

  // Tamper test: point the module at a nonexistent artifact by deleting one
  // from the expected list, verify FAIL, restore it.
  const file = path.join(ROOT, 'benchmark', 'detection.json');
  const original = fs.readFileSync(file, 'utf8');
  try {
    fs.rmSync(file);
    const bad = gates.gateBenchmarkIntegrity();
    assert.equal(bad.ok, false);
    assert.match(bad.detail, /detection\.json missing or unparseable/);
  } finally {
    fs.writeFileSync(file, original);
  }
});

test('pack-contents gate requires the runtime entry points in files[]', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  for (const required of ['bin/', 'src/', 'mcp/']) {
    assert.ok(pkg.files.includes(required), `package.json files[] must include ${required}`);
  }
  assert.equal(gates.gatePackContents({ skipPack: true }).ok, true);
});

test('runGates composes all six gates and fails closed as a whole', () => {
  const all = gates.runGates({ tag: null, skipPack: true });
  const ids = all.map((g) => g.id).sort();
  assert.deepEqual(ids, [
    'benchmark-integrity', 'claims-consistency', 'evidence-fresh',
    'pack-contents', 'retention', 'version-tag',
  ]);
  for (const g of all) assert.equal(typeof g.ok, 'boolean');
  // With the committed (pre-regeneration) artifacts the aggregate must be
  // red — that is exactly the stale-evidence refusal the release needs.
  const ok = all.every((g) => g.ok);
  const agg = JSON.parse(fs.readFileSync(path.join(ROOT, 'benchmark', 'retention-fields.json'), 'utf8')).agg;
  const retentionOk = agg.error_type.retentionPct >= 95 && agg.failed_test_name.retentionPct >= 95 && agg.exit_status.retentionPct >= 95;
  if (!retentionOk) assert.equal(ok, false, 'a red retention gate must turn the aggregate red');
});
