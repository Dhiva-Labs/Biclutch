'use strict';

// Agent bridge: runs the MCP server in "Browse with agents" mode and decides
// which tabs an agent may use. The contract is docs/agent-mode.md.
//
// A tab is usable only while it is in the access map (the person handed it
// over, or the agent opened it) AND it shows an allowed page: a normal window,
// an http(s) URL, a host that is not blocked. Leaving an allowed page, closing
// the tab, switching to "Just browse" or pressing Take back all end access and
// abort the tool calls in flight.
//
// Background tabs (open_tab with background: true) are pages in the local
// Obscura engine, not Chromium tabs. They have ids from BACKGROUND_ID_BASE up,
// access 'agent', and live in their own registry. The engine starts with the
// first one and stops BACKGROUND_IDLE_MS after the last one closes, on
// "Just browse" and when Biclutch quits.

const crypto = require('crypto');
const fs = require('fs');
const { McpServer } = require('./mcp-server');
const { createTools } = require('./tools');
const driver = require('./page-driver');
const policy = require('./policy');
const desktop = require('./desktop-config');

// Each install listens on its own random port, picked from below the usual
// ephemeral ranges (32768+ on Linux, 49152+ on Windows and macOS) the first
// time agents mode starts, so no well-known port exists to squat on.
const PORT_MIN = 20000;
const PORT_MAX = 32767;
const BUSY_MS = 2000;
// A tab a page opens this soon after the agent acted on it came from the agent.
const POPUP_MS = 5000;
// The activity log (biclutch://activity) is kept in memory only, never on disk.
const ACTIVITY_LOG_CAP = 200;
const LOG_KINDS = new Set(['action', 'approval', 'denied', 'access']);
// How long a risky action waits for the person. Well under the MCP server's
// 60 s call timeout, so the agent hears "no answer" rather than a timeout.
const APPROVAL_TIMEOUT_MS = 45000;
// A call that has already waited (for the tab, for the page) gets less: the
// question ends this long before the call's deadline, leaving time for the
// action itself, and is not shown at all with less than APPROVAL_MIN_MS left.
const APPROVAL_MARGIN_MS = 10000;
const APPROVAL_MIN_MS = 10000;
// Background tab ids sit far above webContents ids, so the two never collide.
const BACKGROUND_ID_BASE = 1000000;
// The engine stops this long after its last background tab closed.
const BACKGROUND_IDLE_MS = 2 * 60 * 1000;
const ENGINE_MISSING = 'Background mode needs the Obscura engine, which is not installed.';

/**
 * The real background engine: an ObscuraProcess and a background driver,
 * loaded the first time a background tab is asked for. Tests pass their own
 * as ctx.backgroundEngine ({ installed(), create(options) }).
 */
const OBSCURA_ENGINE = {
  installed() {
    const { findBinary } = require('./background/obscura-process');
    const file = findBinary();
    return !!file && fs.existsSync(file);
  },
  create({ userAgent, allowPrivateNetwork, getBlockedHosts }) {
    const { ObscuraProcess } = require('./background/obscura-process');
    const { createBackgroundDriver } = require('./background/background-driver');
    const obscura = new ObscuraProcess({ userAgent, allowPrivateNetwork });
    // The bridge stops the engine itself, BACKGROUND_IDLE_MS after the last tab.
    const driver = createBackgroundDriver({ obscura, getBlockedHosts, stopWhenIdle: false });
    return { obscura, driver };
  },
};

function closedOf(handle) {
  try {
    return typeof handle.isDestroyed === 'function' ? handle.isDestroyed() === true : !!handle.closed;
  } catch {
    return true;
  }
}

function urlOfHandle(handle) {
  try { return String(handle.getURL() || ''); } catch { return ''; }
}

function titleOfHandle(handle) {
  try { return String(handle.getTitle() || ''); } catch { return ''; }
}

function originOf(url) {
  try { return new URL(url).origin; } catch { return ''; }
}

const INSTRUCTIONS = [
  'You are connected to Biclutch, a web browser that a person uses themselves.',
  'They sign in to sites; you continue in those signed-in tabs without ever seeing passwords or cookies.',
  'You can use only tabs the person handed to you, or tabs you opened with open_tab.',
  'open_tab with background: true works in a hidden local engine instead of a visible tab.',
  'Start with list_tabs, then snapshot to see the page and its element refs (e1, e2, ...).',
  'Refs change after the page navigates: take a new snapshot.',
  'Password and payment fields are for the person: ask them to fill those in.',
  'Clicks and form submits that buy, pay, send, post, delete or agree to something wait for the person to allow them;',
  'if they say no or do not answer, do not try another way: ask them in chat.',
  'When you are finished with a tab, call release_tab.',
].join(' ');

function validPort(value) {
  const p = Number(value);
  return Number.isInteger(p) && p > 0 && p < 65536 ? p : 0;
}

function randomPort(avoid) {
  let port;
  do port = crypto.randomInt(PORT_MIN, PORT_MAX + 1); while (port === avoid);
  return port;
}

/** A shell word: plain when safe, otherwise in double quotes. */
function shellWord(value, always = false, platform = process.platform) {
  const text = String(value);
  if (!always && /^[A-Za-z0-9_\-.,/:=@%+]+$/.test(text)) return text;
  // Windows paths keep their backslashes; they cannot contain a double quote.
  if (platform === 'win32') return `"${text.replace(/"/g, '\\"')}"`;
  return `"${text.replace(/(["\\$`])/g, '\\$1')}"`;
}

