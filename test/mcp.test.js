'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('fs');
const path = require('path');
const { tempDir: mkTemp } = require('./helpers/tempdir');
// macOS resolves /var -> /private/var in child-process output: normalize both
// sides through realpath before comparing paths.
const real = (p) => { try { return fs.realpathSync(p); } catch { return p; } };

const BIN = path.join(__dirname, '..', 'bin', 'slimout.js');
const PKG_VERSION = require('../package.json').version;
const { splitCommandLine, PROTOCOL_VERSION, MODERN_PROTOCOL_VERSION, SUPPORTED_HANDSHAKE_VERSIONS } = require('../mcp/server');

function startServer(cwd) {
  const child = spawn(process.execPath, [BIN, 'mcp'], { stdio: ['pipe', 'pipe', 'pipe'], ...(cwd ? { cwd } : {}) });
  let buf = '';
  let stderr = '';
  const pending = new Map();
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (c) => { stderr += c; });
  child.stdout.on('data', (chunk) => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      const waiter = pending.get(msg.id);
      if (waiter) {
        pending.delete(msg.id);
        waiter(msg);
      }
    }
  });
  let nextId = 1;
  const request = (method, params) => new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`timeout waiting for ${method}; stderr: ${stderr}`));
    }, 15000);
    pending.set(id, (msg) => { clearTimeout(timer); resolve(msg); });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  const notify = (method, params) => {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
  };
  const stop = () => new Promise((resolve) => {
    if (child.exitCode !== null || child.killed) return resolve();
    const done = () => resolve();
    child.once('exit', done);
    try { child.stdin.end(); } catch {}
    setTimeout(() => { try { child.kill(); } catch {} }, 3000).unref();
  });
  return { child, request, notify, stop };
}

test('MCP command tokenizer preserves quotes, empty args, and Windows backslashes', () => {
  assert.deepEqual(
    splitCommandLine('node -e "console.log(\\"hello world\\")" "two words" ""'),
    ['node', '-e', 'console.log("hello world")', 'two words', '']
  );
  assert.deepEqual(
    splitCommandLine('tool "C:\\Program Files\\demo" plain\\path'),
    ['tool', 'C:\\Program Files\\demo', 'plain\\path']
  );
  assert.throws(() => splitCommandLine('node -e "unterminated'), /Unterminated quoted argument/);
});

test('MCP command tokenizer rejects unquoted shell syntax but allows it inside quoted argv', () => {
  for (const command of [
    'npm test && echo done',
    'npm test | tee log.txt',
    'node a.js; node b.js',
    'cat input > output',
    'cat < input',
    'echo $(whoami)',
    'echo `whoami`',
    'echo first\nsecond',
  ]) {
    assert.throws(() => splitCommandLine(command), /Shell .*not supported|Shell operators are not supported/);
  }

  assert.deepEqual(
    splitCommandLine('node -e "console.log(\\"a|b;c>d<e&&f\\")"'),
    ['node', '-e', 'console.log("a|b;c>d<e&&f")']
  );
});

const FAILING_OUTPUT = [
  'FAIL src/add.test.js > adds numbers',
  'AssertionError: expected 3 to equal 2',
  ' ❯ src/add.test.js:4:20',
  '      2 | test("adds", () => {',
  '  ❯ src/add.test.js:4:5',
  'Test Files  1 failed (1)',
  '     Tests  1 failed | 1 passed (2)',
  '   Start at  10:00:00',
].join('\n');

test('mcp server: initialize handshake', async () => {
  const s = startServer();
  try {
    const res = await s.request('initialize', { protocolVersion: '2024-11-05' });
    assert.equal(res.jsonrpc, '2.0');
    assert.equal(res.error, undefined);
    assert.equal(res.result.protocolVersion, '2024-11-05');
    assert.equal(res.result.serverInfo.name, 'slimout');
    assert.equal(typeof res.result.serverInfo.version, 'string');
    assert.ok(res.result.capabilities.tools);
  } finally { await s.stop(); }
});

