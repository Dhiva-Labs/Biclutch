'use strict';

// Agent bridge: runs the MCP server in "Browse with agents" mode and decides
// which tabs an agent may use. The contract is docs/agent-mode.md.
//
// A tab is usable only while it is in the access map (the person handed it
// over, or the agent opened it) AND it shows an allowed page: a normal window,
// an http(s) URL, a host that is not blocked. Leaving an allowed page, closing
// the tab, switching to "Just browse" or pressing Take back all end access and
// abort the tool calls in flight.

const crypto = require('crypto');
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
const ACTIVITY_LOG_CAP = 200;

const INSTRUCTIONS = [
  'You are connected to Biclutch, a web browser that a person uses themselves.',
  'They sign in to sites; you continue in those signed-in tabs without ever seeing passwords or cookies.',
  'You can use only tabs the person handed to you, or tabs you opened with open_tab.',
  'Start with list_tabs, then snapshot to see the page and its element refs (e1, e2, ...).',
  'Refs change after the page navigates: take a new snapshot.',
  'Password and payment fields are for the person: ask them to fill those in.',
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
    }
    this.broadcast();
  }

  async _start() {
    if (this.server) return;
    let port = this.ensurePort();
    this.ensureToken();
    let err = await this._listen(port);
    if (err && err.code === 'EADDRINUSE') {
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
      claudeCodeCommand: ready ? `claude mcp add --transport http biclutch ${st.url} --header "Authorization: Bearer ${token}"` : '',
      mcpJson: ready ? JSON.stringify({
        mcpServers: { biclutch: { type: 'http', url: st.url, headers: { Authorization: `Bearer ${token}` } } },
      }, null, 2) : '',
      stdio,
      claudeCodeStdioCommand: stdio.command
        ? `claude mcp add biclutch -- ${[shellWord(stdio.command, true), ...stdio.args.map((a) => shellWord(a))].join(' ')}`
        : '',
      desktopJson: stdio.command
        ? JSON.stringify({ mcpServers: { biclutch: { command: stdio.command, args: stdio.args } } }, null, 2)
        : '',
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
    win.sendChrome('toast', { text: 'Your agent can now use this tab' });
    return true;
  }

  takeBack(tab, reason = 'person') {
    const found = this.findTab(tab.id);
    if (!this.access.has(tab.id)) return false;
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
      });
    }
    return out;
  }

  /** For tools: the tab plus an AbortSignal that fires on take-back. Throws readable errors. */
  requireTab(tabId) {
    if (this.settings.mode !== 'agents') throw new Error('Agent mode is off in Biclutch.');
    const id = Number(tabId);
    if (!Number.isInteger(id)) throw new Error('tabId must be a number from list_tabs.');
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
    return { win: found.win, tab: found.tab, signal: entry.controller.signal };
  }

  activity(tabId, text) {
    const entry = this.access.get(Number(tabId));
    if (!entry) return;
    entry.last = String(text || '').replace(/\s+/g, ' ').trim().slice(0, 140);
    entry.lastAt = Date.now();
    this.log.push({ at: entry.lastAt, tabId: Number(tabId), text: entry.last });
    if (this.log.length > ACTIVITY_LOG_CAP) this.log.splice(0, this.log.length - ACTIVITY_LOG_CAP);
    this.broadcast();
    clearTimeout(this._busyTimer);
    this._busyTimer = setTimeout(() => this.broadcast(), BUSY_MS + 50);
    if (this._busyTimer.unref) this._busyTimer.unref();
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
    entry.controller.abort(new Error(msg));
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

  // ---------- chrome UI ----------

  statePayload() {
    const tabs = {};
    const now = Date.now();
    for (const [id, entry] of this.access) {
      const found = this.findTab(id);
      if (!found || !this._allowed(found.tab, found.win)) continue;
      tabs[id] = { access: entry.access, busy: now - entry.lastAt < BUSY_MS, last: entry.last };
    }
    // running and error let the chrome say when no agent can connect.
    return { mode: this.settings.mode, running: !!this.server, error: this.error, tabs };
  }

  broadcast() {
    const payload = this.statePayload();
    for (const w of this.ctx.wm.windows) {
      w.sendChrome('agent:state', payload);
      w.layout();
    }
  }
}

module.exports = { AgentBridge, PORT_MIN, PORT_MAX };
