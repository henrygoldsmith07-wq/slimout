'use strict';

/**
 * Success-state taxonomy for the locked confirmatory study.
 *
 * Pair states (mutually exclusive):
 *   PASS              both arms succeeded
 *   FAIL              both arms failed
 *   RAW_ONLY_PASS     raw passed, slimout failed        (discordant, harm)
 *   SLIMOUT_ONLY_PASS slimout passed, raw failed       (discordant, benefit)
 *   UNEVALUABLE_INFRA infrastructure/timeout/crash invalidated an arm
 *   UNEVALUABLE_JUDGE no deterministic verification AND judge unverifiable
 *   PARTIAL_PAIR      at least one arm never completed (session kill etc.)
 *
 * Judge-unverifiable resolution (explicit, not silent):
 *   If the task recorded a deterministic verification result
 *   (metrics.testPass !== null/undefined), that result is AUTHORITATIVE and
 *   the judge verdict is advisory. Only when there is no deterministic result
 *   AND the judge could not verify does the pair become UNEVALUABLE_JUDGE.
 */

const STATE = {
  PASS: 'PASS',
  FAIL: 'FAIL',
  RAW_ONLY_PASS: 'RAW_ONLY_PASS',
  SLIMOUT_ONLY_PASS: 'SLIMOUT_ONLY_PASS',
  UNEVALUABLE_INFRA: 'UNEVALUABLE_INFRA',
  UNEVALUABLE_JUDGE: 'UNEVALUABLE_JUDGE',
  PARTIAL_PAIR: 'PARTIAL_PAIR',
};

function armCompleted(run) {
  return !!run && !!run.metrics && typeof run.metrics.success === 'boolean';
}

function armSuccess(run) {
  // Deterministic verification wins when present; judge fills the gap.
  const m = run.metrics || {};
  if (m.testPass === true) return true;
  if (m.testPass === false) return false;
  const jv = m.judgeVerdict || (run.judge && run.judge.verdict);
  if (jv === 'correct') return true;
  if (jv === 'incorrect') return false;
  return null; // unverifiable
}

/**
 * Classify one pair. Returns {state, successRaw, successSlimout}.
 */
function classifyPair({ rawRun, slimRun }) {
  const rawDone = armCompleted(rawRun);
  const slimDone = armCompleted(slimRun);
  if (!rawDone || !slimDone) return { state: STATE.PARTIAL_PAIR, successRaw: null, successSlimout: null };

  const infra = /timeout|crash|infrastructure/i.test(
    `${rawRun.metrics?.failureMode || ''} ${slimRun.metrics?.failureMode || ''} ${rawRun.infraError?.kind || ''}`
  );
  if (infra) return { state: STATE.UNEVALUABLE_INFRA, successRaw: null, successSlimout: null };

  const sr = armSuccess(rawRun);
  const ss = armSuccess(slimRun);
  if (sr == null || ss == null) return { state: STATE.UNEVALUABLE_JUDGE, successRaw: null, successSlimout: null };

  if (sr && ss) return { state: STATE.PASS, successRaw: true, successSlimout: true };
  if (!sr && !ss) return { state: STATE.FAIL, successRaw: false, successSlimout: false };
  return sr ? { state: STATE.RAW_ONLY_PASS, successRaw: true, successSlimout: false }
            : { state: STATE.SLIMOUT_ONLY_PASS, successRaw: false, successSlimout: true };
}

/** Separated denominators — every count reported, nothing hidden. */
function denominators({ sampled, runs }) {
  const byKey = new Map();
  for (const r of runs || []) {
    if (!r?.taskId || (r.arm !== 'raw' && r.arm !== 'slimout')) continue;
    const k = r.taskId;
    if (!byKey.has(k)) byKey.set(k, {});
    byKey.get(k)[r.arm] = r;
  }
  const states = { PASS: 0, FAIL: 0, RAW_ONLY_PASS: 0, SLIMOUT_ONLY_PASS: 0, UNEVALUABLE_INFRA: 0, UNEVALUABLE_JUDGE: 0, PARTIAL_PAIR: 0 };
  let timeouts = 0;
  const detail = [];
  for (const [taskId, arms] of byKey) {
    const c = classifyPair({ rawRun: arms.raw, slimRun: arms.slimout });
    states[c.state]++;
    if ([arms.raw, arms.slimout].some((a) => a && /timeout/i.test(a.metrics?.failureMode || ''))) timeouts++;
    detail.push({ taskId, state: c.state, successRaw: c.successRaw, successSlimout: c.successSlimout });
  }
  const completedRaw = [...byKey.values()].filter((a) => a.raw).length;
  const completedSlim = [...byKey.values()].filter((a) => a.slimout).length;
  return {
    sampled: sampled ?? byKey.size,
    completedRawRuns: completedRaw,
    completedSlimoutRuns: completedSlim,
    completePairs: completedRaw === completedSlim ? byKey.size : [...byKey.values()].filter((a) => a.raw && a.slimout).length,
    evaluablePairs: states.PASS + states.FAIL + states.RAW_ONLY_PASS + states.SLIMOUT_ONLY_PASS,
    judgeUnverifiable: states.UNEVALUABLE_JUDGE,
    infraInvalid: states.UNEVALUABLE_INFRA,
    timeouts,
    partialPairs: states.PARTIAL_PAIR,
    states,
    detail,
  };
}

module.exports = { STATE, classifyPair, denominators, armCompleted, armSuccess };
