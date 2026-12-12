'use strict';

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { checkConnection, describeResult } = require('../lib/check');
const { spawnSpec, resolveWindowsCommand, quoteForCmd } = require('../lib/spawn-spec');

const FAKE_BRIDGE = path.join(__dirname, '..', 'testing', 'fake-bridge.js');
const REAL_BRIDGE = path.join(__dirname, '..', 'testing', 'real-bridge.js');
const REPO = path.join(__dirname, '..', '..', '..');
const APP_BRIDGE = path.join(REPO, 'src', 'main', 'agent', 'stdio-bridge.js');
const APP_SERVER = path.join(REPO, 'src', 'main', 'agent', 'mcp-server.js');
const HAS_APP = fs.existsSync(APP_BRIDGE) && fs.existsSync(APP_SERVER);

/** The repository's Electron binary (the app in development), if installed. */
function electronBinary() {
  try {
    const file = require(path.join(REPO, 'node_modules', 'electron'));
    return typeof file === 'string' && fs.existsSync(file) ? file : null;
  } catch {
    return null;
  }
}
const ELECTRON = HAS_APP ? electronBinary() : null;

// Inside the Biclutch repository, scratch files go to its .tmp folder.
const TMP_ROOT = HAS_APP ? path.join(REPO, '.tmp') : os.tmpdir();
fs.mkdirSync(TMP_ROOT, { recursive: true });
const dir = fs.mkdtempSync(path.join(TMP_ROOT, 'biclutch-vsext-check-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));

function fake(mode, extra = {}) {
  return checkConnection({
    command: process.execPath,
    args: [FAKE_BRIDGE],
    cwd: dir,
    timeoutMs: 10000,
    ...extra,
    env: { FAKE_BRIDGE_MODE: mode, ...(extra.env || {}) },
  });
}

// Long enough that a stderr detail the check does not know (one left out of
// DETAIL_ANY in lib/check.js) shows: the check would wait all of it, since the
// bridge stays up until stdin closes.
const LONG_DETAIL_WAIT_MS = 30000;

describe('check against a fake bridge', () => {
  test('connected: reports the server, protocol and tool count, and sends initialized', async () => {
    const logFile = path.join(dir, 'received.jsonl');
    const result = await fake('connected', {
      env: { FAKE_BRIDGE_LOG: logFile },
      clientInfo: { name: 'biclutch-vscode', version: '9.9.9' },
    });
    assert.strictEqual(result.ok, true, result.message);
    assert.strictEqual(result.kind, 'connected');
    assert.deepStrictEqual(result.serverInfo, { name: 'biclutch', title: 'Biclutch', version: '1.2.3' });
    assert.strictEqual(result.protocolVersion, '2025-11-25');
    assert.strictEqual(result.toolCount, 3);
    assert.strictEqual(result.message, 'Connected: Biclutch 1.2.3 answered with 3 tools. Agents here can work in the tabs you hand over in Biclutch.');
    const received = fs.readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.deepStrictEqual(received.map((m) => m.method), ['initialize', 'notifications/initialized', 'tools/list']);
    assert.deepStrictEqual(received[0].params.clientInfo, { name: 'biclutch-vscode', version: '9.9.9' });
    assert.strictEqual(received[0].jsonrpc, '2.0');
    assert.strictEqual(Object.prototype.hasOwnProperty.call(received[1], 'id'), false);
  });

  test('non-JSON lines on stdout are kept aside, not fatal', async () => {
    const result = await fake('noise');
    assert.strictEqual(result.ok, true);
    assert.deepStrictEqual(result.stdoutNoise, ['this line is not JSON']);
    assert.match(describeResult(result).join('\n'), /Other output \(not JSON-RPC\):\n {2}this line is not JSON/);
  });

  test('no tools/list answer still counts as connected', async () => {
    const result = await fake('no-tools', { toolsTimeoutMs: 300 });
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.toolCount, null);
    assert.strictEqual(result.message, 'Connected: Biclutch 1.2.3 answered. Agents here can work in the tabs you hand over in Biclutch.');
  });

  const notRunning = [
    ['agents-off', 'agents-off', /set to Just browse.*(Ctrl|Cmd)\+Shift\+M/],
    ['never-started', 'agents-off', /has not started in Biclutch yet/],
    ['no-token', 'agents-off', /has not started in Biclutch yet/],
    ['no-settings', 'not-found', /was not found on this computer/],
    ['bad-settings', 'settings-unreadable', /settings file could not be read/],
    ['unreadable-settings', 'settings-unreadable', /settings file could not be read/],
    ['refused', 'not-running', /^Biclutch is not running\. Open Biclutch in Browse with agents mode/],
    ['no-server-file', 'not-running', /^Biclutch is not running\. Open Biclutch in Browse with agents mode/],
    ['server-gone', 'not-running', /^Biclutch is not running\. It may have closed or crashed\./],
    ['server-port', 'not-running', /on a different port than its settings say\. Restart Biclutch/],
    ['server-bad-json', 'not-running', /record of its agent connection could not be read\. Restart Biclutch/],
    ['server-no-pid', 'not-running', /record of its agent connection could not be read\. Restart Biclutch/],
    ['server-unreadable', 'not-running', /record of its agent connection could not be read\. Restart Biclutch/],
  ];
  for (const [mode, kind, message] of notRunning) {
    test(`not running, ${mode}: told apart by the bridge's stderr line, even when it comes after the reply`, async () => {
      const started = Date.now();
      const result = await fake(mode, { detailWaitMs: LONG_DETAIL_WAIT_MS });
      assert.strictEqual(result.ok, false);
      assert.strictEqual(result.kind, kind);
      assert.match(result.message, message);
      assert.strictEqual(result.error.code, -32000);
      // The message is a fixed sentence: no file, pid or port from the stderr line.
      assert.doesNotMatch(result.message, /nowhere|agent-server|settings\.json|\b\d{4,5}\b/);
      // The check knows this detail, so it stopped waiting when the line came.
      const elapsed = Date.now() - started;
      assert.ok(elapsed < LONG_DETAIL_WAIT_MS / 3, `waited ${elapsed} ms for a detail it should know`);
    });
  }

  test('not found with npx or biclutch-mcp: points to Biclutch: Settings File', async () => {
    const result = await fake('no-settings');
    assert.match(result.message, /If you start Biclutch with --profile-dir, set Biclutch: Settings File\.$/);
  });

  test('not found with the Biclutch app: points to --profile-dir in Biclutch: Args, not Settings File', async () => {
    // The app ignores BICLUTCH_SETTINGS. Told apart by the program's name or by
    // --mcp-stdio in the arguments (the app run from a development checkout).
    const app = path.join(dir, 'biclutch');
    fs.writeFileSync(app, `#!/bin/sh\nexec "${process.execPath}" "${FAKE_BRIDGE}"\n`, { mode: 0o755 });
    const runs = [fake('no-settings', { args: [FAKE_BRIDGE, '--mcp-stdio'] })];
    if (process.platform !== 'win32') {
      runs.push(checkConnection({ command: app, env: { FAKE_BRIDGE_MODE: 'no-settings' }, cwd: dir, timeoutMs: 10000 }));
    }
    for (const result of await Promise.all(runs)) {
      assert.strictEqual(result.kind, 'not-found');
      assert.match(result.message, /add it to Biclutch: Args, for example \["--mcp-stdio", "--profile-dir=<folder>"\]\.$/);
      assert.doesNotMatch(result.message, /Settings File/);
    }
  });

  test('not running without a stderr line: the bridge\'s own message', async () => {
    const result = await fake('not-running-plain');
    assert.strictEqual(result.kind, 'not-running');
    assert.match(result.message, /^Biclutch is not running with "Browse with agents" turned on/);
  });

  test('macOS gets Cmd+Shift+M', async () => {
    const result = await fake('agents-off', { platform: 'darwin' });
    assert.match(result.message, /Cmd\+Shift\+M/);
  });

  test('token rejected', async () => {
    const result = await fake('token');
    assert.strictEqual(result.kind, 'token-rejected');
    assert.match(result.message, /turned down the connection token/);
  });

  test('a Biclutch from before the server check: needs-update', async () => {
    const result = await fake('needs-update');
    assert.strictEqual(result.kind, 'needs-update');
    assert.match(result.message, /^The Biclutch that is running is too old for this connection\. Update Biclutch/);
  });

  test('a server that does not prove it is Biclutch: not-verified', async () => {
    const result = await fake('not-verified');
    assert.strictEqual(result.kind, 'not-verified');
    assert.match(result.message, /did not prove it is Biclutch, so the connection token was not sent/);
  });

  test('another error reply is passed on', async () => {
    const result = await fake('other-error');
    assert.strictEqual(result.kind, 'bridge-error');
    assert.strictEqual(result.message, 'Biclutch did not accept the connection: Biclutch did not answer within 120 s.');
  });

  test('npm 404 from npx: the package is missing', async () => {
    // Named npx so the check treats it as npx; it is the fake bridge underneath.
    const npx = path.join(dir, 'npx');
    fs.writeFileSync(npx, `#!/bin/sh\nexec "${process.execPath}" "${FAKE_BRIDGE}"\n`, { mode: 0o755 });
    const result = await checkConnection({
      command: process.platform === 'win32' ? process.execPath : npx,
      args: process.platform === 'win32' ? [FAKE_BRIDGE] : [],
      env: { FAKE_BRIDGE_MODE: 'npm-404' },
      cwd: dir,
      timeoutMs: 10000,
    });
    if (process.platform === 'win32') {
      assert.strictEqual(result.kind, 'exited');
    } else {
      assert.strictEqual(result.kind, 'package-missing');
      assert.match(result.message, /could not find the biclutch-mcp package/);
    }
    assert.strictEqual(result.exitCode, 1);
    assert.ok(result.stderr.some((l) => /E404/.test(l)));
  });

  test('the bridge exits without answering', async () => {
    const result = await fake('exit');
    assert.strictEqual(result.kind, 'exited');
    assert.strictEqual(result.exitCode, 3);
    assert.match(result.message, /stopped before answering \(exit code 3\)/);
  });

  test('the editor\'s ELECTRON_RUN_AS_NODE never reaches the bridge', async () => {
    // Editors' extension hosts set it; the Biclutch app (Electron) would run
    // as plain Node and quit before answering.
    const baseEnv = { ...process.env, ELECTRON_RUN_AS_NODE: '1', electron_run_as_node: '1' };
    const result = await fake('connected', { env: { FAKE_BRIDGE_AS_APP: '1' }, baseEnv });
    assert.strictEqual(result.kind, 'connected', `${result.message}\n${result.stderr.join('\n')}`);
    // The stand-in does quit when it gets the variable.
    const spawned = [];
    await fake('connected', {
      env: { FAKE_BRIDGE_AS_APP: '1' },
      baseEnv,
      spawnImpl: (file, args, options) => {
        spawned.push(options.env);
        return require('node:child_process').spawn(file, args, options);
      },
    });
    assert.ok(!Object.keys(spawned[0]).some((key) => key.toUpperCase() === 'ELECTRON_RUN_AS_NODE'));
    assert.strictEqual(baseEnv.ELECTRON_RUN_AS_NODE, '1', 'the base environment is not changed');
  });

  test('the stand-in app quits when ELECTRON_RUN_AS_NODE does reach it', async () => {
    const result = await fake('connected', {
      env: { FAKE_BRIDGE_AS_APP: '1' },
      spawnImpl: (file, args, options) => require('node:child_process').spawn(file, args, {
        ...options, env: { ...options.env, ELECTRON_RUN_AS_NODE: '1' },
      }),
    });
    assert.strictEqual(result.kind, 'exited');
    assert.strictEqual(result.exitCode, 9);
  });

  test('Chromium\'s sandbox could not start: suggests --no-sandbox in Biclutch: Args', async () => {
    const result = await fake('sandbox-abort');
    assert.strictEqual(result.kind, 'exited');
    assert.match(result.message, /sandbox could not start/);
    assert.match(result.message, /add "--no-sandbox" to Biclutch: Args/);
    assert.match(result.message, /\["--mcp-stdio", "--no-sandbox"\]/);
  });

  test('no answer: times out and the bridge is killed', async () => {
    const started = Date.now();
    const result = await fake('hang', { timeoutMs: 400 });
    assert.strictEqual(result.kind, 'timeout');
    assert.match(result.message, /^No answer within 0 s\./);
    // 400 ms wait + 3 s grace after closing stdin + kill.
    assert.ok(Date.now() - started < 8000);
  });

  test('cancelled through the signal', async () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 200);
    const result = await fake('hang', { signal: controller.signal });
    assert.strictEqual(result.kind, 'cancelled');
    assert.strictEqual(result.message, 'Check cancelled.');
  });

  test('npx that cannot be found: install Node.js', async () => {
    const result = await checkConnection({
      command: 'npx',
      args: ['-y', 'biclutch-mcp'],
      baseEnv: { PATH: path.join(dir, 'empty-path') },
      cwd: dir,
      timeoutMs: 5000,
    });
    assert.strictEqual(result.kind, 'no-launcher');
    assert.match(result.message, /Could not start npx\. Install Node\.js 18 or later/);
  });

  test('a configured program that does not exist', async () => {
    const missing = path.join(dir, 'no-such-biclutch');
    const result = await checkConnection({ command: missing, args: ['--mcp-stdio'], cwd: dir, timeoutMs: 5000 });
    assert.strictEqual(result.kind, 'no-launcher');
    assert.strictEqual(result.message, `Could not start "${missing}": the program was not found. Check Biclutch: Command.`);
  });

  test('a spawn that throws is a launch failure', async () => {
    const result = await checkConnection({
      command: 'npx',
      spawnImpl: () => { throw Object.assign(new Error('spawn EINVAL'), { code: 'EINVAL' }); },
    });
    assert.strictEqual(result.kind, 'no-launcher');
    assert.match(result.message, /spawn EINVAL/);
  });

  test('command is required', async () => {
    await assert.rejects(checkConnection({}), /command must be/);
  });
});

