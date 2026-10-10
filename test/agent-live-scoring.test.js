'use strict';

/**
 * Regression tests for the live agent benchmark's scorer.
 *
 * These exist because the scorer previously COULD NOT FAIL. It read:
 *
 *   if (contains(needle) && !contains('missing: ' + needle)) found++
 *   else if (contains(needle)) found++
 *
 * `MISSING: FAIL` contains `FAIL`, so the `else if` re-admitted every needle the
 * first branch had correctly excluded, and a model reporting "all missing"
 * scored a perfect 3/3. Every arm of every run looked successful, so the
 * benchmark could only ever conclude "no degradation" — the exact hypothesis it
 * exists to test. A measurement harness that cannot detect failure is worse than
 * no harness, because it produces confident numbers.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const { scoreLiveResponse, buildPrompt } = require('../benchmark/agent-live');

const NEEDLES = ['FAIL', 'AssertionError', 'Expected:'];

test('a model reporting every needle as MISSING scores zero', () => {
  const reply = 'MISSING: FAIL\nMISSING: AssertionError\nMISSING: Expected:';
  assert.equal(scoreLiveResponse(reply, NEEDLES), 0);
});

test('a model reporting every needle as present scores all of them', () => {
  const reply = 'FAIL\nAssertionError\nExpected:';
  assert.equal(scoreLiveResponse(reply, NEEDLES), 3);
});

test('a mixed report scores exactly the needles it claims', () => {
  assert.equal(scoreLiveResponse('MISSING: FAIL\nAssertionError\nMISSING: Expected:', NEEDLES), 1);
  assert.equal(scoreLiveResponse('FAIL\nAssertionError\nMISSING: Expected:', NEEDLES), 2);
});

test('the scorer is not fooled by case or spacing differences', () => {
  assert.equal(scoreLiveResponse('missing: fail\nmissing: assertionerror\nmissing: expected:', NEEDLES), 0);
  assert.equal(scoreLiveResponse('  MISSING:   FAIL  \n', NEEDLES), 0);
});

test('a present needle is not suppressed by an unrelated MISSING line', () => {
  // The word "missing" appears, but it does not refer to the needle that IS
  // present, so AssertionError must still count.
  const reply = 'AssertionError\nMISSING: Expected:';
  assert.equal(scoreLiveResponse(reply, NEEDLES), 1);
});

test('the scorer distinguishes a genuinely better arm', () => {
  // The property that makes the benchmark meaningful: a reply containing all
  // needles must outscore one containing none, on identical needle sets.
  const good = scoreLiveResponse('FAIL\nAssertionError\nExpected:', NEEDLES);
  const bad = scoreLiveResponse('MISSING: FAIL\nMISSING: AssertionError\nMISSING: Expected:', NEEDLES);
  assert.ok(good > bad, 'the scorer must be able to tell a good arm from a bad one');
});

test('an empty or malformed reply scores zero rather than throwing', () => {
  assert.equal(scoreLiveResponse('', NEEDLES), 0);
  assert.equal(scoreLiveResponse(null, NEEDLES), 0);
  assert.equal(scoreLiveResponse(undefined, NEEDLES), 0);
  assert.equal(scoreLiveResponse('FAIL', []), 0);
});

test('the prompt discloses the needles it asks the model to find', () => {
  // Documents the known limitation rather than leaving it implicit: because the
  // needles are in the prompt, this measures retrieval, not task success. If a
  // future change removes them from the prompt, this test should be updated
  // deliberately along with the harness's claims.
  const prompt = buildPrompt('some output', NEEDLES);
  for (const n of NEEDLES) {
    assert.ok(prompt.includes(n), 'the current harness discloses the needles');
  }
});
