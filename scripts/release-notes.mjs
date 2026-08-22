#!/usr/bin/env node
// Zero-dep conventional-commit release notes.
// Usage: node scripts/release-notes.mjs [--from <tag>]  (default: since last tag, or all history)

import { execFileSync } from 'node:child_process';

function git(args) {
  try {
    return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  } catch {
    return '';
  }
}

const argv = process.argv.slice(2);
let fromTag = null;
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '--from') fromTag = argv[i + 1] ?? null;
}
if (!fromTag) fromTag = git(['describe', '--tags', '--abbrev=0']).trim() || null;

const range = fromTag ? `${fromTag}..HEAD` : 'HEAD';
const raw = git(['log', range, '--pretty=format:%h%x1f%s%x1f%b%x1e']);
const records = raw.split('\u001e').map((r) => r.replace(/^\n/, '')).filter((r) => r.trim());

const CONVENTIONAL = /^(\w+)(?:\(([^)]*)\))?(!)?:\s+(.+)$/;
const FOOTER = /^(BREAKING[\s-]CHANGE):\s*/i;
const SECTIONS = [
  ['breaking', 'Breaking'],
  ['feat', 'Features'],
  ['fix', 'Fixes'],
  ['perf', 'Performance'],
  ['docs', 'Docs'],
  ['other', 'Chores & Other'],
];
const buckets = Object.fromEntries(SECTIONS.map(([k]) => [k, []]));

for (const record of records) {
  const [hash, subject = '', body = ''] = record.split('\u001f');
  const m = subject.match(CONVENTIONAL);
  let bucket = 'other';
  let text = subject;
  let breakingFooter = '';
  if (m) {
    const [, type, , bang] = m;
    text = m[4];
    if (type === 'feat') bucket = 'feat';
    else if (type === 'fix') bucket = 'fix';
    else if (type === 'perf') bucket = 'perf';
    else if (type === 'docs') bucket = 'docs';
    else bucket = 'other';
    if (bang) bucket = 'breaking';
    const bodyLines = body.split(/\r?\n/);
    for (let i = 0; i < bodyLines.length; i++) {
      if (FOOTER.test(bodyLines[i])) {
        const parts = [bodyLines[i].replace(FOOTER, '').trim()];
        // Footer value continues on indented/following lines until the next token.
        for (let j = i + 1; j < bodyLines.length; j++) {
          if (/^\s*$/.test(bodyLines[j]) || /^[A-Za-z-]+:\s/.test(bodyLines[j])) break;
          parts.push(bodyLines[j].trim());
        }
        breakingFooter = parts.filter(Boolean).join(' ');
        break;
      }
    }
    if (breakingFooter) bucket = 'breaking';
  }
  const scopeless = text.trim();
  const entry = { hash: hash.trim(), scopeless, footer: breakingFooter };
  buckets[bucket].push(entry);
}

const lines = ['# Release Notes', ''];
lines.push(`Commits ${fromTag ? `since \`${fromTag}\`` : 'in repository history'}.`);
lines.push('');
for (const [key, title] of SECTIONS) {
  const entries = buckets[key];
  if (!entries.length) continue;
  lines.push(`## ${title}`);
  lines.push('');
  for (const e of entries) {
    lines.push(`- ${e.scopeless} (\`${e.hash}\`)`);
    if (key === 'breaking' && e.footer) lines.push(`  - BREAKING CHANGE: ${e.footer}`);
  }
  lines.push('');
}
if (records.length === 0) {
  lines.push('_No commits found._');
  lines.push('');
}
process.stdout.write(lines.join('\n'));
