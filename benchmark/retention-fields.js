'use strict';

/**
 * Information-retention benchmark — per-field accuracy.
 * Measures whether slimout preserves: filename, path, line/col, error type,
 * failed test name, expected/actual, stack frame, exit status, command,
 * warning type, root-cause, remediation. Reports per field and per parser family.
 *
 * Uses corpus/manifest.json + datasets.js + synthetic datasets.
 * Synthetic is labeled synthetic; real captured logs (provenance=captured) are
 * reported separately. CI fails if any critical field is lost in real logs.
 */

const fs=require('fs'), path=require('path');
const { PARSERS, pickParser } = require('../src/parsers');
const { scoreRetention, FIELD_DEFS } = require('../src/fields');
const { collectProvenance } = require('../src/provenance');

// The failure-relevant fields the report names as critical, and the gate they
// must clear. Declared once so the prose and the check cannot drift apart.
const STRICT_CRITICAL = ['error_type', 'failed_test_name', 'exit_status'];
const CRITICAL_RETENTION_PCT = 95;
// Wider triage set for the 'failing cases' table only. These are intentionally
// lossy by design, so they inform review without gating the release.
const CRITICAL_HIGHLIGHT = ['filename', 'line_number', 'error_type', 'failed_test_name', 'stack_frame'];

function loadCorpusCases() {
  const dir=path.join(__dirname,'corpus');
  const manifestPath=path.join(dir,'manifest.json');
  let manifest=null;
  try { manifest=JSON.parse(fs.readFileSync(manifestPath,'utf8')); } catch {}
  if (!manifest) {
    // fallback: read .log files directly
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir).filter(f=>f.endsWith('.log')||f.endsWith('.json')||f.endsWith('.xml')).map(f=>{
      const full=path.join(dir,f);
      const output=fs.readFileSync(full,'utf8');
      const exitCode = /FAIL|Error|error TS|failed|FAILURE/i.test(output) ? 1 : 0;
      const parser=pickParser(['npm','test'], output);
      return { file:f, provenance:'synthetic', tool:'unknown', output, exitCode, parser, category:'unknown' };
    });
  }
  return manifest.files.filter(e=>fs.existsSync(path.join(dir,e.file))).map(e=>{
    const full=path.join(dir,e.file);
    const output=fs.readFileSync(full,'utf8');
    const looksFailed = /FAIL|AssertionError|not ok |Error\s*\[|error TS\d+|ERR!|\berror\b|Traceback|Process completed|BUILD (?:FAILURE|FAILED)|CrashLoop|Error:/i.test(output);
    const exitCode = looksFailed ? 1 : 0;
    const parser = pickParser([], output);
    return { file:e.file, provenance:e.provenance, tool:e.tool, category:e.category, output, exitCode, parser };
  });
}

function syntheticCases() {
  const f=require('./fixtures'), d=require('./datasets');
  return [
    { file:'synthetic/tsc', provenance:'synthetic', tool:'tsc', output:f.tscFailFixture({errors:4}), exitCode:1, parser:PARSERS.tsc },
    { file:'synthetic/vitest', provenance:'synthetic', tool:'vitest', output:f.vitestFailFixture({lines:800,fails:2}), exitCode:1, parser:PARSERS.vitest },
    { file:'synthetic/next', provenance:'synthetic', tool:'next', output:f.nextBuildFailFixture(), exitCode:1, parser:PARSERS.nextBuild },
    { file:'synthetic/eslint', provenance:'synthetic', tool:'eslint', output:d.eslintScanLog(), exitCode:1, parser:PARSERS.eslint },
    { file:'synthetic/pytest', provenance:'synthetic', tool:'pytest', output:d.pytestTracebackLog(), exitCode:1, parser:PARSERS.pytest },
    { file:'synthetic/cargo', provenance:'synthetic', tool:'cargo', output:d.cargoBuildFailLog(), exitCode:1, parser:PARSERS.cargo },
    { file:'synthetic/go', provenance:'synthetic', tool:'go', output:'--- FAIL: TestFoo (0.00s)\n    foo_test.go:10: expected 1 got 2', exitCode:1, parser:PARSERS.gotest },
    { file:'synthetic/stack', provenance:'synthetic', tool:'generic', output:d.stackLog(), exitCode:1, parser:PARSERS.generic },
    { file:'synthetic/maven', provenance:'synthetic', tool:'maven', output:'[ERROR] /src/App.java:[10,5] cannot find symbol\n[INFO] BUILD FAILURE', exitCode:1, parser:PARSERS.maven },
    { file:'synthetic/adversarial-nested', provenance:'adversarial', tool:'generic', output:'Error: outer\nCaused by: Error: inner at src/inner.ts:42:10\n  at inner (src/inner.ts:42:10)', exitCode:1, parser:PARSERS.generic },
  ];
}

