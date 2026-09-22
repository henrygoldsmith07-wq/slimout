'use strict';

const fs = require('fs');
const path = require('path');

// Plugin/parser API: user-defined preservation rules + custom parsers
// A plugin file exports { name, detect(argv)->bool, filter(output, exitCode, opts)->{emitted}, rules? }

function loadPlugins(cwd, config) {
  const plugins = [];
  // Every plugin path ultimately executes JavaScript with the user's
  // privileges. Repository config is not a sufficient trust signal because it
  // can arrive from an untrusted clone, so all executable plugin loading is
  // gated behind an explicit process-level opt-in.
  if (process.env.SLIMOUT_ALLOW_PLUGINS !== '1') return plugins;

  const pluginPaths = (config && Array.isArray(config.plugins)) ? config.plugins : [];
  for (const p of pluginPaths) {
    const resolved = path.isAbsolute(p) ? p : path.resolve(cwd, p);
    try {
      const mod = require(resolved);
      if (mod && typeof mod.filter === 'function' && typeof mod.name === 'string') plugins.push(mod);
    } catch (_) { /* ignore broken plugin */ }
  }
  // Auto-load .slimout/plugins/*.js only with the same explicit consent.
  const autoDir = path.join(cwd, '.slimout', 'plugins');
  try {
    if (fs.existsSync(autoDir)) {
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
      // Preservation matching is repeated line-by-line. Global/sticky regexes
      // carry lastIndex between test() calls and can skip later matching lines,
      // so strip only those stateful flags while preserving case/unicode/etc.
      const rawFlags = r.flags == null ? 'i' : String(r.flags);
      const flags = [...new Set(rawFlags.replace(/[gy]/g, '').split(''))].join('');
      const re = new RegExp(r.pattern, flags);
      rules.push({ re, keep: r.keep !== false, reason: r.reason || `user: /${r.pattern}/` });
    } catch {}
  }
  return rules;
}

module.exports = { loadPlugins, loadPreservationRules };
