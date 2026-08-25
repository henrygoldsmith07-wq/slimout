'use strict';

/**
 * benchmark/grow-corpus.cjs — grow benchmark/corpus to 500+ GENUINE captured
 * outputs, heavily weighted toward third-party material. Idempotent: a state
 * file (benchmark/.grow-state.json, gitignored) makes every subcommand
 * resumable; re-runs skip completed units and record skips with reasons.
 *
 * Subcommands:
 *   repos     shallow-clone ~22 real OSS repos into .corpus-cache/repos/<name>
 *   ops       run install/lint/types/test/build per cached repo and capture
 *             stdout + stderr separately (.out/.err) plus a combined variant
 *   drift     explicit tool-version pairs (eslint8-vs-9, tsc5.4-vs-latest,
 *             vitest1-vs-latest) with meta.linkTo between pair members
 *   fixtures  ingest microsoft/TypeScript tests/baselines recursive .errors.txt
 *            files as third-party fixtures (up to --max=300)
 *   status    totals by tool/tag/category vs targets, sha256 verification of
 *            every manifest row, duplicate listing
 *
 * Every new entry is built via capture-lib's buildEntry/buildIngestEntry and
 * merged via mergeManifest, so provenance (category captured-real, source,
 * command, exitCode, bytes, sha256, host, capturedAt) is complete and legacy
 * manifest rows stay byte-intact.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const cp = require('child_process');

const lib = require('./capture-lib');
const grow = require('./grow-lib.cjs');

const ROOT = path.join(__dirname, '..');
const CORPUS_DIR = path.join(__dirname, 'corpus');
const MANIFEST_PATH = path.join(CORPUS_DIR, 'manifest.json');
const CACHE_DIR = path.join(ROOT, '.corpus-cache', 'repos');
const STATE_PATH = path.join(__dirname, '.grow-state.json');

const MAX_BUFFER = 64 * 1024 * 1024;

// --- State ---------------------------------------------------------------------

function loadState() {
  if (!fs.existsSync(STATE_PATH)) return grow.freshState(new Date().toISOString());
  try {
    const parsed = JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'));
    return { ...grow.freshState(parsed.createdAt || new Date().toISOString()), ...parsed };
  } catch {
    return grow.freshState(new Date().toISOString());
  }
}

function saveState(state) {
  state.updatedAt = new Date().toISOString();
  fs.writeFileSync(STATE_PATH, `${JSON.stringify(state, null, 2)}\n`);
}

function loadManifest() {
  if (!fs.existsSync(MANIFEST_PATH)) return { generatedAt: null, count: 0, files: [] };
  const parsed = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
  if (!parsed || !Array.isArray(parsed.files)) throw new Error('manifest has no files array');
  return parsed;
}

// --- Process execution -----------------------------------------------------------

function runCommand(tokens, { cwd, env = {}, timeoutMs = grow.OP_TIMEOUT_MS } = {}) {
  const cmd = grow.assertSafeTokens(tokens);
  const fullEnv = { ...process.env, CI: '1', NO_COLOR: '1' };
  for (const [k, v] of Object.entries(env)) {
    if (v === null) delete fullEnv[k];
    else fullEnv[k] = v;
  }
  const t0 = Date.now();
  let res;
  try {
    res = cp.spawnSync(cmd, {
      cwd, encoding: 'utf8', shell: process.platform === 'win32',
      windowsHide: true, timeout: timeoutMs, maxBuffer: MAX_BUFFER, env: fullEnv,
    });
  } catch (e) {
    return { stdout: '', stderr: `spawn failed: ${e.message}`, exitCode: -1, timedOut: false, durationMs: Date.now() - t0 };
  }
  const timedOut = Boolean(res.signal === 'SIGTERM' || (res.error && /ETIMEDOUT|terminated/i.test(String(res.error.code || '') + String(res.error.message || ''))));
  return {
    stdout: res.stdout || '',
    stderr: res.stderr || '',
    exitCode: typeof res.status === 'number' ? res.status : -1,
    timedOut,
    durationMs: Date.now() - t0,
  };
}

// --- Entry + file persistence ------------------------------------------------------

let budgetExhausted = false;

function persistCapture(ctx, { tool, scenario, contentStr, exitCode, stream, hadBothStreams, durationMs, extras = [], note, linkTo }) {
  const capped = grow.capContent(Buffer.from(contentStr, 'utf8'));
  const bytes = capped.content.byteLength;
  const truncated = Boolean(ctx.timedOut || capped.capped);
  const tags = grow.classifyTags({
    content: capped.content.toString('utf8'), bytes, exitCode, stream,
    hadBothStreams, truncated, extras,
  });
  const file = lib.logFilename(tool, scenario);
  const abs = path.join(CORPUS_DIR, file);
  if (!grow.fitsBudget(ctx.state.totalBytes, bytes)) {
    budgetExhausted = true;
    ctx.state.skips.push({ unit: file, reason: 'total-bytes-budget-exhausted' });
    return null;
  }
  fs.writeFileSync(abs, capped.content);
  ctx.state.totalBytes += bytes;
  const entry = lib.buildEntry({
    file, tool, scenario, command: ctx.command, exitCode, bytes,
    sha256: crypto.createHash('sha256').update(capped.content).digest('hex'),
    capturedAt: new Date().toISOString(), host: lib.buildHostInfo(),
  });
  entry.repo = ctx.repo;
  entry.stream = stream;
  entry.durationMs = durationMs;
  entry.tags = tags;
  if (truncated) {
    entry.truncated = true;
    entry.note = capped.capped ? `capped at ${grow.CAP_BYTES}B (original ${capped.originalBytes}B)` : 'killed at timeout';
  }
  if (note && !entry.note) entry.note = note;
  if (linkTo) entry.linkTo = linkTo;
  return entry;
}

/**
 * Capture one process result as up to three corpus files (.out/.err/combined).
 * Returns the entries appended for it.
 */
