'use strict';

// CLI wrapper around src/evidence-freshness.js used by `npm run fresh`.
// Exits non-zero when production-critical evidence is stale, missing, or could
// not be attributed to a commit. Pass --strict (default) for release mode.

const freshness = require('../src/evidence-freshness');

const strict = !process.argv.includes('--no-strict');
const result = freshness.checkEvidenceFreshness({ strict });
process.stdout.write(freshness.formatFreshnessReport(result) + '\n');
if (!result.ok) {
  process.stderr.write(
    'evidence freshness gate FAILED.\n' +
    'Regenerate commit-stamped artifacts before releasing:\n' +
    '  npm run benchmark:evidence && git add benchmark/evidence.json benchmark/evidence.md\n',
  );
  process.exit(1);
}