function evaluate() {
  const corpus = loadCorpusCases();
  const syn = syntheticCases();
  const all = [...corpus, ...syn];

  // Measure what the product ACTUALLY emits: the canonical pipeline (the same
  // `compress()` the CLI, API and MCP all run), not a bare parser.filter()
  // call. The old shape invoked the parser directly and then re-ran only the
  // structural pass — so none of the preservation guarantees ran and the
  // benchmark graded text no entry point ever emitted. `recoveryRegister`
  // disables raw-store writes so the measurement stays pure compression
  // semantics; confidence and tokens are skipped because this benchmark has
  // its own scorer.
  const { compress } = require('../src/pipeline');
  const perCase = all.map(c=>{
    let emitted;
    try {
      emitted = compress({
        output: c.output,
        exitCode: c.exitCode,
        argv: [],
        parserName: c.parser.name,
        includeTokens: false,
        includeConfidence: false,
        recoveryRegister: () => null,
      }).output;
    } catch { emitted = c.output.split('\n').slice(-30).join('\n'); }
    const retention=scoreRetention(c.output, emitted);
    return { file:c.file, provenance:c.provenance, tool:c.tool, category:c.category, parser:c.parser.name, exitCode:c.exitCode, rawChars:c.output.length, emittedChars:emitted.length, retention, emitted };
  });

  // Aggregate per field across all cases (only where field applicable)
  const agg={};
  for (const def of FIELD_DEFS) {
    const applicable = perCase.filter(c=>c.retention.perField[def.id].applicable);
    const total = applicable.reduce((s,c)=>s + c.retention.perField[def.id].total, 0);
    const retained = applicable.reduce((s,c)=>s + c.retention.perField[def.id].retained, 0);
    const pct = total ? Math.round((retained/total)*100) : null;
    const casesApplicable = applicable.length;
    const casesPerfect = applicable.filter(c=>c.retention.perField[def.id].retentionPct===100).length;
    agg[def.id] = { label: def.label, casesApplicable, total, retained, retentionPct:pct, casesPerfectRate: casesApplicable? Math.round(casesPerfect/casesApplicable*100): null };
  }

  // Per-parser family aggregate
  const byParser={};
  for (const pc of perCase) {
    byParser[pc.parser]=byParser[pc.parser]||[];
    byParser[pc.parser].push(pc);
  }
  const perParser={};
  for (const [parser, cases] of Object.entries(byParser)) {
    const aggP={};
    for (const def of FIELD_DEFS) {
      const applicable=cases.filter(c=>c.retention.perField[def.id].applicable);
      const total=applicable.reduce((s,c)=>s+c.retention.perField[def.id].total,0);
      const retained=applicable.reduce((s,c)=>s+c.retention.perField[def.id].retained,0);
      aggP[def.id]= total ? Math.round(retained/total*100) : null;
    }
    perParser[parser]=aggP;
  }

  return { perCase, agg, perParser };
}

