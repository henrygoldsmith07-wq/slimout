'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { timeBest, evaluatePaired, generateSyntheticTasks } = require('../benchmark/paired');

test('timeBest runs the function repeats times and keeps the minimum duration', () => {
  let calls = 0;
  const ticks = [0, 10, 100, 104, 200, 207];
  let i = 0;
  const now = () => ticks[i++];
  const best = timeBest(() => { calls++; }, 3, now);
  assert.equal(calls, 3);
  assert.equal(best, 4);
});

test('paired latency scope describes the symmetric tokenize + needle-check measurement', () => {
  const tasks = generateSyntheticTasks({ count: 5 });
  const res = evaluatePaired(tasks);
  const note = res.netSavings.latencyAdjusted.note;
  assert.match(note, /tokenize \+ needle check/);
  assert.match(note, /raw/);
  assert.match(note, /SLIMOUT/);
});

test('both arms record a latency sample per task', () => {
  const tasks = generateSyntheticTasks({ count: 5 });
  const res = evaluatePaired(tasks);
  for (const r of res.results) {
    assert.ok(Number.isFinite(r.latencyMsRaw) && r.latencyMsRaw >= 0);
    assert.ok(Number.isFinite(r.latencyMsSlimout) && r.latencyMsSlimout >= 0);
  }
  assert.ok(res.stats.avgLatencyRaw >= 0);
  assert.ok(res.stats.avgLatencySlimout >= 0);
});
