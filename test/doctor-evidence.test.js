'use strict';

// `slimout doctor` used to compare the evidence provenance commit to HEAD with
// a bare SHA comparison. After a squash merge that commit is unreachable
// forever, so doctor warned "runtime may have changed since" even when the
// runtime tree was identical — while `npm run fresh` (the release gate)
// verified the same artifact as current via its runtime fingerprint. Doctor
// and the gate must not disagree.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const cp = require('child_process');
const { tempDir: mkTemp } = require('./helpers/tempdir');
const { runDoctor } = require('../src/doctor');
const { runtimeFingerprint, clearGitCaches } = require('../src/evidence-freshness');

function scratchRepo() {
  const root = mkTemp('slimout-doctor-evidence-');
  const run = (c) => cp.execSync(c, { cwd: root, stdio: 'ignore' });
  run('git init -q');
  run('git config user.email t@e.st');
  run('git config user.name Test');
  const commit = (msg) => {
    run('git add -A');
    run('git commit -qm "' + msg + '"');
    clearGitCaches();
    return cp.execSync('git rev-parse HEAD', { cwd: root, encoding: 'utf8' }).trim();
  };
  const write = (rel, body) => {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, body);
  };
  return { root, commit, write };
}

function evidenceRow(root) {
  const report = runDoctor({ cwd: root, repoRoot: root });
  return report.rows.find((r) => r.name === 'evidence');
}

test('doctor verifies evidence by runtime fingerprint after a squash merge', () => {
  const { root, commit, write } = scratchRepo();
  try {
    write('src/a.js', 'v1');
    const c1 = commit('runtime');
    const fp = runtimeFingerprint(c1, root);
    // Simulate a squash merge: the recorded commit is unreachable.
    write('benchmark/evidence.json', JSON.stringify({
      provenance: { slimoutCommit: 'f'.repeat(40), runtimeFingerprint: fp },
    }));
    commit('evidence');

    const row = evidenceRow(root);
    assert.equal(row.status, 'ok', 'identical runtime tree must not warn');
    assert.match(row.detail, /\(current, verified by runtime fingerprint\)/);
  } finally {
    clearGitCaches();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('doctor warns when the runtime changed after the evidence was generated', () => {
  const { root, commit, write } = scratchRepo();
  try {
    write('src/a.js', 'v1');
    const c1 = commit('runtime');
    const fp = runtimeFingerprint(c1, root);
    write('benchmark/evidence.json', JSON.stringify({
      provenance: { slimoutCommit: 'f'.repeat(40), runtimeFingerprint: fp },
    }));
    commit('evidence');
    write('src/a.js', 'v2 changed behaviour');
    commit('runtime change');

    const row = evidenceRow(root);
    assert.equal(row.status, 'warn');
    assert.match(row.detail, /runtime changed since it was generated/);
  } finally {
    clearGitCaches();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('doctor warns when the evidence commit is unreachable and no fingerprint was recorded', () => {
  const { root, commit, write } = scratchRepo();
  try {
    write('src/a.js', 'v1');
    commit('runtime');
    write('benchmark/evidence.json', JSON.stringify({
      provenance: { slimoutCommit: 'f'.repeat(40) },
    }));
    commit('evidence');

    const row = evidenceRow(root);
    assert.equal(row.status, 'warn');
    assert.match(row.detail, /runtime change could not be determined/);
  } finally {
    clearGitCaches();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('doctor reports current evidence when the runtime tree is unchanged since generation', () => {
  const { root, commit, write } = scratchRepo();
  try {
    write('src/a.js', 'v1');
    const c1 = commit('runtime');
    write('benchmark/evidence.json', JSON.stringify({
      provenance: { slimoutCommit: c1 },
    }));
    commit('evidence');

    const row = evidenceRow(root);
    assert.equal(row.status, 'ok');
    assert.match(row.detail, /\(current\)/);
  } finally {
    clearGitCaches();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('doctor reports current evidence when the recorded commit is HEAD', () => {
  const { root, commit, write } = scratchRepo();
  try {
    write('src/a.js', 'v1');
    const head = commit('runtime');
    // Stamped at HEAD and not yet committed: the recorded commit IS HEAD.
    write('benchmark/evidence.json', JSON.stringify({
      provenance: { slimoutCommit: head },
    }));

    const row = evidenceRow(root);
    assert.equal(row.status, 'ok');
    assert.match(row.detail, /\(current\)/);
  } finally {
    clearGitCaches();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
