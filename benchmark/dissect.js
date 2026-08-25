'use strict';

/**
 * Disagreement forensics runner.
 *
 * Scans an external-eval output directory for discordant raw/slimout pairs
 * (judge verdicts differing, excluding unverifiable) and asymmetric failures,
 * then produces a forensic workup per pair: first divergence, removed
 * information, stage attribution, confidence replay, cause taxonomy, and a
 * regression-test fixture for every compression-attributable case.
 *
 *   node benchmark/dissect.js --eval-dir benchmark/eval/swebench-real-v1 --write
 */

const fs = require('fs');
const path = require('path');
const {
  parseTranscript,
  workupPair,
  attributeRemoval,
  confidenceReplay,
  CAUSES,
} = require('../src/dissect');
const { loadThresholds } = require('../src/adaptive');

function loadJson(p) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; } }

/** Discordant = verdicts differ on the graded scale (unverifiable excluded). */
function isDiscordant(bundle) {
  const v = bundle && bundle.verdicts;
  if (!v || !v.raw || !v.slimout) return false;
  const graded = (x) => x.verdict && x.verdict !== 'unverifiable';
  return graded(v.raw) && graded(v.slimout) && v.raw.verdict !== v.slimout.verdict;
}

/** Asymmetric failure without a usable verdict also merits a workup. */
function isAsymmetricFailure(bundle) {
  const r = bundle && bundle.records;
  if (!r || !r.raw || !r.slimout) return false;
  if (isDiscordant(bundle)) return true;
  const okRaw = !!(r.raw.metrics && r.raw.metrics.success);
  const okSlim = !!(r.slimout.metrics && r.slimout.metrics.success);
  if (okRaw === okSlim) return false;
  // A crashed arm is infrastructure, not a disagreement — still report, but
  // the workup will classify it as such.
  return !(r.raw.failureMode === 'crash' || r.slimout.failureMode === 'crash');
}

function readTranscript(rec, evalDir) {
  if (!rec || !rec.transcriptPath) return '';
  // transcriptPath may be relative to repo root; normalize against it.
  const abs = path.isAbsolute(rec.transcriptPath)
    ? rec.transcriptPath
    : path.join(process.cwd(), rec.transcriptPath);
  try { return fs.readFileSync(abs, 'utf8'); } catch { return ''; }
}

function discoverBundles(evalDir) {
  const judgesDir = path.join(evalDir, 'judges');
  if (!fs.existsSync(judgesDir)) return [];
  const out = [];
  for (const f of fs.readdirSync(judgesDir).filter((x) => x.endsWith('.json'))) {
    const b = loadJson(path.join(judgesDir, f));
    if (b) out.push(b);
  }
  return out;
}

function summarizeCauses(reports) {
  const byCause = {};
  for (const r of reports) for (const c of r.causes || []) byCause[c.cause] = (byCause[c.cause] || 0) + (c.count || 1);
  return byCause;
}

function main() {
  const args = process.argv.slice(2);
  const write = args.includes('--write');
  const evalDirFlag = args.find((a) => a.startsWith('--eval-dir='));
  const evalDir = evalDirFlag ? path.resolve(evalDirFlag.split('=')[1]) : path.join(__dirname, 'eval', 'swebench-real-v1');
  const thresholds = loadThresholds();
  const bundles = discoverBundles(evalDir);

  const targets = bundles.filter((b) => isDiscordant(b) || isAsymmetricFailure(b));
  console.log(`[slimout dissect] ${bundles.length} judged pair(s); ${targets.length} disagreement(s)/asymmetric failure(s) queued.`);

  const reports = [];
  for (const b of targets) {
    const rawRec = (b.records && b.records.raw) || {};
    const slimRec = (b.records && b.records.slimout) || {};
    rawRec._transcriptText = readTranscript(rawRec);
    slimRec._transcriptText = readTranscript(slimRec);
    const report = workupPair({
      rawRecord: { ...rawRec, taskId: b.taskId },
      slimRecord: { ...slimRec, taskId: b.taskId },
      verdicts: b.verdicts,
      thresholds,
    });
    report.judgeModel = b.judge;

    // Stage attribution + confidence replay need the transcripts' actual tool
    // outputs at the diverging turn; run them when a loss was identified and
    // both sides captured output.
    if (report.divergingLoss) {
      const parserHint = (() => {
        try { const { pickParser } = require('../src/parsers'); return pickParser(lossArgv(report), ''); } catch { return null; }
      })();
      function lossArgv(rep) {
        const cmd = rep.divergingLoss.command || '';
        return cmd.split(/\s+/).slice(0, 3);
      }
      if (parserHint) {
        try {
          report.removalAttribution = attributeRemoval({
            rawOutput: report.divergingLoss.rawOutput,
            missingLines: report.divergingLoss.missingLines,
            parser: parserHint,
          });
        } catch {}
        try {
          report.confidenceSignal = confidenceReplay({
            rawOutput: report.divergingLoss.rawOutput,
            filteredOutput: report.divergingLoss.filteredOutput,
            thresholds,
          });
        } catch {}
      }
    }
    reports.push(report);
  }

  // Render + write
  const lines = [];
  lines.push('# Disagreement forensics');
  lines.push('');
  lines.push(`Eval dir: ${path.relative(process.cwd(), evalDir)} | pairs examined: ${bundles.length} | workups: ${reports.length}`);
  lines.push('');
  if (!reports.length) {
    lines.push('No discordant or asymmetric pairs recorded yet. At full-study scale this section becomes the primary development input: every entry here is a real agent failure with a root-cause chain and, where compression is responsible, a generated regression fixture.');
  } else {
    const byCause = summarizeCauses(reports);
    lines.push('| Cause | Count |');
    lines.push('| --- | ---: |');
    for (const [cause, n] of Object.entries(byCause).sort((a, b) => b[1] - a[1])) {
      lines.push(`| ${cause} | ${n} |`);
    }
    lines.push('');
    for (const r of reports) {
      lines.push(`## ${r.taskId}`);
      lines.push('');
      lines.push(`Responsibility: **${r.responsibility}** | regression candidate: ${r.regressionCandidate ? 'yes' : 'no'}`);
      if (r.firstDivergence) {
        lines.push(`First divergence: turn ${r.firstDivergence.index} (${r.firstDivergence.kind})`);
        if (r.firstDivergence.lastFilteredLoss) {
          lines.push('');
          lines.push('```');
          lines.push(`$ ${r.firstDivergence.lastFilteredLoss.command}`);
          for (const l of r.firstDivergence.lastFilteredLoss.missingLines.slice(0, 10)) lines.push(`  MISSING: ${l}`);
          lines.push('```');
        }
      }
      if (r.removalAttribution && r.removalAttribution.suspectedStage) lines.push(`Suspected stage: ${r.removalAttribution.suspectedStage}`);
      if (r.confidenceSignal) lines.push(`Confidence replay: could detect = ${r.confidenceSignal.couldConfidenceDetect} (${r.confidenceSignal.note})`);
      lines.push('');
    }
  }
  const md = lines.join('\n');
  console.log(md);

  if (write) {
    const outDir = path.join(__dirname, 'forensics');
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(__dirname, 'forensics.md'), `${md}\n`);
    fs.writeFileSync(path.join(outDir, 'report.json'), `${JSON.stringify({ generatedAt: new Date().toISOString(), taxonomy: CAUSES, reports }, null, 2)}\n`);
    console.log(`\nWrote benchmark/forensics.md and forensics/report.json`);
  }
  process.exit(0);
}

if (require.main === module) main();

module.exports = { isDiscordant, isAsymmetricFailure, discoverBundles, summarizeCauses };
