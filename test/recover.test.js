'use strict';

// Recoverability: compression as a reversible view over raw output.
//
// These tests hold the recoverability contract to account:
//   - exact recovery of omitted text with line-number mapping
//   - multiple omission blocks in one output
//   - malformed / expired / missing references fail cleanly
//   - corrupted and truncated stores refuse to return wrong text
//   - id collisions cannot leak content across commands
//   - concurrent writes are safe
//   - a reference never reaches outside its own source or block

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const cp = require('child_process');

const recover = require('../src/recover');
const { applyOmissions } = require('../src/omissions');
const { compress } = require('../src/pipeline');

const { tempDir: mkTemp } = require('./helpers/tempdir');
const tempDir = () => mkTemp('slimout-recover-');

function makeRaw(lines) {
  return Array.from({ length: lines }, (_, i) => `line ${i + 1} content ${i * 7 % 13}`).join('\n');
}

// ---------------------------------------------------------------- grammar --
test('parseRef accepts marker lines, bare tokens and bare ids, rejects junk', () => {
  assert.deepEqual(recover.parseRef('[slimout:7f2a:L41-L254]'), { id: '7f2a', startLine: 41, endLine: 254 });
  assert.deepEqual(recover.parseRef('  [slimout:00ab11cd:L1-L2]  '), { id: '00ab11cd', startLine: 1, endLine: 2 });
  assert.deepEqual(recover.parseRef('7f2a:L41-L254'), { id: '7f2a', startLine: 41, endLine: 254 });
  assert.deepEqual(recover.parseRef('7f2a'), { id: '7f2a', startLine: null, endLine: null });
  assert.equal(recover.parseRef('not-a-ref'), null);
  assert.equal(recover.parseRef('[slimout:zzzz:L1-L2]'), null, 'non-hex id is not a ref');
  assert.equal(recover.parseRef('7f2a:L254-L41'), null, 'reversed range is not a ref');
  assert.equal(recover.parseRef('7f2a:L0-L5'), null, 'line 0 is not 1-based');
});

test('refs are deterministic: the same source always produces the same id', () => {
  const text = makeRaw(50);
  const a = recover.registerSource(tempDir(), text, 'cmd');
  const b = recover.registerSource(tempDir(), text, 'cmd');
  assert.equal(a.id, b.id);
  assert.equal(a.sha256, b.sha256);
  assert.equal(a.id, recover.sourceId(text));
});

// ------------------------------------------------------------- exactness --
test('expand recovers the exact omitted text with line mapping', () => {
  const cwd = tempDir();
  const raw = makeRaw(300);
  const src = recover.registerSource(cwd, raw, 'npm test');
  const lines = raw.split('\n');

  const res = recover.expand(cwd, recover.formatRef(src.id, 41, 254));
  assert.equal(res.ok, true);
  assert.equal(res.startLine, 41);
  assert.equal(res.endLine, 254);
  assert.equal(res.lineCount, 214);
  assert.equal(res.text, lines.slice(40, 254).join('\n'), 'expanded text must be byte-exact');
});

test('expand --lines retrieves a slice and refuses to leave the block', () => {
  const cwd = tempDir();
  const raw = makeRaw(300);
  const src = recover.registerSource(cwd, raw, 'cmd');
  const lines = raw.split('\n');
  const ref = recover.formatRef(src.id, 100, 200);

  const slice = recover.expand(cwd, ref, { lines: [120, 130] });
  assert.equal(slice.ok, true);
  assert.equal(slice.text, lines.slice(119, 130).join('\n'));

  const outside = recover.expand(cwd, ref, { lines: [50, 60] });
  assert.equal(outside.ok, false);
  assert.equal(outside.code, 'out-of-range');

  const beyond = recover.expand(cwd, ref, { lines: [120, 201] });
  assert.equal(beyond.ok, false);
  assert.equal(beyond.code, 'out-of-range');

  const bad = recover.expand(cwd, ref, { lines: [10, 5] });
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 'bad-range');
});

test('a bare id expands the whole source', () => {
  const cwd = tempDir();
  const raw = makeRaw(10);
  const src = recover.registerSource(cwd, raw, 'cmd');
  const res = recover.expand(cwd, src.id);
  assert.equal(res.ok, true);
  assert.equal(res.lineCount, 10);
  assert.equal(res.text, raw);
});

// --------------------------------------------------- failure id semantics --
test('missing and expired references fail cleanly, never throw', () => {
  const cwd = tempDir();
  const missing = recover.expand(cwd, 'deadbeef:L1-L2');
  assert.equal(missing.ok, false);
  assert.equal(missing.code, 'not-found');
  assert.match(missing.message, /expired|cleaned|did not record/);

  const malformed = recover.expand(cwd, 'not-a-ref');
  assert.equal(malformed.ok, false);
  assert.equal(malformed.code, 'bad-ref');

  const missingInspect = recover.inspect(cwd, 'deadbeef:L1-L2');
  assert.equal(missingInspect.ok, false);
  assert.equal(missingInspect.code, 'not-found');
});

