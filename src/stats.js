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
const STATS_LOCK_TIMEOUT_MS = 1_000;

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
      if (!e || e.code !== 'EEXIST') return null;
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
      sleepSync(5);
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

function record(cwd, label, rawChars, emittedChars, { lockTimeoutMs = STATS_LOCK_TIMEOUT_MS, expandedChars = 0, expansionRequests = 0, reruns = 0 } = {}) {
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
    // Recovery accounting (Effective Context Reduction): chars later
    // retrieved through `slimout expand` for this command, the number of
    // recovery requests, and Slimout-attributable reruns. Read by
    // benchmark/study-metrics.js through one reader — keep names stable.
    entry.expandedChars = (entry.expandedChars || 0) + expandedChars;
    entry.expansionRequests = (entry.expansionRequests || 0) + expansionRequests;
    entry.reruns = (entry.reruns || 0) + reruns;
    // effectiveChars = initial emitted + retrieved later + rerun cost; each
    // call adds its own emitted count plus any recovery traffic it caused.
    entry.effectiveChars = (entry.effectiveChars || 0) + emittedChars + expandedChars + reruns * emittedChars;
    data.commands[label] = entry;
    save(cwd, data);
    return data;
  } finally {
    lock.release();
  }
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
  let totalExpanded = 0;
  let totalExpansionRequests = 0;
  let totalReruns = 0;

  const rows = labels
    .map((label) => {
      const entry = data.commands;
      const e = data.commands[label];
      const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
      totalRaw += num(e.rawChars);
      totalEmitted += num(e.emittedChars);
      totalInvocations += num(e.invocations);
      totalExpanded += num(e.expandedChars);
      totalExpansionRequests += num(e.expansionRequests);
      totalReruns += num(e.reruns);
      // Net reduction counts what retrieval cost later: effective = emitted +
      // expanded + one full re-emit per Slimout-attributable rerun.
      const effective = num(e.emittedChars) + num(e.expandedChars) + num(e.reruns) * num(e.emittedChars);
      const pct = num(e.rawChars) ? Math.round((1 - num(e.emittedChars) / num(e.rawChars)) * 100) : 0;
      const netPct = num(e.rawChars) ? Math.round((1 - effective / num(e.rawChars)) * 100) : 0;
      return {
        label,
        invocations: num(e.invocations),
        raw: num(e.rawChars),
        emitted: num(e.emittedChars),
        effective,
        pct,
        netPct,
        expansions: num(e.expansionRequests),
        reruns: num(e.reruns),
      };
    })
    .sort((a, b) => b.raw - a.raw);

  const totalEffective = rows.reduce((s, r) => s + r.effective, 0);
  const totalPct = totalRaw ? Math.round((1 - totalEmitted / totalRaw) * 100) : 0;
  const netPct = totalRaw ? Math.round((1 - totalEffective / totalRaw) * 100) : 0;
  const tokensSaved = approxTokens(totalRaw - totalEmitted);
  const netTokensSaved = approxTokens(totalRaw - totalEffective);
  const bar = miniBar(netPct, 20);
  const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

  const lines = [
    'slimout gain — cumulative savings, recoveries included',
    '',
    `  net reduction   [${bar}] ${netPct}%   (initial ${totalPct}%, recovery traffic subtracted)`,
    `  commands run    ${totalInvocations}`,
    `  raw chars       ${totalRaw.toLocaleString()}  (~${approxTokens(totalRaw).toLocaleString()} tokens)`,
    `  initial slimout ${totalEmitted.toLocaleString()}  (~${approxTokens(totalEmitted).toLocaleString()} tokens)`,
    `  recovered later ${totalExpanded.toLocaleString()}  (~${approxTokens(totalExpanded).toLocaleString()} tokens)`,
    `  effective chars ${totalEffective.toLocaleString()}  (~${approxTokens(totalEffective).toLocaleString()} tokens)`,
    `  net tokens saved ~${netTokensSaved.toLocaleString()}  (initial-only: ~${tokensSaved.toLocaleString()})`,
    '',
    `  expansion requests ${totalExpansionRequests}   commands re-run ${totalReruns}`,
    '',
    '  command           calls   raw         initial     effective   net   exp',
    '  ───────────────────────────────────────────────────────────────────────',
  ];

  for (const row of rows) {
    lines.push(
      `  ${row.label.padEnd(16)}  ${String(row.invocations).padEnd(6)} ${String(row.raw).padEnd(11)} ${String(row.emitted).padEnd(11)} ${String(row.effective).padEnd(11)} ${String(row.netPct).padEnd(4)} ${row.expansions}`
    );
  }
  // Largest effective-net losers last: the commands where recovery traffic ate
  // the savings, which is what a reader should look at next.
  const worst = rows.slice().sort((a, b) => a.netPct - b.netPct).filter((r) => r.expansions || r.netPct < r.pct).slice(0, 5);
  if (worst.length) {
    lines.push('');
    lines.push('  commands with the poorest net compression:');
    for (const r of worst) {
      lines.push(`  ${r.label.padEnd(16)}  net ${r.netPct}% (initial ${r.pct}%, ${r.expansions} expansion(s), ${r.reruns} rerun(s))`);
    }
  }

  return lines.join('\n');
}

module.exports = { findSlimoutDir, ensureSlimoutDir, statsPath, load, save, record, formatGain, acquireStatsLock, STATS_LOCK_NAME };
