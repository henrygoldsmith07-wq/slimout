'use strict';

// A command killed by a signal is not a plain failure: shells report
// 128 + signal number (137 SIGKILL/OOM, 143 SIGTERM/timeout, 130 SIGINT) and
// CI systems use that to tell a kill from a failing test. runCommand returned 1
// for every signal-killed child, contradicting the documented "exit codes are
// always passed through unchanged" promise (README, COMPATIBILITY.md).
//
// On Windows Node emulates process.kill by terminating the process with exit
// status 1 (no signal is reported), so the integration checks assert the shell
// convention only on POSIX; the mapping itself is tested everywhere.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { spawnSync } = require('child_process');
const { runCommand, signalExitCode } = require('../src/run');

test('signalExitCode maps POSIX signals to 128 + signal number', () => {
  assert.equal(signalExitCode('SIGTERM'), 143);
  assert.equal(signalExitCode('SIGKILL'), 137);
  assert.equal(signalExitCode('SIGINT'), 130);
  assert.equal(signalExitCode('SIGHUP'), 129);
});

test('signalExitCode falls back to 1 for unknown or missing signals', () => {
  assert.equal(signalExitCode(null), 1);
  assert.equal(signalExitCode(undefined), 1);
  assert.equal(signalExitCode('SIGNOTREAL'), 1);
});

test('a signal-killed command reports the shell exit code', () => {
  const r = runCommand([process.execPath, '-e', "process.kill(process.pid, 'SIGTERM')"]);
  if (process.platform === 'win32') {
    assert.equal(r.exitCode, 1, 'Windows terminates the process with status 1 (no signal reported)');
    return;
  }
  assert.equal(r.exitCode, 143, 'SIGTERM must map to 128 + 15');
});

test('slimout err passes a signal-killed child exit code through', () => {
  const bin = path.join(__dirname, '..', 'bin', 'slimout.js');
  const res = spawnSync(
    process.execPath,
    [bin, 'err', process.execPath, '-e', "process.kill(process.pid, 'SIGTERM')"],
    { encoding: 'utf8' }
  );
  if (process.platform === 'win32') {
    assert.equal(res.status, 1);
    return;
  }
  assert.equal(res.status, 143, 'slimout err must not collapse a signal kill to exit code 1');
});
