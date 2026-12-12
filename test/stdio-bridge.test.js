'use strict';

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { EventEmitter, once } = require('node:events');
const { PassThrough } = require('node:stream');
const { spawnSync } = require('node:child_process');
const {
  runStdioBridge, NOT_RUNNING, TOKEN_REJECTED, NO_REPLY, SERVER_FILE, NEEDS_UPDATE, NOT_VERIFIED, HELLO_PATH, HELLO_LABEL,
} = require('../src/main/agent/stdio-bridge');
const server = require('../src/main/agent/mcp-server');

const { McpServer } = server;

const TMP_ROOT = path.join(__dirname, '..', '.tmp');
fs.mkdirSync(TMP_ROOT, { recursive: true });
const dir = fs.mkdtempSync(path.join(TMP_ROOT, 'biclutch-stdio-'));
const settingsFile = path.join(dir, 'settings.json');

const TOKEN_A = 'a'.repeat(64);
const TOKEN_B = 'b'.repeat(64);
const ACCEPT = 'application/json, text/event-stream';

const serverFile = path.join(dir, 'agent-server.json');

/**
 * rename, tried again for about a second while Windows briefly holds the
 * file (antivirus, the indexer, a reader), as Biclutch's own JsonStore does.
 */
function renameOver(from, to) {
  for (let attempt = 0; ; attempt++) {
    try {
      return fs.renameSync(from, to);
    } catch (err) {
      if (attempt >= 20 || !['EPERM', 'EBUSY', 'EACCES'].includes(err.code)) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
}

/** Writes agent-server.json as Biclutch does (tmp file + rename); a string goes as it is. */
function writeServerFile(info) {
  const tmp = `${serverFile}.tmp`;
  fs.writeFileSync(tmp, typeof info === 'string' ? info : JSON.stringify(info), { mode: 0o600 });
  renameOver(tmp, serverFile);
}

/**
 * Writes settings.json and, like a Biclutch whose MCP server is listening,
 * agent-server.json naming this (live) process and the settings' port.
 */
function writeSettings(settings) {
  // Like JsonStore: tmp file + rename, so a reader never sees half a file.
  const tmp = `${settingsFile}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(settings, null, 1));
  renameOver(tmp, settingsFile);
  const port = settings && settings.agents ? settings.agents.port : undefined;
  writeServerFile({ pid: process.pid, port, startedAt: Date.now() });
}

/** The pid of a process that has exited. */
function deadPid() {
  const res = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' });
  const pid = Number(res.stdout);
  assert.ok(Number.isInteger(pid) && pid > 0, `no pid from the child: ${JSON.stringify(res.stdout)}`);
  return pid;
}

function agentsSettings(port, token = TOKEN_A, mode = 'agents') {
  return { searchEngine: 'ddg', mode, agents: { port, token, blockedHosts: [] } };
}

function readFileToken() {
  try {
    return JSON.parse(fs.readFileSync(settingsFile, 'utf8')).agents.token;
  } catch {
    return '';
  }
}

// A stand-in for the HTTP MCP endpoint. Like the real server it reads the
// expected token from the settings file on every request, unless a test sets
// `mimic.expectToken`. `mimic.behavior(msg, req, res)` can take over a reply.
// It answers the bridge's server check (POST /mcp-hello) with a proof made
// from the settings file's token, or from `mimic.helloToken`; with
// `mimic.hello = false` it has no /mcp-hello, like a Biclutch from before the
// check. Checks are recorded in `mimic.hellos`, everything else in `requests`.
const mimic = {
  server: null,
  port: 0,
  requests: [],
  hellos: [],
  inFlight: 0,
  maxInFlight: 0,
  expectToken: null,
  helloToken: null,
  hello: true,
  behavior: null,
};

function proofFor(token, nonceHex) {
  return crypto.createHmac('sha256', Buffer.from(token, 'utf8'))
    .update(Buffer.concat([Buffer.from(nonceHex, 'hex'), Buffer.from(HELLO_LABEL, 'utf8')]))
    .digest('hex');
}

function startMimic() {
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      const body = Buffer.concat(chunks).toString('utf8');
      let msg = null;
      try { msg = JSON.parse(body); } catch { /* checked by the tests */ }
      if (req.url === HELLO_PATH && mimic.hello) {
        mimic.hellos.push({ method: req.method, headers: req.headers, body, remote: req.socket.remotePort });
        const token = mimic.helloToken === null ? readFileToken() : mimic.helloToken;
        const text = JSON.stringify({ proof: proofFor(token, (msg && msg.nonce) || '') });
        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text) });
        res.end(text);
        return;
      }
      mimic.requests.push({ method: req.method, url: req.url, headers: req.headers, body, msg, remote: req.socket.remotePort });
      mimic.inFlight++;
      mimic.maxInFlight = Math.max(mimic.maxInFlight, mimic.inFlight);
      const reply = (status, data, headers = {}) => {
        mimic.inFlight--;
        const text = data === undefined ? '' : (typeof data === 'string' ? data : JSON.stringify(data));
        const out = { 'Content-Length': Buffer.byteLength(text), ...headers };
        if (data !== undefined && !out['Content-Type']) out['Content-Type'] = 'application/json';
        res.writeHead(status, out);
        res.end(text);
      };
      if (req.method !== 'POST' || req.url !== '/mcp') return reply(404, { jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Not found.' } });
      if (req.headers.host !== `127.0.0.1:${mimic.port}`) return reply(403, { jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Bad Host.' } });
      if (req.headers.origin !== undefined) return reply(403, { jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Origin.' } });
      const expected = mimic.expectToken === null ? readFileToken() : mimic.expectToken;
      if (!expected || req.headers.authorization !== `Bearer ${expected}`) {
        return reply(401, { jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Unauthorized.' } }, { 'WWW-Authenticate': 'Bearer' });
      }
      if (mimic.behavior) {
        const handled = await mimic.behavior(msg, req, reply);
        if (handled !== false) return undefined;
      }
      if (msg === null || typeof msg !== 'object') return reply(400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      if (!Object.prototype.hasOwnProperty.call(msg, 'id')) return reply(202);
      return reply(200, { jsonrpc: '2.0', id: msg.id, result: { method: msg.method, params: msg.params === undefined ? null : msg.params } });
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      mimic.server = server;
      mimic.port = server.address().port;
      resolve();
    });
  });
}

/** A port nothing listens on: bind one, then close it. */
function closedPort() {
  return new Promise((resolve) => {
    const s = http.createServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

before(startMimic);

after(async () => {
  mimic.server.closeAllConnections();
  await new Promise((resolve) => mimic.server.close(resolve));
  fs.rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
  mimic.requests = [];
  mimic.hellos = [];
  mimic.inFlight = 0;
  mimic.maxInFlight = 0;
  mimic.expectToken = null;
  mimic.helloToken = null;
  mimic.hello = true;
  mimic.behavior = null;
  writeSettings(agentsSettings(mimic.port));
});

/** Collects output lines; `next(n)` waits until n lines have arrived. */
function collect(stream) {
  const events = new EventEmitter();
  const lines = [];
  let partial = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk) => {
    partial += chunk;
    let nl;
    while ((nl = partial.indexOf('\n')) !== -1) {
      lines.push(partial.slice(0, nl));
      partial = partial.slice(nl + 1);
      events.emit('line');
    }
  });
  return {
    lines,
    partial: () => partial,
    json: () => lines.map((l) => JSON.parse(l)),
    async next(n) {
      while (lines.length < n) await once(events, 'line');
      return JSON.parse(lines[n - 1]);
    },
  };
}

function startBridge(options = {}) {
  const input = new PassThrough();
  const output = new PassThrough();
  const out = collect(output);
  const logs = [];
  const done = runStdioBridge({
    settingsFile,
    input,
    output,
    errorLog: (text) => logs.push(text),
    ...options,
  });
  return { input, output, out, logs, done };
}

function send(input, msg) {
  input.write(`${typeof msg === 'string' ? msg : JSON.stringify(msg)}\n`);
}

/** Only complete JSON lines ever reach the output. */
function assertOnlyJsonLines(out) {
  assert.strictEqual(out.partial(), '', 'output ends with a newline');
  for (const line of out.lines) {
    assert.ok(line.length > 0, 'no blank output lines');
    assert.doesNotThrow(() => JSON.parse(line), `output line is JSON: ${line.slice(0, 80)}`);
  }
}

const req = (id, method, params) => ({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) });
const note = (method) => ({ jsonrpc: '2.0', method });

test('forwards requests with the documented headers and re-reads the token for every message', { timeout: 10000 }, async () => {
  const b = startBridge();
  send(b.input, req(1, 'initialize', { protocolVersion: '2025-06-18' }));
  const first = await b.out.next(1);
  assert.deepStrictEqual(first, {
    jsonrpc: '2.0', id: 1, result: { method: 'initialize', params: { protocolVersion: '2025-06-18' } },
  });

  // Biclutch regenerated the token between two messages.
  writeSettings(agentsSettings(mimic.port, TOKEN_B));
  send(b.input, req('two', 'tools/list'));
  const second = await b.out.next(2);
  assert.strictEqual(second.id, 'two');
  assert.strictEqual(second.result.method, 'tools/list');
  b.input.end();
  await b.done;

  assert.strictEqual(mimic.requests.length, 2);
  for (const r of mimic.requests) {
    assert.strictEqual(r.method, 'POST');
    assert.strictEqual(r.url, '/mcp');
    assert.strictEqual(r.headers.host, `127.0.0.1:${mimic.port}`);
    assert.strictEqual(r.headers['content-type'], 'application/json');
    assert.strictEqual(r.headers.accept, ACCEPT);
    assert.strictEqual(r.headers.origin, undefined);
  }
  assert.strictEqual(mimic.requests[0].headers.authorization, `Bearer ${TOKEN_A}`);
  assert.strictEqual(mimic.requests[1].headers.authorization, `Bearer ${TOKEN_B}`);
  // The body is the client's line as it was sent.
  assert.strictEqual(mimic.requests[1].body, JSON.stringify(req('two', 'tools/list')));
  assert.strictEqual(b.out.lines.length, 2);
  assertOnlyJsonLines(b.out);
  assert.ok(!b.logs.join('\n').includes(TOKEN_A) && !b.logs.join('\n').includes(TOKEN_B), 'tokens never logged');
});

test('handles partial lines, several lines per chunk, blank lines and a final line without a newline', { timeout: 10000 }, async () => {
  const b = startBridge();
  const text = [
    JSON.stringify(req(1, 'tools/call', { name: 'type', arguments: { text: 'héllo ✓ 日本' } })),
    JSON.stringify(note('notifications/initialized')),
    '',
    '   ',
    `${JSON.stringify(req(2, 'ping'))}\r`,
    '',
    JSON.stringify(req(3, 'tools/list')),
  ].join('\n');
  // Seven-byte slices split lines and multi-byte characters alike.
  const bytes = Buffer.from(text, 'utf8');
  for (let i = 0; i < bytes.length; i += 7) b.input.write(bytes.subarray(i, i + 7));
  b.input.end();
  await b.done;

  const replies = b.out.json();
  assert.deepStrictEqual(replies.map((r) => r.id), [1, 2, 3]);
  assert.strictEqual(replies[0].result.params.arguments.text, 'héllo ✓ 日本');
  assert.deepStrictEqual(mimic.requests.map((r) => r.msg.method), ['tools/call', 'notifications/initialized', 'ping', 'tools/list']);
  assertOnlyJsonLines(b.out);
});

test('several complete lines in one chunk are each answered', { timeout: 10000 }, async () => {
  const b = startBridge();
  b.input.write(`${JSON.stringify(req(1, 'ping'))}\n${JSON.stringify(req(2, 'ping'))}\n${JSON.stringify(req(3, 'ping'))}\n`);
  b.input.end();
  await b.done;
  assert.deepStrictEqual(b.out.json().map((r) => r.id), [1, 2, 3]);
  assertOnlyJsonLines(b.out);
});

test('notifications and client responses produce no output', { timeout: 10000 }, async () => {
  const b = startBridge();
  send(b.input, note('notifications/initialized'));
  send(b.input, { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 9 } });
  send(b.input, { jsonrpc: '2.0', id: 'srv-1', result: {} });
  b.input.end();
  await b.done;
  assert.strictEqual(mimic.requests.length, 3);
  assert.strictEqual(b.out.lines.length, 0);
});

test('handles one message at a time, in order, and answers everything before resolving', { timeout: 10000 }, async () => {
  mimic.behavior = async (msg, r, reply) => {
    if (msg.id === 1) await new Promise((resolve) => setTimeout(resolve, 150));
    return false;
  };
  const b = startBridge();
  b.input.write(`${JSON.stringify(req(1, 'slow'))}\n${JSON.stringify(req(2, 'fast'))}\n`);
  send(b.input, note('notifications/initialized'));
  // The input ends while the first request is still in flight.
  b.input.end();
  await b.done;
  assert.strictEqual(mimic.maxInFlight, 1);
  assert.deepStrictEqual(b.out.json().map((r) => r.id), [1, 2]);
  assert.deepStrictEqual(mimic.requests.map((r) => r.msg.method), ['slow', 'fast', 'notifications/initialized']);
  assertOnlyJsonLines(b.out);
});

test('invalid JSON lines get a parse error with id null and the bridge keeps going', { timeout: 10000 }, async () => {
  const b = startBridge();
  send(b.input, 'this is not json');
  send(b.input, '{"jsonrpc":"2.0","id":4,"method":');
  send(b.input, req(5, 'ping'));
  send(b.input, '[{"jsonrpc":"2.0","id":6,"method":"ping"}]');
  send(b.input, '42');
  b.input.end();
  await b.done;
  const [bad, truncated, ok, batch, scalar] = b.out.json();
  assert.deepStrictEqual(bad, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
  assert.deepStrictEqual(truncated, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
  assert.strictEqual(ok.id, 5);
  assert.strictEqual(batch.id, null);
  assert.strictEqual(batch.error.code, -32600);
  assert.strictEqual(scalar.id, null);
  assert.strictEqual(scalar.error.code, -32700);
  // Only the valid message went to Biclutch.
  assert.strictEqual(mimic.requests.length, 1);
  assertOnlyJsonLines(b.out);
});

test('agents mode off, a missing settings file and a refused connection all say Biclutch is not running', { timeout: 10000 }, async () => {
  const notRunning = (id) => ({ jsonrpc: '2.0', id, error: { code: -32000, message: NOT_RUNNING } });
  const b = startBridge();

  writeSettings(agentsSettings(mimic.port, TOKEN_A, 'browse'));
  send(b.input, req(1, 'initialize'));
  send(b.input, note('notifications/initialized'));
  assert.deepStrictEqual(await b.out.next(1), notRunning(1));

  writeSettings(agentsSettings(mimic.port, TOKEN_A, null));
  send(b.input, req(2, 'initialize'));
  assert.deepStrictEqual(await b.out.next(2), notRunning(2));

  fs.rmSync(settingsFile);
  send(b.input, req(3, 'initialize'));
  send(b.input, note('notifications/initialized'));
  assert.deepStrictEqual(await b.out.next(3), notRunning(3));

  fs.writeFileSync(settingsFile, '{ not json');
  send(b.input, req(4, 'initialize'));
  assert.deepStrictEqual(await b.out.next(4), notRunning(4));

  writeSettings(agentsSettings(mimic.port, ''));
  send(b.input, req(5, 'initialize'));
  assert.deepStrictEqual(await b.out.next(5), notRunning(5));

  writeSettings(agentsSettings(await closedPort()));
  send(b.input, req(6, 'initialize'));
  send(b.input, note('notifications/initialized'));
  // The bridge reads the settings for the notification only after it has
  // answered request 6. Waiting for a request sent after the notification
  // means the settings are not rewritten until that read is over.
  send(b.input, req(7, 'initialize'));
  assert.deepStrictEqual(await b.out.next(6), notRunning(6));
  assert.deepStrictEqual(await b.out.next(7), notRunning(7));

  // Turning agents mode on again works without restarting the bridge.
  writeSettings(agentsSettings(mimic.port));
  send(b.input, req(8, 'ping'));
  assert.strictEqual((await b.out.next(8)).result.method, 'ping');

  b.input.end();
  await b.done;
  assert.strictEqual(b.out.lines.length, 8);
  assert.strictEqual(mimic.requests.length, 1, 'only the last request reached the server');
  assert.ok(b.logs.length >= 6, 'diagnostics went to the error log');
  assert.ok(b.logs.some((l) => l.includes('refused')));
  assert.ok(!b.logs.join('\n').includes(TOKEN_A), 'the token is never logged');
  assertOnlyJsonLines(b.out);
});

test('a 401 says the connection token was rejected', { timeout: 10000 }, async () => {
  // The server proved it knows the settings' token, then turned it down (it
  // changed in between).
  mimic.expectToken = 'f'.repeat(64);
  const b = startBridge();
  send(b.input, req(1, 'initialize'));
  send(b.input, note('notifications/initialized'));
  b.input.end();
  await b.done;
  assert.deepStrictEqual(b.out.json(), [{ jsonrpc: '2.0', id: 1, error: { code: -32000, message: TOKEN_REJECTED } }]);
  assert.strictEqual(mimic.requests.length, 2);
  assertOnlyJsonLines(b.out);
});

test('HTTP error replies are answered with the request id', { timeout: 10000 }, async () => {
  mimic.behavior = async (msg, r, reply) => {
    if (msg.method === 'bad-version') return reply(400, { jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Unsupported MCP-Protocol-Version: 1999' } });
    if (msg.method === 'crash') return reply(500, 'oops', { 'Content-Type': 'text/plain' });
    if (msg.method === 'empty') return reply(503);
    return false;
  };
  const b = startBridge();
  send(b.input, req(1, 'bad-version'));
  send(b.input, req(2, 'crash'));
  send(b.input, req(3, 'empty'));
  send(b.input, req(4, 'ping'));
  b.input.end();
  await b.done;
  assert.deepStrictEqual(b.out.json(), [
    { jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'Unsupported MCP-Protocol-Version: 1999' } },
    { jsonrpc: '2.0', id: 2, error: { code: -32000, message: 'Biclutch error 500.' } },
    { jsonrpc: '2.0', id: 3, error: { code: -32000, message: 'Biclutch error 503.' } },
    { jsonrpc: '2.0', id: 4, result: { method: 'ping', params: null } },
  ]);
  assertOnlyJsonLines(b.out);
});

test('an event-stream reply is written as one JSON line per event', { timeout: 10000 }, async () => {
  mimic.behavior = async (msg, r, reply) => {
    const progress = { jsonrpc: '2.0', method: 'notifications/progress', params: { progress: 1 } };
    const result = { jsonrpc: '2.0', id: msg.id, result: { text: 'line one\nline two' } };
    reply(200, `: keep-alive\n\nevent: message\ndata: ${JSON.stringify(progress)}\n\nevent: message\ndata: ${JSON.stringify(result)}\n\n`, {
      'Content-Type': 'text/event-stream',
    });
  };
  const b = startBridge();
  send(b.input, req(1, 'tools/call'));
  b.input.end();
  await b.done;
  const lines = b.out.json();
  assert.strictEqual(lines.length, 2);
  assert.strictEqual(lines[0].method, 'notifications/progress');
  assert.deepStrictEqual(lines[1], { jsonrpc: '2.0', id: 1, result: { text: 'line one\nline two' } });
  assertOnlyJsonLines(b.out);
});

test('a request whose reply holds no response still gets an error for its id', { timeout: 10000 }, async () => {
  const progress = { jsonrpc: '2.0', method: 'notifications/progress', params: { progress: 1 } };
  const serverRequest = { jsonrpc: '2.0', id: 'srv-1', method: 'sampling/createMessage', params: {} };
  const stream = (body) => new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  const fetchImpl = async (url, init) => {
    const msg = JSON.parse(init.body);
    switch (msg.id) {
      case 1: return new Response('', { status: 200 });
      case 2: return stream(': nothing\n\n');
      case 3: return stream(`data: ${JSON.stringify(progress)}\n\n`);
      case 4: return new Response(JSON.stringify(serverRequest), { status: 200, headers: { 'Content-Type': 'application/json' } });
      case 5: return new Response(null, { status: 202 });
      default:
        if (!('id' in msg)) return new Response('', { status: 202 });
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }), { status: 200 });
    }
  };
  const b = startBridge({ fetchImpl });
  for (let id = 1; id <= 5; id++) send(b.input, req(id, 'tools/call'));
  // Notifications and client responses still get nothing, whatever the reply.
  send(b.input, note('notifications/initialized'));
  send(b.input, { jsonrpc: '2.0', id: 'srv-0', result: {} });
  send(b.input, req(6, 'ping'));
  b.input.end();
  await b.done;
  const noReply = (id) => ({ jsonrpc: '2.0', id, error: { code: -32000, message: NO_REPLY } });
  assert.deepStrictEqual(b.out.json(), [
    noReply(1),
    noReply(2),
    progress,
    noReply(3),
    serverRequest,
    noReply(4),
    noReply(5),
    { jsonrpc: '2.0', id: 6, result: {} },
  ]);
  assert.strictEqual(b.logs.filter((l) => l.includes('no JSON-RPC response')).length, 5);
  assertOnlyJsonLines(b.out);
});

test('a message over 1 MiB is answered without reaching Biclutch', { timeout: 10000 }, async () => {
  const b = startBridge();
  send(b.input, req(1, 'tools/call', { name: 'type', arguments: { text: 'x'.repeat(1024 * 1024) } }));
  send(b.input, req(2, 'ping'));
  b.input.end();
  await b.done;
  const [big, ping] = b.out.json();
  assert.deepStrictEqual(big, { jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'The message is larger than 1 MiB.' } });
  assert.strictEqual(ping.id, 2);
  assert.strictEqual(mimic.requests.length, 1);
});

test('a line that keeps growing past 16 MiB is dropped and answered with id null', { timeout: 20000 }, async () => {
  const b = startBridge();
  const piece = 'x'.repeat(1024 * 1024);
  for (let i = 0; i < 17; i++) b.input.write(piece);
  b.input.write('\n');
  send(b.input, req(2, 'ping'));
  b.input.end();
  await b.done;
  const [dropped, ping] = b.out.json();
  assert.strictEqual(dropped.id, null);
  assert.strictEqual(dropped.error.code, -32600);
  assert.strictEqual(ping.id, 2);
  assert.strictEqual(mimic.requests.length, 1);
  assertOnlyJsonLines(b.out);
});

test('uses the injected fetchImpl with exactly the documented request', { timeout: 10000 }, async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    const msg = JSON.parse(init.body);
    if (!('id' in msg)) return new Response(null, { status: 202 });
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    });
  };
  const b = startBridge({ fetchImpl });
  send(b.input, req(1, 'ping'));
  send(b.input, note('notifications/initialized'));
  b.input.end();
  await b.done;
  assert.deepStrictEqual(b.out.json(), [{ jsonrpc: '2.0', id: 1, result: {} }]);
  assert.strictEqual(calls.length, 2);
  // The server check never goes through the injected fetch.
  assert.strictEqual(mimic.hellos.length, 1);
  for (const { url, init } of calls) {
    assert.strictEqual(url, `http://127.0.0.1:${mimic.port}/mcp`);
    assert.strictEqual(init.method, 'POST');
    assert.deepStrictEqual(init.headers, {
      Authorization: `Bearer ${TOKEN_A}`,
      'Content-Type': 'application/json',
      Accept: ACCEPT,
    });
    assert.ok(!Object.keys(init.headers).some((h) => h.toLowerCase() === 'origin'));
    assert.strictEqual(init.redirect, 'error');
  }
  assert.strictEqual(calls[0].init.body, JSON.stringify(req(1, 'ping')));
});

