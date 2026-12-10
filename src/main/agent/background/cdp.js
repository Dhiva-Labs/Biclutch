'use strict';

// A minimal Chrome DevTools Protocol client for the local Obscura engine.
// One WebSocket carries every background tab: Obscura keeps all pages of a
// connection on one thread, and flattened sessions (Target.attachToTarget
// with flatten: true) address each page by sessionId on that one socket.
//
// Node's global WebSocket (undici, Node 22+ and Electron's main process)
// accepts a `headers` option, which carries Obscura's bearer token, and sends
// no Origin header. Nothing here logs messages: they can hold cookie values.

const { EventEmitter } = require('events');

const CONNECT_TIMEOUT_MS = 10000;
const COMMAND_TIMEOUT_MS = 30000;

class CdpError extends Error {
  constructor(message, { code, method } = {}) {
    super(message);
    this.name = 'CdpError';
    this.code = code;
    this.method = method;
  }
}

function abortReason(signal) {
  const reason = signal && signal.reason;
  if (reason instanceof Error && reason.name !== 'AbortError') return reason;
  if (typeof reason === 'string' && reason) return new Error(reason);
  return new Error('The action was stopped.');
}

class CdpConnection extends EventEmitter {
  /**
   * Opens the browser-level endpoint. `token` goes in the Authorization
   * header, never in the URL.
   */
  static connect({
    host = '127.0.0.1', port, token, path = '/devtools/browser', timeoutMs = CONNECT_TIMEOUT_MS,
    WebSocketImpl = globalThis.WebSocket, commandTimeoutMs = COMMAND_TIMEOUT_MS,
  } = {}) {
    if (typeof WebSocketImpl !== 'function') {
      return Promise.reject(new Error('This version of Node has no built-in WebSocket, which background mode needs.'));
    }
    if (!Number.isInteger(port) || port <= 0 || port > 65535) return Promise.reject(new Error('Invalid engine port.'));
    return new Promise((resolve, reject) => {
      const headers = token ? { Authorization: `Bearer ${token}` } : {};
      let ws;
      try {
        ws = new WebSocketImpl(`ws://${host}:${port}${path}`, { headers });
      } catch (err) {
        reject(new Error(`Could not connect to the background engine: ${(err && err.message) || err}`));
        return;
      }
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { ws.close(); } catch { /* already closing */ }
        reject(new Error('The background engine did not accept the connection in time.'));
      }, timeoutMs);
      ws.onopen = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(new CdpConnection(ws, { commandTimeoutMs }));
      };
      ws.onerror = (event) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const detail = event && (event.message || (event.error && event.error.message));
        reject(new Error(`Could not connect to the background engine${detail ? `: ${detail}` : '.'}`));
      };
      ws.onclose = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new Error('The background engine closed the connection.'));
      };
    });
  }

  constructor(ws, { commandTimeoutMs = COMMAND_TIMEOUT_MS } = {}) {
    super();
    // Waiters for many sessions may listen to the same event names.
    this.setMaxListeners(0);
    this._ws = ws;
    this._nextId = 1;
    this._pending = new Map();
    this._closed = false;
    this._commandTimeoutMs = commandTimeoutMs;
    try { ws.binaryType = 'arraybuffer'; } catch { /* not settable */ }
    ws.onmessage = (event) => this._onMessage(event.data);
    ws.onclose = () => this._onClose('The background engine closed the connection.');
    ws.onerror = () => this._onClose('The connection to the background engine failed.');
  }

  get closed() {
    return this._closed;
  }

  /**
   * Sends one command; resolves its result or rejects with a CdpError.
   * `sessionId` addresses a flattened target session.
   */
  send(method, params = {}, sessionId, { timeoutMs, signal } = {}) {
    if (this._closed) return Promise.reject(new CdpError('The background engine is not running.', { method }));
    if (signal && signal.aborted) return Promise.reject(abortReason(signal));
    const id = this._nextId++;
    const message = { id, method, params: params || {} };
    if (sessionId) message.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      const limit = timeoutMs === undefined ? this._commandTimeoutMs : timeoutMs;
      const entry = { method, resolve, reject, timer: null, signal, onAbort: null };
      const finish = () => {
        clearTimeout(entry.timer);
        if (entry.signal && entry.onAbort) entry.signal.removeEventListener('abort', entry.onAbort);
        this._pending.delete(id);
      };
      entry.resolve = (value) => { finish(); resolve(value); };
      entry.reject = (err) => { finish(); reject(err); };
      if (limit > 0) {
        entry.timer = setTimeout(() => entry.reject(new CdpError(`The background engine did not answer ${method} in time.`, { method })), limit);
      }
      if (signal) {
        entry.onAbort = () => entry.reject(abortReason(signal));
        signal.addEventListener('abort', entry.onAbort, { once: true });
      }
      this._pending.set(id, entry);
      try {
        this._ws.send(JSON.stringify(message));
      } catch (err) {
        entry.reject(new CdpError(`Could not reach the background engine: ${(err && err.message) || err}`, { method }));
      }
    });
  }

  /**
   * Resolves with the params of the next `method` event (for `sessionId`
   * when given) that passes `predicate`.
   */
  waitFor(method, { sessionId, predicate, timeoutMs = COMMAND_TIMEOUT_MS, signal } = {}) {
    if (this._closed) return Promise.reject(new CdpError('The background engine is not running.', { method }));
    if (signal && signal.aborted) return Promise.reject(abortReason(signal));
    return new Promise((resolve, reject) => {
      let timer = null;
      const cleanup = () => {
        clearTimeout(timer);
        this.off(method, onEvent);
        this.off('close', onClose);
        if (signal) signal.removeEventListener('abort', onAbort);
      };
      const onEvent = (params, eventSession) => {
        if (sessionId && eventSession !== sessionId) return;
        let ok = true;
        try { ok = !predicate || predicate(params); } catch { ok = false; }
        if (!ok) return;
        cleanup();
        resolve(params);
      };
      const onClose = () => { cleanup(); reject(new CdpError('The background engine is not running.', { method })); };
      const onAbort = () => { cleanup(); reject(abortReason(signal)); };
      this.on(method, onEvent);
      this.once('close', onClose);
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      if (timeoutMs > 0) timer = setTimeout(() => { cleanup(); reject(new CdpError(`Timed out waiting for ${method}.`, { method })); }, timeoutMs);
    });
  }

  close() {
    if (this._closed) return;
    try { this._ws.close(); } catch { /* already closed */ }
    this._onClose('The background engine connection was closed.');
  }

  _onMessage(data) {
    let msg;
    try {
      msg = JSON.parse(typeof data === 'string' ? data : Buffer.from(data).toString('utf8'));
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;
    if (msg.id !== undefined && this._pending.has(msg.id)) {
      const entry = this._pending.get(msg.id);
      if (msg.error) {
        const text = (msg.error && msg.error.message) || 'Unknown error';
        entry.reject(new CdpError(`${entry.method}: ${text}`, { code: msg.error.code, method: entry.method }));
      } else {
        entry.resolve(msg.result || {});
      }
      return;
    }
    if (typeof msg.method === 'string') {
      const params = msg.params || {};
      this.emit(msg.method, params, msg.sessionId);
      this.emit('event', { method: msg.method, params, sessionId: msg.sessionId });
    }
  }

  _onClose(reason) {
    if (this._closed) return;
    this._closed = true;
    for (const entry of [...this._pending.values()]) entry.reject(new CdpError(reason, { method: entry.method }));
    this._pending.clear();
    this.emit('close', reason);
  }
}

module.exports = { CdpConnection, CdpError, connect: (opts) => CdpConnection.connect(opts) };
