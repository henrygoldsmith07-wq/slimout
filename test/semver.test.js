'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { tempDir: mkTemp } = require('./helpers/tempdir.js');

// filterOutput resolves config relative to process.cwd() (.slimout/config.json).
// Run from a bare temp dir so goldens are identical locally and in CI.
process.chdir(mkTemp('slimout-semver-cwd-'));

const P = require('../src/parsers');
const { filterOutput } = require('../src/api');

const GOLDENS_DIR = path.join(__dirname, 'goldens');
const UPDATE_GOLDENS = process.env.UPDATE_GOLDENS === '1';

// One small, realistic, FAILING sample per parser. Keep these minimal but
// representative — changing a fixture is itself an output-behavior change and
// must be regenerated consciously.
const FIXTURES = {
  vitest: ['npx', 'vitest', 'run', [
    ' RUN  v1.6.0 C:/repo',
    '',
    ' ❯ src/add.test.js (2 tests | 1 failed) 8ms',
    '   ✓ adds numbers',
    '   × adds wrong 12ms',
    '     → expected 4 to be 5',
    '',
    ' FAIL  src/add.test.js > adds wrong',
    'AssertionError: expected 4 to be 5',
    '',
    ' Test Files  1 failed (1)',
    '      Tests  1 failed | 1 passed (2)',
  ].join('\n')],
  jest: ['npx', 'jest', [
    'FAIL src/app.test.js',
    '  ● app › renders heading',
    '',
    '    expect(received).toBe(expected) // Object.is equality',
    '',
    '    Expected: "Hello"',
    '    Received: "Goodbye"',
    '',
    '      12 |   expect(h1.textContent).toBe("Hello")',
    'Test Suites: 1 failed, 1 total',
    'Tests:       1 failed, 2 passed, 3 total',
  ].join('\n')],
  tsc: ['npx', 'tsc', '--noEmit', [
    'src/index.ts(3,7): error TS2322: Type \'string\' is not assignable to type \'number\'.',
    'src/util.ts(10,1): error TS2554: Expected 2 arguments, but got 1.',
    '',
    'Found 2 errors in 2 files.',
  ].join('\n')],
  nextBuild: ['npm run build', [
    'Failed to compile.',
    '',
    './app/page.tsx',
    'Type error: Type \'{ children: never[] }\' has no properties in common with type \'Props\'.',
    '',
    '   L6:5 export default function Page() {',
    '',
    '> Build failed because of webpack errors',
  ].join('\n')],
  eslint: ['npx', 'eslint', '.', [
    'C:\\repo\\src\\a.js',
    '  3:10  error  \'x\' is defined but never used          no-unused-vars',
    '  7:1   error  Missing semicolon                       semi',
    '',
    '✖ 2 problems (2 errors, 0 warnings)',
  ].join('\n')],
  pytest: ['pytest -q', [
    '============================= test session starts =============================',
    'collected 3 items',
    '',
    'test_calc.py F..',
    '',
    '================================== FAILURES ===================================',
    '_________________________________ test_add ____________________________________',
    '',
    '    def test_add():',
    '>       assert add(2, 2) == 5',
    'E       assert 4 == 5',
    '',
    '=========================== 1 failed, 2 passed in 0.03s =======================',
  ].join('\n')],
  ruff: ['ruff check .', [
    'src/a.py:10:5: E501 Line too long (95 > 88)',
    'src/b.py:3:1: F401 [*] `os` imported but unused',
    'Found 2 errors.',
    '[*] 1 fixable with the `--fix` option.',
  ].join('\n')],
  mypy: ['mypy src', [
    'a.py:3: error: Incompatible types in assignment (expression has type "str", variable has type "int")  [assignment]',
    'b.py:7: error: Function is missing a return type annotation  [no-untyped-def]',
    'Found 2 errors in 2 files (checked 4 source files)',
  ].join('\n')],
  cargo: ['cargo test', [
    'error[E0308]: mismatched types',
    ' --> src/main.rs:4:20',
    '  |',
    '4 |     let x: u32 = "hi";',
    '  |                  ^^^^ expected `u32`, found `&str`',
    '',
    'error: could not compile `demo` due to previous error',
  ].join('\n')],
  gotest: ['go test ./...', [
    '--- FAIL: TestAdd (0.00s)',
    '    add_test.go:12: Add(2, 2) = 4; want 5',
    'FAIL',
    'FAIL\texample.com/pkg\t0.003s',
    'FAIL',
  ].join('\n')],
  gradle: ['./gradlew test', [
    '> Task :app:test FAILED',
    '',
    'com.example.AppTest > addition FAILED',
    '    org.opentest4j.AssertionFailedError at AppTest.java:12',
    '',
    '1 test completed, 1 failed',
    '',
    'FAILURE: Build failed with an exception.',
    'BUILD FAILED',
  ].join('\n')],
  maven: ['mvn test', [
    '[ERROR] Tests run: 2, Failures: 1, Errors: 0, Skipped: 0, Time elapsed: 0.01 s <<< FAILURE! -- AppTest',
    '[ERROR]   AppTest.addition:12 expected:<5> but was:<4>',
    '[INFO] ------------------------------------------------------------------------',
    '[INFO] BUILD FAILURE',
    '[INFO] Total time:  2.3 s',
  ].join('\n')],
  dotnet: ['dotnet test', [
    '  Failed Example.Tests.Adds [34 ms]',
    '  Error Message:',
    '   Assert.Equal() Failure: Values differ',
    '  Expected: 5',
    '  Actual:   4',
    '  Stack Trace:',
    '     at Example.Tests.Adds() in C:\\p\\Tests.cs:line 12',
    '',
    'Failed! - Failed: 1, Passed: 2, Skipped: 0',
    'Build FAILED.',
  ].join('\n')],
  javac: ['javac Main.java', [
    'Main.java:4: error: incompatible types: String cannot be converted to int',
    '        int x = "hi";',
    '                ^',
    'Main.java:7: error: cannot find symbol',
    '  symbol:   variable y',
    '1 error',
  ].join('\n')],
  docker: ['docker build -t app .', [
    '#12 [builder 4/5] RUN npm ci',
    '#12 4.213 npm ERR! code E404',
    '#12 4.214 npm ERR! 404 Not Found - GET https://registry.npmjs.org/left-pad@99',
    '------',
    'failed to solve: process "/bin/sh -c npm ci" did not complete successfully: exit code: 1',
  ].join('\n')],
  k8s: ['kubectl get pods', [
    'Error from server (CrashLoopBackOff): pod "web-7d9f" crashed',
    'NAME        READY   STATUS             RESTARTS   AGE',
    'web-7d9f    0/1     CrashLoopBackOff   5          3m',
  ].join('\n')],
  terraform: ['terraform apply', [
    'Error: Unsupported argument',
    '',
    '  on main.tf line 12, in resource "aws_instance" "web":',
    '  12:   instance_tpye = "t3.micro"',
    '',
    'An argument named "instance_tpye" is not expected here.',
  ].join('\n')],
  pm: ['npm ci', [
    'npm ERR! code ERESOLVE',
    'npm ERR! ERESOLVE unable to resolve dependency tree',
    'npm ERR! While resolving: left-pad@99',
    'npm ERR!',
    'npm ERR! Fix the upstream dependency conflict, or retry with --legacy-peer-deps.',
  ].join('\n')],
  gha: ['gh run view --log-failed', [
    '::error title=Build failed::Compilation exited with code 1',
    '##[error]Process completed with exit code 1.',
  ].join('\n')],
  git: ['git merge feature/x', [
    'Auto-merging index.js',
    'CONFLICT (content): Merge conflict in index.js',
    'Automatic merge failed; fix conflicts and then commit the result.',
  ].join('\n')],
  listing: ['ls', '-R', 'src', [
    'src:',
    '  index.ts',
    '  lib:',
    '    util.ts',
    '    helpers.ts',
  ].join('\n')],
  search: ['rg', '-n', 'getUserById', [
    'src/api/handler.ts:12:  const user = await getUserById(id);',
    'src/api/handler.ts:48:  return getUserById(payload.userId);',
    'src/lib/repo.ts:7:  getUserById: (id) => db.users.get(id),',
  ].join('\n')],
  diff: ['git', 'diff', [
    'diff --git a/src/a.ts b/src/a.ts',
    'index 1111111..2222222 100644',
    '--- a/src/a.ts',
    '+++ b/src/a.ts',
    '@@ -1,6 +1,6 @@ export function a() {',
    '   const x = 1;',
    '-  return oldValue;',
    '+  return newValue;',
    ' }',
  ].join('\n')],
  status: ['git', 'status', [
    'On branch main',
    'Your branch is up to date with \'origin/main\'.',
    '',
    'Changes not staged for commit:',
    '  (use "git add <file>..." to update what will be committed)',
    '        modified:   src/a.ts',
    '        modified:   src/b.ts',
    '',
    'no changes added to commit (use "git add" and/or "git commit -a")',
  ].join('\n')],
  generic: ['make all', [
    'cc -O2 -c main.c',
    'main.c:12: error: expected \';\' before return',
    'make: *** [Makefile:8: main.o] Error 1',
  ].join('\n')],
};

