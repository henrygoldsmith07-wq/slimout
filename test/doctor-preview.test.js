'use strict';

// End-to-end tests for `slimout doctor` and `slimout preview`, plus the --safe alias
// and the automatic raw-output fallback wiring in the err path.

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const BIN = path.join(__dirname, '..', 'bin', 'slimout.js');

function tempDir(prefix = 'slimout-docprev-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function runCli(args, { cwd, input = '' } = {}) {
  try {
    const stdout = execFileSync('node', [BIN, ...args], { cwd, encoding: 'utf8', input, timeout: 60000 });
    return { status: 0, stdout };
  } catch (e) {
    return {
      status: e.status == null ? 1 : e.status,
      stdout: String(e.stdout || ''),
      stderr: String(e.stderr || ''),
    };
  }
}

// ── slimout doctor ──────────────────────────────────────────────────────────────

test('doctor reports ok/warn/fail rows as a table and exits 0 on a clean tree', () => {
  const cwd = tempDir();
  const res = runCli(['doctor'], { cwd });
  assert.equal(res.status, 0);
  assert.match(res.stdout, /slimout doctor/);
  assert.match(res.stdout, /result: OK/);
  for (const name of ['node', 'tokenizer', 'config', 'stats-dir', 'plugins', 'parsers', 'redaction']) {
    assert.match(res.stdout, new RegExp(`(OK|WARN|FAIL)\\s+${name}\\b`), `row for ${name}`);
  }
  // Read-only by design: doctor must not create .slimout.
  assert.equal(fs.existsSync(path.join(cwd, '.slimout')), false);
});

test('doctor never writes probe files into an existing .slimout directory', () => {
  const cwd = tempDir();
  const slimoutDir = path.join(cwd, '.slimout');
  fs.mkdirSync(slimoutDir);
  fs.writeFileSync(path.join(slimoutDir, 'keep.txt'), 'unchanged');
  const before = fs.readdirSync(slimoutDir).sort();

  const res = runCli(['doctor', '--json'], { cwd });
  assert.equal(res.status, 0);
  const after = fs.readdirSync(slimoutDir).sort();

  assert.deepEqual(after, before);
  assert.equal(fs.readFileSync(path.join(slimoutDir, 'keep.txt'), 'utf8'), 'unchanged');
});

test('doctor reports a stale detected integration without failing the whole environment', () => {
  const cwd = tempDir();
  fs.mkdirSync(path.join(cwd, '.cursor'), { recursive: true });
  fs.writeFileSync(path.join(cwd, '.cursor', 'mcp.json'), JSON.stringify({
    mcpServers: {
      slimout: { command: process.execPath, args: [BIN] },
    },
  }));

  const res = runCli(['doctor', '--json'], { cwd });
  assert.equal(res.status, 0);
  const report = JSON.parse(res.stdout);
  const integration = report.checks.find((row) => row.check === 'integrations');
  assert.ok(integration);
  assert.equal(integration.status, 'warn');
  assert.match(integration.detail, /cursor: stale/);
});

test('doctor --json emits a structured report with all expected checks', () => {
  const cwd = tempDir();
  const res = runCli(['doctor', '--json'], { cwd });
  assert.equal(res.status, 0);
  const report = JSON.parse(res.stdout);
  assert.equal(report.ok, true);
  const byName = Object.fromEntries(report.checks.map((c) => [c.check, c]));
  const expected = ['node', 'tokenizer', 'config', 'stats-dir', 'plugins', 'parsers', 'corpus-manifest', 'redaction', 'integrations'];
  for (const name of expected) {
    assert.ok(byName[name], `missing check row: ${name}`);
    assert.ok(['ok', 'warn', 'fail'].includes(byName[name].status), `${name} has a known status`);
    assert.ok(typeof byName[name].detail === 'string' && byName[name].detail.length > 0);
  }
  assert.equal(byName.node.status, 'ok');
  assert.match(byName.parsers.detail, /behavior v\d+\.\d+\.\d+/);
});

