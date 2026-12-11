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

const fs = require('fs');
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

const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const INTERNAL_ERROR = -32603;
const SERVER_ERROR = -32000;

const NOT_RUNNING = 'Biclutch is not running with "Browse with agents" turned on. Open Biclutch and choose Browse with agents.';
const TOKEN_REJECTED = 'Biclutch rejected the connection token.';
const NO_REPLY = 'Biclutch sent no reply.';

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
  // The token goes only to a port Biclutch itself says it is listening on.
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
 * waiting on it for the token.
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
  const { port, token } = await readTarget(ctx.settingsFile);
  const signal = AbortSignal.timeout(ctx.requestTimeoutMs);
  let res;
  let text;
  try {
    res = await ctx.fetchImpl(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      // No Origin header: the server refuses requests that carry one.
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body,
      // The endpoint never redirects; following one could carry the token elsewhere.
      redirect: 'error',
      signal,
    });
    text = await res.text();
  } catch (err) {
    throw networkError(err, signal, port, ctx.requestTimeoutMs);
  }

  const status = res.status;
  if (status === 401) throw new BridgeError(TOKEN_REJECTED, `HTTP 401 from 127.0.0.1:${port}.`);
  const ok = status >= 200 && status < 300;
  const type = String((res.headers && typeof res.headers.get === 'function' && res.headers.get('content-type')) || '').toLowerCase();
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
  fetchImpl = globalThis.fetch,
  errorLog,
  requestTimeoutMs = REQUEST_TIMEOUT_MS,
} = {}) {
  if (typeof settingsFile !== 'string' || !settingsFile) throw new TypeError('settingsFile must be a path.');
  if (!input || typeof input[Symbol.asyncIterator] !== 'function') throw new TypeError('input must be a readable stream.');
  if (!output || typeof output.write !== 'function') throw new TypeError('output must be a writable stream.');
  if (typeof fetchImpl !== 'function') throw new TypeError('fetchImpl must be a function.');

  const log = makeLogger(errorLog);
  const writer = createWriter(output, log);
  const ctx = { settingsFile, fetchImpl, log, requestTimeoutMs };
  const splitter = createLineSplitter();
  const decoder = new StringDecoder('utf8');

  const handle = async (lines) => {
    for (const line of lines) {
      for (const reply of await handleLine(line, ctx)) await writer.write(reply);
    }
  };

  for await (const chunk of input) {
    await handle(splitter.push(typeof chunk === 'string' ? chunk : decoder.write(chunk)));
  }
  await handle(splitter.push(decoder.end()));
  await handle(splitter.end());
}

module.exports = {
  runStdioBridge,
  SERVER_FILE,
  NOT_RUNNING,
  TOKEN_REJECTED,
  NO_REPLY,
  MAX_MESSAGE_BYTES,
  REQUEST_TIMEOUT_MS,
};
