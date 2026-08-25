'use strict';

/**
 * Independent LLM judging for external-benchmark runs.
 *
 * The judge must be independent of every candidate model it scores: a model
 * grading its own outputs is a conflict of interest that no prompt can wash
 * out, so selectJudge refuses the overlap outright. Judge prompts only ever
 * see transcripts that scrubForBlindJudging has already stripped of arm,
 * framework and vendor identifiers.
 *
 * Everything is injectable and offline: judgeRun takes the caller's callModel
 * and NEVER throws — a judge outage degrades to 'unverifiable', never to a
 * crashed harness or (worse) a silently missing verdict.
 */

const { wilsonInterval } = require('../src/equivalence');
const { MODEL_REGISTRY } = require('../src/providers');

const VERDICT_ENUM = ['correct', 'partial', 'incorrect', 'unverifiable'];
const REASON_MAX_WORDS = 50;
// Version of buildJudgePrompt's wording. Any prompt change MUST bump this:
// it is pinned into study judgePolicy so verdicts from different prompt
// versions are never silently compared.
const PROMPT_VERSION = '1';

// ---------------------------------------------------------------------------
// Judge selection
// ---------------------------------------------------------------------------

/**
 * Resolves judging metadata for an independent judge model. Throws when
 * judgeModel appears in candidateModels — that check is the point of the
 * function, not a side effect. Unknown models resolve with provider:null so
 * out-of-registry judges stay usable without pretending to know their vendor.
 */
function selectJudge({ judgeModel, candidateModels }) {
  if (!judgeModel || typeof judgeModel !== 'string') throw new TypeError('judgeModel must be a non-empty string');
  const candidates = (candidateModels || []).map(String);
  if (candidates.includes(judgeModel)) {
    throw new Error(`judge '${judgeModel}' also appears in candidateModels — independence violated`);
  }
  const known = MODEL_REGISTRY.find((m) => m.id === judgeModel) || null;
  return {
    model: judgeModel,
    provider: known ? known.provider : null,
    independent: true,
  };
}

// ---------------------------------------------------------------------------
// Prompt construction + tolerant parsing
// ---------------------------------------------------------------------------

/**
 * Builds the judge prompt from a task and an ALREADY-scrubbed transcript.
 * Scrubbing happens upstream (scrubForBlindJudging); this function deliberately
 * takes transcriptScrubbed as given so it cannot be handed raw, identity-leaking
 * logs by accident.
 */
function buildJudgePrompt({ task, transcriptScrubbed }) {
  return [
    'You are an impartial grader of a coding-agent run.',
    `Allowed verdicts: ${VERDICT_ENUM.join(', ')}.`,
    'Judge ONLY whether the agent accomplished the task below; ignore style.',
    '',
    '## Task',
    task && task.prompt ? task.prompt : '(see task directory)',
    task && task.taskDir ? `Task directory: ${task.taskDir}` : '',
    task && task.tests && task.tests.pass ? `Verification command: ${task.tests.pass}` : '',
    '',
    '## Agent transcript (identity-scrubbed)',
    '<transcript>',
    String(transcriptScrubbed == null ? '' : transcriptScrubbed),
    '</transcript>',
    '',
    'Respond with STRICT JSON only, no prose outside the object:',
    '{"verdict": "correct|partial|incorrect|unverifiable", "reason": "<= 50 words", "evidenceSpan": "short quote from the transcript"}',
  ].filter((l) => l !== '').join('\n');
}

function clipToWords(text, maxWords) {
  const words = String(text).split(/\s+/).filter(Boolean);
  return words.length <= maxWords ? words.join(' ') : `${words.slice(0, maxWords).join(' ')}`;
}

/**
 * Extracts {verdict, reason, evidenceSpan} from model output that may arrive
 * fenced in markdown, prefixed by prose, or pretty-printed. Returns null on
 * garbage rather than guessing; enforces VERDICT_ENUM and clips reason to 50
 * words so downstream records have a stable shape.
 */
