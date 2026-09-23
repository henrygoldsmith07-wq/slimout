'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { completionScript, BASH, ZSH, FISH } = require('../src/completion');

test('completion scripts expose current top-level commands', () => {
  for (const script of [BASH, ZSH, FISH]) {
    for (const command of ['err', 'gain', 'init', 'doctor', 'preview', 'version', 'completion']) {
      assert.match(script, new RegExp(`\\b${command}\\b`), `${command} missing from completion`);
    }
  }
});

test('completion scripts expose current measured-risk tiers', () => {
  for (const script of [BASH, ZSH, FISH]) {
    for (const tier of ['safe', 'balanced', 'maximum']) {
      assert.match(script, new RegExp(`--${tier}\\b|\\b${tier}\\b`), `${tier} missing from completion`);
    }
  }
  assert.match(BASH, /adaptive/);
});

test('bash completion includes integration-management flags', () => {
  for (const flag of ['--agents=', '--project', '--yes', '--show', '--uninstall', '--legacy']) {
    assert.ok(BASH.includes(flag), `${flag} missing from bash init completion`);
  }
});

test('completionScript rejects unsupported shells without throwing', () => {
  assert.equal(completionScript('bash'), BASH);
  assert.equal(completionScript('zsh'), ZSH);
  assert.equal(completionScript('fish'), FISH);
  assert.equal(completionScript('powershell'), null);
});
