'use strict';

// Expand `test/*.test.js` in Node and hand the file list to `node --test`.
//
// `node --test test/*.test.js` relies on the shell expanding the glob. npm runs
// scripts through cmd.exe on Windows, which does not expand globs, and Node 18
// does not expand them either — so the Node 18 Windows CI job failed with
// "Could not find 'D:\a\slimout\slimout\test\*.test.js'". Expanding here works
// identically on Node 18/20/22/24 and on every OS.

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const testDir = path.join(__dirname, '..', 'test');
const files = fs.readdirSync(testDir)
  .filter((name) => name.endsWith('.test.js'))
  .sort()
  .map((name) => path.join('test', name));

const result = spawnSync(process.execPath, ['--test', ...files], { stdio: 'inherit' });
if (result.error) {
  console.error(`[slimout] failed to run tests: ${result.error.message}`);
  process.exit(1);
}
process.exit(result.status == null ? 1 : result.status);
