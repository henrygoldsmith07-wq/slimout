'use strict';

/**
 * Pure helpers for benchmark/grow-corpus.cjs — no spawning, no filesystem.
 * Everything the corpus-growth orchestrator decides (which ops to plan, how
 * to tag outputs, how to cap oversized captures, whether an op still needs
 * to run) lives here so tests can exercise it offline.
 */

// --- Constants --------------------------------------------------------------

const TINY_BYTES = 400;
const HUGE_BYTES = 200 * 1024;
const MAX_FILE_BYTES = 5 * 1024 * 1024;
const CAP_BYTES = 1024 * 1024;
const TOTAL_BUDGET_BYTES = 80 * 1024 * 1024;
const OP_TIMEOUT_MS = 240 * 1000;
const CLONE_TIMEOUT_MS = 300 * 1000;
const FIXTURES_BATCH = 25;
const FIXTURES_MAX_DEFAULT = 300;
const ESLINT8_SUBSET = 3;
const DRIFT_REPOS_PER_KIND = 2;

// Third-party OSS repos to cache, [local-name, github-slug] in stable order.
const REPO_SOURCES = [
  ['express', 'expressjs/express'],
  ['koa', 'koajs/koa'],
  ['hono', 'honojs/hono'],
  ['commander', 'tj/commander.js'],
  ['yargs', 'yargs/yargs'],
  ['chalk', 'chalk/chalk'],
  ['kleur', 'lukeed/kleur'],
  ['nanoid', 'ai/nanoid'],
  ['ms', 'vercel/ms'],
  ['debug', 'debug-js/debug'],
  ['cookie', 'jshttp/cookie'],
  ['semver', 'npm/node-semver'],
  ['uuid', 'uuidjs/uuid'],
  ['qs', 'ljharb/qs'],
  ['mime-types', 'jshttp/mime-types'],
  ['path-to-regexp', 'pillarjs/path-to-regexp'],
  ['cac', 'egoist/cac'],
  ['mri', 'lukeed/mri'],
  ['picocolors', 'alexeyraspopov/picocolors'],
  ['zod', 'colinhacks/zod'],
  ['date-fns', 'date-fns/date-fns'],
  ['postcss', 'postcss/postcss'],
];

const FIXTURE_REPO = {
  name: 'ts-fixtures',
  slug: 'microsoft/TypeScript',
  // 2026 main: Go-native restructure moved compiler baselines here.
  subdir: 'tsc/testdata/baselines',
};

// --- Op planning (pure) -------------------------------------------------------

function hasEslintConfig(repoFiles, pkgJson) {
  const names = Array.isArray(repoFiles) ? repoFiles : [];
  const configish = [
    '.eslintrc', '.eslintrc.js', '.eslintrc.cjs', '.eslintrc.mjs', '.eslintrc.json',
    '.eslintrc.yml', '.eslintrc.yaml', 'eslint.config.js', 'eslint.config.mjs', 'eslint.config.cjs',
  ];
  if (names.some((f) => configish.includes(f))) return true;
  return Boolean(pkgJson && typeof pkgJson === 'object' && pkgJson.eslintConfig);
}

function isPureJsBuild(repoFiles, pkgJson) {
  const names = Array.isArray(repoFiles) ? repoFiles : [];
  if (names.includes('binding.gyp')) return false;
  const scripts = (pkgJson && pkgJson.scripts) || {};
  const lifecycle = `${scripts.install || ''} ${scripts.preinstall || ''}`;
  return !/node-gyp|prebuild/.test(lifecycle);
}

function detectRunner(testScript) {
  const s = String(testScript || '');
  if (/\bvitest\b/.test(s)) return 'vitest';
  if (/\bjest\b/.test(s)) return 'jest';
  if (/\bmocha\b/.test(s)) return 'mocha';
  if (/node\s+(--test|--tester)/.test(s)) return 'node-test';
  return 'npm-test';
}

/**
 * Plan which ops to run for one cached repo. Input is the root file listing
 * and parsed package.json; output is an ordered op list. Pure.
 */
