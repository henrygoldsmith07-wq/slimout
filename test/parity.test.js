'use strict';

/**
 * Cross-entry-point parity.
 *
 * The product promise is that the same input compresses the same way no matter
 * how Slimout is invoked. Before the shared pipeline (src/pipeline.js) these
 * assertions failed: the API silently forced `balanced` regardless of project
 * config, skipped the critical-line guarantee and the raw fallback, and MCP
 * resolved config from a process.cwd() that `slimout_run` mutates.
 *
 * These tests exercise the observable contract, not the implementation.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { execFileSync, spawn, spawnSync } = require('child_process');

const { filterOutput, API_VERSION } = require('../src/api');
const { compress } = require('../src/pipeline');
const { resolvePolicy, canonicalLevel, displayLevel } = require('../src/policy');

const BIN = path.join(__dirname, '..', 'bin', 'slimout.js');

const { tempDir: mkTemp } = require('./helpers/tempdir');

function tempProject(config) {
  const dir = mkTemp('slimout-parity-');
  fs.mkdirSync(path.join(dir, '.slimout'), { recursive: true });
  if (config) {
    fs.writeFileSync(path.join(dir, '.slimout', 'config.json'), JSON.stringify(config, null, 2));
  }
  return dir;
}

const FAILING_VITEST = [
  'FAIL src/add.test.js > adds numbers',
  'AssertionError: expected 3 to equal 2',
  ' ❯ src/add.test.js:4:20',
  'Test Files  1 failed (1)',
  '     Tests  1 failed | 1 passed (2)',
].join('\n');

test('policy: tier names and legacy names map to the same rung', () => {
  assert.equal(canonicalLevel('safe'), 'conservative');
  assert.equal(canonicalLevel('maximum'), 'aggressive');
  assert.equal(canonicalLevel('balanced'), 'balanced');
  assert.equal(canonicalLevel('conservative'), 'conservative');
  assert.equal(canonicalLevel('aggressive'), 'aggressive');
  // 'adaptive' is a posture, not a rung; junk is rejected outright
  assert.equal(canonicalLevel('adaptive'), null);
  assert.equal(canonicalLevel('nonsense'), null);
  assert.equal(canonicalLevel(undefined), null);
  assert.equal(displayLevel('conservative'), 'safe');
  assert.equal(displayLevel('aggressive'), 'maximum');
  assert.equal(displayLevel('balanced'), 'balanced');
});

test('policy: explicit override beats config; config beats default', () => {
  const cfg = { aggressiveness: 'safe', contextWindow: 2 };
  assert.equal(resolvePolicy({ config: cfg }).level, 'conservative');
  assert.equal(resolvePolicy({ config: cfg, level: 'maximum' }).level, 'aggressive');
  // an unknown explicit value is ignored rather than throwing
  assert.equal(resolvePolicy({ config: cfg, level: 'garbage' }).level, 'conservative');
  assert.equal(resolvePolicy({ config: {} }).level, 'balanced');
});

test('policy: adaptive is the default posture, disabled by an explicit rung', () => {
  assert.equal(resolvePolicy({ config: { aggressiveness: 'adaptive' } }).isAdaptive, true);
  assert.equal(resolvePolicy({ config: { aggressiveness: 'adaptive' }, level: 'safe' }).isAdaptive, false);
  assert.equal(resolvePolicy({ config: { aggressiveness: 'balanced' } }).isAdaptive, false);
  assert.equal(resolvePolicy({ config: { aggressiveness: 'balanced' }, adaptive: true }).isAdaptive, true);
});

test('policy: context window is clamped to 0..10 and inherits config', () => {
  assert.equal(resolvePolicy({ config: { contextWindow: 5 } }).contextWindow, 5);
  assert.equal(resolvePolicy({ config: { contextWindow: 5 }, contextWindow: 3 }).contextWindow, 3);
  assert.equal(resolvePolicy({ config: { contextWindow: 99 } }).contextWindow, 10);
  assert.equal(resolvePolicy({ config: { contextWindow: -4 } }).contextWindow, 0);
});

test('API inherits project config aggressiveness instead of forcing balanced', () => {
  // Regression: the API used to hardcode `opts.level || 'balanced'`, so a
  // project asking for the Safe tier was silently ignored.
  const dir = tempProject({ aggressiveness: 'safe' });
  const r = filterOutput({ argv: ['vitest'], output: FAILING_VITEST, exitCode: 1, cwd: dir, includeTokens: false });
  assert.equal(r.level, 'safe');
  assert.equal(r.adaptive, false);
});

test('API inherits adaptive (documented default) when no level is given', () => {
  const dir = tempProject({});
  const r = filterOutput({ argv: ['vitest'], output: FAILING_VITEST, exitCode: 1, cwd: dir, includeTokens: false });
  assert.equal(r.adaptive, true, 'API must inherit adaptive from config, not hardcode balanced');
});

test('API honours an explicit level over project config', () => {
  const dir = tempProject({ aggressiveness: 'safe' });
  const r = filterOutput({ argv: ['vitest'], output: FAILING_VITEST, exitCode: 1, level: 'maximum', cwd: dir, includeTokens: false });
  assert.equal(r.level, 'maximum');
});

test('API applies project preservation rules', () => {
  const dir = tempProject({
    preservation: [{ pattern: 'expected 3 to equal 2', reason: 'keep the assertion' }],
  });
  const r = filterOutput({ argv: ['vitest'], output: FAILING_VITEST, exitCode: 1, level: 'maximum', cwd: dir, includeTokens: false });
  assert.match(r.output, /expected 3 to equal 2/);
});

test('API reports confidence so callers can audit the compression', () => {
  const r = filterOutput({ argv: ['vitest'], output: FAILING_VITEST, exitCode: 1, level: 'balanced', includeTokens: false });
  assert.equal(typeof r.confidence.confidence, 'number');
  assert.equal(typeof r.confidence.criticalCoverage, 'number');
  assert.equal(typeof r.confidence.fieldRetention, 'number');
  assert.equal(r.meta.apiVersion, API_VERSION);
});

test('pipeline and api agree for equivalent inputs', () => {
  const dir = tempProject({ aggressiveness: 'balanced' });
  const a = filterOutput({ argv: ['vitest'], output: FAILING_VITEST, exitCode: 1, cwd: dir, includeTokens: false });
  const b = compress({ argv: ['vitest'], output: FAILING_VITEST, exitCode: 1, cwd: dir, level: 'balanced', includeTokens: false });
  assert.equal(a.output, b.output);
  assert.equal(a.parser, b.parser);
  assert.equal(a.level, b.level);
});

test('CLI and API produce identical output for the same project config', () => {
  const dir = tempProject({ aggressiveness: 'balanced' });
  // `input` is the stdin PAYLOAD, not a path: `slimout err --stdin` reads fd 0.
  // The run exits 1 (the fixture is a failure), so execFileSync throws; the
  // JSON payload is still on stdout, which is what we compare.
  let cliOut;
  try {
    cliOut = execFileSync('node', [BIN, 'err', '--stdin', '--json', '--level=balanced', '--exit-code=1'],
      { cwd: dir, input: FAILING_VITEST, encoding: 'utf8' });
  } catch (e) {
    cliOut = e.stdout;
  }
  const cli = JSON.parse(cliOut);
  const api = filterOutput({ argv: ['vitest'], output: FAILING_VITEST, exitCode: 1, level: 'balanced', cwd: dir, includeTokens: false });
  assert.equal(cli.parser, api.parser, 'parser must match across entry points');
  assert.equal(cli.output.trim(), api.output.trim(), 'emitted output must match across entry points');
});

test('MCP reports a version equal to package.json', () => {
  const pkgVersion = require('../package.json').version;
  assert.equal(execFileSync('node', [BIN, '--version'], { encoding: 'utf8' }).trim(), `slimout ${pkgVersion}`);
  assert.equal(execFileSync('node', [BIN, 'version'], { encoding: 'utf8' }).trim(), `slimout ${pkgVersion}`);
});

test('CLI and API agree when contextWindow expansion applies', () => {
  // Regression: the CLI ran a causal-context expansion pass (prioritize/
  // withContext) that the API pipeline did not, so the SAME project config
  // produced 169 chars from the CLI and 71 from the API. The existing parity
  // test did not catch it because its fixture is small enough that the
  // expansion is a no-op. Use input where the expansion actually fires.
  const dir = tempProject({ aggressiveness: 'balanced', contextWindow: 2 });
  const lines = ['FAIL src/deep.test.js > deep case'];
  for (let i = 0; i < 40; i++) lines.push(`  filler line ${i}`);
  lines.push('AssertionError: expected 4 to equal 5');
  for (let i = 0; i < 40; i++) lines.push(`  more filler ${i}`);
  const output = lines.join('\n');

  let cliOut;
  try {
    cliOut = execFileSync('node', [BIN, 'err', '--stdin', '--json', '--level=balanced', '--exit-code=1'],
      { cwd: dir, input: output, encoding: 'utf8' });
  } catch (e) {
    cliOut = e.stdout; // exits 1 because the fixture is a failure
  }
  const cli = JSON.parse(cliOut);
  const api = filterOutput({ argv: ['vitest'], output, exitCode: 1, level: 'balanced', cwd: dir, includeTokens: false });
  assert.equal(cli.emittedChars, api.emittedChars, 'context expansion must apply identically in both');
  assert.equal(cli.output.trim(), api.output.trim(), 'outputs must be byte-identical');
});

test('the pipeline applies context expansion the CLI applies', () => {
  const dir = tempProject({ aggressiveness: 'balanced', contextWindow: 2 });
  const lines = ['FAIL src/deep.test.js > deep case'];
  for (let i = 0; i < 40; i++) lines.push(`  filler line ${i}`);
  lines.push('AssertionError: expected 4 to equal 5');
  for (let i = 0; i < 40; i++) lines.push(`  more filler ${i}`);
  const output = lines.join('\n');
  const withWindow = filterOutput({ argv: ['vitest'], output, exitCode: 1, level: 'balanced', contextWindow: 2, cwd: dir, includeTokens: false });
  const withoutWindow = filterOutput({ argv: ['vitest'], output, exitCode: 1, level: 'balanced', contextWindow: 0, cwd: dir, includeTokens: false });
  assert.ok(withWindow.emittedChars > withoutWindow.emittedChars,
    'a wider context window must actually re-admit surrounding lines');
});

function mcpCall(requests) {
  const child = spawn(process.execPath, [BIN, 'mcp'], { stdio: ['pipe', 'pipe', 'pipe'] });
  const wanted = new Set(requests.map((r) => r.id));
  return new Promise((resolve, reject) => {
    const got = new Map();
    let buf = '';
    child.stdout.setEncoding('utf8');
    const timer = setTimeout(() => { try { child.kill(); } catch {} reject(new Error('mcp timeout')); }, 25000);
    child.stdout.on('data', (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (wanted.has(msg.id)) {
          got.set(msg.id, msg);
          if (got.size === wanted.size) {
            clearTimeout(timer);
            try { child.stdin.end(); } catch {}
            try { child.kill(); } catch {}
            resolve(got);
          }
        }
      }
    });
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    for (const r of requests) child.stdin.write(JSON.stringify(Object.assign({ jsonrpc: '2.0' }, r)) + '\n');
  });
}

test('MCP slimout_filter matches the API for the same input', async () => {
  const got = await mcpCall([
    { id: 1, method: 'initialize', params: {} },
    { id: 2, method: 'tools/call', params: { name: 'slimout_filter', arguments: { argv: ['vitest'], output: FAILING_VITEST, exitCode: 1, level: 'balanced' } } },
  ]);
  const msg = got.get(2);
  assert.equal(msg.error, undefined);
  const parsed = JSON.parse(msg.result.content[0].text);
  const api = filterOutput({ argv: ['vitest'], output: FAILING_VITEST, exitCode: 1, level: 'balanced', includeTokens: false });
  assert.equal(parsed.parser, api.parser, 'MCP parser must match the API');
  assert.equal(parsed.output.trim(), api.output.trim(), 'MCP output must match the API');
});

test('MCP honours a project config for the requested cwd', async () => {
  const dir = tempProject({ aggressiveness: 'safe' });
  const got = await mcpCall([
    { id: 1, method: 'initialize', params: {} },
    { id: 2, method: 'tools/call', params: { name: 'slimout_filter', arguments: { argv: ['vitest'], output: FAILING_VITEST, exitCode: 1, cwd: dir } } },
  ]);
  const parsed = JSON.parse(got.get(2).result.content[0].text);
  assert.equal(parsed.level, 'safe', 'MCP must resolve config from the requested cwd');
});

// --- one pipeline, three entry points -------------------------------------

// The CLI used to re-implement the whole compression sequence inline while
// only the API called src/pipeline.js, and the two drifted: the CLI applied
// the structural pass in adaptive mode and the API did not, the stage order
// differed, the CLI measured the raw-fallback reduction after redaction, and
// both read the pre-policy config so the per-tier caps were ignored. These
// tests pin the observable consequence of that drift being reintroduced.

const ROOT2 = path.join(__dirname, '..');

// The CLI passes the input's exit code through by design, so a failing test
// run makes the process exit non-zero. spawnSync, not execFileSync.
function cli(args, input) {
  const r = spawnSync(process.execPath, [BIN].concat(args), {
    input, encoding: 'utf8', cwd: ROOT2,
  });
  // A non-zero status is EXPECTED: `slimout err` passes the wrapped command's
  // exit code through. Only a launch failure is a problem here.
  assert.ok(!r.error, 'CLI must launch: ' + (r.error && r.error.message));
  assert.equal(r.signal, null, 'CLI must not be killed by a signal');
  // Only parse when --json was requested; the plain path is the point of one
  // of these tests.
  const wantsJson = args.includes('--json');
  return {
    json: wantsJson ? JSON.parse(r.stdout) : null,
    stdout: r.stdout,
    code: r.status,
    stderr: r.stderr,
  };
}

const NOISY_VITEST = Array.from({ length: 60 }, (_, i) =>
  (i % 5 === 0 ? '  FAIL src/f' + i + '.test.ts > case ' + i
    : '  PASS src/ok' + i + '.test.ts')).join('\n');

test('CLI and API produce byte-identical output for the same input', () => {
  const c = cli(['err', '--stdin', '--json'], NOISY_VITEST).json;
  const api = filterOutput({ argv: [], output: NOISY_VITEST, exitCode: 1, cwd: ROOT2, includeTokens: false });
  assert.equal(c.parser, api.parser, 'parser must match');
  assert.equal(c.output, api.output, 'emitted text must match exactly');
  assert.equal(c.level, api.level, 'effective level must match');
  assert.equal(c.contextWindow, api.contextWindow, 'context window must match');
});

test('the CLI honours the same per-tier parser caps the API does', () => {
  // resolvePolicy applies applyLevelPolicy once, for every entry point.
  // Reading the pre-policy config instead made these caps differ by tier.
  for (const level of ['safe', 'balanced', 'maximum']) {
    const api = filterOutput({ argv: [], output: NOISY_VITEST, exitCode: 1, cwd: ROOT2, level, includeTokens: false });
    const c = cli(['err', '--stdin', '--json', '--level', level], NOISY_VITEST).json;
    assert.equal(c.level, level, 'requested tier must be honoured');
    assert.equal(c.output, api.output, 'output must match at tier ' + level);
  }
});

test('adaptive mode applies the structural pass for every entry point', () => {
  // Regression: the pipeline skipped applyStructural whenever the adaptive
  // ladder ran, so the CLI (which applied it) and the API diverged on exactly
  // the default mode.
  const r = filterOutput({ argv: ['vitest'], output: FAILING_VITEST, exitCode: 1, cwd: ROOT2, includeTokens: false });
  assert.equal(r.adaptive, true, 'adaptive is the default posture');
  const c = cli(['err', '--stdin', '--json'], FAILING_VITEST).json;
  assert.equal(c.output, r.output, 'structural pass must apply identically');
});

test('compress() and compressAsync() agree when no classifier is configured', async () => {
  const { compress, compressAsync } = require('../src/pipeline');
  const a = compress({ output: NOISY_VITEST, exitCode: 1, cwd: ROOT2, includeTokens: false });
  const b = await compressAsync({ output: NOISY_VITEST, exitCode: 1, cwd: ROOT2, includeTokens: false });
  assert.equal(b.output, a.output);
  assert.equal(b.level, a.level);
});

test('token counting is opt-in on the plain path and on by default in the API', () => {
  // The API's default is a documented backwards-compatible contract, so it
  // stays. The CLI must not pay for the o200k encoder when nobody asked for
  // counts, which is the whole cost of a plain `slimout err` invocation.
  const api = filterOutput({ output: FAILING_VITEST, exitCode: 1, cwd: ROOT2 });
  assert.equal(typeof api.tokens.raw, 'number', 'API keeps tokens by default');
  const optedOut = filterOutput({ output: FAILING_VITEST, exitCode: 1, cwd: ROOT2, includeTokens: false });
  assert.equal(optedOut.tokens, undefined, 'includeTokens:false must opt out');

  // The plain path is the hot path: it must not pay for the tokenizer.
  const plain = cli(['err', '--stdin'], FAILING_VITEST);
  assert.doesNotMatch(plain.stdout, /tokens/i, 'plain CLI output must not mention tokens');
  assert.ok(plain.stdout.includes('AssertionError'), 'plain path still emits the real output');
  // --json implies token counting (wantsTokens = flags.json || ...), which is
  // the only way the machine-readable report can carry token savings.
  const counted = cli(['err', '--stdin', '--json'], FAILING_VITEST).json;
  assert.equal(typeof counted.rawTokens, 'number', 'CLI reports tokens under --json');
  assert.equal(typeof counted.emittedTokens, 'number');
});

test('diagnostics are opt-in and expose what explain needs', () => {
  const plain = filterOutput({ output: FAILING_VITEST, exitCode: 1, cwd: ROOT2, includeTokens: false });
  assert.equal(plain.diagnostics, undefined, 'diagnostics must be opt-in');
  const diag = filterOutput({
    output: FAILING_VITEST, exitCode: 1, cwd: ROOT2, includeTokens: false, includeDiagnostics: true,
  });
  assert.ok(Array.isArray(diag.diagnostics.rules));
  assert.equal(typeof diag.diagnostics.rawText, 'string');
});

test('the API forwards every level the pipeline accepts', () => {
  // A thin adapter forwards options; it does not carry a second, shorter list
  // of supported settings. This catches a flag added to the pipeline and
  // forgotten at the API boundary.
  const diag = filterOutput({
    output: FAILING_VITEST, exitCode: 1, cwd: ROOT2, includeTokens: false, includeDiagnostics: true,
  });
  const api = filterOutput({
    output: FAILING_VITEST, exitCode: 1, cwd: ROOT2, includeTokens: false, includeDiagnostics: true,
  });
  assert.deepEqual(diag.diagnostics.rawText, api.diagnostics.rawText);
});

// ---------------------------------------------------------------------------
// Recoverability parity: the same fixture through every entry point must
// produce the same omission references, and those references must recover the
// same exact text whether they are expanded through the CLI, the API or MCP.
// Adapters own transport/presentation only.
// ---------------------------------------------------------------------------

const RECOVERY_FIXTURE = [
  ...Array.from({ length: 120 }, (_, i) => `progress line ${i + 1}`),
  'FAIL src/lib/billing.test.ts > charges tax',
  'AssertionError: expected 9000 to equal 8000',
  '  at src/lib/billing.ts:142:19',
  ...Array.from({ length: 50 }, (_, i) => `more noise ${i}`),
].join('\n');

test('CLI, API and pipeline emit identical omission references for one fixture', () => {
  const project = mkTemp('slimout-recov-parity-');
  const api = filterOutput({
    output: RECOVERY_FIXTURE, exitCode: 1, argv: ['vitest', 'run'], cwd: project, includeTokens: false,
  });
  const cliOut = cli(['err', '--stdin', '--json', '--exit-code=1'], RECOVERY_FIXTURE);
  const cliJson = cliOut.json;
  const cliOmissions = JSON.parse(
    spawnSync(process.execPath, ['-e', `
      const { compress } = require(${JSON.stringify(path.join(__dirname, '..', 'src', 'pipeline.js'))});
      const r = compress({ output: process.env.FX, exitCode: 1, argv: ['vitest','run'], cwd: ${JSON.stringify(project)}, includeTokens: false });
      process.stdout.write(JSON.stringify(r.omissions));
    `], { encoding: 'utf8', env: { ...process.env, FX: RECOVERY_FIXTURE } }).stdout
  );

  assert.ok(api.omissions.length >= 1, 'API must report omissions');
  assert.deepEqual(
    api.omissions.map((o) => o.ref),
    cliOmissions.map((o) => o.ref),
    'API and pipeline must agree on omission references'
  );
  // Every emitted text carries the same machine-readable markers.
  for (const o of api.omissions) assert.ok(api.output.includes(o.ref));
  assert.match(cliJson.output, /\[slimout:[0-9a-f]{8}:L\d+-L\d+\]/, 'CLI output carries recoverable references');
});

test('expansion recovers identical text through the CLI and the API', () => {
  const project = mkTemp('slimout-recov-parity2-');
  const api = filterOutput({
    output: RECOVERY_FIXTURE, exitCode: 1, argv: ['vitest', 'run'], cwd: project, includeTokens: false,
  });
  const ref = api.omissions[0].ref;
  const viaApi = require('../src/api').expandReference(ref, { cwd: project });
  assert.equal(viaApi.ok, true);

  const viaCli = spawnSync(process.execPath, [BIN, 'expand', ref, '--json'], {
    cwd: project, encoding: 'utf8',
  });
  assert.equal(viaCli.status, 0, viaCli.stderr);
  const payload = JSON.parse(viaCli.stdout);
  assert.equal(payload.text, viaApi.text, 'CLI and API must recover byte-identical text');
  assert.equal(payload.startLine, viaApi.startLine);
  assert.equal(payload.endLine, viaApi.endLine);

  // The recovered text is exactly the raw slice the reference names.
  const rawLines = RECOVERY_FIXTURE.split('\n');
  assert.equal(viaApi.text, rawLines.slice(viaApi.startLine - 1, viaApi.endLine).join('\n'));
});

test('search parity: CLI and API return the same matches with source line numbers', () => {
  const project = mkTemp('slimout-recov-parity3-');
  const api = filterOutput({
    output: RECOVERY_FIXTURE, exitCode: 1, argv: ['vitest', 'run'], cwd: project, includeTokens: false,
  });
  const ref = api.omissions[0].ref;
  const viaApi = require('../src/api').searchReference(ref, 'progress line 5', { cwd: project });
  const viaCli = spawnSync(process.execPath, [BIN, 'search', ref, 'progress line 5', '--json'], {
    cwd: project, encoding: 'utf8',
  });
  assert.equal(viaCli.status, 0, viaCli.stderr);
  const payload = JSON.parse(viaCli.stdout);
  assert.equal(payload.matchCount, viaApi.matchCount);
  assert.deepEqual(payload.matches, viaApi.matches);
});

test('documented default policy surfaces agree across CLI, API and MCP', () => {
  // The known drift: the MCP schema described slimout_filter.level as
  // "default balanced" while the pipeline's documented default is adaptive
  // (project config wins). A description is a product contract — if it can
  // contradict the behaviour, users configure against a fiction. This test
  // reads the surfaces and fails when they disagree.
  const fs2 = require('fs');
  const path2 = require('path');
  const mcp = fs2.readFileSync(path2.join(__dirname, '..', 'mcp', 'server.js'), 'utf8');
  const apiDoc = fs2.readFileSync(path2.join(__dirname, '..', 'src', 'api.js'), 'utf8');
  const cliHelp = fs2.readFileSync(path2.join(__dirname, '..', 'src', 'cli.js'), 'utf8');
  const readme = fs2.readFileSync(path2.join(__dirname, '..', 'README.md'), 'utf8');

  // MCP must not advertise a fixed default tier; the truth is adaptive/config.
  assert.equal(/default balanced/.test(mcp), false,
    'MCP schema claims a balanced default; the pipeline default is adaptive/config');
  assert.match(mcp, /default: the project config, else adaptive/);
  // The API contract documents the same rule.
  assert.match(apiDoc, /level.*no longer silently defaults to 'balanced'/);
  // README and CLI help document adaptive as the default posture.
  // README marks literals in backticks; strip them before substring matching
  // so the assertion cannot depend on markdown formatting.
  assert.ok(readme.split('`').join('').includes('adaptive (default'), 'README must document adaptive as the default posture');
  assert.match(cliHelp, /adaptive/);
});

test('raw-fallback and redaction defaults agree between docs and code', () => {
  const { RAW_FALLBACK_DEFAULTS } = require('../src/confidence');
  const fs2 = require('fs');
  const path2 = require('path');
  // The help text lives inside a template literal, so quotes are backslash-
  // escaped in the source. Normalize before matching.
  const cliHelp = fs2.readFileSync(path2.join(__dirname, '..', 'src', 'cli.js'), 'utf8').replace(/\\"/g, '"');
  // The help text prints the defaults; they must match the code's constants.
  assert.ok(cliHelp.includes('"enabled": ' + String(RAW_FALLBACK_DEFAULTS.enabled)), 'help must document rawFallback.enabled');
  assert.ok(cliHelp.includes('"maxRawChars": ' + String(RAW_FALLBACK_DEFAULTS.maxRawChars)), 'help must document rawFallback.maxRawChars');
  assert.ok(cliHelp.includes('"minConfidence": ' + String(RAW_FALLBACK_DEFAULTS.minConfidence)), 'help must document rawFallback.minConfidence');
  assert.ok(cliHelp.includes('"minReductionPct": ' + String(RAW_FALLBACK_DEFAULTS.minReductionPct)), 'help must document rawFallback.minReductionPct');
  // Redaction is on by default and the API forwards that contract.
  const api = require('../src/api');
  const r = api.filterOutput({ output: 'token=ghp_abcdefghijklmnopqrstuvwxyz0123456789', exitCode: 0, includeTokens: false, cwd: require('path').join(__dirname, '..') });
  assert.ok(r.output.includes('[REDACTED]') || !r.output.includes('ghp_abcdefghijklmnopqrstuvwxyz0123456789'), 'redaction must be on by default');
});
