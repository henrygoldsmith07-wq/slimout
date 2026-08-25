'use strict';

/**
 * Pipeline glue between benchmark/external-eval.js (the CLI) and the pure
 * libraries it orchestrates: tasks-lib (frozen manifests), judges-lib
 * (independent judging), reviews-lib (human spot checks), noninferior-lib
 * (predefined margins), external-eval-lib (stats/heuristics) and the
 * export-failure-corpus sanitizer.
 *
 * Everything fs-touching lives HERE so the libs stay pure and the CLI stays a
 * thin flag→call wiring layer. Helpers take injectable fs functions where a
 * test wants a fixture without a real filesystem path.
 */

const fs = require('fs');
const path = require('path');
const lib = require('./external-eval-lib');
const tasksLib = require('./tasks-lib');
const judgesLib = require('./judges-lib');
const reviewsLib = require('./reviews-lib');
const noninferiorLib = require('./noninferior-lib');
const failureCorpus = require('./export-failure-corpus');
const { renderMarkdown: renderNetSavings } = require('../src/net-savings');
let providersModule = null;
try { providersModule = require('../src/providers'); } catch { /* providers optional */ }
let DEFAULT_ALPHA = 0.05;
try { ({ DEFAULT_ALPHA } = require('../src/equivalence')); } catch { /* keep default */ }

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

/** Filesystem-safe component for output filenames (single source of truth). */
function sanitizeName(s) { return String(s).replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 80); }

function ensureDirFor(filePath) {
  const dir = path.dirname(filePath);
  if (dir && dir !== '.') fs.mkdirSync(dir, { recursive: true });
}

/**
 * Reads a run's transcript for judging/corpus purposes. Missing files degrade
 * to '' — a lost log must not abort a sweep.
 */
function readTranscriptSafe(readFileSync, transcriptPath) {
  if (!transcriptPath) return '';
  try { return String(readFileSync(transcriptPath, 'utf8')); } catch { return ''; }
}

// ---------------------------------------------------------------------------
// Frozen manifests — load / generate / import
// ---------------------------------------------------------------------------

/**
 * Loads a frozen manifest bundle: schema validation (tasks-lib.validateManifest)
 * plus hash verification against its own recorded bundleHash/taskHashes.
 * On drift, driftedTaskIds names exactly which tasks moved. Never throws.
 */
function loadFrozenBundle(filePath, { readFileSync = fs.readFileSync } = {}) {
  const fail = (errors) => ({ ok: false, errors, driftedTaskIds: [], manifest: null, tasks: [], pin: null });
  let text;
  try { text = readFileSync(filePath, 'utf8'); } catch (e) { return fail([`cannot read '${filePath}': ${e.message}`]); }
  let bundle;
  try { bundle = JSON.parse(text); } catch (e) { return fail([`invalid JSON in '${filePath}': ${e.message}`]); }
  const validated = tasksLib.validateManifest(bundle);
  if (!validated.ok) return fail(validated.errors.map((e) => `schema: ${e}`));
  if (typeof bundle.bundleHash !== 'string' || !bundle.bundleHash) {
    return fail(['manifest carries no recorded bundleHash — nothing to verify against']);
  }
  const verify = tasksLib.verifyFrozen(bundle, bundle);
  return {
    ok: verify.ok,
    errors: verify.ok ? [] : ['frozen-manifest hash mismatch — content drifted after freezing'],
    driftedTaskIds: verify.driftedTaskIds,
    manifest: bundle,
    tasks: validated.tasks,
    pin: { manifestId: bundle.manifestId, bundleHash: bundle.bundleHash },
  };
}

/** Builds a frozen internal-sample bundle over generateSampleTasks (offline harness exercise). */
function buildSampleManifest(n, seed) {
  const manifest = {
    manifestId: `slimout-sample-${n}-seed${seed}`,
    schemaVersion: tasksLib.SCHEMA_VERSION,
    frozenAt: new Date().toISOString(),
    sourceRegistry: {
      name: 'slimout-sample-generator',
      url: tasksLib.SAMPLE_ORIGIN,
      pinnedRef: `seed:${seed}`,
    },
    generator: `benchmark/external-eval.js --gen-manifest ${n} --seed ${seed}`,
    tasks: tasksLib.generateSampleTasks(n, seed),
  };
  return { ...manifest, ...tasksLib.freezeManifest(manifest) };
}

function writeFrozenBundle(manifest, outPath) {
  ensureDirFor(outPath);
  fs.writeFileSync(outPath, `${JSON.stringify(manifest, null, 2)}\n`);
  return outPath;
}