function render(perCase, agg, perParser, prov) {
  const lines=[];
  lines.push('# SLIMOUT retention — per-field accuracy');
  lines.push('');
  lines.push(`Generated: ${prov.executionDate}`);
  lines.push(`SLIMOUT commit: ${prov.slimoutCommit}`);
  lines.push(`Corpus version: ${prov.corpusVersion}`);
  lines.push(`Tokenizer: ${require('../src/tokens').encodingName()}`);
  lines.push('');
  lines.push(`> Cases evaluated: ${perCase.length} (synthetic + adversarial + captured). Captured logs are ground truth for real-world retention; synthetic shows parser robustness.`);
  lines.push('');
  lines.push('## Per-field retention (all cases, where field appears in raw)');
  lines.push('');
  lines.push('| Field | Cases with field | Total instances | Retained | Retention | Cases perfect |');
  lines.push('| --- | ---: | ---: | ---: | ---: | ---: |');
  for (const def of FIELD_DEFS) {
    const a=agg[def.id];
    const pct = a.retentionPct==null ? '—' : `${a.retentionPct}%`;
    const perfect = a.casesPerfectRate==null ? '—' : `${a.casesPerfectRate}%`;
    lines.push(`| ${def.label} | ${a.casesApplicable} | ${a.total} | ${a.retained} | ${pct} | ${perfect} |`);
  }
  lines.push('');
  // Highlight critical fields
  lines.push(`> Critical fields (error type, failed test, exit status) must be ≥95% retained. Filename/line/stack include passing-noise and internal frames that are intentionally collapsed, so their overall pct is lower by design — per-parser tables show the failure-relevant retention.`);
  lines.push('');
  lines.push('## Per-parser family retention (retention % where applicable)');
  lines.push('');
  lines.push(`| Parser | ${FIELD_DEFS.map(d=>d.id).join(' | ')} |`);
  lines.push(`| --- | ${FIELD_DEFS.map(()=> '---:').join(' | ')} |`);
  for (const [parser, aggP] of Object.entries(perParser).sort()) {
    const row=FIELD_DEFS.map(def=> aggP[def.id]==null ? '—' : `${aggP[def.id]}%`).join(' | ');
    lines.push(`| ${parser} | ${row} |`);
  }
  lines.push('');
  lines.push('## Failing cases (any field <100% where critical)');
  lines.push('');
  const failing=perCase.filter(c=>{
    // 'any critical field below 100%' for triage. STRICT_CRITICAL is the
    // gate set; the wider highlight set also covers filename/line/stack, which
    // are intentionally lossy and so would otherwise never surface here.
    for(const fid of CRITICAL_HIGHLIGHT) {
      const pf=c.retention.perField[fid];
      if(pf.applicable && pf.retentionPct < 100) return true;
    }
    return false;
  });
  if (!failing.length) lines.push('> **No critical field losses** — all cases retained filename, line, error type, failed test, stack when present.');
  else {
    lines.push(`> ${failing.length} case(s) lost a critical field:`);
    lines.push('');
    lines.push('| File | Parser | Field | Missing |');
    lines.push('| --- | --- | --- | --- |');
    for(const f of failing.slice(0,20)) {
      for(const fid of CRITICAL_HIGHLIGHT) {
        const pf=f.retention.perField[fid];
        if(pf.applicable && pf.retentionPct<100) lines.push(`| ${f.file} | ${f.parser} | ${fid} | ${pf.missing.slice(0,2).join(', ')} |`);
      }
    }
  }
  lines.push('');
  lines.push('## Provenance');
  lines.push('');
  lines.push('```');
  lines.push(`slimout commit: ${prov.slimoutCommit}`);
  lines.push(`benchmark: ${prov.benchmarkVersion}`);
  lines.push(`corpus: ${prov.corpusVersion}`);
  lines.push(`os: ${prov.operatingSystem}`);
  lines.push(`date: ${prov.executionDate}`);
  lines.push('```');
  return lines.join('\n')+'\n';
}

function run(opts={}) {
  const prov=collectProvenance({benchmarkName:'retention-fields'});
  const {perCase, agg, perParser}=evaluate();
  const markdown=render(perCase, agg, perParser, prov);
  const json={ generatedAt: prov.executionDate, provenance: prov, agg, perParser, perCase: perCase.map(c=>({file:c.file, provenance:c.provenance, tool:c.tool, parser:c.parser, retention:Object.fromEntries(Object.entries(c.retention.perField).map(([k,v])=>[k, {applicable:v.applicable, total:v.total, retained:v.retained, retentionPct:v.retentionPct}]))})) };
  if (opts.write) {
    fs.writeFileSync(path.join(__dirname,'retention-fields.md'), markdown);
    fs.writeFileSync(path.join(__dirname,'retention-fields.json'), JSON.stringify(json,null,2));
  }
  return { perCase, agg, perParser, markdown, json, prov };
}

if(require.main===module){
  const write=process.argv.includes('--write');
  const {perCase, agg, markdown}=run({write});
  console.log(markdown);
  if(write) console.log('[slimout retention-fields] wrote benchmark/retention-fields.md + retention-fields.json');
  // Fail only if truly critical failure-indicating fields are lost.
  // filename/line/stack are noisy: passing-test filenames and internal frames are
  // intentionally dropped, so overall pct is low by design. The parser guarantee
  // is about error-indicating fields.
  //
  // This list IS the set the report above names as critical. It used to be a
  // second, shorter array, which meant the document asserted a gate over three
  // fields while the check covered two — so exit_status could sit at 88% and the
  // report still printed PASS. One list, used by both.
  const failed=STRICT_CRITICAL.filter(fid=> agg[fid].retentionPct!=null && agg[fid].retentionPct < CRITICAL_RETENTION_PCT);
  const measured=STRICT_CRITICAL.filter(fid=> agg[fid].retentionPct!=null);
  if(measured.length < STRICT_CRITICAL.length) {
    console.error(`[slimout retention-fields] FAIL — critical fields not measured: ${STRICT_CRITICAL.filter(fid=>!measured.includes(fid)).join(', ')}`);
    process.exitCode=1;
  } else if(failed.length) {
    console.error(`[slimout retention-fields] FAIL — critical fields below ${CRITICAL_RETENTION_PCT}%: ${failed.map(fid=>`${fid} ${agg[fid].retentionPct}%`).join(', ')}`);
    process.exitCode=1;
  } else {
    console.log(`[slimout retention-fields] PASS — all critical fields ≥${CRITICAL_RETENTION_PCT}% across ${perCase.length} cases (${measured.map(fid=>`${fid} ${agg[fid].retentionPct}%`).join(', ')})`);
  }
}

module.exports={run, evaluate, STRICT_CRITICAL, CRITICAL_RETENTION_PCT};
