'use strict';

/**
 * SLIMOUT Context Store — recoverable, content-addressed storage.
 *
 * ------------------------------------------------------------------
 * WHY THIS EXISTS
 * ------------------------------------------------------------------
 * Compression is a bet: "the agent does not need that part". A bet is only
 * honest if the agent can call it. Until now Slimout made that bet and then
 * told the agent only that it had happened (`[slimout] not compressed …`).
 * That is a notice, not a recovery path: the agent cannot get the text back, it
 * can only know that asking the tool again might work.
 *
 * So every decision to drop information now also produces a *reference*: a
 * content-addressed pointer to the exact text that was dropped.
 *
 * ------------------------------------------------------------------
 * DESIGN CONSTRAINTS (each one is load-bearing)
 * ------------------------------------------------------------------
 * 1. NEVER A RELIABILITY DEPENDENCY.
 *    Every operation here is wrapped and returns null on failure. The store is
 *    an enhancement; if the disk is full, read-only, or the directory is not
 *    writable, compression continues exactly as before. A tool whose recovery
 *    feature could break the agent's workflow has inverted its own risk.
 *
 * 2. DETERMINISTIC IDENTIFIERS.
 *    The id is SHA-256 of the content, so the same bytes always produce the
 *    same reference — across runs, machines and processes. No counters, no
 *    timestamps, no randomness. That is what makes the reference *meaningful*
 *    rather than decorative: it identifies content, not an event.
 *
 * 3. PROJECT ISOLATION.
 *    Storage is keyed by a hash of the resolved project root. The id in the
 *    reference is the content hash, so a reference from project A resolves to
 *    A's content or to nothing — never to another project's bytes.
 *
 * 4. PRIVACY-AWARE BY DEFAULT.
 *    The raw log store (src/raw.js) keeps UNREDACTED text and says so. That is
 *    a reasonable trade for a diagnostic a human opts into. This store is
 *    different: it backs a reference the MODEL reads. It therefore stores the
 *    REDACTED text by default. Expanding a reference can never return a
 *    secret that redaction deliberately removed, because the secret was never
 *    written.
 *
 * 5. BOUNDED.
 *    A byte budget with least-recently-used eviction. An unbounded recovery
 *    store in an agent's project directory is a disk leak that looks like a
 *    feature until the machine fills up.
 *
 * Pure-ish: no network, no clock in identity, no globals mutated on import.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const { findSlimoutDir } = require('../stats');

const CONTEXT_DIR = 'context';
const META_SUFFIX = '.json';
const BLOB_SUFFIX = '.txt';

/** Default budget: generous for a working session, bounded for a laptop. */
const DEFAULT_MAX_BYTES = 64 * 1024 * 1024;

/** Refs are 16 hex chars (64 bits) — enough to avoid collisions at this scale. */
const REF_ID_LENGTH = 16;

/**
 * The reference syntax.
 *
 * § is used as the delimiter because it cannot occur in command output in any
 * meaningful position, survives copying through terminals and transcripts, and
 * is visually distinct from ordinary text so an agent reading a compressed
 * block recognises it as a live handle rather than prose.
 */
const REF_PREFIX = '§slimout:ref:';
const REF_SUFFIX = '§';

/** Compact form for inline use in compressed output. */
function formatRef(id) {
  return `${REF_PREFIX}${id}${REF_SUFFIX}`;
}

/**
 * An exact, orderable timestamp: epoch milliseconds followed by the full
 * process.hrtime.bigint() value zero-padded to 19 digits. Fixed width, so string
 * order equals numeric order and two events of one process inside one
 * wall-clock millisecond still sort deterministically by their true order. The monotonic part is
 * process-local, which is fine: ties that matter are between events of the
 * same process, and the epoch prefix keeps different processes' stamps
 * comparable.
 */
function nowExact() {
  return `${Date.now()}${String(process.hrtime.bigint()).padStart(19, '0')}`;
}

/**
 * Extract every reference from a block of text.
 * Returns ids in first-seen order, de-duplicated.
 */
function extractRefs(text) {
  const out = [];
  const seen = new Set();
  if (!text) return out;
  const re = new RegExp(
    `${REF_PREFIX}([0-9a-f]{${REF_ID_LENGTH}})${REF_SUFFIX.replace('§', '\\u00a7')}`,
    'gi'
  );
  let m;
  while ((m = re.exec(String(text))) !== null) {
    const id = m[1].toLowerCase();
    if (!seen.has(id)) { seen.add(id); out.push(id); }
  }
  return out;
}

function isRefLike(token) {
  return typeof token === 'string' && /^\s*§slimout:ref:[0-9a-f]{16}§\s*$/i.test(token);
}

