'use strict';

/**
 * SLIMOUT policy resolution — the ONE place that answers "how hard should we
 * compress, and under which settings?".
 *
 * Every entry point (CLI, public API, MCP server, hooks) resolves policy through
 * `resolvePolicy` so the same project config produces the same effective
 * behaviour regardless of how Slimout was invoked. Before this module existed
 * the logic was duplicated and had already drifted:
 *
 *   - src/api.js hardcoded `opts.level || 'balanced'`, so an MCP/API caller that
 *     did not explicitly pass a level silently got *balanced* even when the
 *     project config asked for `adaptive` (the documented default).
 *   - src/cli.js had its own LEVEL_ALIAS table and applied truncate/parser caps
 *     from the level in a different order than config.js.
 *   - presets were applied in the CLI but ignored by the API entirely.
 *
 * Precedence, highest wins:
 *   1. explicit invocation override (--level / opts.level)
 *   2. environment variable (SLIMOUT_* then deprecated RTK_*)
 *   3. project configuration (.slimout/config.json walking up from cwd)
 *   4. global configuration (~/.config/slimout/config.json)
 *   5. documented default (config.js DEFAULTS — aggressiveness 'adaptive')
 *
 * Layers 2-5 are already folded together by config.loadConfig, which applies
 * env over the merged file layers, so this module consumes the folded value and
 * only has to decide what the explicit override does to it.
 */

// User-facing tier names are risk levels, not sizes. They map onto the three
// concrete internal rungs the adaptive ladder walks.
const LEVEL_ALIAS = { safe: 'conservative', maximum: 'aggressive' };
const DISPLAY_LEVEL = { conservative: 'safe', aggressive: 'maximum' };

// Internal rungs, strongest compression last.
const CANONICAL_LEVELS = ['conservative', 'balanced', 'aggressive'];

/** True when `level` is a real compression rung (not 'adaptive', not junk). */
function isCanonicalLevel(level) {
  return CANONICAL_LEVELS.indexOf(level) !== -1;
}

/** User-facing tier name for an internal rung. */
function displayLevel(level) {
  return DISPLAY_LEVEL[level] || level;
}

/** Internal rung for any accepted level spelling (tier name or legacy name). */
function canonicalLevel(level) {
  if (typeof level !== 'string') return null;
  const v = level.trim().toLowerCase();
  const canon = LEVEL_ALIAS[v] || v;
  return isCanonicalLevel(canon) ? canon : null;
}

/**
 * Resolve the effective policy for one compression call.
 *
 * @param {object} opts
 *   config        resolved config object (from config.loadConfig) — supplies the
 *                 env/project/global/default layers already folded together
 *   level         explicit invocation override (tier or legacy spelling)
 *   adaptive      force adaptive mode on/off regardless of config
 *   contextWindow explicit override
 *   presetName    explicit preset name
 * @returns {{ level, isAdaptive, displayLevel, contextWindow, preset, config, sources }}
 */
function resolvePolicy(opts = {}) {
  const config = opts.config || {};

  // Precedence 1: explicit invocation override. Anything unrecognised is
  // ignored rather than throwing, so a bad flag degrades to configured
  // behaviour instead of failing the wrapped command.
  const explicit = canonicalLevel(opts.level);
  // Precedence 2-5: env, project, global, default — folded by loadConfig.
  const configured = canonicalLevel(config.aggressiveness);
  const level = explicit || configured || 'balanced';

  // Preset resolution: explicit > env > config. A preset only re-tunes the
  // config when the caller did not pin a level explicitly; --level always wins.
  const presetName = opts.presetName || config.preset || null;
  let preset = null;
  let effectiveConfig = config;
  if (presetName) {
    try {
      const { resolvePreset, applyPreset } = require('./presets');
      preset = resolvePreset(presetName, null, null);
      if (preset && !explicit) effectiveConfig = applyPreset(config, preset);
    } catch { /* presets are optional */ }
  }

  const finalLevel = explicit
    || canonicalLevel(effectiveConfig.aggressiveness)
    || level;

  // Adaptive is the default posture, but an explicitly named rung disables it —
  // "I asked for Safe" must not be silently overridden by the ladder.
  const isAdaptive = opts.adaptive === true
    || (opts.adaptive !== false && !explicit && effectiveConfig.aggressiveness === 'adaptive');

  let contextWindow = opts.contextWindow;
  if (contextWindow == null || isNaN(contextWindow)) contextWindow = effectiveConfig.contextWindow;
  if (typeof contextWindow !== 'number' || !isFinite(contextWindow)) contextWindow = 2;
  contextWindow = Math.max(0, Math.min(10, Math.round(contextWindow)));

  return {
    level: finalLevel,
    isAdaptive,
    displayLevel: displayLevel(finalLevel),
    contextWindow,
    preset: preset ? preset.name : null,
    config: effectiveConfig,
    sources: {
      level: explicit ? 'invocation' : (configured ? 'config' : 'default'),
      adaptive: isAdaptive ? 'adaptive' : 'fixed',
    },
  };
}

module.exports = {
  LEVEL_ALIAS,
  DISPLAY_LEVEL,
  CANONICAL_LEVELS,
  isCanonicalLevel,
  displayLevel,
  canonicalLevel,
  resolvePolicy,
};

