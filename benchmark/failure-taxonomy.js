'use strict';

/**
 * Failure taxonomy for raw-vs-SLIMOUT discordant pairs.
 *
 * When the two arms disagree on a task, "slimout lost" is not an explanation.
 * This module classifies WHY with deterministic, inspectable signals — never a
 * guess. The category enum is closed; when no signal fires confidently the
 * honest answer is 'unrelated_agent_failure' with lowConfidence: true.
 *
 * Priority order (first match wins) is itself policy:
 *   1. environment_failure      — infra errors/timeouts/crashes/refusals on
 *                                 either arm (never blame compression for
 *                                 plumbing or provider outages)
 *   2. judge_disagreement       — the judge contradicts the harness outcome
 *   3. model_stochasticity      — arms emitted IDENTICAL content, outcomes differ
 *   4. distinct_failures_collapsed — ≥2 distinct error identities in raw,
 *                                  <2 survive in the slimout view
 *   5. truncation               — truncation markers present AND needles lost
 *   6. parser_misidentified_content — only bare severity-keyword lines dropped
 *                                     while their facts survived
 *   7. path_or_name_lost / line_number_lost / command_lost /
 *      diagnostic_order_lost    — typed needle loss
 *   8. compression_removed_necessary_fact — other needle loss
 *   9. unrelated_agent_failure  — nothing fired (lowConfidence: true)
 */

const fs = require('fs');

const TAXONOMY = [
  'compression_removed_necessary_fact',
  'parser_misidentified_content',
  'distinct_failures_collapsed',
  'path_or_name_lost',
  'line_number_lost',
  'command_lost',
  'diagnostic_order_lost',
  'truncation',
  'model_stochasticity',
  'judge_disagreement',
  'environment_failure',
  'unrelated_agent_failure',
];

// Categories that indicate the COMPRESSION ITSELF caused the failure — these
// seed regression fixtures (test/fixtures/compression-failures).
const COMPRESSION_CAUSED_PREFIXES = ['compression_', 'parser_', 'truncation'];

// Truncation markers produced by the slimout pipeline and the mini-agent window cap.
const TRUNCATION_MARKERS = [
  '… lines omitted …',
  '[output truncated]',
];

