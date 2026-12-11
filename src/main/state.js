'use strict';

// Persistent app state: settings, bookmarks, history, downloads, session.
// No Electron imports — the base directory is injected so these are unit-testable.

const fs = require('fs');
const path = require('path');

const SETTINGS_DEFAULTS = {
  searchEngine: 'ddg',
  theme: 'system', // system | light | dark
  adblockEnabled: true,
  adblockAllowlist: [],
  doh: { mode: 'automatic', provider: 'cloudflare', customUrl: '' },
  httpsOnly: false,
  downloadDir: '',
  turboSegments: 6,
  restoreSession: true,
  tabWheel: 'auto', // mouse wheel over the tab strip: 'auto' | 'scroll' | 'switch'
  homePins: [],
  sitePermissions: {},
  // Settings > Privacy. Allowed values: src/main/hardening.js PRIVACY_VALUES.
  privacy: {
    // 'block' strips cookies from cross-site requests (and, after a restart,
    // from third-party frames' scripts). 'allow' keeps signing in through
    // another site (SSO, embedded sign-in) working.
    thirdPartyCookies: 'allow', // allow | block
    // 'protect': WebRTC never shows local network addresses to sites.
    webrtc: 'protect', // protect | default
    // Opt-in: at most once a day, ask GitHub for the latest release and show
    // a link. Nothing is sent while this is off.
    updateCheck: false,
  },
  // Agent mode (docs/agent-mode.md). null until the person picks on first launch.
  mode: null, // null | 'browse' | 'agents'
  agents: {
    // 0 until agents mode first starts. The bridge then picks a random port,
    // so there is no well-known port for another program to wait on.
    port: 0,
    token: '',
    // Password-manager web vaults; an entry also covers its subdomains.
    blockedHosts: [
      '1password.com', '1password.eu', '1password.ca', 'bitwarden.com', 'bitwarden.eu',
      'lastpass.com', 'lastpass.eu', 'dashlane.com', 'passwords.google.com', 'passwords.google',
      'pass.proton.me', 'keepersecurity.com', 'keepersecurity.eu', 'nordpass.com',
    ],
    // Ask the person before the agent clicks Buy, Pay, Send, Post, Delete and the like.
    confirmRisky: true,
  },
  // Built-in assistant panel (docs/assistant.md). API keys are never kept
  // here: they live encrypted in <userData>/assistant-keys.json.
  assistant: {
    provider: 'anthropic', // a preset id from src/main/agent/panel/providers.js
    baseUrl: '', // used only by presets that need no key (Ollama, LM Studio, custom)
    model: '', // '' means the preset's default model
    effort: 'high', // low | medium | high | xhigh | max (Claude only)
    fallbacks: true, // Claude refusal fallbacks
    localConfirmed: [], // local servers the person said they run: '<provider> <base URL>'
  },
};

class JsonStore {
  constructor(file, defaults, { fileMode } = {}) {
    this.file = file;
    this.defaults = defaults;
    this.fileMode = fileMode; // e.g. 0o600 for files holding secrets
    this.data = this._load();
    this._timer = null;
  }

  _load() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      return this.defaults ? deepMerge(structuredClone(this.defaults), raw) : raw;
    } catch {
      return structuredClone(this.defaults || {});
    }
  }

  get() { return this.data; }

  set(patch) {
    this.data = deepMerge(this.data, patch);
    this.save();
    return this.data;
  }

  replace(data) {
    this.data = data;
    this.save();
  }

  save() {
    clearTimeout(this._timer);
    this._timer = setTimeout(() => this.flush(), 250);
    if (this._timer.unref) this._timer.unref();
  }

  /**
   * Writes the data to a tmp file, flushes it to disk and renames it over the
   * file, so a write that fails (a full disk, a file another program holds
   * open) or a crash or power cut partway leaves the old file as it was. On
   * Windows the rename is tried a few more times while antivirus or the
   * search indexer briefly holds the file.
   */
  flush() {
    clearTimeout(this._timer);
    const tmp = this.file + '.tmp';
    let fd;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      // 'w' empties a tmp file left from an earlier run that stopped partway.
      fd = fs.openSync(tmp, 'w', this.fileMode);
      fs.writeFileSync(fd, JSON.stringify(this.data, null, 1));
      // Without this, a power cut just after the rename can leave the file
      // empty: the rename may reach the disk before the data does.
      syncToDisk(fd);
      // Windows can't rename a file that is still open.
      fs.closeSync(fd);
      fd = undefined;
      // The mode given to open applies only to a new file (a tmp file left
      // from an earlier run keeps its own), so it is set before the rename.
      if (this.fileMode && process.platform !== 'win32') {
        try { fs.chmodSync(tmp, this.fileMode); } catch { /* a file system without modes */ }
      }
      withRetry(() => fs.renameSync(tmp, this.file));
    } catch (err) {
      if (fd !== undefined) {
        try { fs.closeSync(fd); } catch { /* already failing */ }
      }
      try { fs.unlinkSync(tmp); } catch { /* never written */ }
      console.error('[state] flush failed for', this.file, err.message);
    }
  }
}

