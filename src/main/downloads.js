'use strict';

// Download manager: tracks Chromium-native downloads and Biclutch's own
// multi-connection Turbo downloads in one records list.
//
// A download that starts in a tab the agent holds waits, paused, for the
// person: "Your agent wants to download ..." in the tab's agent bar, asked
// even when "Ask before risky actions" is off. The agent holds a tab from the
// moment it is handed over or opened for it, before its first page commits
// (open_tab straight to a file, a target=_blank link to one). Until the person
// allows it the file is saved under a holding name (<name>.biclutch-pending)
// and only takes its real name once allowed and complete; a refused one is
// cancelled and its file deleted. No answer in time counts as no.
// A download that starts in a tab the agent let go of in the last minute (it
// gave the tab back, or the tab left the site, before the server answered
// its click), or in a tab a page it was using opened at an address agents
// may not use, may still be the agent's: the bridge says so
// (agents.agentCaused). It waits the same way, asked in that tab's agent bar
// as one that started after the agent let go (or in a tab such a page
// opened). Its record says it may be the agent's (maybeAgent) but is not
// listed as the agent's (byAgent: false): the agent no longer holds the tab,
// and it may be the person's own. When the tab has closed, or in "Just
// browse", there is nowhere to ask, and it is not saved. A question already
// showing when the agent lets go stays (the bridge keeps it). Background
// tabs live in the Obscura engine, not in a Chromium session, so their
// downloads never reach this module.
// When the frame that started a download is gone by the time the server
// answers (the page moved on, the frame was removed, the tab closed),
// Electron names no tab. The tab is then the one that asked for that
// address (each session's requests are noted as they are sent); when none
// is known and an agent could have caused it, it is not saved.
// Downloads in a private window are never written to downloads.json: they
// are kept in memory, given only to that window's session (list, action,
// clearFinished and summary with { session }), and dropped when the window
// closes. The downloads page (ipc.js) and each window's toolbar badge
// (main.js, windows.js) pass their own session, so only that window shows
// them; summary() with no session counts every private window's.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { app, shell } = require('electron');
const { TurboDownload, isWebUrl } = require('./turbo');

const RECORD_CAP = 200;
const PENDING_SUFFIX = '.biclutch-pending';
// States that are not finished: kept by the cap and by "Clear finished".
const ACTIVE_STATES = new Set(['running', 'progressing', 'paused', 'approval']);
// How long markPersonDownload covers the next download from a tab.
const PERSON_MARK_MS = 5000;
// Requests that may turn into a download, noted per address with the tab
// that sent them (for a download whose frame is gone): how long, and how many
// addresses at most.
const REQUEST_TYPES = new Set(['mainFrame', 'subFrame', 'other']);
const REQUEST_MS = 10 * 60 * 1000;
const REQUEST_CAP = 2000;

// Files that run code when opened (Windows, macOS, Linux; after Chromium's
// download_file_types list). The downloads page warns before opening one;
// opening goes through 'open-anyway' only after that warning.
const DANGEROUS_EXTENSIONS = new Set([
  // Windows programs, installers and shortcuts
  'exe', 'com', 'scr', 'pif', 'cpl', 'msi', 'msix', 'msixbundle', 'msp', 'mst', 'appx', 'appxbundle',
  'application', 'appref-ms', 'gadget', 'xbap', 'vsto', 'xll', 'dll', 'ocx', 'sys', 'drv', 'lnk', 'url',
  'scf', 'website', 'inf', 'ins', 'isp', 'reg', 'rdp', 'msc', 'chm', 'hlp', 'settingcontent-ms',
  'library-ms', 'search-ms', 'searchconnector-ms', 'theme', 'themepack', 'diagcab', 'diagcfg', 'diagpkg',
  'iso', 'img', 'vhd', 'vhdx',
  // Windows scripts
  'bat', 'cmd', 'ps1', 'ps1xml', 'ps2', 'ps2xml', 'psc1', 'psc2', 'psd1', 'psm1', 'msh', 'msh1', 'msh2',
  'mshxml', 'msh1xml', 'msh2xml', 'vb', 'vbs', 'vbe', 'js', 'jse', 'ws', 'wsf', 'wsh', 'wsc', 'sct', 'shb',
  'shs', 'hta', 'jar', 'jnlp',
  // macOS
  'app', 'command', 'terminal', 'tool', 'workflow', 'action', 'scpt', 'scptd', 'applescript', 'osax',
  'webloc', 'fileloc', 'inetloc', 'prefpane', 'kext', 'dmg', 'pkg', 'mpkg', 'sparsebundle', 'sparseimage',
  'cdr', 'smi',
  // Linux and scripts anywhere
  'sh', 'bash', 'csh', 'ksh', 'zsh', 'run', 'bin', 'appimage', 'deb', 'rpm', 'snap', 'flatpakref',
  'flatpakrepo', 'desktop', 'apk', 'py', 'pyw', 'pyz', 'pyzw', 'pyc', 'pyo', 'pl', 'rb',
]);

