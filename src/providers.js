'use strict';

/**
 * Model registry — no hard-coded single provider.
 * Frontier / medium / small tiers map to multiple actual models across providers.
 * Benchmark architecture is provider-agnostic: add a new provider by adding an
 * entry, no core logic changes. Whether compression safety differs by capability
 * is measured by running the SAME paired tasks through each tier and comparing
 * TOST intervals.
 */

// Zero-dep .env loader: repo-root/.env only, never overrides real env vars.
// Keeps secrets out of shells and out of git (.env is gitignored).
function loadDotEnv() {
  try {
    const fs = require('fs');
    const path = require('path');
    let dir = process.cwd();
    for (let i = 0; i < 6; i++) {
      const f = path.join(dir, '.env');
      if (fs.existsSync(f)) {
        for (const line of fs.readFileSync(f, 'utf8').split('\n')) {
          const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
          if (!m || line.trim().startsWith('#')) continue;
          let v = m[2].trim();
          if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
          if (!(m[1] in process.env)) process.env[m[1]] = v;
        }
        return true;
      }
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  } catch {}
  return false;
}
loadDotEnv();

const MODEL_REGISTRY = [
  // ── OpenRouter (free tier) — resolved against the live /api/v1/models catalog ──
  // Frontier
  { id: 'nvidia/nemotron-3-ultra-550b-a55b:free', provider: 'openrouter', tier: 'frontier', contextWindow: 1000000, costKey: 'generic', label: 'Nemotron 3 Ultra (free)' },
  { id: 'z-ai/glm-5.2:free', provider: 'openrouter', tier: 'frontier', contextWindow: 256000, costKey: 'generic', label: 'GLM 5.2 (free)' },
  { id: 'google/gemma-4-31b-it:free', provider: 'openrouter', tier: 'frontier', contextWindow: 262144, costKey: 'generic', label: 'Gemma 4 31B (free)' },
  { id: 'thinkingmachines/inkling:free', provider: 'openrouter', tier: 'frontier', contextWindow: 262144, costKey: 'generic', label: 'Inkling (free)' },
  { id: 'poolside/laguna-s-2.1:free', provider: 'openrouter', tier: 'frontier', contextWindow: 262144, costKey: 'generic', label: 'Laguna S 2.1 (free)' },
  // Medium
  { id: 'nvidia/nemotron-3-super-120b-a12b:free', provider: 'openrouter', tier: 'medium', contextWindow: 262144, costKey: 'generic', label: 'Nemotron 3 Super (free)' },
  { id: 'google/gemma-4-26b-a4b-it:free', provider: 'openrouter', tier: 'medium', contextWindow: 262144, costKey: 'generic', label: 'Gemma 4 26B A4B (free)' },
  { id: 'nvidia/nemotron-3-nano-30b-a3b:free', provider: 'openrouter', tier: 'medium', contextWindow: 256000, costKey: 'generic', label: 'Nemotron 3 Nano 30B A3B (free)' },
  { id: 'dots-studio/dots-3-note-preview:free', provider: 'openrouter', tier: 'medium', contextWindow: 512000, costKey: 'generic', label: 'Dots3-Note Preview (free)' },
  { id: 'poolside/laguna-xs-2.1:free', provider: 'openrouter', tier: 'medium', contextWindow: 262144, costKey: 'generic', label: 'Laguna XS 2.1 (free)' },
  // Small
  { id: 'nvidia/nemotron-3.5-lightning:free', provider: 'openrouter', tier: 'small', contextWindow: 1000000, costKey: 'generic', label: 'Nemotron 3.5 Lightning (free)' },
  { id: 'thinkingmachines/inkling-small:free', provider: 'openrouter', tier: 'small', contextWindow: 262144, costKey: 'generic', label: 'Inkling Small (free)' },
  { id: 'cohere/north-mini-code:free', provider: 'openrouter', tier: 'small', contextWindow: 256000, costKey: 'generic', label: 'North Mini Code (free)' },
  { id: 'liquid/lfm-2.5-2.6b:free', provider: 'openrouter', tier: 'small', contextWindow: 65536, costKey: 'generic', label: 'LFM2.5-2.6B (free)' },
  { id: 'nvidia/nemotron-nano-9b-v2:free', provider: 'openrouter', tier: 'small', contextWindow: 128000, costKey: 'generic', label: 'Nemotron Nano 9B V2 (free)' },
  { id: 'nvidia/nemotron-nano-12b-v2-vl:free', provider: 'openrouter', tier: 'small', contextWindow: 128000, costKey: 'generic', label: 'Nemotron Nano 12B 2 VL (free)' },
  { id: 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free', provider: 'openrouter', tier: 'small', contextWindow: 256000, costKey: 'generic', label: 'Nemotron 3 Nano Omni (free)' },
  // Special-purpose (not part of generation tiers)
  { id: 'nvidia/nemotron-3.5-content-safety:free', provider: 'openrouter', tier: 'moderation', kind: 'moderation', contextWindow: 128000, costKey: 'generic', label: 'Nemotron 3.5 Content Safety (free)' },

  // ── NVIDIA (build.nvidia.com / integrate.api.nvidia.com — OpenAI-compatible) ──
  // Frontier
  { id: 'nvidia/nemotron-3-ultra-550b-a55b', provider: 'nvidia', tier: 'frontier', contextWindow: 1000000, costKey: 'generic', label: 'Nemotron 3 Ultra 550B (NVIDIA)' },
  // Medium
  { id: 'nvidia/nemotron-3-super-120b-a12b', provider: 'nvidia', tier: 'medium', contextWindow: 262144, costKey: 'generic', label: 'Nemotron 3 Super 120B (NVIDIA)' },
  { id: 'nvidia/nemotron-3-nano-30b-a3b', provider: 'nvidia', tier: 'medium', contextWindow: 256000, costKey: 'generic', label: 'Nemotron 3 Nano 30B A3B (NVIDIA)' },
  { id: 'nvidia/llama-3.3-nemotron-super-49b-v1.5', provider: 'nvidia', tier: 'medium', contextWindow: 128000, costKey: 'generic', label: 'Llama 3.3 Nemotron Super 49B v1.5 (NVIDIA)' },
  // Small
  { id: 'nvidia/nemotron-3.5-lightning-30b-a3b', provider: 'nvidia', tier: 'small', contextWindow: 262144, costKey: 'generic', label: 'Nemotron 3.5 Lightning 30B (NVIDIA)' },
  { id: 'nvidia/nvidia-nemotron-nano-9b-v2', provider: 'nvidia', tier: 'small', contextWindow: 128000, costKey: 'generic', label: 'Nemotron Nano 9B V2 (NVIDIA)' },
  { id: 'nvidia/nemotron-nano-12b-v2-vl', provider: 'nvidia', tier: 'small', contextWindow: 128000, costKey: 'generic', label: 'Nemotron Nano 12B 2 VL (NVIDIA)' },
  { id: 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning', provider: 'nvidia', tier: 'small', contextWindow: 256000, costKey: 'generic', label: 'Nemotron 3 Nano Omni (NVIDIA)' },
  // Special-purpose (not part of generation tiers)
  { id: 'nvidia/nemotron-3.5-content-safety', provider: 'nvidia', tier: 'moderation', kind: 'moderation', contextWindow: 128000, costKey: 'generic', label: 'Nemotron 3.5 Content Safety (NVIDIA)' },

  // Frontier
  { id: 'gpt-4o', provider: 'openai', tier: 'frontier', contextWindow: 128_000, costKey: 'gpt-4o', label: 'GPT-4o (frontier)' },
  { id: 'claude-3.5-sonnet', provider: 'anthropic', tier: 'frontier', contextWindow: 200_000, costKey: 'claude-3.5-sonnet', label: 'Claude 3.5 Sonnet (frontier)' },
  { id: 'gemini-1.5-pro', provider: 'gemini', tier: 'frontier', contextWindow: 1_000_000, costKey: 'gemini-1.5-pro', label: 'Gemini 1.5 Pro (frontier)' },
  // Medium
  { id: 'gpt-4o-mini', provider: 'openai', tier: 'medium', contextWindow: 128_000, costKey: 'gpt-4o-mini', label: 'GPT-4o-mini (medium)' },
  { id: 'claude-3-haiku', provider: 'anthropic', tier: 'medium', contextWindow: 200_000, costKey: 'claude-3-haiku', label: 'Claude 3 Haiku (medium)' },
  { id: 'gemini-1.5-flash', provider: 'gemini', tier: 'medium', contextWindow: 1_000_000, costKey: 'gemini-1.5-flash', label: 'Gemini 1.5 Flash (medium)' },
  // Small / cheap
  { id: 'gpt-3.5-turbo', provider: 'openai', tier: 'small', contextWindow: 16_000, costKey: 'gpt-3.5-turbo', label: 'GPT-3.5 Turbo (small)' },
  { id: 'claude-3-haiku-small', provider: 'anthropic', tier: 'small', contextWindow: 200_000, costKey: 'claude-3-haiku', label: 'Claude Haiku (small proxy)' },
  { id: 'gemini-flash-lite', provider: 'gemini', tier: 'small', contextWindow: 1_000_000, costKey: 'gemini-1.5-flash', label: 'Gemini Flash Lite (small)' },
  // Mock for CI without keys
  { id: 'mock', provider: 'mock', tier: 'small', contextWindow: 8000, costKey: 'generic', label: 'Mock (precondition only)' },
];

const TIER_ORDER = { frontier: 0, medium: 1, small: 2 };

function listModels(opts = {}) {
  let models = MODEL_REGISTRY.filter((m) => !m.kind); // special-purpose kinds excluded from generation lists
  if (opts.tier) models = models.filter(m => m.tier === opts.tier);
  if (opts.provider) {
    const provs = String(opts.provider).split(',').map(s=>s.trim().toLowerCase());
    models = models.filter(m => provs.includes(m.provider));
  }
  if (opts.model) {
    const ids = String(opts.model).split(',').map(s=>s.trim());
    models = models.filter(m => ids.includes(m.id));
  }
  return models;
}

function getModel(id) { return MODEL_REGISTRY.find(m=>m.id===id) || null; }

function providersAvailable() {
  const avail=[];
  if (process.env.NVAPI_API_KEY || process.env.NVIDIA_API_KEY) avail.push('nvidia');
  if (process.env.OPENROUTER_API_KEY) avail.push('openrouter');
  if (process.env.OPENAI_API_KEY) avail.push('openai');
  if (process.env.ANTHROPIC_API_KEY) avail.push('anthropic');
  if (process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || process.env.GOOGLE_GENERATIVE_AI_API_KEY) avail.push('gemini');
  if (!avail.length) avail.push('mock');
  return avail;
}

// Generic call — dispatches to provider SDK if installed, else mock (deterministic needle check)
async function callModel(modelId, prompt, opts={}) {
  const model = getModel(modelId) || { id: modelId, provider: 'mock', tier: 'small' };
  if (model.provider === 'nvidia') return callNVIDIA(model, prompt, opts);
  if (model.provider === 'openrouter') return callOpenRouter(model, prompt, opts);
  if (model.provider === 'openai') return callOpenAI(model, prompt, opts);
  if (model.provider === 'anthropic') return callAnthropic(model, prompt, opts);
  if (model.provider === 'gemini') return callGemini(model, prompt, opts);
  // mock: return empty, caller will fall back to precondition
  return { skipped: true, reason: 'mock/no-live', provider: 'mock', model: modelId };
}

// NVIDIA integrate API is OpenAI-chat-completions compatible. The gateway
// occasionally returns transient 401/429/5xx under burst load — retry with
// backoff instead of failing the attempt.
async function callNVIDIA(model, prompt, opts={}) {
  const key = process.env.NVAPI_API_KEY || process.env.NVIDIA_API_KEY;
  if (!key) return { skipped:true, reason:'no NVAPI_API_KEY', provider:'nvidia', model:model.id };
  const maxAttempts = 5;
  let lastReason = 'untried';
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const t0 = performance.now();
      const res = await fetch('https://integrate.api.nvidia.com/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${key}`,
          'Content-Type': 'application/json',
          'Accept': 'application/json',
        },
        body: JSON.stringify({
          model: model.id,
          messages: [{ role: 'user', content: prompt }],
          max_tokens: opts.maxTokens || 300,
          temperature: opts.temperature ?? 0,
          stream: false,
          // Nemotron reasoning models accept a thinking switch — agent loops
          // set nvidiaThinking:false for latency; benchmarks can leave it on.
          ...(opts.nvidiaThinking === false ? { chat_template_kwargs: { thinking: false } } : {}),
        }),
      });
      const latencyMs = performance.now() - t0;
      if (!res.ok) {
        let detail = '';
        try { const j = await res.json(); detail = j.detail || j.error?.message || JSON.stringify(j).slice(0, 200); } catch {}
        lastReason = `HTTP ${res.status}${detail ? ': ' + detail : ''}`;
        if ([401, 403, 429, 500, 502, 503, 504].includes(res.status) && attempt < maxAttempts) {
          // NIM throttles bursts hard under parallel agents: exponential
          // backoff (capped), honouring Retry-After when present.
          const ra = Number(res.headers && res.headers.get ? res.headers.get('retry-after') : null);
          const wait = Number.isFinite(ra) && ra > 0 ? ra * 1000 : Math.min(20000, 1500 * Math.pow(2, attempt - 1));
          await new Promise((r) => setTimeout(r, wait));
          continue;
        }
        return { skipped:true, reason:lastReason, provider:'nvidia', model:model.id };
      }
      const j = await res.json();
      const msg = j.choices?.[0]?.message || {};
      // Reasoning models may put everything in reasoning_content when the
      // token budget runs out mid-think — fall back to it rather than failing.
      const choice = msg.content ?? msg.reasoning_content ?? null;
      if (choice == null) return { skipped:true, reason:'empty completion', provider:'nvidia', model:model.id, raw:j };
      return { text: choice, latencyMs, usage: j.usage||{}, model: j.model||model.id, skipped:false, provider:'nvidia' };
    } catch(e){
      lastReason = String(e.message||e);
      if (attempt < maxAttempts) { await new Promise((r) => setTimeout(r, 1500 * attempt)); continue; }
    }
  }
  return { skipped:true, reason:lastReason, provider:'nvidia', model:model.id };
}