class AgentBridge {
  constructor(ctx) {
    this.ctx = ctx;
    this.access = new Map(); // tabId -> { access, controller, last, lastAt, openedBy?, openedAt? }
    this.log = [];
    this.server = null;
    this.error = '';
    this.notice = '';
    this._watched = new WeakSet();
    this._busyTimer = null;
    this._pending = Promise.resolve();
    this._approvals = new Map(); // tabId -> { current: request | null, queue: request[] }
    // Background tabs: tabId -> { id, handle, url, title, last, lastAt, controller, off }
    this.background = new Map();
    this._nextBackgroundId = BACKGROUND_ID_BASE;
    this._engine = null; // { obscura, driver }, made the first time a background tab is asked for
    this._engineIdle = null;
    this._backgroundOpening = 0;
    // Aborts background tabs still opening when the mode changes or Biclutch quits.
    this._backgroundAbort = new AbortController();
    this._backgroundGeneration = 0;
  }

  get settings() { return this.ctx.stores.settings.get(); }

  /** The configured port, or 0 before agents mode has first started. */
  get port() {
    return validPort(this.settings.agents && this.settings.agents.port);
  }

  ensurePort() {
    return this.port || this._newPort();
  }

  _newPort(avoid) {
    const port = randomPort(avoid);
    this.ctx.stores.settings.set({ agents: { port } });
    this.ctx.stores.settings.flush();
    return port;
  }

  blockedHosts() {
    return (this.settings.agents && this.settings.agents.blockedHosts) || [];
  }

  /** settings.agents.confirmRisky: ask before risky actions (on unless turned off). */
  get confirmRisky() {
    return !(this.settings.agents && this.settings.agents.confirmRisky === false);
  }

  setConfirmRisky(value) {
    if (typeof value !== 'boolean') throw new Error('confirmRisky must be true or false.');
    this.ctx.stores.settings.set({ agents: { confirmRisky: value } });
    this.ctx.stores.settings.flush();
    // Questions already showing stay until the person answers them.
    return this.connectionInfo();
  }

  ensureToken() {
    const token = this.settings.agents && this.settings.agents.token;
    if (typeof token === 'string' && /^[0-9a-f]{64}$/.test(token)) return token;
    return this._newToken();
  }

  _newToken() {
    const fresh = crypto.randomBytes(32).toString('hex');
    this.ctx.stores.settings.set({ agents: { token: fresh } });
    this.ctx.stores.settings.flush();
    return fresh;
  }

  /** Start or stop the server to match settings.mode. Calls are serialized. */
  applyMode() {
    this._pending = this._pending.then(() => this._applyMode()).catch((err) => {
      this.error = err.message;
    });
    return this._pending;
  }

  async _applyMode() {
    if (this.settings.mode === 'agents') {
      await this._start();
    } else {
      await this._stop();
      this.error = '';
      this.notice = '';
      for (const id of [...this.access.keys()]) this._end(id, 'mode');
      await this.shutdownBackground('mode');
    }
    this.broadcast();
  }

  async _start() {
    if (this.server) return;
    let port = this.ensurePort();
    this.ensureToken();
    let err = await this._listen(port);
    if (err && (err.code === 'EADDRINUSE' || err.code === 'EACCES')) {
      // Agents send the token to whatever listens on the port, so a program
      // holding it may have collected the token. Replace the token and move.
      const busy = port;
      this._newToken();
      port = this._newPort(busy);
      err = await this._listen(port);
      if (!err) {
        this.notice = `Port ${busy} was in use by another program, which may have received your agent's token. `
          + `Biclutch moved to port ${port} and made a new token: set up your agent again with the details below.`;
        for (const w of this.ctx.wm.windows) {
          w.sendChrome('toast', { text: 'The agent connection moved to a new port with a new token. Set up your agent again from Settings.' });
        }
      }
    }
    if (err) {
      this.error = err.code === 'EADDRINUSE'
        ? `Port ${port} is already in use by another program.`
        : `Could not start the agent connection: ${err.message}`;
    }
  }

  /** Resolves null once listening on `port`, or the error. */
  async _listen(port) {
    const server = new McpServer({
      host: '127.0.0.1',
      port,
      getToken: () => (this.settings.agents && this.settings.agents.token) || '',
      tools: createTools(this, driver),
      serverInfo: { name: 'biclutch', title: this.ctx.product.name, version: this.ctx.product.version },
      instructions: INSTRUCTIONS,
    });
    try {
      await server.start();
      this.server = server;
      this.error = '';
      return null;
    } catch (err) {
      this.server = null;
      return err || new Error('unknown error');
    }
  }

  async _stop() {
    const server = this.server;
    this.server = null;
    if (server) await server.stop().catch(() => { });
  }

  status() {
    const port = this.server ? this.server.port : this.port;
    return {
      mode: this.settings.mode,
      running: !!this.server,
      port,
      url: port ? `http://127.0.0.1:${port}/mcp` : '',
      error: this.error,
      notice: this.notice,
    };
  }

