// Copied from src/main/agent/stdio-bridge.js in the Biclutch repository by
// scripts/sync.js. Do not edit it here: change the original, then run
// `npm run sync` in ecosystem/biclutch-mcp.
'use strict';

// stdio MCP bridge (`biclutch --mcp-stdio`). Claude Desktop and other stdio
// MCP clients speak newline-delimited JSON-RPC on stdin and read replies on
// stdout. Each message is forwarded to the running Biclutch's HTTP MCP
// endpoint (docs/agent-mode.md) and the reply comes back as one JSON line.
// Plain Node, no Electron, so it is unit-tested directly. The contract is the
// "stdio bridge" section of docs/assistant.md.
//
// The token goes only over a connection on which the server has first proved
// that it knows the token (POST /mcp-hello), and that connection is opened
// with node:net straight to 127.0.0.1, so no proxy setting ever applies.

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const net = require('net');
const path = require('path');
const { StringDecoder } = require('string_decoder');

// The MCP server refuses bodies over 1 MiB; bigger messages are answered here.
const MAX_MESSAGE_BYTES = 1024 * 1024;
// A line still growing past this is dropped unread so memory stays bounded.
const MAX_LINE_CHARS = 16 * 1024 * 1024;
// The server ends a tool call after 60 s; this only catches a hung connection.
const REQUEST_TIMEOUT_MS = 120 * 1000;
// Biclutch writes this file next to settings.json while its MCP server is
// listening ({ pid, port, startedAt }) and removes it when the server stops.
const SERVER_FILE = 'agent-server.json';
// The server check (mcp-server.js has the same values): a fresh random nonce,
// answered with HMAC-SHA256(token, nonce || HELLO_LABEL).
const HELLO_PATH = '/mcp-hello';
const HELLO_LABEL = 'biclutch-mcp-hello-v1';
const NONCE_BYTES = 32;
const HELLO_TIMEOUT_MS = 10 * 1000;
const MAX_HELLO_REPLY_BYTES = 4096;
// A checked connection carries the next message only this soon after the
// last reply, well before the server closes idle connections (5 s).
const LINK_IDLE_MS = 2000;
// Error codes of this module's own transport.
const LINK_CLOSED = 'BICLUTCH_LINK_CLOSED';
const REPLY_TOO_BIG = 'BICLUTCH_REPLY_TOO_BIG';

const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const INTERNAL_ERROR = -32603;
const SERVER_ERROR = -32000;

const NOT_RUNNING = 'Biclutch is not running with "Browse with agents" turned on. Open Biclutch and choose Browse with agents.';
const TOKEN_REJECTED = 'Biclutch rejected the connection token.';
const NO_REPLY = 'Biclutch sent no reply.';
const NEEDS_UPDATE = 'Biclutch must be updated or restarted before it can connect. Update Biclutch, or quit and reopen it.';
const NOT_VERIFIED = `The program on Biclutch's port did not prove it is Biclutch, so the connection token was not sent. Quit and reopen Biclutch.`;
const BUSY = 'Biclutch is busy. Try again in a moment.';
const CONNECTION_CLOSED = 'Biclutch closed the connection before the message was sent.';

// Marks a line that went over MAX_LINE_CHARS.
const OVERSIZE = Symbol('oversize');