test('doctor fails (exit 1, config row FAIL) when the config cannot be parsed', () => {
  const cwd = tempDir();
  fs.mkdirSync(path.join(cwd, '.slimout'));
  fs.writeFileSync(path.join(cwd, '.slimout', 'config.json'), '{ not valid json !!!');
  const res = runCli(['doctor', '--json'], { cwd });
  assert.equal(res.status, 1);
  const report = JSON.parse(res.stdout);
  assert.equal(report.ok, false);
  const cfg = report.checks.find((c) => c.check === 'config');
  assert.equal(cfg.status, 'fail');
  assert.match(cfg.detail, /config\.json/);
});

test('doctor fails when a preservation regex cannot compile', () => {
  const cwd = tempDir();
  fs.mkdirSync(path.join(cwd, '.slimout'));
  fs.writeFileSync(
    path.join(cwd, '.slimout', 'config.json'),
    JSON.stringify({ preservation: [{ pattern: '([broken', flags: 'i' }] })
  );

  const res = runCli(['doctor', '--json'], { cwd });
  assert.equal(res.status, 1);
  const report = JSON.parse(res.stdout);
  const cfg = report.checks.find((row) => row.check === 'config');
  assert.equal(cfg.status, 'fail');
  assert.match(cfg.detail, /preservation\[0\] invalid regex/);
});

test('doctor fails on semantically invalid config even when JSON parses', () => {
  const cwd = tempDir();
  fs.mkdirSync(path.join(cwd, '.slimout'));
  fs.writeFileSync(
    path.join(cwd, '.slimout', 'config.json'),
    JSON.stringify({ truncate: { maxChars: 'a lot' }, contextWindow: 99 })
  );

  const res = runCli(['doctor', '--json'], { cwd });
  assert.equal(res.status, 1);
  const report = JSON.parse(res.stdout);
  const cfg = report.checks.find((c) => c.check === 'config');
  assert.equal(cfg.status, 'fail');
  assert.match(cfg.detail, /truncate\.maxChars|contextWindow/);
});

test('doctor passes with a valid user config including rawFallback overrides', () => {
  const cwd = tempDir();
  fs.mkdirSync(path.join(cwd, '.slimout'));
  fs.writeFileSync(
    path.join(cwd, '.slimout', 'config.json'),
    JSON.stringify({ aggressiveness: 'conservative', rawFallback: { maxRawChars: 12345 } })
  );
  const res = runCli(['doctor', '--json'], { cwd });
  assert.equal(res.status, 0);
  const report = JSON.parse(res.stdout);
  const cfg = report.checks.find((c) => c.check === 'config');
  assert.equal(cfg.status, 'ok');
});

test('public tier aliases canonicalize to the measured internal policies', () => {
  const { loadConfig, applyLevelPolicy } = require('../src/config');
  const cwd = tempDir();
  const base = loadConfig(cwd, { applyLevel: false }).config;

  const maximum = applyLevelPolicy(base, 'maximum');
  assert.equal(maximum.aggressiveness, 'aggressive');
  assert.equal(maximum.truncate.headLines, 12);
  assert.equal(maximum.truncate.tailLines, 3);
  assert.ok(Object.values(maximum.parsers).every((p) => p.maxLines <= 25));

  const safe = applyLevelPolicy(base, 'safe');
  assert.equal(safe.aggressiveness, 'conservative');
  assert.ok(safe.truncate.headLines >= 30);
  assert.ok(safe.truncate.tailLines >= 10);
  assert.ok(Object.values(safe.parsers).every((p) => p.maxLines >= 80));
});

test('dotnet and javac parser limits survive config merging', () => {
  const cwd = tempDir();
  fs.mkdirSync(path.join(cwd, '.slimout'));
  fs.writeFileSync(
    path.join(cwd, '.slimout', 'config.json'),
    JSON.stringify({ parsers: { dotnet: { maxLines: 37 }, javac: { maxLines: 41 } } })
  );
  const { loadConfig } = require('../src/config');
  const cfg = loadConfig(cwd, { applyLevel: false }).config;
  assert.equal(cfg.parsers.dotnet.maxLines, 37);
  assert.equal(cfg.parsers.javac.maxLines, 41);
});

