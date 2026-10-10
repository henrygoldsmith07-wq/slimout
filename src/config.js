'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');

const VALID_LEVELS = ['conservative', 'balanced', 'aggressive', 'adaptive', 'safe', 'maximum'];

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizePreservationFlags(flags) {
  const raw = flags == null ? 'i' : String(flags);
  return [...new Set(raw.replace(/[gy]/g, '').split(''))].join('');
}

function preservationRegexError(rule) {
  if (!isPlainObject(rule) || typeof rule.pattern !== 'string') return null;
  if (rule.flags != null && typeof rule.flags !== 'string') return null;
  try {
    new RegExp(rule.pattern, normalizePreservationFlags(rule.flags));
    return null;
  } catch (e) {
    return String((e && e.message) || e);
  }
}

function validateConfigObject(value) {
  const errors = [];
  if (!isPlainObject(value)) return ['config root must be an object'];

  const finite = (v) => typeof v === 'number' && Number.isFinite(v);
  const positive = (v) => finite(v) && v > 0;
  const nonNegative = (v) => finite(v) && v >= 0;
  const bool = (v) => typeof v === 'boolean';
  const nullableString = (v) => v == null || typeof v === 'string';

  if (value.aggressiveness != null && !VALID_LEVELS.includes(value.aggressiveness)) {
    errors.push(`aggressiveness must be one of: ${VALID_LEVELS.join(', ')}`);
  }
  if (value.redact != null && !bool(value.redact)) errors.push('redact must be boolean');
  if (value.contextWindow != null && (!finite(value.contextWindow) || value.contextWindow < 0 || value.contextWindow > 10)) {
    errors.push('contextWindow must be a number from 0 to 10');
  }
  if (value.dedupAcrossCommands != null && !bool(value.dedupAcrossCommands)) {
    errors.push('dedupAcrossCommands must be boolean');
  }
  if (value.preset != null && !nullableString(value.preset)) errors.push('preset must be a string or null');

  if (value.truncate != null) {
    if (!isPlainObject(value.truncate)) errors.push('truncate must be an object');
    else {
      if (value.truncate.headLines != null && !nonNegative(value.truncate.headLines)) errors.push('truncate.headLines must be >= 0');
      if (value.truncate.tailLines != null && !nonNegative(value.truncate.tailLines)) errors.push('truncate.tailLines must be >= 0');
      if (value.truncate.maxChars != null && !positive(value.truncate.maxChars)) errors.push('truncate.maxChars must be > 0');
    }
  }

  if (value.parsers != null) {
    if (!isPlainObject(value.parsers)) errors.push('parsers must be an object');
    else {
      for (const [name, cfg] of Object.entries(value.parsers)) {
        if (!isPlainObject(cfg)) {
          errors.push(`parsers.${name} must be an object`);
          continue;
        }
        if (cfg.maxLines != null && !positive(cfg.maxLines)) errors.push(`parsers.${name}.maxLines must be > 0`);
      }
    }
  }

  if (value.structural != null) {
    if (!isPlainObject(value.structural)) errors.push('structural must be an object');
    else {
      for (const [name, enabled] of Object.entries(value.structural)) {
        if (!bool(enabled)) errors.push(`structural.${name} must be boolean`);
      }
    }
  }

  if (value.rawFallback != null) {
    if (!isPlainObject(value.rawFallback)) errors.push('rawFallback must be an object');
    else {
      if (value.rawFallback.enabled != null && !bool(value.rawFallback.enabled)) errors.push('rawFallback.enabled must be boolean');
      if (value.rawFallback.maxRawChars != null && !nonNegative(value.rawFallback.maxRawChars)) errors.push('rawFallback.maxRawChars must be >= 0');
      if (value.rawFallback.minConfidence != null && (!finite(value.rawFallback.minConfidence) || value.rawFallback.minConfidence < 0 || value.rawFallback.minConfidence > 1)) {
        errors.push('rawFallback.minConfidence must be between 0 and 1');
      }
      if (value.rawFallback.minReductionPct != null && (!finite(value.rawFallback.minReductionPct) || value.rawFallback.minReductionPct < 0 || value.rawFallback.minReductionPct > 100)) {
        errors.push('rawFallback.minReductionPct must be between 0 and 100');
      }
    }
  }

  if (value.classifierDev != null) {
    if (!isPlainObject(value.classifierDev)) errors.push('classifierDev must be an object');
    else {
      if (value.classifierDev.enabled != null && !bool(value.classifierDev.enabled)) errors.push('classifierDev.enabled must be boolean');
      if (value.classifierDev.endpoint != null && !nullableString(value.classifierDev.endpoint)) errors.push('classifierDev.endpoint must be a string or null');
      if (value.classifierDev.apiKey != null && !nullableString(value.classifierDev.apiKey)) errors.push('classifierDev.apiKey must be a string or null');
      if (value.classifierDev.timeoutMs != null && !positive(value.classifierDev.timeoutMs)) errors.push('classifierDev.timeoutMs must be > 0');
    }
  }

  if (value.otel != null) {
    if (!isPlainObject(value.otel)) errors.push('otel must be an object');
    else {
      if (value.otel.enabled != null && !bool(value.otel.enabled)) errors.push('otel.enabled must be boolean');
      if (value.otel.file != null && !nullableString(value.otel.file)) errors.push('otel.file must be a string or null');
    }
  }

  if (value.plugins != null && (!Array.isArray(value.plugins) || value.plugins.some((p) => typeof p !== 'string'))) {
    errors.push('plugins must be an array of strings');
  }
  if (value.preservation != null) {
    if (!Array.isArray(value.preservation)) errors.push('preservation must be an array');
    else {
      value.preservation.forEach((rule, i) => {
        if (!isPlainObject(rule) || typeof rule.pattern !== 'string') errors.push(`preservation[${i}].pattern must be a string`);
        else {
          if (rule.flags != null && typeof rule.flags !== 'string') errors.push(`preservation[${i}].flags must be a string`);
          if (rule.reason != null && typeof rule.reason !== 'string') errors.push(`preservation[${i}].reason must be a string`);
          if (rule.keep != null && !bool(rule.keep)) errors.push(`preservation[${i}].keep must be boolean`);
          const regexError = preservationRegexError(rule);
          if (regexError) errors.push(`preservation[${i}] invalid regex: ${regexError}`);
        }
      });
    }
  }
  return errors;
}

