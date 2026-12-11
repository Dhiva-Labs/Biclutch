'use strict';

// The toolbar is served by the biclutch: scheme, so the
// GrantFileProtocolExtraPrivileges fuse can be off (review round 3):
//   - windows.js loads it from biclutch://toolbar/<folder>/chrome.html, never
//     with loadFile or from file:, and only its own view has its preload;
//   - that view never navigates away or opens windows;
//   - its preload sends, invokes and listens to no pages: channel;
//   - pages.js serves chrome.html only to a load windows.js asked for, never
//     to a request with a User-Agent, and only chrome.html, chrome.css and
//     chrome.js from this launch's folder;
//   - every file is read with fs (inside app.asar when packaged), never
//     through net.fetch of a file: URL;
//   - package.json turns the fuse off and CI checks it on every platform;
//   - the toolbar's downloads badge counts only its own window's downloads.

const { test, describe } = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('events');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const SRC = path.join(ROOT, 'src');
const UI = path.join(SRC, 'ui');
const CHROME_PRELOAD = path.join(UI, 'preload-chrome.js');

/** Forgets every module under src/, so the next require sees the current fake electron. */
function forgetSrc() {
  for (const key of Object.keys(require.cache)) {
    if (key.startsWith(SRC + path.sep)) delete require.cache[key];
  }
}

function withElectron(fake, fn) {
  const electronKey = require.resolve('electron');
  const prev = require.cache[electronKey];
  forgetSrc();
  require.cache[electronKey] = { id: electronKey, filename: electronKey, loaded: true, exports: fake, children: [], paths: [] };
  try {
    return fn();
  } finally {
    if (prev) require.cache[electronKey] = prev;
    else delete require.cache[electronKey];
  }
}

/** net.fetch must never be used to read Biclutch's own files. */
function netThatRefuses(calls) {
  return {
    fetch: async (url) => {
      calls.push(String(url));
      throw new Error('net.fetch was used: ' + url);
    },
  };
}

// ---------------------------------------------------------------------------
// Fake Electron for windows.js
// ---------------------------------------------------------------------------

function fakeElectronForWindows() {
  let nextId = 100;
  const views = [];
  const netCalls = [];
  const sessions = new Map();
  const fromPartition = (p) => {
    if (!sessions.has(p)) sessions.set(p, { partition: p, isPersistent: () => String(p).startsWith('persist:') });
    return sessions.get(p);
  };
  const defaultSession = { partition: '', isPersistent: () => true };
  class FakeWC extends EventEmitter {
    constructor(opts) {
      super();
      this.id = nextId++;
      const p = opts && opts.webPreferences && opts.webPreferences.partition;
      this.session = p ? fromPartition(p) : defaultSession;
      this.url = '';
      this.loaded = null;
      this.loadFileCalls = [];
      this.loadURLCalls = [];
      this.openHandler = null;
      this.sent = [];
      this.destroyed = false;
      this.navigationHistory = { canGoBack: () => false, canGoForward: () => false };
    }
    loadFile(f) { this.loadFileCalls.push(f); this.loaded = f; return Promise.resolve(); }
    loadURL(u) { this.loadURLCalls.push(u); this.loaded = u; this.url = u; return Promise.resolve(); }
    send(channel, payload) { this.sent.push([channel, payload]); }
    isDestroyed() { return this.destroyed; }
    close() { this.destroyed = true; }
    focus() { }
    setWebRTCIPHandlingPolicy() { }
    setWindowOpenHandler(fn) { this.openHandler = fn; }
    getURL() { return this.url; }
    getTitle() { return ''; }
    isLoading() { return false; }
    isCurrentlyAudible() { return false; }
    isAudioMuted() { return false; }
    getZoomFactor() { return 1; }
  }
  class WebContentsView {
    constructor(opts = {}) {
      this.opts = opts;
      this.webContents = new FakeWC(opts);
      views.push(this);
    }
    setBackgroundColor() { }
    setBounds() { }
    setVisible() { }
  }
  class BaseWindow extends EventEmitter {
    constructor() {
      super();
      const children = [];
      this.contentView = {
        children,
        addChildView(v) {
          const i = children.indexOf(v);
          if (i >= 0) children.splice(i, 1);
          children.push(v);
        },
        removeChildView(v) {
          const i = children.indexOf(v);
          if (i >= 0) children.splice(i, 1);
        },
      };
    }
    getContentBounds() { return { x: 0, y: 0, width: 1280, height: 850 }; }
    isMaximized() { return false; }
    isMinimized() { return false; }
    show() { }
    close() { }
  }
  const fake = {
    BaseWindow,
    WebContentsView,
    session: { fromPartition, defaultSession },
    nativeTheme: { shouldUseDarkColors: false },
    protocol: { registerSchemesAsPrivileged() { } },
    net: netThatRefuses(netCalls),
  };
  return { fake, views, defaultSession, netCalls };
}

