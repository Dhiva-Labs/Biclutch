'use strict';

// Window management: each AppWindow is a frameless BaseWindow holding a
// chrome WebContentsView (tab strip + toolbar, drawn by src/ui) stacked above
// per-tab WebContentsViews, and, while it is open, the assistant panel: a
// biclutch://panel view on the right, between the tabs and the chrome.

const path = require('path');
const { BaseWindow, WebContentsView, session, nativeTheme } = require('electron');
const { TabManager, TOP_CHROME } = require('./tabs');
const { webrtcPolicy } = require('./hardening');

// Height of the violet "your agent can use this tab" bar under the toolbar.
const AGENT_BAR = 30;
// Width of the assistant panel at the right of the window.
const PANEL_WIDTH = 380;
const PANEL_URL = 'biclutch://panel';
const pages = require('./pages');

const CHROME_PRELOAD = path.join(__dirname, '..', 'ui', 'preload-chrome.js');
const CHROME_HTML = path.join(__dirname, '..', 'ui', 'chrome.html');
const PAGES_PRELOAD = path.join(__dirname, '..', 'pages', 'preload-pages.js');

let nextWindowId = 1;

class AppWindow {
  constructor(appCtx, { incognito = false } = {}) {
    this.appCtx = appCtx;
    this.incognito = incognito;
    this.id = nextWindowId++;
    this.partition = incognito ? `incog:${this.id}:${Date.now()}` : undefined;
    this.overlayHeight = 0;
    this.htmlFullscreen = false;
    this.panelOpen = false;
    this.panelView = null; // created the first time the panel opens

    if (incognito) {
      const ses = session.fromPartition(this.partition);
      appCtx.prepareSession(ses, { incognito: true });
    }

    const dark = appCtx.darkTheme();
    this.win = new BaseWindow({
      width: 1280,
      height: 850,
      minWidth: 680,
      minHeight: 440,
      frame: false,
      show: false,
      backgroundColor: incognito ? '#241a30' : (dark ? '#1b1d22' : '#eceff3'),
      icon: appCtx.iconPath,
      title: incognito ? 'Biclutch (Private)' : 'Biclutch',
    });

    this.chromeView = new WebContentsView({
      webPreferences: {
        preload: CHROME_PRELOAD,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    this.chromeView.setBackgroundColor('#00000000');
    this.win.contentView.addChildView(this.chromeView);
    this.chromeView.webContents.loadFile(CHROME_HTML);
    this.chromeView.webContents.on('did-finish-load', () => {
      this.sendChrome('chrome:init', {
        incognito: this.incognito,
        dark: appCtx.darkTheme(),
        maximized: this.win.isMaximized(),
        productName: appCtx.product.name,
        tabWheel: appCtx.stores.settings.get().tabWheel,
      });
      this.tabs.sync();
      this.sendChrome('downloads:badge', appCtx.dl.summary());
      if (appCtx.agents) this.sendChrome('agent:state', appCtx.agents.statePayload());
      this.sendChrome('panel:state', { open: this.panelOpen });
    });

    this.tabs = new TabManager(this);

    this.win.on('resize', () => this.layout());
    this.win.on('maximize', () => this.sendChrome('chrome:maximized', true));
    this.win.on('unmaximize', () => this.sendChrome('chrome:maximized', false));
    this.win.on('focus', () => { this.appCtx.wm.focusedId = this.id; });
    this.win.on('close', () => {
      // While quitting, before-quit has saved every window already.
      if (!this.incognito && !this.appCtx.wm.quitting) this.appCtx.wm.saveSession();
    });
    this.win.on('closed', () => {
      if (this.appCtx.assistant) this.appCtx.assistant.forget(this);
      this.tabs.destroy();
      try { this.chromeView.webContents.close(); } catch { /* gone */ }
      if (this.panelView) {
        try { this.panelView.webContents.close(); } catch { /* gone */ }
      }
      this.appCtx.wm.remove(this);
    });

    this.layout();
    this.win.show();
  }

  get chromeHeight() {
    if (this.htmlFullscreen) return 0;
    return TOP_CHROME + (this._agentBarShown() ? AGENT_BAR : 0);
  }

  /**
   * True when the toolbar shows the agent bar, by its own rule
   * (src/ui/chrome.js): the active tab is in agent:state's tabs, or a
   * background tab has a question waiting, except in a private window, which
   * never shows background tabs. Reading the same payload keeps the room
   * made here and the bar shown there in step.
   */
  _agentBarShown() {
    const agents = this.appCtx.agents;
    if (!agents || typeof agents.statePayload !== 'function') return false;
    const active = this.tabs && this.tabs.active;
    try {
      const p = agents.statePayload(this) || {};
      if (active && p.tabs && p.tabs[active.id]) return true;
      if (this.incognito) return false;
      return Array.isArray(p.background) && p.background.some((b) => b && b.pending);
    } catch {
      return false;
    }
  }

  /** True while the panel takes space: open, and no page is fullscreen. */
  get panelShown() {
    return this.panelOpen && !this.htmlFullscreen && !!this.panelView;
  }

  /** Width the panel takes from the content area (0 when hidden). */
  panelWidth(width = this.win.getContentBounds().width) {
    return this.panelShown ? Math.min(PANEL_WIDTH, Math.max(0, width)) : 0;
  }

  /** Where a tab's page goes: the content area under the chrome, left of the panel. */
  tabBounds() {
    const { width, height } = this.win.getContentBounds();
    const ch = this.chromeHeight;
    return { x: 0, y: ch, width: Math.max(0, width - this.panelWidth(width)), height: Math.max(0, height - ch) };
  }

  layout() {
    const { width, height } = this.win.getContentBounds();
    const ch = this.chromeHeight;
    const chromeTotal = ch === 0 ? 0 : ch + this.overlayHeight;
    this.chromeView.setBounds({ x: 0, y: 0, width, height: Math.min(height, chromeTotal) });
    const active = this.tabs.active;
    if (active) active.view.setBounds(this.tabBounds());
    if (this.panelView) {
      const pw = this.panelWidth(width);
      this.panelView.setVisible(pw > 0);
      if (pw > 0) this.panelView.setBounds({ x: width - pw, y: ch, width: pw, height: Math.max(0, height - ch) });
    }
    if (this.appCtx.assistant) this.appCtx.assistant.tabChanged(this);
  }

  keepChromeOnTop() {
    // Re-adding an existing child view moves it to the top of the z-order:
    // tabs at the bottom, then the panel, then the chrome (its menus and
    // suggestions drop down over everything).
    if (this.panelView && this.panelOpen) this.win.contentView.addChildView(this.panelView);
    this.win.contentView.addChildView(this.chromeView);
  }

  _createPanelView() {
    const view = new WebContentsView({
      webPreferences: {
        preload: PAGES_PRELOAD,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        partition: this.partition, // undefined => default session
      },
    });
    view.setBackgroundColor(this.appCtx.darkTheme() ? '#1b1d22' : '#ffffff');
    const wc = view.webContents;
    // Same WebRTC policy as the tabs (Settings > Privacy), though the panel
    // shows only biclutch://panel.
    try { wc.setWebRTCIPHandlingPolicy(webrtcPolicy(this.appCtx.stores.settings.get())); } catch { /* closing */ }
    // The panel only ever shows biclutch://panel. Links in it open as tabs.
    const openAsTab = (url) => {
      if (/^https?:/i.test(url || '')) this.tabs.create(url);
    };
    wc.setWindowOpenHandler(({ url }) => {
      openAsTab(url);
      return { action: 'deny' };
    });
    wc.on('will-navigate', (e, url) => {
      if (String(url || '').replace(/\/$/, '') === PANEL_URL) return;
      e.preventDefault();
      openAsTab(url);
    });
    wc.on('will-redirect', (details) => details.preventDefault());
    wc.loadURL(PANEL_URL).catch(() => { /* shown as an error page */ });
    return view;
  }

  /** Opens or closes the assistant panel (toggles when `open` is not given). */
  togglePanel(open = !this.panelOpen) {
    this.panelOpen = !!open;
    if (this.panelOpen) {
      if (!this.panelView) this.panelView = this._createPanelView();
      this.keepChromeOnTop();
    }
    this.layout();
    this.sendChrome('panel:state', { open: this.panelOpen });
    if (this.panelOpen) {
      try { this.panelView.webContents.focus(); } catch { /* closing */ }
    } else {
      const active = this.tabs.active;
      if (active) active.wc.focus();
    }
    return this.panelOpen;
  }

  setOverlay(px) {
    this.overlayHeight = Math.max(0, Math.min(600, px | 0));
    this.layout();
  }

  setHtmlFullscreen(on) {
    this.htmlFullscreen = on;
    this.overlayHeight = 0;
    this.layout();
  }

  /** Applies Settings > Privacy to this window's tabs and panel. */
  applyPrivacy(settings = this.appCtx.stores.settings.get()) {
    this.tabs.applyPrivacy(settings);
    if (this.panelView) {
      try { this.panelView.webContents.setWebRTCIPHandlingPolicy(webrtcPolicy(settings)); } catch { /* closing */ }
    }
  }

  sendChrome(channel, payload) {
    try {
      if (!this.chromeView.webContents.isDestroyed()) {
        this.chromeView.webContents.send(channel, payload);
      }
    } catch { /* window closing */ }
    // The active tab's title or address changed: the panel shows them too.
    if (channel === 'active:update' && this.appCtx.assistant) this.appCtx.assistant.tabChanged(this);
  }

  focusOmni() {
    this.chromeView.webContents.focus();
    this.sendChrome('chrome:focus-omni');
  }
}

class WindowManager {
  constructor(appCtx) {
    this.appCtx = appCtx;
    this.windows = [];
    this.focusedId = null;
  }

  create({ incognito = false, urls = [], activeIndex = 0 } = {}) {
    const fwin = new AppWindow(this.appCtx, { incognito });
    this.windows.push(fwin);
    const list = urls.length ? urls : ['biclutch://home'];
    const history = this.appCtx.stores.history;
    list.forEach((u, i) => fwin.tabs.create(u, {
      background: i !== activeIndex,
      lazy: true, // only the active tab loads now; the rest load when opened
      title: history.titleOf(u),
    }));
    if (!fwin.tabs.active && fwin.tabs.tabs.length) fwin.tabs.activate(fwin.tabs.tabs[0].id);
    return fwin;
  }

  remove(fwin) {
    const idx = this.windows.indexOf(fwin);
    if (idx >= 0) this.windows.splice(idx, 1);
  }

  focused() {
    return this.windows.find((w) => w.id === this.focusedId) || this.windows[this.windows.length - 1] || null;
  }

  byChromeWebContents(wc) {
    return this.windows.find((w) => w.chromeView.webContents.id === wc.id) || null;
  }

  byPanelWebContents(wc) {
    return this.windows.find((w) => w.panelView && !w.panelView.webContents.isDestroyed()
      && w.panelView.webContents.id === wc.id) || null;
  }

  byTabWebContents(wc) {
    for (const w of this.windows) {
      const tab = w.tabs.byWebContentsId(wc.id);
      if (tab) return { win: w, tab };
    }
    return null;
  }

  broadcast(channel, payload) {
    for (const w of this.windows) w.sendChrome(channel, payload);
  }

  /** Applies Settings > Privacy to every open tab and panel. */
  applyPrivacy() {
    const settings = this.appCtx.stores.settings.get();
    for (const w of this.windows) w.applyPrivacy(settings);
  }

  saveSession() {
    const wins = this.windows
      .filter((w) => !w.incognito)
      .map((w) => ({
        tabs: w.tabs.tabs.map((t) => t.currentUrl()).filter((u) => u && !u.startsWith('devtools:')),
        active: Math.max(0, w.tabs.tabs.findIndex((t) => t.id === w.tabs.activeId)),
      }))
      .filter((w) => w.tabs.length);
    this.appCtx.stores.session.replace({ windows: wins });
  }

  /** True when restore() would bring back tabs from session.json. */
  hasSavedSession() {
    const saved = this.appCtx.stores.session.get().windows || [];
    return !!this.appCtx.stores.settings.get().restoreSession && saved.length > 0;
  }

  restore() {
    if (this.hasSavedSession()) {
      for (const w of this.appCtx.stores.session.get().windows) this.create({ urls: w.tabs, activeIndex: w.active || 0 });
    } else {
      this.create({});
    }
  }
}

module.exports = { AppWindow, WindowManager, TOP_CHROME, AGENT_BAR, PANEL_WIDTH, pagesModule: pages };