// What fsync gives on a file system that can't flush a file (some network
// and FUSE mounts). The data is still written; there is nothing to wait for.
const NO_SYNC_CODES = new Set(['EINVAL', 'ENOTSUP', 'ENOSYS']);

/** fsync, except where the file system can't; any other error (EIO) is thrown. */
function syncToDisk(fd) {
  try {
    fs.fsyncSync(fd);
  } catch (err) {
    if (!NO_SYNC_CODES.has(err && err.code)) throw err;
  }
}

// Errors a file briefly held open by another program gives on Windows.
const BUSY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
// About 200 ms in all.
const RETRY_DELAYS_MS = [10, 20, 40, 60, 70];

/** Blocks for `ms`; flush() must stay synchronous (it runs on quit). */
function pause(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) { /* a short, bounded wait */ }
  }
}

/**
 * Runs `fn`, and on Windows runs it again after a short pause while it fails
 * with an error a briefly held file gives. Other errors, and every error on
 * other systems (where they don't go away), are thrown at once.
 */
function withRetry(fn, { platform = process.platform, delays = RETRY_DELAYS_MS, wait = pause } = {}) {
  for (let attempt = 0; ; attempt++) {
    try {
      return fn();
    } catch (err) {
      if (platform !== 'win32' || attempt >= delays.length || !BUSY_CODES.has(err && err.code)) throw err;
      try { wait(delays[attempt]); } catch { /* the next attempt comes sooner */ }
    }
  }
}

function deepMerge(base, patch) {
  if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) return patch;
  if (base === null || typeof base !== 'object' || Array.isArray(base)) base = {};
  for (const [k, v] of Object.entries(patch)) base[k] = deepMerge(base[k], v);
  return base;
}

const HISTORY_CAP = 20000;

class HistoryStore {
  constructor(file) {
    this.store = new JsonStore(file, { entries: {} });
  }

  record(url, title) {
    if (!/^https?:/i.test(url)) return;
    const entries = this.store.get().entries;
    const prev = entries[url];
    entries[url] = {
      t: title || (prev && prev.t) || url,
      ts: Date.now(),
      n: ((prev && prev.n) || 0) + 1,
    };
    this._prune(entries);
    this.store.save();
  }

  updateTitle(url, title) {
    const e = this.store.get().entries[url];
    if (e && title) { e.t = title; this.store.save(); }
  }

  titleOf(url) {
    const e = this.store.get().entries[url];
    return e ? e.t : '';
  }

  faviconOf(url) {
    const e = this.store.get().entries[url];
    return (e && e.f) || '';
  }

  setFavicon(url, favicon) {
    const e = this.store.get().entries[url];
    if (e && /^(https?:|data:image\/)/.test(favicon) && favicon.length < 4096 && e.f !== favicon) {
      e.f = favicon;
      this.store.save();
    }
  }

  _prune(entries) {
    const keys = Object.keys(entries);
    if (keys.length <= HISTORY_CAP) return;
    keys.sort((a, b) => entries[a].ts - entries[b].ts);
    for (const k of keys.slice(0, keys.length - HISTORY_CAP)) delete entries[k];
  }

  query(text, limit = 50) {
    const q = String(text || '').toLowerCase().trim();
    const entries = this.store.get().entries;
    const out = [];
    for (const [url, e] of Object.entries(entries)) {
      if (q && !url.toLowerCase().includes(q) && !String(e.t).toLowerCase().includes(q)) continue;
      out.push({ url, title: e.t, ts: e.ts, visits: e.n });
    }
    out.sort((a, b) => b.ts - a.ts);
    return out.slice(0, limit);
  }

