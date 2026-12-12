'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const {
  McpServer, PROTOCOL_VERSIONS, MAX_BODY_BYTES, MAX_CONNECTIONS, HARD_MAX_CONNECTIONS, REQUEST_TIMEOUT_MS, IDLE_TIMEOUT_MS,
} = require('../src/main/agent/mcp-server');

const TOKEN = 'a'.repeat(64);
const agent = new http.Agent({ keepAlive: true });

const calls = [];
const tools = [
  {
    name: 'echo',
    description: 'Echoes its arguments.',
    inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
    annotations: { readOnlyHint: true },
    handler: async (args) => {
      calls.push(['handler', 'echo', args]);
      return { content: [{ type: 'text', text: JSON.stringify(args) }] };
    },
  },
  {
    name: 'fail',
    description: 'Always throws.',
    inputSchema: { type: 'object' },
    handler: () => { throw new Error('boom'); },
  },
  {
    name: 'invalid',
    description: 'Returns something that is not a tool result.',
    inputSchema: { type: 'object' },
    handler: async () => 'nope',
  },
];

let server;
let port;
let currentToken = TOKEN;

before(async () => {
  server = new McpServer({
    port: 0,
    getToken: () => currentToken,
    tools,
    serverInfo: { name: 'biclutch-test', version: '1.2.3' },
    instructions: 'Use list_tabs first.',
    onCall: (name, args) => calls.push(['onCall', name, args]),
  });
  ({ port } = await server.start());
});

after(async () => {
  await server.stop();
  agent.destroy();
});

/**
 * One HTTP request. `headers` entries set to null are left out. A JSON-able
 * `body` is stringified; strings and Buffers go as they are.
 */
function request(p, { method = 'POST', path = '/mcp', headers = {}, body, setHost = true } = {}) {
  const merged = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json', ...headers };
  for (const key of Object.keys(merged)) if (merged[key] === null) delete merged[key];
  let data;
  if (body !== undefined) data = Buffer.isBuffer(body) || typeof body === 'string' ? body : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: p, method, path, headers: merged, agent, setHost }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json;
        try { json = text ? JSON.parse(text) : undefined; } catch { json = undefined; }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    req.setTimeout(5000, () => req.destroy(new Error('request timed out')));
    req.end(data);
  });
}

function rpc(method, params, extra = {}) {
  const body = { jsonrpc: '2.0', id: extra.id === undefined ? 1 : extra.id, method };
  if (params !== undefined) body.params = params;
  return request(port, { body, headers: extra.headers || {} });
}

function assertNoStore(res) {
  assert.equal(res.headers['cache-control'], 'no-store');
}

/**
 * Writes raw bytes on a fresh connection and resolves with everything the
 * server sent once the connection closes, for requests http.request refuses
 * to produce.
 */
function rawExchange(p, data) {
  return new Promise((resolve) => {
    const sock = net.connect({ host: '127.0.0.1', port: p }, () => sock.write(data));
    const chunks = [];
    let error;
    sock.on('data', (c) => chunks.push(c));
    sock.on('error', (err) => { error = err; });
    sock.on('close', () => resolve({ text: Buffer.concat(chunks).toString('utf8'), error }));
    sock.setTimeout(5000, () => sock.destroy(new Error('raw exchange timed out')));
  });
}

/** Splits a raw HTTP reply into its status, lower-cased headers and JSON body. */
function parseRaw(text) {
  const split = text.indexOf('\r\n\r\n');
  assert.ok(split > 0, `not an HTTP reply: ${JSON.stringify(text)}`);
  const [statusLine, ...lines] = text.slice(0, split).split('\r\n');
  const headers = {};
  for (const line of lines) {
    const colon = line.indexOf(':');
    headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
  }
  const body = text.slice(split + 4);
  assert.equal(Buffer.byteLength(body), Number(headers['content-length']));
  return { status: Number(statusLine.split(' ')[1]), headers, json: JSON.parse(body) };
}

/** A raw HTTP/1.1 POST; `headers` are extra header lines. */
function rawPost(p, { path = '/mcp', headers = [], body = '' } = {}) {
  return [
    `POST ${path} HTTP/1.1`,
    `Host: 127.0.0.1:${p}`,
    ...headers,
    'Content-Type: application/json',
    `Content-Length: ${Buffer.byteLength(body)}`,
    '',
    body,
  ].join('\r\n');
}

/** Polls `check` until it returns a truthy value, failing after `ms`. */
async function eventually(check, ms = 3000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) assert.fail('condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test('start() resolves the real port when given port 0, and the getter matches', () => {
  assert.ok(Number.isInteger(port) && port > 0);
  assert.equal(server.port, port);
});

test('stop() closes the server so new connections are refused', async () => {
  const s = new McpServer({ port: 0, getToken: () => TOKEN, tools });
  const { port: p } = await s.start();
  const ok = await request(p, { body: { jsonrpc: '2.0', id: 1, method: 'ping' } });
  assert.equal(ok.status, 200);
  await s.stop();
  await assert.rejects(request(p, { body: { jsonrpc: '2.0', id: 1, method: 'ping' } }), /ECONNREFUSED|ECONNRESET|socket hang up/);
  await s.stop(); // a second stop is harmless
});

test('start() rejects when the port is taken', async () => {
  const s = new McpServer({ port, getToken: () => TOKEN, tools });
  await assert.rejects(s.start(), /EADDRINUSE/);
});

test('server binds to 127.0.0.1 by default', async (t) => {
  const connect = (host) => new Promise((resolve, reject) => {
    const sock = net.connect({ host, port }, () => { sock.destroy(); resolve(); });
    sock.on('error', reject);
  });
  await connect('127.0.0.1');
  const external = Object.values(os.networkInterfaces()).flat()
    .find((a) => a && a.family === 'IPv4' && !a.internal);
  if (!external) return t.skip('no non-loopback IPv4 interface');
  await assert.rejects(connect(external.address), /ECONNREFUSED/);
});

