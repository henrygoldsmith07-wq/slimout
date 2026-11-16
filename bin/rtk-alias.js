#!/usr/bin/env node
'use strict';

// Deprecated compatibility alias: `rtk ...` -> slimout.
//
// The project renamed from rtk to slimout to escape the well-known `rtk`
// binary collision (Rust Token Killer / Rust Type Kit). This shim keeps
// existing scripts and agent hooks working through one release window while
// telling every caller the new name.
//
// NOTE for users with Rust Token Killer's `rtk` also installed: whichever
// binary is FIRST ON PATH wins. Prefer calling `slimout` directly and remove
// this alias once your scripts are migrated.

const { main } = require('../src/cli');

if (process.env.SLIMOUT_QUIET_ALIAS == null) {
  // Never echo the wrapped command line here: it routinely carries tokens in
  // flags, and an agent reads stderr too. The deprecation notice does not need
  // the arguments to be useful.
  process.stderr.write(
    '[deprecated] "rtk" is now "slimout" - this alias will be removed in a future release.\n'
  );
}

main(process.argv.slice(2)).catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
