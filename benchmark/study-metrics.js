'use strict';

/**
 * Study metrics: the accounting that makes a real-agent comparison honest.
 *
 * Compression % alone is a vanity number: a compressor that drops the line the
 * agent needs looks great until the agent re-runs the command or asks for the
 * dropped text. The primary outcome is PAIRED TASK SUCCESS, and the primary
 * efficiency metric is EFFECTIVE CONTEXT REDUCTION:
 *
 *   effectiveTokens(arm) =
 *       initial output tokens the agent received
 *     + tokens retrieved later through `slimout expand` / expand_reference
 *     + tokens of any Slimout-attributable rerun (a rerun's FULL output counts)
 *
 *   effectiveReduction% = 1 - effectiveTokens(slimout) / tokens(raw)
 *
 * Both arms are accounted identically: a raw-arm rerun costs its full output
 * too. What is Slimout-attributable is a rerun that follows a recovery request
 * or an expansion-unavailable fallback — the harness marks these, and a plain
 * task retry (model said "let me try again") is charged to whichever arm ran
 * it under the same rule in both arms.
 *
 * INFRASTRUCTURE FAILURES ARE EXCLUDED, NOT FAILED. Provider rate limits,
 * provider outages, malformed provider responses and harness crashes tell us
 * nothing about whether compression preserved task-solvable information, and
 * silently counting them as task failures would misrepresent both arms. The
 * taxonomy is explicit, the exclusions are reported with counts and reasons,
 * and both arms apply identical rules. A task excluded in one arm is excluded
 * from the PAIRED comparison entirely so the pairs stay comparable.
 *
 * The stats-reader consumes the .slimout/stats.json rows the CLI records
 * (`commands` entries with rawChars/emittedChars/expandedChars/
 * expansionRequests/reruns/effectiveChars) and nothing else — the schema
 * lives with the CLI that writes it and is mirrored here in one reader.
 */

const fs = require('fs');
const path = require('path');

// ----------------------------------------------------------- exclusions ----

const EXCLUSION_CODES = [
  'provider-rate-limit',
  'provider-outage',
  'malformed-provider-response',
  'harness-crash',
];

// Diagnostic patterns for the four infrastructure classes. Deliberately
// conservative: anything that does not match runs as a real task outcome.
const RATE_LIMIT_RE = /rate.?limit|429|too many requests|quota (?:exceeded|exhausted)|overloaded_error|RESOURCE_EXHAUSTED/i;
const OUTAGE_RE = /502 Bad Gateway|503 Service Unavailable|504 Gateway Time-?out|internal server error|service unavailable|connection reset by peer|ECONNRESET|ETIMEDOUT|fetch failed|api\.openai\.com\/v1\/chat\/completions.*(?:5\d\d)/i;
const MALFORMED_RE = /malformed (?:provider )?response|invalid response shape|unexpected end of JSON|json parse error.*response|missing choices|empty response body|invalid_json|overloaded/i;
const HARNESS_CRASH_RE = /harness (?:crash|bug)|EPIPE|Cannot find module|out of memory|heap out of memory|test runner crashed|fatal: .*harness/i;

/**
 * Classify an error/abort into the exclusion taxonomy, or null for a real
 * task outcome. Never throws.
 */
function classifyInfraFailure(error) {
  const text = error == null ? '' : (typeof error === 'string' ? error : String(error.message || error));
  if (!text) return null;
  if (RATE_LIMIT_RE.test(text)) return { code: 'provider-rate-limit', reason: text.slice(0, 300) };
  if (MALFORMED_RE.test(text)) return { code: 'malformed-provider-response', reason: text.slice(0, 300) };
  if (OUTAGE_RE.test(text)) return { code: 'provider-outage', reason: text.slice(0, 300) };
  if (HARNESS_CRASH_RE.test(text)) return { code: 'harness-crash', reason: text.slice(0, 300) };
  return null;
}

// ------------------------------------------------------- stats reader ------

/**
 * Read the recovery/effective-accounting rows from a .slimout/stats.json.
 * Missing and zero fields are normal (a run before the recovery feature, or
 * one that never needed an expansion) and must not throw or skew sums.
 */
function readStatsRows(statsJsonPath) {
  let doc;
  try { doc = JSON.parse(fs.readFileSync(statsJsonPath, 'utf8')); } catch {
    return { rows: [], source: statsJsonPath, ok: false };
  }
  const commands = doc && typeof doc === 'object' ? (doc.commands || {}) : {};
  const rows = [];
  for (const [label, entry] of Object.entries(commands)) {
    if (!entry || typeof entry !== 'object') continue;
    const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
    rows.push({
      label,
      invocations: num(entry.invocations),
      rawChars: num(entry.rawChars),
      emittedChars: num(entry.emittedChars),
      expandedChars: num(entry.expandedChars),
      expansionRequests: num(entry.expansionRequests),
      reruns: num(entry.reruns),
      effectiveChars: num(entry.effectiveChars) || (num(entry.emittedChars) + num(entry.expandedChars)),
    });
  }
  return { rows, source: statsJsonPath, ok: true };
}

// ------------------------------------------------------ ECR accounting -----

