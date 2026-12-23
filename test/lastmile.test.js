'use strict';

// Last-mile tests: recovery and novelty must be VISIBLE to the consumer, not
// merely present on the result object. The original gap: the pipeline attached
// a recovery handle and computed novelty, but the CLI, the JSON payload and
// every MCP tool dropped them, so an agent using slimout could not discover
// that recovery existed.

const test = require('node:test');
const assert = require('node:assert/strict');

const { recoveryNotice } = require('../src/notice');

const RESULT = {
  reductionPct: 95,
  rawChars: 6504,
  emittedChars: 335,
  recovery: { ref: '§slimout:ref:0123456789abcdef§', id: '0123456789abcdef', lines: 300, bytes: 6504 },
  novelty: {
    status: 'near',
    similarity: 1,
    previousRef: '§slimout:ref:ffffffffffffffff§',
    addedLines: 2,
    removedLines: 1,
    unchangedLines: 300,
    delta: 'Previously seen 300 lines; 2 new, 1 removed.\nNew lines:\n  src/a.js: fail NEW\n  src/b.js: fail ALSO',
  },
};

test('the recovery notice names the expand command and the handle', () => {
  const n = recoveryNotice(RESULT);
  assert.match(n, /slimout expand §slimout:ref:0123456789abcdef§/);
  assert.match(n, /95% removed/);
  assert.match(n, /6,504 → 335 chars/);
});

test('the novelty block shows the delta header and the new lines', () => {
  const n = recoveryNotice(RESULT);
  assert.match(n, /100% of this was already seen/);
  assert.match(n, /previous run: §slimout:ref:ffffffffffffffff§/);
  assert.match(n, /2 new, 1 removed/);
  assert.match(n, /src\/a\.js: fail NEW/);
  assert.match(n, /src\/b\.js: fail ALSO/);
});

test('new lines are bounded so the notice cannot become a second full output', () => {
  const many = Array.from({ length: 500 }, (_, i) => `  line ${i} changed`);
  const n = recoveryNotice(
    { ...RESULT, novelty: { ...RESULT.novelty, addedLines: 500, delta: 'Previously seen 300 lines; 500 new, 0 removed.\nNew lines:\n' + many.join('\n') } },
    { maxNewLines: 5 }
  );
  assert.equal((n.match(/line \d+ changed/g) || []).length, 5);
  assert.match(n, /495 more new line/);
  assert.match(n, /slimout expand §slimout:ref:0123456789abcdef§ for everything/);
  assert.ok(!/ffffffffffffffff§ for everything/.test(n), 'hidden new lines are not in the previous run');
});

test('novelty truncation without recovery does not promise an expand handle', () => {
  const many = Array.from({ length: 30 }, (_, i) => `  line ${i} changed`);
  const n = recoveryNotice(
    {
      novelty: {
        ...RESULT.novelty,
        addedLines: 30,
        delta: 'Previously seen 300 lines; 30 new, 0 removed.\nNew lines:\n' + many.join('\n'),
      },
    },
    { maxNewLines: 5 }
  );
  assert.match(n, /25 more new line\(s\) not shown/);
  assert.ok(!/slimout expand/.test(n));
});

test('a passthrough produces no notice — healthy output stays clean', () => {
  assert.equal(recoveryNotice({ reductionPct: 0, rawChars: 10, emittedChars: 10 }), '');
  assert.equal(recoveryNotice(null), '');
});

test('novelty alone is reported even when nothing was removed', () => {
  const n = recoveryNotice({ novelty: RESULT.novelty });
  assert.match(n, /already seen/);
  assert.ok(!/removed \(/.test(n), 'no removal line without a recovery ref');
});

test('recovery alone is reported even without novelty', () => {
  const n = recoveryNotice({ reductionPct: 50, rawChars: 1000, emittedChars: 500, recovery: RESULT.recovery });
  assert.match(n, /slimout expand/);
  assert.ok(!/already seen/.test(n));
});

// ---------------------------------------------------------------------------
// Novelty semantics in a content-addressed store.
//
// A SHA-256 address collapses byte-identical output onto one entry, which makes
// "exclude the entry this run just wrote" impossible by identity: an identical
// re-run IS the same address. The discriminator is time — a run may only see
// entries first-seen before it started. These tests pin that behaviour.
// ---------------------------------------------------------------------------

const fs = require('fs');
const path = require('path');
const os = require('os');
const { compress } = require('../src/pipeline');

function optedIn(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'slimout-nvlm-'));
  fs.mkdirSync(path.join(dir, '.slimout'), { recursive: true });
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
  return dir;
}

