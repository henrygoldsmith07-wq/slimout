'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { PARSERS } = require('../src/parsers');

const SAMPLES = {
  generic: 'FAIL src/a.test.ts > case 0\nAssertionError: boom\n  at f (src/a.test.ts:12:3)\n',
  vitest: ' FAIL  src/a.test.ts > suite > should work\n     × should work 13ms\nAssertionError: expected 1 to be 2\n ❯ src/a.test.ts:12:3\n Test Files  1 failed (1)\n      Tests  1 failed (1)\n',
  jest: 'FAIL src/a.test.js\n  ● suite › should work\n    Expected: 1\n    Received: 2\n      at Object.<anonymous> (src/a.test.js:12:3)\nTest Suites: 1 failed, 1 total\n',
  tsc: 'src/a.ts(12,3): error TS2322: Type string is not assignable to type number.\nFound 1 error in src/a.ts:12\n',
  mypy: 'src/a.py:12: error: Incompatible types in assignment\nFound 1 error in 1 file\n',
  pm: 'npm ERR! code ERESOLVE\nnpm ERR! ERESOLVE unable to resolve dependency tree\nadded 1 package\n',
  git: 'CONFLICT (content): Merge conflict in src/a.js\nerror: could not apply abc123\n',
  gha: '::error file=src/a.js,line=10::boom\nError: Process completed with exit code 1.\n',
  nextBuild: 'Failed to compile.\nType error: boom\nError: something\n',
};

for (const [name, lf] of Object.entries(SAMPLES)) {
  test(`${name} parser emits the same output for CRLF and LF input`, () => {
    const parser = PARSERS[name];
    assert.ok(parser, `parser ${name} exists`);
    const crlf = lf.replace(/\n/g, '\r\n');
    const a = parser.filter(crlf, 1, { maxLines: 60 });
    const b = parser.filter(lf, 1, { maxLines: 60 });
    assert.equal(a.emitted, b.emitted);
    assert.ok(!a.emitted.includes('\r'), 'emitted output has no CR');
  });
}