function capture(name) {
  // Fixtures are [ ...argvTokens, outputLines ] and the argv token count varies
  // per tool (`['npx','vitest','run', lines]` vs `['pytest -q', lines]`).
  // Destructuring `[, output]` therefore captured index 1 — for the multi-token
  // fixtures that is the literal string 'vitest'/'tsc'/etc., so those golden
  // snapshots were recording the tool name instead of any real output. Always
  // take the LAST element, which is unambiguously the output.
  const fixture = FIXTURES[name];
  const output = fixture[fixture.length - 1];
  assert.ok(Array.isArray(output) || typeof output === 'string',
    `fixture for "${name}" must end with its output lines`);
  const results = [0, 1].map((exitCode) => {
    const r = filterOutput({ output, exitCode, parserName: name, maxLines: 60 });
    return { exitCode, parser: r.parser, rawChars: r.rawChars, emittedChars: r.emittedChars, output: r.output };
  });
  return { parserBehaviorVersion: P.PARSER_BEHAVIOR_VERSION, results };
}

test('semver harness covers every registered parser', () => {
  const names = P.listParsers();
  for (const n of names) {
    assert.ok(Object.prototype.hasOwnProperty.call(FIXTURES, n), `no semver fixture for parser "${n}" — add one to test/semver.test.js`);
  }
});

