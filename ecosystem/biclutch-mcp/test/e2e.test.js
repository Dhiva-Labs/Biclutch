'use strict';

// Runs bin/biclutch-mcp.js as an MCP client would: a child process speaking
// newline-delimited JSON-RPC on stdin and stdout, pointed with
// BICLUTCH_SETTINGS at a temporary settings.json for a local MCP server.

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const {
  NOT_RUNNING, TOKEN_REJECTED, NOT_VERIFIED, HELLO_PATH, HELLO_LABEL,
} = require('../lib/stdio-bridge');
const { version } = require('../package.json');

const BIN = path.join(__dirname, '..', 'bin', 'biclutch-mcp.js');
const REAL_SERVER = path.join(__dirname, '..', '..', '..', 'src', 'main', 'agent', 'mcp-server.js');
const PROTOCOL = '2025-06-18';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'biclutch-mcp-e2e-'));
// A home of its own, so nothing here can read the person's real profile.
const home = path.join(dir, 'home');
fs.mkdirSync(home);

function newToken() {
  return crypto.randomBytes(32).toString('hex');
}

let settingsCount = 0;
/**
 * A profile folder of its own with settings.json and, as Biclutch writes it
 * while its MCP server listens, agent-server.json naming a live process (this
 * one) and the settings' port. `server: null` leaves agent-server.json out;
 * an object is written instead of the default.
 */
function writeSettings(settings, { server } = {}) {
  const profile = path.join(dir, `profile-${++settingsCount}`);
  fs.mkdirSync(profile);
  const file = path.join(profile, 'settings.json');
  fs.writeFileSync(file, JSON.stringify(settings, null, 1), { mode: 0o600 });
  const info = server === undefined
    ? { pid: process.pid, port: settings.agents && settings.agents.port, startedAt: Date.now() }
    : server;
  if (info) fs.writeFileSync(path.join(profile, 'agent-server.json'), JSON.stringify(info), { mode: 0o600 });
  return file;
}

/** The pid of a process that has exited. */
function deadPid() {
  const res = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' });
  return Number(res.stdout);
}

function agentsSettings(port, token, mode = 'agents') {
  return { searchEngine: 'ddg', mode, agents: { port, token, blockedHosts: [] } };
}

function childEnv(extra) {
  const env = { ...process.env, HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'AppData', 'Roaming'), XDG_CONFIG_HOME: path.join(home, '.config') };
  delete env.NODE_TEST_CONTEXT;
  delete env.BICLUTCH_SETTINGS;
  return { ...env, ...extra };
}

/**
 * Starts the bin, writes `messages` (objects or raw strings) one per line,
 * ends stdin and resolves once the process exits.
 */
function runBin({ args = [], env = {}, messages = [] } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN, ...args], { env: childEnv(env), stdio: ['pipe', 'pipe', 'pipe'] });
    const out = [];
    const err = [];
    let endedAt = 0;
    child.stdout.on('data', (c) => out.push(c));
    child.stderr.on('data', (c) => err.push(c));
    const killer = setTimeout(() => child.kill('SIGKILL'), 20000);
    child.on('error', (e) => { clearTimeout(killer); reject(e); });
    child.on('close', (code, signal) => {
      clearTimeout(killer);
      resolve({
        code,
        signal,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8'),
        exitMs: endedAt ? Date.now() - endedAt : 0,
      });
    });
    child.stdin.on('error', () => { /* the bin may exit before reading (--help) */ });
    for (const m of messages) child.stdin.write(`${typeof m === 'string' ? m : JSON.stringify(m)}\n`);
    endedAt = Date.now();
    child.stdin.end();
  });
}

/** Every stdout line, parsed; fails when any line is not a JSON object. */
function jsonLines(stdout) {
  assert.ok(stdout === '' || stdout.endsWith('\n'), 'stdout ends with a newline');
  const lines = stdout.split('\n').slice(0, -1);
  return lines.map((line) => {
    let value;
    assert.doesNotThrow(() => { value = JSON.parse(line); }, `stdout line is JSON: ${line}`);
    assert.ok(value && typeof value === 'object' && !Array.isArray(value), `stdout line is a JSON object: ${line}`);
    assert.strictEqual(value.jsonrpc, '2.0');
    return value;
  });
}

const initialize = (id = 1) => ({
  jsonrpc: '2.0', id, method: 'initialize',
  params: { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: 'e2e-test', version: '1.0.0' } },
});
const initialized = { jsonrpc: '2.0', method: 'notifications/initialized' };
const toolsList = (id) => ({ jsonrpc: '2.0', id, method: 'tools/list', params: {} });

