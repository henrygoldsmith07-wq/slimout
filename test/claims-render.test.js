'use strict';

// Claims renderer: no benchmark claim may reach the README or the website
// except through the registry, and stale or fabricated evidence must refuse to
// render. These tests prove the refusal paths — the product rule is that the
// website cannot say something the measurements do not support.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const cp = require('child_process');

const ROOT = path.join(__dirname, '..');
const RENDER = path.join(ROOT, 'scripts', 'render-claims.mjs');
const EVIDENCE = path.join(ROOT, 'benchmark', 'evidence.json');

const { tempDir: mkTemp } = require('./helpers/tempdir');

function runRender(args = []) {
  return cp.spawnSync(process.execPath, [RENDER, ...args], {
    cwd: ROOT, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024,
  });
}

function withEvidence(mutator, fn) {
  const original = fs.readFileSync(EVIDENCE, 'utf8');
  try {
    mutator(JSON.parse(original));
    return fn();
  } finally {
    fs.writeFileSync(EVIDENCE, original);
  }
}

test('render output is deterministic for the same evidence', () => {
  const a = runRender(['--check']);
  const b = runRender(['--check']);
  // Both runs make the same decision about staleness and print the same
  // diagnostics: rendering is a pure function of the registry + HEAD.
  assert.equal(a.status, b.status, 'render must be deterministic');
  assert.equal(a.stderr, b.stderr);
});

test('stale evidence is refused with an actionable message', () => {
  withEvidence((doc) => {
    doc.provenance.slimoutCommit = '0000000000000000000000000000000000000000';
    fs.writeFileSync(EVIDENCE, JSON.stringify(doc));
  }, () => {
    const r = runRender(['--check']);
    assert.equal(r.status, 1, 'stale evidence must refuse');
    assert.match(r.stderr, /REFUSED: stale evidence/);
    assert.match(r.stderr, /benchmark:evidence/);
  });
});

test('a fabricated supported claim below its threshold is refused', () => {
  withEvidence((doc) => {
    doc.claims = [{
      id: 'fabricated', title: 'fabricated claim',
      threshold: 95, direction: 'gte', status: 'supported',
      value: 80, text: '100% of critical information is retained.',
    }];
    fs.writeFileSync(EVIDENCE, JSON.stringify(doc));
  }, () => {
    const r = runRender(['--check']);
    assert.equal(r.status, 1, 'a claim that fails its own gate must refuse');
    assert.match(r.stderr, /marked supported but its measured value 80 fails the threshold/);
  });
});

test('a withheld claim carrying generated text is refused', () => {
  withEvidence((doc) => {
    doc.claims = [{
      id: 'drifty', title: 'drifty claim',
      threshold: 95, direction: 'gte', status: 'not-supported',
      value: 80, text: '99% reduction with 100% retention.',
    }];
    fs.writeFileSync(EVIDENCE, JSON.stringify(doc));
  }, () => {
    const r = runRender(['--check']);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /carries generated text/);
  });
});

test('README and site contain no benchmark claims outside generated blocks', () => {
  // The forbidden pattern is an asserted percentage claim outside generated
  // regions. Numbers appear in docs for other reasons (Node versions, line
  // numbers in examples) — what must never appear outside a generated block is
  // a bare "N% <claim>" assertion like "99% reduction" or "100% retained".
  // Two regions are generated in README: the claims registry block
  // (scripts/render-claims.mjs) and the benchmark table (benchmark/evidence.js);
  // both are stripped before scanning.
  const generatedRegions = (text) => {
    // Strip each generated region: from a start marker through its matching
    // end marker (both HTML comments, so "first --> at or after the start"
    // finds the marker's own end tag). Regions are processed back-to-front so
    // earlier indices stay valid.
    const regions = [
      [text.indexOf('<!-- claims:generated:start -->'), text.indexOf('<!-- claims:generated:end -->')],
      [text.indexOf('<!-- EVIDENCE:START -->'), text.indexOf('<!-- EVIDENCE:END -->')],
    ].filter(([s, e]) => s !== -1 && e !== -1 && e > s).sort((a, b) => b[0] - a[0]);
    let out = text;
    for (const [s, e] of regions) {
      const endTag = out.indexOf('-->', e);
      if (endTag === -1) continue;
      out = out.slice(0, s) + out.slice(endTag + 3);
    }
    return out;
  };
  for (const target of ['README.md', 'site/index.html']) {
    const text = fs.readFileSync(path.join(ROOT, target), 'utf8');
    const start = text.indexOf('<!-- claims:generated:start -->');
    const end = text.indexOf('<!-- claims:generated:end -->');
    assert.ok(start !== -1 && end !== -1 && end > start, `${target} must carry the claims markers`);
    const outside = generatedRegions(text);
    const claimsPattern = /\b\d{1,3}(?:\.\d+)?%\s+(?:critical|reduction|retention|token|fewer|faster|less)/i;
    const m = outside.match(claimsPattern);
    assert.equal(m, null, `${target} asserts a benchmark claim outside the generated blocks: ${JSON.stringify(m && m[0])}`);
  }
});

test('README carries the product answers up top and the recovery commands', () => {
  const text = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
  assert.ok(/npm install -g slimout/.test(text), 'install command missing');
  assert.ok(/slimout expand/.test(text) && /slimout inspect/.test(text), 'recovery commands missing');
  assert.ok(/slimout doctor/.test(text) && /slimout init/.test(text), 'first-run commands missing');
  // The rtk migration is demoted, not the opening.
  const firstHeadingBody = text.slice(0, 2000);
  assert.equal(/renamed from rtk/i.test(firstHeadingBody), false,
    'the rename story must not dominate the top of the README');
});
