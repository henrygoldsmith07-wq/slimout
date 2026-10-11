'use strict';

const { runCommand } = require('./run');
const { truncate } = require('./truncate');
const { record, load, formatGain } = require('./stats');
const { init } = require('./init');
const { pickParser } = require('./parsers');
const { redact } = require('./redact');
const { writeRaw } = require('./raw');
const { explainLines, formatExplain, annotateActualRetention, formatDecisionSummary } = require('./explain');
const { loadConfig, VALID_LEVELS, applyLevelPolicy } = require('./config');
const { completionScript } = require('./completion');

const VERSION = require('../package.json').version;

/**
 * Extract the safety facts from a pipeline result for `stats.record`.
 *
 * These were computed per call and then discarded, which is why the project
 * profile could not report them. Reading them off the result keeps one source of
 * truth: the pipeline decides, stats only stores.
 *
 * `contentRemoved` is what makes the recoverable counters meaningful — without
 * it, a passthrough (nothing removed) would be counted as "not recoverable".
 */
function safetyOutcomes(result) {
  if (!result) return null;
  const ad = result.adaptiveDetail || {};
  const removed = typeof result.rawChars === 'number' && typeof result.emittedChars === 'number'
    ? result.rawChars > result.emittedChars
    : null;
  return {
    failOpen: ad.failOpen === true,
    failOpenKind: ad.failOpenKind || null,
    redactions: Array.isArray(result.redactions) ? result.redactions.length : 0,
    contentRemoved: removed,
    recoverable: removed === true ? !!result.recovery : null,
    policyMatched: !!(result.policies && result.policies.matched && result.policies.matched.length),
  };
}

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
      else if (a.startsWith('--top=')) {
        const n = parseInt(a.split('=')[1], 10);
        flags.top = isNaN(n) || n < 1 ? null : n;
      }
      else if (a === '--top' && argv[i + 1] && !argv[i + 1].startsWith('--')) {
        const n = parseInt(argv[i + 1], 10);
        flags.top = isNaN(n) || n < 1 ? null : n;
        i++;
      }
      else if (a === '--global') flags.global = true;
      else if (a === '--uninstall') flags.uninstall = true;
      else if (a === '--show') flags.show = true;
      else if (a === '--yes' || a === '-y') flags.yes = true;
      else if (a === '--project') flags.project = true;
      else if (a === '--legacy') flags.legacy = true;
      else if (a === '--importance') flags.importance = true;
      else if (a === '--all') flags.all = true;
      else if (a === '--list') flags.list = true;
      else if (a === '--delta') flags.delta = true;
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
  slimout context [--all] [--importance] [--json]
                                    what slimout removed and kept recoverable; --importance ranks it
  slimout expand <ref> [--json]         recover the original text behind a §slimout:ref:<id>§ handle
  slimout inspect <ref> [--json]        metadata + integrity check for one reference
  slimout importance [--file=<path>] [--top=N] [--json]
                                    rank which lines matter most, with the signals behind each rank
  slimout profile [--json]              what this project actually runs: hot commands, worst reduction, repeats
  slimout doctor [--json]               environment/config health checks; exit 1 if any check FAILs
  slimout preview [--file=<path>] [--level=...] [--parser=<name>] [--json]
                                    dry compression report for a file or stdin — no stats recorded, no .slimout writes
  slimout ai [--tier=small|medium|frontier] [--model=<id>] [--json] [--stdin] <prompt>
                                     send <prompt> to a live model (default tier: small/cheap).
                                     Degrades to a clear "no provider keys configured" notice when no
                                     SLIMOUT_AI_MODEL / provider env var is set — never crashes.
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
  --delta       on a repeat run, emit only the new lines plus a delta header.
                Opt-in; fires only when the output mostly repeats an earlier run,
                and the full text stays recoverable via the printed reference.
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

  // `slimout --stdin` (pipe text through the truncate compressor) is a valid
  // no-subcommand invocation — the help guard below must not swallow it. Any
  // other no-subcommand form still prints help.
  if (!sub && !globalFlags.stdin) { printHelp(); return; }
  if (sub === '--help' || sub === '-h' || sub === 'help' || (globalFlags.help && !restRaw.length)) { printHelp(); return; }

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

  // ---------------------------------------------------------------------------
