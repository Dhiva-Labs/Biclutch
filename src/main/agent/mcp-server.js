'use strict';

// MCP server for agent mode: Streamable HTTP, stateless, JSON responses only.
// Plain Node (no Electron) so it is unit-tested directly. The contract is the
// "MCP server" section of docs/agent-mode.md.

const http = require('http');
const crypto = require('crypto');

// Newest first: initialize falls back to the first entry.
const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const MAX_BODY_BYTES = 1024 * 1024;
const CALL_TIMEOUT_MS = 60 * 1000;
// After a 413 the rest of the body is read and thrown away so the client gets
// to read the response instead of a connection reset; past this the socket
// is cut.
const DRAIN_LIMIT_BYTES = 8 * MAX_BODY_BYTES;
// Requests Node's parser rejects never reach the handler. These are the codes
// its default handler maps to statuses other than 400.
const CLIENT_ERROR_STATUS = {
  HPE_HEADER_OVERFLOW: 431,
  HPE_CHUNK_EXTENSIONS_OVERFLOW: 413,
  ERR_HTTP_REQUEST_TIMEOUT: 408,
};
const CLIENT_ERROR_LINGER_MS = 5000;
// An agent needs only a few connections. The cap stops local clients without
// the token from using up the browser process's file descriptors. It is
// enforced here rather than by Node (which drops new connections at its own
// cap before anyone sees them): when it is reached, the connection that
// never sent the token and has been quiet longest makes room, so a local
// program holding connections open cannot lock the agent out. Only when
// every connection has authenticated is the new one closed. Node's own cap
// sits above ours, as a backstop for a burst that arrives before the evicted
// ones have closed.
const MAX_CONNECTIONS = 16;
const HARD_MAX_CONNECTIONS = MAX_CONNECTIONS * 2;
// A connection that has not sent a request this long after connecting gets a
// 408 and is closed; MCP clients send theirs at once.
const IDLE_TIMEOUT_MS = 2000;
// Time to receive a whole request (Node's defaults are 60 s for the headers
// and 300 s in all), checked every second instead of every 30 s.
const REQUEST_TIMEOUT_MS = 10 * 1000;
const CONNECTIONS_CHECK_MS = 1000;
// POST /mcp-hello: the stdio bridge sends a fresh random nonce and this
// server answers HMAC-SHA256(token, nonce || HELLO_LABEL), so the bridge
// sends the token only to a server that already knows it (a program waiting
// on a port Biclutch left behind does not). The answer is good only for that
// one nonce, 32 random bytes the bridge picks anew each time, and says
// nothing about the token, however many are asked for. One answer per
// connection, and every refusal closes the connection. There is no budget
// for the whole server: every local client looks the same before it sends
// the token, so a program without it could use the budget up and lock every
// bridge out. The connection cap and the timeouts above bound the cost.
const HELLO_PATH = '/mcp-hello';
const HELLO_LABEL = 'biclutch-mcp-hello-v1';
const HELLO_NONCE = /^[0-9a-f]{64}$/;
const HELLO_MAX_BODY_BYTES = 256;

const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
const INTERNAL_ERROR = -32603;
// Transport-level failures (403, 401, 404, ...) that are not about a message.
const SERVER_ERROR = -32000;

function rpcError(id, code, message) {
  return { jsonrpc: '2.0', id: id === undefined ? null : id, error: { code, message } };
}