function parseVerdictJson(text) {
  const raw = String(text == null ? '' : text).trim();
  if (!raw) return null;
  const unfenced = raw.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '').trim();
  let obj = null;
  try { obj = JSON.parse(unfenced); } catch { /* fall through */ }
  if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) {
    const start = unfenced.indexOf('{');
    const end = unfenced.lastIndexOf('}');
    if (start === -1 || end <= start) return null;
    try { obj = JSON.parse(unfenced.slice(start, end + 1)); } catch { return null; }
  }
  if (!obj || typeof obj !== 'object') return null;
  const verdict = typeof obj.verdict === 'string' ? obj.verdict.trim().toLowerCase() : null;
  if (!VERDICT_ENUM.includes(verdict)) return null;
  return {
    verdict,
    reason: clipToWords(typeof obj.reason === 'string' ? obj.reason : '', REASON_MAX_WORDS),
    evidenceSpan: typeof obj.evidenceSpan === 'string' ? obj.evidenceSpan : null,
  };
}

// ---------------------------------------------------------------------------
// Judging a single run record
// ---------------------------------------------------------------------------

/**
 * Judges one run record via an INJECTED callModel(modelId, prompt). Never
 * throws: provider errors and unparsable output both degrade to
 * {verdict:'unverifiable', error} so one flaky judge call cannot abort a
 * 1,000-task sweep. Sync and async callModel are both accepted.
 */
async function judgeRun(runRecord, { callModel, judge }) {
  if (typeof callModel !== 'function') {
    return { taskId: (runRecord && runRecord.taskId) ?? null, judge: judge && judge.model, verdict: 'unverifiable', error: 'callModel must be a function' };
  }
  const base = {
    taskId: runRecord && runRecord.taskId !== undefined ? runRecord.taskId : null,
    arm: runRecord && runRecord.arm !== undefined ? runRecord.arm : null,
    model: runRecord && runRecord.model !== undefined ? runRecord.model : null,
    judge: judge && judge.model,
  };
  const task = runRecord && runRecord.task ? runRecord.task : runRecord;
  const transcript = (runRecord && (runRecord.transcriptScrubbed ?? runRecord.transcript)) || '';
  let text;
  try {
    text = await Promise.resolve(callModel(judge.model, buildJudgePrompt({ task, transcriptScrubbed: transcript }), runRecord));
  } catch (e) {
    return { ...base, verdict: 'unverifiable', error: String((e && e.message) || e) };
  }
  const parsed = parseVerdictJson(typeof text === 'string' ? text : (text && (text.text ?? text.response)) || '');
  if (!parsed) return { ...base, verdict: 'unverifiable', error: 'judge returned unparsable output' };
  return { ...base, ...parsed };
}

// ---------------------------------------------------------------------------
// Agreement statistics
// ---------------------------------------------------------------------------

/** Normalizes Map-or-array input into [{taskId, verdict, success}] rows. */
function normalizeRows(verdictsByTask) {
  const entries = verdictsByTask instanceof Map
    ? [...verdictsByTask.entries()].map(([taskId, v]) => ({ taskId, ...(typeof v === 'object' && v ? v : { verdict: v }) }))
    : Array.isArray(verdictsByTask) ? verdictsByTask : [];
  return entries.filter(Boolean).map((r, i) => ({
    taskId: r.taskId !== undefined ? r.taskId : i,
    verdict: r.verdict,
    success: !!(r.success ?? r.passed ?? r.outcome),
  }));
}

/**
 * How often the judge's 'correct' verdict matches the harness's own binary
 * outcome. This is calibration, not ground truth: the CI quantifies how much
 * the rate could move at this n. Wilson interval delegated to
 * src/equivalence.js — one implementation of the interval across the repo.
 */
function agreementStats(verdictsByTask) {
  const rows = normalizeRows(verdictsByTask);
  const agreed = rows.filter((r) => (r.verdict === 'correct') === r.success).length;
  const n = rows.length;
  return {
    n,
    agreed,
    rate: n ? agreed / n : 0,
    wilson: wilsonInterval(agreed, n),
  };
}

module.exports = {
  VERDICT_ENUM,
  REASON_MAX_WORDS,
  PROMPT_VERSION,
  selectJudge,
  buildJudgePrompt,
  parseVerdictJson,
  judgeRun,
  normalizeRows,
  agreementStats,
};
