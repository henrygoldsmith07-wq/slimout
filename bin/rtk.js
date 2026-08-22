#!/usr/bin/env node
'use strict';

if (process.argv[2] === 'mcp') {
  require('../mcp/server').start();
  return;
}

require('../src/cli').main(process.argv.slice(2));
