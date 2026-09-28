'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');

const VALID_LEVELS = ['conservative', 'balanced', 'aggressive', 'adaptive', 'safe', 'maximum'];
const DEFAULTS = {
  aggressiveness: 'adaptive',
  redact: true,
  truncate: { headLines: 20, tailLines: 5, maxChars: 4000 },
  parsers: {
    vitest: { maxLines: 60 },
    jest: { maxLines: 60 },
    tsc: { maxLines: 40 },
    next: { maxLines: 40 },
    eslint: { maxLines: 60 },
    pytest: { maxLines: 60 },
    ruff: { maxLines: 60 },
    mypy: { maxLines: 60 },
    cargo: { maxLines: 60 },
    'go-test': { maxLines: 60 },
    gradle: { maxLines: 80 },
    maven: { maxLines: 80 },
    docker: { maxLines: 60 },
    k8s: { maxLines: 60 },
    terraform: { maxLines: 80 },
    pm: { maxLines: 60 },
    gha: { maxLines: 60 },
    git: { maxLines: 60 },
    generic: { maxLines: 40 },
  },
  structural: { json: true, diff: true, stack: true, dedup: true, ndjson: true, xml: true, sarif: true, annotations: true },
  rawFallback: { enabled: true, maxRawChars: 20000, minConfidence: 0.4, minReductionPct: 10 },
  // classifier.dev — OPTIONAL, opt-in network classification fallback for
  // unrecognized output only. Never enabled by default. Requires explicit
  // config.classifierDev.enabled=true and an endpoint.
  classifierDev: { enabled: false, endpoint: null, apiKey: null, timeoutMs: 250 },
  contextWindow: 2,
  dedupAcrossCommands: false,
  otel: { enabled: false, file: null },
  preset: null,
  plugins: [],
  preservation: [],
};

// Config files come from two very different trust domains:
//   - project  (.slimout/config.json in a repo) — travels with the code, so a
//               cloned repository controls it. Anything executable named here
//               must not run without explicit opt-in.
//   - global   (~/.config/slimout/config.json) — the user's own machine-wide
//               choice, trusted like a shell rc file.
// `findConfig` returns the scope so callers can enforce that distinction.
function findConfig(cwd) {
  let search = cwd;
  while (true) {
    const cand = path.join(search, '.slimout', 'config.json');
    if (fs.existsSync(cand)) return { path: cand, scope: 'project' };
    const cand2 = path.join(search, '.slimoutrc.json');
    if (fs.existsSync(cand2)) return { path: cand2, scope: 'project' };
    // Legacy locations (pre-rename): still honored read-only so an existing
    // setup keeps working until `slimout init` writes the new one.
    const legacy1 = path.join(search, '.rtk', 'config.json');
    if (fs.existsSync(legacy1)) return { path: legacy1, scope: 'project' };
    const legacy2 = path.join(search, '.rtkrc.json');
    if (fs.existsSync(legacy2)) return { path: legacy2, scope: 'project' };
    const parent = path.dirname(search);
    if (parent === search) break;
    search = parent;
  }
  // Global fallback: ~/.config/slimout/config.json and ~/.slimoutrc.json
  try {
    const home = os.homedir();
    const g1 = path.join(home, '.config', 'slimout', 'config.json');
    if (fs.existsSync(g1)) return { path: g1, scope: 'global' };
    const g2 = path.join(home, '.slimoutrc.json');
    if (fs.existsSync(g2)) return { path: g2, scope: 'global' };
    const lg1 = path.join(home, '.config', 'rtk', 'config.json');
    if (fs.existsSync(lg1)) return { path: lg1, scope: 'global' };
    const lg2 = path.join(home, '.rtkrc.json');
    if (fs.existsSync(lg2)) return { path: lg2, scope: 'global' };
  } catch {}
  return { path: null, scope: 'default' };
}

function globalConfigPath() {
  try { return path.join(os.homedir(), '.config', 'slimout', 'config.json'); } catch { return null; }
}

// Env reads prefer the SLIMOUT_* names; RTK_* kept as a deprecated alias so
// existing shell profiles and CI keep working across the rename.
function envFirst(newName, oldName) {
  return process.env[newName] != null ? process.env[newName] : process.env[oldName];
}

