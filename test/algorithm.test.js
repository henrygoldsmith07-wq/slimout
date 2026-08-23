'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { collapseRuns, dedupLines } = require('../src/structural');
const { capHeadTail } = require('../src/parsers/util');
const { truncate } = require('../src/truncate');
const { redact } = require('../src/redact');

// --- collapseRuns -----------------------------------------------------------------

test('collapseRuns: global frequency kept as ×N suffix, first occurrence position', () => {
  const lines = ['Error A', 'ctx', 'Error A', 'Error A'];
  const out = collapseRuns(lines);
  assert.deepEqual(out, ['Error A  ×3', 'ctx']);
});

test('collapseRuns: non-consecutive duplicates counted across whole input', () => {
  const out = collapseRuns(['a', 'b', 'a', 'c', 'a']);
  assert.deepEqual(out, ['a  ×3', 'b', 'c']);
});

test('collapseRuns: singletons untouched (no suffix)', () => {
  const lines = ['x', 'y', 'z'];
  assert.deepEqual(collapseRuns(lines), ['x', 'y', 'z']);
});

test('collapseRuns: near-duplicate digit runs collapse with ~ and keep last variant', () => {
  const lines = [
    'Connection refused port=5000',
    'Connection refused port=5010',
    'Connection refused port=5020',
    'other',
    'Connection refused port=9999',
    'Connection refused port=9998',
  ];
  const out = collapseRuns(lines);
  assert.equal(out[0], 'Connection refused port=5000  ×3~');
  assert.equal(out[1], 'Connection refused port=5020');
  assert.ok(out.some((l) => l === 'other'));
});

test('collapseRuns: prose without digits never near-collapsed', () => {
  const lines = ['alpha one', 'alpha two', 'alpha three'];
  assert.equal(collapseRuns(lines).length, 3);
});

test('collapseRuns: empty/whitespace lines preserved as-is', () => {
  const lines = ['', 'a', '', 'a'];
  const out = collapseRuns(lines);
  assert.equal(out.filter((l) => l.trim() === '').length, 2);
  assert.ok(out.includes('a  ×2'));
});

test('collapseRuns vs dedupLines: same distinct count, but runs preserve frequency', () => {
  const lines = Array.from({ length: 50 }, () => 'Error: dup at src/app.ts:10:5').concat(['Error: real at src/app.ts:42:10']);
  assert.equal(dedupLines(lines).length, 2);
  const out = collapseRuns(lines);
  assert.equal(out.length, 2);
  assert.match(out[0], /×50$/);
});

// --- capHeadTail scored selection ---------------------------------------------------

test('capHeadTail: keeps highest-scored lines over first-come noise, original order', () => {
  // 12 matched lines; budget forces selection. The high-signal assertion line sits LAST.
  const kept = [];
  for (let i = 0; i < 11; i++) kept.push(`FAIL header ${i}`);
  kept.push('AssertionError: expected 1 to equal 2 — src/app.test.ts:42:5');
  const out = capHeadTail(kept, 6);
  assert.ok(out.length <= 6 + 5 || out.length <= 6); // head+tail shape
  assert.ok(out.some((l) => /AssertionError/.test(l)), 'root-cause line evicted by noise');
});

test('capHeadTail: under budget returns input unchanged', () => {
  const kept = ['FAIL a', 'Error b'];
  assert.deepEqual(capHeadTail(kept, 10), kept);
});

test('capHeadTail: tail always survives capping', () => {
  const kept = Array.from({ length: 30 }, (_, i) => `line ${i}`);
  const out = capHeadTail(kept, 8);
  assert.equal(out[out.length - 1], 'line 29');
  assert.ok(out.length <= 8);
});

// --- truncate char budget ------------------------------------------------------------

test('truncate: emitted never exceeds maxChars even for huge single line', () => {
  const huge = 'x'.repeat(20000) + '\n' + 'y'.repeat(20000);
  const { emitted, truncated } = truncate(huge, { headLines: 20, tailLines: 5, maxChars: 4000 });
  assert.equal(truncated, true);
  assert.ok(emitted.length <= 4000, `emitted ${emitted.length} > 4000`);
  assert.ok(emitted.endsWith('…'));
});

test('truncate: surrogate pair at cut boundary is not split', () => {
  // Build a line where the cut lands between the two halves of an emoji.
  const pad = 'a'.repeat(3999);
  const huge = pad + '😀'.repeat(10) + '\n' + 'b'.repeat(100);
  const { emitted } = truncate(huge, { headLines: 20, tailLines: 5, maxChars: 4000 });
  assert.ok(emitted.length <= 4001);
  // No lone high surrogate right before the ellipsis
  const beforeEllipsis = emitted.charCodeAt(emitted.length - 2);
  assert.ok(!(beforeEllipsis >= 0xd800 && beforeEllipsis <= 0xdbff));
});

// --- redact single-pass parity --------------------------------------------------------

test('redact: counts match occurrences; backref replacement still works', () => {
  const tok1 = 'ghp_' + 'a'.repeat(25);
  const tok2 = 'ghp_' + 'c'.repeat(25);
  const text = [
    'secret="supersecret123"',
    'bearer ' + 'B'.repeat(20),
    'no secrets here',
    `https://git.invalid/${tok1}`,
    `raw ${tok2} inline`,
  ].join('\n');
  const { text: out, redactions } = redact(text, { enabled: true });
  assert.ok(!out.includes(tok1));
  assert.ok(!out.includes(tok2));
  assert.match(out, /\[REDACTED-GITHUB-TOKEN\]/);
  assert.match(out, /secret="\[REDACTED\]"/); // $1$2 backrefs preserve label + quote
  assert.ok(!out.includes('supersecret123'));
  const gh = redactions.find((r) => r.pattern === 'github-token');
  assert.equal(gh.count, 2);
});

test('redact: disabled or empty is identity', () => {
  assert.equal(redact('secret token abc123', { enabled: false }).text, 'secret token abc123');
  assert.equal(redact('', { enabled: true }).text, '');
});
