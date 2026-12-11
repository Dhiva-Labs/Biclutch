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
//
// Take over: the person takes a tab from the agent. A visible tab stays
// theirs; a background tab becomes a visible tab at the same address, with
// that site's cookies copied back from the engine.
//
// While the MCP server listens, <userData>/agent-server.json says so
// ({ pid, port, startedAt }); the stdio bridge sends the token only when it
// names a live process and the configured port.

const { AsyncLocalStorage } = require('async_hooks');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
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
// What a question to the person is about (log entries carry it as `ask`):
// a risky click or key, or a file upload, a download, an action in a frame
// from another site.
const APPROVAL_KINDS = new Set(['risky', 'upload', 'download', 'frame']);
// A risky action's description is a short line; the other kinds name files
// and sites, and are shown in full or not at all: a longer one is answered
// no without being shown (reason 'too-long'), never cut.
const APPROVAL_TEXT_MAX = 160;
const APPROVAL_FULL_TEXT_MAX = 4000;
// Characters a question never shows as they are: control characters (line
// breaks too: a file name may hold one and fake a line such as "to
// https://jobs.example"), line and paragraph separators, bidi marks,
// embeddings, overrides and isolates (they can turn the site around on
// screen), and invisible format characters other than the zero-width
// (non-)joiners, which belong inside Persian and Indic words and emoji. They
// show as escapes: \n, \u202e.
const UNSAFE_TEXT_RE = /[\u0000-\u001f\u007f-\u009f\u061c\u180e\u200b\u200e\u200f\u2028-\u202e\u2060-\u206f\ufeff\ufff9-\ufffb\u{e0000}-\u{e007f}]/gu;
const NAMED_ESCAPES = { '\n': '\\n', '\r': '\\r', '\t': '\\t' };
// An origin as tools.js and downloads.js write it into a question (no path,
// spaces or quotes), and the word before it: "upload ... to <origin>",
// "download ... from <origin>".
const ORIGIN_SRC = '[a-z][a-z0-9+.-]*://(?:\\[[0-9a-f:.]+\\]|[^\\s"\'/\\\\?#:\\[\\]]+)(?::\\d{1,5})?';
const SITE_WORDS = { upload: 'to', download: 'from' };
// How much of the start and the end of a question too long to show the log keeps.
const LOG_ELIDE_PART = 160;
const LOG_TEXT_MAX = 200;
const LOG_FULL_TEXT_MAX = APPROVAL_FULL_TEXT_MAX + 40;
// Next to settings.json while the MCP server listens.
const SERVER_FILE = 'agent-server.json';
// How long a risky action waits for the person. Well under the MCP server's
// 60 s call timeout, so the agent hears "no answer" rather than a timeout.
const APPROVAL_TIMEOUT_MS = 45000;
// A call that has already waited (for the tab, for the page) gets less: the
// question ends this long before the call's deadline, leaving time for the
// action itself, and is not shown at all with less than APPROVAL_MIN_MS left.
const APPROVAL_MARGIN_MS = 10000;
const APPROVAL_MIN_MS = 10000;
// After the agent's access to a tab ends by its own doing, a download from
// that tab still counts as the agent's for this long (agentCaused): its click
// may start one once the server answers, after the agent gave the tab back.
// So does a tab a page opened while the agent was using it, when the agent
// may not use the new tab's address (a blocked site, a user name in the URL).
const AGENT_CAUSED_MS = 60000;
// The ends of access that leave agentCaused on: the agent released the tab,
// the tab closed, or the tab left the site it was handed over on (perhaps
// through the agent's click). The person taking it back or over and agent
// mode turned off leave it off.
const AGENT_ENDED = new Set(['agent', 'closed', 'blocked']);
// The ends of access that keep a download question showing, now as one that
// started after the agent let go: the person still answers it. Any other end
// answers it no (the tab closed, or the person took the tab back or over, or
// turned agent mode off).
const KEEPS_DOWNLOAD_QUESTION = new Set(['agent', 'blocked']);
// Background tab ids sit far above webContents ids, so the two never collide.
const BACKGROUND_ID_BASE = 1000000;
// The engine stops this long after its last background tab closed.
const BACKGROUND_IDLE_MS = 2 * 60 * 1000;
// bring_to_front waits at most this long for the new visible tab's first page to commit.
const COMMIT_WAIT_MS = 10000;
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

/** The background driver's note for a page that seems to block automated browsers. */
/** `text` with every UNSAFE_TEXT_RE character shown as an escape (\n, \t, \u202e). */
function showUnsafe(text) {
  return String(text).replace(UNSAFE_TEXT_RE, (ch) => {
    if (NAMED_ESCAPES[ch]) return NAMED_ESCAPES[ch];
    const code = ch.codePointAt(0).toString(16);
    return code.length > 4 ? `\\u{${code}}` : `\\u${code.padStart(4, '0')}`;
  });
}

/**
 * The site an upload goes to or a download comes from, read from its
 * question (already through showUnsafe), or ''. The contract form ends
 * " to <origin>" / " from <origin>"; a form that names the site first
 * ("upload to <origin>: ...") counts too, before any quoted file name. A file
 * name cannot fake either: it is quoted and followed by its size, and an
 * origin has no spaces or quotes.
 */
