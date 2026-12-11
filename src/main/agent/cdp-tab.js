'use strict';

// The Chrome DevTools protocol on one of the person's Chromium tabs, through
// webContents.debugger. It is attached only while an agent may use the tab:
// the first tool call attaches it, and it detaches when access ends (release,
// take-back, the tab leaving the site it was handed over on) or the tab
// closes. Page code still runs in page-driver's isolated world; the protocol
// adds what that world cannot do:
//
// - JavaScript dialogs (alert, confirm, beforeunload): seen as they open and
//   answered with Page.handleJavaScriptDialog;
// - frames, including frames from other sites in their own process: found
//   with Page.getFrameTree and Target.setAutoAttach (flatten), each worked
//   through its own isolated world (Page.createIsolatedWorld) with
//   Runtime.evaluate in that world, so page scripts cannot see or change it;
// - DOM.setFileInputFiles for uploads;
// - input that reaches frames in another process (Input.dispatchMouseEvent,
//   Input.dispatchKeyEvent, Input.insertText: webContents.sendInputEvent and
//   insertText stop at the main frame's process), and intercepted drags
//   (Input.setInterceptDrags, Input.dispatchDragEvent), so a page's HTML5
//   drag never starts the system's drag loop.
//
// Runtime.enable is never sent (sites can notice it), and nothing here reads
// cookies, storage or network traffic. No Electron import: the debugger is the
// webContents' own, so tests pass a fake.

const { EventEmitter } = require('events');

const PROTOCOL_VERSION = '1.3';
const WORLD_NAME = 'biclutch-agent';
const COMMAND_TIMEOUT_MS = 10000;

const DEVTOOLS_BUSY = 'Biclutch could not connect to this tab through the DevTools protocol (another debugger may be '
  + 'attached to it). If DevTools is open on this tab, ask the person to close it, then try again.';
const NO_CDP = 'This needs Biclutch\'s DevTools connection to the tab, which is not available';

// Electron answers alert and confirm with a message box of its own. Once the
// protocol has answered a dialog, that box is left on screen with nothing
// behind it; Electron closes its boxes for a webContents on '-cancel-dialogs'
// (lib/browser/api/web-contents.ts), which it also emits on navigation. Used
// only when Electron listens for it.
const CANCEL_DIALOGS = '-cancel-dialogs';

const tabs = new WeakMap(); // webContents -> CdpTab
const keyState = new WeakMap(); // webContents -> { next, keys: Map(frameId -> n) }, outlives a detach

function abortError(signal) {
  const reason = signal && signal.reason;
  if (reason instanceof Error && reason.name !== 'AbortError') return reason;
  return new Error('The action was stopped.');
}

/** Frame keys ("f1", "f2", ...) never name another frame in the same tab, even after a detach. */
function frameKeyFor(wc, frameId) {
  let state = keyState.get(wc);
  if (!state) keyState.set(wc, (state = { next: 1, keys: new Map() }));
  let n = state.keys.get(frameId);
  if (!n) {
    n = state.next++;
    state.keys.set(frameId, n);
  }
  return `f${n}`;
}

class CdpTab extends EventEmitter {
  constructor(wc) {
    super();
    this.wc = wc;
    this.dbg = wc.debugger;
    this.attached = false;
    this.owned = false; // attached by us (so ours to detach)
    this.signal = null; // the access period it is attached for
    this.dialog = null; // { type, message, defaultPrompt, url, frameId, at }
    this.sessions = new Map(); // child sessionId -> { sessionId, targetId, parentFrameId, url }
    this.autoAttach = null; // promise once Target.setAutoAttach was sent
    this._onMessage = (event, method, params, sessionId) => this._message(method, params || {}, sessionId || '');
    this._onDetach = () => this._reset();
    this._onAbort = () => this.detach();
    this._onDestroyed = () => this.detach();
  }