// Context store: what was removed, and how to get it back.
// ---------------------------------------------------------------------------
if (sub === 'context' || sub === 'inspect' || sub === 'expand') {
  if (restRaw.includes('--help') || restRaw.includes('-h') || globalFlags.help) { printHelp(); return; }
  const { ContextStore, normalizeRef, describeRecovery } = require('./context');
  const wantJson = globalFlags.json || restRaw.includes('--json');
  const store = new ContextStore({ cwd: process.cwd() });

  if (sub === 'context') {
    // `--importance` ranks what in the stored output matters most, so a user can
    // see WHY something was worth keeping rather than trusting the compressor.
    if (globalFlags.importance || restRaw.includes('--importance')) {
      const { importance } = require('./context');
      const entries = store.list({ limit: 20 });
      if (wantJson) {
        console.log(JSON.stringify(entries.map((e) => {
          const text = store.get(e.id);
          return { id: e.id, command: e.command, importance: text ? importance.scoreDocument(text) : null };
        }), null, 2));
        return;
      }
      if (!entries.length) { console.log('No stored context yet.'); return; }
      for (const e of entries) {
        const text = store.get(e.id);
        if (!text) continue;
        const doc = importance.scoreDocument(text);
        console.log(`§slimout:ref:${e.id}§  ${e.command || e.kind}`);
        console.log(`  Importance: ${doc.band.toUpperCase()}`);
        console.log(`  Reason: ${doc.summary}`);
        if (doc.signals.length) {
          for (const s of doc.signals.slice(0, 5)) {
            console.log(`    - ${s.reason} (${s.count}×)`);
          }
        }
        console.log('');
      }
      return;
    }
    const entries = store.list({ limit: (globalFlags.all || restRaw.includes('--all')) ? 500 : 50 });
    if (wantJson) {
      console.log(JSON.stringify({ entries, dir: store.dir, totalBytes: store.totalBytes() }, null, 2));
      return;
    }
    if (!entries.length) {
      console.log('No stored context yet.');
      console.log('When a command is compressed, anything removed stays recoverable here.');
      console.log(`Store: ${store.dir}`);
      return;
    }
    console.log(`Stored context — ${entries.length} entr${entries.length === 1 ? 'y' : 'ies'}, ${Math.round(store.totalBytes() / 1024)} KB\n`);
    for (const e of entries) {
      const when = e.createdAt ? e.createdAt.replace('T', ' ').slice(0, 19) : 'unknown time';
      const what = e.command || e.kind || 'output';
      console.log(`  §slimout:ref:${e.id}§  ${String(e.lines).padStart(6)} lines  ${when}`);
      console.log(`      ${what}${e.parser ? `  (${e.parser})` : ''}${e.present === false ? '  [content evicted]' : ''}`);
    }
    console.log(`\nRecover one:  slimout expand §slimout:ref:<id>§`);
    console.log(`Store: ${store.dir}`);
    return;
  }

  const token = restRaw.find((a) => !a.startsWith('-'));
  const id = normalizeRef(token || '');
  if (!id) {
    console.error(sub === 'expand'
      ? 'Usage: slimout expand §slimout:ref:<id>§'
      : 'Usage: slimout inspect §slimout:ref:<id>§');
    process.exitCode = 1;
    return;
  }

  if (sub === 'inspect') {
    const meta = store.stat(id);
    if (!meta) {
      console.error(`No context stored for ${id} in this project.`);
      console.error('References are project-scoped: a reference from another project will not resolve here.');
      process.exitCode = 1;
      return;
    }
    if (wantJson) { console.log(JSON.stringify(meta, null, 2)); return; }
    console.log(`Reference   §slimout:ref:${meta.id}§`);
    console.log(`Stored      ${meta.createdAt}`);
    console.log(`Kind        ${meta.kind || 'output'}`);
    if (meta.command) console.log(`Command     ${meta.command}`);
    if (meta.parser) console.log(`Parser      ${meta.parser}`);
    console.log(`Size        ${meta.lines} lines, ${meta.bytes} bytes`);
    console.log(`Integrity   ${meta.present === false ? 'content evicted' : meta.verified ? 'verified' : 'FAILED — content does not match its address'}`);
    if (meta.note) console.log(`Note        ${meta.note}`);
    console.log(`\nRecover:    slimout expand §slimout:ref:${meta.id}§`);
    return;
  }

  // expand
  const content = store.get(id);
  if (content == null) {
    const meta = store.stat(id);
    console.error(`Cannot recover §slimout:ref:${id}§.`);
    if (meta && meta.present === false) console.error('The content was evicted to stay within the store budget.');
    else if (meta && meta.verified === false) console.error('The stored content does not match its address and was not returned.');
    else console.error('No such reference in this project.');
    process.exitCode = 1;
    return;
  }
  if (wantJson) {
    console.log(JSON.stringify({ ref: id, bytes: Buffer.byteLength(content, 'utf8'), lines: content.split('\n').length, content }, null, 2));
    return;
  }
  process.stdout.write(content.endsWith('\n') ? content : content + '\n');
  return;
}