test('Host header must be 127.0.0.1:<port> or localhost:<port>', async () => {
  const ping = { jsonrpc: '2.0', id: 1, method: 'ping' };
  for (const host of ['evil.example', `evil.example:${port}`, `127.0.0.1:${port + 1}`, '127.0.0.1', `localhost.evil:${port}`]) {
    const res = await request(port, { body: ping, headers: { host } });
    assert.equal(res.status, 403, host);
    assertNoStore(res);
  }
  assert.equal((await request(port, { body: ping, headers: { host: `localhost:${port}` } })).status, 200);
  assert.equal((await request(port, { body: ping, headers: { host: `127.0.0.1:${port}` } })).status, 200);
  assert.equal((await request(port, { body: ping, setHost: false })).status, 403, 'missing Host');
});

test('Host is checked before Origin and auth', async () => {
  const res = await request(port, {
    body: { jsonrpc: '2.0', id: 1, method: 'ping' },
    headers: { host: 'evil.example', origin: 'https://evil.example', authorization: null },
  });
  assert.equal(res.status, 403);
  // Both checks answer 403; the message tells which one ran first.
  assert.match(res.json.error.message, /Host/);
  assert.equal(res.headers['www-authenticate'], undefined);
});

test('any Origin header is refused with 403, before auth', async () => {
  for (const origin of ['https://evil.example', 'null', `http://127.0.0.1:${port}`]) {
    const res = await request(port, { body: { jsonrpc: '2.0', id: 1, method: 'ping' }, headers: { origin } });
    assert.equal(res.status, 403, origin);
    assert.match(res.json.error.message, /browser/, origin);
    assertNoStore(res);
  }
  const noAuth = await request(port, {
    body: { jsonrpc: '2.0', id: 1, method: 'ping' },
    headers: { origin: 'https://evil.example', authorization: null },
  });
  assert.equal(noAuth.status, 403);
  assert.match(noAuth.json.error.message, /browser/);
});

test('a missing or wrong bearer token gets 401 with WWW-Authenticate: Bearer', async () => {
  const ping = { jsonrpc: '2.0', id: 1, method: 'ping' };
  const cases = [
    null,
    `Bearer ${'b'.repeat(64)}`, // same length, wrong
    `Bearer ${TOKEN}x`, // longer
    `Bearer ${TOKEN.slice(1)}`, // shorter
    `Basic ${TOKEN}`,
    TOKEN,
    'Bearer',
    'Bearer ',
  ];
  for (const authorization of cases) {
    const res = await request(port, { body: ping, headers: { authorization } });
    assert.equal(res.status, 401, String(authorization));
    assert.equal(res.headers['www-authenticate'], 'Bearer');
    assertNoStore(res);
    assert.equal(res.headers['content-type'], 'application/json');
  }
  const lower = await request(port, { body: ping, headers: { authorization: `bearer ${TOKEN}` } });
  assert.equal(lower.status, 200, 'the auth scheme is case-insensitive');
});

test('the token is read from getToken() on every request', async () => {
  const ping = { jsonrpc: '2.0', id: 1, method: 'ping' };
  const next = 'c'.repeat(64);
  currentToken = next;
  try {
    assert.equal((await request(port, { body: ping })).status, 401);
    assert.equal((await request(port, { body: ping, headers: { authorization: `Bearer ${next}` } })).status, 200);
  } finally {
    currentToken = TOKEN;
  }
});

test('an empty configured token always fails', async () => {
  for (const getToken of [() => '', () => undefined, () => null, undefined, () => { throw new Error('x'); }]) {
    const s = new McpServer({ port: 0, getToken, tools });
    const { port: p } = await s.start();
    try {
      for (const authorization of ['Bearer ', 'Bearer', null, `Bearer ${TOKEN}`]) {
        const res = await request(p, { body: { jsonrpc: '2.0', id: 1, method: 'ping' }, headers: { authorization } });
        assert.equal(res.status, 401);
      }
    } finally {
      await s.stop();
    }
  }
});

test('only POST /mcp (and the bridge\'s POST /mcp-hello) is served: GET and DELETE get 405, other paths 404', async () => {
  for (const [method, path] of [['GET', '/mcp'], ['DELETE', '/mcp'], ['GET', '/mcp-hello'], ['DELETE', '/mcp-hello']]) {
    const res = await request(port, { method, path });
    assert.equal(res.status, 405, `${method} ${path}`);
    assert.equal(res.headers.allow, 'POST');
    assertNoStore(res);
  }
  for (const [method, path] of [['GET', '/'], ['POST', '/'], ['POST', '/mcp/'], ['POST', '/mcp-hello/'], ['POST', '/other'], ['GET', '/favicon.ico']]) {
    const res = await request(port, { method, path, body: method === 'POST' ? '{}' : undefined });
    assert.equal(res.status, 404, `${method} ${path}`);
    assertNoStore(res);
  }
  const query = await request(port, { path: '/mcp?x=1', body: { jsonrpc: '2.0', id: 1, method: 'ping' } });
  assert.equal(query.status, 200, 'a query string does not change the path');
});

test('a body of exactly 1 MiB is accepted', async () => {
  const base = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', params: { pad: '' } });
  const pad = 'x'.repeat(MAX_BODY_BYTES - Buffer.byteLength(base));
  const body = base.replace('"pad":""', `"pad":"${pad}"`);
  assert.equal(Buffer.byteLength(body), MAX_BODY_BYTES);
  const res = await request(port, { body });
  assert.equal(res.status, 200);
  assert.deepEqual(res.json.result, {});
});

test('a body over 1 MiB gets 413', async () => {
  const body = Buffer.alloc(MAX_BODY_BYTES + 1, 0x20);
  const res = await request(port, { body });
  assert.equal(res.status, 413);
  assertNoStore(res);
  assert.equal(res.headers['content-type'], 'application/json');
  // The connection stays usable afterwards.
  assert.equal((await rpc('ping')).status, 200);
});

test('a chunked body over 1 MiB gets 413', async () => {
  const res = await new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port, method: 'POST', path: '/mcp', agent,
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
    }, (r) => { r.resume(); r.on('end', () => resolve(r)); });
    req.on('error', reject);
    const chunk = Buffer.alloc(64 * 1024, 0x20);
    for (let sent = 0; sent <= MAX_BODY_BYTES; sent += chunk.length) req.write(chunk);
    req.end();
  });
  assert.equal(res.headers['transfer-encoding'], undefined);
  assert.equal(res.statusCode, 413);
});

