'use strict';

const fs = require('fs');
const path = require('path');

const MARKER = '<!-- slimout:init -->';
const AGENTS_SNIPPET = `
${MARKER}
## slimout
This repo prefers \`slimout err\` for test/build tool calls and \`slimout\` for verbose listings. See the \`CLAUDE.md\` slimout section for recovery and config.
`;
const SNIPPET = `
${MARKER}
## Token-saving commands (slimout)
Route noisy or log-heavy commands through \`slimout\` instead of running them directly:
- Tests/builds: \`slimout err <command>\` — one line on success, only failing details on failure (15+ parsers: vitest/jest, tsc, next, eslint, pytest, ruff, mypy, cargo, go test, gradle/maven, docker, k8s, terraform, npm/yarn/pnpm, git, GHA).
- Anything else verbose (git, find, grep, cat, ls, etc.): \`slimout <command>\` — same output, long runs truncated.
- Pipe mode: \`cat log | slimout err --stdin --json\` or \`slimout err --stdin < log\` — composable in shell pipelines, streaming-safe.
- Recovery: when slimout removes output it prints a \`§slimout:ref:<id>§\` handle and how to get everything back. If the compressed result seems to be missing something, run \`slimout expand §slimout:ref:<id>§\` for the full text — never re-run the command just to see more.
- Repeated commands: slimout reports what changed since the last run of the same command ("already seen … N new lines"). Trust that summary; expand the reference if you need the unchanged parts.
- Search what was removed: \`slimout context\` lists stored references; \`slimout context --importance\` ranks which lines mattered; there is no need to keep full logs yourself.
- Config: \`.slimout/config.json\` or \`.slimoutrc.json\` (repo-local) and \`~/.config/slimout/config.json\` (global). Keys: \`aggressiveness\` (adaptive|safe|balanced|maximum; legacy conservative/aggressive aliases still accepted), \`contextWindow\` (0-10), \`preset\` (claude-code|codex|cursor), \`preservation\` (user file:line patterns that are never dropped), \`policies\` (per-artifact rules: never_compress, never_persist, preserve, aggressive, always_redact).
- Agent presets: \`slimout err --preset=claude-code\` (also \`SLIMOUT_PRESET\` env or \`config.preset\`) tunes defaults for Claude Code vs Codex etc.
- Dry-run: \`slimout err --dry-run <command>\` shows parser/level/preset without running.
- Tokens: \`slimout gain\` and \`slimout err --stats --json\` report tokenizer-accurate tokens (o200k_base when js-tiktoken installed) + $ saved.
- Completion: \`slimout completion <bash|zsh|fish>\` — completes current tiers, preview/doctor, presets and integration setup flags.
Run \`slimout gain\` any time to see cumulative token savings. Claude Code / Codex / Freebuff: this repo prefers \`slimout err\` for test/build tool calls and \`slimout\` for verbose listings — stats in \`.slimout/stats.json\`, raw logs in \`.slimout/raw/\`.
`;

function ensureGitignore(cwd) {
  const giPath = path.join(cwd, '.gitignore');
  try {
    const content = fs.existsSync(giPath) ? fs.readFileSync(giPath, 'utf8') : '';
    const lines = content.split('\n').map((l) => l.trim());
    // A rule with a trailing comment (`.slimout/  # local state`) is still a
    // rule. An exact-match check appended a second, redundant line on every
    // init in repos that annotate their ignore entries.
    if (!lines.some((l) => l === '.slimout/' || l.startsWith('.slimout/ '))) {
      // `--raw` writes full UNREDACTED output into .slimout/raw/ — a fresh clone
      // of an initialized repo must never commit that.
      fs.writeFileSync(giPath, content + (content.endsWith('\n') || !content ? '' : '\n') + '.slimout/\n');
      return true;
    }
  } catch {}
  return false;
}