function appCtxFor() {
  const summaries = [];
  return {
    summaries,
    prepareSession: () => { },
    darkTheme: () => false,
    iconPath: '',
    product: { name: 'Biclutch' },
    stores: {
      settings: { get: () => ({ tabWheel: 'auto' }) },
      history: { faviconOf: () => '', titleOf: () => '', record() { }, updateTitle() { }, setFavicon() { } },
      bookmarks: { has: () => false },
    },
    dl: {
      summary: (opts) => {
        summaries.push(opts);
        return { active: 0 };
      },
    },
    blocker: { activeFor: () => true },
    wm: { focusedId: null, quitting: false, saveSession() { }, remove() { } },
  };
}

const TOOLBAR_URL = /^biclutch:\/\/toolbar\/[0-9a-f]{32}\/chrome\.html$/;

/** An event as Electron passes it to will-navigate and friends. */
function navEvent(url) {
  const e = { url, prevented: false, preventDefault() { this.prevented = true; } };
  return e;
}

describe('windows.js loads the toolbar from the biclutch: scheme', () => {
  test('a normal and a private window load biclutch://toolbar/<folder>/chrome.html, never loadFile or file:', () => {
    const env = fakeElectronForWindows();
    withElectron(env.fake, () => {
      const { AppWindow } = require('../src/main/windows');
      for (const incognito of [false, true]) {
        const win = new AppWindow(appCtxFor(), { incognito });
        const wc = win.chromeView.webContents;
        assert.deepEqual(wc.loadFileCalls, [], 'loadFile was used for the toolbar');
        assert.equal(wc.loadURLCalls.length, 1);
        assert.match(wc.loadURLCalls[0], TOOLBAR_URL);
        assert.doesNotMatch(wc.loadURLCalls[0], /^file:/);
      }
    });
  });

  test('only the toolbar view has the toolbar\'s preload; the panel and the full-screen notice don\'t', () => {
    const env = fakeElectronForWindows();
    withElectron(env.fake, () => {
      const { AppWindow } = require('../src/main/windows');
      const win = new AppWindow(appCtxFor(), {});
      win.togglePanel(true);
      win.showNotice('fullscreen', 'https://video.example/');
      const withPreload = env.views.filter((v) => v.opts.webPreferences && v.opts.webPreferences.preload === CHROME_PRELOAD);
      assert.deepEqual(withPreload, [win.chromeView]);
      assert.ok(win.panelView, 'the panel was made');
      assert.ok(win.notice, 'the notice was made');
      assert.match(win.chromeView.webContents.loaded, TOOLBAR_URL);
    });
  });

  test('the toolbar view refuses every navigation (a dropped link or file) and every new window', () => {
    const env = fakeElectronForWindows();
    withElectron(env.fake, () => {
      const { AppWindow } = require('../src/main/windows');
      const win = new AppWindow(appCtxFor(), {});
      const wc = win.chromeView.webContents;
      for (const ev of ['will-navigate', 'will-frame-navigate', 'will-redirect']) {
        for (const url of ['https://evil.example/', 'file:///etc/passwd', 'biclutch://settings', wc.url]) {
          const e = navEvent(url);
          wc.emit(ev, e, url);
          assert.equal(e.prevented, true, `${ev} to ${url} was let through`);
        }
      }
      assert.equal(typeof wc.openHandler, 'function', 'no window-open handler');
      assert.deepEqual(wc.openHandler({ url: 'https://evil.example/' }), { action: 'deny' });
    });
  });

  test('the downloads badge counts only the window\'s own downloads, even before its first tab', () => {
    const env = fakeElectronForWindows();
    withElectron(env.fake, () => {
      const { AppWindow } = require('../src/main/windows');
      const normalCtx = appCtxFor();
      const normal = new AppWindow(normalCtx, {});
      assert.equal(normal.tabs.session, null, 'no tab yet');
      normal.chromeView.webContents.emit('did-finish-load');
      assert.deepEqual(normalCtx.summaries, [{ session: env.defaultSession }]);

      const privCtx = appCtxFor();
      const priv = new AppWindow(privCtx, { incognito: true });
      priv.chromeView.webContents.emit('did-finish-load');
      assert.equal(privCtx.summaries.length, 1);
      assert.ok(privCtx.summaries[0].session, 'a session was given');
      assert.equal(privCtx.summaries[0].session.partition, priv.partition);
      assert.notStrictEqual(privCtx.summaries[0].session, env.defaultSession);

      // Once tabs exist, their session is the window's.
      const tabSes = { partition: 'tab' };
      priv.tabs.session = tabSes;
      priv.chromeView.webContents.emit('did-finish-load');
      assert.strictEqual(privCtx.summaries[1].session, tabSes);

      const badge = priv.chromeView.webContents.sent.filter(([ch]) => ch === 'downloads:badge');
      assert.equal(badge.length, 2);
    });
  });
});

