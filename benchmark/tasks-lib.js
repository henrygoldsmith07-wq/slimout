'use strict';

/**
 * Frozen-manifest machinery for external-benchmark tasks at 1,000+-task scale.
 *
 * A manifest is only worth citing if it cannot quietly change underneath the
 * results. Everything here is built around that: tasks canonicalize to a
 * stable-key JSON form, manifests hash with SHA-256, and verification localizes
 * exactly which tasks drifted rather than just saying "something changed".
 *
 * Importers turn third-party corpora (SWE-bench JSONL, arbitrary JSONL) into
 * schema-conformant tasks without inventing provenance: a task is only
 * 'independent' when its source line carried an origin URL; anything else stays
 * 'internal-sample' and can never back an external claim.
 *
 * Pure helpers — no spawning, no filesystem. fs lives in the CLI layer.
 */

const crypto = require('crypto');
const { mulberry32, shuffleWithSeed } = require('./external-eval-lib');

const SCHEMA_VERSION = '1.0.0';
const SOURCE_KINDS = ['independent', 'internal-sample'];
const OS_ENUM = ['linux', 'macos', 'windows'];
const LANGUAGES = ['js', 'ts', 'py', 'rs', 'go', 'java', 'kt', 'c', 'cpp', 'rb', 'other'];
const SAMPLE_ORIGIN = 'slimout://sample-generator/v1';

/** Ecosystem-plausible placeholder pass commands; real pins happen at freeze time. */
const TEST_PASS_PLACEHOLDERS = {
  js: 'npm test',
  ts: 'npm test',
  py: 'python -m pytest',
  rs: 'cargo test',
  go: 'go test ./...',
  java: 'mvn test',
  kt: 'gradle test',
  c: 'make test',
  cpp: 'make test',
  rb: 'rake test',
  other: 'echo "PLACEHOLDER: pin the real test command"',
};

// ---------------------------------------------------------------------------
// Canonicalization + hashing
// ---------------------------------------------------------------------------

/**
 * Canonical form: every object's keys sorted recursively, serialized as
 * compact JSON. The output contains no whitespace, so line endings are
 * trivially LF-normalized; string DATA is preserved verbatim. Two structurally
 * identical tasks always produce byte-identical strings regardless of the key
 * order they were written in — which is what makes the hashes meaningful.
 */
function canonicalizeValue(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(canonicalizeValue);
  const out = {};
  for (const k of Object.keys(value).sort()) {
    if (value[k] !== undefined) out[k] = canonicalizeValue(value[k]);
  }
  return out;
}

function canonicalizeTask(task) {
  return JSON.stringify(canonicalizeValue(task));
}

function sha256(text) {
  return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex');
}

// ---------------------------------------------------------------------------
// Manifest validation
// ---------------------------------------------------------------------------

function isNonEmptyString(v) {
  return typeof v === 'string' && !!v.trim();
}

function isIsoTimestamp(v) {
  return isNonEmptyString(v) && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(v) && !Number.isNaN(Date.parse(v));
}

/** Validates one task body; returns an array of error strings (empty = valid). */
function validateTaskBody(t, label) {
  const errors = [];
  const at = `${label} '${t.id}'`;
  if (!isNonEmptyString(t.repo)) errors.push(`${at}: missing repo`);
  const kind = t.source && t.source.kind;
  if (!SOURCE_KINDS.includes(kind)) errors.push(`${at}: source.kind must be one of ${SOURCE_KINDS.join('|')}`);
  if (!isNonEmptyString(t.source && t.source.origin)) errors.push(`${at}: missing source.origin (provenance required)`);
  if (!LANGUAGES.includes(t.language)) errors.push(`${at}: language must be one of ${LANGUAGES.join('|')}`);
  if (!Array.isArray(t.os) || t.os.length === 0 || !t.os.every((o) => OS_ENUM.includes(o))) {
    errors.push(`${at}: os must be a non-empty array of ${OS_ENUM.join('|')}`);
  }
  if (!Number.isInteger(t.difficulty) || t.difficulty < 1 || t.difficulty > 5) {
    errors.push(`${at}: difficulty must be an integer 1-5`);
  }
  if (!isNonEmptyString(t.prompt) && !isNonEmptyString(t.taskDir)) errors.push(`${at}: missing prompt or taskDir`);
  const pass = t.tests && t.tests.pass;
  if (!isNonEmptyString(pass)) errors.push(`${at}: missing tests.pass command`);
  if (t.timeoutMs !== undefined && (!Number.isFinite(t.timeoutMs) || t.timeoutMs <= 0)) {
    errors.push(`${at}: timeoutMs must be a positive number`);
  }
  return errors;
}