  /** Attaches the debugger (once) for the access period `signal`. Throws DEVTOOLS_BUSY when it can't. */
  async attach(signal) {
    if (signal && signal.aborted) throw abortError(signal);
    if (!this.attached) {
      const dbg = this.dbg;
      if (!dbg || typeof dbg.attach !== 'function' || typeof dbg.sendCommand !== 'function') throw new Error(DEVTOOLS_BUSY);
      let already = false;
      try { already = typeof dbg.isAttached === 'function' && dbg.isAttached() === true; } catch { already = false; }
      if (!already) {
        try {
          dbg.attach(PROTOCOL_VERSION);
        } catch {
          throw new Error(DEVTOOLS_BUSY);
        }
      }
      this.owned = !already;
      this.attached = true;
      dbg.on('message', this._onMessage);
      dbg.on('detach', this._onDetach);
      if (typeof this.wc.once === 'function') this.wc.once('destroyed', this._onDestroyed);
      // Dialog events; failing that, dialogs are only seen as a page that does not answer.
      await this.send('Page.enable').catch(() => { });
    }
    if (signal && signal !== this.signal) {
      if (this.signal) this.signal.removeEventListener('abort', this._onAbort);
      this.signal = signal;
      signal.addEventListener('abort', this._onAbort, { once: true });
    }
    return this;
  }

  /** Detaches (when we attached) and forgets every session, frame world and dialog. */
  detach() {
    if (!this.attached) return;
    const dbg = this.dbg;
    const owned = this.owned;
    this._reset();
    if (owned) {
      try { if (dbg.isAttached()) dbg.detach(); } catch { /* the tab is gone */ }
    }
  }

  _reset() {
    if (!this.attached) return;
    this.attached = false;
    this.owned = false;
    try {
      this.dbg.removeListener('message', this._onMessage);
      this.dbg.removeListener('detach', this._onDetach);
    } catch { /* destroyed */ }
    if (typeof this.wc.removeListener === 'function') this.wc.removeListener('destroyed', this._onDestroyed);
    if (this.signal) this.signal.removeEventListener('abort', this._onAbort);
    this.signal = null;
    this.sessions.clear();
    this.autoAttach = null;
    const had = this.dialog;
    this.dialog = null;
    if (had) this.emit('dialog-closed', had);
    if (tabs.get(this.wc) === this) tabs.delete(this.wc);
  }