// ── slimout preview ─────────────────────────────────────────────────────────────

const SAMPLE_LOG = [
  'FAIL tests/billing.test.ts',
  '  ● billing › calculates total',
  '    AssertionError: expected 300 to equal 310',
  '      at Object.<anonymous> (tests/billing.test.ts:18:5)',
  '',
  'Test Files  1 failed (1 failed)',
  '     Tests  1 failed | 9 passed (10)',
].join('\n');

test('preview records no stats and never creates .slimout (no side effects)', () => {
  const cwd = tempDir();
  const res = runCli(['preview'], { cwd, input: SAMPLE_LOG });
  assert.equal(res.status, 0);
  assert.match(res.stdout, /no side effects/);
  assert.equal(fs.existsSync(path.join(cwd, '.slimout')), false, '.slimout must not be created');
  // Same guarantee in --json and --file modes.
  const resJson = runCli(['preview', '--json'], { cwd, input: SAMPLE_LOG });
  assert.equal(JSON.parse(resJson.stdout).parser.length > 0, true);
  const logPath = path.join(cwd, 'sample.log');
  fs.writeFileSync(logPath, SAMPLE_LOG);
  runCli(['preview', `--file=${logPath}`], { cwd });
  assert.equal(fs.existsSync(path.join(cwd, '.slimout')), false, '.slimout must not be created via --file');
});

test('preview --json exposes parser, counts, compression block, samples, dropped reasons', () => {
  const cwd = tempDir();
  const res = runCli(['preview', '--json'], { cwd, input: SAMPLE_LOG });
  assert.equal(res.status, 0);
  const p = JSON.parse(res.stdout);
  for (const key of ['parser', 'level', 'rawChars', 'emittedChars', 'rawTokens', 'emittedTokens', 'reductionPct', 'compression', 'keptSamples', 'droppedReasons', 'output']) {
    assert.ok(key in p, `payload missing ${key}`);
  }
  assert.equal(typeof p.parser, 'string');
  // Adaptive is the default: preview reports the rung the ladder chose.
  assert.ok(['maximum', 'balanced', 'safe', 'adaptive (measured-risk)'].includes(p.level));
  assert.equal(p.rawChars, SAMPLE_LOG.length); // ANSI-free sample: stripped length matches
  for (const key of ['confidence', 'criticalCoverage', 'fieldRetention', 'fallbackUsed', 'level']) {
    assert.ok(key in p.compression, `compression missing ${key}`);
  }
  assert.ok(p.compression.confidence >= 0 && p.compression.confidence <= 1);
  assert.equal(typeof p.compression.fallbackUsed, 'boolean');
  assert.ok(Array.isArray(p.keptSamples) && p.keptSamples.length <= 12);
  assert.ok(p.keptSamples.some((l) => l.includes('FAIL')));
  assert.ok(Array.isArray(p.droppedReasons) && p.droppedReasons.length <= 6);
  for (const d of p.droppedReasons) {
    assert.ok(typeof d.reason === 'string' && typeof d.count === 'number');
  }
});

test('preview honors --level and --parser overrides', () => {
  const cwd = tempDir();
  const res = runCli(['preview', '--level=aggressive', '--parser=pytest', '--json'], { cwd, input: SAMPLE_LOG });
  const p = JSON.parse(res.stdout);
  assert.equal(p.level, 'maximum');
  assert.equal(p.parser, 'pytest');
});

