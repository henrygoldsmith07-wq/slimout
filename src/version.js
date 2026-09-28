'use strict';

/**
 * Canonical version source.
 *
 * The CLI used to carry a hand-maintained `const VERSION = '0.3.0'` while
 * package.json said 0.4.0, so `slimout --version` disagreed with the MCP
 * `slimout_version` tool and with the published package. package.json is the
 * single source of truth; this module wraps it so every caller agrees.
 */

const pkg = require('../package.json');

const VERSION = pkg.version;

module.exports = { VERSION };