test('a declared Content-Length over 1 MiB gets 413 without waiting for the body', async () => {
  const res = await new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port, method: 'POST', path: '/mcp', agent,
      headers: { authorization: `Bearer ${TOKEN}`, 'content-length': String(2 * MAX_BODY_BYTES) },
    }, (r) => { r.resume(); resolve(r); req.destroy(); });
    req.on('error', (err) => { if (err.code !== 'ECONNRESET') reject(err); });
    req.write('{"jsonrpc":');
  });
  assert.equal(res.statusCode, 413);
  assert.equal((await rpc('ping')).status, 200);
});

test('auth is checked before the body size', async () => {
  // Only the head is sent, declaring a body over the limit, so the 401 has
  // to come from the head alone. (With the body sent too, macOS and Windows
  // reset the connection when the server closes it, and the reply is lost.)
  const ping = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' });
  const raw = rawPost(port, { body: ping });
  const head = raw
    .slice(0, raw.length - ping.length)
    .replace(`Content-Length: ${Buffer.byteLength(ping)}`, `Content-Length: ${MAX_BODY_BYTES + 1}`);
  assert.ok(head.includes(`Content-Length: ${MAX_BODY_BYTES + 1}`) && !/authorization/i.test(head), head);
  const reply = await new Promise((resolve) => {
    let text = '';
    const sock = net.connect({ host: '127.0.0.1', port }, () => sock.write(head));
    sock.on('data', (c) => { text += c; });
    sock.on('error', () => {});
    sock.on('close', () => resolve(text));
    sock.setTimeout(5000, () => sock.destroy());
  });
  assert.match(reply, /^HTTP\/1\.1 401 /);
});

test('a body that is not JSON gets a -32700 parse error with HTTP 400', async () => {
  for (const body of ['', '{', 'not json', '{"jsonrpc":"2.0",}']) {
    const res = await request(port, { body });
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.equal(res.json.error.code, -32700);
    assert.equal(res.json.id, null);
    assertNoStore(res);
  }
});

test('JSON that is not an object gets -32700', async () => {
  for (const body of ['42', '"text"', 'null', 'true']) {
    const res = await request(port, { body });
    assert.equal(res.status, 400, body);
    assert.equal(res.json.error.code, -32700);
  }
});

test('a batch (array) gets -32600 with HTTP 400', async () => {
  for (const body of [[], [{ jsonrpc: '2.0', id: 1, method: 'ping' }]]) {
    const res = await request(port, { body });
    assert.equal(res.status, 400);
    assert.equal(res.json.error.code, -32600);
    assert.equal(res.json.id, null);
  }
});

test('an unsupported MCP-Protocol-Version header gets 400', async () => {
  for (const v of ['1999-01-01', '', '2025-06-18, 2025-03-26']) {
    const res = await rpc('ping', undefined, { headers: { 'mcp-protocol-version': v } });
    assert.equal(res.status, 400, v);
    assertNoStore(res);
  }
  for (const v of PROTOCOL_VERSIONS) {
    const res = await rpc('ping', undefined, { headers: { 'mcp-protocol-version': v } });
    assert.equal(res.status, 200, v);
  }
  assert.equal((await rpc('ping')).status, 200, 'the header is optional');
});

test('the body is parsed before the protocol version header is checked', async () => {
  const res = await request(port, { body: '{', headers: { 'mcp-protocol-version': '1999-01-01' } });
  assert.equal(res.status, 400);
  assert.equal(res.json.error.code, -32700);
});

test('supported protocol versions are listed newest first', () => {
  assert.deepEqual(PROTOCOL_VERSIONS, ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']);
});

test('initialize echoes a supported version and otherwise offers the newest', async () => {
  const ok = await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } });
  assert.equal(ok.status, 200);
  assert.equal(ok.headers['content-type'], 'application/json');
  assertNoStore(ok);
  assert.equal(ok.headers['mcp-session-id'], undefined, 'stateless: no session id');
  assert.deepEqual(ok.json, {
    jsonrpc: '2.0',
    id: 1,
    result: {
      protocolVersion: '2025-03-26',
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: 'biclutch-test', version: '1.2.3' },
      instructions: 'Use list_tabs first.',
    },
  });
  for (const params of [{ protocolVersion: '2099-01-01' }, {}, undefined]) {
    const res = await rpc('initialize', params);
    assert.equal(res.json.result.protocolVersion, '2025-11-25');
  }
});

test('notifications get 202 with an empty body', async () => {
  for (const method of ['notifications/initialized', 'notifications/cancelled']) {
    const res = await request(port, { body: { jsonrpc: '2.0', method, params: {} } });
    assert.equal(res.status, 202, method);
    assert.equal(res.text, '');
    assertNoStore(res);
  }
});

test('a client response to a server request gets 202', async () => {
  const res = await request(port, { body: { jsonrpc: '2.0', id: 5, result: {} } });
  assert.equal(res.status, 202);
  assert.equal(res.text, '');
});

test('malformed JSON-RPC objects get -32600 with HTTP 400', async () => {
  const bodies = [
    { id: 1, method: 'ping' },
    { jsonrpc: '1.0', id: 1, method: 'ping' },
    { jsonrpc: '2.0', id: 1 },
    { jsonrpc: '2.0', id: 1, method: 7 },
    { jsonrpc: '2.0', id: { x: 1 }, method: 'ping' },
    { jsonrpc: '2.0', id: null, method: 'ping' },
  ];
  for (const body of bodies) {
    const res = await request(port, { body });
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.equal(res.json.error.code, -32600, JSON.stringify(body));
  }
});

test('ping returns an empty result and echoes the id', async () => {
  const res = await rpc('ping', undefined, { id: 'abc' });
  assert.equal(res.status, 200);
  assert.deepEqual(res.json, { jsonrpc: '2.0', id: 'abc', result: {} });
});

