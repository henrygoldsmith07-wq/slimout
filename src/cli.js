'use strict';

const { runCommand } = require('./run');
const { truncate } = require('./truncate');
const { record, load, formatGain } = require('./stats');
const { init } = require('./init');
const { pickParser } = require('./parsers');
const { redact } = require('./redact');
const { writeRaw } = require('./raw');
const { explainLines, formatExplain } = require('./explain');
const { loadConfig, VALID_LEVELS, applyLevelPolicy } = require('./config');
const { applyStructural } = require('./structural');
const { completionScript } = require('./completion');

const VERSION = require('../package.json').version;

// SLIMOUT_* preferred; RTK_* kept as a deprecated alias across the rename.
function envFirst(newName, oldName) {
  return process.env[newName] != null ? process.env[newName] : process.env[oldName];
}

function safeCommandText(argv) {
  const text = Array.isArray(argv) ? argv.join(' ') : String(argv || '');
  try { return redact(text, { enabled: true }).text; } catch { return text; }
}

function commandLabel(argv) {
  return safeCommandText(Array.isArray(argv) ? argv.slice(0, 2) : argv) || (argv && argv[0]);
}

// Machine-readable account of what was removed vs preserved, per rule
// category. Lets agents/consumers audit filtering without diffing.
function removalSummary(rawText, rules, emittedText) {
  const emittedSet = new Set(String(emittedText || '').split('\n').map((l) => l.trim()));
  const byReason = {};
  let rawNonEmptyLines = 0;
  let kept = 0;
  let dropped = 0;
  for (const line of String(rawText).split('\n')) {
    if (!line.trim()) continue;
    rawNonEmptyLines++;
    let reason = 'unmatched';
    for (const r of rules) {
      if (r && r.re && typeof r.re.test === 'function' && r.re.test(line)) { reason = r.reason || 'matched'; break; }
    }
    const isKept = emittedSet.has(line.trim());
    if (!byReason[reason]) byReason[reason] = { kept: 0, dropped: 0 };
    if (isKept) { kept++; byReason[reason].kept++; } else { dropped++; byReason[reason].dropped++; }
  }
  return { rawNonEmptyLines, kept, dropped, byReason };
}

function parseFlags(argv) {
  const flags = {
    json: false, explain: false, raw: false, redact: true, stats: false, stdin: false,
    level: null, aggressive: false, maximum: false, conservative: false, balanced: false, auto: false,
    dryRun: false, preset: null, contextWindow: null, otel: false, safe: false,
    file: null, parser: null,
    exitCode: null, help: false, version: false, unknown: [],
  };
  const rest = [];
  // slimout owns flags up to the wrapped command; the subcommand is allowed one
  // non-flag token, and everything after that belongs to the child verbatim.
  // Scanning the whole argv stole the child's flags (`slimout err npx vitest run
  // --json` consumed --json instead of passing it to vitest).
  let i = 0;
  let sawSub = false;
  while (i < argv.length) {
    const a = argv[i];
    if (a === '--') { i++; break; }
    if (a.startsWith('--')) {
      if (a === '--json') flags.json = true;
      else if (a === '--explain') flags.explain = true;
      else if (a === '--raw') flags.raw = true;
      else if (a === '--no-redact') flags.redact = false;
      else if (a === '--stats') flags.stats = true;
      else if (a === '--stdin') flags.stdin = true;
      else if (a === '--dry-run') flags.dryRun = true;
      else if (a === '--otel') flags.otel = true;
      else if (a === '--aggressive') flags.aggressive = true;
      else if (a === '--maximum') flags.maximum = true;
      else if (a === '--conservative') flags.conservative = true;
      else if (a === '--safe') flags.safe = true; // alias for --conservative
      else if (a === '--balanced') flags.balanced = true;
      else if (a === '--auto') flags.auto = true;
      else if (a === '--help' || a === '-h') flags.help = true;
      else if (a === '--version') flags.version = true;
      else if (a.startsWith('--level=')) flags.level = a.split('=')[1];
      else if (a === '--level' && argv[i + 1] && !argv[i + 1].startsWith('--')) { flags.level = argv[i + 1]; i++; }
      else if (a.startsWith('--preset=')) flags.preset = a.split('=')[1];
      else if (a.startsWith('--file=')) flags.file = a.split('=').slice(1).join('=');
      else if (a === '--file' && argv[i + 1] && !argv[i + 1].startsWith('--')) { flags.file = argv[i + 1]; i++; }
      else if (a.startsWith('--parser=')) flags.parser = a.split('=').slice(1).join('=');
      else if (a === '--parser' && argv[i + 1] && !argv[i + 1].startsWith('--')) { flags.parser = argv[i + 1]; i++; }
      else if (a.startsWith('--context-window=')) flags.contextWindow = parseInt(a.split('=')[1], 10);
      else if (a.startsWith('--window=')) flags.contextWindow = parseInt(a.split('=')[1], 10);
      else if (a.startsWith('--exit-code=')) {
        const n = parseInt(a.split('=')[1], 10);
        flags.exitCode = isNaN(n) ? null : n;
      }
      else if (a.startsWith('--agents=')) flags.agents = a.split('=')[1];
      else if (a === '--global') flags.global = true;
      else if (a === '--uninstall') flags.uninstall = true;
      else if (a === '--show') flags.show = true;
      else if (a === '--yes' || a === '-y') flags.yes = true;
      else if (a === '--project') flags.project = true;
      else if (a === '--legacy') flags.legacy = true;
      else flags.unknown.push(a);
      i++;
      continue;
    }
    if (!sawSub) { sawSub = true; rest.push(a); i++; continue; }
    break;
  }
  for (; i < argv.length; i++) rest.push(argv[i]);
  return { flags, rest };
}

