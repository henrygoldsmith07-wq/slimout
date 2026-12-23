'use strict';

const { spawnSync } = require('child_process');
const os = require('os');

// A wrapped command killed by a signal has `status: null` and `signal` set
// (e.g. 'SIGTERM'). Shells report 128 + signal number — 137 for SIGKILL
// (OOM), 143 for SIGTERM (timeout), 130 for SIGINT — and CI systems use that
// to tell a kill from a failing test. Collapsing every signal to 1 lost that
// distinction and contradicted the documented "exit codes are always passed
// through unchanged" promise.
function signalExitCode(signal) {
  const num = signal && os.constants && os.constants.signals
    ? os.constants.signals[signal]
    : null;
  return typeof num === 'number' ? 128 + num : 1;
}

// On Windows, Node refuses to spawn .cmd/.bat shims (npm, npx, tsc, yarn…)
// without a shell since the 2024 CVE fix — the spawn fails with ENOENT and
// `status` comes back null. Retry those through cmd.exe with quoting.
function needsShell(cmd) {
  if (process.platform !== 'win32') return false;
  return /\.(cmd|bat)$/i.test(cmd) || ['npm', 'npx', 'yarn', 'pnpm', 'bun', 'tsc', 'eslint', 'prettier'].includes(cmd);
}

function hasUnsafeCmdMeta(value) {
  // cmd.exe expands %VAR% even inside quotes and treats these characters as
  // control syntax in at least one quoting context. Slimout promises argv-style
  // execution, not shell evaluation, so refusing ambiguous input is safer than
  // silently changing its meaning.
  return /[\r\n&|<>^%]/.test(String(value));
}

function runCommand(argv, options = {}) {
  const list = Array.isArray(argv) ? argv : [];
  const [cmd, ...args] = list;
  if (typeof cmd !== 'string' || !cmd.trim()) {
    return { output: '[slimout] failed to spawn: missing command\n', exitCode: 127, spawnError: 'missing command' };
  }
  const cwd = typeof options.cwd === 'string' && options.cwd ? options.cwd : undefined;
  let result = spawnSync(cmd, args, {
    encoding: 'utf8',
    maxBuffer: 1024 * 1024 * 64,
    ...(cwd ? { cwd } : {}),
  });
  if ((result.error || result.status === null) && needsShell(cmd)) {
    if ([cmd, ...args].some(hasUnsafeCmdMeta)) {
      const output = '[slimout] refused unsafe cmd.exe metacharacters in Windows shim fallback\n';
      return { output, exitCode: 126, spawnError: 'unsafe Windows shell metacharacters' };
    }
    const quote = (a) => `"${String(a).replace(/"/g, '""')}"`;
    result = spawnSync('cmd.exe', ['/d', '/v:off', '/s', '/c', [cmd, ...args].map(quote).join(' ')], {
      encoding: 'utf8',
      maxBuffer: 1024 * 1024 * 64,
      ...(cwd ? { cwd } : {}),
    });
  }
  if (result.error) {
    // Keep the diagnostic in the command-output channel so JSON/MCP/programmatic
    // callers receive the real cause instead of an empty payload plus an
    // out-of-band stderr line.
    const output = `[slimout] failed to spawn "${cmd}": ${result.error.message}\n`;
    return { output, exitCode: 127, spawnError: result.error.message };
  }
  // Normalize stdout to end with a newline before appending stderr — gluing
  // them together corrupted line-based parsing when stdout had no trailing \n.
  const stdout = result.stdout ? String(result.stdout).replace(/\n?$/, '\n') : '';
  const output = stdout + (result.stderr || '');
  const exitCode = result.status === null ? signalExitCode(result.signal) : result.status;
  return { output, exitCode };
}

module.exports = { runCommand, needsShell, hasUnsafeCmdMeta, signalExitCode };