const BIG = (() => {
  const rows = [];
  for (let i = 0; i < 300; i++) rows.push(`  src/m${i}.js: pass`);
  rows[10] = '  src/m10.js: fail timeout';
  return rows.join('\n');
})();

test('a first run reports no novelty; an identical rerun reports duplicate', (t) => {
  const dir = optedIn(t);
  const r1 = compress({ output: BIG, exitCode: 1, cwd: dir, argv: ['node', 'noisy.js'] });
  assert.equal(r1.novelty, undefined, 'the first run has no history to compare against');

  const r2 = compress({ output: BIG, exitCode: 1, cwd: dir, argv: ['node', 'noisy.js'] });
  assert.ok(r2.novelty, 'an identical rerun must be recognised');
  assert.equal(r2.novelty.status, 'duplicate');
  assert.equal(r2.novelty.similarity, 1);
});

test('a changed rerun reports near with the real delta counts', (t) => {
  const dir = optedIn(t);
  compress({ output: BIG, exitCode: 1, cwd: dir, argv: ['node', 'noisy.js'] });
  const rows = BIG.split('\n');
  rows[10] = '  src/m10.js: pass (retry)';
  rows.push('  src/m300.js: fail NEW');
  const r = compress({ output: rows.join('\n'), exitCode: 1, cwd: dir, argv: ['node', 'noisy.js'] });
  assert.equal(r.novelty.status, 'near');
  assert.equal(r.novelty.addedLines, 2);
  assert.equal(r.novelty.removedLines, 1);
  assert.ok(r.novelty.unchangedLines >= 298);
});

test('a different command with fresh output reports no novelty', (t) => {
  const dir = optedIn(t);
  compress({ output: BIG, exitCode: 1, cwd: dir, argv: ['node', 'noisy.js'] });
  const fresh = Array.from({ length: 300 }, (_, i) => `  other${i}.js: pass`).join('\n');
  const r = compress({ output: fresh, exitCode: 1, cwd: dir, argv: ['node', 'other.js'] });
  assert.equal(r.novelty, undefined);
});

test('piped stdin runs deduplicate against their own previous run', (t) => {
  // `npm test | slimout err --stdin` has no argv, so without a command-identity
  // fallback stdin mode could never be deduplicated. Parser+exit is the fallback.
  const dir = optedIn(t);
  const r1 = compress({ output: BIG, exitCode: 1, cwd: dir });
  assert.equal(r1.novelty, undefined);
  const r2 = compress({ output: BIG, exitCode: 1, cwd: dir });
  assert.ok(r2.novelty, 'stdin mode must deduplicate against its previous run');
  assert.equal(r2.novelty.status, 'duplicate');
});

