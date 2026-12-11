'use strict';

// Tab engine: each tab is a WebContentsView managed per window.

const path = require('path');
const { WebContentsView } = require('electron');
const { webrtcPolicy } = require('./hardening');

const TOP_CHROME = 88;
const PAGES_PRELOAD = path.join(__dirname, '..', 'pages', 'preload-pages.js');

const HTTP_FALLBACK_ERRORS = new Set([-102, -104, -107, -113, -118, -324]);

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
    this.id = this.view.webContents.id;
    this.applyPrivacy();
    this.favicon = '';
    this.blocked = 0;
    this.httpsFallbackHost = null;
    this.pendingUrl = null;
    this.pendingTitle = '';
    this._wire();
    if (url && lazy) {
      this.pendingUrl = url;
      this.pendingTitle = title;
      this.favicon = fwin.appCtx.stores.history.faviconOf(url);
    } else if (url) {
      this.load(url);
    }
  }

  get wc() { return this.view.webContents; }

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
  currentUrl() { return this.pendingUrl || this.wc.getURL() || ''; }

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
      if (url && /^(https?|biclutch):/i.test(url) && !internalFromWeb(url)) {
        // A link the agent clicked opens behind the person's current tab,
        // and the agent may use the new tab.
        const agents = this.win.appCtx.agents;
        const byAgent = !!(agents && agents.isAgentActing(this, this.win));
        const tab = this.win.tabs.create(url, { background: byAgent || disposition === 'background-tab' });
        if (byAgent) agents.adoptPopup(this, tab, url);
        // A popup the page opens later, in a tab the agent holds: the agent
        // gets no access to it, but a download there is asked about.
        else if (agents && typeof agents.popupOpened === 'function') agents.popupOpened(this, tab);
      }
      return { action: 'deny' };
    });

    wc.on('will-navigate', (e, url) => {
      if (internalFromWeb(url)) e.preventDefault();
    });
    wc.on('will-frame-navigate', (details) => {
      if (!details.isMainFrame && /^biclutch:/i.test(details.url || '')) details.preventDefault();
    });
    // will-navigate sees only where a navigation starts. No server or service
    // worker redirect may land on an internal page, in any frame, whatever
    // page started it.
    wc.on('will-redirect', (details, url) => {
      if (/^biclutch:/i.test((details && details.url) || url || '')) details.preventDefault();
    });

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

  snapshot(activeId, bookmarks) {
    const url = this.currentUrl();
    const pending = !!this.pendingUrl;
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
  }

  get active() { return this.tabs.find((t) => t.id === this.activeId) || null; }

  create(url, { background = false, lazy = false, title = '' } = {}) {
    const tab = new Tab(this.win, url || 'biclutch://home', { lazy: lazy && background, title });
    this.tabs.push(tab);
    this.win.win.contentView.addChildView(tab.view);
    // Background tabs need a real size too: an agent can work in one, and a
    // 0x0 page cannot be clicked, scrolled or captured.
    tab.view.setBounds(this.win.tabBounds());
    tab.view.setVisible(false);
    this.win.keepChromeOnTop();
    // A lazily restored tab is never auto-activated: the window activates its
    // saved active tab once all tabs exist (WindowManager.create).
    if (!background || (this.tabs.length === 1 && !tab.pendingUrl)) this.activate(tab.id);
    else this.sync();
    return tab;
  }

  activate(id) {
    const tab = this.tabs.find((t) => t.id === id);
    if (!tab) return;
    this.activeId = id;
    tab.wake();
    for (const t of this.tabs) t.view.setVisible(t.id === id);
    this.win.layout();
    tab.wc.focus();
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

  destroy() {
    for (const t of this.tabs) t.destroy();
    this.tabs = [];
  }
}

module.exports = { Tab, TabManager, TOP_CHROME };
