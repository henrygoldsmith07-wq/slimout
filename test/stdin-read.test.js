'use strict';

// `fs.readFileSync(0)` throws `EAGAIN: resource temporarily unavailable, read`
// on macOS (and occasionally Linux) when stdin is a pipe: libuv puts pipe fds
// in non-blocking mode, so a read that lands before the writer has produced
// data fails instead of waiting. That surfaced as a flaky
// `slimout importance --top=1` CI failure ("cannot read input: EAGAIN") and,
// at call sites that swallow read errors, as silently empty input.
//
// These tests pin the retry behaviour with an injected reader (no real
// non-blocking pipe needed) and guard that every CLI stdin path uses the
// shared reader instead of calling readFileSync(0) directly.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const { readStdinSync } = require('../src/stream');

function eagain() {
  const e = new Error('EAGAIN: resource temporarily unavailable, read');
  e.code = 'EAGAIN';
  return e;
}

test('readStdinSync retries EAGAIN until data arrives and stops at EOF', () => {
  const chunks = [Buffer.from('Error: first\n'), Buffer.from('Error: second\n')];
  let calls = 0;
  let sleeps = 0;
  const read = (buf) => {
    calls += 1;
    if (calls <= 2) throw eagain();
    const next = chunks.shift();
    if (!next) return 0;
    next.copy(buf);
    return next.length;
  };
  const out = readStdinSync({ read, sleep: () => { sleeps += 1; } });
  assert.equal(out, 'Error: first\nError: second\n');
  assert.equal(sleeps, 2, 'one backoff per EAGAIN');
});

test('readStdinSync handles partial reads and EWOULDBLOCK', () => {
  const chunks = ['hel', 'lo ', 'world'];
  let calls = 0;
  const read = (buf) => {
    calls += 1;
    if (calls === 2) {
      const e = new Error('resource temporarily unavailable');
      e.code = 'EWOULDBLOCK';
      throw e;
    }
    const next = chunks.shift();
    if (!next) return 0;
    Buffer.from(next).copy(buf);
    return next.length;
  };
  assert.equal(readStdinSync({ read, sleep: () => {} }), 'hello world');
});

test('readStdinSync propagates non-EAGAIN read errors', () => {
  const read = () => {
    const e = new Error('bad file descriptor');
    e.code = 'EBADF';
    throw e;
  };
  assert.throws(() => readStdinSync({ read, sleep: () => {} }), /bad file descriptor/);
});

test('readStdinSync returns empty string when stdin is a TTY', () => {
  const prev = process.stdin.isTTY;
  process.stdin.isTTY = true;
  try {
    assert.equal(readStdinSync(), '');
  } finally {
    process.stdin.isTTY = prev;
  }
});

test('CLI stdin paths go through the EAGAIN-safe reader', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'cli.js'), 'utf8');
  assert.doesNotMatch(src, /readFileSync\(\s*0\b/,
    'stdin must be read via readStdinSync(), not readFileSync(0)');
  assert.match(src, /readStdinSync\(\)/, 'cli.js must use readStdinSync');
});

test('piped stdin still reaches err --stdin and importance end to end', () => {
  const bin = path.join(__dirname, '..', 'bin', 'slimout.js');
  const failing = spawnSync('node', [bin, 'err', '--stdin', '--json'], {
    encoding: 'utf8', input: 'FAIL src/a.test.js\nAssertionError: expected 1 to equal 2',
  });
  assert.equal(failing.status, 1);
  const payload = JSON.parse(failing.stdout);
  assert.equal(payload.exitCode, 1);
  assert.match(payload.output, /FAIL src\/a\.test\.js/);

  const ranked = spawnSync('node', [bin, 'importance', '--top=1'], {
    encoding: 'utf8', input: 'Error: first\nError: second\n',
  });
  assert.equal(ranked.status, 0);
  assert.match(ranked.stdout, /Error: first/);
});