if (sub === 'profile') {
    if (restRaw.includes('--help') || restRaw.includes('-h') || globalFlags.help) { printHelp(); return; }
    const { profile: prof } = require('./context');
    const data = prof.buildProfile(process.cwd(), { top: 10 });
    if (globalFlags.json || restRaw.includes('--json')) console.log(JSON.stringify(data, null, 2));
    else console.log(prof.formatProfile(data));
    return;
  }

  if (sub === 'importance') {
    if (restRaw.includes('--help') || restRaw.includes('-h') || globalFlags.help) { printHelp(); return; }
    const { flags: imf } = parseFlags(restRaw);
    const fsMod = require('fs');
    const inFile = imf.file || globalFlags.file || null;
    let input = '';
    try {
      if (inFile) input = fsMod.readFileSync(inFile, 'utf8');
      else if (!process.stdin.isTTY) input = fsMod.readFileSync(0, 'utf8');
      else {
        console.error('slimout importance: provide --file=<path> or pipe input via stdin');
        process.exitCode = 2;
        return;
      }
    } catch (e) {
      console.error(`[slimout] cannot read input: ${e.message}`);
      process.exitCode = 2;
      return;
    }
    const { importance } = require('./context');
    const wantJson = globalFlags.json || restRaw.includes('--json');
    const topN = imf.top != null ? imf.top : 10;
    const doc = importance.scoreDocument(input);
    if (wantJson) {
      console.log(JSON.stringify({
        band: doc.band,
        score: doc.score,
        lines: doc.lines,
        summary: doc.summary,
        signals: doc.signals,
        top: importance.rankLines(input, { limit: topN }),
      }, null, 2));
      return;
    }
    // The wording matters: this is a ranking of named signals, not a
    // probability. Printing "importance: high" without the reasons would invite
    // exactly the misreading this model is built to avoid.
    console.log(`Importance: ${doc.band.toUpperCase()}`);
    console.log(`Reason: ${doc.summary}`);
    console.log('');
    if (doc.signals.length) {
      console.log('Signals present:');
      for (const s of doc.signals) {
        console.log(`  ${s.weight > 0 ? '+' : ''}${s.weight}  ${s.reason}  (${s.count}×)`);
      }
      console.log('');
    }
    const top = importance.rankLines(input, { limit: topN });
    if (top.length) {
      console.log(`Most important lines (of ${doc.lines}):`);
      for (const t of top) {
        console.log(`  ${String(t.score).padStart(3)}  L${String(t.line).padStart(5)}  ${String(t.text).slice(0, 100)}`);
      }
    }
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

  if (sub === 'ai') {
    if (restRaw.includes('--help') || restRaw.includes('-h') || globalFlags.help) { printHelp(); return; }
    // `slimout ai` is an explicit opt-in capability: it calls a live model
    // behind the safe boundary in src/ask.js. It parses only its own flags
    // (restRaw) so it never competes with another subcommand's argv parsing:
    // everything after the first non-flag token is the prompt.
    const wantJson = globalFlags.json || restRaw.includes('--json');
    const useStdin = globalFlags.stdin || restRaw.includes('--stdin');
    const listOnly = globalFlags.list || restRaw.includes('--list');
    const opts = {};
    const tokens = [];
    for (let i = 0; i < restRaw.length; i++) {
      const a = restRaw[i];
      if (a === '--json' || a === '--stdin' || a === '--list' || a === '--help' || a === '-h') continue;
      if (a === '--tier' && restRaw[i + 1]) { opts.tier = restRaw[i + 1]; i++; continue; }
      if (a.startsWith('--tier=')) { opts.tier = a.split('=')[1]; continue; }
      if (a === '--model' && restRaw[i + 1]) { opts.model = restRaw[i + 1]; i++; continue; }
      if (a.startsWith('--model=')) { opts.model = a.split('=')[1]; continue; }
      if (a === '--max-tokens' && restRaw[i + 1]) { opts.maxTokens = Number(restRaw[i + 1]); i++; continue; }
      if (a.startsWith('--max-tokens=')) { opts.maxTokens = Number(a.split('=')[1]); continue; }
      if (a === '--temperature' && restRaw[i + 1]) { opts.temperature = Number(restRaw[i + 1]); i++; continue; }
      if (a.startsWith('--temperature=')) { opts.temperature = Number(a.split('=')[1]); continue; }
      tokens.push(a);
    }

    // --list is handled before prompt collection: it never needs a prompt and
    // must not be rejected as a missing-prompt usage error.
    const { ask, inspect } = require('./ask');
    if (listOnly) {
      if (wantJson) { console.log(JSON.stringify(inspect(), null, 2)); return; }
      const info = inspect();
      console.log(`slimout ai — configured providers: ${info.anyConfigured ? info.providers.join(', ') : 'none (mock)'}`);
      console.log(`default tier: ${info.defaultTier}  default model: ${info.defaultModel.label} (${info.defaultModel.id})`);
      if (!info.anyConfigured) {
        console.log('To enable a live model, set one of: ' + Object.values(info.envHints).join(', '));
      }
      return;
    }

    let prompt = '';
    if (useStdin) {
      if (!process.stdin.isTTY) { try { prompt = require('fs').readFileSync(0, 'utf8'); } catch { prompt = ''; } }
    } else {
      prompt = tokens.join(' ');
      if (!prompt && !useStdin) {
        console.error('slimout ai: provide a prompt, e.g. slimout ai "why are my tests flaky?" (or pipe via --stdin)');
        process.exitCode = 2;
        return;
      }
    }

    // Ask is async; present a spinner-less, fail-open UI. A skipped result is
    // a normal outcome (no keys), not a tool failure — keep exit 0 so scripts
    // using `slimout ai` don't abort an agent loop on the non-fatal path.
    ask(prompt, opts).then((res) => {
      if (wantJson) {
        console.log(JSON.stringify({
          provider: res.provider,
          model: res.model,
          skipped: !!res.skipped,
          reason: res.reason || (res.skipped ? 'skipped' : undefined),
          latencyMs: res.latencyMs,
          usage: res.usage || null,
          output: res.text || '',
        }, null, 2));
      } else if (res.skipped) {
        // Human-facing, non-fatal. Tells the user exactly how to enable it.
        console.log(`[slimout ai] ${res.text}`);
      } else {
        process.stdout.write(res.text ? (res.text.endsWith('\n') ? res.text : res.text + '\n') : '');
        if (res.latencyMs != null) console.error(`[slimout ai] ${res.provider}/${res.model} · ${res.latencyMs}ms`);
      }
      process.exitCode = 0;
    }).catch((e) => {
      // Defensive: ask() swallows provider errors, but if anything leaked,
      // fail open with a clear message rather than an unhandled rejection.
      console.error(`[slimout ai] unexpected error: ${String((e && e.message) || e)}`);
      process.exitCode = 0;
    });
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
    if (globalFlags.delta) flags.delta = true;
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
    // The tier is resolved HERE (a flag concern) but the per-tier
    // truncate/parser-cap arithmetic is applied INSIDE the pipeline via
    // resolvePolicy, exactly once for every entry point. Applying it here as
    // well is what let the CLI and the API disagree about the caps.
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
    }

    // Everything below runs THE canonical pipeline (src/pipeline.js) — the same
    // compress() the public API and the MCP server execute. The CLI's job from
    // here is presentation only: the $ command header, the --json payload, the
    // stats line and the explain trace. Sanitization (safe-decode, ANSI strip,
    // NUL removal), parser detection, adaptive selection, the preservation
    // guarantees, the raw fallback and redaction all happen once, in one place.
    const wantsTokens = flags.json || flags.stats || flags.explain || (config.otel && config.otel.enabled);
    const wantsDiagnostics = flags.json || flags.explain;
    const { compressAsync } = require('./pipeline');
    const result = await compressAsync({
      output,
      exitCode,
      argv: flags.stdin ? [] : rest,
      cwd,
      config,
      level: finalLevel,
      adaptive: flags.auto ? true : undefined,
      redactSecrets: flags.redact !== false,
      includeTokens: !!wantsTokens,
      includeConfidence: true,
      includeDiagnostics: wantsDiagnostics,
      // `--delta`: on a repeat run, emit only what changed. The reference keeps
      // everything recoverable, so this is a presentation choice, not a loss.
      deltaOnly: !!flags.delta,
    });

    const rawChars = result.rawChars;
    const redactedCore = result.output;
    const redactions = result.redactions || [];
    const diagnostics = result.diagnostics || null;
    const outputStripped = diagnostics ? diagnostics.rawText : output;
    const allRules = diagnostics
      ? diagnostics.rules.concat(diagnostics.preservationRules.map((r) => ({ re: r.re, keep: r.keep, reason: r.reason })))
      : [];
    // ---- presentation derived from the one canonical result --------------
    const effectiveParserName = result.parser;
    // The level that actually ran: in adaptive mode this is what the ladder
    // chose, not what the user or config named.
    const effectiveLevel = result.adaptiveDetail ? result.adaptiveDetail.level : finalLevel;
    const round3 = (n) => (n == null ? null : Math.round(n * 1000) / 1000);

    const compression = {
      confidence: round3(result.confidence.confidence),
      criticalCoverage: round3(result.confidence.criticalCoverage),
      fieldRetention: round3(result.confidence.fieldRetention),
      fallbackUsed: result.fallbackUsed,
      level: result.level,
    };
    if (result.adaptiveDetail) {
      const ad = result.adaptiveDetail;
      const tu = ad.thresholdsUsed || {};
      compression.adaptive = {
        thresholdsSource: tu.source,
        accept: tu.accept,
        passthroughBelow: tu.passthroughBelow,
        riskBands: tu.riskBands,
        risk: ad.risk || null,
        ladder: ad.ladder,
        reason: ad.reason || null,
        failOpen: !!ad.failOpen,
        failOpenReason: ad.failOpenReason || null,
        ...(result.meta.adaptive && result.meta.adaptive.classifier ? { classifier: result.meta.adaptive.classifier } : {}),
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

    // Token accounting rides along on the pipeline result and is only computed
    // when something will actually report it (--json / --stats / --explain /
    // OTel). The plain-text path prints chars and never mentions tokens, so it
    // must not pay to load the o200k encoder.
    const tokenizerMod = require('./tokens');
    const rawTokens = result.tokens ? result.tokens.raw : null;
    const emittedTokens = result.tokens ? result.tokens.emitted : 0;
    const tokensSaved = result.tokens ? Math.max(0, result.tokens.raw - result.tokens.emitted) : 0;
    const costSaved = wantsTokens ? tokenizerMod.costForTokens(tokensSaved, 'gpt-4o') : 0;
    const tokenizerName = wantsTokens ? tokenizerMod.encodingName() : 'chars/4';

    // OTel emission
    try {
      const { emitMetrics } = require('./otel');
      emitMetrics({ cwd, parser: effectiveParserName, rawChars, emittedChars: redactedCore.length, tokensSaved, durationMs: latencyMs, exitCode, config, result });
    } catch {}

    if (flags.explain && flags.json) {
      const lines = outputStripped.split('\n').filter((l) => l.length > 0);
      let explained = explainLines(lines, allRules);
      // Enrich explain with semantic scores when available
      try {
        const { scoreLine } = require('./prioritize');
        explained = explained.map(e => ({ ...e, score: scoreLine(e.line) }));
      } catch {}
      const rawInfo = flags.raw ? writeRaw(cwd, label, output) : null;
      const payload = {
        parser: effectiveParserName,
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
        contextWindow: result.contextWindow,
        preset: result.preset || null,
        level: displayLevel(effectiveLevel),
        compression,
        parserBehaviorVersion: require('./parsers').PARSER_BEHAVIOR_VERSION,
        removals: removalSummary(outputStripped, allRules, redactedCore),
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
      let explained = explainLines(lines, allRules);
      try {
        const { scoreLine } = require('./prioritize');
        explained = explained.map(e => ({ ...e, score: scoreLine(e.line) }));
      } catch {}
      // The trace's own `kept` column is rule-derived, so state the measured
      // count beside it rather than letting the rules speak for the result.
      const annotated = annotateActualRetention(explained, redactedCore);
      const decision = formatDecisionSummary(result);
      const trace = formatExplain(annotated.rows);
      const verdict = `verbatim retained: ${annotated.survived}/${explained.length} raw lines` +
        (annotated.reformatted ? ` (${annotated.reformatted} further lines matched a keep-rule but were reformatted or merged, not lost)` : '');
      console.log(
        (commandHeader ? commandHeader + '\n' : '') + redactedCore + '\n\n' +
        (decision ? decision + '\n' : '') +
        verdict + '\n\n' + trace
      );
      if (flags.stats) console.error(`[slimout] stats: raw ${rawChars} chars / ${rawLines} lines → emitted ${redactedCore.length} chars / ${emittedLines} lines (~${tokensSaved} tokens saved, ${tokenizerMod.formatCost(costSaved)}) level=${finalLevel} preset=${result.preset||'none'} window=${result.contextWindow} tok=${tokenizerName} ${latencyMs}ms`);
      if (flags.raw) writeRaw(cwd, label, output);
      record(cwd, flags.stdin ? 'stdin' : label, rawChars, redactedCore.length);
      process.exitCode = exitCode;
      return;
    }

    const rawInfo = flags.raw ? writeRaw(cwd, label, output) : null;
    const rawPath = rawInfo ? rawInfo.path : null;

    if (flags.json) {
      const payload = {
        parser: effectiveParserName,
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
        removals: removalSummary(outputStripped, allRules, redactedCore),
        contextWindow: result.contextWindow,
        preset: result.preset || null,
        redacted: redactions.length > 0,
        redactions,
        rawLog: rawPath,
        // Same recovery/novelty surface the plain-text path prints: a JSON
        // consumer must not have to know an internal field name to find out
        // that removed output is recoverable.
        ...(result.recovery ? { recovery: { ref: result.recovery.ref, lines: result.recovery.lines, bytes: result.recovery.bytes } } : {}),
        ...(result.novelty ? { novelty: result.novelty } : {}),
        // Surface delta-only state so a JSON consumer can tell whether `output`
        // is the command's compressed output or a delta header — the two mean
        // very different things to a downstream tool.
        ...(result.deltaOnly ? { deltaOnly: true } : {}),
        output: redactedCore,
      };
      if (flags.stats) Object.assign(payload, { rawLines, emittedLines, tokensSaved, costSaved, tokenizer: tokenizerName, latencyMs, level: effectiveLevel });
      console.log(JSON.stringify(payload));
    } else {
      if (redactedCore) console.log((commandHeader ? commandHeader + '\n' : '') + redactedCore);
      // A safety refusal is the one case where the agent benefits from knowing
      // the output is deliberately uncompressed — see src/notice.js.
      if (!flags.json) {
        const { failOpenNotice } = require('./notice');
        const notice = failOpenNotice(result, rawPath);
        if (notice) console.log(notice);
        // Make recovery and novelty discoverable: without this the store holds
        // the removed bytes but nothing ever tells the agent they exist.
        const { recoveryNotice } = require('./notice');
        const rec = recoveryNotice(result);
        if (rec) console.log(rec);
      }
      if (flags.stats) console.error(`[slimout] stats: ${rawChars}→${redactedCore.length} chars (${rawChars ? Math.round((1 - redactedCore.length / rawChars) * 100) : 0}% saved, ~${tokensSaved} tokens ${tokenizerName}, ${tokenizerMod.formatCost(costSaved)} saved, ${rawLines}→${emittedLines} lines, ${latencyMs}ms) level=${finalLevel}`);
      if (rawPath) console.error(`[slimout] raw log: ${rawPath}`);
    }
    record(cwd, flags.stdin ? 'stdin' : label, rawChars, redactedCore.length, {
      outcomes: safetyOutcomes(result),
    });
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
    // Truncate dropped bytes are recoverable too — a piped log loses lines to
    // the cap just like a command run does.
    const recovery = truncateRecovery(stdin, redacted, { cwd, command: 'stdin', parser: 'truncate' });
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
      console.log(JSON.stringify(Object.assign({ parser: 'truncate', command: 'stdin', exitCode: 0, rawChars: stdin.length, emittedChars: redacted.length, truncated: didTruncate, redacted: redactions.length > 0, redactions, ...(recovery ? { recovery: { ref: recovery.ref, lines: recovery.lines, bytes: recovery.bytes } } : {}), rawLog: rawInfo ? rawInfo.path : null, output: redacted }, stdinTokenStats())));
    } else {
      process.stdout.write(redacted.endsWith('\n') ? redacted : `${redacted}\n`);
      const { recoveryNotice } = require('./notice');
      const rec = recoveryNotice({ recovery, reductionPct: stdin.length ? Math.round((1 - redacted.length / stdin.length) * 100) : 0, rawChars: stdin.length, emittedChars: redacted.length });
      if (rec) console.log(rec);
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
  // Truncate-only runs keep their removed bytes reachable as well: `slimout
  // git status` losing 200 of 300 lines to the head/tail cap previously left
  // nothing behind. Same opt-in and fail-open rules as the pipeline path.
  const recovery = truncateRecovery(safeOutput, emitted, {
    cwd,
    command: commandArgv.join(' '),
    parser: 'truncate',
  });

  if (mergeJson) {
    const t = require('./tokens');
    const rawTokens = t.countTokens(safeOutput);
    const emittedTokens = t.countTokens(emitted);
    const payload = { parser: 'truncate', command: commandArgv.join(' '), exitCode, rawChars: safeOutput.length, emittedChars: emitted.length, rawTokens, emittedTokens, tokensSaved: Math.max(0, rawTokens-emittedTokens), tokenizer: t.encodingName(), truncated: didTruncate, redacted: redactions.length > 0, redactions, ...(recovery ? { recovery: { ref: recovery.ref, lines: recovery.lines, bytes: recovery.bytes } } : {}), rawLog: rawPath, output: emitted };
    if (wantStats) Object.assign(payload, { rawLines: safeOutput.split('\n').length, emittedLines: emitted.split('\n').length, tokensSaved: Math.max(0, rawTokens-emittedTokens), level: effLevel });
    console.log(JSON.stringify(payload));
  } else {
    process.stdout.write(emitted.endsWith('\n') ? emitted : `${emitted}\n`);
    if (!mergeJson) {
      const { recoveryNotice } = require('./notice');
      const rec = recoveryNotice({ recovery, reductionPct: safeOutput.length ? Math.round((1 - emitted.length / safeOutput.length) * 100) : 0, rawChars: safeOutput.length, emittedChars: emitted.length });
      if (rec) console.log(rec);
    }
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

/**
 * Store the bytes a truncate-only run dropped, and return the handle.
 *
 * The `slimout <command>` path uses the truncate compressor, not the pipeline,
 * so until this existed a `git status` or `kubectl get` that lost 90% of its
 * lines to the head/tail cap left nothing behind: the agent saw "… N lines
 * omitted …" with no way back. That is the same last-mile gap the pipeline path
 * had, in the second-most-used path.
 *
 * Best-effort like every recovery write: null on any failure, and only called
 * when bytes were actually removed.
 */
function truncateRecovery(rawText, emittedText, { cwd, command, parser }) {
  const removed = rawText.length - emittedText.length;
  if (removed <= 0) return null;
  try {
    const { createRecoveryReference } = require('./context');
    return createRecoveryReference(rawText, {
      cwd,
      kind: 'command-output',
      command,
      parser,
      note: `dropped ${removed} chars (truncate)`,
    });
  } catch {
    return null;
  }
}

// safeCommandText is exported so the secret-redaction contract can be tested
// directly, not only through a spawned CLI run.
module.exports = { main, commandLabel, safeCommandText, VERSION, parseFlags };
