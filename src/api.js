'use strict';

/**
 * Stable programmatic API for embedding slimout (CI systems, agent harnesses,
 * plugins that compose rather than replace). Contract:
 *  - API_VERSION increases only on breaking changes to this module's surface.
 *  - filterOutput never throws on bad input; failures degrade to raw output.
 *
 * This module is a THIN ADAPTER over the canonical pipeline (src/pipeline.js).
 * It owns no compression logic of its own: the CLI, the MCP server and the hook
 * adapters all run the same `compress()` call, so a given project config
 * produces the same output no matter which entry point was used.
 *
 * Behaviour change in 0.4.x (bug fix, not a feature):
 *   `level` no longer silently defaults to 'balanced'. When a caller omits it,
 *   the effective value is inherited from the project/global configuration
 *   (documented default: 'adaptive'), matching the CLI. Pass `level` explicitly
 *   to pin a rung.
 */

const API_VERSION = 2;
const { compress } = require('./pipeline');

let _parsers;
function parsers() {
  if (!_parsers) _parsers = require('./parsers');
  return _parsers;
}

/**
 * Filter one output buffer.
 * @param {object} opts
 *   output        string (required)
 *   exitCode      number (default 1)
 *   argv          string[] — command argv used for tool detection
 *   cwd           string — project directory the config is resolved from
 *                  (default process.cwd())
 *   parserName    string — force a parser from PARSERS (skips detection)
 *   level         'safe'|'balanced'|'maximum' (or the legacy 'conservative'/
 *                 'aggressive' spellings) to pin a rung. Omit to inherit the
 *                 configured aggressiveness (default 'adaptive').
 *   adaptive      boolean — force adaptive mode on/off
 *   maxLines      number — per-parser cap override
 *   contextWindow number — causal-context expansion 0..10
 *   redactSecrets boolean (default true)
 *   includeTokens boolean (default true) — attach { raw, emitted } token counts.
 *                   Kept true by default for backwards compatibility; the CLI
 *                   opts out unless tokens were asked for, because the o200k
 *                   encoder is the single most expensive thing a cold process does.
 *   includeDiagnostics boolean (default false) — attach { rules,
 *                   preservationRules, rawText } for explain/debug tooling
 * @returns {{ output, parser, rawChars, emittedChars, reductionPct, level,
 *             contextWindow, preset, redactions, confidence, fallbackUsed,
 *             tokens?, meta }}
 */
function filterOutput(opts = {}) {
  let r;
  try {
    r = compress({
      output: opts.output,
      exitCode: opts.exitCode,
      argv: opts.argv || [],
      cwd: opts.cwd,
      parserName: opts.parserName,
      level: opts.level,
      adaptive: opts.adaptive,
      maxLines: opts.maxLines,
      contextWindow: opts.contextWindow,
      redactSecrets: opts.redactSecrets,
      includeTokens: opts.includeTokens !== false,
      includeConfidence: true,
      // Opt-in, and forwarded so the API stays a thin adapter over the one
      // pipeline rather than a second implementation with a smaller surface.
      includeDiagnostics: opts.includeDiagnostics === true,
    });
  } catch (e) {
    // The pipeline is written not to throw; this is the outermost net so a bug
    // here still degrades to raw output rather than failing the host program.
    const raw = typeof opts.output === 'string' ? opts.output : '';
    r = {
      output: raw,
      parser: opts.parserName || 'generic',
      rawChars: raw.length,
      emittedChars: raw.length,
      reductionPct: 0,
      level: 'unknown',
      redactions: [],
      confidence: { confidence: null, criticalCoverage: null, fieldRetention: null },
      fallbackUsed: true,
      meta: { degraded: true, failOpen: true, degradedReason: String((e && e.message) || e) },
    };
  }

  const meta = Object.assign({ apiVersion: API_VERSION }, r.meta);
  const result = {
    output: r.output,
    parser: r.parser,
    rawChars: r.rawChars,
    emittedChars: r.emittedChars,
    reductionPct: r.reductionPct,
    level: r.level,
    adaptive: r.adaptive,
    contextWindow: r.contextWindow,
    preset: r.preset,
    // Which config file actually governed this call — lets a caller verify that
    // the project config (not a global or default one) was applied.
    configPath: r.configPath,
    fallbackUsed: r.fallbackUsed,
    confidence: r.confidence,
    redactions: r.redactions || [],
    meta,
  };
  if (r.adaptiveDetail) result.adaptiveDetail = r.adaptiveDetail;
  if (r.tokens) result.tokens = r.tokens;
  // Recovery metadata: every omitted block is a resolvable reference, and the
  // recorded raw source makes it recoverable after the fact.
  result.omissions = r.omissions || [];
  result.recovery = r.recovery || null;
  // Forwarded rather than recomputed: an adapter that rebuilt the rule list
  // would be a second implementation, which is what the canonical pipeline
  // exists to eliminate.
  if (r.diagnostics) result.diagnostics = r.diagnostics;
  return result;
}

/**
 * Recoverability: the reversible half of compression. Same behaviour as the
 * `slimout expand|search|inspect` CLI commands and the MCP tools — one
 * implementation in src/recover.js, presented here for embedders.
 *
 * Every call returns a plain object with `ok: true` on success or
 * `ok: false` + `{ code, message }` on failure; none of them throw.
 */
function expandReference(ref, opts = {}) {
  const cwd = opts.cwd || process.cwd();
  return require('./recover').expand(cwd, ref, opts);
}

function searchReference(ref, needle, opts = {}) {
  const cwd = opts.cwd || process.cwd();
  return require('./recover').search(cwd, ref, needle, opts);
}

function inspectReference(ref, opts = {}) {
  const cwd = opts.cwd || process.cwd();
  return require('./recover').inspect(cwd, ref, opts);
}

function listRecoverySources(opts = {}) {
  const cwd = opts.cwd || process.cwd();
  return require('./recover').listSources(cwd);
}

module.exports = {
  API_VERSION,
  filterOutput,
  // Recoverability surface (expand/search/inspect), parity with CLI + MCP.
  expandReference,
  searchReference,
  inspectReference,
  listRecoverySources,
  // The canonical pipeline, exported so other entry points and embedders can
  // reach the full result surface without re-deriving it.
  compress,
  pickParser: (...args) => parsers().pickParser(...args),
  listParsers: () => parsers().listParsers(),
  canonicalLevel: (...args) => require('./policy').canonicalLevel(...args),
  displayLevel: (...args) => require('./policy').displayLevel(...args),
};