  connectionInfo() {
    if (this.settings.mode === 'agents') {
      this.ensurePort();
      this.ensureToken();
    }
    const st = this.status();
    const token = (this.settings.agents && this.settings.agents.token) || '';
    const ready = !!(st.url && token);
    // The stdio bridge (`--mcp-stdio`) reads the port and token from the
    // settings file itself, so these carry no token.
    const stdio = this.stdioCommand();
    return {
      ...st,
      token,
      blockedHosts: this.blockedHosts(),
      confirmRisky: this.confirmRisky,
      claudeCodeCommand: ready ? `claude mcp add --transport http biclutch ${st.url} --header "Authorization: Bearer ${token}"` : '',
      mcpJson: ready ? JSON.stringify({
        mcpServers: { biclutch: { type: 'http', url: st.url, headers: { Authorization: `Bearer ${token}` } } },
      }, null, 2) : '',
      stdio,
      claudeCodeStdioCommand: stdio.command
        ? `claude mcp add --scope user biclutch -- ${[shellWord(stdio.command, true), ...stdio.args.map((a) => shellWord(a))].join(' ')}`
        : '',
      desktopJson: stdio.command
        ? JSON.stringify({ mcpServers: { biclutch: { command: stdio.command, args: stdio.args } } }, null, 2)
        : '',
      backgroundEngine: { installed: this.backgroundEngineInstalled() },
    };
  }

  /** { command, args } that start this install's stdio MCP bridge (main.js decides). */
  stdioCommand() {
    const fn = this.ctx.stdioCommand;
    const value = typeof fn === 'function' ? fn() : null;
    if (!value || typeof value.command !== 'string' || !value.command) return { command: '', args: [] };
    return { command: value.command, args: Array.isArray(value.args) ? value.args.map(String) : [] };
  }

  // ---------- Claude Desktop config ----------

  /** Claude Desktop's config file; tests point BICLUTCH_CLAUDE_DESKTOP_CONFIG elsewhere. */
  desktopConfigPath() {
    const override = process.env.BICLUTCH_CLAUDE_DESKTOP_CONFIG;
    if (typeof override === 'string' && override) return override;
    return desktop.claudeDesktopConfigPath({});
  }

  /** { supported, path, exists, installed, command, args, error } */
  desktopStatus() {
    const { command, args } = this.stdioCommand();
    let configPath;
    try {
      configPath = this.desktopConfigPath();
    } catch (err) {
      return { supported: false, path: '', exists: false, installed: false, command, args, error: err.message };
    }
    const st = desktop.desktopStatus({ configPath });
    return {
      supported: !!command && ['darwin', 'win32', 'linux'].includes(process.platform),
      path: st.path,
      exists: st.exists,
      installed: st.installed,
      command,
      args,
      error: st.error || '',
    };
  }

  /** Adds (or updates) the biclutch entry in Claude Desktop's config. Throws a plain message. */
  installDesktop() {
    const { command, args } = this.stdioCommand();
    if (!command) throw new Error('This copy of Biclutch can\'t tell how to start itself.');
    desktop.installDesktopEntry({ configPath: this.desktopConfigPath(), command, args });
    return this.desktopStatus();
  }

  removeDesktop() {
    desktop.removeDesktopEntry({ configPath: this.desktopConfigPath() });
    return this.desktopStatus();
  }

  regenerateToken() {
    // A token always comes with this install's own port, never a default one
    // that another program could be listening on.
    this.ensurePort();
    this._newToken();
    this.notice = '';
    return this.connectionInfo();
  }

  setBlockedHosts(list) {
    this.ctx.stores.settings.set({ agents: { blockedHosts: policy.normalizeHosts(list) } });
    // A tab now showing a blocked site loses access straight away.
    for (const id of [...this.access.keys()]) {
      const found = this.findTab(id);
      if (!found || !this._allowed(found.tab, found.win)) this._end(id, 'blocked');
    }
    for (const [id, entry] of [...this.background]) {
      if (!policy.checkAgentUrl(urlOfHandle(entry.handle), this.blockedHosts()).ok) this._endBackground(id, 'blocked');
    }
    this.broadcast();
    return this.connectionInfo();
  }

  // ---------- tabs ----------

  findTab(tabId) {
    const id = Number(tabId);
    if (!Number.isInteger(id)) return null;
    for (const win of this.ctx.wm.windows) {
      const tab = win.tabs.byWebContentsId(id);
      if (tab) return { win, tab };
    }
    return null;
  }

  _allowed(tab, win) {
    if (this.settings.mode !== 'agents' || !win || win.incognito) return false;
    return policy.checkAgentUrl(tab.currentUrl(), this.blockedHosts()).ok;
  }

  /** 'shared' | 'agent' | null */
  accessOf(tab, win) {
    const entry = this.access.get(tab.id);
    if (!entry) return null;
    const w = win || (this.findTab(tab.id) || {}).win;
    return this._allowed(tab, w) ? entry.access : null;
  }

  share(tab, win) {
    if (this.settings.mode !== 'agents') return false;
    if (win.incognito) {
      win.sendChrome('toast', { text: 'Private windows can’t be handed to an agent' });
      return false;
    }
    if (!this.server) {
      // No agent can connect, so handing the tab over would only mislead.
      win.sendChrome('toast', {
        text: this.error ? `The agent connection is not running: ${this.error}` : 'The agent connection is starting. Try again in a moment.',
      });
      return false;
    }
    const check = policy.checkAgentUrl(tab.currentUrl(), this.blockedHosts());
    if (!check.ok) {
      const internal = !/^https?:/i.test(tab.currentUrl());
      win.sendChrome('toast', { text: internal ? 'Open a website in this tab first' : check.reason });
      return false;
    }
    this._grant(tab, 'shared');
    this._record(tab.id, 'You handed this tab to your agent', 'access');
    win.sendChrome('toast', { text: 'Your agent can now use this tab' });
    return true;
  }