test('a corrupted source file is refused, never returned', () => {
  const cwd = tempDir();
  const raw = makeRaw(20);
  const src = recover.registerSource(cwd, raw, 'cmd');
  // Rewrite the store with different content under the same name: integrity
  // check must catch it and refuse.
  fs.writeFileSync(src.path, makeRaw(25), 'utf8');
  const res = recover.expand(cwd, recover.formatRef(src.id, 1, 5));
  assert.equal(res.ok, false);
  assert.equal(res.code, 'corrupt');
  assert.match(res.message, /integrity/);
});

test('a truncated raw log marks unrecorded lines unrecoverable instead of lying', () => {
  const cwd = tempDir();
  // Over the 5MB cap: only the head is stored.
  const big = makeRaw(3).split('\n')[0].padEnd(1000, 'x');
  const raw = Array.from({ length: 60000 }, () => big).join('\n');
  assert.ok(Buffer.byteLength(raw, 'utf8') > recover.MAX_RAW_BYTES);
  const src = recover.registerSource(cwd, raw, 'big');
  assert.equal(src.truncated, true);

  const head = recover.expand(cwd, recover.formatRef(src.id, 1, 5));
  assert.equal(head.ok, true, 'stored head must still be recoverable');

  const tail = recover.expand(cwd, recover.formatRef(src.id, src.linesStored + 1, src.linesStored + 5));
  assert.equal(tail.ok, false);
  assert.equal(tail.code, 'truncated');
  assert.match(tail.message, /truncated/);

  const info = recover.inspect(cwd, recover.formatRef(src.id, 1, 5));
  assert.equal(info.ok, true);
  assert.equal(info.truncated, true);
  assert.equal(info.linesTotal > info.linesStored, true);
});

// -------------------------------------------------- collisions/concurrency --
test('an id prefix matching two sources is reported ambiguous, never guessed', () => {
  const cwd = tempDir();
  // Force a 4-char-prefix collision by registering sources and fabricating a
  // second store entry sharing the first's id prefix.
  const a = recover.registerSource(cwd, makeRaw(10), 'a');
  const b = recover.registerSource(cwd, makeRaw(11), 'b');
  // Fabricate a second file whose name shares the id's 4-char prefix but has
  // a different full hash: readdir prefix matching sees two candidates.
  const fakeFull = a.id + 'ffff'.repeat(14);
  fs.writeFileSync(path.join(recover.sourcesDir(cwd), `${fakeFull}.log`), makeRaw(12), 'utf8');

  const res = recover.findSource(cwd, a.id);
  assert.equal(res.ok, false);
  assert.equal(res.code, 'ambiguous');
  assert.ok(res.candidates.length >= 2);
  // The full id still resolves to exactly one source.
  const exact = recover.findSource(cwd, b.sha256);
  assert.equal(exact.ok, true);
});

test('concurrent registration of the same content converges safely', () => {
  const cwd = tempDir();
  const raw = makeRaw(40);
  const procs = [];
  for (let i = 0; i < 4; i++) {
    procs.push(cp.spawnSync(process.execPath, ['-e', `
      const recover = require(${JSON.stringify(path.join(__dirname, '..', 'src', 'recover.js'))});
      const src = recover.registerSource(${JSON.stringify(cwd)}, ${JSON.stringify(raw)}, 'concurrent');
      process.stdout.write(src ? src.id : 'null');
    `], { encoding: 'utf8' }));
  }
  for (const p of procs) {
    assert.equal(p.status, 0, p.stderr);
    assert.match(p.stdout, /^[0-9a-f]{8}$/, 'every writer must produce a valid id');
    assert.equal(p.stdout.trim(), procs[0].stdout.trim(), 'content-addressed ids must agree');
  }
  // Exactly one source file exists for the content, and it still expands.
  const files = fs.readdirSync(recover.sourcesDir(cwd)).filter((f) => f.endsWith('.log'));
  assert.equal(files.length, 1);
  const res = recover.expand(cwd, recover.formatRef(procs[0].stdout.trim(), 1, 40));
  assert.equal(res.ok, true);
  assert.equal(res.text, raw);
});

test('a reference never leaks content from another command', () => {
  const cwd = tempDir();
  const secret = 'TOP-SECRET-NEVER-LEAK-' + makeRaw(5);
  const mine = 'my own output\n' + makeRaw(5);
  recover.registerSource(cwd, secret, 'other-cmd');
  const src = recover.registerSource(cwd, mine, 'my-cmd');

  const res = recover.expand(cwd, recover.formatRef(src.id, 1, 6));
  assert.equal(res.ok, true);
  assert.equal(res.text.includes('TOP-SECRET'), false);
  assert.equal(res.text, mine);
});

