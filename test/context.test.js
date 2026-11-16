'use strict';

// Regression coverage for the Context Intelligence layer (src/context/*).
// Each assertion pins an invariant the design depends on: deterministic
// references, byte-exact recovery, integrity checking, project isolation,
// redaction before persistence, opt-in storage, and explainable novelty.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { tempDir } = require('./helpers/tempdir');

const ctx = require('../src/context');
const { compress } = require('../src/pipeline');

/** A project directory that has opted into recovery storage (`.slimout` exists). */
function optedInProject(t) {
  const dir = tempDir(t, 'slimout-ctx-');
  fs.mkdirSync(path.join(dir, '.slimout'), { recursive: true });
  return dir;
}

const LONG = Array.from({ length: 120 }, (_, i) => `  src/mod${i}.js: pass`).join('\n');

test('references are deterministic and round-trip through parsing', () => {
  const ref = ctx.formatRef('0123456789abcdef');
  assert.equal(ref, '§slimout:ref:0123456789abcdef§');
  assert.equal(ctx.normalizeRef(ref), '0123456789abcdef');
  assert.deepEqual(ctx.extractRefs(`a ${ref} b ${ref} c`), ['0123456789abcdef']);
  assert.equal(ctx.shortId('same'), ctx.shortId('same'));
  assert.notEqual(ctx.shortId('same'), ctx.shortId('different'));
});

test('put then get returns the exact bytes in an opted-in project', (t) => {
  const dir = optedInProject(t);
  const store = new ctx.ContextStore({ cwd: dir });
  const ref = store.put(LONG, { kind: 'command-output', command: 'npm test' });
  assert.ok(ref, 'a reference is produced when storage is opted in');
  assert.equal(store.get(ref), LONG);
  const meta = store.stat(ref);
  assert.equal(meta.verified, true);
  assert.equal(meta.command, 'npm test');
});

test('storage is opt-in: no .slimout means no write and no reference', (t) => {
  const dir = tempDir(t, 'slimout-ctx-bare-');
  const store = new ctx.ContextStore({ cwd: dir });
  assert.equal(store.put(LONG), null);
  assert.equal(fs.existsSync(path.join(dir, '.slimout')), false, 'must not create .slimout');
});

test('a tampered blob is refused rather than returned as if it were the original', (t) => {
  const dir = optedInProject(t);
  const store = new ctx.ContextStore({ cwd: dir });
  const ref = store.put(LONG);
  const id = ctx.normalizeRef(ref);
  fs.writeFileSync(path.join(store.dir, id + '.txt'), 'something else entirely', 'utf8');
  assert.equal(store.get(ref), null, 'integrity failure must not return content');
  assert.equal(store.stat(ref).verified, false);
});

test('references are project-scoped: another project cannot resolve them', (t) => {
  const a = optedInProject(t);
  const b = optedInProject(t);
  const ref = new ctx.ContextStore({ cwd: a }).put(LONG);
  assert.ok(ref);
  assert.equal(new ctx.ContextStore({ cwd: b }).get(ref), null);
});

test('secrets are redacted before anything is persisted', (t) => {
  const dir = optedInProject(t);
  const SECRET = 'A1b2C3d4E5f6G7h8I9j0K1l2';
  const noisy = Array.from({ length: 200 }, (_, i) =>
    `api_key: "${SECRET}" padding line ${i}`).join('\n');
  const rec = ctx.createRecoveryReference(noisy, { cwd: dir });
  assert.ok(rec, 'a reference is produced');
  const stored = new ctx.ContextStore({ cwd: dir }).get(rec.ref);
  assert.ok(stored);
  assert.equal(stored.includes(SECRET), false, 'the raw secret must never reach disk');
});

test('compress() attaches a recovery reference only when content was removed', (t) => {
  const dir = optedInProject(t);
  const r = compress({ output: LONG, exitCode: 0, cwd: dir, argv: ['npm', 'test'] });
  if (r.emittedChars < r.rawChars) {
    assert.ok(r.recovery && r.recovery.ref, 'dropped content must be recoverable');
    assert.equal(new ctx.ContextStore({ cwd: dir }).get(r.recovery.ref) !== null, true);
  } else {
    assert.equal(r.recovery, undefined);
  }
});

