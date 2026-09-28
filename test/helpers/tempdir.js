'use strict';

/**
 * Temporary-directory helper that always cleans up after itself.
 *
 * Tests used to call `fs.mkdtempSync()` directly and never remove the result.
 * A single full suite run leaked ~200 `slimout-*` directories into the OS temp
 * dir, and enough of them eventually fill the disk: `raw.test.js` then fails its
 * 5 MiB write, `writeRaw()` swallows the ENOSPC in its `catch { return null }`,
 * and the test reports a misleading `assert.ok(result)` instead of the real
 * cause — making an environmental failure look like a logic bug.
 *
 * Two modes, so adopting it is a one-line change per file:
 *   tempDir(prefix)     — removed when the process exits
 *   tempDir(t, prefix)  — additionally removed as soon as test `t` finishes
 *
 * The exit hook is installed once per process and every directory is tracked in
 * a Set, so a directory already removed by a test hook is simply skipped
 * (`force: true` makes the second removal a no-op). Nothing here touches
 * production code paths.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const tracked = new Set();
let exitHookInstalled = false;

function installExitHook() {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.on('exit', () => {
    for (const dir of tracked) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch { /* best effort: never fail a passing test on cleanup */ }
    }
  });
}

function remove(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch { /* best effort */ }
}

/**
 * @param {object|string} [tOrPrefix] node:test context, or the prefix
 * @param {string} [maybePrefix]     prefix when a context was given
 * @returns {string} absolute path to a fresh temp directory
 */
function tempDir(tOrPrefix, maybePrefix) {
  const t = typeof tOrPrefix === 'object' && tOrPrefix !== null ? tOrPrefix : null;
  const prefix = t ? maybePrefix : tOrPrefix;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix || 'slimout-test-'));
  installExitHook();
  tracked.add(dir);
  if (t && typeof t.after === 'function') t.after(() => remove(dir));
  return dir;
}

module.exports = { tempDir };
// Named export too, so the ESM test files can `import { tempDir } from …`.
module.exports.tempDir = tempDir;
module.exports.default = tempDir;