/** An error whose message is the reply text; `detail` goes to the error log. */
class BridgeError extends Error {
  constructor(message, detail) {
    super(message);
    this.detail = detail || message;
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function rpcError(id, code, message) {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

/** The id a reply can echo: strings, finite numbers and null only. */
function replyId(msg) {
  const id = msg.id;
  if (typeof id === 'string' || (typeof id === 'number' && Number.isFinite(id))) return id;
  return null;
}

/** Notifications and the client's responses to server requests get no reply. */
function expectsNoReply(msg) {
  if (!hasOwn(msg, 'id')) return true;
  return isResponse(msg);
}

/** A JSON-RPC response (result or error), as opposed to a request or notification. */
function isResponse(msg) {
  return isPlainObject(msg) && !hasOwn(msg, 'method') && (hasOwn(msg, 'result') || hasOwn(msg, 'error'));
}

function makeLogger(errorLog) {
  if (typeof errorLog === 'function') {
    return (text) => { try { errorLog(text); } catch { /* logging never breaks the bridge */ } };
  }
  if (errorLog && typeof errorLog.write === 'function') {
    return (text) => { try { errorLog.write(`${text}\n`); } catch { /* as above */ } };
  }
  return () => {};
}

/**
 * Splits decoded text into lines. A line may span many chunks and a chunk may
 * hold many lines. Lines longer than `maxChars` come out as OVERSIZE.
 */
function createLineSplitter(maxChars = MAX_LINE_CHARS) {
  let parts = [];
  let size = 0;
  let overflow = false;

  const finish = (piece) => {
    const line = overflow || size + piece.length > maxChars ? OVERSIZE : parts.join('') + piece;
    parts = [];
    size = 0;
    overflow = false;
    return line;
  };

  return {
    push(text) {
      const lines = [];
      let start = 0;
      let nl;
      while ((nl = text.indexOf('\n', start)) !== -1) {
        lines.push(finish(text.slice(start, nl)));
        start = nl + 1;
      }
      const rest = text.slice(start);
      if (rest && !overflow) {
        if (size + rest.length > maxChars) {
          overflow = true;
          parts = [];
          size = 0;
        } else {
          parts.push(rest);
          size += rest.length;
        }
      }
      return lines;
    },
    /** The last line when the input ends without a newline. */
    end() {
      if (!overflow && size === 0) return [];
      return [finish('')];
    },
  };
}

/** Writes one JSON value per line, waiting while the output is full. */
function createWriter(output, log) {
  let broken = false;
  output.on('error', (err) => {
    if (!broken) log(`Could not write to the MCP client: ${err.message}`);
    broken = true;
  });
  const drained = () => new Promise((resolve) => {
    const done = () => {
      output.removeListener('drain', done);
      output.removeListener('close', done);
      output.removeListener('error', done);
      resolve();
    };
    output.on('drain', done);
    output.on('close', done);
    output.on('error', done);
  });
  return {
    async write(value) {
      if (broken || output.destroyed || output.writableEnded) return;
      const line = JSON.stringify(value);
      if (line === undefined) return;
      if (!output.write(`${line}\n`)) await drained();
    },
  };
}

/**
 * Port and token of the running Biclutch, read fresh from its settings, once
 * agent-server.json next to them shows it listening on that port.
 */
async function readTarget(settingsFile) {
  let raw;
  try {
    raw = await fs.promises.readFile(settingsFile, 'utf8');
  } catch (err) {
    throw new BridgeError(NOT_RUNNING, err.code === 'ENOENT'
      ? `No settings file at ${settingsFile}.`
      : `Could not read the settings file: ${err.message}`);
  }
  let settings;
  try {
    settings = JSON.parse(raw);
  } catch {
    throw new BridgeError(NOT_RUNNING, 'The settings file is not valid JSON.');
  }
  if (!isPlainObject(settings) || settings.mode !== 'agents') {
    const mode = isPlainObject(settings) ? settings.mode : undefined;
    throw new BridgeError(NOT_RUNNING, `Browse with agents is off (mode is ${JSON.stringify(mode === undefined ? null : mode)}).`);
  }
  const agents = isPlainObject(settings.agents) ? settings.agents : {};
  // Each install picks its own port the first time agents mode starts. With
  // none recorded nothing is listening yet, and the token must never go to a
  // guessed port, where another program could be waiting for it.
  const n = Number(agents.port);
  if (!Number.isInteger(n) || n <= 0 || n >= 65536) {
    throw new BridgeError(NOT_RUNNING, 'The settings file has no valid agents port: agents mode has not started yet.');
  }
  const port = n;
  const token = typeof agents.token === 'string' ? agents.token : '';
  // Biclutch writes the token before it starts listening, so none means not started.
  if (!token) throw new BridgeError(NOT_RUNNING, 'The settings file has no agents token yet.');
  if (!/^[\x21-\x7e]+$/.test(token)) {
    throw new BridgeError(TOKEN_REJECTED, 'The agents token in the settings file has characters a header cannot carry.');
  }
  // The token goes only to a port Biclutch itself says it is listening on,
  // and then only once the server there proves it knows it (proveServer).
  await checkServerFile(path.join(path.dirname(settingsFile), SERVER_FILE), port);
  return { port, token };
}

/** True when a process with this pid exists and this user may signal it. */
function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    // ESRCH: no such process. EPERM: another user's process, which is not
    // the Biclutch this user runs, so it counts as gone too.
    return false;
  }
}

/**
 * Throws NOT_RUNNING unless `file` (agent-server.json) says a live Biclutch
 * process is listening on `port`. Settings alone are not enough: they keep
 * the port after Biclutch quits or crashes, and another program could be
 * waiting on it for the token. A live pid is not proof either (after a crash
 * the number can belong to any process), so proveServer still runs.
 */
async function checkServerFile(file, port) {
  let raw;
  try {
    raw = await fs.promises.readFile(file, 'utf8');
  } catch (err) {
    throw new BridgeError(NOT_RUNNING, err.code === 'ENOENT'
      ? `No ${SERVER_FILE} next to the settings file: Biclutch's agent server is not listening.`
      : `Could not read ${SERVER_FILE}: ${err.message}`);
  }
  let info;
  try {
    info = JSON.parse(raw);
  } catch {
    throw new BridgeError(NOT_RUNNING, `${SERVER_FILE} is not valid JSON.`);
  }
  const pid = isPlainObject(info) ? Number(info.pid) : NaN;
  if (!Number.isInteger(pid) || pid <= 0) throw new BridgeError(NOT_RUNNING, `${SERVER_FILE} has no valid pid.`);
  if (!processAlive(pid)) {
    throw new BridgeError(NOT_RUNNING, `The Biclutch process in ${SERVER_FILE} (pid ${pid}) is not running.`);
  }
  if (Number(info.port) !== port) {
    throw new BridgeError(NOT_RUNNING, `${SERVER_FILE} names port ${JSON.stringify(info.port)}, but the settings file says ${port}.`);
  }
}

/** HMAC-SHA256(token, nonce || HELLO_LABEL): what the server must answer. */
function helloProof(token, nonce) {
  return crypto.createHmac('sha256', Buffer.from(token, 'utf8')).update(nonce).update(HELLO_LABEL, 'utf8').digest();
}

function codedError(code, message) {
  return Object.assign(new Error(message), { code });
}

/**
 * One connection to 127.0.0.1:`port`, opened with node:net, so no proxy
 * setting (HTTP_PROXY, HTTPS_PROXY, NODE_USE_ENV_PROXY) ever applies. It never
 * opens a second one: once the server has proved itself on it, whatever is
 * sent goes to that same server, even if the port has changed hands since.
 * `request` resolves { status, type, text } once the whole reply is in.
 */
function openLink(port) {
  let socket = null;
  let lastReply = 0;
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1, maxFreeSockets: 1 });
  agent.createConnection = (options, callback) => {
    if (socket) {
      process.nextTick(callback, codedError(LINK_CLOSED, `The connection to 127.0.0.1:${port} closed.`));
      return undefined;
    }
    socket = net.connect({ host: '127.0.0.1', port });
    return socket;
  };
  const request = (urlPath, { headers, body, signal, maxBytes = Infinity }) => new Promise((resolve, reject) => {
    let settled = false;
    let req = null;
    const settle = (err, value) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      if (err) reject(err);
      else resolve(value);
    };
    const onAbort = () => {
      settle(signal.reason);
      if (req) req.destroy();
    };
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
    const data = Buffer.from(body, 'utf8');
    req = http.request({
      host: '127.0.0.1',
      port,
      method: 'POST',
      path: urlPath,
      agent,
      headers: { ...headers, 'Content-Length': data.length },
    });
    req.on('error', (err) => settle(err));
    req.on('response', (res) => {
      const chunks = [];
      let size = 0;
      res.on('data', (chunk) => {
        size += chunk.length;
        if (size > maxBytes) {
          settle(codedError(REPLY_TOO_BIG, `The reply from 127.0.0.1:${port} was over ${maxBytes} bytes.`));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => {
        lastReply = Date.now();
        settle(null, {
          status: res.statusCode,
          type: String(res.headers['content-type'] || ''),
          text: Buffer.concat(chunks).toString('utf8'),
        });
      });
      res.on('error', (err) => settle(err));
      res.on('close', () => settle(codedError('ECONNRESET', `The reply from 127.0.0.1:${port} was cut off.`)));
    });
    req.end(data);
  });
  return {
    port,
    token: null,
    request,
    /** Open, and used recently enough that the server has not closed it. */
    usable: () => Boolean(socket) && !socket.destroyed && socket.readyState === 'open'
      && Date.now() - lastReply < LINK_IDLE_MS,
    close: () => {
      agent.destroy();
      if (socket) socket.destroy();
    },
  };
}