// ---------------------------------------------------------------------------
// The toolbar's preload and internal pages' IPC
// ---------------------------------------------------------------------------

describe('the toolbar\'s preload reaches no internal-page (pages:) channel', () => {
  /** Every pages: channel ipc.js answers. */
  function pagesChannels() {
    const channels = [];
    const add = (ch) => { if (String(ch).startsWith('pages:')) channels.push(ch); };
    const fake = { ipcMain: { handle: add, on: add }, app: { getVersion: () => '0.0.0' }, dialog: {}, nativeTheme: {}, shell: {} };
    withElectron(fake, () => {
      require('../src/main/ipc').registerIpc({
        wm: { windows: [], byChromeWebContents: () => null, byPanelWebContents: () => null, byTabWebContents: () => null, focused: () => null, broadcast() { } },
        stores: { settings: { get: () => ({}), set() { }, flush() { } }, history: {} },
        blocker: {}, dl: {}, menus: {}, reader: {}, doh: {}, assistant: {},
        agents: { stdioCommand: () => ({}), desktopConfigPath: () => '' },
        product: { name: 'Biclutch' },
      });
    });
    return channels;
  }

  /** window.biclutch as preload-chrome.js exposes it, and what reached ipcRenderer. */
  function toolbarApi() {
    const reached = [];
    let api = null;
    const fake = {
      contextBridge: { exposeInMainWorld: (name, value) => { if (name === 'biclutch') api = value; } },
      ipcRenderer: {
        send: (ch) => { reached.push(['send', ch]); },
        invoke: (ch) => { reached.push(['invoke', ch]); return Promise.resolve(); },
        on: (ch) => { reached.push(['on', ch]); },
      },
    };
    withElectron(fake, () => require(CHROME_PRELOAD));
    return { api, reached };
  }

  test('no pages: channel ipc.js answers can be sent, invoked or listened to from the toolbar page', async () => {
    const channels = pagesChannels();
    assert.ok(channels.includes('pages:agents-info'), 'ipc.js answers pages:agents-info');
    const { api, reached } = toolbarApi();
    assert.ok(api, 'the preload exposes window.biclutch');
    for (const ch of channels) {
      api.send(ch, {});
      await assert.rejects(api.invoke(ch, {}), /channel not allowed/, ch);
      api.on(ch, () => { });
    }
    assert.deepEqual(reached, []);
    // Control: a toolbar channel does go through.
    api.send('tabs:new');
    assert.deepEqual(reached, [['send', 'tabs:new']]);
  });
});

// ---------------------------------------------------------------------------
// pages.js: the toolbar route
// ---------------------------------------------------------------------------

function loadPages() {
  let handler = null;
  let pages;
  const netCalls = [];
  withElectron({ protocol: { registerSchemesAsPrivileged() { } }, net: netThatRefuses(netCalls) }, () => {
    pages = require('../src/main/pages');
    pages.attach({ protocol: { isProtocolHandled: () => false, handle: (scheme, fn) => { if (scheme === 'biclutch') handler = fn; } } });
  });
  return { pages, handler, netCalls };
}

const UA = 'Mozilla/5.0 Chrome/150';
/** A request as protocol.handle sees it: subresources carry a user agent, navigations don't. */
function req(url, { ua = true, accept = '*/*', referrer = '' } = {}) {
  const headers = new Headers({ accept });
  if (ua) headers.set('user-agent', UA);
  return { url, referrer, headers, method: 'GET' };
}