test('tools/list returns name, description, inputSchema and annotations only', async () => {
  const res = await rpc('tools/list', {});
  assert.equal(res.status, 200);
  assert.deepEqual(res.json.result.tools[0], {
    name: 'echo',
    description: 'Echoes its arguments.',
    inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
    annotations: { readOnlyHint: true },
  });
  assert.deepEqual(res.json.result.tools.map((t) => t.name), ['echo', 'fail', 'invalid']);
  assert.ok(res.json.result.tools.every((t) => !('handler' in t)));
  assert.equal(res.json.result.tools[1].annotations, undefined);
});

test('tools/call runs the handler and calls onCall first', async () => {
  calls.length = 0;
  const res = await rpc('tools/call', { name: 'echo', arguments: { text: 'hi' } }, { id: 9 });
  assert.equal(res.status, 200);
  assert.deepEqual(res.json, {
    jsonrpc: '2.0',
    id: 9,
    result: { content: [{ type: 'text', text: '{"text":"hi"}' }] },
  });
  assert.deepEqual(calls, [['onCall', 'echo', { text: 'hi' }], ['handler', 'echo', { text: 'hi' }]]);
});

test('tools/call without arguments passes an empty object', async () => {
  calls.length = 0;
  const res = await rpc('tools/call', { name: 'echo' });
  assert.equal(res.json.result.content[0].text, '{}');
  assert.deepEqual(calls[0], ['onCall', 'echo', {}]);
});

test('tools/call with an unknown tool gets -32602 and skips onCall', async () => {
  calls.length = 0;
  const res = await rpc('tools/call', { name: 'nope', arguments: {} });
  assert.equal(res.status, 200);
  assert.equal(res.json.error.code, -32602);
  assert.match(res.json.error.message, /nope/);
  assert.deepEqual(calls, []);
});

test('tools/call with bad params gets -32602', async () => {
  for (const params of [undefined, {}, { name: 5 }, { name: 'echo', arguments: [1] }, { name: 'echo', arguments: 'x' }]) {
    const res = await rpc('tools/call', params);
    assert.equal(res.json.error.code, -32602, JSON.stringify(params));
  }
});

test('a handler that throws becomes an isError result', async () => {
  const res = await rpc('tools/call', { name: 'fail', arguments: {} });
  assert.equal(res.status, 200);
  assert.deepEqual(res.json.result, { content: [{ type: 'text', text: 'boom' }], isError: true });
});

test('a handler that returns a non-result becomes an isError result', async () => {
  const res = await rpc('tools/call', { name: 'invalid', arguments: {} });
  assert.equal(res.json.result.isError, true);
});

test('an onCall hook that throws turns the call into an isError result', async () => {
  let ran = false;
  const s = new McpServer({
    port: 0,
    getToken: () => TOKEN,
    tools: [{ name: 't', description: '', inputSchema: { type: 'object' }, handler: async () => { ran = true; return { content: [] }; } }],
    onCall: () => { throw new Error('not now'); },
  });
  const { port: p } = await s.start();
  try {
    const res = await request(p, { body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 't' } } });
    assert.deepEqual(res.json.result, { content: [{ type: 'text', text: 'not now' }], isError: true });
    assert.equal(ran, false);
  } finally {
    await s.stop();
  }
});

test('unknown methods get -32601', async () => {
  for (const method of ['resources/list', 'prompts/list', 'notifications/initialized']) {
    const res = await rpc(method, {});
    assert.equal(res.status, 200);
    assert.equal(res.json.error.code, -32601, method);
    assert.equal(res.json.id, 1);
  }
});

test('a slow call times out: the signal aborts and the result is isError', async () => {
  let seen;
  const s = new McpServer({
    port: 0,
    getToken: () => TOKEN,
    callTimeoutMs: 50,
    tools: [
      {
        name: 'slow',
        description: '',
        inputSchema: { type: 'object' },
        handler: (args, { signal }) => {
          seen = signal;
          return new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
        },
      },
      {
        name: 'stubborn',
        description: 'Ignores the signal and never settles.',
        inputSchema: { type: 'object' },
        handler: () => new Promise(() => {}),
      },
    ],
  });
  const { port: p } = await s.start();
  try {
    const res = await request(p, { body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'slow' } } });
    assert.equal(res.status, 200);
    assert.equal(res.json.result.isError, true);
    assert.match(res.json.result.content[0].text, /timed out/);
    assert.equal(seen.aborted, true);

    const started = Date.now();
    const stubborn = await request(p, { body: { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'stubborn' } } });
    assert.equal(stubborn.json.result.isError, true);
    assert.match(stubborn.json.result.content[0].text, /timed out/);
    assert.ok(Date.now() - started < 2000);
  } finally {
    await s.stop();
  }
});

test('the default call timeout is 60 s', async () => {
  const delays = [];
  const realSetTimeout = global.setTimeout;
  const s = new McpServer({
    port: 0,
    getToken: () => TOKEN,
    tools: [{ name: 'quick', description: '', inputSchema: { type: 'object' }, handler: async () => ({ content: [] }) }],
  });
  const { port: p } = await s.start();
  global.setTimeout = (fn, ms, ...rest) => {
    delays.push(ms);
    return realSetTimeout(fn, ms, ...rest);
  };
  try {
    const res = await request(p, { body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'quick' } } });
    assert.deepEqual(res.json.result, { content: [] });
  } finally {
    global.setTimeout = realSetTimeout;
    await s.stop();
  }
  assert.ok(delays.includes(60000), `timers set: ${delays.join(', ')}`);
});

test('stop() aborts in-flight calls and closes open connections', async () => {
  let signal;
  let markStarted;
  const started = new Promise((resolve) => { markStarted = resolve; });
  const s = new McpServer({
    port: 0,
    getToken: () => TOKEN,
    tools: [{
      name: 'slow',
      description: '',
      inputSchema: { type: 'object' },
      handler: (args, ctx) => {
        signal = ctx.signal;
        markStarted();
        return new Promise(() => {});
      },
    }],
  });
  const { port: p } = await s.start();
  const pending = request(p, { body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'slow' } } });
  await started;
  assert.equal(signal.aborted, false);
  await s.stop();
  assert.equal(signal.aborted, true);
  await assert.rejects(pending);
});

