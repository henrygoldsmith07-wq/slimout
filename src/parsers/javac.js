'use strict';

/**
 * javac parser.
 * Keeps `Foo.java:10: error: ';' expected` (+ warning/note variants) and the
 * `N errors` summary; collapses clean compiles to a one-liner.
 */

const { splitLines, tailFallback, result, REMEDIATION_RE, capHeadTail } = require('./util');

const DIAG_RE = /\.java:\d+:\s*(?:error|warning|note):/i;
const NOTE_RE = /^Note:/i;
const SUMMARY_RE = /^\d+\s+(?:errors?|warnings?)\s*$/i;
const TRUNCATED_RE = /^only showing the first \d+ errors?/i;

const MAX_LINES = 60;

const name = 'javac';

const rules = [
  { re: DIAG_RE, keep: true, reason: 'javac: file:line diagnostic' },
  { re: NOTE_RE, keep: true, reason: 'javac: Note line' },
  { re: SUMMARY_RE, keep: true, reason: 'javac: error count summary' },
  { re: TRUNCATED_RE, keep: true, reason: 'javac: truncated-errors notice' },
];

function filter(output, exitCode, opts = {}) {
  const maxLines = opts.maxLines ?? MAX_LINES;
  const lines = splitLines(output);
  if (exitCode === 0) {
    const emitted = `✓ javac — compiled clean (${lines.length} lines suppressed)`;
    return result(emitted, name, lines.length);
  }
  // Keep one indented context/caret line after each diagnostic — javac prints
  // the source line + `^` marker below it and dropping those orphans the code.
  const kept = [];
  for (let i = 0; i < lines.length; i++) {
    if (DIAG_RE.test(lines[i])) {
      kept.push(lines[i]);
      let j = i + 1;
      while (j < lines.length && (/^\s/.test(lines[j]) || SUMMARY_RE.test(lines[j]))) {
        if (SUMMARY_RE.test(lines[j])) break;
        kept.push(lines[j]);
        j++;
        if (kept.length > maxLines * 2) break;
      }
      i = j - 1;
    } else if (NOTE_RE.test(lines[i]) || SUMMARY_RE.test(lines[i]) || TRUNCATED_RE.test(lines[i]) || REMEDIATION_RE.test(lines[i])) {
      kept.push(lines[i]);
    }
  }
  const emitted = tailFallback(capHeadTail(kept, maxLines), lines, 20).join('\n');
  return result(emitted, name, lines.length);
}

module.exports = { name, rules, filter, MAX_LINES };