function emitStreams(ctx, { tool, scenarioBase, extras = [] }) {
  const entries = [];
  const both = ctx.stdout.length > 0 && ctx.stderr.length > 0;
  const base = { exitCode: ctx.exitCode, durationMs: ctx.durationMs || 0 };
  for (const spec of [
    { stream: 'stdout', suffix: '-out', content: ctx.stdout },
    { stream: 'stderr', suffix: '-err', content: ctx.stderr },
  ]) {
    if (!spec.content.length) continue;
    const e = persistCapture(ctx, {
      tool, scenario: `${scenarioBase}${spec.suffix}`, contentStr: spec.content,
      stream: spec.stream, hadBothStreams: false, extras, ...base,
    });
    if (e) entries.push(e);
  }
  if (both) {
    const e = persistCapture(ctx, {
      tool, scenario: scenarioBase, contentStr: `${ctx.stdout}\n${ctx.stderr}`,
      stream: 'combined', hadBothStreams: true, extras, ...base,
    });
    if (e) entries.push(e);
  }
  return entries;
}

function commitEntries(state, manifest, entries) {
  if (!entries.length) return;
  const { result } = lib.mergeManifest(manifest, entries);
  manifest.files = result.files;
  manifest.count = result.count;
  manifest.generatedAt = result.generatedAt;
  if (result._categories) manifest._categories = result._categories;
  fs.writeFileSync(MANIFEST_PATH, `${JSON.stringify(manifest, null, 2)}\n`);
  saveState(state);
}

// --- repos -----------------------------------------------------------------------

