'use strict';

// UI unslop regression guard (DESIGN_RULES.md). The landing page and the
// generated dashboard are the two surfaces people read; these assertions keep
// the ten rules from regressing.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { buildDashboardData, renderHtml } = require('../benchmark/dashboard');

const root = path.join(__dirname, '..');
const siteHtml = fs.readFileSync(path.join(root, 'site', 'index.html'), 'utf8');
const dashboardHtml = fs.readFileSync(path.join(root, 'benchmark', 'dashboard.html'), 'utf8');

function visible(html) {
  return html.replace(/<script[\s\S]*?<\/script>/g, '');
}

function pairedDoc(overrides = {}) {
  return {
    count: 300,
    level: 'balanced',
    seed: 12648430,
    stats: {
      total: 300, rawSuccesses: 291, slimoutSuccesses: 291,
      rawSuccessRate: 0.97, slimoutSuccessRate: 0.97,
      pairedDifference: 0, discordant: 0,
      avgRawTokens: 4190, avgSlimoutTokens: 106, avgReduction: 97,
    },
    equivalence: {
      n: 300, a: 291, b: 0, c: 0, d: 9,
      difference: 0, lower: -0.01, upper: 0.01,
      equivalent: true, margin: 0.05,
      note: 'Equivalent: the difference in task success is within ±5 points (90% CI -1.0 to 1.0, n=300).',
    },
    netSavings: {
      primary: { name: 'Retry-adjusted', reductionPct: 0.975, slimoutInputTokens: 31400, rawInputTokens: 1256000, ratio: 0.025 },
      adjustments: [{ kind: 'RetryAdjusted', available: true, note: '1225.8k tokens saved gross with no additional round trips.' }],
    },
    economics: { net: 1224996, netPct: 0.9747, extraRetries: 0, profitable: true, note: 'Saved.' },
    ...overrides,
  };
}

function renderPaired(overrides) {
  const data = buildDashboardData({
    readJson: (name) => (name === 'paired' ? pairedDoc(overrides) : null),
    now: '2026-12-24T00:00:00.000Z',
    failureCorpus: { count: 3, byCategory: { 'filename lost': 2, unknown: 1 } },
  });
  return { data, html: renderHtml(data) };
}

test('site: no decorative chrome (eyebrow, pills, left borders, taglines)', () => {
  assert.ok(!siteHtml.includes('class="eyebrow"'), 'no eyebrow label above the headline');
  assert.ok(!siteHtml.includes('class="pill"'), 'no badge-pill row of feature tags');
  assert.ok(!/border-left/.test(siteHtml), 'no coloured left borders');
  assert.ok(!siteHtml.includes('Cut the noise'), 'plain title, no tagline');
  assert.ok(!/text-transform:\s*uppercase/.test(siteHtml), 'no uppercase micro-labels');
});

test('dashboard: badges only mark exceptions', () => {
  const { html } = renderPaired();
  const vis = visible(html);
  assert.ok(!vis.includes('class="badge ok"'), 'a passing verdict is plain text, not a badge');
  assert.ok(vis.includes('Equivalent &#10003;'), 'the verdict still reads as equivalent');
  assert.ok(!vis.includes('Net economics'), 'no second economics paragraph repeating the retry-adjusted note');
  assert.ok(!vis.includes('task success is within'), 'the equivalence note is not repeated next to the verdict');
  assert.ok(!vis.includes('discordant pairs carry signal'), 'no methodology aside in the sub line');
  assert.ok(vis.includes('filename lost &times; 2'), 'failure categories are plain text');
  assert.ok(!vis.includes('<span class="badge">filename lost'), 'failure categories are not badges');
});

test('dashboard: a failed equivalence check still gets the warning badge', () => {
  const { html } = renderPaired({
    equivalence: { n: 300, a: 280, b: 5, c: 5, d: 10, difference: 0, lower: -0.02, upper: 0.02, equivalent: false, margin: 0.05, note: 'Not established.' },
  });
  const vis = visible(html);
  assert.ok(vis.includes('<span class="badge warn">equivalence not established</span>'));
  assert.ok(!vis.includes('Equivalent &#10003;'));
});

test('dashboard: footer sources are plain text when ok, badge only when not', () => {
  const { data, html } = renderPaired();
  data.sources = { results: 'ok', families: 'ok', detection: 'ok', levels: 'ok', paired: 'ok', evidence: 'ok', retention: 'ok', 'retention-fields': 'ok' };
  const allOk = visible(renderHtml(data));
  assert.ok(!allOk.includes('class="badge'), 'no badges when every source is ok');
  assert.ok(allOk.includes('results ok'), 'sources read as plain text');

  data.sources = { ...data.sources, families: 'missing' };
  const withMissing = visible(renderHtml(data));
  assert.ok(withMissing.includes('<span class="badge muted">families: missing</span>'), 'a missing source is the exception and keeps a badge');
  assert.ok(withMissing.includes('results ok'));
});

test('dashboard: economics paragraph only renders when net savings are absent', () => {
  const withNet = renderPaired();
  assert.ok(!visible(withNet.html).includes('Net economics'));

  const withoutNet = renderPaired({ netSavings: undefined });
  assert.ok(visible(withoutNet.html).includes('Net economics'), 'fallback keeps the economics line when there is no net-savings note');
});

test('dashboard: committed artifact matches the unslop template', () => {
  const vis = visible(dashboardHtml);
  assert.ok(!vis.includes('class="badge ok"'), 'regenerate benchmark/dashboard.html after template changes');
  assert.ok(!vis.includes('Net economics'));
  assert.ok(!vis.includes('discordant pairs carry signal'));
  assert.ok(vis.includes('Equivalent &#10003;'));
  assert.ok(!/border-left/.test(dashboardHtml), 'no coloured left borders');
});

test('dashboard: template CSS has no coloured left borders', () => {
  const { html } = renderPaired();
  assert.ok(!/border-left/.test(html));
});
