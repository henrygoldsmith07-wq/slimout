'use strict';

/**
 * Recoverability: compression as a reversible view over raw output.
 *
 * When the pipeline omits a significant block of output it replaces the block
 * with a compact reference:
 *
 *   … 214 lines omitted [slimout:7f2a:L41-L254]
 *
 * The reference is:
 *   - deterministic: `id` is derived from the raw source content, so the same
 *     output always produces the same reference;
 *   - compact: one line per omitted block;
 *   - unambiguous: the id is a prefix of the SHA-256 of the exact source text,
 *     and L41-L254 pins the block to 1-based line numbers of that source;
 *   - machine-readable: `parseRef` / `formatRef` define the grammar;
 *   - human-readable: the count and range read naturally inline;
 *   - tied to the exact raw source: sources are stored verbatim under
 *     `.slimout/raw/sources/<sha256>.log` and re-verified on every read, so a
 *     corrupted or truncated store fails cleanly instead of returning text
 *     that is not what the reference named;
 *   - safe across concurrent commands: content-addressed file names cannot
 *     collide across processes and every write is atomic (tmp + rename);
 *   - leak-proof: a reference resolves to exactly its own source file and its
 *     own line range. Ranges outside the referenced block are refused, and an
 *     id prefix matching two different sources is reported as ambiguous
 *     instead of guessing.
 *
 * Storage layout (under `<cwd>/.slimout/raw/`):
 *
 *   raw/<stamp>__<pid>-<seq>__<label>.log       raw capture (existing, --raw)
 *   raw/sources/<sha256>.log                    recovery source, verbatim
 *   raw/sources/<sha256>.json                   sidecar metadata
 *
 * The recovery source is the SANITIZED text the compressor actually saw
 * (ANSI-stripped, NUL-substituted), because line numbers in the reference map
 * to that text. Expanding returns those exact bytes back, unredacted: the raw
 * store is local-only, permissioned 0600/0700, and redaction applies to what
 * is emitted to the model, not to what the user can recover from their own
 * disk.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const { findSlimoutDir } = require('./stats');

const SOURCES_DIR = 'sources';
const MAX_RAW_BYTES = 1024 * 1024 * 5; // same 5MB per-source cap as raw logs
const TRUNCATION_MARKER = '\n… [truncated raw log]\n';

// The reference grammar. `[slimout:<id>:L<start>-L<end>]` — id is lowercase
// hex, 4..64 chars (8 in practice), lines are 1-based and inclusive.
const REF_RE = /\[slimout:([0-9a-f]{4,64}):L(\d+)-L(\d+)\]/;
const REF_GLOBAL_RE = /\[slimout:([0-9a-f]{4,64}):L(\d+)-L(\d+)\]/g;

function hashText(text) {
  return crypto.createHash('sha256').update(Buffer.from(String(text == null ? '' : text), 'utf8')).digest('hex');
}

function sourceId(text) {
  return hashText(text).slice(0, 8);
}

/** Format one reference marker line for an omitted block. */
function formatRef(id, startLine, endLine) {
  return `[slimout:${id}:L${startLine}-L${endLine}]`;
}

/** Compose the full marker line shown in compressed output. */
function omissionMarker(count, id, startLine, endLine) {
  return `… ${count} lines omitted ${formatRef(id, startLine, endLine)}`;
}

/**
 * Parse a reference. Accepts the bracketed marker
 * (`[slimout:7f2a:L41-L254]`), the bare token (`7f2a:L41-L254`), or a bare id
 * (`7f2a`, meaning the whole source). Returns
 * `{ id, startLine, endLine | null }` or null when the text is not a ref.
 */
function parseRef(ref) {
  const s = String(ref == null ? '' : ref).trim();
  const m = REF_RE.exec(s) || /^([0-9a-f]{4,64}):L(\d+)-L(\d+)$/.exec(s);
  if (m) {
    const startLine = parseInt(m[2], 10);
    const endLine = parseInt(m[3], 10);
    if (!(startLine >= 1) || !(endLine >= startLine)) return null;
    return { id: m[1], startLine, endLine };
  }
  if (/^[0-9a-f]{4,64}$/.test(s)) return { id: s, startLine: null, endLine: null };
  return null;
}