describe('check against the app\'s real stdio bridge', { skip: HAS_APP ? false : 'not inside the Biclutch repository' }, () => {
  const settingsFile = path.join(dir, 'real', 'settings.json');
  const TOKEN = 'c'.repeat(64);
  let server;
  let port;
  // Requests that reached the server's token check, so carried a token.
  let tokenChecks = 0;

  /**
   * Writes agent-server.json next to `file` the way a Biclutch whose MCP
   * server is listening does: a live process (this one) and the settings'
   * port, mode 0600. `info` replaces the contents (a string is written as
   * is); null removes the file.
   */
  function writeServerFile(file, port, info) {
    const server = path.join(path.dirname(file), 'agent-server.json');
    if (info === null) {
      fs.rmSync(server, { force: true });
      return;
    }
    const body = info === undefined ? { pid: process.pid, port, startedAt: Date.now() } : info;
    fs.writeFileSync(server, typeof body === 'string' ? body : JSON.stringify(body), { mode: 0o600 });
  }

  function writeSettings(settings, serverInfo) {
    fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
    fs.writeFileSync(settingsFile, JSON.stringify(settings), { mode: 0o600 });
    writeServerFile(settingsFile, settings.agents && settings.agents.port, serverInfo);
  }

  function real(file = settingsFile, extra = {}) {
    return checkConnection({
      command: process.execPath,
      args: [REAL_BRIDGE],
      env: { BICLUTCH_SETTINGS: file },
      cwd: dir,
      timeoutMs: 15000,
      ...extra,
    });
  }

  before(async () => {
    const { McpServer } = require(APP_SERVER);
    server = new McpServer({
      port: 0,
      getToken: () => {
        tokenChecks += 1;
        return TOKEN;
      },
      serverInfo: { name: 'biclutch', title: 'Biclutch', version: '0.1.0-test' },
      tools: [
        { name: 'list_tabs', description: 'List tabs', inputSchema: { type: 'object', properties: {} }, handler: async () => ({ content: [] }) },
        { name: 'snapshot', description: 'Snapshot', inputSchema: { type: 'object', properties: {} }, handler: async () => ({ content: [] }) },
      ],
    });
    ({ port } = await server.start());
  });

  after(async () => {
    if (server) await server.stop();
  });

  test('Browse with agents on: connected, with the real server\'s tools', async () => {
    writeSettings({ mode: 'agents', agents: { port, token: TOKEN } });
    const result = await real();
    assert.strictEqual(result.kind, 'connected', `${result.message}\n${result.stderr.join('\n')}`);
    assert.strictEqual(result.serverInfo.version, '0.1.0-test');
    assert.strictEqual(result.toolCount, 2);
  });

  test('Just browse: agents-off', async () => {
    writeSettings({ mode: 'browse', agents: { port, token: TOKEN } });
    const result = await real();
    assert.strictEqual(result.kind, 'agents-off');
    assert.match(result.message, /set to Just browse/);
  });

  test('agents mode never started (port 0): agents-off', async () => {
    writeSettings({ mode: 'agents', agents: { port: 0, token: '' } });
    const result = await real();
    assert.strictEqual(result.kind, 'agents-off');
    assert.match(result.message, /has not started/);
  });

  test('a port but no token yet: agents-off', async () => {
    writeSettings({ mode: 'agents', agents: { port, token: '' } });
    const result = await real();
    assert.strictEqual(result.kind, 'agents-off');
    assert.match(result.message, /has not started/);
    assert.ok(result.stderr.some((l) => /no agents token yet/.test(l)), result.stderr.join('\n'));
  });

  test('settings path that cannot be read (a folder): unreadable', async () => {
    const folder = path.join(dir, 'real-folder', 'settings.json');
    fs.mkdirSync(folder, { recursive: true });
    const result = await real(folder);
    assert.strictEqual(result.kind, 'settings-unreadable');
    assert.ok(result.stderr.some((l) => /Could not read the settings file/.test(l)), result.stderr.join('\n'));
  });

  test('the Biclutch app (Electron) as the command, from an editor that sets ELECTRON_RUN_AS_NODE: connected', {
    // On Windows the app started this way exits without answering; its own
    // stdio command is not verified there yet (docs/release-notes).
    skip: !ELECTRON ? 'Electron is not installed in this repository'
      : process.platform === 'win32' ? 'the app\'s own stdio command is not verified on Windows yet' : false,
    timeout: 120000,
  }, async () => {
    const profile = path.join(dir, 'electron-profile');
    const home = path.join(dir, 'electron-home');
    fs.mkdirSync(profile, { recursive: true });
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(path.join(profile, 'settings.json'), JSON.stringify({ mode: 'agents', agents: { port, token: TOKEN } }), { mode: 0o600 });
    writeServerFile(path.join(profile, 'settings.json'), port);
    const result = await checkConnection({
      command: ELECTRON,
      args: [REPO, '--mcp-stdio', `--profile-dir=${profile}`, '--no-sandbox'],
      baseEnv: { ...process.env, ELECTRON_RUN_AS_NODE: '1', HOME: home, XDG_CONFIG_HOME: path.join(home, '.config') },
      cwd: dir,
      timeoutMs: 90000,
    });
    assert.strictEqual(result.kind, 'connected', `${result.message}\n${result.stderr.join('\n')}`);
    assert.strictEqual(result.toolCount, 2);
  });

  test('nothing listening on the saved port: not running', async () => {
    const closed = await new Promise((resolve) => {
      const probe = net.createServer().listen(0, '127.0.0.1', () => {
        const { port: free } = probe.address();
        probe.close(() => resolve(free));
      });
    });
    // agent-server.json names a live process and that port, so the bridge
    // gets as far as connecting.
    writeSettings({ mode: 'agents', agents: { port: closed, token: TOKEN } });
    const result = await real();
    assert.strictEqual(result.kind, 'not-running');
    assert.match(result.message, /^Biclutch is not running\./);
    assert.ok(result.stderr.some((l) => /Connection refused on/.test(l)), result.stderr.join('\n'));
  });

  /** A pid that no process has: a child that has already exited. */
  function deadPid() {
    const { spawnSync } = require('node:child_process');
    const child = spawnSync(process.execPath, ['-e', ''], { stdio: 'ignore' });
    assert.ok(child.pid > 0);
    return child.pid;
  }

  const serverFileCases = [
    ['no agent-server.json (Biclutch closed, settings left in agents mode)', () => null,
      /No agent-server\.json next to the settings file/, /^Biclutch is not running\. Open Biclutch/],
    ['agent-server.json names a process that is gone', () => ({ pid: deadPid(), port, startedAt: Date.now() }),
      /The Biclutch process in agent-server\.json \(pid \d+\) is not running/, /^Biclutch is not running\. It may have closed or crashed\./],
    ['agent-server.json names another port', () => ({ pid: process.pid, port: port === 65535 ? port - 1 : port + 1, startedAt: Date.now() }),
      /agent-server\.json names port \d+, but the settings file says \d+/, /on a different port than its settings say/],
    ['agent-server.json is not JSON', () => '{ nope',
      /agent-server\.json is not valid JSON/, /record of its agent connection could not be read/],
    ['agent-server.json has no pid', () => ({ port, startedAt: Date.now() }),
      /agent-server\.json has no valid pid/, /record of its agent connection could not be read/],
  ];
  for (const [name, info, detail, message] of serverFileCases) {
    test(`${name}: not running, the token is not sent, and the message names no file or token`, async () => {
      // The bridge must not reach the server, which would mean sending the token.
      const before = tokenChecks;
      writeSettings({ mode: 'agents', agents: { port, token: TOKEN } }, info());
      const started = Date.now();
      const result = await real(settingsFile, { detailWaitMs: LONG_DETAIL_WAIT_MS });
      const elapsed = Date.now() - started;
      assert.strictEqual(result.kind, 'not-running', `${result.message}\n${result.stderr.join('\n')}`);
      assert.match(result.message, message);
      assert.ok(result.stderr.some((l) => detail.test(l)), result.stderr.join('\n'));
      // The check knows the real bridge's line, so it did not wait for more.
      assert.ok(elapsed < LONG_DETAIL_WAIT_MS / 3, `waited ${elapsed} ms for a detail it should know`);
      assert.ok(!result.message.includes(dir) && !result.message.includes('agent-server'), result.message);
      const everything = JSON.stringify(result) + describeResult(result).join('\n');
      assert.ok(!everything.includes(TOKEN));
      assert.strictEqual(tokenChecks, before);
    });
  }

  test('no settings file: not found', async () => {
    fs.rmSync(settingsFile, { force: true });
    const result = await real();
    assert.strictEqual(result.kind, 'not-found');
  });

  test('settings file is not JSON: unreadable', async () => {
    fs.writeFileSync(settingsFile, '{ nope');
    const result = await real();
    assert.strictEqual(result.kind, 'settings-unreadable');
  });

  test('a token the server does not know: not-verified, the token is never sent, and it is not in anything the check reports', async () => {
    const wrong = 'd'.repeat(64);
    const seen = [];
    const onRequest = (req) => seen.push(req.headers.authorization);
    server._server.prependListener('request', onRequest);
    try {
      writeSettings({ mode: 'agents', agents: { port, token: wrong } });
      const result = await real();
      assert.strictEqual(result.kind, 'not-verified', `${result.message}\n${result.stderr.join('\n')}`);
      assert.match(result.message, /did not prove it is Biclutch/);
      assert.ok(seen.length >= 1, 'the bridge asked the server to prove itself');
      assert.deepStrictEqual(seen.filter((a) => a !== undefined), [], 'no request carried a token');
      const everything = JSON.stringify(result) + describeResult(result).join('\n');
      assert.ok(!everything.includes(wrong));
      assert.ok(!everything.includes(TOKEN));
    } finally {
      server._server.removeListener('request', onRequest);
    }
  });
});