/**
 * Has the server on `link` prove it knows `token`, before anything carries
 * it: a fresh random nonce, answered with HMAC-SHA256(token, nonce ||
 * HELLO_LABEL). Anything else gets no token: a Biclutch from before this
 * check (no /mcp-hello), a redirect, a wrong or missing proof.
 */
async function proveServer(link, port, token) {
  const nonce = crypto.randomBytes(NONCE_BYTES);
  const signal = AbortSignal.timeout(HELLO_TIMEOUT_MS);
  const where = `${HELLO_PATH} on 127.0.0.1:${port}`;
  let res;
  try {
    res = await link.request(HELLO_PATH, {
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ nonce: nonce.toString('hex') }),
      signal,
      maxBytes: MAX_HELLO_REPLY_BYTES,
    });
  } catch (err) {
    if (err && err.code === REPLY_TOO_BIG) throw new BridgeError(NOT_VERIFIED, `${err.message} (${where})`);
    throw networkError(err, signal, port, HELLO_TIMEOUT_MS);
  }
  if (res.status === 404 || res.status === 405) {
    throw new BridgeError(NEEDS_UPDATE, `HTTP ${res.status} from ${where}: a Biclutch from before the server check, or another program.`);
  }
  if (res.status === 429) throw new BridgeError(BUSY, `HTTP 429 from ${where}.`);
  if (res.status !== 200) throw new BridgeError(NOT_VERIFIED, `HTTP ${res.status} from ${where}.`);
  let proof;
  try { proof = JSON.parse(res.text).proof; } catch { proof = undefined; }
  if (typeof proof !== 'string' || !/^[0-9a-f]{64}$/.test(proof)) {
    throw new BridgeError(NOT_VERIFIED, `${where} sent no valid proof.`);
  }
  if (!crypto.timingSafeEqual(Buffer.from(proof, 'hex'), helloProof(token, nonce))) {
    const err = new BridgeError(NOT_VERIFIED, `The proof from ${where} does not match the token in the settings file.`);
    // The token may have changed just now: worth one more try with the settings read again.
    err.retry = true;
    throw err;
  }
}

