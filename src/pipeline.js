'use strict';

/**
 * THE canonical compression pipeline.
 *
 *   resolve policy → sanitize input → detect parser → compress →
 *   preservation guarantees → redaction → result
 *
 * Every entry point executes this module and nothing else:
 *   - the CLI                 (src/cli.js, the `err` subcommand)
 *   - the public API          (src/api.js → slimout/api)
 *   - the MCP server          (mcp/server.js → slimout_filter / slimout_run)
 *   - the agent hook adapters (src/integrations.js)
 *
 * The entry points own presentation only — the `$ command` header, the --json
 * payload shape, stats lines, explain traces. None of them re-derives
 * compression. Before this module existed each entry point re-implemented the
 * sequence and they had drifted in ways that silently changed behaviour:
 *
 *   - the API defaulted to `balanced` and ignored config `aggressiveness`
 *   - the API never applied the critical-line guarantee, the raw-output
 *     fallback, or user preservation rules
 *   - the API reported no confidence/field-retention, so callers could not see
 *     how much signal survived
 *   - BOTH paths read the caller's pre-policy config and so silently discarded
 *     resolvePolicy()'s per-tier truncate/parser-cap arithmetic
 *
 * Two entry points exist and they share one body:
 *   compress()       synchronous; the adaptive ladder is local-only.
 *   compressAsync()  the same pipeline, except the adaptive ladder may engage
 *                    the optional classifier.dev network classifier when the
 *                    local result is passthrough on unrecognized output. The
 *                    CLI uses this so it matches API/MCP wherever the
 *                    classifier is configured, and diverges only where that
 *                    optional network path is deliberately enabled.
 *
 * The fail-open contract is preserved throughout: when anything is uncertain we
 * emit MORE output, never less. The product promise is that an agent can still
 * complete its task, so every failure mode degrades toward raw text.
 */

const { resolvePolicy, displayLevel } = require('./policy');

/**
 * @param {object} input
 *   output        string (required) — raw captured output
 *   exitCode      number (default 1)
 *   argv          string[] — command argv, used for parser detection
 *   cwd           string (default process.cwd()) — the project the call belongs
 *                 to; config is resolved from here so a project config applies
 *                 to API/MCP callers exactly as it does to the CLI
 *   parserName    string — force a parser, skipping detection
 *   level         string — explicit tier override (see policy.canonicalLevel)
 *   adaptive      boolean — force adaptive mode on/off
 *   maxLines      number — per-parser cap override
 *   contextWindow number — causal-context expansion 0..10
 *   presetName    string — preset override
 *   redactSecrets boolean (default true)
 *   config        object — pre-resolved config (the CLI already has one); when
 *                 omitted it is loaded from `cwd`
 *   includeConfidence boolean (default true) — compute the confidence report
 *   includeTokens boolean (default false) — attach tokenizer counts. Off by
 *                 default because the o200k encoder costs well over a second on
 *                 a cold process and most callers never print a token count.
 *   includeDiagnostics boolean (default false) — attach the rules + sanitized
 *                 raw text that the explain/JSON surfaces need.
 * @returns {object} structured result, never throws
 */
function compress(input = {}) {
  const st = prepare(input);
  if (st.early) return st.early;
  return execute(st, adaptiveSync(st));
}

async function compressAsync(input = {}) {
  const st = prepare(input);
  if (st.early) return st.early;
  return execute(st, await adaptiveAsync(st));
}