function cmdRepos(state) {
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  let ok = 0;
  let skipped = 0;
  for (const [name, slug] of grow.REPO_SOURCES) {
    const prior = state.repos[name];
    const target = path.join(CACHE_DIR, name);
    if (prior && prior.status === 'ok' && fs.existsSync(path.join(target, '.git'))) { ok += 1; continue; }
    if (prior && prior.status === 'skipped') { skipped += 1; continue; }
    if (fs.existsSync(target)) fs.rmSync(target, { recursive: true, force: true });
    process.stdout.write(`[repos] cloning ${slug} -> ${name}... `);
    const url = `https://github.com/${slug}.git`;
    // Relative forward-slash target: absolute paths contain spaces on this
    // host and assertSafeTokens rightly refuses them inside a shell:true cmd.
    const res = runCommand(
      ['git', 'clone', '--depth', '1', '--single-branch', url, `.corpus-cache/repos/${name}`],
      { cwd: ROOT, timeoutMs: grow.CLONE_TIMEOUT_MS },
    );
    if (res.exitCode !== 0 || !fs.existsSync(path.join(target, '.git'))) {
      state.repos[name] = {
        status: 'skipped', slug, reason: `clone failed exit=${res.exitCode}: ${(res.stderr || '').trim().slice(-200)}`,
        updatedAt: new Date().toISOString(),
      };
      saveState(state);
      console.log(`SKIPPED (${state.repos[name].reason.slice(0, 90)})`);
      skipped += 1;
      continue;
    }
    const commit = runCommand(['git', '-C', `.corpus-cache/repos/${name}`, 'rev-parse', '--short', 'HEAD'], { cwd: ROOT }).stdout.trim() || 'unknown';
    state.repos[name] = { status: 'ok', slug, commit, clonedAt: new Date().toISOString() };
    saveState(state);
    console.log(`ok @${commit}`);
    ok += 1;
  }
  console.log(`[repos] done: ${ok} cached, ${skipped} skipped/prior-skipped`);
}

// --- ops ---------------------------------------------------------------------------

function readPkg(repoDir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(repoDir, 'package.json'), 'utf8'));
  } catch {
    return null;
  }
}

function opAlreadyDone(state, key) {
  const done = state.opsDone[key];
  if (!done) return false;
  const paths = (done.files || []).map((f) => ({ file: f, exists: fs.existsSync(path.join(CORPUS_DIR, f)) }));
  return !grow.shouldRunOp(state, key, paths);
}