function dropLink(ctx) {
  if (ctx.link) ctx.link.close();
  ctx.link = null;
}

/** A connection to `port` whose server has proved it knows `token`. */
async function checkedLink(ctx, port, token) {
  const current = ctx.link;
  if (current && current.port === port && current.token === token && current.usable()) return current;
  dropLink(ctx);
  const link = openLink(port);
  try {
    await proveServer(link, port, token);
  } catch (err) {
    link.close();
    throw err;
  }
  link.token = token;
  ctx.link = link;
  return link;
}

/** POSTs one message with the token, over a checked connection; resolves { status, type, text }. */
async function postMessage(body, { port, token }, ctx) {
  const link = await checkedLink(ctx, port, token);
  const signal = AbortSignal.timeout(ctx.requestTimeoutMs);
  // No Origin header: the server refuses requests that carry one.
  const headers = {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
  };
  try {
    if (!ctx.fetchImpl) return await link.request('/mcp', { headers, body, signal });
    // Tests only: an injected fetch carries the message itself.
    const res = await ctx.fetchImpl(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      headers,
      body,
      // The endpoint never redirects; following one could carry the token elsewhere.
      redirect: 'error',
      signal,
    });
    const text = await res.text();
    const type = (res.headers && typeof res.headers.get === 'function' && res.headers.get('content-type')) || '';
    return { status: res.status, type: String(type), text };
  } catch (err) {
    dropLink(ctx);
    if (err && err.code === LINK_CLOSED) {
      // Nothing was sent: the connection closed before the message went out.
      const closed = new BridgeError(CONNECTION_CLOSED, `127.0.0.1:${port} closed the checked connection before the message was sent.`);
      closed.retry = true;
      throw closed;
    }
    throw networkError(err, signal, port, ctx.requestTimeoutMs);
  }
}

