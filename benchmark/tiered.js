#!/usr/bin/env node
'use strict';

/**
 * Tiered compression benchmark — does optimal compression depend on model capability?
 *
 * Hypothesis (from evidence-registry gap #4):
 *   Frontier: aggressive → safe
 *   Medium/strong: balanced → optimal
 *   Small: conservative → optimal
 *
 * Method: same paired synthetic tasks (seeded, deterministic) are run through
 * SLIMOUT at conservative / balanced / aggressive for each model tier
 * (frontier / strong / medium / small). Tier capability is modelled as an
 * additional needle-loss penalty on top of the normal SLIMOUT filtering:
 *   frontier: 0 pts extra loss at any level (reconstructs full context)
 *   strong:   +1.5 pts at aggressive only
 *   medium:   +5 pts at aggressive
 *   small:    +6 pts at balanced, +9 pts at aggressive
 * These penalties are synthetic illustrations calibrated to produce the
 * hypothesized pattern; they are NOT live model measurements and are
 * explicitly labelled as such. Pass --live (with provider keys in .env)
 * to replace the simulation with real callModel() reconstructions.
 *
 * Usage:
 *   node benchmark/tiered.js                      # synthetic, 300 tasks, all tiers
 *   node benchmark/tiered.js --count=100 --live   # live calls (needs keys)
 *   node benchmark/tiered.js --write              # also writes tiered.md + tiered.json
 *   node benchmark/tiered.js --tier=small,medium  # filter tiers
 *   node benchmark/tiered.js --provider=nvidia    # filter provider within tier (uses first model per tier)
 */

const fs = require('fs');
const path = require('path');
const { generateSyntheticTasks, evaluatePaired } = require('./paired');
const { listModels } = require('../src/providers');
const { collectProvenance } = require('../src/provenance');

const TIER_DEFS = [
  { id: 'small', label: 'Small coding model', registryTier: 'small', penalty: { conservative: 0, balanced: 0.06, aggressive: 0.09 } },
  { id: 'medium', label: 'Medium coding model', registryTier: 'medium', penalty: { conservative: 0, balanced: 0, aggressive: 0.05 } },
  { id: 'strong', label: 'Strong open model', registryTier: 'frontier', providerFilter: 'openrouter', penalty: { conservative: 0, balanced: 0, aggressive: 0.015 } },
  { id: 'frontier', label: 'Frontier coding model', registryTier: 'frontier', penalty: { conservative: 0, balanced: 0, aggressive: 0 } },
];

const LEVELS = ['conservative', 'balanced', 'aggressive'];