function siteOfQuestion(kind, text) {
  const word = SITE_WORDS[kind];
  if (!word) return '';
  const quote = text.indexOf('"');
  const head = quote >= 0 ? text.slice(0, quote) : text;
  const first = head.match(new RegExp(`(?:^|\\s)${word} (${ORIGIN_SRC})(?=[:,]?(?:\\s|$))`, 'i'));
  if (first) return first[1];
  const last = text.match(new RegExp(` ${word} (${ORIGIN_SRC})$`, 'i'));
  return last ? last[1] : '';
}

/** A long question for the log: its start and its end (where the site is), never just the start. */
function elideMiddle(text, part = LOG_ELIDE_PART) {
  return text.length <= part * 2 + 3 ? text : `${text.slice(0, part)} … ${text.slice(-part)}`;
}

function botBlockNote() {
  return require('./background/background-driver').BOT_BLOCK_NOTE;
}

// The notes a tool call collects on its way (a background page that seems to
// block automated browsers), added to its result by the bridge's MCP tools.
const callNotes = new AsyncLocalStorage();

/** Adds `note` to the tool call running now, if any. */
function noteForCall(note) {
  const notes = callNotes.getStore();
  if (notes && note && !notes.includes(note)) notes.push(note);
}

/** `result` (an MCP tool result) with each note it does not already say added to its text. */
function withNotes(result, notes) {
  if (!notes.length || !result || typeof result !== 'object' || !Array.isArray(result.content)) return result;
  const content = result.content.slice();
  const said = content.filter((c) => c && c.type === 'text').map((c) => c.text).join('\n');
  const fresh = notes.filter((n) => !said.includes(n));
  if (!fresh.length) return result;
  let last = -1;
  for (let i = content.length - 1; i >= 0; i--) {
    if (content[i] && content[i].type === 'text') { last = i; break; }
  }
  // The same form tools.js gives the notes it adds itself: each on a line of its own.
  const add = fresh.join('\n');
  if (last < 0) content.push({ type: 'text', text: add });
  else content[last] = { ...content[last], text: `${content[last].text}\n${add}` };
  return { ...result, content };
}

/**
 * Resolves once `tab` (a Chromium tab) shows an address, its load fails, it
 * closes, or `ms` pass, whichever comes first.
 */
function whenCommitted(tab, ms) {
  const wc = tab && tab.wc;
  const has = () => {
    try { return !!tab.currentUrl(); } catch { return true; }
  };
  if (!wc || typeof wc.on !== 'function' || typeof wc.removeListener !== 'function' || has()) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      for (const name of ['did-navigate', 'did-fail-load', 'destroyed']) {
        try { wc.removeListener(name, done); } catch { /* destroyed */ }
      }
      resolve();
    };
    const timer = setTimeout(done, ms);
    if (timer.unref) timer.unref();
    for (const name of ['did-navigate', 'did-fail-load', 'destroyed']) wc.on(name, done);
  });
}

/** True when a process with this pid exists and this user may signal it. */
function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// agent-server.json files this process wrote, removed when it exits even
// without a clean quit (app.exit skips before-quit).
const serverFiles = new Set();
let exitHooked = false;

/**
 * Removes agent-server.json when it is this process's, or one left by a
 * process that is gone (or unreadable). Another live process's stays.
 */
function removeServerFileSync(file) {
  if (!file) return;
  let pid = 0;
  try {
    const info = JSON.parse(fs.readFileSync(file, 'utf8'));
    pid = info && Number.isInteger(info.pid) ? info.pid : 0;
  } catch (err) {
    if (err && err.code === 'ENOENT') return;
  }
  if (pid && pid !== process.pid && processAlive(pid)) return;
  try { fs.unlinkSync(file); } catch { /* gone already */ }
}

