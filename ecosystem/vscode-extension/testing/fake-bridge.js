'use strict';

// A stand-in for Biclutch's stdio bridge, for the check tests. FAKE_BRIDGE_MODE
// picks how it behaves; the stderr lines and reply texts are the ones the real
// bridge writes (src/main/agent/stdio-bridge.js). FAKE_BRIDGE_LOG, when set,
// gets every message received, one JSON per line. FAKE_BRIDGE_AS_APP=1 makes it
// act like the Biclutch app, an Electron binary: started with
// ELECTRON_RUN_AS_NODE set (as editors' extension hosts are), Electron runs as
// plain Node and quits before any JSON-RPC.

const fs = require('fs');

const mode = process.env.FAKE_BRIDGE_MODE || 'connected';
const logFile = process.env.FAKE_BRIDGE_LOG;
const NOT_RUNNING = 'Biclutch is not running with "Browse with agents" turned on. Open Biclutch and choose Browse with agents.';
const TOKEN_REJECTED = 'Biclutch rejected the connection token.';
const NEEDS_UPDATE = 'Biclutch must be updated or restarted before it can connect. Update Biclutch, or quit and reopen it.';
const NOT_VERIFIED = 'The program on Biclutch\'s port did not prove it is Biclutch, so the connection token was not sent. Quit and reopen Biclutch.';

const NOT_RUNNING_DETAILS = {
  'agents-off': 'Browse with agents is off (mode is "browse").',
  'never-started': 'The settings file has no valid agents port: agents mode has not started yet.',
  'no-token': 'The settings file has no agents token yet.',
  'no-settings': 'No settings file at /nowhere/Biclutch/settings.json.',
  'bad-settings': 'The settings file is not valid JSON.',
  'unreadable-settings': 'Could not read the settings file: EISDIR: illegal operation on a directory, read',
  refused: 'Connection refused on 127.0.0.1:23456.',
  'no-server-file': 'No agent-server.json next to the settings file: Biclutch\'s agent server is not listening.',
  'server-gone': 'The Biclutch process in agent-server.json (pid 4242) is not running.',
  'server-port': 'agent-server.json names port 23457, but the settings file says 23456.',
  'server-bad-json': 'agent-server.json is not valid JSON.',
  'server-no-pid': 'agent-server.json has no valid pid.',
  'server-unreadable': 'Could not read agent-server.json: EACCES: permission denied, open \'/nowhere/Biclutch/agent-server.json\'',
  'not-running-plain': null,
};

function send(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function reply(msg) {
  if (msg.method === 'initialize') {
    if (mode in NOT_RUNNING_DETAILS) {
      const detail = NOT_RUNNING_DETAILS[mode];
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: NOT_RUNNING } });
      // The real bridge logs first, but the pipes may arrive in either order:
      // send the detail late so the check has to wait for it.
      if (detail) setTimeout(() => process.stderr.write(`initialize: ${detail}\n`), 150);
      return;
    }
    if (mode === 'token') {
      process.stderr.write('initialize: HTTP 401 from 127.0.0.1:23456.\n');
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: TOKEN_REJECTED } });
      return;
    }
    if (mode === 'needs-update') {
      process.stderr.write('initialize: HTTP 404 from /mcp-hello on 127.0.0.1:23456: a Biclutch from before the server check, or another program.\n');
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: NEEDS_UPDATE } });
      return;
    }
    if (mode === 'not-verified') {
      process.stderr.write('initialize: The proof from /mcp-hello on 127.0.0.1:23456 does not match the token in the settings file.\n');
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: NOT_VERIFIED } });
      return;
    }
    if (mode === 'other-error') {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'Biclutch did not answer within 120 s.' } });
      return;
    }
    if (mode === 'noise') process.stdout.write('this line is not JSON\n');
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: msg.params.protocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'biclutch', title: 'Biclutch', version: '1.2.3' },
      },
    });
    return;
  }
  if (msg.method === 'tools/list') {
    if (mode === 'no-tools') return;
    send({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'list_tabs' }, { name: 'snapshot' }, { name: 'click' }] } });
  }
}

if (process.env.FAKE_BRIDGE_AS_APP === '1' && process.env.ELECTRON_RUN_AS_NODE) {
  // What a packaged Electron app prints when it runs as Node.
  process.stderr.write(`${process.execPath}: bad option: --mcp-stdio\n`);
  process.exit(9);
}
if (mode === 'npm-404') {
  process.stderr.write('npm error code E404\nnpm error 404 Not Found - GET https://registry.npmjs.org/biclutch-mcp - Not found\n');
  process.exit(1);
}
if (mode === 'exit') process.exit(3);
if (mode === 'sandbox-abort') {
  // Chromium's line when its sandbox cannot start (seen with the app on Linux
  // without user namespaces and with a chrome-sandbox that is not SUID root).
  process.stderr.write('[3977014:1211/025058.645472:FATAL:sandbox/linux/suid/client/setuid_sandbox_host.cc:166] The SUID sandbox helper binary was found, but is not configured correctly. Rather than run without sandboxing I\'m aborting now. You need to make sure that /opt/Biclutch/chrome-sandbox is owned by root and has mode 4755.\n');
  process.exit(1);
}
// Never answers and ignores the end of stdin, so the check has to kill it.
if (mode === 'hang') setInterval(() => {}, 1000);

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (text) => {
  buffer += text;
  let nl;
  while ((nl = buffer.indexOf('\n')) !== -1) {
    const line = buffer.slice(0, nl);
    buffer = buffer.slice(nl + 1);
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (logFile) fs.appendFileSync(logFile, `${JSON.stringify(msg)}\n`);
    if (mode !== 'hang' && Object.prototype.hasOwnProperty.call(msg, 'id')) reply(msg);
  }
});
process.stdin.on('end', () => {
  if (mode !== 'hang') setTimeout(() => process.exit(0), 200);
});
