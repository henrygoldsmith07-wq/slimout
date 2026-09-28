'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  atomicWriteFile,
  decide,
  rewriteCommand,
  handleClaudeHook,
  handleOpencodeHook,
  integrateClaude,
  uninstallClaude,
  integrateOpencode,
  integrateCursor,
  uninstallCursor,
  integrateCodex,
  uninstallCodex,
  removeCodexToml,
  inspectAgents,
  detectAgents,
  BIN_PATH,
  tokenize,
  canonicalForms,
} = require('../src/integrations');

test('atomic integration writes replace contents and leave no temp files', () => {
  const cwd = tmpDir();
  const p = path.join(cwd, 'nested', 'config.txt');

  atomicWriteFile(p, 'first');
  atomicWriteFile(p, 'second');

  assert.equal(fs.readFileSync(p, 'utf8'), 'second');
  const leftovers = fs.readdirSync(path.dirname(p)).filter((name) => name.includes('.slimout-tmp-'));
  assert.deepEqual(leftovers, []);
});

test('agent detection recognizes project-scoped Claude and Codex config directories', () => {
  const root = tmpDir();
  const home = path.join(root, 'home');
  const project = path.join(root, 'project');
  fs.mkdirSync(home);
  fs.mkdirSync(path.join(project, '.claude'), { recursive: true });
  fs.mkdirSync(path.join(project, '.codex'), { recursive: true });

  const detected = detectAgents({ home, cwd: project, PATH: '' });
  const byId = Object.fromEntries(detected.map((row) => [row.id, row]));

  assert.equal(byId.claude.detected, true);
  assert.equal(byId.claude.how, './.claude');
  assert.equal(byId.codex.detected, true);
  assert.equal(byId.codex.how, './.codex');
});

// --- Rewrite policy -----------------------------------------------------------

test('wraps known-noisy failure-mode commands in err mode', () => {
  for (const cmd of ['npm test', 'npm ci', 'npx tsc --noEmit', 'cargo test', 'pytest -q', 'go test ./...', 'vitest run']) {
    const d = decide(cmd);
    assert.equal(d.wrap, true, cmd);
    assert.equal(d.mode, 'err', cmd);
    assert.equal(rewriteCommand(cmd), `slimout err ${cmd}`, cmd);
  }
});

test('wraps long listings in plain mode', () => {
  assert.equal(decide('git status').mode, 'plain');
  assert.equal(decide('git diff HEAD~1').wrap, true);
  assert.equal(rewriteCommand('kubectl get pods'), 'slimout kubectl get pods');
});

test('never wraps compound pipelines, redirects, or command substitution', () => {
  for (const cmd of ['npm test && echo done', 'npm test | tee log', 'tsc; eslint .', 'go test > out.txt', 'echo $(npm test)']) {
    assert.equal(rewriteCommand(cmd), null, cmd);
  }
});

test('never wraps slimout itself, sudo, cd, or interactive programs', () => {
  for (const cmd of ['slimout err npm test', 'sudo apt install x', 'cd src', 'export FOO=1', 'vim file.txt', 'ssh host']) {
    assert.equal(rewriteCommand(cmd), null, cmd);
  }
});

test('leaves ordinary quiet commands untouched', () => {
  for (const cmd of ['node server.js', 'git commit -m "x"', 'mkdir build']) {
    assert.equal(rewriteCommand(cmd), null, cmd);
  }
});

// Regression: triggers used to be unanchored /\b…/ patterns matched against the
// raw string, so any command merely MENTIONING a tool was wrapped. That spent
// context compressing commands that are not noisy and contradicted the
// "known-noisy commands only" policy.
test('a trigger word in a quoted argument or later position is not a trigger', () => {
  for (const cmd of [
    'echo "run npm test to check"',
    "echo 'tsc'",
    'echo "please run: cargo build"',
    'printf "npm test"',
    'git commit -m "fix tsc errors"',
    'node script.js tsc',
  ]) {
    assert.equal(rewriteCommand(cmd), null, cmd);
  }
});

