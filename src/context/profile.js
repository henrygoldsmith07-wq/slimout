'use strict';

/**
 * SLIMOUT Project Profile — what this project's agent traffic actually looks like.
 *
 * ------------------------------------------------------------------
 * WHY THIS EXISTS
 * ------------------------------------------------------------------
 * Slimout records every invocation (src/stats.js) and keeps every dropped
 * buffer (src/context/store.js), but nothing joins the two into an answer to
 * "how is this project actually using me?" — which commands dominate, which
 * formats it cannot handle, how often compression was refused for safety.
 *
 * ------------------------------------------------------------------
 * WHAT IT DELIBERATELY IS NOT
 * ------------------------------------------------------------------
 * It is NOT self-learning. It computes a report from data that is already on
 * disk and changes NO behaviour on its own. §8 is explicit that a profile must
 * not "silently change behaviour without visibility", and the cheapest way to
 * guarantee that is for the profile to have no write path into the compression
 * decision at all: it reads, it summarises, and a human (or an explicit config
 * change) decides what to do with it.
 *
 * Every number here is either counted from stats.json or counted from the
 * context store. Nothing is modelled, extrapolated or estimated, so there are
 * no confidence intervals to get wrong — and where a number cannot be derived
 * it is reported as absent rather than filled in.
 *
 * Reads only. Never writes.
 */

const { ContextStore } = require('./store');
const { capabilitiesFor } = require('./capabilities');

/**
 * Build a profile for one project.
 *
 * @returns {{available, commands, totals, context, formats, safety, notes}}
 */
