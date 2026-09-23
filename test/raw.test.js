'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { writeRaw, latestRaw, MAX_RAW_BYTES } = require('../src/raw');

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'slimout-raw-'));
}

test('raw logs use collision-resistant names and latestRaw returns the newest write', () => {
  const cwd = tempDir();
  const first = writeRaw(cwd, 'npm test', 'first');
  const second = writeRaw(cwd, 'npm test', 'second');

  assert.ok(first && second);
  assert.notEqual(first.path, second.path);
  assert.equal(fs.readFileSync(first.path, 'utf8'), 'first');
  assert.equal(fs.readFileSync(second.path, 'utf8'), 'second');
  assert.equal(latestRaw(cwd), second.path);
});

test('raw logs are private on POSIX because they may contain unredacted secrets', () => {
  if (process.platform === 'win32') return;
  const cwd = tempDir();
  const result = writeRaw(cwd, 'secret', 'token=super-secret-value');
  assert.ok(result);

  const fileMode = fs.statSync(result.path).mode & 0o777;
  const dirMode = fs.statSync(path.dirname(result.path)).mode & 0o777;
  assert.equal(fileMode, 0o600);
  assert.equal(dirMode & 0o077, 0, `raw directory should not grant group/other permissions: ${dirMode.toString(8)}`);
});

test('raw byte cap is enforced for multi-byte UTF-8 output', () => {
  const cwd = tempDir();
  // Two UTF-8 bytes per character: character-count capping would exceed 5 MiB
  // substantially, while byte-count capping stays close to MAX_RAW_BYTES.
  const input = 'é'.repeat(Math.floor(MAX_RAW_BYTES / 2) + 1000);
  const result = writeRaw(cwd, 'unicode', input);
  assert.ok(result);

  const size = fs.statSync(result.path).size;
  const markerAllowance = Buffer.byteLength('\n… [truncated raw log]\n', 'utf8') + 3;
  assert.ok(size <= MAX_RAW_BYTES + markerAllowance, `raw log too large: ${size}`);
  assert.match(fs.readFileSync(result.path, 'utf8'), /truncated raw log/);
});
