'use strict';

// Glob-free test runner.
//
// `node --test test/*.test.js` depends on the SHELL expanding the glob. npm
// runs package scripts through cmd.exe on Windows regardless of the invoking
// shell, cmd.exe does not expand globs, and Node 18's test runner does not
// expand them either (Node 22+ does, which is why this passed on newer runtimes
// and failed only on the Node 18 legs of the support matrix with
// "Could not find '...\test\*.test.js'"). `node --test <dir>` is no substitute:
// on Windows the directory is treated as a module path and the run dies with
// MODULE_NOT_FOUND.
//
// Enumerating the files here is the only shape that behaves identically on
// every OS and every Node version in the matrix.
//
// Usage:
//   node scripts/run-tests.cjs                 # every test/*.test.js
//   node scripts/run-tests.cjs --skip-perf     # correctness only
//   node scripts/run-tests.cjs --only a,b      # named test files only

const fs = require('fs');
const path = require('path');
const cp = require('child_process');

const testDir = path.join(__dirname, '..', 'test');

const argv = process.argv.slice(2);
let skipPerf = false;
let only = null;
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '--skip-perf') skipPerf = true;
  else if (argv[i] === '--only') {
    only = String(argv[++i] || '').split(',').map((s) => s.trim()).filter(Boolean);
  }
}

let files = fs.readdirSync(testDir)
  .filter((f) => f.endsWith('.test.js'))
  .sort()
  .map((f) => path.join(testDir, f));

if (only) {
  const wanted = new Set(only.map((f) => (f.endsWith('.test.js') ? f : f + '.test.js')));
  files = files.filter((f) => wanted.has(path.basename(f)));
  const missing = [...wanted].filter((w) => !files.some((f) => path.basename(f) === w));
  if (missing.length) {
    process.stderr.write(`[run-tests] no such test file(s): ${missing.join(', ')}\n`);
    process.exit(2);
  }
}
if (skipPerf) files = files.filter((f) => path.basename(f) !== 'perf.test.js');

if (!files.length) {
  process.stderr.write('[run-tests] no test files selected\n');
  process.exit(2);
}

const res = cp.spawnSync(process.execPath, ['--test', ...files], { stdio: 'inherit' });
if (res.error) {
  process.stderr.write(`[run-tests] failed to spawn node --test: ${res.error.message}\n`);
  process.exit(1);
}
process.exit(res.status == null ? 1 : res.status);
