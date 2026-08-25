'use strict';

/**
 * Fetch REAL coding-agent tasks from the SWE-bench family (Princeton NLP)
 * via the HuggingFace datasets-server API and build a FROZEN slimout benchmark
 * manifest. Independent provenance: every task carries its upstream dataset,
 * revision SHA, instance id, repo and base commit.
 *
 * Usage: node benchmark/fetch-swebench.cjs [--out benchmark/manifests] [--n 1024]
 * Zero new deps (global fetch + node:crypto).
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DATASETS = [
  'princeton-nlp/SWE-bench_Verified',
  'princeton-nlp/SWE-bench_Lite',
  'princeton-nlp/SWE-bench', // full test split
];
const ROWS_URL = 'https://datasets-server.huggingface.co/rows';
const REVISION_URL = 'https://huggingface.co/api/datasets/';

function sha256(s) {
  return crypto.createHash('sha256').update(s).digest('hex');
}

async function fetchJson(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.json();
}

async function datasetRevision(ds) {
  try {
    const j = await fetchJson(REVISION_URL + ds);
    return j.sha || j.revision || 'unknown';
  } catch {
    return 'unknown';
  }
}

async function fetchAllRows(ds) {
  const rows = [];
  let offset = 0;
  while (true) {
    const url = `${ROWS_URL}?dataset=${encodeURIComponent(ds)}&config=default&split=test&offset=${offset}&length=100`;
    const j = await fetchJson(url);
    const batch = (j.rows || []).map((r) => r.row);
    rows.push(...batch);
    const numRowsTotal = j.num_rows_total ?? j.numRowsTotal ?? Infinity;
    offset += batch.length;
    if (!batch.length || offset >= numRowsTotal || offset >= 5000) break;
    process.stderr.write(`  ${ds}: ${rows.length}/${numRowsTotal}\r`);
  }
  process.stderr.write(`  ${ds}: ${rows.length} total\n`);
  return rows;
}

// Difficulty 1..5 derived deterministically from gold-patch size quartiles.
function difficultyFromPatch(patchLen) {
  if (patchLen < 800) return 1;
  if (patchLen < 2200) return 2;
  if (patchLen < 6000) return 3;
  if (patchLen < 15000) return 4;
  return 5;
}

function toTask(row, ds, rev) {
  const f2p = String(row.FAIL_TO_PASS || '').trim();
  const firstTest = f2p ? f2p.split(/\s*;;;\s*|\n/)[0].trim() : '';
  return {
    id: row.instance_id,
    source: {
      kind: 'independent',
      origin: `https://huggingface.co/datasets/${ds}@${rev}`,
    },
    repo: row.repo,
    language: 'py',
    // Agent-phase runs (slimout-mini scratch workspace) are OS-agnostic; final
    // SWE-bench docker test validation belongs on Linux CI runners.
    os: ['linux', 'macos', 'windows'],
    difficulty: difficultyFromPatch((row.patch || '').length),
    prompt: String(row.problem_statement || '').slice(0, 8000),
    tests: {
      pass: firstTest ? `python -m pytest -q ${firstTest}` : 'python -m pytest -q',
      failProbe: f2p || undefined,
      passToList: (String(row.PASS_TO_PASS || '').match(/[^\n;]+/g) || []).length,
    },
    gold: {
      baseCommit: row.base_commit,
      testPatchSha256: sha256(row.test_patch || ''),
      envSetupCommit: row.environment_setup_commit,
      version: row.version,
      createdAt: row.created_at,
    },
    meta: { upstreamDataset: ds, hintsIncluded: !!(row.hints_text || '').length },
  };
}

// Deterministic PRNG for reproducible subsampling.
function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Stratify by repo x difficulty, largest-strata-first round robin.
function stratifiedSample(tasks, n, seed = 42) {
  const rnd = mulberry32(seed);
  const strata = new Map();
  for (const t of tasks) {
    const k = `${t.repo}|${t.difficulty}`;
    if (!strata.has(k)) strata.set(k, []);
    strata.get(k).push(t);
  }
  for (const arr of strata.values()) {
    for (let i = arr.length - 1; i > 0; i--) {
      const j = Math.floor(rnd() * (i + 1));
      [arr[i], arr[j]] = [arr[j], arr[i]];
    }
  }
  const picked = [];
  const groups = [...strata.values()].sort((a, b) => b.length - a.length);
  let progress = true;
  while (picked.length < n && progress) {
    progress = false;
    for (const g of groups) {
      if (picked.length >= n) break;
      if (g.length) { picked.push(g.pop()); progress = true; }
    }
  }
  return picked.sort((a, b) => (a.id < b.id ? -1 : 1));
}

async function main() {
  const args = process.argv.slice(2);
  const outDir = path.resolve(args.includes('--out') ? args[args.indexOf('--out') + 1] : 'benchmark/manifests');
  const nTarget = parseInt(args.includes('--n') ? args[args.indexOf('--n') + 1] : '1024', 10);
  fs.mkdirSync(outDir, { recursive: true });

  // Prefer Verified > Lite > Full on duplicate ids.
  const byId = new Map();
  const revisions = {};
  for (const ds of [...DATASETS].reverse()) {
    const rev = await datasetRevision(ds);
    revisions[ds] = rev;
    const rows = await fetchAllRows(ds);
    for (const row of rows) byId.set(row.instance_id, { row, ds });
  }

  const all = [...byId.values()].map(({ row, ds }) => toTask(row, ds, revisions[ds]));
  console.error(`unique real instances: ${all.length} across ${new Set(all.map(t => t.repo)).size} repos`);

  const tasks = stratifiedSample(all, nTarget);

  const manifest = {
    manifestId: 'swebench-real-v1',
    schemaVersion: '1.0.0',
    frozenAt: new Date().toISOString(),
    sourceRegistry: {
      name: 'SWE-bench (Princeton NLP) — real GitHub issues + human-validated PR fixes',
      url: 'https://huggingface.co/datasets/princeton-nlp/SWE-bench',
      pinnedRef: Object.entries(revisions).map(([d, r]) => `${d}@${r.slice(0, 12)}`).join(','),
      independenceNote: 'Tasks originate from real issues/PRs in 3rd-party OSS repos; unrelated to slimout development.',
    },
    generator: 'benchmark/fetch-swebench.cjs v1',
    tasks,
  };

  // Freeze via tasks-lib for the canonical bundleHash.
  const lib = require('./tasks-lib');
  const check = lib.validateManifest(manifest);
  if (!check.ok) {
    console.error('validation errors:', check.errors.slice(0, 10));
    process.exit(1);
  }
  const frozen = lib.freezeManifest(manifest);
  const bundle = { ...manifest, ...frozen };
  const outPath = path.join(outDir, `${manifest.manifestId}.json`);
  fs.writeFileSync(outPath, JSON.stringify(bundle, null, 1));

  const cov = {};
  for (const t of tasks) cov[t.repo] = (cov[t.repo] || 0) + 1;
  console.log(`FROZEN ${outPath}`);
  console.log(`bundleHash: ${frozen.bundleHash}`);
  console.log(`tasks: ${tasks.length} | repos: ${Object.keys(cov).length}`);
  console.log('coverage:', JSON.stringify(cov));
}

main().catch((e) => { console.error(e); process.exit(1); });