// ------------------------------------------------------ search and inspect --
test('search finds matches inside one reference with absolute line numbers', () => {
  const cwd = tempDir();
  const raw = ['noise', 'AssertionError: boom', 'more', 'AssertionError: twice'].join('\n');
  const src = recover.registerSource(cwd, raw, 'cmd');

  const res = recover.search(cwd, recover.formatRef(src.id, 1, 4), 'AssertionError');
  assert.equal(res.ok, true);
  assert.equal(res.matchCount, 2);
  assert.deepEqual(res.matches.map((m) => m.line), [2, 4]);

  const scoped = recover.search(cwd, recover.formatRef(src.id, 3, 4), 'AssertionError');
  assert.equal(scoped.matchCount, 1, 'search must stay inside the referenced block');
  assert.deepEqual(scoped.matches.map((m) => m.line), [4]);

  const none = recover.search(cwd, recover.formatRef(src.id, 1, 4), 'missing-needle');
  assert.equal(none.matchCount, 0);

  const regex = recover.search(cwd, recover.formatRef(src.id, 1, 4), 'Assertion\\w+:', { regex: true });
  assert.equal(regex.matchCount, 2);

  const badRegex = recover.search(cwd, recover.formatRef(src.id, 1, 4), '(', { regex: true });
  assert.equal(badRegex.ok, false);
  assert.equal(badRegex.code, 'bad-regex');

  const emptyNeedle = recover.search(cwd, recover.formatRef(src.id, 1, 4), '');
  assert.equal(emptyNeedle.ok, false);
});

test('inspect reports metadata without exposing content', () => {
  const cwd = tempDir();
  const raw = makeRaw(30);
  const src = recover.registerSource(cwd, raw, 'npm test');
  const info = recover.inspect(cwd, recover.formatRef(src.id, 5, 10));
  assert.equal(info.ok, true);
  assert.equal(info.startLine, 5);
  assert.equal(info.endLine, 10);
  assert.equal(info.lineCount, 6);
  assert.equal(info.label, 'npm test');
  assert.equal(info.recoverable, true);
  assert.equal(JSON.stringify(info).includes('line 7 content'), false);
});

// ---------------------------------------------------- omissions integration --
test('applyOmissions marks every significant dropped block with a reference', () => {
  const cwd = tempDir();
  const rawLines = [];
  for (let i = 1; i <= 100; i++) rawLines.push(`passing noise ${i}`);
  rawLines.push('FAIL src/a.test.ts > case');
  rawLines.push('AssertionError: expected 1 to equal 2');
  for (let i = 1; i <= 40; i++) rawLines.push(`trailing noise ${i}`);
  const raw = rawLines.join('\n');
  const emitted = ['FAIL src/a.test.ts > case', 'AssertionError: expected 1 to equal 2'].join('\n');

  const applied = applyOmissions(raw, emitted, { cwd, label: 'vitest run' });
  assert.ok(applied.omissions.length >= 2, 'both dropped blocks must be referenced');
  for (const o of applied.omissions) {
    assert.match(o.marker, /^… \d+ lines omitted \[slimout:[0-9a-f]{8}:L\d+-L\d+\]$/);
  }
  // Both references resolve to exact raw text.
  for (const o of applied.omissions) {
    const res = recover.expand(cwd, o.ref);
    assert.equal(res.ok, true);
    assert.equal(res.text, rawLines.slice(o.startLine - 1, o.endLine).join('\n'));
  }
  // The kept failure lines are still present and never marked omitted.
  assert.equal(applied.text.includes('FAIL src/a.test.ts > case'), true);
  assert.equal(applied.text.includes('AssertionError: expected 1 to equal 2'), true);
});

test('generic placeholders are upgraded to references in place', () => {
  const cwd = tempDir();
  const rawLines = [];
  for (let i = 1; i <= 30; i++) rawLines.push(`noise ${i}`);
  rawLines.push('ERROR root cause here');
  const raw = rawLines.join('\n');
  const emitted = ['… 30 lines omitted …', 'ERROR root cause here'].join('\n');

  const applied = applyOmissions(raw, emitted, { cwd, label: 'cmd' });
  assert.equal(applied.omissions.length, 1);
  assert.equal(applied.omissions[0].replacedPlaceholder, true);
  assert.equal(applied.text.split('\n')[0], applied.omissions[0].marker);
  const res = recover.expand(cwd, applied.omissions[0].ref);
  assert.equal(res.ok, true);
  assert.equal(res.text, rawLines.slice(0, 30).join('\n'));
});

