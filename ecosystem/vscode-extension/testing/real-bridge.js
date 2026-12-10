'use strict';

// Runs the app's real stdio bridge (src/main/agent/stdio-bridge.js in this
// repository) on stdin and stdout, with the settings file named by
// BICLUTCH_SETTINGS, the way `biclutch-mcp` does. For tests and the host smoke
// script only; the published extension starts `npx -y biclutch-mcp`.

const path = require('path');

const BRIDGE = path.join(__dirname, '..', '..', '..', 'src', 'main', 'agent', 'stdio-bridge.js');

const { runStdioBridge } = require(BRIDGE);

// Lets the host smoke script see which folder the editor started it in.
process.stderr.write(`real-bridge: started in ${process.cwd()}\n`);
// And whether the extension host's ELECTRON_RUN_AS_NODE got through, which
// would make the Biclutch app (Electron) start as plain Node.
if (process.env.ELECTRON_RUN_AS_NODE) process.stderr.write('real-bridge: ELECTRON_RUN_AS_NODE is set\n');

runStdioBridge({
  settingsFile: process.env.BICLUTCH_SETTINGS,
  input: process.stdin,
  output: process.stdout,
  errorLog: process.stderr,
}).then(() => {
  process.stdout.write('', () => process.exit(0));
}, (err) => {
  process.stderr.write(`${(err && err.stack) || err}\n`);
  process.exit(1);
});