/** Extract every reference embedded in a compressed output text. */
function extractRefs(text) {
  const out = [];
  const s = String(text == null ? '' : text);
  REF_GLOBAL_RE.lastIndex = 0;
  let m;
  while ((m = REF_GLOBAL_RE.exec(s)) !== null) {
    const startLine = parseInt(m[2], 10);
    const endLine = parseInt(m[3], 10);
    if (startLine >= 1 && endLine >= startLine) out.push({ id: m[1], startLine, endLine, raw: m[0] });
  }
  return out;
}

function sourcesDir(cwd) {
  return path.join(findSlimoutDir(cwd), 'raw', SOURCES_DIR);
}

function metaPath(cwd, full) {
  return path.join(sourcesDir(cwd), `${full}.json`);
}

function sourcePath(cwd, full) {
  return path.join(sourcesDir(cwd), `${full}.log`);
}

/**
 * Persist a recovery source and return its descriptor. Content-addressed:
 * the file name IS the full SHA-256 of the text, so identical output is stored
 * once and concurrent writers of the same content converge on one file.
 * Atomic: a reader never sees a partial source.
 */
function registerSource(cwd, text, label) {
  const src = String(text == null ? '' : text);
  const sourceSha256 = hashText(src);
  try {
    const dir = sourcesDir(cwd);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

    const raw = Buffer.from(src, 'utf8');
    let stored = src;
    let truncated = false;
    if (raw.length > MAX_RAW_BYTES) {
      stored = raw.subarray(0, MAX_RAW_BYTES).toString('utf8') + TRUNCATION_MARKER;
      truncated = true;
    }
    // Content-address the bytes ACTUALLY stored, so the integrity check in
    // findSource holds even after truncation. `sourceSha256` keeps the hash of
    // the full input for provenance; the id stays deterministic for a given
    // input either way.
    const full = hashText(stored);
    const id = full.slice(0, 8);
    const linesTotal = src.split('\n').length;
    const linesStored = stored.split('\n').length;

    const meta = {
      version: 1,
      id,
      sha256: full,
      sourceSha256,
      label: String(label == null ? '' : label).slice(0, 200),
      createdAt: new Date().toISOString(),
      bytes: Buffer.byteLength(stored, 'utf8'),
      truncated,
      linesTotal,
      linesStored,
    };

    const file = sourcePath(cwd, full);
    // Atomic replace for both files; a concurrent identical write converges.
    writeAtomic(file, stored);
    writeAtomic(metaPath(cwd, full), JSON.stringify(meta, null, 2));

    return { id, sha256: full, sourceSha256, path: file, metaPath: metaPath(cwd, full), ...meta };
  } catch {
    return null;
  }
}

function writeAtomic(file, data) {
  const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  fs.writeFileSync(tmp, data, { encoding: 'utf8', mode: 0o600 });
  try {
    fs.renameSync(tmp, file);
  } catch (e) {
    // Windows rename over an existing file can fail transiently when another
    // process holds it; the content is identical (content-addressed), so a
    // failed replace with an existing target is not an error worth throwing.
    try { fs.rmSync(tmp, { force: true }); } catch {}
    if (!fs.existsSync(file)) throw e;
  }
}

/**
 * Resolve an id prefix to one source. Returns
 *   { ok: true, meta, path, text? }
 *   { ok: false, code: 'not-found' | 'ambiguous' | 'corrupt', ... }
 * Never returns text that does not hash to the requested id.
 */