// ---------------------------------------------------------------------------
// 1-3. policy resolution, input sanitization, parser detection
// ---------------------------------------------------------------------------
function prepare(input) {
  const started = Date.now();
  const raw = typeof input.output === 'string' ? input.output : '';
  const exitCode = typeof input.exitCode === 'number' ? input.exitCode : 1;
  const cwd = input.cwd || process.cwd();
  const meta = { degraded: false, failOpen: false };

  // Precedence, highest first: explicit invocation > env > project config >
  // global config > documented default.
  let config = input.config;
  let configPath = null;
  if (!config) {
    try {
      const loaded = require('./config').loadConfig(cwd);
      config = loaded.config;
      configPath = loaded.path;
    } catch {
      config = { parsers: {}, structural: {} };
      meta.degraded = true;
    }
  }

  const policy = resolvePolicy({
    config,
    level: input.level,
    adaptive: input.adaptive,
    contextWindow: input.contextWindow,
    presetName: input.presetName,
  });

  // From here the LEVEL-ADJUSTED config is authoritative. resolvePolicy()
  // returns it as `policy.config`; reading the caller's pre-policy config
  // instead is what previously made this pipeline ignore the per-tier
  // truncate/parser-cap arithmetic.
  const effectiveConfig = policy.config || config;

  // Safe-decode + strip ANSI BEFORE parsing, so escape sequences (including
  // OSC 52 clipboard payloads) can never reach the model as content.
  let output = raw;
  try {
    const { stripAnsi, safeDecode } = require('./ansi');
    output = stripAnsi(safeDecode(output));
  } catch { /* the boundary itself must never throw */ }
  // NUL is a terminal control byte, not content. Spelled as an escape, never a
  // literal NUL byte, so this file stays plain text and reviewable.
  if (output.indexOf('\u0000') !== -1) output = output.replace(/\u0000/g, '[NUL]');

  const rawChars = output.length;
  if (!output) {
    return {
      early: {
        output: '',
        parser: input.parserName || 'generic',
        rawChars: 0,
        emittedChars: 0,
        reductionPct: 0,
        level: policy.displayLevel,
        adaptive: policy.isAdaptive,
        contextWindow: policy.contextWindow,
        preset: policy.preset,
        configPath,
        redactions: [],
        confidence: { confidence: 1, criticalCoverage: 1, fieldRetention: 1 },
        fallbackUsed: false,
        omissions: [],
        recovery: null,
        latencyMs: Date.now() - started,
        meta,
      },
    };
  }

  // ---- detect parser -----------------------------------------------------
  const P = require('./parsers');
  let parser;
  try {
    parser = input.parserName ? P.PARSERS[input.parserName] : P.pickParser(input.argv || [], output);
    if (!parser) parser = P.PARSERS.generic;
  } catch {
    parser = P.PARSERS.generic;
    meta.degraded = true;
  }
  let effectiveParser = parser;

  // Plugin override, honouring the same opt-in rules the CLI uses.
  let preservationRules = [];
  try {
    const { loadPlugins, loadPreservationRules } = require('./plugins');
    const plugins = loadPlugins(cwd, effectiveConfig);
    for (const p of plugins) {
      if (typeof p.detect === 'function' && p.detect(input.argv || [], output)) { effectiveParser = p; break; }
      if (!p.detect && p.name && output.includes(p.name)) { effectiveParser = p; break; }
    }
    preservationRules = loadPreservationRules(cwd, effectiveConfig);
  } catch { /* plugins are optional */ }

  return {
    input, started, meta, policy,
    config: effectiveConfig,
    configPath,
    output, rawChars, exitCode, cwd,
    parser: effectiveParser,
    preservationRules,
    early: null,
  };
}

// ---------------------------------------------------------------------------
// 4a. the adaptive ladder — the only stage with sync and async variants
// ---------------------------------------------------------------------------
function adaptiveInput(st) {
  const { policy, config, parser, preservationRules, output, exitCode, input } = st;
  return {
    output,
    exitCode,
    parser,
    contextWindow: policy.contextWindow,
    preservationRules,
    classifier: config.classifierDev,
    // Honour a per-parser cap from config in adaptive mode as well; a user who
    // pinned `parsers.<name>.maxLines` meant it for every mode.
    maxLines: (input.maxLines != null)
      ? Math.max(1, Math.round(input.maxLines))
      : ((config.parsers && config.parsers[parser.name] && config.parsers[parser.name].maxLines) || undefined),
  };
}