test('a run only sees entries that predate it — its own write is excluded', (t) => {
  // The discriminator is the run's start time: an entry first-seen at or after
  // the run began is its own write, not history. A cutoff AT the write time
  // excludes it; any earlier cutoff keeps it (it genuinely predates the run).
  const dir = optedIn(t);
  const r = compress({ output: BIG, exitCode: 1, cwd: dir, argv: ['node', 'noisy.js'] });
  assert.ok(r.recovery, 'precondition: something was stored');
  const { ContextStore } = require('../src/context');
  const store = new ContextStore({ cwd: dir });
  const meta = store.findPrevious('node noisy.js', null);
  assert.ok(meta, 'no cutoff finds the entry');
  // The cutoff is INCLUSIVE: "only entries first-seen strictly before this
  // moment". A cutoff AT the write time excludes the entry itself — that is how
  // a run avoids comparing against its own just-written store (the run started
  // at T, the entry is written at T+ε, and the dedup query uses cutoff T).
  const atWrite = meta.createdAt;
  assert.equal(store.findPrevious('node noisy.js', atWrite), null, 'cutoff at the write excludes it');
  // With TWO entries, a cutoff between their writes selects only the older one:
  // exactly how a run sees history without seeing itself. (A small delay keeps
  // the timestamps distinct — same-millisecond puts tie and sort unstably.)
  // The wait before the first put matters too: on a fast runner the BIG entry
  // written by compress() above and this put can share a millisecond, and the
  // tie then lets the sort return BIG instead of the entry this test expects.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
  const first = store.put('first output for the same command', { command: 'node noisy.js' });
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  const second = store.put('second output for the same command', { command: 'node noisy.js' });
  const firstMeta = store.stat(first);
  const secondMeta = store.stat(second);
  assert.ok(Date.parse(meta.createdAt) < Date.parse(firstMeta.createdAt), 'precondition: the earlier entry predates the first put');
  assert.ok(Date.parse(firstMeta.createdAt) < Date.parse(secondMeta.createdAt), 'precondition: first entry is earlier');
  const between = new Date(Date.parse(firstMeta.createdAt) + 1).toISOString();
  const selected = store.findPrevious('node noisy.js', between);
  assert.ok(selected, 'a cutoff between the two writes still finds the older one');
  assert.equal(selected.id, firstMeta.id, 'it selects the older entry, not the newer one');
});

test('first-seen timestamps survive an identical re-put', (t) => {
  // Overwriting createdAt on every put would destroy the history/self signal.
  const dir = optedIn(t);
  const { ContextStore } = require('../src/context');
  const store = new ContextStore({ cwd: dir });
  const a = store.put(BIG, { command: 'npm test' });
  const first = store.stat(a).createdAt;
  const b = store.put(BIG, { command: 'npm test' });
  assert.equal(a, b, 'identical content maps to the same address');
  assert.equal(store.stat(b).createdAt, first, 'createdAt must not be renewed');
  assert.equal(store.stat(b).timesSeen, 2, 'the repeat observation is counted');
});

test('same-millisecond puts are ordered by the exact stamp, not the wall clock', (t) => {
  // Regression: two runs can share a whole millisecond. The wall-clock cutoff
  // then excluded the first run's entry and novelty reported 'novel' for a
  // byte-identical rerun. createdAtExact (hrtime-broken ties) must order them.
  const dir = optedIn(t);
  const { ContextStore } = require('../src/context');
  const store = new ContextStore({ cwd: dir });
  const first = store.put('older output for the same command', { command: 'node noisy.js' });
  const firstMeta = store.stat(first);
  assert.ok(firstMeta.createdAtExact, 'first-seen exact stamp is recorded');
  // No sleep: force the second put into the same millisecond as the first.
  const firstMs = firstMeta.createdAt;
  let secondMeta = null;
  for (let i = 0; i < 500 && !secondMeta; i++) {
    const r = store.put('newer output for the same command', { command: 'node noisy.js' });
    const m = store.stat(r);
    if (m.createdAt === firstMs) secondMeta = m;
  }
  if (secondMeta) {
    assert.ok(String(secondMeta.createdAtExact) > String(firstMeta.createdAtExact),
      'exact stamps break a millisecond tie in write order');
    // A run that started in that same millisecond must still see the first
    // entry as history: a cutoff at the second write finds the first.
    const selected = store.findPrevious('node noisy.js', secondMeta.createdAtExact);
    assert.ok(selected, 'a cutoff at the second write still finds the first entry');
    assert.equal(selected.id, firstMeta.id, 'it selects the older entry, not the caller itself');
    assert.equal(store.findPrevious('node noisy.js', firstMeta.createdAtExact), null,
      'a cutoff at the first write excludes the first entry itself');
  }
});
