'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { wilsonInterval } = require('../src/equivalence');
const reviews = require('../benchmark/reviews-lib');

function record(overrides = {}) {
  return {
    taskId: overrides.taskId || 't1',
    arm: overrides.arm || 'raw',
    verdict: overrides.verdict || 'correct',
    model: overrides.model || 'gpt-4o',
    ...overrides,
  };
}

// --- Spot-check selection -------------------------------------------------------

test('pickSpotChecks respects rate, min floor and pool cap', () => {
  const rows = Array.from({ length: 100 }, (_, i) => record({ taskId: `t${i}` }));
  assert.equal(reviews.pickSpotChecks(rows, { rate: 0.1, min: 20 }).length, 20);
  assert.equal(reviews.pickSpotChecks(rows, { rate: 0.5, min: 5 }).length, 50);
  assert.equal(reviews.pickSpotChecks(rows.slice(0, 8), { rate: 1, min: 20 }).length, 8);
  assert.equal(reviews.pickSpotChecks([], {}).length, 0);
});

test('pickSpotChecks reviews wins AND failures across arms and models', () => {
  const rows = [];
  for (let i = 0; i < 60; i++) rows.push(record({ taskId: `w${i}`, arm: i % 2 ? 'slimout' : 'raw', verdict: 'correct', model: 'gpt-4o' }));
  for (let i = 0; i < 40; i++) rows.push(record({ taskId: `f${i}`, arm: i % 2 ? 'slimout' : 'raw', verdict: 'incorrect', model: 'claude-3-haiku' }));
  const picked = reviews.pickSpotChecks(rows, { rate: 0.2, seed: 11 });
  const byVerdict = new Set(picked.map((p) => p.verdict));
  const byArm = new Set(picked.map((p) => p.arm));
  const byModel = new Set(picked.map((p) => p.model));
  assert.deepEqual([...byVerdict].sort(), ['correct', 'incorrect']);
  assert.deepEqual([...byArm].sort(), ['raw', 'slimout']);
  assert.deepEqual([...byModel].sort(), ['claude-3-haiku', 'gpt-4o']);
});

test('pickSpotChecks is deterministic under a seed and issues unique reviewIds', () => {
  const rows = Array.from({ length: 50 }, (_, i) => record({ taskId: `t${i}`, verdict: i % 3 ? 'correct' : 'partial' }));
  const a = reviews.pickSpotChecks(rows, { rate: 0.2, seed: 99 });
  const b = reviews.pickSpotChecks(rows, { rate: 0.2, seed: 99 });
  assert.deepEqual(a.map((p) => p.reviewId), b.map((p) => p.reviewId));
  assert.equal(new Set(a.map((p) => p.reviewId)).size, a.length);
  for (const id of a.map((p) => p.reviewId)) assert.match(id, /^spot-\d{4}-t\d+-\w+$/);
});

// --- JSONL queue round-trip --------------------------------------------------------

const tmpDir = path.join(os.tmpdir(), `slimout-reviews-test-${process.pid}`);
const queuePath = path.join(tmpDir, 'nested', 'review-queue.jsonl');

