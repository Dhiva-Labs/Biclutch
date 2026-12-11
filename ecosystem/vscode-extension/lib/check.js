'use strict';

// "Biclutch: Check connection": start the bridge once, send an MCP
// `initialize` request, and say in plain words whether Biclutch answered.
//
// The bridge answers every request with the same JSON-RPC error whether
// Biclutch is closed or set to Just browse. Which one it was shows only in
// the line the bridge writes to stderr (src/main/agent/stdio-bridge.js, the
// "stdio bridge" section of docs/assistant.md), so stderr picks the message.
// The bridge never writes the token there, and this module never reads
// Biclutch's settings file itself.

const childProcess = require('child_process');
const { spawnSpec } = require('./spawn-spec');
const {
  isNpx, isAppLaunch, formatCommandLine, RUN_AS_NODE_VAR,
} = require('./launch');

// The first `npx -y biclutch-mcp` downloads the package.
const CHECK_TIMEOUT_MS = 60 * 1000;
const TOOLS_TIMEOUT_MS = 15 * 1000;
// After stdin closes the bridge exits by itself; past this it is killed.
const EXIT_GRACE_MS = 3000;
const MAX_STDERR_CHARS = 16 * 1024;
const MAX_NOISE_LINES = 20;
const PROTOCOL_VERSION = '2025-11-25';

// The bridge's reply texts (stdio-bridge.js NOT_RUNNING, TOKEN_REJECTED,
// NEEDS_UPDATE and NOT_VERIFIED). The last two mean the server on the port
// did not prove it knows the token, so the bridge never sent it.
const REPLY_NOT_RUNNING = /not running with "Browse with agents" turned on/i;
const REPLY_TOKEN_REJECTED = /rejected the connection token/i;
const REPLY_NEEDS_UPDATE = /must be updated or restarted/i;
const REPLY_NOT_VERIFIED = /did not prove it is Biclutch/i;
// The bridge's stderr details for NOT_RUNNING.
const DETAIL_AGENTS_OFF = /Browse with agents is off/;
const DETAIL_NEVER_STARTED = /no valid agents port|no agents token yet/;
const DETAIL_NO_SETTINGS = /No settings file at/;
const DETAIL_BAD_SETTINGS = /settings file is not valid JSON|Could not read the settings file/;
const DETAIL_REFUSED = /Connection refused on/;
// The bridge sends the token only when agent-server.json, which a running
// Biclutch writes next to its settings, names a live process and the
// settings' port. These are its details when that check fails.
const DETAIL_NO_SERVER_FILE = /No agent-server\.json next to the settings file/;
const DETAIL_SERVER_GONE = /The Biclutch process in agent-server\.json \(pid \d+\) is not running/;
const DETAIL_SERVER_PORT = /agent-server\.json names port .*, but the settings file says/;
const DETAIL_BAD_SERVER_FILE = /agent-server\.json is not valid JSON|agent-server\.json has no valid pid|Could not read agent-server\.json/;
const DETAIL_ANY = new RegExp([
  DETAIL_AGENTS_OFF, DETAIL_NEVER_STARTED, DETAIL_NO_SETTINGS, DETAIL_BAD_SETTINGS, DETAIL_REFUSED,
  DETAIL_NO_SERVER_FILE, DETAIL_SERVER_GONE, DETAIL_SERVER_PORT, DETAIL_BAD_SERVER_FILE,
].map((re) => re.source).join('|'));
// The bridge writes its stderr line just before the reply, but the two pipes
// can arrive in either order: wait this long for the line.
const DETAIL_WAIT_MS = 1000;
// npm's "package not found".
const NPM_NOT_FOUND = /\bE404\b|404 Not Found/;
// Chromium's FATAL log line when its sandbox cannot start (Linux without
// usable user namespaces and without a SUID chrome-sandbox, or run as root).
const SANDBOX_FATAL = /FATAL:[^\n]*sandbox/i;

