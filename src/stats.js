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
  // The temp name is per-process: a shared "stats.json.tmp" let two concurrent
  // writers interleave their own rename, so one of them published a file that
  // never contained its own increment.
  const tmp = `${file}.${process.pid}.tmp`;
  let lastErr = null;
  // Windows refuses rename-over-an-open-file with EPERM/EBUSY, which is a normal
  // transient condition here (a concurrent `slimout gain` may be reading
  // stats.json). Retry briefly rather than dropping the update: on Windows
  // this was silently losing records under parallel agents.
  for (let attempt = 0; attempt < 10; attempt++) {
    try {
      fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
      fs.renameSync(tmp, file);
      lastErr = null;
      break;
    } catch (e) {
      lastErr = e;
      try { fs.unlinkSync(tmp); } catch { /* best effort */ }
      if (e.code !== 'EPERM' && e.code !== 'EACCES' && e.code !== 'EBUSY') break;
      sleepSync(Math.min(5 * (attempt + 1), 50));
    }
  }
  if (lastErr) {
    // Last resort: write in place. We still hold the exclusive lock, so no
    // other writer interleaves and the running total stays correct; the only
    // exposure is a concurrent reader seeing a partial file, which load()
    // already guards by returning an empty record set on parse failure.
    try {
      fs.writeFileSync(file, JSON.stringify(data, null, 2));
      lastErr = null;
    } catch { /* genuinely unwritable: fall through to the warning */ }
  }
  if (lastErr) {
    // Stats are best-effort telemetry — never crash the wrapped command
    // (and never clobber its exit code) because stats can't be written.
    console.error(`[slimout] warning: could not save stats (${lastErr.message})`);
  }
}

// SlStats is best-effort telemetry, but "best-effort" must not mean "loses 86%
// of its data when two agents run at once". record() is a read-modify-write:
// without a lock, concurrent slimout processes each load the same stats.json,
// add their own invocation, and the last rename wins — silently discarding
// every other writer's increment. Measured 27/200 records surviving with 8
// concurrent processes before this lock existed.
const LOCK_STALE_MS = 10000;   // a lock older than this is treated as abandoned
const LOCK_RETRY_MS = 2;       // poll interval while waiting for the lock
// Stats updates are sub-millisecond, so a short wait is enough. The budget is
// generous because giving up means falling back to an UNLOCKED write, which is
// exactly the lossy path the lock exists to prevent.
const LOCK_MAX_WAIT_MS = 15000;

function sleepSync(ms) {
  // Atomics.wait is the only synchronous sleep available to a CommonJS module
  // and blocks without spinning the CPU.
  try {
    const sab = new SharedArrayBuffer(4);
    Atomics.wait(new Int32Array(sab), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) { /* busy wait fallback */ }
  }
}

function lockPath(file) {
  return file + '.lock';
}

/**
 * Run `fn` while holding an exclusive lock on `file`.
 * Falls back to running unlocked rather than failing the wrapped command.
 */
function withLock(file, fn) {
  const lock = lockPath(file);
  const deadline = Date.now() + LOCK_MAX_WAIT_MS;
  let fd = null;
  while (fd === null) {
    try {
      // 'wx' fails if the file exists — that is the mutual exclusion.
      fd = fs.openSync(lock, 'wx');
    } catch (e) {
      // On Windows, opening a file another process already holds open can
      // surface as EACCES/EPERM rather than EEXIST, so confirm with an
      // existence check instead of trusting the errno.
      let exists = false;
      try { exists = fs.existsSync(lock); } catch { exists = false; }
      // Even when the lock file is absent we must NOT immediately run
      // unlocked: between a failed open and this check the previous holder may
      // have released AND another process may already have acquired it, in
      // which case an unlocked write would clobber that writer's increment.
      // Retry the open instead; only the deadline may fall back.
      if (Date.now() > deadline) return fn(); // too busy: proceed unlocked
      if (exists) {
        // Reclaim a lock left behind by a crashed process.
        try {
          const age = Date.now() - fs.statSync(lock).mtimeMs;
          if (age > LOCK_STALE_MS) { try { fs.unlinkSync(lock); } catch {} continue; }
        } catch { /* vanished under us: retry the open */ }
      }
      sleepSync(LOCK_RETRY_MS);
    }
  }
  try {
    return fn();
  } finally {
    try { fs.closeSync(fd); } catch {}
    try { fs.unlinkSync(lock); } catch {}
  }
}

function record(cwd, label, rawChars, emittedChars) {
  // The lock file lives beside stats.json, so the directory must exist first.
  try { ensureSlimoutDir(findSlimoutDir(cwd)); } catch { /* save() will report */ }
  return withLock(statsPath(cwd), () => {
    const data = load(cwd);
    const entry = data.commands[label] || { invocations: 0, rawChars: 0, emittedChars: 0 };
    entry.invocations += 1;
    entry.rawChars += rawChars;
    entry.emittedChars += emittedChars;
    data.commands[label] = entry;
    save(cwd, data);
    return data;
  });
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

module.exports = { findSlimoutDir, ensureSlimoutDir, statsPath, load, save, record, formatGain, withLock };
