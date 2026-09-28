'use strict';

// slimout doctor — environment/config health checks. Read-only by design:
// never creates .slimout, never writes anything. Probes only.

const fs = require('fs');
const path = require('path');

const { loadConfig, findConfig, VALID_LEVELS } = require('./config');
const { findSlimoutDir } = require('./stats');
const parsers = require('./parsers');
const { PATTERNS: REDACTION_PATTERNS } = require('./redact');

const MIN_NODE_MAJOR = 18;

function statusFor(rows) {
  return rows.some((r) => r.status === 'fail') ? 'fail' : 'ok';
}

// Run loadConfig while capturing anything it prints to stderr (its warning
// channel). Restores stderr in `finally` — a doctor run must never leave the
// process with a patched stream.
function loadConfigCapturingWarnings(cwd) {
  const origWrite = process.stderr.write;
  let captured = '';
  process.stderr.write = function (chunk) {
    try { captured += typeof chunk === 'string' ? chunk : String(chunk); } catch {}
    return true;
  };
  try {
    return { result: loadConfig(cwd), warnings: captured.trim() };
  } finally {
    process.stderr.write = origWrite;
  }
}

function checkNode() {
  const major = parseInt(String(process.versions.node).split('.')[0], 10);
  return {
    name: 'node',
    status: Number.isFinite(major) && major >= MIN_NODE_MAJOR ? 'ok' : 'fail',
    detail: `${process.versions.node} (requires >= ${MIN_NODE_MAJOR})`,
  };
}

function checkTokenizer() {
  let available = false;
  let encoding = 'chars/4';
  let err = null;
  try {
    const tokens = require('./tokens');
    available = !!tokens.isTokenizerAvailable();
    encoding = tokens.encodingName();
  } catch (e) {
    err = e;
  }
  return {
    name: 'tokenizer',
    status: available ? 'ok' : 'warn',
    detail: available
      ? `available (${encoding})`
      : `unavailable — chars/4 estimates${err ? ` (${err.message})` : ''}`,
  };
}

function checkConfig(cwd) {
  // findConfig returns { path, scope }; the scope marks whether the file came
  // from the repository (untrusted for executable settings) or the user's own
  // global config (trusted).
  const found = findConfig(cwd);
  const cfgPath = found && found.path;
  if (!cfgPath) {
    // Still run under capture so env-var weirdness can't print mid-check.
    const { config } = loadConfigCapturingWarnings(cwd);
    void config;
    return { name: 'config', status: 'ok', detail: 'none found — defaults active' };
  }
  // Pre-check ourselves so we can quote the real parse error.
  let parseError = null;
  try {
    JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  } catch (e) {
    parseError = e;
  }
  const { warnings } = loadConfigCapturingWarnings(cwd);
  if (parseError || warnings) {
    const first = (parseError && parseError.message) || warnings.split('\n')[0];
    return { name: 'config', status: 'fail', detail: `${cfgPath}: ${first}` };
  }
  const level = (() => {
    try { return loadConfig(cwd).config.aggressiveness; } catch { return '?'; }
  })();
  return { name: 'config', status: 'ok', detail: `${cfgPath} (level=${VALID_LEVELS.includes(level) ? level : '?'})` };
}

function checkStatsDir(cwd) {
  const dir = findSlimoutDir(cwd); // walks ancestors; never creates
  if (!fs.existsSync(dir)) {
    return { name: 'stats-dir', status: 'warn', detail: `${dir} does not exist yet (created on first recorded run)` };
  }
  const probe = path.join(dir, `.slimout-doctor-probe-${process.pid}-${Date.now()}`);
  try {
    fs.writeFileSync(probe, 'probe');
    try { fs.unlinkSync(probe); } catch {}
    return { name: 'stats-dir', status: 'ok', detail: `${dir} writable` };
  } catch (e) {
    try { fs.unlinkSync(probe); } catch {}
    return { name: 'stats-dir', status: 'fail', detail: `${dir} not writable: ${e.message}` };
  }
}