test('a client that disconnects aborts its call', async () => {
  let markAborted;
  const aborted = new Promise((resolve) => { markAborted = resolve; });
  let markStarted;
  const started = new Promise((resolve) => { markStarted = resolve; });
  const s = new McpServer({
    port: 0,
    getToken: () => TOKEN,
    tools: [{
      name: 'slow',
      description: '',
      inputSchema: { type: 'object' },
      handler: (args, { signal }) => {
        signal.addEventListener('abort', () => markAborted(signal.reason));
        markStarted();
        return new Promise(() => {});
      },
    }],
  });
  const { port: p } = await s.start();
  try {
    const req = http.request({
      host: '127.0.0.1', port: p, method: 'POST', path: '/mcp', agent: false,
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
    });
    req.on('error', () => {});
    req.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'slow' } }));
    await started;
    req.destroy();
    const reason = await aborted;
    assert.match(reason.message, /disconnected/);
  } finally {
    await s.stop();
  }
});

test('every response carries Cache-Control: no-store', async () => {
  const responses = [
    await rpc('ping'),
    await rpc('tools/list'),
    await rpc('tools/call', { name: 'echo' }),
    await rpc('tools/call', { name: 'missing' }),
    await rpc('nope'),
    await request(port, { body: { jsonrpc: '2.0', method: 'notifications/initialized' } }),
    await request(port, { method: 'GET' }),
    await request(port, { method: 'GET', path: '/x' }),
    await request(port, { body: '{' }),
  ];
  for (const res of responses) assertNoStore(res);
});

test('a request Node cannot parse still gets Cache-Control: no-store and a JSON body', async () => {
  const { text } = await rawExchange(port, 'GARBAGE\r\n\r\n');
  const res = parseRaw(text);
  assert.equal(res.status, 400);
  assert.equal(res.headers['cache-control'], 'no-store');
  assert.equal(res.headers['content-type'], 'application/json');
  assert.equal(res.headers.connection, 'close');
  assert.equal(res.json.jsonrpc, '2.0');
  assert.equal(res.json.id, null);
  assert.equal(typeof res.json.error.code, 'number');
  assert.equal((await rpc('ping')).status, 200, 'the server keeps serving');
});

test('headers that are too large get 431 with Cache-Control: no-store', async () => {
  const { text } = await rawExchange(port, [
    'POST /mcp HTTP/1.1',
    `Host: 127.0.0.1:${port}`,
    `X-Big: ${'a'.repeat(20 * 1024)}`,
    '',
    '',
  ].join('\r\n'));
  const res = parseRaw(text);
  assert.equal(res.status, 431);
  assert.equal(res.headers['cache-control'], 'no-store');
});

test('a body that fails to parse gets 400 with Cache-Control: no-store', async () => {
  const { text } = await rawExchange(port, [
    'POST /mcp HTTP/1.1',
    `Host: 127.0.0.1:${port}`,
    `Authorization: Bearer ${TOKEN}`,
    'Content-Type: application/json',
    'Transfer-Encoding: chunked',
    '',
    'ZZ', // not a hex chunk size
    '{}',
    '0',
    '',
    '',
  ].join('\r\n'));
  const res = parseRaw(text);
  assert.equal(res.status, 400);
  assert.equal(res.headers['cache-control'], 'no-store');
});

test('a bad request pipelined behind an unanswered one closes the connection without a reply', async () => {
  let markAborted;
  const aborted = new Promise((resolve) => { markAborted = resolve; });
  const s = new McpServer({
    port: 0,
    getToken: () => TOKEN,
    tools: [{
      name: 'slow',
      description: '',
      inputSchema: { type: 'object' },
      handler: (args, { signal }) => {
        signal.addEventListener('abort', () => markAborted(signal.reason));
        return new Promise(() => {});
      },
    }],
  });
  const { port: p } = await s.start();
  try {
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'slow' } });
    const { text } = await rawExchange(p, [
      'POST /mcp HTTP/1.1',
      `Host: 127.0.0.1:${p}`,
      `Authorization: Bearer ${TOKEN}`,
      'Content-Type: application/json',
      `Content-Length: ${Buffer.byteLength(body)}`,
      '',
      body + 'GARBAGE',
      '',
      '',
    ].join('\r\n'));
    // Any reply here would be read as the answer to the tools/call.
    assert.equal(text, '');
    const reason = await aborted;
    assert.match(reason.message, /disconnected/);
  } finally {
    await s.stop();
  }
});

test('a request turned away before authentication gets Connection: close and the connection is closed', async () => {
  const ping = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' });
  const auth = `Authorization: Bearer ${TOKEN}`;
  const cases = [
    [403, rawPost(port, { headers: [auth], body: ping }).replace(`Host: 127.0.0.1:${port}`, 'Host: evil.example')],
    [403, rawPost(port, { headers: [auth, 'Origin: https://evil.example'], body: ping })],
    [404, rawPost(port, { path: '/other', headers: [auth], body: ping })],
    [405, `GET /mcp HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n${auth}\r\n\r\n`],
    [401, rawPost(port, { body: ping })],
  ];
  for (const [status, data] of cases) {
    const { text, error } = await rawExchange(port, data);
    // rawExchange resolves once the connection closes; its timeout sets error.
    assert.equal(error, undefined, `${status}: the server closed the connection`);
    const res = parseRaw(text);
    assert.equal(res.status, status);
    assert.equal(res.headers.connection, 'close');
    assert.equal(res.headers['cache-control'], 'no-store');
  }
});

test('requests pipelined behind one turned away are dropped unanswered', async () => {
  const call = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'echo', arguments: {} } });
  const auth = `Authorization: Bearer ${TOKEN}`;
  calls.length = 0;
  for (const [status, first] of [[401, rawPost(port, { body: call })], [404, rawPost(port, { path: '/', headers: [auth], body: call })]]) {
    // A bad request at the end must not get a reply of its own either.
    const { text } = await rawExchange(port, first + rawPost(port, { headers: [auth], body: call }) + 'GARBAGE\r\n\r\n');
    // parseRaw fails unless the text is exactly one reply.
    const res = parseRaw(text);
    assert.equal(res.status, status);
    assert.equal(res.headers.connection, 'close');
  }
  assert.deepEqual(calls, [], 'no pipelined call ran');
});