const FAKE_TOOLS = [{
  name: 'list_tabs',
  description: 'Lists the tabs handed to the agent.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  annotations: { readOnlyHint: true },
}];

// A stand-in for Biclutch's HTTP MCP endpoint, with the same front-door rules.
// It answers the bridge's server check (POST /mcp-hello) with a proof made
// from its token, or from `helloToken` when a test sets one; checks are
// recorded in `hellos`, everything else in `requests`.
const fake = { server: null, port: 0, token: '', helloToken: null, requests: [], hellos: [] };

function proofFor(token, nonceHex) {
  return crypto.createHmac('sha256', Buffer.from(token, 'utf8'))
    .update(Buffer.concat([Buffer.from(nonceHex, 'hex'), Buffer.from(HELLO_LABEL, 'utf8')]))
    .digest('hex');
}

before(async () => {
  fake.server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      let msg = null;
      try { msg = JSON.parse(body); } catch { /* recorded as null */ }
      const send = (status, data, headers = {}) => {
        const text = data === undefined ? '' : JSON.stringify(data);
        res.writeHead(status, { 'Content-Length': Buffer.byteLength(text), ...(data === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers });
        res.end(text);
      };
      const fail = (status, message) => send(status, { jsonrpc: '2.0', id: null, error: { code: -32000, message } });
      if (req.method === 'POST' && req.url === HELLO_PATH && req.headers.host === `127.0.0.1:${fake.port}` && req.headers.origin === undefined) {
        fake.hellos.push({ headers: req.headers, msg });
        const nonce = msg && typeof msg.nonce === 'string' && /^[0-9a-f]{64}$/.test(msg.nonce) ? msg.nonce : null;
        if (!nonce) return fail(400, 'Bad request.');
        return send(200, { proof: proofFor(fake.helloToken || fake.token, nonce) });
      }
      fake.requests.push({ method: req.method, url: req.url, headers: req.headers, msg });
      if (req.method !== 'POST' || req.url !== '/mcp') return fail(404, 'Not found.');
      if (req.headers.host !== `127.0.0.1:${fake.port}`) return fail(403, 'Bad Host.');
      if (req.headers.origin !== undefined) return fail(403, 'Origin not allowed.');
      if (req.headers.authorization !== `Bearer ${fake.token}`) return fail(401, 'Unauthorized.');
      if (!msg || typeof msg !== 'object') return send(400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      if (!('id' in msg)) return send(202);
      const result = (r) => send(200, { jsonrpc: '2.0', id: msg.id, result: r });
      switch (msg.method) {
        case 'initialize':
          return result({
            protocolVersion: msg.params.protocolVersion,
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: 'biclutch', version: 'fake' },
            instructions: 'Fake Biclutch for tests.',
          });
        case 'tools/list':
          return result({ tools: FAKE_TOOLS });
        case 'ping':
          return result({});
        default:
          return send(200, { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } });
      }
    });
  });
  await new Promise((resolve) => fake.server.listen(0, '127.0.0.1', resolve));
  fake.port = fake.server.address().port;
});

