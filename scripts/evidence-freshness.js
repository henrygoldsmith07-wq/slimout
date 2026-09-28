#!/usr/bin/env node
'use strict';

/**
 * Evidence freshness gate.
 *
 * Exits 0 when every release-critical artifact was generated from the current
 * commit, 1 otherwise. Intended for CI so a release cannot quietly ship
 * benchmark claims measured on materially different code.
 *
 *   node scripts/evidence-freshness.js            # report
 *   node scripts/evidence-freshness.js --strict   # also fail on non-critical staleness
 *   node scripts/evidence-freshness.js --json
 */

const { checkEvidenceFreshness, formatFreshnessReport } = require('../src/evidence-freshness');

const args = process.argv.slice(2);
const asJson = args.includes('--json');
const strict = args.includes('--strict');
const onlyIdx = args.findIndex((a) => a === '--only');
const only = onlyIdx !== -1 ? args[onlyIdx + 1] : null;

const result = checkEvidenceFreshness(only ? { only } : {});

// In --strict mode every stale artifact is release-blocking, not just the
// critical ones; useful locally before cutting a release.
const ok = strict ? result.stale.length === 0 : result.ok;

if (asJson) {
  console.log(JSON.stringify({ ...result, ok }, null, 2));
} else {
  console.log(formatFreshnessReport(result));
  if (strict && !ok) console.log('  (--strict: non-critical staleness is also blocking)');
}
process.exit(ok ? 0 : 1);