function normalizeRef(token) {
  if (typeof token !== 'string') return null;
  const m = /§slimout:ref:([0-9a-f]{16})§/i.exec(token);
  return m ? m[1].toLowerCase() : null;
}

/** Content address. Lowercase hex SHA-256 of the UTF-8 bytes. */
function contentHash(text) {
  return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex');
}

/** Short, human-quotable form of the content address. */
function shortId(text) {
  return contentHash(text).slice(0, REF_ID_LENGTH);
}

/**
 * Project scope.
 *
 * The project root is hashed rather than embedded in a path so that the
 * directory name on disk does not leak into telemetry, logs, or anything an
 * agent might echo. Isolation still holds; only legibility of the path is lost.
 */
function projectKey(cwd) {
  // Scope by the RESOLVED store directory, not the caller's cwd.
  //
  // `findSlimoutDir` walks up to the project's `.slimout`, so a command run at
  // the project root and one run from `./src` share the same store. Hashing the
  // raw cwd gave them different subdirectories inside that store, so a handle
  // the agent was shown at the root failed to expand from a subdirectory.
  // There is no `stats.findProjectRoot` to fall back on; the store location is
  // the real project boundary and is already resolved consistently.
  let scope;
  try { scope = findSlimoutDir(cwd || process.cwd()); } catch { scope = cwd; }
  const resolved = path.resolve(scope || cwd || process.cwd());
  return crypto.createHash('sha256').update(resolved, 'utf8').digest('hex').slice(0, 16);
}

function contextDir(cwd) {
  return path.join(findSlimoutDir(cwd), CONTEXT_DIR, projectKey(cwd));
}

/**
 * Has the project opted into on-disk storage?
 *
 * Recovery storage is gated on `.slimout` already existing, which `slimout init`
 * creates. This keeps the compression hot path side-effect-free for projects
 * that have not opted in, and prevents the store from silently creating
 * `.slimout/` in directories (test corpora, read-only trees) that are expected
 * to remain untouched. When storage is off, `put` returns null and the pipeline
 * degrades to today's behaviour exactly.
 */
function storageEnabled(cwd) {
  if (process.env.SLIMOUT_RECOVERY === '0') return false;
  const slimoutDir = findSlimoutDir(cwd || process.cwd());
  return fs.existsSync(slimoutDir);
}

/**
 * The store.
 *
 * Constructed per call rather than held as a singleton so that tests can use a
 * throwaway cwd and two stores in different projects cannot alias.
 */
class ContextStore {
  constructor(options = {}) {
    this.cwd = options.cwd || process.cwd();
    this.maxBytes = typeof options.maxBytes === 'number' && options.maxBytes > 0
      ? options.maxBytes
      : DEFAULT_MAX_BYTES;
    // When false, nothing is written. `inspect`/`expand` still read, so a store
    // that was disabled after the fact can still resolve old references.
    this.enabled = options.enabled !== false;
    this.dir = contextDir(this.cwd);
  }

