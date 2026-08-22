'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { PARSERS, pickParser } = require('../src/parsers');

const DOTNET = PARSERS.dotnet;

// --- Detection: argv fast paths -------------------------------------------
test('dotnet detection: dotnet build/test via argv', () => {
  assert.equal(pickParser(['dotnet', 'build']), DOTNET);
  assert.equal(pickParser(['dotnet', 'test', '--logger', 'console']), DOTNET);
});

test('dotnet detection: msbuild.exe Windows invocation via argv', () => {
  const r = pickParser([
    'C:\\Program Files\\Microsoft Visual Studio\\2022\\Community\\MSBuild\\Current\\Bin\\MSBuild.exe',
    'MyApp.sln',
  ]);
  assert.equal(r, DOTNET);
});

test('dotnet detection: vstest console runner via argv', () => {
  const r = pickParser([
    'C:\\Program Files (x86)\\Microsoft Visual Studio\\2019\\Enterprise\\Common7\\IDE\\Extensions\\TestPlatform\\vstest.console.exe',
    'tests.dll',
  ]);
  assert.equal(r, DOTNET);
});

// --- Detection: output sniffing --------------------------------------------
test('dotnet sniffing: each output signature routes to dotnet with generic argv', () => {
  const sigs = [
    'App.cs(10,5): error CS0103: The name \'x\' does not exist',
    'error CS1002: ; expected',
    'Web.csproj(4,6): error MSB4025: The project file could not be loaded',
    'Build FAILED.',
    '45%|█████████▌              | 9/20 [00:02<00:03]',
    'Failed! - Failed: 2, Passed: 8, Skipped: 0, Total: 10',
  ];
  for (const sig of sigs) {
    assert.equal(pickParser(['bash', '-c', './ci.sh'], sig), DOTNET, `sniff failed for: ${sig}`);
  }
});

test('dotnet sniffing: tsc errors still route to tsc (no hijack)', () => {
  assert.equal(pickParser([], 'src/a.ts:5:20 - error TS2322: Type mismatch').name, 'tsc');
});

test('dotnet sniffing: gradle argv beats Build FAILED. sniff; bare sniff goes dotnet', () => {
  assert.equal(pickParser(['./gradlew', 'test'], 'BUILD FAILED'), PARSERS.gradle);
  assert.equal(pickParser(['make'], 'Build FAILED.'), DOTNET);
});

// --- Failure retention ------------------------------------------------------
const XUNIT_FAIL_OUTPUT = [
  '  Determining projects to restore...',
  '  MyApp -> C:\\src\\MyApp\\bin\\Debug\\net8.0\\MyApp.dll',
  '  Failed MyApp.Tests.UserServiceTests.GetUser [12 ms]',
  '  Error Message:',
  '   Assert.Equal() Failure: Values differ',
  '  Expected: 2',
  '  Actual:   1',
  '  Stack Trace:',
  '     at System.ThrowHelper.ThrowArgumentOutOfRange()',
  '     at System.Collections.Generic.List`1.get_Item(Int32 index)',
  '     at MyApp.Services.UserService.GetUser(String id) in C:\\src\\UserService.cs:line 42',
  '     at MyApp.Tests.UserServiceTests.GetUser() in C:\\src\\UserServiceTests.cs:line 15',
  'Failed! - Failed: 1, Passed: 4, Skipped: 0, Total: 5, Duration: 213 ms',
].join('\n');

test('dotnet failure: keeps file(line,col) diagnostics with CS codes', () => {
  const output = [
    'Program.cs(12,34): error CS1002: ; expected [C:\\src\\App\\App.csproj]',
    'Utils.fs(3,1): warning FS0044: deprecated',
    'Build FAILED.',
    '',
    '    1 Warning(s)',
    '    1 Error(s)',
  ].join('\n');
  const { emitted } = DOTNET.filter(output, 1);
  assert.ok(emitted.includes('Program.cs(12,34)'), 'lost file(line,col)');
  assert.ok(emitted.includes('error CS1002'), 'lost CS code');
  assert.ok(emitted.includes('warning FS0044'), 'lost warning diagnostic');
  assert.ok(emitted.includes('Build FAILED.'), 'lost build status');
  assert.ok(emitted.includes('1 Error(s)'), 'lost error count');
});

