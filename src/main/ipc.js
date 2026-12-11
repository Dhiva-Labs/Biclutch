'use strict';

// All IPC between the chrome UI / internal pages and the main process.
// Chrome channels are only honoured for registered chrome views; page
// channels are only honoured for biclutch:// senders.

const { ipcMain, app, dialog, nativeTheme, shell } = require('electron');
const { resolveOmniInput, SEARCH_ENGINES } = require('./omni');
const { PROVIDERS } = require('./doh');
const { clearSiteData } = require('./sitedata');
const { createClients } = require('./agent/clients');
const { cleanPrivacyPatch } = require('./hardening');

const MODES = new Set(['browse', 'agents']);
// "Clear browsing data > Cookies" and the shield's "Clear cookies & site
// data" call clearStorageData() with no list of storage types: Electron then
// clears every kind, including ones a list can't name (origin-private files,
// extra storage buckets from navigator.storageBuckets), so no copy of a
// tracking ID is left to bring the others back. The HTTP cache is separate.
// Chromium can't clear one origin's sessionStorage, and the shield reloads
// the same tab, which keeps it: the shield empties it from this isolated
// world (the page's scripts can't replace clear() there), waiting at most
// SESSION_CLEAR_MS, since Electron holds such calls while a page loads.
const SESSION_CLEAR_WORLD = 1779;
const SESSION_CLEAR_MS = 1500;
const MODE_TOASTS = {
  browse: 'Agents are off. Biclutch is in Just browse mode.',
  agents: 'Agents are on.',
};

/** Settings for an internal page: the agent token only ever goes through pages:agents-info. */
function withoutToken(s) {
  return { ...s, agents: { ...(s && s.agents), token: undefined } };
}