function printHelp() {
  console.log(`slimout v${VERSION} — cut tool-call tokens, keep the signal

Usage:
  slimout init [--agents=...] [--project] [--yes] [--show] [--uninstall] [--legacy]
                                    invisible setup: detect agents, one prompt, done (legacy = CLAUDE.md block)
  slimout hook <claude|opencode>    internal: PreToolUse/plugin adapter (JSON on stdin)
  slimout err [--json] [--explain] [--raw] [--no-redact] [--stats] [--level=...] [--preset=...] [--dry-run] [--stdin] <command>
                                    run <command>; one-line summary on success, only failing details on failure
  slimout gain [--json]                 show cumulative token savings (tokenizer-accurate + cost)
  slimout doctor [--json]               environment/config health checks; exit 1 if any check FAILs
  slimout preview [--file=<path>] [--level=...] [--parser=<name>] [--json]
                                    dry compression report for a file or stdin — no stats recorded, no .slimout writes
  slimout completion <bash|zsh|fish>    print shell completion script
  slimout version                       print version
  slimout [--json] [--raw] [--stats] [--stdin] <command>
                                    run <command>; long output truncated (head/tail)
  echo \"\\$output\" | slimout err --stdin --json   pipe mode

Flags:
  --json        structured JSON { parser, rawChars, emittedChars, tokens, reductionPct, exitCode, output }
                err payloads also carry compression { confidence, criticalCoverage, fieldRetention, fallbackUsed, level }
  --explain     per-line retention trace (why each line was kept or dropped) — richer with scores
  --raw         also write full unfiltered output to .slimout/raw/<timestamp>__<cmd>.log
  --no-redact   disable secret redaction (default: on)
  --stats       include { rawLines, emittedLines, tokens, tokensSaved, costSaved, latencyMs } in --json
    --level=X     safe | balanced | maximum — MEASURED risk tiers (also .slimout/config.json, env SLIMOUT_AGGRESSIVENESS)
    --safe / --balanced / --maximum  force a tier (disables adaptivity); legacy --conservative/--aggressive still work
    --auto        alias for adaptive: per-call confidence ladder, thresholds learned from the benchmark corpus

Tiers are measured risk levels, not sizes — each binds to an empirical
P(information loss) ceiling learned from the captured corpus:
${
  (() => {
    try {
      const model = require('./lib/generated/riskModel.json');
      const { TIERS, tierStats } = require('./risk-model');
      const stats = Object.fromEntries(tierStats(model).map((s) => [s.tier, s]));
      const order = ['maximum', 'balanced', 'safe'];
      return order.map((t) => {
        const s = stats[t];
        const realized = s.approx
          ? `thin holdout (n=${s.n})`
          : `realized ${Math.round((s.realizedLossRate || 0) * 10000) / 100}% over n=${s.n}`;
        return `  ${t.padEnd(9)} P(loss) ≤ ${(Math.round(s.ceiling * 100000) / 1000)}%   [${realized}]`;
      }).join('\n') + `\n  below Safe's bar → passthrough (raw output) · trained AUC ${model.auc}`;
    } catch {
      return '  maximum ≤ 0.1% · balanced ≤ 0.5% · safe ≤ 2% · else passthrough';
    }
  })()
}
   --stdin       read output from stdin instead of running a command
   --exit-code=N force the exit code in --stdin mode (default: sniffed from output)
   --dry-run     show what slimout would do without running the command
   --file=X      preview: read input from a file instead of stdin
   --parser=X    preview: force a parser by name (e.g. vitest, tsc, pytest)
  --preset=X    agent preset: claude-code | codex | cursor | generic (also: env SLIMOUT_PRESET, config.preset)
  --context-window=N  lines of context around each error (also: config.contextWindow, env SLIMOUT_CONTEXT_WINDOW)
  --otel        force OTel/metrics emission for this run (also: config.otel.enabled, env OTEL_EXPORTER_OTLP_ENDPOINT)

  Config file (.slimout/config.json or .slimoutrc.json, also ~/.config/slimout/config.json):
  { \"aggressiveness\": \"balanced\", \"contextWindow\": 2, \"preset\": \"claude-code\",
    \"truncate\": { \"headLines\": 20 }, \"structural\": { \"json\": true, \"ndjson\": true, \"xml\": true, \"sarif\": true },
     \"preservation\": [{ \"pattern\": \"my-error\", \"reason\": \"keep my errors\" }], \"plugins\": [\"./my-parser.js\"] }

Raw-output fallback (config.rawFallback — defaults shown):
  { \"enabled\": true, \"maxRawChars\": 20000, \"minConfidence\": 0.4, \"minReductionPct\": 10 }
  When a filtering pass saves < minReductionPct% of chars OR its compression confidence drops below
  minConfidence, and the raw output is <= maxRawChars chars, slimout emits the redacted raw output instead
  of the filtered text (payload.compression.fallbackUsed = true). Raw fallback still obeys plain-mode
  truncation limits.

classifier.dev fallback (config.classifierDev — DEFAULT: disabled / opt-in):
  { \"enabled\": true, \"endpoint\": \"https://classifier.dev/v1/classify\", \"apiKey\": null, \"timeoutMs\": 2000 }
  Optional network-based line classification for UNRECOGNIZED output only. Engages when the existing
  parser detection + confidence ladder fall through to passthrough on generic/unrecognized output. The
  classifier labels lines (critical, error, warning, assertion, stack, file-location, summary, progress,
  debug, noise, unknown) and produces a compression candidate, but the candidate is THEN re-run through
  slimout's existing preservation machinery: critical-line guarantee + confidence verification. Unknown/low-
  confidence content is ALWAYS preserved; critical lines override classifier output. Any classifier failure
  (network error, timeout, non-2xx, malformed response) returns the original passthrough.
  Set SLIMOUT_CLASSIFIER_DEV=1 to consent to network classification. Project config may provide
  endpoint/apiKey/timeout but cannot enable outbound transmission by itself. Remote custom endpoints
  additionally require SLIMOUT_CLASSIFIER_ALLOW_CUSTOM_ENDPOINT=1; prefer SLIMOUT_CLASSIFIER_API_KEY
  over storing credentials in repository config.

Examples:
  slimout err npm test
  slimout err --json --stats npm test
  slimout err --explain npm test
  slimout err --dry-run npm test
  slimout err --preset=codex --context-window=3 npm test
  cat build.log | slimout err --stdin --json
  cat build.log | slimout preview --level=aggressive --json
  slimout preview --file=build.log --parser=tsc
  slimout doctor --json
  slimout gain --json

Tips:
  • Prefer \`slimout err\` for test/build commands so pass noise disappears.
  • Failed non-JSON runs prepend \`$ <command>\` as the first line so agents know what produced the log.
  • Top-scored critical lines missing after filtering are appended back automatically (critical-line guarantee).
  • Stats live in .slimout/stats.json (nearest ancestor or current dir); raw logs in .slimout/raw/.
  • Token counts use js-tiktoken o200k_base (≈ GPT-4o) when installed, else chars/4 fallback.
`);
}

// User-facing tiers are MEASURED risk levels bound to the trained model's
// band ceilings — see src/risk-model.js TIERS + riskModel.json holdout stats.
const LEVEL_ALIAS = { safe: 'conservative', maximum: 'aggressive' };
const DISPLAY_LEVEL = { conservative: 'safe', aggressive: 'maximum' };
const displayLevel = (l) => DISPLAY_LEVEL[l] || l;

function resolveLevel(flags, cfg) {
  if (flags.level) {
    const canon = LEVEL_ALIAS[flags.level] || flags.level;
    if (VALID_LEVELS.includes(canon)) return canon;
  }
  if (flags.auto) return 'adaptive';
  if (flags.aggressive || flags.maximum) return 'aggressive';
  if (flags.conservative || flags.safe) return 'conservative'; // --safe === Safe tier
  if (flags.balanced) return 'balanced';
  return cfg.aggressiveness;
}

async function main(argv) {
  const { flags: globalFlags, rest: afterGlobal } = parseFlags(argv);
  const [sub, ...restRaw] = afterGlobal;

  if (globalFlags.unknown.length) {
    console.error(`[slimout] unknown option ${JSON.stringify(globalFlags.unknown[0])}; use --help for supported options or -- before the wrapped command`);
    process.exitCode = 2;
    return;
  }

  if (globalFlags.level && !VALID_LEVELS.includes(globalFlags.level)) {
    console.error(`[slimout] unknown level "${globalFlags.level}" (expected: safe|balanced|maximum)`);
    process.exitCode = 2;
    return;
  }

  if (globalFlags.version && !sub) {
    if (globalFlags.json) console.log(JSON.stringify({ version: VERSION }));
    else console.log(`slimout ${VERSION}`);
    return;
  }

  if (!sub || sub === '--help' || sub === '-h' || sub === 'help' || (globalFlags.help && !restRaw.length)) {
    printHelp();
    return;
  }

  if (sub === '--version' || sub === '-v' || sub === 'version') {
    if (globalFlags.json) console.log(JSON.stringify({ version: VERSION }));
    else console.log(`slimout ${VERSION}`);
    return;
  }

  if (sub === 'completion') {
    const shell = (restRaw[0] || '').toLowerCase();
    if (!shell || !['bash', 'zsh', 'fish'].includes(shell)) {
      console.error('Usage: slimout completion <bash|zsh|fish>');
      process.exitCode = 1;
      return;
    }
    process.stdout.write(completionScript(shell));
    return;
  }

  if (sub === 'hook') {
    // Invisible-integration adapters. Read full stdin JSON, emit decision.
    const agent = (restRaw[0] || '').toLowerCase();
    let raw = '';
    try { raw = require('fs').readFileSync(0, 'utf8'); } catch { raw = ''; }
    const { handleClaudeHook, handleOpencodeHook } = require('./integrations');
    const out = agent === 'claude' ? handleClaudeHook(raw)
      : agent === 'opencode' ? handleOpencodeHook(raw)
      : null;
    if (!out) {
      console.error('Usage: slimout hook <claude|opencode>  (hook JSON on stdin)');
      process.exitCode = 2;
      return;
    }
    if (out.stdout) process.stdout.write(out.stdout);
    process.exitCode = out.code || 0;
    return;
  }

  if (sub === 'init') {
    if (restRaw.includes('--help') || restRaw.includes('-h')) { printHelp(); return; }
    // Flags may arrive on either side of the subcommand: parseFlags hoists
    // recognized ones into globalFlags; scan restRaw as the fallback path.
    const agentsArg = globalFlags.agents
      ? `--agents=${globalFlags.agents}`
      : restRaw.find((a) => a.startsWith('--agents='));
    const uninstall = restRaw.includes('--uninstall') || !!globalFlags.uninstall;
    const show = restRaw.includes('--show') || !!globalFlags.show;
    const scope = restRaw.includes('--project') || globalFlags.project ? 'project' : 'global';
    if (agentsArg || uninstall || show) {
      const { integrateAgents } = require('./integrations');
      const agents = agentsArg
        ? agentsArg.split('=')[1].split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)
        : ['claude', 'opencode', 'cursor', 'codex'];
      if (show) {
        const { inspectAgents } = require('./integrations');
        console.log(`slimout integrations (scope: ${scope})`);
        for (const r of inspectAgents(agents, { scope, cwd: process.cwd() })) {
          if (!r.ok) console.log(`  ${r.agent}: error: ${r.error}`);
          else console.log(`  ${r.agent}: ${r.healthy ? 'healthy' : r.installed ? 'stale' : 'not installed'} — ${r.path || r.detail || ''}`);
        }
        return;
      }
      const integrationResults = integrateAgents(agents, { scope, remove: uninstall });
      let integrationFailed = false;
      for (const r of integrationResults) {
        if (!r.ok) { integrationFailed = true; console.error(`[slimout] ${r.agent}: ${r.error}`); continue; }
        if (uninstall && r.preserved) console.log(`[ok] ${r.agent}: non-Slimout file left unchanged (${r.path})`);
        else if (r.removed === false && uninstall) console.log(`[ok] ${r.agent}: nothing to remove (${r.path})`);
        else if (uninstall && r.restored) console.log(`[ok] removed ${r.agent} integration and restored previous file (${r.path})`);
        else if (uninstall) console.log(`[ok] removed ${r.agent} integration (${r.path})`);
        else console.log(`[ok] ${r.agent}: installed -> ${r.path}${r.note ? ` (${r.note})` : ''}`);
      }
      if (!uninstall && !integrationFailed) console.log('[ok] restart your agent session so hooks/MCP servers reload');
      if (integrationFailed) process.exitCode = 1;
      return;
    }

    // ── Invisible setup: detect → one prompt → done. ────────────────────────
    // No lengthy configuration: the default `slimout init` finds the agents
    // this machine actually has and installs the integrations after a single
    // confirmation. The legacy CLAUDE.md-injection flow remains available via
    // `--legacy` for setups that want instructions in-repo instead of hooks.
    const { detectAgents, planInit } = require('./integrations');
    const legacy = restRaw.includes('--legacy') || !!globalFlags.legacy;
    const yesFlag = restRaw.includes('--yes') || restRaw.includes('-y') || !!globalFlags.yes;
    const projectScope = restRaw.includes('--project') || !!globalFlags.project;
    const detections = detectAgents({});
    const plan = planInit({
      detections,
      yes: yesFlag,
      project: projectScope,
      tty: process.stdin.isTTY === true,
    });

    if (legacy) { init(process.cwd()); return; }

    console.log('Detected:');
    for (const d of detections) {
      console.log(`${d.detected ? '\u2713' : '\u2717'} ${d.label}${d.detected ? '' : ' (not found)'}`);
    }
    console.log('');

    if (plan.action === 'none-detected') {
      console.log('No supported coding agents found.');
      console.log('slimout still works standalone: slimout err <command>   |   MCP: node ' + require('./integrations').BIN_PATH + ' mcp');
      return;
    }

    const agentList = plan.agents.join(', ');
    if (plan.action === 'confirm-required') {
      console.log(`Non-interactive session — nothing installed.`);
      console.log(`Run to install for: ${agentList}`);
      console.log(`  slimout init --yes${plan.scope === 'project' ? ' --project' : ''}`);
      return;
    }
    if (plan.action === 'prompt') {
      process.stdout.write(`\nInstall integration? [Y/n] `);
      let answer = '';
      try {
        const readline = require('readline');
        const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
        answer = await new Promise((resolve) => rl.question('', (a) => { rl.close(); resolve(String(a || '').trim().toLowerCase()); }));
      } catch { answer = 'y'; }
      if (answer && !['y', 'yes'].includes(answer)) {
        console.log('Skipped. Re-run anytime with: slimout init');
        return;
      }
    }

    const { integrateAgents } = require('./integrations');
    const integrationResults = integrateAgents(plan.agents, { scope: plan.scope });
    let integrationFailed = false;
    for (const r of integrationResults) {
      if (!r.ok) { integrationFailed = true; console.error(`[slimout] ${r.agent}: ${r.error}`); continue; }
      console.log(`[ok] ${r.agent}: ${r.path}${r.note ? ` (${r.note})` : ''}`);
    }
    console.log('');
    if (integrationFailed) {
      console.error('Some integrations could not be installed. Existing agent configuration was left intact where modification was unsafe.');
      process.exitCode = 1;
      return;
    }
    console.log('Done. Commands are now compressed automatically - use your agent normally.');
    console.log('(restart the agent session once so hooks/MCP servers reload)');
    return;
  }

  if (sub === 'gain') {
    if (restRaw.includes('--help') || restRaw.includes('-h')) { printHelp(); return; }
    const wantJson = globalFlags.json || restRaw.includes('--json');
    const data = load(process.cwd());
    // Enrich with tokenizer info when --json
    if (wantJson) {
      try {
        const { encodingName, costForTokens } = require('./tokens');
        const enc = encodingName();
        // add cost summary
        let totalRaw = 0, totalEmitted = 0;
        for (const v of Object.values(data.commands)) { totalRaw += v.rawChars || 0; totalEmitted += v.emittedChars || 0; }
        const savedTokensApprox = Math.round((totalRaw - totalEmitted) / 4);
        data.tokenizer = enc;
        data.costSaved = { gpt4o: costForTokens(savedTokensApprox, 'gpt-4o'), generic: costForTokens(savedTokensApprox, 'generic') };
      } catch {}
      console.log(JSON.stringify(data, null, 2));
    } else console.log(formatGain(data));
    return;
  }

  if (sub === 'doctor') {
    if (restRaw.includes('--help') || restRaw.includes('-h') || globalFlags.help) { printHelp(); return; }
    const { runDoctor, formatDoctorReport, doctorJson } = require('./doctor');
    const report = runDoctor({ cwd: process.cwd() });
    if (globalFlags.json || restRaw.includes('--json')) console.log(JSON.stringify(doctorJson(report), null, 2));
    else console.log(formatDoctorReport(report));
    process.exitCode = report.anyFail ? 1 : 0;
    return;
  }

  if (sub === 'preview') {
    if (restRaw.includes('--help') || restRaw.includes('-h') || globalFlags.help) { printHelp(); return; }
    const { flags: pf } = parseFlags(restRaw);
    const fsMod = require('fs');

    // Input: --file <path> wins; else piped stdin. A TTY with neither is a usage error.
    // (--file/--parser may arrive on either side of the subcommand token.)
    const inFile = pf.file || globalFlags.file || null;
    const inParser = pf.parser || globalFlags.parser || null;
    let source = 'stdin';
    let input = '';
    try {
      if (inFile) {
        source = 'file';
        input = fsMod.readFileSync(inFile, 'utf8');
      } else if (!process.stdin.isTTY) {
        input = fsMod.readFileSync(0, 'utf8');
      } else {
        console.error('slimout preview: provide --file=<path> or pipe input via stdin');
        process.exitCode = 2;
        return;
      }
    } catch (e) {
      console.error(`[slimout] cannot read ${source}: ${e.message}`);
      process.exitCode = 2;
      return;
    }

    if (pf.level && !VALID_LEVELS.includes(pf.level)) {
      console.error(`[slimout] unknown level "${pf.level}" (expected: safe|balanced|maximum)`);
      process.exitCode = 2;
      return;
    }

    // Config + level resolution — same precedence as `slimout err` (flag > env > config).
    const pcwd = process.cwd();
    let pConfig = loadConfig(pcwd, { applyLevel: false }).config;
    try {
      const { resolvePreset, applyPreset } = require('./presets');
      const presetName = globalFlags.preset || envFirst('SLIMOUT_PRESET','RTK_PRESET') || pConfig.preset;
      const preset = resolvePreset(presetName, envFirst('SLIMOUT_PRESET','RTK_PRESET'), pConfig.preset);
      if (preset) pConfig = applyPreset(pConfig, preset);
    } catch {}
    if (globalFlags.contextWindow != null && !isNaN(globalFlags.contextWindow)) {
      pConfig.contextWindow = Math.max(0, Math.min(10, Math.round(globalFlags.contextWindow)));
    }
    const pLevel = resolveLevel(
      {
        level: pf.level || (globalFlags.level && VALID_LEVELS.includes(globalFlags.level) ? globalFlags.level : null),
        auto: pf.auto || globalFlags.auto,
        aggressive: pf.aggressive || globalFlags.aggressive,
        maximum: pf.maximum || globalFlags.maximum,
        conservative: pf.conservative || globalFlags.conservative,
        safe: pf.safe || globalFlags.safe,
        balanced: pf.balanced || globalFlags.balanced,
      },
      pConfig
    );
    pConfig = applyLevelPolicy(pConfig, pLevel);

    const { runPreview } = require('./preview');
    const report = runPreview({
      output: input,
      commandArgv: [],
      level: pLevel,
      parserName: inParser,
      redactEnabled: globalFlags.redact && pf.redact,
      config: pConfig,
    });
    if (report.error) {
      console.error(`[slimout] ${report.error}`);
      process.exitCode = 2;
      return;
    }
    if (globalFlags.json || pf.json) {
      console.log(JSON.stringify(report));
    } else {
      const out = [
        'slimout preview — dry compression report (no side effects)',
        `  source        ${inFile ? `file ${inFile}` : 'stdin'}`,
        `  parser        ${report.parser}`,
        `  level         ${report.level}`,
        `  raw           ${report.rawChars} chars (~${report.rawTokens} tokens)`,
        `  emitted       ${report.emittedChars} chars (~${report.emittedTokens} tokens)`,
        `  reduction     ${report.reductionPct}%`,
        `  confidence    ${report.compression.confidence} (critical ${report.compression.criticalCoverage}, fields ${report.compression.fieldRetention})`,
        `  fallbackUsed  ${report.compression.fallbackUsed}`,
        '',
        `kept sample lines (${report.keptSamples.length}/12):`,
        ...report.keptSamples.map((l) => `  | ${l.slice(0, 160)}`),
        '',
        `top dropped reasons (${Math.min(6, report.droppedReasons.length)}):`,
        ...(report.droppedReasons.length
          ? report.droppedReasons.map((d) => `  ${String(d.count).padStart(5)}×  ${d.reason}`)
          : ['  (none)']),
      ];
      console.log(out.join('\n'));
    }
    return;
  }

  // Config and level resolution
  const cwd = process.cwd();
  let { config: baseConfig } = loadConfig(cwd, { applyLevel: false });
  // Preset resolution (flag > env > config)
  try {
    const { resolvePreset, applyPreset } = require('./presets');
    const presetName = globalFlags.preset || envFirst('SLIMOUT_PRESET','RTK_PRESET') || baseConfig.preset;
    const preset = resolvePreset(presetName, envFirst('SLIMOUT_PRESET','RTK_PRESET'), baseConfig.preset);
    if (preset) baseConfig = applyPreset(baseConfig, preset);
  } catch {}
  // Context window override
  if (globalFlags.contextWindow != null && !isNaN(globalFlags.contextWindow)) {
    baseConfig.contextWindow = Math.max(0, Math.min(10, Math.round(globalFlags.contextWindow)));
  }
  const effLevel = resolveLevel(globalFlags, baseConfig);
  baseConfig = applyLevelPolicy(baseConfig, effLevel);

  if (sub === 'err') {
    if (restRaw.includes('--help') || restRaw.includes('-h') || globalFlags.help) { printHelp(); return; }
    const { flags, rest } = parseFlags(restRaw);
    if (flags.level && !VALID_LEVELS.includes(flags.level)) {
      console.error(`[slimout] unknown level "${flags.level}" (expected: safe|balanced|maximum)`);
      process.exitCode = 2;
      return;
    }
    if (globalFlags.json) flags.json = true;
    if (globalFlags.raw) flags.raw = true;
    if (globalFlags.explain) flags.explain = true;
    if (!globalFlags.redact) flags.redact = false;
    if (globalFlags.stats) flags.stats = true;
    if (globalFlags.stdin) flags.stdin = true;
    if (globalFlags.aggressive) flags.aggressive = true;
    if (globalFlags.maximum) flags.maximum = true;
    if (globalFlags.conservative) flags.conservative = true;
    if (globalFlags.safe) flags.safe = true;
    if (globalFlags.balanced) flags.balanced = true;
    if (globalFlags.auto) flags.auto = true;
    if (globalFlags.level) flags.level = globalFlags.level;
    if (globalFlags.dryRun) flags.dryRun = true;
    if (globalFlags.preset) flags.preset = globalFlags.preset;
    if (globalFlags.contextWindow != null) flags.contextWindow = globalFlags.contextWindow;
    if (globalFlags.otel) flags.otel = true;

    let { config } = loadConfig(cwd, { applyLevel: false });
    // apply preset again for err subcommand
    try {
      const { resolvePreset, applyPreset } = require('./presets');
      const presetName = flags.preset || globalFlags.preset || envFirst('SLIMOUT_PRESET','RTK_PRESET') || config.preset;
      const preset = resolvePreset(presetName, envFirst('SLIMOUT_PRESET','RTK_PRESET'), config.preset);
      if (preset) config = applyPreset(config, preset);
    } catch {}
    if (flags.contextWindow != null && !isNaN(flags.contextWindow)) config.contextWindow = Math.max(0, Math.min(10, Math.round(flags.contextWindow)));
    const finalLevel = resolveLevel(flags, config);
    config = applyLevelPolicy(config, finalLevel);
    // OTel flag
    if (flags.otel) config.otel = { ...(config.otel || {}), enabled: true };

    // Dry-run: do not execute
    if (flags.dryRun) {
      const proposedParser = pickParser(flags.stdin ? ['npm', 'test'] : (rest.length ? rest : ['npm', 'test']), null);
      const payload = {
        dryRun: true,
        parser: proposedParser.name,
        level: finalLevel === 'adaptive' ? 'adaptive (measured-risk)' : displayLevel(finalLevel),
        contextWindow: config.contextWindow,
        preset: config.preset || null,
        command: flags.stdin ? 'stdin' : (safeCommandText(rest) || '(no command)'),
        configPath: loadConfig(cwd).path,
        wouldRedact: flags.redact,
        wouldWriteRaw: flags.raw,
      };
      if (flags.json) console.log(JSON.stringify(payload, null, 2));
      else {
        console.log(`[slimout dry-run] parser=${payload.parser} level=${payload.level} preset=${payload.preset || 'none'} contextWindow=${payload.contextWindow}`);
        console.log(`[slimout dry-run] command: ${payload.command}`);
        if (payload.configPath) console.log(`[slimout dry-run] config: ${payload.configPath}`);
        console.log(`[slimout dry-run] redact=${payload.wouldRedact} raw=${payload.wouldWriteRaw}`);
      }
      return;
    }

    let output;
    let exitCode;
    let label;
    const startMs = Date.now();

    if (flags.stdin) {
      const fs = require('fs');
      let stdin = '';
      if (!process.stdin.isTTY) {
        try { stdin = fs.readFileSync(0, 'utf8'); } catch { stdin = ''; }
      }
      output = stdin;
      // Fabricated by content sniffing — stdin has no real exit status. An
      // explicit --exit-code=<n> overrides the guess; a log merely containing
      // the word "error" no longer has to fail silently.
      exitCode = flags.exitCode != null ? flags.exitCode
        : (/FAIL|Error|error TS\d+|Failed to compile|::error::|BUILD (FAILURE|FAILED)/i.test(output) ? 1 : 0);
      label = 'stdin';
      if (output.includes('\u0000')) output = output.replace(/\u0000/g, '[NUL]');
    } else {
      if (!rest.length) {
        console.error('slimout err: missing command. Example: slimout err npm test  (or: cat log | slimout err --stdin)');
        process.exitCode = 1;
        return;
      }
      const res = runCommand(rest);
      output = res.output;
      exitCode = res.exitCode;
      label = commandLabel(rest);
      if (output.includes('\u0000')) output = output.replace(/\u0000/g, '[NUL]');
    }

    // ANSI stripping + safe decode before parsing (preserves error lines)
    try {
      const { stripAnsi, safeDecode } = require('./ansi');
      output = safeDecode(output);
      // Keep original for raw logs; stripped version for parsing
      var outputStripped = stripAnsi(output);
    } catch { var outputStripped = output; }

    const rawChars = outputStripped.length;
    // NOTE: level selection is no longer a pre-run guess from output size.
    // In adaptive mode (the default) the strength is chosen per call, after
    // parser detection, by walking the confidence ladder in src/adaptive.js.
    let parser = flags.stdin ? pickParser(['npm', 'test'], outputStripped) : pickParser(rest.length ? rest : ['npm', 'test'], outputStripped);
    let effectiveParser = parser;
    if (flags.stdin) {
      // pickParser already sniffed; keep it
      effectiveParser = parser;
    }
    // Plugin override: if any plugin matches argv, prefer it
    let pluginParser = null;
    try {
      const { loadPlugins } = require('./plugins');
      const plugins = loadPlugins(cwd, config);
      for (const p of plugins) {
        if (typeof p.detect === 'function' && p.detect(flags.stdin ? ['stdin'] : rest, outputStripped)) { pluginParser = p; break; }
        if (!p.detect && p.name && outputStripped.includes(p.name)) { pluginParser = p; break; }
      }
      if (pluginParser) effectiveParser = pluginParser;
    } catch {}

    // User preservation rules: augment effectiveParser.rules for explain and also ensure filtering keeps them
    let preservationRules = [];
    try {
      const { loadPreservationRules } = require('./plugins');
      preservationRules = loadPreservationRules(cwd, config);
    } catch {}

    // Tokenizer module is cheap to require; the ENCODER is not. Loading the
    // o200k ranks costs well over a second on a cold process, and countTokens
    // used to run unconditionally here even though the plain-text path never
    // prints a token count. Counting is now done lazily, only when something
    // will actually report it.
    const tokenizerMod = require('./tokens');
    let rawTokens = null;
    const getRawTokens = () => (rawTokens == null ? (rawTokens = tokenizerMod.countTokens(outputStripped)) : rawTokens);

    // Filter
    let adaptiveResult = null;
    let filtered;
    try {
      const maxLines = (config.parsers[effectiveParser.name] && config.parsers[effectiveParser.name].maxLines) || 60;
      if (flags.auto || finalLevel === 'adaptive') {
        // Core algorithm: walk aggressive → balanced → conservative, keep the
        // strongest rung whose measured confidence clears its learned bar,
        // pass through raw when nothing does. `--auto` is an alias.
        const { filterAdaptiveAsync } = require('./adaptive');
        adaptiveResult = await filterAdaptiveAsync({
          output: outputStripped,
          exitCode,
          parser: effectiveParser,
          contextWindow: config.contextWindow,
          preservationRules,
          classifier: config.classifierDev,
        });
        filtered = { emitted: adaptiveResult.output, parser: effectiveParser.name };
      } else {
        filtered = effectiveParser.filter(outputStripped, exitCode, { maxLines, contextWindow: config.contextWindow, preservationRules });
      }
    } catch (e) {
      filtered = { emitted: outputStripped.split('\n').slice(-30).join('\n'), parser: effectiveParser.name };
    }
    let emitted = filtered.emitted;
    // Structural pass on failure: use original stripped output for document-level transforms
    if (exitCode !== 0) {
      const lines = emitted.split('\n').filter(Boolean);
      const structured = applyStructural(lines, outputStripped, config);
      if (structured && structured.length) emitted = structured.join('\n');
    }
    // Also ensure preservation rules are applied post-structural: if any preservation line was dropped, add it
    if (preservationRules.length && exitCode !== 0) {
      const emittedSet = new Set(emitted.split('\n').map(l=>l.trim()));
      const missing = [];
      const srcLines = outputStripped.split('\n');
      for (const r of preservationRules) {
        for (const line of srcLines) if (r.re.test(line) && !emittedSet.has(line.trim())) missing.push(line);
      }
      if (missing.length) emitted = emitted + '\n' + missing.slice(0, 20).join('\n');
    }

    // Context window expansion via prioritize (causal context)
    if (config.contextWindow > 0 && exitCode !== 0) {
      try {
        const { prioritizeLines } = require('./prioritize');
        const srcLines = outputStripped.split('\n');
        // Build keep set from emitted lines
        const emittedSet = new Set(emitted.split('\n').map(l=>l.trim()).filter(Boolean));
        const keepIdx = new Set();
        srcLines.forEach((l, i) => { if (emittedSet.has(l.trim())) keepIdx.add(i); });
        if (keepIdx.size) {
          const { withContext } = require('./prioritize');
          const expanded = withContext(srcLines, keepIdx, config.contextWindow);
          // Only expand if not already huge
          if (expanded.length <= (config.parsers[effectiveParser.name]?.maxLines || 60) * 1.2) {
            emitted = expanded.map(i=>srcLines[i]).join('\n');
          }
        }
      } catch {}
    }

    // Critical-line guarantee: top-scored raw lines the filter dropped are
    // appended back (up to 10, original order, no extra header) so root
    // causes can't be lost. Wired BEFORE redaction/fallback so confidence
    // reflects this guaranteed state.
    try {
      const { applyCriticalGuarantee } = require('./confidence');
      emitted = applyCriticalGuarantee(outputStripped, emitted).text;
    } catch {}

    // Compression confidence of the guaranteed (pre-redaction) state.
    let compressionConfidence = null;
    let compressionCoverage = null;
    let compressionFieldRetention = null;
    try {
      const { computeConfidence } = require('./confidence');
      const conf = computeConfidence({ rawText: outputStripped, emittedText: emitted });
      compressionConfidence = conf.confidence;
      compressionCoverage = conf.details.criticalCoverage;
      compressionFieldRetention = conf.details.fieldRetention;
    } catch {}

    let redactedCore;
    let redactions = [];
    try {
      const r = redact(emitted, { enabled: flags.redact });
      redactedCore = r.text;
      redactions = r.redactions;
    } catch { redactedCore = emitted; }

    // Automatic raw-output fallback: when the filtering pass barely helps
    // (reduction below minReductionPct OR confidence below minConfidence) and
    // the raw output fits under maxRawChars, emit the ansi-stripped, redacted
    // RAW output instead of the filtered text. Plain-mode truncation rules
    // still apply to the fallback body.
    let fallbackUsed = false;
    try {
      const { resolveRawFallback, shouldFallbackToRaw } = require('./confidence');
      const rf = resolveRawFallback(config);
      const filteredReductionPct = rawChars ? Math.round((1 - redactedCore.length / rawChars) * 100) : 0;
      if (rf.enabled && shouldFallbackToRaw({
        reductionPct: filteredReductionPct,
        confidence: compressionConfidence == null ? 1 : compressionConfidence,
        rawChars,
        rawFallback: rf,
      })) {
        fallbackUsed = true;
        const { text: rawRedactedText } = redact(outputStripped, { enabled: flags.redact });
        // Fail-open passthrough must not be re-capped by plain-mode limits:
        // too much output beats silently removed critical information.
        if (adaptiveResult && adaptiveResult.failOpen) {
          redactedCore = rawRedactedText;
        } else {
          const { emitted: truncatedRaw } = truncate(rawRedactedText, config.truncate);
          redactedCore = truncatedRaw;
        }
      }
    } catch {}

    // The level that actually ran: in adaptive mode this is what the ladder
    // chose, not what the user or config named.
    const effectiveLevel = adaptiveResult ? adaptiveResult.level : finalLevel;

    const compression = {
      confidence: compressionConfidence != null ? Math.round(compressionConfidence * 1000) / 1000 : null,
      criticalCoverage: compressionCoverage != null ? Math.round(compressionCoverage * 1000) / 1000 : null,
      fieldRetention: compressionFieldRetention != null ? Math.round(compressionFieldRetention * 1000) / 1000 : null,
      fallbackUsed,
      level: displayLevel(effectiveLevel),
    };
    if (adaptiveResult) {
      compression.adaptive = {
        thresholdsSource: adaptiveResult.thresholdsUsed.source,
        accept: adaptiveResult.thresholdsUsed.accept,
        passthroughBelow: adaptiveResult.thresholdsUsed.passthroughBelow,
        riskBands: adaptiveResult.thresholdsUsed.riskBands,
        risk: adaptiveResult.risk || null,
        ladder: (adaptiveResult.attempts || []).map((a) => ({
          level: a.level, confidence: a.confidence, threshold: a.threshold, accepted: a.accepted,
          vetoReason: a.vetoReason || undefined,
        })),
        reason: adaptiveResult.reason || null,
        failOpen: !!adaptiveResult.failOpen,
        failOpenReason: adaptiveResult.failOpenReason || null,
        ...(adaptiveResult.classifier ? { classifier: adaptiveResult.classifier } : {}),
      };
    }

    // Command header preservation: failing non-JSON output gets `$ <command>`
    // as its first line so agents know what produced it (skipped for stdin).
    const commandHeader = (!flags.stdin && exitCode !== 0 && rest.length && !/^\s*[[{]/.test(redactedCore))
      ? `$ ${safeCommandText(rest)}`
      : null;

    const rawLines = outputStripped.split('\n').length;
    const emittedLines = redactedCore ? redactedCore.split('\n').length : 0;
    const latencyMs = Date.now() - startMs;

    // Token accounting is computed only when something will actually report it
    // (--json / --stats / --explain / OTel). The plain-text path below prints
    // chars and never mentions tokens, so it must not pay to load the encoder.
    const wantsTokens = flags.json || flags.stats || flags.explain || (config.otel && config.otel.enabled);
    let emittedTokens = 0;
    let tokensSaved = 0;
    let costSaved = 0;
    let tokenizerName = 'chars/4';
    if (wantsTokens) {
      rawTokens = getRawTokens();
      emittedTokens = tokenizerMod.countTokens(redactedCore);
      tokensSaved = Math.max(0, rawTokens - emittedTokens);
      costSaved = tokenizerMod.costForTokens(tokensSaved, 'gpt-4o');
      tokenizerName = tokenizerMod.encodingName();
    }

    // OTel emission
    try {
      const { emitMetrics } = require('./otel');
      emitMetrics({ cwd, parser: effectiveParser.name, rawChars, emittedChars: redactedCore.length, tokensSaved, durationMs: latencyMs, exitCode, config });
    } catch {}

    if (flags.explain && flags.json) {
      const lines = outputStripped.split('\n').filter((l) => l.length > 0);
      let explained = explainLines(lines, (effectiveParser.rules || []).concat(preservationRules.map(r=>({re:r.re, keep:r.keep, reason:r.reason}))));
      // Enrich explain with semantic scores when available
      try {
        const { scoreLine } = require('./prioritize');
        explained = explained.map(e => ({ ...e, score: scoreLine(e.line) }));
      } catch {}
      const rawInfo = flags.raw ? writeRaw(cwd, label, output) : null;
      const payload = {
        parser: effectiveParser.name,
        command: flags.stdin ? 'stdin' : safeCommandText(rest),
        exitCode,
        rawChars,
        emittedChars: redactedCore.length,
        reductionPct: rawChars ? Math.round((1 - redactedCore.length / rawChars) * 100) : 0,
        rawTokens,
        emittedTokens,
        tokensSaved,
        costSaved,
        costSavedFormatted: tokenizerMod.formatCost(costSaved),
        tokenizer: tokenizerName,
        latencyMs,
        latencyFormatted: `${latencyMs}ms`,
        contextWindow: config.contextWindow,
        preset: config.preset || null,
        level: displayLevel(effectiveLevel),
        compression,
        parserBehaviorVersion: require('./parsers').PARSER_BEHAVIOR_VERSION,
        removals: removalSummary(outputStripped, (effectiveParser.rules || []).concat(preservationRules.map(r=>({re:r.re, keep:r.keep, reason:r.reason}))), redactedCore),
        redacted: redactions.length > 0,
        redactions,
        rawLog: rawInfo ? rawInfo.path : null,
        output: redactedCore,
        explain: explained,
      };
      if (flags.stats) Object.assign(payload, { rawLines, emittedLines, level: displayLevel(effectiveLevel) });
      console.log(JSON.stringify(payload));
      record(cwd, flags.stdin ? 'stdin' : label, rawChars, redactedCore.length);
      process.exitCode = exitCode;
      return;
    }

    if (flags.explain) {
      const lines = outputStripped.split('\n').filter((l) => l.length > 0);
      let explained = explainLines(lines, (effectiveParser.rules || []).concat(preservationRules.map(r=>({re:r.re, keep:r.keep, reason:r.reason}))));
      try {
        const { scoreLine } = require('./prioritize');
        explained = explained.map(e => ({ ...e, score: scoreLine(e.line) }));
      } catch {}
      const trace = formatExplain(explained);
      console.log((commandHeader ? commandHeader + '\n' : '') + redactedCore + '\n\n' + trace);
      if (flags.stats) console.error(`[slimout] stats: raw ${rawChars} chars / ${rawLines} lines → emitted ${redactedCore.length} chars / ${emittedLines} lines (~${tokensSaved} tokens saved, ${tokenizerMod.formatCost(costSaved)}) level=${finalLevel} preset=${config.preset||'none'} window=${config.contextWindow} tok=${tokenizerName} ${latencyMs}ms`);
      if (flags.raw) writeRaw(cwd, label, output);
      record(cwd, flags.stdin ? 'stdin' : label, rawChars, redactedCore.length);
      process.exitCode = exitCode;
      return;
    }

    const rawInfo = flags.raw ? writeRaw(cwd, label, output) : null;
    const rawPath = rawInfo ? rawInfo.path : null;

    if (flags.json) {
      const payload = {
        parser: effectiveParser.name,
        command: flags.stdin ? 'stdin' : safeCommandText(rest),
        exitCode,
        rawChars,
        emittedChars: redactedCore.length,
        reductionPct: rawChars ? Math.round((1 - redactedCore.length / rawChars) * 100) : 0,
        rawTokens,
        emittedTokens,
        tokensSaved,
        costSaved,
        tokenizer: tokenizerName,
        latencyMs,
        level: displayLevel(effectiveLevel),
        compression,
        parserBehaviorVersion: require('./parsers').PARSER_BEHAVIOR_VERSION,
        removals: removalSummary(outputStripped, (effectiveParser.rules || []).concat(preservationRules.map(r=>({re:r.re, keep:r.keep, reason:r.reason}))), redactedCore),
        contextWindow: config.contextWindow,
        preset: config.preset || null,
        redacted: redactions.length > 0,
        redactions,
        rawLog: rawPath,
        output: redactedCore,
      };
      if (flags.stats) Object.assign(payload, { rawLines, emittedLines, tokensSaved, costSaved, tokenizer: tokenizerName, latencyMs, level: effectiveLevel });
      console.log(JSON.stringify(payload));
    } else {
      if (redactedCore) console.log((commandHeader ? commandHeader + '\n' : '') + redactedCore);
      if (flags.stats) console.error(`[slimout] stats: ${rawChars}→${redactedCore.length} chars (${rawChars ? Math.round((1 - redactedCore.length / rawChars) * 100) : 0}% saved, ~${tokensSaved} tokens ${tokenizerName}, ${tokenizerMod.formatCost(costSaved)} saved, ${rawLines}→${emittedLines} lines, ${latencyMs}ms) level=${finalLevel}`);
      if (rawPath) console.error(`[slimout] raw log: ${rawPath}`);
    }
    record(cwd, flags.stdin ? 'stdin' : label, rawChars, redactedCore.length);
    process.exitCode = exitCode;
    return;
  }

  // Plain `slimout <command>` — truncate (+ stdin pipe)
  const commandArgv = afterGlobal;
  if (globalFlags.stdin && !commandArgv.length) {
    const fs = require('fs');
    let stdin = '';
    if (!process.stdin.isTTY) { try { stdin = fs.readFileSync(0, 'utf8'); } catch { stdin = ''; } }
    if (stdin.includes('\u0000')) stdin = stdin.replace(/\u0000/g, '[NUL]');
    try { const { stripAnsi, safeDecode } = require('./ansi'); stdin = safeDecode(stripAnsi(stdin)); } catch {}
    const { emitted: truncated, truncated: didTruncate } = truncate(stdin, baseConfig.truncate);
    const { text: redacted, redactions } = redact(truncated, { enabled: globalFlags.redact });
    const rawInfo = globalFlags.raw ? writeRaw(cwd, 'stdin', stdin) : null;
    // Lazy: the plain write path below never mentions tokens, so loading the
    // o200k encoder there would cost a number nobody sees.
    const tk = () => require('./tokens');
    const stdinTokenStats = () => {
      const t = tk();
      const rawTokens = t.countTokens(stdin);
      const emittedTokens = t.countTokens(redacted);
      return { rawTokens, emittedTokens, tokensSaved: Math.max(0, rawTokens - emittedTokens), tokenizer: t.encodingName() };
    };
    if (globalFlags.json) {
      console.log(JSON.stringify(Object.assign({ parser: 'truncate', command: 'stdin', exitCode: 0, rawChars: stdin.length, emittedChars: redacted.length, truncated: didTruncate, redacted: redactions.length > 0, redactions, rawLog: rawInfo ? rawInfo.path : null, output: redacted }, stdinTokenStats())));
    } else {
      process.stdout.write(redacted.endsWith('\n') ? redacted : `${redacted}\n`);
      if (rawInfo) console.error(`[slimout] raw log: ${rawInfo.path}`);
      if (globalFlags.stats) { const ts = stdinTokenStats(); console.error(`[slimout] stats: ${stdin.length}→${redacted.length} chars (~${ts.tokensSaved} tokens ${ts.tokenizer} saved)`); }
    }
    record(cwd, 'stdin', stdin.length, redacted.length);
    return;
  }
  if (!commandArgv.length) {
    printHelp();
    return;
  }
  const mergeJson = globalFlags.json;
  const mergeRaw = globalFlags.raw;
  const mergeRedact = globalFlags.redact;
  const wantStats = globalFlags.stats;
  if (globalFlags.dryRun) {
    const payload = { dryRun: true, parser: 'truncate', level: effLevel, command: commandArgv.join(' '), configPath: loadConfig(cwd).path };
    if (mergeJson) console.log(JSON.stringify(payload, null, 2));
    else console.log(`[slimout dry-run] truncate level=${effLevel} command: ${payload.command}`);
    return;
  }

  const { output, exitCode } = runCommand(commandArgv);
  let safeOutput = output.includes('\u0000') ? output.replace(/\u0000/g, '[NUL]') : output;
  try { const { stripAnsi, safeDecode } = require('./ansi'); safeOutput = safeDecode(stripAnsi(safeOutput)); } catch {}
  const { emitted: truncated, truncated: didTruncate } = truncate(safeOutput, baseConfig.truncate);
  const { text: redacted, redactions } = redact(truncated, { enabled: mergeRedact });
  const emitted = redacted;
  const rawInfo = mergeRaw ? writeRaw(cwd, commandLabel(commandArgv), safeOutput) : null;
  const rawPath = rawInfo ? rawInfo.path : null;

  if (mergeJson) {
    const t = require('./tokens');
    const rawTokens = t.countTokens(safeOutput);
    const emittedTokens = t.countTokens(emitted);
    const payload = { parser: 'truncate', command: commandArgv.join(' '), exitCode, rawChars: safeOutput.length, emittedChars: emitted.length, rawTokens, emittedTokens, tokensSaved: Math.max(0, rawTokens-emittedTokens), tokenizer: t.encodingName(), truncated: didTruncate, redacted: redactions.length > 0, redactions, rawLog: rawPath, output: emitted };
    if (wantStats) Object.assign(payload, { rawLines: safeOutput.split('\n').length, emittedLines: emitted.split('\n').length, tokensSaved: Math.max(0, rawTokens-emittedTokens), level: effLevel });
    console.log(JSON.stringify(payload));
  } else {
    process.stdout.write(emitted.endsWith('\n') ? emitted : `${emitted}\n`);
    if (wantStats) {
      // Only the --stats line needs the encoder, so load it here rather than
      // unconditionally for every plain truncate run.
      const t = require('./tokens');
      const saved = Math.max(0, t.countTokens(safeOutput) - t.countTokens(emitted));
      console.error(`[slimout] stats: ${safeOutput.length}→${emitted.length} chars (~${saved} tokens ${t.encodingName()} saved)`);
    }
    if (rawPath) console.error(`[slimout] raw log: ${rawPath}`);
  }
  record(cwd, commandLabel(commandArgv), safeOutput.length, emitted.length);
  process.exitCode = exitCode;
}

// safeCommandText is exported so the secret-redaction contract can be tested
// directly, not only through a spawned CLI run.
module.exports = { main, commandLabel, safeCommandText, VERSION, parseFlags };
