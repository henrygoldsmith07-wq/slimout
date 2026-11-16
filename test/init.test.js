'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { init, MARKER } = require('../src/init');

const { tempDir: mkTemp } = require('./helpers/tempdir');

const tempDir = () => mkTemp('slimout-init-test-');

test('init creates .slimout dir and appends instructions to a fresh CLAUDE.md', () => {
  const cwd = tempDir();

  init(cwd);

  assert.ok(fs.existsSync(path.join(cwd, '.slimout')));
  const content = fs.readFileSync(path.join(cwd, 'CLAUDE.md'), 'utf8');
  assert.ok(content.includes(MARKER));
  assert.ok(content.includes('slimout err'));
});

test('init preserves existing CLAUDE.md content and is idempotent', () => {
  const cwd = tempDir();
  fs.writeFileSync(path.join(cwd, 'CLAUDE.md'), '# Existing rules\n\n- do not break prod\n');

  init(cwd);
  const afterFirst = fs.readFileSync(path.join(cwd, 'CLAUDE.md'), 'utf8');
  init(cwd);
  const afterSecond = fs.readFileSync(path.join(cwd, 'CLAUDE.md'), 'utf8');

  assert.ok(afterFirst.includes('do not break prod'));
  assert.equal(afterFirst, afterSecond);
});

test('init preserves an existing AGENTS.md and is idempotent', () => {
  const cwd = tempDir();
  fs.writeFileSync(path.join(cwd, 'AGENTS.md'), '# Existing agents\n\n- keep this rule\n');

  init(cwd);
  const first = fs.readFileSync(path.join(cwd, 'AGENTS.md'), 'utf8');
  init(cwd);
  const second = fs.readFileSync(path.join(cwd, 'AGENTS.md'), 'utf8');

  assert.ok(first.includes('keep this rule'));
  assert.ok(first.includes(MARKER));
  assert.equal(first, second);
});

test('init does not duplicate an annotated .gitignore rule', () => {
  const cwd = tempDir();
  fs.writeFileSync(path.join(cwd, '.gitignore'), '# local\n.slimout/  # recovery + raw logs\n');
  init(cwd);
  const after = fs.readFileSync(path.join(cwd, '.gitignore'), 'utf8');
  assert.equal(after.split('\n').filter((l) => l.includes('.slimout/')).length, 1);
});

test('init completes other integrations when CLAUDE.md is already marked', () => {
  const cwd = tempDir();
  fs.writeFileSync(path.join(cwd, 'CLAUDE.md'), `# Existing\n\n${MARKER}\n`);

  init(cwd);

  assert.ok(fs.readFileSync(path.join(cwd, 'AGENTS.md'), 'utf8').includes(MARKER));
  assert.ok(fs.existsSync(path.join(cwd, '.codex', 'config.toml')));
  assert.ok(fs.existsSync(path.join(cwd, '.opencode', 'instructions.md')));
});
