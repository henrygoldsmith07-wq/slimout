'use strict';

/**
 * Study freeze: persist the full treatment + an immutable artifacts manifest
 * so any result is reproducible and accidental regeneration is detectable.
 *
 * freezeTreatment({outDir, manifestPath, modelConfig}) writes:
 *   out/<dir>/treatment-freeze.json
 *   out/<dir>/artifacts-manifest.json  (sha256 of every file under outDir)
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function sha256File(p) {
  return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}

function sha256(s) {
  return crypto.createHash('sha256').update(String(s)).digest('hex');
}

function collectFreeze({ root = process.cwd(), manifestPath, modelConfig = {} } = {}) {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const { PARSER_BEHAVIOR_VERSION } = require(path.join(root, 'src', 'parsers', 'index.js'));
  const thresholdsSha = (() => { try { return sha256File(path.join(root, 'src', 'thresholds.json')); } catch { return null; } })();
  const riskModelSha = (() => { try { return sha256File(path.join(root, 'src', 'lib', 'generated', 'riskModel.json')); } catch { return null; } })();
  const miniAgentSrc = fs.readFileSync(path.join(root, 'benchmark', 'mini-agent.js'), 'utf8');
  const systemPromptSha = sha256((miniAgentSrc.match(/const SYSTEM_TEMPLATE = [\s\S]*?`([\s\S]*?)`;/) || [])[1] || '');
  const bundle = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

  return {
    frozenAt: new Date().toISOString(),
    slimoutCommit: (() => { try { return require('child_process').execSync('git rev-parse HEAD', { cwd: root }).toString().trim(); } catch { return null; } })(),
    packageVersion: pkg.version,
    parserBehaviorVersion: PARSER_BEHAVIOR_VERSION,
    policyVersion: `${PARSER_BEHAVIOR_VERSION}/${pkg.version}`,
    compressionThresholdsSha256: thresholdsSha,
    riskModelSha256: riskModelSha,
    modelConfig: {
      providerId: modelConfig.provider || null,
      modelId: modelConfig.id || modelConfig.model || null,
      temperature: modelConfig.temperature ?? 0,
      maxTokens: modelConfig.maxTokens ?? null,
      thinkingMode: modelConfig.nvidiaThinking === false ? 'disabled' : 'default',
    },
    systemPromptSha256: systemPromptSha,
    agentHarnessVersion: `${pkg.version}/mini-agent@1`,
    toolDefinitions: 'run_command+submit (mini-agent v1)',
    manifestBundleHash: bundle.bundleHash,
    manifestTaskCount: Array.isArray(bundle.tasks) ? bundle.tasks.length : (bundle.taskHashes ? Object.keys(bundle.taskHashes).length : null),
    partitions: safeReadJson(path.join(root, 'benchmark', 'study-partitions.json')),
    judgePolicy: modelConfig.judgePolicy || null,
  };
}

function safeReadJson(p) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; }
}

function writeArtifactsManifest(outDir) {
  if (!fs.existsSync(outDir)) return null;
  const files = [];
  (function walk(d) {
    for (const f of fs.readdirSync(d)) {
      const p = path.join(d, f);
      if (fs.statSync(p).isDirectory()) walk(p);
      else files.push({ file: path.relative(outDir, p), bytes: fs.statSync(p).size, sha256: sha256File(p) });
    }
  })(outDir);
  const manifest = { generatedAt: new Date().toISOString(), count: files.length, files };
  fs.writeFileSync(path.join(outDir, 'artifacts-manifest.json'), JSON.stringify(manifest, null, 1));
  return manifest;
}

/** Verify a previously written artifacts manifest — detects regeneration. */
function verifyArtifactsManifest(outDir) {
  const mf = safeReadJson(path.join(outDir, 'artifacts-manifest.json'));
  if (!mf) return { ok: false, reason: 'no artifacts-manifest' };
  let mismatch = 0, missing = 0;
  for (const f of mf.files) {
    const p = path.join(outDir, f.file);
    if (!fs.existsSync(p)) { missing++; continue; }
    if (sha256File(p) !== f.sha256) mismatch++;
  }
  return { ok: !mismatch && !missing, checked: mf.count, mismatch, missing };
}

module.exports = { collectFreeze, writeArtifactsManifest, verifyArtifactsManifest, sha256 };
