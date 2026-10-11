'use strict';

// Regression coverage for delta-only mode (opt-in) and the line-ending
// normalization the novelty diff depends on.
//
// Delta-only is the one place Slimout substitutes something for the command's
// output rather than compressing it, so its safety argument is pinned here:
// opt-in, never fired on novel output, always carrying a recovery reference,
// and always announcing itself. The CRLF tests exist because the diff's line
// splitting is the load-bearing detail — on Windows a CRLF-vs-LF comparison
// reports every line as changed, which turns "show me only what changed" into
// "show me everything, relabelled".

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { tempDir } = require('./helpers/tempdir');

const { compress } = require('../src/pipeline');
const { splitLines, diffLines, assessNovelty } = require('../src/context/history');
const delta = require('../src/delta');

/** A project directory with the recovery store enabled (`.slimout/` present). */
function project(t) {
  const dir = tempDir(t, 'slimout-delta-');
  fs.mkdirSync(path.join(dir, '.slimout'), { recursive: true });
  return dir;
}

const LINES = Array.from({ length: 300 }, (_, i) => `  src/m${i}.js: pass`);
LINES[10] = '  src/m10.js: fail timeout';
const BIG = LINES.join('\n');
const BIG_PLUS = `${BIG}\n  src/extra.js: NEW FAIL`;

// ---------------------------------------------------------------------------
// line-ending normalization (the diff's correctness floor)
// ---------------------------------------------------------------------------

test('splitLines normalizes CRLF so a line is a line regardless of transport', () => {
  assert.deepEqual(splitLines('a\r\nb\r\nc'), ['a', 'b', 'c']);
  assert.deepEqual(splitLines('a\rb'), ['a', 'b'], 'a lone CR is still a line break');
  assert.deepEqual(splitLines('a\nb'), ['a', 'b']);
});

test('CRLF output is a duplicate of the same output in LF', () => {
  const d = diffLines('a\r\nb\r\nc', 'a\nb\nc');
  assert.equal(d.addedCount, 0, 'no line changed');
  assert.equal(d.removedCount, 0);
  assert.equal(d.unchangedCount, 3);
  assert.equal(d.similarity, 1);
});

test('a CRLF log compared against an LF log is not reported as all-new', () => {
  // The exact regression: before normalization, every line carried a trailing
  // \r on one side only, so the multiset intersection was empty and the delta
  // became the entire output.
  const a = assessNovelty(LINES.join('\r\n'), LINES.join('\n'));
  assert.equal(a.status, 'duplicate', 'endings must not manufacture novelty');
});

test('one genuinely new line is one new line, not the whole buffer', () => {
  const d = diffLines(LINES.join('\r\n'), `${LINES.join('\r\n')}\r\n  src/extra.js: NEW FAIL`);
  assert.equal(d.addedCount, 1);
  assert.equal(d.removedCount, 0);
  assert.equal(d.unchangedCount, 300);
});

// ---------------------------------------------------------------------------
// the module's pure decisions
// ---------------------------------------------------------------------------

test('shouldEmitDelta is opt-in and never fires on novel output', () => {
  assert.equal(delta.shouldEmitDelta({ status: 'near' }, {}), false, 'off unless asked');
  assert.equal(delta.shouldEmitDelta({ status: 'near' }, { deltaOnly: true }), true);
  assert.equal(delta.shouldEmitDelta({ status: 'novel' }, { deltaOnly: true }), false);
  assert.equal(delta.shouldEmitDelta(null, { deltaOnly: true }), false);
});

test('an identical verdict says so rather than emitting nothing', () => {
  const out = delta.deltaOnlyEmit({
    status: 'duplicate', previousRef: '§slimout:ref:abc§',
    addedLines: 0, removedLines: 0, unchangedLines: 0,
  });
  assert.equal(out.identical, true);
  // An empty tool result reads as "the command produced nothing" — a different
  // and wrong claim, so the verdict line is mandatory.
  assert.match(out.output, /identical output, nothing new/);
  assert.match(out.output, /§slimout:ref:abc§/);
});