function hookExit() {
  if (exitHooked) return;
  exitHooked = true;
  process.once('exit', () => {
    for (const file of serverFiles) removeServerFileSync(file);
  });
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
    // tabId -> { at, opened } for a Chromium tab whose downloads still count
    // as the agent's (agentCaused): `at` is when the agent's access ended by
    // its own doing (AGENT_ENDED), or when a page it was using opened the tab
    // at an address agents may not use (opened: true).
    this._agentEnded = new Map();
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
      // Questions about tabs the agent had already given back (a download
      // that started after it let go) are answered no too. Those tabs stay
      // agentCaused for the rest of their minute: a download there now
      // can't be asked about, so it is not saved.
      for (const id of [...this._approvals.keys()]) this._cancelApprovals(id);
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
    if (this.server) this._writeServerFile(this.server.port);
  }

  /**
   * <userData>/agent-server.json, or '' when the profile folder is unknown.
   * Tests may give ctx.serverFile (a path, or '' for none) or ctx.userDataDir.
   */
  serverFilePath() {
    if (typeof this.ctx.serverFile === 'string') return this.ctx.serverFile;
    const store = this.ctx.stores && this.ctx.stores.settings;
    const dir = this.ctx.userDataDir || (store && typeof store.file === 'string' ? path.dirname(store.file) : '');
    return dir ? path.join(dir, SERVER_FILE) : '';
  }

  /**
   * Writes agent-server.json ({ pid, port, startedAt }) atomically, mode 0600:
   * the stdio bridge sends the token only while it names this live process
   * and the configured port.
   */
  _writeServerFile(port) {
    const file = this.serverFilePath();
    if (!file) return;
    const tmp = `${file}.${process.pid}.tmp`;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(tmp, JSON.stringify({ pid: process.pid, port, startedAt: Date.now() }), { mode: 0o600 });
      if (process.platform !== 'win32') fs.chmodSync(tmp, 0o600);
      fs.renameSync(tmp, file);
      serverFiles.add(file);
      hookExit();
    } catch (err) {
      try { fs.unlinkSync(tmp); } catch { /* never written */ }
      // HTTP clients still connect; the stdio bridge will say Biclutch is not running.
      console.error('[agents] could not write', file, err.message);
    }
  }

  /** Removes agent-server.json (this process's, or a stale one from a process that is gone). */
  _removeServerFile() {
    const file = this.serverFilePath();
    if (!file) return;
    removeServerFileSync(file);
    serverFiles.delete(file);
  }

  /** Resolves null once listening on `port`, or the error. */
  async _listen(port) {
    const server = new McpServer({
      host: '127.0.0.1',
      port,
      getToken: () => (this.settings.agents && this.settings.agents.token) || '',
      tools: this.withCallNotes(createTools(this, driver)),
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
    // First, so no stdio bridge sends the token to the port once it is free.
    this._removeServerFile();
    if (server) await server.stop().catch(() => { });
  }

  /**
   * `tools` with each open_tab and navigate result carrying the notes the
   * call collected (BOT_BLOCK_NOTE for a background page that seems to block
   * automated browsers), unless the tool's own text says it already.
   */
  withCallNotes(tools) {
    return tools.map((tool) => {
      if (!tool || (tool.name !== 'open_tab' && tool.name !== 'navigate') || typeof tool.handler !== 'function') return tool;
      const handler = tool.handler;
      return {
        ...tool,
        handler: async (args, ctx) => {
          const notes = [];
          const result = await callNotes.run(notes, () => handler(args, ctx));
          return withNotes(result, notes);
        },
      };
    });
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

  /** { supported, path, exists, installed, stale, command, args, error } */
  desktopStatus() {
    const { command, args } = this.stdioCommand();
    let configPath;
    try {
      configPath = this.desktopConfigPath();
    } catch (err) {
      return { supported: false, path: '', exists: false, installed: false, stale: false, command, args, error: err.message };
    }
    const st = desktop.desktopStatus({ configPath, command, args });
    return {
      supported: !!command && ['darwin', 'win32', 'linux'].includes(process.platform),
      path: st.path,
      exists: st.exists,
      installed: st.installed,
      // The entry starts another copy of Biclutch; adding again updates it.
      stale: !!st.stale,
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

  /**
   * statePayload shows the agent bar for a tab the agent holds when the
   * agent may use it (_allowed), or before its first page commits (URL ''):
   * open_tab straight to a file, or a target=_blank link to one, never
   * commits, and the person must see the question about its download. For
   * the bar only: the agent gets nothing from it.
   */
  _shownInBar(tab, win) {
    if (this._allowed(tab, win)) return true;
    if (this.settings.mode !== 'agents' || !win || win.incognito) return false;
    let url = null;
    try { url = tab.currentUrl(); } catch { return false; }
    return url === '';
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
   * For downloads.js: true for AGENT_CAUSED_MS after the agent's access to
   * Chromium tab `tabId` ended by its own doing (it released the tab, the tab
   * closed or left the site), so a download its click started can still be
   * told apart; and after a page the agent was using opened that tab at an
   * address agents may not use (popupOpened). False while the agent holds
   * the tab (accessOf says so), and when the person ended its access (took
   * it back or over, turned agent mode off while the agent held it) or
   * handed it over again.
   */
  agentCaused(tabId) {
    return !!this._causeOf(tabId);
  }

  /** agentCaused's entry for `tabId` ({ at, opened }) while it lasts, else null. */
  _causeOf(tabId) {
    const id = Number(tabId);
    const cause = this._agentEnded.get(id);
    if (!cause) return null;
    if (Date.now() - cause.at < AGENT_CAUSED_MS) return cause;
    this._agentEnded.delete(id);
    return null;
  }

  /**
   * A tab a page opened while the agent was acting on `opener` (a link with
   * target=_blank it clicked) is the agent's too, if agents may use `url`.
   * When they may not (a blocked site, a user name in the URL), the agent
   * gets nothing, but the tab's downloads still count as the agent's for a
   * minute (agentCaused), so the person is asked about them; see popupOpened.
   */
  adoptPopup(opener, tab, url) {
    if (!opener || !this.access.has(opener.id)) return false;
    if (!policy.checkAgentUrl(url, this.blockedHosts()).ok) {
      this.popupOpened(opener, tab);
      return false;
    }
    this._grant(tab, 'agent');
    const entry = this.access.get(tab.id);
    entry.openedBy = opener.id;
    entry.openedAt = Date.now();
    this._record(tab.id, `A page in tab ${opener.id} opened this tab while your agent was using it`, 'access');
    return true;
  }

  /**
   * A page in `opener`, a tab the agent holds, opened `tab`, which the agent
   * does not get (adoptPopup refused its address, or the page opened it on
   * its own, after POPUP_MS): for a minute its downloads count as the
   * agent's (agentCaused), asked about in its own agent bar as ones that
   * started in a tab a page the agent was using opened. True when marked.
   */
  popupOpened(opener, tab) {
    if (!opener || !tab || !this.access.has(opener.id) || this.access.has(tab.id)) return false;
    const found = this.findTab(opener.id);
    if (!found || found.win.incognito) return false;
    const now = Date.now();
    this._pruneCauses(now);
    this._agentEnded.set(tab.id, { at: now, opened: true });
    // A question about its download goes away with the tab.
    if (tab.wc && typeof tab.wc.on === 'function') this._watch(tab);
    return true;
  }

  _pruneCauses(now = Date.now()) {
    for (const [id, cause] of this._agentEnded) if (now - cause.at >= AGENT_CAUSED_MS) this._agentEnded.delete(id);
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
      // No page yet, and the person is being asked about its download
      // (open_tab straight to a file, a link to one): ending access now
      // would cancel that question. The agent still can't use the tab; once
      // the question is answered, the next call ends access as for any tab
      // that left its site.
      if (this._approvals.has(id) && this._shownInBar(found.tab, found.win)) {
        throw new Error(`Tab ${id} has no page: its address started a download, and the person is being asked about it. `
          + 'Wait for their answer (see list_downloads).');
      }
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

  /**
   * Adds a line to the in-memory activity log (oldest first, capped). `ask`
   * (an APPROVAL_KINDS value) marks a line about a question to the person;
   * the questions about uploads, downloads and frames keep their full text.
   */
  _record(tabId, text, kind = 'action', at = Date.now(), ask = '') {
    const full = !!ask && ask !== 'risky';
    const entry = {
      at,
      tabId: Number(tabId),
      text: String(text || '').replace(/\s+/g, ' ').trim().slice(0, full ? LOG_FULL_TEXT_MAX : LOG_TEXT_MAX),
      kind: LOG_KINDS.has(kind) ? kind : 'action',
    };
    if (ask) entry.ask = ask;
    this.log.push(entry);
    if (this.log.length > ACTIVITY_LOG_CAP) this.log.splice(0, this.log.length - ACTIVITY_LOG_CAP);
  }

  /**
   * The activity log for biclutch://activity, newest first:
   * [{ at, tabId, text, kind, ask?, canTakeOver }]. canTakeOver says the
   * agent can still use that tab, so the person can take it over.
   */
  activityLog() {
    const out = [];
    const usable = new Map();
    const canTakeOver = (id) => {
      if (!usable.has(id)) usable.set(id, this._canTakeOver(id));
      return usable.get(id);
    };
    for (let i = this.log.length - 1; i >= 0; i--) {
      const e = this.log[i];
      const line = { at: e.at, tabId: e.tabId, text: e.text, kind: e.kind || 'action' };
      if (e.ask) line.ask = e.ask;
      line.canTakeOver = canTakeOver(e.tabId);
      out.push(line);
    }
    return out;
  }

  /** True when the agent can use tab `id` right now (a background tab, or an accessible visible one). */
  _canTakeOver(id) {
    if (this.settings.mode !== 'agents') return false;
    const bg = this.background.get(id);
    if (bg) return !closedOf(bg.handle);
    if (!this.access.has(id)) return false;
    const found = this.findTab(id);
    return !!found && this._allowed(found.tab, found.win);
  }

  // ---------- approval prompts ----------

  /**
   * Asks the person, in the tab's agent bar, before an action described by
   * `text` ("click “Place order”", 'upload "/home/ann/cv.pdf" (2.1 MB) to
   * https://jobs.example'). One question per tab at a time; a second one
   * waits its turn. Resolves { allow, reason }, reason being 'off'
   * (confirmRisky is off), 'allowed', 'denied', 'timeout', 'stopped' (the
   * signal aborted, the tab was taken back or closed, the mode changed), or
   * 'too-long' (see below; never shown).
   * `deadline` (ms since the epoch) is when the tool call itself gives up: the
   * question ends APPROVAL_MARGIN_MS before it, and with too little time left
   * it is answered 'timeout' without being shown.
   * `always: true` asks even with confirmRisky off (uploads, downloads).
   * `kind` ('risky' | 'upload' | 'download' | 'frame', default 'risky') goes
   * in the log and to the chrome. A risky action's text becomes one line of
   * at most APPROVAL_TEXT_MAX characters. Every other kind keeps its whole
   * text, control, bidi and invisible characters (line breaks included) shown
   * as escapes (\n, \u202e), so a file name can neither fake a line nor turn
   * the site around; a text longer than APPROVAL_FULL_TEXT_MAX is never cut
   * (its end names the site) but answered no at once, reason 'too-long', and
   * logged. The question carries `site`: where an upload goes or a download
   * comes from, read from its text (siteOfQuestion), or ''; the chrome shows
   * it where it is always in sight, not only in the scrolling full text.
   * `released: true` (downloads only) asks about a visible tab the agent
   * gave back moments ago, or one a page it was using opened (agentCaused),
   * in that tab's agent bar, though the agent doesn't hold it: a download its
   * click started arrived after it let go. Only in agents mode, and only
   * while the tab is open in a normal window; otherwise 'stopped'. The
   * question carries released: true (and opened: true for such a new tab).
   * A download question showing when the agent lets go of the tab, or the
   * tab leaves the site, stays as a released one (_releaseApprovals).
   */
  approval(tabId, text, {
    signal, timeoutMs = APPROVAL_TIMEOUT_MS, deadline, always = false, kind = 'risky', released = false,
  } = {}) {
    const ask = APPROVAL_KINDS.has(kind) ? kind : 'risky';
    if (!this.confirmRisky && always !== true) return Promise.resolve({ allow: true, reason: 'off' });
    const id = Number(tabId);
    const afterRelease = released === true && ask === 'download' && !this._hasAccess(id) && this._canAskReleased(id);
    if ((signal && signal.aborted) || (!this._hasAccess(id) && !afterRelease)) return Promise.resolve({ allow: false, reason: 'stopped' });
    const ms = Number(timeoutMs);
    const end = Number(deadline);
    const said = String(text || '').trim() ? String(text) : 'do something';
    // A risky action is one short line. The other kinds keep every character,
    // the unsafe ones shown as escapes, and are shown whole or not at all.
    const shown = ask === 'risky'
      ? showUnsafe(said.replace(/\s+/g, ' ').trim()).slice(0, APPROVAL_TEXT_MAX)
      : showUnsafe(said.trim());
    if (ask !== 'risky' && shown.length > APPROVAL_FULL_TEXT_MAX) {
      // Cutting it would hide its end, where the site is; the person is not
      // asked to approve what they cannot see.
      this._record(id, `Not asked, too long to show in full (${shown.length} characters): ${elideMiddle(shown)}`,
        'denied', Date.now(), ask);
      return Promise.resolve({ allow: false, reason: 'too-long' });
    }
    return new Promise((resolve) => {
      const req = {
        id: crypto.randomBytes(12).toString('hex'),
        tabId: id,
        kind: ask,
        text: shown,
        site: siteOfQuestion(ask, shown),
        timeoutMs: Number.isFinite(ms) && ms > 0 ? ms : APPROVAL_TIMEOUT_MS,
        deadline: Number.isFinite(end) && end > 0 ? end : 0,
        released: afterRelease,
        opened: afterRelease && !!(this._causeOf(id) || {}).opened,
        kept: false,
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

  /**
   * Contract form of approval(): resolves true to go ahead. Options:
   * { signal, deadline, always, kind } as for approval().
   */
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

  /**
   * The question showing for `tabId`: { id, tabId, text, kind, site }, plus
   * released: true for one about a tab the agent no longer holds (and
   * opened: true when a page the agent was using opened that tab, kept: true
   * when the download started while the agent held it), or null.
   */
  pendingApproval(tabId) {
    const slot = this._approvals.get(Number(tabId));
    const req = slot && slot.current;
    if (!req) return null;
    const out = { id: req.id, tabId: req.tabId, text: req.text, kind: req.kind, site: req.site };
    if (req.released) out.released = true;
    if (req.released && req.opened) out.opened = true;
    if (req.released && req.kept) out.kept = true;
    return out;
  }

  /**
   * A question about a download in tab `id`, which the agent gave back
   * moments ago, can be shown: agents mode, the agent caused it, and the tab
   * is open in a normal window, where its agent bar can show it.
   */
  _canAskReleased(id) {
    if (this.settings.mode !== 'agents' || !this.agentCaused(id)) return false;
    const found = this.findTab(id);
    return !!found && !!found.win && !found.win.incognito;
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
        this._record(tabId, `No time left to ask: ${req.text}`, 'denied', Date.now(), req.kind);
        req.resolve({ allow: false, reason: 'timeout' });
        continue;
      }
      slot.current = req;
      req.shown = true;
      req.timer = setTimeout(() => this._settle(req, false, 'timeout'), Math.min(req.timeoutMs, left));
      if (req.timer.unref) req.timer.unref();
      req.offInput = this._escapeDenies(req);
      // A download after the agent let go of the tab is not said to be the agent's wish.
      const said = !req.released ? `Wants to ${req.text}`
        : req.kept ? `Your agent let go of this tab; still asking you: ${req.text}`
          : req.opened ? `Started in a tab opened by a page your agent was using: ${req.text}`
            : `Started after your agent let go of this tab: ${req.text}`;
      this._record(tabId, said, 'approval', Date.now(), req.kind);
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
      if (allow) this._record(req.tabId, `You allowed: ${req.text}`, 'approval', Date.now(), req.kind);
      else {
        const how = reason === 'denied' ? 'You said no'
          : reason === 'timeout' ? 'No answer in time' : 'Cancelled';
        this._record(req.tabId, `${how}: ${req.text}`, 'denied', Date.now(), req.kind);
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

  /**
   * The agent let go of the tab (or it left the site) while questions about
   * it waited. A download question stays, with its time left, now about a
   * tab the agent no longer holds (released, kept: it started while the
   * agent held the tab): the download may well be the agent's, and the
   * person still decides. Only where such a question can show
   * (_canAskReleased); every other question is answered no.
   */
  _releaseApprovals(tabId) {
    const slot = this._approvals.get(tabId);
    if (!slot) return;
    const keep = this._canAskReleased(tabId);
    const showing = slot.current;
    const all = [...slot.queue, ...(showing ? [showing] : [])];
    for (const req of all) {
      if (keep && req.kind === 'download') {
        req.released = true;
        req.opened = false;
        req.kept = true;
      }
    }
    // Waiting ones first, so none of them is shown on the way out. A kept
    // one shown next logs the same line itself.
    for (const req of all) if (!req.released) this._settle(req, false, 'stopped');
    if (showing && showing.released && slot.current === showing) {
      this._record(tabId, `Your agent let go of this tab; still asking you: ${showing.text}`, 'approval', Date.now(), showing.kind);
    }
    if (!slot.current && !slot.queue.length) this._approvals.delete(tabId);
  }

  onTabClosed(tabId) {
    if (this.access.has(tabId)) {
      this._end(tabId, 'closed');
      this.broadcast();
    } else if (this._approvals.has(tabId)) {
      // A question about a tab the agent had given back goes with the tab.
      this._cancelApprovals(tabId);
      this.broadcast();
    }
  }

  _grant(tab, access) {
    const prev = this.access.get(tab.id);
    if (prev) prev.controller.abort(new Error('The person took back this tab.'));
    this.access.set(tab.id, { access, controller: new AbortController(), last: '', lastAt: 0 });
    // Held again: its downloads are asked about as the agent's (accessOf).
    this._agentEnded.delete(tab.id);
    this._watch(tab);
    this.broadcast();
  }

  _end(tabId, reason) {
    const entry = this.access.get(tabId);
    if (!entry) return;
    this.access.delete(tabId);
    // agentCaused: on for a while when the agent let go, off when the person ended it.
    const now = Date.now();
    this._pruneCauses(now);
    if (AGENT_ENDED.has(reason)) this._agentEnded.set(tabId, { at: now, opened: false });
    else this._agentEnded.delete(tabId);
    const msg = reason === 'agent' ? 'The agent released this tab.'
      : reason === 'mode' ? 'Agent mode was turned off.'
        : reason === 'closed' ? 'The tab was closed.'
          : reason === 'blocked' ? 'The tab left the website it was handed over on.'
            : reason === 'takeover' ? 'The person took over this tab.'
              : 'The person took back this tab.';
    if (reason === 'mode' || reason === 'closed' || reason === 'blocked') {
      this._record(tabId, `Access ended: ${msg.charAt(0).toLowerCase()}${msg.slice(1, -1)}`, 'access');
    }
    entry.controller.abort(new Error(msg));
    if (KEEPS_DOWNLOAD_QUESTION.has(reason)) this._releaseApprovals(tabId);
    else this._cancelApprovals(tabId);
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
   * private window's. Resolves { tabId, url, title, botBlock, note? }:
   * `note` (BOT_BLOCK_NOTE) when the page seems to block automated browsers
   * (an HTTP error, a challenge or CAPTCHA page, an empty page), with the
   * details in `botBlock`. Throws readable errors.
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
      const botBlock = handle.botBlock || null;
      handle = null;
      const entry = this.background.get(id);
      if (!botBlock) return { tabId: id, url: entry.url, title: entry.title, botBlock: null };
      const note = botBlockNote();
      noteForCall(note);
      this._record(id, botBlock.status >= 400 ? `The site answered with HTTP ${botBlock.status}; it may block automated browsers`
        : 'The site may block automated browsers', 'action');
      return { tabId: id, url: entry.url, title: entry.title, botBlock, note };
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
    // A navigate the agent asked for landed on a page that seems to block
    // automated browsers: the call's result gets the note.
    const onBotBlock = () => {
      if (this.background.get(id) === entry) noteForCall(botBlockNote());
    };
    if (typeof handle.on === 'function') {
      handle.on('navigated', onNavigated);
      handle.on('closed', onClosed);
      handle.on('bot-block', onBotBlock);
      entry.off = () => {
        handle.removeListener('navigated', onNavigated);
        handle.removeListener('closed', onClosed);
        handle.removeListener('bot-block', onBotBlock);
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

  /**
   * Ends a background tab: aborts its calls, answers its questions no, and
   * closes its page (unless `keepPage`: take-over closes it itself, after
   * reading its cookies). Reasons 'takeover' and 'moved' (bring_to_front,
   * `detail` naming the visible tab) record their own lines.
   */
  _endBackground(id, reason, detail = '', { keepPage = false } = {}) {
    const entry = this.background.get(id);
    if (!entry) return false;
    this.background.delete(id);
    if (entry.off) entry.off();
    const msg = reason === 'agent' ? 'The agent closed this background tab.'
      : reason === 'mode' ? 'Agent mode was turned off.'
        : reason === 'quit' ? 'Biclutch is quitting.'
          : reason === 'closed' ? (detail || 'The background tab was closed.')
            : reason === 'blocked' ? 'The background tab went to a page agents cannot use.'
              : reason === 'takeover' ? 'The person took over this background tab; it is now a tab they use.'
                : reason === 'moved' ? `This background tab moved to visible tab ${detail}; use tabId ${detail}.`
                  : 'The person stopped this background tab.';
    // release_tab, Stop, take-over and bring_to_front record their own lines.
    if (!['agent', 'person', 'takeover', 'moved'].includes(reason)) {
      this._record(id, `Access ended: ${msg.charAt(0).toLowerCase()}${msg.slice(1).replace(/\.$/, '')}`, 'access');
    }
    entry.controller.abort(new Error(msg));
    this._cancelApprovals(id);
    const engine = this._engine;
    if (!keepPage && engine && !closedOf(entry.handle)) engine.driver.closeTab(entry.handle).catch(() => { });
    this._armIdleStop();
    return true;
  }

  /** Stop (the chrome's and the pages' Stop button): closes the background tab. True when there was one. */
  stopBackground(tabId) {
    const id = Number(tabId);
    if (!Number.isInteger(id) || !this.background.has(id)) return false;
    return this.takeBack(id, 'person');
  }

  // ---------- take over ----------

  /**
   * A normal window for a tab the person takes over: `win` unless it is
   * private or gone, else the focused normal window, else any, else a new one.
   */
  _normalWindow(win) {
    const wm = this.ctx.wm;
    if (win && !win.incognito && wm.windows.includes(win)) return win;
    const focused = typeof wm.focused === 'function' ? wm.focused() : null;
    if (focused && !focused.incognito) return focused;
    return wm.windows.find((w) => !w.incognito) || wm.create({});
  }

  /**
   * Take over (the agent bar, the background tabs menu, biclutch://activity):
   * the person takes tab `tabId` from the agent.
   * - A visible tab (shared or agent): agent access ends, its calls stop, and
   *   it stays the person's tab, shown in its window.
   * - A background tab: the agent's calls on it stop, that site's cookies
   *   are copied from the engine into Biclutch's default session (that
   *   registrable domain only; never a private window's session), a visible
   *   tab opens at its address in `win` (a normal window, never a private
   *   one) and is shown, and the background page closes.
   * Shows "This tab is yours now". Resolves { ok: true, tabId } (the visible
   * tab), or { ok: false, error } after a toast saying why; never rejects.
   */
  async takeOver(win, tabId) {
    const id = Number(tabId);
    try {
      if (!Number.isInteger(id)) throw new Error('There is no such tab.');
      if (this.background.has(id)) {
        const moved = await this._toVisible(id, win, { keepAccess: false });
        return { ok: true, tabId: moved.tabId };
      }
      return { ok: true, tabId: this._takeOverVisible(id) };
    } catch (err) {
      const error = (err && err.message) || 'The tab could not be taken over.';
      if (win && typeof win.sendChrome === 'function') win.sendChrome('toast', { text: error });
      return { ok: false, error };
    }
  }

  _takeOverVisible(id) {
    const found = this.findTab(id);
    if (!found || !this.access.has(id)) throw new Error('Your agent is not using this tab.');
    this._record(id, 'You took over this tab', 'access');
    this._end(id, 'takeover');
    const tabs = found.win.tabs;
    if (tabs && typeof tabs.activate === 'function' && (!tabs.active || tabs.active.id !== id)) tabs.activate(id);
    found.win.sendChrome('toast', { text: 'This tab is yours now' });
    this.broadcast();
    return id;
  }

  /**
   * bring_to_front: background tab `tabId` becomes a visible tab that the
   * agent keeps using (access 'agent'), opened and shown in the focused
   * normal window, with the site's cookies copied back as for takeOver. The
   * background id stops working: calls still running on it are stopped with
   * an error naming the new tabId. Resolves { tabId, url, title } (tabId: the
   * visible tab's) once the new tab's first page has committed (or after
   * COMMIT_WAIT_MS); the page may still be loading. Throws readable errors.
   */
  async promote(tabId) {
    if (this.settings.mode !== 'agents') throw new Error('Agent mode is off in Biclutch.');
    const id = Number(tabId);
    if (!Number.isInteger(id) || !this.background.has(id)) {
      throw new Error(`There is no background tab ${tabId}. Call list_tabs.`);
    }
    return this._toVisible(id, null, { keepAccess: true });
  }

  /**
   * bring_to_front for a visible tab: tab `tabId`, which the agent can use,
   * becomes the active tab of its window, so the person can watch and
   * screenshots work, and a toast says why. Only the tab strip changes: the
   * window is neither raised nor focused, so the person's typing never lands
   * in a page the agent reads because the agent asked. A background tab goes
   * through promote(). Resolves { tabId, url, title }; throws readable errors.
   */
  async bringToFront(tabId) {
    const id = Number(tabId);
    if (this.background.has(id)) return this.promote(id);
    const target = this.requireTab(id);
    if (target.kind !== 'tab') return this.promote(id);
    const { win, tab } = target;
    const tabs = win.tabs;
    if (tabs && typeof tabs.activate === 'function' && (!tabs.active || tabs.active.id !== id)) tabs.activate(id);
    win.sendChrome('toast', { text: 'Your agent brought this tab to the front' });
    this.broadcast();
    let title = '';
    try { title = tab.wc && typeof tab.wc.getTitle === 'function' ? String(tab.wc.getTitle() || '') : ''; } catch { /* closing */ }
    return { tabId: id, url: tab.currentUrl(), title };
  }

  /** takeOver and promote for background tab `id`. */
  async _toVisible(id, win, { keepAccess }) {
    const entry = this.background.get(id);
    const handle = entry.handle;
    if (closedOf(handle)) {
      const why = String(handle.closedReason || 'The background tab was closed.');
      this._endBackground(id, 'closed', why);
      this.broadcast();
      throw new Error(`Background tab ${id} is gone: ${why.charAt(0).toLowerCase()}${why.slice(1)}`);
    }
    const url = urlOfHandle(handle) || entry.url;
    // The person may take over any web page; the agent keeps only one it may use.
    const check = policy.checkAgentUrl(url, keepAccess ? this.blockedHosts() : []);
    if (!check.ok) throw new Error(keepAccess ? check.reason : 'This background tab is not showing a web page.');
    const title = titleOfHandle(handle) || entry.title;
    if (!keepAccess) {
      // The person takes it now: the agent's calls stop first.
      this._record(id, 'You took over this background tab', 'access');
      this._endBackground(id, 'takeover', '', { keepPage: true });
      this.broadcast();
    }
    const target = this._normalWindow(win);
    let carried = true;
    try {
      await this._copyCookiesBack(handle, check.url);
    } catch {
      carried = false;
    }
    if (keepAccess && this.background.get(id) !== entry) {
      throw new Error(`Background tab ${id} was stopped before it could be brought to the front.`);
    }
    const tab = target.tabs.create(check.url);
    if (keepAccess) {
      this._grant(tab, 'agent');
      this._record(tab.id, `Your agent brought background tab ${id} to the front`, 'access');
      this._endBackground(id, 'moved', String(tab.id), { keepPage: true });
      // Until its first page commits a new tab has no address, and a call on
      // it then would count as having left the site.
      await whenCommitted(tab, COMMIT_WAIT_MS);
    }
    const engine = this._engine;
    if (engine && !closedOf(handle)) await Promise.resolve(engine.driver.closeTab(handle)).catch(() => { });
    this._armIdleStop();
    target.sendChrome('toast', { text: keepAccess ? 'Your agent brought a background tab here' : 'This tab is yours now' });
    if (!carried) target.sendChrome('toast', { text: 'The sign-in could not be brought over from the background tab.' });
    this.broadcast();
    return { tabId: tab.id, url: check.url, title };
  }

  /**
   * Copies the engine tab's cookies for `url`'s site (that registrable domain
   * only) into Biclutch's default session, never a private window's.
   */
  async _copyCookiesBack(handle, url) {
    const session = this.ctx.defaultSession;
    const driver = this._engine && this._engine.driver;
    if (!session || !driver || typeof driver.getCookies !== 'function') return { copied: 0, failed: 0 };
    const cookies = await driver.getCookies(handle);
    const { copyCookiesBack } = require('./background/session-transfer');
    return copyCookiesBack(session, cookies, url);
  }

  /**
   * The background tabs for agent:state and pages:agent-background:
   * [{ tabId, url, title, busy, last, pending: { id, text, kind, site } | null }].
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
        pending: ask ? { id: ask.id, text: ask.text, kind: ask.kind, site: ask.site } : null,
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
    // main.js calls this when Biclutch quits: the server is going away with
    // it, so the stdio bridge must stop sending it the token now.
    if (reason === 'quit') this._removeServerFile();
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
   * it (pending: { id, tabId, text, kind, site, released? } | null); `pending` at the top is the one
   * for `win`'s tabs, its active tab's first (null without `win`).
   * `tabs` has the tabs the agent can use, and two more kinds, for the agent
   * bar only (they give the agent nothing: accessOf, requireTab and
   * listAccessible still say no):
   * - a tab the agent holds whose first page has not committed (URL ''), as
   *   after open_tab straight to a file or a target=_blank link to one, so a
   *   question about its download shows;
   * - a tab the agent gave back moments ago (or one a page it was using
   *   opened) with a question about a download (approval's released, or a
   *   question kept when it let go), with access: null, whatever page it
   *   shows now: the person answers it.
   * Never a tab in a private window, and a held tab only while it shows a
   * page agents may use or none yet (never an internal page or a blocked site).
   * `background` lists the background tabs (backgroundList()), the same in
   * every window, each with its question: a background tab has no window, so
   * every window shows it, whatever tab is active.
   */
  statePayload(win) {
    const tabs = {};
    const now = Date.now();
    let pending = null;
    const active = win && win.tabs ? win.tabs.active : null;
    const add = (id, found, item) => {
      tabs[id] = item;
      const ask = item.pending;
      if (ask && win && found.win === win && (!pending || (active && active.id === id))) pending = ask;
    };
    for (const [id, entry] of this.access) {
      const found = this.findTab(id);
      if (!found || !this._shownInBar(found.tab, found.win)) continue;
      add(id, found, { access: entry.access, busy: now - entry.lastAt < BUSY_MS, last: entry.last, pending: this.pendingApproval(id) });
    }
    for (const id of this._approvals.keys()) {
      if (tabs[id] || this.access.has(id) || this.background.has(id)) continue;
      const ask = this.pendingApproval(id);
      const found = ask && ask.released ? this.findTab(id) : null;
      if (!found || !found.win || found.win.incognito || this.settings.mode !== 'agents') continue;
      add(id, found, { access: null, busy: false, last: '', pending: ask });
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
  BACKGROUND_ID_BASE, BACKGROUND_IDLE_MS, ENGINE_MISSING, APPROVAL_KINDS, APPROVAL_TEXT_MAX, APPROVAL_FULL_TEXT_MAX,
  SERVER_FILE, showUnsafe, siteOfQuestion,
};