function findSource(cwd, id) {
  const prefix = String(id == null ? '' : id).toLowerCase();
  if (!/^[0-9a-f]{4,64}$/.test(prefix)) {
    return { ok: false, code: 'bad-id', message: `"${id}" is not a slimout reference id (expected hex, e.g. 7f2a)` };
  }
  let names;
  try {
    names = fs.readdirSync(sourcesDir(cwd)).filter((f) => f.endsWith('.log') && f.startsWith(prefix));
  } catch {
    names = [];
  }
  if (!names.length) {
    return {
      ok: false,
      code: 'not-found',
      message: `no raw source recorded for "${prefix}" under ${sourcesDir(cwd)} — the reference expired, was cleaned, or the producing run did not record recovery data`,
    };
  }
  const fulls = names.map((f) => f.slice(0, -4));
  const exact = fulls.filter((f) => f === prefix);
  const candidates = exact.length ? exact : fulls;
  if (candidates.length > 1) {
    return {
      ok: false,
      code: 'ambiguous',
      message: `id "${prefix}" matches ${candidates.length} different raw sources — use the full reference from the output (e.g. ${formatRef(candidates[0].slice(0, 8), 1, 1)})`,
      candidates: candidates.map((f) => f.slice(0, 8)),
    };
  }
  const full = candidates[0];
  const file = sourcePath(cwd, full);
  let meta = { id: full.slice(0, 8), sha256: full, label: '', createdAt: null, truncated: false, linesTotal: null, linesStored: null, bytes: null };
  try {
    meta = { ...meta, ...JSON.parse(fs.readFileSync(metaPath(cwd, full), 'utf8')) };
  } catch { /* sidecar missing: the source file itself is authoritative */ }

  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return { ok: false, code: 'not-found', message: `raw source for "${prefix}" is gone (${file})` };
  }
  // Integrity: the content must hash to the name it was stored under. A
  // mismatch means the file was corrupted or rewritten — refuse rather than
  // return text the reference does not name.
  const actual = hashText(text);
  if (actual !== full) {
    return { ok: false, code: 'corrupt', message: `raw source for "${prefix}" failed integrity check (expected sha256 ${full.slice(0, 12)}…, found ${actual.slice(0, 12)}…) — refusing to return text that does not match the reference` };
  }
  return { ok: true, id: full.slice(0, 8), sha256: full, path: file, meta, text };
}

/**
 * Recover the exact original text of a reference.
 *
 *   expand(cwd, '7f2a:L41-L254')            -> the omitted block, verbatim
 *   expand(cwd, '7f2a:L41-L254', {lines:[120,160]}) -> that slice of the block
 *
 * `lines` are ABSOLUTE 1-based source line numbers (the same numbering the
 * L-range uses) and must fall inside the referenced block: a reference may
 * never reach outside the block it names.
 */
function expand(cwd, ref, opts = {}) {
  const parsed = parseRef(ref);
  if (!parsed) {
    return { ok: false, code: 'bad-ref', message: `"${ref}" is not a slimout reference (expected e.g. [slimout:7f2a:L41-L254] or the bare id 7f2a)` };
  }
  const found = findSource(cwd, parsed.id);
  if (!found.ok) return found;

  const allLines = found.text.split('\n');
  const total = allLines.length;
  let start = parsed.startLine == null ? 1 : parsed.startLine;
  let end = parsed.endLine == null ? total : parsed.endLine;
  if (start > total) {
    return {
      ok: false,
      code: found.meta.truncated ? 'truncated' : 'out-of-range',
      message: found.meta.truncated
        ? `reference starts at line ${start} but the raw log was truncated to ${total} lines (5MB cap) — this block is not recoverable`
        : `reference starts at line ${start} but the source has ${total} lines`,
    };
  }
  end = Math.min(end, total);

  if (Array.isArray(opts.lines) && opts.lines.length === 2) {
    const rs = Math.round(Number(opts.lines[0]));
    const re = Math.round(Number(opts.lines[1]));
    if (!(rs >= 1) || !(re >= rs)) {
      return { ok: false, code: 'bad-range', message: `--lines must be start:end with 1-based line numbers (got ${opts.lines[0]}:${opts.lines[1]})` };
    }
    if (rs < start || re > end) {
      return {
        ok: false,
        code: 'out-of-range',
        message: `requested lines ${rs}:${re} fall outside the referenced block L${start}-L${end} — a reference only recovers its own block`,
      };
    }
    start = rs;
    end = re;
  }

  const text = allLines.slice(start - 1, end).join('\n');
  return {
    ok: true,
    id: found.id,
    sha256: found.sha256,
    sourcePath: found.path,
    label: found.meta.label || '',
    startLine: start,
    endLine: end,
    lineCount: end - start + 1,
    truncated: !!found.meta.truncated,
    text,
  };
}

/**
 * Search within one reference's block. Returns absolute source line numbers so
 * a match can be re-retrieved precisely with expand --lines.
 */