function buildProfile(cwd, options = {}) {
  const out = {
    available: false,
    generatedAt: new Date().toISOString(),
    commands: { observed: 0, top: [], mostExpensive: [], leastCompressed: [], mostCompressed: [] },
    totals: { rawChars: 0, emittedChars: 0, savedChars: 0, reductionPct: null },
    context: { entries: 0, bytes: 0, repeatedCommands: 0, recovered: null },
    formats: { parsers: [], unknown: [] },
    safety: { refusals: null, redactions: null, evictions: 0 },
    notes: [],
  };

  // ---- command statistics (recorded by stats.js) --------------------------
  let stats = null;
  try {
    stats = require('../stats').load(cwd);
  } catch { /* stats are optional */ }

  if (stats && stats.commands && typeof stats.commands === 'object') {
    const rows = Object.entries(stats.commands).map(([label, v]) => {
      const raw = v.rawChars || 0;
      const emitted = v.emittedChars || 0;
      return {
        label,
        invocations: v.invocations || 0,
        rawChars: raw,
        emittedChars: emitted,
        savedChars: Math.max(0, raw - emitted),
        reductionPct: raw ? Math.round((1 - emitted / raw) * 100) : null,
      };
    });

    out.commands.observed = rows.reduce((n, r) => n + r.invocations, 0);
    out.totals.rawChars = rows.reduce((n, r) => n + r.rawChars, 0);
    out.totals.emittedChars = rows.reduce((n, r) => n + r.emittedChars, 0);
    out.totals.savedChars = Math.max(0, out.totals.rawChars - out.totals.emittedChars);
    out.totals.reductionPct = out.totals.rawChars
      ? Math.round((1 - out.totals.emittedChars / out.totals.rawChars) * 100)
      : null;

    const byInvocations = rows.slice().sort((a, b) => b.invocations - a.invocations || a.label.localeCompare(b.label));
    out.commands.top = byInvocations.slice(0, options.top || 10);

    out.commands.mostExpensive = rows.slice()
      .sort((a, b) => b.rawChars - a.rawChars || a.label.localeCompare(b.label))
      .slice(0, options.top || 10);

    // Only commands with a real denominator: a 0% reduction on 10 chars is not
    // evidence of anything and would dominate a "worst" list by noise.
    const meaningful = rows.filter((r) => r.rawChars >= 200 && r.reductionPct != null);
    out.commands.leastCompressed = meaningful.slice()
      .sort((a, b) => a.reductionPct - b.reductionPct || b.rawChars - a.rawChars)
      .slice(0, 5);
    out.commands.mostCompressed = meaningful.slice()
      .sort((a, b) => b.reductionPct - a.reductionPct || b.rawChars - a.rawChars)
      .slice(0, 5);

    // Command "families": the first token, which is what a user would configure.
    const families = new Map();
    for (const r of rows) {
      const fam = r.label.split(/\s+/)[0] || r.label;
      const cur = families.get(fam) || { family: fam, invocations: 0, rawChars: 0, savedChars: 0 };
      cur.invocations += r.invocations;
      cur.rawChars += r.rawChars;
      cur.savedChars += r.savedChars;
      families.set(fam, cur);
    }
    out.commands.families = [...families.values()]
      .map((f) => ({ ...f, reductionPct: f.rawChars ? Math.round((f.savedChars / f.rawChars) * 100) : null }))
      .sort((a, b) => b.invocations - a.invocations || a.family.localeCompare(b.family))
      .slice(0, options.top || 10);
  } else {
    out.notes.push('no stats recorded yet — run some commands through slimout first');
  }

  // ---- context store -----------------------------------------------------
  let store = null;
  try {
    store = options.store || new ContextStore({ cwd, maxBytes: options.maxBytes });
    const entries = store.list({ limit: 1000 });
    out.context.entries = entries.length;
    out.context.bytes = store.totalBytes();
    out.context.evictions = entries.filter((e) => e.present === false).length;

    // Commands seen more than once are exactly the deduplication opportunity.
    const byCommand = new Map();
    for (const e of entries) {
      if (!e.command) continue;
      byCommand.set(e.command, (byCommand.get(e.command) || 0) + 1);
    }
    out.context.repeatedCommands = [...byCommand.values()].filter((n) => n > 1).length;
    out.context.topRepeated = [...byCommand.entries()]
      .filter(([, n]) => n > 1)
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, options.top || 10)
      .map(([command, count]) => ({ command, times: count }));

    const parsers = new Map();
    for (const e of entries) {
      const p = e.parser || 'unknown';
      parsers.set(p, (parsers.get(p) || 0) + 1);
    }
    out.formats.parsers = [...parsers.entries()]
      .map(([parser, count]) => ({ parser, count }))
      .sort((a, b) => b.count - a.count || a.parser.localeCompare(b.parser));

    // "Unknown formats" is the honest version of §8's diagnostic: output that
    // fell through to the generic parser, which is where a new parser would pay
    // off. Reported as a count of entries, not as a claim about coverage.
    out.formats.unknown = out.formats.parsers.filter((p) => p.parser === 'generic');
  } catch {
    out.notes.push('context store unavailable');
  }

  // ---- safety counters ---------------------------------------------------
  //
  // Reported as null, and that is deliberate. Slimout currently computes
  // fail-open/refusal information per call (`fallbackSuppressed`,
  // `adaptiveDetail.failOpen`) but does NOT persist it, so there is nothing on
  // disk to count. Reporting 0 here would read as "nothing unsafe was ever
  // Safety counters are read from the project roll-up that `stats.record` now
  // maintains. They stay `null` when nothing has been recorded with outcomes,
  // because reporting `0` would read as "nothing unsafe was ever prevented" —
  // a claim the data cannot support until at least one run has been observed.
  try {
    const s = require('../stats').safetyStats(cwd);
    if (s) {
      out.safety.refusals = s.failOpen;
      out.safety.failOpenSafety = s.failOpenSafety;
      out.safety.failOpenBudget = s.failOpenBudget;
      out.safety.redactions = s.redactions;
      out.safety.redactedRuns = s.redactedRuns;
      out.safety.recoverable = s.recoverable;
      out.safety.notRecoverable = s.notRecoverable;
      out.safety.policyMatched = s.policyMatched;
      out.safety.observedRuns = s.invocations;
    } else {
      out.safety.note = 'no runs recorded with safety outcomes yet; see `slimout explain` for a single call';
    }
  } catch {
    out.safety.note = 'safety counters unavailable';
  }

  out.available = out.commands.observed > 0 || out.context.entries > 0;
  if (!out.available) out.notes.push('nothing recorded for this project yet');
  return out;
}

/**
 * Render the profile in the shape §8 asks for.
 *
 * Plain text, aligned, no colour — this is read in a terminal and pasted into
 * issues, so it must survive both.
 */