class CheckFailure extends Error {
  constructor(reason, err) {
    super(reason);
    this.reason = reason; // 'spawn' | 'exited' | 'timeout' | 'cancelled'
    this.cause = err;
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** One run of the bridge: requests by id over stdin, replies from stdout. */
class BridgeRun {
  constructor(spec, { cwd, env, spawnImpl }) {
    this.stderr = '';
    this.noise = [];
    this.exit = null; // { code, signal } once the process is gone
    this.spawnError = null;
    this._pending = new Map();
    this._stderrWaiters = new Set();
    this._nextId = 1;
    this._buffer = '';
    this._closed = new Promise((resolve) => { this._resolveClosed = resolve; });
    try {
      this.child = spawnImpl(spec.file, spec.args, {
        ...spec.options,
        cwd,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (err) {
      this.child = null;
      this._finish(null, null, err);
      return;
    }
    const child = this.child;
    child.on('error', (err) => {
      // Failing to start (ENOENT, EACCES) arrives here, with no pid.
      if (!this.spawnError && !this.exit) this.spawnError = err;
      if (child.pid === undefined) this._finish(null, null, err);
    });
    child.on('close', (code, signal) => this._finish(code, signal));
    if (child.stdin) child.stdin.on('error', () => { /* EPIPE: the bridge already exited; 'close' reports it */ });
    if (child.stdout) {
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (text) => this._onStdout(text));
    }
    if (child.stderr) {
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (text) => {
        this.stderr = (this.stderr + text).slice(-MAX_STDERR_CHARS);
        for (const waiter of [...this._stderrWaiters]) waiter();
      });
    }
  }

  _finish(code, signal, err) {
    if (this.exit) return;
    if (err && !this.spawnError) this.spawnError = err;
    this.exit = { code, signal };
    const failure = new CheckFailure(this.spawnError ? 'spawn' : 'exited', this.spawnError);
    for (const { reject } of this._pending.values()) reject(failure);
    this._pending.clear();
    this._resolveClosed();
  }

  _onStdout(text) {
    this._buffer += text;
    let nl;
    while ((nl = this._buffer.indexOf('\n')) !== -1) {
      const line = this._buffer.slice(0, nl).trim();
      this._buffer = this._buffer.slice(nl + 1);
      if (line) this._onLine(line);
    }
  }

  _onLine(line) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      msg = undefined;
    }
    const waiter = isPlainObject(msg) && this._pending.get(msg.id);
    if (waiter && !Object.prototype.hasOwnProperty.call(msg, 'method')) {
      this._pending.delete(msg.id);
      waiter.resolve(msg);
    } else if (this.noise.length < MAX_NOISE_LINES) {
      this.noise.push(line.length > 300 ? `${line.slice(0, 300)}…` : line);
    }
  }

  _write(message) {
    const stdin = this.child && this.child.stdin;
    if (!stdin || this.exit || stdin.destroyed || stdin.writableEnded) return false;
    stdin.write(`${JSON.stringify(message)}\n`);
    return true;
  }

  /** Resolves once stderr matches `pattern`, the process is gone, or `ms` pass. */
  waitForStderr(pattern, ms) {
    if (pattern.test(this.stderr) || this.exit) return Promise.resolve();
    return new Promise((resolve) => {
      let timer = null;
      const done = () => {
        clearTimeout(timer);
        this._stderrWaiters.delete(check);
        resolve();
      };
      const check = () => {
        if (pattern.test(this.stderr)) done();
      };
      timer = setTimeout(done, ms);
      this._stderrWaiters.add(check);
      this._closed.then(done);
    });
  }

  /** Resolves the response message (with `result` or `error`); rejects with a CheckFailure. */
  request(method, params, { timeoutMs, signal }) {
    if (this.exit) return Promise.reject(new CheckFailure(this.spawnError ? 'spawn' : 'exited', this.spawnError));
    if (signal && signal.aborted) return Promise.reject(new CheckFailure('cancelled'));
    const id = this._nextId++;
    return new Promise((resolve, reject) => {
      let timer = null;
      const onAbort = () => settle(reject, new CheckFailure('cancelled'));
      const settle = (fn, value) => {
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onAbort);
        this._pending.delete(id);
        fn(value);
      };
      this._pending.set(id, {
        resolve: (msg) => settle(resolve, msg),
        reject: (err) => settle(reject, err),
      });
      timer = setTimeout(() => settle(reject, new CheckFailure('timeout')), timeoutMs);
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      this._write({ jsonrpc: '2.0', id, method, params });
    });
  }