function loadConfig(cwd) {
  const found = findConfig(cwd);
  const cfgPath = found.path;
  let user = {};
  if (cfgPath) {
    try {
      user = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    } catch (e) {
      // A typo'd config silently reverting every setting is worse than an
      // honest warning — the user believes aggressive/preservation rules are active.
      console.error(`[slimout] warning: ignoring unreadable config ${cfgPath}: ${e.message}`);
      user = {};
    }
  }
  const merged = {
    ...DEFAULTS,
    ...user,
    truncate: { ...DEFAULTS.truncate, ...(user.truncate || {}) },
    parsers: {
      vitest: { ...DEFAULTS.parsers.vitest, ...((user.parsers && user.parsers.vitest) || {}) },
      jest: { ...DEFAULTS.parsers.jest, ...((user.parsers && user.parsers.jest) || {}) },
      tsc: { ...DEFAULTS.parsers.tsc, ...((user.parsers && user.parsers.tsc) || {}) },
      next: { ...DEFAULTS.parsers.next, ...((user.parsers && user.parsers.next) || {}) },
      eslint: { ...DEFAULTS.parsers.eslint, ...((user.parsers && user.parsers.eslint) || {}) },
      pytest: { ...DEFAULTS.parsers.pytest, ...((user.parsers && user.parsers.pytest) || {}) },
      ruff: { ...DEFAULTS.parsers.ruff, ...((user.parsers && user.parsers.ruff) || {}) },
      mypy: { ...DEFAULTS.parsers.mypy, ...((user.parsers && user.parsers.mypy) || {}) },
      cargo: { ...DEFAULTS.parsers.cargo, ...((user.parsers && user.parsers.cargo) || {}) },
      'go-test': { ...DEFAULTS.parsers['go-test'], ...((user.parsers && user.parsers['go-test']) || {}) },
      gradle: { ...DEFAULTS.parsers.gradle, ...((user.parsers && user.parsers.gradle) || {}) },
      maven: { ...DEFAULTS.parsers.maven, ...((user.parsers && user.parsers.maven) || {}) },
      docker: { ...DEFAULTS.parsers.docker, ...((user.parsers && user.parsers.docker) || {}) },
      k8s: { ...DEFAULTS.parsers.k8s, ...((user.parsers && user.parsers.k8s) || {}) },
      terraform: { ...DEFAULTS.parsers.terraform, ...((user.parsers && user.parsers.terraform) || {}) },
      pm: { ...DEFAULTS.parsers.pm, ...((user.parsers && user.parsers.pm) || {}) },
      gha: { ...DEFAULTS.parsers.gha, ...((user.parsers && user.parsers.gha) || {}) },
      git: { ...DEFAULTS.parsers.git, ...((user.parsers && user.parsers.git) || {}) },
      generic: { ...DEFAULTS.parsers.generic, ...((user.parsers && user.parsers.generic) || {}) },
    },
    structural: { ...DEFAULTS.structural, ...(user.structural || {}) },
    rawFallback: { ...DEFAULTS.rawFallback, ...(user.rawFallback || {}) },
    classifierDev: { ...DEFAULTS.classifierDev, ...(user.classifierDev || {}) },
    otel: { ...DEFAULTS.otel, ...(user.otel || {}) },
  };
  // Env aggressiveness override (SLIMOUT_* preferred, RTK_* deprecated alias)
  const envLevel = envFirst('SLIMOUT_AGGRESSIVENESS', 'RTK_AGGRESSIVENESS');
  if (envLevel && VALID_LEVELS.includes(envLevel)) merged.aggressiveness = envLevel;
  // Env classifier.dev opt-in (SLIMOUT_CLASSIFIER_DEV=1 enables the fallback)
  const envClassifier = envFirst('SLIMOUT_CLASSIFIER_DEV', 'RTK_CLASSIFIER_DEV');
  if (envClassifier === '1' || envClassifier === 'true') {
    merged.classifierDev = { ...merged.classifierDev, enabled: true };
  }
  // Env context window override
  const envWindow = envFirst('SLIMOUT_CONTEXT_WINDOW', 'RTK_CONTEXT_WINDOW');
  if (envWindow != null && /^\d+$/.test(String(envWindow))) merged.contextWindow = Math.max(0, Math.min(10, parseInt(envWindow, 10)));
  if (!VALID_LEVELS.includes(merged.aggressiveness)) merged.aggressiveness = 'adaptive';
  // 'adaptive' needs no static cap rewriting: the level is chosen per call by
  // src/adaptive.js from measured confidence, not fixed in config.
  if (merged.aggressiveness === 'conservative') {
    merged.truncate.headLines = Math.max(merged.truncate.headLines, 30);
    merged.truncate.tailLines = Math.max(merged.truncate.tailLines, 10);
    for (const k of Object.keys(merged.parsers)) merged.parsers[k].maxLines = Math.max(merged.parsers[k].maxLines, 80);
  } else if (merged.aggressiveness === 'aggressive') {
    merged.truncate.headLines = Math.min(merged.truncate.headLines, 12);
    merged.truncate.tailLines = Math.min(merged.truncate.tailLines, 3);
    for (const k of Object.keys(merged.parsers)) merged.parsers[k].maxLines = Math.min(merged.parsers[k].maxLines, 25);
  }
  if (typeof merged.contextWindow !== 'number' || isNaN(merged.contextWindow)) merged.contextWindow = 2;
  merged.contextWindow = Math.max(0, Math.min(10, Math.round(merged.contextWindow)));
  return { config: merged, path: cfgPath, scope: found.scope };
}

module.exports = { loadConfig, DEFAULTS, VALID_LEVELS, findConfig, globalConfigPath };