function sanitizeConfigObject(value) {
  if (!isPlainObject(value)) return {};
  const out = { ...value };
  const finite = (v) => typeof v === 'number' && Number.isFinite(v);
  const bool = (v) => typeof v === 'boolean';
  const validNullableString = (v) => v == null || typeof v === 'string';

  if (out.aggressiveness != null && !VALID_LEVELS.includes(out.aggressiveness)) delete out.aggressiveness;
  if (out.redact != null && !bool(out.redact)) delete out.redact;
  if (out.contextWindow != null && (!finite(out.contextWindow) || out.contextWindow < 0 || out.contextWindow > 10)) delete out.contextWindow;
  if (out.dedupAcrossCommands != null && !bool(out.dedupAcrossCommands)) delete out.dedupAcrossCommands;
  if (out.preset != null && !validNullableString(out.preset)) delete out.preset;

  // Context policies: an array of { match, action, reason? }. Malformed entries
  // are dropped here rather than at evaluation time, so a typo in one rule
  // cannot disable the others.
  if (out.policies != null) {
    if (!Array.isArray(out.policies)) delete out.policies;
    else {
      const { normalizePolicies } = require('./context/policy');
      const clean = normalizePolicies(out.policies).map((p) => (
        p.reason ? { match: p.match, action: p.action, reason: p.reason } : { match: p.match, action: p.action }
      ));
      if (clean.length) out.policies = clean;
      else delete out.policies;
    }
  }

  if (out.truncate != null) {
    if (!isPlainObject(out.truncate)) delete out.truncate;
    else {
      out.truncate = { ...out.truncate };
      if (out.truncate.headLines != null && (!finite(out.truncate.headLines) || out.truncate.headLines < 0)) delete out.truncate.headLines;
      if (out.truncate.tailLines != null && (!finite(out.truncate.tailLines) || out.truncate.tailLines < 0)) delete out.truncate.tailLines;
      if (out.truncate.maxChars != null && (!finite(out.truncate.maxChars) || out.truncate.maxChars <= 0)) delete out.truncate.maxChars;
    }
  }

  if (out.parsers != null) {
    if (!isPlainObject(out.parsers)) delete out.parsers;
    else {
      out.parsers = { ...out.parsers };
      for (const [name, cfg] of Object.entries(out.parsers)) {
        if (!isPlainObject(cfg)) { delete out.parsers[name]; continue; }
        const next = { ...cfg };
        if (next.maxLines != null && (!finite(next.maxLines) || next.maxLines <= 0)) delete next.maxLines;
        out.parsers[name] = next;
      }
    }
  }

  if (out.structural != null) {
    if (!isPlainObject(out.structural)) delete out.structural;
    else out.structural = Object.fromEntries(Object.entries(out.structural).filter(([, v]) => bool(v)));
  }

  if (out.rawFallback != null) {
    if (!isPlainObject(out.rawFallback)) delete out.rawFallback;
    else {
      out.rawFallback = { ...out.rawFallback };
      if (out.rawFallback.enabled != null && !bool(out.rawFallback.enabled)) delete out.rawFallback.enabled;
      if (out.rawFallback.maxRawChars != null && (!finite(out.rawFallback.maxRawChars) || out.rawFallback.maxRawChars < 0)) delete out.rawFallback.maxRawChars;
      if (out.rawFallback.minConfidence != null && (!finite(out.rawFallback.minConfidence) || out.rawFallback.minConfidence < 0 || out.rawFallback.minConfidence > 1)) delete out.rawFallback.minConfidence;
      if (out.rawFallback.minReductionPct != null && (!finite(out.rawFallback.minReductionPct) || out.rawFallback.minReductionPct < 0 || out.rawFallback.minReductionPct > 100)) delete out.rawFallback.minReductionPct;
    }
  }

  if (out.classifierDev != null) {
    if (!isPlainObject(out.classifierDev)) delete out.classifierDev;
    else {
      out.classifierDev = { ...out.classifierDev };
      if (out.classifierDev.enabled != null && !bool(out.classifierDev.enabled)) delete out.classifierDev.enabled;
      if (out.classifierDev.endpoint != null && !validNullableString(out.classifierDev.endpoint)) delete out.classifierDev.endpoint;
      if (out.classifierDev.apiKey != null && !validNullableString(out.classifierDev.apiKey)) delete out.classifierDev.apiKey;
      if (out.classifierDev.timeoutMs != null && (!finite(out.classifierDev.timeoutMs) || out.classifierDev.timeoutMs <= 0)) delete out.classifierDev.timeoutMs;
    }
  }

  if (out.otel != null) {
    if (!isPlainObject(out.otel)) delete out.otel;
    else {
      out.otel = { ...out.otel };
      if (out.otel.enabled != null && !bool(out.otel.enabled)) delete out.otel.enabled;
      if (out.otel.file != null && !validNullableString(out.otel.file)) delete out.otel.file;
    }
  }

  if (out.plugins != null && (!Array.isArray(out.plugins) || out.plugins.some((p) => typeof p !== 'string'))) delete out.plugins;
  if (out.preservation != null) {
    if (!Array.isArray(out.preservation)) delete out.preservation;
    else out.preservation = out.preservation.filter((rule) =>
      isPlainObject(rule)
      && typeof rule.pattern === 'string'
      && (rule.flags == null || typeof rule.flags === 'string')
      && (rule.reason == null || typeof rule.reason === 'string')
      && (rule.keep == null || bool(rule.keep))
      && !preservationRegexError(rule)
    );
  }
  return out;
}
function canonicalLevel(level) {
  if (level === 'safe') return 'conservative';
  if (level === 'maximum') return 'aggressive';
  return level;
}