test('a port that is missing, zero or invalid in the settings means not running, and the token goes nowhere', { timeout: 10000 }, async () => {
  const urls = [];
  const fetchImpl = async (url, init) => {
    urls.push(url);
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: JSON.parse(init.body).id, result: {} }), { status: 200 });
  };
  const b = startBridge({ fetchImpl });
  const ports = [undefined, null, 0, -1, 65536, 70000, 1.5, 'nope', '', [], {}];
  let id = 0;
  for (const port of ports) {
    id++;
    const agents = { token: TOKEN_A };
    if (port !== undefined) agents.port = port;
    writeSettings({ mode: 'agents', agents });
    send(b.input, req(id, 'ping'));
    send(b.input, note('notifications/initialized'));
    assert.deepStrictEqual(await b.out.next(id), { jsonrpc: '2.0', id, error: { code: -32000, message: NOT_RUNNING } },
      `port ${JSON.stringify(port)}`);
  }
  // The settings file before agents mode first started: the default port 0.
  writeSettings(agentsSettings(0));
  send(b.input, req(++id, 'tools/list'));
  assert.deepStrictEqual(await b.out.next(id), { jsonrpc: '2.0', id, error: { code: -32000, message: NOT_RUNNING } });
  assert.deepStrictEqual(urls, []);
  assert.ok(b.logs.some((line) => /no valid agents port/.test(line)), b.logs.join('\n'));
  assert.ok(!b.logs.some((line) => line.includes(TOKEN_A)), 'the token is never logged');

  // Once Biclutch has picked its port, the same bridge reaches it.
  writeSettings(agentsSettings(mimic.port));
  send(b.input, req(++id, 'ping'));
  b.input.end();
  await b.done;
  assert.deepStrictEqual(urls, [`http://127.0.0.1:${mimic.port}/mcp`]);
  assert.strictEqual(mimic.hellos.length, 1, 'the server was checked only once it could be reached');
  assert.strictEqual(b.out.lines.length, id);
});

