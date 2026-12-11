'use strict';

// Runs the Obscura headless engine ("obscura serve") as a local child process
// for background mode. It listens on 127.0.0.1 only, on a port the OS picks,
// and requires a fresh random bearer token (OBSCURA_CDP_TOKEN) on every
// discovery and WebSocket request, so other local programs cannot drive it.
// The profile is ephemeral (no --storage-dir): copied cookies and storage live
// in the engine's memory and are gone when the process stops.

const childProcess = require('child_process');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');

const NOT_INSTALLED = 'Background mode needs the Obscura engine, which is not installed.';
// An engine that cannot say which port it bound (--ready-file) would have to
// be given one, and Biclutch could not tell it from another program that
// took that port first and would receive the token.
const TOO_OLD = 'This Obscura engine is too old for background mode (it has no --ready-file). Update it.';
const HOST = '127.0.0.1';
const START_TIMEOUT_MS = 20000;
const STOP_GRACE_MS = 2000;
const POLL_MS = 25;
const STDERR_KEEP = 8192;

// Every engine still running, killed when this process exits, and the ready
// file directories of engines still starting, removed then.
const live = new Set();
const readyDirs = new Set();
let exitHookInstalled = false;

function killAllSync() {
  for (const child of live) {
    try { child.kill('SIGKILL'); } catch { /* already gone */ }
  }
  live.clear();
  for (const dir of readyDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
  readyDirs.clear();
}

function installExitHook() {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.on('exit', killAllSync);
}

/**
 * Where the engine binary is: `binaryPath`, else $BICLUTCH_OBSCURA_BIN, else
 * <resourcesPath>/obscura/obscura(.exe) when it exists, else null.
 */
function findBinary(binaryPath, {
  env = process.env, resourcesPath = process.resourcesPath, platform = process.platform, exists = fs.existsSync,
} = {}) {
  if (binaryPath) return String(binaryPath);
  if (env && env.BICLUTCH_OBSCURA_BIN) return String(env.BICLUTCH_OBSCURA_BIN);
  if (resourcesPath) {
    const file = path.join(resourcesPath, 'obscura', platform === 'win32' ? 'obscura.exe' : 'obscura');
    if (exists(file)) return file;
  }
  return null;
}

/** This computer's IANA time zone, or '' when unknown. */
function systemTimezone() {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch { return ''; }
}

/**
 * The parent's environment minus OBSCURA_* settings, which would change the
 * engine's security or identity, plus the token and (when given) the
 * person's time zone: Obscura otherwise reports Europe/Berlin to pages.
 */
function childEnv(base, token, { timezone } = {}) {
  const env = {};
  for (const [key, value] of Object.entries(base || {})) {
    if (!/^OBSCURA_/i.test(key)) env[key] = value;
  }
  env.OBSCURA_CDP_TOKEN = token;
  if (timezone && /^[A-Za-z0-9_+\-]+(\/[A-Za-z0-9_+\-]+)*$/.test(timezone)) env.OBSCURA_TIMEZONE = timezone;
  return env;
}

/** GET /json/version with the token; resolves the parsed body or rejects. */
function getVersion(port, token, timeoutMs = 1000) {
  // Its own connection straight to the engine, opened with node:net, so no
  // proxy setting (HTTP_PROXY, NODE_USE_ENV_PROXY) ever sees the token (as
  // stdio-bridge.js does).
  const agent = new http.Agent({ keepAlive: false });
  agent.createConnection = () => net.connect({ host: HOST, port });
  return new Promise((resolve, reject) => {
    const req = http.get({
      host: HOST, port, path: '/json/version', timeout: timeoutMs, agent,
      headers: { Authorization: `Bearer ${token}` },
    }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (d) => { if (body.length < 65536) body += d; });
      res.on('end', () => {
        if (res.statusCode !== 200) {
          reject(new Error(`HTTP ${res.statusCode}`));
          return;
        }
        try { resolve(JSON.parse(body)); } catch (err) { reject(err); }
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class ObscuraProcess extends EventEmitter {
  /**
   * @param {object} options
   * @param {string} [options.binaryPath] the obscura binary (see findBinary)
   * @param {string} [options.userAgent] passed as --user-agent
   * @param {boolean} [options.allowPrivateNetwork] lets pages reach loopback and LAN addresses (tests only)
   * @param {Function} [options.spawnImpl] child_process.spawn replacement, for tests
   * @param {string} [options.timezone] IANA time zone pages see (default: this computer's)
   */
  constructor({
    binaryPath, userAgent, allowPrivateNetwork = false, spawnImpl, env = process.env,
    resourcesPath = process.resourcesPath, startTimeoutMs = START_TIMEOUT_MS, timezone = systemTimezone(),
  } = {}) {
    super();
    this._binaryPath = binaryPath;
    this._userAgent = userAgent ? String(userAgent).replace(/[\r\n]+/g, ' ').trim() : '';
    this._allowPrivateNetwork = !!allowPrivateNetwork;
    this._spawn = spawnImpl || childProcess.spawn;
    this._env = env;
    this._resourcesPath = resourcesPath;
    this._startTimeoutMs = startTimeoutMs;
    this._timezone = timezone;
    this._child = null;
    this._endpoint = null;
    this._starting = null;
    this._stopping = null;
    this._stderr = '';
  }

  /** True while the engine is up and answered its readiness check. */
  get running() {
    return !!(this._child && this._endpoint && this._child.exitCode === null && this._child.signalCode === null);
  }

  /** The child's pid, or null. */
  get pid() {
    return this._child ? this._child.pid : null;
  }

  /** Starts the engine (once); resolves { port, token }. */
  start() {
    if (this.running) return Promise.resolve({ ...this._endpoint });
    if (this._starting) return this._starting;
    const starting = (async () => {
      if (this._stopping) await this._stopping;
      const binary = findBinary(this._binaryPath, { env: this._env, resourcesPath: this._resourcesPath });
      if (!binary) throw new Error(NOT_INSTALLED);
      const token = crypto.randomBytes(32).toString('hex');
      try {
        this._endpoint = await this._launch(binary, token);
      } catch (err) {
        // Never retried on a port picked here: see TOO_OLD.
        if (err.unsupportedReadyFile) throw new Error(TOO_OLD);
        throw err;
      }
      return { ...this._endpoint };
    })();
    this._starting = starting;
    const clear = () => { if (this._starting === starting) this._starting = null; };
    starting.then(clear, clear);
    return starting;
  }

  _args(readyFile) {
    // Port 0: the OS picks a free port, which the engine writes to the ready
    // file. --ready-file first, so a binary without it names it as the
    // unknown argument.
    const args = ['serve', '--host', HOST, '--port', '0', '--ready-file', readyFile, '--quiet'];
    if (this._userAgent) args.push('--user-agent', this._userAgent);
    if (this._allowPrivateNetwork) args.push('--allow-private-network');
    return args;
  }

  _launch(binary, token) {
    return new Promise((resolve, reject) => {
      // The ready file's directory (0700) lives only until the engine has announced its port.
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'biclutch-obscura-'));
      readyDirs.add(dir);
      installExitHook();
      const readyFile = path.join(dir, 'ready.json');
      const removeDir = () => {
        readyDirs.delete(dir);
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
      };
      this._stderr = '';
      let child;
      try {
        child = this._spawn(binary, this._args(readyFile), {
          env: childEnv(this._env, token, { timezone: this._timezone }),
          stdio: ['ignore', 'ignore', 'pipe'],
          windowsHide: true,
        });
      } catch (err) {
        removeDir();
        reject(err && err.code === 'ENOENT' ? new Error(NOT_INSTALLED) : err);
        return;
      }
      this._child = child;
      live.add(child);
      installExitHook();
      if (child.stderr) {
        child.stderr.setEncoding('utf8');
        // Kept only for error messages, never logged: pages can print anything.
        child.stderr.on('data', (d) => { this._stderr = (this._stderr + d).slice(-STDERR_KEEP); });
      }
      let done = false;
      const fail = (err) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        removeDir();
        this._kill(child);
        reject(err);
      };
      child.once('error', (err) => {
        fail(err && err.code === 'ENOENT' ? new Error(NOT_INSTALLED)
          : new Error(`The background engine could not start: ${(err && err.message) || err}`));
      });
      child.once('exit', (code, signal) => {
        live.delete(child);
        const wasReady = done && this._child === child && this._endpoint;
        if (this._child === child) {
          this._child = null;
          this._endpoint = null;
        }
        removeDir();
        if (!done) {
          const detail = this._stderr.trim().split('\n').slice(-3).join(' ').slice(0, 500);
          const err = new Error(`The background engine stopped while starting (${signal || `exit code ${code}`})${detail ? `: ${detail}` : '.'}`);
          if (/unexpected argument '--ready-file'|unrecognized.*ready-file/i.test(this._stderr)) err.unsupportedReadyFile = true;
          fail(err);
          return;
        }
        if (wasReady) this.emit('exit', { code, signal });
      });
      const timer = setTimeout(() => fail(new Error('The background engine did not start in time.')), this._startTimeoutMs);
      const deadline = Date.now() + this._startTimeoutMs;
      const poll = async () => {
        while (!done) {
          try {
            // Only the engine can write the ready file (a fresh 0700
            // directory), and it writes it once it holds the port, so the
            // token goes only to the engine.
            const record = this._readReady(readyFile, child.pid);
            if (record && record.host !== HOST) {
              fail(new Error('The background engine is not bound to the loopback address, so it was stopped.'));
              return;
            }
            if (!record) {
              await sleep(POLL_MS);
              continue;
            }
            const boundPort = record.port;
            // Confirms the engine answers, and that it takes our token.
            await getVersion(boundPort, token, Math.max(200, Math.min(2000, deadline - Date.now())));
            if (done) return;
            done = true;
            clearTimeout(timer);
            removeDir();
            resolve({ port: boundPort, token });
            return;
          } catch {
            if (!done) await sleep(POLL_MS * 2);
          }
        }
      };
      poll();
    });
  }

  /** The ready record once Obscura has published it, else null. */
  _readReady(file, pid) {
    let record;
    try { record = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
    if (!record || !Number.isInteger(record.port) || record.port <= 0) return null;
    if (pid && record.pid && record.pid !== pid) return null;
    return record;
  }

  _kill(child) {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    try { child.kill('SIGKILL'); } catch { /* already gone */ }
  }

  /** Stops the engine: SIGTERM, then SIGKILL after a grace period. Resolves once it has exited. */
  stop() {
    if (this._stopping) return this._stopping;
    const child = this._child;
    if (!child) return Promise.resolve();
    this._endpoint = null;
    const stopping = new Promise((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolve();
        return;
      }
      const timer = setTimeout(() => this._kill(child), STOP_GRACE_MS);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
      try { child.kill('SIGTERM'); } catch { this._kill(child); }
    }).then(() => {
      live.delete(child);
      if (this._child === child) this._child = null;
    });
    this._stopping = stopping;
    stopping.then(() => { if (this._stopping === stopping) this._stopping = null; });
    return stopping;
  }

  /** The last few lines the engine wrote to stderr (for error messages; may hold page output). */
  get stderrTail() {
    return this._stderr;
  }
}

module.exports = { ObscuraProcess, findBinary, childEnv, systemTimezone, NOT_INSTALLED, TOO_OLD };