function init(cwd) {
  let failed = false;
  try {
    fs.mkdirSync(path.join(cwd, '.slimout'), { recursive: true });
    const configPath = path.join(cwd, '.slimout', 'config.json');
    if (!fs.existsSync(configPath)) {
      fs.writeFileSync(configPath, JSON.stringify({ aggressiveness: 'adaptive', contextWindow: 2, structural: { json: true, diff: true, stack: true, dedup: true, ndjson: true, xml: true, sarif: true, annotations: true } }, null, 2));
    }
  } catch (e) {
    console.error(`[slimout] could not write .slimout/config: ${e.message}`);
    failed = true;
  }
  // Also ensure .slimout/plugins dir exists (for plugin discovery)
  try { fs.mkdirSync(path.join(cwd, '.slimout', 'plugins'), { recursive: true }); } catch {}

  if (ensureGitignore(cwd)) console.log('[ok] Added .slimout/ to .gitignore');

  const claudeMdPath = path.join(cwd, 'CLAUDE.md');
  let content = '';
  try {
    content = fs.existsSync(claudeMdPath) ? fs.readFileSync(claudeMdPath, 'utf8') : '';
  } catch {}
  // Repos initialized before the rename carry `<!-- rtk:init -->`; treat the
  // legacy marker as satisfied so re-running init never duplicates sections.
  if (content.includes(MARKER) || content.includes('<!-- rtk:init -->')) {
    console.log('[ok] slimout already initialized (CLAUDE.md unchanged, config ensured)');
  } else {
    try {
      fs.writeFileSync(claudeMdPath, content + SNIPPET);
      console.log('[ok] Added slimout instructions to CLAUDE.md');
    } catch (e) {
      // CLAUDE.md may exist as a directory or the tree may be read-only —
      // previously this crashed with a raw stack trace after partial setup.
      console.error(`[slimout] failed to update CLAUDE.md: ${e.message}`);
      process.exitCode = 1;
      return;
    }
  }

  // Native integrations: Codex + Freebuff hints (AGENTS.md).
  // Most repos that adopt slimout ALREADY have an AGENTS.md, so creating the
  // file only when absent left those agents with no instructions at all.
  // Append a marked, bounded section instead, preserving everything the user
  // already wrote, and stay idempotent across re-runs.
  const agentsPath = path.join(cwd, 'AGENTS.md');
  try {
    const agentsContent = fs.existsSync(agentsPath) ? fs.readFileSync(agentsPath, 'utf8') : '';
    if (!agentsContent.includes(MARKER) && !agentsContent.includes('<!-- rtk:init -->')) {
      const prefix = agentsContent && !agentsContent.endsWith('\n') ? '\n' : '';
      const body = agentsContent ? agentsContent : '# Agents\n';
      fs.writeFileSync(agentsPath, body + prefix + AGENTS_SNIPPET);
      console.log('[ok] Added slimout instructions to AGENTS.md');
    }
  } catch (e) {
    console.error(`[slimout] failed to update AGENTS.md: ${e.message}`);
    process.exitCode = 1;
  }
  const codexPath = path.join(cwd, '.codex', 'config.toml');
  try {
    if (!fs.existsSync(codexPath)) {
      fs.mkdirSync(path.join(cwd, '.codex'), { recursive: true });
      fs.writeFileSync(codexPath, '# Codex — prefer slimout for test/build tool calls\n# slimout err npm test  # filtered\n# slimout err --json --stats npm test  # machine-readable\n');
    }
  } catch {}

  // Native integrations: OpenCode instructions pointer (.opencode/instructions.md)
  try {
    const ocPath = path.join(cwd, '.opencode', 'instructions.md');
    if (!fs.existsSync(ocPath)) {
      fs.mkdirSync(path.join(cwd, '.opencode'), { recursive: true });
      fs.writeFileSync(ocPath, '# OpenCode\n\nThis repo uses `slimout` for token-saving tool calls. See the `CLAUDE.md` slimout section.\n');
      console.log('[ok] OpenCode instructions written to .opencode/instructions.md');
    }
  } catch {}
  if (failed) process.exitCode = 1;
}

module.exports = { init, MARKER };