function runOpAndCapture(state, manifest, repo, repoDir, opPlan, pkgJson, meta) {
  const { op, runner } = opPlan;
  const monorepoTag = pkgJson && pkgJson.workspaces ? ['monorepo'] : [];
  const specs = {
    install: [['npm', 'install', '--ignore-scripts', '--no-audit', '--no-fund', '--loglevel=info'], 'npm-install'],
    lint: [['npx', 'eslint', '.'], 'eslint'],
    types: [['npx', 'tsc', '--noEmit', '--pretty', 'false'], 'tsc'],
    test: [grow.testRunnerArgv(runner), runner === 'npm-test' ? 'npm-test' : runner],
    build: [['npm', 'run', 'build'], 'npm-build'],
  }[op];
  const [tokens, tool] = specs;
  const scenarioBase = `${repo}-${op}`;
  const results = [];
  const emit = (label, res, extraTags) => {
    const ctx = { ...res, command: tokens.join(' '), repo, state };
    const entries = emitStreams(ctx, {
      tool, scenarioBase: label, extras: [...monorepoTag, ...extraTags],
    });
    results.push(...entries);
    return entries;
  };

  const main = runCommand(tokens, { cwd: repoDir });
  emit(scenarioBase, main, []);

  if (op === 'install') {
    const ansi = runCommand(tokens, { cwd: repoDir, env: { FORCE_COLOR: '1', NO_COLOR: null } });
    const ctx = { ...ansi, command: `FORCE_COLOR=1 ${tokens.join(' ')}`, repo, state };
    const e = persistCapture(ctx, {
      tool, scenario: `${scenarioBase}-ansi`, contentStr: `${ansi.stdout}\n${ansi.stderr}`,
      stream: 'combined', hadBothStreams: ansi.stdout.length > 0 && ansi.stderr.length > 0,
      exitCode: ansi.exitCode, durationMs: ansi.durationMs || 0, extras: [...monorepoTag, 'ansi'],
    });
    if (e) results.push(e);
  } else if (op === 'lint' && meta.eslintSubset) {
    const drift = runCommand(['npx', 'eslint@8.57.0', '.'], { cwd: repoDir });
    const ctx = { ...drift, command: 'npx eslint@8.57.0 .', repo, state };
    const e = persistCapture(ctx, {
      tool, scenario: `${scenarioBase}-eslint8`, contentStr: `${drift.stdout}\n${drift.stderr}`,
      stream: 'combined', hadBothStreams: drift.stdout.length > 0 && drift.stderr.length > 0,
      exitCode: drift.exitCode, durationMs: drift.durationMs || 0, extras: ['version-drift'],
    });
    if (e) results.push(e);
  } else if (op === 'types') {
    const pretty = runCommand(['npx', 'tsc', '--noEmit', '--pretty', 'true'], { cwd: repoDir });
    const ctx = { ...pretty, command: 'npx tsc --noEmit --pretty true', repo, state };
    const e = persistCapture(ctx, {
      tool, scenario: `${scenarioBase}-pretty`, contentStr: `${pretty.stdout}\n${pretty.stderr}`,
      stream: 'combined', hadBothStreams: pretty.stdout.length > 0 && pretty.stderr.length > 0,
      exitCode: pretty.exitCode, durationMs: pretty.durationMs || 0, extras: [],
    });
    if (e) results.push(e);
  } else if (op === 'test' && main.exitCode !== 0) {
    const rerun = runCommand(tokens, { cwd: repoDir });
    emit(`${scenarioBase}-rerun`, rerun, ['flaky-check']);
    for (const r of results) if (!r.tags.includes('flaky-check')) r.tags = [...r.tags, 'flaky-check'].sort();
  }

  const key = `${repo}#${op}`;
  state.opsDone[key] = {
    files: results.map((e) => e.file),
    exitCode: main.exitCode,
    doneAt: new Date().toISOString(),
  };
  commitEntries(state, manifest, results.filter(Boolean));
  console.log(`[ops] ${repo} ${op}(${runner || ''}) exit=${main.exitCode} entries=${results.filter(Boolean).length}${main.timedOut ? ' TIMEDOUT' : ''}`);
  return main;
}

function cmdOps(state, onlyRepo) {
  const manifest = loadManifest();
  let lintSeen = 0;
  for (const [name] of grow.REPO_SOURCES) {
    if (onlyRepo && name !== onlyRepo) continue;
    const info = state.repos[name];
    if (!info || info.status !== 'ok') continue;
    const repoDir = path.join(CACHE_DIR, name);
    if (!fs.existsSync(path.join(repoDir, '.git'))) continue;
    const pkgJson = readPkg(repoDir);
    if (!pkgJson) { state.skips.push({ unit: name, reason: 'no package.json' }); continue; }
    const repoFiles = fs.readdirSync(repoDir).filter((f) => f !== 'node_modules' && f !== '.git');
    const plan = grow.planOpsFor(repoFiles, pkgJson);
    const eslintSubset = plan.some((p) => p.op === 'lint') && lintSeen < grow.ESLINT8_SUBSET;
    if (eslintSubset) lintSeen += 1;
    for (const opPlan of plan) {
      if (budgetExhausted) break;
      const key = `${name}#${opPlan.op}`;
      if (opAlreadyDone(state, key)) continue;
      // Checked lazily: node_modules only exists AFTER the install op runs.
      if (opPlan.op !== 'install' && !fs.existsSync(path.join(repoDir, 'node_modules'))) {
        state.skips.push({ unit: key, reason: 'node_modules missing (install failed/skipped)' });
        continue;
      }
      try {
        runOpAndCapture(state, manifest, name, repoDir, opPlan, pkgJson, { eslintSubset });
      } catch (e) {
        state.skips.push({ unit: key, reason: String(e.message).slice(0, 200) });
        saveState(state);
        console.log(`[ops] ${key} ERROR ${String(e.message).slice(0, 120)}`);
      }
    }
    if (budgetExhausted) { console.log('[ops] stopping: byte budget exhausted'); break; }
  }
  console.log(`[ops] done — manifest now ${manifest.count} entries`);
}

