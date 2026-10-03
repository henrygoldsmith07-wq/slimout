'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');
const execFileAsync = promisify(execFile);
const { record, load, formatGain, STATS_LOCK_NAME } = require('../src/stats');
const { tempDir: mkTemp } = require('./helpers/tempdir');

const tempDir = () => mkTemp('slimout-stats-test-');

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

test('parallel processes do not lose stats updates', async () => {
  const cwd = tempDir();
  const statsModule = path.join(__dirname, '..', 'src', 'stats.js');
  const script = [
    `const { record } = require(${JSON.stringify(statsModule)});`,
    "record(process.env.SLIMOUT_STATS_TARGET, 'parallel', 10, 1);",
  ].join(' ');

  await Promise.all(Array.from({ length: 12 }, () =>
    execFileAsync(process.execPath, ['-e', script], {
      env: { ...process.env, SLIMOUT_STATS_TARGET: cwd },
      cwd,
    })
  ));

  const data = load(cwd);
  assert.equal(data.commands.parallel.invocations, 12);
  assert.equal(data.commands.parallel.rawChars, 120);
  assert.equal(data.commands.parallel.emittedChars, 12);
  assert.equal(fs.existsSync(path.join(cwd, '.slimout', STATS_LOCK_NAME)), false);
});

test('record skips a sample instead of writing without a live lock', () => {
  const cwd = tempDir();
  record(cwd, 'baseline', 10, 2);

  const lock = path.join(cwd, '.slimout', STATS_LOCK_NAME);
  fs.mkdirSync(lock, { recursive: true });

  const before = fs.readFileSync(path.join(cwd, '.slimout', 'stats.json'), 'utf8');
  const data = record(cwd, 'must-not-race', 999, 1, { lockTimeoutMs: 0 });
  const after = fs.readFileSync(path.join(cwd, '.slimout', 'stats.json'), 'utf8');

  assert.equal(after, before);
  assert.equal(data.commands['must-not-race'], undefined);
  assert.equal(fs.existsSync(lock), true, 'record must not remove another process\'s live lock');
  fs.rmSync(lock, { recursive: true, force: true });
});

test('record recovers a stale stats lock left by a crashed process', () => {
  const cwd = tempDir();
  const slimoutDir = path.join(cwd, '.slimout');
  const lock = path.join(slimoutDir, STATS_LOCK_NAME);
  fs.mkdirSync(lock, { recursive: true });
  const stale = new Date(Date.now() - 60_000);
  fs.utimesSync(lock, stale, stale);

  record(cwd, 'after crash', 20, 2);
  const data = load(cwd);

  assert.equal(data.commands['after crash'].invocations, 1);
  assert.equal(fs.existsSync(lock), false);
});

test('formatGain reports totals, per-command savings and recovery traffic', () => {
  const cwd = tempDir();

  record(cwd, 'npm test', 10000, 100);
  record(cwd, 'npm test', 10000, 100, { expandedChars: 40, expansionRequests: 1 });

  const report = formatGain(load(cwd));

  assert.match(report, /net reduction/);
  assert.match(report, /npm test/);
  assert.match(report, /recovered later/);
  assert.match(report, /expansion requests 1/);
  // Initial-only reduction is 99% here ((20000-200)/20000); the net figure
  // subtracts the recovery traffic and must be lower but still large.
  assert.match(report, /initial 99%/);
  assert.match(report, /effective chars/);
});

test('formatGain handles no recorded commands', () => {
  const report = formatGain({ commands: {} });

  assert.match(report, /no commands recorded yet/);
});
