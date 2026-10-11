'use strict';

// Tests for the slimout ai boundary (src/ask.js) + the dead-code-to-real wiring.
//
// The live-model path requires provider credentials + network, so these tests
// pin ONLY the contract that is safe and deterministic offline:
//   - no credentials configured -> ask() resolves to a skipped result (never reject)
//   - pickModel() tier selection among mock/small/medium/frontier
//   - inspect() reports provider availability and the default model
//   - empty prompt is rejected
//   - the CLI subcommand routes --list / prompt / skip and passes flags through
//
// A live provider call is exercised only when env keys are present (see the
// "live mode" test, which is auto-skipped otherwise).

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('child_process');
const path = require('path');

const { ask, inspect, pickModel, resolveTier, DEFAULT_TIER } = require('../src/ask');

// Save and clear a fixed set of provider-related env vars for the test scope.
// Tests here assert offline/no-key behaviour, so removing the keys is enough;
// we restore whatever was present (including undefined) on teardown.
const PROVIDER_ENV = [
  'NVAPI_API_KEY', 'NVIDIA_API_KEY', 'OPENROUTER_API_KEY', 'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY',
  'GOOGLE_GENERATIVE_AI_API_KEY', 'SLIMOUT_AI_MODEL', 'SLIMOUT_AI_TIER',
];
function withCleanEnv(t) {
  const saved = {};
  for (const k of PROVIDER_ENV) { saved[k] = process.env[k]; delete process.env[k]; }
  t.after(() => {
    for (const k of PROVIDER_ENV) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });
}

test('resolveTier maps level aliases to tiers', () => {
  assert.equal(resolveTier('small'), 'small');
  assert.equal(resolveTier('medium'), 'medium');
  assert.equal(resolveTier('frontier'), 'frontier');
  assert.equal(resolveTier('safe'), 'small');
  assert.equal(resolveTier('balanced'), 'small');
  assert.equal(resolveTier('aggressive'), 'medium');
  assert.equal(resolveTier('maximum'), 'medium');
  assert.equal(resolveTier(undefined), DEFAULT_TIER);
  assert.equal(resolveTier('nonsense'), DEFAULT_TIER);
});

test('DEFAULT_TIER is small (cheapest by default)', () => {
  assert.equal(DEFAULT_TIER, 'small');
});

test('pickModel with no keys configured returns a mock/small model', () => {
  const m = pickModel({});
  assert.equal(m.provider, 'mock');
  assert.equal(m.tier, 'small');
});

test('pickModel honors an explicit model id even if not in the live registry', () => {
  const m = pickModel({ model: 'claude-3-7-sonnet-20250219' });
  assert.equal(m.id, 'claude-3-7-sonnet-20250219');
});

test('pickModel honors an explicit tier', () => {
  const m = pickModel({ tier: 'frontier' });
  assert.equal(m.tier, 'frontier');
});

test('inspect() with no keys reports no provider configured and a mock default', (t) => {
  withCleanEnv(t);
  const info = inspect();
  assert.equal(info.anyConfigured, false);
  assert.deepEqual(info.providers, ['mock']);
  assert.equal(info.defaultModel.id, 'mock');
  assert.equal(info.defaultModel.provider, 'mock');
  assert.ok(info.envHints.nvidia, 'env hints cover at least nvidia');
});

test('ask() with no keys resolves (never rejects) to a skipped result with an actionable reason', async (t) => {
  withCleanEnv(t);
  const res = await ask('hi', {});
  assert.equal(res.skipped, true);
  assert.equal(res.provider, 'mock');
  assert.equal(res.model, 'mock');
  assert.ok(/configure|set/i.test(res.reason || ''), 'reason tells the user how to enable a provider');
});

test('ask() rejects an empty prompt without calling a provider', async (t) => {
  withCleanEnv(t);
  const res = await ask('', {});
  assert.equal(res.skipped, true);
  assert.equal(res.skippedReason, 'empty_prompt');
});

test('ask() with SLIMOUT_AI_MODEL pointing at a registered provider tries that provider (skipped when key missing)', async (t) => {
  withCleanEnv(t);
  process.env.SLIMOUT_AI_MODEL = 'google/gemma-4-31b-it:free';
  const res = await ask('hello', {});
  assert.equal(res.skipped, true);
  assert.equal(res.provider, 'openrouter');
  assert.match(res.reason || '', /OPENROUTER_API_KEY/);
});

// CLI routing tests — these exercise the real bin/slimout.js dispatch.
function bin(args) {
  const r = spawnSync(process.execPath, [path.join(__dirname, '..', 'bin', 'slimout.js'), ...args], {
    encoding: 'utf8',
    env: { ...process.env, NVAPI_API_KEY: undefined, NVIDIA_API_KEY: undefined, OPENROUTER_API_KEY: undefined, OPENAI_API_KEY: undefined, ANTHROPIC_API_KEY: undefined, GEMINI_API_KEY: undefined, GOOGLE_API_KEY: undefined, GOOGLE_GENERATIVE_AI_API_KEY: undefined, SLIMOUT_AI_MODEL: undefined, SLIMOUT_AI_TIER: undefined },
    timeout: 15000,
  });
  return { stdout: r.stdout || '', stderr: r.stderr || '', status: r.status, error: r.error };
}

test('CLI: slimout ai --list reports no provider configured', () => {
  const r = bin(['ai', '--list']);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /configured providers/);
  assert.match(r.stdout, /none \(mock\)/);
  assert.match(r.stdout, /NVAPI_API_KEY/);
});

test('CLI: slimout ai --list --json returns structured config', () => {
  const r = bin(['ai', '--list', '--json']);
  assert.equal(r.status, 0);
  const parsed = JSON.parse(r.stdout);
  assert.equal(parsed.anyConfigured, false);
  assert.equal(parsed.defaultModel.provider, 'mock');
});

test('CLI: slimout ai "hi" (no keys) fails open with a clear message and exit 0', () => {
  const r = bin(['ai', 'hi']);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /No model provider credentials configured/);
  assert.match(r.stdout, /NVAPI_API_KEY/);
});

test('CLI: slimout ai --json "hi" (no keys) emits a structured skipped result and exit 0', () => {
  const r = bin(['ai', '--json', 'hi']);
  assert.equal(r.status, 0);
  const parsed = JSON.parse(r.stdout);
  assert.equal(parsed.skipped, true);
  assert.equal(parsed.provider, 'mock');
  assert.match(parsed.reason, /credentials/);
});

test('CLI: slimout ai with no prompt exits non-zero with a usage message', () => {
  const r = bin(['ai']);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /provide a prompt/);
});

// Live mode: only when at least one provider key is set in the environment.
// This is NOT a mock — it calls the real provider lane with a real (short)
// prompt. Skipped (not failed) when credentials are absent.
const hasLiveKey = Boolean(
  process.env.NVAPI_API_KEY || process.env.NVIDIA_API_KEY ||
  process.env.OPENROUTER_API_KEY || process.env.OPENAI_API_KEY ||
  process.env.ANTHROPIC_API_KEY || process.env.GEMINI_API_KEY ||
  process.env.GOOGLE_API_KEY || process.env.GOOGLE_GENERATIVE_AI_API_KEY
);
test('live mode: ask() through a configured provider returns non-skipped text', { skip: !hasLiveKey }, async () => {
  const res = await ask('Say only the word hello', { maxTokens: 8, temperature: 0 });
  assert.equal(res.skipped, false);
  assert.equal(typeof res.text, 'string');
  assert.ok(res.text.length > 0);
});