/**
 * Third-party JSONL → validated manifest DRAFT. Provenance is whatever the
 * source lines carried: --origin pins the registry envelope only and can
 * never upgrade a task to 'independent' (that is importSwebenchJsonl's rule).
 * The draft ships with a freeze record so --manifest can consume it directly.
 */
function buildDraftManifest({ kind, text, origin }) {
  const imported = kind === 'swebench'
    ? tasksLib.importSwebenchJsonl(text)
    : tasksLib.importGenericJsonl(text);
  const manifest = {
    manifestId: `${kind}-draft-${tasksLib.sha256(String(text)).slice(0, 8)}`,
    schemaVersion: tasksLib.SCHEMA_VERSION,
    frozenAt: new Date().toISOString(),
    sourceRegistry: {
      name: kind === 'swebench' ? 'swe-bench-jsonl-import' : 'generic-jsonl-import',
      url: origin || 'unspecified://draft-import',
      pinnedRef: 'draft-unfrozen',
    },
    generator: `benchmark/external-eval.js --import-${kind}`,
    tasks: imported.tasks,
  };
  const draft = { ...manifest, ...tasksLib.freezeManifest(manifest) };
  return { rowErrors: imported.errors, draft, validation: tasksLib.validateManifest(draft) };
}

// ---------------------------------------------------------------------------
// Independent judging
// ---------------------------------------------------------------------------

/**
 * Wraps src/providers.callModel into the plain (modelId, prompt) -> text
 * adapter judges-lib expects. Provider skips become thrown errors so each
 * affected verdict degrades to 'unverifiable' instead of parsing garbage.
 */
function makeJudgeCallModel(providers = providersModule) {
  if (!providers || typeof providers.callModel !== 'function') return null;
  return async (modelId, prompt) => {
    // Judges need room for the verdict JSON and, on NVIDIA reasoning models,
    // thinking disabled so tokens land in `content` instead of `reasoning_content`.
    const res = await providers.callModel(modelId, prompt, { maxTokens: 1000, nvidiaThinking: false });
    if (res && typeof res === 'object' && res.skipped) throw new Error(res.reason || 'judge provider unavailable');
    if (typeof res === 'string') return res;
    return String((res && (res.text ?? res.response)) ?? '');
  };
}

/**
 * Upfront availability probe for the chosen judge: known provider must show
 * credentials via providersAvailable(); mock can never judge; out-of-registry
 * judges are attempted optimistically through the generic callModel adapter.
 */
function judgeProviderStatus(judgeInfo, providers = providersModule) {
  const known = providers && providers.MODEL_REGISTRY
    ? providers.MODEL_REGISTRY.find((m) => m.id === judgeInfo.model)
    : null;
  const providerName = known ? known.provider : null;
  if (providerName === 'mock') return { available: false, reason: "mock provider has no model behind it and cannot judge" };
  if (!providerName) return { available: true, reason: null };
  let avail = [];
  try { avail = providers.providersAvailable(); } catch { avail = []; }
  if (!avail.includes(providerName)) {
    return { available: false, reason: `judge provider '${providerName}' has no API credentials configured` };
  }
  return { available: true, reason: null };
}

/**
 * Resolves the independent judge for a run. selectJudge throws on any
 * judge-vs-candidate overlap — callers treat that as an abort-startup error.
 */
function setupJudge({ judgeModel, models, providers = providersModule }) {
  const judge = judgesLib.selectJudge({ judgeModel, candidateModels: models.map((m) => m.id) });
  const status = judgeProviderStatus(judge, providers);
  return {
    judge,
    provider: judge.provider,
    available: status.available,
    reason: status.reason,
    callModel: status.available ? makeJudgeCallModel(providers) : null,
  };
}

/**
 * Judges BOTH arms of one completed task cell. Transcripts are scrubbed with
 * scrubForBlindJudging BEFORE anything reaches the judge prompt; only the
 * sanitized text is handed onward (judgeRun receives transcriptScrubbed).
 */
async function judgeOnePair(pair, { judge, callModel, readFileSync = fs.readFileSync } = {}) {
  const verdicts = {};
  const records = {};
  for (const arm of ['raw', 'slimout']) {
    const record = pair[arm];
    if (!record) continue;
    const scrubbed = lib.scrubForBlindJudging(
      readTranscriptSafe(readFileSync, record.transcriptPath),
      { arm, model: record.model, framework: pair.framework },
    );
    verdicts[arm] = await judgesLib.judgeRun(
      { ...record, task: pair.task ?? null, transcriptScrubbed: scrubbed },
      { callModel, judge },
    );
    records[arm] = {
      success: !!((record.metrics && record.metrics.success) ?? record.success),
      failureMode: (record.metrics && record.metrics.failureMode) ?? record.failureMode ?? null,
      transcriptPath: record.transcriptPath ?? null,
    };
  }
  return {
    taskId: pair.taskId,
    model: pair.model,
    framework: pair.framework,
    judgedAt: new Date().toISOString(),
    judge: judge.model,
    verdicts,
    records,
  };
}