function search(cwd, ref, needle, opts = {}) {
  const parsed = parseRef(ref);
  if (!parsed) {
    return { ok: false, code: 'bad-ref', message: `"${ref}" is not a slimout reference` };
  }
  const query = String(needle == null ? '' : needle);
  if (!query) return { ok: false, code: 'bad-needle', message: 'search requires a non-empty needle' };
  const useRegex = !!opts.regex;
  let re = null;
  if (useRegex) {
    try { re = new RegExp(query, opts.ignoreCase ? 'i' : ''); } catch (e) {
      return { ok: false, code: 'bad-regex', message: `invalid regular expression: ${e.message}` };
    }
  }
  // Search scope: the referenced block when the ref carries an L-range, the
  // whole source for a bare id. Always confined to one source.
  const found = findSource(cwd, parsed.id);
  if (!found.ok) return found;
  const allLines = found.text.split('\n');
  const start = Math.max(1, parsed.startLine == null ? 1 : parsed.startLine);
  const end = Math.min(allLines.length, parsed.endLine == null ? allLines.length : parsed.endLine);
  if (start > allLines.length) {
    return { ok: false, code: 'out-of-range', message: `reference starts at line ${start} but the source has ${allLines.length} lines` };
  }

  const ignoreCase = !!opts.ignoreCase;
  const hay = (s) => (ignoreCase ? s.toLowerCase() : s);
  const needleCmp = ignoreCase ? query.toLowerCase() : query;

  const lines = allLines;
  const matches = [];
  const limit = Number.isFinite(opts.limit) ? Math.max(1, Math.round(opts.limit)) : 50;
  for (let i = start - 1; i < Math.min(end, lines.length); i++) {
    const line = lines[i];
    const hit = re ? re.test(line) : hay(line).includes(needleCmp);
    if (hit) {
      matches.push({ line: i + 1, text: line });
      if (matches.length >= limit) break;
    }
  }
  return {
    ok: true,
    id: parsed.id,
    needle: query,
    startLine: start,
    endLine: Math.min(end, lines.length),
    matchCount: matches.length,
    truncatedByLimit: matches.length >= limit,
    matches,
  };
}

/**
 * Metadata about a reference: what it names, where the raw source lives, and
 * whether the block is fully recoverable. Never returns raw content, so it is
 * safe to log and ship in diagnostics.
 */
function inspect(cwd, ref) {
  const parsed = parseRef(ref);
  if (!parsed) {
    return { ok: false, code: 'bad-ref', message: `"${ref}" is not a slimout reference` };
  }
  const found = findSource(cwd, parsed.id);
  if (!found.ok) return found;
  const total = (found.meta.linesStored != null ? found.meta.linesStored : found.text.split('\n').length);
  const start = parsed.startLine == null ? 1 : parsed.startLine;
  const end = parsed.endLine == null ? total : Math.min(parsed.endLine, total);
  return {
    ok: true,
    id: found.id,
    sha256: found.sha256,
    sourcePath: found.path,
    label: found.meta.label || '',
    createdAt: found.meta.createdAt || null,
    bytes: found.meta.bytes != null ? found.meta.bytes : Buffer.byteLength(found.text, 'utf8'),
    linesStored: total,
    linesTotal: found.meta.linesTotal != null ? found.meta.linesTotal : total,
    truncated: !!found.meta.truncated,
    startLine: start,
    endLine: end,
    lineCount: Math.max(0, end - start + 1),
    recoverable: !(found.meta.truncated && end > total),
  };
}

/** List recorded sources (diagnostics). Metadata only, no content. */
function listSources(cwd) {
  let names = [];
  try {
    names = fs.readdirSync(sourcesDir(cwd)).filter((f) => f.endsWith('.json'));
  } catch { return []; }
  const out = [];
  for (const n of names) {
    try {
      const meta = JSON.parse(fs.readFileSync(path.join(sourcesDir(cwd), n), 'utf8'));
      out.push({
        id: meta.id,
        label: meta.label || '',
        createdAt: meta.createdAt || null,
        bytes: meta.bytes,
        linesTotal: meta.linesTotal,
        truncated: !!meta.truncated,
      });
    } catch { /* skip unreadable sidecar */ }
  }
  out.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  return out;
}

module.exports = {
  SOURCES_DIR,
  MAX_RAW_BYTES,
  REF_RE,
  hashText,
  sourceId,
  formatRef,
  omissionMarker,
  parseRef,
  extractRefs,
  sourcesDir,
  registerSource,
  findSource,
  expand,
  search,
  inspect,
  listSources,
};