// --- drift ------------------------------------------------------------------------

function scanDriftCandidates(state) {
  const cands = { eslint: [], tsc: [], vitest: [] };
  for (const [name] of grow.REPO_SOURCES) {
    const info = state.repos[name];
    if (!info || info.status !== 'ok') continue;
    const repoDir = path.join(CACHE_DIR, name);
    const pkgJson = readPkg(repoDir);
    if (!pkgJson) continue;
    const repoFiles = fs.readdirSync(repoDir).filter((f) => f !== 'node_modules' && f !== '.git');
    if (grow.hasEslintConfig(repoFiles, pkgJson)) cands.eslint.push(name);
    if (repoFiles.includes('tsconfig.json')) cands.tsc.push(name);
    const dev = { ...(pkgJson.devDependencies || {}), ...(pkgJson.dependencies || {}) };
    if (dev.vitest && repoFiles.some((f) => /^vitest\.config\.(ts|js|mjs)$/.test(f))) cands.vitest.push(name);
  }
  return cands;
}

function cmdDrift(state) {
  const manifest = loadManifest();
  const cands = scanDriftCandidates(state);
  const plans = [
    { kind: 'eslint', oldTok: 'eslint@8.57.0', newTok: 'eslint@9', argv: ['npx', '@TOK', '.'], repos: cands.eslint.slice(0, grow.DRIFT_REPOS_PER_KIND), note: 'eslint flat-config vs eslintrc era' },
    { kind: 'tsc', oldTok: 'typescript@5.4.5', newTok: 'typescript@latest', argv: ['npx', '@TOK', '--noEmit', '--pretty', 'false'], repos: cands.tsc.slice(0, grow.DRIFT_REPOS_PER_KIND), note: 'tsc diagnostic wording/format drift' },
    { kind: 'vitest', oldTok: 'vitest@1', newTok: 'vitest@latest', argv: ['npx', '@TOK', 'run'], repos: cands.vitest.slice(0, grow.DRIFT_REPOS_PER_KIND), note: 'vitest reporter/config drift' },
  ];
  for (const plan of plans) {
    for (const repo of plan.repos) {
      const key = `drift#${plan.kind}#${repo}`;
      if (state.driftDone[key]) continue;
      const repoDir = path.join(CACHE_DIR, repo);
      const sides = [];
      for (const side of ['old', 'new']) {
        const tok = side === 'old' ? plan.oldTok : plan.newTok;
        const tokens = plan.argv.map((t) => (t === '@TOK' ? tok : t));
        const res = runCommand(tokens, { cwd: repoDir });
        const ctx = { ...res, command: tokens.join(' '), repo, state };
        const contentStr = `${res.stdout}\n${res.stderr}`;
        const capped = grow.capContent(Buffer.from(contentStr, 'utf8'));
        const scenario = `drift-${repo}-${plan.kind}-${side}`;
        const entry = persistCapture(ctx, {
          tool: plan.kind, scenario, contentStr: capped.content.toString('utf8'),
          stream: 'combined', hadBothStreams: res.stdout.length > 0 && res.stderr.length > 0,
          exitCode: res.exitCode, durationMs: res.durationMs || 0, extras: ['version-drift'], note: `${plan.note}; side=${side} tool=${tok}`,
        });
        if (entry) sides.push(entry);
      }
      if (sides.length === 2) sides[1].linkTo = sides[0].sha256;
      state.driftDone[key] = { files: sides.map((e) => e.file), doneAt: new Date().toISOString() };
      commitEntries(state, manifest, sides.filter(Boolean));
      console.log(`[drift] ${repo} ${plan.kind}: ${sides.length} entries (old=${plan.oldTok} new=${plan.newTok})`);
    }
    if (!plan.repos.length) {
      state.driftDone[`drift#${plan.kind}`] = { skipped: true, reason: 'no compatible cached repos', doneAt: new Date().toISOString() };
      saveState(state);
      console.log(`[drift] ${plan.kind}: SKIPPED — no compatible cached repos`);
    }
  }
  console.log(`[drift] done — manifest now ${manifest.count} entries`);
}