describe('spawnSpec', () => {
  test('POSIX: the command as given, no shell', () => {
    assert.deepStrictEqual(spawnSpec('npx', ['-y', 'biclutch-mcp'], { platform: 'linux' }), {
      file: 'npx', args: ['-y', 'biclutch-mcp'], options: {},
    });
  });

  test('Windows: npx resolves to npx.cmd and runs through cmd.exe with escaped arguments', () => {
    const env = { Path: 'C:\\Windows;C:\\Program Files\\nodejs', PATHEXT: '.COM;.EXE;.BAT;.CMD', ComSpec: 'C:\\Windows\\system32\\cmd.exe' };
    const exists = (file) => file === 'C:\\Program Files\\nodejs\\npx.CMD';
    assert.deepStrictEqual(spawnSpec('npx', ['-y', 'biclutch-mcp'], { platform: 'win32', env, exists }), {
      file: 'C:\\Windows\\system32\\cmd.exe',
      args: ['/d', '/s', '/c', '"C:\\Program^ Files\\nodejs\\npx.CMD ^"-y^" ^"biclutch-mcp^""'],
      options: { windowsVerbatimArguments: true },
    });
  });

  test('Windows: an .exe runs directly, unquoted', () => {
    const exe = 'C:\\Users\\me\\AppData\\Local\\Programs\\Biclutch\\Biclutch.exe';
    assert.deepStrictEqual(spawnSpec(exe, ['--mcp-stdio'], { platform: 'win32', env: {}, exists: (f) => f === exe }), {
      file: exe, args: ['--mcp-stdio'], options: {},
    });
  });

  test('Windows: a path without extension gets PATHEXT; a missing command is left for spawn to report', () => {
    const env = { PATH: 'C:\\bin' };
    assert.strictEqual(resolveWindowsCommand('C:\\tools\\biclutch', env, (f) => f === 'C:\\tools\\biclutch.EXE'), 'C:\\tools\\biclutch.EXE');
    assert.strictEqual(resolveWindowsCommand('nothing', env, () => false), null);
    assert.deepStrictEqual(spawnSpec('nothing', [], { platform: 'win32', env, exists: () => false }), { file: 'nothing', args: [], options: {} });
  });

  test('Windows: quoting for cmd.exe', () => {
    assert.strictEqual(quoteForCmd('a b'), '^"a^ b^"');
    assert.strictEqual(quoteForCmd('say "hi"'), '^"say^ \\^"hi\\^"^"');
    assert.strictEqual(quoteForCmd('C:\\dir\\'), '^"C:\\dir\\\\^"');
    assert.strictEqual(quoteForCmd('100%&'), '^"100^%^&^"');
    assert.strictEqual(quoteForCmd('x&', true), '^^^"x^^^&^^^"');
    const shim = spawnSpec('biclutch-mcp', ['a&b'], {
      platform: 'win32',
      env: { PATH: 'C:\\p\\node_modules\\.bin' },
      exists: (f) => f === 'C:\\p\\node_modules\\.bin\\biclutch-mcp.CMD',
    });
    assert.strictEqual(shim.args[3], '"C:\\p\\node_modules\\.bin\\biclutch-mcp.CMD ^^^"a^^^&b^^^""');
  });
});