test('a request turned away before authentication does not have the rest of its body read', async () => {
  const ping = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' });
  const auth = `Authorization: Bearer ${TOKEN}`;
  const declared = 1024 * 1024 * 1024;
  const limit = 64 * 1024 * 1024;
  const chunk = Buffer.alloc(64 * 1024, 0x20);
  const framed = Buffer.concat([Buffer.from(`${chunk.length.toString(16)}\r\n`), chunk, Buffer.from('\r\n')]);
  // A header block without its body, which then follows piece by piece.
  const headOf = (raw, framing) => raw
    .slice(0, raw.length - ping.length)
    .replace(`Content-Length: ${Buffer.byteLength(ping)}`, framing);
  const cases = [
    [401, headOf(rawPost(port, { body: ping }), `Content-Length: ${declared}`), chunk],
    [401, headOf(rawPost(port, { body: ping }), 'Transfer-Encoding: chunked'), framed],
    [404, headOf(rawPost(port, { path: '/', headers: [auth], body: ping }), `Content-Length: ${declared}`), chunk],
  ];
  for (const [status, head, piece] of cases) {
    // Writes body pieces until the server closes the connection or `limit`
    // bytes are written; a server that drains the body never closes it.
    const { written, reply } = await new Promise((resolve) => {
      let sent = 0;
      let text = '';
      const sock = net.connect({ host: '127.0.0.1', port }, () => {
        sock.write(head);
        const pump = () => {
          while (!sock.destroyed && sent < limit) {
            sent += piece.length;
            if (!sock.write(piece)) return void sock.once('drain', pump);
          }
        };
        pump();
      });
      sock.on('data', (c) => { text += c; });
      sock.on('error', () => {});
      sock.on('close', () => resolve({ written: sent, reply: text }));
      sock.setTimeout(5000, () => sock.destroy());
    });
    assert.ok(written < limit, `${status}: the server kept reading (${written} bytes)`);
    // macOS and Windows reset a connection that is closed with unread data,
    // which can drop the reply on its way; Linux delivers it.
    if (reply || process.platform === 'linux') assert.match(reply, new RegExp(`^HTTP/1\\.1 ${status} `));
  }
});

test('replies after authentication keep the connection open', async () => {
  const res = await rpc('ping');
  assert.equal(res.status, 200);
  assert.equal(res.headers.connection, 'keep-alive');
});

test('the server caps connections and the time to receive a request by default', () => {
  assert.equal(REQUEST_TIMEOUT_MS, 10 * 1000);
  assert.ok(MAX_CONNECTIONS >= 4 && MAX_CONNECTIONS <= 32, String(MAX_CONNECTIONS));
  // The server keeps MAX_CONNECTIONS itself; Node's own cap is only a backstop above it.
  assert.ok(HARD_MAX_CONNECTIONS > MAX_CONNECTIONS && HARD_MAX_CONNECTIONS <= 64, String(HARD_MAX_CONNECTIONS));
  assert.equal(server._server.maxConnections, HARD_MAX_CONNECTIONS);
  assert.ok(IDLE_TIMEOUT_MS > 0 && IDLE_TIMEOUT_MS <= 5000, String(IDLE_TIMEOUT_MS));
  assert.equal(server._server.headersTimeout, REQUEST_TIMEOUT_MS);
  assert.equal(server._server.requestTimeout, REQUEST_TIMEOUT_MS);
});

test(`a connection over the cap of ${MAX_CONNECTIONS} is closed without a reply`, async () => {
  const s = new McpServer({ port: 0, getToken: () => TOKEN, tools });
  const { port: p } = await s.start();
  const auth = `Authorization: Bearer ${TOKEN}`;
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' });
  const held = [];
  try {
    // Each held connection has had a reply, so the server has accepted it.
    for (let i = 0; i < MAX_CONNECTIONS; i++) {
      held.push(await new Promise((resolve, reject) => {
        const sock = net.connect({ host: '127.0.0.1', port: p }, () => sock.write(rawPost(p, { headers: [auth], body })));
        sock.once('data', () => resolve(sock));
        sock.on('error', reject);
      }));
    }
    const once = rawPost(p, { headers: [auth, 'Connection: close'], body });
    assert.equal((await rawExchange(p, once)).text, '');
    held.pop().destroy();
    await eventually(async () => (await rawExchange(p, once)).text.startsWith('HTTP/1.1 200 '));
  } finally {
    for (const sock of held) sock.destroy();
    await s.stop();
  }
});

test('a connection that does not send its whole request in time gets 408 and is closed', async () => {
  const s = new McpServer({ port: 0, getToken: () => TOKEN, tools, requestTimeoutMs: 200 });
  const { port: p } = await s.start();
  try {
    const started = Date.now();
    const partialBody = rawPost(p, { headers: [`Authorization: Bearer ${TOKEN}`] }).replace('Content-Length: 0', 'Content-Length: 10');
    const results = await Promise.all(['', 'POST /mcp HTTP/1.1\r\n', partialBody].map((data) => rawExchange(p, data)));
    for (const { text, error } of results) {
      assert.equal(error, undefined);
      assert.equal(parseRaw(text).status, 408);
    }
    assert.ok(Date.now() - started < 4000, `took ${Date.now() - started} ms`);
  } finally {
    await s.stop();
  }
});

/** A raw connection the server has accepted, that sends nothing. Resolves the socket. */
function idleSocket(p) {
  return new Promise((resolve, reject) => {
    const sock = net.connect({ host: '127.0.0.1', port: p }, () => resolve(sock));
    sock.closedAt = 0;
    sock.on('close', () => { sock.closedAt = Date.now(); });
    sock.on('error', () => { /* reset when evicted */ });
    sock.once('error', reject);
  });
}

/** One authenticated ping on `sock`, kept open; resolves the raw reply. */
function pingOn(sock, p) {
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' });
  return new Promise((resolve, reject) => {
    let text = '';
    const onData = (c) => {
      text += c.toString('utf8');
      if (text.includes('\r\n\r\n') && text.endsWith('}')) {
        sock.removeListener('data', onData);
        resolve(text);
      }
    };
    sock.on('data', onData);
    sock.once('close', () => reject(new Error('the connection was closed')));
    sock.write(rawPost(p, { headers: [`Authorization: Bearer ${TOKEN}`], body }));
  });
}

