'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const BIN = path.join(__dirname, '..', 'bin', 'slimout.js');

const { tempDir: mkTemp } = require('./helpers/tempdir');

const tempDir = () => mkTemp('slimout-cli-test-');

test('command metadata and CLI-style secret flags are always redacted', () => {
  const { safeCommandText, commandLabel } = require('../src/cli');
  const { redact } = require('../src/redact');
  const token = 'ghp_' + 'D'.repeat(30);

  assert.doesNotMatch(safeCommandText(['tool', '--token', token]), new RegExp(token));
  assert.doesNotMatch(commandLabel(['tool', `token=${token}`]), new RegExp(token));
  assert.doesNotMatch(redact(`tool --api-key ${token}`).text, new RegExp(token));

  const out = execFileSync(
    'node',
    [BIN, 'err', '--json', '--dry-run', 'tool', '--token', token],
    { cwd: tempDir(), encoding: 'utf8' }
  );
  const payload = JSON.parse(out);
  assert.doesNotMatch(payload.command, new RegExp(token));
  assert.match(payload.command, /REDACTED/);
});

test('diagnostics never echo a secret passed on the command line', () => {
  const token = 'ghp_' + 'F'.repeat(30);
  const bins = [BIN, path.join(__dirname, '..', 'bin', 'rtk-alias.js')];
  for (const bin of bins) {
    const r = spawnSync(process.execPath, [bin, 'err', `--token=${token}`, '--dry-run', 'echo', 'hi'], {
      cwd: tempDir(),
      encoding: 'utf8',
    });
    assert.ok(!String(r.stderr || '').includes(token), `${path.basename(bin)} echoed the token on stderr`);
    assert.ok(!String(r.stdout || '').includes(token), `${path.basename(bin)} echoed the token on stdout`);
  }
});

test('CLI version stays in sync with package.json', () => {
  const pkg = require('../package.json');
  const { VERSION } = require('../src/cli');

  assert.equal(VERSION, pkg.version);

  const out = execFileSync('node', [BIN, '--version'], {
    cwd: tempDir(),
    encoding: 'utf8',
  });
  assert.equal(out.trim(), `slimout ${pkg.version}`);
});

test('--maximum selects the documented maximum tier', () => {
  const out = execFileSync(
    'node',
    [BIN, 'err', '--maximum', '--dry-run', 'node', '-e', "console.log('ok')"],
    { cwd: tempDir(), encoding: 'utf8' }
  );

  assert.match(out, /level=maximum/);
});

test('--auto overrides fixed config and selects adaptive mode', () => {
  const cwd = tempDir();
  fs.mkdirSync(path.join(cwd, '.slimout'));
  fs.writeFileSync(
    path.join(cwd, '.slimout', 'config.json'),
    JSON.stringify({ aggressiveness: 'aggressive' })
  );

  const out = execFileSync(
    'node',
    [BIN, 'err', '--auto', '--dry-run', 'node', '-e', "console.log('ok')"],
    { cwd, encoding: 'utf8' }
  );
  assert.match(out, /level=adaptive/);
});

test('unknown Slimout flags fail instead of being silently ignored', () => {
  const cwd = tempDir();
  assert.throws(
    () => execFileSync('node', [BIN, 'err', '--maximun', 'node', '-e', "console.log('ok')"], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }),
    (err) => {
      assert.equal(err.status, 2);
      assert.match(String(err.stderr), /unknown option/);
      return true;
    }
  );
});