test('file-reading commands that merely mention a tool stay untouched', () => {
  for (const cmd of ['cat notes.md', 'cat package.json', 'head -n 5 tsc-report.txt', 'ls -la']) {
    assert.equal(rewriteCommand(cmd), null, cmd);
  }
});

test('anchoring still matches through launcher prefixes and env assignments', () => {
  for (const cmd of [
    'npx tsc --noEmit',
    'npx eslint .',
    'npx vitest run',
    'python -m pytest',
    'python3 -m pytest -q',
    'bunx vitest run',
    './node_modules/.bin/tsc --noEmit',
    'CI=true npm test',
    'NODE_ENV=production vitest run',
  ]) {
    assert.equal(decide(cmd).wrap, true, cmd);
  }
});

test('tokenize keeps quoted arguments intact and canonicalForms drops launcher prefixes', () => {
  assert.deepEqual(tokenize('git commit -m "fix tsc errors"'), ['git', 'commit', '-m', 'fix tsc errors']);
  assert.deepEqual(tokenize("echo 'a b' c"), ['echo', 'a b', 'c']);
  assert.deepEqual(tokenize('echo ""'), ['echo', '']);
  assert.deepEqual(canonicalForms('npx tsc --noEmit'), ['npx tsc --noEmit', 'tsc --noEmit']);
  assert.deepEqual(canonicalForms('NODE_ENV=x npm test'), ['npm test']);
  assert.deepEqual(canonicalForms('FOO=1'), []);
});

// --- Claude Code adapter -------------------------------------------------------

function claudeEvent(command, extraInput) {
  return JSON.stringify({ tool_name: 'Bash', tool_input: { command, description: 'run tests', ...extraInput } });
}

test('claude hook rewrites and preserves unrelated tool_input fields', () => {
  const { code, stdout } = handleClaudeHook(claudeEvent('npm test'));
  assert.equal(code, 0);
  const out = JSON.parse(stdout);
  assert.equal(out.hookSpecificOutput.hookEventName, 'PreToolUse');
  assert.equal(out.hookSpecificOutput.permissionDecision, 'allow');
  // updatedInput REPLACES the whole input object — original fields must survive.
  assert.equal(out.hookSpecificOutput.updatedInput.command, 'slimout err npm test');
  assert.equal(out.hookSpecificOutput.updatedInput.description, 'run tests');
});

test('claude hook stays silent for non-matching commands, tools, garbage', () => {
  assert.deepEqual(handleClaudeHook(claudeEvent('node server.js')), { code: 0, stdout: '' });
  assert.equal(handleClaudeHook(JSON.stringify({ tool_name: 'Read', tool_input: { path: 'x' } })).stdout, '');
  assert.equal(handleClaudeHook('not json at all').stdout, '');
  assert.equal(handleClaudeHook('').stdout, '');
});

test('claude hook also serves the PowerShell tool matcher', () => {
  const evt = JSON.stringify({ tool_name: 'PowerShell', tool_input: { command: 'npm test' } });
  const out = JSON.parse(handleClaudeHook(evt).stdout);
  assert.equal(out.hookSpecificOutput.updatedInput.command, 'slimout err npm test');
});

// --- OpenCode delegator ---------------------------------------------------------

test('opencode delegator returns rewritten command on one line', () => {
  const { code, stdout } = handleOpencodeHook(JSON.stringify({ command: 'cargo test' }));
  assert.equal(code, 0);
  assert.equal(stdout.trim(), 'slimout err cargo test');
  assert.equal(handleOpencodeHook(JSON.stringify({ command: 'ls' })).stdout, '');
});

// --- Config writers (idempotent + backed up + removable) ------------------------

const { tempDir: mkTemp } = require('./helpers/tempdir');

function tmpDir() {
  return mkTemp('slimout-int-');
}

