'use strict';

// Subject-fact retention: the signal that makes "did we keep what this output
// was ABOUT?" answerable, independently of whether any lines survived verbatim.
//
// This exists because `computeConfidence` cannot see the failure it was supposed
// to catch. `criticalCoverage` and `fieldRetention` both return their
// empty-input value of 1 when the raw output has no error-shaped lines, so a
// `git diff` — which is entirely `+`/`-` lines and no errors — was reduced to
// `✓ passed (27 lines suppressed)` and reported at confidence 1.00: every change
// destroyed, with full certainty.

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  collectSubjectFacts,
  subjectRetention,
  subjectVetoed,
  DEFAULT_SUBJECT_FLOOR,
} = require('../src/subject.js');

test('a diff is measured as change facts, not as noise', () => {
  const facts = collectSubjectFacts([
    'diff --git a/src/a.ts b/src/a.ts',
    '@@ -10,7 +10,7 @@',
    '-  const x: number = "oops";',
    '+  const x: number = 1;',
  ].join('\n'));
  const cats = new Set([...facts.values()]);
  assert.ok(cats.has('change+'), 'added line must be a subject fact');
  assert.ok(cats.has('change-'), 'removed line must be a subject fact');
});

test('collapsing a diff to a summary line measures near-total loss', () => {
  const raw = [
    'diff --git a/src/a.ts b/src/a.ts',
    '@@ -10,7 +10,7 @@',
    '-  const x: number = "oops";',
    '+  const x: number = 1;',
    '-  return old;',
    '+  return next;',
  ].join('\n');
  const destroyed = subjectRetention(raw, '✓ passed (6 lines suppressed)');
  assert.ok(destroyed.measurable, 'the input has facts, so retention is measurable');
  assert.ok(
    destroyed.hardCoverage < 0.2,
    `expected near-total loss, got ${destroyed.hardCoverage}`
  );
  assert.ok(subjectVetoed(destroyed), 'a destroyed diff must be vetoed');
});

test('keeping the whole diff measures perfect retention and is not vetoed', () => {
  const raw = [
    'diff --git a/src/a.ts b/src/a.ts',
    '@@ -10,7 +10,7 @@',
    '-  const x: number = "oops";',
    '+  const x: number = 1;',
  ].join('\n');
  const kept = subjectRetention(raw, raw);
  assert.equal(kept.hardCoverage, 1);
  assert.equal(subjectVetoed(kept), null);
});

test('reformatting that keeps every fact still measures perfect retention', () => {
  // The search parser rewrites 400 hit lines into 40 file entries. Not one line
  // survives verbatim; every fact does. Line survival would score this ~0.
  const hits = [];
  for (let i = 0; i < 40; i++) {
    for (let j = 0; j < 10; j++) {
      hits.push(`src/mod${i}/svc.ts:${i * 10 + j + 1}: const user = get(${i});`);
    }
  }
  const raw = hits.join('\n');
  const grouped = [
    '400 matches in 40 files',
    ...Array.from({ length: 40 }, (_, i) => `src/mod${i}/svc.ts  (10 matches, lines ${i * 10 + 1}-${i * 10 + 10})`),
  ].join('\n');
  const r = subjectRetention(raw, grouped);
  assert.equal(r.hardCoverage, 1, 'every file is still named');
  assert.equal(subjectVetoed(r), null);
});

test('passing test rows are not subject facts', () => {
  // Without severity awareness, 800 passing vitest rows read as 800 facts and a
  // perfectly good compression measured as 16.7% retention.
  const clean = [
    ...Array.from({ length: 50 }, (_, i) => ` ✓ src/lib/mod${i}.test.ts > suite > case ${i} (2ms)`),
    ' Test Files  10 passed (10)',
    '      Tests  500 passed (500)',
  ].join('\n');
  const r = subjectRetention(clean, '✓ Test Files  10 passed (10)');
  assert.equal(r.hardCoverage, 1, 'nothing of consequence was lost');
  assert.equal(subjectVetoed(r), null);
});

test('assertion expected/actual values are facts', () => {
  const raw = 'AssertionError: expected 9000 to equal 8000';
  const facts = collectSubjectFacts(raw);
  const cats = new Set([...facts.values()]);
  assert.ok(cats.has('assert'), `expected an assert fact, got ${[...cats]}`);
});