function applyLevelPolicy(config, level) {
  const canon = canonicalLevel(level);
  const out = {
    ...config,
    aggressiveness: canon,
    truncate: { ...(config.truncate || {}) },
    parsers: Object.fromEntries(
      Object.entries(config.parsers || {}).map(([name, cfg]) => [name, { ...(cfg || {}) }])
    ),
  };

  if (canon === 'conservative') {
    out.truncate.headLines = Math.max(Number(out.truncate.headLines) || 0, 30);
    out.truncate.tailLines = Math.max(Number(out.truncate.tailLines) || 0, 10);
    for (const cfg of Object.values(out.parsers)) {
      cfg.maxLines = Math.max(Number(cfg.maxLines) || 0, 80);
    }
  } else if (canon === 'aggressive') {
    const head = Number(out.truncate.headLines);
    const tail = Number(out.truncate.tailLines);
    out.truncate.headLines = Number.isFinite(head) ? Math.min(head, 12) : 12;
    out.truncate.tailLines = Number.isFinite(tail) ? Math.min(tail, 3) : 3;
    for (const cfg of Object.values(out.parsers)) {
      const max = Number(cfg.maxLines);
      cfg.maxLines = Number.isFinite(max) ? Math.min(max, 25) : 25;
    }
  }
  return out;
}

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
    dotnet: { maxLines: 60 },
    javac: { maxLines: 60 },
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
  // classifier.dev — OPTIONAL network classification fallback for
  // unrecognized output only. Repository config may supply connection
  // settings, but outbound use requires SLIMOUT_CLASSIFIER_DEV=1.
  classifierDev: { enabled: false, endpoint: null, apiKey: null, timeoutMs: 2000 },
  contextWindow: 2,
  dedupAcrossCommands: false,
  // Declarative per-artifact rules. Empty by default: a policy is opt-in, and
  // an empty list must behave exactly as if the feature did not exist.
  policies: [],
  otel: { enabled: false, file: null },
  preset: null,
  plugins: [],
  preservation: [],
};