function formatProfile(profile) {
  if (!profile) return 'No project profile available.';
  const lines = [];
  const pct = (n) => (n == null ? 'n/a' : `${n}%`);

  lines.push('Project profile');
  lines.push('───────────────');
  if (!profile.available) {
    lines.push('No activity recorded for this project yet.');
    for (const n of profile.notes) lines.push(`  ${n}`);
    lines.push('');
    lines.push('Run a command through slimout (or `slimout run <cmd>`) to start a profile.');
    return lines.join('\n');
  }

  lines.push(`Commands observed:      ${profile.commands.observed}`);
  lines.push(`Raw output:             ${profile.totals.rawChars.toLocaleString()} chars`);
  lines.push(`After compression:      ${profile.totals.emittedChars.toLocaleString()} chars`);
  lines.push(`Average reduction:      ${pct(profile.totals.reductionPct)}`);
  lines.push(`Stored context:         ${profile.context.entries} entr${profile.context.entries === 1 ? 'y' : 'ies'} (${Math.round(profile.context.bytes / 1024)} KB)`);
  if (profile.context.repeatedCommands) {
    lines.push(`Repeated commands:      ${profile.context.repeatedCommands} (deduplication opportunity)`);
  }
  if (profile.context.evictions) {
    lines.push(`Evicted entries:        ${profile.context.evictions}`);
  }
  if (profile.safety.refusals != null) {
    lines.push('');
    lines.push(`Safety (${profile.safety.observedRuns} run(s) observed)`);
    lines.push(`  Unsafe compressions prevented: ${profile.safety.refusals}`
      + (profile.safety.failOpenSafety || profile.safety.failOpenBudget
        ? ` (safety ${profile.safety.failOpenSafety}, budget ${profile.safety.failOpenBudget})`
        : ''));
    lines.push(`  Secrets redacted:       ${profile.safety.redactions} across ${profile.safety.redactedRuns} run(s)`);
    if (profile.safety.recoverable != null) {
      const total = profile.safety.recoverable + profile.safety.notRecoverable;
      lines.push(`  Removals recoverable:   ${profile.safety.recoverable}/${total}`
        + (profile.safety.notRecoverable ? ` (${profile.safety.notRecoverable} not stored)` : ''));
    }
    if (profile.safety.policyMatched) {
      lines.push(`  Policy rules matched:   ${profile.safety.policyMatched}`);
    }
  } else if (profile.safety.note) {
    lines.push('');
    lines.push(`Safety: ${profile.safety.note}`);
  }
  if (profile.formats.unknown.length) {
    lines.push(`Unknown formats:        ${profile.formats.unknown.reduce((n, f) => n + f.count, 0)} (handled by the generic parser)`);
  }

  if (profile.commands.top.length) {
    lines.push('');
    lines.push('Most frequent commands');
    for (const c of profile.commands.top.slice(0, 8)) {
      lines.push(`  ${String(c.invocations).padStart(5)}×  ${pct(c.reductionPct).padStart(4)} reduction  ${c.label}`);
    }
  }

  if (profile.commands.mostExpensive.length) {
    lines.push('');
    lines.push('Largest outputs');
    for (const c of profile.commands.mostExpensive.slice(0, 5)) {
      lines.push(`  ${String(c.rawChars).padStart(9)} chars  ${pct(c.reductionPct).padStart(4)}  ${c.label}`);
    }
  }

  if (profile.commands.leastCompressed.length) {
    lines.push('');
    lines.push('Lowest reduction (worth a parser or a policy)');
    for (const c of profile.commands.leastCompressed) {
      lines.push(`  ${pct(c.reductionPct).padStart(4)}  ${String(c.rawChars).padStart(9)} chars  ${c.label}`);
    }
  }

  if (profile.context.topRepeated && profile.context.topRepeated.length) {
    lines.push('');
    lines.push('Repeated commands');
    for (const r of profile.context.topRepeated.slice(0, 5)) {
      lines.push(`  ${String(r.times).padStart(4)}×  ${r.command}`);
    }
  }

  if (profile.notes.length) {
    lines.push('');
    for (const n of profile.notes) lines.push(`Note: ${n}`);
  }
  return lines.join('\n');
}

module.exports = { buildProfile, formatProfile };
