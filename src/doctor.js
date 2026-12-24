'use strict';

// slimout doctor — environment/config health checks. Read-only by design:
// never creates .slimout, never writes anything. Probes only.

const fs = require('fs');
const path = require('path');

const { loadConfig, findConfig, VALID_LEVELS, validateConfigObject } = require('./config');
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
  const cfgPath = findConfig(cwd);
  if (!cfgPath) {
    // Still run under capture so env-var weirdness can't print mid-check.
    const { config } = loadConfigCapturingWarnings(cwd);
    void config;
    return { name: 'config', status: 'ok', detail: 'none found — defaults active' };
  }
  // Pre-check ourselves so we can quote the real parse error.
  let parseError = null;
  let parsed = null;
  try {
    parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  } catch (e) {
    parseError = e;
  }
  const validationErrors = parseError ? [] : validateConfigObject(parsed);
  const { warnings } = loadConfigCapturingWarnings(cwd);
  if (parseError || validationErrors.length || warnings) {
    const first = (parseError && parseError.message)
      || validationErrors[0]
      || warnings.split('\n')[0];
    return {
      name: 'config',
      status: 'fail',
      detail: `${cfgPath}: ${first}${validationErrors.length > 1 ? ` (+${validationErrors.length - 1} more)` : ''}`,
    };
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
  // Doctor is strictly read-only. accessSync tests the OS permission model
  // without creating even a temporary probe file in the user's project.
  try {
    fs.accessSync(dir, fs.constants.W_OK);
    return { name: 'stats-dir', status: 'ok', detail: `${dir} writable` };
  } catch (e) {
    return { name: 'stats-dir', status: 'fail', detail: `${dir} not writable: ${e.message}` };
  }
}