const PATH_RE = /(?:[A-Za-z]:\\|\/)(?:[\w.-]+[\\/])+\w[\w.-]*|\b[\w.-]+[/\\][\w.-]+\.[A-Za-z]{1,5}\b/;
const LINENUM_RE = /:\d+(?::\d+)?\D|\(\d+,\d+\)|\bline\s+\d+/i;
const COMMAND_RE = /^\s*(?:[$>#]\s*|(?:npm|npx|node|pnpm|yarn|git|pytest|python|cargo|make|go|mvn|gradle|docker|kubectl)\b)/i;
const STACK_FRAME_RE = /^\s*at\s+.+/;
const SEVERITY_ONLY_RE = /^\s*(FAIL|FAILED|ERROR|Error|error)[\s:!-]*$/;
const ERROR_IDENTITY_RE = /(error|fail|assert|exception|panic|✕|×|✗)/i;

function normalizeLine(line) {
  return String(line).replace(/\r/g, '').replace(/\[[\d.]+s\]/g, '').trim();
}

function transcriptSet(text) {
  const set = new Set();
  for (const line of String(text || '').split('\n')) {
    const n = normalizeLine(line);
    if (n) set.add(n);
  }
  return set;
}

/**
 * Informative FAILURE-CRITICAL lines from raw that never made it into the
 * slimout view. Deliberately restricted to lines an agent plausibly needs to
 * fix the task (errors/assertions, stack frames, commands, bare severity
 * markers): arms naturally produce different narration, and counting ordinary
 * prose differences as "lost needles" would misclassify almost every pair as
 * compression-caused.
 */
function needleDiff(rawText, slimText, { maxNeedles = 40 } = {}) {
  const slimSet = transcriptSet(slimText);
  const seen = new Set();
  const missing = [];
  for (const line of String(rawText || '').split('\n')) {
    const n = normalizeLine(line);
    if (!n) continue;
    if (n.length < 8 && !SEVERITY_ONLY_RE.test(n)) continue; // skip trivial diffs
    if (!isNeedleCandidate(n)) continue;
    if (slimSet.has(n) || seen.has(n)) continue;
    seen.add(n);
    missing.push({ line: n, kind: classifyLostLine(n) });
    if (missing.length >= maxNeedles) break;
  }
  return missing;
}

function isNeedleCandidate(line) {
  return (
    ERROR_IDENTITY_RE.test(line)
    || STACK_FRAME_RE.test(line)
    || COMMAND_RE.test(line)
    || SEVERITY_ONLY_RE.test(line)
  );
}

function classifyLostLine(line) {
  if (COMMAND_RE.test(line)) return 'command';
  if (PATH_RE.test(line)) return 'path';
  if (LINENUM_RE.test(line)) return 'line_number';
  return 'fact';
}

/** Distinct error identities: normalized error-bearing lines, deduplicated. */
function errorIdentities(text) {
  const set = new Set();
  for (const line of String(text || '').split('\n')) {
    const n = normalizeLine(line);
    if (!n || !ERROR_IDENTITY_RE.test(n) || n.length < 8) continue;
    set.add(n.toLowerCase());
  }
  return set;
}

function stackFrames(text) {
  return String(text || '').split('\n').map(normalizeLine).filter((l) => STACK_FRAME_RE.test(l));
}

/** Position-weighted similarity of two frame sequences; null when unknowable. */
function orderSimilarity(a, b) {
  if (!a.length || !b.length) return null;
  const common = a.filter((x) => b.includes(x)).length;
  if (!common) return 0;
  let positional = 0;
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    if (a[i] === b[i]) positional += 1;
  }
  return positional / Math.max(a.length, b.length);
}

function safeRead(readFileSync, p) {
  if (!p) return '';
  try { return String(readFileSync(p, 'utf8')); } catch { return ''; }
}

function metricsOf(run) { return (run && run.metrics) || {}; }

/**
 * Split an agent transcript into per-command blocks: "$ cmd" header, then the
 * body until the next header. Matches the mini-agent transcript format;
 * unparsable transcripts yield no blocks (attribution then honestly fails).
 */
function transcriptBlocks(text) {
  const blocks = [];
  let current = null;
  for (const line of String(text || '').split('\n')) {
    if (/^\s*\$\s+.+/.test(line)) {
      current = { command: normalizeLine(line.replace(/^\s*\$\s+/, '')), output: [] };
      blocks.push(current);
    } else if (current) {
      current.output.push(line);
    }
  }
  const map = new Map();
  for (const b of blocks) {
    const key = b.command.toLowerCase();
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(b.output.join('\n'));
  }
  return map;
}

/**
 * Needle loss ATTRIBUTABLE to compression: needles visible in a raw-arm
 * command's output that are absent from the SLIMOUT arm's output for the
 * SAME command. Arms choosing different commands is model behavior, not
 * filter damage — attributing it to compression would be a guess.
 */
function attributableNeedleLoss(rawTx, slimTx, { maxNeedles = 40 } = {}) {
  const rawBlocks = transcriptBlocks(rawTx);
  const slimBlocks = transcriptBlocks(slimTx);
  const shared = [...rawBlocks.keys()].filter((k) => slimBlocks.has(k));
  if (!shared.length) return { sharedCommands: 0, missing: [] };
  const missing = [];
  for (const key of shared) {
    for (const rawOut of rawBlocks.get(key)) {
      for (const slimOut of slimBlocks.get(key)) {
        missing.push(...needleDiff(rawOut, slimOut, { maxNeedles: maxNeedles - missing.length }));
        if (missing.length >= maxNeedles) break;
      }
      if (missing.length >= maxNeedles) break;
    }
    if (missing.length >= maxNeedles) break;
  }
  return { sharedCommands: shared.length, missing };
}

/**
 * Classify one discordant pair. Inputs are the two run records, optional
 * judge verdicts ({raw, slimout} → verdict strings), the task, and an
 * injectable readFileSync so classification stays testable offline.
 *
 * @returns {{category, lowConfidence, signals}} — category ∈ TAXONOMY
 */
function classifyDisagreement({ rawRun, slimoutRun, judgeVerdicts, task, readFileSync = fs.readFileSync } = {}) {
  void task;
  const rawM = metricsOf(rawRun);
  const slimM = metricsOf(slimoutRun);
  const signals = {};

  // ── 1. Environment / infrastructure failure: never blame the product. ───
  const infraKinds = [];
  for (const [name, run] of [['raw', rawRun], ['slimout', slimoutRun]]) {
    const m = metricsOf(run);
    const kind = run && run.infraError && run.infraError.kind ? run.infraError.kind : null;
    if (kind) infraKinds.push(`${name}:${kind}`);
    else if (m.failureMode === 'timeout') infraKinds.push(`${name}:timeout`);
    else if (typeof m.exitCode === 'number' && m.exitCode < 0) infraKinds.push(`${name}:crash`);
  }
  if (infraKinds.length) {
    signals.infraKinds = infraKinds;
    return { category: 'environment_failure', lowConfidence: false, signals };
  }

  const rawTx = safeRead(readFileSync, rawRun && rawRun.transcriptPath);
  const slimTx = safeRead(readFileSync, slimoutRun && slimoutRun.transcriptPath);

  // ── 2. Judge disagreement: the judge contradicts the harness outcome. ───
  if (judgeVerdicts && typeof judgeVerdicts === 'object') {
    const loserIsSlimout = !!rawM.success && !slimM.success;
    const loserVerdict = loserIsSlimout ? judgeVerdicts.slimout : judgeVerdicts.raw;
    const winnerVerdict = loserIsSlimout ? judgeVerdicts.raw : judgeVerdicts.slimout;
    signals.loserJudgeVerdict = loserVerdict ?? null;
    if (loserVerdict === 'correct') {
      signals.judgeConflict = 'harness-failed-but-judge-correct';
      return { category: 'judge_disagreement', lowConfidence: false, signals };
    }
    if (loserVerdict == null || loserVerdict === 'unverifiable') {
      // The judge could not confirm the failure — keep classifying but flag it.
      signals.judgeCouldNotVerify = true;
    }
    if (winnerVerdict && winnerVerdict === loserVerdict) {
      signals.identicalJudgeVerdicts = winnerVerdict;
    }
  }

  // ── 3. Model stochasticity: identical content, different fate. ──────────
  const norm = (t) => String(t || '').split('\n').map(normalizeLine).filter(Boolean).join('\n');
  if (rawTx && slimTx && norm(rawTx) === norm(slimTx)) {
    signals.identicalTranscripts = true;
    return { category: 'model_stochasticity', lowConfidence: false, signals };
  }

  // ── 4-8. Needle-loss analysis (compression-caused candidates). ──────────
  // Attribution rule: only loss visible for the SAME command in both arms can
  // be blamed on compression. Different commands = behavioral divergence.
  const attribution = attributableNeedleLoss(rawTx, slimTx);
  signals.sharedCommands = attribution.sharedCommands;
  const missingNeedles = attribution.missing;
  signals.missingNeedles = missingNeedles;
  const cannotAttribute = !attribution.sharedCommands && !missingNeedles.length;

  if (attribution.sharedCommands > 0 || missingNeedles.length > 0) {
    const rawErrors = errorIdentities(rawTx);
    const slimErrors = errorIdentities(slimTx);
    const survivingRawErrors = [...rawErrors].filter((e) => slimErrors.has(e)).length;
    signals.errorIdentitiesRaw = rawErrors.size;
    signals.errorIdentitiesSurviving = survivingRawErrors;
    if (rawErrors.size >= 2 && survivingRawErrors < 2) {
      return { category: 'distinct_failures_collapsed', lowConfidence: false, signals };
    }
  }

  const hasTruncationMarker = TRUNCATION_MARKERS.some((mk) => slimTx.includes(mk));
  const rawHasMarker = TRUNCATION_MARKERS.some((mk) => rawTx.includes(mk));
  signals.truncationMarkerInSlimout = hasTruncationMarker;

  // Diagnostic ORDER loss stands on its own: every frame survived but the
  // sequence changed materially (root cause is usually the first frame).
  // This must be checked regardless of needle loss — an order change with
  // zero lost lines is still a real compression harm.
  {
    const rawFrames = stackFrames(rawTx);
    const slimFrames = stackFrames(slimTx);
    const sim = orderSimilarity(rawFrames, slimFrames);
    signals.stackFrameOrderSimilarity = sim;
    const framesReordered = sim !== null && sim < 0.5 && rawFrames.length >= 2;
    if (!missingNeedles.length && framesReordered) {
      return { category: 'diagnostic_order_lost', lowConfidence: false, signals };
    }
    if (hasTruncationMarker && !rawHasMarker && (missingNeedles.length > 0 || framesReordered)) {
      return { category: 'truncation', lowConfidence: false, signals };
    }
  }

  if (missingNeedles.length > 0) {
    const counts = missingNeedles.reduce((acc, n) => ((acc[n.kind] = (acc[n.kind] || 0) + 1), acc), {});
    signals.lostKindCounts = counts;
    // Only bare severity keywords vanished while their facts survived → the
    // parser judged failure lines as noise rather than losing facts.
    const allSeverityOnly = missingNeedles.every((n) => SEVERITY_ONLY_RE.test(n.line));
    if (allSeverityOnly) {
      return { category: 'parser_misidentified_content', lowConfidence: false, signals };
    }
    if (counts.path > 0) return { category: 'path_or_name_lost', lowConfidence: false, signals };
    if (counts.line_number > 0) return { category: 'line_number_lost', lowConfidence: false, signals };
    if (counts.command > 0) return { category: 'command_lost', lowConfidence: false, signals };

    return { category: 'compression_removed_necessary_fact', lowConfidence: false, signals };
  }

  // ── 9. Nothing fired: say so instead of guessing. ────────────────────────
  if (cannotAttribute) {
    signals.note = 'no shared commands between arms and no truncation markers — needle loss cannot be attributed to compression (behavioral divergence)';
  } else {
    signals.note = 'no deterministic compression/judge/environment signal fired';
  }
  return { category: 'unrelated_agent_failure', lowConfidence: true, signals };
}

const SLIMOUT_ARM_ALIASES = new Set(['slimout', 'rtk']); // 'rtk' = pre-rename data

function armKey(arm) {
  if (arm === 'raw') return 'raw';
  if (SLIMOUT_ARM_ALIASES.has(arm)) return 'slimout';
  return null;
}

/**
 * Classify every discordant pair in a results list. Returns one row per
 * discordant cell with its classification attached plus the original run
 * records (so fixture export can re-read transcripts).
 */
function classifyAll(runs, { readFileSync = fs.readFileSync, judgeBundles = [] } = {}) {
  const cells = new Map();
  for (const r of runs || []) {
    if (!r || !r.taskId || !r.arm) continue;
    const key = `${r.taskId}|${r.model}|${r.framework}`;
    if (!cells.has(key)) cells.set(key, {});
    const mapped = armKey(r.arm);
    if (mapped) cells.get(key)[mapped] = r;
  }
  const verdictsByCell = new Map();
  for (const b of judgeBundles || []) {
    if (b && b.taskId) verdictsByCell.set(`${b.taskId}|${b.model}|${b.framework}`, b.verdicts || null);
  }
  const rows = [];
  for (const [key, cell] of cells.entries()) {
    if (!cell.raw || !cell.slimout) continue;
    const rawOk = !!metricsOf(cell.raw).success;
    const slimOk = !!metricsOf(cell.slimout).success;
    if (rawOk === slimOk) continue;
    const [taskId, model, framework] = key.split('|');
    rows.push({
      taskId,
      model,
      framework,
      direction: rawOk ? 'slimout-regression' : 'slimout-win',
      rawRun: cell.raw,
      slimoutRun: cell.slimout,
      ...classifyDisagreement({
        rawRun: cell.raw,
        slimoutRun: cell.slimout,
        judgeVerdicts: verdictsByCell.get(key) || null,
        readFileSync,
      }),
    });
  }
  return rows;
}

function isCompressionCaused(rowOrCategory) {
  const cat = typeof rowOrCategory === 'string' ? rowOrCategory : rowOrCategory && rowOrCategory.category;
  return typeof cat === 'string' && COMPRESSION_CAUSED_PREFIXES.some((p) => cat.startsWith(p));
}

/**
 * Write regression fixtures for every confirmed compression-caused failure:
 * <outDir>/<taskId>.json with both views and the exact needles that must
 * survive. Returns the written file paths.
 */
function exportCompressionFixtures(rows, { outDir, readFileSync = fs.readFileSync, now = new Date().toISOString(), sanitizeName } = {}) {
  const path = require('path');
  let sanitize = sanitizeName;
  if (!sanitize) {
    try { ({ sanitizeName: sanitize } = require('./eval-pipeline-lib')); } catch { sanitize = (s) => String(s); }
  }
  const written = [];
  for (const row of rows || []) {
    if (!isCompressionCaused(row)) continue;
    const fixture = {
      taskId: row.taskId,
      model: row.model,
      framework: row.framework,
      direction: row.direction,
      taxonomyCategory: row.category,
      capturedAt: now,
      rawOutput: safeRead(readFileSync, row.rawRun && row.rawRun.transcriptPath),
      slimoutOutput: safeRead(readFileSync, row.slimoutRun && row.slimoutRun.transcriptPath),
      missingNeedles: ((row.signals && row.signals.missingNeedles) || []).map((n) => (typeof n === 'string' ? n : n.line)),
    };
    fs.mkdirSync(outDir, { recursive: true });
    const target = path.join(outDir, `${sanitize(String(row.taskId))}.json`);
    fs.writeFileSync(target, `${JSON.stringify(fixture, null, 2)}\n`);
    written.push({ taskId: row.taskId, path: target, missingNeedles: fixture.missingNeedles });
  }
  return written;
}

// ---------------------------------------------------------------------------
// CLI — classify a run directory and optionally export regression fixtures.
//   node benchmark/failure-taxonomy.js --runs out/pilot-n5/runs [--judges out/pilot-n5/judges]
//                                        [--fixtures-out test/fixtures/compression-failures] [--json]
// ---------------------------------------------------------------------------

function loadRunRecords(dir, readFileSync = fs.readFileSync) {
  const path = require('path');
  const records = [];
  let files = [];
  try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.json')); } catch { return records; }
  for (const f of files) {
    try {
      const rec = JSON.parse(readFileSync(path.join(dir, f), 'utf8'));
      if (rec && rec.taskId && rec.arm) records.push(rec);
    } catch {}
  }
  return records;
}

function loadJudgeBundles(dir, readFileSync = fs.readFileSync) {
  const path = require('path');
  const bundles = [];
  try {
    for (const f of fs.readdirSync(dir).filter((f2) => f2.endsWith('.json'))) {
      try { bundles.push(JSON.parse(readFileSync(path.join(dir, f), 'utf8'))); } catch {}
    }
  } catch {}
  return bundles;
}

function runCli(argv) {
  const path = require('path');
  let runsDir = null;
  let judgesDir = null;
  let fixturesOut = null;
  let asJson = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--runs') runsDir = argv[++i];
    else if (a.startsWith('--runs=')) runsDir = a.slice('--runs='.length);
    else if (a === '--judges') judgesDir = argv[++i];
    else if (a.startsWith('--judges=')) judgesDir = a.slice('--judges='.length);
    else if (a === '--fixtures-out') fixturesOut = argv[++i];
    else if (a.startsWith('--fixtures-out=')) fixturesOut = a.slice('--fixtures-out='.length);
    else if (a === '--json') asJson = true;
    else throw new Error(`unknown flag: ${a}`);
  }
  if (!runsDir) throw new Error('--runs <dir> is required');
  const runs = loadRunRecords(runsDir);
  const judgeBundles = judgesDir ? loadJudgeBundles(judgesDir) : [];
  const rows = classifyAll(runs, { judgeBundles });
  const counts = {};
  for (const row of rows) counts[row.category] = (counts[row.category] || 0) + 1;
  let fixtureFiles = [];
  if (fixturesOut) {
    fixtureFiles = exportCompressionFixtures(rows, {
      outDir: path.isAbsolute(fixturesOut) ? fixturesOut : path.join(process.cwd(), fixturesOut),
    });
  }
  const payload = { classified: rows.length, taxonomyCounts: counts, lowConfidence: rows.filter((r) => r.lowConfidence).length, fixtures: fixtureFiles };
  if (asJson) {
    console.log(JSON.stringify({ ...payload, rows: rows.map(({ rawRun, slimoutRun, ...rest }) => rest) }, null, 2));
  } else {
    console.log(`[failure-taxonomy] classified ${rows.length} discordant pair(s):`);
    for (const [cat, n] of Object.entries(counts).sort()) console.log(`  ${cat}: ${n}`);
    console.log(`[failure-taxonomy] lowConfidence: ${payload.lowConfidence}`);
    if (fixtureFiles.length) {
      console.log(`[failure-taxonomy] exported ${fixtureFiles.length} compression-caused regression fixture(s):`);
      for (const fx of fixtureFiles) console.log(`  ${fx.taskId} -> ${fx.path} (${fx.missingNeedles.length} needle(s))`);
    }
  }
  return payload;
}

if (require.main === module) {
  try {
    runCli(process.argv.slice(2));
  } catch (e) {
    console.error(`[failure-taxonomy] ${e.message}`);
    process.exitCode = 1;
  }
}

module.exports = {
  TAXONOMY,
  COMPRESSION_CAUSED_PREFIXES,
  TRUNCATION_MARKERS,
  needleDiff,
  transcriptBlocks,
  attributableNeedleLoss,
  errorIdentities,
  stackFrames,
  orderSimilarity,
  classifyDisagreement,
  classifyAll,
  isCompressionCaused,
  exportCompressionFixtures,
  loadRunRecords,
  loadJudgeBundles,
  runCli,
};