  notify(method) {
    this._write({ jsonrpc: '2.0', method });
  }

  /** Closes stdin so the bridge exits; kills it if it has not after a grace period. */
  async close(graceMs = EXIT_GRACE_MS) {
    if (!this.child || this.exit) return;
    try {
      if (this.child.stdin) this.child.stdin.end();
    } catch { /* already closed */ }
    const waited = (ms) => Promise.race([this._closed, new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      if (timer.unref) timer.unref();
    })]);
    await waited(graceMs);
    if (this.exit) return;
    try {
      this.child.kill();
    } catch { /* gone */ }
    await waited(1000);
  }
}

/** The last few non-empty stderr lines, for the output log. */
function stderrTail(stderr, lines = 30) {
  return stderr.split(/\r?\n/).map((l) => l.trimEnd()).filter(Boolean).slice(-lines);
}

function shortcut(platform) {
  return platform === 'darwin' ? 'Cmd+Shift+M' : 'Ctrl+Shift+M';
}

/** The message for a JSON-RPC error the bridge answered `initialize` with. */
function classifyReplyError(error, stderr, { platform, command, args }) {
  const text = typeof error.message === 'string' ? error.message : '';
  if (REPLY_TOKEN_REJECTED.test(text)) {
    return {
      kind: 'token-rejected',
      message: 'Biclutch turned down the connection token. If you just made a new token in Biclutch, check again; otherwise restart Biclutch.',
    };
  }
  if (REPLY_NEEDS_UPDATE.test(text)) {
    return {
      kind: 'needs-update',
      message: 'The Biclutch that is running is too old for this connection. Update Biclutch, or quit and reopen it if you just updated, then check again.',
    };
  }
  if (REPLY_NOT_VERIFIED.test(text)) {
    return {
      kind: 'not-verified',
      message: 'The program on Biclutch\'s port did not prove it is Biclutch, so the connection token was not sent. Quit and reopen Biclutch, then check again.',
    };
  }
  if (REPLY_NOT_RUNNING.test(text)) {
    if (DETAIL_AGENTS_OFF.test(stderr)) {
      return {
        kind: 'agents-off',
        message: `Biclutch is set to Just browse. Switch it to Browse with agents (the Agents switch in its toolbar, or ${shortcut(platform)}), then check again.`,
      };
    }
    if (DETAIL_NEVER_STARTED.test(stderr)) {
      return {
        kind: 'agents-off',
        message: 'Browse with agents has not started in Biclutch yet. Open Biclutch and switch it to Browse with agents, then check again.',
      };
    }
    if (DETAIL_NO_SETTINGS.test(stderr)) {
      // The app ignores BICLUTCH_SETTINGS; only biclutch-mcp reads it.
      const profileHint = isAppLaunch(command, args)
        ? 'add it to Biclutch: Args, for example ["--mcp-stdio", "--profile-dir=<folder>"]'
        : 'set Biclutch: Settings File';
      return {
        kind: 'not-found',
        message: `Biclutch was not found on this computer (it has no settings file where the bridge looked). Install and open Biclutch, then check again. If you start Biclutch with --profile-dir, ${profileHint}.`,
      };
    }
    if (DETAIL_BAD_SETTINGS.test(stderr)) {
      return {
        kind: 'settings-unreadable',
        message: 'Biclutch\'s settings file could not be read. Open Biclutch once so it writes the file again, then check again.',
      };
    }
    // Fixed sentences only: never the stderr line itself, which names files
    // and ports.
    if (DETAIL_REFUSED.test(stderr) || DETAIL_NO_SERVER_FILE.test(stderr)) {
      return {
        kind: 'not-running',
        message: 'Biclutch is not running. Open Biclutch in Browse with agents mode, then check again.',
      };
    }
    if (DETAIL_SERVER_GONE.test(stderr)) {
      return {
        kind: 'not-running',
        message: 'Biclutch is not running. It may have closed or crashed. Open Biclutch in Browse with agents mode, then check again.',
      };
    }
    if (DETAIL_SERVER_PORT.test(stderr)) {
      return {
        kind: 'not-running',
        message: 'Biclutch\'s agent connection is on a different port than its settings say. Restart Biclutch, then check again.',
      };
    }
    if (DETAIL_BAD_SERVER_FILE.test(stderr)) {
      return {
        kind: 'not-running',
        message: 'Biclutch\'s record of its agent connection could not be read. Restart Biclutch, then check again.',
      };
    }
    return { kind: 'not-running', message: text };
  }
  return {
    kind: 'bridge-error',
    message: `Biclutch did not accept the connection: ${text || `error ${error.code}`}`,
  };
}