  takeBack(tab, reason = 'person') {
    const bgId = this._backgroundIdOf(tab);
    if (bgId) {
      // Taking back a background tab closes it: there is nothing to hand back.
      if (reason === 'person') this._record(bgId, 'You stopped this background tab', 'access');
      this._endBackground(bgId, reason);
      this.broadcast();
      return true;
    }
    if (!tab || typeof tab !== 'object') return false;
    const found = this.findTab(tab.id);
    if (!this.access.has(tab.id)) return false;
    // release_tab records its own line, as the agent's action.
    if (reason !== 'agent') this._record(tab.id, 'You took back this tab', 'access');
    this._end(tab.id, reason);
    if (found && reason === 'agent') found.win.sendChrome('toast', { text: 'Your agent gave this tab back' });
    this.broadcast();
    return true;
  }

  toggleShare(win) {
    const tab = win.tabs.active;
    if (!tab) return;
    if (this.access.has(tab.id)) this.takeBack(tab, 'person');
    else this.share(tab, win);
  }

  async openTab(url) {
    if (this.settings.mode !== 'agents') throw new Error('Agent mode is off in Biclutch.');
    const check = policy.checkAgentUrl(url, this.blockedHosts());
    if (!check.ok) throw new Error(check.reason);
    const wm = this.ctx.wm;
    const focused = wm.focused();
    let win = focused && !focused.incognito ? focused : wm.windows.find((w) => !w.incognito);
    if (!win) win = wm.create({});
    const tab = win.tabs.create(check.url, { background: true });
    this._grant(tab, 'agent');
    return tab;
  }

  /** True when the agent may use `tab` and acted on it moments ago. */
  isAgentActing(tab, win) {
    const entry = this.access.get(tab.id);
    return !!entry && Date.now() - entry.lastAt < POPUP_MS && !!this.accessOf(tab, win);
  }

  /**
   * A tab a page opened while the agent was acting on `opener` (a link with
   * target=_blank it clicked) is the agent's too, if agents may use `url`.
   */
  adoptPopup(opener, tab, url) {
    if (!this.access.has(opener.id) || !policy.checkAgentUrl(url, this.blockedHosts()).ok) return false;
    this._grant(tab, 'agent');
    const entry = this.access.get(tab.id);
    entry.openedBy = opener.id;
    entry.openedAt = Date.now();
    this._record(tab.id, `A page in tab ${opener.id} opened this tab while your agent was using it`, 'access');
    return true;
  }

  /** Tabs adopted from tab `tabId` since `since` (ms), oldest first. */
  openedFrom(tabId, since = 0) {
    const out = [];
    for (const [id, entry] of this.access) {
      if (entry.openedBy === Number(tabId) && entry.openedAt >= since) out.push(id);
    }
    return out;
  }

  listAccessible() {
    const out = [];
    for (const [id, entry] of this.access) {
      const found = this.findTab(id);
      if (!found || !this._allowed(found.tab, found.win)) continue;
      const pending = !!found.tab.pendingUrl;
      out.push({
        tabId: id,
        title: pending ? found.tab.pendingTitle : found.tab.wc.getTitle(),
        url: found.tab.currentUrl(),
        access: entry.access,
        kind: 'tab',
      });
    }
    if (this.settings.mode !== 'agents') return out;
    for (const [id, entry] of this.background) {
      if (closedOf(entry.handle)) continue;
      out.push({ tabId: id, title: titleOfHandle(entry.handle), url: urlOfHandle(entry.handle) || entry.url, access: 'agent', kind: 'background' });
    }
    return out;
  }

  /**
   * For tools: the target a tool works on, with an AbortSignal that fires on
   * take-back. Chromium tabs: { kind: 'tab', win, tab, wc, signal };
   * background tabs: { kind: 'background', handle, signal }, handle being the
   * background driver's tab. Throws readable errors.
   */
  requireTab(tabId) {
    if (this.settings.mode !== 'agents') throw new Error('Agent mode is off in Biclutch.');
    const id = Number(tabId);
    if (!Number.isInteger(id)) throw new Error('tabId must be a number from list_tabs.');
    if (this.background.has(id) || id >= BACKGROUND_ID_BASE) return this._requireBackground(id);
    const found = this.findTab(id);
    const entry = this.access.get(id);
    if (!found) throw new Error(`There is no tab ${id}. Call list_tabs.`);
    if (!entry) throw new Error(`Tab ${id} is not shared with you. Ask the person to click the two-rings button on it, or use open_tab.`);
    if (!this._allowed(found.tab, found.win)) {
      this._end(id, 'blocked');
      this.broadcast();
      throw new Error(`Tab ${id} can no longer be used: it left the website it was handed over on.`);
    }
    if (found.tab.pendingUrl) found.tab.wake();
    return { kind: 'tab', win: found.win, tab: found.tab, wc: found.tab.wc, signal: entry.controller.signal };
  }

  _requireBackground(id) {
    const entry = this.background.get(id);
    if (!entry) throw new Error(`There is no tab ${id}. Background tabs close when released or stopped; call list_tabs.`);
    const handle = entry.handle;
    if (closedOf(handle)) {
      const why = String(handle.closedReason || 'The background tab was closed.');
      this._endBackground(id, 'closed', why);
      this.broadcast();
      throw new Error(`Background tab ${id} is gone: ${why.charAt(0).toLowerCase()}${why.slice(1)}`);
    }
    if (handle.blockedReason) {
      this._endBackground(id, 'blocked');
      this.broadcast();
      throw new Error(`Tab ${id} can no longer be used: it went to a page agents cannot use.`);
    }
    return { kind: 'background', handle, signal: entry.controller.signal };
  }

