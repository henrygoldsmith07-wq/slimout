'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { loadPlugins } = require('../src/plugins');

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'slimout-plugin-security-'));
}

test('config-listed executable plugins do not load without explicit opt-in', () => {
  const cwd = tempDir();
  const sentinel = path.join(cwd, 'executed.txt');
  const pluginPath = path.join(cwd, 'plugin.js');
  fs.writeFileSync(pluginPath, [
    "'use strict';",
    `require('fs').writeFileSync(${JSON.stringify(sentinel)}, 'executed');`,
    "module.exports = { name: 'sentinel', filter: (output) => ({ emitted: output }) };",
    '',
  ].join('\n'));

  const prev = process.env.SLIMOUT_ALLOW_PLUGINS;
  delete process.env.SLIMOUT_ALLOW_PLUGINS;
  try {
    const plugins = loadPlugins(cwd, { plugins: ['./plugin.js'] });
    assert.deepEqual(plugins, []);
    assert.equal(fs.existsSync(sentinel), false, 'plugin module must not execute by default');
  } finally {
    if (prev == null) delete process.env.SLIMOUT_ALLOW_PLUGINS;
    else process.env.SLIMOUT_ALLOW_PLUGINS = prev;
  }
});

test('explicit plugin opt-in enables configured plugins', () => {
  const cwd = tempDir();
  const sentinel = path.join(cwd, 'executed.txt');
  fs.writeFileSync(path.join(cwd, 'plugin.js'), [
    "'use strict';",
    `require('fs').writeFileSync(${JSON.stringify(sentinel)}, 'executed');`,
    "module.exports = { name: 'sentinel', filter: (output) => ({ emitted: output }) };",
    '',
  ].join('\n'));

  const prev = process.env.SLIMOUT_ALLOW_PLUGINS;
  process.env.SLIMOUT_ALLOW_PLUGINS = '1';
  try {
    const plugins = loadPlugins(cwd, { plugins: ['./plugin.js'] });
    assert.equal(plugins.length, 1);
    assert.equal(plugins[0].name, 'sentinel');
    assert.equal(fs.readFileSync(sentinel, 'utf8'), 'executed');
  } finally {
    if (prev == null) delete process.env.SLIMOUT_ALLOW_PLUGINS;
    else process.env.SLIMOUT_ALLOW_PLUGINS = prev;
  }
});