test('dotnet failure: keeps MSBuild MSB error codes', () => {
  const output = [
    'C:\\src\\App\\App.csproj(4,6): error MSB4025: The project file could not be loaded.',
    'Build FAILED.',
  ].join('\n');
  const { emitted } = DOTNET.filter(output, 1);
  assert.ok(emitted.includes('error MSB4025'));
});

test('dotnet failure: keeps test summary, assertions and USER frames; collapses System frames', () => {
  const { emitted, lines } = DOTNET.filter(XUNIT_FAIL_OUTPUT, 1);
  assert.ok(emitted.includes('Failed MyApp.Tests.UserServiceTests.GetUser'), 'lost failing test case');
  assert.ok(emitted.includes('Assert.Equal() Failure'), 'lost assertion message');
  assert.ok(emitted.includes('Expected: 2'), 'lost expected value');
  assert.ok(emitted.includes('Actual:   1'), 'lost actual value');
  assert.ok(
    /… \d+ framework frame\(s\) omitted …/.test(emitted),
    'System frames were not count-collapsed'
  );
  assert.ok(!/\bat System\./.test(emitted), 'raw System frame leaked through');
  assert.ok(
    emitted.includes('at MyApp.Services.UserService.GetUser(String id) in C:\\src\\UserService.cs:line 42'),
    'lost user frame'
  );
  assert.ok(
    emitted.includes('at MyApp.Tests.UserServiceTests.GetUser() in C:\\src\\UserServiceTests.cs:line 15'),
    'lost last user frame'
  );
  assert.ok(emitted.includes('Failed! - Failed: 1, Passed: 4'), 'lost test summary');
  assert.ok(lines < XUNIT_FAIL_OUTPUT.split('\n').length + 3);
});

test('dotnet failure: NUnit/VSTEST-style overall-result summary kept', () => {
  const output = [
    'Test Run Summary',
    '  Overall result: Failed',
    'Failed! - Failed: 3, Passed: 10, Skipped: 1, Total: 14, Duration: 1s',
  ].join('\n');
  const { emitted } = DOTNET.filter(output, 1);
  assert.ok(emitted.includes('Failed! - Failed: 3, Passed: 10'));
});

// --- Success -----------------------------------------------------------------
test('dotnet success: Build succeeded collapses to one line', () => {
  const res = DOTNET.filter('Build succeeded.\r\n    0 Warning(s)\r\n    0 Error(s)\r\n', 0);
  assert.equal(res.lines, 1);
  assert.ok(res.emitted.includes('Build succeeded.'));
});

test('dotnet success: passing test run summarizes from the result line', () => {
  const res = DOTNET.filter('Passed! - Failed: 0, Passed: 12, Skipped: 1, Total: 13, Duration: 98 ms', 0);
  assert.equal(res.lines, 1);
  assert.ok(res.emitted.includes('Passed! - Failed: 0, Passed: 12'));
});

test('dotnet success: unknown clean output synthesizes a one-liner', () => {
  const res = DOTNET.filter('step 1 ok\nstep 2 ok\nstep 3 ok', 0);
  assert.equal(res.lines, 1);
  assert.match(res.emitted, /✓ dotnet/);
});

// --- Robustness ---------------------------------------------------------------
test('dotnet: CRLF-safe — no \\r leaks into emitted diagnostics', () => {
  const crlf = [
    'Program.cs(12,34): error CS1002: ; expected',
    'Build FAILED.',
    '    1 Error(s)',
  ].join('\r\n');
  const { emitted } = DOTNET.filter(crlf, 1);
  assert.ok(!emitted.includes('\r'), 'CR leaked into emitted output');
  assert.ok(emitted.includes('error CS1002'));
});

test('dotnet: exports name/rules/filter/MAX_LINES like sibling parsers', () => {
  assert.equal(DOTNET.name, 'dotnet');
  assert.ok(Array.isArray(DOTNET.rules) && DOTNET.rules.length >= 4);
  assert.equal(typeof DOTNET.filter, 'function');
  assert.ok(Number.isInteger(DOTNET.MAX_LINES) && DOTNET.MAX_LINES >= 40);
});
