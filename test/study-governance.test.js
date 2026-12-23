'use strict';

// CommonJS on purpose: the package is CJS and `npm test` runs on Node 18,
// whose test runner does not auto-detect ESM syntax in a `.js` file (Node 20.10+
// does). An `import` here made the whole Node 18 matrix fail to load this file.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { tempDir: mkTemp } = require('./helpers/tempdir.js');
const { outcomeTable, mcnemarExact, pairedNonInferiority, bootstrapTokenReduction } = require('../benchmark/paired-stats.js');
const { collectFreeze, writeArtifactsManifest, verifyArtifactsManifest } = require('../benchmark/freeze-study.js');

describe('paired statistics (frozen study)', () => {
  it('outcome table buckets all four cells', () => {
    const t = outcomeTable([
      { rawSuccess: true, slimoutSuccess: true },
      { rawSuccess: true, slimoutSuccess: false },
      { rawSuccess: false, slimoutSuccess: true },
      { rawSuccess: false, slimoutSuccess: false },
    ]);
    assert.deepEqual(t, { bothPass: 1, rawOnly: 1, slimoutOnly: 1, bothFail: 1 });
  });

  it('McNemar exact matches hand-computed binomial values', () => {
    assert.equal(mcnemarExact(5, 5).p, 1);
    // 2*P(X<=1 | n=9, .5) = 0.039063
    const r = mcnemarExact(8, 1);
    assert.equal(r.p, 0.039063);
    assert.equal(r.estimator, 'raw-favoring');
    assert.ok(mcnemarExact(20, 0).p < 0.00001);
    assert.equal(mcnemarExact(0, 0).note, 'no discordant pairs');
  });

  it('non-inferiority flags the honest case', () => {
    // slimout 4pp worse with n=100 → CI lower crosses -5pp? verify computed:
    const ni = pairedNonInferiority([90, 100], [86, 100], 0.05);
    assert.equal(ni.applicable, true);
    assert.equal(ni.diff, -0.04);
    assert.equal(typeof ni.nonInferior, 'boolean');
  });

  it('bootstrap reduction is deterministic under a fixed seed', () => {
    const pairs = [
      { raw: { totalTokens: 1000 }, slimout: { totalTokens: 400 } },
      { raw: { totalTokens: 2000 }, slimout: { totalTokens: 900 } },
    ];
    const a = bootstrapTokenReduction(pairs);
    const b = bootstrapTokenReduction(pairs);
    assert.equal(a.reductionPct, b.reductionPct);
    assert.deepEqual(a.ci, b.ci);
  });
});

describe('treatment freeze + artifact manifest', () => {
  const ROOT = path.join(__dirname, '..');

  it('collectFreeze captures identity fields from the real repo', () => {
    const f = collectFreeze({
      root: ROOT,
      manifestPath: path.join(ROOT, 'benchmark', 'manifests', 'swebench-real-v1.json'),
      modelConfig: { id: 'nvidia/nvidia-nemotron-nano-9b-v2', temperature: 0, maxTokens: 1500 },
    });
    assert.ok(f.slimoutCommit, 'commit sha present');
    assert.ok(f.parserBehaviorVersion);
    assert.match(f.systemPromptSha256, /^[0-9a-f]{64}$/);
    assert.equal(f.manifestTaskCount, 1024);
    assert.ok(f.partitions.partitions.locked_evaluation.count >= 1000);
  });

  it('artifacts manifest detects tampering', () => {
    // Fixtures belong in the OS temp dir, not the repository tree: creating
    // them next to the sources left untracked fx-art-* directories behind
    // after every run (the .gitignore entry meant to hide them was corrupted).
    const dir = mkTemp('slimout-fx-art-');
    try {
      fs.writeFileSync(path.join(dir, 'a.txt'), 'hello');
      writeArtifactsManifest(dir);
      assert.equal(verifyArtifactsManifest(dir).ok, true);
      fs.writeFileSync(path.join(dir, 'a.txt'), 'tampered');
      const v = verifyArtifactsManifest(dir);
      assert.equal(v.ok, false);
      assert.equal(v.mismatch, 1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