/**
 * Validates a v1 manifest: envelope fields (manifestId, schemaVersion,
 * frozenAt, sourceRegistry, generator) plus every task body. Collects ALL
 * problems instead of failing on the first, so a 1,000-task manifest can be
 * repaired in one pass. Returns {ok, tasks, errors}; tasks echoes the input
 * (shallow copies) whether or not validation passed.
 */
function validateManifest(manifest) {
  const errors = [];
  const tasks = [];
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    return { ok: false, tasks, errors: ['manifest must be an object'] };
  }
  if (!isNonEmptyString(manifest.manifestId)) errors.push('manifest.manifestId missing');
  if (manifest.schemaVersion !== SCHEMA_VERSION) errors.push(`manifest.schemaVersion must be '${SCHEMA_VERSION}'`);
  if (!isIsoTimestamp(manifest.frozenAt)) errors.push('manifest.frozenAt must be an ISO timestamp');
  const sr = manifest.sourceRegistry;
  if (!sr || typeof sr !== 'object' || Array.isArray(sr)) {
    errors.push('manifest.sourceRegistry must be an object');
  } else {
    for (const key of ['name', 'url', 'pinnedRef']) {
      if (!isNonEmptyString(sr[key])) errors.push(`manifest.sourceRegistry.${key} missing`);
    }
  }
  if (!isNonEmptyString(manifest.generator)) errors.push('manifest.generator missing');
  if (!Array.isArray(manifest.tasks)) {
    errors.push('manifest.tasks must be an array');
    return { ok: false, tasks, errors };
  }
  const seen = new Set();
  manifest.tasks.forEach((t, i) => {
    const label = `tasks[${i}]`;
    if (!t || typeof t !== 'object' || Array.isArray(t)) {
      errors.push(`${label}: not an object`);
      return;
    }
    if (!isNonEmptyString(t.id)) {
      errors.push(`${label}: missing id`);
      return;
    }
    if (seen.has(t.id)) {
      errors.push(`${label}: duplicate id '${t.id}'`);
      return;
    }
    seen.add(t.id);
    errors.push(...validateTaskBody(t, label));
    tasks.push({ ...t });
  });
  return { ok: errors.length === 0, tasks, errors };
}

// ---------------------------------------------------------------------------
// Freezing + verification
// ---------------------------------------------------------------------------

/**
 * Freezes a manifest deterministically: the bundle hash covers the whole
 * canonicalized manifest (envelope + tasks, minus any previously attached
 * freeze fields), taskHashes covers each task alone so drift can be localized
 * later. Same manifest in, same hashes out — frozenAt comes from the manifest,
 * never from the clock.
 */
function freezeManifest(manifest) {
  const stripped = {};
  for (const k of Object.keys(manifest).sort()) {
    if (k === 'bundleHash' || k === 'taskHashes') continue;
    stripped[k] = manifest[k];
  }
  const taskHashes = {};
  for (const t of manifest.tasks || []) taskHashes[t.id] = sha256(canonicalizeTask(t));
  return {
    bundleHash: sha256(JSON.stringify(canonicalizeValue(stripped))),
    taskHashes,
    frozenAt: manifest.frozenAt ?? null,
  };
}

/**
 * Recomputes hashes and compares. `expectedBundleHash` may be the bare hash
 * string or a full freeze record ({bundleHash, taskHashes}); with task hashes
 * present, driftedTaskIds names exactly which tasks changed (including newly
 * added ones). Without them, a mismatch can only say THAT the manifest moved,
 * not WHERE — driftedTaskIds stays empty and ok:false is the whole truth.
 */
function verifyFrozen(manifest, expectedBundleHash) {
  const expected = typeof expectedBundleHash === 'string'
    ? { bundleHash: expectedBundleHash, taskHashes: null }
    : expectedBundleHash || {};
  const fresh = freezeManifest(manifest);
  const ok = fresh.bundleHash === expected.bundleHash;
  const driftedTaskIds = [];
  if (!ok && expected.taskHashes) {
    for (const [id, hash] of Object.entries(expected.taskHashes)) {
      if (fresh.taskHashes[id] !== hash) driftedTaskIds.push(id);
    }
    for (const id of Object.keys(fresh.taskHashes)) {
      if (!(id in expected.taskHashes)) driftedTaskIds.push(id);
    }
    driftedTaskIds.sort();
  }
  return { ok, driftedTaskIds };
}

// ---------------------------------------------------------------------------
// Importers — third-party corpora in, schema-conformant tasks out
// ---------------------------------------------------------------------------

function languageFromRepo(repo) {
  const name = String(repo || '').toLowerCase().replace(/\.git$/, '');
  for (const ext of ['js', 'ts', 'py', 'rs', 'go', 'java', 'kt', 'c', 'cpp', 'rb']) {
    if (name.endsWith(`.${ext}`)) return ext;
  }
  return 'other';
}