test('the token goes only to a port that agent-server.json shows a live Biclutch listening on', { timeout: 10000 }, async () => {
  assert.strictEqual(SERVER_FILE, 'agent-server.json');
  const notRunning = (id) => ({ jsonrpc: '2.0', id, error: { code: -32000, message: NOT_RUNNING } });
  const b = startBridge();
  let id = 0;
  const refused = async (setup, why) => {
    setup();
    send(b.input, req(++id, 'initialize'));
    assert.deepStrictEqual(await b.out.next(id), notRunning(id), why);
  };
  // Biclutch quit (or never listened): the settings keep the port, the file is gone.
  await refused(() => fs.rmSync(serverFile), 'no agent-server.json');
  // Biclutch crashed: the file names a process that has exited.
  await refused(() => writeServerFile({ pid: deadPid(), port: mimic.port, startedAt: Date.now() }), 'dead pid');
  // The file is for another port than the settings name.
  await refused(() => writeServerFile({ pid: process.pid, port: mimic.port + 1, startedAt: Date.now() }), 'other port');
  await refused(() => writeServerFile({ pid: process.pid, port: String(mimic.port) + '0' }), 'port as text');
  // Not JSON, or no usable pid.
  await refused(() => writeServerFile('{ nope'), 'not JSON');
  await refused(() => writeServerFile({ port: mimic.port }), 'no pid');
  await refused(() => writeServerFile({ pid: 0, port: mimic.port }), 'pid 0');
  await refused(() => writeServerFile({ pid: -1, port: mimic.port }), 'negative pid');
  await refused(() => writeServerFile({ pid: 'self', port: mimic.port }), 'pid as a word');
  await refused(() => writeServerFile([process.pid, mimic.port]), 'an array');
  // Nothing was ever sent to the port, so a program squatting on it learned nothing.
  assert.strictEqual(mimic.requests.length, 0, 'no request reached the port');
  assert.strictEqual(mimic.hellos.length, 0, 'not even the server check');

  // Biclutch starts listening again: the same bridge connects.
  writeServerFile({ pid: process.pid, port: mimic.port, startedAt: Date.now() });
  send(b.input, req(++id, 'ping'));
  assert.strictEqual((await b.out.next(id)).result.method, 'ping');
  b.input.end();
  await b.done;
  assert.strictEqual(mimic.requests.length, 1);
  const log = b.logs.join('\n');
  assert.match(log, /No agent-server\.json next to the settings file/);
  assert.match(log, /\(pid \d+\) is not running/);
  assert.match(log, /names port \d+, but the settings file says \d+/);
  assert.match(log, /agent-server\.json is not valid JSON/);
  assert.match(log, /agent-server\.json has no valid pid/);
  assert.ok(!log.includes(TOKEN_A), 'the token is never logged');
  assertOnlyJsonLines(b.out);
});