test('context window flags require an integer from 0 to 10', () => {
  for (const option of ['--context-window', '--window']) {
    for (const value of ['abc', '-1', '11', '2.5']) {
      assert.throws(
        () => execFileSync('node', [BIN, 'err', `${option}=${value}`, '--dry-run', 'node', '-e', ''], {
          cwd: tempDir(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
        }),
        (err) => {
          assert.equal(err.status, 2);
          assert.match(String(err.stderr), /context window must be an integer from 0 to 10/);
          return true;
        }
      );
    }
  }
});

test('context window accepts both option forms and preserves child flags after --', () => {
  const { parseFlags } = require('../src/cli');
  assert.equal(parseFlags(['err', '--context-window=3']).flags.contextWindow, 3);
  assert.equal(parseFlags(['err', '--window', '4']).flags.contextWindow, 4);

  const parsed = parseFlags(['err', 'node', '--child-flag', 'value']);
  assert.deepEqual(parsed.rest, ['err', 'node', '--child-flag', 'value']);
  assert.deepEqual(parsed.flags.unknown, []);
});

test('init --show reports integration state without mutating the project', () => {
  const cwd = tempDir();
  const before = fs.readdirSync(cwd);
  const out = execFileSync(
    'node',
    [BIN, 'init', '--agents=claude,cursor', '--project', '--show'],
    { cwd, encoding: 'utf8' }
  );
  const after = fs.readdirSync(cwd);

  assert.deepEqual(after, before);
  assert.match(out, /claude: not installed/);
  assert.match(out, /cursor: not installed/);
});

test('init integration management is global by default and project only with --project', () => {
  const cwd = tempDir();

  const globalOut = execFileSync(
    'node',
    [BIN, 'init', '--agents=definitely-unknown', '--show'],
    { cwd, encoding: 'utf8' }
  );
  assert.match(globalOut, /scope: global/);

  const projectOut = execFileSync(
    'node',
    [BIN, 'init', '--agents=definitely-unknown', '--project', '--show'],
    { cwd, encoding: 'utf8' }
  );
  assert.match(projectOut, /scope: project/);
});

test('OpenCode uninstall reports when a previous custom plugin was restored', () => {
  const cwd = tempDir();
  const p = path.join(cwd, '.opencode', 'plugins', 'slimout.js');
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, 'export default { id: "custom" };\n');

  execFileSync(
    'node',
    [BIN, 'init', '--agents=opencode', '--project'],
    { cwd, encoding: 'utf8' }
  );
  const out = execFileSync(
    'node',
    [BIN, 'init', '--agents=opencode', '--project', '--uninstall'],
    { cwd, encoding: 'utf8' }
  );

  assert.match(out, /restored previous file/);
  assert.equal(fs.readFileSync(p, 'utf8'), 'export default { id: "custom" };\n');
});

test('init exits non-zero when a requested integration cannot be installed', () => {
  const cwd = tempDir();
  assert.throws(
    () => execFileSync(
      'node',
      [BIN, 'init', '--agents=not-a-real-agent', '--project'],
      { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
    ),
    (err) => {
      assert.equal(err.status, 1);
      assert.match(String(err.stderr), /unknown agent/);
      return true;
    }
  );
});

test('slimout err reports a one-line success summary for a passing command', () => {
  const cwd = tempDir();

  const out = execFileSync('node', [BIN, 'err', 'node', '-e', "console.log('5 tests passed')"], {
    cwd,
    encoding: 'utf8',
  });

  assert.equal(out.trim().split('\n').length, 1);
  assert.match(out, /passed/);
});

test('slimout err surfaces failure details and a non-zero exit code', () => {
  const cwd = tempDir();

  assert.throws(() => {
    execFileSync(
      'node',
      [BIN, 'err', 'node', '-e', "console.log('FAIL something broke'); process.exit(1)"],
      { cwd, encoding: 'utf8' }
    );
  }, /Command failed/);
});

test('slimout gain reflects commands run through the CLI', () => {
  const cwd = tempDir();

  execFileSync('node', [BIN, 'err', 'node', '-e', "console.log('ok')"], { cwd, encoding: 'utf8' });
  const gain = execFileSync('node', [BIN, 'gain'], { cwd, encoding: 'utf8' });

  assert.match(gain, /commands run\s+1/);
});
