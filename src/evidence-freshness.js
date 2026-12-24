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
const crypto = require('crypto');
const { execSync } = require('child_process');

const REPO_ROOT = path.join(__dirname, '..');

// Artifacts that describe the current release and therefore must be regenerated
// when the commit moves. `strict` artifacts fail the gate; the rest are
// reported as warnings because some are refreshed on their own schedule.
const ARTIFACTS = [
  { file: 'benchmark/evidence.json', strict: true, name: 'evidence', command: 'npm run benchmark:evidence' },
  // evidence.md is the document humans and the README actually read, and it
  // carries the same claims. Tracking only the JSON let the prose drift while
  // the gate stayed green. Both are written by the same generator.
  { file: 'benchmark/evidence.md', strict: true, name: 'evidence-doc', command: 'npm run benchmark:evidence' },
  { file: 'benchmark/results.json', strict: false, name: 'results', command: 'node benchmark/run.js --write' },
  { file: 'benchmark/paired.json', strict: false, name: 'paired', command: 'npm run benchmark:paired' },
  { file: 'benchmark/levels.json', strict: false, name: 'levels', command: 'node benchmark/levels.js --count=300 --write' },
  { file: 'benchmark/retention.json', strict: false, name: 'retention', command: 'node benchmark/retention.js --write' },
  { file: 'benchmark/retention-fields.json', strict: false, name: 'retention-fields', command: 'npm run benchmark:retention-fields' },
  { file: 'benchmark/detection.json', strict: false, name: 'detection', command: 'node benchmark/detection.js --write' },
  { file: 'benchmark/dashboard.json', strict: false, name: 'dashboard', command: 'node benchmark/dashboard.js --write' },
  { file: 'benchmark/competitor.json', strict: false, name: 'competitor', command: 'node benchmark/competitor.js --write' },
  { file: 'benchmark/agent-live.json', strict: false, name: 'agent-live', command: 'node benchmark/agent-live.js --write' },
  { file: 'benchmark/agent-solve.json', strict: false, name: 'agent-solve', command: 'node benchmark/agent-solve.js --write' },
];

// Generated documents and data that are not release-gated artifacts but are
// still written by a benchmark generator: the markdown/HTML reports and the
// JSON siblings of the artifacts above. They are DATA too. Regenerating
// paired.md, dashboard.html or results.md cannot change what a measurement
// says, so they must not count as a runtime change or enter the runtime
// fingerprint. Leaving them out made every regeneration of a generated doc
// look like a code change and forced an extra evidence commit after it.
const GENERATED_OUTPUT_FILES = [
  'benchmark/agent-live.md',
  'benchmark/agent-solve.md',
  'benchmark/competitor.md',
  'benchmark/dashboard.html',
  'benchmark/detection.md',
  'benchmark/families.json',
  'benchmark/families.md',
  'benchmark/forensics.md',
  'benchmark/levels.md',
  'benchmark/mem.json',
  'benchmark/mem.md',
  'benchmark/paired.md',
  'benchmark/results.md',
  'benchmark/retention-fields.md',
  'benchmark/retention.md',
  'benchmark/sizing.json',
  'benchmark/sizing.md',
  'benchmark/thresholds.md',
];

// Every generated artifact file. A regenerated artifact commit moves several
// files under benchmark/ at once; if each artifact saw its siblings' new
// versions as "runtime changes" the gate could never converge (this repo's
// strict gate stayed red for exactly that reason). Generated DATA cannot
// change what a measurement says — only the generator code can, and code is
// not in this set.
const GENERATED_ARTIFACT_FILES = new Set([...ARTIFACTS.map((a) => a.file), ...GENERATED_OUTPUT_FILES]);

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

// Every git subprocess is a real fork+exec, and in a constrained CI sandbox or
// on a cold filesystem a single `git rev-parse HEAD` can take seconds (measured
// at 8.9s here). Eleven artifacts each issuing their own rev-parse/diff made
// this gate take over a minute. These caches collapse repeated work to one git
// call per distinct query. Results are immutable within a check run, so the
// answers are identical - only the wall clock changes.
const _currentCache = new Map();
const _diffCache = new Map();
const _fingerprintCache = new Map();