function checkPlugins(config, cwd) {
  const gateOn = process.env.SLIMOUT_ALLOW_PLUGINS === '1';
  const gateNote = `executable plugins require SLIMOUT_ALLOW_PLUGINS=1 (currently ${gateOn ? 'on' : 'off'})`;
  const listed = Array.isArray(config.plugins) ? config.plugins : [];
  if (!listed.length) {
    return { name: 'plugins', status: 'ok', detail: `none configured — ${gateNote}` };
  }
  const missing = [];
  for (const p of listed) {
    const resolved = path.isAbsolute(p) ? p : path.resolve(cwd, p);
    if (!fs.existsSync(resolved)) missing.push(p);
  }
  if (missing.length) {
    return { name: 'plugins', status: 'fail', detail: `missing on disk: ${missing.join(', ')} — ${gateNote}` };
  }
  if (!gateOn) {
    return { name: 'plugins', status: 'warn', detail: `${listed.length} configured plugin(s) disabled — ${gateNote}` };
  }
  return { name: 'plugins', status: 'ok', detail: `${listed.length} configured plugin(s) enabled — ${gateNote}` };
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

function checkEvidence(repoRoot) {
  // Which runtime the committed measurements describe. A warning is honest:
  // the numbers are still valid, just not proven to describe current code.
  let prov = null;
  try { prov = JSON.parse(fs.readFileSync(path.join(repoRoot, 'benchmark', 'evidence.json'), 'utf8')).provenance; } catch {}
  const pkg = require('../package.json');
  if (!prov) {
    return { name: 'evidence', status: 'warn', detail: 'no committed benchmark evidence (slimout ' + pkg.version + ')' };
  }
  const stamp = (prov.slimoutCommit || 'unknown').slice(0, 7);
  // Use the release gate's rule instead of a bare SHA comparison: after a
  // squash merge the recorded commit is unreachable forever, so comparing SHAs
  // warned "runtime may have changed since" even when the runtime tree was
  // identical (the gate verifies that by runtime fingerprint). Doctor and
  // `npm run fresh` must not disagree about the same artifact.
  let verdict = null;
  try {
    const { checkEvidenceFreshness } = require('./evidence-freshness');
    verdict = checkEvidenceFreshness({ root: repoRoot, only: 'evidence' });
  } catch (e) {
    return { name: 'evidence', status: 'fail', detail: 'freshness check unavailable: ' + e.message };
  }
  if (verdict && verdict.fresh.length) {
    const basis = verdict.fresh[0].basis === 'fingerprint' ? ', verified by runtime fingerprint' : '';
    return { name: 'evidence', status: 'ok', detail: 'slimout ' + pkg.version + ', evidence from ' + stamp + ' (current' + basis + ')' };
  }
  const stale = verdict && verdict.stale && verdict.stale[0];
  const why = stale
    ? (stale.codeChanged === true ? ' (runtime changed since it was generated)'
      : stale.codeChanged === null ? ' (runtime change could not be determined)'
      : ' (runtime may have changed since)')
    : '';
  return { name: 'evidence', status: 'warn', detail: 'slimout ' + pkg.version + ', evidence from ' + stamp + why };
}

function checkShellIntegration() {
  // Is slimout reachable the way a shell would invoke it?
  const binPath = path.join(__dirname, '..', 'bin', 'slimout.js');
  const shells = [];
  if (process.env.BASH_VERSION) shells.push('bash');
  if (process.env.ZSH_VERSION) shells.push('zsh');
  if (process.env.FISH_VERSION) shells.push('fish');
  if (process.env.ComSpec || process.env.OS === 'Windows_NT') shells.push(process.env.ComSpec ? 'cmd/powershell' : 'windows');
  const shellNote = shells.length ? shells.join('+') : 'unknown';
  const binOk = fs.existsSync(binPath);
  return {
    name: 'shell',
    status: binOk ? 'ok' : 'warn',
    detail: 'shell: ' + shellNote + '; binary: ' + binPath + (binOk ? '' : ' (missing)') + '; completion: slimout completion <bash|zsh|fish>',
  };
}

function checkRedactionPatterns() {
  return {
    name: 'redaction',
    status: 'ok',
    detail: `${REDACTION_PATTERNS.length} patterns loaded`,
  };
}

/**
 * Recovery store health.
 *
 * Recovery is opt-in (storage only happens when .slimout/ exists), so 'warn'
 * rather than 'fail' when it is off: an uninitialized project is a valid
 * configuration, not a broken one. But a store that EXISTS and is unhealthy —
 * blobs whose content no longer matches their address, or references whose
 * content was evicted — is worth surfacing, because the agent has been given
 * handles it cannot resolve.
 */
function checkRecoveryStore(cwd) {
  const slimoutDir = findSlimoutDir(cwd);
  if (!fs.existsSync(slimoutDir)) {
    return { name: 'recovery', status: 'warn', detail: 'storage not opted in — run `slimout init` to make removed output recoverable' };
  }
  let store;
  try {
    store = new (require('./context/store').ContextStore)({ cwd });
  } catch (e) {
    return { name: 'recovery', status: 'fail', detail: `store unavailable: ${e.message}` };
  }
  const entries = store.list({ limit: 200 });
  if (!entries.length) {
    return { name: 'recovery', status: 'ok', detail: 'enabled, empty (nothing removed yet)' };
  }
  const evicted = entries.filter((e) => e.present === false).length;
  let corrupt = 0;
  for (const e of entries) {
    if (e.present === false) continue;
    try {
      const blob = require('fs').readFileSync(require('path').join(store.dir, `${e.id}.txt`), 'utf8');
      if (require('./context/store').shortId(blob) !== e.id) corrupt++;
    } catch { corrupt++; }
  }
  if (corrupt > 0) {
    return { name: 'recovery', status: 'fail', detail: `${corrupt} of ${entries.length} reference(s) failed integrity check — those handles will not resolve` };
  }
  if (evicted > 0) {
    return { name: 'recovery', status: 'warn', detail: `${entries.length} reference(s), ${evicted} evicted to stay within the store budget` };
  }
  return { name: 'recovery', status: 'ok', detail: `${entries.length} reference(s) verified` };
}

function checkIntegrations(cwd) {
  const { detectAgents, inspectAgents } = require('./integrations');
  const detected = detectAgents({ cwd }).filter((d) => d.detected).map((d) => d.id);
  if (!detected.length) {
    return { name: 'integrations', status: 'ok', detail: 'no supported coding agents detected' };
  }

  const globalRows = inspectAgents(detected, { scope: 'global', cwd });
  const projectRows = inspectAgents(detected, { scope: 'project', cwd });
  const issues = [];
  let healthy = 0;

  for (const agent of detected) {
    const candidates = [...globalRows, ...projectRows].filter((r) => r.agent === agent);
    if (candidates.some((r) => r.healthy)) {
      healthy++;
      continue;
    }
    const stale = candidates.find((r) => r.installed && !r.healthy);
    if (stale) issues.push(`${agent}: stale (${stale.path || stale.detail || 'integration'})`);
  }

  if (issues.length) {
    return { name: 'integrations', status: 'warn', detail: issues.join('; ') };
  }
  return {
    name: 'integrations',
    status: 'ok',
    detail: healthy
      ? `${healthy}/${detected.length} detected agent integration(s) healthy`
      : `${detected.length} supported agent(s) detected; no Slimout integration installed`,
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
  attempt(() => checkPlugins(config, workdir));
  attempt(checkParsers);
  attempt(() => checkCorpusManifest(root));
  attempt(checkRedactionPatterns);
  attempt(() => checkRecoveryStore(workdir));
  attempt(() => checkIntegrations(workdir));
  attempt(() => checkEvidence(root));
  attempt(checkShellIntegration);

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
