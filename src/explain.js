'use strict';

function classifyLine(line, rules) {
  for (const r of rules) {
    if (r.re.test(line)) return { kept: r.keep, reason: r.reason };
  }
  return { kept: false, reason: 'no rule matched — dropped' };
}

function explainLines(lines, rules) {
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const { kept, reason } = classifyLine(line, rules);
    out.push({ i: i + 1, kept, reason, line });
  }
  return out;
}

function formatExplain(explained) {
  const kept = explained.filter((e) => e.kept).length;
  const dropped = explained.length - kept;
  const hasScore = explained.some(e => e.score != null);
  const header = hasScore
    ? '  K score  #  reason                              line (truncated to 120 chars)'
    : '  K  #  reason                              line (truncated to 140 chars)';
  const lines = [
    `slimout --explain — per-line retention trace (${kept} kept / ${dropped} dropped / ${explained.length} total)${hasScore ? ' — score = semantic priority (100=error, 0=noise)' : ''}`,
    header,
    '  ────────────────────────────────────────────────────────────────────────────',
  ];
  for (const e of explained) {
    const k = e.kept ? '✓' : '·';
    const num = String(e.i).padStart(4, ' ');
    const reason = (e.reason || '').padEnd(30, ' ').slice(0, 30);
    const score = hasScore ? String(e.score != null ? e.score : '-').padStart(3, ' ') + ' ' : '';
    const preview = e.line.slice(0, hasScore ? 120 : 140);
    lines.push(`  ${k} ${score}${num}  ${reason}  ${preview}`);
  }
  return lines.join('\n');
}

/**
 * Mark each raw line with whether it survived VERBATIM.
 *
 * The `K` column above is derived from `parser.rules`: "some rule said keep".
 * That is not the same thing as "this line is in the output". A line can match
 * a keep-rule and still be dropped by the level's line budget, and a line can be
 * dropped by a rule and still come back because a later pass re-introduced it.
 *
 * Reporting the rule verdict as if it were the outcome is how `--explain` ended
 * up describing a pipeline it was not running. This measures the actual result
 * by set-membership against the emitted lines.
 *
 * A line absent verbatim may have been merged or reformatted rather than lost
 * (the search and diff parsers deliberately rewrite), so it is labelled as such
 * rather than as a failure.
 */
function annotateActualRetention(explained, emittedText) {
  const present = new Set(String(emittedText || '').split('\n').map((l) => l.trimEnd()));
  let kept = 0;
  let reformatted = 0;
  const out = [];
  for (const e of explained) {
    const survived = present.has(e.line.trimEnd());
    if (survived) kept++;
    // A dropped-but-informative line may have been re-expressed: its subject
    // facts are still present, just not as this exact line.
    else if (e.kept) reformatted++;
    out.push({ ...e, survived });
  }
  return { rows: out, survived: kept, reformatted };
}

/**
 * The decision summary: WHY this output looks the way it does.
 *
 * The per-line trace explains what the rules did. It cannot explain the
 * adaptive ladder, because the ladder is a per-call decision made across
 * candidate rungs and is not derivable from any single rule set. Nor can it
 * explain the two signals that actually decide whether compression is safe —
 * the confidence score and the subject-fact retention measurement.
 *
 * Everything here is read from the result object, so this block cannot disagree
 * with what the pipeline did. If a number appears here it is the number that was
 * used.
 */