/** The message when no reply came: the bridge did not start, stopped, or hung. */
function classifyFailure(failure, run, { command, timeoutMs }) {
  if (failure.reason === 'cancelled') return { kind: 'cancelled', message: 'Check cancelled.' };
  if (failure.reason === 'spawn') {
    const code = failure.cause && failure.cause.code;
    if (code === 'ENOENT' && isNpx(command)) {
      return {
        kind: 'no-launcher',
        message: 'Could not start npx. Install Node.js 18 or later (it comes with npx), or set Biclutch: Command to the Biclutch app (see setup help).',
      };
    }
    if (code === 'ENOENT') {
      return { kind: 'no-launcher', message: `Could not start "${command}": the program was not found. Check Biclutch: Command.` };
    }
    if (code === 'EACCES') {
      return { kind: 'no-launcher', message: `Could not start "${command}": it is not allowed to run. Check Biclutch: Command.` };
    }
    return { kind: 'no-launcher', message: `Could not start "${command}": ${(failure.cause && failure.cause.message) || 'unknown error'}.` };
  }
  if (failure.reason === 'exited') {
    if (isNpx(command) && NPM_NOT_FOUND.test(run.stderr)) {
      return {
        kind: 'package-missing',
        message: 'npm could not find the biclutch-mcp package. It may not be published yet, or your npm registry settings leave it out. You can set Biclutch: Command to the Biclutch app instead (see setup help).',
      };
    }
    if (SANDBOX_FATAL.test(run.stderr)) {
      return {
        kind: 'exited',
        message: 'The Biclutch app stopped before answering because Chromium\'s sandbox could not start on this computer. Where Biclutch itself runs with --no-sandbox, the bridge needs it too: add "--no-sandbox" to Biclutch: Args (for example ["--mcp-stdio", "--no-sandbox"]), then check again.',
      };
    }
    const code = run.exit && run.exit.code;
    return {
      kind: 'exited',
      message: `The Biclutch bridge stopped before answering${typeof code === 'number' ? ` (exit code ${code})` : ''}. The Biclutch output has its messages.`,
    };
  }
  const seconds = Math.round(timeoutMs / 1000);
  return {
    kind: 'timeout',
    message: isNpx(command)
      ? `No answer within ${seconds} s. The first run of npx downloads biclutch-mcp, which can take a while; try again. The Biclutch output has details.`
      : `No answer within ${seconds} s. The Biclutch output has details.`,
  };
}

function connectedMessage(serverInfo, toolCount) {
  const version = isPlainObject(serverInfo) && typeof serverInfo.version === 'string' ? serverInfo.version : '';
  const tools = typeof toolCount === 'number' ? ` with ${toolCount} tool${toolCount === 1 ? '' : 's'}` : '';
  return `Connected: Biclutch${version ? ` ${version}` : ''} answered${tools}. Agents here can work in the tabs you hand over in Biclutch.`;
}

/**
 * Starts the bridge, sends `initialize` (then `tools/list` to count tools) and
 * resolves a plain result. Never throws for a failed connection.
 *
 * @returns {Promise<{ ok: boolean, kind: string, message: string, commandLine: string,
 *   serverInfo?: object, protocolVersion?: string, toolCount?: number | null,
 *   exitCode?: number | null, stderr: string[], stdoutNoise: string[] }>}
 */