test(`${MAX_CONNECTIONS} idle connections without the token cannot lock the agent out`, async () => {
  // A long idle timeout, so only the cap closes connections here.
  const s = new McpServer({ port: 0, getToken: () => TOKEN, tools, idleTimeoutMs: 60000 });
  const { port: p } = await s.start();
  const idle = [];
  let agentSock = null;
  try {
    for (let i = 0; i < MAX_CONNECTIONS; i++) {
      idle.push(await idleSocket(p));
      await eventually(() => s._sockets.size === i + 1);
    }
    // The agent still gets in: the oldest idle connection makes room for it.
    agentSock = await idleSocket(p);
    assert.match(await pingOn(agentSock, p), /^HTTP\/1\.1 200 /);
    await eventually(() => idle[0].closedAt > 0);
    assert.ok(idle.slice(1).every((sock) => !sock.closedAt), 'only the oldest idle connection was closed');
    assert.equal(s._sockets.size, MAX_CONNECTIONS);

    // More idle connections push out the other idle ones, oldest first, never
    // the agent's authenticated connection, which keeps working.
    for (let i = 0; i < MAX_CONNECTIONS; i++) idle.push(await idleSocket(p));
    await eventually(() => idle.slice(1, MAX_CONNECTIONS).every((sock) => sock.closedAt > 0));
    assert.ok(s._sockets.size <= MAX_CONNECTIONS, String(s._sockets.size));
    assert.match(await pingOn(agentSock, p), /^HTTP\/1\.1 200 /);
  } finally {
    for (const sock of idle) sock.destroy();
    if (agentSock) agentSock.destroy();
    await s.stop();
  }
});

for (const mode of ['answered', 'unfinished']) {
  test(`${MAX_CONNECTIONS} ${mode} /mcp-hello connections without the token cannot get a newer connection closed before it sends the token`, async () => {
    // A connection without the token may keep one /mcp-hello open. The
    // connection closed to make room is the one quiet longest, not the idle
    // one: a client that has just connected (the stdio bridge, say) is idle
    // until its first request.
    const s = new McpServer({ port: 0, getToken: () => TOKEN, tools, idleTimeoutMs: 60000, requestTimeoutMs: 60000 });
    const { port: p } = await s.start();
    const held = [];
    let agentSock = null;
    const hold = async () => {
      const sock = await idleSocket(p);
      held.push(sock);
      const body = JSON.stringify({ nonce: 'ab'.repeat(32) });
      if (mode === 'answered') {
        const answered = new Promise((resolve) => sock.once('data', resolve));
        sock.write(rawPost(p, { path: '/mcp-hello', body }));
        assert.match(String(await answered), /^HTTP\/1\.1 200 /);
      } else {
        sock.write(rawPost(p, { path: '/mcp-hello', body }).slice(0, -10));
        await eventually(() => s._conns.get([...s._sockets].pop())?.requested);
      }
    };
    try {
      for (let i = 0; i < MAX_CONNECTIONS; i++) await hold();
      await eventually(() => s._sockets.size === MAX_CONNECTIONS);
      agentSock = await idleSocket(p);
      // One more of them arrives before the agent's first request.
      await hold();
      // Two connections were closed to make room.
      await eventually(() => held[0].closedAt > 0 && (held[1].closedAt > 0 || agentSock.closedAt > 0));
      assert.strictEqual(agentSock.closedAt, 0, "the agent's new connection was closed");
      assert.ok(held[1].closedAt > 0);
      assert.match(await pingOn(agentSock, p), /^HTTP\/1\.1 200 /);
      assert.ok(held.slice(2).every((sock) => !sock.closedAt), 'only the two quiet longest were closed');
    } finally {
      for (const sock of held) sock.destroy();
      if (agentSock) agentSock.destroy();
      await s.stop();
    }
  });
}

test('a connection that sends no request gets 408 after the idle timeout', async () => {
  // The request timeout is the default 10 s: the idle timeout answers first.
  const s = new McpServer({ port: 0, getToken: () => TOKEN, tools, idleTimeoutMs: 150 });
  const { port: p } = await s.start();
  try {
    const started = Date.now();
    const { text, error } = await rawExchange(p, '');
    assert.equal(error, undefined);
    const reply = parseRaw(text);
    assert.equal(reply.status, 408);
    assert.equal(reply.headers.connection, 'close');
    assertNoStore(reply);
    assert.ok(Date.now() - started < 3000, `took ${Date.now() - started} ms`);
    await eventually(() => s._sockets.size === 0);
    // A client that sends its request at once is not affected.
    const ok = await rawExchange(p, rawPost(p, { headers: [`Authorization: Bearer ${TOKEN}`, 'Connection: close'], body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }) }));
    assert.equal(parseRaw(ok.text).status, 200);
  } finally {
    await s.stop();
  }
});

test('a connection turned away without the token is not kept to count against the cap', async () => {
  const s = new McpServer({ port: 0, getToken: () => TOKEN, tools, idleTimeoutMs: 60000 });
  const { port: p } = await s.start();
  try {
    for (let i = 0; i < MAX_CONNECTIONS + 4; i++) {
      const { text } = await rawExchange(p, rawPost(p, { headers: ['Authorization: Bearer wrong'], body: '{}' }));
      assert.equal(parseRaw(text).status, 401);
    }
    await eventually(() => s._sockets.size === 0);
  } finally {
    await s.stop();
  }
});

/** Splits raw HTTP replies sent one after another into [{ status, headers, json }]. */
function parseAllRaw(text) {
  const out = [];
  let rest = text;
  while (rest) {
    const split = rest.indexOf('\r\n\r\n');
    assert.ok(split > 0, `not an HTTP reply: ${JSON.stringify(rest)}`);
    const length = Number(/\r\ncontent-length:\s*(\d+)/i.exec(rest.slice(0, split))[1]);
    const end = split + 4 + length;
    out.push(parseRaw(rest.slice(0, end)));
    rest = rest.slice(end);
  }
  return out;
}