test('mcp server: advertises the 2026 modern era through server/discover', async () => {
  const s = startServer();
  try {
    const discover = await s.request('server/discover', {
      _meta: {
        'io.modelcontextprotocol/protocolVersion': MODERN_PROTOCOL_VERSION,
        'io.modelcontextprotocol/clientInfo': { name: 'slimout-test', version: '1.0.0' },
      },
    });

    assert.ok(discover.result.supportedVersions.includes(MODERN_PROTOCOL_VERSION));
    assert.ok(discover.result.supportedVersions.includes(PROTOCOL_VERSION));
    assert.deepEqual(discover.result.capabilities, { tools: {} });
    assert.equal(
      discover.result._meta['io.modelcontextprotocol/serverInfo'].version,
      require('../package.json').version
    );

    // Modern clients do not send initialize; tools must be usable directly.
    const list = await s.request('tools/list', {
      _meta: { 'io.modelcontextprotocol/protocolVersion': MODERN_PROTOCOL_VERSION },
    });
    // The agent-native surface (run_compressed, compress_output,
    // expand_reference, search_reference, get_gain_stats, get_diagnostics)
    // plus the four original tools.
    assert.equal(list.result.tools.length, 10);
    assert.equal(
      list.result._meta['io.modelcontextprotocol/serverInfo'].name,
      'slimout'
    );

    const version = await s.request('tools/call', {
      name: 'slimout_version',
      arguments: {},
      _meta: { 'io.modelcontextprotocol/protocolVersion': MODERN_PROTOCOL_VERSION },
    });
    assert.equal(JSON.parse(version.result.content[0].text).version, require('../package.json').version);
  } finally { await s.stop(); }
});

test('mcp server: negotiates supported handshake versions and falls back to latest', async () => {
  const s = startServer();
  try {
    for (const version of SUPPORTED_HANDSHAKE_VERSIONS) {
      const res = await s.request('initialize', { protocolVersion: version });
      assert.equal(res.result.protocolVersion, version);
    }
    const modernViaLegacyHandshake = await s.request('initialize', { protocolVersion: MODERN_PROTOCOL_VERSION });
    assert.equal(modernViaLegacyHandshake.result.protocolVersion, PROTOCOL_VERSION);

    const fallback = await s.request('initialize', { protocolVersion: '2099-01-01' });
    assert.equal(fallback.result.protocolVersion, PROTOCOL_VERSION);
  } finally { await s.stop(); }
});

test('mcp server: tools/list exposes the full slimout tool surface', async () => {
  const s = startServer();
  try {
    await s.request('initialize', {});
    s.notify('notifications/initialized');
    const res = await s.request('tools/list', {});
    const names = res.result.tools.map((t) => t.name).sort();
    assert.deepEqual(names, [
      'compress_output', 'expand_reference', 'get_diagnostics', 'get_gain_stats',
      'run_compressed', 'search_reference',
      'slimout_filter', 'slimout_gain', 'slimout_run', 'slimout_version',
    ]);
    for (const t of res.result.tools) assert.equal(t.inputSchema.type, 'object');
    const filterTool = res.result.tools.find((t) => t.name === 'slimout_filter');
    const gainTool = res.result.tools.find((t) => t.name === 'slimout_gain');
    assert.ok(filterTool.inputSchema.properties.cwd);
    assert.ok(gainTool.inputSchema.properties.cwd);
    assert.ok(filterTool.inputSchema.properties.level.enum.includes('safe'));
    assert.ok(filterTool.inputSchema.properties.level.enum.includes('maximum'));
    assert.ok(filterTool.inputSchema.properties.level.enum.includes('adaptive'));
  } finally { await s.stop(); }
});

test('mcp server: slimout_run executes a command and returns compressed output', async () => {
  const s = startServer();
  try {
    await s.request('initialize', {});
    const res = await s.request('tools/call', {
      name: 'slimout_run',
      arguments: { command: 'node -e "console.error(\'FAIL src/a.test.js > x\'); console.error(\'AssertionError: boom\'); process.exit(1)"' },
    });
    assert.equal(res.error, undefined);
    const parsed = JSON.parse(res.result.content[0].text);
    assert.equal(parsed.exitCode, 1);
    assert.ok(parsed.output.includes('FAIL') || parsed.output.includes('AssertionError'), parsed.output);
    assert.equal(typeof parsed.reductionPct, 'number');
    assert.equal(typeof parsed.parser, 'string');

    const bad = await s.request('tools/call', { name: 'slimout_run', arguments: {} });
    assert.equal(bad.error.code, -32602);
  } finally { await s.stop(); }
});

test('mcp server: slimout_run accepts exact argv and rejects invalid cwd', async () => {
  const s = startServer();
  try {
    await s.request('initialize', {});
    const res = await s.request('tools/call', {
      name: 'slimout_run',
      arguments: {
        argv: [process.execPath, '-e', "console.error('FAIL quoted path test'); console.error('AssertionError: spaced argument survived'); process.exit(1)"],
      },
    });
    assert.equal(res.error, undefined);
    const parsed = JSON.parse(res.result.content[0].text);
    assert.equal(parsed.exitCode, 1);
    assert.match(parsed.output, /FAIL|AssertionError/);

    const badCwd = await s.request('tools/call', {
      name: 'slimout_run',
      arguments: { argv: [process.execPath, '-e', 'process.exit(0)'], cwd: path.join(__dirname, '__definitely_missing__') },
    });
    assert.equal(badCwd.error.code, -32602);
    assert.match(badCwd.error.message, /Invalid cwd/);
  } finally { await s.stop(); }
});

