'use strict';

/**
 * External-benchmark harness — pure helpers. No spawning, no filesystem.
 * Statistical machinery is reused from src/equivalence.js (Wilson, TOST,
 * McNemar); model tiers from src/providers.js; pricing from src/tokens.js.
 *
 * The harness evaluates raw-vs-SLIMOUT on independently-sourced coding-agent
 * tasks across model tiers and agent frameworks. A task may only support an
 * EXTERNAL claim when its `source` is 'independent'; anything else
 * ('internal', 'internal-sample', ...) is flagged separately and can never be
 * described as external evidence in the summary.
 */

const { wilsonInterval, tostPaired, mcnemarExact } = require('../src/equivalence');
const { MODEL_REGISTRY, TIER_ORDER } = require('../src/providers');
const { agentSavings } = require('../src/net-savings');

let COST_TABLE = {};
try { ({ COST_TABLE } = require('../src/tokens')); } catch { /* pricing optional */ }

const ARMS = ['raw', 'slimout'];
const FAILURE_TAXONOMY = ['timeout', 'crash', 'wrong-fix', 'no-fix', 'infinite-loop', 'tool-misuse', 'context-overflow', 'infrastructure', 'other'];

/**
 * Failures that are about the RUNNER, not about the arm under test.
 *
 * A run that died because the provider returned 429, 500, 502, 503 or 529,
 * or because the network dropped, tells us nothing about whether Slimout
 * preserved the context an agent needed. Counting those as task failures
 * penalises both arms with a number the experiment did not measure - and the
 * pilot recorded 37 HTTP 429s, which is what put `crash` at 20 for raw and 19
 * for slimout.
 *
 * These runs are EXCLUDED from the success denominator and reported under
 * `excluded.infrastructure` so the exclusion is visible rather than silent.
 * Excluded runs stay in the raw record; nothing is deleted.
 */
const INFRA_STATUSES = [408, 425, 429, 500, 502, 503, 504, 529];

/**
 * True when a run failed for infrastructure reasons rather than task reasons.
 *
 * Only applies to runs that actually FAILED. A run that succeeded is scored
 * regardless of any leftover error text on it - dropping successes would bias
 * the success rate upward, which is the exact failure mode this is meant to
 * remove.
 */
function isInfrastructureFailure(run) {
  if (!run) return false;
  if (metricOf(run, 'success') === true) return false;
  if (metricOf(run, 'infrastructureFailure') === true) return true;
  const status = Number(metricOf(run, 'httpStatus') || (run.error && run.error.status) || 0);
  if (status && INFRA_STATUSES.includes(status)) return true;
  const err = metricOf(run, 'error') || run.errorText || run.errorMessage || '';
  const text = typeof err === 'string' ? err : JSON.stringify(err || '');
  if (!text) return false;
  return /\b(429|500|502|503|504|529)\b/.test(text)
    || /rate[ _-]?limit|too many requests|service unavailable|bad gateway|gateway time-?out|overloaded|econnreset|etimedout|enotfound|socket hang up|network|fetch failed/i.test(text);
}

// Non-product failure kinds (P4). These are reported SEPARATELY from the
// product failure taxonomy above — an infrastructure outage must never be
// silently folded into "the agent failed", nor dropped from the summary.
const INFRA_FAILURE_KINDS = [
  'infrastructure_failure',
  'judge_failure',
  'unverifiable_task',
  'flaky_upstream_test',
  'timeout',
  'model_refusal',
  'agent_crash',
];

// Provider refusal / throttling phrasing seen across OpenRouter-style APIs.
const REFUSAL_RE = /(refus|safety|rate limit|rate-limit)/i;
const INFRA_MESSAGE_CLIP = 300;

/**
 * Deterministic infrastructure-error classification from whatever evidence a
 * run record carries: spawn errors, provider skip reasons, timeout flags,
 * negative exit codes. Returns {kind, message} or null when nothing indicates
 * an infrastructure problem (a genuine product failure stays product).
 */