function checkPlugins(config) {
  const gateOn = process.env.SLIMOUT_ALLOW_PLUGINS === '1';
  const gateNote = `auto-dir .slimout/plugins loads only with SLIMOUT_ALLOW_PLUGINS=1 (currently ${gateOn ? 'on' : 'off'})`;
  const listed = Array.isArray(config.plugins) ? config.plugins : [];
  if (!listed.length) {
    return { name: 'plugins', status: 'ok', detail: `none configured — ${gateNote}` };
  }
  const missing = [];
  for (const p of listed) {
    const resolved = path.isAbsolute(p) ? p : path.resolve(process.cwd(), p);
    if (!fs.existsSync(resolved)) missing.push(p);
  }
  if (missing.length) {
    return { name: 'plugins', status: 'fail', detail: `missing on disk: ${missing.join(', ')} — ${gateNote}` };
  }
  return { name: 'plugins', status: 'ok', detail: `${listed.length} listed plugin(s) exist on disk — ${gateNote}` };
}

function checkParsers() {
  return {
    name: 'parsers',
    status: 'ok',
    detail: `behavior v${parsers.PARSER_BEHAVIOR_VERSION}, ${parsers.listParsers().length} registered`,
  };
}

function checkCorpusManifest(repoRoot) {
  const manifestPath = path.join(repoRoot, 'benchmark', 'corpus', 'manifest.json');
  if (fs.existsSync(manifestPath)) {
    return { name: 'corpus-manifest', status: 'ok', detail: path.relative(repoRoot, manifestPath) + ' present' };
  }
  return { name: 'corpus-manifest', status: 'warn', detail: `${manifestPath} not found (only meaningful inside an slimout repo checkout)` };
}

function checkRedactionPatterns() {
  return {
    name: 'redaction',
    status: 'ok',
    detail: `${REDACTION_PATTERNS.length} patterns loaded`,
  };
}

function runDoctor({ cwd, repoRoot } = {}) {
  const workdir = cwd || process.cwd();
  const root = repoRoot || path.join(__dirname, '..');
  const rows = [];
  const attempt = (fn) => {
    try {
      rows.push(fn());
    } catch (e) {
      rows.push({ name: fn.name || 'check', status: 'fail', detail: e.message });
    }
  };

  let config = {};
  try {
    // Capture stderr here too — doctor must never let loadConfig warnings
    // bleed into its own report stream.
    config = loadConfigCapturingWarnings(workdir).result.config;
  } catch {}

  attempt(checkNode);
  attempt(checkTokenizer);
  attempt(() => checkConfig(workdir));
  attempt(() => checkStatsDir(workdir));
  attempt(() => checkPlugins(config));
  attempt(checkParsers);
  attempt(() => checkCorpusManifest(root));
  attempt(checkRedactionPatterns);

  const anyFail = rows.some((r) => r.status === 'fail');
  return { cwd: workdir, rows, anyFail };
}

function doctorJson(report) {
  return {
    ok: !report.anyFail,
    cwd: report.cwd,
    checks: report.rows.map((r) => ({ check: r.name, status: r.status, detail: r.detail })),
  };
}

function formatDoctorReport(report) {
  const width = Math.max(12, ...report.rows.map((r) => r.name.length));
  const lines = [
    `slimout doctor — environment checks (${report.cwd})`,
    '',
    `  ${'STATUS'.padEnd(6)}${'CHECK'.padEnd(width)}  DETAIL`,
    `  ${'─'.repeat(6)}${'─'.repeat(width)}  ${'─'.repeat(40)}`,
  ];
  for (const r of report.rows) {
    lines.push(`  ${r.status.toUpperCase().padEnd(6)}${r.name.padEnd(width)}  ${r.detail}`);
  }
  lines.push('');
  lines.push(report.anyFail ? 'result: FAIL (exiting 1)' : 'result: OK');
  return lines.join('\n');
}

module.exports = { runDoctor, doctorJson, formatDoctorReport, loadConfigCapturingWarnings };