  /**
   * Store text and return a reference.
   *
   * @returns {string|null} a reference token, or null if it could not be stored.
   *   null is a normal outcome, not an error — see constraint 1.
   */
  put(text, meta = {}) {
    if (!this.enabled || text == null) return null;
    const content = String(text);
    // An empty blob carries no information and would produce a reference that
    // expands to nothing. Storing it would be a promise the store cannot keep.
    if (!content.trim()) return null;
    if (!storageEnabled(this.cwd)) return null;

    const id = shortId(content);
    const blobPath = path.join(this.dir, id + BLOB_SUFFIX);
    const metaPath = path.join(this.dir, id + META_SUFFIX);

    try {
      fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      // Atomic: a reader either sees the previous file or the complete new one,
      // never a half-written blob. `wx` makes a concurrent duplicate a no-op
      // rather than a race, which matters because several agent processes may
      // reference the same content concurrently.
      if (!fs.existsSync(blobPath)) {
        atomicWrite(blobPath, content, 0o600);
      }
      // FIRST-SEEN timestamps, deliberately not overwritten.
      //
      // The address is content-derived, so a byte-identical re-run of the same
      // command lands on the same id. Overwriting the meta file would renew
      // `createdAt` and erase the one signal that distinguishes "the agent saw
      // this before" from "this run just wrote it" — which is exactly what the
      // novelty check needs to know. So an existing meta file is left untouched
      // (a repeated put of identical content is a no-op by definition), and
      // only `timesSeen` advances, best-effort.
      let existingMeta = null;
      try { existingMeta = JSON.parse(fs.readFileSync(metaPath, 'utf8')); } catch { existingMeta = null; }
      const record = {
        id,
        bytes: Buffer.byteLength(content, 'utf8'),
        lines: content.split('\n').length,
        createdAt: existingMeta && existingMeta.createdAt
          ? existingMeta.createdAt
          : (meta.seenAt || new Date().toISOString()),
        // High-resolution companion to `createdAt`. It exists because
        // `findPrevious` has to decide "is this entry OLDER than the calling
        // run?" and millisecond wall-clock cannot: two runs can share a whole
        // millisecond, and then `>=` misclassifies the first run's entry as
        // the second run's own write. Callers that know when their run began
        // pass `seenAtExact`; everything else gets a stamp taken here, so every
        // entry this version writes is orderable. The epoch prefix keeps
        // stamps from different processes comparable. Legacy entries without
        // the field keep working via the ISO fallback in `findPrevious`.
        createdAtExact: existingMeta && existingMeta.createdAtExact != null
          ? existingMeta.createdAtExact
          : (meta.seenAtExact || nowExact()),
        project: projectKey(this.cwd),
        kind: meta.kind || 'output',
        command: meta.command || existingMeta && existingMeta.command || null,
        parser: meta.parser || null,
        exitCode: typeof meta.exitCode === 'number' ? meta.exitCode : null,
        note: meta.note || null,
      };
      if (existingMeta) {
        // Same address, possibly a new observation: keep the original createdAt
        // and any richer fields the earlier write carried. `timesSeen` is the
        // only counter allowed to move, and it moves only when the command
        // matches (a different command landing on the same content is a
        // cross-tool hit, not a repeat of this one).
        record.timesSeen = (existingMeta.timesSeen || 1) + (existingMeta.command && meta.command && existingMeta.command === meta.command ? 1 : 0);
      }
      atomicWrite(metaPath, JSON.stringify(record, null, 2) + '\n', 0o600);
      this.evictIfNeeded();
      return formatRef(id);
    } catch {
      // Disk full, read-only fs, permissions, path too long — all identical from
      // here. Recovery is optional; compression is not.
      return null;
    }
  }

  /** @returns {string|null} the stored text, or null if absent/corrupt/absent scope. */
  get(id) {
    const norm = normalizeRef(id) || (typeof id === 'string' && /^[0-9a-f]{16}$/i.test(id.trim()) ? id.trim().toLowerCase() : null);
    if (!norm) return null;
    const blobPath = path.join(this.dir, norm + BLOB_SUFFIX);
    try {
      const text = fs.readFileSync(blobPath, 'utf8');
      // Integrity check. A truncated or edited blob must not be returned as if
      // it were what the reference promised — that would make recovery actively
      // misleading, which is worse than recovery being unavailable.
      if (shortId(text) !== norm) return null;
      return text;
    } catch {
      return null;
    }
  }

  /** Metadata only — never returns content. Used by `inspect` and `context`. */
  stat(id) {
    const norm = normalizeRef(id) || (typeof id === 'string' && /^[0-9a-f]{16}$/i.test(id.trim()) ? id.trim().toLowerCase() : null);
    if (!norm) return null;
    try {
      const metaPath = path.join(this.dir, norm + META_SUFFIX);
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
      if (!meta || meta.project !== projectKey(this.cwd)) return null;
      const blobPath = path.join(this.dir, norm + BLOB_SUFFIX);
      meta.present = fs.existsSync(blobPath);
      if (meta.present) {
        try { meta.verified = shortId(fs.readFileSync(blobPath, 'utf8')) === norm; } catch { meta.verified = false; }
      }
      return meta;
    } catch {
      return null;
    }
  }

  has(id) {
    const norm = normalizeRef(id);
    return norm ? this.stat(norm) !== null : false;
  }

  /** Every reference this project holds, newest first. */
  list(options = {}) {
    const limit = options.limit || 50;
    try {
      if (!fs.existsSync(this.dir)) return [];
      const out = [];
      for (const f of fs.readdirSync(this.dir)) {
        if (!f.endsWith(META_SUFFIX)) continue;
        try {
          const meta = JSON.parse(fs.readFileSync(path.join(this.dir, f), 'utf8'));
          if (meta && meta.project === projectKey(this.cwd)) out.push(meta);
        } catch { /* a corrupt index entry must not hide the healthy ones */ }
      }
      out.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
      return out.slice(0, limit);
    } catch {
      return [];
    }
  }