test('claude reinstall replaces a stale hook from an older install path', () => {
  const cwd = tmpDir();
  const p = path.join(cwd, '.claude', 'settings.json');
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify({
    hooks: {
      PreToolUse: [
        { matcher: 'Bash', hooks: [{ type: 'command', command: '"C:/old/slimout.js" hook claude' }] },
      ],
    },
  }));

  integrateClaude({ scope: 'project', cwd });
  const settings = JSON.parse(fs.readFileSync(p, 'utf8'));
  const slimoutGroups = settings.hooks.PreToolUse.filter(
    (g) => g.hooks.some((h) => /slimout\.js.*hook claude/.test(h.command || ''))
  );
  assert.equal(slimoutGroups.length, 2, 'stale hook should be replaced by Bash + PowerShell hooks');
  assert.equal(slimoutGroups.some((g) => g.hooks.some((h) => String(h.command).includes('C:/old/'))), false);
});

test('claude integration refuses to overwrite malformed existing JSON', () => {
  const cwd = tmpDir();
  const p = path.join(cwd, '.claude', 'settings.json');
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const original = '{ this is not valid json';
  fs.writeFileSync(p, original);

  assert.throws(
    () => integrateClaude({ scope: 'project', cwd }),
    /refusing to modify invalid JSON/
  );
  assert.equal(fs.readFileSync(p, 'utf8'), original);
  assert.equal(fs.existsSync(`${p}.bak-slimout`), false);
});

test('agent JSON integrations refuse valid JSON with a non-object root', () => {
  const claudeCwd = tmpDir();
  const claudePath = path.join(claudeCwd, '.claude', 'settings.json');
  fs.mkdirSync(path.dirname(claudePath), { recursive: true });
  fs.writeFileSync(claudePath, '[]');
  assert.throws(
    () => integrateClaude({ scope: 'project', cwd: claudeCwd }),
    /root must be a JSON object/
  );
  assert.equal(fs.readFileSync(claudePath, 'utf8'), '[]');

  const cursorCwd = tmpDir();
  const cursorPath = path.join(cursorCwd, '.cursor', 'mcp.json');
  fs.mkdirSync(path.dirname(cursorPath), { recursive: true });
  fs.writeFileSync(cursorPath, 'null');
  assert.throws(
    () => integrateCursor({ scope: 'project', cwd: cursorCwd }),
    /root must be a JSON object/
  );
  assert.equal(fs.readFileSync(cursorPath, 'utf8'), 'null');
});

test('agent integrations refuse incompatible nested config shapes', () => {
  const claudeCwd = tmpDir();
  const claudePath = path.join(claudeCwd, '.claude', 'settings.json');
  fs.mkdirSync(path.dirname(claudePath), { recursive: true });
  fs.writeFileSync(claudePath, JSON.stringify({ hooks: [] }));
  assert.throws(
    () => integrateClaude({ scope: 'project', cwd: claudeCwd }),
    /hooks must be a JSON object/
  );
  assert.deepEqual(JSON.parse(fs.readFileSync(claudePath, 'utf8')), { hooks: [] });

  const cursorCwd = tmpDir();
  const cursorPath = path.join(cursorCwd, '.cursor', 'mcp.json');
  fs.mkdirSync(path.dirname(cursorPath), { recursive: true });
  fs.writeFileSync(cursorPath, JSON.stringify({ mcpServers: [] }));
  assert.throws(
    () => integrateCursor({ scope: 'project', cwd: cursorCwd }),
    /mcpServers must be a JSON object/
  );
  assert.deepEqual(JSON.parse(fs.readFileSync(cursorPath, 'utf8')), { mcpServers: [] });
});

