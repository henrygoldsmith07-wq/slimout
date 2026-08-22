'use strict';

/**
 * Shared helpers for per-tool parsers.
 * Every parser used to copy-paste this logic with drift: CRLF output left a
 * `\r` glued to the last token of each line (breaking FAIL/error regexes on
 * Windows CI), tail-fallback sizes were inconsistent, `lines:` was sometimes
 * hardcoded to 1, and some parsers returned an empty emit with no tail
 * fallback at all. Centralizing keeps the result shape uniform.
 */

// Ruff-style rule codes: E501, F401 but also multi-letter families like
// TID252, SIM117, PLR2004. `[A-Z]\d{3}` missed all of those.
const RULE_CODE_RE = /\b[A-Z]{1,4}\d{2,4}\b/;

// Actionable remediation clues ("run npm install", "did you mean", doc links).
// Shared keep-rule so no parser silently drops the one line that tells the
// agent how to fix the failure.
const REMEDIATION_RE = /\b(try|fix|hint|suggestion|did you mean|to resolve|run\s+(npm|yarn|pnpm|cargo|go|mvn|gradle)\b|see\s+https?:\/\/)/i;

// Root-cause lines: Java `Caused by:`/`Suppressed:` chains and bare
// exception/error headlines (with or without an `at ...` frame prefix).
const ROOT_CAUSE_RE = /(^\s*(?:Caused by|Suppressed):)|(^\s*at\s+[\w.$]+.*\))?\b(?:Exception|Error)\b(?![\w])/;

// Cap kept lines keeping head AND tail: builds emit hundreds of repeated
// errors and then one distinct FINAL error — head-only capping dropped it.
function capHeadTail(kept, maxLines, tail = 5) {
  if (kept.length <= maxLines) return kept;
  return [...kept.slice(0, Math.max(1, maxLines - tail)), ...kept.slice(-tail)];
}

function splitLines(output) {
  return String(output).replace(/\r\n?/g, '\n').split('\n').filter((l) => l.length > 0);
}

function tailFallback(kept, lines, n = 20) {
  if (kept.length) return kept;
  return lines.slice(-Math.min(n, lines.length));
}

function result(emitted, parserName, rawLines) {
  const text = emitted || '';
  return { emitted: text, parser: parserName, lines: text ? text.split('\n').length : 0, rawLines };
}

module.exports = { splitLines, tailFallback, result, RULE_CODE_RE, REMEDIATION_RE, ROOT_CAUSE_RE, capHeadTail };