test('agent-server.json is looked for next to the settings file, wherever that is', { timeout: 10000 }, async () => {
  const other = fs.mkdtempSync(path.join(TMP_ROOT, 'biclutch-stdio-profile-'));
  try {
    const file = path.join(other, 'settings.json');
    fs.writeFileSync(file, JSON.stringify(agentsSettings(mimic.port)));
    // The test folder's own agent-server.json does not count for another profile.
    const b = startBridge({ settingsFile: file });
    send(b.input, req(1, 'ping'));
    assert.deepStrictEqual(await b.out.next(1), { jsonrpc: '2.0', id: 1, error: { code: -32000, message: NOT_RUNNING } });
    fs.writeFileSync(path.join(other, SERVER_FILE), JSON.stringify({ pid: process.pid, port: mimic.port, startedAt: Date.now() }));
    send(b.input, req(2, 'ping'));
    assert.strictEqual((await b.out.next(2)).result.method, 'ping');
    b.input.end();
    await b.done;
    assert.strictEqual(mimic.requests.length, 1);
  } finally {
    fs.rmSync(other, { recursive: true, force: true });
  }
});

test('a request that gets no answer times out with an error reply', { timeout: 10000 }, async () => {
  const fetchImpl = (url, init) => new Promise((resolve, reject) => {
    init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
  });
  const b = startBridge({ fetchImpl, requestTimeoutMs: 50 });
  send(b.input, req(1, 'tools/call'));
  send(b.input, req(2, 'ping'));
  b.input.end();
  await b.done;
  const replies = b.out.json();
  assert.deepStrictEqual(replies.map((r) => r.id), [1, 2]);
  for (const r of replies) {
    assert.strictEqual(r.error.code, -32000);
    assert.match(r.error.message, /did not answer/);
  }
});