function formatDecisionSummary(result) {
  if (!result) return '';
  const ad = result.adaptiveDetail || {};
  const conf = result.confidence || {};
  const subj = result.subject || ad.subject || null;
  const L = [];

  L.push('slimout --explain — decision');
  L.push(`  parser          ${result.parser || '?'}${ad.parserReason ? `  (${ad.parserReason})` : ''}`);
  L.push(`  level chosen    ${result.level || '?'}${ad.level && ad.level !== result.level ? `  (adaptive: ${ad.level})` : ''}`);
  if (ad.failOpen) {
    L.push(`  fail-open       YES (${ad.failOpenKind || 'unspecified'}) — ${ad.failOpenReason || 'no rung cleared its bar'}`);
  } else if (ad.reason) {
    L.push(`  rationale       ${ad.reason}`);
  }

  // The confidence score is reported with its caveat, because its failure mode
  // is silent: both terms return 1 when the raw output has no error-shaped
  // lines, so a 1.00 can mean "nothing was understood" rather than "everything
  // was kept". `measurable` says which.
  const confNum = ad.confidence != null ? ad.confidence : conf.confidence;
  if (confNum != null) {
    const vacuous = conf.measurable === false;
    L.push(`  confidence      ${confNum.toFixed(2)}${vacuous ? '  (VACUOUS — no error-shaped lines in the input, so this number carries no evidence)' : ''}`);
  }

  if (subj && subj.measurable) {
    const pct = (v) => `${Math.round(v * 100)}%`;
    // Reported in terms of UNACCOUNTED loss, because that is the number that
    // means something to whoever is reading this.
    //
    // Printing raw retention made a legitimate, disclosed cap look like a
    // catastrophe: `kubectl get pods -o json` over 200 pods, reduced to 21 with
    // `… 180 items omitted …`, was reported as `22/201 hard retained (11%)`
    // followed by `dropped app-15, app-16, app-17`. Every figure in that line is
    // true and the conclusion it invites is completely wrong — the operator is
    // told 89% of the records vanished when the output said so on its own first
    // line. A safety report that cries wolf on correct behaviour trains people to
    // ignore it.
    if (subj.silentLoss === false) {
      const omitted = subj.disclosed || 0;
      L.push(`  subject facts   ${subj.hardRetained}/${subj.hardTotal} hard retained (${pct(subj.hardCoverage)})`
        + (omitted
          ? ` — all accounted for: ${omitted} omission(s) declared in the output`
          : ` — all accounted for`));
    } else {
      L.push(`  subject facts   ${subj.hardRetained}/${subj.hardTotal} hard retained (${pct(subj.hardCoverage)})`
        + `${subj.softTotal ? `, ${subj.softRetained}/${subj.softTotal} soft (${pct(subj.coverage)})` : ''}`);
      if (subj.silentMissing != null) {
        L.push(`  unaccounted     ${subj.silentMissing} fact(s) dropped without being declared — this is the failure mode to worry about`);
      }
    }
    // Only name dropped facts when they were NOT accounted for. Listing declared
    // omissions as "dropped" is the same alarm without the cause.
    const worst = (subj.silentLoss === false ? [] : (subj.missing || [])).filter(Boolean).slice(0, 3);
    if (worst.length) L.push(`  dropped         ${worst.join(', ')}`);
  } else if (subj) {
    L.push('  subject facts   none detected — nothing measurable to lose');
  }

  if (Array.isArray(ad.ladder) && ad.ladder.length) {
    L.push('  ladder walk:');
    for (const a of ad.ladder) {
      const verdict = a.accepted ? 'ACCEPTED' : 'refused';
      const why = a.vetoReason
        ? a.vetoReason
        : a.acceptedVia === 'subject-retention'
          ? `subject retention ${pctHard(a.subject)} cleared the bar`
          : `confidence ${a.confidence != null ? a.confidence.toFixed(2) : '?'} vs bar ${a.threshold}`;
      const extra = a.riskOverridden ? `  [risk gate: ${a.riskOverridden}]` : '';
      L.push(`    ${String(a.level).padEnd(12)} ${verdict.padEnd(8)} ${why}${extra}`);
    }
  }

  // ---- context intelligence ----------------------------------------------
  //
  // The three inputs that used to be invisible: which declarative rule applied,
  // whether the agent had seen this before, and whether the removed text is
  // still reachable. Without these a reader can see WHAT was emitted but not
  // WHY, nor whether they can undo it.
  if (result.policies && result.policies.matched && result.policies.matched.length) {
    L.push('  policy:');
    for (const m of result.policies.matched) {
      L.push(`    ${m.match} -> ${m.action}${m.reason ? `  (${m.reason})` : ''}`);
    }
  }

  if (result.novelty) {
    const n = result.novelty;
    L.push(`  novelty         ${n.status}${n.basis ? ` (${n.basis})` : ''} — ${n.unchangedLines} line(s) already seen, `
      + `${n.addedLines} new, ${n.removedLines} gone (similarity ${Math.round((n.similarity || 0) * 100)}%)`);
  }

  if (result.recovery) {
    L.push(`  recoverable     ${result.recovery.ref} — ${result.recovery.lines} line(s), ${result.recovery.bytes} bytes `
      + `(slimout expand ${result.recovery.ref})`);
  } else if (result.emittedChars < result.rawChars) {
    // Saying nothing here would imply everything is in the emitted text, which
    // is exactly the assumption the recovery feature exists to remove.
    L.push('  recoverable     no — content was removed and no reference was stored '
      + '(storage disabled, below the size floor, or the store was unavailable)');
  }

  return L.join('\n');
}

function pctHard(subject) {
  return subject && subject.measurable ? `${Math.round(subject.hardCoverage * 100)}%` : 'n/a';
}

module.exports = { classifyLine, explainLines, formatExplain, annotateActualRetention, formatDecisionSummary };