test('mcp server: one request cwd never leaks into the next request', async () => {
  const root = mkTemp('slimout-mcp-cwd-isolation-');
  const nested = path.join(root, 'nested');
  fs.mkdirSync(nested);
  const s = startServer(root);
  try {
    const first = await s.request('tools/call', {
      name: 'slimout_run',
      arguments: {
        argv: [process.execPath, '-e', 'console.log(process.cwd())'],
        cwd: 'nested',
      },
    });
    const firstPayload = JSON.parse(first.result.content[0].text);
    assert.equal(real(firstPayload.output.trim()), real(nested));

    const second = await s.request('tools/call', {
      name: 'slimout_run',
      arguments: {
        argv: [process.execPath, '-e', 'console.log(process.cwd())'],
      },
    });
    const secondPayload = JSON.parse(second.result.content[0].text);
    assert.equal(real(secondPayload.output.trim()), real(root));
  } finally {
    await s.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('mcp server: run honors the target project compression tier', async () => {
  const root = mkTemp('slimout-mcp-project-tier-');
  const project = path.join(root, 'project');
  fs.mkdirSync(path.join(project, '.slimout'), { recursive: true });
  fs.writeFileSync(path.join(project, '.slimout', 'config.json'), JSON.stringify({
    aggressiveness: 'conservative',
    parsers: { generic: { maxLines: 2 } },
  }));

  const script = "for (let i=0;i<30;i++) console.error('Error: project failure '+i); process.exit(1)";
  const s = startServer(root);
  try {
    const res = await s.request('tools/call', {
      name: 'slimout_run',
      arguments: {
        argv: [process.execPath, '-e', script],
        cwd: 'project',
      },
    });
    const payload = JSON.parse(res.result.content[0].text);
    const lines = payload.output.split('\n').filter(Boolean);
    assert.equal(payload.exitCode, 1);
    assert.ok(lines.length > 4, `conservative project tier should not use balanced maxLines=2 cap: ${lines.length}`);
  } finally {
    await s.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('mcp server: stats labels never persist secret command arguments', async () => {
  const root = mkTemp('slimout-mcp-secret-stats-');
  const project = path.join(root, 'project');
  fs.mkdirSync(project);
  const token = 'ghp_' + 'E'.repeat(30);
  const s = startServer(root);
  try {
    await s.request('tools/call', {
      name: 'slimout_run',
      arguments: {
        argv: [process.execPath, token],
        cwd: 'project',
      },
    });

    const stats = fs.readFileSync(path.join(project, '.slimout', 'stats.json'), 'utf8');
    assert.doesNotMatch(stats, new RegExp(token));
    assert.match(stats, /REDACTED/);
  } finally {
    await s.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('mcp server: gain can read stats from the same explicit project cwd used by run', async () => {
  const root = mkTemp('slimout-mcp-gain-cwd-');
  const project = path.join(root, 'project');
  fs.mkdirSync(project);
  const s = startServer(root);
  try {
    await s.request('tools/call', {
      name: 'slimout_run',
      arguments: {
        argv: [process.execPath, '-e', "console.log('hello from project')"],
        cwd: 'project',
      },
    });

    const gain = await s.request('tools/call', {
      name: 'slimout_gain',
      arguments: { cwd: 'project' },
    });
    const payload = JSON.parse(gain.result.content[0].text);
    assert.equal(real(payload.cwd), real(project));
    assert.match(payload.text, /node -e|efficiency|saved/i);
  } finally {
    await s.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('mcp server: filter cwd selects project config without mutating server cwd', async () => {
  const root = mkTemp('slimout-mcp-filter-cwd-');
  const project = path.join(root, 'project');
  fs.mkdirSync(path.join(project, '.slimout'), { recursive: true });
  fs.writeFileSync(path.join(project, '.slimout', 'config.json'), JSON.stringify({
    parsers: { generic: { maxLines: 2 } },
  }));
  const s = startServer(root);
  try {
    const noisy = Array.from({ length: 12 }, (_, i) => `Error: generic failure ${i}`).join('\n');
    const filtered = await s.request('tools/call', {
      name: 'slimout_filter',
      arguments: {
        output: noisy,
        exitCode: 1,
        parserName: 'generic',
        // Pin a tier so the per-parser maxLines in the project config applies.
        // Under the default adaptive posture the ladder uses its learned
        // per-tier caps instead, exactly as the CLI does.
        level: 'maximum',
        cwd: 'project',
      },
    });
    const payload = JSON.parse(filtered.result.content[0].text);
    assert.equal(payload.parser, 'generic');
    // The point of this test is config resolution: the PROJECT config under the
    // relative cwd must govern the call. (Line count is deliberately not
    // asserted: a dozen identical "Error:" lines are all critical, so the
    // critical-line guarantee plus raw-output fallback correctly keep them all.)
    assert.equal(real(path.resolve(payload.configPath || '')), real(path.join(project, '.slimout', 'config.json')));

    const run = await s.request('tools/call', {
      name: 'slimout_run',
      arguments: { argv: [process.execPath, '-e', 'console.log(process.cwd())'] },
    });
    assert.equal(real(JSON.parse(run.result.content[0].text).output.trim()), real(root));
  } finally {
    await s.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('mcp server: relative cwd records stats in the resolved execution directory', async () => {
  const root = mkTemp('slimout-mcp-cwd-');
  fs.mkdirSync(path.join(root, 'sub'));
  const s = startServer(root);
  try {
    await s.request('initialize', {});
    const res = await s.request('tools/call', {
      name: 'slimout_run',
      arguments: {
        argv: [process.execPath, '-e', "console.log('ok')"],
        cwd: 'sub',
      },
    });
    assert.equal(res.error, undefined);
    assert.equal(fs.existsSync(path.join(root, 'sub', '.slimout', 'stats.json')), true);
    assert.equal(fs.existsSync(path.join(root, 'sub', 'sub', '.slimout', 'stats.json')), false);
  } finally { await s.stop(); }
});

test('mcp server: missing executable returns exit 127 with the spawn diagnostic', async () => {
  const s = startServer();
  try {
    await s.request('initialize', {});
    const res = await s.request('tools/call', {
      name: 'slimout_run',
      arguments: { argv: ['__slimout_command_that_does_not_exist__'] },
    });
    assert.equal(res.error, undefined);
    const parsed = JSON.parse(res.result.content[0].text);
    assert.equal(parsed.exitCode, 127);
    assert.match(parsed.output, /failed to spawn/i);
    assert.match(parsed.output, /__slimout_command_that_does_not_exist__/);
  } finally { await s.stop(); }
});

test('mcp server: tools/call slimout_filter returns filtered output shape', async () => {
  const s = startServer();
  try {
    await s.request('initialize', {});
    const res = await s.request('tools/call', {
      name: 'slimout_filter',
      arguments: { argv: ['npx', 'vitest', 'run'], output: FAILING_OUTPUT, exitCode: 1 },
    });
    assert.equal(res.error, undefined);
    assert.ok(Array.isArray(res.result.content));
    assert.equal(res.result.content[0].type, 'text');
    const parsed = JSON.parse(res.result.content[0].text);
    assert.equal(parsed.parser, 'vitest');
    assert.equal(typeof parsed.output, 'string');
    assert.ok(parsed.output.length > 0);
    assert.ok(parsed.rawChars >= FAILING_OUTPUT.length * 0.9);
    assert.ok(parsed.emittedChars <= parsed.rawChars);
    assert.equal(parsed.meta.degraded, false);
    assert.ok(parsed.tokens && typeof parsed.tokens.raw === 'number');
  } finally { await s.stop(); }
});

test('mcp server: tools/call slimout_version and slimout_gain return text results', async () => {
  const s = startServer();
  try {
    await s.request('initialize', {});
    const vres = await s.request('tools/call', { name: 'slimout_version', arguments: {} });
    const v = JSON.parse(vres.result.content[0].text);
    assert.equal(v.version, PKG_VERSION);

    const gres = await s.request('tools/call', { name: 'slimout_gain', arguments: {} });
    const g = JSON.parse(gres.result.content[0].text);
    assert.equal(typeof g.text, 'string');
    assert.ok(g.text.length > 0);
  } finally { await s.stop(); }
});

test('mcp server: unknown method -> -32601; unknown tool and bad params -> -32602', async () => {
  const s = startServer();
  try {
    await s.request('initialize', {});
    const unknownMethod = await s.request('no/such/method', {});
    assert.equal(unknownMethod.error.code, -32601);

    const unknownTool = await s.request('tools/call', { name: 'definitely_not_a_tool', arguments: {} });
    assert.equal(unknownTool.error.code, -32602);

    const missingOutput = await s.request('tools/call', { name: 'slimout_filter', arguments: {} });
    assert.equal(missingOutput.error.code, -32602);
  } finally { await s.stop(); }
});