function rpcResult(id, result) {
  return { jsonrpc: '2.0', id, result };
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function send(res, status, body, headers = {}) {
  if (res.writableEnded || res.destroyed) return;
  let data = '';
  const out = { 'Cache-Control': 'no-store', ...headers };
  if (body !== undefined) {
    try {
      data = JSON.stringify(body);
    } catch {
      status = 500;
      data = JSON.stringify(rpcError(null, INTERNAL_ERROR, 'Internal error'));
    }
    out['Content-Type'] = 'application/json';
  }
  out['Content-Length'] = Buffer.byteLength(data);
  res.writeHead(status, out);
  res.end(data);
}

/** A complete error reply for writing straight to a socket, matching send(). */
function rawErrorResponse(status) {
  const reason = http.STATUS_CODES[status];
  const data = JSON.stringify(rpcError(null, SERVER_ERROR, `${reason}.`));
  return [
    `HTTP/1.1 ${status} ${reason}`,
    'Cache-Control: no-store',
    'Content-Type: application/json',
    `Content-Length: ${Buffer.byteLength(data)}`,
    'Connection: close',
    '',
    data,
  ].join('\r\n');
}

/** HMAC-SHA256(token, nonce || HELLO_LABEL), the answer to a /mcp-hello challenge. */
function helloProof(token, nonce) {
  return crypto.createHmac('sha256', Buffer.from(token, 'utf8')).update(nonce).update(HELLO_LABEL, 'utf8').digest();
}

function tokenMatches(header, expected) {
  if (typeof expected !== 'string' || expected === '') return false;
  const m = /^Bearer\s+(\S+)\s*$/i.exec(String(header || ''));
  if (!m) return false;
  const given = Buffer.from(m[1], 'utf8');
  const want = Buffer.from(expected, 'utf8');
  if (given.length !== want.length) return false;
  return crypto.timingSafeEqual(given, want);
}

/** Resolves the body as a Buffer, or null when it is over `limit` bytes. */
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let over = false;
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > limit) {
      over = true;
      resolve(null);
    }
    req.on('data', (chunk) => {
      total += chunk.length;
      if (over) {
        if (total > DRAIN_LIMIT_BYTES) req.destroy();
        return;
      }
      if (total > limit) {
        over = true;
        chunks.length = 0;
        resolve(null);
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!over) resolve(Buffer.concat(chunks));
    });
    req.on('error', (err) => {
      if (!over) reject(err);
    });
    // Settled already when the body ended; otherwise the client went away.
    req.on('close', () => reject(new Error('The request was aborted.')));
  });
}

