'use strict';

/**
 * Evidence freshness gate.
 *
 * Generated benchmark artifacts record the commit they were produced from.
 * A release must not present numbers measured on materially different code
 * without saying so, so this module answers one question:
 *
 *     evidenceCommit !== currentCommit  ->  is the artifact still current?
 *
 * It is deliberately cheap (no benchmark is executed) so CI can run it on every
 * push. Exit code 0 when everything is fresh, 1 when something is stale, so it
 * can gate a release directly.
 *
 * Artifacts are only ever refreshed by RE-RUNNING the benchmark that produced
 * them (`node benchmark/<name>.js --write`). Nothing in this module may be used
 * to hand-edit a number.
 */

const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const REPO_ROOT = path.join(__dirname, '..');

// Artifacts that describe the current release and therefore must be regenerated
// when the commit moves. `strict` artifacts fail the gate; the rest are
// reported as warnings because some are refreshed on their own schedule.
const ARTIFACTS = [
  { file: 'benchmark/evidence.json', strict: true, name: 'evidence' },
  { file: 'benchmark/results.json', strict: false, name: 'results' },
  { file: 'benchmark/paired.json', strict: false, name: 'paired' },
  { file: 'benchmark/levels.json', strict: false, name: 'levels' },
  { file: 'benchmark/retention.json', strict: false, name: 'retention' },
  { file: 'benchmark/retention-fields.json', strict: false, name: 'retention-fields' },
  { file: 'benchmark/detection.json', strict: false, name: 'detection' },
  { file: 'benchmark/dashboard.json', strict: false, name: 'dashboard' },
  { file: 'benchmark/competitor.json', strict: false, name: 'competitor' },
  { file: 'benchmark/agent-live.json', strict: false, name: 'agent-live' },
  { file: 'benchmark/agent-solve.json', strict: false, name: 'agent-solve' },
];