function planOpsFor(repoFiles, pkgJson) {
  if (!pkgJson || typeof pkgJson !== 'object') return [];
  const plan = [{ op: 'install' }];
  if (hasEslintConfig(repoFiles, pkgJson)) plan.push({ op: 'lint' });
  if ((Array.isArray(repoFiles) ? repoFiles : []).includes('tsconfig.json')) plan.push({ op: 'types' });
  const testScript = pkgJson.scripts && pkgJson.scripts.test;
  if (typeof testScript === 'string' && testScript.trim()) {
    plan.push({ op: 'test', runner: detectRunner(testScript) });
  }
  if (pkgJson.scripts && typeof pkgJson.scripts.build === 'string' && pkgJson.scripts.build.trim()
      && isPureJsBuild(repoFiles, pkgJson)) {
    plan.push({ op: 'build' });
  }
  return plan;
}

// --- Content classifiers (pure) -------------------------------------------------

function ansiCount(content) {
  const csi = String(content).match(/\x1b\[[0-9;?]*[A-Za-z]/g);
  const osc = String(content).match(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g);
  return (csi ? csi.length : 0) + (osc ? osc.length : 0);
}

function nonAsciiRatio(content) {
  const s = String(content);
  if (!s.length) return 0;
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    if (s.charCodeAt(i) > 127) n += 1;
  }
  return n / s.length;
}

function nonAsciiCount(content) {
  const s = String(content);
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    if (s.charCodeAt(i) > 127) n += 1;
  }
  return n;
}

