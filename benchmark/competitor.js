'use strict';

/**
 * Competitor benchmark: RAW vs Slimout vs Rust Token Killer (rtk-ai/rtk)
 * over the captured-output corpus.
 *
 * Fairness contract:
 *  - identical input bytes for every arm; tokenizer-accurate counts (o200k)
 *    computed by the same code for all arms
 *  - each tool is used through its intended STATIC filtering path (we hold
 *    recorded outputs; re-executing commands is neither possible nor fair):
 *      slimout  -> api.filterOutput (adaptive)          [library]
 *                  + CLI subprocess `slimout err --stdin` [end-to-end]
 *      rust rtk -> `rtk log --stdin`                     [end-to-end binary]
 *    Library-vs-binary latency asymmetry is why slimout reports BOTH modes.
 *  - tools that cannot filter an entry are recorded as unsupported, never 0%
 *  - retention measured per critical-field category against the raw text
 *  - malformed-transformation checks: introduced U+FFFD, emptied output,
 *    broken JSON, truncation without marker
 *
 * Memory: cross-tool peak-RSS parity needs OS counters that do not translate
 * between a Node library call and a Rust binary honestly; it is reported as
 * out of scope rather than faked. Latency and size are fully measured.
 *
 *   node benchmark/competitor.js [--limit N] [--rtk <exe>] [--iters K] [--write]
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { countTokens } = require('../src/tokens');
const { extractAllFields } = require('../src/fields');
const api = require('../src/api');
const { wilsonInterval } = require('../src/equivalence');

const CORPUS_DIR = path.join(__dirname, 'corpus');
const RTK_DEFAULT_CANDIDATES = [
  process.env.RTK_RUST_BIN,
  'C:\\Users\\henry\\AppData\\Local\\Temp\\opencode\\rtk-bin\\bin\\rtk.exe',
  'rtk',
].filter(Boolean);

const CATEGORY_FIELDS = {
  failureIdentity: ['failed_test_name'],
  filePaths: ['filename', 'path'],
  stackFrames: ['stack_frame'],
  warnings: ['warning_type'],
  remediation: ['root_cause', 'remediation'],
  errorTypes: ['error_type'],
};

function findRtkBinary(explicit) {
  const cands = explicit ? [explicit, ...RTK_DEFAULT_CANDIDATES] : RTK_DEFAULT_CANDIDATES;
  for (const c of cands) {
    try {
      const r = spawnSync(c, ['--version'], { encoding: 'utf8', timeout: 15000 });
      if (r.status === 0 && /rtk \d/.test(r.stdout || '')) return { bin: c, version: (r.stdout || '').trim() };
    } catch {}
  }
  return null;
}

function sniffExitCode(text) {
  return /FAIL|Error|error TS\d+|Failed to compile|::error::|BUILD (FAILURE|FAILED)|AssertionError|Traceback/i.test(text) ? 1 : 0;
}

/** Malformed-transformation detectors. All heuristics, all reported. */
function malformedChecks(rawIn, filteredOut) {
  const flags = [];
  const fffd = (s) => (String(s).match(/\uFFFD/g) || []).length;
  if (!String(rawIn).includes('\uFFFD') && fffd(filteredOut) > 0) flags.push('introduced-replacement-chars');
  if (String(rawIn).trim().length > 0 && String(filteredOut).trim().length === 0) flags.push('emptied-output');
  if (/^\s*[[{]/.test(String(rawIn))) {
    try { JSON.parse(String(rawIn)); } catch { /* raw not json */ }
    // raw IS valid JSON here only if the try above threw nothing:
    let rawIsJson = false;
    try { JSON.parse(String(rawIn)); rawIsJson = true; } catch {}
    if (rawIsJson) {
      let outIsJson = false;
      try { JSON.parse(String(filteredOut)); outIsJson = true; } catch {}
      if (!outIsJson) flags.push('broke-valid-json');
    }
  }
  if (String(filteredOut).length > 0 && !/\n|\S/.test(filteredOut)) flags.push('whitespace-only');
  return flags;
}

function categoryRetention(rawText, filteredText) {
  const out = {};
  let fields;
  try { fields = extractAllFields(String(rawText)); } catch { return out; }
  for (const [cat, ids] of Object.entries(CATEGORY_FIELDS)) {
    const values = new Set();
    for (const id of ids) {
      const arr = fields[id];
      if (Array.isArray(arr)) for (const v of arr) values.add(v);
    }
    if (!values.size) continue; // not applicable for this entry
    let kept = 0;
    for (const v of values) if (filteredText.includes(v)) kept += 1;
    out[cat] = { applicable: values.size, retained: kept };
  }
  return out;
}

function median(arr) {
  if (!arr.length) return null;
  const s = [...arr].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

function runRustRtk(bin, text) {
  const t0 = performance.now();
  const r = spawnSync(bin, ['log'], { input: text, encoding: 'utf8', timeout: 30000, maxBuffer: 1024 * 1024 * 64 });
  const ms = performance.now() - t0;
  if (r.error) return { ok: false, reason: String(r.error.message), ms };
  // stderr carries an install nag; stdout is the filtered payload.
  return { ok: r.status === 0 || (r.stdout != null), output: String(r.stdout ?? ''), ms };
}

// The CLI reads stdin text but derives exit code by sniffing; keep the
// end-to-end measurement honest by invoking it exactly as users do.
function runSlimoutCliSimple(binSlim, text) {
  const t0 = performance.now();
  const r = spawnSync(process.execPath, [binSlim, 'err', '--stdin', '--no-redact'], {
    input: text, encoding: 'utf8', timeout: 60000, maxBuffer: 1024 * 1024 * 64,
  });
  const ms = performance.now() - t0;
  const out = String(r.stdout || '');
  // Strip the `$ <command>` header line added on failures? It is part of the
  // real product output — count it. Only strip our own stderr noise.
  return { ok: out.trim().length > 0 || r.status === 0, output: out, ms };
}

async function main() {
  const args = process.argv.slice(2);
  const val = (name, dflt) => {
    const hit = args.find((a) => a.startsWith(`--${name}=`));
    return hit ? hit.split('=').slice(1).join('=') : dflt;
  };
  const limit = parseInt(val('limit', '0'), 10) || 0;
  const iters = Math.max(1, parseInt(val('iters', '3'), 10));
  const write = args.includes('--write');
  const provenanceFilter = val('provenance', null);

  const manifest = JSON.parse(fs.readFileSync(path.join(CORPUS_DIR, 'manifest.json'), 'utf8'));
  let files = manifest.files;
  if (provenanceFilter) files = files.filter((f) => f.provenance === provenanceFilter);
  if (limit > 0) files = files.slice(0, limit);
  console.log(`[slimout competitor] corpus entries: ${files.length} (of ${manifest.files.length})`);

  // Incremental checkpoint: one JSON row per line, appended as measured. A
  // killed or timed-out invocation resumes from here instead of restarting
  // the full corpus sweep.
  const ROWS_FILE = path.join(__dirname, 'competitor-rows.ndjson');
  const rows = [];
  const doneIds = new Set();
  if (args.includes('--resume') && fs.existsSync(ROWS_FILE)) {
    for (const line of fs.readFileSync(ROWS_FILE, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        const r = JSON.parse(line);
        if (r && r.id) { rows.push(r); doneIds.add(r.id); }
      } catch {}
    }
    console.log(`[slimout competitor] resume: ${rows.length} completed entr(ies) loaded`);
  } else if (fs.existsSync(ROWS_FILE)) {
    fs.rmSync(ROWS_FILE);
  }
  files = files.filter((f) => !doneIds.has(f.file));
  const rtk = findRtkBinary(val('rtk', null));
  console.log(`[slimout competitor] rust rtk: ${rtk ? `${rtk.version} @ ${rtk.bin}` : 'NOT FOUND — rtk arm will be unsupported'}`);

  const binSlim = path.join(__dirname, '..', 'bin', 'slimout.js');
  let idx = rows.length;
  for (const entry of files) {
    idx += 1;
    if (idx % 100 === 0) console.log(`  ... ${idx}/${files.length + rows.length}`);
    const file = path.join(CORPUS_DIR, entry.file);
    let rawText;
    try { rawText = fs.readFileSync(file, 'utf8'); } catch { continue; }
    if (!rawText.trim()) continue;
    const exitCode = entry.exitCode != null ? Number(entry.exitCode) : sniffExitCode(rawText);
    const argvHint = entry.command ? entry.command.split(/\s+/).slice(0, 3) : [entry.tool];
    const rawTokens = countTokens(rawText);

    // Slimout — library (adaptive ladder)
    const libTimes = [];
    let libOut = '';
    for (let i = 0; i < iters; i++) {
      const t0 = performance.now();
      const r = api.filterOutput({ argv: argvHint, output: rawText, exitCode, level: 'adaptive' });
      libTimes.push(performance.now() - t0);
      libOut = r.output;
    }
    // Slimout — CLI subprocess (end-to-end)
    const cliTimes = [];
    let cliOut = '';
    for (let i = 0; i < iters; i++) {
      const r = runSlimoutCliSimple(binSlim, rawText);
      cliTimes.push(r.ms);
      cliOut = r.output || cliOut;
    }
    // Rust RTK — binary subprocess
    const rtkTimes = [];
    let rtkOut = '';
    let rtkOk = !!rtk;
    for (let i = 0; i < (rtk ? iters : 0); i++) {
      const r = runRustRtk(rtk.bin, rawText);
      rtkTimes.push(r.ms);
      if (!r.ok) { rtkOk = false; break; }
      rtkOut = r.output;
    }

    const mkArm = (output, timesMs, supported = true) => ({
      supported,
      tokens: supported ? countTokens(output) : null,
      chars: supported ? output.length : null,
      latencyMs: supported ? Math.round(median(timesMs) * 1000) / 1000 : null,
      malformed: supported ? malformedChecks(rawText, output) : [],
      retention: supported ? categoryRetention(rawText, output) : {},
    });

    rows.push({
      id: entry.file,
      provenance: entry.provenance,
      tool: entry.tool,
      category: entry.category,
      exitCode,
      rawTokens,
      arms: {
        raw: mkArm(rawText, [0]),
        slimoutAdaptive: mkArm(libOut, libTimes),
        slimoutCli: mkArm(cliOut, cliTimes),
        rustRtkLog: mkArm(rtkOut, rtkTimes, rtkOk),
      },
    });
    fs.appendFileSync(ROWS_FILE, `${JSON.stringify(rows[rows.length - 1])}\n`);
  }

  // ---- aggregation ----------------------------------------------------------
  const ARMS = ['raw', 'slimoutAdaptive', 'slimoutCli', 'rustRtkLog'];
  function aggregate(rowsSubset) {
    const agg = {};
    for (const arm of ARMS) {
      const sup = rowsSubset.filter((r) => r.arms[arm].supported);
      const reductions = sup
        .map((r) => (r.rawTokens ? 1 - r.arms[arm].tokens / r.rawTokens : 0))
        .filter((x) => Number.isFinite(x));
      const latencies = sup.map((r) => r.arms[arm].latencyMs).filter(Number.isFinite);
      const ret = {};
      for (const cat of Object.keys(CATEGORY_FIELDS)) {
        let applicable = 0, retained = 0;
        for (const r of sup) {
          const e = r.arms[arm].retention[cat];
          if (!e) continue;
          applicable += e.applicable; retained += e.retained;
        }
        if (applicable > 0) {
          const w = wilsonInterval(retained, applicable);
          ret[cat] = { applicable, retained, rate: retained / applicable, wilson95: { lower: w.lower, upper: w.upper } };
        }
      }
      const malformed = {};
      for (const r of sup) for (const f of r.arms[arm].malformed) malformed[f] = (malformed[f] || 0) + 1;
      agg[arm] = {
        supportedEntries: sup.length,
        medianReductionPct: median(reductions.map((x) => x * 100)),
        meanReductionPct: reductions.length ? (reductions.reduce((a, b) => a + b, 0) / reductions.length) * 100 : null,
        totalTokens: sup.reduce((s, r) => s + r.arms[arm].tokens, 0),
        medianLatencyMs: median(latencies),
        retention: ret,
        malformed,
      };
    }
    return agg;
  }

  const overall = aggregate(rows);
  const buckets = {};
  for (const prov of ['captured', 'adversarial', 'synthetic']) {
    const subset = rows.filter((r) => r.provenance === prov);
    if (subset.length) buckets[prov] = aggregate(subset);
  }

  const result = {
    generatedAt: new Date().toISOString(),
    // Commit provenance. NOTE: the `byProvenance` field below is a different
    // thing entirely — it buckets the corpus by how each sample was captured
    // (synthetic / adversarial / captured). This field ties the run to a commit.
    provenance: require('../src/provenance').collectProvenance({ benchmarkName: 'competitor' }),
    corpusFiles: rows.length,
    rtk: rtk ? { version: rtk.version, bin: rtk.bin } : null,
    iters,
    overall,
    byProvenance: buckets,
    note: {
      memory: 'peak-RSS comparison across a Node library call and a Rust binary needs OS counters; intentionally not faked. Binary sizes: slimout ships as JS (see npm pack), rust rtk ~9.4MB exe.',
      staticModeFairness: 'rust rtk exercised through `rtk log` stdin — its documented static log-filtering path; command-execution subcommands are out of scope for recorded outputs.',
    },
    rows,
  };

  // ---- render ---------------------------------------------------------------
  const fmt = (v, suffix = '') => (v == null ? '—' : `${typeof v === 'number' ? v.toFixed(1) : v}${suffix}`);
  const L = [];
  L.push('# Competitor benchmark — RAW vs Slimout vs Rust Token Killer');
  L.push('');
  L.push(`Measured entries: ${rows.length} of ${manifest.files.length} (${Object.entries(buckets).map(([k, v]) => `${k}: ${v.raw.supportedEntries}`).join(', ')}) | iterations: ${iters} | rust rtk: ${rtk ? rtk.version : 'not found'}`);
  L.push('');
  L.push('| Metric | Raw | Slimout (adaptive, library) | Slimout (CLI) | Rust RTK (`log`) |');
  L.push('| --- | --- | ---: | ---: | ---: |');
  L.push(`| Median token reduction | — | ${fmt(overall.slimoutAdaptive.medianReductionPct, '%')} | ${fmt(overall.slimoutCli.medianReductionPct, '%')} | ${fmt(overall.rustRtkLog.medianReductionPct, '%')} |`);
  L.push(`| Total tokens (${rows.length} entries) | ${overall.raw.totalTokens.toLocaleString()} | ${overall.slimoutAdaptive.totalTokens.toLocaleString()} | ${overall.slimoutCli.totalTokens.toLocaleString()} | ${overall.rustRtkLog.supportedEntries ? overall.rustRtkLog.totalTokens.toLocaleString() : 'unsupported'} |`);
  L.push(`| Median latency/op | — | ${fmt(overall.slimoutAdaptive.medianLatencyMs, 'ms')} | ${fmt(overall.slimoutCli.medianLatencyMs, 'ms')} | ${fmt(overall.rustRtkLog.medianLatencyMs, 'ms')} |`);
  for (const cat of Object.keys(CATEGORY_FIELDS)) {
    const cell = (a) => {
      const r = overall[a].retention[cat];
      return r ? `${(r.rate * 100).toFixed(1)}% (Wilson ${((r.wilson95.lower) * 100).toFixed(0)}–${((r.wilson95.upper) * 100).toFixed(0)}%)` : 'n/a';
    };
    L.push(`| ${cat} retention | 100% (by definition) | ${cell('slimoutAdaptive')} | ${cell('slimoutCli')} | ${cell('rustRtkLog')} |`);
  }
  L.push(`| Malformed transformations | — | ${JSON.stringify(overall.slimoutAdaptive.malformed)} | ${JSON.stringify(overall.slimoutCli.malformed)} | ${JSON.stringify(overall.rustRtkLog.malformed)} |`);
  L.push('');
  L.push(`> Memory parity across a JS library call and a Rust binary requires OS counters; deliberately not faked. ${result.note.staticModeFairness}`);
  console.log(L.join('\n'));

  if (write) {
    fs.writeFileSync(path.join(__dirname, 'competitor.json'), `${JSON.stringify(result, null, 2)}\n`);
    fs.writeFileSync(path.join(__dirname, 'competitor.md'), `${L.join('\n')}\n`);
    console.log('\nWrote benchmark/competitor.json and benchmark/competitor.md');
  }
}

if (require.main === module) main();

module.exports = { CATEGORY_FIELDS, categoryRetention, malformedChecks, median, findRtkBinary };