function cachedCurrentCommit(root) {
  if (!_currentCache.has(root)) _currentCache.set(root, currentCommit(root));
  return _currentCache.get(root);
}

function cachedChangedPaths(from, to, root) {
  if (from === to) return [];
  const key = root + '\u0000' + from + '\u0000' + to;
  if (!_diffCache.has(key)) _diffCache.set(key, changedPaths(from, to, root));
  return _diffCache.get(key);
}

/** Drop memoised git answers. Exposed for tests, not for production use. */
function clearGitCaches() {
  _currentCache.clear();
  _diffCache.clear();
  _fingerprintCache.clear();
}

/** Read the provenance commit an artifact was generated from, or null. */
function artifactCommit(file, root = REPO_ROOT) {
  try {
    const raw = fs.readFileSync(path.join(root, file), 'utf8');
    if (file.endsWith('.md')) {
      // The generated markdown carries the same stamp on a `slimout commit:`
      // line; JSON.parse cannot read it, so parse the line instead of giving
      // up and reporting the document as unattributed forever.
      const m = raw.match(/^slimout commit:\s*([0-9a-f]{7,40})\s*$/im);
      return m ? m[1] : null;
    }
    const parsed = JSON.parse(raw);
    return (parsed && parsed.provenance && parsed.provenance.slimoutCommit) || null;
  } catch {
    return null;
  }
}

/**
 * Content fingerprint of the runtime tree at `commit`.
 *
 * A squash merge rewrites history, so the commit an artifact was generated
 * from can become unreachable even though the code it describes is identical.
 * The fingerprint hashes the git tree entries (blob SHA + path) of every
 * runtime path at `commit`, excluding generated artifacts. Git blob SHAs are
 * content hashes, so the result is stable across platforms and line endings
 * and can be compared against the tree at HEAD after history is rewritten.
 *
 * Returns null when the tree cannot be read (unknown/unreachable commit, or
 * not a git repository) so callers fail closed.
 */
function runtimeFingerprint(commit, root = REPO_ROOT) {
  if (typeof commit !== 'string' || !/^[0-9a-f]{4,40}$/i.test(commit)) return null;
  const key = root + '\u0000' + commit;
  if (_fingerprintCache.has(key)) return _fingerprintCache.get(key);
  let fp = null;
  try {
    const out = execSync(`git ls-tree -r ${commit} -- ${CODE_PREFIXES.join(' ')}`, {
      encoding: 'utf8', cwd: root, stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: 32 * 1024 * 1024,
    });
    const entries = [];
    for (const line of out.split('\n')) {
      const tab = line.indexOf('\t');
      if (tab === -1) continue;
      const meta = line.slice(0, tab).trim().split(/\s+/);
      const p = line.slice(tab + 1).trim();
      if (!p || GENERATED_ARTIFACT_FILES.has(p)) continue;
      entries.push(`${meta[2]}\t${p}`);
    }
    entries.sort();
    fp = crypto.createHash('sha256').update(entries.join('\n'), 'utf8').digest('hex');
  } catch {
    fp = null;
  }
  _fingerprintCache.set(key, fp);
  return fp;
}