  /** Records what the agent is doing on a tab and shows it in the agent bar. `kind` as in the log. */
  activity(tabId, text, kind = 'action') {
    const id = Number(tabId);
    const entry = this.access.get(id) || this.background.get(id);
    if (!entry) return;
    entry.last = String(text || '').replace(/\s+/g, ' ').trim().slice(0, 140);
    entry.lastAt = Date.now();
    this._record(tabId, entry.last, kind === 'access' ? 'access' : 'action', entry.lastAt);
    this.broadcast();
    clearTimeout(this._busyTimer);
    this._busyTimer = setTimeout(() => this.broadcast(), BUSY_MS + 50);
    if (this._busyTimer.unref) this._busyTimer.unref();
  }

  /** Adds a line to the in-memory activity log (oldest first, capped). */
  _record(tabId, text, kind = 'action', at = Date.now()) {
    this.log.push({
      at,
      tabId: Number(tabId),
      text: String(text || '').replace(/\s+/g, ' ').trim().slice(0, 200),
      kind: LOG_KINDS.has(kind) ? kind : 'action',
    });
    if (this.log.length > ACTIVITY_LOG_CAP) this.log.splice(0, this.log.length - ACTIVITY_LOG_CAP);
  }

  /** The activity log for biclutch://activity, newest first. */
  activityLog() {
    const out = [];
    for (let i = this.log.length - 1; i >= 0; i--) {
      const e = this.log[i];
      out.push({ at: e.at, tabId: e.tabId, text: e.text, kind: e.kind || 'action' });
    }
    return out;
  }

  // ---------- approval prompts ----------

  /**
   * Asks the person, in the tab's agent bar, before a risky action described
   * by `text` ("click “Place order”"). One question per tab at a time; a
   * second one waits its turn. Resolves { allow, reason }, reason being
   * 'off' (confirmRisky is off), 'allowed', 'denied', 'timeout', or 'stopped'
   * (the signal aborted, the tab was taken back or closed, the mode changed).
   * `deadline` (ms since the epoch) is when the tool call itself gives up: the
   * question ends APPROVAL_MARGIN_MS before it, and with too little time left
   * it is answered 'timeout' without being shown.
   */
  approval(tabId, text, { signal, timeoutMs = APPROVAL_TIMEOUT_MS, deadline } = {}) {
    if (!this.confirmRisky) return Promise.resolve({ allow: true, reason: 'off' });
    const id = Number(tabId);
    if ((signal && signal.aborted) || !this._hasAccess(id)) return Promise.resolve({ allow: false, reason: 'stopped' });
    const ms = Number(timeoutMs);
    const end = Number(deadline);
    return new Promise((resolve) => {
      const req = {
        id: crypto.randomBytes(12).toString('hex'),
        tabId: id,
        text: String(text || 'do something').replace(/\s+/g, ' ').trim().slice(0, 160),
        timeoutMs: Number.isFinite(ms) && ms > 0 ? ms : APPROVAL_TIMEOUT_MS,
        deadline: Number.isFinite(end) && end > 0 ? end : 0,
        resolve,
        signal: signal || null,
        onAbort: null,
        timer: null,
        offInput: null,
        shown: false,
        done: false,
      };
      if (signal) {
        req.onAbort = () => this._settle(req, false, 'stopped');
        signal.addEventListener('abort', req.onAbort, { once: true });
      }
      let slot = this._approvals.get(id);
      if (!slot) this._approvals.set(id, (slot = { current: null, queue: [] }));
      slot.queue.push(req);
      if (this._nextApproval(id)) this.broadcast();
    });
  }

  /** Contract form of approval(): resolves true to go ahead. */
  requestApproval(tabId, text, opts) {
    return this.approval(tabId, text, opts).then((outcome) => outcome.allow);
  }

  /**
   * The person's answer from the agent bar (`agent:approve`). With `win`, the
   * question must be for a tab in that window; a question for a background
   * tab shows in every window, so any window may answer it. True when it was
   * answered.
   */
  approve(id, allow, win) {
    if (typeof id !== 'string' || !id) return false;
    for (const slot of this._approvals.values()) {
      const req = slot.current;
      if (!req || req.id !== id) continue;
      if (win && !this.background.has(req.tabId)) {
        const found = this.findTab(req.tabId);
        if (!found || found.win !== win) return false;
      }
      const yes = allow === true;
      this._settle(req, yes, yes ? 'allowed' : 'denied');
      return true;
    }
    return false;
  }

  /** The question showing for `tabId`: { id, tabId, text }, or null. */
  pendingApproval(tabId) {
    const slot = this._approvals.get(Number(tabId));
    const req = slot && slot.current;
    return req ? { id: req.id, tabId: req.tabId, text: req.text } : null;
  }

  /** Shows the next waiting question for the tab, if none is showing. True when one was shown. */
  _nextApproval(tabId) {
    const slot = this._approvals.get(tabId);
    if (!slot || slot.current) return false;
    for (;;) {
      const req = slot.queue.shift();
      if (!req) {
        this._approvals.delete(tabId);
        return false;
      }
      // The time the call has left, less what the action itself needs.
      const left = req.deadline ? req.deadline - Date.now() - APPROVAL_MARGIN_MS : Infinity;
      if (left < APPROVAL_MIN_MS) {
        // Too late to ask: the agent hears "no answer" now, rather than a
        // call timeout while the person may be pressing Allow.
        req.done = true;
        if (req.signal && req.onAbort) req.signal.removeEventListener('abort', req.onAbort);
        this._record(tabId, `No time left to ask: ${req.text}`, 'denied');
        req.resolve({ allow: false, reason: 'timeout' });
        continue;
      }
      slot.current = req;
      req.shown = true;
      req.timer = setTimeout(() => this._settle(req, false, 'timeout'), Math.min(req.timeoutMs, left));
      if (req.timer.unref) req.timer.unref();
      req.offInput = this._escapeDenies(req);
      this._record(tabId, `Wants to ${req.text}`, 'approval');
      return true;
    }
  }