async function callOpenRouter(model, prompt, opts={}) {
  const key = process.env.OPENROUTER_API_KEY;
  if (!key) return { skipped:true, reason:'no OPENROUTER_API_KEY', provider:'openrouter', model:model.id };
  // Free-tier lanes throttle aggressively under burst load; a transient 429
  // must not kill a whole agent attempt. Same retry policy as the NVIDIA lane,
  // honouring Retry-After when the gateway sends it.
  const maxAttempts = 4;
  let lastReason = 'unknown';
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const t0 = performance.now();
      const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${key}`,
          'Content-Type': 'application/json',
          'HTTP-Referer': 'https://github.com/henrygoldsmith07-wq/slimout',
          'X-Title': 'slimout',
        },
        body: JSON.stringify({
          model: model.id,
          messages: [{ role: 'user', content: prompt }],
          max_tokens: opts.maxTokens || 300,
          temperature: opts.temperature ?? 0,
        }),
      });
      const latencyMs = performance.now() - t0;
      if ([408, 429, 500, 502, 503, 504].includes(res.status) && attempt < maxAttempts) {
        const ra = Number(res.headers.get('retry-after'));
        lastReason = `HTTP ${res.status}`;
        await new Promise((r) => setTimeout(r, Number.isFinite(ra) && ra > 0 ? ra * 1000 : 2000 * attempt));
        continue;
      }
      if (!res.ok) {
        let detail = '';
        try { const j = await res.json(); detail = j.error?.message || JSON.stringify(j).slice(0, 200); } catch {}
        return { skipped:true, reason:`HTTP ${res.status}${detail ? ': ' + detail : ''}`, provider:'openrouter', model:model.id };
      }
      const j = await res.json();
      const msg = j.choices?.[0]?.message || {};
      // Reasoning models may put everything in reasoning_content when the
      // token budget runs out mid-think — fall back to it rather than failing
      // the attempt (same contract as the NVIDIA lane).
      const choice = msg.content ?? msg.reasoning_content ?? null;
      if (choice == null) return { skipped:true, reason:'empty completion', provider:'openrouter', model:model.id, raw:j };
      return { text: choice, latencyMs, usage: j.usage||{}, model: j.model||model.id, skipped:false, provider:'openrouter' };
    } catch(e){
      lastReason = String(e.message||e);
      if (attempt < maxAttempts) { await new Promise((r) => setTimeout(r, 2000 * attempt)); continue; }
    }
  }
  return { skipped:true, reason:lastReason, provider:'openrouter', model:model.id };
}

async function callOpenAI(model, prompt, opts) {
  if (!process.env.OPENAI_API_KEY) return { skipped:true, reason:'no OPENAI_API_KEY', provider:'openai', model:model.id };
  let OpenAI;
  try { OpenAI = require('openai'); } catch { return { skipped:true, reason:'openai package not installed', provider:'openai', model:model.id }; }
  try {
    const client=new OpenAI({apiKey:process.env.OPENAI_API_KEY});
    const t0=performance.now();
    const res=await client.chat.completions.create({ model: model.id, messages:[{role:'user',content:prompt}], max_tokens: opts.maxTokens||300, temperature:0 });
    return { text: res.choices[0]?.message?.content||'', latencyMs: performance.now()-t0, usage: res.usage||{}, model: res.model||model.id, skipped:false, provider:'openai' };
  } catch(e){ return { skipped:true, reason:String(e.message||e), provider:'openai', model:model.id }; }
}

async function callAnthropic(model, prompt, opts) {
  if (!process.env.ANTHROPIC_API_KEY) return { skipped:true, reason:'no ANTHROPIC_API_KEY', provider:'anthropic', model:model.id };
  let Anthropic;
  try { Anthropic=require('@anthropic-ai/sdk'); } catch { return { skipped:true, reason:'@anthropic-ai/sdk not installed', provider:'anthropic', model:model.id }; }
  try {
    const Client=Anthropic.default||Anthropic.Anthropic||Anthropic;
    const client=new Client({apiKey:process.env.ANTHROPIC_API_KEY});
    const t0=performance.now();
    const res=await client.messages.create({ model: model.id, max_tokens: opts.maxTokens||300, messages:[{role:'user',content:prompt}] });
    const text=(res.content||[]).map(c=>c.text||'').join('');
    return { text, latencyMs: performance.now()-t0, usage: res.usage||{}, model: res.model||model.id, skipped:false, provider:'anthropic' };
  } catch(e){ return { skipped:true, reason:String(e.message||e), provider:'anthropic', model:model.id }; }
}

async function callGemini(model, prompt, opts) {
  const key=process.env.GEMINI_API_KEY||process.env.GOOGLE_API_KEY||process.env.GOOGLE_GENERATIVE_AI_API_KEY;
  if (!key) return { skipped:true, reason:'no GEMINI_API_KEY', provider:'gemini', model:model.id };
  let GoogleGenerativeAI;
  try{ ({GoogleGenerativeAI}=require('@google/generative-ai')); } catch{ return { skipped:true, reason:'@google/generative-ai not installed', provider:'gemini', model:model.id }; }
  try{
    const genAI=new GoogleGenerativeAI(key);
    const m=genAI.getGenerativeModel({model:model.id});
    const t0=performance.now();
    const result=await m.generateContent(prompt);
    return { text: result.response?.text()||'', latencyMs: performance.now()-t0, usage: result.response?.usageMetadata||{}, model:model.id, skipped:false, provider:'gemini' };
  }catch(e){ return { skipped:true, reason:String(e.message||e), provider:'gemini', model:model.id }; }
}

module.exports={ MODEL_REGISTRY, listModels, getModel, providersAvailable, callModel, TIER_ORDER };