  /**
   * One protocol command, with a timeout and an optional abort signal. Input
   * events count as delivered once a JavaScript dialog shows: the renderer
   * answers them only after the dialog is closed, so a click or key that
   * opens one would otherwise wait for the person.
   */
  send(method, params = {}, sessionId = '', { signal, timeoutMs = COMMAND_TIMEOUT_MS, stopOnDialog = false } = {}) {
    if (!this.attached) return Promise.reject(new Error(`${NO_CDP}.`));
    if (signal && signal.aborted) return Promise.reject(abortError(signal));
    // stopOnDialog: a command the page's own process answers, which a dialog holds up.
    const input = stopOnDialog || method === 'Input.insertText' || method.startsWith('Input.dispatch');
    return new Promise((resolve, reject) => {
      let done = false;
      let timer = null;
      const onAbort = () => finish(reject, abortError(signal));
      const onDialog = () => (stopOnDialog ? finish(reject, new Error('The page is showing a dialog.')) : finish(resolve, { dialog: true }));
      const finish = (fn, value) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onAbort);
        if (input) this.removeListener('dialog', onDialog);
        fn(value);
      };
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      if (input) this.on('dialog', onDialog);
      if (timeoutMs > 0) {
        timer = setTimeout(() => finish(reject, new Error(`The tab did not answer ${method} in time.`)), timeoutMs);
        if (timer.unref) timer.unref();
      }
      let pending;
      try {
        pending = sessionId ? this.dbg.sendCommand(method, params, sessionId) : this.dbg.sendCommand(method, params);
      } catch (err) {
        finish(reject, err instanceof Error ? err : new Error(String(err)));
        return;
      }
      Promise.resolve(pending).then((v) => finish(resolve, v), (e) => finish(reject, e instanceof Error ? e : new Error(String(e))));
      // Sent while a dialog already shows: it goes through when the dialog closes.
      if (input && this.dialog) onDialog();
    });
  }

  _message(method, params, sessionId) {
    switch (method) {
      case 'Page.javascriptDialogOpening':
        this.dialog = {
          type: String(params.type || 'alert'),
          message: String(params.message || ''),
          defaultPrompt: String(params.defaultPrompt || ''),
          url: String(params.url || ''),
          frameId: String(params.frameId || ''),
          at: Date.now(),
        };
        this.emit('dialog', this.dialog);
        break;
      case 'Page.javascriptDialogClosed': {
        const had = this.dialog;
        this.dialog = null;
        if (had) this.emit('dialog-closed', had);
        break;
      }
      case 'Target.attachedToTarget': {
        const info = params.targetInfo || {};
        if (info.type !== 'iframe' || !params.sessionId) break;
        this.sessions.set(params.sessionId, {
          sessionId: params.sessionId, targetId: info.targetId, parentFrameId: info.parentFrameId || '', url: info.url || '',
        });
        // Frames inside that frame that run in yet another process.
        this.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, params.sessionId)
          .catch(() => { });
        break;
      }
      case 'Target.detachedFromTarget':
        if (params.sessionId) this.sessions.delete(params.sessionId);
        break;
      default:
        break;
    }
    this.emit('message', method, params, sessionId);
  }

  /** Resolves with the next `method` event's params (optionally matching `test`), or null after `ms`. */
  waitFor(method, ms, test) {
    return new Promise((resolve) => {
      const onMessage = (m, params) => {
        if (m !== method || (test && !test(params))) return;
        cleanup();
        resolve(params);
      };
      const timer = setTimeout(() => { cleanup(); resolve(null); }, ms);
      if (timer.unref) timer.unref();
      const cleanup = () => {
        clearTimeout(timer);
        this.removeListener('message', onMessage);
      };
      this.on('message', onMessage);
    });
  }

  // ---------- dialogs ----------

  /** Answers the dialog showing; closes Electron's own box for it too. */
  async handleDialog({ accept, promptText } = {}) {
    if (!this.dialog) throw new Error('No dialog is showing.');
    const params = { accept: accept === true };
    if (typeof promptText === 'string') params.promptText = promptText;
    await this.send('Page.handleJavaScriptDialog', params);
    const had = this.dialog;
    this.dialog = null;
    if (had) this.emit('dialog-closed', had);
    closeNativeDialogs(this.wc);
    return had;
  }

  // ---------- frames ----------

  /** Starts auto-attaching frames that run in another process (once per attach). */
  _ensureAutoAttach() {
    if (!this.autoAttach) {
      this.autoAttach = this.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true })
        .catch((err) => {
          this.autoAttach = null;
          throw err;
        });
    }
    return this.autoAttach;
  }

  /**
   * Every frame of the page, the main frame first, then in tree order:
   * [{ key, frameId, parentId, sessionId, url, main, depth }]. sessionId is ''
   * for frames in the main frame's process and the frame's own session for
   * frames from other sites in another process (and frames inside those).
   * Keys ("f1") stay with their frame for the life of the tab.
   */
  async frames({ signal } = {}) {
    await this._ensureAutoAttach();
    const nodes = new Map(); // frameId -> node
    const children = new Map(); // frameId -> [frameId]
    const add = (frame, parentId, sessionId) => {
      if (!frame || !frame.id || nodes.has(frame.id)) return;
      nodes.set(frame.id, { frameId: frame.id, parentId: parentId || '', sessionId, url: String(frame.url || '') + String(frame.urlFragment || '') });
      if (parentId) {
        if (!children.has(parentId)) children.set(parentId, []);
        children.get(parentId).push(frame.id);
      }
    };
    const walk = (tree, parentId, sessionId) => {
      if (!tree || !tree.frame) return;
      add(tree.frame, parentId, sessionId);
      for (const child of tree.childFrames || []) walk(child, tree.frame.id, sessionId);
    };
    const top = await this.send('Page.getFrameTree', {}, '', { signal });
    const mainId = top && top.frameTree && top.frameTree.frame ? top.frameTree.frame.id : '';
    walk(top && top.frameTree, '', '');
    for (const s of [...this.sessions.values()]) {
      // Answered by the frame's own process, which a dialog stops.
      const sub = await this.send('Page.getFrameTree', {}, s.sessionId, { signal, stopOnDialog: true }).catch(() => null);
      if (!sub || !sub.frameTree) continue;
      walk(sub.frameTree, s.parentFrameId || sub.frameTree.frame.parentId || '', s.sessionId);
    }
    const out = [];
    const visit = (id, depth) => {
      const node = nodes.get(id);
      if (!node || out.includes(node)) return;
      node.depth = depth;
      node.main = id === mainId;
      node.key = node.main ? '' : frameKeyFor(this.wc, id);
      out.push(node);
      for (const child of children.get(id) || []) visit(child, depth + 1);
    };
    visit(mainId, 0);
    // A frame whose parent was not found (it navigated meanwhile) is left out.
    return out;
  }

  /** The execution context of our isolated world in `frame` (the same world each time for a document). */
  async world(frame, { signal } = {}) {
    const res = await this.send('Page.createIsolatedWorld', {
      frameId: frame.frameId, worldName: WORLD_NAME, grantUniveralAccess: false,
    }, frame.sessionId, { signal });
    const id = res && res.executionContextId;
    if (!id) throw new Error('The frame could not be prepared.');
    return id;
  }

  /**
   * Runs `expression` in our isolated world in `frame`. Resolves the value
   * (returnByValue), or with { objectId } when `byValue` is false.
   */
  async evaluate(frame, expression, { signal, timeoutMs = COMMAND_TIMEOUT_MS, byValue = true } = {}) {
    const contextId = await this.world(frame, { signal });
    const res = await this.send('Runtime.evaluate', {
      expression, contextId, returnByValue: byValue, awaitPromise: false, silent: true,
    }, frame.sessionId, { signal, timeoutMs });
    if (res && res.exceptionDetails) {
      const ex = res.exceptionDetails;
      const detail = (ex.exception && ex.exception.description) || ex.text || 'error';
      throw new Error(`The frame could not run the action (${String(detail).split('\n')[0]}).`);
    }
    const result = res && res.result;
    if (!byValue) return { objectId: result && result.objectId, subtype: result && result.subtype };
    return result ? result.value : undefined;
  }

  /**
   * Calls `functionDeclaration` on `frame`'s frame element (in its parent's
   * document), in our isolated world there; resolves the returned value.
   */
  async callOnOwner(frame, parent, functionDeclaration, { signal } = {}) {
    const owner = await this.send('DOM.getFrameOwner', { frameId: frame.frameId }, parent.sessionId, { signal });
    const contextId = await this.world(parent, { signal });
    const node = await this.send('DOM.resolveNode', {
      backendNodeId: owner && owner.backendNodeId, executionContextId: contextId,
    }, parent.sessionId, { signal });
    const objectId = node && node.object && node.object.objectId;
    if (!objectId) throw new Error('The frame is no longer on the page; take a new snapshot.');
    try {
      const res = await this.send('Runtime.callFunctionOn', {
        objectId, functionDeclaration, returnByValue: true, silent: true,
      }, parent.sessionId, { signal });
      return res && res.result ? res.result.value : undefined;
    } finally {
      this.release(objectId, parent.sessionId);
    }
  }

  /**
   * Where `frame`'s viewport starts, in the main frame's CSS px: the content
   * box of each frame element on the way up, added together. Fails for a
   * frame (or a frame above it) that is hidden, scaled or rotated, where a
   * point cannot be placed.
   */
  async frameOffset(frame, all, { signal } = {}) {
    let x = 0;
    let y = 0;
    const byId = new Map((all || []).map((f) => [f.frameId, f]));
    for (let f = frame; f && !f.main;) {
      const parent = byId.get(f.parentId);
      if (!parent) throw new Error('The frame is no longer on the page; take a new snapshot.');
      const v = await this.callOnOwner(f, parent, OWNER_BOX, { signal });
      if (!v || !v.visible) throw new Error('The frame is hidden, so nothing in it can be used by position.');
      if (v.scaled) throw new Error('The frame is scaled or rotated, so a point in it cannot be placed exactly.');
      x += v.x;
      y += v.y;
      f = parent;
    }
    return { x, y };
  }

  /** Releases a remote object (best effort). */
  release(objectId, sessionId = '') {
    if (objectId) this.send('Runtime.releaseObject', { objectId }, sessionId).catch(() => { });
  }

  // ---------- input ----------

  mouse(type, x, y, { button = 'left', buttons, clickCount = 1, modifiers = 0, signal } = {}) {
    const params = { type, x, y, modifiers };
    if (type === 'mouseMoved') {
      params.button = buttons ? button : 'none';
      params.buttons = buttons || 0;
    } else {
      params.button = button;
      params.buttons = type === 'mousePressed' ? 1 : 0;
      params.clickCount = clickCount;
    }
    return this.send('Input.dispatchMouseEvent', params, '', { signal });
  }

  async click(x, y, { signal } = {}) {
    await this.mouse('mouseMoved', x, y, { signal });
    await this.mouse('mousePressed', x, y, { signal });
    await this.mouse('mouseReleased', x, y, { signal });
  }

  key(params, { signal } = {}) {
    return this.send('Input.dispatchKeyEvent', params, '', { signal });
  }

  insertText(text, { signal } = {}) {
    return this.send('Input.insertText', { text }, '', { signal, timeoutMs: 30000 });
  }

  setFileInputFiles(objectId, files, sessionId = '', { signal } = {}) {
    return this.send('DOM.setFileInputFiles', { objectId, files }, sessionId, { signal });
  }
}

