'use strict';

// The landing page is the public front door. Its primary calls to action must
// lead to the repository that actually ships this package, not to the old
// monorepo path it was extracted from.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(ROOT, 'site', 'index.html'), 'utf8');
const repo = require('../package.json').repository.url.replace(/\.git$/, '');

test('site links point at the repository declared in package.json', () => {
  assert.ok(html.includes(`href="${repo}"`), 'primary CTA must open the slimout repo');
  assert.ok(html.includes(`${repo}/tree/main/benchmark`), 'evidence link must open the slimout benchmark tree');
});

test('site contains no links to superseded or expired destinations', () => {
  assert.ok(!html.includes('Claude-Code/tree/main/apps/slimout'));
  assert.ok(!html.includes('henrygoldsmith07-wq/Claude-Code'));
  assert.ok(!html.includes('vercel.app'), 'expired preview URLs must not ship in metadata or navigation');
});
