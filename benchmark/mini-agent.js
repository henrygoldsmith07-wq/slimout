'use strict';

/**
 * slimout-mini: a dependency-free terminal coding agent used as the `slimout-mini`
 * framework in external-eval. Drives providers.callModel (OpenRouter etc.)
 * through a run_command / submit loop inside a real workspace directory.
 *
 * THE EXPERIMENT: identical prompts/settings both arms — RAW sees full tool
 * output (window-capped), SLIMOUT sees output routed through the slimout pipeline
 * (filter -> structural -> redact). All metrics recorded per turn.
 *
 * Usage (library): runMiniAgent({task, workspace, arm, model, maxTurns})
 */

const { execSync } = require('child_process');
const path = require('path');

const RAW_WINDOW_CHARS = 60000; // hard context cap for the RAW arm only

// Fixed sampling config for BOTH arms — pinned into run records as modelConfig
// so a study can prove the two arms were sampled identically.
const MINI_AGENT_TEMPERATURE = 0;
const MINI_AGENT_MAX_TOKENS = 1500;

function sh(cmd, cwd, timeoutMs = 120000) {
  try {
    const out = execSync(cmd, {
      cwd,
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: 1024 * 1024 * 32,
      shell: process.platform === 'win32' ? 'cmd.exe' : '/bin/bash',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { code: 0, output: out || '' };
  } catch (e) {
    return { code: e.status == null ? 127 : e.status, output: (e.stdout || '') + (e.stderr || String(e.message)) };
  }
}

function slimoutFilter(output, argvHint) {
  const api = require('../src/api');
  // Adaptive: the SLIMOUT arm gets the same confidence-ladder pipeline the CLI
  // ships — per-call strength from learned thresholds, passthrough when the
  // evidence says filtering is unsafe.
  const r = api.filterOutput({ output, exitCode: 1, argv: argvHint, level: 'adaptive' });
  return { output: r.output, omissions: r.omissions || [], recovery: r.recovery || null };
}

// Token accounting for the Effective Context Reduction metric
// (benchmark/study-metrics.js). chars/4 unless the tokenizer is loaded.
let _countTokens = null;
function tokCount(s) {
  if (_countTokens === null) {
    try { _countTokens = require('../src/tokens').countTokens; }
    catch { _countTokens = (x) => Math.round(String(x).length / 4); }
  }
  return _countTokens(s);
}

// A recovery request: {"expand": "ref"} or {"command": "slimout expand <ref> ..."}
function extractExpand(action) {
  if (!action || typeof action !== 'object') return null;
  if (typeof action.expand === 'string' && action.expand.trim()) return { ref: action.expand.trim(), lines: null };
  const cmd = typeof action.command === 'string' ? action.command.trim() : '';
  const m = /^slimout\s+expand\s+(\S+)(?:\s+--lines\s+(\d+:\d+))?/.exec(cmd);
  if (m) return { ref: m[1], lines: m[2] || null };
  return null;
}

const os = require('os');

const SYSTEM = (maxTurns) => `You are a precise terminal coding agent working inside a scratch workspace on ${os.platform()} (${os.type()}).
Goal: locate the root cause of the reported issue and produce the minimal fix.
Shell notes:
- ${process.platform === 'win32'
    ? 'Windows host: use `dir`, `findstr /s /n "..." *`, `type`, `git grep`, `python -c` — NOT grep/ls/sed.'
    : 'POSIX host: grep/ls/sed are available.'}
- Inspect before editing; keep edits minimal and targeted.
Rules:
- You have a HARD budget of ${maxTurns} shell actions. Inspect briefly (2-3 commands),
  decide, then SUBMIT. Submitting on time matters more than exhaustive search.
- Reply with STRICT JSON only, nothing else: {"thought": "<=15 words", "command": "<one shell line>"} to act,
  or {"submit": true, "explanation": "<=40 words", "rootCause": "<=25 words", "fix": "<=25 words"} when solved.
- Never use interactive editors.`;

function extractAction(text) {
  const s = String(text);
  // Try fenced blocks first, then any balanced-looking object with an action key.
  const candidates = [];
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fence) candidates.push(fence[1]);
  let i = s.indexOf('{');
  while (i !== -1) {
    let depth = 0;
    for (let j = i; j < s.length; j++) {
      if (s[j] === '{') depth++;
      else if (s[j] === '}') { depth--; if (!depth) { candidates.push(s.slice(i, j + 1)); break; } }
    }
    i = s.indexOf('{', i + 1);
  }
  for (const c of candidates) {
    try {
      const o = JSON.parse(c);
      if (o && (typeof o.command === 'string' || o.submit)) return o;
    } catch {}
  }
  return null;
}

function buildUserTurn(task, history, windowCap) {
  const lines = [`ISSUE (repo ${task.repo}):\n${task.prompt.slice(0, 4000)}`];
  for (const h of history) {
    const body = h.output.length > windowCap ? h.output.slice(0, windowCap) + '\n… [output truncated]' : h.output;
    lines.push(`$ ${h.command}\n(exit ${h.code})\n${body}`);
  }
  lines.push('Respond with the next strict-JSON action.');
  return lines.join('\n\n');
}
async function runMiniAgent(opts) {
  const {
    task,
    workspace,
    arm = 'raw',                 // 'raw' | 'slimout'
    model,
    maxTurns = 10,
    argvHint = [],
  } = opts;
  void path;
  const started = Date.now();
  const { callModel } = require('../src/providers');
  const history = [];
  let inputTokens = 0;
  let outputTokens = 0;
  // Recovery accounting (heuristic, flagged estimated): input+output tokens
  // spent on every turn AFTER the first retry. Retries are the visible cost of
  // the agent thrashing — unparseable replies, repeated commands, empty
  // actions. The first retrying turn itself is NOT counted; its successors are.
  let recoveryTokens = 0;
  // Effective Context Reduction terms (benchmark/study-metrics.js): tokens
  // retrieved through `slimout expand`, and full rerun cost.
  let expandedTokens = 0;
  let expandedChars = 0;
  let expansionRequests = 0;
  let rerunTokens = 0;
  let reruns = 0;
  let sawRetry = false;
  let costUsd = 0;
  let toolCalls = 0;
  const seenCommands = new Map();
  let retries = 0;
  let submitted = null;

  for (let turn = 1; turn <= maxTurns; turn++) {
    // IDENTICAL outer context window for both arms. Compression earns its
    // value by fitting more useful signal inside the same budget — giving the
    // slimout arm an unlimited window would measure window size, not
    // compression, and explodes tokens whenever fail-open passthrough fires.
    let userMsg = buildUserTurn(task, history, RAW_WINDOW_CHARS);
    if (turn >= maxTurns - 1) {
      userMsg += '\n\nFINAL TURN: Submit now with {"submit":true,...} — an unsubmitted task scores zero.';
    } else if (turn >= maxTurns - 3) {
      userMsg += `\n\n${maxTurns - turn} turns left — wrap up and submit.`;
    }
    const res = await callModel(model, `${SYSTEM(maxTurns)}\n\n${userMsg}`, { maxTokens: MINI_AGENT_MAX_TOKENS, temperature: MINI_AGENT_TEMPERATURE, nvidiaThinking: false });
    const turnIn = res.usage?.prompt_tokens || 0;
    const turnOut = res.usage?.completion_tokens || 0;
    inputTokens += turnIn;
    outputTokens += turnOut;
    if (sawRetry) recoveryTokens += turnIn + turnOut;
    costUsd += res.usage?.cost || 0;
    if (res.skipped) {
      return { ok: false, error: `model skipped: ${res.reason}`, submitted, metrics: finish() };
    }
    const action = extractAction(res.text);
    if (!action) {
      history.push({ command: '<unparseable-model-reply>', code: 1, output: String(res.text).slice(0, 300) });
      retries++;
      sawRetry = true;
      continue;
    }
    if (action.submit) {
      submitted = action.explanation || '';
      break;
    }
    const command = String(action.command || '').slice(0, 500);
    // ── recovery request: an agent asking for omitted raw text ──
    const expandReq = extractExpand(action);
    if (expandReq) {
      toolCalls++;
      let recovered;
      try {
        recovered = require('../src/recover').expand(workspace, expandReq.ref,
          expandReq.lines ? { lines: expandReq.lines.split(':').map(Number) } : {});
      } catch (e) {
        recovered = { ok: false, code: 'error', message: String(e.message || e) };
      }
      const text = recovered.ok ? recovered.text : `[slimout] recovery failed: ${recovered.code}: ${recovered.message}`;
      const tokenCost = tokCount(text);
      // The cost of retrieval is charged to the arm that asked for it. In the
      // slimout arm this is the "expanded output retrieved later" term of
      // Effective Context Reduction.
      if (arm === 'slimout') {
        expandedTokens += tokenCost;
        expandedChars += text.length;
        expansionRequests++;
      } else {
        recoveryTokens += tokenCost;
      }
      history.push({ command: `slimout expand ${expandReq.ref}${expandReq.lines ? ' --lines ' + expandReq.lines : ''}`, code: recovered.ok ? 0 : 1, output: text });
      continue;
    }
    if (!command) { retries++; sawRetry = true; continue; }
    if (seenCommands.has(command)) { retries++; sawRetry = true; }
    seenCommands.set(command, (seenCommands.get(command) || 0) + 1);
    toolCalls++;
    const t0 = Date.now();
    const r = sh(command, workspace);
    let output = `[${Math.round((Date.now() - t0) / 100) / 10}s] exit ${r.code}\n${r.output}`;
    // ── THE TREATMENT ──
    if (arm === 'slimout') {
      const filtered = slimoutFilter(output, [...argvHint, ...command.split(/\s+/)]);
      output = filtered.output;
    }
    history.push({ command, code: r.code, output });
  }

  function finish() {
    return {
      turns: history.length,
      toolCalls,
      retries,
      inputTokens,
      // Same quantity as inputTokens under an explicit name: the sum of every
      // turn's prompt_tokens (the context actually billed per turn).
      promptContextTokens: inputTokens,
      outputTokens,
      recoveryTokens,
      recoveryTokensEstimated: true,
      // Effective Context Reduction terms (benchmark/study-metrics.js):
      // effectiveTokens = initial + expanded + rerun.
      expandedTokens,
      expandedChars,
      expansionRequests,
      rerunTokens,
      reruns,
      costUsd,
      wallClockMs: Date.now() - started,
      model,
      arm,
    };
  }

  return { ok: !!submitted, submitted, metrics: finish(), transcript: history };
}

module.exports = { runMiniAgent, MINI_AGENT_TEMPERATURE, MINI_AGENT_MAX_TOKENS };