  /**
   * While the question shows, Escape pressed in the tab's page answers no, as
   * it does in the agent bar: focus is usually on the page, not the chrome.
   * Returns the function that stops listening, or null.
   */
  _escapeDenies(req) {
    const found = this.findTab(req.tabId);
    const wc = found && found.tab.wc;
    if (!wc || typeof wc.on !== 'function' || typeof wc.removeListener !== 'function') return null;
    const onInput = (event, input) => {
      if (req.done || !input || input.type !== 'keyDown' || input.key !== 'Escape' || input.isAutoRepeat) return;
      if (input.alt || input.control || input.meta || input.shift) return;
      // Only while the agent bar shows it: the tab is its window's active
      // one, and the page is not in HTML full screen (Escape leaves that).
      const now = this.findTab(req.tabId);
      const active = now && now.win.tabs ? now.win.tabs.active : null;
      if (!active || active.id !== req.tabId || now.win.htmlFullscreen) return;
      event.preventDefault();
      this._settle(req, false, 'denied');
    };
    wc.on('before-input-event', onInput);
    return () => {
      try { wc.removeListener('before-input-event', onInput); } catch { /* destroyed */ }
    };
  }

  _settle(req, allow, reason) {
    if (req.done) return;
    req.done = true;
    clearTimeout(req.timer);
    if (req.offInput) req.offInput();
    if (req.signal && req.onAbort) req.signal.removeEventListener('abort', req.onAbort);
    const slot = this._approvals.get(req.tabId);
    if (slot) {
      if (slot.current === req) slot.current = null;
      else slot.queue = slot.queue.filter((r) => r !== req);
    }
    // Questions the person never saw leave no line.
    if (req.shown) {
      if (allow) this._record(req.tabId, `You allowed: ${req.text}`, 'approval');
      else {
        const how = reason === 'denied' ? 'You said no'
          : reason === 'timeout' ? 'No answer in time' : 'Cancelled';
        this._record(req.tabId, `${how}: ${req.text}`, 'denied');
      }
    }
    req.resolve({ allow, reason });
    if (slot) this._nextApproval(req.tabId);
    this.broadcast();
  }

  /** Every question for the tab, showing or waiting, is answered no. */
  _cancelApprovals(tabId) {
    const slot = this._approvals.get(tabId);
    if (!slot) return;
    // Waiting ones first, so none of them is shown on the way out.
    for (const req of [...slot.queue, ...(slot.current ? [slot.current] : [])]) this._settle(req, false, 'stopped');
    this._approvals.delete(tabId);
  }

  onTabClosed(tabId) {
    if (this.access.has(tabId)) {
      this._end(tabId, 'closed');
      this.broadcast();
    }
  }

  _grant(tab, access) {
    const prev = this.access.get(tab.id);
    if (prev) prev.controller.abort(new Error('The person took back this tab.'));
    this.access.set(tab.id, { access, controller: new AbortController(), last: '', lastAt: 0 });
    this._watch(tab);
    this.broadcast();
  }

  _end(tabId, reason) {
    const entry = this.access.get(tabId);
    if (!entry) return;
    this.access.delete(tabId);
    const msg = reason === 'agent' ? 'The agent released this tab.'
      : reason === 'mode' ? 'Agent mode was turned off.'
        : reason === 'closed' ? 'The tab was closed.'
          : reason === 'blocked' ? 'The tab left the website it was handed over on.'
            : 'The person took back this tab.';
    if (reason === 'mode' || reason === 'closed' || reason === 'blocked') {
      this._record(tabId, `Access ended: ${msg.charAt(0).toLowerCase()}${msg.slice(1, -1)}`, 'access');
    }
    entry.controller.abort(new Error(msg));
    this._cancelApprovals(tabId);
  }

  _watch(tab) {
    if (this._watched.has(tab)) return;
    this._watched.add(tab);
    const tabId = tab.id;
    const recheck = () => {
      if (!this.access.has(tabId)) return;
      const found = this.findTab(tabId);
      if (!found || !this._allowed(found.tab, found.win)) {
        this._end(tabId, 'blocked');
        if (found) found.win.sendChrome('toast', { text: 'Agent access ended: this page can’t be used by agents' });
      }
      this.broadcast();
    };
    tab.wc.on('did-navigate', recheck);
    tab.wc.on('did-navigate-in-page', (e, url, isMainFrame) => { if (isMainFrame) recheck(); });
    tab.wc.once('destroyed', () => this.onTabClosed(tabId));
  }

  // ---------- background tabs (Obscura) ----------

  _hasAccess(id) {
    return this.access.has(id) || this.background.has(id);
  }

  _engineSource() {
    const given = this.ctx.backgroundEngine;
    return given && typeof given.create === 'function' ? given : OBSCURA_ENGINE;
  }

  /** True when the Obscura engine binary can be found (connectionInfo().backgroundEngine.installed). */
  backgroundEngineInstalled() {
    try {
      const source = this._engineSource();
      return typeof source.installed === 'function' ? source.installed() === true : true;
    } catch {
      return false;
    }
  }

