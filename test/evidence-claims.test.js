'use strict';

/**
 * Regression tests for the evidence claim system.
 *
 * These exist because the generated evidence used to contain sentences that
 * its own measurements contradicted - most sharply "error type, failed-test
 * name and exit status are >=95% retained" printed directly above a table
 * showing 95%, 80% and 88%. Each test below pins one way that bug returns.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const { claim, evaluateClaim, evaluateAll, renderClaimSections } = require('../benchmark/claims');
const rf = require('../benchmark/retention-fields');

const ROOT = path.join(__dirname, '..');

function mkClaim(over) {
  return claim(Object.assign({
    id: 't',
    title: 'Test claim',
    measure: () => 99,
    threshold: 95,
    render: (v) => `measured ${v}`,
  }, over));
}

// --- the evaluator -------------------------------------------------------

test('a claim whose gate passes is supported and renders from the value', () => {
  const r = evaluateClaim(mkClaim({ measure: () => 97.5 }), {});
  assert.equal(r.status, 'supported');
  assert.equal(r.text, 'measured 97.5');
});

test('a claim below its threshold is NOT supported and its text is withheld', () => {
  // This is the shape of the bug: the sentence existed, the gate did not.
  const r = evaluateClaim(mkClaim({ measure: () => 80 }), {});
  assert.equal(r.status, 'not-supported');
  assert.equal(r.text, null, 'a failed gate must never carry claim text');
  assert.match(r.reason, /below the required >= 95/);
  assert.match(r.reason, /80/, 'the refusal must report the measured value');
});

test('an unmeasured source is not-measured, never supported', () => {
  for (const missing of [null, undefined, NaN, Infinity, 'nope']) {
    const r = evaluateClaim(mkClaim({ measure: () => missing }), {});
    assert.equal(r.status, 'not-measured');
    assert.equal(r.text, null);
  }
});

test('a measure() that throws is treated as unmeasured, not as a pass', () => {
  const r = evaluateClaim(mkClaim({ measure: () => { throw new Error('boom'); } }), {});
  assert.equal(r.status, 'not-measured');
  assert.equal(r.text, null);
});

test('an unmet precondition blocks support even when the number clears', () => {
  const r = evaluateClaim(mkClaim({
    measure: () => 99,
    requires: () => 'SLIMOUT caused 3 additional failures',
  }), {});
  assert.equal(r.status, 'not-supported');
  assert.equal(r.text, null);
  assert.match(r.reason, /additional failures/);
});

test('a lte gate inverts the comparison', () => {
  assert.equal(evaluateClaim(mkClaim({ measure: () => 3, threshold: 5, direction: 'lte' }), {}).status, 'supported');
  assert.equal(evaluateClaim(mkClaim({ measure: () => 9, threshold: 5, direction: 'lte' }), {}).status, 'not-supported');
});

// --- the renderer --------------------------------------------------------

test('only supported claims reach the supported section', () => {
  const ev = evaluateAll([
    mkClaim({ id: 'good', measure: () => 99 }),
    mkClaim({ id: 'bad', measure: () => 10 }),
    mkClaim({ id: 'absent', measure: () => null }),
  ], {});
  const out = renderClaimSections(ev).join('\n');
  const supportedSection = out.split('## Claims NOT yet supported')[0];
  assert.match(supportedSection, /\*\*Test claim\*\*.*measured 99/);
  assert.doesNotMatch(supportedSection, /measured 10/);
  assert.doesNotMatch(supportedSection, /not measured/);
});

test('a failed claim still appears in the not-supported section with its reason', () => {
  const ev = evaluateAll([mkClaim({ id: 'bad', measure: () => 10 })], {});
  const out = renderClaimSections(ev).join('\n');
  assert.match(out, /Claims NOT yet supported/);
  assert.match(out, /measured 10, below the required >= 95/);
});

test('an empty registry renders an explicit none, not a silent blank', () => {
  assert.match(renderClaimSections([]).join('\n'), /_None\./);
});

test('claim() rejects malformed declarations at construction time', () => {
  assert.throws(() => claim({ measure: () => 1, threshold: 1, render: () => 'x' }), /id/);
  assert.throws(() => claim({ id: 'a', threshold: 1, render: () => 'x' }), /measure/);
  assert.throws(() => claim({ id: 'a', measure: () => 1, render: () => 'x' }), /threshold/);
  assert.throws(() => claim({ id: 'a', measure: () => 1, threshold: 1 }), /render/);
});

// --- the real defect, on the real corpus ----------------------------------

test('the >=95% gate covers exactly the fields the report names', () => {
  // The report promises error_type, failed_test_name AND exit_status. If the
  // gate silently covered fewer, a field could sit below 95% and the document
  // would still print PASS. This is the bug, pinned on the real evaluator.
  assert.deepEqual(rf.STRICT_CRITICAL, ['error_type', 'failed_test_name', 'exit_status']);
  assert.equal(rf.CRITICAL_RETENTION_PCT, 95);
});

test('a synthetic aggregate with a weak exit_status fails the gate', () => {
  // Rebuild the gate the runner uses and prove it refuses. This is exactly the
  // committed-data case: error_type 95, failed_test_name 80, exit_status 88.
  const gate = (agg) => rf.STRICT_CRITICAL
    .filter((fid) => agg[fid].retentionPct != null && agg[fid].retentionPct < rf.CRITICAL_RETENTION_PCT);
  const committed = {
    error_type: { retentionPct: 95 },
    failed_test_name: { retentionPct: 80 },
    exit_status: { retentionPct: 88 },
  };
  assert.deepEqual(gate(committed), ['failed_test_name', 'exit_status']);
  // The strongest field alone must never be able to carry the gate.
  const weakExit = { error_type: { retentionPct: 99 }, failed_test_name: { retentionPct: 99 }, exit_status: { retentionPct: 40 } };
  assert.ok(gate(weakExit).includes('exit_status'));
});

test('the real aggregate measures every critical field', () => {
  // Fails only if a field stops being measured, which would let the gate pass
  // vacuously - not a statement that the gate currently passes.
  const agg = rf.evaluate().agg;
  assert.ok(agg, 'retention aggregate must be produced');
  for (const fid of rf.STRICT_CRITICAL) {
    assert.ok(agg[fid], 'field ' + fid + ' must be measured');
    assert.equal(typeof agg[fid].retentionPct, 'number');
  }
});

// --- invariants over the COMMITTED artifact ------------------------------

function readCommitted(name) {
  const fp = path.join(ROOT, 'benchmark', name);
  return fs.existsSync(fp) ? fs.readFileSync(fp, 'utf8') : null;
}

test('committed evidence.md never asserts a gate its own table violates', () => {
  const md = readCommitted('evidence.md');
  if (!md) return; // artifact absent: nothing to assert

  const table = {};
  for (const row of md.match(/^\|[^\n]*\|$/gm) || []) {
    const cells = row.split('|').slice(1, -1).map((c) => c.trim());
    if (cells.length >= 3 && /^\d+(?:\.\d+)?%$/.test(cells[1])) {
      table[cells[0].toLowerCase()] = parseFloat(cells[1]);
    }
  }
  assert.ok(Object.keys(table).length > 5, 'retention table must be parseable');

  // Scoped to the section that ASSERTS claims. A refusal elsewhere in the
  // document is the honest output and is checked separately by the ledger
  // test; here we only care that nothing under "Claims currently supported"
  // asserts a gate its own measurements failed.
  const supported = md.split('## Claims NOT yet supported')[0];
  assert.ok(supported.includes('## Claims currently supported'),
    'evidence.md must have a claims-supported section');

  for (const line of supported.split('\n')) {
    if (!/>=\s*95/i.test(line)) continue;
    if (!/(error type|failed.test.name|exit status)/i.test(line)) continue;
    if (/(does not meet|no such claim|not supported|could not be evaluated|below the required)/i.test(line)) continue;
    for (const fid of rf.STRICT_CRITICAL) {
      const pct = table[fid.replace(/_/g, ' ')];
      if (pct == null) continue;
      assert.ok(pct >= rf.CRITICAL_RETENTION_PCT,
        'evidence.md asserts a >=95% gate naming ' + fid + ' but its own table reports ' + pct + '%');
    }
  }
});

test('no table cell prints an absolute delta with a percent sign', () => {
  const md = readCommitted('evidence.md');
  if (!md) return;
  for (const line of md.split('\n')) {
    if (!/^\|/.test(line)) continue;
    // -33270.0% is an absolute delta wearing a percent sign. A genuine
    // relative change carries its own parenthesised percentage instead.
    assert.equal(line.match(/\|\s*-?[\d,]{4,}\.\d%\s*\|/), null,
      'absolute delta printed with a percent sign: ' + line.trim());
  }
});

test('the claims ledger in evidence.json agrees with its own status field', () => {
  const raw = readCommitted('evidence.json');
  if (!raw) return;
  let json;
  try { json = JSON.parse(raw); } catch (e) { assert.fail('evidence.json must be valid JSON: ' + e.message); }
  if (!json.claims) return;
  for (const c of json.claims) {
    assert.ok(['supported', 'not-supported', 'not-measured'].includes(c.status),
      'claim ' + c.id + ' has unknown status ' + c.status);
    if (c.status !== 'supported') {
      assert.equal(c.text, null, 'claim ' + c.id + ' is ' + c.status + ' but still carries text');
      assert.ok(c.reason, 'claim ' + c.id + ' is ' + c.status + ' without a reason');
    }
  }
});