function currentCommit(root = REPO_ROOT) {
  try {
    return execSync('git rev-parse HEAD', { encoding: 'utf8', cwd: root, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return null;
  }
}

function short(sha) {
  return typeof sha === 'string' && sha.length > 7 ? sha.slice(0, 7) : sha;
}

/** Read the provenance commit an artifact was generated from, or null. */
function artifactCommit(file, root = REPO_ROOT) {
  try {
    const raw = fs.readFileSync(path.join(root, file), 'utf8');
    const parsed = JSON.parse(raw);
    return (parsed && parsed.provenance && parsed.provenance.slimoutCommit) || null;
  } catch {
    return null;
  }
}

/**
 * Which changed paths count as "materially different code".
 *
 * A benchmark number describes the behaviour of the RUNTIME, so only runtime
 * changes invalidate it. A commit that touches only docs, CI config or the
 * benchmark artifacts themselves cannot change a measured reduction.
 */
const CODE_PREFIXES = ['src/', 'mcp/', 'bin/'];

/** List the paths that differ between `from` and `to`. Never throws. */
function changedPaths(from, to, root = REPO_ROOT) {
  if (!from || !to || from === to) return [];
  try {
    const out = execSync(`git diff --name-only ${from} ${to}`, {
      encoding: 'utf8', cwd: root, stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: 8 * 1024 * 1024,
    });
    return out.split('\n').map((s) => s.trim()).filter(Boolean);
  } catch {
    return null; // unknown — treat as "cannot verify" rather than "fine"
  }
}

/** True when any runtime file changed between the two commits. */
function runtimeChanged(from, to, root = REPO_ROOT) {
  const paths = changedPaths(from, to, root);
  if (paths === null) return null; // could not determine
  return paths.some((p) => CODE_PREFIXES.some((prefix) => p.startsWith(prefix)));
}

/**
 * Compare every known artifact against HEAD.
 *
 * Freshness is decided by whether the RUNTIME changed since the artifact was
 * generated, not by a bare SHA comparison. A bare comparison is unsatisfiable:
 * committing the regenerated evidence itself moves HEAD, so the gate could
 * never be green. With this rule the workflow converges —
 *   commit code -> gate is red -> regenerate evidence -> commit evidence
 *   -> runtime unchanged since the evidence commit -> gate is green.
 *
 * @returns {{ current, stale, missing, unattributed, fresh, ok }}
 */
function checkEvidenceFreshness(opts = {}) {
  const root = opts.root || REPO_ROOT;
  const current = opts.commit || currentCommit(root);
  const only = opts.only || null;
  const list = only ? ARTIFACTS.filter((a) => a.name === only || a.file === only) : ARTIFACTS;
  const stale = [];
  const missing = [];
  const unattributed = [];
  const fresh = [];

  for (const a of list) {
    const abs = path.join(root, a.file);
    if (!fs.existsSync(abs)) { missing.push(a); continue; }
    const commit = artifactCommit(a.file, root);
    // An artifact that exists but records no provenance is NOT fresh and NOT
    // merely missing: it cannot be tied to any commit. Reporting it separately
    // stops "we forgot to stamp this" from reading like "nothing to check".
    if (!commit) { unattributed.push(a); continue; }
    if (current != null && commit === current) {
      fresh.push({ name: a.name, file: a.file, strict: a.strict, evidenceCommit: commit, currentCommit: current, fresh: true, codeChanged: false });
      continue;
    }
    // Commits differ: decide by whether the runtime actually changed.
    const codeChanged = runtimeChanged(commit, current, root);
    const entry = {
      name: a.name,
      file: a.file,
      strict: a.strict,
      evidenceCommit: commit,
      currentCommit: current,
      fresh: codeChanged === false,
      codeChanged,
    };
    if (entry.fresh) fresh.push(entry); else stale.push(entry);
  }

  return {
    current,
    stale,
    missing,
    unattributed,
    fresh,
    // Only strict staleness fails the gate; everything else is reported so a
    // release author can decide explicitly rather than being surprised.
    ok: stale.filter((s) => s.strict).length === 0,
  };
}

/** Human-readable report for CLI/CI use. */
function formatFreshnessReport(result) {
  const lines = [];
  lines.push(`evidence freshness vs commit ${short(result.current) || 'unknown'}`);
  if (result.fresh.length) {
    lines.push(`  current  (${result.fresh.length}): ${result.fresh.map((f) => f.name).join(', ')}`);
  }
  for (const s of result.stale) {
    const tag = s.strict ? 'STALE  ' : 'stale  ';
    const why = s.codeChanged === true ? 'runtime changed since it was generated'
      : s.codeChanged === false ? 'commits differ but runtime unchanged'
      : 'runtime change could not be determined';
    lines.push(`  ${tag}${s.name.padEnd(18)} generated at ${short(s.evidenceCommit)} (${s.file}) — ${why}`);
  }
  for (const m of result.missing) {
    lines.push(`  absent  ${m.name.padEnd(18)} ${m.file}`);
  }
  if (result.unattributed && result.unattributed.length) {
    for (const u of result.unattributed) {
      lines.push(`  NO-PROV ${u.name.padEnd(18)} ${u.file} (records no commit — cannot be verified)`);
    }
  }
  if (result.ok) {
    lines.push('  OK: no release-critical evidence is out of date.');
  } else {
    lines.push('  FAIL: release-critical evidence describes a different commit.');
    lines.push('  Regenerate with the benchmark that owns each artifact, e.g.:');
    for (const s of result.stale.filter((x) => x.strict)) {
      lines.push(`    node benchmark/${s.name}.js --write`);
    }
    lines.push('  Never hand-edit generated numbers.');
  }
  return lines.join('\n');
}

module.exports = {
  ARTIFACTS, CODE_PREFIXES, currentCommit, artifactCommit, changedPaths, runtimeChanged,
  checkEvidenceFreshness, formatFreshnessReport, short,
};
