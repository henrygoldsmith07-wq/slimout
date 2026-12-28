'use strict';

const fs = require('fs');
const path = require('path');

function findSlimoutDir(startDir) {
  let dir = startDir;
  while (true) {
    const candidate = path.join(dir, '.slimout');
    if (fs.existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return path.join(startDir, '.slimout');
}

// Only writes create .slimout/ — read-only commands (gain) must not mutate the tree.
function ensureSlimoutDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

const STATS_LOCK_NAME = '.stats.lock';
const STATS_LOCK_STALE_MS = 30_000;
// Contention on a loaded Windows runner: 12 parallel slims adding to the same
// stats file took up to 14s end to end and two of them exceeded a 5s budget,
// so `record()` gave up and silently dropped the sample (10 of 12 recorded).
// A lock holder does a read-modify-write (a few ms), so a long budget only
// ever applies when many processes really are queued, and it stops the loss.
const STATS_LOCK_TIMEOUT_MS = 15_000;

function sleepSync(ms) {
  try {
    const buf = new SharedArrayBuffer(4);
    Atomics.wait(new Int32Array(buf), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {}
  }
}

function acquireStatsLock(cwd, timeoutMs = STATS_LOCK_TIMEOUT_MS) {
  const dir = ensureSlimoutDir(findSlimoutDir(cwd));
  const lockPath = path.join(dir, STATS_LOCK_NAME);
  const deadline = Date.now() + timeoutMs;

  while (true) {
    try {
      fs.mkdirSync(lockPath);
      return {
        path: lockPath,
        release() {
          try { fs.rmSync(lockPath, { recursive: true, force: true }); } catch {}
        },
      };
    } catch (e) {
      // Windows reports a lock directory that another process is releasing as
      // EPERM/EACCES/ENOENT/EBUSY, not EEXIST. Treat all of those as contention
      // and keep waiting until the deadline instead of dropping the sample on
      // the first try — the 12-parallel-process test lost one exactly this way.
      const code = e && e.code;
      const contention = code === 'EEXIST' || code === 'EPERM' || code === 'EACCES' || code === 'ENOENT' || code === 'EBUSY';
      if (!contention) return null;
      try {
        const stat = fs.statSync(lockPath);
        if (Date.now() - stat.mtimeMs > STATS_LOCK_STALE_MS) {
          fs.rmSync(lockPath, { recursive: true, force: true });
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() >= deadline) return null;
      // Jittered back-off: 12 waiters waking on the same 5ms tick convoy into
      // the next acquisition round and starve the process that just released.
      sleepSync(5 + Math.floor(Math.random() * 10));
    }
  }
}

function statsPath(cwd) {
  return path.join(findSlimoutDir(cwd), 'stats.json');
}

function load(cwd) {
  const file = statsPath(cwd);
  if (!fs.existsSync(file)) return { commands: {} };
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return { commands: {} };
  }
}

function save(cwd, data) {
  const dir = ensureSlimoutDir(findSlimoutDir(cwd));
  const file = path.join(dir, 'stats.json');
  // Atomic replace: a crash mid-write must never leave a torn stats.json
  // (a torn file would parse-fail on next load and wipe all history).
  const tmp = file + '.tmp';
  try {
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
    fs.renameSync(tmp, file);
  } catch (e) {
    // Stats are best-effort telemetry — never crash the wrapped command
    // (and never clobber its exit code) because stats can't be written.
    console.error(`[slimout] warning: could not save stats (${e.message})`);
  }
}

/**
 * Record one invocation.
 *
 * `outcomes` is optional and additive. It carries the per-call safety facts that
 * were previously computed and then thrown away: whether the ladder failed open,
 * how many secrets were redacted, and whether the removed text was made
 * recoverable. Without persisting these, `slimout profile` could only report
 * `null` for its safety panel — and reporting `0` would have been a claim the
 * data could not support ("nothing unsafe was ever prevented").
 *
 * The signature stays backward compatible: existing callers pass four arguments
 * and get exactly the behaviour they had. Counters are only written when the
 * caller actually knows the answer, so an unknown is never recorded as a zero.
 */
function record(cwd, label, rawChars, emittedChars, options = {}) {
  const { lockTimeoutMs = STATS_LOCK_TIMEOUT_MS, outcomes = null } = options;
  const lock = acquireStatsLock(cwd, lockTimeoutMs);
  // Telemetry is best-effort. If another process owns the lock for too long,
  // skipping one sample is safer than performing an unlocked read-modify-write
  // that can corrupt or overwrite the other process's counters.
  if (!lock) return load(cwd);

  try {
    const data = load(cwd);
    const entry = data.commands[label] || { invocations: 0, rawChars: 0, emittedChars: 0 };
    entry.invocations += 1;
    entry.rawChars += rawChars;
    entry.emittedChars += emittedChars;
    data.commands[label] = entry;

    if (outcomes && typeof outcomes === 'object') {
      // `safety` is a project-level roll-up, not per-command, because these are
      // properties of the run rather than of the command.
      const s = data.safety || {
        invocations: 0,
        failOpen: 0,
        failOpenSafety: 0,
        failOpenBudget: 0,
        redactedRuns: 0,
        redactions: 0,
        recoverable: 0,
        notRecoverable: 0,
        policyMatched: 0,
      };
      s.invocations += 1;
      if (outcomes.failOpen === true) {
        s.failOpen += 1;
        if (outcomes.failOpenKind === 'safety') s.failOpenSafety += 1;
        else if (outcomes.failOpenKind === 'budget') s.failOpenBudget += 1;
      }
      if (typeof outcomes.redactions === 'number' && outcomes.redactions > 0) {
        s.redactedRuns += 1;
        s.redactions += outcomes.redactions;
      }
      // Only counted when the caller knows whether content was removed at all;
      // otherwise "recoverable: 0" would silently include passthroughs.
      if (outcomes.contentRemoved === true) {
        if (outcomes.recoverable === true) s.recoverable += 1;
        else s.notRecoverable += 1;
      }
      if (outcomes.policyMatched === true) s.policyMatched += 1;
      data.safety = s;
    }

    save(cwd, data);
    return data;
  } finally {
    lock.release();
  }
}

/** The safety roll-up, or null when nothing has been recorded with outcomes. */
function safetyStats(cwd) {
  const data = load(cwd);
  return data.safety && data.safety.invocations > 0 ? data.safety : null;
}

function approxTokens(chars) {
  return Math.round(chars / 4);
}

function miniBar(pct, width = 10) {
  const filled = Math.round((Math.max(0, Math.min(100, pct)) / 100) * width);
  return '#'.repeat(filled).padEnd(width, '.');
}

function formatGain(data) {
  const labels = Object.keys(data.commands);
  if (!labels.length) {
    return 'slimout gain: no commands recorded yet. Run some commands through `slimout` first.';
  }

  let totalRaw = 0;
  let totalEmitted = 0;
  let totalInvocations = 0;

  const rows = labels
    .map((label) => {
      const entry = data.commands[label];
      totalRaw += entry.rawChars;
      totalEmitted += entry.emittedChars;
      totalInvocations += entry.invocations;
      const pct = entry.rawChars ? Math.round((1 - entry.emittedChars / entry.rawChars) * 100) : 0;
      return {
        label,
        invocations: entry.invocations,
        raw: entry.rawChars,
        emitted: entry.emittedChars,
        pct,
      };
    })
    .sort((a, b) => b.raw - a.raw);

  const totalPct = totalRaw ? Math.round((1 - totalEmitted / totalRaw) * 100) : 0;
  const tokensSaved = approxTokens(totalRaw - totalEmitted);
  const bar = miniBar(totalPct, 20);

  const lines = [
    'slimout gain — cumulative token savings',
    '',
    `  efficiency     [${bar}] ${totalPct}%`,
    `  commands run   ${totalInvocations}`,
    `  raw chars      ${totalRaw.toLocaleString()}  (~${approxTokens(totalRaw).toLocaleString()} tokens)`,
    `  emitted chars  ${totalEmitted.toLocaleString()}  (~${approxTokens(totalEmitted).toLocaleString()} tokens)`,
    `  tokens saved   ~${tokensSaved.toLocaleString()}`,
    '',
    '  command           calls   raw         emitted     saved',
    '  ───────────────────────────────────────────────────────',
  ];

  for (const row of rows) {
    const bar = miniBar(row.pct, 8);
    lines.push(
      `  ${row.label.padEnd(16)}  ${String(row.invocations).padEnd(6)} ${String(row.raw).padEnd(11)} ${String(row.emitted).padEnd(11)} [${bar}] ${row.pct}%`
    );
  }

  return lines.join('\n');
}

module.exports = { findSlimoutDir, ensureSlimoutDir, statsPath, load, save, record, safetyStats, formatGain, acquireStatsLock, STATS_LOCK_NAME };