test('other connection failures get an error reply naming the cause', { timeout: 10000 }, async () => {
  const fetchImpl = async () => { throw new TypeError('fetch failed', { cause: Object.assign(new Error('reset'), { code: 'ECONNRESET' }) }); };
  const b = startBridge({ fetchImpl });
  send(b.input, req(1, 'ping'));
  b.input.end();
  await b.done;
  const [reply] = b.out.json();
  assert.strictEqual(reply.id, 1);
  assert.strictEqual(reply.error.code, -32000);
  assert.match(reply.error.message, /ECONNRESET/);
});

test('works end to end against the real MCP server, which refuses an Origin header', { timeout: 10000 }, async () => {
  const server = new McpServer({
    port: 0,
    getToken: readFileToken,
    tools: [{
      name: 'echo',
      description: 'Echoes.',
      inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
      handler: async (args) => ({ content: [{ type: 'text', text: `echo: ${args.text}` }] }),
    }],
    serverInfo: { name: 'biclutch-test', version: '0.0.1' },
  });
  const { port } = await server.start();
  try {
    writeSettings(agentsSettings(port));
    const b = startBridge();
    send(b.input, req(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } }));
    const init = await b.out.next(1);
    assert.strictEqual(init.result.protocolVersion, '2025-06-18');
    assert.strictEqual(init.result.serverInfo.name, 'biclutch-test');
    send(b.input, note('notifications/initialized'));
    send(b.input, req(2, 'tools/list'));
    assert.deepStrictEqual((await b.out.next(2)).result.tools.map((t) => t.name), ['echo']);

    writeSettings(agentsSettings(port, TOKEN_B));
    send(b.input, req(3, 'tools/call', { name: 'echo', arguments: { text: 'hi' } }));
    assert.deepStrictEqual((await b.out.next(3)).result, { content: [{ type: 'text', text: 'echo: hi' }] });

    send(b.input, req(4, 'nope/method'));
    assert.strictEqual((await b.out.next(4)).error.code, -32601);
    b.input.end();
    await b.done;
    assert.strictEqual(b.out.lines.length, 4);
    assertOnlyJsonLines(b.out);
  } finally {
    await server.stop();
  }
});

