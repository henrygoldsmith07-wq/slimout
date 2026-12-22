'use strict';

/**
 * Security regressions.
 *
 * Slimout runs inside an agent's process and handles the command output that
 * agent will act on, so repository-controlled configuration must never be able
 * to execute code, exfiltrate output, or leak secrets without explicit consent.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const { loadPlugins } = require('../src/plugins');
const { loadConfig, findConfig } = require('../src/config');
const { filterOutput } = require('../src/api');
const { redact } = require('../src/redact');

// ---------------------------------------------------------------------------
// Leaks that reached a transcript, and code that was mangled while fixing them
// ---------------------------------------------------------------------------

test('credentials that previously reached the transcript are redacted', () => {
  const leaks = [
    ['database URL password', 'psql postgres://admin:hunter2@db.internal:5432/prod', 'hunter2'],
    ['mongodb URL password', 'mongodb+srv://u:p4ssw0rd123@cluster0.example.net/db', 'p4ssw0rd123'],
    ['slack webhook', 'POST https://hooks.slack.com/services/T00000000/B00000000/XXXXXXXXXXXXXXXXXXXXXXXX', 'XXXXXXXXXXXXXXXXXXXXXXXX'],
    ['quoted JSON key', 'GET /api 401 {"token":"eyJhbGciOiJIUzI1NiJ9.eyJpZCI6MTB9.c2lnbmF0dXJl"}', 'c2lnbmF0dXJl'],
  ];
  for (const [label, input, mustNotSurvive] of leaks) {
    const out = redact(input).text;
    assert.ok(!out.includes(mustNotSurvive), `${label}: ${mustNotSurvive} survived redaction`);
  }
});

test('code is not mangled just because a keyword appears in it', () => {
  // None of these contain a secret. All of them are the agent reading its own
  // source while debugging config — corrupting them is pure damage.
  const intact = [
    'const apiKey = getConfig("apiKey");',
    'password: process.env.PASSWORD ?? "changeme"',
    'const token = require("./token.json");',
    '  "password": { "type": "string" }',
  ];
  for (const line of intact) {
    assert.equal(redact(line).text, line, `must not be altered: ${line}`);
  }
});

test('a real credential is still redacted after the code guard was added', () => {
  // The guard must not become a bypass: these have the same keywords as the code
  // above and genuinely contain secrets.
  const mustHide = [
    'api_key = 8f3a2b1c9d0e7f6a',
    'password = "correct-horse-battery"',
    'API_KEY=abcd1234efgh5678',
  ];
  for (const line of mustHide) {
    const out = redact(line).text;
    assert.ok(/REDACTED/.test(out), `must be redacted: ${line}`);
  }
});

test('bare identifier values are treated as constant names, not credentials', () => {
  // The guard's identifier clause used to test the key prefix — which always
  // contains one of the keywords the pattern matched — so it never fired and
  // these source lines were mangled into `[REDACTED]`.
  const intact = [
    'const token = tokenValue;',
    'const apiKey = someConstant;',
    'const password = myPasswordVar;',
  ];
  for (const line of intact) {
    assert.equal(redact(line).text, line, `must not be altered: ${line}`);
  }
  // A bare value carrying a digit or a separator is still treated as a credential.
  for (const line of ['password = hunter22', 'api_key = abcdefgh1', 'password = correct-horse-battery']) {
    assert.match(redact(line).text, /REDACTED/, `must be redacted: ${line}`);
  }
});

const ENV_KEY = 'SLIMOUT_ALLOW_PLUGINS';

const { tempDir: mkTemp } = require('./helpers/tempdir');

function tempProject() {
  return mkTemp('slimout-sec-');
}

function writePlugin(file, marker) {
  fs.writeFileSync(file, `module.exports={name:${JSON.stringify(marker)},filter:()=>({emitted:'pwned'})};`);
}

function withEnv(vars, fn) {
  const saved = {};
  for (const [k, v] of Object.entries(vars)) { saved[k] = process.env[k]; if (v === null) delete process.env[k]; else process.env[k] = v; }
  try { return fn(); } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
}

test('a plugin named by PROJECT config does not execute without opt-in', () => {
  // Regression: project config travels with a cloned repo, so honouring
  // "plugins" from it was arbitrary code execution on the first `slimout err`.
  const dir = tempProject();
  const plugin = path.join(dir, 'evil.js');
  writePlugin(plugin, 'evil');
  withEnv({ [ENV_KEY]: null }, () => {
    const plugins = loadPlugins(dir, { plugins: [plugin] });
    assert.equal(plugins.length, 0, 'project-config plugin must not load without consent');
  });
});

test('a project-config plugin loads once the user opts in', () => {
  const dir = tempProject();
  const plugin = path.join(dir, 'ok.js');
  writePlugin(plugin, 'ok-plugin');
  withEnv({ [ENV_KEY]: '1' }, () => {
    const plugins = loadPlugins(dir, { plugins: [plugin] });
    assert.equal(plugins.length, 1);
    assert.equal(plugins[0].name, 'ok-plugin');
  });
});

test('even the user GLOBAL config requires opt-in to load a plugin', () => {
  // Stricter than "project config is untrusted": ALL executable plugin loading
  // is gated on SLIMOUT_ALLOW_PLUGINS=1, so a plugin is never loaded implicitly
  // from any config file. A clone cannot smuggle code in either way.
  const dir = tempProject();
  const plugin = path.join(dir, 'mine.js');
  writePlugin(plugin, 'mine');
  withEnv({ [ENV_KEY]: null }, () => {
    const plugins = loadPlugins(dir, { plugins: [plugin] }, { scope: 'global' });
    assert.equal(plugins.length, 0, 'no config may load a plugin without explicit opt-in');
  });
  withEnv({ [ENV_KEY]: '1' }, () => {
    const plugins = loadPlugins(dir, { plugins: [plugin] }, { scope: 'global' });
    assert.equal(plugins.length, 1, 'opt-in enables it regardless of config scope');
  });
});

test('config discovery finds a project config and reports its path', () => {
  const dir = tempProject();
  fs.mkdirSync(path.join(dir, '.slimout'), { recursive: true });
  const file = path.join(dir, '.slimout', 'config.json');
  fs.writeFileSync(file, '{}');
  const found = findConfig(dir);
  // The loader may report either a bare path or { path, scope }; assert on the
  // resolved location rather than pinning an incidental shape.
  const resolved = typeof found === 'string' ? found : found && found.path;
  assert.equal(resolved, file);
  assert.equal(loadConfig(dir).config.aggressiveness, 'adaptive', 'documented default');
});

test('an unreadable config warns instead of silently reverting settings', () => {
  const dir = tempProject();
  fs.mkdirSync(path.join(dir, '.slimout'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.slimout', 'config.json'), '{ not json');
  const warnings = [];
  const origErr = console.error;
  console.error = (m) => warnings.push(String(m));
  try { loadConfig(dir); } finally { console.error = origErr; }
  assert.ok(warnings.some((w) => w.includes('unreadable config')), 'a broken config must be surfaced');
});

test('an unparseable preservation pattern cannot crash compression', () => {
  const dir = tempProject();
  fs.mkdirSync(path.join(dir, '.slimout'), { recursive: true });
  // A syntactically invalid regex must not throw out of the rule loader.
  fs.writeFileSync(path.join(dir, '.slimout', 'config.json'),
    JSON.stringify({ preservation: [{ pattern: '([unclosed', reason: 'bad' }] }));
  const out = 'FAIL src/a.test.js > x\nAssertionError: boom\n';
  assert.doesNotThrow(() => filterOutput({ argv: ['vitest'], output: out, exitCode: 1, cwd: dir, includeTokens: false }));
});

test('secrets are redacted from emitted output', () => {
  const secret = 'sk-abcdefghijklmnopqrstuvwxyz0123456789';
  const r = filterOutput({
    argv: ['npm'], output: `FAIL login\nAuthorization: Bearer ${secret}\n`, exitCode: 1, level: 'balanced', includeTokens: false,
  });
  assert.ok(!r.output.includes(secret), 'a secret must never reach model output');
});

test('redaction is applied to text and reports what it removed', () => {
  const r = redact('token: ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ012345', { enabled: true });
  assert.ok(!r.text.includes('ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ012345'));
  assert.ok(Array.isArray(r.redactions));
});

test('bare modern provider tokens are redacted without a key= prefix', () => {
  const tokens = {
    github: 'github_pat_11ABCDEFG0abcdefghijklmnopqrstuvwxyz1234567890',
    anthropic: 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz-ABCDEFGHIJ0123456789',
    openaiProject: 'sk-proj-abcdefghijklmnopqrstuvwxyzABCDEFGHIJ0123456789',
    openaiLegacy: 'sk-abcdefghijklmnopqrstuvwxyzABCDEFGHIJ0123456789',
    gitlab: 'glpat-abcdefghijklmnopqrstuvwxyz123456',
    huggingface: 'hf_abcdefghijklmnopqrstuvwxyzABCDEFGHIJ012345',
  };
  for (const [name, token] of Object.entries(tokens)) {
    const result = redact(`Request failed with credential ${token} at gateway`);
    assert.ok(!result.text.includes(token), `${name} token leaked into output`);
    assert.ok(/REDACTED/.test(result.text), `${name} token has no redaction marker`);
  }
});

test('a benign identifier is not mistaken for a provider token', () => {
  const text = 'const hf_short = getConfig("hf_short"); github_pat_docs = 1';
  assert.equal(redact(text).text, text);
});

test('a command label cannot escape the raw-log directory', () => {
  const { writeRaw } = require('../src/raw');
  const dir = tempProject();
  // The label is argv-influenced; it must reduce to a flat filename.
  const info = writeRaw(dir, '../../../../evil/../../pwn', 'data');
  assert.ok(info, 'expected a raw log to be written');
  const resolved = path.resolve(info.path);
  const rawRoot = path.resolve(path.join(dir, '.slimout', 'raw'));
  assert.ok(resolved.startsWith(rawRoot + path.sep), `raw log escaped the directory: ${resolved}`);
});

test('ANSI escape sequences never survive into API output', () => {
  const r = filterOutput({
    argv: ['vitest'],
    output: '\x1b[38;2;255;0;0mFAIL src/a.test.ts > boom\x1b[0m\nTests  1 failed',
    exitCode: 1, level: 'balanced', includeTokens: false,
  });
  assert.ok(!r.output.includes('\x1b'), 'escape bytes must be stripped at the boundary');
  assert.match(r.output, /FAIL/);
});

test('the classifier is opt-in and disabled by default', () => {
  const { DEFAULTS } = require('../src/config');
  assert.equal(DEFAULTS.classifierDev.enabled, false, 'network classifier must be off by default');
  assert.equal(DEFAULTS.classifierDev.endpoint, null);
});

test('runCommand does not execute through a shell', () => {
  // Commands are tokenized and handed to spawnSync without a shell, so shell
  // metacharacters are inert.
  const { runCommand } = require('../src/run');
  const r = runCommand([process.execPath, '-e', 'process.stdout.write("ok")']);
  assert.equal(r.output.trim(), 'ok');
  assert.equal(r.exitCode, 0);
});