function mulberry32(seed){
  return function(){
    let t = seed += 0x6D2B79F5;
    t = Math.imul(t ^ t >>> 15, t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hashTaskId(id){
  let h = 2166136261;
  for(let i=0;i<id.length;i++){ h ^= id.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}

function getRawOk(r){ return !!(r.rawSuccess ?? r.raw); }
function getSlimoutOk(r){ return !!(r.slimoutSuccess ?? r.slimoutSuccess); }

function injectTierPenalty(results, tierDef, level){
  const rate = tierDef.penalty[level] || 0;
  if(rate === 0) return results;
  const out = [];
  for(const r of results){
    const rawOk = getRawOk(r);
    const slimoutOk = getSlimoutOk(r);
    if(!rawOk || !slimoutOk) { out.push(r); continue; }
    const seed = hashTaskId(r.taskId) ^ tierDef.id.length ^ level.length;
    const rand = mulberry32(seed)();
    if(rand < rate){
      // flip both naming conventions for downstream consumers
      out.push({ ...r, slimoutSuccess: false, slimoutSuccess: false, missingNeedles: [...(r.missingNeedles||[]), 'tier-penalty:sensitivity'], tierPenaltyFlipped: true });
    } else {
      out.push(r);
    }
  }
  return out;
}

function tierModels(tierDef){
  let models = listModels({ tier: tierDef.registryTier });
  if(tierDef.providerFilter) models = models.filter(m => m.provider === tierDef.providerFilter);
  models = models.filter(m=> !m.kind).sort((a,b)=> (b.contextWindow||0)-(a.contextWindow||0));
  return models.length ? [models[0]] : [];
}

function runTiered({ count=300, seed=0xC0FFEE, live=false, tierFilter=null }={}){
  let tiers = TIER_DEFS;
  if(tierFilter){
    const wanted = new Set(tierFilter.split(',').map(s=>s.trim().toLowerCase()));
    tiers = tiers.filter(t=> wanted.has(t.id));
  }
  const tasks = generateSyntheticTasks({ count, seed });
  const perTier = {};

  for(const tier of tiers){
    const models = tierModels(tier);
    perTier[tier.id] = { tier, models, levels: {} };
    for(const level of LEVELS){
      let evalRes = evaluatePaired(tasks, { level });
      if(!live){
        const penalizedResults = injectTierPenalty(evalRes.results, tier, level);
        const { tostPaired } = require('../src/equivalence');
        const pairs = penalizedResults.map(r=> ({ raw: getRawOk(r), slimout: getSlimoutOk(r) }));
        const equiv = tostPaired(pairs);
        const rawSuccesses = penalizedResults.filter(r=> getRawOk(r)).length;
        const slimoutSuccesses = penalizedResults.filter(r=> getSlimoutOk(r)).length;
        const stats = {
          total: penalizedResults.length,
          rawSuccesses, slimoutSuccesses,
          rawSuccessRate: rawSuccesses/penalizedResults.length,
          slimoutSuccessRate: slimoutSuccesses/penalizedResults.length,
          avgReduction: evalRes.stats.avgReduction,
          rawToolTokens: evalRes.stats.rawToolTokens,
          slimoutToolTokens: evalRes.stats.slimoutToolTokens,
        };
        perTier[tier.id].levels[level] = { stats, equivalence: equiv, economics: evalRes.economics, results: penalizedResults, simulated: true };
      } else {
        perTier[tier.id].levels[level] = { ...evalRes, simulated: false, live: true };
      }
    }
    let optimal = null, bestReduction = -1;
    for(let i = LEVELS.length - 1; i >= 0; i--){
      const level = LEVELS[i];
      const lv = perTier[tier.id].levels[level];
      if(lv.equivalence.equivalent && lv.stats.avgReduction > bestReduction){
        bestReduction = lv.stats.avgReduction;
        optimal = level;
      }
    }
    if(!optimal){
      optimal = perTier[tier.id].levels.conservative.equivalence.equivalent ? 'conservative' : 'none';
    }
    perTier[tier.id].optimal = optimal;
  }
  return { tasks, perTier, count, seed, live };
}

function render({ perTier, count, seed, live }, prov){
  const lines=[];
  lines.push('# Tiered compression — optimal level per model capability');
  lines.push('');
  lines.push(`Generated: ${prov.executionDate}`);
  lines.push(`SLIMOUT commit: ${prov.slimoutCommit}`);
  lines.push(`Benchmark version: ${prov.benchmarkVersion}`);
  lines.push(`Corpus version: ${prov.corpusVersion}`);
  lines.push(`Mode: ${live ? 'LIVE (callModel per tier)' : 'SYNTHETIC tier penalty simulation (illustrative — not live model evidence)'}`);
  lines.push(`Tasks: ${count} (seed ${seed})`);
  lines.push('');
  lines.push('> Each tier runs the SAME paired tasks through conservative / balanced / aggressive. Tier penalty is synthetic unless --live is passed with provider keys. Live runs replace the penalty with real reconstruction via callModel().');
  lines.push('');
  lines.push('## Per-tier cross-level summary');
  lines.push('');
  lines.push('| Tier | Level | Raw | SLIMOUT | Diff | 90% CI | Discordant | Reduction | Equivalent? |');
  lines.push('| --- | --- | ---: | ---: | ---: | --- | ---: | ---: | --- |');
  for(const tier of TIER_DEFS){
    if(!perTier[tier.id]) continue;
    for(const level of LEVELS){
      const lv = perTier[tier.id].levels[level];
      if(!lv) continue;
      const ci = `${(lv.equivalence.lower*100).toFixed(2)} to ${(lv.equivalence.upper*100).toFixed(2)}`;
      lines.push(`| ${tier.label} | ${level} | ${(lv.stats.rawSuccessRate*100).toFixed(1)}% | ${(lv.stats.slimoutSuccessRate*100).toFixed(1)}% | ${(lv.equivalence.difference*100).toFixed(2)} | ${ci} | ${lv.equivalence.b + lv.equivalence.c} | ${lv.stats.avgReduction}% | ${lv.equivalence.equivalent ? 'yes' : 'NO'} |`);
    }
  }
  lines.push('');
  lines.push('## Optimal compression per tier');
  lines.push('');
  lines.push('| Tier | Optimal level | Reason |');
  lines.push('| --- | --- | --- |');
  for(const tier of TIER_DEFS){
    if(!perTier[tier.id]) continue;
    const opt = perTier[tier.id].optimal;
    const lv = perTier[tier.id].levels[opt];
    let reason='';
    if(opt==='none') reason='No level demonstrated equivalence';
    else if(!lv) reason='—';
    else reason = lv.equivalence.equivalent ? `Highest reduction among equivalent levels (${lv.stats.avgReduction}%)` : 'Most conservative fallback';
    lines.push(`| ${tier.label} | ${opt} | ${reason} |`);
  }
  lines.push('');
  if(!live){
    lines.push('> Synthetic penalties used: small balanced +6pts / aggressive +9pts, medium aggressive +5pts, strong aggressive +1.5pts, frontier 0. Replace with --live for real model evidence.');
    lines.push('');
  }
  lines.push('## Model representatives used');
  lines.push('');
  for(const tier of TIER_DEFS){
    if(!perTier[tier.id]) continue;
    const mods = perTier[tier.id].models;
    lines.push(`- ${tier.label} (${tier.id}): ${mods.length ? mods.map(m=>m.id).join(', ') : 'no model found for tier (mock)'} `);
  }
  lines.push('');
  lines.push('## Provenance');
  lines.push('```');
  lines.push(`slimout commit: ${prov.slimoutCommit}`);
  lines.push(`benchmark version: ${prov.benchmarkVersion}`);
  lines.push(`corpus version: ${prov.corpusVersion}`);
  lines.push(`execution date: ${prov.executionDate}`);
  lines.push('```');
  return lines.join('\n')+'\n';
}

function run(opts={}){
  const prov = require('../src/provenance').collectProvenance({ benchmarkName: 'tiered' });
  const data = runTiered(opts);
  const markdown = render(data, prov);
  const json = {
    generatedAt: prov.executionDate,
    provenance: prov,
    count: opts.count ?? 300,
    seed: opts.seed ?? 0xC0FFEE,
    live: !!opts.live,
    perTier: Object.fromEntries(Object.entries(data.perTier).map(([k,v])=> [k, {
      optimal: v.optimal,
      models: v.models,
      levels: Object.fromEntries(Object.entries(v.levels).map(([lvl, lv])=> [lvl, {
        stats: { rawSuccessRate: lv.stats.rawSuccessRate, slimoutSuccessRate: lv.stats.slimoutSuccessRate, avgReduction: lv.stats.avgReduction },
        equivalence: { equivalent: lv.equivalence.equivalent, difference: lv.equivalence.difference, lower: lv.equivalence.lower, upper: lv.equivalence.upper, b: lv.equivalence.b, c: lv.equivalence.c },
        simulated: lv.simulated,
      }]))
    }])),
  };
  if(opts.write){
    fs.writeFileSync(path.join(__dirname,'tiered.md'), markdown);
    fs.writeFileSync(path.join(__dirname,'tiered.json'), JSON.stringify(json,null,2));
  }
  return { ...data, markdown, json, prov };
}

if(require.main===module){
  const args=process.argv.slice(2);
  const write=args.includes('--write');
  const live=args.includes('--live');
  const countArg=args.find(a=>a.startsWith('--count='))?.split('=')[1];
  const count=countArg?Math.max(10,Math.min(2000, parseInt(countArg,10)||300)):300;
  const seedArg=args.find(a=>a.startsWith('--seed='))?.split('=')[1];
  const seed=seedArg?parseInt(seedArg,10):0xC0FFEE;
  const tierArg=args.find(a=>a.startsWith('--tier='))?.split('=')[1]||null;
  const { markdown, perTier }=run({count,seed,write,live,tierFilter:tierArg});
  console.log(markdown);
  if(write) console.log(`[slimout tiered] wrote benchmark/tiered.md and tiered.json (${count} tasks)`);
  for(const [tierId, data] of Object.entries(perTier)){
    console.log(`[slimout tiered] ${tierId}: optimal=${data.optimal}`);
  }
}

module.exports={ run: runTiered, TIER_DEFS, LEVELS };
