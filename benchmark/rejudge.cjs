'use strict';

/**
 * Re-judge completed raw/slimout pairs in an external-eval out directory using a
 * (possibly different) judge model — without re-running any agent.
 *
 * Usage: node benchmark/rejudge.cjs --manifest <bundle> --out <dir> --judge-model <id>
 */

const fs = require('fs');
const path = require('path');

async function main() {
  const args = process.argv.slice(2);
  const get = (k, d) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };
  const manifestPath = get('--manifest');
  const outDir = get('--out');
  const judgeModel = get('--judge-model');
  if (!manifestPath || !outDir || !judgeModel) {
    console.error('usage: node benchmark/rejudge.cjs --manifest <bundle> --out <dir> --judge-model <id>');
    process.exit(1);
  }
  const pipeline = require('./eval-pipeline-lib');
  const loaded = pipeline.loadFrozenBundle(manifestPath);
  if (!loaded.ok) { console.error('manifest rejected:', loaded.errors); process.exit(1); }
  const taskById = new Map(loaded.tasks.map((t) => [t.id, t]));
  const setup = pipeline.setupJudge({ judgeModel, models: [{ id: 'x' }] });

  const runsDir = path.join(outDir, 'runs');
  const groups = new Map();
  for (const f of fs.readdirSync(runsDir)) {
    if (!f.endsWith('.json')) continue;
    const rec = JSON.parse(fs.readFileSync(path.join(runsDir, f), 'utf8'));
    const key = `${rec.taskId}|${rec.model}|${rec.framework}`;
    if (!groups.has(key)) groups.set(key, {});
    groups.get(key)[rec.arm] = { ...rec, transcriptText: safeRead(rec.transcriptPath) };
  }

  let judged = 0;
  const tally = { raw: {}, slimout: {} };
  for (const [key, pair] of groups) {
    if (!pair.raw || !pair.slimout) continue;
    const [taskId] = key.split('|');
    try {
      const bundle = await pipeline.judgeOnePair(
        { raw: pair.raw, slimout: pair.slimout, taskId, model: pair.raw.model, framework: pair.raw.framework, task: taskById.get(taskId) },
        { judge: setup.judge, callModel: setup.callModel },
      );
      pipeline.writeVerdictFile(path.join(outDir, 'judges'), bundle);
      for (const arm of ['raw', 'slimout']) {
        const v = bundle.verdicts?.[arm]?.verdict || 'unverifiable';
        tally[arm][v] = (tally[arm][v] || 0) + 1;
      }
      judged++;
      console.log(`judged ${taskId}: raw=${bundle.verdicts?.raw?.verdict} slimout=${bundle.verdicts?.slimout?.verdict}`);
    } catch (e) {
      console.error(`judge failed for ${key}: ${e.message}`);
    }
  }
  console.log(`\njudged ${judged} pair(s). Tally: ${JSON.stringify(tally)}`);
}

function safeRead(p) {
  try { return fs.readFileSync(p, 'utf8'); } catch { return ''; }
}

main().catch((e) => { console.error(e); process.exit(1); });
