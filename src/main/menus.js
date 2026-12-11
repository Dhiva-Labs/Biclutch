'use strict';

// Application menu (accelerators), hamburger menu and page context menus.

const { Menu, clipboard, app } = require('electron');
const { searchUrl } = require('./omni');
const { webMayOpen, schemeOf } = require('./tabs');

/**
 * True when "Save Image" may download `url` from a page: web, data: and
 * blob: images only, never a local file or an internal page.
 */
function mayDownloadFromPage(url) {
  return ['http', 'https', 'data', 'blob'].includes(schemeOf(url));
}

/** The address of the page in `tab`, or '' when it can't be told. */
function pageUrlOf(tab) {
  try {
    if (typeof tab.currentUrl === 'function') return tab.currentUrl() || '';
    return (tab.wc && typeof tab.wc.getURL === 'function' && tab.wc.getURL()) || '';
  } catch {
    return '';
  }
}

/** The host of `url` for a menu label, or ''. */
function hostLabel(url) {
  try { return new URL(url).hostname || ''; } catch { return ''; }
}

// macOS takes the first menu as the app's own and keeps Cmd+Tab (app
// switcher), Cmd+H (hide) and F11 (show desktop) for itself; see template().
const IS_MAC = process.platform === 'darwin';

function buildMenus(ctx) {
  const withWin = (fn) => () => {
    const w = ctx.wm.focused();
    if (w) fn(w);
  };
  const withTab = (fn) => withWin((w) => {
    const t = w.tabs.active;
    if (t) fn(t, w);
  });

  const actions = {
    newTab: withWin((w) => { w.tabs.create('biclutch://home'); w.focusOmni(); }),
    newWindow: () => ctx.wm.create({}),
    newIncognito: () => ctx.wm.create({ incognito: true }),
    closeTab: withWin((w) => { if (w.tabs.active) w.tabs.close(w.tabs.activeId); }),
    reopenTab: withWin((w) => w.tabs.reopen()),
    back: withTab((t) => { try { t.wc.navigationHistory.goBack(); } catch { /* nothing */ } }),
    forward: withTab((t) => { try { t.wc.navigationHistory.goForward(); } catch { /* nothing */ } }),
    reload: withTab((t) => t.wc.reload()),
    forceReload: withTab((t) => t.wc.reloadIgnoringCache()),
    stop: withTab((t) => t.wc.stop()),
    home: withTab((t) => t.load('biclutch://home')),
    focusOmni: withWin((w) => w.focusOmni()),
    find: withWin((w) => w.sendChrome('chrome:find-open')),
    zoom: (delta) => withTab((t, w) => {
      const level = delta === 0 ? 0 : t.wc.getZoomLevel() + delta;
      t.wc.setZoomLevel(level);
      w.tabs.sync(t); // the address bar shows a zoom chip while not at 100%
    })(),
    fullscreen: withWin((w) => w.win.setFullScreen(!w.win.isFullScreen())),
    devtools: withTab((t) => t.wc.toggleDevTools()),
    reader: withTab(async (t, w) => {
      const url = t.wc.getURL();
      if (url.startsWith('biclutch://')) return;
      const id = await ctx.reader.extract(t.wc);
      if (id) w.tabs.create(`biclutch://reader#${id}`);
      else w.sendChrome('toast', { text: 'Reader view is not available for this page' });
    }),
    bookmark: withTab((t, w) => {
      const url = t.wc.getURL();
      if (!/^https?:/.test(url)) return;
      const starred = ctx.stores.bookmarks.toggle(url, t.wc.getTitle());
      w.sendChrome('toast', { text: starred ? 'Bookmark added' : 'Bookmark removed' });
      w.tabs.sync();
    }),
    openPage: (page) => withWin((w) => w.tabs.create(`biclutch://${page}`))(),
    print: withTab((t) => t.wc.print()),
    nextTab: withWin((w) => w.tabs.cycle(1)),
    prevTab: withWin((w) => w.tabs.cycle(-1)),
    tabIndex: (i) => withWin((w) => w.tabs.activateIndex(i))(),
    // Just browse / Browse with agents (ipc.js switchMode, set up after the menus).
    setMode: (mode) => {
      if (typeof ctx.setMode !== 'function') return;
      ctx.setMode(mode, ctx.wm.focused()).catch((err) => console.error('[mode] switch failed:', err.message));
    },
    toggleMode: () => actions.setMode(currentMode() === 'agents' ? 'browse' : 'agents'),
  };

  /** 'agents' or 'browse'; not chosen yet counts as browse. */
  function currentMode() {
    return ctx.stores.settings.get().mode === 'agents' ? 'agents' : 'browse';
  }

  /**
   * The two mode radio items. CmdOrCtrl+Shift+M sits on the one that is not
   * checked, so it switches to the other mode; syncMode() moves it after
   * each change. `register: false` only shows it (popup menus).
   */
  function modeItems({ register = true } = {}) {
    const mode = currentMode();
    const shortcut = (target) => (mode === target ? {} : { accelerator: 'CmdOrCtrl+Shift+M', registerAccelerator: register });
    return [
      { id: 'mode-browse', label: 'Just browse', type: 'radio', checked: mode === 'browse', ...shortcut('browse'), click: () => actions.setMode('browse') },
      { id: 'mode-agents', label: 'Browse with agents', type: 'radio', checked: mode === 'agents', ...shortcut('agents'), click: () => actions.setMode('agents') },
    ];
  }

  const template = () => [
    // macOS: the app's own menu comes first (About, Hide Cmd+H, Quit Cmd+Q);
    // without it, File would be shown as that menu.
    ...(IS_MAC ? [{ role: 'appMenu' }] : []),
    {
      label: 'File',
      submenu: [
        { label: 'New Tab', accelerator: 'CmdOrCtrl+T', click: actions.newTab },
        { label: 'New Window', accelerator: 'CmdOrCtrl+N', click: actions.newWindow },
        { label: 'New Private Window', accelerator: 'CmdOrCtrl+Shift+N', click: actions.newIncognito },
        { type: 'separator' },
        { label: 'Reopen Closed Tab', accelerator: 'CmdOrCtrl+Shift+T', click: actions.reopenTab },
        { label: 'Close Tab', accelerator: 'CmdOrCtrl+W', click: actions.closeTab },
        { type: 'separator' },
        { label: 'Print…', accelerator: 'CmdOrCtrl+P', click: actions.print },
        // On macOS Quit is in the app menu.
        ...(IS_MAC ? [] : [{ type: 'separator' }, { label: 'Quit', accelerator: 'CmdOrCtrl+Q', click: () => app.quit() }]),
      ],
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' }, { role: 'redo' }, { type: 'separator' },
        { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' },
        { type: 'separator' },
        { label: 'Find in Page…', accelerator: 'CmdOrCtrl+F', click: actions.find },
      ],
    },
    {
      label: 'View',
      submenu: [
        { label: 'Reload', accelerator: 'CmdOrCtrl+R', click: actions.reload },
        { label: 'Reload (F5)', accelerator: 'F5', click: actions.reload, visible: false },
        { label: 'Force Reload', accelerator: 'CmdOrCtrl+Shift+R', click: actions.forceReload },
        { type: 'separator' },
        { label: 'Zoom In', accelerator: 'CmdOrCtrl+=', click: () => actions.zoom(0.5) },
        { label: 'Zoom Out', accelerator: 'CmdOrCtrl+-', click: () => actions.zoom(-0.5) },
        { label: 'Reset Zoom', accelerator: 'CmdOrCtrl+0', click: () => actions.zoom(0) },
        { type: 'separator' },
        { label: 'Reader View', accelerator: 'CmdOrCtrl+Alt+R', click: actions.reader },
        { type: 'separator' },
        { label: 'Full Screen', accelerator: IS_MAC ? 'Ctrl+Cmd+F' : 'F11', click: actions.fullscreen },
        { label: 'Developer Tools', accelerator: 'F12', click: actions.devtools },
        { label: 'Developer Tools (Ctrl)', accelerator: 'CmdOrCtrl+Shift+I', click: actions.devtools, visible: false },
      ],
    },
    {
      label: 'Navigate',
      submenu: [
        { label: 'Back', accelerator: 'Alt+Left', click: actions.back },
        { label: 'Forward', accelerator: 'Alt+Right', click: actions.forward },
        { label: 'Home', accelerator: 'Alt+Home', click: actions.home },
        { type: 'separator' },
        { label: 'Focus Address Bar', accelerator: 'CmdOrCtrl+L', click: actions.focusOmni },
        { type: 'separator' },
        // Ctrl on every platform: Cmd+Tab switches apps on macOS.
        { label: 'Next Tab', accelerator: 'Ctrl+Tab', click: actions.nextTab },
        { label: 'Previous Tab', accelerator: 'Ctrl+Shift+Tab', click: actions.prevTab },
        ...[1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => ({
          label: `Tab ${n}`, accelerator: `CmdOrCtrl+${n}`, visible: false,
          click: () => actions.tabIndex(n - 1),
        })),
      ],
    },
    {
      label: 'Library',
      submenu: [
        { label: 'Bookmark This Page', accelerator: 'CmdOrCtrl+D', click: actions.bookmark },
        { label: 'Bookmarks', accelerator: 'CmdOrCtrl+Shift+O', click: () => actions.openPage('bookmarks') },
        // Cmd+H hides the app on macOS; Cmd+Y is History there, as in other browsers.
        { label: 'History', accelerator: IS_MAC ? 'Cmd+Y' : 'CmdOrCtrl+H', click: () => actions.openPage('history') },
        { label: 'Downloads', accelerator: 'CmdOrCtrl+J', click: () => actions.openPage('downloads') },
        { label: 'Agent Activity', click: () => actions.openPage('activity') },
        { type: 'separator' },
        { label: 'Settings', click: () => actions.openPage('settings') },
        { label: `About ${ctx.product.name}`, click: () => actions.openPage('about') },
      ],
    },
    {
      label: 'Agents',
      submenu: [
        ...modeItems(),
        { type: 'separator' },
        { label: 'Connect AI apps…', click: () => actions.openPage('connect') },
        { label: 'Agent Activity', click: () => actions.openPage('activity') },
      ],
    },
    // macOS: the standard Window menu (Minimize Cmd+M, Zoom, Bring All to Front).
    ...(IS_MAC ? [{ role: 'windowMenu' }] : []),
  ];

  Menu.setApplicationMenu(Menu.buildFromTemplate(template()));

  /** Rebuilds the application menu after the mode changed, so the right item is checked. */
  function syncMode() {
    Menu.setApplicationMenu(Menu.buildFromTemplate(template()));
  }

  function hamburgerMenu(fwin) {
    const menu = Menu.buildFromTemplate([
      { label: 'New Tab', click: actions.newTab },
      { label: 'New Window', click: actions.newWindow },
      { label: 'New Private Window', click: actions.newIncognito },
      { type: 'separator' },
      { label: 'Bookmarks', click: () => actions.openPage('bookmarks') },
      { label: 'History', click: () => actions.openPage('history') },
      { label: 'Downloads', click: () => actions.openPage('downloads') },
      // What the agent did and asked, in agents mode.
      { label: 'Agent Activity', visible: ctx.stores.settings.get().mode === 'agents', click: () => actions.openPage('activity') },
      { type: 'separator' },
      ...modeItems({ register: false }),
      { label: 'Connect AI apps…', click: () => actions.openPage('connect') },
      { type: 'separator' },
      { label: 'Zoom In', click: () => actions.zoom(0.5) },
      { label: 'Zoom Out', click: () => actions.zoom(-0.5) },
      { type: 'separator' },
      { label: 'Reader View', click: actions.reader },
      { label: 'Find in Page…', click: actions.find },
      { label: 'Print…', click: actions.print },
      { type: 'separator' },
      { label: 'Settings', click: () => actions.openPage('settings') },
      { label: `About ${ctx.product.name}`, click: () => actions.openPage('about') },
      { type: 'separator' },
      { label: 'Quit', click: () => app.quit() },
    ]);
    popup(menu, fwin);
  }

  function popup(menu, fwin) {
    try { menu.popup({ window: fwin.win }); }
    catch { menu.popup({}); }
  }

  function pageContextMenu(fwin, tab, params) {
    const items = [];
    const engine = ctx.stores.settings.get().searchEngine;
    // The page the link or image is on. A page may only have web addresses
    // opened in new tabs (internal pages only from internal pages), never a
    // local file: these items go through tabs.create, which Chromium's own
    // "Not allowed to load local resource" check doesn't see.
    const pageUrl = pageUrlOf(tab);

    // Pop-ups the page tried to open without a click (tabs.js blocked them).
    const blocked = Array.isArray(tab.blockedPopups) ? tab.blockedPopups : [];
    if (blocked.length) {
      const last = blocked[blocked.length - 1];
      const site = hostLabel(pageUrl);
      items.push(
        { label: `Open Blocked Pop-up (${hostLabel(last) || 'page'})`, click: () => fwin.tabs.openBlockedPopup(tab) },
        ...(site ? [{
          label: `Allow Pop-ups from ${site}`,
          click: () => {
            fwin.tabs.allowPopups(site);
            fwin.sendChrome('toast', { text: `Pop-ups from ${site} are allowed in this window` });
          },
        }] : []),
        { type: 'separator' },
      );
    }

    if (params.linkURL) {
      const link = params.linkURL;
      items.push(
        ...(webMayOpen(link, pageUrl) ? [{ label: 'Open Link in New Tab', click: () => fwin.tabs.create(link, { background: true }) }] : []),
        { label: 'Copy Link Address', click: () => clipboard.writeText(link) },
        // Turbo only fetches web addresses (downloads.js refuses others too).
        ...(['http', 'https'].includes(schemeOf(link)) ? [{
          label: 'Turbo Download Link',
          click: () => ctx.dl.startTurbo(link, tab.wc.session, { wc: tab.wc, incognito: !!fwin.incognito }),
        }] : []),
        { type: 'separator' },
      );
    }
    if (params.mediaType === 'image' && params.srcURL) {
      const src = params.srcURL;
      items.push(
        ...(webMayOpen(src, pageUrl) ? [{ label: 'Open Image in New Tab', click: () => fwin.tabs.create(src, { background: true }) }] : []),
        ...(mayDownloadFromPage(src) ? [{
          label: 'Save Image',
          click: () => {
            // The person's own download: not asked about in a tab an agent can use.
            ctx.dl.markPersonDownload(tab.wc, src);
            tab.wc.downloadURL(src);
          },
        }] : []),
        { label: 'Copy Image', click: () => tab.wc.copyImageAt(params.x, params.y) },
        { label: 'Copy Image Address', click: () => clipboard.writeText(src) },
        { type: 'separator' },
      );
    }
    if (params.selectionText && params.selectionText.trim()) {
      const sel = params.selectionText.trim();
      const short = sel.length > 30 ? sel.slice(0, 30) + '…' : sel;
      items.push(
        { role: 'copy' },
        { label: `Search for “${short}”`, click: () => fwin.tabs.create(searchUrl(engine, sel), { background: true }) },
        { type: 'separator' },
      );
    }
    if (params.isEditable) {
      items.push({ role: 'undo' }, { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' }, { type: 'separator' });
    }
    if (!params.linkURL && !params.selectionText && params.mediaType === 'none' && !params.isEditable) {
      items.push(
        { label: 'Back', enabled: tab.snapshot(fwin.tabs.activeId, ctx.stores.bookmarks).canBack, click: actions.back },
        { label: 'Forward', enabled: tab.snapshot(fwin.tabs.activeId, ctx.stores.bookmarks).canFwd, click: actions.forward },
        { label: 'Reload', click: actions.reload },
        { type: 'separator' },
        { label: 'Bookmark This Page', click: actions.bookmark },
        { label: 'Reader View', click: actions.reader },
        { label: 'Print…', click: actions.print },
        { type: 'separator' },
      );
    }
    items.push({ label: 'Inspect Element', click: () => tab.wc.inspectElement(params.x, params.y) });
    popup(Menu.buildFromTemplate(items), fwin);
  }

  return { actions, hamburgerMenu, pageContextMenu, syncMode };
}

module.exports = { buildMenus, mayDownloadFromPage };