for (const name of P.listParsers()) {
  test(`golden snapshot: ${name}`, () => {
    const current = capture(name);
    const file = path.join(GOLDENS_DIR, `${name}.json`);
    if (UPDATE_GOLDENS) {
      fs.mkdirSync(GOLDENS_DIR, { recursive: true });
      fs.writeFileSync(file, JSON.stringify(current, null, 2) + '\n');
      assert.ok(true);
      return;
    }
    if (!fs.existsSync(file)) {
      assert.fail(`Missing golden ${file} — generate intentionally with UPDATE_GOLDENS=1 node --test test/semver.test.js (document why in the commit).`);
    }
    const golden = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (golden.parserBehaviorVersion !== P.PARSER_BEHAVIOR_VERSION) {
      assert.fail(
        `Golden for "${name}" was recorded against parserBehaviorVersion ${golden.parserBehaviorVersion}, current is ${P.PARSER_BEHAVIOR_VERSION}. ` +
        'If the change was intentional, regenerate with UPDATE_GOLDENS=1 (and document it); otherwise restore behavior.'
      );
    }
    try {
      assert.deepStrictEqual(current.results, golden.results);
    } catch (err) {
      assert.fail(
        `Parser "${name}" output changed under UNCHANGED parserBehaviorVersion ${P.PARSER_BEHAVIOR_VERSION}.\n` +
        'Either bump PARSER_BEHAVIOR_VERSION in src/parsers/index.js (behavioral semver), or, if this reflects an intentional change already covered by a version bump elsewhere, regenerate consciously with UPDATE_GOLDENS=1.\n' +
        err.message
      );
    }
  });
}
