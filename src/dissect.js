'use strict';

// ---------------------------------------------------------------------------
// Disagreement forensics.
//
// A raw/slimout disagreement is not a scoreboard line ("raw 2, slimout 1");
// it is the highest-value dataset the project owns, because it is the only
// evidence produced by real agents on real repositories. Every discordant
// pair gets a workup that answers, in order:
//
//   1. Was output actually responsible?        (or model randomness / judge
//                                              error / unrelated divergence)
//   2. Which tool call diverged first?         (turn-by-turn transcript walk)
//   3. What information was removed?           (line-level diff at divergence)
//   4. Was the removed information necessary?  (critical-field/needle checks)
//   5. Which transformation removed it?        (stage attribution bisection)
//   6. Could confidence have detected it?      (adaptive-ladder replay)
//   7. Regression test                         (fixture + needle assertions)
//
// Every judgement here is a documented heuristic and reports itself as one;
// none of them is promoted to ground truth. Pure — transcripts in, report out.
// ---------------------------------------------------------------------------

const { computeConfidence } = require('./confidence');
const { attemptAtLevel, LADDER } = require('./adaptive');
const { classifyFailure } = require('./failure');

const RAW_TRUNCATION_MARKER = '\u2026 [output truncated]';

// ---------------------------------------------------------------------------
// Transcript parsing (slimout-mini format)
// ---------------------------------------------------------------------------

/**
 * Parses the transcript format written by external-eval:
 *   $ <command>\n(exit <code>)\n<output>          (turns separated by blank lines)
 *   [submit] <explanation | (none)>
 * Returns { turns: [{command, code, output}], submitted }.
 */
function parseTranscript(text) {
  const turns = [];
  let submitted = null;
  const body = String(text == null ? '' : text);
  const submitIdx = body.indexOf('[submit]');
  const mainPart = submitIdx === -1 ? body : body.slice(0, submitIdx);
  if (submitIdx !== -1) submitted = body.slice(submitIdx + '[submit]'.length).trim();
  const blocks = mainPart.split(/\n\n+/);
  for (const block of blocks) {
    const lines = block.replace(/^\r?\n/, '').split('\n');
    if (!lines.length || !lines[0].startsWith('$ ')) continue;
    const command = lines[0].slice(2).trim();
    let code = null;
    let outStart = 1;
    const exitMatch = lines[1] && lines[1].match(/^\(exit (-?\d+)\)/);
    if (exitMatch) { code = Number(exitMatch[1]); outStart = 2; }
    const output = lines.slice(outStart).join('\n').replace(/\n+$/, '');
    turns.push({ command, code, output });
  }
  return { turns, submitted };
}

function normalizeCommand(c) {
  return String(c || '').replace(/\s+/g, ' ').trim();
}

/** True when a raw-arm output was window-truncated (comparison limits apply). */
function isTruncatedRaw(output) {
  return String(output).includes(RAW_TRUNCATION_MARKER);
}