// Runs on a frame element in its parent's isolated world (Runtime.callFunctionOn).
const OWNER_BOX = `function () {
  const r = this.getBoundingClientRect();
  const s = getComputedStyle(this);
  const off = (box, size) => typeof size === 'number' && size > 0 && Math.abs(box - size) > 1;
  return {
    x: r.left + (this.clientLeft || 0) + (parseFloat(s.paddingLeft) || 0),
    y: r.top + (this.clientTop || 0) + (parseFloat(s.paddingTop) || 0),
    visible: r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none',
    scaled: off(r.width, this.offsetWidth) || off(r.height, this.offsetHeight),
  };
}`;

/** Closes Electron's own alert and confirm boxes for `wc`, when Electron offers the hook. */
function closeNativeDialogs(wc) {
  try {
    if (wc && typeof wc.listenerCount === 'function' && wc.listenerCount(CANCEL_DIALOGS) > 0) wc.emit(CANCEL_DIALOGS);
  } catch { /* nothing to close */ }
}

/**
 * The tab's protocol session, attached for the access period `signal` (it
 * detaches when that aborts or the tab closes). Throws DEVTOOLS_BUSY when the
 * debugger cannot attach.
 */
async function attach(wc, { signal } = {}) {
  if (!wc || (typeof wc.isDestroyed === 'function' && wc.isDestroyed())) throw new Error('The tab was closed.');
  let tab = tabs.get(wc);
  if (!tab) tabs.set(wc, (tab = new CdpTab(wc)));
  try {
    return await tab.attach(signal);
  } catch (err) {
    if (!tab.attached && tabs.get(wc) === tab) tabs.delete(wc);
    throw err;
  }
}

/** The tab's attached session, or null (never attaches). */
function peek(wc) {
  const tab = wc ? tabs.get(wc) : null;
  return tab && tab.attached ? tab : null;
}

/** Detaches the tab's session, if any. */
function detach(wc) {
  const tab = wc ? tabs.get(wc) : null;
  if (tab) tab.detach();
}

module.exports = {
  attach, peek, detach, closeNativeDialogs, CdpTab, WORLD_NAME, DEVTOOLS_BUSY, NO_CDP, CANCEL_DIALOGS,
};