test('preview honors public --maximum and --auto tier selectors', () => {
  const cwd = tempDir();

  const maximum = JSON.parse(runCli(
    ['preview', '--maximum', '--json'],
    { cwd, input: SAMPLE_LOG }
  ).stdout);
  assert.equal(maximum.level, 'maximum');

  fs.mkdirSync(path.join(cwd, '.slimout'));
  fs.writeFileSync(
    path.join(cwd, '.slimout', 'config.json'),
    JSON.stringify({ aggressiveness: 'maximum' })
  );
  const auto = JSON.parse(runCli(
    ['preview', '--auto', '--json'],
    { cwd, input: SAMPLE_LOG }
  ).stdout);
  assert.ok(auto.compression.adaptive, 'auto should run the adaptive ladder even over a fixed config');
});

// ── --safe alias ────────────────────────────────────────────────────────────

test('--safe resolves exactly like --conservative', () => {
  const cwd = tempDir();
  const safeRun = JSON.parse(runCli(['err', '--safe', '--dry-run', '--json', 'npm', 'test'], { cwd }).stdout);
  const consvRun = JSON.parse(runCli(['err', '--conservative', '--dry-run', '--json', 'npm', 'test'], { cwd }).stdout);
  assert.equal(safeRun.level, 'safe'); // displayed as the measured-risk tier name
  assert.deepEqual(safeRun, consvRun);
  // parseFlags accepts the alias directly too.
  const { parseFlags } = require('../src/cli');
  assert.equal(parseFlags(['--safe']).flags.safe, true);
});

// ── automatic raw-output fallback ───────────────────────────────────────────

const TINY_FAIL = 'FAIL tests/a.test.ts\n  assertion boom\n';

test('fallback triggers on low-reduction input within cap and marks fallbackUsed', () => {
  const cwd = tempDir();
  const p = JSON.parse(runCli(['err', '--stdin', '--json', '--exit-code=1'], { cwd, input: TINY_FAIL }).stdout);
  assert.equal(p.exitCode, 1);
  assert.equal(p.compression.fallbackUsed, true, 'tiny unfilterable failure should fall back to raw');
  assert.ok(p.output.includes('FAIL tests/a.test.ts'));
  // Raw body obeys plain-mode truncation caps: never larger than the raw input.
  assert.ok(p.emittedChars <= p.rawChars);
});

test('fallback respects config overrides and the maxRawChars cap', () => {
  const cwd = tempDir();
  fs.mkdirSync(path.join(cwd, '.slimout'));
  // Cap below the input size disables the fallback even though reduction is ~0.
  fs.writeFileSync(path.join(cwd, '.slimout', 'config.json'), JSON.stringify({ rawFallback: { maxRawChars: 5 } }));
  const capped = JSON.parse(runCli(['err', '--stdin', '--json', '--exit-code=1'], { cwd, input: TINY_FAIL }).stdout);
  assert.equal(capped.compression.fallbackUsed, false);

  // Explicit disable wins over everything.
  fs.writeFileSync(path.join(cwd, '.slimout', 'config.json'), JSON.stringify({ rawFallback: { enabled: false } }));
  const off = JSON.parse(runCli(['err', '--stdin', '--json', '--exit-code=1'], { cwd, input: TINY_FAIL }).stdout);
  assert.equal(off.compression.fallbackUsed, false);
});

test('compression block appears in explain --json payloads too, with command header on failing plain output', () => {
  const cwd = tempDir();
  const explained = JSON.parse(
    runCli(['err', '--stdin', '--explain', '--json', '--exit-code=1'], { cwd, input: TINY_FAIL }).stdout
  );
  assert.equal(explained.compression.fallbackUsed, true);
  assert.ok(['maximum', 'balanced', 'safe'].includes(explained.compression.level), `got ${explained.compression.level}`);

  // Non-JSON failing output (command known) gets `$ <command>` prepended.
  const plain = runCli(['err', 'node', '-e', "console.log('FAIL x'); process.exit(1)"], { cwd });
  assert.equal(plain.status, 1);
  const lines = plain.stdout.split('\n').filter(Boolean);
  assert.equal(lines[0], '$ node -e console.log(\'FAIL x\'); process.exit(1)');
});