function parseJsonlLines(text) {
  return String(text == null ? '' : text).split(/\r?\n/).map((l) => l.trim());
}

/**
 * SWE-bench-style JSONL: {instance_id, repo, base_commit, problem_statement,
 * test_patch?}. Provenance is never fabricated upward — kind is 'independent'
 * only when the source line itself carried an origin URL; otherwise the task
 * stays 'internal-sample' with a derived GitHub provenance string. Bad lines
 * become errors[], never exceptions.
 */
function importSwebenchJsonl(text) {
  const tasks = [];
  const errors = [];
  parseJsonlLines(text).forEach((line, idx) => {
    if (!line) return;
    const lineNo = idx + 1;
    let rec;
    try { rec = JSON.parse(line); } catch (e) {
      errors.push({ line: lineNo, error: `invalid JSON: ${e.message}` });
      return;
    }
    for (const key of ['instance_id', 'repo', 'base_commit', 'problem_statement']) {
      if (!isNonEmptyString(rec[key])) {
        errors.push({ line: lineNo, error: `missing ${key}` });
      }
    }
    if (errors.some((e) => e.line === lineNo)) return;
    const originUrl = isNonEmptyString(rec.url) ? rec.url : (isNonEmptyString(rec.origin) ? rec.origin : null);
    const language = languageFromRepo(rec.repo);
    tasks.push({
      id: rec.instance_id,
      source: {
        kind: originUrl ? 'independent' : 'internal-sample',
        origin: originUrl || `https://github.com/${rec.repo}/commit/${rec.base_commit}`,
      },
      repo: rec.repo,
      language,
      os: ['linux'],
      difficulty: 3,
      prompt: rec.problem_statement,
      tests: { pass: TEST_PASS_PLACEHOLDERS[language] },
      baseCommit: rec.base_commit,
      ...(isNonEmptyString(rec.test_patch) ? { testPatch: rec.test_patch } : {}),
    });
  });
  return { tasks, errors };
}

/**
 * Generic JSONL importer driven by a caller-supplied mapper. The mapper is
 * validated up front (must be a function) and per-row: a mapper that throws or
 * produces a task failing schema validation contributes an error row instead
 * of poisoning the batch. Without a mapper, a conservative default maps
 * {id, prompt|taskDir, language, repo?, os?, difficulty?, tests.pass|tests}.
 */
function defaultGenericMapper(rec) {
  const passCmd = (rec.tests && rec.tests.pass) || (typeof rec.tests === 'string' ? rec.tests : null);
  return {
    id: rec.id,
    source: {
      kind: isNonEmptyString(rec.url) || isNonEmptyString(rec.origin) ? 'independent' : 'internal-sample',
      origin: rec.origin || rec.url || `generic://local-import/${rec.id}`,
    },
    ...(isNonEmptyString(rec.repo) ? { repo: rec.repo } : { repo: 'unknown/unknown' }),
    language: rec.language,
    os: Array.isArray(rec.os) ? rec.os : ['linux'],
    difficulty: rec.difficulty !== undefined ? rec.difficulty : 3,
    ...(isNonEmptyString(rec.prompt) ? { prompt: rec.prompt } : { taskDir: rec.taskDir }),
    tests: { pass: passCmd },
  };
}

function importGenericJsonl(text, mapper = defaultGenericMapper) {
  if (typeof mapper !== 'function') throw new TypeError('mapper must be a function');
  const tasks = [];
  const errors = [];
  parseJsonlLines(text).forEach((line, idx) => {
    if (!line) return;
    const lineNo = idx + 1;
    let rec;
    try { rec = JSON.parse(line); } catch (e) {
      errors.push({ line: lineNo, error: `invalid JSON: ${e.message}` });
      return;
    }
    let task;
    try { task = mapper(rec); } catch (e) {
      errors.push({ line: lineNo, error: `mapper threw: ${e.message}` });
      return;
    }
    if (!task || typeof task !== 'object') {
      errors.push({ line: lineNo, error: 'mapper returned nothing usable' });
      return;
    }
    if (!isNonEmptyString(task.id)) {
      errors.push({ line: lineNo, error: 'mapped task missing id' });
      return;
    }
    const rowErrors = validateTaskBody(task, `line ${lineNo}`);
    if (rowErrors.length) {
      errors.push({ line: lineNo, error: rowErrors.join('; ') });
      return;
    }
    tasks.push(task);
  });
  return { tasks, errors };
}

// ---------------------------------------------------------------------------
// Sampling + coverage
// ---------------------------------------------------------------------------

/**
 * Seeded stratified sample balancing language x difficulty. Strata are
 * round-robinned in seeded-shuffled order, so a heavily skewed pool still
 * contributes its minority strata proportionally-per-round rather than being
 * drowned out. Deterministic under (tasks, n, seed); input never mutated.
 */