  /** { installed, running, pid } of the engine; for the smoke test and diagnostics. */
  backgroundEngineState() {
    const obscura = this._engine && this._engine.obscura;
    return {
      installed: this.backgroundEngineInstalled(),
      running: !!(obscura && obscura.running),
      pid: (obscura && obscura.pid) || null,
    };
  }

  /** The background driver tools route background tabs to, or null before the first background tab. */
  backgroundDriver() {
    return this._engine ? this._engine.driver : null;
  }

  _ensureEngine() {
    if (this._engine) return this._engine;
    const session = this.ctx.defaultSession || null;
    let userAgent = this.ctx.userAgent || '';
    if (!userAgent && session && typeof session.getUserAgent === 'function') {
      try { userAgent = session.getUserAgent() || ''; } catch { userAgent = ''; }
    }
    this._engine = this._engineSource().create({
      // Sites see the same browser as in the person's tabs.
      userAgent,
      // Pages in the engine cannot reach loopback or LAN addresses, except in
      // the smoke test, whose pages are on 127.0.0.1.
      allowPrivateNetwork: process.env.BICLUTCH_OBSCURA_ALLOW_PRIVATE === '1',
      getBlockedHosts: () => this.blockedHosts(),
    });
    return this._engine;
  }

  /** The webContents of an accessible Chromium tab showing `url`'s origin, for its localStorage, or null. */
  _sameOriginTab(url) {
    const origin = originOf(url);
    if (!origin) return null;
    for (const [id] of this.access) {
      const found = this.findTab(id);
      if (!found || found.win.incognito || found.tab.pendingUrl || !this._allowed(found.tab, found.win)) continue;
      if (originOf(found.tab.currentUrl()) === origin && found.tab.wc) return found.tab.wc;
    }
    return null;
  }

  /**
   * Opens `url` in a new background tab, with the site's cookies (and, when an
   * accessible Chromium tab shows the same origin, that origin's
   * localStorage) copied from Biclutch's default session; never from a
   * private window's. Resolves { tabId, url, title }. Throws readable errors.
   */
  async openBackgroundTab(url, { signal } = {}) {
    if (this.settings.mode !== 'agents') throw new Error('Agent mode is off in Biclutch.');
    const check = policy.checkAgentUrl(url, this.blockedHosts());
    if (!check.ok) throw new Error(check.reason);
    if (!this.backgroundEngineInstalled()) throw new Error(ENGINE_MISSING);
    const generation = this._backgroundGeneration;
    const stop = this._backgroundAbort.signal;
    const both = signal ? AbortSignal.any([signal, stop]) : stop;
    clearTimeout(this._engineIdle);
    this._engineIdle = null;
    this._backgroundOpening++;
    let handle = null;
    try {
      const { driver } = this._ensureEngine();
      const session = this.ctx.defaultSession || null;
      const sessionFrom = session ? { session, url: check.url, webContents: this._sameOriginTab(check.url) } : undefined;
      handle = await driver.openTab({ url: check.url, sessionFrom, signal: both });
      if (!handle) throw new Error('The background tab could not be opened.');
      if (generation !== this._backgroundGeneration || this.settings.mode !== 'agents') throw new Error('Agent mode was turned off.');
      if (closedOf(handle)) throw new Error(String(handle.closedReason || 'The background tab was closed.'));
      const id = this._register(handle);
      handle = null;
      const entry = this.background.get(id);
      return { tabId: id, url: entry.url, title: entry.title };
    } catch (err) {
      if (stop.aborted && !(signal && signal.aborted)) {
        throw stop.reason instanceof Error ? stop.reason : new Error('Agent mode was turned off.');
      }
      throw err;
    } finally {
      if (handle && this._engine) this._engine.driver.closeTab(handle).catch(() => { });
      this._backgroundOpening--;
      this._armIdleStop();
    }
  }

  _register(handle) {
    const id = this._nextBackgroundId++;
    const entry = {
      id, handle, url: urlOfHandle(handle), title: titleOfHandle(handle), last: '', lastAt: 0, controller: new AbortController(), off: null,
    };
    const onNavigated = (url) => {
      if (this.background.get(id) !== entry) return;
      entry.url = typeof url === 'string' ? url : urlOfHandle(handle);
      entry.title = titleOfHandle(handle);
      // The driver refuses every later call on a tab that reached a page
      // agents may not use; access ends with it, as for a Chromium tab.
      if (handle.blockedReason) this._endBackground(id, 'blocked');
      this.broadcast();
    };
    const onClosed = (reason) => {
      if (this.background.get(id) !== entry) return;
      this._endBackground(id, 'closed', typeof reason === 'string' ? reason : '');
      this.broadcast();
    };
    if (typeof handle.on === 'function') {
      handle.on('navigated', onNavigated);
      handle.on('closed', onClosed);
      entry.off = () => {
        handle.removeListener('navigated', onNavigated);
        handle.removeListener('closed', onClosed);
      };
    }
    this.background.set(id, entry);
    this.broadcast();
    return id;
  }

  /** The registry id of a background tab given as an id, a { id } object, or the driver's tab itself; else 0. */
  _backgroundIdOf(tab) {
    if (typeof tab === 'number' || typeof tab === 'string') {
      const id = Number(tab);
      return this.background.has(id) ? id : 0;
    }
    if (!tab || typeof tab !== 'object') return 0;
    // The driver's own tab: matched by identity, never by its id, which is the driver's.
    if (tab.targetId !== undefined || typeof tab.getURL === 'function') {
      for (const [id, entry] of this.background) if (entry.handle === tab) return id;
      return 0;
    }
    const id = Number(tab.id);
    return this.background.has(id) ? id : 0;
  }