// Characters that never belong in a file name: control characters and
// invisible format characters, the bidi overrides among them (U+202E makes
// "invoice\u202Efdp.exe" show as "invoiceexe.pdf").
const INVISIBLE_CHARS = /[\p{Cc}\p{Cf}\u2028\u2029]/gu;
// Names Windows keeps for devices, with or without an extension.
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\.|$)/i;
// Dots and spaces at either end: Windows drops trailing ones ("setup.exe."
// is saved as setup.exe), and a leading dot hides a file.
const EDGE_DOTS_SPACES = /^[\s.]+|[\s.]+$/gu;

/**
 * A safe file name: no path separators or characters Windows refuses, no
 * control, format or bidi characters, no dots or spaces at either end, no
 * Windows device name, at most 150 characters.
 */
function sanitizeFilename(name) {
  let clean = String(name || '').replace(INVISIBLE_CHARS, '').replace(/[/\\<>:"|?*]/g, '_').replace(EDGE_DOTS_SPACES, '');
  const chars = Array.from(clean);
  if (chars.length > 150) {
    // Shortened, a long name keeps its extension, so the warning still sees it.
    const ext = Array.from(path.extname(clean));
    clean = ext.length > 1 && ext.length <= 20
      ? chars.slice(0, 150 - ext.length).join('') + ext.join('')
      : chars.slice(0, 150).join('');
    clean = clean.replace(EDGE_DOTS_SPACES, '');
  }
  if (WINDOWS_RESERVED.test(clean)) clean = '_' + clean;
  return clean || 'download';
}

/** A free path in `dir` for `name`: no file, Turbo part file or holding file has it. */
function dedupePath(dir, name) {
  const taken = (f) => fs.existsSync(f) || fs.existsSync(f + '.biclutchdl') || fs.existsSync(f + PENDING_SUFFIX);
  let file = path.join(dir, name);
  if (!taken(file)) return file;
  const ext = path.extname(name);
  const base = name.slice(0, name.length - ext.length);
  for (let i = 1; i < 1000; i++) {
    file = path.join(dir, `${base} (${i})${ext}`);
    if (!taken(file)) return file;
  }
  return path.join(dir, `${base}-${Date.now()}${ext}`);
}

/**
 * True for a file name whose type runs code when opened (exe, sh, AppImage,
 * ...), judged by the name as the system would see it: without invisible
 * characters, and without the dots and spaces Windows drops at its end.
 */
function isDangerousFile(name) {
  const clean = String(name || '').replace(INVISIBLE_CHARS, '').replace(/[\s.]+$/u, '');
  const ext = path.extname(clean).slice(1).toLowerCase();
  return !!ext && DANGEROUS_EXTENSIONS.has(ext);
}

/**
 * True for a private window's session: an in-memory one (Electron's
 * isPersistent() is false). Test doubles without isPersistent are not;
 * a session that can't answer is (nothing of it is saved).
 */
function isPrivateSession(ses) {
  if (!ses || typeof ses.isPersistent !== 'function') return false;
  try { return ses.isPersistent() === false; } catch { return true; }
}

/**
 * fetch through `ses` (Chromium's network stack, with its cookies), or null.
 * Biclutch's own scheme handlers (biclutch:, the ad blocker's stand-ins) are
 * skipped, so not even a redirect reaches an internal page; Chromium itself
 * refuses redirects to file:. (session.fetch gives no final URL to check.)
 */
function sessionFetch(ses) {
  if (!ses || typeof ses.fetch !== 'function') return null;
  return (input, init = {}) => ses.fetch(input, { ...init, credentials: 'include', bypassCustomProtocolHandlers: true });
}

/** The default session, when running in Electron. */
function defaultSession() {
  try {
    const electron = require('electron');
    return (electron && electron.session && electron.session.defaultSession) || null;
  } catch {
    return null;
  }
}

/** "1.2 MB", or "unknown size" when the server didn't say. */
function formatSize(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return 'unknown size';
  const units = ['bytes', 'KB', 'MB', 'GB', 'TB'];
  let v = n;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return i === 0 ? `${n} bytes` : `${v < 10 ? v.toFixed(1) : Math.round(v)} ${units[i]}`;
}

/** Where a file comes from, for the question: the origin of its URL, else of the tab's page. */
function sourceOrigin(url, pageUrl) {
  for (const u of [url, pageUrl]) {
    try {
      const origin = new URL(u).origin;
      if (origin && origin !== 'null') return origin;
    } catch { /* not a URL */ }
  }
  return 'this page';
}

/** A URL fit for a Zone.Identifier line: no credentials, no line breaks. */
function zoneUrl(url) {
  try {
    const u = new URL(url);
    if (!/^(https?|ftp):$/.test(u.protocol)) return 'about:internet';
    u.username = '';
    u.password = '';
    return u.href.replace(/[\r\n]/g, '');
  } catch {
    return 'about:internet';
  }
}

class DownloadManager {
  /**
   * `ctx` gives the agent bridge (ctx.agents) and the windows (ctx.wm),
   * looked up when a download starts since both are made later. Tests pass
   * fakes. `platform` and `execFile` are for tests.
   */
  constructor(recordsStore, settingsStore, ctx = {}, { platform = process.platform, execFile = null } = {}) {
    this.records = recordsStore;
    this.settings = settingsStore;
    this.ctx = ctx || {};
    this.platform = platform;
    this._execFile = execFile;
    this.live = new Map(); // id -> { item, gate? } | { turbo, ses }
    this._personUrls = new Map(); // webContents id -> { url, until }: see markPersonDownload
    // Private windows' downloads: in memory only, never in recordsStore.
    this._private = [];
    this._sessionOf = new WeakMap(); // private record -> its session
    // address -> [{ id, at }]: tabs that sent a request that may become a download.
    this._requests = new Map();
    this.onChange = null;
    this._notifyTimer = null;
    let maxId = 0;
    for (const r of this.records.get().items) maxId = Math.max(maxId, Number(r.id) || 0);
    this._nextId = maxId + 1;
    // Anything still marked in-flight from a previous run is stale.
    for (const r of this.records.get().items) {
      if (r.state === 'running' || r.state === 'pending') r.state = r.kind === 'turbo' ? 'paused' : 'interrupted';
      if (r.state === 'approval') {
        // Biclutch closed before the person answered: the file was never allowed.
        if (r.hold) { try { fs.unlinkSync(r.hold); } catch { /* gone */ } }
        r.state = 'cancelled';
        r.error = 'Biclutch closed before you allowed it';
      }
    }
  }

  dir() {
    const custom = this.settings.get().downloadDir;
    return custom && fs.existsSync(custom) ? custom : app.getPath('downloads');
  }

  _notify() {
    if (this._notifyTimer) return;
    this._notifyTimer = setTimeout(() => {
      this._notifyTimer = null;
      this.records.save();
      if (this.onChange) this.onChange(this.summary());
    }, 250);
    if (this._notifyTimer.unref) this._notifyTimer.unref();
  }

  /**
   * The number of downloads under way (a count only, for the toolbar badge):
   * the saved ones plus the private ones of `session` when one is given,
   * else plus every private window's.
   */
  summary({ session = null } = {}) {
    const items = session ? this._items(session) : [...this.records.get().items, ...this._private];
    const active = items.filter((r) => r.state === 'running' || r.state === 'progressing' || r.state === 'approval').length;
    return { active };
  }

  /** The saved records, plus the private ones of `session` (a private window's) only. */
  _items(session) {
    const own = session ? this._private.filter((r) => this._sessionOf.get(r) === session) : [];
    return [...this.records.get().items, ...own];
  }

  /**
   * Newest first. `dangerous` marks files that run code when opened. A
   * private window's downloads are listed only when its session is given.
   */
  list({ session = null } = {}) {
    return this._items(session)
      .sort((a, b) => b.ts - a.ts)
      .map((r) => ({ ...r, dangerous: isDangerousFile(r.filename) }));
  }

  /** Adds a record: to downloads.json, or in memory only for a private window's session `privateSes`. */
  _addRecord(rec, privateSes = null) {
    if (privateSes) {
      this._private.push(rec);
      this._sessionOf.set(rec, privateSes);
      if (this._private.length > RECORD_CAP) {
        const removable = this._private.filter((r) => !ACTIVE_STATES.has(r.state));
        for (const r of removable.slice(0, this._private.length - RECORD_CAP)) this._private.splice(this._private.indexOf(r), 1);
      }
      this._notify();
      return rec;
    }
    const items = this.records.get().items;
    items.push(rec);
    if (items.length > RECORD_CAP) {
      const removable = items.filter((r) => !ACTIVE_STATES.has(r.state));
      for (const r of removable.slice(0, items.length - RECORD_CAP)) {
        items.splice(items.indexOf(r), 1);
      }
    }
    this._notify();
    return rec;
  }

  /** The record `id`: a saved one, or a private one of `session`. */
  _get(id, session = null) {
    return this._items(session).find((r) => String(r.id) === String(id));
  }

  /** The list holding `rec` (downloads.json's or the private one). */
  _listOf(rec) {
    return this._private.includes(rec) ? this._private : this.records.get().items;
  }

  /**
   * Who caused a download from `wc` (tab id `tabId`): null for the person, or
   * { win, tab, held } for the agent. held: true while the agent holds the
   * tab, so the person can be asked in its agent bar; false when the agent
   * let go of the tab moments ago, or a page it was using opened the tab
   * (agents.agentCaused); null when it could not be told (an error), which
   * counts as the agent's.
   * The agent's grant decides, not accessOf alone: before a tab's first page
   * commits its URL is '' and accessOf says null, and a navigation that turns
   * into a download never commits.
   */
  _agentTab(wc, tabId, candidates = []) {
    const { wm, agents } = this.ctx;
    if (!wm || !agents) return null;
    if (!wc) return this._agentTabByRequest(candidates);
    const canCause = typeof agents.agentCaused === 'function';
    if (typeof agents.accessOf !== 'function' && !canCause) return null;
    let found = null;
    try {
      found = wm.byTabWebContents(wc) || null;
      const id = found ? found.tab.id : tabId;
      const held = (found && typeof agents.accessOf === 'function' && !!agents.accessOf(found.tab, found.win))
        || (id != null && agents.access instanceof Map && agents.access.has(id));
      if (held) return { win: found ? found.win : null, tab: found ? found.tab : null, held: true };
      if (id != null && canCause && agents.agentCaused(id) === true) {
        return { win: found ? found.win : null, tab: found ? found.tab : null, held: false };
      }
      return null;
    } catch {
      // Fails closed: asked about (and answered no by a bridge that can't ask).
      return { win: found ? found.win : null, tab: found ? found.tab : null, held: null };
    }
  }

  /**
   * Who caused a download that came with no webContents (its frame was gone
   * when the server answered): judged by the tabs that asked for its
   * address (`candidates`, from _noteRequest), as _agentTab judges one tab;
   * any of them the agent's makes it the agent's. With no tab known, it is
   * the agent's, with nowhere to ask (gone: true), whenever an agent could
   * have caused it (_agentsMayAct). Errors count as the agent's.
   */
  _agentTabByRequest(candidates) {
    const { wm, agents } = this.ctx;
    const canCause = typeof agents.agentCaused === 'function';
    try {
      for (const id of candidates) {
        const found = wm.byTabWebContents({ id }) || null;
        const where = { win: found ? found.win : null, tab: found ? found.tab : null, tabId: id };
        const held = (found && typeof agents.accessOf === 'function' && !!agents.accessOf(found.tab, found.win))
          || (agents.access instanceof Map && agents.access.has(id));
        if (held) return { ...where, held: true };
        if (canCause && agents.agentCaused(id) === true) return { ...where, held: false };
      }
      if (candidates.length || !this._agentsMayAct()) return null;
      return { win: null, tab: null, tabId: null, held: false, gone: true };
    } catch {
      return { win: null, tab: null, tabId: candidates.length ? candidates[0] : null, held: null, gone: true };
    }
  }

  /**
   * True when an agent could have caused a download right now: agent mode is
   * on and the agent holds a tab, or let go of one in the last minute
   * (agents.anyAgentCaused). A bridge that can't say counts as yes.
   */
  _agentsMayAct() {
    const { agents } = this.ctx;
    if ((this.settings.get() || {}).mode !== 'agents') return false;
    if (agents.access instanceof Map && agents.access.size > 0) return true;
    if (typeof agents.anyAgentCaused === 'function') return agents.anyAgentCaused() !== false;
    return true;
  }

  /**
   * Watches `ses` for downloads. A private window's session (incognito, or
   * an in-memory session) keeps its downloads out of downloads.json. Also
   * notes which tab sends each request that may turn into a download.
   */
  attach(ses, { incognito = false } = {}) {
    const privateSes = incognito === true || isPrivateSession(ses) ? ses : null;
    ses.on('will-download', (event, item, wc) => this._start(item, wc, { privateSes }));
    const wr = ses.webRequest;
    if (wr && typeof wr.onSendHeaders === 'function') {
      // Electron keeps one listener per webRequest event and session: this
      // one is the download manager's.
      try { wr.onSendHeaders({ urls: ['http://*/*', 'https://*/*'] }, (details) => this._noteRequest(details)); } catch { /* none */ }
    }
  }

  /** Notes that tab `details.webContentsId` asked for `details.url` (see _requesters). */
  _noteRequest(details) {
    try {
      const id = details && details.webContentsId;
      const url = details && details.url;
      if (!Number.isInteger(id) || !url || !REQUEST_TYPES.has(details.resourceType)) return;
      const now = Date.now();
      const seen = (this._requests.get(url) || []).filter((r) => r.id !== id && now - r.at < REQUEST_MS);
      seen.push({ id, at: now });
      this._requests.delete(url); // newest last
      this._requests.set(url, seen);
      while (this._requests.size > REQUEST_CAP) this._requests.delete(this._requests.keys().next().value);
    } catch { /* not a request we can use */ }
  }

  /** The tabs that recently asked for `item`'s address (first and last of its chain). */
  _requesters(item) {
    let urls = [];
    try {
      const chain = typeof item.getURLChain === 'function' ? item.getURLChain() : [];
      urls = [Array.isArray(chain) && chain.length ? chain[0] : '', item.getURL()];
    } catch { return []; }
    const now = Date.now();
    const ids = [];
    for (const url of urls) {
      for (const r of this._requests.get(url) || []) {
        if (now - r.at < REQUEST_MS && !ids.includes(r.id)) ids.push(r.id);
      }
    }
    return ids;
  }

  /**
   * The person asked for this download themselves (a context-menu "Save
   * Image" calling wc.downloadURL), so it is not asked about even in a tab
   * an agent can use. Covers only the next download from `wc`, only when it
   * is of exactly `url`, and only within PERSON_MARK_MS: any other download
   * from that tab uses the mark up and is judged as usual, so an agent's
   * download cannot ride on it.
   */
  markPersonDownload(wc, url) {
    try { this._personUrls.set(wc.id, { url: String(url), until: Date.now() + PERSON_MARK_MS }); } catch { /* gone */ }
  }

  _isPersonDownload(wc, item) {
    let id;
    try { id = wc && wc.id; } catch { return false; }
    const mark = id != null && this._personUrls.get(id);
    if (!mark) return false;
    this._personUrls.delete(id);
    if (!mark.url || !(mark.until >= Date.now())) return false;
    // The URL asked for: the first of its chain (getURL gives the last, after redirects).
    let urls = [];
    try {
      const chain = typeof item.getURLChain === 'function' ? item.getURLChain() : null;
      urls = [Array.isArray(chain) && chain.length ? chain[0] : '', item.getURL()];
    } catch { return false; }
    return urls.includes(mark.url);
  }

  _start(item, wc, { privateSes = null } = {}) {
    const id = this._nextId++;
    const name = sanitizeFilename(item.getFilename());
    const file = dedupePath(this.dir(), name);
    let tabId = null;
    // A closed tab's id still names it, for agents.agentCaused.
    try { if (wc && Number.isInteger(wc.id)) tabId = wc.id; } catch { /* gone */ }
    // No webContents: the frame that started it is gone. The tabs that asked
    // for its address stand in for it.
    const candidates = wc ? [] : this._requesters(item);
    const agentTab = this._isPersonDownload(wc, item) ? null : this._agentTab(wc, tabId, candidates);
    if (tabId == null) tabId = agentTab && agentTab.tabId != null ? agentTab.tabId : (candidates.length ? candidates[0] : null);
    const hold = agentTab ? file + PENDING_SUFFIX : null;
    item.setSavePath(hold || file);
    // Paused before any data is read; it stays paused until the person allows it.
    if (agentTab) { try { item.pause(); } catch { /* finished already */ } }
    const rec = this._addRecord({
      id,
      kind: 'native',
      url: item.getURL(),
      filename: path.basename(file),
      path: file,
      size: item.getTotalBytes(),
      received: 0,
      state: agentTab ? 'approval' : 'running',
      speed: 0,
      ts: Date.now(),
      tabId,
      // The agent's (list_downloads shows it to the agent) only while the
      // agent holds the tab, or when that can't be told.
      byAgent: !!agentTab && agentTab.held !== false,
      // Started in the minute after the agent let go of the tab, or in a tab
      // a page it was using opened: perhaps its click, perhaps the person's
      // own. Asked about, but never listed to the agent.
      ...(agentTab && agentTab.held === false ? { maybeAgent: true } : {}),
      ...(hold ? { hold } : {}),
    }, privateSes);
    // gate: the person's answer for an agent's download. `asking` takes the
    // question out of the agent bar once there is nothing left to answer;
    // `finished` is how the download ended (interrupted, cancelled) before
    // the answer.
    const gate = agentTab
      ? { decided: false, allowed: false, completed: false, cancelled: false, finished: '', asking: new AbortController() }
      : null;
    this.live.set(String(id), { item, gate });
    let lastBytes = 0;
    let lastTime = Date.now();
    item.on('updated', (e, state) => {
      rec.received = item.getReceivedBytes();
      rec.size = item.getTotalBytes() || rec.size;
      const now = Date.now();
      if (now - lastTime > 500) {
        rec.speed = Math.round(((rec.received - lastBytes) / (now - lastTime)) * 1000);
        lastBytes = rec.received; lastTime = now;
      }
      if (gate && !gate.decided) rec.state = 'approval';
      else rec.state = state === 'interrupted' ? 'interrupted' : (item.isPaused() ? 'paused' : 'running');
      this._notify();
    });
    item.on('done', (e, state) => {
      rec.received = item.getReceivedBytes();
      rec.speed = 0;
      if (gate && state === 'completed' && !gate.cancelled) {
        gate.completed = true;
        // Finished before the person answered: it keeps its holding name.
        if (!gate.decided) {
          rec.state = 'approval';
          this._notify();
          return;
        }
        if (gate.allowed) this._finishAllowed(rec);
        else this._discard(rec);
      } else if (gate && state === 'completed') {
        this._discard(rec);
      } else if (gate && !gate.decided) {
        // Ended before the person answered (a failed connection, or cancelled
        // on the downloads page): nothing is left to allow, and its partial
        // file was never allowed.
        gate.finished = state;
        rec.state = state;
        if (state === 'interrupted' && !rec.error) rec.error = 'It failed before you answered';
        this._removeHold(rec);
        delete rec.hold;
        gate.asking.abort();
      } else {
        rec.state = state === 'completed' ? 'done' : state; // cancelled | interrupted
        if (rec.state === 'done') this._quarantine(rec, { native: true });
      }
      this.live.delete(String(id));
      this._notify();
    });
    if (agentTab) this._ask(rec, item, gate, agentTab);
    return rec;
  }

  /**
   * The person's answer: { allow, reason } from agents.approval, or from the
   * older requestApproval (true or false). Anything but allow === true is no.
   */
  async _approval(tabId, text, opts) {
    const agents = this.ctx.agents;
    try {
      if (typeof agents.approval === 'function') {
        const out = await agents.approval(tabId, text, opts);
        return { allow: !!out && out.allow === true, reason: (out && out.reason) || '' };
      }
      const yes = (await agents.requestApproval(tabId, text, opts)) === true;
      return { allow: yes, reason: yes ? 'allowed' : 'denied' };
    } catch {
      return { allow: false, reason: 'error' };
    }
  }

  /** Why a download the person was (or couldn't be) asked about was not saved. */
  _notSaved(reason, released) {
    if (reason === 'gone') {
      return 'Not saved: it may have come from your agent, and the page that started it is gone, so you couldn’t be asked. Start it again if you want it.';
    }
    if (reason === 'denied') return 'You didn’t allow this download';
    if (reason === 'timeout') return 'Not saved: no answer in time';
    if (reason === 'too-long') return 'Not saved: its name is too long to show in a question';
    if (released) {
      const why = (this.settings.get() || {}).mode !== 'agents' ? 'agent mode is off' : 'its tab closed';
      return `Not saved: it may have come from your agent, and ${why}, so you couldn’t be asked. Start it again if you want it.`;
    }
    if (reason === 'stopped') return 'Not saved: it was cancelled before you answered. Start it again if you want it.';
    return 'Not saved: you couldn’t be asked about it. Start it again if you want it.';
  }

  /**
   * Asks the person about an agent's download, then resumes or cancels it.
   * One that started in a tab the agent let go of moments ago, or one a
   * page it was using opened (held: false), is asked about in that tab's
   * agent bar as such (released: true); when the tab has closed there is
   * nowhere to ask, and it is cancelled without asking: saving it unasked
   * would skip the person's say.
   */
  async _ask(rec, item, gate, { tab, held, gone = false }) {
    let allow = false;
    let reason = 'stopped';
    const released = held === false;
    if (!gone && (!released || tab)) {
      let pageUrl = '';
      try { pageUrl = tab ? tab.currentUrl() : ''; } catch { /* closing */ }
      let finalUrl = rec.url;
      try {
        const chain = item.getURLChain();
        if (Array.isArray(chain) && chain.length) finalUrl = chain[chain.length - 1];
      } catch { /* not available */ }
      const text = `download "${rec.filename}" (${formatSize(item.getTotalBytes())}) from ${sourceOrigin(finalUrl, pageUrl)}`;
      ({ allow, reason } = await this._approval(rec.tabId, text, {
        always: true, kind: 'download', signal: gate.asking.signal, ...(released ? { released: true } : {}),
      }));
    }
    gate.decided = true;
    gate.allowed = allow && !gate.cancelled && !gate.finished;
    if (gate.cancelled) return; // the person cancelled it on the downloads page
    if (gate.finished) {
      // It ended (failed) while the question showed: it keeps that state,
      // and an Allow has nothing left to resume.
      this._notify();
      return;
    }
    if (gate.allowed) {
      if (gate.completed) {
        this._finishAllowed(rec);
        this.live.delete(String(rec.id));
      } else {
        rec.state = 'running';
        try { item.resume(); } catch { /* gone */ }
      }
    } else {
      rec.error = gone && !tab ? this._notSaved('gone') : this._notSaved(reason, released);
      if (gate.completed) {
        this._discard(rec);
        this.live.delete(String(rec.id));
      } else {
        rec.state = 'cancelled';
        try { item.cancel(); } catch { /* gone */ }
        this._removeHold(rec);
      }
    }
    this._notify();
  }

  _removeHold(rec) {
    if (rec.hold) { try { fs.unlinkSync(rec.hold); } catch { /* gone */ } }
  }

  /** An allowed, complete agent download takes its real name. */
  _finishAllowed(rec) {
    try {
      // The name picked at the start is still this download's unless another
      // file took it meanwhile (its own holding file doesn't count).
      const own = rec.path;
      const free = !fs.existsSync(own) && !fs.existsSync(own + '.biclutchdl')
        && (rec.hold === own + PENDING_SUFFIX || !fs.existsSync(own + PENDING_SUFFIX));
      const final = free ? own : dedupePath(path.dirname(own), rec.filename);
      fs.renameSync(rec.hold, final);
      rec.path = final;
      rec.filename = path.basename(final);
      delete rec.hold;
      rec.state = 'done';
      this._quarantine(rec, { native: true });
    } catch (err) {
      rec.state = 'interrupted';
      rec.error = `Couldn't save the file: ${err.message}`;
    }
  }

  /** A refused or cancelled agent download: its file is deleted. */
  _discard(rec) {
    this._removeHold(rec);
    delete rec.hold;
    rec.state = 'cancelled';
  }

  /**
   * Marks a finished download as coming from the internet, as browsers do.
   * Windows: Chromium itself writes the Zone.Identifier stream for native
   * downloads (no quarantine service is wired up in Electron, so it falls
   * back to writing it directly); Turbo downloads bypass Chromium, so it is
   * written here. macOS: Electron sets no quarantine attribute on either
   * kind, so com.apple.quarantine is added here for both. Best effort.
   */
  _quarantine(rec, { native = false } = {}) {
    try {
      if (this.platform === 'win32' && !native) {
        fs.writeFileSync(`${rec.path}:Zone.Identifier`, `[ZoneTransfer]\r\nZoneId=3\r\nHostUrl=${zoneUrl(rec.url)}\r\n`);
      } else if (this.platform === 'darwin') {
        const run = this._execFile || require('child_process').execFile;
        const value = `0081;${Math.floor(Date.now() / 1000).toString(16)};Biclutch;${crypto.randomUUID().toUpperCase()}`;
        run('/usr/bin/xattr', ['-w', 'com.apple.quarantine', value, rec.path], () => { });
      }
    } catch { /* not NTFS, or xattr missing: the file is kept as it is */ }
  }

  /**
   * A Turbo download of web address `url`, from the person's own page menu
   * in a tab on session `ses` (`wc` its page). Its requests go through `ses`
   * (session.fetch): Secure DNS, the proxy and the session's cookies, as for
   * the page. Without a session that can fetch, the download takes the normal
   * path (wc.downloadURL) instead. A private window's (incognito, or an
   * in-memory session) is kept out of downloads.json. Returns its record, or
   * null.
   */
  async startTurbo(url, ses, { wc = null, incognito = false } = {}) {
    if (!isWebUrl(url)) return null;
    if (!sessionFetch(ses)) {
      if (wc && typeof wc.downloadURL === 'function') {
        try {
          this.markPersonDownload(wc, url);
          wc.downloadURL(url);
        } catch { /* gone */ }
      }
      return null;
    }

    const nameFromUrl = (() => {
      try { return decodeURIComponent(path.basename(new URL(url).pathname)) || 'download'; }
      catch { return 'download'; }
    })();
    const file = dedupePath(this.dir(), sanitizeFilename(nameFromUrl));

    const id = this._nextId++;
    // Turbo downloads start only from the person's own context menu.
    const rec = this._addRecord({
      id, kind: 'turbo', url, filename: path.basename(file), path: file,
      size: 0, received: 0, state: 'running', speed: 0, ts: Date.now(), segments: 0,
      tabId: null, byAgent: false,
    }, incognito === true || isPrivateSession(ses) ? ses : null);
    this._runTurbo(rec, ses);
    return rec;
  }

  /**
   * Runs (or resumes) a Turbo download through session `ses`; the default
   * session for one resumed after a restart (private ones are never kept
   * that long). With no session to fetch through it fails, rather than
   * going around the browser's network stack.
   */
  _runTurbo(rec, ses) {
    const via = ses || defaultSession();
    const fetchVia = sessionFetch(via);
    if (!fetchVia) {
      rec.state = 'interrupted';
      rec.error = 'Couldn’t resume this download. Start it again.';
      rec.speed = 0;
      this._notify();
      return null;
    }
    let ua = 'Biclutch';
    try { if (typeof via.getUserAgent === 'function') ua = via.getUserAgent() || ua; } catch { /* default */ }
    const turbo = new TurboDownload(rec.url, rec.path, {
      headers: { 'User-Agent': ua },
      segments: this.settings.get().turboSegments,
      fetch: fetchVia,
    });
    this.live.set(String(rec.id), { turbo, ses: via });
    turbo.on('progress', (p) => {
      rec.received = p.received; rec.size = p.size || rec.size; rec.speed = p.speed;
      rec.segments = turbo.segments.length;
      this._notify();
    });
    turbo.on('done', () => {
      rec.state = 'done'; rec.speed = 0; this.live.delete(String(rec.id));
      this._quarantine(rec, { native: false });
      this._notify();
    });
    turbo.on('paused', () => { rec.state = 'paused'; rec.speed = 0; this._notify(); });
    turbo.on('cancelled', () => { rec.state = 'cancelled'; rec.speed = 0; this.live.delete(String(rec.id)); this._notify(); });
    turbo.on('error', (err) => { rec.state = 'interrupted'; rec.error = err.message; rec.speed = 0; this._notify(); });
    rec.state = 'running';
    this._notify();
    turbo.start();
    return turbo;
  }

  /**
   * An action from the downloads page. 'open' on a file that runs code
   * resolves 'confirm' without opening it; the page warns and then sends
   * 'open-anyway'. A download waiting for the person's answer can only be
   * cancelled.
   */
  async action(id, act, { session = null } = {}) {
    const rec = this._get(id, session);
    if (!rec) return false;
    const live = this.live.get(String(id));
    const gate = live && live.gate;
    const waiting = rec.state === 'approval' || !!(gate && !gate.decided);
    if (waiting && act !== 'cancel' && act !== 'show') return false;
    switch (act) {
      case 'pause':
        if (live?.item) live.item.pause();
        else if (live?.turbo) await live.turbo.pause();
        return true;
      case 'resume':
        if (live?.item && live.item.canResume()) live.item.resume();
        else if (live?.turbo) { /* running already */ }
        else if (rec.kind === 'turbo' && (rec.state === 'paused' || rec.state === 'interrupted')) {
          this._runTurbo(rec, live?.ses || null);
        }
        return true;
      case 'cancel':
        if (gate && !gate.decided) {
          gate.cancelled = true;
          rec.state = 'cancelled';
          gate.asking.abort(); // the question leaves the agent bar
          if (gate.completed) {
            this._discard(rec);
            this.live.delete(String(id));
          } else {
            try { live.item.cancel(); } catch { /* gone */ }
            this._removeHold(rec);
          }
        } else if (live?.item) live.item.cancel();
        else if (live?.turbo) await live.turbo.cancel();
        else if (rec.state === 'paused') {
          try { fs.unlinkSync(rec.path); } catch { /* gone */ }
          try { fs.unlinkSync(rec.path + '.biclutchdl'); } catch { /* gone */ }
          rec.state = 'cancelled';
        }
        this._notify();
        return true;
      case 'open':
        if (rec.state !== 'done') return true;
        if (isDangerousFile(rec.filename)) return 'confirm';
        shell.openPath(rec.path);
        return true;
      case 'open-anyway':
        if (rec.state === 'done') shell.openPath(rec.path);
        return true;
      case 'show':
        shell.showItemInFolder(rec.state === 'approval' && rec.hold ? rec.hold : rec.path);
        return true;
      case 'remove': {
        const items = this._listOf(rec);
        const idx = items.indexOf(rec);
        if (idx >= 0 && !['running', 'progressing'].includes(rec.state)) { items.splice(idx, 1); this._notify(); }
        return true;
      }
      default:
        return false;
    }
  }

  /** Agent-caused downloads, newest first, for the list_downloads tool (never a private window's). */
  agentList(tabId) {
    const id = tabId == null ? null : Number(tabId);
    return this.list().filter((r) => r.byAgent && (id == null || r.tabId === id));
  }

  /** "Clear finished": the saved records, and the private ones of `session` only. */
  clearFinished({ session = null } = {}) {
    const lists = [this.records.get().items, session ? this._private : null];
    for (const items of lists) {
      if (!items) continue;
      for (let i = items.length - 1; i >= 0; i--) {
        const r = items[i];
        if (items === this._private && this._sessionOf.get(r) !== session) continue;
        if (!ACTIVE_STATES.has(r.state)) items.splice(i, 1);
      }
    }
    this._notify();
  }

  /**
   * A private window closed: its downloads leave the list, and those still
   * under way are cancelled (they can no longer be seen or stopped). Files
   * already finished stay in the downloads folder.
   */
  forgetSession(ses) {
    if (!ses) return;
    for (let i = this._private.length - 1; i >= 0; i--) {
      const rec = this._private[i];
      if (this._sessionOf.get(rec) !== ses) continue;
      const live = this.live.get(String(rec.id));
      if (live) {
        try {
          if (live.item) {
            if (live.gate) live.gate.cancelled = true;
            live.item.cancel();
          } else if (live.turbo) live.turbo.cancel();
        } catch { /* finished */ }
        this.live.delete(String(rec.id));
      }
      this._private.splice(i, 1);
    }
    this._notify();
  }

  flush() { this.records.flush(); }
}

module.exports = {
  DownloadManager, sanitizeFilename, dedupePath, isDangerousFile, formatSize, sourceOrigin, zoneUrl,
  DANGEROUS_EXTENSIONS, PENDING_SUFFIX, PERSON_MARK_MS, isPrivateSession,
};
