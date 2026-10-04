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
  slimout init [--agents=...] [--project] [--yes] [--dry-run] [--show] [--uninstall] [--legacy]
                                    invisible setup: detect agents, one prompt, done (--dry-run reports without changing; legacy = CLAUDE.md block)
  slimout hook <claude|opencode>    internal: PreToolUse/plugin adapter (JSON on stdin)
  slimout err [--json] [--explain] [--raw] [--no-redact] [--stats] [--level=...] [--preset=...] [--dry-run] [--stdin] <command>
                                    run <command>; one-line summary on success, only failing details on failure
  slimout gain [--json]                 show cumulative token savings (tokenizer-accurate + cost)
  slimout doctor [--json]               environment/config health checks; exit 1 if any check FAILs
  slimout expand <ref> [--lines 120:160] [--json]
                                    recover the exact raw text an omission reference replaced
  slimout search <ref> "needle" [--regex] [--ignore-case] [--limit=N] [--json]
                                    find lines inside a reference's block; returns source line numbers
  slimout inspect <ref> [--json]        metadata for a reference: range, source, recoverability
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
  • Omitted blocks become recoverable references: \`… 214 lines omitted [slimout:7f2a:L41-L254]\` —
    retrieve exactly that text later with \`slimout expand <ref>\` (see expand/search/inspect above).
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
    const { detectAgents, planInit, inspectAgents } = require('./integrations');
    const legacy = restRaw.includes('--legacy') || !!globalFlags.legacy;
    const yesFlag = restRaw.includes('--yes') || restRaw.includes('-y') || !!globalFlags.yes;
    const projectScope = restRaw.includes('--project') || !!globalFlags.project;
    const dryRun = restRaw.includes('--dry-run') || !!globalFlags.dryRun;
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

    // Dry run: report exactly what WOULD change and touch nothing. Uses the
    // same inspection surface as `init --show`, so what it predicts is what
    // `--uninstall` can revert.
    if (dryRun) {
      if (plan.action === 'none-detected') {
        console.log('No supported coding agents found — nothing would be installed.');
        console.log('slimout still works standalone: slimout err <command>');
        return;
      }
      console.log(`[dry-run] would install integrations for: ${plan.agents.join(', ')} (scope: ${plan.scope})`);
      for (const r of inspectAgents(plan.agents, { scope: plan.scope, cwd: process.cwd() })) {
        const target = r.path || '(agent config)';
        const state = r.installed ? (r.healthy ? 'already installed and healthy' : `installed but ${r.detail || 'stale'} — would update`) : 'not installed — would create';
        console.log(`  ${r.agent}: ${state}`);
        console.log(`    -> ${target}`);
      }
      console.log('[dry-run] no files were changed. Run `slimout init` to install, `slimout init --uninstall` to revert.');
      return;
    }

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

  if (sub === 'expand' || sub === 'search' || sub === 'inspect') {
    // Recovery commands: resolve an omission reference back to its exact raw
    // source. Presentation only — every decision lives in src/recover.js and
    // the same behaviour is reachable through slimout/api and the MCP server.
    const recover = require('./recover');
    // These commands run before `cwd` is bound further down main(), so resolve
    // the project root here. References live under the nearest ancestor
    // .slimout/, which findSlimoutDir handles from this root.
    const recoverCwd = process.cwd();
    const wantJson = globalFlags.json || restRaw.includes('--json');
    const fail = (res) => {
      const payload = { ok: false, code: res.code || 'error', message: res.message || 'recovery failed' };
      if (wantJson) console.log(JSON.stringify(payload, null, 2));
      else console.error(`[slimout] ${payload.code}: ${payload.message}`);
      process.exitCode = 1;
    };

    if (sub === 'expand') {
      let ref = null;
      const linesIdx = restRaw.findIndex((a) => a === '--lines');
      const linesEq = restRaw.find((a) => a.startsWith('--lines='));
      let lineRange = null;
      if (linesIdx >= 0 && restRaw[linesIdx + 1] && !restRaw[linesIdx + 1].startsWith('--')) {
        lineRange = restRaw[linesIdx + 1];
      } else if (linesEq) {
        lineRange = linesEq.split('=').slice(1).join('=');
      }
      for (const a of restRaw) {
        if (a === '--json' || a.startsWith('--lines')) continue;
        if (linesIdx >= 0 && a === restRaw[linesIdx + 1]) continue;
        if (!ref) ref = a;
      }
      if (!ref) {
        console.error('Usage: slimout expand <ref> [--lines 120:160] [--json]   (ref = [slimout:id:Lx-Ly] or bare id)');
        process.exitCode = 2;
        return;
      }
      let opts = {};
      if (lineRange) {
        const parts = String(lineRange).split(':');
        if (parts.length !== 2 || !/^\d+$/.test(parts[0]) || !/^\d+$/.test(parts[1])) {
          console.error('[slimout] --lines must be start:end with 1-based line numbers (e.g. --lines 120:160)');
          process.exitCode = 2;
          return;
        }
        opts.lines = [parseInt(parts[0], 10), parseInt(parts[1], 10)];
      }
      const res = recover.expand(recoverCwd, ref, opts);
      if (!res.ok) return fail(res);
      // Recovery accounting: the retrieval cost is charged back to the command
      // that produced the reference, so `slimout gain` can report effective
      // savings after recoveries rather than only initial compression.
      try {
        const { record } = require('./stats');
        record(recoverCwd, res.label || 'recovery', 0, 0, { expandedChars: res.text.length, expansionRequests: 1 });
      } catch { /* telemetry must never break recovery */ }
      if (wantJson) {
        console.log(JSON.stringify({
          ok: true,
          ref: recover.formatRef(res.id, res.startLine, res.endLine),
          id: res.id,
          sha256: res.sha256,
          startLine: res.startLine,
          endLine: res.endLine,
          lineCount: res.lineCount,
          label: res.label || undefined,
          sourcePath: res.sourcePath,
          truncated: res.truncated,
          text: res.text,
        }, null, 2));
      } else {
        process.stdout.write(res.text.endsWith('\n') ? res.text : res.text + '\n');
      }
      return;
    }

    if (sub === 'search') {
      const ref = restRaw.find((a) => !a.startsWith('--'));
      const needleIdx = restRaw.indexOf(ref);
      const needle = restRaw[needleIdx + 1] !== undefined && !restRaw[needleIdx + 1].startsWith('--') ? restRaw[needleIdx + 1] : null;
      if (!ref || needle == null) {
        console.error('Usage: slimout search <ref> "needle" [--regex] [--ignore-case] [--limit=N] [--json]');
        process.exitCode = 2;
        return;
      }
      const res = recover.search(recoverCwd, ref, needle, {
        regex: restRaw.includes('--regex'),
        ignoreCase: restRaw.includes('--ignore-case') || restRaw.includes('-i'),
        limit: (() => {
          const l = restRaw.find((a) => a.startsWith('--limit='));
          return l ? parseInt(l.split('=')[1], 10) : undefined;
        })(),
      });
      if (!res.ok) return fail(res);
      if (wantJson) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        if (!res.matchCount) {
          console.log(`no matches for ${JSON.stringify(res.needle)} in ${recover.formatRef(res.id, res.startLine, res.endLine)}`);
          return;
        }
        for (const m of res.matches) console.log(`L${m.line}: ${m.text}`);
        console.log(`— ${res.matchCount}${res.truncatedByLimit ? '+' : ''} match(es); retrieve with: slimout expand ${recover.formatRef(res.id, res.startLine, res.endLine)}`);
      }
      return;
    }

    // inspect
    const ref = restRaw.find((a) => !a.startsWith('--'));
    if (!ref) {
      console.error('Usage: slimout inspect <ref> [--json]   (ref = [slimout:id:Lx-Ly] or bare id)');
      process.exitCode = 2;
      return;
    }
    const res = recover.inspect(recoverCwd, ref);
    if (!res.ok) return fail(res);
    if (wantJson) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(`ref        ${recover.formatRef(res.id, res.startLine, res.endLine)}`);
      console.log(`id         ${res.id}  (sha256 ${res.sha256.slice(0, 16)}…)`);
      if (res.label) console.log(`command    ${res.label}`);
      console.log(`block      L${res.startLine}-L${res.endLine} (${res.lineCount} lines)`);
      console.log(`source     ${res.sourcePath}`);
      console.log(`source size ${res.linesStored} lines stored${res.truncated ? ` (truncated from ${res.linesTotal}; tail beyond line ${res.linesStored} not recoverable)` : ''}`);
      console.log(`created    ${res.createdAt || 'unknown'}`);
      console.log(`status     ${res.recoverable ? 'fully recoverable' : 'partially recoverable (raw log truncated)'}`);
    }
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
      emitMetrics({ cwd, parser: effectiveParserName, rawChars, emittedChars: redactedCore.length, tokensSaved, durationMs: latencyMs, exitCode, config });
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
      const trace = formatExplain(explained);
      console.log((commandHeader ? commandHeader + '\n' : '') + redactedCore + '\n\n' + trace);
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