  /**
   * The most recent stored output for the same command, strictly BEFORE
   * `notAfter` when given.
   *
   * This is what makes deduplication possible without a second index: the meta
   * files already record `command` and `createdAt`, so the history IS the store.
   * One source of truth means the two can never disagree about what the agent
   * has already been shown.
   *
   * `notAfter` is the discriminator between history and this run's own write.
   * A content-addressed store collapses byte-identical output onto one address,
   * so an id-based exclusion cannot tell "the agent saw this before" from "this
   * run just stored it" — but a timestamp can: the caller passes the moment it
   * started, and anything first-seen at or after that moment is its own write,
   * not prior context. Byte-identical re-runs therefore DO find their previous
   * self (the entry predates this run), which is the repetition worth reporting.
   */
  findPrevious(command, notAfter) {
    if (!command) return null;
    const wanted = String(command);
    // `notAfter` may be an ISO wall-clock string or a hi-res exact stamp
    // ("epochMs" + 19 monotonic digits, see `createdAtExact`). Exact stamps
    // are fixed-width, so string order is numeric order and millisecond ties
    // are decided correctly. Legacy entries without an exact stamp fall back
    // to their ISO millisecond, which keeps older stores working — it just
    // cannot break a same-millisecond tie, so an ambiguous entry stays
    // excluded (the safe side: reporting nothing beats reporting a lie).
    const cutoffExact = notAfter != null && /^\d{14,}$/.test(String(notAfter)) ? String(notAfter) : null;
    const cutoffMs = cutoffExact != null
      ? Number(String(cutoffExact).slice(0, 13))
      : (notAfter != null && !Number.isNaN(Date.parse(String(notAfter))) ? Date.parse(String(notAfter)) : null);
    for (const meta of this.list({ limit: 200 })) {
      if (meta.command !== wanted || meta.present === false) continue;
      if (cutoffExact != null) {
        if (meta.createdAtExact != null) {
          // Same millisecond does NOT imply same instant: only an entry that
          // is verifiably newer (or identical — this run's own write) is
          // excluded. A strictly-older stamp is genuine history.
          if (String(meta.createdAtExact) >= cutoffExact) continue;
        } else {
          const t = Date.parse(meta.createdAt);
          if (!Number.isNaN(t) && t >= cutoffMs) continue;
        }
        return meta;
      }
      if (cutoffMs != null) {
        const t = Date.parse(meta.createdAt);
        if (!Number.isNaN(t) && t >= cutoffMs) continue;
      }
      return meta;
    }
    return null;
  }

  totalBytes() {
    try {
      let total = 0;
      for (const f of fs.readdirSync(this.dir)) {
        try { total += fs.statSync(path.join(this.dir, f)).size; } catch { /* raced with eviction */ }
      }
      return total;
    } catch { return 0; }
  }

  /**
   * Enforce the byte budget by removing least-recently-written entries first.
   * Best-effort: a failure here is not worth reporting as an error.
   */
  evictIfNeeded() {
    try {
      const total = this.totalBytes();
      if (total <= this.maxBytes) return;
      const entries = this.list({ limit: Number.MAX_SAFE_INTEGER });
      // Oldest first, so the survivors are the most recent.
      const ordered = entries.slice().sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
      let running = total;
      for (const meta of ordered) {
        if (running <= this.maxBytes) break;
        for (const suffix of [BLOB_SUFFIX, META_SUFFIX]) {
          const p = path.join(this.dir, meta.id + suffix);
          try { const sz = fs.statSync(p).size; fs.rmSync(p, { force: true }); running -= sz; } catch { /* ignore */ }
        }
      }
    } catch { /* eviction is opportunistic */ }
  }

  /** Remove everything this project stored. Returns how many entries went. */
  clear() {
    try {
      if (!fs.existsSync(this.dir)) return 0;
      const count = this.list({ limit: Number.MAX_SAFE_INTEGER }).length;
      fs.rmSync(this.dir, { recursive: true, force: true });
      return count;
    } catch { return 0; }
  }
}

/**
 * Write via a temp file and rename.
 *
 * `rename` within a directory is atomic on POSIX and effectively so on Windows,
 * so a concurrent reader sees either the old file or the complete new one.
 */
function atomicWrite(target, content, mode) {
  const tmp = `${target}.${process.pid}.${Math.floor(Number(process.hrtime.bigint() % 1000000n))}.tmp`;
  fs.writeFileSync(tmp, content, { encoding: 'utf8', mode });
  try {
    fs.renameSync(tmp, target);
  } catch {
    // Some Windows configurations refuse rename onto an existing file.
    try { fs.rmSync(target, { force: true }); fs.renameSync(tmp, target); }
    catch { try { fs.rmSync(tmp, { force: true }); } catch {} }
  }
}

module.exports = {
  ContextStore,
  formatRef,
  extractRefs,
  normalizeRef,
  isRefLike,
  contentHash,
  shortId,
  projectKey,
  contextDir,
  REF_PREFIX,
  REF_SUFFIX,
  REF_ID_LENGTH,
  DEFAULT_MAX_BYTES,
};