/** Every `code` on an error, its causes and aggregated errors. */
function errorCodes(err) {
  const codes = [];
  const seen = new Set();
  const visit = (e, depth) => {
    if (!e || typeof e !== 'object' || seen.has(e) || depth > 5) return;
    seen.add(e);
    if (typeof e.code === 'string') codes.push(e.code);
    if (Array.isArray(e.errors)) for (const sub of e.errors) visit(sub, depth + 1);
    visit(e.cause, depth + 1);
  };
  visit(err, 0);
  return codes;
}

function networkError(err, signal, port, timeoutMs) {
  if (signal.aborted) {
    const seconds = Math.round(timeoutMs / 1000);
    return new BridgeError(`Biclutch did not answer within ${seconds} s.`, `No reply from port ${port} after ${timeoutMs} ms.`);
  }
  const codes = errorCodes(err);
  const reason = (err && err.message) || String(err);
  if (codes.includes('ECONNREFUSED')) {
    return new BridgeError(NOT_RUNNING, `Connection refused on 127.0.0.1:${port}.`);
  }
  const what = codes[codes.length - 1] || reason;
  return new BridgeError(`Could not reach Biclutch (${what}).`, `Request to 127.0.0.1:${port} failed: ${reason}${codes.length ? ` [${codes.join(', ')}]` : ''}`);
}

/** The JSON-RPC messages in a text/event-stream body (one per event). */
function parseEventStream(text) {
  const events = [];
  let data = [];
  const flush = () => {
    if (data.length) events.push(data.join('\n'));
    data = [];
  };
  for (const line of text.split(/\r\n|\r|\n/)) {
    if (line === '') { flush(); continue; }
    if (line.startsWith(':')) continue;
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'data') data.push(value);
  }
  flush();
  return events.map((event) => {
    try {
      return JSON.parse(event);
    } catch {
      throw new BridgeError('Biclutch sent a reply that is not JSON.', 'An event-stream reply held an event that is not JSON.');
    }
  });
}

/**
 * POSTs one message to Biclutch and resolves the messages to write back.
 * `meta` is { id, label, expectReply }: a request (`expectReply`) always gets
 * a response for its id, even when Biclutch's reply holds none.
 */
async function forward(body, meta, ctx) {
  const { id, label, expectReply } = meta;
  let port;
  let res;
  for (let attempt = 1; ; attempt++) {
    let target;
    try {
      target = await readTarget(ctx.settingsFile);
    } catch (err) {
      dropLink(ctx);
      throw err;
    }
    port = target.port;
    try {
      res = await postMessage(body, target, ctx);
      break;
    } catch (err) {
      // Once more from the settings on, only where nothing carried the token.
      if (attempt === 1 && err && err.retry) continue;
      throw err;
    }
  }

  const { status, text } = res;
  if (status === 401) throw new BridgeError(TOKEN_REJECTED, `HTTP 401 from 127.0.0.1:${port}.`);
  const ok = status >= 200 && status < 300;
  const type = res.type.toLowerCase();
  let replies;
  if (ok && type.startsWith('text/event-stream')) {
    replies = parseEventStream(text);
  } else if (!text.trim()) {
    if (!ok) throw new BridgeError(`Biclutch error ${status}.`, `HTTP ${status} with an empty body from 127.0.0.1:${port}.`);
    replies = [];
  } else {
    let reply;
    try {
      reply = JSON.parse(text);
    } catch {
      throw new BridgeError(`Biclutch error ${status}.`, `HTTP ${status} from 127.0.0.1:${port} with a body that is not JSON.`);
    }
    if (!ok) {
      // Transport-level errors carry id null; the client is waiting on its own id.
      if (isPlainObject(reply) && isPlainObject(reply.error)) {
        return [{ jsonrpc: '2.0', id, error: reply.error }];
      }
      throw new BridgeError(`Biclutch error ${status}.`, `HTTP ${status} from 127.0.0.1:${port} without a JSON-RPC error.`);
    }
    replies = [reply];
  }
  // One message per POST, so any response in the reply is this request's.
  // Without one the client would wait for its id forever.
  if (expectReply && !replies.some(isResponse)) {
    ctx.log(`${label}: HTTP ${status} from 127.0.0.1:${port} held no JSON-RPC response (${replies.length} other message${replies.length === 1 ? '' : 's'}).`);
    replies.push(rpcError(id, SERVER_ERROR, NO_REPLY));
  }
  return replies;
}

