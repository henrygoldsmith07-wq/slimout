'use strict';

// ---------------------------------------------------------------------------
// Invisible integrations.
//
// The product loses most of its value the moment using it requires the agent
// to remember a special prefix (`slimout err npm test`). Agents forget, models
// drift, instructions rot. So slimout installs itself INTO the agent loop and
// rewrites ordinary commands transparently:
//
//   agent says "npm test"
//     -> PreToolUse hook (Claude Code) or tool.execute.before (OpenCode)
//     -> slimout rewrites to `slimout err npm test`
//     -> compressed result reaches the model, exit codes unchanged
//
// Per agent:
//   Claude Code   hooks in settings.json (PreToolUse, matcher Bash|PowerShell);
//                 handler returns permissionDecision "allow" + updatedInput
//   OpenCode      .opencode/plugins/slimout.js mutating args.command in
//                 tool.execute.before (thin delegator to this binary)
//   Cursor        MCP registration (.cursor/mcp.json) exposing slimout_run
//   Codex         MCP registration (~/.codex/config.toml [mcp_servers])
//   any MCP       slimout_run executes a command and returns filtered output
//
// Rewrite policy is deliberately conservative: known-noisy commands only,
// never compound pipelines, redirects, sudo, interactive programs, or slimout
// itself. A missed compression is cheap; a wrong one corrupts the session.
// ---------------------------------------------------------------------------

const fs = require('fs');
const path = require('path');
const os = require('os');

const BIN_PATH = path.join(__dirname, '..', 'bin', 'slimout.js');

// ---------------------------------------------------------------------------
// Decision core — pure, unit-tested, shared by every adapter
// ---------------------------------------------------------------------------

// Commands routed through `slimout err` (failure-critical filtering).
//
// Every pattern is ANCHORED to the start of the command. An earlier revision
// used unanchored /\b…/ patterns matched against the raw string, so any command
// that merely MENTIONED a tool got wrapped: `echo "run npm test to check"`,
// `git commit -m "fix tsc errors"` and `node script.js tsc` all became
// `slimout err …`. That contradicts the "known-noisy commands only" policy
// stated above and spent context compressing commands that are not noisy.
// Patterns are tested against a canonical, de-quoted form of the command (see
// `canonicalForms`) so a trigger word inside a quoted argument cannot match.
const ERR_TRIGGERS = [
  /^tsc(\.cmd)?\b/i,
  /^next build\b/i,
  /^(vitest|jest|bun test)\b/i,
  /^eslint\b/i,
  /^ruff\b/i,
  /^mypy\b/i,
  /^(py\.?test|pytest)\b/i,
  /^cargo(\.exe)? (build|test|check|clippy)\b/i,
  /^go (test|vet|build)\b/i,
  /^(gradle|gradlew|mvn|mvnw)\b/i,
  /^(dotnet|msbuild|vstest)\b/i,
  /^javac\b/i,
  /^docker build\b/i,
  /^kubectl (apply|delete|patch|scale|rollout)\b/i,
  /^helm (upgrade|install|rollback)\b/i,
  /^terraform (plan|apply|validate)\b/i,
  /^(npm|pnpm|yarn|bun) (ci|install|add|i|a)\b/i,
  /^(npm|pnpm|yarn|bun) (run )?test\b/i,
];

// Commands routed through plain slimout (truncate long listings, pass exit 0).
const PLAIN_TRIGGERS = [
  /^git (status|log|diff|show|branch( -a)?|describe)\b/i,
  /^docker (logs|ps -a)/i,
  /^kubectl (logs|get|describe|top)\b/i,
  /^(find|grep|rg|ag) \S+/i,
];