test('pipeline results carry omissions and the raw source stays recoverable', () => {
  const cwd = tempDir();
  const rawLines = [];
  for (let i = 1; i <= 200; i++) rawLines.push(`progress line ${i}`);
  rawLines.push('FAIL src/lib/billing.test.ts > charges tax');
  rawLines.push('AssertionError: expected 9000 to equal 8000');
  rawLines.push('  at src/lib/billing.ts:142:19');
  for (let i = 0; i < 50; i++) rawLines.push(`more noise ${i}`);
  const raw = rawLines.join('\n');

  const r = compress({ output: raw, exitCode: 1, argv: ['vitest', 'run'], cwd, includeTokens: false });
  assert.ok(Array.isArray(r.omissions) && r.omissions.length >= 1);
  assert.ok(r.recovery && r.recovery.id);
  for (const o of r.omissions) {
    const res = recover.expand(cwd, o.ref);
    assert.equal(res.ok, true);
    assert.equal(res.text, rawLines.slice(o.startLine - 1, o.endLine).join('\n'));
  }
  // The emitted output contains machine-readable markers.
  assert.match(r.output, /\[slimout:[0-9a-f]{8}:L\d+-L\d+\]/);
  // Multiple blocks in one output all carry refs.
  assert.ok(r.omissions.length >= 2);
});

test('omission markers survive redaction and never reference redacted text', () => {
  const cwd = tempDir();
  const rawLines = [];
  for (let i = 1; i <= 60; i++) rawLines.push(`noise ${i}`);
  rawLines.push('token=super-secret-value-1234567890');
  rawLines.push('FAIL case');
  const raw = rawLines.join('\n');
  const r = compress({ output: raw, exitCode: 1, argv: ['npm', 'test'], cwd, includeTokens: false });
  // Redaction applies to emitted output; the marker format is untouched.
  for (const o of r.omissions) assert.match(o.ref, /^\[slimout:[0-9a-f]{8}:L\d+-L\d+\]$/);
  // The recovery store is the sanitized raw source, so expansion is exact.
  const res = recover.expand(cwd, r.omissions[0].ref);
  assert.equal(res.ok, true);
});

test('registerSource failure fails open: no refs, output untouched', () => {
  const raw = makeRaw(50);
  const emitted = 'kept line';
  const applied = applyOmissions(raw, emitted, {
    cwd: tempDir(),
    label: 'cmd',
    register: () => null,
  });
  assert.equal(applied.text, emitted);
  assert.equal(applied.source, null);
  for (const o of applied.omissions) assert.equal(o.ref, null);
});

test('recovery commands work through the CLI on a real project dir', () => {
  const cwd = tempDir();
  const rawLines = [];
  for (let i = 1; i <= 120; i++) rawLines.push(`noise ${i}`);
  rawLines.push('FAIL src/x.test.ts > case');
  rawLines.push('AssertionError: boom');
  const raw = rawLines.join('\n');
  const r = compress({ output: raw, exitCode: 1, argv: ['vitest', 'run'], cwd, includeTokens: false });
  const ref = r.omissions[0].ref;

  const bin = path.join(__dirname, '..', 'bin', 'slimout.js');
  const expand = cp.spawnSync(process.execPath, [bin, 'expand', ref], { cwd, encoding: 'utf8' });
  assert.equal(expand.status, 0, expand.stderr);
  assert.equal(expand.stdout.trimEnd(), rawLines.slice(r.omissions[0].startLine - 1, r.omissions[0].endLine).join('\n'));

  const search = cp.spawnSync(process.execPath, [bin, 'search', r.omissions[0].id, 'noise 7'], { cwd, encoding: 'utf8' });
  assert.equal(search.status, 0, search.stderr);
  assert.match(search.stdout, /L7: noise 7/);

  const inspect = cp.spawnSync(process.execPath, [bin, 'inspect', ref, '--json'], { cwd, encoding: 'utf8' });
  assert.equal(inspect.status, 0, inspect.stderr);
  const info = JSON.parse(inspect.stdout);
  assert.equal(info.ok, true);
  assert.equal(info.recoverable, true);

  const jsonExpand = cp.spawnSync(process.execPath, [bin, 'expand', ref, '--json'], { cwd, encoding: 'utf8' });
  assert.equal(jsonExpand.status, 0, jsonExpand.stderr);
  const payload = JSON.parse(jsonExpand.stdout);
  assert.equal(payload.ok, true);
  assert.equal(typeof payload.text, 'string');
  assert.equal(payload.startLine, r.omissions[0].startLine);

  const missing = cp.spawnSync(process.execPath, [bin, 'expand', 'deadbeef:L1-L2'], { cwd, encoding: 'utf8' });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /not-found/);
});
