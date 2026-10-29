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
const { subjectRetention } = require('./subject');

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
  // Two clocks, one purpose: `started` is the millisecond wall-clock the rest
  // of the pipeline reports, `startedExact` is a nanosecond-resolution stamp
  // anchored to the epoch. The context store decides "is this entry older than
  // this run?" by timestamp, and fast back-to-back runs can share a whole
  // millisecond — at which point the wall clock cannot order them. The
  // monotonic part (process.hrtime.bigint()) breaks those ties; the epoch
  // anchor keeps stamps from different processes comparable.
  const started = Date.now();
  const startedExact = `${started}${String(process.hrtime.bigint()).padStart(19, '0')}`;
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

  // ---- context policies --------------------------------------------------
  //
  // Declarative per-artifact rules ("never persist *.env", "preserve database
  // migrations"). Evaluated here, before any compression work, because their
  // most important effects (never_persist, never_compress) must apply to the
  // whole call rather than to a stage.
  //
  // The subject is the command line when there is one, since that is what a
  // user actually writes rules about; otherwise it is the detected parser name.
  let policyEvaluation = null;
  let neverCompress = false;
  try {
    const { evaluatePolicies, applyPolicies } = require('./context/policy');
    const subject = [
      Array.isArray(input.argv) ? input.argv.join(' ') : '',
      input.parserName || '',
    ].filter(Boolean).join(' ');
    policyEvaluation = evaluatePolicies({ policies: config.policies, subject });
    const adjustments = applyPolicies(policyEvaluation, { level: input.level });
    if (adjustments.recoverable === false) input = { ...input, recoverable: false };
    if (adjustments.redactSecrets === true) input = { ...input, redactSecrets: true };
    if (adjustments.neverCompress === true) neverCompress = true;
    if (adjustments.level && input.level == null) {
      // A policy-chosen rung is an instruction, not a hint: it must actually
      // take effect. Pinning `level` alone left the adaptive ladder free to
      // override it (a 200-path `git status` under an `aggressive` rule still
      // came out as passthrough, so the rule silently did nothing). Disabling
      // adaptive here gives a policy the same force as an explicit `--level`.
      policy.level = adjustments.level;
      policy.displayLevel = require('./policy').displayLevel(adjustments.level);
      policy.isAdaptive = false;
      policy.sources = { ...(policy.sources || {}), level: 'policy' };
      // resolvePolicy only level-adjusts the config when it resolved a
      // non-adaptive level itself. Since the policy made that decision here,
      // the truncate/parser-cap arithmetic has to be applied explicitly or the
      // rule changes the reported level without changing any actual behaviour.
      try {
        const { applyLevelPolicy } = require('./config');
        if (typeof applyLevelPolicy === 'function') {
          policy.config = applyLevelPolicy(config, adjustments.level);
        }
      } catch { /* fall back to the un-adjusted config */ }
    }
  } catch { /* a malformed policy must never block compression */ }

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

  // Tell the parser what kind of document this is BEFORE it filters.
  //
  // Shape is a property of the whole document — a diff, an NDJSON stream, a
  // SARIF report — and the generic parser is the only parser that has to handle
  // output from tools nobody has written a parser for. Without the shape it
  // cannot tell a diff from a wall of prose, and its success branch used to
  // collapse both to one line. With it, it hands the losslessly-compressible
  // shapes to the structural compressor and only summarises what is genuinely
  // unreducible.
  let documentShape = null;
  try {
    const { detectShape } = require('./structural');
    documentShape = detectShape(output);
    if (effectiveParser && typeof effectiveParser.setDocumentShape === 'function') {
      effectiveParser.setDocumentShape(documentShape);
    }
  } catch { /* shape detection is best-effort */ }

  return {
    input, started, startedExact, meta, policy,
    config: effectiveConfig,
    configPath,
    output, rawChars, exitCode, cwd,
    parser: effectiveParser,
    preservationRules,
    policyEvaluation,
    neverCompress,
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
  // A `never_compress` policy short-circuits the whole engine. It is expressed
  // as "emit the raw text" rather than as a very conservative setting, because
  // "do not summarise this" is a different claim from "compress this gently" —
  // the latter still allows a parser to drop lines it considers noise.
  if (st.neverCompress) {
    emitted = output;
    meta.policy = { action: 'never_compress', forcedRaw: true };
  } else if (adaptiveResult) {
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
      failOpenKind: adaptiveResult.failOpenKind || null,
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

  // Structural pass. Runs on success as well as failure.
  //
  // It used to be gated on `exitCode !== 0`, on the assumption that a command
  // that succeeded had nothing worth keeping. That assumption is false for most
  // of what a coding agent runs: `git diff`, `git show -p`, `kubectl get -o
  // json`, a build that prints its bundle table, an NDJSON log dump — all exit 0
  // and all carry the information the next step depends on. Gating on the exit
  // code meant the best structural compressors in this file were unreachable for
  // exactly the documents they handle best.
  //
  // Every transform here is restricted by construction: document-level ones
  // (diff, JSON, NDJSON, XML, SARIF, annotations) only remove repeats,
  // unchanged context, empty members and capped arrays, and the line-level ones
  // only collapse internal frames and duplicate lines. The subject-fact guard
  // is what verifies that claim per call rather than trusting it.
  if (!st.neverCompress) {
    try {
      const { applyStructural } = require('./structural');
      // Curated parsers (search/listing/diff/status) emit their final,
      // information-preserving form; the generic line-level passes would
      // re-mangle it. See the note in src/structural.js.
      const curated = ['search', 'listing', 'diff', 'status'].includes(effectiveParser && effectiveParser.name);
      const structuralConfig = curated
        ? Object.assign({}, config, { structural: Object.assign({}, config.structural, { skipLinePasses: true }) })
        : config;
      const structured = applyStructural(
        emitted.split('\n').filter(Boolean),
        output,
        structuralConfig
      );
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
        // Only expand if it does not undo the compression we just did. Two
        // guards, because "not undoing it" is two conditions:
        //
        //   lines  — the expanded region stays within the parser's line budget
        //            (otherwise an expansion around a handful of scattered
        //            lines re-admits most of a large document a rung had
        //            legitimately compressed);
        //   facts  — the expanded text retains at least the HARD subject facts
        //            the form it replaces already retained. Expansion re-emits
        //            raw lines verbatim, so it can REPLACE a parser's
        //            reformatted output with raw text — a status parser's
        //            grouped `modified (60):` + path list became the 45 raw
        //            lines around the 41 rows whose trimmed text happened to
        //            match — and that swap silently dropped 60 paths the
        //            emitted form carried. A line-count cap alone cannot see
        //            it: 45 <= 72.
        const cap = (config.parsers && config.parsers[effectiveParser.name] && config.parsers[effectiveParser.name].maxLines) || 60;
        if (expanded.length <= cap * 1.2) {
          const candidate = expanded.map((i) => srcLines[i]).join('\n');
          let factsKept = true;
          try {
            const { subjectRetention } = require('./subject');
            const before = subjectRetention(output, emitted);
            const after = subjectRetention(output, candidate);
            if (before.measurable && after.measurable && after.hardRetained < before.hardRetained) {
              factsKept = false;
            }
          } catch { /* an unmeasurable comparison cannot veto the expansion */ }
          if (factsKept) emitted = candidate;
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
        // Carried through so a reader can tell a measured 1.00 from an empty
        // one. Without this the two are indistinguishable at every call site.
        measurable: c.measurable,
        criticalLinesFound: c.criticalLinesFound,
      };
    } catch {}
  }

  return finalize(st, { effectiveParser, emitted, confidence, adaptiveResult });
}

function finalize(st, state) {
  const { input, config, configPath, policy, meta, output, rawChars, started, startedExact, preservationRules } = st;
  const { effectiveParser, confidence, adaptiveResult } = state;
  let { emitted } = state;

  // Raw-output fallback: when the filtering pass barely helps, the honest
  // answer is the raw text. This is a preservation guarantee, not a nicety.
  //
  // The reduction is measured PRE-redaction on purpose. Redaction shortens the
  // string, so measuring after it would let a weak filter look effective and
  // suppress the fallback — the opposite of fail-open.
  let fallbackUsed = false;
  let fallbackSuppressed = null;
  try {
    const { resolveRawFallback, shouldFallbackToRaw } = require('./confidence');
    const rf = resolveRawFallback(config);
    const reductionPct = rawChars ? Math.round((1 - emitted.length / rawChars) * 100) : 0;

    // The confidence trigger exists to catch output nobody understood. But it
    // measures LINE survival, and a parser that reformats a document — 400 `rg`
    // hits grouped into 40 file entries, an `ls -R` collapsed to one line per
    // directory — scores near zero BY DESIGN while having lost nothing.
    //
    // Acting on that score replaced the reformatted output with raw text, which
    // then got TRUNCATED by the very cap that was meant to bound it: an `ls -R`
    // listing that had been grouped down to 60 directory lines, with every one of
    // the 60 directories still named, was replaced by a 25-line head of the raw
    // tree in which 57 of those directories no longer appeared at all. A
    // preservation guarantee silently became the mechanism of the loss.
    //
    // The reduction percentage cannot arbitrate this. At the moment the fallback
    // runs, `emitted` is the grouped listing and `rawChars` the raw tree, so a
    // format change that removes nothing still reads as "barely any reduction".
    //
    // The invariant that does hold, and is checkable, is the one the fallback
    // should never violate: **it must not return less than what it replaces.**
    // So measure it. Compare how many hard subject facts the fallback text
    // carries against how many the current `emitted` carries, and stand down if
    // the swap would lose any. That leaves the guarantee doing exactly what it
    // claims — and lets the honest "compression bought you nothing" marker stand
    // on a short input, where the two texts are equivalent and nothing is lost.
    let subject = null;
    try {
      if (adaptiveResult && adaptiveResult.subject) subject = adaptiveResult.subject;
      else subject = subjectRetention(output, emitted);
    } catch { subject = null; }

    if (rf.enabled && shouldFallbackToRaw({
      reductionPct,
      confidence: confidence.confidence == null ? 1 : confidence.confidence,
      rawChars,
      rawFallback: rf,
    })) {
      let rawText = output;
      // A fail-open passthrough must not be re-capped: too much output beats
      // silently removed critical information. The same applies to a
      // `never_compress` policy — the whole point of the rule is that this text
      // reaches the agent intact, so truncating it here would honour the rule's
      // letter ("we did not run a parser") while breaking its intent.
      if (!(adaptiveResult && adaptiveResult.failOpen) && !st.neverCompress) {
        const { truncate } = require('./truncate');
        rawText = truncate(rawText, config.truncate).emitted;
      }

      let blocked = null;
      try {
        const have = subjectRetention(output, emitted);
        const give = subjectRetention(output, rawText);
        // Only comparable when both sides have a denominator to compare.
        if (have.measurable && give.measurable && give.hardCoverage < have.hardCoverage) {
          blocked = `raw fallback would retain ${(give.hardCoverage * 100).toFixed(1)}% of hard subject facts vs ${(have.hardCoverage * 100).toFixed(1)}% already kept (${give.hardRetained}/${give.hardTotal} vs ${have.hardRetained}/${have.hardTotal})`;
        }
      } catch { /* an unmeasurable comparison cannot block anything */ }

      if (blocked) {
        fallbackSuppressed = blocked;
      } else {
        fallbackUsed = true;
        emitted = rawText;
      }
    }
  } catch {}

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
    // Direct retention measurement: what fraction of the output's hard subject
    // facts (diff changes, file locations, diagnostics, listing entries,
    // assertion values) survived. Reported next to `confidence`, which measures
    // line survival and can read 1.00 on output that was destroyed — the two
    // together are what make an adaptive decision auditable.
    subject: subjectRetention(output, text),
    fallbackUsed,
    // Set when the raw fallback was declined because it would have retained less
    // than what was already emitted. Worth reporting: it is the case where a
    // safety mechanism stood down, and an operator reading "fallbackUsed: false"
    // should know that was a decision rather than an absence.
    fallbackSuppressed,
    // Which declarative policy rules matched, if any. Exposed so a user can see
    // why a rule did or did not fire instead of inferring it from the output.
    policies: st.policyEvaluation && st.policyEvaluation.matched.length
      ? {
        matched: st.policyEvaluation.matched,
        actions: [...st.policyEvaluation.actions],
        reason: st.policyEvaluation.reasons.join('; ') || null,
      }
      : null,
    latencyMs: Date.now() - started,
    meta,
  };
  if (adaptiveResult) {
    result.adaptiveDetail = {
      level: adaptiveResult.level,
      confidence: adaptiveResult.confidence,
      reason: adaptiveResult.reason || null,
      failOpen: !!adaptiveResult.failOpen,
      failOpenKind: adaptiveResult.failOpenKind || null,
      failOpenReason: adaptiveResult.failOpenReason || null,
      // The best coverage any rung achieved, as opposed to the coverage of what
      // was actually emitted. On a safety refusal these differ sharply — the
      // emitted text is the raw passthrough, so its coverage is a perfect 1.0
      // while every attempted compression was losing facts — and that gap is the
      // only thing that explains why nothing was compressed.
      bestSubjectHardCoverage: adaptiveResult.bestSubjectHardCoverage != null
        ? adaptiveResult.bestSubjectHardCoverage
        : null,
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

  // ---- 8. reversibility --------------------------------------------------
  //
  // Compression is a bet that the agent does not need what was removed. A bet is
  // only honest if it can be called, and until now Slimout told the agent that
  // it had been made without giving it any way to undo it. So when — and only
  // when — this call actually removed information, the removed information is
  // stored and referenced.
  //
  // Three properties make this safe to sit on the hot path:
  //   * it runs only when bytes were genuinely removed (a passthrough stores
  //     nothing, so an uncompressible command costs one comparison),
  //   * every failure path returns null and changes nothing the agent receives,
  //     so a full disk or an unwritable directory degrades to today's behaviour,
  //   * it is off with `--no-recovery` / `recoverable:false` for anyone who does
  //     not want agent output written to disk at all.
  if (input.recoverable !== false && input.persistRecovery !== false) {
    try {
      const ctxmod = require('./context');
      const removedBytes = Math.max(0, rawChars - text.length);
      // Command identity: argv when there is one, else the detected parser plus
      // exit code. This is what makes stdin mode work — a piped run has no
      // argv, so without this fallback `npm test | slimout err --stdin` (the
      // single most common agent integration) could never be deduplicated
      // against its own previous run. Parser+exit is deliberately coarse: two
      // runs of the same test suite share both, which is exactly the repetition
      // worth detecting, and the reference makes any mismatch recoverable.
      const command = Array.isArray(input.argv) && input.argv.length
        ? input.argv.join(' ')
        : (input.parserName || effectiveParser.name) && `stdin:${effectiveParser.name}:${st.exitCode}`;
      let storedId = null;
      if (removedBytes > 0) {
        const ref = ctxmod.createRecoveryReference(output, {
          cwd: input.cwd || process.cwd(),
          kind: 'command-output',
          command,
          parser: effectiveParser.name,
          exitCode: st.exitCode,
          note: `dropped ${removedBytes} chars`,
          // The store classifies history by timestamp ("was this entry written
          // before this run started?"). Millisecond wall-clock alone cannot
          // order two runs that share a millisecond, and a `>=` cutoff then
          // hides genuine history — reporting a duplicate rerun as `novel`.
          // The exact stamp breaks the tie deterministically.
          startedExact: st.startedExact,
        });
        if (ref) {
          result.recovery = ref;
          storedId = ref.id;
        }
      }

      // ---- 9. context-aware deduplication --------------------------------
      //
      // The same command run twice produces two outputs that are mostly the
      // same, and the agent can only act on the difference. This measures that
      // difference against the last time the same command ran.
      //
      // It REPORTS rather than rewrites: `result.novelty` says how much of this
      // output the agent has already seen and what changed, and the full text is
      // still emitted. Silently replacing an agent's tool result with a delta is
      // the kind of cleverness that breaks a workflow the first time a model
      // needs a line that was "unchanged" — so the delta is offered as evidence,
      // and the reference is what makes acting on it safe.
      if (command) {
        const novelty = ctxmod.dedupeAgainstHistory(output, {
          cwd: input.cwd || process.cwd(),
          command,
          // `excludeId` alone cannot work in a content-addressed store: an
          // identical re-run lands on the same address, so excluding it would
          // hide exactly the repetition worth reporting. `notAfter` is the
          // discriminator: this run started at `st.started`, so any entry first
          // seen at-or-after that moment is this run's own write, not history.
          notAfter: st.startedExact || (st.started ? new Date(st.started).toISOString() : null),
          // `dedupAcrossCommands` was a documented config key that nothing read.
          // It now selects the wider search: instead of only the last run of
          // this exact command, consider any stored output that explains most of
          // this one — the same file read by two different tools, the same commit
          // seen in `git log -p` and `git show`.
          crossCommand: config.dedupAcrossCommands === true,
        });
        if (novelty && novelty.status !== 'novel') {
          result.novelty = {
            status: novelty.status,
            basis: novelty.basis,
            similarity: novelty.similarity,
            previousRef: novelty.previous.ref,
            previousCommand: novelty.previous.command,
            addedLines: novelty.diff ? novelty.diff.addedCount : 0,
            removedLines: novelty.diff ? novelty.diff.removedCount : 0,
            unchangedLines: novelty.diff ? novelty.diff.unchangedCount : 0,
            delta: novelty.delta,
          };
        }
      }
    } catch { /* recovery is an enhancement; never a reliability dependency */ }
  }
  return result;
}

module.exports = { compress, compressAsync };
