'use strict';

/**
 * SLIMOUT policy resolution — the ONE place that answers "how hard should we
 * compress, and under which settings?".
 *
 * Every entry point (CLI, public API, MCP server, hooks) resolves policy
 * through `resolvePolicy`, so the same project config produces the same
 * effective behaviour regardless of how Slimout was invoked.
 *
 * Layering: config.js (PR #3) owns config *loading, validation and sanitization*
 * and already exports `canonicalLevel` / `applyLevelPolicy`. This module does
 * NOT re-implement the truncate/parser-cap arithmetic — it delegates to
 * applyLevelPolicy — and only adds the two things config.js does not do:
 *   1. strict canonicalisation (validate + case/trim) instead of pass-through
 *   2. one precedence decision for every entry point.
 *
 * Precedence, highest wins:
 *   1. explicit invocation override (--level / opts.level)
 *   2. environment variable (SLIMOUT_* then deprecated RTK_*)
 *   3. project configuration (.slimout/config.json walking up from cwd)
 *   4. global configuration (~/.config/slimout/config.json)
 *   5. documented default (config.js DEFAULTS — aggressiveness 'adaptive')
 *
 * Layers 2-5 are folded together by config.loadConfig, so this module consumes
 * the folded value and only decides what the explicit override does to it.
 */

// User-facing tier names are risk levels, not sizes. They map onto the three
// internal rungs the adaptive ladder walks.
const LEVEL_ALIAS = { safe: 'conservative', maximum: 'aggressive' };
const DISPLAY_LEVEL = { conservative: 'safe', aggressive: 'maximum' };
const CANONICAL_LEVELS = ['conservative', 'balanced', 'aggressive'];

/**
 * Strict canonicalisation: returns a real rung, or null.
 *
 * config.canonicalLevel maps the tier aliases but does not validate, so
 * 'Adaptive', 'nonsense' and undefined all pass through it. Callers here need
 * to distinguish "caller pinned a rung" from "caller said nothing", so this
 * wrapper adds validation and case/trim tolerance.
 */
function canonicalLevel(level) {
  if (typeof level !== 'string') return null;
  const v = level.trim().toLowerCase();
  const canon = LEVEL_ALIAS[v] || v;
  return CANONICAL_LEVELS.indexOf(canon) !== -1 ? canon : null;
}

/** User-facing tier name for an internal rung. */
function displayLevel(level) {
  return DISPLAY_LEVEL[level] || level;
}

/**
 * Resolve the effective policy for one compression call.
 *
 * @param {object} opts
 *   config        resolved config (from config.loadConfig) — the env/project/
 *                 global/default layers are already folded in
 *   level         explicit invocation override (tier or legacy spelling)
 *   adaptive      force adaptive mode on/off regardless of config
 *   contextWindow explicit override
 *   presetName    explicit preset name
 * @returns {{ level, isAdaptive, displayLevel, contextWindow, preset, config, sources }}
 */
function resolvePolicy(opts = {}) {
  const config = opts.config || {};

  // Precedence 1: explicit invocation override. An unrecognised value is
  // ignored rather than throwing, so a bad flag degrades to configured
  // behaviour instead of failing the wrapped command.
  const explicit = canonicalLevel(opts.level);
  // Precedence 2-5: env, project, global, default — folded by loadConfig.
  const configured = canonicalLevel(config.aggressiveness);
  const level = explicit || configured || 'balanced';

  // Preset: explicit > env > config. Only re-tunes the config when the caller
  // did not pin a level; an explicit --level always wins.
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

  const finalLevel = explicit || canonicalLevel(effectiveConfig.aggressiveness) || level;

  // Adaptive is the documented default posture, but an explicitly named rung
  // disables it — "I asked for Safe" must not be silently overridden by the
  // ladder.
  const isAdaptive = opts.adaptive === true
    || (opts.adaptive !== false && !explicit && effectiveConfig.aggressiveness === 'adaptive');

  let contextWindow = opts.contextWindow;
  if (contextWindow == null || isNaN(contextWindow)) contextWindow = effectiveConfig.contextWindow;
  if (typeof contextWindow !== 'number' || !isFinite(contextWindow)) contextWindow = 2;
  contextWindow = Math.max(0, Math.min(10, Math.round(contextWindow)));

  // Delegate the truncate/parser-cap arithmetic to config.js so there is one
  // implementation of "what does tier X mean" in the codebase.
  if (!isAdaptive && finalLevel) {
    try {
      const { applyLevelPolicy } = require('./config');
      if (typeof applyLevelPolicy === 'function') {
        effectiveConfig = applyLevelPolicy(effectiveConfig, finalLevel);
      }
    } catch { /* fall back to the un-adjusted config */ }
  }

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
  isCanonicalLevel: (l) => CANONICAL_LEVELS.indexOf(l) !== -1,
  displayLevel,
  canonicalLevel,
  resolvePolicy,
};
