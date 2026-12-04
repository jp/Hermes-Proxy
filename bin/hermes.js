#!/usr/bin/env node
// Command-line client for Hermes Proxy. The implementation is electron/src/cli.ts.
const path = require('path');

// A shell set up with "hermes env" has NODE_USE_ENV_PROXY=1, and Node then prints an "experimental"
// warning each time it starts. This client talks to a local socket, not through the proxy: keep that
// one warning out of its output, which agents read.
const warningListeners = process.listeners('warning');
process.removeAllListeners('warning');
process.on('warning', (warning) => {
  if (warning && warning.code === 'UNDICI-EHPA') return;
  for (const listener of warningListeners) listener.call(process, warning);
});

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