function writeVerdictFile(judgesDir, bundle) {
  fs.mkdirSync(judgesDir, { recursive: true });
  const name = `${sanitizeName(bundle.taskId)}.${sanitizeName(bundle.model)}.${sanitizeName(bundle.framework)}.json`;
  const filePath = path.join(judgesDir, name);
  fs.writeFileSync(filePath, `${JSON.stringify(bundle, null, 2)}\n`);
  return filePath;
}

/**
 * Judges every completed raw+slimout cell. One bad cell never aborts the batch:
 * failures are recorded as errored bundles so the summary shows the gap.
 */
async function judgePairedCells(pairs, ctx) {
  const bundles = [];
  for (const pair of pairs || []) {
    if (!pair.raw || !pair.slimout) continue;
    try {
      const bundle = await judgeOnePair(pair, ctx);
      bundle.verdictFile = writeVerdictFile(ctx.outDir ? path.join(ctx.outDir, 'judges') : 'judges', bundle);
      bundles.push(bundle);
    } catch (e) {
      bundles.push({
        taskId: pair.taskId, model: pair.model, framework: pair.framework,
        judgedAt: new Date().toISOString(), judge: ctx.judge && ctx.judge.model,
        error: String((e && e.message) || e), verdicts: {}, records: {},
      });
    }
  }
  return bundles;
}

/** Flattens verdict bundles into arm-level rows for spot checks/aggregation. */
function flattenVerdictRows(bundles) {
  const rows = [];
  for (const b of bundles || []) {
    for (const arm of ['raw', 'slimout']) {
      const v = b.verdicts && b.verdicts[arm];
      if (!v) continue;
      rows.push({
        taskId: b.taskId,
        arm,
        model: b.model,
        framework: b.framework,
        verdict: v.verdict,
        success: !!(b.records && b.records[arm] && b.records[arm].success),
        reason: v.reason ?? null,
        evidenceSpan: v.evidenceSpan ?? null,
        transcriptPath: (b.records && b.records[arm] && b.records[arm].transcriptPath) ?? null,
      });
    }
  }
  return rows;
}

/**
 * Summary.judge payload: verdict counts by verdict × arm plus judge-vs-harness
 * agreement (Wilson CI) per arm and overall.
 */
function buildJudgeSection(setup, bundles) {
  const head = { model: setup.judge.model, provider: setup.provider ?? setup.judge.provider ?? null };
  if (!setup.available) {
    return { ...head, status: 'unavailable', reason: setup.reason, judgedPairs: 0, verdictCounts: null, agreement: null };
  }
  const rows = flattenVerdictRows(bundles);
  const verdictCounts = {};
  for (const r of rows) {
    if (!verdictCounts[r.arm]) verdictCounts[r.arm] = Object.fromEntries(judgesLib.VERDICT_ENUM.map((v) => [v, 0]));
    if (verdictCounts[r.arm][r.verdict] === undefined) verdictCounts[r.arm][r.verdict] = 0;
    verdictCounts[r.arm][r.verdict] += 1;
  }
  const agreement = {};
  const overall = [];
  for (const arm of Object.keys(verdictCounts)) {
    const armRows = rows.filter((r) => r.arm === arm).map((r) => ({ taskId: r.taskId, verdict: r.verdict, success: r.success }));
    agreement[arm] = judgesLib.agreementStats(armRows);
    overall.push(...armRows);
  }
  agreement.overall = judgesLib.agreementStats(overall);
  return { ...head, status: 'ok', judgedPairs: bundles.length, verdictCounts, agreement };
}

// ---------------------------------------------------------------------------
// Human spot checks
// ---------------------------------------------------------------------------

const SPOT_CHECK_README = [
  'SLIMOUT human spot-check review queue',
  '=================================',
  '',
  'queue.jsonl holds one JSON object per line, sampled stratified across',
  'arm x verdict x model so both wins AND failures are reviewed.',
  '',
  'To review an item, append one decision line to a decisions file:',
  '',
  '  {"reviewId": "<copy reviewId verbatim>", "verdict": "correct|partial|incorrect|unverifiable", "notes": "optional free text"}',
  '',
  'Then merge decisions back into a run summary:',
  '',
  '  node benchmark/external-eval.js --tasks <file> --merge-reviews <decisions.jsonl>',
  '',
  'Rules: every decision needs a known reviewId and a verdict from the enum;',
  'duplicate reviewIds are rejected. Agreement is scored on the ordinal scale',
  'unverifiable < incorrect < partial < correct (confirmed/upgraded/overturned).',
].join('\n');

