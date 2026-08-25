'use strict';

/**
 * Memory benchmark: runs the real slimout pipeline (pickParser -> parser.filter ->
 * applyStructural) over scaled copies of benchmark/corpus/vitest-fail.log
 * (x1, x25, x100, capped ~50MB) and reports duration + memory deltas.
 * --write saves benchmark/mem.json and benchmark/mem.md.
 */

const fs = require('fs');
const path = require('path');

const P = require('../src/parsers');
const { applyStructural } = require('../src/structural');
const { countTokens } = require('../src/tokens');

const CORPUS = path.join(__dirname, 'corpus', 'vitest-fail.log');
const CAP_BYTES = 50 * 1024 * 1024;
const REPEATS = [1, 25, 100];
const WRITE = process.argv.includes('--write');

const base = fs.readFileSync(CORPUS, 'utf8');
const maxRepeats = Math.max(1, Math.floor(CAP_BYTES / Buffer.byteLength(base)));

function buildInput(repeat) {
  return base.repeat(Math.min(repeat, maxRepeats));
}

function runPipeline(output) {
  const rssBefore = process.memoryUsage().rss;
  const heapBefore = process.memoryUsage().heapUsed;
  const t0 = performance.now();

  const parser = P.pickParser(['npx', 'vitest', 'run'], output);
  const filtered = parser.filter(output, 1, {});
  const emittedLines = filtered.emitted.split('\n').filter(Boolean);
  let structured = null;
  try {
    const out = applyStructural(emittedLines, output, {});
    if (out && out.length) structured = out.join('\n');
  } catch {}
  const emitted = structured != null ? structured : filtered.emitted;

  const durationMs = performance.now() - t0;
  const memAfter = process.memoryUsage();
  return {
    durationMs: Math.round(durationMs * 100) / 100,
    peakRssDeltaMb: Math.max(0, (memAfter.rss - rssBefore) / (1024 * 1024)),
    heapUsedDeltaMb: (memAfter.heapUsed - heapBefore) / (1024 * 1024),
    rawChars: output.length,
    emittedChars: emitted.length,
    rawTokens: countTokens(output),
    emittedTokens: countTokens(emitted),
    parser: parser.name,
  };
}

const rows = [];
for (const repeat of REPEATS) {
  const input = buildInput(repeat);
  process.stderr.write(`[mem] running pipeline on ${repeat}x corpus (${(input.length / (1024 * 1024)).toFixed(1)} MB)...\n`);
  rows.push({ repeat, mbIn: input.length / (1024 * 1024), ...runPipeline(input) });
}

function fmt(n, digits = 1) {
  return n.toFixed(digits).padStart(8);
}

console.error('');
console.error('| size | in (MB) | durationMs | peakRSS delta (MB) | heapUsed delta (MB) | raw chars | emitted chars | reduction | tokens raw->emitted |');
console.error('|------|---------|------------|--------------------|---------------------|-----------|---------------|-----------|---------------------|');
for (const r of rows) {
  const reduction = ((1 - r.emittedChars / r.rawChars) * 100).toFixed(2) + '%';
  console.error(`| x${r.repeat} | ${fmt(r.mbIn)} | ${fmt(r.durationMs, 2)} | ${fmt(r.peakRssDeltaMb)} | ${fmt(r.heapUsedDeltaMb)} | ${r.rawChars} | ${r.emittedChars} | ${reduction} | ${r.rawTokens} -> ${r.emittedTokens} |`);
}

if (WRITE) {
  fs.writeFileSync(path.join(__dirname, 'mem.json'), JSON.stringify({ generatedAt: new Date().toISOString(), corpus: 'corpus/vitest-fail.log', repeats: REPEATS, results: rows }, null, 2) + '\n');
  const md = ['# Memory benchmark', '', ...rows.map((r) => `- x${r.repeat}: ${(r.mbIn).toFixed(1)}MB in, ${r.durationMs}ms, RSS delta ${(r.peakRssDeltaMb).toFixed(1)}MB, heap delta ${(r.heapUsedDeltaMb).toFixed(1)}MB, reduction ${((1 - r.emittedChars / r.rawChars) * 100).toFixed(2)}%`), ''].join('\n');
  fs.writeFileSync(path.join(__dirname, 'mem.md'), md);
}