// --- fixtures -----------------------------------------------------------------------

function ensureFixtureClone(state) {
  const target = path.join(CACHE_DIR, grow.FIXTURE_REPO.name);
  const subdirOk = () => fs.existsSync(path.join(target, ...grow.FIXTURE_REPO.subdir.split('/')));
  // A prior run may have left a good checkout behind even if bookkeeping
  // said "skipped" — trust the tree on disk over stale state.
  if (fs.existsSync(path.join(target, '.git')) && subdirOk()) {
    const commit = runCommand(['git', '-C', `.corpus-cache/repos/${grow.FIXTURE_REPO.name}`, 'rev-parse', '--short', 'HEAD'], { cwd: ROOT }).stdout.trim() || 'unknown';
    state.repos[grow.FIXTURE_REPO.name] = { status: 'ok', slug: grow.FIXTURE_REPO.slug, commit, clonedAt: new Date().toISOString() };
    saveState(state);
    return true;
  }
  const info = state.repos[grow.FIXTURE_REPO.name];
  if (info && info.status === 'skipped' && !subdirOk()) return false;
  if (!fs.existsSync(path.join(target, '.git'))) {
    if (fs.existsSync(target)) fs.rmSync(target, { recursive: true, force: true });
    console.log('[fixtures] sparse-cloning microsoft/TypeScript (compiler baselines)...');
    const clone = runCommand(
      ['git', 'clone', '--depth', '1', '--filter=blob:none', '--sparse', `https://github.com/${grow.FIXTURE_REPO.slug}.git`, `.corpus-cache/repos/${grow.FIXTURE_REPO.name}`],
      { cwd: ROOT, timeoutMs: 600 * 1000 },
    );
    if (clone.exitCode !== 0) {
      state.repos[grow.FIXTURE_REPO.name] = { status: 'skipped', slug: grow.FIXTURE_REPO.slug, reason: `sparse clone failed exit=${clone.exitCode}` };
      saveState(state);
      return false;
    }
  }
  let sparse = { exitCode: 1 };
  for (let attempt = 1; attempt <= 2 && !subdirOk(); attempt++) {
    sparse = runCommand(
      ['git', '-C', `.corpus-cache/repos/${grow.FIXTURE_REPO.name}`, 'sparse-checkout', 'set', ...grow.FIXTURE_REPO.subdir.split('/')],
      { cwd: ROOT, timeoutMs: 900 * 1000 },
    );
    if (subdirOk()) break;
    console.log(`[fixtures] sparse-checkout attempt ${attempt} exit=${sparse.exitCode}, retrying...`);
  }
  if (!subdirOk()) {
    state.repos[grow.FIXTURE_REPO.name] = { status: 'skipped', slug: grow.FIXTURE_REPO.slug, reason: `sparse-checkout failed exit=${sparse.exitCode}` };
    saveState(state);
    return false;
  }
  const commit = runCommand(['git', '-C', `.corpus-cache/repos/${grow.FIXTURE_REPO.name}`, 'rev-parse', '--short', 'HEAD'], { cwd: ROOT }).stdout.trim() || 'unknown';
  state.repos[grow.FIXTURE_REPO.name] = { status: 'ok', slug: grow.FIXTURE_REPO.slug, commit, clonedAt: new Date().toISOString() };
  saveState(state);
  console.log(`[fixtures] baseline tree ready @${commit}`);
  return true;
}

function walkErrorsTxt(dir, base, acc) {
  let items;
  try { items = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const item of items) {
    const full = path.join(dir, item.name);
    const rel = `${base}${item.name}`;
    if (item.isDirectory()) walkErrorsTxt(full, `${rel}/`, acc);
    else if (item.isFile() && item.name.toLowerCase().endsWith('.errors.txt')) acc.push(rel);
  }
}