/**
 * Writes out/human-review/{queue.jsonl,README.txt} from arm-level records
 * (judge verdicts when present, harness outcomes otherwise — either way the
 * stratified sampler includes failing cells).
 */
function writeSpotCheckArtifacts({ records, rate, seed, outDir, min }) {
  const picked = reviewsLib.pickSpotChecks(records, { rate, ...(min !== undefined ? { min } : {}), ...(seed !== undefined ? { seed } : {}) });
  const dir = path.join(outDir, 'human-review');
  fs.mkdirSync(dir, { recursive: true });
  const queuePath = path.join(dir, 'queue.jsonl');
  reviewsLib.writeReviewQueue(picked, queuePath);
  const readmePath = path.join(dir, 'README.txt');
  fs.writeFileSync(readmePath, `${SPOT_CHECK_README}\n`);
  return { queuePath, readmePath, picked };
}

/** Merges human decisions against the queue and scores judge-human agreement. */
function mergeReviewDecisions({ queuePath, decisionsPath }) {
  const merged = reviewsLib.mergeHumanReviews(queuePath, decisionsPath);
  const agreement = reviewsLib.humanAgreement(merged.merged, merged.merged);
  return { mergedCount: merged.merged.length, errors: merged.errors, agreement };
}

// ---------------------------------------------------------------------------
// Non-inferiority + preregistration
// ---------------------------------------------------------------------------

/** One-sided non-inferiority of SLIMOUT vs raw at margin δ, for both headline metrics. */
function nonInferioritySection(compare, delta, alpha = DEFAULT_ALPHA) {
  const { raw, slimout } = compare;
  if (!(delta >= 0 && Number.isFinite(delta))) throw new Error('--margin-delta must be a finite number >= 0');
  if (!(raw.n > 0) || !(slimout.n > 0)) {
    return { delta, alpha, applicable: false, note: 'one arm has no runs — predefined-margin test not applicable' };
  }
  return {
    delta,
    alpha,
    applicable: true,
    method: noninferiorLib.nonInferiority(1, 1, 1, 1, delta, { alpha }).method,
    successRate: noninferiorLib.nonInferiority(raw.successes, raw.n, slimout.successes, slimout.n, delta, { alpha }),
    testPassRate: noninferiorLib.nonInferiority(raw.testPasses, raw.n, slimout.testPasses, slimout.n, delta, { alpha }),
  };
}

/** The frozen promise set: exactly the fields the roadmap pins at plan time. */
function buildPreregistrationConfig({ pin, arms, tiers, frameworks, delta, alpha = DEFAULT_ALPHA }) {
  return noninferiorLib.preregister({
    bundleHash: pin ? pin.bundleHash : null,
    arms: [...arms].sort(),
    tiers: [...new Set(tiers)].sort(),
    frameworks: [...frameworks].sort(),
    delta: delta === undefined ? null : delta,
    alpha,
  });
}

/**
 * Register-or-validate flow: a fresh path writes the frozen snapshot (the
 * pre-data promise); an existing one is validated field-by-field and ANY
 * mismatch comes back loudly for PRE-REGISTRATION MISMATCH reporting.
 */
function handlePreregistration(preregPath, config, deps = {}) {
  const existsSync = deps.existsSync || fs.existsSync;
  const readFileSync = deps.readFileSync || fs.readFileSync;
  const writeFileSync = deps.writeFileSync || fs.writeFileSync;
  if (!existsSync(preregPath)) {
    const snapshot = noninferiorLib.preregister(config);
    ensureDirFor(preregPath);
    writeFileSync(preregPath, `${JSON.stringify(snapshot, null, 2)}\n`);
    return { mode: 'registered', path: preregPath, snapshot };
  }
  let saved;
  try { saved = JSON.parse(readFileSync(preregPath, 'utf8')); } catch (e) {
    return { mode: 'error', path: preregPath, error: `cannot parse preregistration file: ${e.message}` };
  }
  const result = noninferiorLib.validatePreregistration(saved, config);
  return {
    mode: 'validated',
    path: preregPath,
    ok: result.ok,
    fields: result.fields,
    mismatches: result.mismatches.map((field) => ({ field, promised: saved[field], actual: config[field] })),
    snapshot: saved,
  };
}

// ---------------------------------------------------------------------------
// Failure corpus — publish regressions next to wins, sanitized
// ---------------------------------------------------------------------------

const FAILURE_SAMPLE_CLIP = 2000;

