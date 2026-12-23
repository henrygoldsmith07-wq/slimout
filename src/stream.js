'use strict';

const fs = require('fs');

const BINARY_RE = /\0/;

function isBinary(buf) {
  return BINARY_RE.test(buf.toString('utf8', 0, Math.min(buf.length, 8000)));
}

const EAGAIN_CODES = new Set(['EAGAIN', 'EWOULDBLOCK']);
const _sleepCell = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms) {
  try {
    Atomics.wait(_sleepCell, 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) { /* busy-wait fallback */ }
  }
}

/**
 * Read all of stdin synchronously, retrying EAGAIN.
 *
 * `fs.readFileSync(0)` throws `EAGAIN: resource temporarily unavailable, read`
 * on macOS (and occasionally Linux) when stdin is a pipe: libuv puts pipe fds
 * in non-blocking mode, so a read that lands before the writer has produced
 * data fails instead of waiting. That surfaced as a flaky
 * `slimout importance --top=1` CI failure ("cannot read input: EAGAIN") and,
 * at call sites that swallow read errors, as silently empty input.
 *
 * Retry EAGAIN/EWOULDBLOCK with a short backoff until EOF; any other error
 * propagates to the caller. `opts.read` and `opts.sleep` are injectable so the
 * retry path can be tested without a real non-blocking pipe.
 */
function readStdinSync(opts = {}) {
  if (!opts.read && process.stdin.isTTY) return '';
  const read = opts.read || ((buf) => fs.readSync(0, buf, 0, buf.length, null));
  const sleep = opts.sleep || sleepSync;
  const chunks = [];
  const buf = Buffer.alloc(64 * 1024);
  for (;;) {
    let bytes;
    try {
      bytes = read(buf);
    } catch (e) {
      if (e && EAGAIN_CODES.has(e.code)) { sleep(5); continue; }
      throw e;
    }
    if (bytes === 0) break;
    chunks.push(Buffer.from(buf.subarray(0, bytes)));
  }
  return Buffer.concat(chunks).toString('utf8');
}

function coerceOutput(maybeBuf) {
  if (Buffer.isBuffer(maybeBuf)) {
    if (isBinary(maybeBuf)) return { text: maybeBuf.toString('utf8'), binary: true };
    return { text: maybeBuf.toString('utf8'), binary: false };
  }
  return { text: String(maybeBuf ?? ''), binary: false };
}

// Streaming compression: for very large stdin, process in chunks to avoid OOM.
// slimout err --stdin already handles this via readStdinSync() + parsers which are O(n) with 64MB cap.
// This helper is for future streaming parsers; today it just documents the approach.
function chunkedLines(output, chunkLines = 5000) {
  const lines = output.split('\n');
  const chunks = [];
  for (let i = 0; i < lines.length; i += chunkLines) chunks.push(lines.slice(i, i + chunkLines));
  return chunks;
}

module.exports = { readStdinSync, coerceOutput, isBinary, chunkedLines };