  /** Ends a background tab: aborts its calls, answers its questions no, and closes its page. */
  _endBackground(id, reason, detail = '') {
    const entry = this.background.get(id);
    if (!entry) return false;
    this.background.delete(id);
    if (entry.off) entry.off();
    const msg = reason === 'agent' ? 'The agent closed this background tab.'
      : reason === 'mode' ? 'Agent mode was turned off.'
        : reason === 'quit' ? 'Biclutch is quitting.'
          : reason === 'closed' ? (detail || 'The background tab was closed.')
            : reason === 'blocked' ? 'The background tab went to a page agents cannot use.'
              : 'The person stopped this background tab.';
    // release_tab and Stop record their own lines.
    if (reason !== 'agent' && reason !== 'person') {
      this._record(id, `Access ended: ${msg.charAt(0).toLowerCase()}${msg.slice(1).replace(/\.$/, '')}`, 'access');
    }
    entry.controller.abort(new Error(msg));
    this._cancelApprovals(id);
    const engine = this._engine;
    if (engine && !closedOf(entry.handle)) engine.driver.closeTab(entry.handle).catch(() => { });
    this._armIdleStop();
    return true;
  }

  /** Stop (the chrome's and the pages' Stop button): closes the background tab. True when there was one. */
  stopBackground(tabId) {
    const id = Number(tabId);
    if (!Number.isInteger(id) || !this.background.has(id)) return false;
    return this.takeBack(id, 'person');
  }

  /**
   * The background tabs for agent:state and pages:agent-background:
   * [{ tabId, url, title, busy, last, pending: { id, text } | null }].
   */
  backgroundList() {
    const now = Date.now();
    const out = [];
    for (const [id, entry] of this.background) {
      if (closedOf(entry.handle)) continue;
      const ask = this.pendingApproval(id);
      out.push({
        tabId: id,
        url: urlOfHandle(entry.handle) || entry.url,
        title: titleOfHandle(entry.handle) || entry.title,
        busy: now - entry.lastAt < BUSY_MS,
        last: entry.last,
        pending: ask ? { id: ask.id, text: ask.text } : null,
      });
    }
    return out;
  }

  /** Stops the engine BACKGROUND_IDLE_MS after the last background tab closed. */
  _armIdleStop() {
    clearTimeout(this._engineIdle);
    this._engineIdle = null;
    if (!this._engine || this.background.size || this._backgroundOpening) return;
    this._engineIdle = setTimeout(() => {
      this._engineIdle = null;
      if (!this.background.size && !this._backgroundOpening) this._stopEngine().catch(() => { });
    }, BACKGROUND_IDLE_MS);
    if (this._engineIdle.unref) this._engineIdle.unref();
  }

  async _stopEngine() {
    clearTimeout(this._engineIdle);
    this._engineIdle = null;
    const engine = this._engine;
    // The driver stays: the next background tab starts the engine again.
    if (engine) await Promise.resolve().then(() => engine.driver.shutdown()).catch(() => { });
  }

  /**
   * Closes every background tab and stops the engine: on "Just browse"
   * (reason 'mode') and when Biclutch quits ('quit'). Background tabs still
   * opening are aborted.
   */
  async shutdownBackground(reason = 'quit') {
    this._backgroundGeneration++;
    this._backgroundAbort.abort(new Error(reason === 'mode' ? 'Agent mode was turned off.' : 'Biclutch is quitting.'));
    this._backgroundAbort = new AbortController();
    let ended = false;
    for (const id of [...this.background.keys()]) ended = this._endBackground(id, reason) || ended;
    await this._stopEngine();
    if (ended && reason !== 'quit') this.broadcast();
  }

  // ---------- chrome UI ----------

  /**
   * agent:state for a chrome view. Each tab carries the question showing for
   * it (pending: { id, tabId, text } | null); `pending` at the top is the one
   * for `win`'s tabs, its active tab's first (null without `win`).
   * `background` lists the background tabs (backgroundList()), the same in
   * every window, each with its question: a background tab has no window, so
   * every window shows it, whatever tab is active.
   */
  statePayload(win) {
    const tabs = {};
    const now = Date.now();
    let pending = null;
    const active = win && win.tabs ? win.tabs.active : null;
    for (const [id, entry] of this.access) {
      const found = this.findTab(id);
      if (!found || !this._allowed(found.tab, found.win)) continue;
      const ask = this.pendingApproval(id);
      tabs[id] = { access: entry.access, busy: now - entry.lastAt < BUSY_MS, last: entry.last, pending: ask };
      if (ask && win && found.win === win && (!pending || (active && active.id === id))) pending = ask;
    }
    // running and error let the chrome say when no agent can connect.
    return {
      mode: this.settings.mode, running: !!this.server, error: this.error, tabs, pending, background: this.backgroundList(),
    };
  }

  broadcast() {
    for (const w of this.ctx.wm.windows) {
      w.sendChrome('agent:state', this.statePayload(w));
      w.layout();
    }
  }
}

module.exports = {
  AgentBridge, PORT_MIN, PORT_MAX, APPROVAL_TIMEOUT_MS, APPROVAL_MARGIN_MS, APPROVAL_MIN_MS, ACTIVITY_LOG_CAP,
  BACKGROUND_ID_BASE, BACKGROUND_IDLE_MS, ENGINE_MISSING,
};
