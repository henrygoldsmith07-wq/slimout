'use strict';

const fs = require('fs');
const path = require('path');
const { findSlimoutDir } = require('./stats');

const RAW_DIR = 'raw';
const MAX_RAW_BYTES = 1024 * 1024 * 5; // 5MB per invocation cap
let rawSequence = 0;

function rawDir(cwd) {
  const dir = path.join(findSlimoutDir(cwd), RAW_DIR);
  return dir;
}

function writeRaw(cwd, label, output) {
  try {
    const dir = rawDir(cwd);
    // Raw logs are intentionally unredacted and may contain credentials.
    // New directories/files are private on POSIX; Windows applies its ACLs.
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const safe = String(label).replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 40) || 'cmd';
    const seq = String(rawSequence++).padStart(6, '0');
    const file = path.join(dir, `${stamp}__${process.pid}-${seq}__${safe}.log`);

    const text = String(output == null ? '' : output);
    const raw = Buffer.from(text, 'utf8');
    let toWrite;
    if (raw.length > MAX_RAW_BYTES) {
      // Cap by BYTES (the constant's contract), not JS UTF-16 characters.
      toWrite = raw.subarray(0, MAX_RAW_BYTES).toString('utf8') + '\n… [truncated raw log]\n';
    } else {
      toWrite = text;
    }

    fs.writeFileSync(file, toWrite, { encoding: 'utf8', mode: 0o600 });
    return { path: file, bytes: Buffer.byteLength(toWrite, 'utf8') };
  } catch {
    return null;
  }
}

function latestRaw(cwd) {
  try {
    const dir = rawDir(cwd);
    if (!fs.existsSync(dir)) return null;
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.log')).sort();
    return files.length ? path.join(dir, files[files.length - 1]) : null;
  } catch {
    return null;
  }
}

module.exports = { rawDir, writeRaw, latestRaw, MAX_RAW_BYTES };