function sampleStratified(tasks, n, seed = 42) {
  const strata = new Map();
  for (const t of tasks) {
    const key = `${t.language}|${t.difficulty}`;
    if (!strata.has(key)) strata.set(key, []);
    strata.get(key).push(t);
  }
  const sortedKeys = [...strata.keys()].sort();
  sortedKeys.forEach((key, i) => {
    strata.set(key, shuffleWithSeed(strata.get(key), seed + i + 1).order);
  });
  const strataOrder = shuffleWithSeed(sortedKeys, seed).order;
  const target = Math.min(n, tasks.length);
  const picked = [];
  const cursors = new Map(sortedKeys.map((k) => [k, 0]));
  while (picked.length < target) {
    let progressed = false;
    for (const key of strataOrder) {
      if (picked.length >= target) break;
      const members = strata.get(key);
      const cursor = cursors.get(key);
      if (cursor < members.length) {
        picked.push(members[cursor]);
        cursors.set(key, cursor + 1);
        progressed = true;
      }
    }
    if (!progressed) break;
  }
  return picked;
}

/** Snapshot of pool composition; enums are zero-filled for stable diffs. */
function coverageMatrix(tasks) {
  const byLanguage = Object.fromEntries(LANGUAGES.map((l) => [l, 0]));
  const byOs = Object.fromEntries(OS_ENUM.map((o) => [o, 0]));
  const bySourceKind = Object.fromEntries(SOURCE_KINDS.map((k) => [k, 0]));
  const byDifficulty = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
  for (const t of tasks) {
    if (byLanguage[t.language] !== undefined) byLanguage[t.language] += 1;
    for (const o of Array.isArray(t.os) ? t.os : []) if (byOs[o] !== undefined) byOs[o] += 1;
    if (bySourceKind[t.source && t.source.kind] !== undefined) bySourceKind[t.source.kind] += 1;
    if (byDifficulty[t.difficulty] !== undefined) byDifficulty[t.difficulty] += 1;
  }
  return { total: tasks.length, byLanguage, byOs, bySourceKind, byDifficulty };
}

// ---------------------------------------------------------------------------
// Synthetic sample generator
// ---------------------------------------------------------------------------

/**
 * Deterministic synthetic tasks spanning every language x difficulty x OS
 * combination. Whole coverage "cubes" are generated and each cube shuffled
 * under the seed BEFORE concatenation, so any prefix of the result that
 * includes one full cube (n >= 165) provably spans all 11 languages, all 5
 * difficulties and all 3 operating systems. Marked 'internal-sample' at the
 * slimout:// origin: synthetic tasks can exercise the harness but can never be
 * described as external evidence.
 */
function generateSampleTasks(n = 1200, seed = 42) {
  const difficulties = [1, 2, 3, 4, 5];
  const combosPerCube = LANGUAGES.length * difficulties.length * OS_ENUM.length;
  const cubes = Math.ceil(Math.max(0, n) / combosPerCube);
  const verbs = ['fix', 'refactor', 'extend', 'optimize', 'harden', 'document', 'port', 'debug'];
  const nouns = ['parser', 'cache', 'retry loop', 'serializer', 'config loader', 'rate limiter', 'diff view', 'queue'];
  const tasks = [];
  for (let c = 0; c < cubes; c += 1) {
    const cube = [];
    for (const language of LANGUAGES) {
      for (const difficulty of difficulties) {
        for (const os of OS_ENUM) {
          const seq = tasks.length + cube.length;
          const verb = verbs[seq % verbs.length];
          const noun = nouns[Math.floor(seq / verbs.length) % nouns.length];
          cube.push({
            id: `sample-${String(seq + 1).padStart(5, '0')}`,
            source: { kind: 'internal-sample', origin: SAMPLE_ORIGIN },
            repo: `slimout-sample/${language}-repo`,
            language,
            os: [os],
            difficulty,
            prompt: `${verb} the ${noun} in this ${language} project (edge case ${seq + 1}); all tests must pass.`,
            tests: { pass: TEST_PASS_PLACEHOLDERS[language] },
            timeoutMs: 600_000,
          });
        }
      }
    }
    tasks.push(...shuffleWithSeed(cube, seed + c + 1).order);
  }
  return tasks.slice(0, Math.max(0, n));
}

module.exports = {
  SCHEMA_VERSION,
  SOURCE_KINDS,
  OS_ENUM,
  LANGUAGES,
  SAMPLE_ORIGIN,
  TEST_PASS_PLACEHOLDERS,
  canonicalizeValue,
  canonicalizeTask,
  sha256,
  validateManifest,
  freezeManifest,
  verifyFrozen,
  importSwebenchJsonl,
  importGenericJsonl,
  sampleStratified,
  coverageMatrix,
  generateSampleTasks,
};
