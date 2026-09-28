'use strict';

const fs = require('fs');
const path = require('path');

// Plugin/parser API: user-defined preservation rules + custom parsers
// A plugin file exports { name, detect(argv)->bool, filter(output, exitCode, opts)->{emitted}, rules? }

/**
 * Load custom parsers.
 *
 * SECURITY: a plugin is arbitrary JavaScript that runs inside the agent's
 * process and sees the command output. Project config (.slimout/config.json)
 * travels with the repository, so a repo you merely cloned could otherwise
 * name any path as a plugin and get code execution on the first `slimout err`.
 * Therefore plugins named by PROJECT config are ignored unless the user opts
 * in with SLIMOUT_ALLOW_PLUGINS=1. Plugins from the user's own GLOBAL config
 * are trusted, as is the auto-load directory under the same opt-in.
 *
 * @param {string} cwd
 * @param {object} config
 * @param {object} [opts]
 * @param {boolean} [opts.trusted] config came from the user's global config
 * @param {string}  [opts.scope]   'project' | 'global' | 'default'
 */
function loadPlugins(cwd, config, opts = {}) {
  const plugins = [];
  const trusted = opts.trusted === true || opts.scope === 'global';
  const allowPlugins = process.env.SLIMOUT_ALLOW_PLUGINS === '1';
  const pluginPaths = (config && config.plugins) || [];
  if (pluginPaths.length && !trusted && !allowPlugins) {
    // Refusing loudly beats silently running repository-controlled code.
    console.error(
      '[slimout] ignoring plugin(s) listed in project config ' +
      `(${pluginPaths.length}). Set SLIMOUT_ALLOW_PLUGINS=1 to allow, or move them to ~/.config/slimout/config.json.`
    );
  } else {
    for (const p of pluginPaths) {
      const resolved = path.isAbsolute(p) ? p : path.resolve(cwd, p);
      try {
        const mod = require(resolved);
        if (mod && typeof mod.filter === 'function' && typeof mod.name === 'string') plugins.push(mod);
      } catch (_) { /* ignore broken plugin */ }
    }
  }
  // Auto-load .slimout/plugins/**/*.js only with explicit consent: requiring
  // arbitrary JS from a cloned repo would run attacker code on every
  // `slimout err` inside it.
  const autoDir = path.join(cwd, '.slimout', 'plugins');
  try {
    if (allowPlugins && fs.existsSync(autoDir)) {
      for (const f of fs.readdirSync(autoDir)) {
        if (!f.endsWith('.js')) continue;
        const full = path.join(autoDir, f);
        try {
          const mod = require(full);
          if (mod && typeof mod.filter === 'function' && typeof mod.name === 'string' && !plugins.some(p=>p.name===mod.name)) plugins.push(mod);
        } catch (_) {}
      }
    }
  } catch {}
  return plugins;
}

function loadPreservationRules(cwd, config) {
  const rules = [];
  const fromConfig = (config && config.preservation) || [];
  for (const r of fromConfig) {
    try {
      const re = new RegExp(r.pattern, r.flags || 'i');
      rules.push({ re, keep: r.keep !== false, reason: r.reason || `user: /${r.pattern}/` });
    } catch {}
  }
  return rules;
}

module.exports = { loadPlugins, loadPreservationRules };