/** Resolves the messages to write for one input line (possibly none). */
async function handleLine(line, ctx) {
  if (line === OVERSIZE) {
    ctx.log(`Dropped a message longer than ${MAX_LINE_CHARS} characters.`);
    return [rpcError(null, INVALID_REQUEST, 'Invalid Request: the message is too large.')];
  }
  const text = line.trim();
  if (!text) return [];
  let msg;
  try {
    msg = JSON.parse(text);
  } catch {
    ctx.log('Received a line that is not valid JSON.');
    return [rpcError(null, PARSE_ERROR, 'Parse error')];
  }
  // The same answers the HTTP server gives, without a round trip.
  if (Array.isArray(msg)) return [rpcError(null, INVALID_REQUEST, 'Batch requests are not supported.')];
  if (!isPlainObject(msg)) return [rpcError(null, PARSE_ERROR, 'Parse error: expected a JSON object.')];

  const silent = expectsNoReply(msg);
  const id = replyId(msg);
  const label = typeof msg.method === 'string' ? msg.method : 'response';
  let replies;
  try {
    if (Buffer.byteLength(text, 'utf8') > MAX_MESSAGE_BYTES) {
      throw new BridgeError('The message is larger than 1 MiB.', `Did not forward a ${label} message larger than 1 MiB.`);
    }
    replies = await forward(text, { id, label, expectReply: !silent }, ctx);
  } catch (err) {
    // One bad message must not end the bridge: anything unexpected is an internal error.
    const known = err instanceof BridgeError;
    ctx.log(`${label}: ${known ? err.detail : (err && err.stack) || String(err)}`);
    replies = [known ? rpcError(id, SERVER_ERROR, err.message) : rpcError(id, INTERNAL_ERROR, 'Internal error')];
  }
  return silent ? [] : replies;
}

/**
 * Runs the bridge until `input` ends and every message read so far has been
 * answered. Messages are handled strictly one at a time, in order.
 */
async function runStdioBridge({
  settingsFile,
  input,
  output,
  fetchImpl,
  errorLog,
  requestTimeoutMs = REQUEST_TIMEOUT_MS,
} = {}) {
  if (typeof settingsFile !== 'string' || !settingsFile) throw new TypeError('settingsFile must be a path.');
  if (!input || typeof input[Symbol.asyncIterator] !== 'function') throw new TypeError('input must be a readable stream.');
  if (!output || typeof output.write !== 'function') throw new TypeError('output must be a writable stream.');
  // Tests only: replaces the request that carries the message (after the
  // server check, which always runs over this module's own connection).
  if (fetchImpl !== undefined && typeof fetchImpl !== 'function') throw new TypeError('fetchImpl must be a function.');

  const log = makeLogger(errorLog);
  const writer = createWriter(output, log);
  const ctx = { settingsFile, fetchImpl, log, requestTimeoutMs, link: null };
  const splitter = createLineSplitter();
  const decoder = new StringDecoder('utf8');

  const handle = async (lines) => {
    for (const line of lines) {
      for (const reply of await handleLine(line, ctx)) await writer.write(reply);
    }
  };

  try {
    for await (const chunk of input) {
      await handle(splitter.push(typeof chunk === 'string' ? chunk : decoder.write(chunk)));
    }
    await handle(splitter.push(decoder.end()));
    await handle(splitter.end());
  } finally {
    dropLink(ctx);
  }
}

module.exports = {
  runStdioBridge,
  SERVER_FILE,
  NOT_RUNNING,
  TOKEN_REJECTED,
  NO_REPLY,
  NEEDS_UPDATE,
  NOT_VERIFIED,
  BUSY,
  CONNECTION_CLOSED,
  HELLO_PATH,
  HELLO_LABEL,
  MAX_MESSAGE_BYTES,
  REQUEST_TIMEOUT_MS,
  HELLO_TIMEOUT_MS,
};