test('claude settings merge is idempotent, backs up, and uninstalls cleanly', () => {
  const cwd = tmpDir();
  const first = integrateClaude({ scope: 'project', cwd });
  assert.equal(fs.existsSync(first.backup), false); // fresh file, nothing to back up
  const settings = JSON.parse(fs.readFileSync(first.path, 'utf8'));
  assert.equal(settings.hooks.PreToolUse.length, 2); // Bash + PowerShell groups

  // Pre-existing user hook survives a re-install.
  settings.hooks.PreToolUse.push({ matcher: 'Bash', hooks: [{ type: 'command', command: 'user-own-hook.sh' }] });
  fs.writeFileSync(first.path, JSON.stringify(settings));
  integrateClaude({ scope: 'project', cwd });
  const after = JSON.parse(fs.readFileSync(first.path, 'utf8'));
  const userHooks = after.hooks.PreToolUse.flatMap((g) => g.hooks).filter((h) => h.command === 'user-own-hook.sh');
  assert.equal(userHooks.length, 1, 'user hook must be preserved exactly once');
  const slimoutGroups = after.hooks.PreToolUse.filter(
    (g) => g.hooks.some((h) => String(h.command || '').includes('hook claude'))
  );
  assert.equal(slimoutGroups.length, 2, 'exactly one Bash + one PowerShell slimout group');
  assert.ok(fs.existsSync(`${first.path}.bak-slimout`), 'backup created on rewrite');

  const removed = uninstallClaude({ scope: 'project', cwd });
  assert.equal(removed.removed, true);
  const finalSettings = JSON.parse(fs.readFileSync(first.path, 'utf8'));
  assert.equal(finalSettings.hooks.PreToolUse.some((g) => g.hooks.some((h) => /hook claude/.test(h.command || ''))), false);
});

test('cursor integration refuses to overwrite malformed existing JSON', () => {
  const cwd = tmpDir();
  const p = path.join(cwd, '.cursor', 'mcp.json');
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const original = '{ broken';
  fs.writeFileSync(p, original);

  assert.throws(
    () => integrateCursor({ scope: 'project', cwd }),
    /refusing to modify invalid JSON/
  );
  assert.equal(fs.readFileSync(p, 'utf8'), original);
  assert.equal(fs.existsSync(`${p}.bak-slimout`), false);
});

test('cursor uninstall restores a pre-existing custom slimout entry without rolling back later edits', () => {
  const cwd = tmpDir();
  const p = path.join(cwd, '.cursor', 'mcp.json');
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const originalEntry = { command: 'python', args: ['custom-server.py'] };
  fs.writeFileSync(p, JSON.stringify({
    mcpServers: {
      slimout: originalEntry,
      keep: { command: 'node', args: ['keep.js'] },
    },
    theme: 'dark',
  }, null, 2));

  integrateCursor({ scope: 'project', cwd });
  const afterInstall = JSON.parse(fs.readFileSync(p, 'utf8'));
  afterInstall.mcpServers.addedLater = { command: 'node', args: ['later.js'] };
  afterInstall.theme = 'light';
  fs.writeFileSync(p, JSON.stringify(afterInstall, null, 2));

  const removed = uninstallCursor({ scope: 'project', cwd });
  assert.equal(removed.removed, true);
  assert.equal(removed.restored, true);

  const finalCfg = JSON.parse(fs.readFileSync(p, 'utf8'));
  assert.deepEqual(finalCfg.mcpServers.slimout, originalEntry);
  assert.deepEqual(finalCfg.mcpServers.addedLater, { command: 'node', args: ['later.js'] });
  assert.equal(finalCfg.theme, 'light');
  assert.equal(fs.existsSync(`${p}.bak-slimout`), false);
});

test('cursor mcp merge is idempotent and uninstallable', () => {
  const cwd = tmpDir();
  const r1 = integrateCursor({ scope: 'project', cwd });
  const cfg1 = JSON.parse(fs.readFileSync(r1.path, 'utf8'));
  assert.deepEqual(cfg1.mcpServers.slimout.args.slice(-2), [require('../src/integrations').BIN_PATH, 'mcp']);
  integrateCursor({ scope: 'project', cwd });
  const cfg2 = JSON.parse(fs.readFileSync(r1.path, 'utf8'));
  assert.deepEqual(Object.keys(cfg2.mcpServers), ['slimout']);
  assert.equal(uninstallCursor({ scope: 'project', cwd }).removed, true);
  assert.equal(JSON.parse(fs.readFileSync(r1.path, 'utf8')).mcpServers.slimout, undefined);
});