/**
 * Effective token accounting for one task-arm run.
 *
 * @param {object} run
 *   initialTokens   number  tokens the agent received first (compressed for
 *                   the slimout arm, full output for the raw arm)
 *   expandedTokens  number  tokens retrieved later through expand/search
 *   rerunTokens     number  full output tokens of any rerun charged to this arm
 *   expansions      number  count of recovery requests
 *   reruns          number  count of reruns charged to this arm
 *   toolCalls, retries, wallClockMs, cost   optional secondary metrics
 */
function effectiveTokens(run = {}) {
  const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  return num(run.initialTokens) + num(run.expandedTokens) + num(run.rerunTokens);
}

/**
 * Aggregate one arm (raw | slimout) across its runs. Runs marked with an
 * `exclusion` (from classifyInfraFailure) are separated out and never counted
 * as task outcomes.
 */
function aggregateArm(runs = []) {
  const kept = [];
  const excluded = [];
  for (const r of runs) {
    if (r && r.exclusion) excluded.push({ id: r.id || null, ...r.exclusion });
    else kept.push(r || {});
  }
  const sum = (fn) => kept.reduce((s, r) => s + fn(r), 0);
  const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  return {
    runs: kept.length,
    excluded: {
      count: excluded.length,
      byCode: excluded.reduce((acc, e) => {
        acc[e.code] = (acc[e.code] || 0) + 1;
        return acc;
      }, {}),
      details: excluded,
    },
    taskSuccesses: sum((r) => (r.success ? 1 : 0)),
    initialTokens: sum((r) => num(r.initialTokens)),
    expandedTokens: sum((r) => num(r.expandedTokens)),
    rerunTokens: sum((r) => num(r.rerunTokens)),
    effectiveTokens: sum(effectiveTokens),
    outputTokens: sum((r) => num(r.outputTokens)),
    toolCalls: sum((r) => num(r.toolCalls)),
    retries: sum((r) => num(r.retries)),
    reruns: sum((r) => num(r.reruns)),
    expansions: sum((r) => num(r.expansions)),
    wallClockMs: sum((r) => num(r.wallClockMs)),
    cost: sum((r) => num(r.cost)),
    tasksRequiringExpansion: kept.filter((r) => num(r.expansions) > 0).length,
    expandedContentChars: sum((r) => num(r.expandedChars)),
    expandUnavailable: sum((r) => (r.expandUnavailable ? 1 : 0)),
  };
}

/**
 * The headline comparison. Pairs are formed on task id and a task excluded in
 * EITHER arm leaves the paired comparison (identical exclusion rules per arm),
 * so the denominator is honest in both directions.
 *
 * @param {object} arms { raw: runs[], slimout: runs[] } — run = { id, ... }
 * @returns {object} paired + per-arm aggregates + effectiveReductionPct
 */
function compareArms(arms = {}) {
  const rawAll = arms.raw || [];
  const slimAll = arms.slimout || [];

  const byId = (runs) => {
    const m = new Map();
    for (const r of runs) if (r && r.id != null) m.set(r.id, r);
    return m;
  };
  const rawById = byId(rawAll);
  const slimById = byId(slimAll);
  const sharedIds = [...slimById.keys()].filter((id) => rawById.has(id));

  const pairedRaw = [];
  const pairedSlim = [];
  for (const id of sharedIds) {
    const a = rawById.get(id);
    const b = slimById.get(id);
    if (a.exclusion || b.exclusion) continue; // identical exclusion rule
    pairedRaw.push(a);
    pairedSlim.push(b);
  }

  const rawAgg = aggregateArm(rawAll);
  const slimAgg = aggregateArm(slimAll);
  const paired = {
    tasks: pairedRaw.length,
    bothSucceeded: pairedRaw.filter((r, i) => r.success && pairedSlim[i].success).length,
    bothFailed: pairedRaw.filter((r, i) => !r.success && !pairedSlim[i].success).length,
    rawOnlySucceeded: pairedRaw.filter((r, i) => r.success && !pairedSlim[i].success).length,
    slimoutOnlySucceeded: pairedRaw.filter((r, i) => !r.success && pairedSlim[i].success).length,
    excludedFromPairs: sharedIds.length - pairedRaw.length,
  };

  const pairedRawTokens = pairedRaw.reduce((s, r) => s + effectiveTokens(r), 0);
  const pairedSlimTokens = pairedSlim.reduce((s, r) => s + effectiveTokens(r), 0);
  const effectiveReductionPct = pairedRawTokens > 0
    ? (1 - pairedSlimTokens / pairedRawTokens) * 100
    : null;

  return {
    raw: rawAgg,
    slimout: slimAgg,
    paired,
    effectiveReductionPct,
    // Both-arms identical accounting, stated so a reader can audit it.
    accounting: {
      formula: 'effectiveTokens = initialTokens + expandedTokens + rerunTokens',
      exclusionCodes: EXCLUSION_CODES,
      exclusionRule: 'identical per arm; a task excluded in either arm leaves the paired comparison',
    },
  };
}

module.exports = {
  EXCLUSION_CODES,
  classifyInfraFailure,
  readStatsRows,
  effectiveTokens,
  aggregateArm,
  compareArms,
};