test('the delta header always names the reference that keeps it recoverable', () => {
  const out = delta.deltaOnlyEmit({
    status: 'near', previousRef: '§slimout:ref:deadbeef§',
    addedLines: 1, removedLines: 0, unchangedLines: 300,
  });
  assert.match(out.output, /delta vs previous run/);
  assert.match(out.output, /§slimout:ref:deadbeef§/);
  assert.match(out.output, /slimout expand §slimout:ref:deadbeef§/);
});

test('new lines come from the structured diff, not by re-parsing rendered text', () => {
  const structured = { added: ['  new line'], removed: [], addedCount: 1, removedCount: 0, unchangedCount: 5 };
  const lines = delta.extractNewLines({ delta: 'New lines:\n  from-rendering' }, structured);
  assert.deepEqual(lines, ['  new line']);
});

test('the rendered-delta fallback still recovers lines when no diff is carried', () => {
  const lines = delta.extractNewLines({ delta: 'Previously seen 5 lines; 1 new, 0 removed.\n\nNew lines:\n  only line' });
  assert.deepEqual(lines, ['only line'], 'the formatDelta indent must be stripped, not doubled');
});

test('computeDelta leaves novel text untouched', () => {
  const r = delta.computeDelta('a\nb\nc', 'completely\ndifferent\ncontent\nhere\nnow', { ref: '§slimout:ref:x§' });
  assert.equal(r.applicable, false);
  assert.equal(r.output, 'completely\ndifferent\ncontent\nhere\nnow');
});

// ---------------------------------------------------------------------------
// the similarity metric itself
// ---------------------------------------------------------------------------

const mkLines = (n, p) => Array.from({ length: n }, (_, i) => `${p} ${i}`);

test('two disjoint buffers of equal length are novel, not near-duplicates', () => {
  // The regression that matters most: the shipped metric credited
  // min(added, removed) as overlap, so 300 unrelated lines replacing 300 others
  // scored similarity 1.0 and classified as `near`. In deltaOnly mode that
  // would have replaced the entire output with a delta showing every line as
  // "new" — the exact opposite of the feature.
  const a = assessNovelty(mkLines(300, 'alpha').join('\n'), mkLines(300, 'beta').join('\n'));
  assert.equal(a.status, 'novel');
  assert.equal(a.similarity, 0);
});

test('a shrunken re-run of entirely seen lines is near, not novel', () => {
  // The opposite failure: dividing by the larger buffer scored a suite that now
  // emits 100 lines where it used to emit 1000 (all already seen) as 0.1.
  const a = assessNovelty(mkLines(1000, 'line').join('\n'), mkLines(100, 'line').join('\n'));
  assert.equal(a.status, 'near');
  assert.equal(a.similarity, 1, 'every line shown has been seen');
});

test('similarity is the share of the current buffer already seen', () => {
  const d = diffLines(mkLines(1000, 'line').join('\n'), [...mkLines(50, 'line'), ...mkLines(50, 'other')].join('\n'));
  assert.equal(d.unchangedCount, 50);
  assert.equal(d.similarity, 0.5, '50 of the 100 lines shown are not new');
});

test('one repeated line in a huge log is still recognised as seen', () => {
  const a = assessNovelty(mkLines(10000, 'line').join('\n'), 'line 5');
  assert.equal(a.status, 'near', 'the only line shown has been seen before');
});

// ---------------------------------------------------------------------------
// end-to-end through the pipeline
// ---------------------------------------------------------------------------

test('deltaOnly is off by default: an identical re-run still emits the full text', (t) => {
  const dir = project(t);
  compress({ output: BIG, exitCode: 1, cwd: dir, argv: [] });
  const r = compress({ output: BIG, exitCode: 1, cwd: dir, argv: [] });
  assert.equal(r.deltaOnly, undefined);
  assert.ok(r.novelty, 'novelty is still reported as evidence');
  assert.equal(r.novelty.status, 'duplicate');
});

