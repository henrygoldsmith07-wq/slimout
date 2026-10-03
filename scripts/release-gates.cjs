#!/usr/bin/env node
'use strict';

// Release gates — the checks a package must pass before it may publish.
// One source of truth, invoked by the single release workflow and testable
// offline. A package must NOT publish with stale evidence, red release-critical
// tests, inconsistent claims, or a tag that disagrees with package.json.
//
// Gates (each reports { id, ok, detail }):
//   version-tag        tag vX.Y.Z == package.json version (skipped without --tag)
//   evidence-fresh     benchmark evidence generated from THIS runtime code
//   retention          retention-fields gate (error_type/failed_test_name/
//                      exit_status >= 95%) passes on the committed results
//   benchmark-integrity required benchmark artifacts exist, parse, and their
//                      provenance commit matches the evidence under test
//   claims-consistency every claim marked "supported" satisfies its own
//                      threshold arithmetic in the same document
//   pack-contents      npm pack file list covers bin/, src/, mcp/
//
// Usage:
//   node scripts/release-gates.mjs [--tag vX.Y.Z] [--json] [--skip-pack]
//
// Exit 0 only when every gate passes. Diagnostics go to stdout (--json for a
// machine-readable report); nothing here mutates the repository.

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');

function readJson(rel) {
  const file = path.join(ROOT, rel);
  try {
    return { ok: true, value: JSON.parse(fs.readFileSync(file, 'utf8')), file };
  } catch (e) {
    return { ok: false, error: `${rel}: ${e.message}`, file };
  }
}

