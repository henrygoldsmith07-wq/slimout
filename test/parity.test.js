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
const { execFileSync, spawn } = require('child_process');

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
