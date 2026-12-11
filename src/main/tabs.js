'use strict';

// Tab engine: each tab is a WebContentsView managed per window.

const path = require('path');
const { WebContentsView } = require('electron');
const { webrtcPolicy } = require('./hardening');

const TOP_CHROME = 88;
const PAGES_PRELOAD = path.join(__dirname, '..', 'pages', 'preload-pages.js');

const HTTP_FALLBACK_ERRORS = new Set([-102, -104, -107, -113, -118, -324]);

// Schemes no page may send a tab or frame to: local files, page source,
// DevTools and Chromium's own pages. With them a page could get a local file
// opened as a page of its own (and, while the GrantFileProtocolExtraPrivileges
// fuse is on, read other local files from it). about:blank and about:srcdoc
// stay allowed; other about: pages do not. The person can still type a file:
// address in the address bar.
const LOCAL_SCHEMES = new Set([
  'file', 'view-source', 'devtools', 'chrome', 'chrome-untrusted', 'chrome-extension', 'chrome-search',
  'chrome-devtools', 'chrome-error', 'about',
]);

// A page may open a pop-up only within this long of the person's click, tap
// or key press in its tab (Chromium's transient user activation), one pop-up
// per press, and only while the person stays on that tab.
const ACTIVATION_MS = 5000;
// Input that counts as the person's press: a mouse button going down, a tap,
// or a key going down that keyPress allows.
const ACTIVATING_INPUT = new Set(['mouseDown', 'rawKeyDown', 'keyDown', 'touchEnd', 'gestureTap']);
const KEY_INPUT = new Set(['rawKeyDown', 'keyDown']);
// Keys that are no press on their own: Esc, modifiers and lock keys, and the
// menu key (it opens Biclutch's page menu).
const NOT_A_PRESS_KEYS = new Set([
  'Escape', 'Control', 'Shift', 'Alt', 'AltGraph', 'Meta', 'OS', 'Super', 'Hyper', 'Fn', 'FnLock',
  'CapsLock', 'NumLock', 'ScrollLock', 'Symbol', 'SymbolLock', 'ContextMenu',
]);

/**
 * True when key input `input` (before-input-event or input-event) is the
 * person's press for the pop-up blocker. Not: Esc, a held-down key
 * repeating, a modifier or lock key alone, the menu key, F1-F24, the
 * browser, app and media keys, and any key with Ctrl, Alt or Cmd held,
 * which are Biclutch's own shortcuts (Ctrl+Tab, Ctrl+L, Alt+Left, ...) and
 * reach the page before the menu acts on them. Enter with them still
 * counts: Ctrl+Enter opens a link in a new tab. A key with no name is no
 * press.
 */
function keyPress(input) {
  if (!input || !KEY_INPUT.has(input.type)) return false;
  const key = typeof input.key === 'string' ? input.key : '';
  if (!key || NOT_A_PRESS_KEYS.has(key) || /^F\d{1,2}$/.test(key) || /^(Browser|Launch|Media|Audio)[A-Z]/.test(key)) return false;
  const mods = new Set((Array.isArray(input.modifiers) ? input.modifiers : []).map((m) => String(m).toLowerCase()));
  if (input.isAutoRepeat === true || mods.has('isautorepeat')) return false;
  const shortcut = input.control === true || input.meta === true || input.alt === true
    || ['control', 'ctrl', 'meta', 'command', 'cmd', 'alt'].some((m) => mods.has(m));
  return !shortcut || key === 'Enter';
}
// While the agent acts on a tab, a page there may open at most this many
// pop-ups in this long (its clicks can come without input events).
const AGENT_POPUPS = 2;
const AGENT_POPUP_MS = 5000;
// Blocked pop-ups kept per tab for the page menu, and how often their toast shows.
const BLOCKED_KEPT = 5;
const POPUP_TOAST_MS = 10000;