function gitHead() {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim();
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- gates ----

function gateVersionTag(tag) {
  const pkg = readJson('package.json');
  if (!pkg.ok) return { id: 'version-tag', ok: false, detail: pkg.error };
  const version = pkg.value.version;
  if (!tag) {
    return { id: 'version-tag', ok: true, detail: `no tag under test; package version ${version}` };
  }
  const expected = `v${version}`;
  if (tag !== expected && tag !== version) {
    return {
      id: 'version-tag',
      ok: false,
      detail: `tag ${tag} does not match package.json version ${version} (expected ${expected})`,
    };
  }
  return { id: 'version-tag', ok: true, detail: `tag ${tag} matches package version ${version}` };
}

function gateEvidenceFresh() {
  // Delegate to the same module the `fresh` script uses — one freshness
  // definition, never two.
  try {
    const freshness = require('../src/evidence-freshness');
    const result = freshness.checkEvidenceFreshness({ strict: true });
    return {
      id: 'evidence-fresh',
      ok: !!result.ok,
      detail: result.ok
        ? 'release-critical evidence generated from this runtime code'
        : freshness.formatFreshnessReport(result),
    };
  } catch (e) {
    return { id: 'evidence-fresh', ok: false, detail: `freshness check failed to run: ${e.message}` };
  }
}

function gateRetention() {
  // The gate contract lives with the benchmark: STRICT_CRITICAL +
  // CRITICAL_RETENTION_PCT. Read the COMMITTED results and enforce exactly
  // those thresholds — the release must not depend on re-running a 20-minute
  // benchmark on a release runner, and must never weaken the thresholds.
  const rf = readJson('benchmark/retention-fields.json');
  if (!rf.ok) return { id: 'retention', ok: false, detail: `retention results unreadable: ${rf.error}` };

  let STRICT_CRITICAL;
  let CRITICAL_RETENTION_PCT;
  try {
    ({ STRICT_CRITICAL, CRITICAL_RETENTION_PCT } = require('../benchmark/retention-fields.js'));
  } catch (e) {
    return { id: 'retention', ok: false, detail: `retention gate definition unreadable: ${e.message}` };
  }

  const agg = rf.value.agg || {};
  const problems = [];
  for (const fid of STRICT_CRITICAL) {
    const entry = agg[fid];
    if (!entry || entry.retentionPct == null) {
      problems.push(`${fid} not measured`);
      continue;
    }
    if (entry.retentionPct < CRITICAL_RETENTION_PCT) {
      problems.push(`${fid} ${entry.retentionPct}% < ${CRITICAL_RETENTION_PCT}%`);
    }
  }
  if (problems.length) {
    return { id: 'retention', ok: false, detail: `retention gate failed: ${problems.join('; ')}` };
  }
  const measured = STRICT_CRITICAL.map((fid) => `${fid} ${agg[fid].retentionPct}%`).join(', ');
  return {
    id: 'retention',
    ok: true,
    detail: `all critical fields ≥${CRITICAL_RETENTION_PCT}% (${measured}) — thresholds enforced as declared`,
  };
}

const REQUIRED_BENCHMARKS = [
  'benchmark/evidence.json',
  'benchmark/retention-fields.json',
  'benchmark/results.json',
  'benchmark/detection.json',
];

function gateBenchmarkIntegrity() {
  const head = gitHead();
  const problems = [];
  let evidenceCommit = null;
  for (const rel of REQUIRED_BENCHMARKS) {
    const r = readJson(rel);
    if (!r.ok) {
      problems.push(`${rel} missing or unparseable`);
      continue;
    }
    const prov = r.value.provenance || {};
    if (rel === 'benchmark/evidence.json') evidenceCommit = prov.slimoutCommit || prov.repositoryCommit || null;
    if (!prov.slimoutCommit && !prov.repositoryCommit) {
      problems.push(`${rel} has no commit provenance — regenerate it`);
    }
  }
  if (evidenceCommit && head && evidenceCommit !== head) {
    // Staleness is gate evidence-fresh's verdict (it understands which
    // artifacts are release-critical); here it is integrity context only.
    problems.push(`evidence provenance commit ${evidenceCommit.slice(0, 7)} != HEAD ${head.slice(0, 7)}`);
  }
  if (problems.length) {
    return { id: 'benchmark-integrity', ok: false, detail: problems.join('; ') };
  }
  return {
    id: 'benchmark-integrity',
    ok: true,
    detail: `${REQUIRED_BENCHMARKS.length} artifacts parse with commit provenance matching HEAD`,
  };
}

function gateClaimsConsistency() {
  const ev = readJson('benchmark/evidence.json');
  if (!ev.ok) return { id: 'claims-consistency', ok: false, detail: ev.error };
  const claims = ev.value.claims;
  if (!Array.isArray(claims)) {
    return { id: 'claims-consistency', ok: false, detail: 'evidence.json has no claims[] registry' };
  }
  const problems = [];
  for (const c of claims) {
    if (!c || typeof c.id !== 'string') {
      problems.push('a claim has no id');
      continue;
    }
    if (c.status === 'supported') {
      const v = c.value;
      const t = c.threshold;
      if (typeof v !== 'number' || typeof t !== 'number') {
        problems.push(`${c.id}: supported but missing measured value/threshold`);
      } else if (c.direction === 'lte' ? v > t : v < t) {
        problems.push(`${c.id}: marked supported but ${v} fails its own threshold (${c.direction === 'lte' ? '<=' : '>='} ${t})`);
      }
      if (!c.text) problems.push(`${c.id}: supported but has no generated text`);
    }
  }
  if (problems.length) {
    return { id: 'claims-consistency', ok: false, detail: problems.join('; ') };
  }
  const supported = claims.filter((c) => c.status === 'supported').length;
  return {
    id: 'claims-consistency',
    ok: true,
    detail: `${claims.length} claims consistent (${supported} supported, ${claims.length - supported} withheld/qualified)`,
  };
}

function gatePackContents({ skipPack }) {
  const pkg = readJson('package.json');
  if (!pkg.ok) return { id: 'pack-contents', ok: false, detail: pkg.error };
  const files = pkg.value.files || [];
  for (const required of ['bin/', 'src/', 'mcp/']) {
    if (!files.includes(required)) {
      return { id: 'pack-contents', ok: false, detail: `package.json files[] is missing ${required}` };
    }
  }
  if (skipPack) {
    return { id: 'pack-contents', ok: true, detail: 'files[] covers bin/, src/, mcp/ (pack dry-run skipped)' };
  }
  try {
    // --dry-run --json prints the manifest without writing a tarball.
    const out = execFileSync('npm', ['pack', '--dry-run', '--json'], {
      cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
      shell: process.platform === 'win32',
    });
    const manifest = JSON.parse(out);
    const entry = Array.isArray(manifest) ? manifest[0] : manifest;
    const names = (entry.files || []).map((f) => f.path || f);
    const missing = ['bin/slimout.js', 'src/pipeline.js', 'mcp/server.js'].filter((p) => !names.includes(p));
    if (missing.length) {
      return { id: 'pack-contents', ok: false, detail: `npm pack manifest is missing: ${missing.join(', ')}` };
    }
    return {
      id: 'pack-contents',
      ok: true,
      detail: `npm pack covers bin/, src/, mcp/ (${names.length} files, ${entry.size || '?'} bytes)`,
    };
  } catch (e) {
    return { id: 'pack-contents', ok: false, detail: `npm pack --dry-run failed: ${e.message}` };
  }
}

// ----------------------------------------------------------------- main ----

function runGates(opts = {}) {
  return [
    gateVersionTag(opts.tag),
    gateEvidenceFresh(),
    gateRetention(),
    gateBenchmarkIntegrity(),
    gateClaimsConsistency(),
    gatePackContents(opts),
  ];
}

function main(argv) {
  const tag = (() => {
    const i = argv.indexOf('--tag');
    if (i >= 0 && argv[i + 1]) return argv[i + 1];
    const eq = argv.find((a) => a.startsWith('--tag='));
    return eq ? eq.split('=').slice(1).join('=') : null;
  })();
  const asJson = argv.includes('--json');
  const skipPack = argv.includes('--skip-pack');

  const gates = runGates({ tag, skipPack });
  const allOk = gates.every((g) => g.ok);

  if (asJson) {
    process.stdout.write(JSON.stringify({ ok: allOk, gates }, null, 2) + '\n');
  } else {
    for (const g of gates) {
      process.stdout.write(`[${g.ok ? 'PASS' : 'FAIL'}] ${g.id}: ${g.detail}\n`);
    }
    process.stdout.write(allOk
      ? '\nrelease gates: ALL GREEN — the package may publish\n'
      : '\nrelease gates: RED — the package must not publish\n');
  }
  process.exitCode = allOk ? 0 : 1;
}

if (require.main === module) main(process.argv.slice(2));

module.exports = { runGates, gateVersionTag, gateEvidenceFresh, gateRetention, gateBenchmarkIntegrity, gateClaimsConsistency, gatePackContents };