function findConfig(cwd) {
  let search = cwd;
  while (true) {
    const cand = path.join(search, '.slimout', 'config.json');
    if (fs.existsSync(cand)) return cand;
    const cand2 = path.join(search, '.slimoutrc.json');
    if (fs.existsSync(cand2)) return cand2;
    // Legacy locations (pre-rename): still honored read-only so an existing
    // setup keeps working until `slimout init` writes the new one.
    const legacy1 = path.join(search, '.rtk', 'config.json');
    if (fs.existsSync(legacy1)) return legacy1;
    const legacy2 = path.join(search, '.rtkrc.json');
    if (fs.existsSync(legacy2)) return legacy2;
    const parent = path.dirname(search);
    if (parent === search) break;
    search = parent;
  }
  // Global fallback: ~/.config/slimout/config.json and ~/.slimoutrc.json
  try {
    const home = os.homedir();
    const g1 = path.join(home, '.config', 'slimout', 'config.json');
    if (fs.existsSync(g1)) return g1;
    const g2 = path.join(home, '.slimoutrc.json');
    if (fs.existsSync(g2)) return g2;
    const lg1 = path.join(home, '.config', 'rtk', 'config.json');
    if (fs.existsSync(lg1)) return lg1;
    const lg2 = path.join(home, '.rtkrc.json');
    if (fs.existsSync(lg2)) return lg2;
  } catch {}
  return null;
}

function globalConfigPath() {
  try { return path.join(os.homedir(), '.config', 'slimout', 'config.json'); } catch { return null; }
}

// Env reads prefer the SLIMOUT_* names; RTK_* kept as a deprecated alias so
// existing shell profiles and CI keep working across the rename.
function envFirst(newName, oldName) {
  return process.env[newName] != null ? process.env[newName] : process.env[oldName];
}

function loadConfig(cwd, options = {}) {
  const cfgPath = findConfig(cwd);
  let user = {};
  if (cfgPath) {
    try {
      user = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      const errors = validateConfigObject(user);
      if (errors.length) {
        console.error(`[slimout] warning: ignoring invalid config value(s) in ${cfgPath}: ${errors.join('; ')}`);
        user = sanitizeConfigObject(user);
      }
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
      dotnet: { ...DEFAULTS.parsers.dotnet, ...((user.parsers && user.parsers.dotnet) || {}) },
      javac: { ...DEFAULTS.parsers.javac, ...((user.parsers && user.parsers.javac) || {}) },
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
  merged.aggressiveness = canonicalLevel(merged.aggressiveness);
  if (typeof merged.contextWindow !== 'number' || isNaN(merged.contextWindow)) merged.contextWindow = 2;
  merged.contextWindow = Math.max(0, Math.min(10, Math.round(merged.contextWindow)));

  // Most callers want a ready-to-run config. CLI/API paths that still need to
  // apply a flag or preset can request the un-tiered merged config and apply
  // the final policy exactly once after precedence is resolved.
  const config = options.applyLevel === false
    ? merged
    : applyLevelPolicy(merged, merged.aggressiveness);
  return { config, path: cfgPath };
}

module.exports = {
  loadConfig,
  DEFAULTS,
  VALID_LEVELS,
  findConfig,
  globalConfigPath,
  validateConfigObject,
  sanitizeConfigObject,
  normalizePreservationFlags,
  preservationRegexError,
  canonicalLevel,
  applyLevelPolicy,
};
