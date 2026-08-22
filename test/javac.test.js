'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { PARSERS, pickParser } = require('../src/parsers');

const JAVAC = PARSERS.javac;

// --- Detection ---------------------------------------------------------------
test('javac detection: argv fast path incl. absolute path invocation', () => {
  assert.equal(pickParser(['javac', '-d', 'out', 'Main.java']), JAVAC);
  assert.equal(pickParser(['/usr/lib/jvm/bin/javac', 'App.java']), JAVAC);
});

test('javac detection: output sniffing routes error/warning diagnostics', () => {
  const sigs = [
    'Foo.java:10: error: \';\' expected',
    'Bar.java:3: warning: [unchecked] unchecked call to add(E)',
    'Baz.java:8: note: An annotation processor was detected',
  ];
  for (const sig of sigs) {
    if (sig.includes('note:')) continue; // notes alone are too weak a sniff signal
    assert.equal(pickParser(['bash', './compile.sh'], sig), JAVAC, `sniff failed for: ${sig}`);
  }
  // error variant is the strong sniff signal
  assert.equal(pickParser(['bash', './compile.sh'], sigs[0]), JAVAC);
  // warning-only output still sniffs via the warning alternative
  assert.equal(pickParser(['bash', './compile.sh'], sigs[1]), JAVAC);
});

test('javac detection: tsc and dotnet signatures unaffected', () => {
  assert.equal(pickParser([], 'src/a.ts:5:20 - error TS2322: nope').name, 'tsc');
  assert.equal(pickParser([], 'Program.cs(12,34): error CS1002: ; expected').name, 'dotnet');
});

// --- Failure retention ---------------------------------------------------------
const JAVAC_FAIL_OUTPUT = [
  'Main.java:10: error: \';\' expected',
  '        int x = ',
  '                ^',
  'Main.java:22: error: cannot find symbol',
  '  symbol:   variable count',
  '  location: class Main',
  'Helper.java:5: warning: [unchecked] unchecked call to add(E)',
  'Note: Some input files use unchecked or unsafe operations.',
  '100 errors',
  'only showing the first 100 errors, of 250 total',
].join('\n');

test('javac failure: keeps file:line error + source/caret context', () => {
  const { emitted } = JAVAC.filter(JAVAC_FAIL_OUTPUT, 1);
  assert.ok(emitted.includes("Main.java:10: error: ';' expected"), 'lost error line');
  assert.ok(emitted.includes('int x'), 'lost source context');
  assert.ok(emitted.includes('^'), 'lost caret marker');
  assert.ok(emitted.includes('Main.java:22: error: cannot find symbol'), 'lost second error');
  assert.ok(emitted.includes('symbol:   variable count'), 'lost symbol detail');
});

test('javac failure: keeps warnings, Note lines and the N-errors summary', () => {
  const { emitted } = JAVAC.filter(JAVAC_FAIL_OUTPUT, 1);
  assert.ok(emitted.includes('warning: [unchecked]'), 'lost warning');
  assert.ok(emitted.includes('Note: Some input files use unchecked'), 'lost Note');
  assert.ok(emitted.includes('100 errors'), 'lost error-count summary');
  assert.ok(emitted.includes('only showing the first 100 errors'), 'lost truncation notice');
});

test('javac failure: remediation-style hint survives', () => {
  const output = [
    "Main.java:3: error: ';' expected",
    'Try running javac with -Xlint for more detail.',
  ].join('\n');
  const { emitted } = JAVAC.filter(output, 1);
  assert.ok(emitted.includes('-Xlint'));
});

test('javac failure: caps at MAX_LINES but keeps the tail (last errors survive)', () => {
  const many = Array.from({ length: 120 }, (_, i) => `Gen${i}.java:${i + 1}: error: boom ${i}`);
  many.push('Zed.java:500: error: cannot find symbol — THE FINAL ERROR');
  const res = JAVAC.filter(many.join('\n'), 1);
  assert.ok(res.lines <= JAVAC.MAX_LINES, `emitted ${res.lines} > MAX_LINES ${JAVAC.MAX_LINES}`);
  assert.ok(res.emitted.includes('THE FINAL ERROR'), 'final error lost to head-only capping');
});

// --- Success ---------------------------------------------------------------------
test('javac success: clean compile collapses to one synthesized line', () => {
  const res = JAVAC.filter('', 0);
  assert.equal(res.lines, 1);
  assert.match(res.emitted, /✓ javac/);
});

test('javac success: chatty-but-clean output still one line', () => {
  const res = JAVAC.filter(['parsing Main.java', 'checking Helper.java', 'wrote out/Main.class'].join('\n'), 0);
  assert.equal(res.lines, 1);
});

// --- Robustness --------------------------------------------------------------------
test('javac: CRLF-safe', () => {
  const { emitted } = JAVAC.filter([
    "Main.java:10: error: ';' expected",
    '100 errors',
  ].join('\r\n'), 1);
  assert.ok(!emitted.includes('\r'));
  assert.ok(emitted.includes("Main.java:10: error: ';' expected"));
});

test('javac: exports name/rules/filter/MAX_LINES like sibling parsers', () => {
  assert.equal(JAVAC.name, 'javac');
  assert.ok(Array.isArray(JAVAC.rules) && JAVAC.rules.length >= 3);
  assert.equal(typeof JAVAC.filter, 'function');
  assert.ok(Number.isInteger(JAVAC.MAX_LINES) && JAVAC.MAX_LINES >= 40);
});