function cmdFixtures(state, max) {
  const manifest = loadManifest();
  if (!ensureFixtureClone(state)) {
    console.log('[fixtures] SKIPPED — clone unavailable (see state)');
    return;
  }
  const baseDir = path.join(CACHE_DIR, grow.FIXTURE_REPO.name, ...grow.FIXTURE_REPO.subdir.split('/'));
  const all = [];
  walkErrorsTxt(baseDir, '', all);
  all.sort();
  const existingShas = new Set(manifest.files.map((f) => String(f.sha256 || '').toLowerCase()));
  const commit = (state.repos[grow.FIXTURE_REPO.name] || {}).commit || 'unknown';
  let ingested = 0;
  let batch = [];
  const flush = () => {
    if (!batch.length) return;
    const { kept } = grow.dedupeBySha(batch, existingShas);
    for (const dropped of batch) if (!kept.includes(dropped)) state.fixtures.skippedDuplicates += 1;
    commitEntries(state, manifest, kept.map((b) => b.entry));
    for (const b of kept) existingShas.add(b.sha256);
    ingested += kept.length;
    batch = [];
    saveState(state);
  };
  const start = state.fixtures.cursor;
  const end = Math.min(all.length, start + max);
  for (let i = start; i < end; i++) {
    if (budgetExhausted) break;
    const rel = all[i];
    const abs = path.join(baseDir, ...rel.split('/'));
    let buf;
    try { buf = fs.readFileSync(abs); } catch { continue; }
    const capped = grow.capContent(buf);
    const bytes = capped.content.byteLength;
    if (!grow.fitsBudget(state.totalBytes, bytes)) { budgetExhausted = true; break; }
    const sha256 = crypto.createHash('sha256').update(capped.content).digest('hex');
    const slug = grow.fixtureSlug(i + 1, rel);
    const file = lib.logFilename('tsc', slug);
    const entry = lib.buildIngestEntry({
      file, tool: 'tsc', scenario: lib.sanitizeName(slug),
      capturedAt: new Date().toISOString(), bytes, sha256, host: lib.buildHostInfo(),
      note: `verbatim third-party fixture: ${grow.FIXTURE_REPO.slug} ${grow.FIXTURE_REPO.subdir}/${rel} @${commit}`,
    });
    entry.source = 'third-party-fixture';
    entry.upstreamRepo = grow.FIXTURE_REPO.slug;
    entry.tags = grow.classifyTags({
      content: capped.content.toString('utf8'), bytes, exitCode: 2,
      stream: 'fixture', hadBothStreams: false,
      truncated: capped.capped, extras: ['fixtures'],
    });
    fs.writeFileSync(path.join(CORPUS_DIR, file), capped.content);
    state.totalBytes += bytes;
    batch.push({ entry, sha256 });
    state.fixtures.cursor = i + 1;
    if (batch.length >= grow.FIXTURES_BATCH) flush();
  }
  flush();
  console.log(`[fixtures] ingested ${ingested} this run (cursor ${state.fixtures.cursor}/${all.length}, dups so far ${state.fixtures.skippedDuplicates}) — manifest now ${manifest.count}`);
}

// --- status --------------------------------------------------------------------------

