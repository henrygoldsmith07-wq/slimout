'use strict';

// `slimout importance --top=N` is documented in --help and hoisted into the
// GLOBAL flag parse, but the subcommand only read its own re-parse (`imf.top`),
// which never sees the hoisted flag — so `--top=N` was silently ignored and
// every run listed the default 10 lines. A user who asked for the 3 most
// important lines got 10; nothing told them the flag had been dropped.
//
// These tests pin the flag from every documented position, and pin that a
// non-numeric value is rejected with a usage error (exit 2) instead of being
// silently coerced to the default.

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const BIN = path.join(__dirname, '..', 'bin', 'slimout.js');
const { tempDir: mkTemp } = require('./helpers/tempdir');
const tempDir = () => mkTemp('slimout-top-test-');

// Five distinct failing lines: more than any --top value under test, fewer
// than the default 10, so every assertion below can tell "the flag worked"
// from "the flag was ignored".
const LOG = ['Error: first', 'Error: second', 'Error: third', 'Error: fourth', 'Error: fifth'].join('\n');

function countRanked(stdout) {
  return (stdout.match(/^    \d+\s+L\s+\d+\s+/gm) || []).length;
}

test('importance --top=N limits the ranked list (flag before the subcommand)', () => {
  const out = execFileSync('node', [BIN, 'importance', '--top=3'], {
    cwd: tempDir(), encoding: 'utf8', input: LOG,
  });
  assert.equal(countRanked(out), 3, `expected 3 ranked lines, got ${countRanked(out)}`);
});

test('importance --top=N limits the ranked list (flag after the subcommand)', () => {
  const out = execFileSync('node', [BIN, 'importance', '--top=2'], {
    cwd: tempDir(), encoding: 'utf8', input: LOG,
  });
  assert.equal(countRanked(out), 2, `expected 2 ranked lines, got ${countRanked(out)}`);
});

test('importance --top with a space-separated value is honoured too', () => {
  const out = execFileSync('node', [BIN, 'importance', '--top', '1'], {
    cwd: tempDir(), encoding: 'utf8', input: LOG,
  });
  assert.equal(countRanked(out), 1, `expected 1 ranked line, got ${countRanked(out)}`);
});

test('importance --json --top=N bounds the top array', () => {
  const out = execFileSync('node', [BIN, 'importance', '--json', '--top=2'], {
    cwd: tempDir(), encoding: 'utf8', input: LOG,
  });
  const payload = JSON.parse(out);
  assert.equal(payload.top.length, 2, `expected top.length 2, got ${payload.top.length}`);
});

test('importance --top=1 keeps the most important line, not an arbitrary one', () => {
  const out = execFileSync('node', [BIN, 'importance', '--top=1'], {
    cwd: tempDir(), encoding: 'utf8', input: LOG,
  });
  assert.match(out, /Error: first/, 'the first-ranked line must be the one shown');
  assert.ok(!out.includes('Error: second'), 'nothing beyond the budget may be listed');
});

test('importance without --top still defaults to 10', () => {
  const many = Array.from({ length: 15 }, (_, i) => `Error: case ${i}`).join('\n');
  const out = execFileSync('node', [BIN, 'importance'], {
    cwd: tempDir(), encoding: 'utf8', input: many,
  });
  assert.equal(countRanked(out), 10, `expected the documented default of 10, got ${countRanked(out)}`);
});

test('a non-numeric --top is a usage error, not a silent default', () => {
  assert.throws(
    () => execFileSync('node', [BIN, 'importance', '--top=abc'], {
      cwd: tempDir(), encoding: 'utf8', input: LOG,
      stdio: ['pipe', 'pipe', 'pipe'],
    }),
    (err) => {
      assert.equal(err.status, 2);
      assert.match(String(err.stderr), /--top/);
      return true;
    }
  );
});

test('a non-positive --top is a usage error too', () => {
  assert.throws(
    () => execFileSync('node', [BIN, 'importance', '--top=0'], {
      cwd: tempDir(), encoding: 'utf8', input: LOG,
      stdio: ['pipe', 'pipe', 'pipe'],
    }),
    (err) => {
      assert.equal(err.status, 2);
      assert.match(String(err.stderr), /--top/);
      return true;
    }
  );
});

test('importance --file=<path> still works and honours --top with it', () => {
  const cwd = tempDir();
  const file = path.join(cwd, 'build.log');
  fs.writeFileSync(file, LOG);
  const out = execFileSync('node', [BIN, 'importance', '--file=' + file, '--top=2'], {
    cwd, encoding: 'utf8',
  });
  assert.equal(countRanked(out), 2, `expected 2 ranked lines from the file, got ${countRanked(out)}`);
});
