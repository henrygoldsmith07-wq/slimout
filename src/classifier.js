'use strict';

/**
 * classifier.dev — optional, opt-in network classification fallback.
 *
 * Architecture (per design spec):
 *   raw output
 *   → known parser? existing Slimout path
 *   → otherwise local safety checks
 *   → optional classifier.dev
 *   → conservative compression candidate
 *   → existing preservation checks
 *   → raw passthrough if uncertain
 *
 * This module is ONLY a fallback for previously UNRECOGNISED output. It engages
 * only when:
 *   - slimout already fell back to the generic parser (or passthrough)
 *   - network classification is explicitly opted-in via config:
 *       { "classifierDev": { "enabled": true, "endpoint": "https://classifier.dev/...", "apiKey": "..." } }
 *   - the classifier endpoint is reachable (network failure → original output)
 *
 * Information-preservation guarantees:
 *   - `unknown` is ALWAYS preserved (any line whose classification confidence is lowest)
 *   - low-confidence content is preserved
 *   - classifier failure returns the original output unmodified
 *   - critical-line rules (FAIL/Error/stack/trace) override classifier output
 *     even when the classifier says a line is noise
 *   - the result still runs through applyCriticalGuarantee + computeConfidence
 *     before emission
 *
 * Multi-label taxonomy (a line may carry multiple labels):
 *   critical, error, warning, assertion, stack, file-location, summary, progress,
 *   debug, noise, unknown
 */

const TAXONOMY = [
  'critical', 'error', 'warning', 'assertion', 'stack', 'file-location',
  'summary', 'progress', 'debug', 'noise', 'unknown',
];

const CLASSIFIER_LABEL_MAP = {
  critical: 'critical failure signal that must be preserved',
  error: 'error message describing a failure',
  warning: 'warning message that may affect correctness',
  assertion: 'assertion or expectation failure',
  stack: 'stack trace frame',
  'file-location': 'file path or source code location',
  summary: 'final summary or result status',
  progress: 'progress update or phase marker',
  debug: 'debug diagnostic that is usually secondary',
  noise: 'repetitive or low-value noise',
  unknown: 'unknown or uncategorized content',
};
const CLASSIFIER_LABELS = TAXONOMY.map((label) => CLASSIFIER_LABEL_MAP[label]);
const CLASSIFIER_LABEL_TO_INTERNAL = Object.fromEntries(
  Object.entries(CLASSIFIER_LABEL_MAP).map(([internal, external]) => [external, internal])
);

const CRITICAL_LABELS = new Set(['critical', 'error', 'warning', 'assertion', 'stack', 'file-location']);

const DEFAULT_ENDPOINT = 'https://classifier.dev/v1/classify';

const DEFAULT_TIMEOUT_MS = 2000;

const CONFIDENCE_THRESHOLD = 0.75;

const LOW_CONFIDENCE_THRESHOLD = 0.45;

const MAX_CLASSIFIER_LINES = 1000;
const MAX_CLASSIFIER_REQUEST_BYTES = 256 * 1024;
const MAX_CLASSIFIER_RESPONSE_BYTES = 1024 * 1024;

function classifierSection(config) {
  if (!config || typeof config !== 'object') return null;
  if (config.classifierDev && typeof config.classifierDev === 'object') return config.classifierDev;
  // Adaptive filtering passes the already-resolved classifierDev section.
  return config;
}

function networkOptIn() {
  const raw = process.env.SLIMOUT_CLASSIFIER_DEV ?? process.env.RTK_CLASSIFIER_DEV;
  return raw === '1' || raw === 'true';
}

function customEndpointOptIn() {
  const raw = process.env.SLIMOUT_CLASSIFIER_ALLOW_CUSTOM_ENDPOINT;
  return raw === '1' || raw === 'true';
}

function isLocalEndpoint(endpoint) {
  try {
    const url = new URL(endpoint);
    return ['localhost', '127.0.0.1', '::1'].includes(url.hostname);
  } catch {
    return false;
  }
}

function isOptIn(config) {
  const cd = classifierSection(config);
  return !!(cd && cd.enabled && networkOptIn());
}

