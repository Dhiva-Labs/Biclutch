#!/usr/bin/env node
'use strict';

// Runs the extension in a real, installed VS Code and checks it end to end:
// VS Code takes the MCP server from the extension's provider, starts it, lists
// its tools and calls one, and "Biclutch: Check connection" reports success.
//
// Nothing of the person's own setup is used or touched: VS Code gets a fresh
// HOME, user-data and extensions folder under the repository's .tmp, Biclutch
// is a stand-in (the app's real MCP server class with two fake tools), and the
// server command is the app's real stdio bridge run by this Node.
//
//   node ecosystem/vscode-extension/scripts/host-smoke.js [path/to/code-electron-binary]
//
// Exits 0 when every check passed. Needs a display. Another VS Code-based
// editor's binary (Cursor, Antigravity, VSCodium) works too: then the checks
// are that the extension activates with the API that editor offers, that both
// commands work, and the MCP steps are reported for information only, since
// those editors' own agents decide whether they use the server.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

const EXT_DIR = path.join(__dirname, '..');
const REPO = path.join(EXT_DIR, '..', '..');
const { McpServer } = require(path.join(REPO, 'src', 'main', 'agent', 'mcp-server.js'));

function findCode() {
  const candidates = process.platform === 'darwin'
    ? ['/Applications/Visual Studio Code.app/Contents/MacOS/Electron', '/Applications/Visual Studio Code.app/Contents/MacOS/Code']
    : process.platform === 'win32'
      ? [path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Microsoft VS Code', 'Code.exe')]
      : ['/usr/share/code/code', '/opt/visual-studio-code/code', '/snap/code/current/usr/share/code/code'];
  return candidates.find((file) => fs.existsSync(file));
}

async function main() {
  const codeBinary = process.argv[2] || findCode();
  if (!codeBinary) throw new Error('VS Code not found; pass the path to its Electron binary.');

  // The editor's name, from product.json next to the binary (Linux and Windows layouts).
  let product = {};
  for (const candidate of [path.join(path.dirname(codeBinary), 'resources', 'app', 'product.json'),
    path.join(path.dirname(codeBinary), '..', 'Resources', 'app', 'product.json')]) {
    if (fs.existsSync(candidate)) {
      product = JSON.parse(fs.readFileSync(candidate, 'utf8'));
      break;
    }
  }
  const editor = product.nameShort || 'Code';
  const isVsCode = /^(Code|Code - OSS|VSCodium)$/.test(editor);
  const expectedApi = editor === 'Cursor' ? 'cursor' : 'vscode';

  const runDir = fs.mkdtempSync(path.join(REPO, '.tmp', 'vsext-host-'));
  const home = path.join(runDir, 'home');
  const userData = path.join(runDir, 'user-data');
  const extensions = path.join(runDir, 'extensions');
  const outFile = path.join(runDir, 'out.json');
  // A folder to open, so editors show their normal editor window (Cursor
  // opens its Agents Window, without extensions, for an empty start).
  const workspace = path.join(runDir, 'workspace');
  for (const dir of [home, path.join(userData, 'User'), extensions, workspace]) fs.mkdirSync(dir, { recursive: true });

  // Stand-in Biclutch in Browse with agents mode.
  const token = crypto.randomBytes(32).toString('hex');
  const calls = [];
  const server = new McpServer({
    port: 0,
    getToken: () => token,
    serverInfo: { name: 'biclutch', title: 'Biclutch', version: '0.0.0-host-smoke' },
    onCall: (name) => calls.push(name),
    tools: [
      {
        name: 'list_tabs',
        description: 'List the tabs the person handed over.',
        inputSchema: { type: 'object', properties: {} },
        annotations: { readOnlyHint: true },
        handler: async () => ({ content: [{ type: 'text', text: 'Tab 7: Example Domain (shared)' }] }),
      },
      {
        name: 'snapshot',
        description: 'Snapshot a tab.',
        inputSchema: { type: 'object', properties: { tabId: { type: 'number' } }, required: ['tabId'] },
        annotations: { readOnlyHint: true },
        handler: async () => ({ content: [{ type: 'text', text: 'Page: Example Domain' }] }),
      },
    ],
  });
  const { port } = await server.start();
  const settingsFile = path.join(runDir, 'biclutch-profile', 'settings.json');
  fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
  fs.writeFileSync(settingsFile, JSON.stringify({ mode: 'agents', agents: { port, token } }), { mode: 0o600 });
  // As a Biclutch whose MCP server is listening writes it: the bridge sends
  // the token only when this names a live process (this one) and the port.
  fs.writeFileSync(path.join(path.dirname(settingsFile), 'agent-server.json'),
    JSON.stringify({ pid: process.pid, port, startedAt: Date.now() }), { mode: 0o600 });

  fs.writeFileSync(path.join(userData, 'User', 'settings.json'), JSON.stringify({
    'biclutch.command': process.execPath,
    'biclutch.args': [path.join(EXT_DIR, 'testing', 'real-bridge.js')],
    'biclutch.settingsFile': settingsFile,
    'security.workspace.trust.enabled': false,
    'telemetry.telemetryLevel': 'off',
    'update.mode': 'none',
    'extensions.autoCheckUpdates': false,
    'extensions.autoUpdate': false,
    'workbench.startupEditor': 'none',
  }, null, 2));

  const env = {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_DATA_HOME: path.join(home, '.local', 'share'),
    XDG_CACHE_HOME: path.join(home, '.cache'),
    TMPDIR: path.join(runDir, 'tmp'),
    BICLUTCH_HOST_OUT: outFile,
  };
  fs.mkdirSync(env.TMPDIR, { recursive: true });
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.VSCODE_IPC_HOOK_CLI;

  const args = [
    `--extensionDevelopmentPath=${EXT_DIR}`,
    `--extensionTestsPath=${path.join(EXT_DIR, 'testing', 'host-suite.js')}`,
    `--user-data-dir=${userData}`,
    `--extensions-dir=${extensions}`,
    '--disable-workspace-trust',
    '--skip-welcome',
    '--skip-release-notes',
    '--disable-gpu',
    '--password-store=basic',
    '--new-window',
    workspace,
  ];
  if (process.platform === 'linux') args.push('--no-sandbox');

  console.log(`Editor: ${editor} ${product.version || ''} (${codeBinary})`);
  console.log(`Run folder: ${runDir}`);
  const child = spawn(codeBinary, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
  const logFile = fs.createWriteStream(path.join(runDir, 'code.log'));
  child.stdout.pipe(logFile);
  child.stderr.pipe(logFile);
  const exitCode = await new Promise((resolve) => {
    const timer = setTimeout(() => {
      console.log('VS Code did not finish in 240 s; killing it.');
      child.kill('SIGKILL');
    }, 240000);
    child.on('exit', (code, signal) => {
      clearTimeout(timer);
      resolve(code === null ? signal : code);
    });
  });
  await server.stop();

  const out = fs.existsSync(outFile) ? JSON.parse(fs.readFileSync(outFile, 'utf8')) : null;
  console.log(`VS Code exited with ${exitCode}.`);
  if (!out) throw new Error('The extension host wrote no result (see code.log in the run folder).');
  console.log(JSON.stringify(out, null, 2));
  console.log(`Fake Biclutch saw tool calls: ${JSON.stringify(calls)}`);

  // VS Code logs the server's stderr: real-bridge.js says where it started.
  const serverLogs = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/^mcpServer\..*biclutch.*\.log$/i.test(entry.name)) serverLogs.push(fs.readFileSync(full, 'utf8'));
    }
  };
  walk(path.join(userData, 'logs'));
  const serverLog = serverLogs.join('\n');
  console.log(`MCP server log:\n${serverLog.split('\n').slice(0, 15).join('\n')}`);

  const s = out.steps;
  // [name, passed, required]
  const checks = [
    [`extension activated with the ${expectedApi} API`, s.activate && s.activate.ok && s.activate.value.exports && s.activate.value.exports.api === expectedApi, true],
    ['both commands registered', s.commands && s.commands.ok && ['biclutch.checkConnection', 'biclutch.showSetupHelp'].every((c) => s.commands.value.includes(c)), true],
    ['Check connection: connected with 2 tools', s.checkConnection && s.checkConnection.ok && s.checkConnection.value.kind === 'connected' && s.checkConnection.value.toolCount === 2, true],
    ['setup help opened', s.showSetupHelp && s.showSetupHelp.ok, true],
    [`Check connection kept the extension host's ELECTRON_RUN_AS_NODE (${out.hostRunAsNode}) from the bridge`, s.checkConnection && s.checkConnection.ok && Array.isArray(s.checkConnection.value.stderr) && !s.checkConnection.value.stderr.some((l) => l.includes('ELECTRON_RUN_AS_NODE is set')), true],
    [`${editor} started the provided server and lists its tools`, s.tools && s.tools.ok && s.tools.value.matching.length >= 2, isVsCode],
    ['the server ran in the extension folder (cwd), not the open workspace', serverLog.includes(`real-bridge: started in ${EXT_DIR}`), isVsCode],
    ['the token is not in the MCP server log', serverLog !== '' && !serverLog.includes(token), isVsCode],
    [`${editor} kept ELECTRON_RUN_AS_NODE from the server`, serverLog.includes('real-bridge: started in') && !serverLog.includes('ELECTRON_RUN_AS_NODE is set'), isVsCode],
    [`a tool call went through ${editor}, the bridge and Biclutch`, s.invokeTool && s.invokeTool.ok && s.invokeTool.value.join('\n').includes('Tab 7') && calls.includes('list_tabs'), isVsCode],
  ];
  let failed = 0;
  for (const [name, ok, required] of checks) {
    console.log(`${ok ? 'PASS' : required ? 'FAIL' : 'INFO: no'}  ${name}`);
    if (!ok && required) failed += 1;
  }
  if (!failed) fs.rmSync(runDir, { recursive: true, force: true });
  process.exitCode = failed ? 1 : 0;
}

main().catch((err) => {
  console.error((err && err.stack) || err);
  process.exitCode = 1;
});