after(async () => {
  if (fake.server) await new Promise((resolve) => fake.server.close(resolve));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('initialize and tools/list go through; stdout carries only JSON-RPC replies', async () => {
  fake.token = newToken();
  fake.requests = [];
  const settingsFile = writeSettings(agentsSettings(fake.port, fake.token));
  const run = await runBin({
    env: { BICLUTCH_SETTINGS: settingsFile },
    messages: [initialize(1), initialized, toolsList(2), { jsonrpc: '2.0', id: 'p-3', method: 'ping' }],
  });
  assert.strictEqual(run.code, 0, run.stderr);
  const replies = jsonLines(run.stdout);
  assert.strictEqual(replies.length, 3, 'the notification gets no reply');

  assert.strictEqual(replies[0].id, 1);
  assert.deepStrictEqual(replies[0].result, {
    protocolVersion: PROTOCOL,
    capabilities: { tools: { listChanged: false } },
    serverInfo: { name: 'biclutch', version: 'fake' },
    instructions: 'Fake Biclutch for tests.',
  });
  assert.strictEqual(replies[1].id, 2);
  assert.deepStrictEqual(replies[1].result, { tools: FAKE_TOOLS });
  assert.deepStrictEqual(replies[2], { jsonrpc: '2.0', id: 'p-3', result: {} });

  // Every message, the notification too, reached the endpoint in order.
  assert.deepStrictEqual(fake.requests.map((r) => r.msg && r.msg.method), ['initialize', 'notifications/initialized', 'tools/list', 'ping']);
  for (const r of fake.requests) {
    assert.strictEqual(r.method, 'POST');
    assert.strictEqual(r.url, '/mcp');
    assert.strictEqual(r.headers.host, `127.0.0.1:${fake.port}`);
    assert.strictEqual(r.headers.authorization, `Bearer ${fake.token}`);
    assert.strictEqual(r.headers.origin, undefined);
    assert.strictEqual(r.headers['content-type'], 'application/json');
    assert.strictEqual(r.headers.accept, 'application/json, text/event-stream');
  }
  assert.ok(!run.stdout.includes(fake.token), 'the token never appears on stdout');
  assert.ok(!run.stderr.includes(fake.token), 'the token never appears on stderr');
  // The bin exits as soon as stdin has ended and the last reply is out.
  assert.ok(run.exitMs < 1500, `exited ${run.exitMs} ms after stdin ended`);
});

test('a missing settings file answers "not running" as JSON-RPC', async () => {
  fake.requests = [];
  const missing = path.join(dir, 'no-such-profile', 'settings.json');
  const run = await runBin({ env: { BICLUTCH_SETTINGS: missing }, messages: [initialize(7), initialized, toolsList(8)] });
  assert.strictEqual(run.code, 0, run.stderr);
  const replies = jsonLines(run.stdout);
  assert.deepStrictEqual(replies, [
    { jsonrpc: '2.0', id: 7, error: { code: -32000, message: NOT_RUNNING } },
    { jsonrpc: '2.0', id: 8, error: { code: -32000, message: NOT_RUNNING } },
  ]);
  assert.match(run.stderr, /\[biclutch-mcp\] initialize: No settings file at /);
  assert.strictEqual(fake.requests.length, 0);
  assert.ok(run.exitMs < 1500, `exited ${run.exitMs} ms after stdin ended`);
});

test('Just browse mode answers "not running" without contacting the port', async () => {
  fake.token = newToken();
  fake.requests = [];
  const settingsFile = writeSettings(agentsSettings(fake.port, fake.token, 'browse'));
  const run = await runBin({ env: { BICLUTCH_SETTINGS: settingsFile }, messages: [initialize(1)] });
  assert.strictEqual(run.code, 0, run.stderr);
  assert.deepStrictEqual(jsonLines(run.stdout), [{ jsonrpc: '2.0', id: 1, error: { code: -32000, message: NOT_RUNNING } }]);
  assert.strictEqual(fake.requests.length, 0);
  assert.ok(!run.stderr.includes(fake.token));
});

test('without agent-server.json from a live Biclutch on that port, the token is never sent', async () => {
  fake.token = newToken();
  const cases = [
    ['no agent-server.json', null, /No agent-server\.json next to the settings file/],
    ['a process that has exited', { pid: deadPid(), port: fake.port, startedAt: Date.now() }, /\(pid \d+\) is not running/],
    ['another port', { pid: process.pid, port: fake.port + 1, startedAt: Date.now() }, /names port \d+, but the settings file says/],
  ];
  for (const [why, server, logged] of cases) {
    fake.requests = [];
    const settingsFile = writeSettings(agentsSettings(fake.port, fake.token), { server });
    const run = await runBin({ env: { BICLUTCH_SETTINGS: settingsFile }, messages: [initialize(1), initialized, toolsList(2)] });
    assert.strictEqual(run.code, 0, run.stderr);
    assert.deepStrictEqual(jsonLines(run.stdout), [
      { jsonrpc: '2.0', id: 1, error: { code: -32000, message: NOT_RUNNING } },
      { jsonrpc: '2.0', id: 2, error: { code: -32000, message: NOT_RUNNING } },
    ], why);
    assert.strictEqual(fake.requests.length, 0, `${why}: nothing reached the port`);
    assert.match(run.stderr, logged, why);
    assert.ok(!run.stdout.includes(fake.token) && !run.stderr.includes(fake.token), why);
  }
});

test('a token the server cannot prove it knows is never sent, and it is not logged', async () => {
  fake.token = newToken();
  fake.requests = [];
  fake.hellos = [];
  const stale = newToken();
  const settingsFile = writeSettings(agentsSettings(fake.port, stale));
  const run = await runBin({ env: { BICLUTCH_SETTINGS: settingsFile }, messages: [initialize(1)] });
  assert.strictEqual(run.code, 0, run.stderr);
  assert.deepStrictEqual(jsonLines(run.stdout), [{ jsonrpc: '2.0', id: 1, error: { code: -32000, message: NOT_VERIFIED } }]);
  assert.strictEqual(fake.requests.length, 0, 'the token went nowhere');
  assert.ok(fake.hellos.length >= 1);
  for (const h of fake.hellos) assert.strictEqual(h.headers.authorization, undefined);
  assert.ok(!run.stdout.includes(stale) && !run.stderr.includes(stale));
});

test('a rejected token is reported, and the token is not logged', async () => {
  // The server proved it knows the settings' token, then turned it down (it
  // changed in between).
  fake.token = newToken();
  const stale = newToken();
  fake.helloToken = stale;
  fake.requests = [];
  try {
    const settingsFile = writeSettings(agentsSettings(fake.port, stale));
    const run = await runBin({ env: { BICLUTCH_SETTINGS: settingsFile }, messages: [initialize(1)] });
    assert.strictEqual(run.code, 0, run.stderr);
    assert.deepStrictEqual(jsonLines(run.stdout), [{ jsonrpc: '2.0', id: 1, error: { code: -32000, message: TOKEN_REJECTED } }]);
    assert.strictEqual(fake.requests.length, 1);
    assert.ok(!run.stdout.includes(stale) && !run.stderr.includes(stale));
  } finally {
    fake.helloToken = null;
  }
});

test('a line that is not JSON gets a parse error and the next message still works', async () => {
  fake.token = newToken();
  const settingsFile = writeSettings(agentsSettings(fake.port, fake.token));
  const run = await runBin({ env: { BICLUTCH_SETTINGS: settingsFile }, messages: ['this is not json', toolsList(4)] });
  assert.strictEqual(run.code, 0, run.stderr);
  const replies = jsonLines(run.stdout);
  assert.deepStrictEqual(replies[0], { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
  assert.deepStrictEqual(replies[1], { jsonrpc: '2.0', id: 4, result: { tools: FAKE_TOOLS } });
});

test('works against Biclutch\'s real MCP server', { skip: fs.existsSync(REAL_SERVER) ? false : 'not inside a Biclutch checkout' }, async () => {
  const { McpServer } = require(REAL_SERVER);
  const token = newToken();
  const server = new McpServer({
    port: 0,
    getToken: () => token,
    serverInfo: { name: 'biclutch', version: 'e2e' },
    tools: [{
      name: 'echo',
      description: 'Echoes its text.',
      inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
      handler: async (args) => ({ content: [{ type: 'text', text: `echo: ${args.text}` }] }),
    }],
  });
  const { port } = await server.start();
  try {
    const settingsFile = writeSettings(agentsSettings(port, token));
    const run = await runBin({
      env: { BICLUTCH_SETTINGS: settingsFile },
      messages: [initialize(1), initialized, toolsList(2), { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'echo', arguments: { text: 'hi' } } }],
    });
    assert.strictEqual(run.code, 0, run.stderr);
    const replies = jsonLines(run.stdout);
    assert.deepStrictEqual(replies.map((r) => r.id), [1, 2, 3]);
    assert.strictEqual(replies[0].result.protocolVersion, PROTOCOL);
    assert.deepStrictEqual(replies[0].result.serverInfo, { name: 'biclutch', version: 'e2e' });
    assert.deepStrictEqual(replies[1].result.tools.map((t) => t.name), ['echo']);
    assert.deepStrictEqual(replies[2].result.content, [{ type: 'text', text: 'echo: hi' }]);
    assert.ok(!run.stdout.includes(token) && !run.stderr.includes(token));
  } finally {
    await server.stop();
  }
});

test('--help and --version print to stdout and exit; unknown arguments fail on stderr', async () => {
  const settingsFile = path.join(dir, 'custom', 'settings.json');
  const help = await runBin({ args: ['--help'], env: { BICLUTCH_SETTINGS: settingsFile } });
  assert.strictEqual(help.code, 0);
  assert.match(help.stdout, /^biclutch-mcp \d+\.\d+\.\d+/);
  assert.match(help.stdout, /Usage:/);
  assert.match(help.stdout, /BICLUTCH_SETTINGS/);
  assert.ok(help.stdout.includes(`${settingsFile} (from BICLUTCH_SETTINGS)`));
  assert.strictEqual(help.stderr, '');

  const defaultHelp = await runBin({ args: ['-h'] });
  assert.strictEqual(defaultHelp.code, 0);
  assert.ok(defaultHelp.stdout.includes(path.join(home, '.config', 'Biclutch', 'settings.json')) || process.platform !== 'linux');

  const ver = await runBin({ args: ['--version'] });
  assert.strictEqual(ver.code, 0);
  assert.strictEqual(ver.stdout, `${version}\n`);

  const bad = await runBin({ args: ['--port', '1234'] });
  assert.strictEqual(bad.code, 2);
  assert.strictEqual(bad.stdout, '');
  assert.match(bad.stderr, /Unknown argument: --port/);
});