test('recoverable:false suppresses storage entirely', (t) => {
  const dir = optedInProject(t);
  const r = compress({ output: LONG, exitCode: 0, cwd: dir, argv: ['npm', 'test'], recoverable: false });
  assert.equal(r.recovery, undefined);
  assert.equal(new ctx.ContextStore({ cwd: dir }).list().length, 0);
});

test('an unknown or malformed reference fails safely', (t) => {
  const dir = optedInProject(t);
  const store = new ctx.ContextStore({ cwd: dir });
  assert.equal(store.get('0000000000000000'), null);
  assert.equal(store.get('not-a-ref'), null);
  assert.equal(store.stat('0000000000000000'), null);
  assert.deepEqual(store.list(), []);
});

test('novelty: a near-duplicate reports only what changed', () => {
  const prev = Array.from({ length: 500 }, (_, i) => `  src/mod${i}.js: pass`);
  const cur = prev.slice();
  cur[10] = '  src/mod10.js: pass  (retry)';
  cur[250] = '  src/mod250.js: fail  NEW deadlock';
  const n = ctx.assessNovelty(prev.join('\n'), cur.join('\n'), { threshold: 0.4 });
  assert.equal(n.status, 'near');
  assert.equal(n.diff.addedCount, 2);
  assert.equal(n.diff.removedCount, 2);
  assert.equal(n.diff.unchangedCount, 498);
  const delta = ctx.formatDelta(n.diff, { ref: '§slimout:ref:0123456789abcdef§' });
  assert.match(delta, /Previously seen 500 lines; 2 new, 2 removed\./);
  assert.match(delta, /NEW deadlock/);
});

test('novelty: byte-identical output is a duplicate; no context is novel', () => {
  assert.equal(ctx.assessNovelty(LONG, LONG).status, 'duplicate');
  assert.equal(ctx.assessNovelty(null, LONG).status, 'novel');
});

test('a reference written at the project root resolves from a subdirectory', (t) => {
  const dir = optedInProject(t);
  const sub = path.join(dir, 'src');
  fs.mkdirSync(sub, { recursive: true });
  const text = 'one line of recoverable output';

  const ref = new ctx.ContextStore({ cwd: dir }).put(text);
  assert.ok(ref);
  assert.equal(new ctx.ContextStore({ cwd: sub }).get(ref), text);
});

test('novelty: unrelated outputs of equal length share no similarity', () => {
  const prev = 'alpha\nbeta\ngamma';
  const cur = 'delta\nepsilon\nzeta';
  const d = ctx.diffLines(prev, cur);
  assert.equal(d.unchangedCount, 0);
  assert.equal(d.similarity, 0);
  const n = ctx.assessNovelty(prev, cur);
  assert.equal(n.status, 'novel');
  assert.equal(n.similarity, 0);
  assert.match(n.reason, /0%/);
});

test('novelty: a shrunken re-run scores by the overlap with the larger side', () => {
  const prev = Array.from({ length: 10 }, (_, i) => `line ${i}`).join('\n');
  const cur = Array.from({ length: 5 }, (_, i) => `line ${i}`).join('\n');
  const d = ctx.diffLines(prev, cur);
  assert.equal(d.unchangedCount, 5);
  assert.equal(d.similarity, 0.5);
});

test('repeated identical lines are counted as events, not collapsed to one', () => {
  const d = ctx.diffLines('x\nx\nx\n', 'x\n');
  assert.equal(d.unchangedCount, 1);
  assert.equal(d.removedCount, 2);
});

test('history is bounded and finds the previous run of the same command', () => {
  const h = new ctx.ContextHistory({ limit: 3 });
  for (let i = 0; i < 5; i++) {
    const text = `run ${i}`;
    h.record(ctx.createContextItem(text, { command: 'npm test' }), text);
  }
  assert.equal(h.size, 3);
  const prior = h.previousFor(ctx.createContextItem('run 9', { command: 'npm test' }));
  assert.equal(prior.text, 'run 4');
});

test('eviction keeps the store within its byte budget', (t) => {
  const dir = optedInProject(t);
  const store = new ctx.ContextStore({ cwd: dir, maxBytes: 4000 });
  let last = null;
  for (let i = 0; i < 8; i++) {
    last = store.put(`block ${i} ` + 'x'.repeat(1000));
  }
  assert.ok(store.totalBytes() <= 4000 + 1200, 'budget is enforced to within one entry');
  assert.ok(store.get(last), 'the most recent entry survives eviction');
});
