'use strict';

/**
 * Evidence freshness.
 *
 * Guards the rule that a release must not present benchmark claims generated
 * from materially different code. These tests exercise the gate's decision
 * logic against synthetic fixtures, so they do not depend on the repository's
 * own artifacts being fresh.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const {
  checkEvidenceFreshness,
  artifactCommit,
  formatFreshnessReport,
  currentCommit,
  clearGitCaches,
} = require('../src/evidence-freshness');

const { tempDir: mkTemp } = require('./helpers/tempdir');

function fixtureRepo(artifacts) {
  const root = mkTemp('slimout-evidence-');
  for (const [file, body] of Object.entries(artifacts)) {
    const abs = path.join(root, file);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, typeof body === 'string' ? body : JSON.stringify(body));
  }
  return root;
}

test('the gate CONVERGES: regenerating evidence and committing it turns it green', () => {
  // The decisive property. Once benchmark/ counts as code, the artifact's own
  // regeneration commit lands in benchmark/ too - so a naive diff reported the
  // artifact as stale against itself and the gate could never go green. The
  // artifact must be excluded from its own invalidation test.
  //
  // If this fails, `npm run fresh` is unfixable by regenerating, which means
  // releases are permanently blocked.
  const cp = require('child_process');
  const { clearGitCaches } = require('../src/evidence-freshness');
  const root = mkTemp('slimout-converge-');
  const run = (c) => cp.execSync(c, { cwd: root, stdio: 'ignore' });
  try {
    run('git init -q');
    run('git config user.email t@e.st');
    run('git config user.name Test');
    fs.mkdirSync(path.join(root, 'benchmark'), { recursive: true });
    fs.writeFileSync(path.join(root, 'benchmark', 'evidence.js'), 'generator');
    run('git add -A');
    run('git commit -qm base');

    fs.writeFileSync(path.join(root, 'src.js'), 'v1');
    run('git add -A');
    run('git commit -qm runtime');
    clearGitCaches();
    assert.equal(checkEvidenceFreshness({ root, only: 'evidence' }).missing.length, 1,
      'evidence is absent before it is generated');

    const head = cp.execSync('git rev-parse HEAD', { cwd: root, encoding: 'utf8' }).trim();
    fs.writeFileSync(path.join(root, 'benchmark', 'evidence.json'),
      JSON.stringify({ provenance: { slimoutCommit: head } }));
    run('git add -A');
    run('git commit -qm evidence');

    clearGitCaches();
    const after = checkEvidenceFreshness({ root, only: 'evidence' });
    assert.equal(after.stale.length, 0, 'regenerated evidence must not be stale against itself');
    assert.equal(after.fresh.length, 1);
    assert.equal(after.ok, true, 'the gate must be able to go green');
  } finally {
    clearGitCaches();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a runtime change after generation still turns the gate red', () => {
  // The other half of convergence: the gate must still catch a REAL change.
  const cp = require('child_process');
  const { clearGitCaches } = require('../src/evidence-freshness');
  const root = mkTemp('slimout-converge-');
  const run = (c) => cp.execSync(c, { cwd: root, stdio: 'ignore' });
  try {
    run('git init -q');
    run('git config user.email t@e.st');
    run('git config user.name Test');
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src', 'a.js'), 'v1');
    run('git add -A');
    run('git commit -qm base');
    const head = cp.execSync('git rev-parse HEAD', { cwd: root, encoding: 'utf8' }).trim();
    fs.mkdirSync(path.join(root, 'benchmark'), { recursive: true });
    fs.writeFileSync(path.join(root, 'benchmark', 'evidence.json'),
      JSON.stringify({ provenance: { slimoutCommit: head } }));
    run('git add -A');
    run('git commit -qm evidence');

    fs.writeFileSync(path.join(root, 'src', 'a.js'), 'v2 changes behaviour');
    run('git add -A');
    run('git commit -qm behaviour');
    clearGitCaches();
    const r = checkEvidenceFreshness({ root, only: 'evidence' });
    assert.equal(r.stale.length, 1, 'a real runtime change must invalidate evidence');
    assert.equal(r.ok, false);
  } finally {
    clearGitCaches();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('the regeneration hint names a command that exists', () => {
  // This once printed `node benchmark/evidence-doc.js --write`, a file that has
  // never existed, because the hint was guessed from the artifact name.
  const fsx = require('fs');
  const pathx = require('path');
  const { ARTIFACTS } = require('../src/evidence-freshness');
  const repo = path.join(__dirname, '..');
  for (const a of ARTIFACTS) {
    assert.ok(a.command, a.name + ' must declare how to regenerate itself');
    const m = a.command.match(/^npm run ([\w:-]+)$/) || a.command.match(/^node ([\w.\/-]+)/);
    if (!m) continue;
    const file = m[1].endsWith('.js') || m[1].endsWith('.mjs')
      ? path.join(repo, m[1])
      : null;
    if (file) assert.ok(fsx.existsSync(file), a.command + ' points at a missing file');
  }
});
test('strict mode fails on a missing artifact, default mode only reports it', () => {
  // A missing artifact used to be reported and then fail nothing, so a release
  // could ship with no evidence at all and still read as green.
  const root = fixtureRepo({});
  const lenient = checkEvidenceFreshness({ root, commit: 'b'.repeat(40), only: 'evidence' });
  assert.equal(lenient.ok, true, 'default mode stays permissive for local work');
  assert.equal(lenient.missing.length, 1, 'but it is still reported');
  const strict = checkEvidenceFreshness({ root, commit: 'b'.repeat(40), only: 'evidence', strict: true });
  assert.equal(strict.ok, false, 'release mode must fail on missing evidence');
});

test('strict mode fails on an artifact with no recorded commit', () => {
  const root = fixtureRepo({ 'benchmark/evidence.json': { generatedAt: 'x' } });
  const lenient = checkEvidenceFreshness({ root, commit: 'c'.repeat(40), only: 'evidence' });
  assert.equal(lenient.ok, true);
  assert.equal(lenient.unattributed.length, 1);
  const strict = checkEvidenceFreshness({ root, commit: 'c'.repeat(40), only: 'evidence', strict: true });
  assert.equal(strict.ok, false, 'unstamped evidence cannot be verified');
});

test('strict mode reports but does not fail on missing or unstamped non-strict artifacts', () => {
  // Non-strict artifacts are warnings for staleness; failing release mode on
  // them being absent or unstamped was inconsistent and left the gate red on
  // competitor.json, which needs the rust rtk binary to regenerate.
  const absent = fixtureRepo({});
  const rMissing = checkEvidenceFreshness({ root: absent, commit: 'c'.repeat(40), only: 'competitor', strict: true });
  assert.equal(rMissing.missing.length, 1, 'still reported');
  assert.equal(rMissing.ok, true, 'an optional artifact being absent must not block release');

  const unstamped = fixtureRepo({ 'benchmark/competitor.json': { generatedAt: 'x' } });
  const rUnstamped = checkEvidenceFreshness({ root: unstamped, commit: 'c'.repeat(40), only: 'competitor', strict: true });
  assert.equal(rUnstamped.unattributed.length, 1, 'still reported');
  assert.equal(rUnstamped.ok, true, 'an optional artifact without provenance must not block release');
  assert.match(formatFreshnessReport(rUnstamped), /NO-PROV/);
});

test('the generated markdown is tracked and stamped like the JSON', () => {
  // evidence.md carries the same claims as evidence.json and is what the
  // README splices in. Tracking only the JSON let the prose drift silently.
  const { ARTIFACTS, artifactCommit } = require('../src/evidence-freshness');
  const doc = ARTIFACTS.find((a) => a.file === 'benchmark/evidence.md');
  assert.ok(doc, 'evidence.md must be a tracked artifact');
  assert.equal(doc.strict, true, 'evidence.md must gate the release');
  const sha = 'd'.repeat(40);
  const root = fixtureRepo({
    'benchmark/evidence.md': 'Generated: now\nslimout commit: ' + sha + '\n',
  });
  assert.equal(artifactCommit('benchmark/evidence.md', root), sha,
    'the markdown stamp must be readable, not reported unattributed forever');
});
test('a fresh artifact does not fail the gate', () => {
  const sha = 'a'.repeat(40);
  const root = fixtureRepo({
    'benchmark/evidence.json': { provenance: { slimoutCommit: sha } },
  });
  const r = checkEvidenceFreshness({ root, commit: sha, only: 'evidence' });
  assert.equal(r.ok, true);
  assert.equal(r.stale.length, 0);
  assert.equal(r.fresh.length, 1);
});

test('evidence generated from a different commit fails the gate', () => {
  const root = fixtureRepo({
    'benchmark/evidence.json': { provenance: { slimoutCommit: 'b'.repeat(40) } },
  });
  const r = checkEvidenceFreshness({ root, commit: 'a'.repeat(40), only: 'evidence' });
  assert.equal(r.ok, false, 'a release must not ship stale release-critical evidence');
  assert.equal(r.stale.length, 1);
  assert.equal(r.stale[0].evidenceCommit, 'b'.repeat(40));
  assert.equal(r.stale[0].currentCommit, 'a'.repeat(40));
});

test('non-critical staleness is reported but does not fail the gate by default', () => {
  const root = fixtureRepo({
    'benchmark/paired.json': { provenance: { slimoutCommit: 'c'.repeat(40) } },
  });
  const r = checkEvidenceFreshness({ root, commit: 'a'.repeat(40), only: 'paired' });
  assert.equal(r.stale.length, 1, 'staleness must still be visible');
  assert.equal(r.ok, true, 'non-critical staleness is a warning, not a blocker');
});

test('non-critical artifacts are summarised in one line instead of one line each', () => {
  // Nine non-strict artifacts are refreshed on their own schedule, so every
  // run used to print nine "runtime changed" lines that buried the strict
  // signal. They must collapse into one summary line while strict artifacts
  // keep their per-artifact detail.
  const root = fixtureRepo({
    'benchmark/paired.json': { provenance: { slimoutCommit: 'c'.repeat(40) } },
    'benchmark/levels.json': { provenance: { slimoutCommit: 'c'.repeat(40) } },
    'benchmark/retention.json': { provenance: { slimoutCommit: 'c'.repeat(40) } },
    'benchmark/competitor.json': { generatedAt: 'x' },
  });
  const r = checkEvidenceFreshness({ root, commit: 'a'.repeat(40) });
  assert.equal(r.ok, true, 'non-critical staleness must not fail the gate');
  const text = formatFreshnessReport(r);
  const staleLines = text.split('\n').filter((line) => /stale/i.test(line));
  assert.equal(staleLines.length, 1, 'non-critical stale artifacts must collapse into one line');
  assert.match(staleLines[0], /non-critical, 3/);
  assert.match(staleLines[0], /paired, levels, retention/);
  const noProvLines = text.split('\n').filter((line) => /NO-PROV/.test(line));
  assert.equal(noProvLines.length, 1, 'non-critical unattributed artifacts must collapse into one line');
  assert.match(noProvLines[0], /competitor/);
});

test('strict artifacts keep per-artifact detail and still fail the gate', () => {
  const root = fixtureRepo({
    'benchmark/evidence.json': { provenance: { slimoutCommit: 'd'.repeat(40) } },
    'benchmark/paired.json': { provenance: { slimoutCommit: 'c'.repeat(40) } },
  });
  const r = checkEvidenceFreshness({ root, commit: 'a'.repeat(40) });
  assert.equal(r.ok, false, 'strict staleness must still fail the gate');
  const text = formatFreshnessReport(r);
  const strictLines = text.split('\n').filter((line) => /STALE/.test(line));
  assert.equal(strictLines.length, 1, 'only the strict artifact gets a STALE line');
  assert.match(strictLines[0], /evidence/);
  assert.match(strictLines[0], /ddddddd/);
  assert.match(text, /stale \(non-critical, 1\): paired/);
});

test('an artifact with no recorded provenance is reported separately, never as fresh', () => {
  // "Unparseable" and "records no commit" must both be visible, and neither
  // may read like "nothing to check".
  const root = fixtureRepo({ 'benchmark/paired.json': 'not json at all' });
  const r = checkEvidenceFreshness({ root, commit: 'a'.repeat(40), only: 'paired' });
  assert.equal(r.fresh.length, 0);
  assert.equal(r.unattributed.length, 1);
  assert.match(formatFreshnessReport(r), /NO-PROV/);
});

test('an artifact that exists but records no commit is unattributed', () => {
  const root = fixtureRepo({ 'benchmark/retention.json': { results: [] } });
  const r = checkEvidenceFreshness({ root, commit: 'a'.repeat(40), only: 'retention' });
  assert.equal(r.fresh.length, 0, 'must never be treated as fresh');
  assert.equal(r.unattributed.length, 1);
});

test('a missing artifact is reported as absent', () => {
  const root = fixtureRepo({});
  const r = checkEvidenceFreshness({ root, commit: 'a'.repeat(40), only: 'paired' });
  assert.equal(r.missing.length, 1);
  assert.equal(r.fresh.length, 0);
});

test('the report names the stale commit and the regeneration command', () => {
  const root = fixtureRepo({
    'benchmark/evidence.json': { provenance: { slimoutCommit: 'd'.repeat(40) } },
  });
  const text = formatFreshnessReport(checkEvidenceFreshness({ root, commit: 'a'.repeat(40), only: 'evidence' }));
  assert.match(text, /STALE/);
  assert.match(text, /ddddddd/, 'must name the commit the evidence came from');
  // The hint must be the command that actually regenerates the artifact.
  // It used to be guessed from the artifact name and printed
  // `node benchmark/evidence.js --write`, which is not this project's command.
  assert.match(text, /npm run benchmark:evidence/, 'must say how to regenerate');
  assert.doesNotMatch(text, /evidence-doc\.js/, 'must not invent a generator that does not exist');
  assert.match(text, /Never hand-edit/, 'must forbid faking numbers');
});

test('artifactCommit reads the provenance commit and tolerates junk', () => {
  const root = fixtureRepo({ 'benchmark/evidence.json': { provenance: { slimoutCommit: 'e'.repeat(40) } } });
  assert.equal(artifactCommit('benchmark/evidence.json', root), 'e'.repeat(40));
  assert.equal(artifactCommit('benchmark/does-not-exist.json', root), null);
});

// The gate must be satisfiable: committing the regenerated evidence itself
// moves HEAD, so a bare SHA comparison could never go green. Only runtime
// changes invalidate a measured number.
//
// These assert the RULE against synthetic paths. The previous version
// branched on whatever the repository's last commit happened to contain, so
// it asserted the current state and could not fail when the rule was wrong -
// it did exactly that when benchmark/ was added to the rule.
test('docs and CI changes do not count as runtime changes', () => {
  const { isRuntimePath } = require('../src/evidence-freshness');
  for (const p of ['README.md', 'docs/validation.md', 'CHANGELOG.md',
    '.github/workflows/ci.yml', 'LICENSE', 'test/foo.test.js']) {
    assert.equal(isRuntimePath(p), false, p + ' must not invalidate evidence');
  }
});

test('runtime and benchmark changes DO invalidate evidence', () => {
  const { isRuntimePath } = require('../src/evidence-freshness');
  for (const p of ['src/pipeline.js', 'src/lib/x.json', 'mcp/server.js',
    'bin/slimout.js', 'benchmark/evidence.js', 'benchmark/retention-fields.js']) {
    assert.equal(isRuntimePath(p), true, p + ' must invalidate evidence');
  }
});

test('a docs-only commit is reported as not changing the runtime', () => {
  // Deterministic: a scratch repo with a known commit, not this repository's
  // own HEAD, which says nothing about the rule.
  const fs2 = require('fs');
  const os = require('os');
  const cp = require('child_process');
  const { runtimeChanged } = require('../src/evidence-freshness');
  const dir = fs2.mkdtempSync(path.join(os.tmpdir(), 'fresh-'));
  const run = (c) => cp.execSync(c, { cwd: dir, stdio: 'ignore' });
  try {
    run('git init -q');
    run('git config user.email t@e.st');
    run('git config user.name Test');
    fs2.writeFileSync(path.join(dir, 'README.md'), 'a');
    run('git add -A');
    run('git commit -qm one');
    const c1 = cp.execSync('git rev-parse HEAD', { cwd: dir, encoding: 'utf8' }).trim();
    fs2.writeFileSync(path.join(dir, 'README.md'), 'b');
    run('git add -A');
    run('git commit -qm two');
    const c2 = cp.execSync('git rev-parse HEAD', { cwd: dir, encoding: 'utf8' }).trim();
    assert.equal(runtimeChanged(c1, c2, dir), false, 'docs-only must be false');
    fs2.mkdirSync(path.join(dir, 'src'));
    fs2.writeFileSync(path.join(dir, 'src', 'a.js'), 'x');
    run('git add -A');
    run('git commit -qm three');
    const c3 = cp.execSync('git rev-parse HEAD', { cwd: dir, encoding: 'utf8' }).trim();
    assert.equal(runtimeChanged(c2, c3, dir), true, 'src change must be true');
  } finally {
    fs2.rmSync(dir, { recursive: true, force: true });
  }
});

test('an unresolvable commit is reported as unknown, never as no-change', () => {
  // Returning [] here used to fold to "fresh", which is the one answer the
  // release gate must never give when it cannot actually verify anything.
  const { runtimeChanged, changedPaths } = require('../src/evidence-freshness');
  assert.equal(changedPaths(null, 'abc'), null);
  assert.equal(changedPaths('abc', null), null);
  assert.equal(runtimeChanged(null, 'abc'), null);
});

test('an identical commit is a real no-change, not an unknown', () => {
  const { changedPaths } = require('../src/evidence-freshness');
  assert.deepEqual(changedPaths('abc', 'abc'), []);
});

test('every declared benchmark artifact generator stamps commit provenance', () => {
  // Regression guard: results/retention/detection/competitor/agent-solve used to
  // write artifacts with only a `generatedAt` timestamp, so the freshness gate
  // reported them as NO-PROV — evidence that could not be tied to any commit
  // and therefore could not be verified. Each generator must record provenance.
  const GENERATORS = [
    'benchmark/run.js',
    'benchmark/retention.js',
    'benchmark/detection.js',
    'benchmark/competitor.js',
    'benchmark/agent-solve.js',
  ];
  const root = path.join(__dirname, '..');
  for (const rel of GENERATORS) {
    const src = fs.readFileSync(path.join(root, rel), 'utf8');
    assert.match(src, /collectProvenance/,
      `${rel} writes a generated artifact but never stamps provenance`);
    assert.match(src, /provenance:/,
      `${rel} collects provenance but does not attach it to its output`);
  }
});

test('the repository itself reports a computable current commit', () => {
  assert.match(currentCommit(), /^[0-9a-f]{40}$/);
});

// --- Runtime fingerprint fallback -------------------------------------------
//
// A squash merge rewrites history, so the commit an artifact was generated
// from can become unreachable even though the runtime tree it measured is
// byte-for-byte identical to HEAD. The gate used to report that as "runtime
// change could not be determined" forever, leaving main permanently red with
// no way to fix it by regenerating (the regenerated artifact is squashed too).
// The fingerprint lets the gate verify the runtime tree instead of the commit
// graph, while still failing closed when no fingerprint was recorded.

function scratchRepo() {
  const cp = require('child_process');
  const root = mkTemp('slimout-fingerprint-');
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
  return { root, run, commit, write };
}

test('runtimeFingerprint tracks runtime content, not docs or generated artifacts', () => {
  const { runtimeFingerprint } = require('../src/evidence-freshness');
  const { root, commit, write } = scratchRepo();
  try {
    write('src/a.js', 'v1');
    write('README.md', 'docs v1');
    const c1 = commit('base');
    const fp1 = runtimeFingerprint(c1, root);
    assert.match(fp1, /^[0-9a-f]{64}$/);

    write('README.md', 'docs v2');
    const c2 = commit('docs only');
    assert.equal(runtimeFingerprint(c2, root), fp1, 'docs must not move the fingerprint');

    write('benchmark/evidence.json', '{"generatedAt":"x"}');
    const c3 = commit('generated artifact only');
    assert.equal(runtimeFingerprint(c3, root), fp1, 'generated artifacts are excluded');

    write('src/a.js', 'v2 behaviour change');
    const c4 = commit('runtime change');
    assert.notEqual(runtimeFingerprint(c4, root), fp1, 'runtime edits must move the fingerprint');

    assert.equal(runtimeFingerprint('f'.repeat(40), root), null, 'unreachable commit has no fingerprint');
    assert.equal(runtimeFingerprint('unknown', root), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('an unreachable provenance commit with a matching fingerprint is fresh', () => {
  const { runtimeFingerprint } = require('../src/evidence-freshness');
  const { root, commit, write } = scratchRepo();
  try {
    write('src/a.js', 'v1');
    const c1 = commit('runtime');
    const fp = runtimeFingerprint(c1, root);
    // Simulate a squash merge: the recorded commit is gone from history.
    write('benchmark/evidence.json', JSON.stringify({
      provenance: { slimoutCommit: 'f'.repeat(40), runtimeFingerprint: fp },
    }));
    write('benchmark/evidence.md', `Generated: now\nslimout commit: ${'f'.repeat(40)}\nruntime fingerprint: ${fp}\n`);
    commit('evidence');

    const r = checkEvidenceFreshness({ root, only: 'evidence' });
    assert.equal(r.stale.length, 0, 'identical runtime tree must not be stale');
    assert.equal(r.fresh.length, 1);
    assert.equal(r.fresh[0].basis, 'fingerprint');
    assert.equal(r.ok, true);
    assert.match(formatFreshnessReport(r), /verified by runtime fingerprint/);

    const md = checkEvidenceFreshness({ root, only: 'evidence-doc' });
    assert.equal(md.stale.length, 0, 'the markdown stamp must be verified the same way');
    assert.equal(md.fresh[0].basis, 'fingerprint');
    assert.equal(md.ok, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('an unreachable provenance commit with a mismatched fingerprint is stale', () => {
  const { runtimeFingerprint } = require('../src/evidence-freshness');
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

    const r = checkEvidenceFreshness({ root, only: 'evidence' });
    assert.equal(r.stale.length, 1, 'a real runtime change must still invalidate evidence');
    assert.equal(r.stale[0].basis, 'fingerprint');
    assert.equal(r.stale[0].codeChanged, true);
    assert.equal(r.ok, false);
    assert.match(formatFreshnessReport(r), /fingerprint mismatch/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('an unreachable provenance commit with no fingerprint still fails closed', () => {
  const { root, commit, write } = scratchRepo();
  try {
    write('src/a.js', 'v1');
    commit('runtime');
    write('benchmark/evidence.json', JSON.stringify({
      provenance: { slimoutCommit: 'f'.repeat(40) },
    }));
    commit('evidence');

    const r = checkEvidenceFreshness({ root, only: 'evidence' });
    assert.equal(r.stale.length, 1, 'no fingerprint means cannot verify, never fresh');
    assert.equal(r.stale[0].codeChanged, null);
    assert.equal(r.stale[0].basis, 'commit');
    assert.equal(r.ok, false);
    assert.match(formatFreshnessReport(r), /could not be determined/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('artifactFingerprint reads the JSON and markdown stamps and tolerates junk', () => {
  const { artifactFingerprint } = require('../src/evidence-freshness');
  const fp = 'a'.repeat(64);
  const root = fixtureRepo({
    'benchmark/evidence.json': { provenance: { runtimeFingerprint: fp } },
    'benchmark/evidence.md': `slimout commit: ${'b'.repeat(40)}\nruntime fingerprint: ${fp}\n`,
    'benchmark/paired.json': { provenance: {} },
    'benchmark/retention.json': 'not json',
  });
  assert.equal(artifactFingerprint('benchmark/evidence.json', root), fp);
  assert.equal(artifactFingerprint('benchmark/evidence.md', root), fp);
  assert.equal(artifactFingerprint('benchmark/paired.json', root), null);
  assert.equal(artifactFingerprint('benchmark/retention.json', root), null);
  assert.equal(artifactFingerprint('benchmark/missing.json', root), null);
});

test('collectProvenance stamps a runtime fingerprint alongside the commit', () => {
  const { collectProvenance } = require('../src/provenance');
  const prov = collectProvenance({ benchmarkName: 'test' });
  assert.match(prov.slimoutCommit, /^[0-9a-f]{40}$/);
  assert.match(prov.runtimeFingerprint, /^[0-9a-f]{64}$/,
    'generated artifacts must carry the runtime fingerprint for the fallback');
});

// --- Generated docs are data, not runtime code ------------------------------
//
// The gate's rule is that only a change to the RUNTIME can invalidate a
// measurement. Generated documents (paired.md, dashboard.html, results.md, …)
// are written by the same generators as the tracked JSON artifacts and cannot
// change what a measurement says. They used to count as runtime code because
// only the files listed in ARTIFACTS were excluded, so regenerating a
// generated doc moved the runtime fingerprint and forced an extra evidence
// commit after it.

test('generated benchmark docs are not runtime code', () => {
  const { isRuntimePath, GENERATED_ARTIFACT_FILES } = require('../src/evidence-freshness');
  for (const p of [
    'benchmark/paired.md', 'benchmark/dashboard.html', 'benchmark/results.md',
    'benchmark/levels.md', 'benchmark/families.json', 'benchmark/families.md',
    'benchmark/sizing.md', 'benchmark/sizing.json', 'benchmark/thresholds.md',
    'benchmark/forensics.md', 'benchmark/competitor.md', 'benchmark/agent-live.md',
    'benchmark/agent-solve.md', 'benchmark/detection.md', 'benchmark/retention.md',
    'benchmark/retention-fields.md', 'benchmark/mem.md', 'benchmark/mem.json',
  ]) {
    assert.equal(isRuntimePath(p, GENERATED_ARTIFACT_FILES), false, p + ' is generated data, not runtime code');
  }
  for (const p of ['benchmark/paired.js', 'benchmark/dashboard.js', 'benchmark/evidence.js', 'src/pipeline.js']) {
    assert.equal(isRuntimePath(p, GENERATED_ARTIFACT_FILES), true, p + ' is code and must invalidate evidence');
  }
});

test('regenerating a generated doc does not move the runtime fingerprint', () => {
  const { runtimeFingerprint, runtimeChanged, GENERATED_ARTIFACT_FILES } = require('../src/evidence-freshness');
  const { root, commit, write } = scratchRepo();
  try {
    write('src/a.js', 'v1');
    write('benchmark/paired.md', 'Generated: t1\n');
    write('benchmark/dashboard.html', '<p>v1</p>');
    const c1 = commit('base');
    const fp1 = runtimeFingerprint(c1, root);

    write('benchmark/paired.md', 'Generated: t2\n');
    write('benchmark/dashboard.html', '<p>v2</p>');
    const c2 = commit('regenerated docs');
    assert.equal(runtimeFingerprint(c2, root), fp1, 'generated docs must not move the fingerprint');
    assert.equal(runtimeChanged(c1, c2, root, GENERATED_ARTIFACT_FILES), false, 'regenerating docs is not a runtime change');

    write('benchmark/paired.js', '// generator change');
    const c3 = commit('generator change');
    assert.notEqual(runtimeFingerprint(c3, root), fp1, 'generator code must move the fingerprint');
    assert.equal(runtimeChanged(c2, c3, root, GENERATED_ARTIFACT_FILES), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('every generated benchmark report in the repo is excluded from the runtime fingerprint', () => {
  const { GENERATED_ARTIFACT_FILES } = require('../src/evidence-freshness');
  const repo = path.join(__dirname, '..');
  const benchDir = path.join(repo, 'benchmark');
  const generated = [];
  for (const name of fs.readdirSync(benchDir)) {
    const abs = path.join(benchDir, name);
    if (!fs.statSync(abs).isFile()) continue;
    if (name.endsWith('.md')) {
      const head = fs.readFileSync(abs, 'utf8').split('\n').slice(0, 8).join('\n');
      if (/^Generated:/m.test(head)) generated.push('benchmark/' + name);
    } else if (name.endsWith('.json')) {
      const raw = fs.readFileSync(abs, 'utf8');
      if (/"provenance"\s*:/.test(raw) || /"generatedAt"\s*:/.test(raw)) generated.push('benchmark/' + name);
    }
  }
  assert.ok(generated.length >= 10, 'expected to find the generated benchmark reports');
  for (const rel of generated) {
    assert.ok(GENERATED_ARTIFACT_FILES.has(rel), rel + ' is generated data and must be excluded from the runtime fingerprint');
  }
  assert.ok(GENERATED_ARTIFACT_FILES.has('benchmark/dashboard.html'), 'dashboard.html is generated by benchmark/dashboard.js');
});