function classifyInfraError({ spawnError, providerError, timedOut, exitCode, transcriptClip } = {}) {
  const parts = [providerError, spawnError && (spawnError.message || String(spawnError)), transcriptClip]
    .filter(Boolean)
    .map(String);
  const text = parts.join('\n');
  const message = text ? (text.length > INFRA_MESSAGE_CLIP ? text.slice(0, INFRA_MESSAGE_CLIP) + '…' : text) : null;
  if (timedOut) return { kind: 'timeout', message };
  if (text && REFUSAL_RE.test(text)) return { kind: 'model_refusal', message };
  if (spawnError) return { kind: 'infrastructure_failure', message };
  if (typeof exitCode === 'number' && exitCode < 0) return { kind: 'agent_crash', message };
  return null;
}

// ---------------------------------------------------------------------------
// Host OS matrix
// ---------------------------------------------------------------------------

/** Maps process.platform values onto the tasks-lib OS_ENUM ('windows'|'macos'|'linux'); null when unmapped. */
function hostOsEnum(platform = process.platform) {
  const map = { win32: 'windows', darwin: 'macos', linux: 'linux' };
  return Object.prototype.hasOwnProperty.call(map, platform) ? map[platform] : null;
}

/**
 * Whether a task may run on the host. Tasks without an `os` array are legacy
 * and unrestricted (always true); with one, an unmapped host platform counts
 * as INCOMPATIBLE — better a skipped row than a silently wrong environment.
 */
function osCompatible(task, hostOs) {
  const allowed = Array.isArray(task && task.os) ? task.os : null;
  if (!allowed || allowed.length === 0) return true;
  return !!hostOs && allowed.includes(hostOs);
}

// ---------------------------------------------------------------------------
// Manifest validation
// ---------------------------------------------------------------------------

/**
 * Validates a tasks manifest (array or {tasks: []}).
 * Schema per task: {id, source, url|origin, taskDir|prompt,
 * tests {pass, fail}, frozenVersions {slimout, corpus, harness}, notes}.
 * `source` must be a non-empty string; only 'independent' supports external
 * claims — every other value is counted as internal in summaries.
 */
function validateTasksManifest(input) {
  const list = Array.isArray(input)
    ? input
    : input && typeof input === 'object' && Array.isArray(input.tasks) ? input.tasks : null;
  if (!list) return { ok: false, tasks: [], errors: ['manifest must be an array or {tasks: [...]}'] };
  const errors = [];
  const seen = new Set();
  const tasks = [];
  list.forEach((t, i) => {
    const at = `tasks[${i}]`;
    if (!t || typeof t !== 'object' || Array.isArray(t)) { errors.push(`${at}: not an object`); return; }
    if (typeof t.id !== 'string' || !t.id.trim()) { errors.push(`${at}: missing id`); return; }
    if (seen.has(t.id)) { errors.push(`${at}: duplicate id '${t.id}'`); return; }
    seen.add(t.id);
    if (typeof t.source !== 'string' || !t.source.trim()) errors.push(`${t.id}: missing source ('independent' required for external claims)`);
    if (!t.url && !t.origin) errors.push(`${t.id}: missing url or origin`);
    if (!t.taskDir && !t.prompt) errors.push(`${t.id}: missing taskDir or prompt`);
    const tests = t.tests;
    const testsOk = tests && typeof tests === 'object' && !Array.isArray(tests)
      ? typeof tests.pass === 'string' && !!tests.pass.trim() && typeof tests.fail === 'string' && !!tests.fail.trim()
      : typeof tests === 'string' && !!tests.trim();
    if (!testsOk) errors.push(`${t.id}: missing tests pass/fail commands`);
    const fv = t.frozenVersions || {};
    for (const key of ['slimout', 'corpus', 'harness']) {
      if (!fv[key] || typeof fv[key] !== 'string') errors.push(`${t.id}: frozenVersions.${key} pin missing`);
    }
    tasks.push({ ...t });
  });
  return { ok: errors.length === 0, tasks, errors };
}

/** True when a task's provenance supports external claims. */
function isIndependentTask(task) { return !!task && task.source === 'independent'; }

// ---------------------------------------------------------------------------
// Deterministic randomization
// ---------------------------------------------------------------------------