  suggest(text, limit = 5) {
    const q = String(text || '').toLowerCase().trim();
    if (!q) return [];
    const entries = this.store.get().entries;
    const now = Date.now();
    const out = [];
    for (const [url, e] of Object.entries(entries)) {
      const title = String(e.t).toLowerCase();
      const bare = url.replace(/^https?:\/\/(www\.)?/i, '').toLowerCase();
      if (!bare.includes(q) && !title.includes(q)) continue;
      const recency = Math.max(0, 1 - (now - e.ts) / (30 * 864e5));
      const starts = bare.startsWith(q) ? 2 : 0;
      out.push({ url, title: e.t, score: starts + Math.min(e.n, 10) / 10 + recency });
    }
    out.sort((a, b) => b.score - a.score);
    return out.slice(0, limit);
  }

  topSites(limit = 10) {
    const entries = this.store.get().entries;
    const byOrigin = new Map();
    for (const [url, e] of Object.entries(entries)) {
      let origin;
      try { origin = new URL(url).origin; } catch { continue; }
      const cur = byOrigin.get(origin);
      const score = e.n + Math.max(0, 1 - (Date.now() - e.ts) / (30 * 864e5));
      const total = (cur ? cur.score : 0) + score;
      if (!cur || score > cur.best) byOrigin.set(origin, { url, title: e.t, favicon: e.f || (cur && cur.favicon) || '', best: score, score: total });
      else { cur.score = total; if (!cur.favicon && e.f) cur.favicon = e.f; }
    }
    return [...byOrigin.values()]
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map(({ url, title, favicon }) => ({ url, title, favicon }));
  }

  remove(url) {
    delete this.store.get().entries[url];
    this.store.save();
  }

  clear() { this.store.replace({ entries: {} }); }
  flush() { this.store.flush(); }
}

class BookmarkStore {
  constructor(file) {
    this.store = new JsonStore(file, { items: [] });
  }
  list() { return this.store.get().items; }
  has(url) { return this.list().some((b) => b.url === url); }
  add(url, title) {
    if (this.has(url)) return false;
    this.list().push({ id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), url, title: title || url, added: Date.now() });
    this.store.save();
    return true;
  }
  remove(url) {
    const items = this.list();
    const idx = items.findIndex((b) => b.url === url || b.id === url);
    if (idx >= 0) { items.splice(idx, 1); this.store.save(); return true; }
    return false;
  }
  toggle(url, title) {
    if (this.has(url)) { this.remove(url); return false; }
    this.add(url, title); return true;
  }
  suggest(text, limit = 3) {
    const q = String(text || '').toLowerCase().trim();
    if (!q) return [];
    return this.list()
      .filter((b) => b.url.toLowerCase().includes(q) || String(b.title).toLowerCase().includes(q))
      .slice(0, limit)
      .map((b) => ({ url: b.url, title: b.title }));
  }
  flush() { this.store.flush(); }
}

function createStores(baseDir) {
  fs.mkdirSync(baseDir, { recursive: true });
  return {
    // Holds the agent connection token, so only the user's account may read it.
    settings: new JsonStore(path.join(baseDir, 'settings.json'), SETTINGS_DEFAULTS, { fileMode: 0o600 }),
    history: new HistoryStore(path.join(baseDir, 'history.json')),
    bookmarks: new BookmarkStore(path.join(baseDir, 'bookmarks.json')),
    downloads: new JsonStore(path.join(baseDir, 'downloads.json'), { items: [] }),
    session: new JsonStore(path.join(baseDir, 'session.json'), { windows: [] }),
    stats: new JsonStore(path.join(baseDir, 'stats.json'), { blockedTotal: 0 }),
    // The opt-in update check's last answer (src/main/hardening.js UpdateChecker).
    updates: new JsonStore(path.join(baseDir, 'update-check.json'), { checkedAt: 0, latest: '', url: '', error: '' }),
  };
}

module.exports = { JsonStore, HistoryStore, BookmarkStore, createStores, SETTINGS_DEFAULTS, withRetry };
