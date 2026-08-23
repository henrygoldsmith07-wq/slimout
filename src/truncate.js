'use strict';

const DEFAULTS = { headLines: 20, tailLines: 5, maxChars: 4000 };

function truncate(output, options = {}) {
  const { headLines, tailLines, maxChars } = { ...DEFAULTS, ...options };
  const lines = output.split('\n');

  if (output.length <= maxChars && lines.length <= headLines + tailLines) {
    return { emitted: output, truncated: false };
  }

  // Clamp the windows so short-but-wide outputs can't overlap and duplicate lines.
  const headEnd = Math.min(headLines, lines.length);
  const tailStart = Math.max(headEnd, tailLines > 0 ? lines.length - tailLines : lines.length);
  const head = lines.slice(0, headEnd);
  let tail = tailLines > 0 ? lines.slice(tailStart) : [];
  const omitted = lines.length - head.length - tail.length;

  // Surrogate-safe cut to exactly maxChars (never splits a surrogate pair).
  const hardCut = (s) => {
    if (s.length <= maxChars) return s;
    let cutLen = Math.max(0, maxChars - 1);
    const c = s.charCodeAt(cutLen - 1);
    if (c >= 0xd800 && c <= 0xdbff) cutLen -= 1;
    return s.slice(0, cutLen) + '…';
  };

  // Few lines but oversized chars — keep every line, cut to budget.
  // (The old code returned the FULL output here: a 2-line log of 20k-char
  // lines sailed past maxChars untouched.)
  if (omitted <= 0) {
    return { emitted: hardCut(output), truncated: true };
  }

  const marker = `… ${omitted} lines omitted …`;
  const build = () => [...head, marker, ...tail].join('\n');
  let emitted = build();
  // Enforce the char budget precisely: shed tail lines first, then hard-cut.
  while (emitted.length > maxChars && tail.length > 1) {
    tail = tail.slice(0, -1);
    emitted = build();
  }
  emitted = hardCut(emitted);
  // Never emit more than we were given — this is a token saver.
  if (emitted.length >= output.length) return { emitted: output, truncated: false };
  return { emitted, truncated: true };
}

module.exports = { truncate };
