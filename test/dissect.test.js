'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  parseTranscript,
  missingLines,
  findFirstDivergence,
  workupPair,
  attributeRemoval,
  confidenceReplay,
  classifyRemovedLine,
} = require('../src/dissect');
const { PARSERS } = require('../src/parsers');

// --- transcript parsing --------------------------------------------------------

const T_RAW = `model=m arm=raw turns=2

$ npm test
(exit 1)
FAIL suite > case 1
AssertionError: a

$ cat src/x.ts
(exit 0)
export const x = 1;

[submit] fixed the thing
`;

test('parseTranscript extracts turns and submission', () => {
  const { turns, submitted } = parseTranscript(T_RAW);
  assert.equal(turns.length, 2);
  assert.equal(turns[0].command, 'npm test');
  assert.equal(turns[0].code, 1);
  assert.match(turns[0].output, /FAIL suite > case 1/);
  assert.equal(submitted, 'fixed the thing');
});

// --- truncation-window honesty ---------------------------------------------------

test('lines beyond the RAW truncation marker are not claimed as removed', () => {
  const raw = 'kept line\n… [output truncated]';
  const kept = 'kept line';
  assert.deepEqual(missingLines(raw, kept), []);
});

// --- the failed-test-names bug class ---------------------------------------------

// Reproduces commit a1a0d4d: near-duplicate collapsing folds distinct failed
// test identities that differ only by digit runs.
function pairForIdentityBug() {
  const rawOut = [
    'FAIL suite > createInvoice > case 1',
    'AssertionError: expected 9000 to equal 8000',
    'FAIL suite > createInvoice > case 2',
    'AssertionError: expected 9000 to equal 8000 [1]',
    'FAIL suite > createInvoice > case 3',
    'AssertionError: expected 9000 to equal 8000 [2]',
    ' Test Files  1 failed (1)',
  ].join('\n');
  const slimOut = [
    'FAIL suite > createInvoice > case 3',
    '~ 2 near-duplicate lines collapsed ~',
    'AssertionError: expected 9000 to equal 8000 [2]',
    ' Test Files  1 failed (1)',
  ].join('\n');
  const turn = (out) => [{ command: 'npm test', code: 1, output: out }];
  return { turnsRaw: turn(rawOut), turnsSlim: turn(slimOut), rawOut, slimOut };
}

test('identity bug: first divergence flags filtered-loss with the lost names', () => {
  const { turnsRaw, turnsSlim } = pairForIdentityBug();
  const div = findFirstDivergence(turnsRaw, turnsSlim);
  assert.equal(div.kind, 'filtered-loss');
  assert.ok(div.lastFilteredLoss.missingLines.some((l) => l.includes('case 1')));
  assert.ok(div.lastFilteredLoss.missingLines.some((l) => l.includes('case 2')));
});

test('identity bug: removed lines classified as numeric/identity collapse', () => {
  const { turnsRaw, turnsSlim, slimOut } = pairForIdentityBug();
  const div = findFirstDivergence(turnsRaw, turnsSlim);
  const kept = slimOut.split('\n');
  const classes = new Set(div.lastFilteredLoss.missingLines.map((l) => classifyRemovedLine(l, kept)));
  assert.ok(classes.has('numeric distinction collapsed'), [...classes].join(','));
});

test('identity bug: full workup attributes compression and requests regression', () => {
  const { turnsRaw, turnsSlim } = pairForIdentityBug();
  const fmt = (turns) => turns.map((t) => `$ ${t.command}\n(exit ${t.code})\n${t.output}`).join('\n\n');
  const report = workupPair({
    rawRecord: { taskId: 'synthetic-identity', metrics: { success: true, toolCalls: 1 }, _transcriptText: fmt(turnsRaw) },
    slimRecord: { taskId: 'synthetic-identity', metrics: { success: false, toolCalls: 1 }, _transcriptText: fmt(turnsSlim) },
    verdicts: { raw: { verdict: 'correct' }, slimout: { verdict: 'incorrect' } },
  });
  assert.equal(report.responsibility, 'compression-attributable');
  assert.equal(report.regressionCandidate, true);
  const causes = new Set(report.causes.map((c) => c.cause));
  assert.ok(causes.has('numeric distinction collapsed'), [...causes].join(','));
});

test('attributeRemoval locates the rung where identity loss begins', () => {
  const { turnsRaw, turnsSlim } = pairForIdentityBug();
  const div = findFirstDivergence(turnsRaw, turnsSlim);
  const lines = div.lastFilteredLoss.missingLines;
  const attr = attributeRemoval({
    rawOutput: turnsRaw[0].output,
    missingLines: lines,
    parser: PARSERS.vitest,
  });
  assert.ok(attr.suspectedStage);
  assert.ok(attr.rungs.length === 3);
});

// --- responsibility classification -------------------------------------------------

function mkRec(over = {}) {
  return Object.assign({ taskId: 't', metrics: { success: false, toolCalls: 3 }, failureMode: 'no-fix' }, over);
}

test('infrastructure errors dominate before any compression attribution', () => {
  const r = workupPair({
    rawRecord: mkRec({ _transcriptText: '$ npm test' }),
    slimRecord: mkRec({ metrics: { success: false, toolCalls: 0, agentError: 'model skipped: HTTP 429' }, failureMode: 'crash' }),
    verdicts: null,
  });
  assert.equal(r.responsibility, 'infrastructure error');
  assert.equal(r.regressionCandidate, false);
});

test('judge error detected from identical submissions with different verdicts', () => {
  const t = '$ npm test\n(exit 1)\nx';
  const r = workupPair({
    rawRecord: { taskId: 't', submitted: 'changed billing.ts', metrics: { success: true }, _transcriptText: t },
    slimRecord: { taskId: 't', submitted: 'Changed billing.ts', metrics: { success: true }, _transcriptText: t },
    verdicts: { raw: { verdict: 'correct' }, slimout: { verdict: 'incorrect' } },
  });
  assert.equal(r.responsibility, 'judge error');
});

test('model randomness when arms diverge with byte-identical prior context', () => {
  const out = 'some identical output\nline two';
  const turnsRaw = [{ command: 'git status', code: 0, output: out }];
  const turnsSlim = [{ command: 'git diff', code: 0, output: out }];
  // Emulate via workupPair transcript text
  const fmt = (turns) => turns.map((t) => `$ ${t.command}\n(exit ${t.code})\n${t.output}`).join('\n\n');
  const r = workupPair({
    rawRecord: { taskId: 't', metrics: { success: true }, _transcriptText: fmt(turnsRaw) },
    slimRecord: { taskId: 't', metrics: { success: false }, _transcriptText: fmt(turnsSlim) },
    verdicts: { raw: { verdict: 'correct' }, slimout: { verdict: 'incorrect' } },
  });
  assert.equal(r.responsibility, 'unrelated agent divergence');
  assert.ok(r.causes.some((c) => c.cause === 'model randomness'));
});