test('an identical re-run with deltaOnly emits the one-line verdict', (t) => {
  const dir = project(t);
  compress({ output: BIG, exitCode: 1, cwd: dir, argv: [] });
  const r = compress({ output: BIG, exitCode: 1, cwd: dir, argv: [], deltaOnly: true });
  assert.equal(r.deltaOnly, true);
  assert.match(r.output, /identical output, nothing new/);
  assert.ok(r.recovery, 'the full text stays reachable');
  assert.match(r.output, new RegExp(r.recovery.ref.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
});

test('a near-duplicate emits the header plus only the new lines', (t) => {
  const dir = project(t);
  compress({ output: BIG, exitCode: 1, cwd: dir, argv: [] });
  const r = compress({ output: BIG_PLUS, exitCode: 1, cwd: dir, argv: [], deltaOnly: true });
  assert.equal(r.deltaOnly, true);
  assert.match(r.output, /1 new, 0 removed/);
  assert.match(r.output, /src\/extra\.js: NEW FAIL/);
  // The 300 unchanged lines must NOT be re-emitted; that is the whole point.
  assert.ok(!/src\/m7\.js/.test(r.output), 'unchanged lines are omitted');
});

test('novel output is never rewritten by deltaOnly', (t) => {
  const dir = project(t);
  compress({ output: BIG, exitCode: 1, cwd: dir, argv: [] });
  const novel = Array.from({ length: 300 }, (_, i) => `  totally/different/file${i}.js: ERROR`).join('\n');
  const r = compress({ output: novel, exitCode: 1, cwd: dir, argv: [], deltaOnly: true });
  assert.notEqual(r.deltaOnly, true, 'a delta larger than the text is not a compression');
  assert.ok(!/delta vs previous run/.test(r.output));
});

test('the emitted delta keeps the full output recoverable at the named reference', (t) => {
  const dir = project(t);
  compress({ output: BIG, exitCode: 1, cwd: dir, argv: [] });
  const r = compress({ output: BIG_PLUS, exitCode: 1, cwd: dir, argv: [], deltaOnly: true });
  const { ContextStore, normalizeRef } = require('../src/context/store');
  const stored = new ContextStore({ cwd: dir }).get(normalizeRef(r.recovery.ref));
  assert.ok(stored, 'the reference resolves');
  // Everything the delta omitted must still be in the stored original.
  assert.match(stored, /src\/m7\.js: pass/);
  assert.match(stored, /src\/extra\.js: NEW FAIL/);
});

test('CRLF input does not defeat deltaOnly (the Windows transport case)', (t) => {
  const dir = project(t);
  const crlf = LINES.join('\r\n');
  compress({ output: crlf, exitCode: 1, cwd: dir, argv: [] });
  const r = compress({ output: crlf, exitCode: 1, cwd: dir, argv: [], deltaOnly: true });
  assert.equal(r.deltaOnly, true);
  assert.match(r.output, /identical output, nothing new/);
});

test('a CRLF run followed by the same run in LF is still a duplicate', (t) => {
  const dir = project(t);
  compress({ output: LINES.join('\r\n'), exitCode: 1, cwd: dir, argv: [] });
  const r = compress({ output: LINES.join('\n'), exitCode: 1, cwd: dir, argv: [], deltaOnly: true });
  assert.equal(r.novelty.status, 'duplicate');
  assert.match(r.output, /identical output, nothing new/);
});

test('deltaOnly recomputes the reported reduction against what it actually emitted', (t) => {
  const dir = project(t);
  compress({ output: BIG, exitCode: 1, cwd: dir, argv: [] });
  const full = compress({ output: BIG_PLUS, exitCode: 1, cwd: dir, argv: [] });
  const d = compress({ output: BIG_PLUS, exitCode: 1, cwd: dir, argv: [], deltaOnly: true });
  assert.ok(d.output.length < full.output.length, 'the delta is smaller than the compressed full text');
  assert.ok(d.reductionPct >= full.reductionPct, 'and reports at least as much reduction');
});