test('rejects bad arguments up front', async () => {
  const io = () => ({ input: new PassThrough(), output: new PassThrough() });
  await assert.rejects(runStdioBridge({ ...io() }), TypeError);
  await assert.rejects(runStdioBridge({ settingsFile, output: new PassThrough() }), TypeError);
  await assert.rejects(runStdioBridge({ settingsFile, input: new PassThrough() }), TypeError);
  await assert.rejects(runStdioBridge({ settingsFile, ...io(), fetchImpl: 'nope' }), TypeError);
});

test('the server proves it knows the token before the token is sent, and quick messages share one checked connection', { timeout: 10000 }, async () => {
  const b = startBridge();
  send(b.input, req(1, 'initialize'));
  send(b.input, note('notifications/initialized'));
  send(b.input, req(2, 'tools/list'));
  assert.strictEqual((await b.out.next(2)).result.method, 'tools/list');
  assert.strictEqual(mimic.hellos.length, 1, 'one check for messages that follow each other closely');
  const [hello] = mimic.hellos;
  assert.strictEqual(hello.method, 'POST');
  assert.strictEqual(hello.headers.authorization, undefined, 'the check carries no token');
  assert.strictEqual(hello.headers.origin, undefined);
  assert.match(JSON.parse(hello.body).nonce, /^[0-9a-f]{64}$/);
  // Every message went over the connection the check was answered on.
  for (const r of mimic.requests) assert.strictEqual(r.remote, hello.remote);

  // A new token means a new check, with a new nonce.
  writeSettings(agentsSettings(mimic.port, TOKEN_B));
  send(b.input, req(3, 'ping'));
  assert.strictEqual((await b.out.next(3)).result.method, 'ping');
  assert.strictEqual(mimic.hellos.length, 2);
  assert.notStrictEqual(JSON.parse(mimic.hellos[1].body).nonce, JSON.parse(hello.body).nonce);
  assert.strictEqual(mimic.requests[3].headers.authorization, `Bearer ${TOKEN_B}`);
  b.input.end();
  await b.done;
  assertOnlyJsonLines(b.out);
});