test('output with no facts is unmeasurable, not a perfect score', () => {
  const r = subjectRetention('just some prose\nnothing structured here', 'something else');
  assert.equal(r.measurable, false);
  // Unmeasurable must not veto: there was nothing to lose.
  assert.equal(subjectVetoed(r), null);
});

test('the floor is a catastrophe guard, not a near-perfect requirement', () => {
  // At 0.9 the floor would forbid legitimately summarising a listing into
  // directory headers. At 0.5 it stops the catastrophes while permitting real
  // structural compression.
  assert.equal(DEFAULT_SUBJECT_FLOOR, 0.5);
  const justAbove = { measurable: true, hardCoverage: 0.51, hardRetained: 51, hardTotal: 100 };
  const justBelow = { measurable: true, hardCoverage: 0.49, hardRetained: 49, hardTotal: 100 };
  assert.equal(subjectVetoed(justAbove), null);
  assert.ok(subjectVetoed(justBelow));
});

test('retention reports which categories were lost', () => {
  const raw = [
    ' FAIL  src/a.test.ts > boom',
    'AssertionError: expected 1 to equal 2',
    ' ❯ src/a.ts:10:5',
  ].join('\n');
  const r = subjectRetention(raw, 'AssertionError: expected 1 to equal 2');
  assert.ok(r.measurable);
  assert.ok(r.hardCoverage < 1);
  assert.ok(Array.isArray(r.missing));
  assert.ok(r.missing.length > 0, 'a category must be named so the loss is explainable');
});

// ---------------------------------------------------------------------------
// Structured output: the shape the guard could not see at all
// ---------------------------------------------------------------------------

test('pretty-printed JSON records are measurable, not blind', () => {
  // In pretty-printed JSON a record's identity is a bare scalar on its own line
  // — `"name": "app-17"` — with no extension, keyword or runner shape near it.
  // Every pre-existing rule missed it, so `kubectl get pods -o json` over 200
  // pods measured ZERO facts and the veto reported the document as having
  // nothing to lose.
  const raw = JSON.stringify(
    Array.from({ length: 5 }, (_, i) => ({ apiVersion: 'v1', kind: 'Pod', metadata: { name: `app-${i}`, namespace: 'prod' } })),
    null, 2
  );
  const facts = collectSubjectFacts(raw);
  assert.ok(facts.size >= 5, `expected record identities, found ${facts.size}`);
  assert.ok([...facts.values()].includes('entry'));
  assert.ok([...facts.keys()].some((k) => k.endsWith('app-3')));
});

test('prose and quantity keys are not treated as record identities', () => {
  // If `message` or `count` counted, every log line becomes a hard fact and the
  // veto fires on correct compression. Only identity keys name a thing.
  const raw = JSON.stringify({ message: 'something went wrong in a long sentence', count: 42, bytes: 1024 }, null, 2);
  assert.equal(collectSubjectFacts(raw).size, 0);
});

test('silent loss is loss; disclosed omission is not', () => {
  const pods = (n) => JSON.stringify(
    Array.from({ length: n }, (_, i) => ({ kind: 'Pod', metadata: { name: `app-${i}` } })), null, 2
  );
  const raw = pods(60);

  // Cutting 60 records to 3 with no marker is the failure this module exists
  // for: the agent is left reasoning from a list it believes is complete.
  const silent = subjectRetention(raw, pods(3));
  assert.equal(silent.measurable, true);
  assert.equal(silent.silentLoss, true);
  assert.ok(silent.silentMissing > 0);
  assert.ok(subjectVetoed(silent), 'a silent 60->3 cut must be vetoed');

  // The same reduction that DECLARES what it dropped is a bounded, honest cap.
  const disclosed = subjectRetention(raw, `${pods(3)}\n… 57 items omitted …`);
  assert.equal(disclosed.silentLoss, false);
  assert.equal(disclosed.disclosed, 57);
  assert.equal(subjectVetoed(disclosed), null, 'a disclosed cap is not a safety failure');
});

test('an unrelated number near the word "omitted" cannot mask real loss', () => {
  const raw = JSON.stringify(
    Array.from({ length: 40 }, (_, i) => ({ kind: 'Pod', metadata: { name: `app-${i}` } })), null, 2
  );
  const kept = JSON.stringify(
    Array.from({ length: 4 }, (_, i) => ({ kind: 'Pod', metadata: { name: `app-${i}` } })), null, 2
  );
  // Declares 1, drops 36: still unaccounted loss.
  const s = subjectRetention(raw, `${kept}\n… 1 item omitted …`);
  assert.equal(s.silentLoss, true);
  assert.ok(subjectVetoed(s));
});