function cmdStatus() {
  const t0 = Date.now();
  const manifest = loadManifest();
  const byTool = {};
  const byCategory = {};
  const byTag = {};
  let missingFiles = 0;
  let shaMismatch = 0;
  let verified = 0;
  let noSha = 0;
  const bySha = new Map();
  let biggest = null;
  let smallest = null;
  let thirdParty = 0;
  for (const row of manifest.files) {
    const tool = row.tool || '(unknown)';
    byTool[tool] = (byTool[tool] || 0) + 1;
    const cat = row.category || '(none)';
    byCategory[cat] = (byCategory[cat] || 0) + 1;
    for (const tag of row.tags || []) byTag[tag] = (byTag[tag] || 0) + 1;
    if (row.source === 'third-party-fixture') thirdParty += 1;
    const abs = path.join(CORPUS_DIR, row.file || '');
    if (!row.file || !fs.existsSync(abs)) { missingFiles += 1; continue; }
    if (typeof row.sha256 === 'string' && row.sha256.length === 64) {
      const actual = crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex');
      if (actual !== row.sha256) { shaMismatch += 1; continue; }
      verified += 1;
    } else {
      noSha += 1;
    }
    const size = fs.statSync(abs).size;
    if (!biggest || size > biggest.size) biggest = { file: row.file, size };
    if (!smallest || size < smallest.size) smallest = { file: row.file, size };
    const k = row.sha256 || `nofile:${row.file}`;
    bySha.set(k, (bySha.get(k) || 0) + 1);
  }
  const duplicates = Array.from(bySha.entries()).filter(([, n]) => n > 1);
  console.log('=== corpus status ===');
  console.log(`total files (manifest rows): ${manifest.files.length}  target>=500: ${manifest.files.length >= 500 ? 'MET' : 'NOT MET'}`);
  console.log(`sha256 verified: ${verified}, legacy-no-sha: ${noSha}, MISSING FILES: ${missingFiles}, SHA MISMATCHES: ${shaMismatch}`);
  console.log(`third-party fixtures: ${thirdParty}, duplicate contents: ${duplicates.length}`);
  console.log(`biggest: ${biggest ? `${biggest.file} (${biggest.size}B)` : '-'}, smallest: ${smallest ? `${smallest.file} (${smallest.size}B)` : '-'}`);
  console.log('\nby category:');
  for (const [k, n] of Object.entries(byCategory).sort((a, b) => b[1] - a[1])) console.log(`  ${k}: ${n}`);
  console.log('\nby tool:');
  for (const [k, n] of Object.entries(byTool).sort((a, b) => b[1] - a[1])) console.log(`  ${k}: ${n}`);
  console.log('\nby tag:');
  for (const [k, n] of Object.entries(byTag).sort((a, b) => b[1] - a[1])) console.log(`  ${k}: ${n}`);
  if (duplicates.length) {
    console.log('\nduplicate sha256 groups:');
    for (const [sha, n] of duplicates.slice(0, 20)) console.log(`  ${sha.slice(0, 12)}... x${n}`);
  }
  console.log(`\nverification wall-clock: ${Date.now() - t0}ms`);
  return shaMismatch === 0 && missingFiles === 0 ? 0 : 1;
}

// --- CLI -------------------------------------------------------------------------------

function main(argv) {
  const sub = argv[2];
  let only = null;
  let max = grow.FIXTURES_MAX_DEFAULT;
  for (const a of argv.slice(3)) {
    if (a.startsWith('--only=')) only = a.slice(7) || null;
    else if (a.startsWith('--max=')) max = Math.max(1, parseInt(a.slice(6), 10) || grow.FIXTURES_MAX_DEFAULT);
    else { console.error(`unknown flag: ${a}`); return 2; }
  }
  if (!['repos', 'ops', 'drift', 'fixtures', 'status'].includes(sub)) {
    console.error('usage: node benchmark/grow-corpus.cjs <repos|ops|drift|fixtures|status> [--only=<repo>] [--max=<n>]');
    return 2;
  }
  fs.mkdirSync(CORPUS_DIR, { recursive: true });
  const t0 = Date.now();
  try {
    if (sub === 'status') return cmdStatus();
    const state = loadState();
    if (sub === 'repos') cmdRepos(state);
    else if (sub === 'ops') cmdOps(state, only);
    else if (sub === 'drift') cmdDrift(state);
    else if (sub === 'fixtures') cmdFixtures(state, max);
    saveState(state);
    console.log(`[${sub}] wall-clock ${Math.round((Date.now() - t0) / 1000)}s`);
    return 0;
  } catch (e) {
    console.error(`grow-corpus failed: ${e.stack || e.message}`);
    return 1;
  }
}

if (require.main === module) process.exit(main(process.argv));
module.exports = { loadState, loadManifest, runCommand, main, STATE_PATH };