function endpointFor(config) {
  const cd = classifierSection(config);
  const requested = cd && typeof cd.endpoint === 'string' ? cd.endpoint.trim() : '';
  if (!requested || requested === DEFAULT_ENDPOINT) return DEFAULT_ENDPOINT;
  // A cloned repository may contain config. Network consent alone should not
  // let that repository redirect log content to an arbitrary third-party host.
  // Local development endpoints are safe to opt into implicitly; remote custom
  // destinations require a separate process-level consent switch.
  if (isLocalEndpoint(requested) || customEndpointOptIn()) return requested;
  return DEFAULT_ENDPOINT;
}

function timeoutFor(config) {
  const cd = classifierSection(config);
  if (cd && Number.isFinite(cd.timeoutMs) && cd.timeoutMs > 0) return cd.timeoutMs;
  return DEFAULT_TIMEOUT_MS;
}

function apiKeyFor(config) {
  const envKey = process.env.SLIMOUT_CLASSIFIER_API_KEY || process.env.CLASSIFIER_API_KEY;
  if (typeof envKey === 'string' && envKey.trim()) return envKey.trim();
  const cd = classifierSection(config);
  if (cd && typeof cd.apiKey === 'string' && cd.apiKey.trim()) return cd.apiKey.trim();
  return null;
}

async function discardResponse(res) {
  try {
    if (res && res.body && typeof res.body.cancel === 'function') await res.body.cancel();
    else if (res && typeof res.destroy === 'function') res.destroy();
  } catch {}
}

async function readResponseTextLimited(res, maxBytes = MAX_CLASSIFIER_RESPONSE_BYTES) {
  if (!res) return null;

  // WHATWG fetch response (Node 18+): stream with an actual byte ceiling so
  // a server cannot make us buffer an arbitrarily large chunked response.
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks = [];
    let bytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = Buffer.from(value);
        bytes += chunk.length;
        if (bytes > maxBytes) {
          try { await reader.cancel(); } catch {}
          return null;
        }
        chunks.push(chunk);
      }
      return Buffer.concat(chunks, bytes).toString('utf8');
    } catch {
      try { await reader.cancel(); } catch {}
      return null;
    }
  }

  // Node IncomingMessage fallback.
  if (typeof res.on === 'function') {
    return await new Promise((resolve) => {
      let body = '';
      let bytes = 0;
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        resolve(value);
      };
      res.setEncoding?.('utf8');
      res.on('data', (chunk) => {
        if (settled) return;
        bytes += Buffer.byteLength(String(chunk), 'utf8');
        if (bytes > maxBytes) {
          try { res.destroy?.(); } catch {}
          finish(null);
          return;
        }
        body += String(chunk);
      });
      res.on('end', () => finish(body));
      res.on('error', () => finish(null));
    });
  }

  if (typeof res.text === 'function') {
    try {
      const text = await res.text();
      return Buffer.byteLength(text, 'utf8') <= maxBytes ? text : null;
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Classify a batch of text lines via the classifier.dev endpoint.
 * Returns null on any failure (network error, non-2xx, malformed JSON,
 * timeout) so the caller can fall back to the existing pipeline.
 *
 * @param {string[]} lines - non-empty lines to classify
 * @param {object} config - slimout config (classifierDev section)
 * @returns {Promise<{labels: string[], confidence: number}[] | null>}
 */
async function classifyLines(lines, config) {
  if (!isOptIn(config)) return null;
  const endpoint = endpointFor(config);
  const timeout = timeoutFor(config);
  const apiKey = apiKeyFor(config);
  if (!Array.isArray(lines) || !lines.length || lines.length > MAX_CLASSIFIER_LINES) return null;
  const body = JSON.stringify({
    inputs: lines,
    labels: CLASSIFIER_LABELS,
    instructions: 'Classify each command-output line by its information value. Use noise/debug only for expendable chatter; use unknown when the line does not fit confidently.',
    multi: true,
    max_labels: 3,
  });
  if (Buffer.byteLength(body, 'utf8') > MAX_CLASSIFIER_REQUEST_BYTES) return null;

  let version = 'unknown';
  try { version = require('../package.json').version; } catch {}
  const headers = {
    'content-type': 'application/json',
    'user-agent': `slimout/${version}`,
    connection: 'close',
  };
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;

  let res;
  try {
    if (typeof fetch === 'function') {
      if (typeof AbortController === 'function') {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeout);
        try {
          res = await fetch(endpoint, { method: 'POST', headers, body, signal: controller.signal });
        } finally {
          clearTimeout(timer);
        }
      } else {
        res = await Promise.race([
          fetch(endpoint, { method: 'POST', headers, body }),
          new Promise((_, reject) => setTimeout(() => reject(new Error('classifier.dev timeout')), timeout)),
        ]);
      }
    } else {
      const https = require(endpoint.startsWith('https') ? 'https' : 'http');
      const url = new URL(endpoint);
      res = await new Promise((resolve, reject) => {
        const req = https.request(url, { method: 'POST', headers, timeout }, (r) => resolve(r));
        req.on('timeout', () => { req.destroy(); reject(new Error('classifier.dev timeout')); });
        req.on('error', reject);
        req.write(body);
        req.end();
      });
    }
  } catch {
    return null;
  }

  const status = typeof res.status === 'number' ? res.status : res.statusCode;
  if (typeof status === 'number' && (status < 200 || status >= 300)) {
    await discardResponse(res);
    return null;
  }
  const contentLength = Number(
    (res.headers && typeof res.headers.get === 'function' && res.headers.get('content-length'))
      || (res.headers && res.headers['content-length'])
  );
  if (Number.isFinite(contentLength) && contentLength > MAX_CLASSIFIER_RESPONSE_BYTES) {
    await discardResponse(res);
    return null;
  }

  let data;
  try {
    const text = await readResponseTextLimited(res, MAX_CLASSIFIER_RESPONSE_BYTES);
    if (text == null) return null;
    data = JSON.parse(text);
  } catch {
    return null;
  }

  if (!data || !Array.isArray(data.results) || data.results.length !== lines.length) return null;

  const out = [];
  for (const r of data.results) {
    if (!r || typeof r !== 'object') return null;

    // classifier.dev returns `label` for single-label responses and `labels`
    // when multi-label mode is active. Unscored/non-language input may carry a
    // null confidence; treat that as unknown/zero-confidence so Slimout keeps
    // the line instead of failing closed into accidental deletion.
    let labels = Array.isArray(r.labels) && r.labels.length
      ? r.labels.slice()
      : (typeof r.label === 'string' ? [r.label] : []);
    let confidence = r.confidence;
    if (confidence == null || r.unscored) {
      labels = ['unknown'];
      confidence = 0;
    }
    if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1 || !labels.length) return null;
    const normalized = [];
    for (const label of labels) {
      const internal = CLASSIFIER_LABEL_TO_INTERNAL[label] || (TAXONOMY.includes(label) ? label : null);
      if (!internal) return null;
      if (!normalized.includes(internal)) normalized.push(internal);
    }
    out.push({ labels: normalized, confidence });
  }
  return out;
}

