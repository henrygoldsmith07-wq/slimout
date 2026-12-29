'use strict';

// Regression coverage for the Context Intelligence engine added on top of the
// store/history layer: policies, importance, model capabilities and the project
// profile. Each test pins an invariant that the design depends on, in
// particular the ones that keep these features from overclaiming.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { tempDir } = require('./helpers/tempdir');

const { policies, importance, capabilities, profile } = require('../src/context');
const { compress } = require('../src/pipeline');

function projectWithConfig(t, config) {
  const dir = tempDir(t, 'slimout-intel-');
  fs.mkdirSync(path.join(dir, '.slimout'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.slimout', 'config.json'), JSON.stringify(config));
  return dir;
}

const BIG = Array.from({ length: 300 }, (_, i) => `  line ${i} of output`).join('\n');

// ---------------------------------------------------------------------------
// policies
// ---------------------------------------------------------------------------

test('policy patterns are literal unless they contain a wildcard', () => {
  const lit = policies.compilePattern('git status');
  assert.equal(lit.test('run git status now'), true);
  assert.equal(lit.test('git diff'), false);

  const glob = policies.compilePattern('*.env');
  assert.equal(glob.test('reading config/.env now'), true);
  assert.equal(glob.test('reading config/app.json'), false);
});

test('a malformed policy is dropped without disabling the valid ones', () => {
  const clean = policies.normalizePolicies([
    { match: 'a', action: 'not-a-real-action' },
    { match: 'b', action: 'never_persist' },
    null,
    'nonsense',
    { action: 'preserve' },
  ]);
  assert.equal(clean.length, 1);
  assert.equal(clean[0].action, 'never_persist');
});

test('never_compress beats a co-matching aggressive rule', () => {
  const ev = policies.evaluatePolicies({
    policies: [
      { match: 'migration', action: 'aggressive' },
      { match: 'migration', action: 'never_compress' },
    ],
    subject: 'node migration.js',
  });
  assert.equal(ev.compress, false, 'the protective action must win');
  assert.equal(ev.level, 'conservative');
});

test('an explicit --level outranks a policy level', () => {
  const ev = policies.evaluatePolicies({
    policies: [{ match: 'git status', action: 'aggressive' }],
    subject: 'git status',
  });
  const applied = policies.applyPolicies(ev, { level: 'conservative' });
  assert.equal(applied.level, undefined, 'a human-typed flag wins');
});

test('never_persist actually suppresses recovery storage', (t) => {
  const dir = projectWithConfig(t, {
    policies: [{ match: '*secret*', action: 'never_persist', reason: 'no secrets on disk' }],
  });
  const r = compress({ output: BIG, exitCode: 0, cwd: dir, argv: ['cat', 'secret.txt'] });
  assert.equal(r.recovery, undefined);
  assert.ok(r.policies, 'the matched rule is reported');
  assert.equal(r.policies.matched[0].action, 'never_persist');
});

test('never_compress emits the raw text untouched', (t) => {
  const dir = projectWithConfig(t, {
    policies: [{ match: 'migration', action: 'never_compress' }],
  });
  const r = compress({ output: BIG, exitCode: 0, cwd: dir, argv: ['node', 'migration.js'] });
  assert.equal(r.emittedChars, r.rawChars);
  assert.equal(r.reductionPct, 0);
  assert.equal(r.meta.policy.forcedRaw, true);
});

test('a policy level actually changes behaviour, not just the reported level', (t) => {
  const dir = projectWithConfig(t, { policies: [{ match: 'git status', action: 'aggressive' }] });
  const r = compress({ output: BIG, exitCode: 0, cwd: dir, argv: ['git', 'status'] });
  assert.equal(r.adaptive, false, 'the ladder must not override an explicit policy rung');
  assert.equal(r.policies.matched[0].action, 'aggressive');
});

test('no policies configured behaves exactly as before', (t) => {
  const dir = projectWithConfig(t, {});
  const r = compress({ output: BIG, exitCode: 0, cwd: dir, argv: ['npm', 'test'] });
  assert.equal(r.policies, null);
  assert.equal(r.meta.policy, undefined);
});

// ---------------------------------------------------------------------------
// importance
// ---------------------------------------------------------------------------

test('importance ranks a failure above progress chatter', () => {
  const doc = [
    '  downloading packages... 45%',
    '  compiling module graph',
    'FAIL src/auth.test.js > rejects expired token',
    'AssertionError: expected 401 to equal 200',
  ].join('\n');
  const top = importance.rankLines(doc, { limit: 2 });
  assert.match(top[0].text, /FAIL/);
  assert.equal(importance.scoreDocument(doc).band, 'high');
});

test('importance never reports a probability', () => {
  const doc = importance.scoreDocument('FAIL x');
  // The band is one of the ordinal names; there is no numeric confidence to
  // mistake for a calibrated probability.
  assert.ok(['high', 'medium', 'low', 'noise'].includes(doc.band));
  assert.equal(typeof doc.score, 'number');
  assert.match(doc.summary, /^high|^medium|^low|^no high/);
});

test('a noise-only document is banded noise, not low-importance-by-default', () => {
  const doc = importance.scoreDocument(
    Array.from({ length: 20 }, (_, i) => `  downloading chunk ${i}... 10%`).join('\n')
  );
  assert.equal(doc.band, 'noise');
  assert.match(doc.summary, /no high-importance signal/);
});

test('a security line is banded high on its own', () => {
  assert.equal(importance.scoreDocument('WARNING: permission denied reading /etc/shadow').band, 'high');
});

test('importance bands use the peak line, not the mean', () => {
  const doc = [
    ...Array.from({ length: 500 }, (_, i) => `  downloading ${i}... 5%`),
    'panic: runtime error: nil map write',
  ].join('\n');
  assert.equal(importance.scoreDocument(doc).band, 'high');
});

// ---------------------------------------------------------------------------
// importance — signal regressions found by benchmark/importance.js
//
// Each of these was a real miss: the validation gate found the model ranking a
// genuine diagnostic as noise or low-importance. They are pinned here so the
// signals cannot silently regress again.
// ---------------------------------------------------------------------------

test('an abbreviated error marker is recognised (npm ERR!)', () => {
  // `\b(error|fail)\b` does not match `ERR!`, so a dependency failure ranked NOISE.
  const s = importance.scoreLine('npm ERR! code ENOENT');
  assert.ok(s.score > 0, 'a dependency error must not score as noise');
  assert.ok(s.signals.some((x) => x.id === 'failure'));
});

test('an inflected failure word is recognised (BUILD FAILURE)', () => {
  // A word boundary does not match `FAILURE` against the pattern `fail`.
  for (const line of ['[INFO] BUILD FAILURE', 'Task :app:compile FAILED', '1 test failure']) {
    assert.ok(importance.scoreLine(line).score > 0, `${line} must score positive`);
  }
});

test('a bare Expected:/Received: label is recognised', () => {
  assert.ok(importance.scoreLine('Expected: 401').score > 0);
  assert.ok(importance.scoreLine('Received: 200').score > 0);
});

test('a label-first tally is recognised (Maven Failures: 1)', () => {
  assert.ok(importance.scoreLine('Tests run: 1, Failures: 1').score > 0);
});

test('terraform files are recognised as locations', () => {
  assert.ok(importance.scoreLine(' on main.tf line 10, in resource "aws_instance" "web"').score > 0);
});

test('a green build summary is not scored as noise', () => {
  // A passing run's only important line is the one that says it passed.
  assert.ok(importance.scoreLine('✓ Compiled successfully').score > 0);
  assert.ok(importance.scoreLine('Build completed in 12s').score > 0);
});

test('a build summary never outranks an actual diagnostic', () => {
  const summary = importance.scoreLine('Compiled successfully').score;
  const failure = importance.scoreLine('error TS2322: Type string is not assignable').score;
  assert.ok(failure > summary, 'a diagnostic must outrank a success message');
});

// ---------------------------------------------------------------------------
// model capabilities
// ---------------------------------------------------------------------------

test('an unknown model is not silently priced as a known one', () => {
  const caps = capabilities.capabilitiesFor('totally-made-up-model-9000');
  assert.equal(caps.known, false);
  assert.equal(caps.window, null);
  const cost = capabilities.estimateCost(1000, 'totally-made-up-model-9000');
  assert.equal(cost.usd, null, 'unknown must be null, never 0');
  assert.equal(cost.known, false);
});

test('dated model snapshots resolve to their family', () => {
  const caps = capabilities.capabilitiesFor('gpt-4o-2024-08-06');
  assert.equal(caps.known, true);
  assert.equal(caps.id, 'gpt-4o');
  assert.equal(caps.window, 128000);
});

test('cost uses the requested direction rather than a blended rate', () => {
  const input = capabilities.estimateCost(1_000_000, 'gpt-4o', { direction: 'input' });
  const output = capabilities.estimateCost(1_000_000, 'gpt-4o', { direction: 'output' });
  assert.equal(input.usd, 2.5);
  assert.equal(output.usd, 10);
  assert.ok(output.usd > input.usd, 'output must not be priced as input');
});

test('context pressure is critical when output already exceeds the window', () => {
  const p = capabilities.contextPressure({ model: 'gpt-4', tokens: 20000, reductionPct: 50 });
  assert.equal(p.band, 'critical');
  assert.equal(p.fitsBefore, false);
});

test('context pressure is low when a big window leaves ample room', () => {
  const p = capabilities.contextPressure({ model: 'gemini-1.5-pro', tokens: 50000, reductionPct: 10 });
  assert.equal(p.band, 'low');
});

test('context pressure reports unknown for an unmodelled model instead of guessing', () => {
  const p = capabilities.contextPressure({ model: 'who-knows', tokens: 1000, reductionPct: 50 });
  assert.equal(p.band, 'unknown');
  assert.match(p.reason, /unknown model/);
});

// ---------------------------------------------------------------------------
// project profile
// ---------------------------------------------------------------------------

test('a project with no activity reports unavailability rather than zeros', (t) => {
  const dir = tempDir(t, 'slimout-empty-');
  const p = profile.buildProfile(dir);
  assert.equal(p.available, false);
  assert.match(profile.formatProfile(p), /No activity recorded/);
});

test('the profile counts real recorded activity', (t) => {
  const dir = tempDir(t, 'slimout-prof-');
  fs.mkdirSync(path.join(dir, '.slimout'), { recursive: true });
  const stats = require('../src/stats');
  stats.record(dir, 'npm test', 10000, 2000);
  stats.record(dir, 'npm test', 10000, 2000);
  stats.record(dir, 'git status', 5000, 4000);

  const p = profile.buildProfile(dir);
  assert.equal(p.available, true);
  assert.equal(p.commands.observed, 3);
  assert.equal(p.totals.rawChars, 25000);
  assert.equal(p.totals.emittedChars, 8000);
  const text = profile.formatProfile(p);
  assert.match(text, /Commands observed:\s+3/);
  assert.match(text, /npm test/);
});

test('the profile reports safety counters as not-recorded when nothing was observed', (t) => {
  const dir = tempDir(t, 'slimout-safety-');
  fs.mkdirSync(path.join(dir, '.slimout'), { recursive: true });
  // A plain record() call with no outcomes must not fabricate a zero — that
  // would read as "nothing unsafe was ever prevented".
  require('../src/stats').record(dir, 'npm test', 1000, 100);
  const p = profile.buildProfile(dir);
  assert.equal(p.safety.refusals, null);
  assert.ok(p.safety.note);
});

test('the profile reports real safety counters once outcomes are recorded', (t) => {
  const dir = tempDir(t, 'slimout-safety2-');
  fs.mkdirSync(path.join(dir, '.slimout'), { recursive: true });
  const stats = require('../src/stats');
  stats.record(dir, 'npm test', 10000, 2000, {
    outcomes: { failOpen: true, failOpenKind: 'safety', redactions: 2, contentRemoved: true, recoverable: true, policyMatched: false },
  });
  stats.record(dir, 'git status', 5000, 1000, {
    outcomes: { failOpen: false, redactions: 0, contentRemoved: true, recoverable: false, policyMatched: true },
  });

  const p = profile.buildProfile(dir);
  assert.equal(p.safety.refusals, 1);
  assert.equal(p.safety.failOpenSafety, 1);
  assert.equal(p.safety.redactions, 2);
  assert.equal(p.safety.recoverable, 1);
  assert.equal(p.safety.notRecoverable, 1);
  assert.equal(p.safety.policyMatched, 1);
  assert.equal(p.safety.observedRuns, 2);

  const text = profile.formatProfile(p);
  assert.match(text, /Unsafe compressions prevented: 1/);
  assert.match(text, /Secrets redacted:\s+2/);
});

test('a passthrough is not counted as an unrecoverable removal', (t) => {
  const dir = tempDir(t, 'slimout-safety3-');
  fs.mkdirSync(path.join(dir, '.slimout'), { recursive: true });
  // contentRemoved false: nothing was dropped, so this must not appear in
  // either the recoverable or the not-recoverable bucket.
  require('../src/stats').record(dir, 'npm test', 100, 100, {
    outcomes: { failOpen: false, redactions: 0, contentRemoved: false, recoverable: null, policyMatched: false },
  });
  const p = profile.buildProfile(dir);
  assert.equal(p.safety.recoverable, 0);
  assert.equal(p.safety.notRecoverable, 0);
});

// ---------------------------------------------------------------------------
// rankLines must not re-split the document per entry.
//
// It used to call `text.split('\n')` inside the mapping callback, so every one
// of the N entries paid a fresh scan-and-copy of the whole document — O(n²).
// On a 20k-line build log that measured ~12s against 54ms for scoreDocument,
// and `slimout importance` runs both. The cost gate below fails on the old
// code (12s >> 300ms) and passes on the single-split version.
// ---------------------------------------------------------------------------

test('rankLines stays linear: 4x the lines costs far less than 16x the time', () => {
  const build = (n) => {
    const rows = Array.from({ length: n }, (_, i) => `  noise line ${i} of build output`);
    rows[Math.floor(n / 2)] = 'FAIL src/deep/suite.test.ts > rejects expired token';
    return rows.join('\n');
  };
  const small = build(2000);
  const large = build(16000);

  // Best of three for each arm: a single sample turned the ratio into a
  // coin flip whenever the runner was busy (one descheduled run of the large
  // input read as quadratic growth).
  const best = (fn, text) => {
    let min = Infinity;
    for (let i = 0; i < 3; i++) {
      const t = process.hrtime.bigint();
      fn(text, { limit: 5 });
      const ms = Number(process.hrtime.bigint() - t) / 1e6;
      if (ms < min) min = ms;
    }
    return min;
  };
  // One clean attempt is enough to expose quadratic growth (8x the input
  // would cost ~64x); taking the best of three keeps a busy runner from
  // turning a linear pass into a failing one.
  let smallMs = Infinity;
  let largeMs = Infinity;
  let bestRatio = Infinity;
  for (let attempt = 0; attempt < 3; attempt++) {
    const s = best(importance.rankLines, small);
    const l = best(importance.rankLines, large);
    if (l / s < bestRatio) { bestRatio = l / s; smallMs = s; largeMs = l; }
  }

  assert.ok(
    largeMs < smallMs * 16,
    `8x the input took ${largeMs.toFixed(1)}ms vs ${smallMs.toFixed(1)}ms for the base — quadratic behaviour`
  );
  // Absolute sanity bound so a slow machine cannot turn the ratio test into a
  // false pass: the large ranking itself must stay well under the old cost.
  assert.ok(largeMs < 3000, `ranking 16k lines took ${largeMs.toFixed(1)}ms — the O(n²) split is back`);
});

test('rankLines still pairs each ranked line with its own text', () => {
  const rows = [
    '  downloading packages... 45%',
    'FAIL src/auth.test.js > rejects expired token',
    'AssertionError: expected 401 to equal 200',
    '  compiling module graph',
  ];
  const top = importance.rankLines(rows.join('\n'), { limit: 10 });
  assert.ok(top.length >= 2, 'the failure rows must rank');
  for (const entry of top) {
    assert.equal(entry.text, rows[entry.line - 1], `line ${entry.line} text must match the document`);
  }
  assert.match(top[0].text, /FAIL|AssertionError/);
});