test('Codex project scope writes .codex/config.toml in the project and uninstalls there', () => {
  const sandbox = tmpDir();
  const project = path.join(sandbox, 'project');
  const fakeHome = path.join(sandbox, 'home');
  fs.mkdirSync(project, { recursive: true });
  fs.mkdirSync(fakeHome, { recursive: true });
  const realHomedir = os.homedir;
  os.homedir = () => fakeHome;
  try {
    const installed = integrateCodex({ scope: 'project', cwd: project });
    const projectConfig = path.join(project, '.codex', 'config.toml');
    const globalConfig = path.join(fakeHome, '.codex', 'config.toml');

    assert.equal(installed.path, projectConfig);
    assert.equal(fs.existsSync(projectConfig), true);
    assert.equal(fs.existsSync(globalConfig), false);
    assert.match(fs.readFileSync(projectConfig, 'utf8'), /\[mcp_servers\.slimout\]/);

    const removed = uninstallCodex({ scope: 'project', cwd: project });
    assert.equal(removed.removed, true);
    assert.doesNotMatch(fs.readFileSync(projectConfig, 'utf8'), /\[mcp_servers\.slimout\]/);
  } finally {
    os.homedir = realHomedir;
  }
});

test('codex toml gains exactly one mcp_servers block across double-install', () => {
  const sandbox = tmpDir();
  const realHomedir = os.homedir;
  os.homedir = () => sandbox;
  try {
    integrateCodex();
    integrateCodex();
    const toml = fs.readFileSync(path.join(sandbox, '.codex', 'config.toml'), 'utf8');
    assert.equal(toml.match(/\[mcp_servers\.slimout\]/g).length, 1);
    assert.match(toml, /command = /);
    assert.match(toml, /args = \[.*slimout\.js.*\"mcp\"\]/);
  } finally {
    os.homedir = realHomedir;
  }
});

test('codex uninstall restores a pre-existing custom slimout section without rolling back later edits', () => {
  const sandbox = tmpDir();
  const realHomedir = os.homedir;
  os.homedir = () => sandbox;
  try {
    const p = path.join(sandbox, '.codex', 'config.toml');
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, [
      '[model]',
      'name = "before"',
      '',
      '[mcp_servers.slimout]',
      'command = "python"',
      'args = ["custom-server.py"]',
      'custom_flag = true',
      '',
      '[keep.section]',
      'value = 1',
      '',
    ].join('\n'));

    integrateCodex();
    let current = fs.readFileSync(p, 'utf8');
    current += '\n[after.install]\nvalue = 2\n';
    fs.writeFileSync(p, current);

    const removed = uninstallCodex();
    assert.equal(removed.removed, true);
    assert.equal(removed.restored, true);

    const finalToml = fs.readFileSync(p, 'utf8');
    assert.match(finalToml, /\[mcp_servers\.slimout\]/);
    assert.match(finalToml, /command = "python"/);
    assert.match(finalToml, /args = \["custom-server\.py"\]/);
    assert.match(finalToml, /custom_flag = true/);
    assert.match(finalToml, /\[after\.install\][\s\S]*value = 2/);
    assert.match(finalToml, /\[keep\.section\][\s\S]*value = 1/);
    assert.equal(fs.existsSync(`${p}.bak-slimout`), false);
  } finally {
    os.homedir = realHomedir;
  }
});

test('codex install repairs a stale MCP block without deleting extra settings', () => {
  const sandbox = tmpDir();
  const realHomedir = os.homedir;
  os.homedir = () => sandbox;
  try {
    const p = path.join(sandbox, '.codex', 'config.toml');
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, [
      '[model]',
      'name = "example"',
      '',
      '[mcp_servers.slimout]',
      `command = ${JSON.stringify(process.execPath)}`,
      `args = [${JSON.stringify(BIN_PATH)}]`,
      'startup_timeout_sec = 10',
      '',
      '[another.section]',
      'enabled = true',
      '',
    ].join('\n'));

    const result = integrateCodex();
    assert.equal(result.changed, true);
    const toml = fs.readFileSync(p, 'utf8');
    assert.match(toml, /args = \[.*slimout\.js.*"mcp"\]/);
    assert.match(toml, /startup_timeout_sec = 10/);
    assert.match(toml, /\[another\.section\]/);
    assert.ok(fs.existsSync(`${p}.bak-slimout`));

    const removed = uninstallCodex();
    assert.equal(removed.removed, true);
    const after = fs.readFileSync(p, 'utf8');
    assert.doesNotMatch(after, /\[mcp_servers\.slimout\]/);
    assert.doesNotMatch(after, /startup_timeout_sec = 10/);
    assert.match(after, /\[another\.section\]/);
    assert.match(after, /enabled = true/);
  } finally {
    os.homedir = realHomedir;
  }
});

