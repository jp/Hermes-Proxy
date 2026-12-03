#!/usr/bin/env node
// Command-line client for Hermes Proxy. The implementation is electron/src/cli.ts.
const path = require('path');

const cliPath = path.join(__dirname, '..', 'electron', 'dist', 'electron', 'src', 'cli.js');
let cli;
try {
  cli = require(cliPath);
} catch (err) {
  if (err && err.code === 'MODULE_NOT_FOUND' && String(err.message).includes(cliPath)) {
    process.stderr.write('hermes: not built yet. Run "npm run electron:build" in the Hermes Proxy folder.\n');
    process.exit(1);
  }
  throw err;
}
cli.main();