/** The lower-case scheme of `url` ('https', 'file', ...), or '' when it is not a URL. */
function schemeOf(url) {
  try {
    return new URL(String(url || '')).protocol.replace(/:$/, '').toLowerCase();
  } catch {
    return '';
  }
}

/**
 * True for an address no page may send a tab or frame to (file:,
 * view-source:, devtools:, chrome:, about: other than about:blank and
 * about:srcdoc), and for anything that is not a URL.
 */
function isLocalUrl(url) {
  const scheme = schemeOf(url);
  if (!scheme) return true;
  if (scheme === 'about') return !/^about:(blank|srcdoc)([?#]|$)/i.test(String(url).trim());
  return LOCAL_SCHEMES.has(scheme);
}

/**
 * True when a page at `openerUrl` may open `url` in a new tab: window.open,
 * a target=_blank link, and the page menu's "Open Link in New Tab" and "Open
 * Image in New Tab". Only http(s); an internal biclutch: page only from
 * another internal page. Never file: and other local pages.
 */
function webMayOpen(url, openerUrl) {
  const scheme = schemeOf(url);
  if (scheme === 'http' || scheme === 'https') return true;
  if (scheme === 'biclutch') return schemeOf(openerUrl) === 'biclutch';
  return false;
}

/**
 * True when a page at `fromUrl` may load `url` in its tab or one of its
 * frames. Local pages are refused, except a file: page going to another file:
 * page (local docs the person opened) and an internal page going to a file:
 * (a file dropped on the new tab page). Internal biclutch: pages are judged
 * apart (internalFromWeb).
 */
function webMayNavigate(url, fromUrl) {
  if (!isLocalUrl(url)) return true;
  const from = schemeOf(fromUrl);
  return schemeOf(url) === 'file' && (from === 'file' || from === 'biclutch');
}

/**
 * True when an agent may use `tab` of window `fwin` (bridge accessOf), and
 * when the bridge fails to answer. False with no bridge.
 */
function agentHolds(fwin, tab) {
  const agents = fwin && fwin.appCtx && fwin.appCtx.agents;
  if (!agents || typeof agents.accessOf !== 'function') return false;
  try { return !!agents.accessOf(tab, fwin); } catch { return true; }
}

/** The host of `url`, or ''. */
function hostOf(url) {
  try { return new URL(url).hostname || ''; } catch { return ''; }
}

function navState(wc) {
  try {
    return { canBack: wc.navigationHistory.canGoBack(), canFwd: wc.navigationHistory.canGoForward() };
  } catch {
    return { canBack: false, canFwd: false };
  }
}

class Tab {
  /**
   * `lazy` tabs (restored in the background) keep their URL and title but
   * create no renderer until first activated, so a big session restores fast.
   */
  constructor(fwin, url, { lazy = false, title = '' } = {}) {
    this.win = fwin;
    this.view = new WebContentsView({
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        // Runs the (sandboxed) preload in iframes too, so cosmetic blocking
        // reaches embedded players and ad frames.
        nodeIntegrationInSubFrames: true,
        preload: PAGES_PRELOAD,
        partition: fwin.partition, // undefined => default session
        safeDialogs: true,
      },
    });
    this.view.setBackgroundColor(fwin.appCtx.darkTheme() ? '#1b1d22' : '#ffffff');
    // view.webContents is undefined once the page is gone (it closed itself
    // with window.close()); the object itself still answers isDestroyed().
    this._wc = this.view.webContents;
    this.id = this._wc.id;
    this.applyPrivacy();
    this.favicon = '';
    this.blocked = 0;
    this.httpsFallbackHost = null;
    this.pendingUrl = null;
    this.pendingTitle = '';
    // Pop-up blocking: when the person last pressed something in this tab
    // (0 once a pop-up used it), pop-ups allowed while the agent acted, and
    // the addresses of pop-ups blocked on the current page.
    this._activation = 0;
    this._agentPopups = [];
    this.blockedPopups = [];
    this._popupToastAt = 0;
    this._wire();
    if (url && lazy) {
      this.pendingUrl = url;
      this.pendingTitle = title;
      this.favicon = fwin.appCtx.stores.history.faviconOf(url);
    } else if (url) {
      this.load(url);
    }
  }

  get wc() { return this.view.webContents || this._wc; }

  /** False once the page is gone (closed by Biclutch, or by itself). */
  alive() {
    const wc = this.view.webContents;
    try { return !!wc && !wc.isDestroyed(); } catch { return false; }
  }

  /**
   * Settings > Privacy for this tab's page. WebRTC: with 'protect' only the
   * default route's public address may appear in ICE candidates, never LAN,
   * VPN or container addresses; RTCPeerConnections made after a change use
   * the new policy.
   */
  applyPrivacy(settings = this.win.appCtx.stores.settings.get()) {
    try { this.wc.setWebRTCIPHandlingPolicy(webrtcPolicy(settings)); } catch { /* closing */ }
  }

  /** The URL this tab shows, including a not-yet-loaded restored tab. */
  currentUrl() {
    if (this.pendingUrl) return this.pendingUrl;
    if (!this.alive()) return '';
    try { return this.wc.getURL() || ''; } catch { return ''; }
  }

  /** Load a restored tab's page the first time it is shown. */
  wake() {
    if (!this.pendingUrl) return;
    const url = this.pendingUrl;
    this.pendingUrl = null;
    this.pendingTitle = '';
    this.load(url);
  }

  load(url, { httpsFallback = false } = {}) {
    this.pendingUrl = null;
    if (httpsFallback) {
      try { this.httpsFallbackHost = new URL(url).hostname; } catch { this.httpsFallbackHost = null; }
    } else {
      this.httpsFallbackHost = null;
    }
    this.wc.loadURL(url).catch(() => { /* did-fail-load handles it */ });
  }

  _wire() {
    const wc = this.wc;
    const sync = () => this.win.tabs.sync(this);

    // Websites (and agents clicking links on them) may not open internal
    // pages: Settings holds the agent token and the blocked-sites list.
    const internalFromWeb = (url) => /^biclutch:/i.test(url || '') && !/^biclutch:/i.test(wc.getURL() || '');

    wc.setWindowOpenHandler(({ url, disposition }) => {
      try {
        if (!url || !webMayOpen(url, wc.getURL()) || internalFromWeb(url)) return { action: 'deny' };
        // A link the agent clicked opens behind the person's current tab,
        // and the agent may use the new tab.
        const agents = this.win.appCtx.agents;
        const byAgent = !!(agents && agents.isAgentActing(this, this.win));
        // No pop-up without the person's press in this tab (or the agent's
        // action): it is blocked, and the page menu can open it.
        if (!this._mayOpenPopup(byAgent)) {
          this._popupBlocked(url);
          return { action: 'deny' };
        }
        // A pop-up from a tab an agent holds also opens behind: Chromium
        // can't tell the agent's clicks from the person's, so it never takes
        // the front (and the person's typing) from there.
        const background = byAgent || disposition === 'background-tab' || agentHolds(this.win, this);
        const tab = this.win.tabs.create(url, { background });
        if (byAgent) agents.adoptPopup(this, tab, url);
        // A popup the page opens later, in a tab the agent holds: the agent
        // gets no access to it, but a download there is asked about.
        else if (agents && typeof agents.popupOpened === 'function') agents.popupOpened(this, tab);
      } catch (err) {
        console.error('[tabs] window open failed:', err.message);
      }
      return { action: 'deny' };
    });

    // The person's presses in this page, for the pop-up blocker. Mouse
    // buttons: before-mouse-event, the only event that also sees a click in
    // a frame from another site. Keys: before-input-event (real keys), and
    // input-event, which also sees keys and taps DevTools sends; both judged
    // by keyPress. A press is dropped when the person leaves the tab
    // (TabManager.activate).
    wc.on('before-mouse-event', (e, mouse) => {
      if (mouse && mouse.type === 'mouseDown') this._activation = Date.now();
    });
    wc.on('before-input-event', (e, input) => {
      if (keyPress(input)) this._activation = Date.now();
    });
    wc.on('input-event', (e, input) => {
      if (!input || !ACTIVATING_INPUT.has(input.type)) return;
      if (KEY_INPUT.has(input.type) ? keyPress(input) : true) this._activation = Date.now();
    });

    // Pages may not load local pages (file:, view-source:, chrome: and the
    // like) in the tab or a frame, nor internal ones (internalFromWeb).
    wc.on('will-navigate', (e, url) => {
      if (internalFromWeb(url) || !webMayNavigate(url, wc.getURL())) e.preventDefault();
    });
    wc.on('will-frame-navigate', (details) => {
      if (details.isMainFrame) return; // will-navigate
      if (/^biclutch:/i.test(details.url || '') || !webMayNavigate(details.url, wc.getURL())) details.preventDefault();
    });
    // will-navigate sees only where a navigation starts. No server or service
    // worker redirect may land on an internal or local page, in any frame,
    // whatever page started it.
    wc.on('will-redirect', (details, url) => {
      const to = (details && details.url) || url || '';
      if (/^biclutch:/i.test(to) || isLocalUrl(to)) details.preventDefault();
    });

    // A page that closes itself (window.close() in a tab with one history
    // entry): its tab leaves the strip. Tabs Biclutch closes are gone from
    // the list by then, so this does nothing for them.
    wc.once('destroyed', () => this.win.tabs.gone(this));

    wc.on('did-start-loading', sync);
    wc.on('did-stop-loading', sync);

    wc.on('page-title-updated', (e, title) => {
      if (!this.win.incognito) this.win.appCtx.stores.history.updateTitle(wc.getURL(), title);
      sync();
    });

    wc.on('page-favicon-updated', (e, favicons) => {
      this.favicon = favicons && favicons.length ? favicons[favicons.length - 1] : '';
      if (this.favicon && !this.win.incognito) this.win.appCtx.stores.history.setFavicon(wc.getURL(), this.favicon);
      sync();
    });

    wc.on('audio-state-changed', sync);
    wc.on('zoom-changed', (e, dir) => {
      // Ctrl+wheel / pinch; keep the same 0.5 steps as the menu.
      wc.setZoomLevel(wc.getZoomLevel() + (dir === 'in' ? 0.5 : -0.5));
      sync();
    });

    const record = (url) => {
      if (this.win.incognito) return;
      if (!/^https?:/i.test(url)) return;
      this.win.appCtx.stores.history.record(url, wc.getTitle());
    };

    wc.on('did-navigate', (e, url) => {
      this.blocked = 0;
      // A new page starts with no press of its own: the click on a link
      // that led here gives it no pop-up.
      this._activation = 0;
      this.blockedPopups = [];
      record(url);
      sync();
    });
    wc.on('did-navigate-in-page', (e, url, isMainFrame) => {
      if (isMainFrame) { record(url); sync(); }
    });

    wc.on('did-fail-load', (e, errorCode, errorDesc, validatedURL, isMainFrame) => {
      if (!isMainFrame || errorCode === -3 /* ABORTED */) return;
      // Typed bare domains try https first; fall back to http when the
      // https attempt cannot connect (unless HTTPS-only mode is on).
      if (this.httpsFallbackHost && validatedURL.startsWith('https://') && HTTP_FALLBACK_ERRORS.has(errorCode)
        && !this.win.appCtx.stores.settings.get().httpsOnly) {
        let host = '';
        try { host = new URL(validatedURL).hostname; } catch { /* ignore */ }
        if (host === this.httpsFallbackHost) {
          const httpUrl = validatedURL.replace(/^https:/, 'http:');
          this.httpsFallbackHost = null;
          this.wc.loadURL(httpUrl).catch(() => { });
          return;
        }
      }
      sync();
    });

    wc.on('context-menu', (e, params) => {
      this.win.appCtx.menus.pageContextMenu(this.win, this, params);
    });

    wc.on('found-in-page', (e, result) => {
      this.win.sendChrome('find:result', {
        matches: result.matches,
        active: result.activeMatchOrdinal,
      });
    });

    wc.on('enter-html-full-screen', () => this.win.setHtmlFullscreen(true));
    wc.on('leave-html-full-screen', () => this.win.setHtmlFullscreen(false));

    wc.on('render-process-gone', (e, details) => {
      if (details.reason !== 'clean-exit') sync();
    });

    wc.on('focus', () => this.win.sendChrome('chrome:blur-omni'));

    // Web Bluetooth: Electron picks the first device found unless the
    // handler calls preventDefault, so refuse every request outright.
    wc.on('select-bluetooth-device', (e, devices, callback) => {
      e.preventDefault();
      try { callback(''); } catch { /* already answered */ }
    });
  }

  /**
   * True when a page in this tab may open a pop-up now: the person pressed
   * something in it within ACTIVATION_MS (each press opens one pop-up), the
   * person allowed pop-ups from its site, or the agent is acting on the tab
   * (at most AGENT_POPUPS per AGENT_POPUP_MS).
   */
  _mayOpenPopup(byAgent) {
    const now = Date.now();
    if (this._activation && now - this._activation <= ACTIVATION_MS) {
      this._activation = 0;
      return true;
    }
    const host = hostOf(this.currentUrl());
    if (host && this.win.tabs.popupSites.has(host)) return true;
    if (byAgent) {
      this._agentPopups = this._agentPopups.filter((at) => now - at < AGENT_POPUP_MS);
      if (this._agentPopups.length < AGENT_POPUPS) {
        this._agentPopups.push(now);
        return true;
      }
    }
    return false;
  }

  /** Keeps a blocked pop-up's address for the page menu and says so once in a while. */
  _popupBlocked(url) {
    this.blockedPopups = [...this.blockedPopups.filter((u) => u !== url), url].slice(-BLOCKED_KEPT);
    const now = Date.now();
    if (this.win.tabs.activeId !== this.id || now - this._popupToastAt < POPUP_TOAST_MS) return;
    this._popupToastAt = now;
    this.win.sendChrome('toast', { text: 'Pop-up blocked. Right-click the page to open it.' });
  }

  snapshot(activeId, bookmarks) {
    const url = this.currentUrl();
    const pending = !!this.pendingUrl;
    if (!pending && !this.alive()) {
      // The page is gone (closing): nothing more to ask it.
      return {
        id: this.id, title: 'New Tab', url, favicon: '', loading: false, active: this.id === activeId, blocked: 0,
        canBack: false, canFwd: false, starred: false, secure: false, internal: false, pending: false, shield: null,
        audible: false, muted: false, zoom: 100,
      };
    }
    const { canBack, canFwd } = pending ? { canBack: false, canFwd: false } : navState(this.wc);
    let title = pending ? this.pendingTitle : this.wc.getTitle();
    if (!title || title === url) title = url.startsWith('biclutch://') || !url ? 'New Tab' : url.replace(/^https?:\/\/(www\.)?/, '');
    return {
      id: this.id,
      title,
      url,
      favicon: this.favicon,
      loading: !pending && this.wc.isLoading(),
      active: this.id === activeId,
      blocked: this.blocked,
      canBack,
      canFwd,
      starred: bookmarks.has(url),
      secure: /^(https|biclutch):/.test(url),
      internal: url.startsWith('biclutch://'),
      pending,
      // true/false: blocking on/off for this site; null: not a web page
      shield: /^https?:/.test(url) ? this.win.appCtx.blocker.activeFor(url) : null,
      audible: !pending && this.wc.isCurrentlyAudible(),
      muted: this.wc.isAudioMuted(),
      zoom: pending ? 100 : Math.round(this.wc.getZoomFactor() * 100),
    };
  }

  destroy() {
    try { this.wc.close(); } catch { /* already gone */ }
  }
}

class TabManager {
  constructor(fwin) {
    this.win = fwin;
    this.tabs = [];
    this.activeId = null;
    this.closedStack = [];
    // Sites the person allowed pop-ups from, from the page menu. Kept in
    // memory for this window only.
    this.popupSites = new Set();
    this.session = null; // the window's session, from its first tab
  }

  get active() { return this.tabs.find((t) => t.id === this.activeId) || null; }

  /**
   * Opens a tab at `url` and shows it, or keeps it behind with `background`
   * (a window's first tab is shown anyway). With `focus: false` a tab shown
   * now doesn't get keyboard focus (see activate).
   */
  create(url, { background = false, lazy = false, title = '', focus = true } = {}) {
    const tab = new Tab(this.win, url || 'biclutch://home', { lazy: lazy && background, title });
    if (!this.session) { try { this.session = tab.wc.session; } catch { /* closing */ } }
    this.tabs.push(tab);
    this.win.win.contentView.addChildView(tab.view);
    // Background tabs need a real size too: an agent can work in one, and a
    // 0x0 page cannot be clicked, scrolled or captured.
    tab.view.setBounds(this.win.tabBounds());
    tab.view.setVisible(false);
    this.win.keepChromeOnTop();
    // A lazily restored tab is never auto-activated: the window activates its
    // saved active tab once all tabs exist (WindowManager.create).
    if (!background || (this.tabs.length === 1 && !tab.pendingUrl)) this.activate(tab.id, { focus });
    else this.sync();
    return tab;
  }

  /**
   * Makes tab `id` the window's active tab and gives its page keyboard
   * focus. With `focus: false` the page is shown but not focused (the agent
   * bringing a tab forward, a page closing itself in front of one the agent
   * holds): the person's typing stays where it was.
   */
  activate(id, { focus = true } = {}) {
    const tab = this.tabs.find((t) => t.id === id);
    if (!tab) return;
    // The tab the person leaves keeps no press: the keys of Ctrl+Tab (or a
    // click just before switching) can't let it open a pop-up over the tab
    // they moved to.
    if (this.activeId !== id) {
      const left = this.tabs.find((t) => t.id === this.activeId);
      if (left) left._activation = 0;
    }
    this.activeId = id;
    tab.wake();
    for (const t of this.tabs) t.view.setVisible(t.id === id);
    this.win.layout();
    if (focus !== false) tab.wc.focus();
    this.sync();
  }

  close(id) {
    const idx = this.tabs.findIndex((t) => t.id === id);
    if (idx < 0) return;
    const tab = this.tabs[idx];
    const url = tab.currentUrl();
    if (url && url !== 'biclutch://home' && !this.win.incognito) {
      this.closedStack.push(url);
      if (this.closedStack.length > 25) this.closedStack.shift();
    }
    this.tabs.splice(idx, 1);
    this.win.win.contentView.removeChildView(tab.view);
    tab.destroy();
    if (this.tabs.length === 0) {
      this.win.win.close();
      return;
    }
    if (this.activeId === id) {
      const next = this.tabs[Math.min(idx, this.tabs.length - 1)];
      this.activate(next.id);
    } else {
      this.sync();
    }
  }

  /**
   * A tab whose page went away on its own (it called window.close()): it
   * leaves the strip as if closed, and the window closes with its last tab.
   * The person didn't choose the tab shown next, so when an agent holds it,
   * its page doesn't get keyboard focus (the bridge puts focus back).
   * Does nothing for a tab no longer listed (closed by Biclutch).
   */
  gone(tab) {
    const idx = this.tabs.indexOf(tab);
    if (idx < 0) return;
    this.tabs.splice(idx, 1);
    try {
      const bw = this.win.win;
      if (!bw || bw.isDestroyed()) return;
      try { bw.contentView.removeChildView(tab.view); } catch { /* removed */ }
      if (this.tabs.length === 0) {
        bw.close();
        return;
      }
      if (this.activeId === tab.id) {
        const next = this.tabs[Math.min(idx, this.tabs.length - 1)];
        this.activate(next.id, { focus: !agentHolds(this.win, next) });
      } else {
        this.sync();
      }
    } catch (err) {
      console.error('[tabs] closing a tab its page closed:', err.message);
    }
  }

  /**
   * Opens the newest pop-up the blocker kept for `tab`, as the person asked
   * from the page menu. Returns the new tab, or null.
   */
  openBlockedPopup(tab) {
    const url = tab && tab.blockedPopups && tab.blockedPopups.pop();
    if (!url || !webMayOpen(url, tab.currentUrl())) return null;
    const opened = this.create(url);
    // As for a pop-up the page opened itself: in a tab the agent holds, a
    // download in the new tab is asked about.
    const agents = this.win.appCtx.agents;
    if (agents && typeof agents.popupOpened === 'function') agents.popupOpened(tab, opened);
    return opened;
  }

  /** Lets pages on `host` open pop-ups in this window from now on. */
  allowPopups(host) {
    if (host) this.popupSites.add(String(host));
  }

  /** Drag-and-drop reordering from the tab strip. */
  move(id, toIndex) {
    const from = this.tabs.findIndex((t) => t.id === id);
    if (from < 0) return;
    const [tab] = this.tabs.splice(from, 1);
    const to = Math.max(0, Math.min(this.tabs.length, toIndex | 0));
    this.tabs.splice(to, 0, tab);
    this.sync();
  }

  reopen() {
    const url = this.closedStack.pop();
    if (url) this.create(url);
  }

  /** Shows the tab already at `url` (a restored one included), or opens it. */
  openOrActivate(url) {
    // Chromium adds a trailing slash to biclutch://welcome once it loads.
    const bare = (u) => String(u || '').replace(/\/$/, '');
    const tab = this.tabs.find((t) => bare(t.currentUrl()) === bare(url));
    if (tab) this.activate(tab.id);
    else this.create(url);
  }

  cycle(dir) {
    if (this.tabs.length < 2) return;
    const idx = this.tabs.findIndex((t) => t.id === this.activeId);
    const next = (idx + dir + this.tabs.length) % this.tabs.length;
    this.activate(this.tabs[next].id);
  }

  activateIndex(i) {
    const tab = i === 8 ? this.tabs[this.tabs.length - 1] : this.tabs[i];
    if (tab) this.activate(tab.id);
  }

  byWebContentsId(id) {
    return this.tabs.find((t) => t.id === id) || null;
  }

  snapshot() {
    const bookmarks = this.win.appCtx.stores.bookmarks;
    return this.tabs.map((t) => t.snapshot(this.activeId, bookmarks));
  }

  /** Applies Settings > Privacy to every tab (after the person changes it). */
  applyPrivacy(settings) {
    for (const t of this.tabs) t.applyPrivacy(settings);
  }

  sync(tab) {
    this.win.sendChrome('tabs:update', this.snapshot());
    if (!tab || tab.id === this.activeId) {
      const active = this.active;
      if (active) {
        this.win.sendChrome('active:update', active.snapshot(this.activeId, this.win.appCtx.stores.bookmarks));
      }
    }
  }

  /**
   * The window closed. A private window's downloads leave the downloads
   * list with it (they were never saved).
   */
  destroy() {
    const tabs = this.tabs;
    this.tabs = [];
    for (const t of tabs) t.destroy();
    const dl = this.win.appCtx.dl;
    if (this.win.incognito && this.session && dl && typeof dl.forgetSession === 'function') {
      try { dl.forgetSession(this.session); } catch { /* best effort */ }
    }
  }
}

module.exports = {
  Tab, TabManager, TOP_CHROME, isLocalUrl, webMayOpen, webMayNavigate, schemeOf, ACTIVATION_MS,
};