function adaptiveSync(st) {
  if (!st.policy.isAdaptive) return null;
  return require('./adaptive').filterAdaptive(adaptiveInput(st));
}

async function adaptiveAsync(st) {
  if (!st.policy.isAdaptive) return null;
  return require('./adaptive').filterAdaptiveAsync(adaptiveInput(st));
}

// ---------------------------------------------------------------------------
// 4b-7. compress, guarantee, redact, result — one body, shared by both
// ---------------------------------------------------------------------------
function execute(st, adaptiveResult) {
  const { input, config, policy, meta, parser: effectiveParser, preservationRules } = st;
  const { output, rawChars, exitCode } = st;
  let emitted;

  // ---- 4. compress -------------------------------------------------------
  if (adaptiveResult) {
    // The confidence ladder: walk aggressive → balanced → conservative and keep
    // the strongest rung whose measured confidence clears its learned bar, and
    // fall open to raw text when nothing does.
    emitted = adaptiveResult.output;
    meta.adaptive = {
      level: adaptiveResult.level,
      confidence: adaptiveResult.confidence,
      thresholdsSource: adaptiveResult.thresholdsUsed && adaptiveResult.thresholdsUsed.source,
      accept: adaptiveResult.thresholdsUsed && adaptiveResult.thresholdsUsed.accept,
      passthroughBelow: adaptiveResult.thresholdsUsed && adaptiveResult.thresholdsUsed.passthroughBelow,
      riskBands: adaptiveResult.thresholdsUsed && adaptiveResult.thresholdsUsed.riskBands,
      risk: adaptiveResult.risk || null,
      failOpen: !!adaptiveResult.failOpen,
      failOpenReason: adaptiveResult.failOpenReason || null,
      reason: adaptiveResult.reason || null,
      classifier: adaptiveResult.classifierConfig || adaptiveResult.classifier || null,
    };
    meta.failOpen = !!adaptiveResult.failOpen;
  } else {
    try {
      const configured = config.parsers && config.parsers[effectiveParser.name];
      const maxLines = input.maxLines != null
        ? Math.max(1, Math.round(input.maxLines))
        : ((configured && configured.maxLines) || 60);
      emitted = effectiveParser.filter(output, exitCode, {
        maxLines,
        contextWindow: policy.contextWindow,
        preservationRules,
      }).emitted;
    } catch (e) {
      // A parser that throws must not cost the caller their output: degrade to
      // the tail of the raw text, the same fail-open posture the adaptive
      // ladder uses for an errored rung.
      emitted = output.split('\n').slice(-30).join('\n');
      meta.degraded = true;
      meta.degradedReason = String((e && e.message) || e);
    }
  }
  if (typeof emitted !== 'string') { emitted = ''; meta.degraded = true; }

  // ---- 5. preservation guarantees ---------------------------------------
  // Order is part of the contract and is shared by every entry point:
  //   structural → user rules → causal context → critical-line guarantee
  // Everything after the filter can only ADD lines back, never drop one, so no
  // guarantee can be undone by a later stage.

  // Structural pass on failure. Uses the whole document so document-level
  // transforms (diffs, SARIF, JUnit) have their inputs. Runs in adaptive mode
  // too: the ladder measures the parser output, but structural compression is
  // what actually removes duplicated noise, and every guarantee below
  // re-checks whatever it produced.
  if (exitCode !== 0) {
    try {
      const { applyStructural } = require('./structural');
      const structured = applyStructural(emitted.split('\n').filter(Boolean), output, config);
      if (structured && structured.length) emitted = structured.join('\n');
    } catch { /* structural is best-effort */ }
  }

  // User patterns, so structural compression cannot prune behind them.
  if (preservationRules.length && exitCode !== 0) {
    try {
      const emittedSet = new Set(emitted.split('\n').map((l) => l.trim()));
      const missing = [];
      for (const r of preservationRules) {
        for (const line of output.split('\n')) {
          if (r.re.test(line) && !emittedSet.has(line.trim())) missing.push(line);
        }
      }
      if (missing.length) emitted = emitted + '\n' + missing.slice(0, 20).join('\n');
    } catch { /* a bad user regex must never break compression */ }
  }

  // Causal context expansion: re-admit the lines surrounding what survived, so
  // a root cause sitting just outside the emitted region is not lost.
  if (policy.contextWindow > 0 && exitCode !== 0) {
    try {
      const { withContext } = require('./prioritize');
      const srcLines = output.split('\n');
      const emittedSet = new Set(emitted.split('\n').map((l) => l.trim()).filter(Boolean));
      const keepIdx = new Set();
      srcLines.forEach((l, i) => { if (emittedSet.has(l.trim())) keepIdx.add(i); });
      if (keepIdx.size) {
        const expanded = withContext(srcLines, keepIdx, policy.contextWindow);
        // Only expand if it does not undo the compression we just did.
        const cap = (config.parsers && config.parsers[effectiveParser.name] && config.parsers[effectiveParser.name].maxLines) || 60;
        if (expanded.length <= cap * 1.2) {
          emitted = expanded.map((i) => srcLines[i]).join('\n');
        }
      }
    } catch { /* context expansion is an enhancement, never a requirement */ }
  }

  // Critical-line guarantee: top-scored raw lines the filter dropped are
  // appended back (up to 10, original order) so root causes can't be lost.
  try {
    const { applyCriticalGuarantee } = require('./confidence');
    emitted = applyCriticalGuarantee(output, emitted).text;
  } catch {}

  // Failure-information guarantee: every critical field value the filter
  // dropped (failed test names, error types, exit-status evidence,
  // expected/actual) is appended back as its exact raw line. This is the
  // structured half of retention — line scoring alone provably loses these
  // (vitest `× name` manifest lines, `Tests N passed` summaries), and the
  // benchmark gates them at >=95%. Failure-grade only: a passing run's
  // dropped lines are passing noise and the one-line summary is the promise.
  if (exitCode !== 0) {
    try {
      const { applyFailureGuarantee } = require('./failures');
      const fg = applyFailureGuarantee(output, emitted, { config });
      emitted = fg.text;
    } catch {}
  }

  // Confidence is measured on the guaranteed, pre-redaction state.
  let confidence = { confidence: null, criticalCoverage: null, fieldRetention: null };
  if (input.includeConfidence !== false) {
    try {
      const { computeConfidence } = require('./confidence');
      const c = computeConfidence({ rawText: output, emittedText: emitted });
      confidence = {
        confidence: c.confidence,
        criticalCoverage: c.details.criticalCoverage,
        fieldRetention: c.details.fieldRetention,
      };
    } catch {}
  }

  return finalize(st, { effectiveParser, emitted, confidence, adaptiveResult });
}