test('Codex section removal stops before TOML array-table headers', () => {
  const input = [
    '[mcp_servers.slimout]',
    'command = "node"',
    'args = ["slimout.js", "mcp"]',
    '',
    '[[other.servers]]',
    'name = "keep-me"',
    '',
  ].join('\n');
  const removed = removeCodexToml(input);
  assert.equal(removed.changed, true);
  assert.doesNotMatch(removed.toml, /mcp_servers\.slimout/);
  assert.match(removed.toml, /\[\[other\.servers\]\]/);
  assert.match(removed.toml, /name = "keep-me"/);
});

test('integration inspection is read-only when nothing is installed', () => {
  const cwd = tmpDir();
  const before = fs.readdirSync(cwd);
  const rows = inspectAgents(['claude', 'opencode', 'cursor'], { scope: 'project', cwd });
  const after = fs.readdirSync(cwd);

  assert.deepEqual(after, before, 'inspection must not create config directories or files');
  assert.equal(rows.every((r) => r.ok && r.installed === false && r.healthy === false), true);
});

test('OpenCode install backs up and uninstall restores a pre-existing custom plugin', () => {
  const cwd = tmpDir();
  const p = path.join(cwd, '.opencode', 'plugins', 'slimout.js');
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const custom = 'export default { id: "my-custom-plugin" };\n';
  fs.writeFileSync(p, custom);

  const installed = integrateOpencode({ scope: 'project', cwd });
  assert.equal(installed.changed, true);
  assert.equal(fs.existsSync(`${p}.bak-slimout`), true);
  assert.notEqual(fs.readFileSync(p, 'utf8'), custom);

  const removed = require('../src/integrations').uninstallOpencode({ scope: 'project', cwd });
  assert.equal(removed.removed, true);
  assert.equal(removed.restored, true);
  assert.equal(fs.readFileSync(p, 'utf8'), custom);
  assert.equal(fs.existsSync(`${p}.bak-slimout`), false);
});

test('opencode plugin supports V2 and legacy V1 while delegating policy to the binary', () => {
  const cwd = tmpDir();
  const r = integrateOpencode({ scope: 'project', cwd });
  const src = fs.readFileSync(r.path, 'utf8');

  // Legacy V1 named-function contract.
  assert.match(src, /export const SlimoutPlugin/);
  assert.match(src, /tool\.execute\.before/);

  // V2 default-export contract: stable id + setup() registering execute.before.
  assert.match(src, /export default/);
  assert.match(src, /id: 'slimout'/);
  assert.match(src, /async setup\(ctx\)/);
  assert.match(src, /ctx\.tool\.hook\('execute\.before'/);
  assert.match(src, /event\.input/);

  // Both versions share the same thin delegator.
  assert.match(src, /'hook', 'opencode'/);
});

test('integration inspection marks a legacy V1-only OpenCode plugin as stale', () => {
  const cwd = tmpDir();
  const p = path.join(cwd, '.opencode', 'plugins', 'slimout.js');
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, [
    "import { spawnSync } from 'node:child_process';",
    `const BIN = ${JSON.stringify(BIN_PATH)};`,
    "export const SlimoutPlugin = async () => ({",
    "  'tool.execute.before': async () => spawnSync(process.execPath, [BIN, 'hook', 'opencode']),",
    "});",
  ].join('\n'));

  const [row] = inspectAgents(['opencode'], { scope: 'project', cwd });
  assert.equal(row.installed, true);
  assert.equal(row.healthy, false);
  assert.match(row.detail, /stale|V2/i);
});
