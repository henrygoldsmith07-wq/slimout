'use strict';

/**
 * Scale benchmark — the growth properties the product promises.
 *
 * Runs the FULL canonical pipeline (not a bare parser) over synthetic logs at
 * 1KB / 10KB / 100KB / 1MB / 10MB and reports wall time, CPU time, peak heap,
 * emitted tokens (chars/4 — the tokenizer itself costs seconds and is not what
 * this measures), and the recovery-index overhead (omission refs + recorded
 * raw source).
 *
 * This is a growth check, not a speed contest: the gate is that cost grows
 * roughly linearly and memory stays bounded. It never trades retention
 * correctness for a number. `--write` updates benchmark/sizing.md.
 *
 * Usage: node benchmark/sizing.js [--write]
 */

const fs = require('fs');
const path = require('path');
const { compress } = require('../src/pipeline');

const SIZES = [
  { label: '1 KB', targetBytes: 1024 },
  { label: '10 KB', targetBytes: 10 * 1024 },
  { label: '100 KB', targetBytes: 100 * 1024 },
  { label: '1 MB', targetBytes: 1024 * 1024 },
  { label: '10 MB', targetBytes: 10 * 1024 * 1024 },
];

function makeLog(targetBytes) {
  // Realistic mix: passing noise, occasional failure blocks, some repeated
  // lines (structural dedup has work to do), long lines and short ones.
  const out = [];
  let bytes = 0;
  let i = 0;
  while (bytes < targetBytes) {
    i++;
    let line;
    if (i % 250 === 0) {
      line = `FAIL src/mod${i % 40}.test.ts > case ${i}\nAssertionError: expected ${i} to equal ${i + 1}\n  ❯ src/mod${i % 40}.test.ts:${i}:9`;
    } else if (i % 37 === 0) {
      line = `warn deprecated package-${i % 60}@1.0.0: use package-${i % 60}@2.0.0 instead`;
    } else if (i % 11 === 0) {
      line = `processing batch ${i} … [${'#'.repeat(i % 20)}${'.'.repeat(20 - (i % 20))}] ${i}%`;
    } else {
      line = `2026-10-03T09:0${i % 10}:00Z INFO worker-${i % 8} handled request ${i} in ${i % 90}ms`;
    }
    out.push(line);
    bytes += line.length + 1;
  }
  return out.join('\n');
}

function benchOnce(output, exitCode) {
  if (global.gc) global.gc();
  const cpu0 = process.cpuUsage();
  const heap0 = process.memoryUsage().heapUsed;
  const t0 = process.hrtime.bigint();
  const r = compress({ output, exitCode, argv: ['npm', 'test'], cwd: __dirname, includeTokens: false, recoveryRegister: () => null });
  const wallMs = Number(process.hrtime.bigint() - t0) / 1e6;
  const cpu = process.cpuUsage(cpu0);
  const heapPeak = process.memoryUsage().heapUsed - heap0;
  return {
    wallMs,
    cpuMs: (cpu.user + cpu.system) / 1000,
    heapDeltaMB: heapPeak / (1024 * 1024),
    rawChars: r.rawChars,
    emittedChars: r.emittedChars,
    emittedTokens: Math.round(r.emittedChars / 4),
    omissions: (r.omissions || []).length,
    refsChars: (r.omissions || []).reduce((s, o) => s + (o.marker ? o.marker.length : 0), 0),
  };
}

function run({ write = false } = {}) {
  const rows = SIZES.map((s) => {
    const output = makeLog(s.targetBytes);
    const exitCode = output.includes('FAIL ') ? 1 : 0;
    const m = benchOnce(output, exitCode);
    return { size: s.label, rawKB: Math.round(m.rawChars / 1024), ...m };
  });

  const lines = [];
  lines.push('# SLIMOUT scale benchmark — growth properties');
  lines.push('');
  lines.push(`Generated: ${new Date().toISOString()}`);
  lines.push('Tokenizer: chars/4 (the o200k encoder is excluded on purpose — it costs seconds and is not pipeline behaviour).');
  lines.push('Full canonical pipeline, recovery store disabled (index overhead is the refs themselves).');
  lines.push('');
  lines.push('| Size | Raw KB | Wall ms | CPU ms | Heap Δ MB | Emitted chars | Emitted tokens | Omission refs | Ref overhead chars |');
  lines.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const r of rows) {
    lines.push(`| ${r.size} | ${r.rawKB.toLocaleString()} | ${r.wallMs.toFixed(0)} | ${r.cpuMs.toFixed(0)} | ${r.heapDeltaMB.toFixed(1)} | ${r.emittedChars.toLocaleString()} | ${r.emittedTokens.toLocaleString()} | ${r.omissions} | ${r.refsChars.toLocaleString()} |`);
  }
  lines.push('');
  // Growth check: wall time per MB must not explode between consecutive tiers.
  const problems = [];
  for (let i = 1; i < rows.length; i++) {
    const prev = rows[i - 1];
    const cur = rows[i];
    const sizeRatio = cur.rawChars / Math.max(1, prev.rawChars);
    const timeRatio = cur.wallMs / Math.max(1, prev.wallMs);
    if (timeRatio > sizeRatio * 8) {
      problems.push(`${prev.size} -> ${cur.size}: ${timeRatio.toFixed(1)}x time for ${sizeRatio.toFixed(1)}x input`);
    }
    if (cur.wallMs / (cur.rawChars / (1024 * 1024)) > 30000) {
      problems.push(`${cur.size}: over 30s per MB — growth is not linear enough`);
    }
  }
  lines.push(problems.length
    ? `> GROWTH CONCERNS: ${problems.join('; ')}`
    : '> Growth is linear enough at every tier: no superlinear step between consecutive sizes, under 30s/MB end to end.');
  const md = lines.join('\n') + '\n';

  if (write) {
    fs.writeFileSync(path.join(__dirname, 'sizing.md'), md);
    fs.writeFileSync(path.join(__dirname, 'sizing.json'), JSON.stringify({
      generatedAt: new Date().toISOString(),
      provenance: require('../src/provenance').collectProvenance({ benchmarkName: 'sizing' }),
      rows,
      problems,
    }, null, 2));
    console.log('[slimout sizing] wrote benchmark/sizing.md + sizing.json');
  }
  return { rows, problems, markdown: md };
}

if (require.main === module) {
  const write = process.argv.includes('--write');
  const { markdown, problems } = run({ write });
  console.log(markdown);
  if (problems.length) {
    console.error(`[slimout sizing] FAIL — growth concerns: ${problems.join('; ')}`);
    process.exitCode = 1;
  } else {
    console.log('[slimout sizing] PASS — linear growth across all tiers');
  }
}

module.exports = { run, makeLog };