/** mulberry32 — same PRNG as benchmark/paired.js so seeds are interchangeable. */
function mulberry32(seed) {
  return function () {
    let t = (seed += 0x6D2B79F5);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Fisher-Yates under a seed. Returns {order, seed}; the input is not mutated. */
function shuffleWithSeed(arr, seed) {
  const rand = mulberry32(seed);
  const order = arr.slice();
  for (let i = order.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rand() * (i + 1));
    [order[i], order[j]] = [order[j], order[i]];
  }
  return { order, seed: seed >>> 0 };
}

/** Per-pair arm assignment (which arm runs first) derived from the same seed. */
function assignArmOrder(items, seed) {
  const rand = mulberry32(seed ^ 0x9E3779B9);
  return items.map((item) => ({ item, first: rand() < 0.5 ? 'raw' : 'slimout' }));
}

// ---------------------------------------------------------------------------
// Blind-judging scrubber
// ---------------------------------------------------------------------------

const FRAMEWORK_MARKERS = ['claude-code', 'claude code', 'codex-cli', 'deepseek-harness', 'opencode', 'claude', 'codex', 'deepseek'];
const VENDOR_WORDS = ['anthropic', 'openai', 'sonnet', 'haiku', 'opus', 'gemini', 'turbo'];

function escapeRe(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

function baseScrubTokens() {
  const tokens = new Set(['slimout', 'filtered', 'raw']);
  for (const m of MODEL_REGISTRY) {
    tokens.add(String(m.id).toLowerCase());
    if (m.costKey) tokens.add(String(m.costKey).toLowerCase());
  }
  for (const w of VENDOR_WORDS) tokens.add(w);
  for (const w of FRAMEWORK_MARKERS) tokens.add(w);
  return [...tokens].sort((a, b) => b.length - a.length);
}
const BASE_SCRUB_TOKENS = baseScrubTokens();

/**
 * Removes every arm/model/framework identifier from free text so a judge
 * cannot tell which condition produced it. Handles '[slimout]' log prefixes,
 * registry ids/cost keys/labels and framework markers; all become '[AGENT]'.
 * Non-identifying content is preserved verbatim.
 */
function scrubForBlindJudging(text, identity = {}) {
  let out = String(text).replace(/\[slimout\]/gi, '[AGENT]');
  const extra = [identity.arm, identity.model, identity.framework]
    .filter(Boolean).map((s) => String(s).toLowerCase());
  const tokens = [...new Set([...BASE_SCRUB_TOKENS, ...extra])].sort((a, b) => b.length - a.length);
  for (const tok of tokens) {
    out = out.replace(new RegExp(`\\b${escapeRe(tok)}\\b`, 'gi'), '[AGENT]');
  }
  return out.replace(/\[\s*AGENT\s*\]\s*(?:\[\s*AGENT\s*\]\s*)+/gi, '[AGENT] ');
}

// ---------------------------------------------------------------------------
// Metrics aggregation
// ---------------------------------------------------------------------------

/** Reads a metric from run.metrics with fallback to the top-level record. */
function metricOf(run, key) {
  const m = run && run.metrics;
  if (m && m[key] !== undefined) return m[key];
  return run ? run[key] : undefined;
}

function aggregateMetrics(runs) {
  const n = runs.length;
  const failureModes = Object.fromEntries(FAILURE_TAXONOMY.map((f) => [f, 0]));
  // Runs killed by the provider or the network say nothing about the arm.
  // They are removed from the denominator instead of being scored as task
  // failures, and counted here so the exclusion is auditable.
  const infraRuns = runs.filter(isInfrastructureFailure);
  const infraIds = infraRuns.map((r) => (r && (r.id || r.taskId)) || '(unknown)');
  const scored = runs.filter((r) => !isInfrastructureFailure(r));
  const scoredN = scored.length;
  let successes = 0;
  let testPasses = 0;
  let retries = 0;
  let toolCalls = 0;
  let wallClockMs = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let contextTokens = 0;
  let costUsd = 0;
  let regSum = 0;
  let regCount = 0;
  let regEstimated = false;
  for (const run of scored) {
    const success = !!metricOf(run, 'success');
    if (success) successes += 1;
    if (!!metricOf(run, 'testPass')) testPasses += 1;
    retries += Number(metricOf(run, 'retries')) || 0;
    toolCalls += Number(metricOf(run, 'toolCalls')) || 0;
    wallClockMs += Number(metricOf(run, 'wallClockMs')) || 0;
    inputTokens += Number(metricOf(run, 'inputTokens')) || 0;
    outputTokens += Number(metricOf(run, 'outputTokens')) || 0;
    contextTokens += Number(metricOf(run, 'contextTokens')) || 0;
    costUsd += Number(metricOf(run, 'costUsd')) || 0;
    const reg = metricOf(run, 'regressionRate');
    if (typeof reg === 'number' && Number.isFinite(reg)) { regSum += reg; regCount += 1; }
    if (reg === null || reg === undefined || !!metricOf(run, 'regressionEstimated')) regEstimated = true;
    const mode = metricOf(run, 'failureMode');
    if (!success) failureModes[FAILURE_TAXONOMY.includes(mode) ? mode : 'other'] += 1;
  }
  const mean = (x) => (scoredN ? x / scoredN : 0);
  return {
    n: scoredN,
    // recorded = every run that exists; n = runs that could be scored.
    // Reporting both stops a high rate-limit count from quietly shrinking the
    // denominator without anyone seeing why.
    recorded: n,
    excluded: { infrastructure: infraRuns.length, ids: infraIds },
    successes,
    testPasses,
    successRate: scoredN ? successes / scoredN : 0,
    testPassRate: scoredN ? testPasses / scoredN : 0,
    meanRetries: mean(retries),
    meanToolCalls: mean(toolCalls),
    meanWallClockMs: mean(wallClockMs),
    meanInputTokens: mean(inputTokens),
    meanOutputTokens: mean(outputTokens),
    meanContextTokens: mean(contextTokens),
    totalCostUsd: costUsd,
    // Mean over runs with a KNOWN regression rate; any unknown (null) run
    // flips the estimated flag rather than silently reading as zero.
    meanRegressionRate: regCount ? regSum / regCount : null,
    regressionRateEstimated: regEstimated,
    failureModes,
  };
}

/** Wilson interval delegated to src/equivalence.js (single implementation). */
function wilsonCI(successes, n) {
  return wilsonInterval(successes, n);
}

/**
 * Raw-vs-SLIMOUT comparison: per-arm aggregates with Wilson CIs plus a paired
 * TOST equivalence verdict (and McNemar difference test) over shared taskIds.
 * Fully machine-readable; safe to JSON.stringify into summary.json.
 */
function compareArms(rawRuns = [], slimoutRuns = []) {
  const raw = aggregateMetrics(rawRuns);
  const slimout = aggregateMetrics(slimoutRuns);
  const rawByTask = new Map(rawRuns.map((r) => [r.taskId, r]));
  const pairs = [];
  for (const r of slimoutRuns) {
    const rawRun = rawByTask.get(r.taskId);
    if (rawRun) pairs.push({ raw: !!metricOf(rawRun, 'success'), slimout: !!metricOf(r, 'success') });
  }
  const counts = { a: 0, b: 0, c: 0, d: 0 };
  for (const p of pairs) {
    if (p.raw && p.slimout) counts.a += 1;
    else if (p.raw) counts.b += 1;
    else if (p.slimout) counts.c += 1;
    else counts.d += 1;
  }
  const tost = tostPaired(pairs);
  const mcnemar = mcnemarExact(counts.b, counts.c);
  const verdict = pairs.length === 0 ? 'no-paired-data' : tost.equivalent ? 'equivalent' : 'not-demonstrated';
  const regDelta = raw.meanRegressionRate !== null && slimout.meanRegressionRate !== null
    ? slimout.meanRegressionRate - raw.meanRegressionRate
    : null;

  // Net agent savings over WHOLE agent runs: real usage tokens from the model,
  // measured provider costs, end-to-end wall clock and observed retries.
  // This is the primary metric plus its four adjustments; compression-style
  // reduction on tool strings is not computed here at all.
  const armTotals = (a) => ({
    inputTokens: a.meanInputTokens * a.n,
    outputTokens: a.meanOutputTokens * a.n,
    retries: a.n ? a.meanRetries * a.n : null,
    costUsd: a.totalCostUsd || null,
    wallClockMs: a.meanWallClockMs * a.n,
    attempts: a.n,
  });
  const savingsPairs = [];
  for (const r of slimoutRuns) {
    const rawRun = rawByTask.get(r.taskId);
    if (!rawRun) continue;
    savingsPairs.push({
      taskId: r.taskId,
      rawSuccess: !!metricOf(rawRun, 'success'),
      slimoutSuccess: !!metricOf(r, 'success'),
      rawInputTokens: metricOf(rawRun, 'inputTokens'),
      slimoutInputTokens: metricOf(r, 'inputTokens'),
    });
  }
  const netSavings = agentSavings({
    raw: armTotals(raw),
    slimout: armTotals(slimout),
    pairs: savingsPairs,
  });

  return {
    raw: { ...raw, wilson: wilsonCI(raw.successes, raw.n) },
    slimout: { ...slimout, wilson: wilsonCI(slimout.successes, slimout.n) },
    difference: {
      point: slimout.successRate - raw.successRate,
      lower: tost.lower,
      upper: tost.upper,
      margin: tost.margin,
      regressionRateDelta: regDelta,
    },
    regressionRate: {
      raw: raw.meanRegressionRate,
      slimout: slimout.meanRegressionRate,
      delta: regDelta,
      estimated: raw.regressionRateEstimated || slimout.regressionRateEstimated,
    },
    pairs: { n: pairs.length, ...counts, discordant: counts.b + counts.c },
    tost,
    mcnemar,
    verdict,
    netSavings,
  };
}

// ---------------------------------------------------------------------------
// Transcript heuristics — ESTIMATES, not ground truth
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Regression rate — newly-failing tests after an agent edit
// ---------------------------------------------------------------------------

const FAILING_TEST_LINE_RES = [
  /^\s*(?:FAIL|FAILED)\s*:?\s+(.+?)\s*$/gmi, // jest/vitest file lines, pytest "FAILED path::test"
  /^\s*[✕×]\s+(.+?)\s*$/gm, // jest/vitest failing test names
  /^\s*\d+\)\s+(.+?)\s*$/gm, // mocha failure list entries
];

/**
 * Extracts candidate failing-test identifiers from test-command stdout.
 * Deliberately conservative heuristics across the common reporter formats;
 * anything unparsed is invisible here (same caveat as estimateRetries).
 */
function parseFailingTests(testOutput) {
  const out = String(testOutput == null ? '' : testOutput);
  const names = new Set();
  for (const re of FAILING_TEST_LINE_RES) {
    let m;
    while ((m = re.exec(out)) !== null) {
      const name = m[1].trim();
      if (name) names.add(name);
    }
    re.lastIndex = 0;
  }
  return [...names];
}

/**
 * Regression rate for one attempt: the share of post-change test failures
 * that are NEW regressions — tests passing at baseline but failing after the
 * agent's edit. The baseline comes from task.tests.failProbe (an array of
 * failing-test ids, or one per line). When failProbe is absent or empty the
 * baseline is unknowable, so rate is null with estimated:true — never a fake
 * number from assuming everything passed at baseline. Denominator is the
 * observed post-change failures: "of the tests that now fail, how many did we
 * break?" Total-suite denominators would need a full baseline inventory this
 * record does not carry.
 */
function computeRegressionRate(task, testOutput) {
  const probe = task && task.tests && task.tests.failProbe;
  const baseline = Array.isArray(probe)
    ? probe.map((s) => String(s).trim()).filter(Boolean)
    : typeof probe === 'string' && probe.trim()
      ? probe.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
      : [];
  if (!baseline.length) return { rate: null, estimated: true, newlyFailing: [], baselineKnown: false };
  const baselineSet = new Set(baseline);
  const postFailing = parseFailingTests(testOutput);
  const newlyFailing = postFailing.filter((t) => !baselineSet.has(t));
  const rate = postFailing.length ? newlyFailing.length / postFailing.length : 0;
  return { rate, estimated: false, newlyFailing, baselineKnown: true };
}

const COMMAND_LINE_RE = /^\s*(?:[$>#]\s*|(?:npm|npx|node|pnpm|yarn|git|pytest|python|cargo|make|go)\b)/i;

/**
 * ESTIMATE of retry count from transcript lines: repeated identical command
 * invocations beyond the first. Real agents retry via API turns this parser
 * cannot see; treat as a floor, never as exact telemetry.
 */
function estimateRetries(transcriptLines) {
  const counts = new Map();
  for (const rawLine of transcriptLines || []) {
    const line = String(rawLine).trim();
    if (!line || !COMMAND_LINE_RE.test(line)) continue;
    const cmd = line.replace(/^\s*(?:[$>#]\s*)/, '').trim().toLowerCase();
    if (!cmd) continue;
    counts.set(cmd, (counts.get(cmd) || 0) + 1);
  }
  let retries = 0;
  for (const c of counts.values()) retries += Math.max(0, c - 1);
  return retries;
}

const TOOL_CALL_RE = /(\[tool(?:_call)?\]|tool_use|tool use|function_call|⏺|╭─|calling tool|running command)/i;

/**
 * ESTIMATE of tool-call count from transcript lines by marker matching.
 * Marker sets differ per framework; unmarked calls are invisible here.
 */
function countToolCalls(transcriptLines) {
  return (transcriptLines || []).filter((l) => TOOL_CALL_RE.test(String(l))).length;
}

// ---------------------------------------------------------------------------
// Cost
// ---------------------------------------------------------------------------

/**
 * Cost from token counts via src/tokens COST_TABLE (keyed by model id then
 * costKey). Unknown models return usd: 0 with estimated: true — never invent
 * a price.
 */
function computeCost(tokensIn, tokensOut, model) {
  const candidates = [
    model && typeof model === 'object' ? model.costKey : undefined,
    model && typeof model === 'object' ? model.id : model,
  ].filter(Boolean);
  for (const key of candidates) {
    const row = COST_TABLE[key];
    if (row) {
      return {
        usd: ((Number(tokensIn) || 0) * row.input + (Number(tokensOut) || 0) * row.output) / 1_000_000,
        estimated: false,
        priceKey: key,
      };
    }
  }
  return { usd: 0, estimated: true, priceKey: null };
}

// ---------------------------------------------------------------------------
// Framework adapters — declarative registry + pure resolution helpers.
// Spawning happens only in external-eval.js; everything here is testable.
// ---------------------------------------------------------------------------

const FRAMEWORKS = {
  'claude-code': { bin: 'claude', template: 'claude -p "{task}" --model {model} --output-format text > "{outdir}/transcript.txt"' },
  codex: { bin: 'codex', template: 'codex exec --model {model} "{task}" > "{outdir}/transcript.txt"' },
  opencode: { bin: 'opencode', template: 'opencode run --model {model} "{task}" > "{outdir}/transcript.txt"' },
  'deepseek-harness': { bin: 'deepseek', template: 'deepseek-harness --model {model} --task "{task}" --out "{outdir}"' },
  generic: { bin: null, template: null },
  'slimout-mini': { bin: 'builtin', template: null, note: 'in-process terminal agent via providers.callModel; needs a provider API key' },
};

/**
 * Resolves the execution command for one attempt. A custom template wins and
 * may use {model}, {task}, {outdir}; built-ins additionally expose {bin}.
 */
function resolveCommand(framework, vars, customTemplate) {
  const template = customTemplate || (FRAMEWORKS[framework] || {}).template;
  if (!template) throw new Error(`framework '${framework}' needs --framework-cmd '{model}/{task}/{outdir} template'`);
  return template
    .replaceAll('{bin}', (FRAMEWORKS[framework] || {}).bin || '')
    .replaceAll('{model}', vars.model)
    .replaceAll('{outdir}', vars.outdir)
    .replaceAll('{task}', vars.task);
}

module.exports = {
  ARMS,
  FAILURE_TAXONOMY,
  INFRA_FAILURE_KINDS,
  REFUSAL_RE,
  FRAMEWORKS,
  TIER_ORDER,
  validateTasksManifest,
  isIndependentTask,
  hostOsEnum,
  osCompatible,
  mulberry32,
  shuffleWithSeed,
  assignArmOrder,
  scrubForBlindJudging,
  aggregateMetrics,
  wilsonCI,
  compareArms,
  parseFailingTests,
  computeRegressionRate,
  estimateRetries,
  countToolCalls,
  computeCost,
  resolveCommand,
  classifyInfraError,
};
