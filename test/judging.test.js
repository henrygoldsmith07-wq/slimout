'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { wilsonInterval } = require('../src/equivalence');
const judges = require('../benchmark/judges-lib');

// --- Independence ------------------------------------------------------------

test('selectJudge rejects a judge that appears in candidateModels', () => {
  assert.throws(() => judges.selectJudge({ judgeModel: 'gpt-4o', candidateModels: ['gpt-4o', 'mock'] }), /independence violated/);
  assert.throws(() => judges.selectJudge({ judgeModel: 'x', candidateModels: ['a', 'x'] }), Error);
});

test('selectJudge resolves provider from MODEL_REGISTRY; unknown models get null', () => {
  const known = judges.selectJudge({ judgeModel: 'gpt-4o-mini', candidateModels: ['claude-3.5-sonnet'] });
  assert.deepEqual(known, { model: 'gpt-4o-mini', provider: 'openai', independent: true });
  const unknown = judges.selectJudge({ judgeModel: 'mystery-model-v2', candidateModels: [] });
  assert.equal(unknown.provider, null);
  assert.equal(unknown.independent, true);
  assert.throws(() => judges.selectJudge({ judgeModel: '', candidateModels: [] }), TypeError);
});

// --- Prompt construction -------------------------------------------------------

test('buildJudgePrompt embeds task, verification command and scrubbed transcript only', () => {
  const prompt = judges.buildJudgePrompt({
    task: { id: 't1', prompt: 'fix the bug', tests: { pass: 'npm test' } },
    transcriptScrubbed: 'agent edited billing.ts, all 12 tests pass',
  });
  assert.match(prompt, /fix the bug/);
  assert.match(prompt, /npm test/);
  assert.match(prompt, /all 12 tests pass/);
  for (const verdict of judges.VERDICT_ENUM) assert.ok(prompt.includes(verdict));
  assert.match(prompt, /STRICT JSON/);
});

// --- Tolerant parsing -----------------------------------------------------------

test('parseVerdictJson accepts clean, fenced and prose-wrapped JSON', () => {
  const clean = judges.parseVerdictJson('{"verdict":"correct","reason":"tests pass","evidenceSpan":"all green"}');
  assert.deepEqual(clean, { verdict: 'correct', reason: 'tests pass', evidenceSpan: 'all green' });

  const fenced = judges.parseVerdictJson('```json\n{"verdict": "partial", "reason": "half done"}\n```');
  assert.equal(fenced.verdict, 'partial');
  assert.equal(fenced.evidenceSpan, null);

  const wrapped = judges.parseVerdictJson('My grading: {"verdict":"incorrect","reason":"no fix applied"} hope this helps!');
  assert.equal(wrapped.verdict, 'incorrect');
});

test('parseVerdictJson normalizes case, clips long reasons to 50 words', () => {
  const parsed = judges.parseVerdictJson('{"verdict":"CORRECT","reason":"' + Array.from({ length: 80 }, (_, i) => `w${i}`).join(' ') + '"}');
  assert.equal(parsed.verdict, 'correct');
  assert.equal(parsed.reason.split(/\s+/).length, judges.REASON_MAX_WORDS);
  assert.equal(parsed.reason, Array.from({ length: 50 }, (_, i) => `w${i}`).join(' '));
});

test('parseVerdictJson returns null on garbage and on out-of-enum verdicts', () => {
  for (const bad of ['', '   ', 'no json here', '{"verdict":"maybe"}', '{"reason":"no verdict field"}', '[1,2,3]', '{"verdict":123}', '}}{']) {
    assert.equal(judges.parseVerdictJson(bad), null, `expected null for ${JSON.stringify(bad)}`);
  }
});

// --- judgeRun --------------------------------------------------------------------

function record(overrides = {}) {
  return {
    taskId: 't9',
    arm: 'slimout',
    model: 'gpt-4o',
    task: { prompt: 'do the thing', tests: { pass: 'npm test' } },
    transcriptScrubbed: 'scrubbed lines here',
    ...overrides,
  };
}

test('judgeRun returns a parsed verdict via injected callModel', async () => {
  const judge = judges.selectJudge({ judgeModel: 'claude-3-haiku', candidateModels: ['gpt-4o'] });
  let capturedPrompt;
  const out = await judges.judgeRun(record(), {
    callModel: async (modelId, prompt) => {
      capturedPrompt = `${modelId}:${prompt}`;
      return '{"verdict":"partial","reason":"compiles but one test still fails","evidenceSpan":"1 failing"}';
    },
    judge,
  });
  assert.match(capturedPrompt, /^claude-3-haiku:/);
  assert.equal(out.taskId, 't9');
  assert.equal(out.arm, 'slimout');
  assert.equal(out.judge, 'claude-3-haiku');
  assert.equal(out.verdict, 'partial');
  assert.equal(out.error, undefined);
});

test('judgeRun never throws: model errors degrade to unverifiable', async () => {
  const judge = judges.selectJudge({ judgeModel: 'mock', candidateModels: [] });
  const thrown = await judges.judgeRun(record(), { callModel: async () => { throw new Error('429 rate limited'); }, judge });
  assert.equal(thrown.verdict, 'unverifiable');
  assert.match(thrown.error, /429 rate limited/);
  assert.equal(thrown.taskId, 't9');

  const unparsable = await judges.judgeRun(record(), { callModel: async () => 'I cannot grade this today', judge });
  assert.equal(unparsable.verdict, 'unverifiable');
  assert.match(unparsable.error, /unparsable/);

  const noFn = await judges.judgeRun(record(), { callModel: undefined, judge });
  assert.equal(noFn.verdict, 'unverifiable');

  const syncFn = await judges.judgeRun(record(), { callModel: () => '{"verdict":"correct","reason":"ok"}', judge });
  assert.equal(syncFn.verdict, 'correct');

  const nonString = await judges.judgeRun(record(), { callModel: async () => ({ text: '{"verdict":"incorrect","reason":"bad"}' }), judge });
  assert.equal(nonString.verdict, 'incorrect');
});

// --- Agreement statistics ---------------------------------------------------------

test('agreementStats computes exact rates and delegates Wilson CI to equivalence.js', () => {
  const rows = [
    { taskId: 'a', verdict: 'correct', success: true },
    { taskId: 'b', verdict: 'correct', success: false },
    { taskId: 'c', verdict: 'incorrect', success: false },
  ];
  const stats = judges.agreementStats(rows);
  assert.equal(stats.n, 3);
  assert.equal(stats.agreed, 2);
  assert.ok(Math.abs(stats.rate - 2 / 3) < 1e-12);
  assert.deepEqual(stats.wilson, wilsonInterval(2, 3));
});

test('agreementStats treats unverifiable-vs-success as disagreement and accepts Maps', () => {
  const map = new Map([
    ['a', { verdict: 'unverifiable', success: true }],
    ['b', { verdict: 'incorrect', passed: false }],
    ['c', { verdict: 'correct', outcome: 1 }],
  ]);
  const stats = judges.agreementStats(map);
  assert.equal(stats.n, 3);
  assert.equal(stats.agreed, 2);
  assert.equal(judges.agreementStats([]).n, 0);
  assert.deepEqual(judges.agreementStats([]).wilson, wilsonInterval(0, 0));
});
