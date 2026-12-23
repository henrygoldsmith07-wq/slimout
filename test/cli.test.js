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

// ---------------------------------------------------------------------------
// stdin exit-code handling
//
// `slimout err --stdin` has no real exit status, so it sniffs one from the
// text. The old heuristic matched `FAIL`/`Error` anywhere with the `i` flag,
// which turned passing logs into failures ("Found 0 errors.", "0 failures",
// eslint warnings-only summaries, npm installs fetching `http-errors`). And
// the documented `--exit-code=N` override was hoisted into the global flag set
// and never copied back to the `err` subcommand, so it did nothing.
// ---------------------------------------------------------------------------

function runStdin(args, input) {
  return spawnSync(process.execPath, [BIN, ...args], {
    cwd: tempDir(),
    encoding: 'utf8',
    input,
  });
}

test('stdin exit-code sniffing does not treat zero counts or free-text mentions as failures', () => {
  const { sniffExitCode } = require('../src/cli');
  const passing = [
    'Found 0 errors.',
    '0 errors, 0 warnings',
    'All 5 tests passed, 0 failures',
    'error-free build',
    'No errors found',
    'Tests  200 passed (200)',
    '✖ 46 problems (0 errors, 46 warnings)',
    'npm http fetch GET 200 https://registry.npmjs.org/http-errors 24ms (cache revalidated)',
    'ERROR:root: boom',
    '✗\nnot a failure row',
    '\x1b[32mPASS\x1b[39m src/a.test.js',
  ];
  for (const text of passing) {
    assert.equal(sniffExitCode(text), 0, `passing log sniffed as failure: ${JSON.stringify(text)}`);
  }

  for (const text of ['Found 0 errors.', 'All 5 tests passed, 0 failures']) {
    const r = runStdin(['err', '--stdin', '--json'], text);
    assert.equal(r.status, 0, `process must exit 0 for a passing log: ${JSON.stringify(text)}`);
    assert.equal(JSON.parse(r.stdout).exitCode, 0);
  }
});

test('stdin exit-code sniffing still detects real failure markers', () => {
  const { sniffExitCode } = require('../src/cli');
  const failing = [
    'FAIL src/a.test.js',
    'AssertionError: expected 1 to equal 2',
    'src/a.ts(1,2): error TS2322: bad',
    'Failed to compile',
    '::error::bad',
    'BUILD FAILURE',
    '✖ 3 problems (3 errors, 0 warnings)',
    'Test Files  1 failed (1)',
    'Tests  1 failed | 1 passed (2)',
    '=== 1 failed, 2 passed in 0.1s ===',
    'Tests run: 5, Failures: 1, Errors: 0, Skipped: 0',
    'Found 3 errors in 1 file',
    'npm error code ENOENT',
    'evalmd ERR! boom',
    ' ERROR  Pack failed: Error: x',
    "'pnpm' is not recognized as an internal or external command",
    '❌ "prettier" exited with 1',
    'Exception during run: Error [ERR_MODULE_NOT_FOUND]',
    "ESLint couldn't find an eslint.config.js file.",
    'my-pod 0/1 CrashLoopBackOff 5 2m',
    'CONFLICT (content): Merge conflict in src/app.ts',
    '    --- FAIL: TestX/sub (0.00s)',
    "src/foo.c:10:3: error: 'return' undeclared",
    'make: *** [Makefile:5: all] Error 1',
    '::error file=app.js,line=1::bad',
    '[INFO] BUILD FAILURE',
    '\x1b[31mFAIL\x1b[39m src/a.test.js',
  ];
  for (const text of failing) {
    assert.equal(sniffExitCode(text), 1, `failing log sniffed as pass: ${JSON.stringify(text)}`);
  }

  const r = runStdin(['err', '--stdin', '--json'], 'FAIL src/a.test.js\nAssertionError: expected 1 to equal 2');
  assert.equal(r.status, 1);
  assert.equal(JSON.parse(r.stdout).exitCode, 1);
});

test('--exit-code overrides the sniffed stdin exit code in either flag position', () => {
  for (const args of [
    ['err', '--stdin', '--exit-code=7', '--json'],
    ['--exit-code=7', 'err', '--stdin', '--json'],
  ]) {
    const r = runStdin(args, 'hello');
    assert.equal(r.status, 7, `expected exit 7 for ${args.join(' ')}`);
    assert.equal(JSON.parse(r.stdout).exitCode, 7);
  }

  // An explicit 0 must win over failure-looking text too.
  const forcedPass = runStdin(['err', '--stdin', '--exit-code=0', '--json'], 'FAIL src/a.test.js');
  assert.equal(forcedPass.status, 0);
  assert.equal(JSON.parse(forcedPass.stdout).exitCode, 0);
});

test('captured passing corpus logs are never sniffed as failures', () => {
  const { sniffExitCode } = require('../src/cli');
  const manifestPath = path.join(__dirname, '..', 'benchmark', 'corpus', 'manifest.json');
  if (!fs.existsSync(manifestPath)) return;
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const corpusDir = path.join(__dirname, '..', 'benchmark', 'corpus');
  const misclassified = [];
  for (const entry of manifest.files) {
    if (entry.exitCode !== 0) continue;
    const file = path.join(corpusDir, entry.file);
    if (!fs.existsSync(file)) continue;
    if (sniffExitCode(fs.readFileSync(file, 'utf8')) !== 0) misclassified.push(entry.file);
  }
  assert.deepEqual(misclassified, [], 'passing captured logs must not be sniffed as failures');
});
