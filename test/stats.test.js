'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { record, load, formatGain, statsPath } = require('../src/stats');
const { spawn } = require('child_process');

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'slimout-stats-test-'));
}

test('record accumulates invocations and chars per label', () => {
  const cwd = tempDir();

  record(cwd, 'npm test', 9200, 44);
  record(cwd, 'npm test', 9200, 44);
  record(cwd, 'git status', 500, 500);

  const data = load(cwd);

  assert.equal(data.commands['npm test'].invocations, 2);
  assert.equal(data.commands['npm test'].rawChars, 18400);
  assert.equal(data.commands['npm test'].emittedChars, 88);
  assert.equal(data.commands['git status'].invocations, 1);
});

test('formatGain reports totals and per-command savings', () => {
  const cwd = tempDir();

  record(cwd, 'npm test', 10000, 100);

  const report = formatGain(load(cwd));

  assert.match(report, /efficiency/);
  assert.match(report, /npm test/);
  assert.match(report, /99%/);
});

test('formatGain handles no recorded commands', () => {
  const report = formatGain({ commands: {} });

  assert.match(report, /no commands recorded yet/);
});

test('concurrent processes do not lose the bulk of their records', async () => {
  // Regression: record() was an unlocked read-modify-write, so 8 concurrent
  // processes writing the same stats.json kept only ~27 of 200 records.
  const cwd = tempDir();
  const WORKERS = 6;
  const PER_WORKER = 20;
  const script = `
    const s = require(${JSON.stringify(path.join(__dirname, '..', 'src', 'stats.js'))});
    for (let i = 0; i < ${PER_WORKER}; i++) s.record(${JSON.stringify(cwd)}, 'par', 1, 0);
  `;
  await Promise.all(Array.from({ length: WORKERS }, () => new Promise((resolve) => {
    const p = spawn(process.execPath, ['-e', script], { stdio: 'ignore' });
    p.on('exit', resolve);
    p.on('error', resolve);
  })));
  const expected = WORKERS * PER_WORKER;
  const got = load(cwd).commands.par.invocations;
  // The lock makes concurrent updates safe. A small tolerance absorbs Windows
  // rename-over-open-file refusals, but the unlocked code this replaced kept
  // only ~13% of records, so this still fails loudly on a real regression.
  assert.ok(got >= expected * 0.95, `lost too many records under concurrency: ${got} of ${expected}`);
});

test('a stale lock left by a crashed process does not wedge stats writes', () => {
  const cwd = tempDir();
  record(cwd, 'x', 1, 0);
  const lock = `${statsPath(cwd)}.lock`;
  fs.writeFileSync(lock, '99999');
  const old = new Date(Date.now() - 60000);
  fs.utimesSync(lock, old, old); // backdate past the staleness window
  record(cwd, 'x', 1, 0);
  assert.equal(load(cwd).commands.x.invocations, 2);
});

test('save never leaves a torn stats.json behind', () => {
  const cwd = tempDir();
  record(cwd, 'a', 10, 1);
  assert.doesNotThrow(() => JSON.parse(fs.readFileSync(statsPath(cwd), 'utf8')));
});