/** Read the runtime fingerprint an artifact was generated from, or null. */
function artifactFingerprint(file, root = REPO_ROOT) {
  try {
    const raw = fs.readFileSync(path.join(root, file), 'utf8');
    if (file.endsWith('.md')) {
      const m = raw.match(/^runtime fingerprint:\s*([0-9a-f]{64})\s*$/im);
      return m ? m[1] : null;
    }
    const parsed = JSON.parse(raw);
    return (parsed && parsed.provenance && parsed.provenance.runtimeFingerprint) || null;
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
// benchmark/ counts as code here, not just src/mcp/bin. The claim generator,
// the retention gate and the verdict logic all live in benchmark/, and a change
// to any of them can change what the evidence is entitled to say without
// touching a single runtime file.
const CODE_PREFIXES = ['src/', 'mcp/', 'bin/', 'benchmark/'];

/** List the paths that differ between `from` and `to`. Never throws. */
function changedPaths(from, to, root = REPO_ROOT) {
  // An unresolvable endpoint is NOT an empty diff. Returning [] here used to
  // fold to "no runtime changed", which reported every artifact fresh when
  // the commit could not be read at all - the most dangerous way to be wrong.
  if (!from || !to) return null;
  if (from === to) return [];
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

/**
 * True when a changed path can alter a measured number.
 *
 * Exported so this rule can be tested against synthetic paths instead of
 * against whatever the repository's last commit happened to touch. The old
 * test branched on real HEAD, which meant it asserted whatever the current
 * commit was and could not fail when the rule itself was wrong.
 */
function isRuntimePath(p, exclude) {
  if (typeof p !== 'string') return false;
  if (exclude && exclude.has(p)) return false;
  return CODE_PREFIXES.some((prefix) => p.startsWith(prefix));
}

/**
 * True when any runtime file changed between the two commits.
 *
 * `exclude` holds the artifact being judged. Without it the gate is
 * UNSATISFIABLE: the artifact's own regeneration commit lands in benchmark/,
 * which counts as code, so the diff from the artifact's commit to HEAD always
 * contains the artifact and it is always stale. Regenerating would never make
 * it green. An artifact is not invalidated by its own new version.
 */
function runtimeChanged(from, to, root = REPO_ROOT, exclude) {
  const paths = cachedChangedPaths(from, to, root);
  if (paths === null) return null; // could not determine
  return paths.some((p) => isRuntimePath(p, exclude));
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
  const strictMode = opts.strict === true;
  const root = opts.root || REPO_ROOT;
  const current = opts.commit || cachedCurrentCommit(root);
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
      fresh.push({ name: a.name, file: a.file, strict: a.strict, evidenceCommit: commit, currentCommit: current, fresh: true, codeChanged: false, basis: 'commit' });
      continue;
    }
    // Commits differ: decide by whether the runtime actually changed. The
    // artifact itself is excluded - see runtimeChanged().
    let codeChanged = runtimeChanged(commit, current, root, GENERATED_ARTIFACT_FILES);
    let basis = 'commit';
    if (codeChanged === null) {
      // The recorded commit is unreachable (e.g. history was squash-merged or
      // rewritten). Fall back to comparing the runtime tree fingerprint the
      // artifact was generated with against the tree at HEAD. Fail closed:
      // without a fingerprint on both sides the answer stays "cannot determine".
      const recorded = artifactFingerprint(a.file, root);
      const live = runtimeFingerprint(current, root);
      if (recorded && live) {
        codeChanged = recorded !== live;
        basis = 'fingerprint';
      }
    }
    const entry = {
      name: a.name,
      file: a.file,
      strict: a.strict,
      evidenceCommit: commit,
      currentCommit: current,
      // null (cannot determine) is treated as NOT fresh. Failing open here
      // means shipping a release whose evidence nobody could verify.
      fresh: codeChanged === false,
      codeChanged,
      basis,
    };
    if (entry.fresh) fresh.push(entry); else stale.push(entry);
  }

  return {
    current,
    stale,
    missing,
    unattributed,
    fresh,
    // The gate fails on strict staleness, and - in strict (release) mode - also
    // on release-critical artifacts that could not be checked at all. A missing
    // or unstamped strict artifact was previously reported but never failed
    // anything, so a release could ship with no evidence at all and still read
    // as green. Non-strict artifacts are reported as warnings either way: some
    // are refreshed on their own schedule (e.g. competitor.json needs the rust
    // rtk binary), and failing on them left the release gate permanently red
    // for an artifact it never gated on staleness.
    //
    // Non-strict mode keeps the permissive behaviour for local iteration, where
    // several optional artifacts are routinely absent.
    ok: strictMode
      ? stale.filter((s) => s.strict).length === 0
        && missing.filter((m) => m.strict).length === 0
        && unattributed.filter((u) => u.strict).length === 0
      : stale.filter((s) => s.strict).length === 0,
    strictMode,
  };
}

function artifactByName(name) {
  return ARTIFACTS.find((a) => a.name === name) || null;
}

/** Human-readable report for CLI/CI use. */
function formatFreshnessReport(result) {
  const lines = [];
  lines.push(`evidence freshness vs commit ${short(result.current) || 'unknown'}`);
  if (result.fresh.length) {
    const byFingerprint = result.fresh.filter((f) => f.basis === 'fingerprint').map((f) => f.name);
    const note = byFingerprint.length
      ? ` (${byFingerprint.join(', ')} verified by runtime fingerprint — recorded commit unreachable)`
      : '';
    lines.push(`  current  (${result.fresh.length}): ${result.fresh.map((f) => f.name).join(', ')}${note}`);
  }
  // Release-critical artifacts are listed one per line with the reason and the
  // regeneration command. Non-critical artifacts are refreshed on their own
  // schedule, so listing each one on every run buried the strict signal under
  // a wall of "runtime changed" noise; they collapse into one summary line.
  const strictStale = result.stale.filter((s) => s.strict);
  const optionalStale = result.stale.filter((s) => !s.strict);
  for (const s of strictStale) {
    const why = s.codeChanged === true
      ? (s.basis === 'fingerprint' ? 'runtime changed since it was generated (fingerprint mismatch)' : 'runtime changed since it was generated')
      : s.codeChanged === false ? 'commits differ but runtime unchanged'
      : 'runtime change could not be determined';
    lines.push(`  STALE  ${s.name.padEnd(18)} generated at ${short(s.evidenceCommit)} (${s.file}) — ${why}`);
  }
  if (optionalStale.length) {
    lines.push(`  stale (non-critical, ${optionalStale.length}): ${optionalStale.map((s) => s.name).join(', ')} — refreshed on their own schedule; not release-gated`);
  }
  const strictMissing = result.missing.filter((m) => m.strict);
  const optionalMissing = result.missing.filter((m) => !m.strict);
  for (const m of strictMissing) {
    lines.push(`  absent  ${m.name.padEnd(18)} ${m.file}`);
  }
  if (optionalMissing.length) {
    lines.push(`  absent (non-critical, ${optionalMissing.length}): ${optionalMissing.map((m) => m.name).join(', ')}`);
  }
  const unattributed = result.unattributed || [];
  const strictUnattributed = unattributed.filter((u) => u.strict);
  const optionalUnattributed = unattributed.filter((u) => !u.strict);
  for (const u of strictUnattributed) {
    lines.push(`  NO-PROV ${u.name.padEnd(18)} ${u.file} (records no commit — cannot be verified)`);
  }
  if (optionalUnattributed.length) {
    lines.push(`  NO-PROV (non-critical, ${optionalUnattributed.length}): ${optionalUnattributed.map((u) => u.name).join(', ')} (records no commit — cannot be verified)`);
  }
  if (result.ok) {
    lines.push('  OK: no release-critical evidence is out of date.');
  } else {
    lines.push('  FAIL: release-critical evidence describes a different commit.');
    lines.push('  Regenerate with the command that owns each artifact:');
    for (const s of result.stale.filter((x) => x.strict)) {
      // Use the declared command rather than guessing from the artifact name:
      // this once printed `node benchmark/evidence-doc.js --write` for
      // evidence.md, a file that does not exist.
      const cmd = artifactByName(s.name);
      lines.push(cmd && cmd.command ? `    ${cmd.command}   # ${s.file}` : `    (no generator declared) ${s.file}`);
    }
    lines.push('  Never hand-edit generated numbers.');
  }
  return lines.join('\n');
}

module.exports = {
  ARTIFACTS, GENERATED_ARTIFACT_FILES, CODE_PREFIXES, currentCommit, artifactCommit, changedPaths, runtimeChanged,
  runtimeFingerprint, artifactFingerprint,
  isRuntimePath, clearGitCaches,
  checkEvidenceFreshness, formatFreshnessReport, short,
};