test('a request without the token pipelined behind one with it is turned away and closes the connection', async () => {
  const auth = `Authorization: Bearer ${TOKEN}`;
  const ping = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' });
  const call = JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'echo', arguments: { text: 'x' } } });
  calls.length = 0;
  const cases = [
    rawPost(port, { body: call }),
    rawPost(port, { headers: ['Authorization: Bearer wrong'], body: call }),
    rawPost(port, { headers: [auth, 'Origin: https://evil.example'], body: call }),
    rawPost(port, { headers: [auth], body: call }).replace(`Host: 127.0.0.1:${port}`, 'Host: evil.example'),
  ];
  for (const second of cases) {
    // A third, good request after it must not be answered either.
    const { text, error } = await rawExchange(port, rawPost(port, { headers: [auth], body: ping }) + second + rawPost(port, { headers: [auth], body: call }));
    assert.equal(error, undefined, 'the server closed the connection');
    const replies = parseAllRaw(text);
    assert.deepEqual(replies.map((r) => r.status), [200, second.includes('evil') ? 403 : 401]);
    assert.equal(replies[0].headers.connection, 'keep-alive');
    assert.equal(replies[1].headers.connection, 'close');
  }
  assert.deepEqual(calls, [], 'no call without the token ran, and none after it');
});

test('a malformed request after an answered one gets 400 and the connection is closed', async () => {
  const s = new McpServer({ port: 0, getToken: () => TOKEN, tools, idleTimeoutMs: 60000 });
  const { port: p } = await s.start();
  try {
    const sock = await idleSocket(p);
    assert.match(await pingOn(sock, p), /^HTTP\/1\.1 200 /);
    let text = '';
    sock.on('data', (c) => { text += c; });
    sock.write('GARBAGE\r\n\r\n');
    await eventually(() => sock.closedAt > 0);
    const reply = parseRaw(text);
    assert.equal(reply.status, 400);
    assert.equal(reply.headers.connection, 'close');
    await eventually(() => s._sockets.size === 0);
  } finally {
    await s.stop();
  }
});

test('headers sent a little at a time never complete a request, so the idle timeout closes the connection', async () => {
  const s = new McpServer({ port: 0, getToken: () => TOKEN, tools, idleTimeoutMs: 150 });
  const { port: p } = await s.start();
  try {
    const started = Date.now();
    const reply = await new Promise((resolve) => {
      let text = '';
      const sock = net.connect({ host: '127.0.0.1', port: p }, () => sock.write('POST /mcp HTTP/1.1\r\n'));
      const drip = setInterval(() => { if (!sock.destroyed) sock.write('X-Slow: 1\r\n'); }, 30);
      sock.on('data', (c) => { text += c; });
      sock.on('error', () => {});
      sock.on('close', () => { clearInterval(drip); resolve(text); });
      sock.setTimeout(8000, () => sock.destroy());
    });
    assert.equal(parseRaw(reply).status, 408);
    // Well before the 10 s request timeout.
    assert.ok(Date.now() - started < 3000, `took ${Date.now() - started} ms`);
  } finally {
    await s.stop();
  }
});

test(`${MAX_CONNECTIONS} half-open connections that sent a malformed request cannot lock the agent out`, async () => {
  const s = new McpServer({ port: 0, getToken: () => TOKEN, tools, idleTimeoutMs: 60000 });
  const { port: p } = await s.start();
  const bad = [];
  let agentSock = null;
  try {
    for (let i = 0; i < MAX_CONNECTIONS; i++) {
      // allowHalfOpen: the client keeps its side open after the server's reply.
      const sock = await new Promise((resolve, reject) => {
        const c = net.connect({ host: '127.0.0.1', port: p, allowHalfOpen: true }, () => resolve(c));
        c.once('error', reject);
      });
      sock.closedAt = 0;
      sock.on('close', () => { sock.closedAt = Date.now(); });
      sock.on('error', () => {});
      sock.write('GARBAGE\r\n\r\n');
      await new Promise((resolve) => sock.once('data', resolve));
      bad.push(sock);
    }
    // The server keeps them all open: the clients never close their side.
    await eventually(() => s._sockets.size === MAX_CONNECTIONS);
    agentSock = await idleSocket(p);
    assert.match(await pingOn(agentSock, p), /^HTTP\/1\.1 200 /);
    // One of them made room (the client side of a half-closed socket sees nothing of it).
    await eventually(() => s._sockets.size === MAX_CONNECTIONS);
    assert.match(await pingOn(agentSock, p), /^HTTP\/1\.1 200 /);
  } finally {
    for (const sock of bad) sock.destroy();
    if (agentSock) agentSock.destroy();
    await s.stop();
  }
});

test('connections already destroyed do not count against the cap, so a new one is not closed for them', () => {
  // Sockets leave the set only on 'close', which comes after destroy(): a
  // burst of connections just turned away must not make the next one (the
  // agent's, say) the one that is closed.
  const { EventEmitter } = require('node:events');
  const s = new McpServer({ port: 0, getToken: () => TOKEN, tools, idleTimeoutMs: 60000 });
  const stub = () => {
    const sock = new EventEmitter();
    sock.destroyed = false;
    sock.destroy = () => { sock.destroyed = true; };
    return sock;
  };
  const all = [];
  const accept = () => { const sock = stub(); all.push(sock); s._accept(sock); return sock; };
  try {
    const turnedAway = Array.from({ length: MAX_CONNECTIONS }, accept);
    for (const sock of turnedAway) sock.destroy();
    const agentSock = accept();
    assert.equal(agentSock.destroyed, false, 'the new connection was closed for connections already gone');
    s._conns.get(agentSock).authed = true;
    // Over the cap with open connections, the oldest idle one still makes room.
    const idle = Array.from({ length: MAX_CONNECTIONS }, accept);
    assert.equal(agentSock.destroyed, false);
    assert.equal(idle[0].destroyed, true);
    assert.ok(idle.slice(1).every((sock) => !sock.destroyed));
  } finally {
    for (const sock of all) { sock.destroyed = true; sock.emit('close'); }
  }
});