/**
 * Apply classifier labels to build a compression candidate, then run it through
 * the SAME preservation machinery (critical-line guarantee + confidence) so the
 * existing safety nets still guard the output.
 *
 * Rules:
 *   - lines with `critical`/`error`/`warning`/`assertion`/`stack`/`file-location`
 *     labels are kept regardless of classifier confidence
 *   - lines with `debug`/`noise` labels and confidence >= CONFIDENCE_THRESHOLD
 *     are DROPPED
 *   - lines with confidence < LOW_CONFIDENCE_THRESHOLD are always kept (unknown
 *     content is preserved)
 *   - the `unknown` label (when present) always preserves the line
 *   - summary/progress lines are kept (they signal tool completion state)
 *   - critical-line guarantee + confidence are re-applied afterward
 *
 * @param {string} rawText - the raw stripped output
 * @param {object} config - slimout config
 * @returns {Promise<{emitted: string, classification: object|null, source: string} | null>}
 *          null means the classifier did not engage or failed → caller uses existing path
 */
function classifierTransportLines(rawText) {
  const lines = String(rawText || '').split('\n').filter((l) => l.length > 0);
  let inPrivateKey = false;
  return lines.map((line) => {
    if (/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(line)) inPrivateKey = true;
    if (inPrivateKey) {
      const isEnd = /-----END [A-Z ]*PRIVATE KEY-----/.test(line);
      if (isEnd) inPrivateKey = false;
      return '[REDACTED-PRIVATE-KEY]';
    }
    try {
      const { redact } = require('./redact');
      return redact(line, { enabled: true }).text;
    } catch {
      // If the redactor itself is unavailable, do not transmit potentially
      // sensitive content. A null classifier result is safer than raw egress.
      return null;
    }
  });
}