function windowsPathCount(content) {
  const s = String(content);
  let n = 0;
  const drive = s.match(/[A-Za-z]:\\[^\s"'`]+/g);
  if (drive) n += drive.length;
  // Multi-segment relative paths (seg\seg); first segment must be 2+ chars so
  // escape sequences like \d \n \. never register.
  const rel = s.match(/\\[\w.-]{2,}(?:\\[\w.-]+)+/g);
  if (rel) n += rel.length;
  return n;
}

function carriageReturnCount(content) {
  return (String(content).match(/\r/g) || []).length;
}

const TAG_SLUG_RE = /^[a-z][a-z0-9-]*$/;

/**
 * Heuristic tag classifier. Pure: input describes one captured stream,
 * output is a sorted, de-duplicated tag list.
 */
function classifyTags({
  content = '', bytes = null, exitCode = 0, stream = 'combined',
  hadBothStreams = false, truncated = false, extras = [],
} = {}) {
  const c = String(content);
  const size = bytes == null ? Buffer.byteLength(c, 'utf8') : bytes;
  const tags = new Set();
  if (size < TINY_BYTES) tags.add('tiny');
  if (size > HUGE_BYTES) tags.add('huge');
  const hasWarn = /\bwarning/i.test(c);
  const hasError = /\berrors?\b(?![-_])/i.test(c);
  if (hasWarn && !hasError) tags.add('warnings-only');
  if (hasError && !hasWarn) tags.add('errors-only');
  if (ansiCount(c) >= 3) tags.add('ansi');
  if (nonAsciiRatio(c) >= 0.01 && nonAsciiCount(c) >= 5) tags.add('unicode');
  if (windowsPathCount(c) >= 2) tags.add('windows-paths');
  if (stream === 'combined' && hadBothStreams) tags.add('mixed-streams');
  if (carriageReturnCount(c) >= 10) tags.add('progress-bars');
  if (Number.isInteger(exitCode) ? exitCode !== 0 && exitCode !== 1 : true) tags.add('unusual-exit');
  if (truncated) tags.add('truncated');
  for (const extra of extras || []) {
    if (typeof extra === 'string' && TAG_SLUG_RE.test(extra)) tags.add(extra);
  }
  return Array.from(tags).sort();
}

// --- Oversize capping ----------------------------------------------------------

/**
 * Enforce the per-file cap. Returns the buffer to store plus whether it was
 * capped. Pure (does not touch disk).
 */
function capContent(buffer, { maxFileBytes = MAX_FILE_BYTES, capBytes = CAP_BYTES } = {}) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(String(buffer ?? ''), 'utf8');
  if (buf.byteLength <= maxFileBytes) return { content: buf, capped: false, originalBytes: buf.byteLength };
  return { content: buf.subarray(0, capBytes), capped: true, originalBytes: buf.byteLength };
}

// --- Idempotent state decisions ---------------------------------------------------

function freshState(nowIso) {
  return {
    version: 1,
    createdAt: nowIso,
    updatedAt: nowIso,
    totalBytes: 0,
    repos: {},
    opsDone: {},
    driftDone: {},
    fixtures: { cursor: 0, ingested: 0, skippedDuplicates: 0 },
    skips: [],
  };
}

/**
 * Decide whether an op identified by `key` still needs to run given the
 * manifest/corpus files it previously produced. Pure.
 */
function shouldRunOp(state, key, priorFilePaths) {
  const done = state && state.opsDone && state.opsDone[key];
  if (!done) return true;
  const paths = Array.isArray(priorFilePaths) ? priorFilePaths : [];
  if (!paths.length) return true;
  return !paths.every((p) => p.exists);
}

/**
 * Drop items whose sha256 is already present (case-insensitive hex set) or
 * duplicated within the batch, preserving order. Pure.
 */
function dedupeBySha(items, existingShas) {
  const seen = new Set(Array.from(existingShas || [], (s) => String(s).toLowerCase()));
  const kept = [];
  const dropped = [];
  for (const item of items || []) {
    const sha = String(item && item.sha256 || '').toLowerCase();
    if (sha && seen.has(sha)) {
      dropped.push(item);
      continue;
    }
    if (sha) seen.add(sha);
    kept.push(item);
  }
  return { kept, dropped };
}

/** Scenario slug for a fixture capture; deterministic and unique per index. */
function fixtureSlug(globalIndex, relPath) {
  const parts = String(relPath || 'x').split('/');
  const dir = parts.length > 1 ? parts[parts.length - 2] : 'root';
  const base = parts[parts.length - 1].replace(/\.errors\.txt$/i, '');
  const idx = String(globalIndex).padStart(4, '0');
  return `baseline-${idx}-${dir}-${base}`;
}

/** Budget decision. Pure. */
function fitsBudget(totalBytesSoFar, incomingBytes, budgetBytes = TOTAL_BUDGET_BYTES) {
  return totalBytesSoFar + incomingBytes <= budgetBytes;
}

/** Command-string safety: every token must be metachar-free for shell:true. */
function assertSafeTokens(tokens) {
  for (const tok of tokens) {
    if (!/^[A-Za-z0-9@/._+=:-]+$/.test(tok)) {
      throw new Error(`unsafe command token for shell:true: ${tok}`);
    }
  }
  return tokens.join(' ');
}

/** Runner-specific non-watch argv for the test op. */
function testRunnerArgv(runner) {
  switch (runner) {
    case 'vitest': return ['npx', 'vitest', 'run'];
    case 'jest': return ['npx', 'jest', '--ci'];
    case 'mocha': return ['npx', 'mocha'];
    case 'node-test': return ['node', '--test'];
    default: return ['npm', 'test'];
  }
}

module.exports = {
  TINY_BYTES,
  HUGE_BYTES,
  MAX_FILE_BYTES,
  CAP_BYTES,
  TOTAL_BUDGET_BYTES,
  OP_TIMEOUT_MS,
  CLONE_TIMEOUT_MS,
  FIXTURES_BATCH,
  FIXTURES_MAX_DEFAULT,
  ESLINT8_SUBSET,
  DRIFT_REPOS_PER_KIND,
  REPO_SOURCES,
  FIXTURE_REPO,
  TAG_SLUG_RE,
  hasEslintConfig,
  isPureJsBuild,
  detectRunner,
  planOpsFor,
  ansiCount,
  nonAsciiRatio,
  nonAsciiCount,
  windowsPathCount,
  carriageReturnCount,
  classifyTags,
  capContent,
  freshState,
  shouldRunOp,
  dedupeBySha,
  fixtureSlug,
  fitsBudget,
  assertSafeTokens,
  testRunnerArgv,
};