function registerIpc(ctx) {
  const { wm, stores, blocker, dl, menus, reader, doh, agents, assistant } = ctx;

  const chromeWin = (event) => wm.byChromeWebContents(event.sender);
  const requireChrome = (event) => {
    const w = chromeWin(event);
    if (!w) throw new Error('not a chrome sender');
    return w;
  };
  const requirePages = (event) => {
    const frame = event.senderFrame;
    const url = (frame && frame.url) || '';
    const top = (frame && frame.top && frame.top.url) || '';
    // Both the calling frame and its top-level page must be internal.
    if (!url.startsWith('biclutch://') || !top.startsWith('biclutch://')) throw new Error('not an internal page');
    return url;
  };
  // The assistant panel's own view (biclutch://panel), never a tab.
  const requirePanel = (event) => {
    requirePages(event);
    const w = wm.byPanelWebContents(event.sender);
    if (!w) throw new Error('not the assistant panel');
    return w;
  };

  // A snap has its own home folder, so the configs it would write are not
  // the ones other apps read: those buttons are not offered there.
  const inSnap = () => typeof ctx.runningInSnap === 'function' && ctx.runningInSnap() === true;

  // The AI apps biclutch://connect adds Biclutch to (src/main/agent/clients.js).
  const clients = createClients({
    stdioCommand: () => agents.stdioCommand(),
    desktopConfigPath: () => agents.desktopConfigPath(),
    inSnap,
  });
  ctx.clients = clients;

  // ---------- mode switch (docs/agent-mode.md, "Mode switch") ----------

  const liveWindow = (w) => (w && wm.windows.includes(w) ? w : null);

  /**
   * The first time agents are turned on with no AI app connected, the
   * connect hub opens in `w` (or another normal window). Remembered in
   * settings.agents.connectHubShown. True when it opened.
   */
  function openConnectHubOnce(w) {
    const s = stores.settings.get();
    if (s.agents && s.agents.connectHubShown === true) return false;
    let list;
    try {
      list = clients.list();
    } catch {
      return false;
    }
    if (list.some((c) => c.connected)) return false;
    const target = liveWindow(w) && !w.incognito ? w : wm.windows.find((x) => !x.incognito);
    if (!target) return false;
    target.tabs.openOrActivate('biclutch://connect');
    stores.settings.set({ agents: { connectHubShown: true } });
    stores.settings.flush();
    return true;
  }

  /** In Just browse the assistant stops its runs and closes its panels (host.js modeChanged). */
  function assistantModeChanged() {
    if (!assistant || typeof assistant.modeChanged !== 'function') return;
    try { assistant.modeChanged(); } catch (err) { console.error('[mode] assistant:', err.message); }
  }

  /**
   * Just browse or Browse with agents, from the toolbar switch, the menus or
   * Ctrl+Shift+M. Saves settings.mode, starts or stops the agent connection
   * (Just browse takes every tab back and stops the background engine, and
   * the assistant stops and closes its panels), and
   * tells `w` (the window it came from, else the focused one) with a toast.
   * agent:state carries the new mode to every window. Resolves status().
   */
  async function switchMode(mode, w) {
    if (!MODES.has(mode)) throw new Error('unknown mode');
    const before = stores.settings.get().mode;
    stores.settings.set({ mode });
    stores.settings.flush();
    await agents.applyMode();
    assistantModeChanged();
    if (menus && typeof menus.syncMode === 'function') menus.syncMode();
    // A later switch already changed it again: that one tells the person.
    if (stores.settings.get().mode !== mode || before === mode) return agents.status();
    const win = liveWindow(w) || wm.focused();
    const st = agents.status();
    let text = MODE_TOASTS[mode];
    if (mode === 'agents' && !st.running && st.error) text = `Agents are on, but the agent connection couldn't start: ${st.error}`;
    if (win) win.sendChrome('toast', { text });
    if (mode === 'agents') openConnectHubOnce(win);
    return agents.status();
  }
  ctx.setMode = switchMode;

  ipcMain.on('mode:set', (event, mode) => {
    const w = requireChrome(event);
    if (!MODES.has(mode)) return;
    switchMode(mode, w).catch((err) => console.error('[mode] switch failed:', err.message));
  });

  // ---------- chrome UI ----------

  ipcMain.on('omni:resolve', (event, text) => {
    const w = requireChrome(event);
    const resolved = resolveOmniInput(text, stores.settings.get().searchEngine);
    if (!resolved) return;
    const tab = w.tabs.active || w.tabs.create();
    tab.load(resolved.url, { httpsFallback: !!resolved.httpsFallback });
    tab.wc.focus();
  });

  ipcMain.handle('omni:suggest', (event, text) => {
    requireChrome(event);
    const s = stores.settings.get();
    const engineName = (SEARCH_ENGINES[s.searchEngine] || SEARCH_ENGINES.ddg).name;
    const resolved = resolveOmniInput(text, s.searchEngine);
    const rows = [];
    if (!resolved) return rows;
    if (resolved.kind === 'search') {
      rows.push({ type: 'search', text: `Search ${engineName} for “${text.trim()}”`, url: resolved.url });
    } else {
      rows.push({ type: 'url', text: resolved.url, url: resolved.url, fallback: !!resolved.httpsFallback });
    }
    for (const h of stores.history.suggest(text, 5)) {
      rows.push({ type: 'history', text: h.title, detail: h.url, url: h.url });
    }
    for (const b of stores.bookmarks.suggest(text, 3)) {
      if (!rows.some((r) => r.url === b.url)) {
        rows.push({ type: 'bookmark', text: b.title, detail: b.url, url: b.url });
      }
    }
    if (resolved.kind !== 'search') {
      rows.push({ type: 'search', text: `Search ${engineName} for “${text.trim()}”`, url: null, query: text.trim() });
    }
    return rows.slice(0, 9);
  });

  ipcMain.on('omni:navigate', (event, url) => {
    const w = requireChrome(event);
    const tab = w.tabs.active || w.tabs.create();
    tab.load(url);
    tab.wc.focus();
  });

  ipcMain.on('tabs:new', (event, url) => {
    const w = requireChrome(event);
    w.tabs.create(url || 'biclutch://home');
    if (!url) w.focusOmni();
  });
  ipcMain.on('tabs:close', (event, id) => requireChrome(event).tabs.close(id));
  ipcMain.on('tabs:activate', (event, id) => requireChrome(event).tabs.activate(id));
  ipcMain.on('tabs:reopen', (event) => requireChrome(event).tabs.reopen());
  ipcMain.on('tabs:move', (event, { id, index } = {}) => requireChrome(event).tabs.move(id, index));
  ipcMain.on('tabs:mute', (event, id) => {
    const w = requireChrome(event);
    const t = w.tabs.byWebContentsId(id);
    if (t) { t.wc.setAudioMuted(!t.wc.isAudioMuted()); w.tabs.sync(t); }
  });
  ipcMain.on('tabs:zoom-reset', (event) => {
    const w = requireChrome(event);
    const t = w.tabs.active;
    if (t) { t.wc.setZoomLevel(0); w.tabs.sync(t); }
  });

  ipcMain.on('nav:go', (event, dir) => {
    const w = requireChrome(event);
    const t = w.tabs.active;
    if (!t) return;
    try {
      if (dir === 'back') t.wc.navigationHistory.goBack();
      else if (dir === 'forward') t.wc.navigationHistory.goForward();
      else if (dir === 'reload') t.wc.reload();
      else if (dir === 'stop') t.wc.stop();
      else if (dir === 'home') t.load('biclutch://home');
    } catch { /* no history */ }
  });

  ipcMain.handle('tab:star', (event) => {
    const w = requireChrome(event);
    const t = w.tabs.active;
    if (!t) return false;
    const url = t.wc.getURL();
    if (!/^https?:/.test(url)) return false;
    const starred = stores.bookmarks.toggle(url, t.wc.getTitle());
    w.tabs.sync();
    return starred;
  });

  ipcMain.handle('shield:info', (event) => {
    const w = requireChrome(event);
    const t = w.tabs.active;
    let host = '';
    try { host = new URL(t ? t.wc.getURL() : '').hostname; } catch { /* internal page */ }
    return {
      enabled: stores.settings.get().adblockEnabled && blocker.ready,
      host,
      siteAllowed: blocker.isSiteAllowlisted(host),
      count: t ? t.blocked : 0,
      total: blocker.totalBlocked,
    };
  });

  ipcMain.handle('shield:toggle-site', (event) => {
    const w = requireChrome(event);
    const t = w.tabs.active;
    let host = '';
    try { host = new URL(t ? t.wc.getURL() : '').hostname; } catch { return null; }
    if (!host) return null;
    const nowAllowed = blocker.toggleSite(host);
    if (t) t.wc.reload();
    return nowAllowed;
  });

  ipcMain.handle('shield:clear-site', async (event) => {
    const w = requireChrome(event);
    const t = w.tabs.active;
    if (!t) return null;
    const url = t.wc.getURL();
    // The site's cookies and every kind of storage of the page's origin
    // (sitedata.js names no storage types), then its sessionStorage.
    const site = await clearSiteData(t.wc.session, url);
    if (!site) return site;
    await emptySessionStorage(t.wc);
    t.wc.reload();
    return site;
  });

  /** Empties the main frame's sessionStorage (see SESSION_CLEAR_WORLD); never throws or hangs. */
  function emptySessionStorage(wc) {
    let call;
    try {
      call = Promise.resolve(wc.executeJavaScriptInIsolatedWorld(SESSION_CLEAR_WORLD, [{ code: 'try { sessionStorage.clear(); } catch (e) { }' }]));
    } catch {
      return Promise.resolve();
    }
    let timer;
    const late = new Promise((resolve) => { timer = setTimeout(resolve, SESSION_CLEAR_MS); });
    return Promise.race([call.catch(() => { }), late]).finally(() => clearTimeout(timer));
  }

  ipcMain.on('find:start', (event, { text, forward, first }) => {
    const w = requireChrome(event);
    const t = w.tabs.active;
    if (t && text) t.wc.findInPage(text, { forward: forward !== false, findNext: !!first });
  });
  ipcMain.on('find:stop', (event, keep) => {
    const w = requireChrome(event);
    const t = w.tabs.active;
    if (t) t.wc.stopFindInPage(keep ? 'keepSelection' : 'clearSelection');
    if (t) t.wc.focus();
  });

  ipcMain.on('chrome:overlay', (event, px) => requireChrome(event).setOverlay(px));

  // ---------- agent hand-off (docs/agent-mode.md) ----------

  ipcMain.on('agent:toggle-share', (event) => agents.toggleShare(requireChrome(event)));
  ipcMain.on('panel:toggle', (event) => requireChrome(event).togglePanel());
  ipcMain.on('agent:take-back', (event, tabId) => {
    const w = requireChrome(event);
    const tab = w.tabs.byWebContentsId(Number(tabId));
    if (tab) agents.takeBack(tab, 'person');
  });
  // The person's answer to "Your agent wants to ...": only the chrome of the
  // window that shows the tab can give it, and anything but allow: true is no.
  ipcMain.on('agent:approve', (event, arg) => {
    const w = requireChrome(event);
    const { id, allow } = arg && typeof arg === 'object' ? arg : {};
    if (typeof id === 'string') agents.approve(id, allow === true, w);
  });
  // Stop on a background tab (agent:state.background): closes its page.
  ipcMain.on('agent:background-stop', (event, tabId) => {
    requireChrome(event);
    agents.stopBackground(Number(tabId));
  });
  // Take over (agent bar, background chip menu): the tab becomes the
  // person's own, in the window whose chrome asked.
  ipcMain.on('agent:take-over', (event, tabId) => {
    const w = requireChrome(event);
    const id = Number(tabId);
    if (!Number.isInteger(id) || typeof agents.takeOver !== 'function') return;
    // A background tab taken over from a private window's chip opens in a
    // normal window: it carries the site's sign-in.
    const target = w.incognito ? (wm.windows.find((x) => !x.incognito) || w) : w;
    Promise.resolve()
      .then(() => agents.takeOver(target, id))
      .catch((err) => console.error('[agents] take over failed:', err && err.message));
  });

  ipcMain.on('win:ctl', (event, op) => {
    const w = requireChrome(event);
    if (op === 'min') w.win.minimize();
    else if (op === 'max') w.win.isMaximized() ? w.win.unmaximize() : w.win.maximize();
    else if (op === 'close') w.win.close();
  });

  ipcMain.on('menu:popup', (event) => menus.hamburgerMenu(requireChrome(event)));
  ipcMain.on('settings:open', (event) => requireChrome(event).tabs.create('biclutch://settings'));
  ipcMain.on('downloads:open', (event) => requireChrome(event).tabs.create('biclutch://downloads'));

  // ---------- web pages (cosmetic blocking, see preload-pages.js) ----------

  const frameUrls = (event, claimed) => {
    let url = '';
    let top = '';
    try {
      url = (event.senderFrame && event.senderFrame.url) || '';
      top = (event.senderFrame && event.senderFrame.top && event.senderFrame.top.url) || '';
    } catch { /* frame gone */ }
    // During the preload the frame may not report its new URL yet.
    if (!url && typeof claimed === 'string') url = claimed;
    return { url, top: top || url };
  };

  ipcMain.on('adblock:cosmetics', (event, claimed) => {
    let payload = null;
    try {
      const { url, top } = frameUrls(event, claimed);
      payload = blocker.cosmetics(url, top);
    } catch { /* never leave a sync sender hanging */ }
    event.returnValue = payload;
  });

  ipcMain.handle('adblock:dom', (event, claimed, features) => {
    const { url, top } = frameUrls(event, claimed);
    return blocker.domStyles(url, top, features && typeof features === 'object' ? features : {});
  });

  // ---------- internal pages ----------

  ipcMain.handle('pages:boot', (event) => {
    requirePages(event);
    const s = stores.settings.get();
    return {
      // The agent token is fetched only through pages:agents-info.
      settings: withoutToken(s),
      // Settings > Privacy: the third-party cookie mode Chromium started
      // with (its launch switch needs a restart to change), and the opt-in
      // update check's last answer ({ enabled: false } while it is off).
      privacyRuntime: {
        thirdPartyCookiesAtLaunch: ctx.thirdPartyCookiesAtLaunch || 'allow',
        update: ctx.updates ? ctx.updates.status() : { enabled: false },
      },
      searchEngines: Object.entries(SEARCH_ENGINES).map(([id, e]) => ({ id, name: e.name })),
      dohProviders: Object.entries(PROVIDERS).map(([id, p]) => ({ id, name: p.name })),
      versions: {
        app: app.getVersion(),
        electron: process.versions.electron,
        chrome: process.versions.chrome,
        node: process.versions.node,
      },
      adblockReady: blocker.ready,
      downloadDir: dl.dir(),
      productName: ctx.product.name,
    };
  });

  ipcMain.handle('pages:set-settings', async (event, patch) => {
    requirePages(event);
    if (!patch || typeof patch !== 'object') return withoutToken(stores.settings.get());
    const allowed = ['searchEngine', 'theme', 'adblockEnabled', 'adblockAllowlist', 'doh', 'httpsOnly', 'turboSegments', 'restoreSession', 'tabWheel', 'privacy'];
    const clean = {};
    for (const k of allowed) if (k in patch) clean[k] = patch[k];
    if ('tabWheel' in clean && !['auto', 'scroll', 'switch'].includes(clean.tabWheel)) delete clean.tabWheel;
    // Only known privacy keys with allowed values (src/main/hardening.js).
    if ('privacy' in clean) {
      const p = cleanPrivacyPatch(clean.privacy);
      if (p) clean.privacy = p;
      else delete clean.privacy;
    }
    const before = stores.settings.get().privacy || {};
    const wasChecking = before.updateCheck === true;
    const s = stores.settings.set(clean);
    if ('tabWheel' in clean) wm.broadcast('chrome:settings', { tabWheel: s.tabWheel });
    if ('doh' in clean) doh.apply(app, s.doh);
    if ('theme' in clean) nativeTheme.themeSource = s.theme === 'system' ? 'system' : s.theme;
    if (!('privacy' in clean)) return withoutToken(s);
    stores.settings.flush();
    // Third-party cookies and WebRTC take effect for the next request and
    // the next RTCPeerConnection, in every tab and private window.
    if (typeof ctx.applyPrivacy === 'function') ctx.applyPrivacy();
    let update = ctx.updates ? ctx.updates.status() : { enabled: false };
    // Just turned on: check now if a day has passed since the last check.
    if (ctx.updates && clean.privacy.updateCheck === true && !wasChecking) {
      const res = await Promise.race([
        ctx.updates.checkIfDue(),
        new Promise((r) => { const timer = setTimeout(() => r(null), 20000); if (timer.unref) timer.unref(); }),
      ]);
      update = (res && res.status) || ctx.updates.status();
    }
    return { ...withoutToken(s), privacyRuntime: { thirdPartyCookiesAtLaunch: ctx.thirdPartyCookiesAtLaunch || 'allow', update } };
  });

  ipcMain.handle('pages:agents-info', (event) => { requirePages(event); return agents.connectionInfo(); });
  ipcMain.handle('pages:set-mode', async (event, mode) => {
    requirePages(event);
    if (!MODES.has(mode)) throw new Error('unknown mode');
    stores.settings.set({ mode });
    stores.settings.flush();
    await agents.applyMode();
    assistantModeChanged();
    if (menus && typeof menus.syncMode === 'function') menus.syncMode();
    return agents.connectionInfo();
  });
  ipcMain.handle('pages:agents-regenerate-token', (event) => { requirePages(event); return agents.regenerateToken(); });
  ipcMain.handle('pages:agents-blocked', (event, list) => { requirePages(event); return agents.setBlockedHosts(list); });
  ipcMain.handle('pages:agents-confirm-risky', (event, value) => {
    requirePages(event);
    if (typeof value !== 'boolean') throw new Error('Expected true or false.');
    return agents.setConfirmRisky(value);
  });
  // biclutch://activity: newest first, from memory only.
  ipcMain.handle('pages:agent-activity', (event) => { requirePages(event); return agents.activityLog(); });
  // Take over from biclutch://activity: a visible tab opens in the window
  // that shows the activity page (the focused normal window otherwise).
  ipcMain.handle('pages:agent-take-over', async (event, tabId) => {
    requirePages(event);
    const id = Number(tabId);
    if (!Number.isInteger(id)) throw new Error('tabId must be a number.');
    if (typeof agents.takeOver !== 'function') throw new Error('Take over is not available.');
    // Never a private window: the tab carries the site's sign-in.
    const found = wm.byTabWebContents(event.sender);
    const focused = wm.focused();
    const win = (found && !found.win.incognito && found.win)
      || (focused && !focused.incognito ? focused : wm.windows.find((x) => !x.incognito));
    if (!win) throw new Error('No window to open the tab in.');
    return agents.takeOver(win, id);
  });
  // Background tabs, as in agent:state.background; Stop closes one and returns the list.
  ipcMain.handle('pages:agent-background', (event) => { requirePages(event); return agents.backgroundList(); });
  ipcMain.handle('pages:agent-background-stop', (event, tabId) => {
    requirePages(event);
    agents.stopBackground(Number(tabId));
    return agents.backgroundList();
  });

  // AI apps (biclutch://connect). The page asks the person first. Each
  // answers the whole list: [{ id, name, installed, connected, detail,
  // method, needsRestart, error }]. A failed connect or disconnect throws a
  // short message.
  ipcMain.handle('pages:clients-list', (event) => { requirePages(event); return clients.list(); });
  ipcMain.handle('pages:clients-connect', (event, id) => { requirePages(event); return clients.connect(id); });
  ipcMain.handle('pages:clients-disconnect', (event, id) => { requirePages(event); return clients.disconnect(id); });

  // Claude Desktop's config (docs/assistant.md). The page asks the person first.
  // Not offered in a snap (inSnap above).
  const SNAP_DESKTOP = 'Biclutch runs as a Snap, which can\'t change Claude Desktop\'s settings. '
    + 'Add the Claude Desktop JSON to its config file yourself.';
  ipcMain.handle('pages:agents-desktop-status', (event) => {
    requirePages(event);
    const st = agents.desktopStatus();
    return inSnap() ? { ...st, supported: false, reason: SNAP_DESKTOP } : st;
  });
  ipcMain.handle('pages:agents-desktop-install', (event) => {
    requirePages(event);
    if (inSnap()) throw new Error(SNAP_DESKTOP);
    return agents.installDesktop();
  });
  ipcMain.handle('pages:agents-desktop-remove', (event) => {
    requirePages(event);
    if (inSnap()) throw new Error(SNAP_DESKTOP);
    return agents.removeDesktop();
  });

  // ---------- assistant panel (biclutch://panel) ----------

  ipcMain.handle('pages:assistant-state', (event) => {
    requirePages(event);
    // A closing window's panel asks once more as it hides: answer it quietly
    // instead of logging an error. A tab still gets the error.
    if (!wm.byPanelWebContents(event.sender) && !wm.byTabWebContents(event.sender)) return null;
    return assistant.state(requirePanel(event));
  });
  ipcMain.handle('pages:assistant-send', (event, text) => assistant.send(requirePanel(event), text));
  ipcMain.handle('pages:assistant-stop', (event) => assistant.stop(requirePanel(event)));
  ipcMain.handle('pages:assistant-reset', (event) => assistant.reset(requirePanel(event)));
  ipcMain.handle('pages:assistant-handoff', (event) => assistant.handoff(requirePanel(event)));
  ipcMain.handle('pages:assistant-open-settings', (event) => {
    requirePanel(event).tabs.create('biclutch://settings');
    return true;
  });

  // ---------- assistant settings (keys never leave the main process) ----------

  ipcMain.handle('pages:assistant-settings', (event) => { requirePages(event); return assistant.settingsInfo(); });
  ipcMain.handle('pages:assistant-save', (event, patch) => { requirePages(event); return assistant.save(patch); });
  ipcMain.handle('pages:assistant-set-key', (event, arg) => {
    requirePages(event);
    const { provider, key, sessionOnly } = arg && typeof arg === 'object' ? arg : {};
    // The host checks sessionOnly is a boolean.
    return assistant.setKey(provider, key, sessionOnly === undefined ? undefined : { sessionOnly });
  });
  ipcMain.handle('pages:assistant-clear-key', (event, provider) => { requirePages(event); return assistant.clearKey(provider); });
  ipcMain.handle('pages:assistant-models', (event, arg) => {
    requirePages(event);
    const { provider, baseUrl } = arg && typeof arg === 'object' ? arg : {};
    return assistant.models({ provider, baseUrl });
  });
  ipcMain.handle('pages:assistant-test', (event) => { requirePages(event); return assistant.test(); });

  ipcMain.handle('pages:history', (event, q) => { requirePages(event); return stores.history.query(q, 300); });
  ipcMain.handle('pages:history-delete', (event, url) => { requirePages(event); stores.history.remove(url); return true; });
  ipcMain.handle('pages:history-clear', (event) => { requirePages(event); stores.history.clear(); return true; });

  ipcMain.handle('pages:bookmarks', (event) => { requirePages(event); return stores.bookmarks.list(); });
  ipcMain.handle('pages:bookmark-delete', (event, idOrUrl) => { requirePages(event); return stores.bookmarks.remove(idOrUrl); });

  // The page's own session: a private window's downloads page lists, acts on
  // and clears that window's downloads, and no other page sees them.
  ipcMain.handle('pages:downloads', (event) => { requirePages(event); return dl.list({ session: event.sender.session }); });
  ipcMain.handle('pages:download-action', (event, { id, action }) => { requirePages(event); return dl.action(id, action, { session: event.sender.session }); });
  ipcMain.handle('pages:downloads-clear', (event) => { requirePages(event); dl.clearFinished({ session: event.sender.session }); return true; });

  ipcMain.handle('pages:top-sites', (event) => { requirePages(event); return stores.history.topSites(8); });
  ipcMain.handle('pages:stats', (event) => {
    requirePages(event);
    return { blockedTotal: blocker.totalBlocked, adblockEnabled: stores.settings.get().adblockEnabled };
  });

  ipcMain.handle('pages:navigate', (event, input) => {
    requirePages(event);
    const resolved = typeof input === 'string' && /^(https?|biclutch):/i.test(input)
      ? { url: input }
      : resolveOmniInput(String(input || ''), stores.settings.get().searchEngine);
    if (resolved) event.sender.loadURL(resolved.url).catch(() => { });
    return true;
  });

  ipcMain.handle('pages:reader-get', (event, id) => { requirePages(event); return reader.get(id); });

  ipcMain.handle('pages:set-default', async (event) => {
    requirePages(event);
    // A Microsoft Store (MSIX) install writes into a private registry hive, so
    // app.setAsDefaultProtocolClient() would report success without changing
    // anything. Send the user to Windows' own Default apps page instead.
    if (process.windowsStore) {
      shell.openExternal('ms-settings:defaultapps').catch(() => { });
      return false;
    }
    const a = app.setAsDefaultProtocolClient('http');
    const b = app.setAsDefaultProtocolClient('https');
    return a && b;
  });

  ipcMain.handle('pages:clear-data', async (event, what) => {
    requirePages(event);
    const ses = event.sender.session;
    if (what.cache) await ses.clearCache();
    // Cookies and every kind of site storage (see the note at the top).
    if (what.cookies) await ses.clearStorageData();
    if (what.history) stores.history.clear();
    return true;
  });

  ipcMain.handle('pages:choose-download-dir', async (event) => {
    requirePages(event);
    const w = wm.focused();
    const res = await dialog.showOpenDialog(w ? w.win : undefined, {
      properties: ['openDirectory', 'createDirectory'],
      defaultPath: dl.dir(),
    });
    if (!res.canceled && res.filePaths[0]) {
      stores.settings.set({ downloadDir: res.filePaths[0] });
    }
    return dl.dir();
  });
}

module.exports = { registerIpc };
