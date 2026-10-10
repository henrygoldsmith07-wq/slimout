'use strict';

// What the AGENT actually receives, as distinct from what the metrics say.
//
// Three properties are pinned here:
//   1. a compression that would destroy information is refused, and said so;
//   2. `--explain` reports the decision that was made, not just the rules;
//   3. the telemetry distinguishes "reduced safely" from "reduced destructively".

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const { compress } = require('../src/api.js');
const { PARSERS } = require('../src/parsers/index.js');
const { filterAdaptive } = require('../src/adaptive.js');
const { failOpenNotice } = require('../src/notice.js');
const { formatDecisionSummary, annotateActualRetention } = require('../src/explain.js');
const { emitMetrics } = require('../src/otel.js');

const BIN = path.join(__dirname, '..', 'bin', 'slimout.js');
const { tempDir } = require('./helpers/tempdir');

function runCli(args, { cwd, input = '' } = {}) {
  try {
    return { status: 0, stdout: execFileSync('node', [BIN, ...args], { cwd, encoding: 'utf8', input, timeout: 60000 }) };
  } catch (e) {
    return { status: e.status == null ? 1 : e.status, stdout: String(e.stdout || ''), stderr: String(e.stderr || '') };
  }
}

// Output where every line is a distinct hard fact: nothing can be collapsed and
// nothing can be dropped safely, so the correct answer is the full text.
function uncompressibleWall(n = 60) {
  const lines = [];
  for (let i = 0; i < n; i++) {
    lines.push(`FAIL src/gen/unique_${i}.test.ts > case ${i}`);
    lines.push(`AssertionError: expected ${i} to equal ${i + 1}`);
    lines.push(` ❯ src/gen/unique_${i}.ts:${i + 1}:${i}:1`);
  }
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// 0. Regressions: output GROWING, and identities collapsed as duplicates
// ---------------------------------------------------------------------------

test('compression never returns more text than it was given', () => {
  // The vitest parser merges each `× name` row into the FAIL header naming the
  // same test. That is free when the line budget already fits — and pure cost
  // when it does not: 30 failures came out LONGER than the input, at -12%
  // reduction, so the agent paid for the output and received nothing extra.
  const lines = [' ❯ src/api/routes.test.ts (30 tests | 30 failed) 900ms'];
  for (let i = 0; i < 30; i++) {
    lines.push(`   × returns 404 for id ${i} 12ms`);
    lines.push(` FAIL  src/api/routes.test.ts > GET /items/${i} > returns 404 for id ${i}`);
    lines.push(`AssertionError: expected 200 to equal 404  // id ${i}`);
  }
  lines.push(' Tests  30 failed | 0 passed (30)');
  const raw = lines.join('\n');
  const r = compress({ output: raw, exitCode: 1, argv: ['npx', 'vitest', 'run'] });
  assert.ok(r.emittedChars <= r.rawChars,
    `output grew: ${r.rawChars} -> ${r.emittedChars} (${r.reductionPct}%)`);
  assert.ok(r.reductionPct >= 0);
});

test('every distinct failing test is still named after reformatting', () => {
  const lines = [' ❯ src/api/routes.test.ts (30 tests | 30 failed) 900ms'];
  for (let i = 0; i < 30; i++) {
    lines.push(`   × returns 404 for id ${i} 12ms`);
    lines.push(` FAIL  src/api/routes.test.ts > GET /items/${i} > returns 404 for id ${i}`);
    lines.push(`AssertionError: expected 200 to equal 404  // id ${i}`);
  }
  const raw = lines.join('\n');
  const r = compress({ output: raw, exitCode: 1, argv: ['npx', 'vitest', 'run'] });
  const missing = [];
  for (let i = 0; i < 30; i++) if (!r.output.includes(`GET /items/${i} >`)) missing.push(i);
  assert.deepEqual(missing, [], 'no failing test name may be dropped');
});

test('telemetry separates silent loss from a disclosed cap', () => {
  // Coverage alone is not the number to alert on. A JSON array capped to 21 of
  // 200 records behind `… 180 items omitted …` measures 0.11 and is entirely
  // correct; an alert on coverage fires constantly on correct behaviour and is
  // therefore an alert nobody keeps.
  const dir = tempDir();
  const logFile = path.join(dir, 'otel.jsonl');
  process.env.SLIMOUT_OTEL = '1';
  process.env.SLIMOUT_OTEL_FILE = logFile;
  const pods = JSON.stringify(
    Array.from({ length: 200 }, (_, i) => ({ apiVersion: 'v1', kind: 'Pod', metadata: { name: `app-${i}`, namespace: 'prod' } })),
    null, 2
  );
  const r = compress({ output: pods, exitCode: 0, argv: ['kubectl', 'get', 'pods', '-o', 'json'] });
  assert.ok(/omitted/.test(r.output), 'precondition: this case declares its cap');

  emitMetrics({
    cwd: dir, parser: r.parser, rawChars: r.rawChars, emittedChars: r.emittedChars,
    tokensSaved: 0, durationMs: 1, exitCode: 0, config: {}, result: r,
  });

  const a = JSON.parse(fs.readFileSync(logFile, 'utf8').trim().split('\n').pop()).attributes;
  assert.equal(a['slimout.subjectSilentLoss'], false, 'a declared cap is not silent loss');
  assert.equal(a['slimout.subjectUnaccounted'], 0, 'nothing unaccounted for');
  assert.ok(a['slimout.subjectDeclaredOmissions'] > 0, 'the declared omissions must be visible');

  delete process.env.SLIMOUT_OTEL;
  delete process.env.SLIMOUT_OTEL_FILE;
});

test('--explain does not report a disclosed cap as catastrophic loss', () => {
  const pods = JSON.stringify(
    Array.from({ length: 200 }, (_, i) => ({ apiVersion: 'v1', kind: 'Pod', metadata: { name: `app-${i}`, namespace: 'prod' } })),
    null, 2
  );
  const r = compress({ output: pods, exitCode: 0, argv: ['kubectl', 'get', 'pods', '-o', 'json'] });
  const text = formatDecisionSummary(r);
  assert.ok(/accounted for/.test(text), `expected an accounted-for reading, got:\n${text}`);
  assert.ok(!/dropped\s+app-/.test(text), 'declared omissions must not be listed as dropped facts');
  assert.ok(!/unaccounted\s+\d+ fact/.test(text), 'nothing was unaccounted for here');
});

test('--explain still names genuinely unaccounted loss', () => {
  const { subjectRetention } = require('../src/subject.js');
  const pods = JSON.stringify(
    Array.from({ length: 60 }, (_, i) => ({ kind: 'Pod', metadata: { name: `app-${i}` } })), null, 2
  );
  const silent = subjectRetention(pods, pods.slice(0, 400));
  assert.equal(silent.silentLoss, true);
  assert.ok(silent.silentMissing > 0, 'the silent cut must leave facts unaccounted for');
});

test('the critical-line guarantee does not undo a reformatting parser', () => {
  // Merging changes LINE IDENTITY: the emitted line is not any line in the input.
  // An exact-line guarantee therefore sees every constituent as missing and
  // appends it back, defeating the merge and inflating the output. Containment is
  // the right question, but it needs a token boundary or `case-1` counts as
  // retained merely because `case-15` contains it.
  const { applyCriticalGuarantee } = require('../src/confidence.js');
  const merged = 'FAIL suite > case-15  [× case-15 3ms]';
  assert.deepEqual(applyCriticalGuarantee('FAIL suite > case-1', merged).appended,
    ['FAIL suite > case-1'], 'a distinct token must not be swallowed by a longer one');
  assert.deepEqual(applyCriticalGuarantee('× case-15 3ms', merged).appended,
    [], 'a line carried inside a reformatted line is already retained');
});

test('object identities that differ by a number are not collapsed together', () => {
  // 200 Kubernetes pods whose records differ only by "name":"app-N" are 200
  // distinct objects. Normalizing digits to detect repeats folds them into
  // `×3~` and destroys the list.
  const { collapseRuns } = require('../src/structural.js');
  const pods = Array.from({ length: 6 }, (_, i) => `{"name":"app-${i}","ns":"prod"}`);
  assert.equal(collapseRuns(pods).length, 6, 'distinct object names must not collapse');

  // A port, an elapsed time or a version is a QUANTITY and still collapses.
  const beats = Array.from({ length: 6 }, () => 'heartbeat ok in 12ms');
  assert.ok(collapseRuns(beats).length < 6, 'genuine repeats must still collapse');
  const http = Array.from({ length: 6 }, () => 'GET /api/v1/users 200 OK');
  assert.ok(collapseRuns(http).length < 6);
});

test('non-NDJSON output is rejected without parsing every line', () => {
  // The NDJSON compressor used to JSON.parse each line and only afterwards ask
  // whether the document was NDJSON. On a 4000-frame stack trace that was 45% of
  // the pipeline's runtime — a >2 second penalty on a command an agent runs
  // constantly. Latency is part of the agent experience, so it is asserted here.
  const frames = ['FAIL suite', 'AssertionError: boom'];
  for (let i = 0; i < 4000; i++) frames.push(`  at Object.<anonymous> (/app/src/f${i}.js:${i}:5)`);
  const output = frames.join('\n');

  compress({ output, exitCode: 1, argv: ['node', 'test.js'] }); // warm
  const t0 = process.hrtime.bigint();
  compress({ output, exitCode: 1, argv: ['node', 'test.js'] });
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;

  // Generous bound: this ran at ~2150ms before the pre-check and ~450ms after.
  // The point is to catch a return to per-line parsing, not to measure the machine.
  assert.ok(ms < 1500, `compressing a ${output.length}-char stack trace took ${ms.toFixed(0)}ms`);
});

test('real NDJSON is still compressed, so the pre-check is not a skip', () => {
  const lines = [];
  for (let i = 0; i < 40; i++) {
    lines.push(JSON.stringify({ ts: 1700000000 + i, level: 'info', msg: `request ${i} completed`, path: `/api/x${i}` }));
  }
  const raw = lines.join('\n');
  const r = compress({ output: raw, exitCode: 0, argv: ['node', 'app.js'] });
  assert.ok(r.emittedChars < raw.length, `NDJSON should compress: ${r.rawChars} -> ${r.emittedChars}`);
  assert.ok(/omitted/.test(r.output), 'compressed NDJSON must disclose what it dropped');
});

// ---------------------------------------------------------------------------
// 1. The veto
// ---------------------------------------------------------------------------

test('a rung that would destroy the output is refused, not accepted on confidence', () => {
  const destroyer = { name: 'destroyer', filter: () => ({ emitted: 'ok' }) };
  const r = filterAdaptive({
    output: 'FAIL src/a.test.ts\nAssertionError: expected 9000 to equal 8000\n ❯ src/a.ts:1:1',
    exitCode: 1,
    parser: destroyer,
  });
  assert.equal(r.level, 'passthrough');
  assert.equal(r.failOpen, true);
  assert.equal(r.failOpenKind, 'safety', 'a refusal must be distinguishable from a no-op passthrough');
  assert.match(r.failOpenReason, /subject-fact retention/);
});

test('fail-open separates a safety refusal from an ordinary no-op', () => {
  // Nothing to lose: a commit list is not something slimout has rules for, so
  // it passes the text through. That is a knowledge gap, not a safety event,
  // and must not be reported to the agent as one.
  const r = filterAdaptive({
    output: Array.from({ length: 50 }, (_, i) => `abc123${i} feat(scope${i}): commit number ${i}`).join('\n'),
    exitCode: 0,
    parser: PARSERS.generic,
  });
  assert.equal(r.level, 'passthrough');
  assert.equal(r.failOpen, true);
  assert.equal(r.failOpenKind, 'budget', 'not understanding a format is not the same as risking a loss');
});

test('a genuinely risky refusal is graded safety, not budget', () => {
  const destroyer = { name: 'destroyer', filter: () => ({ emitted: 'ok' }) };
  const r = filterAdaptive({
    output: uncompressibleWall(10),
    exitCode: 1,
    parser: destroyer,
  });
  assert.equal(r.failOpenKind, 'safety');
});

test('the safety refusal survives a real end-to-end run', () => {
  const r = compress({ output: uncompressibleWall(), exitCode: 1, argv: ['npx', 'vitest', 'run'] });
  assert.equal(r.adaptiveDetail.failOpen, true);
  assert.equal(r.adaptiveDetail.failOpenKind, 'safety');
  // Whatever was emitted, it must still name the failures.
  assert.ok(r.output.includes('src/gen/unique_0.ts'));
  assert.ok(r.output.includes('src/gen/unique_59.ts'));
});

test('the ladder still defers to a learned risk model that has evidence', () => {
  // A large test log with a measured history of losing needles must stay
  // cautious. Subject retention must NOT be able to overrule this.
  const lines = [];
  for (let i = 0; i < 800; i++) lines.push(` ✓ src/lib/mod${i}.test.ts > suite > case ${i} (2ms)`);
  lines.push(' FAIL  src/lib/billing.test.ts > createInvoice > case 0');
  lines.push(' ❯ src/lib/billing.ts:142:19');
  const r = filterAdaptive({ output: lines.join('\n'), exitCode: 1, parser: PARSERS.vitest });
  assert.notEqual(r.level, 'aggressive', 'the risk gate must still be able to refuse');
  assert.equal(r.failOpen, true);
});

// ---------------------------------------------------------------------------
// 2. The notice
// ---------------------------------------------------------------------------

test('the agent is told when it is looking at unfiltered output', () => {
  const r = compress({ output: uncompressibleWall(), exitCode: 1, argv: ['npx', 'vitest', 'run'] });
  const notice = failOpenNotice(r, null);
  assert.ok(notice, 'a safety refusal must be visible to the agent');
  assert.match(notice, /^\[slimout\] not compressed/);
  assert.match(notice, /Showing the complete output/);
  assert.equal(notice.trim().split('\n').length, 1, 'must stay one line');
});

test('the notice stays silent on a healthy compression', () => {
  const r = compress({
    output: 'FAIL src/a.test.ts > boom\nAssertionError: expected 1 to equal 2',
    exitCode: 1,
    argv: ['npx', 'vitest', 'run'],
  });
  assert.equal(failOpenNotice(r, null), '', 'no marker on a run that did what it should');
});

test('the notice does not fire when compression still removed most of the text', () => {
  // Ladder and structural passes are separate: a refusal by the ladder can still
  // be followed by a large structural reduction. Claiming "showing the complete
  // output" there would be plainly false.
  const lines = [];
  for (let i = 0; i < 800; i++) lines.push(` ✓ src/lib/mod${i}.test.ts > suite > case ${i} (2ms)`);
  lines.push(' FAIL  src/lib/billing.test.ts > createInvoice > case 0');
  const r = compress({ output: lines.join('\n'), exitCode: 1, argv: ['npx', 'vitest', 'run'] });
  assert.equal(r.adaptiveDetail.failOpen, true, 'precondition: this is a safety refusal');
  assert.ok(r.reductionPct > 10, `precondition: it still reduced a lot (${r.reductionPct}%)`);
  assert.equal(failOpenNotice(r, null), '');
});

test('the CLI prints the notice in plain text and omits it from JSON', () => {
  const cwd = tempDir('slimout-notice-');
  const input = uncompressibleWall();
  const plain = runCli(['err', '--stdin', '--exit-code=1'], { cwd, input });
  assert.match(plain.stdout, /\[slimout\] not compressed/);

  const json = runCli(['err', '--stdin', '--json', '--exit-code=1'], { cwd, input });
  const payload = JSON.parse(json.stdout);
  // In JSON the information belongs in fields, not in the payload's output text.
  assert.doesNotMatch(payload.output, /\[slimout\] not compressed/);
  assert.equal(payload.compression.adaptive.failOpen, true);
});

// ---------------------------------------------------------------------------
// 3. Explainability
// ---------------------------------------------------------------------------

test('--explain reports the decision, not only the parser rules', () => {
  const cwd = tempDir('slimout-explain-');
  const r = runCli(
    ['err', '--stdin', '--explain', '--exit-code=1'],
    { cwd, input: 'FAIL src/lib/billing.test.ts > boom\nAssertionError: expected 9000 to equal 8000\n ❯ src/lib/billing.ts:142:19' }
  );
  assert.match(r.stdout, /slimout --explain — decision/);
  assert.match(r.stdout, /parser\s+vitest/);
  assert.match(r.stdout, /level chosen/);
  assert.match(r.stdout, /ladder walk/);
  assert.match(r.stdout, /subject facts/);
});

test('--explain labels a confidence score that had nothing to measure', () => {
  const cwd = tempDir('slimout-vacuous-');
  const diff = [
    'diff --git a/src/a.ts b/src/a.ts',
    '--- a/src/a.ts',
    '+++ b/src/a.ts',
    '@@ -10,7 +10,7 @@',
    '-  const x: number = "oops";',
    '+  const x: number = 1;',
  ].join('\n');
  const r = runCli(['err', '--stdin', '--explain', '--exit-code=0'], { cwd, input: diff });
  assert.match(r.stdout, /VACUOUS/, 'a 1.00 with no denominator must not read as certainty');
  assert.match(r.stdout, /subject facts\s+7\/7/, 'the evidence that actually matters is shown beside it');
});

test('the decision summary shows measured retention, not the rule verdict', () => {
  const raw = 'FAIL src/a.test.ts > boom\nAssertionError: expected 1 to equal 2\nsome trailing noise';
  const annotated = annotateActualRetention(
    raw.split('\n').map((line, i) => ({ i: i + 1, line, kept: true, reason: 'test' })),
    'FAIL src/a.test.ts > boom\nAssertionError: expected 1 to equal 2'
  );
  assert.equal(annotated.survived, 2, 'two of three lines survive verbatim');
  assert.equal(annotated.reformatted, 1, 'the dropped one is reported, not silently reclassified');
});

test('formatDecisionSummary reads only from the result and cannot contradict it', () => {
  const r = compress({
    output: 'FAIL src/lib/billing.test.ts > boom\nAssertionError: expected 9000 to equal 8000',
    exitCode: 1,
    argv: ['npx', 'vitest', 'run'],
  });
  const summary = formatDecisionSummary(r);
  assert.ok(summary.includes(r.level), 'the level printed must be the level chosen');
  assert.ok(summary.includes('ACCEPTED') || summary.includes('refused'));
});

// ---------------------------------------------------------------------------
// 4. Observability
// ---------------------------------------------------------------------------

test('telemetry carries the decision and its safety evidence', () => {
  const cwd = tempDir('slimout-otel-');
  const logFile = path.join(cwd, 'otel.jsonl');
  process.env.SLIMOUT_OTEL = '1';
  process.env.SLIMOUT_OTEL_FILE = logFile;

  const r = compress({ output: uncompressibleWall(), exitCode: 1, argv: ['npx', 'vitest', 'run'] });
  emitMetrics({
    cwd, parser: r.parser, rawChars: r.rawChars, emittedChars: r.emittedChars,
    tokensSaved: 0, durationMs: 1, exitCode: 1, config: {}, result: r,
  });

  const line = fs.readFileSync(logFile, 'utf8').trim().split('\n').pop();
  const a = JSON.parse(line).attributes;

  assert.equal(a['slimout.level'], r.level);
  assert.equal(a['slimout.failOpen'], true);
  assert.equal(a['slimout.failOpenKind'], 'safety');
  // The pair that makes a refusal legible: what was emitted retained everything
  // (it was the raw text), while the best attempt retained almost none.
  assert.equal(a['slimout.subjectHardCoverage'], 1);
  assert.ok(
    a['slimout.subjectBestAttemptCoverage'] < 0.8,
    `best attempt must show the loss that caused the refusal, got ${a['slimout.subjectBestAttemptCoverage']}`
  );
  assert.ok('slimout.confidence' in a);
  assert.equal(a['slimout.confidenceMeasurable'], true);

  delete process.env.SLIMOUT_OTEL;
  delete process.env.SLIMOUT_OTEL_FILE;
});

test('telemetry marks a vacuous confidence score as unmeasurable', () => {
  const cwd = tempDir('slimout-otel-vac-');
  const logFile = path.join(cwd, 'otel.jsonl');
  process.env.SLIMOUT_OTEL = '1';
  process.env.SLIMOUT_OTEL_FILE = logFile;

  const diff = 'diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-a\n+b';
  const r = compress({ output: diff, exitCode: 0, argv: ['git', 'diff'] });
  emitMetrics({
    cwd, parser: r.parser, rawChars: r.rawChars, emittedChars: r.emittedChars,
    tokensSaved: 0, durationMs: 1, exitCode: 0, config: {}, result: r,
  });

  const a = JSON.parse(fs.readFileSync(logFile, 'utf8').trim().split('\n').pop()).attributes;
  assert.equal(a['slimout.confidenceMeasurable'], false, 'a 1.00 with no denominator must be distinguishable');

  delete process.env.SLIMOUT_OTEL;
  delete process.env.SLIMOUT_OTEL_FILE;
});