function finalize(st, state) {
  const { input, config, configPath, policy, meta, output, rawChars, started, preservationRules } = st;
  const { effectiveParser, confidence, adaptiveResult } = state;
  let { emitted } = state;

  // Raw-output fallback: when the filtering pass barely helps, the honest
  // answer is the raw text. This is a preservation guarantee, not a nicety.
  //
  // The reduction is measured PRE-redaction on purpose. Redaction shortens the
  // string, so measuring after it would let a weak filter look effective and
  // suppress the fallback — the opposite of fail-open.
  let fallbackUsed = false;
  try {
    const { resolveRawFallback, shouldFallbackToRaw } = require('./confidence');
    const rf = resolveRawFallback(config);
    const reductionPct = rawChars ? Math.round((1 - emitted.length / rawChars) * 100) : 0;
    if (rf.enabled && shouldFallbackToRaw({
      reductionPct,
      confidence: confidence.confidence == null ? 1 : confidence.confidence,
      rawChars,
      rawFallback: rf,
    })) {
      fallbackUsed = true;
      let rawText = output;
      // A fail-open passthrough must not be re-capped: too much output beats
      // silently removed critical information.
      if (!(adaptiveResult && adaptiveResult.failOpen)) {
        const { truncate } = require('./truncate');
        rawText = truncate(rawText, config.truncate).emitted;
      }
      emitted = rawText;
    }
  } catch {}

  // ---- 5b. recoverability references ------------------------------------
  // Runs after every preservation guarantee (so nothing a guarantee re-added
  // can be marked omitted) and before redaction (so the reference arithmetic
  // sees the exact text it maps to). Compression becomes a reversible view:
  // every significant dropped block is replaced or accompanied by a compact,
  // resolvable reference into the recorded raw source.
  let omissions = [];
  let recoverySource = null;
  try {
    const { applyOmissions } = require('./omissions');
    const applied = applyOmissions(output, emitted, {
      cwd: st.cwd,
      label: (input.argv && input.argv.slice(0, 2).join(' ')) || 'output',
      config,
      register: input.recoveryRegister,
    });
    emitted = applied.text;
    omissions = applied.omissions;
    recoverySource = applied.source;
  } catch { /* recoverability is an enhancement; never lose output to it */ }

  // ---- 6. redaction ------------------------------------------------------
  let text = emitted;
  let redactions = [];
  if (input.redactSecrets !== false) {
    try {
      const r = require('./redact').redact(text, { enabled: true });
      text = r.text;
      redactions = r.redactions;
    } catch { /* never let redaction failure lose the text */ }
  }

  // ---- 7. result ---------------------------------------------------------
  // Structured failure information: the explicit objects the guarantees
  // protect. Computed from the raw text (not the compressed one) so a consumer
  // sees what the tool actually produced, and cheap enough to always attach.
  let failureInfo = null;
  try {
    failureInfo = require('./failures').extractFailureInfo(output, exitCode, effectiveParser.name);
  } catch { /* structured extraction never breaks a result */ }

  const result = {
    output: text,
    parser: effectiveParser.name,
    rawChars,
    emittedChars: text.length,
    reductionPct: rawChars ? Math.round((1 - text.length / rawChars) * 100) : 0,
    level: adaptiveResult ? displayLevel(adaptiveResult.level) : policy.displayLevel,
    adaptive: policy.isAdaptive,
    contextWindow: policy.contextWindow,
    preset: policy.preset,
    configPath,
    redactions,
    confidence,
    fallbackUsed,
    omissions,
    recovery: recoverySource,
    failureInfo,
    latencyMs: Date.now() - started,
    meta,
  };
  if (adaptiveResult) {
    result.adaptiveDetail = {
      level: adaptiveResult.level,
      confidence: adaptiveResult.confidence,
      reason: adaptiveResult.reason || null,
      failOpen: !!adaptiveResult.failOpen,
      failOpenReason: adaptiveResult.failOpenReason || null,
      thresholdsUsed: adaptiveResult.thresholdsUsed || null,
      risk: adaptiveResult.risk || null,
      ladder: (adaptiveResult.attempts || []).map((a) => ({
        level: a.level, confidence: a.confidence, threshold: a.threshold, accepted: a.accepted,
        vetoReason: a.vetoReason || undefined,
      })),
    };
  }
  // Diagnostics are opt-in and exist for the explain/JSON surfaces, which need
  // to describe WHY a line was removed. They are never built on the plain text
  // path, so the hot path carries no extra cost.
  if (input.includeDiagnostics === true) {
    result.diagnostics = {
      rules: effectiveParser.rules || [],
      preservationRules,
      rawText: output,
    };
  }
  // Token accounting is opt-in. The o200k encoder costs well over a second on a
  // cold process, so no path pays for it unless something will report tokens.
  if (input.includeTokens === true) {
    try {
      const { countTokens } = require('./tokens');
      result.tokens = { raw: countTokens(output), emitted: countTokens(text) };
    } catch {
      result.tokens = { raw: Math.round(output.length / 4), emitted: Math.round(text.length / 4) };
    }
  }
  return result;
}

module.exports = { compress, compressAsync };