test('writeReviewQueue / readReviewQueue round-trip JSONL exactly', () => {
  const items = [
    { reviewId: 'spot-0001-t1-raw', taskId: 't1', arm: 'raw', verdict: 'correct' },
    { reviewId: 'spot-0002-t2-slimout', taskId: 't2', arm: 'slimout', verdict: 'incorrect' },
  ];
  try {
    const written = reviews.writeReviewQueue(items, queuePath);
    assert.equal(written.written, 2);
    assert.equal(written.path, queuePath);
    const raw = fs.readFileSync(queuePath, 'utf8');
    assert.equal(raw.endsWith('\n'), true);
    assert.equal(raw.trim().split('\n').length, 2);
    assert.deepEqual(reviews.readReviewQueue(queuePath), items);

    reviews.writeReviewQueue([], path.join(tmpDir, 'empty.jsonl'));
    assert.deepEqual(reviews.readReviewQueue(path.join(tmpDir, 'empty.jsonl')), []);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('readReviewQueue fails loud on corrupt lines', () => {
  try {
    const badPath = path.join(tmpDir, 'bad.jsonl');
    fs.mkdirSync(tmpDir, { recursive: true });
    fs.writeFileSync(badPath, '{"ok":1}\nnot json\n');
    assert.throws(() => reviews.readReviewQueue(badPath), /line 2 is not valid JSON/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// --- Merging human decisions ---------------------------------------------------------

test('mergeHumanReviews attaches humanVerdict/notes and validates strictly', () => {
  fs.mkdirSync(tmpDir, { recursive: true });
  try {
    const queue = [
      { reviewId: 'r1', taskId: 't1', arm: 'raw', verdict: 'correct', model: 'm' },
      { reviewId: 'r2', taskId: 't2', arm: 'slimout', verdict: 'incorrect', model: 'm' },
      { reviewId: 'r3', taskId: 't3', arm: 'slimout', verdict: 'partial', model: 'm' },
    ];
    const qPath = path.join(tmpDir, 'q.jsonl');
    reviews.writeReviewQueue(queue, qPath);
    const dPath = path.join(tmpDir, 'd.jsonl');
    fs.writeFileSync(dPath, [
      JSON.stringify({ reviewId: 'r1', verdict: 'correct', notes: 'agrees' }),
      JSON.stringify({ reviewId: 'r2', verdict: 'partial' }),
      JSON.stringify({ reviewId: 'unknown-x', verdict: 'correct' }),
      JSON.stringify({ reviewId: 'r3', verdict: 'bananas' }),
      JSON.stringify({ reviewId: 'r1', verdict: 'incorrect' }),
      '{"broken',
    ].join('\n'));

    const { merged, errors } = reviews.mergeHumanReviews(qPath, dPath);
    assert.equal(merged.length, 2);
    const r1 = merged.find((m) => m.reviewId === 'r1');
    assert.equal(r1.humanVerdict, 'correct');
    assert.equal(r1.humanNotes, 'agrees');
    const r2 = merged.find((m) => m.reviewId === 'r2');
    assert.equal(r2.humanVerdict, 'partial');
    assert.equal(r2.humanNotes, null);

    assert.equal(errors.length, 4);
    assert.match(errors.join('\n'), /unknown reviewId 'unknown-x'/);
    assert.match(errors.join('\n'), /verdict must be one of/);
    assert.match(errors.join('\n'), /duplicate decision for reviewId 'r1'/);
    assert.match(errors.join('\n'), /not valid JSON/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// --- Human-vs-judge agreement ------------------------------------------------------------

test('humanAgreement computes exact agreement, confusion cells and Wilson CI', () => {
  const judgeRecords = [
    { reviewId: 'a', verdict: 'correct' },
    { reviewId: 'b', verdict: 'incorrect' },
    { reviewId: 'c', verdict: 'partial' },
    { reviewId: 'd', verdict: 'unverifiable' },
    { reviewId: 'e', verdict: 'correct' },
    { reviewId: 'f', verdict: 'partial' },
  ];
  const humanRecords = [
    { reviewId: 'a', humanVerdict: 'correct' },   // confirmed
    { reviewId: 'b', humanVerdict: 'partial' },   // upgraded
    { reviewId: 'c', humanVerdict: 'incorrect' }, // overturned
    { reviewId: 'd', humanVerdict: 'unverifiable' }, // confirmed
    { reviewId: 'e', verdict: 'incorrect' },      // overturned via verdict field
    { reviewId: 'no-such-judge', humanVerdict: 'correct' }, // unmatched: ignored
  ];
  const agg = reviews.humanAgreement(judgeRecords, humanRecords);
  assert.equal(agg.pairs, 5);
  assert.equal(agg.agreed, 2);
  assert.ok(Math.abs(agg.exactRate - 0.4) < 1e-12);
  assert.deepEqual(agg.confusion, { confirmed: 2, upgraded: 1, overturned: 2 });
  assert.deepEqual(agg.wilson, wilsonInterval(2, 5));
});

test('humanAgreement ranks unverifiable below incorrect on the ordinal scale', () => {
  const judgeRecords = [
    { reviewId: 'x', verdict: 'unverifiable' },
    { reviewId: 'y', verdict: 'correct' },
  ];
  const humanRecords = [
    { reviewId: 'x', humanVerdict: 'incorrect' }, // human higher than unverifiable -> upgraded
    { reviewId: 'y', humanVerdict: 'unverifiable' }, // human lower -> overturned
  ];
  const agg = reviews.humanAgreement(judgeRecords, humanRecords);
  assert.deepEqual(agg.confusion, { confirmed: 0, upgraded: 1, overturned: 1 });
  assert.equal(agg.exactRate, 0);
});

test('humanAgreement handles empty input without dividing by zero', () => {
  const agg = reviews.humanAgreement([], []);
  assert.deepEqual(agg, { pairs: 0, agreed: 0, exactRate: 0, wilson: wilsonInterval(0, 0), confusion: { confirmed: 0, upgraded: 0, overturned: 0 } });
});
