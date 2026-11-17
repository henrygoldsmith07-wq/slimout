'use strict';

// The landing page is a static artifact, but it still has a contract: the
// numbers must match the evidence, the markup must stay well formed, and the
// few bytes of inline policy must not quietly disappear.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const html = fs.readFileSync(path.join(__dirname, '..', 'site', 'index.html'), 'utf8');

test('site sets a restrictive content security policy', () => {
  const meta = html.match(/<meta http-equiv="Content-Security-Policy" content="([^"]+)">/);
  assert.ok(meta, 'CSP meta tag is present');
  for (const directive of ["default-src 'none'", "script-src 'none'", "img-src 'self'", "connect-src 'self'", "base-uri 'none'"]) {
    assert.ok(meta[1].includes(directive), `CSP contains ${directive}`);
  }
  const css = html.match(/<style>([\s\S]*?)<\/style>/)[1];
  // The HTML parser normalises CRLF in text nodes, so hash the same bytes the
  // browser sees or the stylesheet is silently blocked.
  const normalized = css.replace(/\r\n?/g, '\n');
  const expected = `sha256-${crypto.createHash('sha256').update(normalized, 'utf8').digest('base64')}`;
  assert.ok(meta[1].includes(`style-src '${expected}'`), 'the inline stylesheet is allowed by hash, not blanket unsafe-inline');
  assert.ok(!meta[1].includes('unsafe-inline'));
});

test('deployment config sets security headers beyond what meta CSP can enforce', () => {
  const config = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'site', 'vercel.json'), 'utf8'));
  const headers = new Map();
  for (const rule of config.headers || []) {
    for (const h of rule.headers || []) headers.set(h.key.toLowerCase(), h.value);
  }
  assert.match(headers.get('content-security-policy') || '', /frame-ancestors 'none'/);
  assert.equal(headers.get('x-content-type-options'), 'nosniff');
  assert.equal(headers.get('x-frame-options'), 'DENY');
  assert.equal(headers.get('referrer-policy'), 'strict-origin-when-cross-origin');
  assert.match(headers.get('permissions-policy') || '', /camera=\(\)/);
  assert.equal(headers.get('cross-origin-opener-policy'), 'same-origin');
  assert.equal(headers.get('cross-origin-resource-policy'), 'same-origin');
  assert.equal(headers.get('x-permitted-cross-domain-policies'), 'none');
  assert.match(headers.get('content-security-policy') || '', /style-src 'sha256-/);
});

test('icon assets are valid and the wordmark fits inside the mark', () => {
  const site = path.join(__dirname, '..', 'site');
  const svg = fs.readFileSync(path.join(site, 'icon.svg'), 'utf8');
  const size = Number(svg.match(/font-size="(\d+)"/)[1]);
  assert.ok(size <= 16, `wordmark at font-size ${size} overflows the speech bubble`);
  for (const [name, expected] of [['icon-192.png', 192], ['icon-512.png', 512]]) {
    const png = fs.readFileSync(path.join(site, name));
    assert.equal(png.toString('ascii', 1, 4), 'PNG');
    assert.equal(png.readUInt32BE(16), expected);
    assert.equal(png.readUInt32BE(20), expected);
  }
});

test('site publishes a valid robots.txt', () => {
  const robots = fs.readFileSync(path.join(__dirname, '..', 'site', 'robots.txt'), 'utf8');
  assert.match(robots, /User-agent:\s*\*/);
  assert.match(robots, /Allow:\s*\//);
});

test('site claims match the committed evidence', () => {
  assert.ok(!html.includes('99.9%'), 'the site must not overstate the 99% Vitest fixture result');
  assert.ok(html.includes('<b>99%</b>'), 'the fixture figure is the evidenced 99%');
  const { listParsers } = require('../src/parsers');
  assert.ok(html.includes(`<b>${listParsers().length}</b>`), 'the parser count must match the implementation');
});

test('site has a main landmark and a labelled features region', () => {
  assert.equal((html.match(/<main id="main">/g) || []).length, 1);
  assert.equal((html.match(/<\/main>/g) || []).length, 1);
  assert.match(html, /<h2 class="sr-only" id="features-heading">Features<\/h2>/);
  assert.match(html, /summary::after/);
});

test('site markup is balanced and free of inline style attributes', () => {
  const voids = new Set(['meta', 'link', 'img', 'br', 'hr', 'input', 'source']);
  const stack = [];
  const re = /<\/?([a-zA-Z][a-zA-Z0-9]*)[^>]*>/g;
  let m;
  while ((m = re.exec(html)) !== null) {
    const tag = m[0];
    const name = m[1].toLowerCase();
    if (tag.startsWith('</')) assert.equal(stack.pop(), name, `unexpected closing tag ${name}`);
    else if (!tag.endsWith('/>') && !voids.has(name)) stack.push(name);
  }
  assert.deepEqual(stack, []);
  assert.ok(!html.includes('style="'), 'presentation belongs in the stylesheet');
});
