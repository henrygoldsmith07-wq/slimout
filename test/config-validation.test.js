'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  loadConfig,
  validateConfigObject,
  sanitizeConfigObject,
  DEFAULTS,
} = require('../src/config');

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'slimout-config-validation-'));
}

test('validateConfigObject reports semantic errors with precise field names', () => {
  const errors = validateConfigObject({
    aggressiveness: 'warp-speed',
    contextWindow: 99,
    truncate: { headLines: -1, maxChars: 'many' },
    rawFallback: { minConfidence: 2 },
    classifierDev: { enabled: 'yes', timeoutMs: 0 },
    plugins: './plugin.js',
    preservation: [{ pattern: 42 }],
  });

  assert.ok(errors.some((e) => e.startsWith('aggressiveness ')));
  assert.ok(errors.some((e) => e.startsWith('contextWindow ')));
  assert.ok(errors.some((e) => e.startsWith('truncate.headLines ')));
  assert.ok(errors.some((e) => e.startsWith('truncate.maxChars ')));
  assert.ok(errors.some((e) => e.startsWith('rawFallback.minConfidence ')));
  assert.ok(errors.some((e) => e.startsWith('classifierDev.enabled ')));
  assert.ok(errors.some((e) => e.startsWith('plugins ')));
  assert.ok(errors.some((e) => e.startsWith('preservation[0].pattern ')));
});

test('preservation regex validation catches malformed patterns and flags', () => {
  const patternErrors = validateConfigObject({
    preservation: [{ pattern: '([unclosed', flags: 'i' }],
  });
  assert.ok(patternErrors.some((e) => /preservation\[0\] invalid regex/.test(e)));

  const flagErrors = validateConfigObject({
    preservation: [{ pattern: '^KEEP:', flags: 'iz' }],
  });
  assert.ok(flagErrors.some((e) => /preservation\[0\] invalid regex/.test(e)));

  const clean = sanitizeConfigObject({
    preservation: [
      { pattern: '^KEEP:', flags: 'gi' },
      { pattern: '([broken', flags: 'i' },
    ],
  });
  assert.equal(clean.preservation.length, 1);
  assert.equal(clean.preservation[0].pattern, '^KEEP:');
});

test('sanitizeConfigObject removes only invalid known values and preserves unknown extension fields', () => {
  const clean = sanitizeConfigObject({
    aggressiveness: 'not-real',
    truncate: { headLines: -3, tailLines: 7, extensionOption: 'keep' },
    parsers: {
      vitest: { maxLines: 0, futureOption: true },
      custom: { maxLines: 45, mode: 'x' },
    },
    structural: { json: true, diff: 'yes' },
    plugins: ['a.js'],
    extensionNamespace: { enabled: true },
  });

  assert.equal(clean.aggressiveness, undefined);
  assert.equal(clean.truncate.headLines, undefined);
  assert.equal(clean.truncate.tailLines, 7);
  assert.equal(clean.truncate.extensionOption, 'keep');
  assert.equal(clean.parsers.vitest.maxLines, undefined);
  assert.equal(clean.parsers.vitest.futureOption, true);
  assert.equal(clean.parsers.custom.maxLines, 45);
  assert.deepEqual(clean.structural, { json: true });
  assert.deepEqual(clean.plugins, ['a.js']);
  assert.deepEqual(clean.extensionNamespace, { enabled: true });
});

test('safe and maximum config aliases apply the same policies as conservative and aggressive', () => {
  const safeDir = tempDir();
  fs.mkdirSync(path.join(safeDir, '.slimout'));
  fs.writeFileSync(path.join(safeDir, '.slimout', 'config.json'), JSON.stringify({ aggressiveness: 'safe' }));
  const safe = loadConfig(safeDir).config;
  assert.equal(safe.aggressiveness, 'conservative');
  assert.ok(safe.truncate.headLines >= 30);
  assert.ok(safe.truncate.tailLines >= 10);

  const maxDir = tempDir();
  fs.mkdirSync(path.join(maxDir, '.slimout'));
  fs.writeFileSync(path.join(maxDir, '.slimout', 'config.json'), JSON.stringify({ aggressiveness: 'maximum' }));
  const maximum = loadConfig(maxDir).config;
  assert.equal(maximum.aggressiveness, 'aggressive');
  assert.ok(maximum.truncate.headLines <= 12);
  assert.ok(maximum.truncate.tailLines <= 3);
});

test('safe and maximum environment aliases are canonicalized before policy application', () => {
  const cwd = tempDir();
  const previous = process.env.SLIMOUT_AGGRESSIVENESS;
  try {
    process.env.SLIMOUT_AGGRESSIVENESS = 'safe';
    const safe = loadConfig(cwd).config;
    assert.equal(safe.aggressiveness, 'conservative');
    assert.ok(safe.truncate.headLines >= 30);

    process.env.SLIMOUT_AGGRESSIVENESS = 'maximum';
    const maximum = loadConfig(cwd).config;
    assert.equal(maximum.aggressiveness, 'aggressive');
    assert.ok(maximum.truncate.headLines <= 12);
  } finally {
    if (previous == null) delete process.env.SLIMOUT_AGGRESSIVENESS;
    else process.env.SLIMOUT_AGGRESSIVENESS = previous;
  }
});

test('loadConfig fails open to safe defaults for malformed semantic values', () => {
  const cwd = tempDir();
  fs.mkdirSync(path.join(cwd, '.slimout'));
  fs.writeFileSync(path.join(cwd, '.slimout', 'config.json'), JSON.stringify({
    aggressiveness: 'warp-speed',
    contextWindow: 99,
    truncate: { headLines: -4, maxChars: 'huge' },
    rawFallback: { minConfidence: 5 },
    plugins: 'plugin.js',
  }));

  const origWrite = process.stderr.write;
  let warning = '';
  process.stderr.write = (chunk) => {
    warning += String(chunk);
    return true;
  };
  let loaded;
  try {
    loaded = loadConfig(cwd).config;
  } finally {
    process.stderr.write = origWrite;
  }

  assert.equal(loaded.aggressiveness, DEFAULTS.aggressiveness);
  assert.equal(loaded.contextWindow, DEFAULTS.contextWindow);
  assert.equal(loaded.truncate.headLines, DEFAULTS.truncate.headLines);
  assert.equal(loaded.truncate.maxChars, DEFAULTS.truncate.maxChars);
  assert.equal(loaded.rawFallback.minConfidence, DEFAULTS.rawFallback.minConfidence);
  assert.deepEqual(loaded.plugins, DEFAULTS.plugins);
  assert.match(warning, /ignoring invalid config value/);
});
