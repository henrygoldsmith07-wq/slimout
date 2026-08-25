'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { detectAgents, planInit } = require('../src/integrations');

function sandboxHome(withDirs = []) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'slimout-detect-'));
  for (const d of withDirs) fs.mkdirSync(path.join(home, d), { recursive: true });
  return home;
}

test('detectAgents probes well-known config directories', () => {
  const home = sandboxHome(['.claude', '.codex']);
  const d = detectAgents({ home, cwd: home });
  const byId = Object.fromEntries(d.map((x) => [x.id, x]));
  assert.equal(byId.claude.detected, true);
  assert.equal(byId.codex.detected, true);
  assert.equal(byId.opencode.detected, false);
  assert.equal(byId.cursor.detected, false);
});

test('detectAgents finds project-level .opencode/.cursor', () => {
  const cwd = sandboxHome(['.opencode']);
  const home = sandboxHome();
  const d = detectAgents({ home, cwd });
  assert.equal(d.find((x) => x.id === 'opencode').detected, true);
});

test('detectAgents falls back to PATH lookup', () => {
  const fakeBin = fs.mkdtempSync(path.join(os.tmpdir(), 'slimout-bin-'));
  const binName = process.platform === 'win32' ? 'cursor.cmd' : 'cursor';
  fs.writeFileSync(path.join(fakeBin, binName), '');
  const d = detectAgents({
    home: sandboxHome(),
    cwd: fakeBin,
    PATH: fakeBin,
    pathDelimiter: path.delimiter,
  });
  assert.equal(d.find((x) => x.id === 'cursor').detected, true);
});

// --- planInit decision core ------------------------------------------------------

const ALL = [
  { id: 'claude', label: 'Claude Code', detected: true },
  { id: 'opencode', label: 'OpenCode', detected: false },
];

test('planInit prompts on a TTY without --yes', () => {
  const p = planInit({ detections: ALL, tty: true });
  assert.equal(p.action, 'prompt');
  assert.deepEqual(p.agents, ['claude']);
  assert.equal(p.scope, 'global'); // hooks belong where the agent runs
});

test('planInit requires explicit --yes outside a TTY', () => {
  const p = planInit({ detections: ALL, tty: false });
  assert.equal(p.action, 'confirm-required');
  assert.equal(planInit({ detections: ALL, yes: true, tty: false }).action, 'install');
});

test('planInit honours --project scoping and agent overrides', () => {
  const p = planInit({ detections: ALL, yes: true, project: true });
  assert.equal(p.scope, 'project');
  const o = planInit({ detections: ALL, agentsOverride: ['cursor'] });
  assert.equal(o.action, 'install');
  assert.deepEqual(o.agents, ['cursor']);
});

test('planInit reports none-detected cleanly', () => {
  const p = planInit({ detections: [{ id: 'claude', detected: false }], tty: true });
  assert.equal(p.action, 'none-detected');
});