/** Rejects with the signal's reason as soon as it aborts. */
function untilAborted(promise, signal) {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

function errorResult(err) {
  const text = (err && err.message) || String(err || '') || 'The tool failed.';
  return { content: [{ type: 'text', text }], isError: true };
}

class McpServer {
  constructor({
    host = '127.0.0.1',
    port,
    getToken,
    tools = [],
    serverInfo,
    instructions,
    onCall,
    callTimeoutMs = CALL_TIMEOUT_MS,
    requestTimeoutMs = REQUEST_TIMEOUT_MS,
    idleTimeoutMs = IDLE_TIMEOUT_MS,
  } = {}) {
    this._host = host;
    this._requestedPort = port;
    this._getToken = typeof getToken === 'function' ? getToken : () => '';
    this._tools = new Map();
    for (const tool of tools) this._tools.set(tool.name, tool);
    this._serverInfo = serverInfo || { name: 'biclutch', version: '0.0.0' };
    this._instructions = instructions;
    this._onCall = typeof onCall === 'function' ? onCall : null;
    this._callTimeoutMs = callTimeoutMs;
    this._requestTimeoutMs = requestTimeoutMs;
    this._idleTimeoutMs = idleTimeoutMs;
    this._server = null;
    this._starting = null;
    this._sockets = new Set();
    // Sockets that got a reply before authentication and are being closed.
    this._closing = new WeakSet();
    // Socket -> its responses that have not closed yet.
    this._pending = new WeakMap();
    this._inflight = new Set();
    // Socket -> { seq, requested, authed, hello, timer }: when it was last
    // active (connected, sent a request or got a /mcp-hello answer, counted
    // in one sequence), whether a request has arrived on it, whether one
    // carried the token, and whether it asked for a /mcp-hello answer.
    this._conns = new WeakMap();
    this._connSeq = 0;
  }

  get port() {
    const addr = this._server && this._server.address();
    return addr && typeof addr === 'object' ? addr.port : this._requestedPort;
  }

  async start() {
    if (this._starting) return this._starting;
    if (this._server) return { port: this.port };
    // Node would answer a missing Host with its own 400; the contract says 403.
    const server = http.createServer({
      requireHostHeader: false,
      headersTimeout: this._requestTimeoutMs,
      requestTimeout: this._requestTimeoutMs,
      connectionsCheckingInterval: CONNECTIONS_CHECK_MS,
    }, (req, res) => {
      // Requests pipelined behind one that was turned away are dropped
      // unanswered: the connection is closing, and answering each one would
      // let a client without the token keep the main thread busy.
      if (this._closing.has(req.socket)) return;
      const conn = this._conns.get(req.socket);
      if (conn) {
        conn.requested = true;
        conn.seq = ++this._connSeq;
        clearTimeout(conn.timer);
        conn.timer = null;
      }
      const pending = this._pending.get(req.socket) || new Set();
      this._pending.set(req.socket, pending.add(res));
      res.once('close', () => pending.delete(res));
      this._handle(req, res).catch(() => {
        try { send(res, 500, rpcError(null, INTERNAL_ERROR, 'Internal error')); } catch { res.destroy(); }
      });
    });
    server.maxConnections = HARD_MAX_CONNECTIONS;
    server.on('connection', (socket) => this._accept(socket));
    // Node's default reply to a request it cannot parse has no Cache-Control.
    server.on('clientError', (err, socket) => {
      // A rejection is already on its way and destroys the socket once sent;
      // another reply would answer a request that was dropped.
      if (this._closing.has(socket)) return;
      // A reply written while an earlier pipelined request still awaits its
      // response would be read as the answer to that request. A request whose
      // body failed to parse is incomplete, so it does not count.
      const earlierUnanswered = [...(this._pending.get(socket) || [])]
        .some((res) => res.req.complete && !res.writableEnded);
      if (!socket.writable || earlierUnanswered) {
        socket.destroy();
        return;
      }
      socket.end(rawErrorResponse(CLIENT_ERROR_STATUS[err.code] || 400));
      // Ending rather than destroying lets the client read the reply without
      // a reset; the idle timeout (Node destroys the socket when it fires)
      // stops a client that never closes from holding the socket open.
      socket.setTimeout(CLIENT_ERROR_LINGER_MS);
    });
    this._starting = new Promise((resolve, reject) => {
      const onError = (err) => {
        server.removeListener('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        server.removeListener('error', onError);
        this._server = server;
        resolve({ port: server.address().port });
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen({ host: this._host, port: this._requestedPort });
    });
    try {
      return await this._starting;
    } finally {
      this._starting = null;
    }
  }

  async stop() {
    if (this._starting) await this._starting.catch(() => {});
    const server = this._server;
    if (!server) return;
    this._server = null;
    for (const controller of this._inflight) controller.abort(new Error('The agent server stopped.'));
    this._inflight.clear();
    await new Promise((resolve) => {
      server.close(() => resolve());
      // Keep-alive sockets would otherwise hold close() open indefinitely.
      for (const socket of this._sockets) socket.destroy();
      this._sockets.clear();
    });
  }

  /** Tracks a new connection and keeps the number open within MAX_CONNECTIONS. */
  _accept(socket) {
    const conn = { seq: ++this._connSeq, requested: false, authed: false, hello: false, timer: null };
    this._conns.set(socket, conn);
    this._sockets.add(socket);
    socket.on('close', () => {
      clearTimeout(conn.timer);
      this._sockets.delete(socket);
    });
    conn.timer = setTimeout(() => this._idle(socket), this._idleTimeoutMs);
    conn.timer.unref();
    if (this._sockets.size > MAX_CONNECTIONS && this._liveCount() > MAX_CONNECTIONS) this._makeRoom(socket);
  }

  /**
   * Open connections, not counting ones already destroyed: a socket leaves
   * _sockets only on 'close', which comes later, so a burst of connections
   * just turned away must not count against a new one (which may be the
   * agent's).
   */
  _liveCount() {
    let live = 0;
    for (const socket of this._sockets) if (!socket.destroyed) live++;
    return live;
  }

  /**
   * Over the cap: closes the connection that never authenticated and has
   * been quiet longest; when every other connection has authenticated,
   * closes the new one, unanswered. Quiet longest, not idle first: a
   * connection without the token can hold one /mcp-hello request open (or
   * keep its answered connection), and a bridge that has just connected, or
   * just got its answer and is sending the token, must not be the one closed.
   */
  _makeRoom(fresh) {
    let victim = null;
    let victimSeq = Infinity;
    for (const socket of this._sockets) {
      if (socket === fresh || socket.destroyed) continue;
      const conn = this._conns.get(socket);
      if (!conn || conn.authed) continue;
      if (conn.seq < victimSeq) {
        victim = socket;
        victimSeq = conn.seq;
      }
    }
    (victim || fresh).destroy();
  }

  /** A connection that sent no request in time gets a 408 and is closed. */
  _idle(socket) {
    const conn = this._conns.get(socket);
    if (!conn || conn.requested || socket.destroyed) return;
    conn.timer = null;
    this._closing.add(socket);
    if (!socket.writable) {
      socket.destroy();
      return;
    }
    socket.end(rawErrorResponse(408), () => socket.destroy());
    // A client that never reads cannot keep it open either.
    setTimeout(() => socket.destroy(), CLIENT_ERROR_LINGER_MS).unref();
  }

  /**
   * Answers a request turned away before authentication and destroys its
   * connection once the reply is written, so a client without the token
   * cannot keep one connection busy with a stream of pipelined requests or
   * an endless body.
   */
  _reject(req, res, status, message, headers = {}) {
    const socket = req.socket;
    this._closing.add(socket);
    res.once('finish', () => socket.destroy());
    send(res, status, rpcError(null, SERVER_ERROR, message), { ...headers, Connection: 'close' });
  }

  async _handle(req, res) {
    const port = this.port;
    const host = String(req.headers.host || '').toLowerCase();
    if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) {
      return this._reject(req, res, 403, 'Forbidden: bad Host header.');
    }
    if (req.headers.origin !== undefined) {
      return this._reject(req, res, 403, 'Forbidden: browser requests are not allowed.');
    }

    const path = String(req.url || '').split('?')[0];
    if (path !== '/mcp' && path !== HELLO_PATH) {
      return this._reject(req, res, 404, 'Not found.');
    }
    if (req.method !== 'POST') {
      return this._reject(req, res, 405, 'Method not allowed.', { Allow: 'POST' });
    }
    if (path === HELLO_PATH) return this._hello(req, res);

    let expected;
    try { expected = this._getToken(); } catch { expected = ''; }
    if (!tokenMatches(req.headers.authorization, expected)) {
      return this._reject(req, res, 401, 'Unauthorized.', { 'WWW-Authenticate': 'Bearer' });
    }
    // A connection that has shown the token is never closed to make room.
    const conn = this._conns.get(req.socket);
    if (conn) conn.authed = true;

    const body = await readBody(req, MAX_BODY_BYTES);
    if (body === null) {
      return send(res, 413, rpcError(null, SERVER_ERROR, 'Request body is larger than 1 MiB.'));
    }
    let msg;
    try {
      msg = JSON.parse(body.toString('utf8'));
    } catch {
      return send(res, 400, rpcError(null, PARSE_ERROR, 'Parse error'));
    }
    if (Array.isArray(msg)) {
      return send(res, 400, rpcError(null, INVALID_REQUEST, 'Batch requests are not supported.'));
    }
    if (!isPlainObject(msg)) {
      return send(res, 400, rpcError(null, PARSE_ERROR, 'Parse error: expected a JSON object.'));
    }

    const version = req.headers['mcp-protocol-version'];
    if (version !== undefined && !PROTOCOL_VERSIONS.includes(version)) {
      return send(res, 400, rpcError(null, SERVER_ERROR, `Unsupported MCP-Protocol-Version: ${version}`));
    }

    return this._message(msg, res);
  }

  /**
   * POST /mcp-hello (see HELLO_PATH): proves that this server knows the
   * token without revealing it. Comes after the Host and Origin checks; it
   * never marks the connection as authenticated.
   */
  async _hello(req, res) {
    const conn = this._conns.get(req.socket);
    if (!conn || conn.hello) {
      return this._reject(req, res, 429, 'Too many requests.', { 'Retry-After': '1' });
    }
    conn.hello = true;
    const body = await readBody(req, HELLO_MAX_BODY_BYTES);
    if (body === null) return this._reject(req, res, 413, 'Request body is too large.');
    let nonce;
    try { nonce = JSON.parse(body.toString('utf8')).nonce; } catch { nonce = undefined; }
    if (typeof nonce !== 'string' || !HELLO_NONCE.test(nonce)) {
      return this._reject(req, res, 400, 'Bad request: nonce must be 64 lowercase hex characters.');
    }
    let token;
    try { token = this._getToken(); } catch { token = ''; }
    // Never a proof made with an empty key.
    if (typeof token !== 'string' || token === '') return this._reject(req, res, 401, 'Unauthorized.');
    // The bridge sends the token on this connection next.
    conn.seq = ++this._connSeq;
    return send(res, 200, { proof: helloProof(token, Buffer.from(nonce, 'hex')).toString('hex') });
  }

  async _message(msg, res) {
    const hasId = hasOwn(msg, 'id');
    const id = msg.id;
    if (msg.jsonrpc !== '2.0') {
      return send(res, 400, rpcError(null, INVALID_REQUEST, 'Invalid Request: jsonrpc must be "2.0".'));
    }
    if (hasId && typeof id !== 'string' && !(typeof id === 'number' && Number.isFinite(id))) {
      return send(res, 400, rpcError(null, INVALID_REQUEST, 'Invalid Request: id must be a string or a number.'));
    }
    if (!hasOwn(msg, 'method')) {
      // A client's response to a server request; this server never sends any.
      if (hasId && (hasOwn(msg, 'result') || hasOwn(msg, 'error'))) return send(res, 202);
      return send(res, 400, rpcError(null, INVALID_REQUEST, 'Invalid Request: missing method.'));
    }
    if (typeof msg.method !== 'string') {
      return send(res, 400, rpcError(hasId ? id : null, INVALID_REQUEST, 'Invalid Request: method must be a string.'));
    }
    // JSON-RPC notifications never get a response body.
    if (!hasId) return send(res, 202);

    const params = msg.params === undefined ? {} : msg.params;
    switch (msg.method) {
      case 'initialize': {
        const requested = isPlainObject(params) ? params.protocolVersion : undefined;
        return send(res, 200, rpcResult(id, {
          protocolVersion: PROTOCOL_VERSIONS.includes(requested) ? requested : PROTOCOL_VERSIONS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: this._serverInfo,
          instructions: this._instructions,
        }));
      }
      case 'ping':
        return send(res, 200, rpcResult(id, {}));
      case 'tools/list':
        return send(res, 200, rpcResult(id, {
          tools: [...this._tools.values()].map((t) => ({
            name: t.name,
            description: t.description,
            inputSchema: t.inputSchema || { type: 'object', properties: {} },
            annotations: t.annotations,
          })),
        }));
      case 'tools/call':
        return this._callTool(id, params, res);
      default:
        return send(res, 200, rpcError(id, METHOD_NOT_FOUND, `Method not found: ${msg.method}`));
    }
  }

  async _callTool(id, params, res) {
    if (!isPlainObject(params) || typeof params.name !== 'string') {
      return send(res, 200, rpcError(id, INVALID_PARAMS, 'Invalid params: name must be a string.'));
    }
    const tool = this._tools.get(params.name);
    if (!tool) {
      return send(res, 200, rpcError(id, INVALID_PARAMS, `Unknown tool: ${params.name}`));
    }
    const args = params.arguments === undefined ? {} : params.arguments;
    if (!isPlainObject(args)) {
      return send(res, 200, rpcError(id, INVALID_PARAMS, 'Invalid params: arguments must be an object.'));
    }

    const controller = new AbortController();
    this._inflight.add(controller);
    const seconds = this._callTimeoutMs / 1000;
    const timer = setTimeout(() => {
      controller.abort(new Error(`The ${tool.name} call timed out after ${seconds} s.`));
    }, this._callTimeoutMs);
    timer.unref();
    const onClose = () => {
      if (!res.writableFinished) controller.abort(new Error('The client disconnected.'));
    };
    res.on('close', onClose);

    let result;
    try {
      const run = (async () => {
        if (this._onCall) await this._onCall(tool.name, args);
        return tool.handler(args, { signal: controller.signal });
      })();
      // Handlers that ignore the signal must not hold the response open.
      result = await untilAborted(run, controller.signal);
      if (!isPlainObject(result) || !Array.isArray(result.content)) {
        result = errorResult(new Error(`The ${tool.name} tool returned an invalid result.`));
      }
    } catch (err) {
      result = errorResult(err);
    } finally {
      clearTimeout(timer);
      this._inflight.delete(controller);
      res.removeListener('close', onClose);
    }
    return send(res, 200, rpcResult(id, result));
  }
}

module.exports = {
  McpServer, PROTOCOL_VERSIONS, MAX_BODY_BYTES, CALL_TIMEOUT_MS, MAX_CONNECTIONS, HARD_MAX_CONNECTIONS, REQUEST_TIMEOUT_MS,
  IDLE_TIMEOUT_MS, HELLO_PATH, HELLO_LABEL, helloProof,
};