function groupPairedCells(results) {
  const cells = new Map();
  for (const r of results || []) {
    if (!r) continue;
    const key = `${r.taskId}|${r.model}|${r.framework}`;
    if (!cells.has(key)) cells.set(key, {});
    cells.get(key)[r.arm] = r;
  }
  return [...cells.values()].filter((c) => c.raw && c.slimout);
}

function successOf(run) { return !!((run.metrics && run.metrics.success) ?? run.success); }

/**
 * Discordant pairs (raw succeeded where slimout failed, or vice versa) become
 * sanitized corpus entries mirroring export-failure-corpus.js rules:
 * redact secrets, strip local paths, then REFUSE anything still matching the
 * leak regex — fail loud, never leak. Sanitization reuses that module's own
 * code paths rather than reimplementing them.
 *
 * Every discordant pair also carries a deterministic failure-taxonomy
 * classification (entry.taxonomy) computed by benchmark/failure-taxonomy.js
 * from the two runs, their transcripts and — when available — judge verdicts.
 */
function buildFailureEntries(results, { readFileSync = fs.readFileSync, now = new Date().toISOString(), taskById = null, judgeBundles = null } = {}) {
  const entries = [];
  const leaked = [];
  let classify = null;
  try {
    const taxonomyModule = require('./failure-taxonomy');
    if (taxonomyModule && typeof taxonomyModule.classifyDisagreement === 'function') {
      classify = taxonomyModule.classifyDisagreement;
    }
  } catch { /* taxonomy optional — entries just omit the field */ }
  const verdictsByCell = new Map();
  for (const b of judgeBundles || []) {
    if (b && b.taskId) verdictsByCell.set(`${b.taskId}|${b.model}|${b.framework}`, b.verdicts || {});
  }
  for (const cell of groupPairedCells(results)) {
    const rawOk = successOf(cell.raw);
    const slimoutOk = successOf(cell.slimout);
    if (rawOk === slimoutOk) continue;
    // Cell identity lives on the RECORDS (groupPairedCells keys the map by
    // taskId|model|framework but the value object carries only raw/slimout).
    // Reading them here fixes the historical "undefined:rtk:undefined" ids.
    const cellTaskId = cell.raw.taskId ?? cell.slimout.taskId;
    const cellModel = cell.raw.model ?? cell.slimout.model;
    const cellFramework = cell.raw.framework ?? cell.slimout.framework;
    const loser = rawOk ? cell.slimout : cell.raw;
    const sample = (run) => {
      const text = readTranscriptSafe(readFileSync, run.transcriptPath);
      return text.length > FAILURE_SAMPLE_CLIP ? text.slice(0, FAILURE_SAMPLE_CLIP) : text;
    };
    const task = taskById ? (taskById.get(cellTaskId) ?? null) : null;
    let taxonomy;
    if (classify) {
      try {
        taxonomy = classify({
          rawRun: cell.raw,
          slimoutRun: cell.slimout,
          judgeVerdicts: verdictsByCell.get(`${cellTaskId}|${cellModel}|${cellFramework}`) || null,
          task,
          readFileSync,
        });
      } catch {
        taxonomy = null; // never let classification break corpus publication
      }
    }
    const entry = failureCorpus.sanitizeEntry({
      id: `${cellTaskId}:${loser.arm}:${cellModel}`,
      tool: cellFramework,
      category: (loser.metrics && loser.metrics.failureMode) || 'other',
      rawSucceeded: rawOk,
      slimoutFailed: !slimoutOk,
      missingNeedles: taxonomy && Array.isArray(taxonomy.signals?.missingNeedles) ? taxonomy.signals.missingNeedles.map((n) => n.line || n) : [],
      rawSample: sample(cell.raw),
      slimoutSample: sample(cell.slimout),
      capturedAt: now,
    });
    entry.taskId = cellTaskId;
    entry.model = cellModel;
    entry.loserArm = loser.arm;
    entry.direction = rawOk ? 'slimout-regression' : 'slimout-win';
    if (taxonomy) entry.taxonomy = sanitizeTaxonomy(taxonomy);
    if (failureCorpus.entryHasLeak(entry)) { leaked.push(entry.id); continue; }
    entries.push(entry);
  }
  return { entries, leaked };
}

/** Sanitizes every string leaf of a taxonomy classification (same rules as the corpus body). */
function sanitizeTaxonomy(taxonomy) {
  const scrub = (v) => {
    if (typeof v === 'string') {
      let out = v;
      try { out = failureCorpus.sanitizeText(out); } catch { return '[UNSANITIZABLE]'; }
      return out.length > FAILURE_SAMPLE_CLIP ? out.slice(0, FAILURE_SAMPLE_CLIP) : out;
    }
    if (Array.isArray(v)) return v.map(scrub);
    if (v && typeof v === 'object') {
      const o = {};
      for (const [k, val] of Object.entries(v)) o[k] = scrub(val);
      return o;
    }
    return v;
  };
  return scrub(taxonomy);
}