// One-line guard rails. Anything here means "do not touch".
const COMPOUND = /[;&|`]|\$\(|&&|\|\|/;
const REDIRECT = /(>>?|\d>&\d|2>)/;
const INTERACTIVE = new Set(['vim', 'vi', 'nano', 'nvim', 'less', 'more', 'top', 'htop', 'ssh', 'gdb', 'pdb', 'node REPL']);
const RESERVED_HEADS = new Set(['slimout', 'sudo', 'cd', 'export', 'source', 'alias', 'unalias', 'set', 'which', 'type']);

// Launcher prefixes that legitimately stand in front of a tool name. Removing
// one exposes the tool to the anchored triggers, so `python -m pytest`,
// `npx tsc` and `bunx vitest` keep matching now that triggers are anchored.
// npm/yarn run-scripts are deliberately absent: `npm test` and `yarn test` are
// matched as-is by the anchored npm-family patterns above.
const RUNNER_PREFIX =
  /^(?:npx|npm\s+(?:run|exec)\s+|yarn\s+(?:run\s+)?|pnpm\s+(?:run|exec)\s+|bunx\s+|bun\s+(?:x\s+)?|python[\d.]*\s+-m\s+)/i;

// A leading `FOO=bar` is an environment assignment, not the command itself.
const ENV_ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/;

/**
 * Quote-aware tokenization. Used ONLY to derive the forms that trigger patterns
 * are tested against — `rewriteCommand` still emits the original command text,
 * so argument quoting reaches the shell exactly as the agent wrote it.
 */
function tokenize(command) {
  const out = [];
  let cur = '';
  let quoted = false; // a quote was seen, so an empty '' still yields a token
  let quote = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote) {
      if (ch === quote) { quote = null; continue; }
      if (ch === '\\' && quote === '"' && i + 1 < command.length) { cur += command[++i]; continue; }
      cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; quoted = true; continue; }
    if (/\s/.test(ch)) {
      if (cur || quoted) { out.push(cur); cur = ''; quoted = false; }
      continue;
    }
    cur += ch;
  }
  if (cur || quoted) out.push(cur);
  return out;
}

/**
 * The forms a trigger may match, most specific first:
 *   1. the command with its head reduced to a bare tool name, so
 *      `./node_modules/.bin/tsc` matches the `tsc` trigger;
 *   2. the same with a launcher prefix removed, so `python -m pytest` matches
 *      the `pytest` trigger.
 * A command consisting only of env assignments yields no forms.
 */
function canonicalForms(command) {
  const tokens = tokenize(command);
  let i = 0;
  while (i < tokens.length && ENV_ASSIGN.test(tokens[i])) i++;
  const rest = tokens.slice(i);
  if (!rest.length) return [];
  const head = path.basename(rest[0]).replace(/\.(exe|cmd|bat)$/i, '');
  const canonical = [head, ...rest.slice(1)].join(' ').trim();
  if (!canonical) return [];
  const stripped = canonical.replace(RUNNER_PREFIX, '').trim();
  return stripped && stripped !== canonical ? [canonical, stripped] : [canonical];
}

function decide(command) {
  const no = { wrap: false };
  const cmd = String(command == null ? '' : command).trim();
  if (!cmd) return no;
  if (COMPOUND.test(cmd) || REDIRECT.test(cmd)) return no;
  const tokens = tokenize(cmd);
  if (!tokens.length) return no;
  const head = path.basename(tokens[0]).replace(/\.(exe|cmd|bat)$/i, '');
  if (RESERVED_HEADS.has(head.toLowerCase())) return no;
  if (INTERACTIVE.has(head.toLowerCase())) return no;
  for (const form of canonicalForms(cmd)) {
    for (const re of ERR_TRIGGERS) {
      if (re.test(form)) return { wrap: true, mode: 'err', reason: `known noisy failure-mode command (${re.source})` };
    }
    for (const re of PLAIN_TRIGGERS) {
      if (re.test(form)) return { wrap: true, mode: 'plain', reason: 'long listing truncated' };
    }
  }
  return no;
}

/** Rewritten command string, or null when the policy says leave it alone. */
function rewriteCommand(command) {
  const d = decide(command);
  if (!d.wrap) return null;
  return d.mode === 'err' ? `slimout err ${String(command).trim()}` : `slimout ${String(command).trim()}`;
}

// ---------------------------------------------------------------------------
// Adapter handlers — pure (raw stdin string -> {code, stdout})
// ---------------------------------------------------------------------------

/**
 * Claude Code PreToolUse handler. Input: {tool_name, tool_input:{command,...}}.
 * Output contract (verified against Claude Code hooks reference):
 *   hookSpecificOutput.permissionDecision "allow" + updatedInput replaces the
 *   ENTIRE tool_input, so every original field is echoed back unchanged.
 * Fail-open: any surprise exits 0 silently and the command runs untouched.
 */
function handleClaudeHook(raw) {
  try {
    const evt = JSON.parse(String(raw || '{}'));
    if ((evt.tool_name !== 'Bash' && evt.tool_name !== 'PowerShell') || !evt.tool_input) {
      return { code: 0, stdout: '' };
    }
    const rewritten = rewriteCommand(evt.tool_input.command);
    if (!rewritten) return { code: 0, stdout: '' };
    const out = {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'allow',
        permissionDecisionReason: 'slimout: routing noisy command through compressed execution',
        updatedInput: { ...evt.tool_input, command: rewritten },
        additionalContext: '(output delivered through slimout: failures preserved, passing noise collapsed)',
      },
    };
    return { code: 0, stdout: JSON.stringify(out) };
  } catch {
    return { code: 0, stdout: '' };
  }
}

/**
 * OpenCode delegator: stdin {command} -> stdout rewritten command (or empty).
 * The generated plugin file shells out HERE, so rewrite-policy improvements in
 * slimout apply without touching installed plugins (thin-delegator design,
 * unrelated to the external Rust `rtk` package that motivated this rename).
 */
function handleOpencodeHook(raw) {
  try {
    const evt = JSON.parse(String(raw || '{}'));
    const rewritten = rewriteCommand(evt && evt.command);
    return { code: 0, stdout: rewritten ? rewritten + '\n' : '' };
  } catch {
    return { code: 0, stdout: '' };
  }
}

// ---------------------------------------------------------------------------
// Config writers — idempotent, backed up, uninstallable
// ---------------------------------------------------------------------------

function readJsonSafe(p) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; }
}

function readJsonForUpdate(p) {
  if (!fs.existsSync(p)) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('root must be a JSON object');
    }
    return parsed;
  } catch (e) {
    throw new Error(`refusing to modify invalid JSON ${p}: ${e.message}`);
  }
}

function atomicWriteFile(p, data) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = path.join(
    path.dirname(p),
    `.${path.basename(p)}.slimout-tmp-${process.pid}-${Date.now()}`
  );
  try {
    fs.writeFileSync(tmp, data);
    fs.renameSync(tmp, p);
  } finally {
    try { if (fs.existsSync(tmp)) fs.rmSync(tmp, { force: true }); } catch {}
  }
}

function writeJsonWithBackup(p, obj) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  if (fs.existsSync(p)) {
    const bak = `${p}.bak-slimout`;
    if (!fs.existsSync(bak)) fs.copyFileSync(p, bak);
  }
  atomicWriteFile(p, `${JSON.stringify(obj, null, 2)}\n`);
}

function nodeCmd() {
  return process.execPath;
}

function claudeHandlerCommand() {
  return `"${nodeCmd()}" "${BIN_PATH}" hook claude`;
}

function isSlimoutClaudeHandler(h) {
  if (!h || typeof h.command !== 'string') return false;
  // Match older install paths too, so upgrades replace stale hooks instead of
  // stacking a second Slimout hook beside the old one.
  return /(?:slimout\.js["']?|(?:^|\s)slimout)\s+["']?hook\s+claude\b/i.test(h.command);
}

function claudeSettingsPath(scope, cwd) {
  return scope === 'global'
    ? path.join(os.homedir(), '.claude', 'settings.json')
    : path.join(cwd || process.cwd(), '.claude', 'settings.json');
}

function integrateClaude({ scope = 'project', cwd } = {}) {
  const p = claudeSettingsPath(scope, cwd);
  const settings = readJsonForUpdate(p);
  if (settings.hooks == null) settings.hooks = {};
  else if (typeof settings.hooks !== 'object' || Array.isArray(settings.hooks)) {
    throw new Error(`refusing to modify ${p}: hooks must be a JSON object`);
  }
  if (settings.hooks.PreToolUse == null) settings.hooks.PreToolUse = [];
  else if (!Array.isArray(settings.hooks.PreToolUse)) {
    throw new Error(`refusing to modify ${p}: hooks.PreToolUse must be an array`);
  }
  // Replace any previous slimout entries (keeps user's other hooks intact).
  settings.hooks.PreToolUse = settings.hooks.PreToolUse.filter(
    (group) => !(group && Array.isArray(group.hooks) && group.hooks.some(isSlimoutClaudeHandler))
  );
  const handler = { type: 'command', command: claudeHandlerCommand(), timeout: 10 };
  settings.hooks.PreToolUse.push({ matcher: 'Bash', hooks: [handler] });
  settings.hooks.PreToolUse.push({ matcher: 'PowerShell', hooks: [{ ...handler }] });
  writeJsonWithBackup(p, settings);
  return { path: p, backup: `${p}.bak-slimout` };
}

function uninstallClaude({ scope = 'project', cwd } = {}) {
  const p = claudeSettingsPath(scope, cwd);
  const settings = readJsonSafe(p);
  if (!settings || !settings.hooks || !Array.isArray(settings.hooks.PreToolUse)) return { path: p, removed: false };
  const before = settings.hooks.PreToolUse.length;
  settings.hooks.PreToolUse = settings.hooks.PreToolUse.filter(
    (group) => !(group && Array.isArray(group.hooks) && group.hooks.some(isSlimoutClaudeHandler))
  );
  if (settings.hooks.PreToolUse.length === before) return { path: p, removed: false };
  writeJsonWithBackup(p, settings);
  return { path: p, removed: true };
}

function opencodePluginSource(binPath) {
  return `// slimout integration — rewrites noisy shell commands before they run.
// Supports both OpenCode V2 (default export + setup/tool hook) and the V1
// hook-object contract. The actual rewrite policy remains in the Slimout
// binary so upgrades take effect without regenerating this file.
import { spawnSync } from 'node:child_process';

function rewrite(command) {
  if (typeof command !== 'string' || !command.trim()) return null;
  try {
    const r = spawnSync(${JSON.stringify(nodeCmd())}, [${JSON.stringify(binPath)}, 'hook', 'opencode'], {
      input: JSON.stringify({ command }),
      encoding: 'utf8',
    });
    return r.status === 0 && typeof r.stdout === 'string' && r.stdout.trim()
      ? r.stdout.trim()
      : null;
  } catch {
    return null;
  }
}

function v1Hooks() {
  return {
    'tool.execute.before': async (input, output) => {
      try {
        if (input.tool !== 'bash') return;
        const command = output.args && output.args.command;
        const rewritten = rewrite(command);
        if (rewritten) output.args.command = rewritten;
      } catch {}
    },
  };
}

// Older V1 releases discover named plugin functions.
export const SlimoutPlugin = async () => v1Hooks();

// OpenCode V2 reads the default export's stable id + setup() method.
// V1 >= 1.18.29 can use server() from the same default export.
export default {
  id: 'slimout',
  async setup(ctx) {
    await ctx.tool.hook('execute.before', async (event) => {
      try {
        if (event.tool !== 'bash') return;
        const input = event.input;
        const command = input && input.command;
        const rewritten = rewrite(command);
        if (rewritten && input && typeof input === 'object') input.command = rewritten;
      } catch {}
    });
  },
  async server() {
    return v1Hooks();
  },
};
`;
}

function opencodePluginPath(scope, cwd) {
  return scope === 'global'
    ? path.join(os.homedir(), '.config', 'opencode', 'plugins', 'slimout.js')
    : path.join(cwd || process.cwd(), '.opencode', 'plugins', 'slimout.js');
}

function isSlimoutOpencodeSource(src) {
  return typeof src === 'string'
    && src.includes('slimout integration')
    && /['"]hook['"]\s*,\s*['"]opencode['"]/.test(src);
}

function integrateOpencode({ scope = 'project', cwd } = {}) {
  const p = opencodePluginPath(scope, cwd);
  const next = opencodePluginSource(BIN_PATH);
  fs.mkdirSync(path.dirname(p), { recursive: true });

  let existing = null;
  try { existing = fs.readFileSync(p, 'utf8'); } catch {}
  if (existing === next) return { path: p, changed: false, backup: `${p}.bak-slimout` };

  if (existing != null && !isSlimoutOpencodeSource(existing)) {
    const bak = `${p}.bak-slimout`;
    if (!fs.existsSync(bak)) fs.copyFileSync(p, bak);
  }

  atomicWriteFile(p, next);
  return { path: p, changed: true, backup: `${p}.bak-slimout` };
}

function uninstallOpencode({ scope = 'project', cwd } = {}) {
  const p = opencodePluginPath(scope, cwd);
  if (!fs.existsSync(p)) return { path: p, removed: false };

  let current = '';
  try { current = fs.readFileSync(p, 'utf8'); } catch {}
  if (!isSlimoutOpencodeSource(current)) {
    return { path: p, removed: false, preserved: true };
  }

  const bak = `${p}.bak-slimout`;
  if (fs.existsSync(bak)) {
    atomicWriteFile(p, fs.readFileSync(bak));
    fs.rmSync(bak);
    return { path: p, removed: true, restored: true };
  }

  fs.rmSync(p);
  return { path: p, removed: true, restored: false };
}

function cursorMcpPath(scope, cwd) {
  return scope === 'global'
    ? path.join(os.homedir(), '.cursor', 'mcp.json')
    : path.join(cwd || process.cwd(), '.cursor', 'mcp.json');
}

function mcpServerEntry() {
  return { command: nodeCmd(), args: [BIN_PATH, 'mcp'] };
}

function isSlimoutMcpEntry(entry) {
  if (!entry || typeof entry !== 'object') return false;
  const command = String(entry.command || '');
  const args = Array.isArray(entry.args) ? entry.args.map(String) : [];
  return /(?:^|[\\/])slimout(?:\.js)?$/i.test(command)
    || args.some((arg) => /(?:^|[\\/])slimout\.js$/i.test(arg))
    || (command === nodeCmd() && args.some((arg) => /slimout\.js$/i.test(arg)));
}

function integrateCursor({ scope = 'project', cwd } = {}) {
  const p = cursorMcpPath(scope, cwd);
  const cfg = readJsonForUpdate(p);
  if (cfg.mcpServers == null) cfg.mcpServers = {};
  else if (typeof cfg.mcpServers !== 'object' || Array.isArray(cfg.mcpServers)) {
    throw new Error(`refusing to modify ${p}: mcpServers must be a JSON object`);
  }
  cfg.mcpServers.slimout = mcpServerEntry();
  writeJsonWithBackup(p, cfg);
  return { path: p, backup: `${p}.bak-slimout` };
}

function uninstallCursor({ scope = 'project', cwd } = {}) {
  const p = cursorMcpPath(scope, cwd);
  const cfg = readJsonSafe(p);
  if (!cfg || !cfg.mcpServers || !cfg.mcpServers.slimout) return { path: p, removed: false };

  const bak = `${p}.bak-slimout`;
  const backup = readJsonSafe(bak);
  const original = backup && backup.mcpServers && backup.mcpServers.slimout;
  const restoreOriginal = original && !isSlimoutMcpEntry(original);

  if (restoreOriginal) cfg.mcpServers.slimout = original;
  else delete cfg.mcpServers.slimout;

  writeJsonWithBackup(p, cfg);
  try { if (fs.existsSync(bak)) fs.rmSync(bak); } catch {}
  return { path: p, removed: true, restored: !!restoreOriginal };
}

function codexConfigPath(scope = 'global', cwd) {
  return scope === 'project'
    ? path.join(cwd || process.cwd(), '.codex', 'config.toml')
    : path.join(os.homedir(), '.codex', 'config.toml');
}

const TOML_SECTION_RE = /^\s*(?:\[[^\[\]\r\n]+\]|\[\[[^\[\]\r\n]+\]\])\s*$/;

function configureCodexToml(input) {
  let toml = String(input || '');
  const lines = toml.split('\n');
  const header = '[mcp_servers.slimout]';
  const commandLine = `command = ${JSON.stringify(nodeCmd())}`;
  const argsLine = `args = [${JSON.stringify(BIN_PATH)}, "mcp"]`;
  const start = lines.findIndex((line) => line.trim() === header);

  if (start < 0) {
    if (toml.length && !toml.endsWith('\n')) toml += '\n';
    return {
      toml: toml + `\n${header}\n${commandLine}\n${argsLine}\n`,
      changed: true,
    };
  }

  let end = start + 1;
  while (end < lines.length && !TOML_SECTION_RE.test(lines[end])) end++;

  // command/args are Slimout-owned keys. Preserve any future/user keys in the
  // section while repairing old installs that omitted the required "mcp" arg.
  const extras = lines
    .slice(start + 1, end)
    .filter((line) => !/^\s*(?:command|args)\s*=/.test(line));
  const nextLines = [
    ...lines.slice(0, start),
    header,
    commandLine,
    argsLine,
    ...extras,
    ...lines.slice(end),
  ];
  const next = nextLines.join('\n');
  return { toml: next, changed: next !== String(input || '') };
}

function integrateCodex({ scope = 'global', cwd } = {}) {
  const p = codexConfigPath(scope, cwd);
  let toml = '';
  try { toml = fs.readFileSync(p, 'utf8'); } catch {}
  const configured = configureCodexToml(toml);
  if (!configured.changed) return { path: p, changed: false };
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const bak = `${p}.bak-slimout`;
  if (fs.existsSync(p) && !fs.existsSync(bak)) fs.copyFileSync(p, bak);
  atomicWriteFile(p, configured.toml);
  return { path: p, changed: true };
}

function removeCodexToml(input) {
  const toml = String(input || '');
  const lines = toml.split('\n');
  const header = '[mcp_servers.slimout]';
  const start = lines.findIndex((line) => line.trim() === header);
  if (start < 0) return { toml, changed: false };

  let end = start + 1;
  while (end < lines.length && !TOML_SECTION_RE.test(lines[end])) end++;
  const next = [...lines.slice(0, start), ...lines.slice(end)].join('\n');
  return { toml: next, changed: true };
}

function extractCodexSlimoutSection(input) {
  const lines = String(input || '').split('\n');
  const start = lines.findIndex((line) => line.trim() === '[mcp_servers.slimout]');
  if (start < 0) return null;
  let end = start + 1;
  while (end < lines.length && !TOML_SECTION_RE.test(lines[end])) end++;
  return lines.slice(start, end).join('\n').trimEnd();
}

function isSlimoutCodexSection(section) {
  if (!section) return false;
  return /slimout\.js/i.test(section)
    || /^\s*command\s*=\s*["']slimout["']/mi.test(section);
}

function uninstallCodex({ scope = 'global', cwd } = {}) {
  const p = codexConfigPath(scope, cwd);
  if (!fs.existsSync(p)) return { path: p, removed: false };
  const toml = fs.readFileSync(p, 'utf8');
  const removed = removeCodexToml(toml);
  if (!removed.changed) return { path: p, removed: false };

  const bak = `${p}.bak-slimout`;
  let originalSection = null;
  try {
    if (fs.existsSync(bak)) originalSection = extractCodexSlimoutSection(fs.readFileSync(bak, 'utf8'));
  } catch {}
  const restoreOriginal = originalSection && !isSlimoutCodexSection(originalSection);

  let next = removed.toml;
  if (restoreOriginal) {
    if (next.length && !next.endsWith('\n')) next += '\n';
    next += `\n${originalSection}\n`;
  }
  atomicWriteFile(p, next);
  try { if (fs.existsSync(bak)) fs.rmSync(bak); } catch {}
  return { path: p, removed: true, restored: !!restoreOriginal };
}

function inspectClaude({ scope = 'project', cwd } = {}) {
  const p = claudeSettingsPath(scope, cwd);
  const settings = readJsonSafe(p);
  const groups = settings && settings.hooks && Array.isArray(settings.hooks.PreToolUse)
    ? settings.hooks.PreToolUse
    : [];
  const slimoutGroups = groups.filter(
    (group) => group && Array.isArray(group.hooks) && group.hooks.some(isSlimoutClaudeHandler)
  );
  const currentPathGroups = slimoutGroups.filter((group) =>
    group.hooks.some((h) => typeof h.command === 'string' && h.command.includes(BIN_PATH))
  );
  const matchers = new Set(currentPathGroups.map((group) => group.matcher));
  return {
    path: p,
    installed: slimoutGroups.length > 0,
    healthy: matchers.has('Bash') && matchers.has('PowerShell') && currentPathGroups.length === 2,
    detail: slimoutGroups.length
      ? `${slimoutGroups.length} Slimout hook group(s)`
      : 'no Slimout hook found',
  };
}

function inspectOpencode({ scope = 'project', cwd } = {}) {
  const p = opencodePluginPath(scope, cwd);
  let src = '';
  try { src = fs.readFileSync(p, 'utf8'); } catch {}
  const installed = !!src;
  const hasDelegator = src.includes(BIN_PATH) && /hook['"],\s*['"]opencode/.test(src);
  const hasV2 = /export\s+default/.test(src) && /ctx\.tool\.hook\(['"]execute\.before['"]/.test(src);
  const healthy = installed && hasDelegator && hasV2;
  return {
    path: p,
    installed,
    healthy,
    detail: !installed ? 'plugin missing' : healthy ? 'V1/V2 plugin healthy' : 'plugin stale (missing V2 hook)',
  };
}

function inspectCursor({ scope = 'project', cwd } = {}) {
  const p = cursorMcpPath(scope, cwd);
  const cfg = readJsonSafe(p);
  const entry = cfg && cfg.mcpServers && cfg.mcpServers.slimout;
  const installed = !!entry;
  const args = installed && Array.isArray(entry.args) ? entry.args : [];
  const healthy = installed && entry.command === nodeCmd()
    && args[0] === BIN_PATH && args[1] === 'mcp';
  return { path: p, installed, healthy, detail: installed ? 'MCP entry present' : 'MCP entry missing' };
}

function inspectCodex({ scope = 'global', cwd } = {}) {
  const p = codexConfigPath(scope, cwd);
  let toml = '';
  try { toml = fs.readFileSync(p, 'utf8'); } catch {}
  const header = '[mcp_servers.slimout]';
  const lines = toml.split('\n');
  const start = lines.findIndex((line) => line.trim() === header);
  if (start < 0) return { path: p, installed: false, healthy: false, detail: 'MCP entry missing' };
  let end = start + 1;
  while (end < lines.length && !TOML_SECTION_RE.test(lines[end])) end++;
  const body = lines.slice(start + 1, end).join('\n');
  const healthy = body.includes(JSON.stringify(BIN_PATH))
    && /^\s*args\s*=.*["']mcp["']/m.test(body);
  return { path: p, installed: true, healthy, detail: healthy ? 'MCP entry healthy' : 'MCP entry stale' };
}

function inspectAgents(agents, { scope = 'project', cwd } = {}) {
  const results = [];
  const run = (name, fn) => {
    try { results.push({ agent: name, ok: true, ...fn() }); }
    catch (e) { results.push({ agent: name, ok: false, installed: false, healthy: false, error: e.message }); }
  };
  for (const name of agents) {
    if (name === 'claude') run(name, () => inspectClaude({ scope, cwd }));
    else if (name === 'opencode') run(name, () => inspectOpencode({ scope, cwd }));
    else if (name === 'cursor') run(name, () => inspectCursor({ scope, cwd }));
    else if (name === 'codex') run(name, () => inspectCodex({ scope, cwd }));
    else if (name === 'mcp') run(name, () => ({ installed: true, healthy: true, detail: 'manual MCP registration' }));
    else results.push({ agent: name, ok: false, installed: false, healthy: false, error: 'unknown agent' });
  }
  return results;
}

/** Install/uninstall a set of agents. Returns per-agent result records. */
function integrateAgents(agents, { scope = 'project', cwd, remove = false } = {}) {
  const results = [];
  const run = (name, fn) => {
    try { results.push({ agent: name, ok: true, ...fn() }); }
    catch (e) { results.push({ agent: name, ok: false, error: e.message }); }
  };
  for (const name of agents) {
    if (name === 'claude') run(name, () => (remove ? uninstallClaude({ scope, cwd }) : integrateClaude({ scope, cwd })));
    else if (name === 'opencode') run(name, () => (remove ? uninstallOpencode({ scope, cwd }) : integrateOpencode({ scope, cwd })));
    else if (name === 'cursor') run(name, () => (remove ? uninstallCursor({ scope, cwd }) : integrateCursor({ scope, cwd })));
    else if (name === 'codex') run(name, () => (remove ? uninstallCodex({ scope, cwd }) : integrateCodex({ scope, cwd })));
    else if (name === 'mcp') run(name, () => ({ note: 'use slimout_run over MCP; register this binary as an MCP server' }));
    else results.push({ agent: name, ok: false, error: 'unknown agent' });
  }
  return results;
}

// ---------------------------------------------------------------------------
// Detection — which agents does this machine actually have?
//
// Probes well-known config locations first (cheap, no process spawn), then
// falls back to the binary on PATH. Injectable homedir/path-delimiter keeps
// it testable without touching a real HOME.
// ---------------------------------------------------------------------------

function detectAgents({ home, cwd, pathDelimiter = path.delimiter, PATH = process.env.PATH || '' } = {}) {
  const homeDir = home || os.homedir();
  const workDir = cwd || process.cwd();
  const pathDirs = PATH.split(pathDelimiter).filter(Boolean);
  const onPath = (bin) => {
    const exts = process.platform === 'win32' ? ['.cmd', '.exe', '.bat', ''] : [''];
    for (const dir of pathDirs) {
      for (const ext of exts) {
        try { if (fs.existsSync(path.join(dir, bin + ext))) return true; } catch {}
      }
    }
    return false;
  };
  const exists = (p) => { try { return fs.existsSync(p); } catch { return false; } };

  const probes = [
    {
      id: 'claude', label: 'Claude Code',
      detected: exists(path.join(homeDir, '.claude')) || exists(path.join(workDir, '.claude')) || onPath('claude'),
      how: exists(path.join(homeDir, '.claude')) ? '~/.claude'
        : exists(path.join(workDir, '.claude')) ? './.claude' : 'claude on PATH',
    },
    {
      id: 'opencode', label: 'OpenCode',
      detected: exists(path.join(homeDir, '.config', 'opencode')) || exists(path.join(workDir, '.opencode')) || onPath('opencode'),
      how: exists(path.join(homeDir, '.config', 'opencode')) ? '~/.config/opencode'
        : exists(path.join(workDir, '.opencode')) ? './.opencode' : 'opencode on PATH',
    },
    {
      id: 'codex', label: 'Codex',
      detected: exists(path.join(homeDir, '.codex')) || exists(path.join(workDir, '.codex')) || onPath('codex'),
      how: exists(path.join(homeDir, '.codex')) ? '~/.codex'
        : exists(path.join(workDir, '.codex')) ? './.codex' : 'codex on PATH',
    },
    {
      id: 'cursor', label: 'Cursor',
      detected: exists(path.join(homeDir, '.cursor')) || exists(path.join(workDir, '.cursor')) || onPath('cursor'),
      how: exists(path.join(homeDir, '.cursor')) ? '~/.cursor'
        : exists(path.join(workDir, '.cursor')) ? './.cursor' : 'cursor on PATH',
    },
  ];
  return probes;
}

/**
 * Pure decision core for the interactive init flow — what should init do,
 * given detections and flags? Kept out of the CLI so the prompt logic is
 * unit-testable without a TTY.
 */
function planInit({ detections, yes = false, project = false, tty = true, agentsOverride } = {}) {
  if (agentsOverride && agentsOverride.length) {
    return { action: 'install', agents: agentsOverride, scope: project ? 'project' : 'global', silentInstall: true };
  }
  const found = detections.filter((d) => d.detected);
  if (!found.length) {
    return { action: 'none-detected', agents: [], scope: project ? 'project' : 'global' };
  }
  const agents = found.map((d) => d.id);
  // Global by default: hooks/MCP belong where the agent actually runs.
  const scope = project ? 'project' : 'global';
  if (yes) return { action: 'install', agents, scope };
  if (!tty) return { action: 'confirm-required', agents, scope };
  return { action: 'prompt', agents, scope };
}

module.exports = {
  BIN_PATH,
  atomicWriteFile,
  decide,
  rewriteCommand,
  handleClaudeHook,
  handleOpencodeHook,
  integrateAgents,
  inspectAgents,
  inspectClaude,
  inspectOpencode,
  inspectCursor,
  inspectCodex,
  integrateClaude,
  uninstallClaude,
  integrateOpencode,
  uninstallOpencode,
  isSlimoutOpencodeSource,
  integrateCursor,
  uninstallCursor,
  isSlimoutMcpEntry,
  codexConfigPath,
  integrateCodex,
  uninstallCodex,
  configureCodexToml,
  removeCodexToml,
  detectAgents,
  planInit,
  tokenize,
  canonicalForms,
};