async function checkConnection({
  command,
  args = [],
  env = {},
  cwd,
  timeoutMs = CHECK_TIMEOUT_MS,
  toolsTimeoutMs = TOOLS_TIMEOUT_MS,
  // How long to wait for a stderr detail the check knows (DETAIL_ANY).
  detailWaitMs = DETAIL_WAIT_MS,
  signal,
  spawnImpl = childProcess.spawn,
  platform = process.platform,
  baseEnv = process.env,
  exists,
  clientInfo = { name: 'biclutch-vscode', version: '0.0.0' },
} = {}) {
  if (typeof command !== 'string' || !command) throw new TypeError('command must be a non-empty string.');
  const childEnv = { ...baseEnv, ...env };
  // The editor's extension host sets it (see RUN_AS_NODE_VAR); Windows names
  // are case-insensitive, so every spelling goes.
  for (const key of Object.keys(childEnv)) {
    if (key.toUpperCase() === RUN_AS_NODE_VAR) delete childEnv[key];
  }
  const spec = spawnSpec(command, args, { platform, env: childEnv, exists });
  const run = new BridgeRun(spec, { cwd, env: childEnv, spawnImpl });
  const base = { commandLine: formatCommandLine(command, args) };
  const finish = (fields) => ({
    ok: false,
    ...base,
    ...fields,
    exitCode: run.exit ? run.exit.code : null,
    stderr: stderrTail(run.stderr),
    stdoutNoise: run.noise.slice(),
  });
  try {
    let init;
    try {
      init = await run.request('initialize', {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo,
      }, { timeoutMs, signal });
    } catch (err) {
      if (!(err instanceof CheckFailure)) throw err;
      return finish(classifyFailure(err, run, { command, timeoutMs }));
    }
    if (isPlainObject(init.error)) {
      if (REPLY_NOT_RUNNING.test(String(init.error.message))) await run.waitForStderr(DETAIL_ANY, detailWaitMs);
      return finish({ ...classifyReplyError(init.error, run.stderr, { platform, command, args }), error: init.error });
    }
    const result = isPlainObject(init.result) ? init.result : {};
    run.notify('notifications/initialized');
    let toolCount = null;
    try {
      const tools = await run.request('tools/list', {}, { timeoutMs: toolsTimeoutMs, signal });
      if (isPlainObject(tools.result) && Array.isArray(tools.result.tools)) toolCount = tools.result.tools.length;
    } catch (err) {
      if (!(err instanceof CheckFailure)) throw err;
      // The initialize answer is what counts.
    }
    return finish({
      ok: true,
      kind: 'connected',
      message: connectedMessage(result.serverInfo, toolCount),
      serverInfo: isPlainObject(result.serverInfo) ? result.serverInfo : undefined,
      protocolVersion: typeof result.protocolVersion === 'string' ? result.protocolVersion : undefined,
      toolCount,
    });
  } finally {
    await run.close();
  }
}

/** The result as lines for the output log. */
function describeResult(result, { cwd, env } = {}) {
  const lines = [
    `Command: ${result.commandLine}`,
  ];
  if (cwd) lines.push(`Started in: ${cwd}`);
  if (env && env.BICLUTCH_SETTINGS) lines.push(`BICLUTCH_SETTINGS: ${env.BICLUTCH_SETTINGS}`);
  lines.push(`Result: ${result.kind}. ${result.message}`);
  if (result.serverInfo) {
    const info = result.serverInfo;
    const parts = [info.name, info.version].filter((x) => typeof x === 'string' && x);
    if (parts.length) lines.push(`Server: ${parts.join(' ')}`);
  }
  if (result.protocolVersion) lines.push(`Protocol: ${result.protocolVersion}`);
  if (typeof result.toolCount === 'number') lines.push(`Tools: ${result.toolCount}`);
  if (result.error) lines.push(`Reply: error ${result.error.code}: ${result.error.message}`);
  if (typeof result.exitCode === 'number') lines.push(`Exit code: ${result.exitCode}`);
  if (result.stderr.length) {
    lines.push('Bridge messages (stderr):');
    for (const line of result.stderr) lines.push(`  ${line}`);
  }
  if (result.stdoutNoise.length) {
    lines.push('Other output (not JSON-RPC):');
    for (const line of result.stdoutNoise) lines.push(`  ${line}`);
  }
  return lines;
}

module.exports = {
  checkConnection,
  describeResult,
  CHECK_TIMEOUT_MS,
  PROTOCOL_VERSION,
};