test('a server that cannot prove it knows the token never gets it, and a Biclutch without the check is told to update', { timeout: 10000 }, async () => {
  const b = startBridge();
  // Something that does not know the settings' token answers on the port.
  mimic.helloToken = 'e'.repeat(64);
  send(b.input, req(1, 'initialize'));
  assert.deepStrictEqual(await b.out.next(1), { jsonrpc: '2.0', id: 1, error: { code: -32000, message: NOT_VERIFIED } });
  // Tried once more with the settings read again (the token may have just changed).
  assert.strictEqual(mimic.hellos.length, 2);
  // A Biclutch from before the server check (no /mcp-hello).
  mimic.helloToken = null;
  mimic.hello = false;
  send(b.input, req(2, 'initialize'));
  assert.deepStrictEqual(await b.out.next(2), { jsonrpc: '2.0', id: 2, error: { code: -32000, message: NEEDS_UPDATE } });
  assert.strictEqual(mimic.requests.filter((r) => r.url === '/mcp').length, 0, 'the token was never sent');
  // It works again once the server proves itself.
  mimic.hello = true;
  send(b.input, req(3, 'ping'));
  assert.strictEqual((await b.out.next(3)).result.method, 'ping');
  b.input.end();
  await b.done;
  // The old server saw only the check; the one message went once it could prove itself.
  assert.deepStrictEqual(mimic.requests.map((r) => r.url), [HELLO_PATH, '/mcp']);
  assert.strictEqual(mimic.requests[0].headers.authorization, undefined);
  const log = b.logs.join('\n');
  assert.match(log, /does not match the token in the settings file/);
  assert.match(log, /HTTP 404 from \/mcp-hello/);
  assert.ok(!log.includes(TOKEN_A), 'the token is never logged');
  assertOnlyJsonLines(b.out);
});

test('the bridge and the server agree on the check', () => {
  assert.strictEqual(HELLO_PATH, server.HELLO_PATH);
  assert.strictEqual(HELLO_LABEL, server.HELLO_LABEL);
  const nonce = crypto.randomBytes(32);
  assert.strictEqual(server.helloProof(TOKEN_A, nonce).toString('hex'), proofFor(TOKEN_A, nonce.toString('hex')));
});