async function outcome(p) {
  try {
    const res = await p;
    const body = Buffer.from(await res.arrayBuffer());
    return { ok: true, status: res.status, body, text: body.toString('utf8'), headers: res.headers, type: res.headers.get('content-type') };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

describe('pages.js serves the toolbar only to Biclutch\'s own load', () => {
  test('the toolbar page loads, with its own chrome.css and chrome.js at the paths chrome.html already uses', async () => {
    const { pages, handler, netCalls } = loadPages();
    const url = pages.toolbarUrl();
    assert.match(url, TOOLBAR_URL);
    const doc = await outcome(handler(req(url, { ua: false, accept: 'text/html' })));
    assert.equal(doc.ok, true, JSON.stringify(doc).slice(0, 200));
    assert.equal(doc.status, 200);
    assert.match(doc.type, /^text\/html/);
    assert.ok(doc.body.equals(fs.readFileSync(path.join(UI, 'chrome.html'))), 'chrome.html is served as it is');
    assert.equal(doc.headers.get('content-security-policy'), "frame-ancestors 'none'");
    assert.equal(doc.headers.get('x-frame-options'), 'DENY');
    assert.equal(doc.headers.get('cache-control'), 'no-store');
    assert.equal(doc.headers.get('referrer-policy'), 'no-referrer');

    // Every stylesheet and script chrome.html links, resolved as Chromium would.
    const links = [...doc.text.matchAll(/\s(?:src|href)="([^"]+)"/g)].map((m) => new URL(m[1], url).href);
    assert.ok(links.length >= 2, 'chrome.html links its stylesheet and script: ' + links);
    for (const link of links) {
      const name = path.basename(new URL(link).pathname);
      const got = await outcome(handler(req(link)));
      assert.equal(got.ok, true, `${link}: ${got.error}`);
      assert.ok(got.body.equals(fs.readFileSync(path.join(UI, name))), `${name} is served as it is`);
      assert.match(got.type, name.endsWith('.css') ? /^text\/css/ : /^text\/javascript/);
      assert.equal(got.headers.get('x-frame-options'), 'DENY');
    }
    assert.deepEqual(netCalls, [], 'net.fetch read a file');
  });

  test('each toolbarUrl() lets one load through; a replay, or a load nobody asked for, is refused', async () => {
    const { pages, handler } = loadPages();
    const url = pages.toolbarUrl();
    assert.equal((await outcome(handler(req(url, { ua: false })))).ok, true);
    assert.equal((await outcome(handler(req(url, { ua: false })))).ok, false, 'the same load was served twice');
    // Two windows at once: two loads.
    assert.equal(pages.toolbarUrl(), url, 'one address per launch');
    pages.toolbarUrl();
    assert.equal((await outcome(handler(req(url, { ua: false })))).ok, true);
    assert.equal((await outcome(handler(req(url, { ua: false })))).ok, true);
    assert.equal((await outcome(handler(req(url, { ua: false })))).ok, false);
  });

  test('a request with a User-Agent (a page\'s fetch, frame, <link> or <script>) never gets the toolbar page, nor uses up the load', async () => {
    const { pages, handler } = loadPages();
    const url = pages.toolbarUrl();
    for (const accept of ['text/html', '*/*', 'text/css,*/*;q=0.1']) {
      const got = await outcome(handler(req(url, { ua: true, accept, referrer: 'https://evil.example/' })));
      assert.equal(got.ok, false, `served with a User-Agent (accept ${accept})`);
    }
    assert.equal((await outcome(handler(req(url, { ua: false })))).ok, true, 'the load windows.js asked for was used up');
  });

  test('a navigation main.js noted (an internal page, the address bar) never gets the toolbar', async () => {
    const { pages, handler } = loadPages();
    const url = pages.toolbarUrl();
    assert.equal((await outcome(handler(req(url, { ua: false })))).ok, true);
    pages.noteNavigation({ url, isMainFrame: true, isSameDocument: false });
    pages.noteNavigation({ url, isMainFrame: true, isSameDocument: false, initiator: { url: 'biclutch://reader/' } });
    assert.equal((await outcome(handler(req(url, { ua: false })))).ok, false);
    // And no page at all is served at biclutch://toolbar, so nothing shares its origin.
    pages.noteNavigation({ url: 'biclutch://toolbar/', isMainFrame: true, isSameDocument: false });
    assert.equal((await outcome(handler(req('biclutch://toolbar/', { ua: false })))).ok, false);
    assert.equal((await outcome(handler(req('biclutch://toolbar', { ua: false })))).ok, false);
  });

  test('only chrome.html, chrome.css and chrome.js, only from this launch\'s folder: never the preload or other files', async () => {
    const { pages, handler } = loadPages();
    const url = pages.toolbarUrl();
    const dir = new URL(url).pathname.split('/')[1];
    const other = dir.replace(/^./, (c) => (c === 'a' ? 'b' : 'a'));
    const refused = [
      `biclutch://toolbar/${dir}/preload-chrome.js`,
      `biclutch://toolbar/${dir}/../pages/settings.html`,
      `biclutch://toolbar/${dir}/%2e%2e/pages/pages.js`,
      `biclutch://toolbar/${dir}/..%2fpreload-chrome.js`,
      `biclutch://toolbar/${dir}/CHROME.CSS`,
      `biclutch://toolbar/${dir}/chrome.css/`,
      `biclutch://toolbar/${dir}/x/chrome.css`,
      `biclutch://toolbar/${other}/chrome.css`,
      `biclutch://toolbar/${other}/chrome.html`,
      'biclutch://toolbar/chrome.css',
      'biclutch://toolbar/chrome.js',
      `biclutch://home/${dir}/chrome.css`,
      `biclutch://home/${dir}/chrome.js`,
      `biclutch://settings/${dir}/chrome.html`,
    ];
    for (const u of refused) {
      assert.equal((await outcome(handler(req(u)))).ok, false, `${u} was served`);
      assert.equal((await outcome(handler(req(u, { ua: false })))).ok, false, `${u} was served to a navigation`);
    }
    // The ask is still there for the real load.
    assert.equal((await outcome(handler(req(url, { ua: false })))).ok, true);
  });

  test('the toolbar\'s folder is not in any internal page, and internal pages are read without net.fetch', async () => {
    const { pages, handler, netCalls } = loadPages();
    const dir = new URL(pages.toolbarUrl()).pathname.split('/')[1];
    for (const page of pages.KNOWN) {
      const url = `biclutch://${page}/`;
      pages.noteNavigation({ url, isMainFrame: true, isSameDocument: false });
      const doc = await outcome(handler(req(url, { ua: false })));
      assert.equal(doc.ok, true, `${page}: ${doc.error}`);
      assert.match(doc.type, /^text\/html/);
      assert.equal(doc.text.includes(dir), false, `${page} holds the toolbar's folder`);
      const css = doc.text.match(/href="(\/[0-9a-f]{32}\/pages\.css)"/);
      if (css) {
        const got = await outcome(handler(req(`biclutch://${page}${css[1]}`)));
        assert.equal(got.ok, true, `${page} pages.css: ${got.error}`);
        assert.match(got.type, /^text\/css/);
      }
    }
    assert.deepEqual(netCalls, [], 'net.fetch read a file');
  });

  test('with "Block third-party cookies", the site icons the toolbar loads from its biclutch:// address still count as third-party', () => {
    const { pages } = loadPages();
    const toolbar = pages.toolbarUrl();
    forgetSrc();
    const h = require('../src/main/hardening');
    for (const url of ['https://tracker.example/favicon.ico', 'https://news.example/icon.png']) {
      assert.equal(h.isThirdPartyRequest({ url, resourceType: 'image', topUrl: toolbar }), true, url);
    }
  });
});

// ---------------------------------------------------------------------------
// The fuse, in package.json and in CI
// ---------------------------------------------------------------------------

describe('the GrantFileProtocolExtraPrivileges fuse is off and checked', () => {
  test('package.json turns it off and keeps the other fuses as they were', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    assert.deepEqual(pkg.build.electronFuses, {
      runAsNode: false,
      enableNodeOptionsEnvironmentVariable: false,
      enableNodeCliInspectArguments: false,
      enableCookieEncryption: true,
      enableEmbeddedAsarIntegrityValidation: true,
      onlyLoadAppFromAsar: true,
      grantFileProtocolExtraPrivileges: false,
    });
  });

  test('CI fails a Linux, Windows or macOS package unless every fuse, this one included, reads as set', () => {
    const yml = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'build.yml'), 'utf8');
    // Each fuse check: the reader's output, then a loop that fails on a missing line.
    const checks = [...yml.matchAll(/@electron\/fuses read --app[^\n]*\n([\s\S]*?)\n\s*done/g)].map((m) => m[1]);
    assert.equal(checks.length, 3, 'one fuse check per platform');
    for (const body of checks) {
      for (const want of [
        'RunAsNode is Disabled',
        'EnableNodeOptionsEnvironmentVariable is Disabled',
        'EnableNodeCliInspectArguments is Disabled',
        'EnableCookieEncryption is Enabled',
        'EnableEmbeddedAsarIntegrityValidation is Enabled',
        'OnlyLoadAppFromAsar is Enabled',
        'GrantFileProtocolExtraPrivileges is Disabled',
      ]) {
        assert.ok(body.includes(`"${want}"`), `a fuse check lacks "${want}"`);
      }
      assert.match(body, /grep -qF "\$want" <<<"\$out" \|\| \{ echo "::error::fuse not set: \$want"; exit 1; \}/);
    }
  });
});