async function classifyAndCompress(rawText, config) {
  if (!isOptIn(config)) return null;

  const lines = String(rawText || '').split('\n').filter((l) => l.length > 0);
  if (!lines.length) return null;

  const transportLines = classifierTransportLines(rawText);
  if (transportLines.length !== lines.length || transportLines.some((line) => line == null)) return null;

  const results = await classifyLines(transportLines, config);
  if (!results) return null;

  const kept = [];
  const dropped = [];
  const criticalKept = [];
  const unknownKept = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const r = results[i];
    const labels = new Set(r.labels);
    const isUnknown = labels.has('unknown');
    const isCritical = [...CRITICAL_LABELS].some((l) => labels.has(l));
    const isSummary = labels.has('summary');
    const isProgress = labels.has('progress');
    const highConfidenceNoise =
      labels.has('noise') || labels.has('debug') && r.confidence >= CONFIDENCE_THRESHOLD;

    let keep = false;
    let reason = '';

    if (isUnknown || r.confidence < LOW_CONFIDENCE_THRESHOLD) {
      keep = true;
      reason = 'unknown/low-confidence content — preserved';
      unknownKept.push(i);
    } else if (isCritical || isSummary || isProgress) {
      keep = true;
      reason = isCritical ? 'critical label — preserved' : `label(${[...labels].join('|')}) — kept`;
      if (isCritical) criticalKept.push(i);
    } else if (highConfidenceNoise && r.confidence >= CONFIDENCE_THRESHOLD) {
      keep = false;
      reason = `noise/debug (conf ${r.confidence.toFixed(2)}) — dropped`;
    } else {
      keep = true;
      reason = `uncertain (conf ${r.confidence.toFixed(2)}) — preserved`;
    }

    if (keep) kept.push(line);
    else dropped.push({ line, reason });
  }

  const emitted = kept.length ? kept.join('\n') : lines.slice(-15).join('\n');

  return {
    emitted,
    classification: {
      totalLines: lines.length,
      kept: kept.length,
      dropped: dropped.length,
      criticalKept: criticalKept.length,
      unknownKept: unknownKept.length,
      confidenceThreshold: CONFIDENCE_THRESHOLD,
      lowConfidenceThreshold: LOW_CONFIDENCE_THRESHOLD,
      droppedReasons: dropped.slice(0, 20).map((d) => ({ line: d.line.slice(0, 200), reason: d.reason })),
    },
    source: 'classifier-dev',
  };
}

/**
 * Re-apply the critical-line guarantee (from src/confidence.js) to whatever the
 * classifier emitted, so no high-scoring failure line is lost. Pure wrapper
 * around applyCriticalGuarantee.
 */
function withCriticalGuarantee(rawText, emitted) {
  try {
    const { applyCriticalGuarantee } = require('./confidence');
    return applyCriticalGuarantee(rawText, emitted).text;
  } catch {
    return emitted;
  }
}

function resolveClassifierConfig(config) {
  const cd = classifierSection(config);
  if (!cd) return { enabled: false };
  return {
    enabled: !!cd.enabled && networkOptIn(),
    requested: !!cd.enabled,
    endpoint: typeof cd.endpoint === 'string' && cd.endpoint.trim() ? cd.endpoint.trim() : DEFAULT_ENDPOINT,
    apiKey: typeof cd.apiKey === 'string' && cd.apiKey.trim() ? cd.apiKey.trim() : null,
    timeoutMs: Number.isFinite(cd.timeoutMs) && cd.timeoutMs > 0 ? cd.timeoutMs : DEFAULT_TIMEOUT_MS,
  };
}

module.exports = {
  TAXONOMY,
  CLASSIFIER_LABEL_MAP,
  CLASSIFIER_LABELS,
  CRITICAL_LABELS,
  DEFAULT_ENDPOINT,
  DEFAULT_TIMEOUT_MS,
  CONFIDENCE_THRESHOLD,
  LOW_CONFIDENCE_THRESHOLD,
  MAX_CLASSIFIER_LINES,
  MAX_CLASSIFIER_REQUEST_BYTES,
  MAX_CLASSIFIER_RESPONSE_BYTES,
  classifierSection,
  networkOptIn,
  customEndpointOptIn,
  isLocalEndpoint,
  isOptIn,
  endpointFor,
  timeoutFor,
  apiKeyFor,
  discardResponse,
  readResponseTextLimited,
  classifierTransportLines,
  classifyLines,
  classifyAndCompress,
  withCriticalGuarantee,
  resolveClassifierConfig,
};