/** Appends sanitized entries as JSONL; returns how many lines were written. */
function appendFailureCorpus(entries, corpusPath) {
  if (!entries.length) return 0;
  ensureDirFor(corpusPath);
  fs.appendFileSync(corpusPath, `${entries.map((e) => JSON.stringify(e)).join('\n')}\n`);
  return entries.length;
}

/** Aggregates the Failures/Wins section inputs from results + corpus entries. */
function summarizeFailures(compare, entries) {
  const histogram = {};
  const taxonomyHistogram = {};
  for (const e of entries) {
    if (e.direction !== 'slimout-regression') continue;
    histogram[e.category] = (histogram[e.category] || 0) + 1;
    const cat = e.taxonomy && e.taxonomy.category ? e.taxonomy.category : 'unclassified';
    const key = cat === 'unclassified' || !e.taxonomy ? cat : `${cat}${e.taxonomy.lowConfidence ? ' (lowConfidence)' : ''}`;
    taxonomyHistogram[key] = (taxonomyHistogram[key] || 0) + 1;
  }
  return {
    discordantPairs: compare.pairs.discordant,
    regressions: entries.filter((e) => e.direction === 'slimout-regression').length,
    wins: entries.filter((e) => e.direction === 'slimout-win').length,
    histogram,
    taxonomy: {
      categories: require('./failure-taxonomy').TAXONOMY,
      histogram: taxonomyHistogram,
    },
    sampleIds: entries.slice(0, 10).map((e) => e.id),
    totalInCorpus: entries.length,
  };
}

// ---------------------------------------------------------------------------
// Summary rendering — base sections byte-compatible with the legacy renderer
// ---------------------------------------------------------------------------

function renderCoverageMd(coverage, skips) {
  const lines = [];
  lines.push('');
  lines.push('## Coverage matrix');
  if (!coverage || !coverage.total) {
    lines.push('');
    lines.push('No coverage data (tasks carry no language/os/source.kind/difficulty fields).');
    return lines.join('\n');
  }
  lines.push('');
  lines.push(`Total tasks: ${coverage.total}`);
  lines.push('');
  lines.push('| Dimension | Breakdown |');
  lines.push('| --- | --- |');
  lines.push(`| language | ${Object.entries(coverage.byLanguage).map(([k, v]) => `${k}: ${v}`).join(', ')} |`);
  lines.push(`| os | ${Object.entries(coverage.byOs).map(([k, v]) => `${k}: ${v}`).join(', ')} |`);
  lines.push(`| source.kind | ${Object.entries(coverage.bySourceKind).map(([k, v]) => `${k}: ${v}`).join(', ')} |`);
  lines.push(`| difficulty | ${Object.entries(coverage.byDifficulty).map(([k, v]) => `${k}: ${v}`).join(', ')} |`);
  if (skips && skips.length) {
    lines.push('');
    lines.push(`Skipped for host-OS mismatch: ${skips.map((s) => `${s.taskId} (${s.reason})`).join('; ')}`);
  }
  return lines.join('\n');
}

