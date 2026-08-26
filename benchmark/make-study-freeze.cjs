'use strict';

/**
 * Freeze study v1: treatment + deterministic LOCKED task ordering.
 *   node benchmark/make-study-freeze.cjs [--seed 20260825] [--n 100]
 * Writes benchmark/study-freeze-v1.json (immutable once the study starts).
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, 'benchmark', 'study-freeze-v1.json');

function argVal(k, d) { const i = process.argv.indexOf('--' + k); return i >= 0 ? process.argv[i + 1] : d; }
const SEED = parseInt(argVal('seed', '20260825'), 10);
const N = parseInt(argVal('n', '100'), 10);

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () { a |= 0; a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

const partitions = JSON.parse(fs.readFileSync(path.join(ROOT, 'benchmark', 'study-partitions.json'), 'utf8'));
const excluded = fs.readFileSync(path.join(ROOT, 'benchmark', 'excluded-contaminated.txt'), 'utf8')
  .split('\n').map((s) => s.trim()).filter(Boolean);

const bundle = JSON.parse(fs.readFileSync(path.join(ROOT, 'benchmark', 'manifests', 'swebench-real-v1.json'), 'utf8'));
const allIds = bundle.tasks.map((t) => t.id);
const contaminated = new Set([
  ...partitions.partitions.development.taskIds,
  ...partitions.partitions.pilot.taskIds,
  ...excluded,
]);
// Already attempted under cp1 (rule: never rerun — partial counts as attempted)
const attempted = ['astropy__astropy-12842', 'astropy__astropy-12907'];
attempted.forEach((id) => contaminated.add(id));

const lockedPool = allIds.filter((id) => !contaminated.has(id));
const rnd = mulberry32(SEED);
for (let i = lockedPool.length - 1; i > 0; i--) {
  const j = Math.floor(rnd() * (i + 1));
  [lockedPool[i], lockedPool[j]] = [lockedPool[j], lockedPool[i]];
}
const ordering = lockedPool.slice(0, N);

// Treatment identity — mirrors benchmark/freeze-study.js collectFreeze fields.
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const parsersMod = require(path.join(ROOT, 'src', 'parsers', 'index.js'));
const thresholdsSha = cryptoHash(fs.readFileSync(path.join(ROOT, 'src', 'thresholds.json')));
const riskModelSha256 = cryptoHash(fs.readFileSync(path.join(ROOT, 'src', 'lib', 'generated', 'riskModel.json')));const miniAgentSrc = fs.readFileSync(path.join(ROOT, 'benchmark', 'mini-agent.js'), 'utf8');
const systemPromptSha = cryptoHash((miniAgentSrc.match(/const SYSTEM_TEMPLATE = [\s\S]*?`([\s\S]*?)`;/) || [])[1] || '');

function cryptoHash(buf) { return require('crypto').createHash('sha256').update(buf).digest('hex'); }

const freeze = {
  schema: 'slimout-study-freeze/1',
  studyVersionHint: SEED,
  frozenAt: new Date().toISOString(),
  treatment: {
    slimoutPackageVersion: pkg.version,
    parserBehaviorVersion: parsersMod.PARSER_BEHAVIOR_VERSION,
    compressionThresholdsSha256: thresholdsSha,
    riskModelSha256,
    contextBudget: { maxTokensPerTurn: 1500 },
    retryPolicy: 'none — an attempted task is final regardless of outcome',
    agentHarness: 'slimout-mini@1',
    toolDefinitions: 'run_command + submit',
  },
  model: {
    providerId: 'nvidia',
    modelId: 'nvidia/nvidia-nemotron-nano-9b-v2',
    tier: 'small',
    temperature: 0,
    maxTokensPerTurn: 1500,
    thinkingMode: 'disabled',
  },
  systemPromptSha256: systemPromptSha,
  judgePolicy: {
    judgeModelId: 'nvidia/llama-3.3-nemotron-super-49b-v1.5',
    promptVersion: 'judges-lib@v1',
    authoritativeWhenDeterministic: true,
  },
  manifest: {
    path: 'benchmark/manifests/swebench-real-v1.json',
    bundleHash: bundle.bundleHash,
    taskCount: ordering.length ? bundle.tasks.length : null,
  },
  taskOrderingLocked: ordering,
  excludedContaminated: [...contaminated].sort(),
};

fs.writeFileSync(OUT, JSON.stringify(freeze, null, 2) + '\n');
console.log(`frozen ${OUT}`);
console.log(`ordering: ${ordering.length} locked tasks (seed ${SEED}); first 5: ${ordering.slice(0, 5).join(', ')}`);