test('a document with no measurable facts still reports itself unmeasurable', () => {
  const s = subjectRetention('just some prose with no structure', 'prose');
  assert.equal(s.measurable, false);
  assert.equal(s.silentLoss, false);
  assert.equal(subjectVetoed(s), null);
});

// ---------------------------------------------------------------------------
// git long-format state rows: `        modified:   src/app.ts`.
//
// The whole row used to become an `entry` fact, folding the state word into the
// fact's identity. The status parser's grouped form — `modified (60):` followed
// by one path per line — keeps every path and the state name, but not the
// verbatim labelled line, so 61 of 121 hard facts measured as lost and the
// subject veto refused every rung of a CORRECT compression. The fact is the
// path; the label is not per-file information once it is grouped.
// ---------------------------------------------------------------------------

test('a state-labelled status row facts the path, not the label+path string', () => {
  const facts = collectSubjectFacts('\tmodified:   src/app.ts');
  const keys = [...facts.keys()];
  assert.ok(keys.includes('location\u001fsrc/app.ts'), 'the path is a location fact');
  assert.ok(keys.includes('entry\u001fsrc/app.ts'), 'the path is the entry fact');
  assert.ok(!keys.includes('entry\u001fmodified:   src/app.ts'), 'the label must not be part of the fact');
});

test('grouped status output measures as full retention, not a veto', () => {
  const raw = [
    'On branch main',
    'Changes not staged for commit:',
    '        modified:   src/app0.ts',
    '        modified:   src/app1.ts',
    '        deleted:    src/old.ts',
    'Untracked files:',
    '        src/new.ts',
  ].join('\n');
  const grouped = [
    '3 paths changed (1 advice line omitted)',
    'Changes not staged for commit / Untracked files',
    'modified (2):',
    '  src/app0.ts',
    '  src/app1.ts',
    'deleted (1):',
    '  src/old.ts',
    'porcelain (1):',
    '        src/new.ts',
  ].join('\n');
  const r = subjectRetention(raw, grouped);
  assert.equal(r.hardCoverage, 1, `every path survives; got ${r.hardRetained}/${r.hardTotal}`);
  assert.equal(subjectVetoed(r), null, 'a correct grouping must not be vetoed');
});

test('state-row recognition does not swallow diagnostics or prose', () => {
  // An error row is a finding first: its full line stays the fact.
  const errFacts = collectSubjectFacts("error: pathspec 'nope' did not match any file");
  assert.ok([...errFacts.values()].includes('finding'), 'error rows remain findings');
  // Ordinary prose with a state word is untouched (no colon-separated path).
  assert.equal(collectSubjectFacts('we modified the parser to be faster today').size, 0);
});
test('every changed line in a diff keeps its file location', () => {
  // FILE_LOC_RE is global, and the diff branch used exec() on it: a match left
  // lastIndex set, so the NEXT line's exec started mid-string and every other
  // changed line lost its location fact.
  const facts = collectSubjectFacts([
    'diff --git a/src/a.ts b/src/a.ts',
    '@@ -1,3 +1,3 @@',
    '+ const x = require("./src/alpha.ts");',
    '+ const y = require("./src/beta.ts");',
    '+ const z = require("./src/gamma.ts");',
  ].join('\n'));
  const locs = [...facts.keys()].filter((k) => k.startsWith('location')).map((k) => k.split('\u001f')[1]);
  for (const p of ['./src/alpha.ts', './src/beta.ts', './src/gamma.ts']) {
    assert.ok(locs.includes(p), p + ' must be a location fact (got ' + JSON.stringify(locs) + ')');
  }
});

test('collectSubjectFactsFromLines matches collectSubjectFacts on the joined text', () => {
  const { collectSubjectFactsFromLines } = require('../src/subject.js');
  const lines = [
    'diff --git a/src/a.ts b/src/a.ts',
    '@@ -1 +1 @@',
    '- old src/a.ts:1',
    '+ new src/a.ts:2',
    'Error: boom at src/b.ts:3',
    '  "name": "app-17"',
  ];
  const fromText = [...collectSubjectFacts(lines.join('\n')).entries()].sort();
  const fromLines = [...collectSubjectFactsFromLines(lines).entries()].sort();
  assert.deepEqual(fromLines, fromText);
});