function renderSummaryMd(compare, meta) {
  const pct = (x) => `${(x * 100).toFixed(1)}%`;
  const ci = (w) => `[${pct(w.lower)}, ${pct(w.upper)}]`;
  const signedPct = (x) => `${x >= 0 ? '+' : ''}${(x * 100).toFixed(1)}%`;
  const lines = [];
  lines.push('# SLIMOUT external-benchmark summary');
  lines.push('');
  lines.push(meta.banner);
  lines.push('');
  lines.push(`Generated: ${meta.generatedAt}`);
  let headerLine = `Seed: ${meta.seed} | Frameworks: ${meta.frameworks.join(', ') || 'n/a'} | Models: ${meta.models.join(', ') || 'n/a'}`;
  if (meta.manifestPin) headerLine += ` | Manifest: ${meta.manifestPin.manifestId} @ ${String(meta.manifestPin.bundleHash).slice(0, 12)}…`;
  if (meta.hostOS) headerLine += ` | Host OS: ${meta.hostOS}`;
  lines.push(headerLine);
  lines.push('');
  lines.push('| Arm | n | Success rate | Wilson 95% CI | Mean tool calls | Mean wall ms | Mean in tok | Total $ |');
  lines.push('| --- | ---: | ---: | --- | ---: | ---: | ---: | ---: |');
  for (const armName of ['raw', 'slimout']) {
    const a = compare[armName];
    lines.push(`| ${a.n ? armName : `${armName} (no runs)`} | ${a.n} | ${pct(a.successRate)} | ${a.n ? ci(a.wilson) : '—'} | ${a.meanToolCalls.toFixed(2)} | ${Math.round(a.meanWallClockMs)} | ${Math.round(a.meanInputTokens)} | ${a.totalCostUsd.toFixed(4)} |`);
  }
  lines.push('');
  if (compare.netSavings) {
    const ns = compare.netSavings;
    lines.push('## Net agent savings (primary metric)');
    lines.push('');
    lines.push(`**Net Agent Token Reduction = Σ agent input tokens with SLIMOUT ÷ without SLIMOUT.** Whole-run input tokens on both arms of identical tasks — the quantity actually billed. Compression percentages are not computed here.`);
    lines.push('');
    for (const l of renderNetSavings(ns)) lines.push(l);
    lines.push('');
  }
  const rr = compare.regressionRate;
  if (rr && (rr.raw !== null || rr.slimout !== null)) {
    const fmt = (v) => (v === null ? 'n/a' : pct(v));
    lines.push(`Mean regression rate (share of post-change failures that are newly failing): raw ${fmt(rr.raw)} | slimout ${fmt(rr.slimout)}${rr.estimated ? ' (estimated: some baselines unknown)' : ''} | Δ ${signedPct(rr.delta ?? 0)}`);
  } else {
    lines.push('Mean regression rate: not computable for this run (no failProbe baselines recorded).');
  }
  lines.push('');
  lines.push(`Difference (slimout − raw): ${(compare.difference.point * 100).toFixed(1)} points, paired TOST 90% CI [${(compare.difference.lower * 100).toFixed(1)}, ${(compare.difference.upper * 100).toFixed(1)}] vs ±${(compare.difference.margin * 100).toFixed(0)} margin.`);
  lines.push(`Verdict: **${compare.verdict}** — ${compare.tost.note}`);
  lines.push(`McNemar: ${compare.mcnemar.note}`);
  lines.push('');
  lines.push('> Equivalence wording follows src/equivalence.js: absence of a significant difference is NOT equivalence.');

  if (meta.nonInferiority) {
    const ni = meta.nonInferiority;
    lines.push('');
    lines.push(`## Non-inferiority vs predefined margin δ = ${(ni.delta * 100).toFixed(1)}% (one-sided α=${ni.alpha})`);
    lines.push('');
    if (!ni.applicable) {
      lines.push(`Not applicable: ${ni.note}`);
    } else {
      lines.push('| Metric | SLIMOUT − Raw | CI lower | CI upper | Verdict vs δ |');
      lines.push('| --- | ---: | ---: | ---: | --- |');
      for (const key of ['successRate', 'testPassRate']) {
        const m = ni[key];
        lines.push(`| ${key} | ${signedPct(m.diff)} | ${signedPct(m.ciLower)} | ${signedPct(m.ciUpper)} | **${m.passes ? 'PASS' : 'FAIL'}** (lower bound ${m.passes ? 'clears' : 'breaches'} −δ) |`);
      }
      lines.push('');
      lines.push('PASS means SLIMOUT is statistically no worse than raw by more than the predefined margin.');
      lines.push('Intervals above are Newcombe-MOVER (Wilson-based hybrid-score) 95% CIs on the difference.');
      const crossesZero = ['successRate', 'testPassRate'].some((key) => ni[key].ciLower <= 0 && ni[key].ciUpper >= 0);
      if (crossesZero) {
        lines.push('');
        lines.push('> **Honesty check: not statistically significant ≠ equivalent.** At least one CI above crosses zero, so these data cannot distinguish the arms — that is NOT evidence the arms perform identically. See also the TOST verdict and src/equivalence.js wording.');
      }
    }
  }

  const failures = meta.failures;
  if (failures) {
    lines.push('');
    lines.push('## Wins and failures (both directions reported)');
    lines.push('');
    lines.push(`Discordant pairs (arms disagreed): ${failures.discordantPairs}`);
    const hist = Object.entries(failures.histogram);
    lines.push(`- SLIMOUT regressions (raw succeeded, SLIMOUT failed): ${failures.regressions}${hist.length ? ` — failure modes: ${hist.map(([k, v]) => `${k} ${v}`).join(', ')}` : ''}`);
    lines.push(`- SLIMOUT wins (SLIMOUT succeeded, raw failed): ${failures.wins}`);
    if (failures.taxonomy && Object.keys(failures.taxonomy.histogram).length) {
      lines.push(`- Taxonomy of regressions: ${Object.entries(failures.taxonomy.histogram).map(([k, v]) => `${k}: ${v}`).join(', ')}`);
    }
    lines.push(`- Sample ids: ${failures.sampleIds.length ? failures.sampleIds.join(', ') : '(none)'}`);
  }

  const infra = meta.infraFailures;
  if (infra) {
    lines.push('');
    lines.push('## Infrastructure & non-product failures');
    lines.push('');
    lines.push(`${infra.note}`);
    // Every kind is listed, including zeros — non-product problems are never
    // silently droppable from the report.
    for (const k of infra.kinds || Object.keys(infra.counts)) {
      const count = infra.counts[k] || 0;
      const samples = count && (infra.sampleTaskIds[k] || []).length ? ` (e.g. ${infra.sampleTaskIds[k].join(', ')})` : '';
      lines.push(`- ${k}: ${count}${samples}`);
    }
  }

  const judge = meta.judge;
  if (judge) {
    lines.push('');
    lines.push('## Independent judge');
    lines.push('');
    if (judge.status === 'unavailable') {
      lines.push(`Judge \`${judge.model}\` — status: **unavailable** (${judge.reason}). No verdicts collected; run is not judge-verified.`);
    } else {
      lines.push(`Judge \`${judge.model}\` (provider: ${judge.provider ?? 'unknown'}) judged ${judge.judgedPairs} paired task(s).`);
      for (const [arm, counts] of Object.entries(judge.verdictCounts || {})) {
        lines.push(`- ${arm}: ${Object.entries(counts).map(([k, v]) => `${k} ${v}`).join(', ')}`);
      }
      for (const [arm, agg] of Object.entries(judge.agreement || {})) {
        if (arm === 'overall' || !agg) continue;
        lines.push(`- judge-vs-harness agreement ${arm}: ${(agg.rate * 100).toFixed(0)}% Wilson ${ci(agg.wilson)} (n=${agg.n})`);
      }
      const overallAgg = judge.agreement && judge.agreement.overall;
      if (overallAgg) lines.push(`- overall agreement: ${(overallAgg.rate * 100).toFixed(0)}% Wilson ${ci(overallAgg.wilson)} (n=${overallAgg.n})`);
    }
  }

  const reviews = meta.reviews;
  if (reviews) {
    lines.push('');
    lines.push('## Human spot-check review');
    lines.push('');
    lines.push(`Merged ${reviews.mergedCount} human decision(s). Exact agreement with judge: ${(reviews.agreement.exactRate * 100).toFixed(0)}% Wilson ${ci(reviews.agreement.wilson)} over ${reviews.agreement.pairs} pair(s); confirmed ${reviews.agreement.confusion.confirmed}, upgraded ${reviews.agreement.confusion.upgraded}, overturned ${reviews.agreement.confusion.overturned}.`);
    if (reviews.errors.length) {
      lines.push('');
      lines.push(`Decision errors (${reviews.errors.length}): ${reviews.errors.join('; ')}`);
    }
  }

  const prereg = meta.preregistration;
  if (prereg) {
    lines.push('');
    lines.push(`## Preregistration (${prereg.path})`);
    lines.push('');
    if (prereg.mode === 'registered') {
      lines.push('Snapshot registered this run (pre-data promise frozen to disk). Future runs must validate against it.');
    } else if (prereg.mode === 'error') {
      lines.push(`> *** PRE-REGISTRATION MISMATCH *** — ${prereg.error}`);
    } else if (prereg.ok) {
      lines.push('Validated: run configuration matches the preregistered promise on every field.');
    } else {
      lines.push('> *** PRE-REGISTRATION MISMATCH ***');
      for (const m of prereg.mismatches) {
        lines.push(`> - field '${m.field}': promised ${JSON.stringify(m.promised)} but ran ${JSON.stringify(m.actual)}`);
      }
      lines.push('>');
      lines.push('> The analysis ran anyway; treat every conclusion below as exploratory, not confirmatory.');
    }
  }

  if (meta.coverage) lines.push(renderCoverageMd(meta.coverage, meta.skips));

  return `${lines.join('\n')}\n`;
}

module.exports = {
  sanitizeName,
  ensureDirFor,
  loadFrozenBundle,
  buildSampleManifest,
  writeFrozenBundle,
  buildDraftManifest,
  makeJudgeCallModel,
  judgeProviderStatus,
  setupJudge,
  judgeOnePair,
  judgePairedCells,
  writeVerdictFile,
  flattenVerdictRows,
  buildJudgeSection,
  SPOT_CHECK_README,
  writeSpotCheckArtifacts,
  mergeReviewDecisions,
  nonInferioritySection,
  buildPreregistrationConfig,
  handlePreregistration,
  buildFailureEntries,
  appendFailureCorpus,
  summarizeFailures,
  renderSummaryMd,
};