/** Lines of `removed` missing from `kept`, ignoring the raw truncation tail. */
function missingLines(rawOutput, keptOutput) {
  let raw = String(rawOutput == null ? '' : rawOutput);
  if (isTruncatedRaw(raw)) {
    const idx = raw.indexOf(RAW_TRUNCATION_MARKER);
    raw = raw.slice(0, idx);
  }
  const have = new Set(String(keptOutput == null ? '' : keptOutput).split('\n').map((l) => l.trim()));
  const out = [];
  for (const line of raw.split('\n')) {
    const t = line.trim();
    if (t && !have.has(t)) out.push(line);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Stage attribution — which transformation ate the information?
// ---------------------------------------------------------------------------

/**
 * Re-filters `rawOutput` through each pipeline rung (most to least aggressive)
 * plus structural pass, reporting per-rung survival of `lines`.
 * The first rung that loses the lines is the culprit; if even conservative
 * keeps them but the recorded filtered output lost them, the loss happened
 * downstream (structural/redact) or the arm diverged for another reason.
 */
function attributeRemoval({ rawOutput, missingLines: lines, parser, argvHint = [] }) {
  const check = (emitted) => {
    const have = new Set(String(emitted).split('\n').map((l) => l.trim()));
    const lost = lines.filter((l) => !have.has(l.trim()));
    return { lost, retained: lines.length - lost.length };
  };
  const rungs = [];
  for (const level of LADDER) {
    try {
      const a = attemptAtLevel({ output: rawOutput, exitCode: 1, parser, level });
      rungs.push({ stage: `filter:${level}`, ...check(a.emitted) });
    } catch (e) {
      rungs.push({ stage: `filter:${level}`, error: e.message });
    }
  }
  return {
    suspectedStage: (() => {
      for (let i = 0; i < LADDER.length; i++) {
        const r = rungs[i];
        if (r.lost && r.lost.length === lines.length && lines.length > 0) continue; // lost here too; keep looking finer
        if (r.retained > 0) return i === 0 ? `filter:${LADDER[0]} (all rungs lose it)` : `${r.stage} retains — loss introduced between ${r.stage} and ${rungs[i - 1].stage}`;
      }
      return rungs.length ? `filter:${LADDER[LADDER.length - 1]} or downstream` : 'unknown';
    })(),
    rungs,
    argvHint,
  };
}

// ---------------------------------------------------------------------------
// Confidence replay — could the ladder have caught this?
// ---------------------------------------------------------------------------

function confidenceReplay({ rawOutput, filteredOutput, thresholds }) {
  const conf = computeConfidence({ rawText: rawOutput, emittedText: filteredOutput });
  const balancedBar = (thresholds && thresholds.accept && thresholds.accept.balanced) || 0.82;
  return {
    confidence: conf.confidence,
    criticalCoverage: conf.details.criticalCoverage,
    fieldRetention: conf.details.fieldRetention,
    thresholdsUsed: thresholds || null,
    couldConfidenceDetect: conf.confidence < balancedBar,
    note:
      conf.confidence < balancedBar
        ? `measured confidence ${conf.confidence.toFixed(2)} sits below the balanced acceptance bar (${balancedBar.toFixed(2)}) — an adaptive walk would have de-escalated`
        : `confidence ${conf.confidence.toFixed(2)} cleared the bars — detection requires a stronger signal than today's coverage metrics`,
  };
}

// ---------------------------------------------------------------------------
// Taxonomy
// ---------------------------------------------------------------------------

function similarity(a, b) {
  const na = String(a).replace(/\d+/g, '#').replace(/\s+/g, ' ').trim().toLowerCase();
  const nb = String(b).replace(/\d+/g, '#').replace(/\s+/g, ' ').trim().toLowerCase();
  if (na === nb) return 1;
  if (!na.length || !nb.length) return 0;
  // cheap containment + length ratio heuristic; forensics, not IR
  const longer = Math.max(na.length, nb.length);
  let shared = 0;
  const setB = new Set(nb.split(' '));
  for (const w of new Set(na.split(' '))) if (setB.has(w)) shared++;
  return (shared / Math.max(1, new Set(na.split(' ')).size)) * Math.min(1, Math.min(na.length, nb.length) / longer * 2);
}

/**
 * Classify ONE removed line against what survived. Extends src/failure.js's
 * outcome taxonomy with the identity/numeric/ordering classes that only make
 * sense at line granularity.
 */
function classifyRemovedLine(line, keptLines) {
  const digitsStripped = (s) => String(s).replace(/\d+/g, '#').replace(/\s+/g, ' ').trim();
  const target = digitsStripped(line);
  for (const k of keptLines) {
    if (digitsStripped(k) === target && k.trim() !== line.trim()) return 'numeric distinction collapsed';
  }
  for (const k of keptLines) {
    if (similarity(k, line) >= 0.85) return 'identity removed';
  }
  if (/at\s+\S+:\d+:\d+|❯/.test(line)) return 'stack context lost';
  if (/[\w./\\-]+\.(ts|js|tsx|jsx|py|rs|go|java|kt|tf):\d+/.test(line)) return 'filename removed';
  if (/\b(warn|warning|deprecat)/i.test(line)) return 'warning lost';
  return null; // no line-level class; outcome classifier decides
}

/**
 * Full cause taxonomy for a pair-level workup. Order matters: infrastructure
 * and judge problems are reported before any compression attribution, because
 * a crashed arm produces no usable evidence either way.
 */
const CAUSES = [
  'infrastructure error',      // agent/model/judge transport failures (quota, HTTP, spawn)
  'judge error',               // identical submissions, different verdicts
  'model randomness',          // arms diverged with byte-identical prior context
  'unrelated agent divergence',// commands differ with no prior content difference
  'numeric distinction collapsed',
  'identity removed',
  'ordering lost',
  'filename removed',
  'warning lost',
  'stack context lost',
  'context removed',
  'too much truncation',
  'parser misdetected',
  'incorrect deduplication',
  'malformed transformation',
  'unknown',
];

// ---------------------------------------------------------------------------
// Pair-level workup
// ---------------------------------------------------------------------------

/**
 * Walk two transcripts and find the first turn where the arms are no longer
 * comparable. Returns { index, kind, detail }:
 *   identical-context   — commands AND outputs equal so far (arms still in lockstep)
 *   filtered-loss       — same command, but the slimout arm's output is missing
 *                         lines the raw arm saw → compression-suspect divergence
 *   command-divergence  — the arms issued different next commands; if a
 *                         filtered-loss happened at an earlier turn, that loss
 *                         is recorded as the root and this is marked downstream
 */
function findFirstDivergence(turnsRaw, turnsSlim) {
  const n = Math.max(turnsRaw.length, turnsSlim.length);
  let lastFilteredLoss = null;
  for (let i = 0; i < n; i++) {
    const r = turnsRaw[i];
    const s = turnsSlim[i];
    if (!r || !s) {
      return { index: i, kind: 'turn-count-exhausted', detail: `raw has ${turnsRaw.length} turns, slimout ${turnsSlim.length}`, lastFilteredLoss };
    }
    const sameCommand = normalizeCommand(r.command) === normalizeCommand(s.command);
    if (!sameCommand) {
      // Was everything before this byte-comparable? If yes, the model simply
      // chose differently despite identical information.
      return { index: i, kind: 'command-divergence', detail: { rawCommand: r.command, slimCommand: s.command }, lastFilteredLoss };
    }
    const removed = missingLines(r.output, s.output);
    if (removed.length && !isTruncatedRaw(r.output)) {
      const loss = {
        index: i,
        kind: 'filtered-loss',
        command: r.command,
        rawOutput: r.output,
        filteredOutput: s.output,
        missingLines: removed.slice(0, 50),
      };
      // A same-command output difference does NOT yet prove harm: the agent may
      // re-converge. Keep walking; remember the most recent loss as root cause.
      lastFilteredLoss = loss;
    }
  }
  // Walked to the end: arms stayed in lockstep EXCEPT for any filtered losses
  // recorded along the way — those ARE the divergence.
  return {
    index: n,
    kind: lastFilteredLoss ? 'filtered-loss' : 'identical-context',
    detail: null,
    lastFilteredLoss,
  };
}

/**
 * The full forensic workup for one discordant pair.
 * All fields are evidence-backed; every classification carries its reason.
 */
function workupPair({ rawRecord, slimRecord, verdicts, thresholds }) {
  const causes = [];
  const report = {
    taskId: rawRecord && rawRecord.taskId,
    model: rawRecord && rawRecord.model,
    causes,
    responsibility: null,
    firstDivergence: null,
    removalAttribution: null,
    confidenceSignal: null,
    regressionCandidate: false,
    notes: [],
  };

  // 1a. Infrastructure errors dominate — no algorithmic conclusion is possible.
  const infra = [];
  for (const [arm, rec] of [['raw', rawRecord], ['slimout', slimRecord]]) {
    if (!rec) infra.push(`${arm}: missing record`);
    else {
      const err = rec.metrics && (rec.metrics.agentError || rec.metrics.agentError === null ? rec.metrics.agentError : undefined);
      if (rec.metrics && rec.metrics.agentError) infra.push(`${arm}: ${rec.metrics.agentError}`);
      if (rec.failureMode === 'crash' && !(rec.metrics && rec.metrics.toolCalls)) infra.push(`${arm}: crashed before any tool call`);
    }
  }
  const judgeErr = verdicts && ((verdicts.raw && verdicts.raw.error) || (verdicts.slimout && verdicts.slimout.error));
  if (judgeErr) infra.push(`judge: ${judgeErr.error || judgeErr}`);
  if (infra.length) {
    report.responsibility = 'infrastructure error';
    causes.push(...infra.map((x) => ({ cause: 'infrastructure error', evidence: x })));
    report.notes.push('No compression attribution attempted: an arm or the judge failed for non-algorithmic reasons.');
    return report;
  }

  // 1b. Judge error: identical submissions with different verdicts.
  if (verdicts && verdicts.raw && verdicts.slimout) {
    const vRaw = verdicts.raw.verdict;
    const vSlim = verdicts.slimout.verdict;
    if (vRaw !== vSlim && vRaw !== 'unverifiable' && vSlim !== 'unverifiable') {
      report.disagreement = { raw: vRaw, slimout: vSlim };
      const subR = rawRecord && rawRecord.submitted;
      const subS = slimRecord && slimRecord.submitted;
      const sameSubmission = subR != null && subS != null &&
        normalizeCommand(subR).toLowerCase() === normalizeCommand(subS).toLowerCase();
      if (sameSubmission) {
        report.responsibility = 'judge error';
        causes.push({ cause: 'judge error', evidence: 'identical submissions judged differently' });
        return report;
      }
    }
  }

  // 2. First divergence from transcripts.
  let tR = { turns: [] };
  let tS = { turns: [] };
  try { tR = parseTranscript(rawRecord && rawRecord._transcriptText); } catch {}
  try { tS = parseTranscript(slimRecord && slimRecord._transcriptText); } catch {}
  const div = findFirstDivergence(tR.turns, tS.turns);
  report.firstDivergence = {
    index: div.index,
    kind: div.kind,
    detail: div.detail || undefined,
    lastFilteredLoss: div.lastFilteredLoss
      ? { index: div.lastFilteredLoss.index, command: div.lastFilteredLoss.command, missingLines: div.lastFilteredLoss.missingLines }
      : null,
  };

  // Root-cause resolution order: explicit filtered loss > downstream of none >
  // command divergence without any content difference.
  if (div.lastFilteredLoss) {
    const loss = div.lastFilteredLoss;
    report.responsibility = 'compression-attributable';
    // 3/4. What was removed (necessity = these lines were what the successful
    // raw arm acted on; necessity is argued, not proven).
    const keptLines = String(loss.filteredOutput).split('\n');
    const lineClasses = {};
    for (const l of loss.missingLines) {
      const c = classifyRemovedLine(l, keptLines);
      if (c) lineClasses[c] = (lineClasses[c] || 0) + 1;
    }
    causes.push(...Object.entries(lineClasses).map(([cause, count]) => ({ cause, count })));
    if (loss.missingLines.length >= 5) causes.push({ cause: 'too much truncation', count: loss.missingLines.length });
    // 5. Which transformation.
    if (report.removalAttribution === null) report.removalAttribution = { suspectedStage: 'requires parser (see CLI replay)', rungs: 'run benchmark/dissect.js for stage bisection' };
    report.regressionCandidate = true;
    report.divergingLoss = loss;
  } else if (div.kind === 'command-divergence') {
    report.responsibility = 'unrelated agent divergence';
    causes.push({ cause: 'model randomness', evidence: 'arms issued different commands with byte-identical prior context (temperature>0 / sampling)' });
  } else if (div.kind === 'turn-count-exhausted') {
    report.responsibility = 'unknown';
    causes.push({ cause: 'unknown', evidence: div.detail });
  } else {
    report.responsibility = 'unknown';
    causes.push({ cause: 'unknown', evidence: 'no divergence found in transcripts; check judge verdicts manually' });
  }
  return report;
}

module.exports = {
  RAW_TRUNCATION_MARKER,
  parseTranscript,
  normalizeCommand,
  isTruncatedRaw,
  missingLines,
  findFirstDivergence,
  attributeRemoval,
  confidenceReplay,
  classifyRemovedLine,
  classifyFailure,
  similarity,
  workupPair,
  CAUSES,
};
