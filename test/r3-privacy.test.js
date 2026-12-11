'use strict';

// Privacy fixes (review round 3): what a private window's toolbar fetches,
// what camera and microphone checks tell a site, what a private window takes
// from the normal profile, what "Clear cookies" removes, what web pages can
// load from biclutch://, the full-screen notice, and spellcheck downloads.
// Electron is replaced by test doubles; nothing here opens a window or
// touches the network.

const { test, describe } = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('events');
const fs = require('fs');
const os = require('os');
const path = require('path');

const SRC = path.join(__dirname, '..', 'src');
const h = require('../src/main/hardening');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'biclutch-r3-privacy-'));

/** Forgets every module under src/, so the next require sees the current fake electron. */
function forgetSrc() {
  for (const key of Object.keys(require.cache)) {
    if (key.startsWith(SRC + path.sep)) delete require.cache[key];
  }
}

/** Runs fn with `fake` as the electron module; src modules load fresh inside. */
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
    forgetSrc();
  }
}

// ---------------------------------------------------------------------------
// fake windows and views (windows.js, tabs.js)
// ---------------------------------------------------------------------------

function fakeElectronForWindows() {
  let nextId = 100;
  const views = [];
  const focusLog = [];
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
      this.sent = [];
      this.destroyed = false;
      this.navigationHistory = { canGoBack: () => false, canGoForward: () => false };
    }
    loadFile(f) { this.loaded = f; }
    loadURL(u) { this.loaded = u; this.url = u; return Promise.resolve(); }
    send(channel, payload) { this.sent.push([channel, payload]); }
    isDestroyed() { return this.destroyed; }
    close() { this.destroyed = true; }
    focus() { focusLog.push(this.id); }
    setWebRTCIPHandlingPolicy() { }
    setWindowOpenHandler() { }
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
      this.visible = true;
      this.bounds = null;
      views.push(this);
    }
    setBackgroundColor() { }
    setBounds(b) { this.bounds = b; }
    setVisible(v) { this.visible = v; }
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
    net: { fetch: () => Promise.reject(new Error('no network in tests')) },
  };
  return { fake, views, focusLog, defaultSession };
}

function appCtxFor() {
  const prepared = [];
  return {
    prepared,
    prepareSession: (ses, opts) => prepared.push([ses, opts]),
    darkTheme: () => false,
    iconPath: '',
    product: { name: 'Biclutch' },
    stores: {
      settings: { get: () => ({ tabWheel: 'auto' }) },
      history: { faviconOf: () => '', titleOf: () => '', record() { }, updateTitle() { }, setFavicon() { } },
      bookmarks: { has: () => false },
    },
    dl: { summary: () => ({}) },
    blocker: { activeFor: () => true },
    wm: { focusedId: null, quitting: false, saveSession() { }, remove() { } },
  };
}

const CHROME_PRELOAD = path.join(SRC, 'ui', 'preload-chrome.js');

describe('a private window\'s toolbar (findings 9, 10, 15)', () => {
  test('the toolbar of a private window loads in that window\'s own in-memory session, never the normal profile\'s', () => {
    const env = fakeElectronForWindows();
    withElectron(env.fake, () => {
      const { AppWindow } = require('../src/main/windows');
      const ctx = appCtxFor();
      const priv = new AppWindow(ctx, { incognito: true });
      const chrome = env.views.find((v) => v.opts.webPreferences && v.opts.webPreferences.preload === CHROME_PRELOAD);
      assert.ok(chrome, 'a toolbar view was made');
      assert.strictEqual(priv.chromeView, chrome);
      assert.ok(priv.partition, 'a private window has a partition');
      // The favicon <img> the toolbar draws goes through this session: the
      // private one (no normal cookies, nothing planted, no disk cache).
      assert.equal(chrome.opts.webPreferences.partition, priv.partition);
      assert.notStrictEqual(chrome.webContents.session, env.defaultSession);
      assert.equal(chrome.webContents.session.isPersistent(), false);
      assert.ok(!String(priv.partition).startsWith('persist:'));
    });
  });

  test('a normal window\'s toolbar stays in the normal session', () => {
    const env = fakeElectronForWindows();
    withElectron(env.fake, () => {
      const { AppWindow } = require('../src/main/windows');
      const win = new AppWindow(appCtxFor(), {});
      assert.equal(win.chromeView.opts.webPreferences.partition, undefined);
      assert.strictEqual(win.chromeView.webContents.session, env.defaultSession);
    });
  });

  test('with "Block third-party cookies", the toolbar\'s own requests (a file: page) count as third-party', () => {
    assert.equal(h.isThirdPartyRequest({ url: 'https://tracker.example/fav.png', resourceType: 'image', topUrl: 'file:///opt/biclutch/src/ui/chrome.html' }), true);
    // Unchanged: unknown and about:blank tops, and top-level navigations.
    assert.equal(h.isThirdPartyRequest({ url: 'https://tracker.example/', resourceType: 'image', topUrl: '' }), false);
    assert.equal(h.isThirdPartyRequest({ url: 'https://tracker.example/', resourceType: 'image', topUrl: 'about:blank' }), false);
    assert.equal(h.isThirdPartyRequest({ url: 'https://a.example/', resourceType: 'mainFrame', topUrl: 'file:///x.html' }), false);
  });
});

// ---------------------------------------------------------------------------
// HTML full screen and pointer lock (finding 28)
// ---------------------------------------------------------------------------

/** The data: page of a notice view, decoded. */
function noticeText(view) {
  const url = String(view.webContents.loaded || '');
  if (!url.startsWith('data:')) return '';
  return decodeURIComponent(url.slice(url.indexOf(',') + 1));
}

describe('full-screen notice (finding 28)', () => {
  test('a page going full screen shows "Press Esc to exit full screen" with its site, on top, and never takes the keyboard', () => {
    const env = fakeElectronForWindows();
    withElectron(env.fake, () => {
      const { AppWindow } = require('../src/main/windows');
      const win = new AppWindow(appCtxFor(), {});
      const tab = win.tabs.create('https://video.example/watch?v=1');
      tab.wc.url = 'https://video.example/watch?v=1';
      const before = new Set(env.views);
      tab.wc.emit('enter-html-full-screen');
      assert.equal(win.htmlFullscreen, true);
      const added = env.views.filter((v) => !before.has(v));
      const notice = added.find((v) => /Press Esc to exit full screen/.test(noticeText(v)));
      assert.ok(notice, 'a notice view was added: ' + added.map(noticeText).join(' | '));
      assert.match(noticeText(notice), /video\.example/);
      // It sits above the page, with no script and no preload of its own.
      const kids = win.win.contentView.children;
      assert.strictEqual(kids[kids.length - 1], notice);
      assert.equal(notice.opts.webPreferences.javascript, false);
      assert.equal(notice.opts.webPreferences.preload, undefined);
      assert.ok(notice.bounds && notice.bounds.width > 0 && notice.bounds.height > 0);
      // A click on it hands the keyboard straight back to the page, so Esc
      // keeps reaching the page and Chromium's own exit.
      env.focusLog.length = 0;
      notice.webContents.emit('focus');
      assert.deepEqual(env.focusLog, [tab.wc.id]);
      // Leaving full screen removes it.
      tab.wc.emit('leave-html-full-screen');
      assert.ok(!win.win.contentView.children.includes(notice), 'the notice is gone after full screen ends');
    });
  });

  test('a private window\'s notice uses that window\'s session; pointer lock says how to get the cursor back', () => {
    const env = fakeElectronForWindows();
    withElectron(env.fake, () => {
      const { AppWindow, WindowManager } = require('../src/main/windows');
      const ctx = appCtxFor();
      const wm = new WindowManager(ctx);
      ctx.wm = wm;
      const win = new AppWindow(ctx, { incognito: true });
      wm.windows.push(win);
      const tab = win.tabs.create('https://game.example/');
      tab.wc.url = 'https://game.example/';
      const before = new Set(env.views);
      wm.exclusiveAccess(tab.wc, 'pointerLock', 'https://game.example');
      const notice = env.views.filter((v) => !before.has(v)).find((v) => /Esc/.test(noticeText(v)));
      assert.ok(notice, 'a pointer-lock notice was shown');
      assert.match(noticeText(notice), /game\.example/);
      assert.match(noticeText(notice), /Press Esc/);
      assert.equal(notice.opts.webPreferences.partition, win.partition);
      // Granted again and again while it shows: the same view stays, no new ones.
      const count = env.views.length;
      for (let i = 0; i < 20; i++) wm.exclusiveAccess(tab.wc, 'pointerLock', 'https://game.example');
      assert.equal(env.views.length, count, 'no new view per grant');
      assert.strictEqual(win.notice.view, notice);
      assert.equal(win.win.contentView.children.filter((v) => v === notice).length, 1);
    });
  });

  /** Shows the full-screen notice for a page at `url`; returns { text, page, rows }. */
  function fullScreenNotice(url, kind = 'fullscreen') {
    const env = fakeElectronForWindows();
    return withElectron(env.fake, () => {
      const { AppWindow, WindowManager } = require('../src/main/windows');
      const ctx = appCtxFor();
      const wm = new WindowManager(ctx);
      ctx.wm = wm;
      const win = new AppWindow(ctx, {});
      wm.windows.push(win);
      const tab = win.tabs.create(url);
      tab.wc.url = url;
      if (kind === 'fullscreen') tab.wc.emit('enter-html-full-screen');
      else wm.exclusiveAccess(tab.wc, 'pointerLock', new URL(url).origin);
      assert.ok(win.notice, 'a notice is shown');
      const page = noticeText(win.notice.view);
      // Each line of the notice is its own row that can't wrap.
      const rows = [...page.matchAll(/<div class="row[^"]*">([^<]*)<\/div>/g)].map((m) => m[1]);
      return { text: win.notice.text, page, rows };
    });
  }

  test('a crafted long host can\'t hide the real site or the Esc sentence: the notice names the registrable domain, with Esc on its own line', () => {
    // The reviewer's host: 134 characters, valid DNS, with a familiar name in the middle.
    const host = `${'z'.repeat(48)}.accounts.google.com.${'z'.repeat(55)}.evil.test`;
    assert.equal(host.length, 134);
    const n = fullScreenNotice(`https://${host}:39733/`);
    assert.deepEqual(n.rows, ['evil.test is full screen.', 'Press Esc to exit full screen.'], n.page);
    assert.ok(!n.page.includes('accounts.google.com'), 'the crafted labels are not shown');
    assert.ok(!n.page.includes('zzzz'), 'the crafted labels are not shown');
    // Rows never wrap, and an overlong first row can't push the second out.
    assert.match(n.page, /\.row\{[^}]*white-space:nowrap/);
    assert.match(n.page, /\.row\{[^}]*overflow:hidden/);
    assert.ok(!/justify-content:center/.test(n.page), 'no flex centring that clips both ends of a long line');
    // The smoke run reads the same sentence from notice.text.
    assert.equal(n.text, 'evil.test is full screen. Press Esc to exit full screen.');
  });

  test('the second long host: the real registrable domain shows, and "Press Esc to exit full screen." is never cut off', () => {
    const host = `login-secure-session-verification-step-two.accounts.google.com.session-id-${'z'.repeat(34)}.evil-example.test`;
    const n = fullScreenNotice(`http://${host}:39733/`);
    assert.deepEqual(n.rows, ['evil-example.test is full screen.', 'Press Esc to exit full screen.'], n.page);
  });

  test('an overlong registrable domain is cut from the left, so its end (the real domain) always shows', () => {
    // 63 is the longest a DNS label can be.
    const domain = `${'m'.repeat(63)}.example`;
    const n = fullScreenNotice(`https://login.${domain}/`);
    const [first, second] = n.rows;
    assert.equal(second, 'Press Esc to exit full screen.');
    const site = first.replace(/ is full screen\.$/, '');
    assert.ok(site.startsWith('…'), first);
    assert.ok(site.endsWith('mmm.example'), first);
    assert.ok(domain.endsWith(site.slice(1)), 'a tail of the real domain: ' + site);
    assert.ok(site.length <= 24, `at most 24 characters (got ${site.length})`);
    // Pointer lock, the same.
    const p = fullScreenNotice(`https://login.${domain}/`, 'pointerLock');
    assert.equal(p.rows.length, 2, p.page);
    assert.ok(p.rows[0].startsWith('…') && /mmm\.example hid your pointer\.$/.test(p.rows[0]), p.rows[0]);
    assert.equal(p.rows[1], 'Press Esc to show it.');
  });

  test('an IP address or localhost shows as itself; a page with no web address says "This page"', () => {
    assert.deepEqual(fullScreenNotice('http://127.0.0.1:8080/').rows, ['127.0.0.1 is full screen.', 'Press Esc to exit full screen.']);
    assert.deepEqual(fullScreenNotice('http://localhost:3000/').rows, ['localhost is full screen.', 'Press Esc to exit full screen.']);
    assert.deepEqual(fullScreenNotice('https://www.example.co.uk/').rows, ['example.co.uk is full screen.', 'Press Esc to exit full screen.']);
    assert.deepEqual(fullScreenNotice('file:///tmp/a.html').rows, ['This page is full screen.', 'Press Esc to exit full screen.']);
  });
});

// ---------------------------------------------------------------------------
// camera, microphone and speaker names (findings 23, 57)
// ---------------------------------------------------------------------------

describe('device names and ids need an Allow (findings 23, 57)', () => {
  test('a site never asked gets no "granted" from the camera/microphone check, so enumerateDevices hides names and ids', () => {
    assert.equal(h.permissionCheckDecision('media'), false);
    assert.equal(h.permissionCheckDecision('media', { saved: undefined }), false);
    // Audio output names follow the same rule.
    assert.equal(h.permissionCheckDecision('speaker-selection'), false);
  });

  test('after the person allowed the site, the check says granted; a Block says denied', () => {
    assert.equal(h.permissionCheckDecision('media', { saved: 'allow' }), true);
    assert.equal(h.permissionCheckDecision('speaker-selection', { saved: 'allow' }), true);
    assert.equal(h.permissionCheckDecision('media', { saved: 'deny' }), false);
  });

  test('the request still asks (the dialog decides), so camera and microphone keep working', () => {
    assert.equal(h.permissionRequestDecision('media'), 'ask');
    assert.equal(h.permissionRequestDecision('media', { saved: 'allow' }), 'allow');
  });

  test('wired up: a check for a never-asked site answers false, for an allowed site true (speaker-selection reads the camera/microphone answer)', () => {
    const saved = { 'https://meet.example': { media: 'allow' } };
    const handlers = h.createPermissionHandlers({
      incognito: false,
      savedPermission: (origin, key) => (saved[origin] || {})[key],
      savePermission() { },
      ask: async () => false,
    });
    assert.equal(handlers.check(null, 'media', 'https://tracker.example/', { mediaType: 'video' }), false);
    assert.equal(handlers.check(null, 'speaker-selection', 'https://tracker.example/', {}), false);
    assert.equal(handlers.check(null, 'media', 'https://meet.example/', { mediaType: 'audio' }), true);
    assert.equal(handlers.check(null, 'speaker-selection', 'https://meet.example/', {}), true);
    // Missing details or origin never means granted.
    assert.equal(handlers.check(null, 'media', '', {}), false);
    assert.equal(handlers.check(null, 'media', undefined, undefined), false);
  });
});

// ---------------------------------------------------------------------------
// private windows and the normal profile's answers (findings 27, 59)
// ---------------------------------------------------------------------------

describe('private windows ask again (findings 27, 59)', () => {
  test('a saved Allow from a normal window does not carry into a private window; a saved Block does', () => {
    for (const p of ['media', 'geolocation', 'midi', 'midiSysex']) {
      assert.equal(h.permissionRequestDecision(p, { incognito: true, saved: 'allow' }), 'ask', p);
      assert.equal(h.permissionRequestDecision(p, { incognito: true, saved: 'deny' }), 'deny', p);
    }
    assert.equal(h.permissionCheckDecision('media', { incognito: true, saved: 'allow' }), false);
    assert.equal(h.permissionCheckDecision('media', { incognito: true, saved: 'deny' }), false);
  });

  test('wired up: the private window asks, keeps its own answer in memory only, and never saves it to the profile', async () => {
    const saved = { 'https://meet.example': { media: 'allow', geolocation: 'deny' } };
    const writes = [];
    const asked = [];
    const handlers = h.createPermissionHandlers({
      incognito: true,
      savedPermission: (origin, key) => (saved[origin] || {})[key],
      savePermission: (...args) => writes.push(args),
      ask: async (origin, permission) => { asked.push([origin, permission]); return true; },
    });
    const wc = { getURL: () => 'https://meet.example/room' };
    const answer = (permission) => new Promise((resolve) => handlers.request(wc, permission, resolve, { requestingUrl: 'https://meet.example/room' }));
    // Before asking, no labels in the private window despite the normal Allow.
    assert.equal(handlers.check(wc, 'media', 'https://meet.example/', { mediaType: 'video' }), false);
    assert.equal(await answer('media'), true);
    assert.deepEqual(asked, [['https://meet.example', 'media']], 'the dialog was shown');
    assert.deepEqual(writes, [], 'nothing saved to the normal profile');
    // The private window's own Allow now counts there, for the request and the check.
    assert.equal(await answer('media'), true);
    assert.equal(asked.length, 1, 'asked only once in this window');
    assert.equal(handlers.check(wc, 'media', 'https://meet.example/', { mediaType: 'video' }), true);
    // The normal profile's Block still applies, with no dialog.
    assert.equal(await answer('geolocation'), false);
    assert.equal(asked.length, 1);
    // Another private window (a new session) starts fresh.
    const other = h.createPermissionHandlers({
      incognito: true, savedPermission: (origin, key) => (saved[origin] || {})[key], savePermission() { }, ask: async () => false,
    });
    assert.equal(other.check(wc, 'media', 'https://meet.example/', { mediaType: 'video' }), false);
  });

  test('wired up: a normal window saves the answer and uses it next time', async () => {
    const saved = {};
    const handlers = h.createPermissionHandlers({
      incognito: false,
      savedPermission: (origin, key) => (saved[origin] || {})[key],
      savePermission: (origin, key, value) => { saved[origin] = { ...saved[origin], [key]: value }; },
      ask: async () => true,
    });
    const wc = { getURL: () => 'https://meet.example/' };
    assert.equal(await new Promise((r) => handlers.request(wc, 'media', r, {})), true);
    assert.deepEqual(saved, { 'https://meet.example': { media: 'allow' } });
    assert.equal(handlers.check(wc, 'media', 'https://meet.example/', {}), true);
  });

  test('wired up: full screen and pointer lock are granted and reported, so the window can show its notice', () => {
    const seen = [];
    const handlers = h.createPermissionHandlers({
      savedPermission: () => undefined, savePermission() { }, ask: async () => false,
      onAllowed: (wc, permission, origin) => seen.push([permission, origin]),
    });
    const wc = { getURL: () => 'https://game.example/play' };
    let granted = null;
    handlers.request(wc, 'pointerLock', (v) => { granted = v; }, { requestingUrl: 'https://game.example/play' });
    assert.equal(granted, true);
    handlers.request(wc, 'fullscreen', (v) => { granted = v; }, { requestingUrl: 'https://game.example/play' });
    assert.deepEqual(seen, [['pointerLock', 'https://game.example'], ['fullscreen', 'https://game.example']]);
  });

  test('a dialog that fails or a missing answer is a no', async () => {
    const handlers = h.createPermissionHandlers({
      savedPermission: () => undefined, savePermission() { }, ask: async () => { throw new Error('closed'); },
    });
    assert.equal(await new Promise((r) => handlers.request({ getURL: () => 'https://a.example/' }, 'media', r, {})), false);
  });
});

// ---------------------------------------------------------------------------
// Clear cookies and site data (finding 24)
// ---------------------------------------------------------------------------

function fakeElectronForIpc() {
  const handlers = {};
  const listeners = {};
  return {
    handlers,
    listeners,
    fake: {
      ipcMain: { handle: (ch, fn) => { handlers[ch] = fn; }, on: (ch, fn) => { listeners[ch] = fn; } },
      app: { getVersion: () => '0.0.0' },
      dialog: {},
      nativeTheme: {},
      shell: {},
    },
  };
}

function fakeSession() {
  const calls = [];
  return {
    calls,
    cookies: { get: async () => [], remove: async () => { } },
    clearStorageData: async (opts) => { calls.push(['clearStorageData', opts]); },
    clearCache: async () => { calls.push(['clearCache']); },
  };
}

function ipcCtx(w, chromeWc) {
  return {
    wm: {
      windows: [w], byChromeWebContents: (wc) => (wc === chromeWc ? w : null), byPanelWebContents: () => null,
      byTabWebContents: () => null, focused: () => w, broadcast() { },
    },
    stores: { settings: { get: () => ({}), set() { }, flush() { } }, history: { clear() { } } },
    blocker: {}, dl: {}, menus: {}, reader: {}, doh: {}, assistant: {},
    agents: { stdioCommand: () => ({}), desktopConfigPath: () => '' },
    product: { name: 'Biclutch' },
  };
}

/**
 * True for a clearStorageData call that names no storage types. Electron then
 * clears every kind of site storage, including kinds a list can't name, such
 * as extra storage buckets (navigator.storageBuckets), where a tracking ID can
 * hide in a bucket's name. (The real check is in scripts/smoke-hardening.js.)
 */
const clearsEveryKind = (o) => o === undefined || (typeof o === 'object' && o !== null && !('storages' in o) && !('quotas' in o));

describe('Clear cookies also clears origin-private files and storage buckets (finding 24)', () => {
  test('Settings > Clear browsing data > Cookies clears every kind of site storage, not a fixed list', async () => {
    const env = fakeElectronForIpc();
    const ses = fakeSession();
    await withElectron(env.fake, async () => {
      const { registerIpc } = require('../src/main/ipc');
      registerIpc(ipcCtx({}, {}));
      const event = { senderFrame: { url: 'biclutch://settings/', top: { url: 'biclutch://settings/' } }, sender: { session: ses } };
      await env.handlers['pages:clear-data'](event, { cookies: true });
    });
    const clears = ses.calls.filter(([k]) => k === 'clearStorageData').map(([, o]) => o);
    assert.ok(clears.some((o) => clearsEveryKind(o) && !(o && o.origin)),
      `a whole-session clear with no storage list (got ${JSON.stringify(clears)})`);
    // The HTTP cache is a separate choice.
    assert.ok(!ses.calls.some(([k]) => k === 'clearCache'));
  });

  test('the shield\'s "Clear cookies & site data" clears every kind of storage of that origin, not a fixed list', async () => {
    const env = fakeElectronForIpc();
    const ses = fakeSession();
    const chromeWc = { id: 1 };
    const tab = { wc: { session: ses, getURL: () => 'https://track.example/page', reload() { } } };
    const w = { tabs: { active: tab }, incognito: false };
    let site;
    await withElectron(env.fake, async () => {
      const { registerIpc } = require('../src/main/ipc');
      registerIpc(ipcCtx(w, chromeWc));
      site = await env.handlers['shield:clear-site']({ sender: chromeWc });
    });
    assert.equal(site, 'track.example');
    const forOrigin = ses.calls.filter(([k, o]) => k === 'clearStorageData' && o && o.origin === 'https://track.example').map(([, o]) => o);
    assert.ok(forOrigin.some(clearsEveryKind), `an origin clear with no storage list (got ${JSON.stringify(forOrigin)})`);
    // Never wider than that origin.
    assert.ok(!ses.calls.some(([k, o]) => k === 'clearStorageData' && !(o && o.origin)), 'nothing cleared outside the origin');
  });

  /** Runs the shield's clear on a tab whose isolated-world calls answer with `answer()`. */
  async function shieldClear(answer, url = 'https://track.example/page') {
    const env = fakeElectronForIpc();
    const ses = fakeSession();
    const chromeWc = { id: 1 };
    const log = [];
    const tab = {
      wc: {
        session: ses,
        getURL: () => url,
        reload: () => log.push(['reload']),
        executeJavaScript: (code) => { log.push(['main-world', code]); return Promise.resolve(); },
        executeJavaScriptInIsolatedWorld: (world, scripts) => { log.push(['isolated', world, scripts]); return answer(); },
      },
    };
    let site;
    await withElectron(env.fake, async () => {
      const { registerIpc } = require('../src/main/ipc');
      registerIpc(ipcCtx({ tabs: { active: tab }, incognito: false }, chromeWc));
      site = await env.handlers['shield:clear-site']({ sender: chromeWc });
    });
    return { site, log };
  }

  test('the shield also empties the tab\'s sessionStorage (Chromium can\'t clear it for one origin, and the reload keeps it), from a world the page can\'t hook', async () => {
    const { site, log } = await shieldClear(() => Promise.resolve());
    assert.equal(site, 'track.example');
    const i = log.findIndex(([k, , s]) => k === 'isolated' && Array.isArray(s) && s.some((x) => /sessionStorage\.clear\(\)/.test(x.code)));
    assert.ok(i >= 0, 'sessionStorage cleared in an isolated world: ' + JSON.stringify(log));
    // Not in the page's own world, where a script could replace clear().
    assert.ok(!log.some(([k]) => k === 'main-world'));
    assert.ok(Number.isInteger(log[i][1]) && log[i][1] > 0, 'a real isolated world, not the main world (0)');
    // Before the reload, so the reloaded page finds nothing.
    const r = log.findIndex(([k]) => k === 'reload');
    assert.ok(r > i, 'reloaded after sessionStorage was emptied');
  });

  test('a page that never answers (busy or still loading) can\'t hold the shield\'s clear: it reloads anyway', async () => {
    const started = Date.now();
    const { site, log } = await shieldClear(() => new Promise(() => { }));
    assert.equal(site, 'track.example');
    assert.ok(log.some(([k]) => k === 'reload'), 'reloaded');
    assert.ok(Date.now() - started < 5000, 'did not wait for the page');
    // A failing call is the same.
    const failed = await shieldClear(() => Promise.reject(new Error('frame gone')));
    assert.ok(failed.log.some(([k]) => k === 'reload'));
  });

  test('an internal page is not a site: nothing is cleared, and no script runs in it', async () => {
    const { site, log } = await shieldClear(() => Promise.resolve(), 'biclutch://settings/');
    assert.equal(site, null);
    assert.deepEqual(log, []);
  });
});

// ---------------------------------------------------------------------------
// biclutch:// from web pages (finding 26)
// ---------------------------------------------------------------------------

function fakeElectronForPages() {
  const fake = {
    protocol: { registerSchemesAsPrivileged() { } },
    net: {
      fetch: async (url) => {
        const file = require('url').fileURLToPath(url);
        const body = await fs.promises.readFile(file);
        const type = file.endsWith('.css') ? 'text/css' : file.endsWith('.js') ? 'text/javascript' : 'text/html';
        return new Response(body, { status: 200, headers: { 'content-type': type } });
      },
    },
  };
  return fake;
}

function loadPages() {
  let handler = null;
  let pages;
  withElectron(fakeElectronForPages(), () => {
    pages = require('../src/main/pages');
    pages.attach({ protocol: { isProtocolHandled: () => false, handle: (scheme, fn) => { if (scheme === 'biclutch') handler = fn; } } });
  });
  return { pages, handler };
}

const UA = 'Mozilla/5.0 Chrome/150';
/** A request as protocol.handle sees it: subresources carry a user agent, navigations don't. */
function req(url, { referrer = '', ua = true, accept = '*/*' } = {}) {
  const headers = new Headers({ accept });
  if (ua) headers.set('user-agent', UA);
  return { url, referrer, headers, method: 'GET' };
}

async function outcome(p) {
  try {
    const res = await p;
    return { ok: true, status: res.status, text: await res.text(), type: res.headers.get('content-type') };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

describe('web pages can\'t load biclutch:// pages or files (finding 26)', () => {
  test('a web page\'s <link>, <script> or no-cors fetch of an internal file fails like an unknown scheme, with or without a referrer', async () => {
    const { handler } = loadPages();
    for (const r of [
      req('biclutch://home/pages.css', { referrer: 'https://evil.example/', accept: 'text/css,*/*;q=0.1' }),
      req('biclutch://home/pages.css', { referrer: '', accept: 'text/css,*/*;q=0.1' }),
      req('biclutch://home/pages.js', { referrer: 'https://evil.example/' }),
      req('biclutch://settings/', { referrer: '' }),
      req('biclutch://home/', { referrer: 'https://evil.example/' }),
    ]) {
      const got = await outcome(handler(r));
      assert.equal(got.ok, false, `${r.url} (referrer '${r.referrer}') was served: ${JSON.stringify(got).slice(0, 120)}`);
    }
  });

  test('a page the browser navigates to is served, and its own CSS and script load', async () => {
    const { pages, handler } = loadPages();
    // What main.js reports from did-start-navigation before the request.
    pages.noteNavigation({ url: 'biclutch://settings/', isMainFrame: true, isSameDocument: false });
    const doc = await outcome(handler(req('biclutch://settings/', { ua: false, accept: 'text/html' })));
    assert.equal(doc.ok, true, JSON.stringify(doc));
    assert.equal(doc.status, 200);
    // Its assets point at a per-launch path a web page can't guess.
    const css = /href="(\/[^"]+\/pages\.css)"/.exec(doc.text);
    const js = /src="(\/[^"]+\/pages\.js)"/.exec(doc.text);
    assert.ok(css && js, 'asset links rewritten: ' + doc.text.slice(0, 400));
    assert.notEqual(css[1], '/pages.css');
    const cssRes = await outcome(handler(req(`biclutch://settings${css[1]}`, { accept: 'text/css,*/*;q=0.1' })));
    assert.equal(cssRes.ok, true, JSON.stringify(cssRes).slice(0, 200));
    assert.match(cssRes.type, /css/);
    const jsRes = await outcome(handler(req(`biclutch://settings${js[1]}`)));
    assert.equal(jsRes.ok, true);
    // The same navigation can't be replayed by a page's fetch.
    assert.equal((await outcome(handler(req('biclutch://settings/', { ua: true })))).ok, false);
    assert.equal((await outcome(handler(req('biclutch://settings/', { ua: false })))).ok, false, 'a noted navigation is used once');
  });

  test('a web page\'s request (it carries a User-Agent) can\'t use up a navigation the browser noted, even while one is pending', async () => {
    const { pages, handler } = loadPages();
    // A new tab's navigation to biclutch://home/ is noted, and its request
    // hasn't arrived yet: a web page's <link>, <script> or fetch of the same
    // address in that moment must not get the page.
    pages.noteNavigation({ url: 'biclutch://home/', isMainFrame: true, isSameDocument: false, initiator: null });
    for (const accept of ['text/css,*/*;q=0.1', '*/*', 'text/html']) {
      const got = await outcome(handler(req('biclutch://home/', { referrer: 'https://evil.example/', accept })));
      assert.equal(got.ok, false, `a request with a User-Agent was served (accept ${accept}): ${JSON.stringify(got).slice(0, 120)}`);
    }
    // The browser's own request (no User-Agent) still gets the page: the
    // refused ones didn't use up the navigation.
    const doc = await outcome(handler(req('biclutch://home/', { ua: false, accept: 'text/html' })));
    assert.equal(doc.ok, true, 'the noted navigation was used up by a refused request: ' + JSON.stringify(doc).slice(0, 120));
    assert.equal(doc.status, 200);
    // And it is used once.
    assert.equal((await outcome(handler(req('biclutch://home/', { ua: false })))).ok, false);
  });

  test('frames, same-document moves and other schemes are never noted', async () => {
    const { pages, handler } = loadPages();
    pages.noteNavigation({ url: 'biclutch://home/', isMainFrame: false, isSameDocument: false });
    pages.noteNavigation({ url: 'biclutch://about/', isMainFrame: true, isSameDocument: true });
    pages.noteNavigation({ url: 'https://example.com/', isMainFrame: true, isSameDocument: false });
    assert.equal((await outcome(handler(req('biclutch://home/', { ua: false })))).ok, false);
    assert.equal((await outcome(handler(req('biclutch://about/', { ua: false })))).ok, false);
  });

  test('a web page\'s own attempt to navigate to biclutch:// (which tabs.js cancels after did-start-navigation) is never noted', async () => {
    const { pages, handler } = loadPages();
    pages.noteNavigation({ url: 'biclutch://settings/', isMainFrame: true, isSameDocument: false, initiator: { url: 'https://evil.example/' } });
    const broken = { get url() { throw new Error('frame gone'); } };
    pages.noteNavigation({ url: 'biclutch://about/', isMainFrame: true, isSameDocument: false, initiator: broken });
    assert.equal((await outcome(handler(req('biclutch://settings/', { ua: false })))).ok, false);
    assert.equal((await outcome(handler(req('biclutch://about/', { ua: false })))).ok, false);
    // A link on an internal page to another internal page still works.
    pages.noteNavigation({ url: 'biclutch://history/', isMainFrame: true, isSameDocument: false, initiator: { url: 'biclutch://home/' } });
    assert.equal((await outcome(handler(req('biclutch://history/', { ua: false })))).ok, true);
  });

  test('a path outside the per-launch folder, or a file that isn\'t a page asset, is refused', async () => {
    const { pages, handler } = loadPages();
    pages.noteNavigation({ url: 'biclutch://home/', isMainFrame: true, isSameDocument: false });
    const doc = await outcome(handler(req('biclutch://home/', { ua: false })));
    const folder = /href="\/([^/"]+)\/pages\.css"/.exec(doc.text)[1];
    for (const p of [`/${folder}/settings.html`, `/${folder}/../pages.css`, '/x/pages.css', `/${folder}/preload-pages.js`, `/${folder}/nope.js`]) {
      assert.equal((await outcome(handler(req(`biclutch://home${p}`)))).ok, false, p);
    }
  });
});

// ---------------------------------------------------------------------------
// spellcheck dictionaries (findings 29, 55)
// ---------------------------------------------------------------------------

function fakeSpellSession() {
  const calls = [];
  return {
    calls,
    setSpellCheckerLanguages: (l) => calls.push(['languages', l]),
    setSpellCheckerEnabled: (v) => calls.push(['enabled', v]),
    availableSpellCheckerLanguages: ['en-US', 'de-DE'],
  };
}

describe('spellcheck downloads nothing unless turned on (findings 29, 55)', () => {
  test('off by default; Settings can turn it on with a real true/false only', () => {
    assert.equal(h.spellcheckOf({}), false);
    assert.equal(h.spellcheckOf({ privacy: {} }), false);
    assert.equal(h.spellcheckOf({ privacy: { spellcheck: 'yes' } }), false);
    assert.equal(h.spellcheckOf({ privacy: { spellcheck: true } }), true);
    assert.deepEqual(h.cleanPrivacyPatch({ spellcheck: true }), { spellcheck: true });
    assert.deepEqual(h.cleanPrivacyPatch({ spellcheck: false }), { spellcheck: false });
    assert.equal(h.cleanPrivacyPatch({ spellcheck: 1 }), null);
  });

  test('off: the session gets no dictionary language, so Chromium has nothing to download', () => {
    const ses = fakeSpellSession();
    assert.equal(h.applySpellcheck(ses, false), false);
    assert.deepEqual(ses.calls.find(([k]) => k === 'languages'), ['languages', []]);
    assert.deepEqual(ses.calls.find(([k]) => k === 'enabled'), ['enabled', false]);
  });

  test('on: the person\'s languages that Chromium has a dictionary for', () => {
    const ses = fakeSpellSession();
    assert.equal(h.applySpellcheck(ses, true, ['de-DE', 'xx-YY']), true);
    assert.deepEqual(ses.calls.find(([k]) => k === 'languages'), ['languages', ['de-DE']]);
    const ses2 = fakeSpellSession();
    h.applySpellcheck(ses2, true, ['xx-YY']);
    assert.deepEqual(ses2.calls.find(([k]) => k === 'languages'), ['languages', ['en-US']]);
  });

  test('a session that can\'t take the setting does not throw', () => {
    assert.doesNotThrow(() => h.applySpellcheck({}, false));
    assert.doesNotThrow(() => h.applySpellcheck(null, false));
  });
});

// ---------------------------------------------------------------------------
// main.js wiring, before the app is ready
// ---------------------------------------------------------------------------

function fakeElectronForMain(userData) {
  const app = new EventEmitter();
  Object.assign(app, {
    isPackaged: false,
    commandLine: { appendSwitch() { }, hasSwitch: () => false },
    setPath() { },
    getPath: () => userData,
    requestSingleInstanceLock: () => true,
    whenReady: () => new Promise(() => { }), // never ready: only the early wiring runs
    quit() { },
    exit() { },
    getVersion: () => '0.0.0',
    getLocale: () => 'en-US',
    getPreferredSystemLanguages: () => ['en-US'],
  });
  const fake = {
    app,
    session: { defaultSession: {}, fromPartition: () => ({}) },
    nativeTheme: {},
    protocol: { registerSchemesAsPrivileged() { } },
    net: { fetch: () => Promise.reject(new Error('no network')) },
    ipcMain: { handle() { }, on() { } },
    Menu: { buildFromTemplate: () => ({ popup() { } }), setApplicationMenu() { } },
    clipboard: {},
    shell: {},
    dialog: {},
    BaseWindow: class { },
    WebContentsView: class { },
    safeStorage: { isEncryptionAvailable: () => false },
  };
  return { app, fake };
}

describe('main.js early wiring', () => {
  test('every session is made spellcheck-free the moment it exists (before any page loads), unless turned on', () => {
    const dir = fs.mkdtempSync(path.join(tmpRoot, 'main-'));
    const { app, fake } = fakeElectronForMain(dir);
    withElectron(fake, () => {
      require('../src/main/main');
      const ses = fakeSpellSession();
      app.emit('session-created', ses);
      assert.deepEqual(ses.calls.find(([k]) => k === 'languages'), ['languages', []], JSON.stringify(ses.calls));
    });
  });

  test('a navigation the browser starts is what lets biclutch:// serve the page', async () => {
    const dir = fs.mkdtempSync(path.join(tmpRoot, 'main-'));
    const { app, fake } = fakeElectronForMain(dir);
    let handler = null;
    let pages;
    withElectron({ ...fake, ...fakeElectronForPages() }, () => {
      require('../src/main/main');
      pages = require('../src/main/pages');
      pages.attach({ protocol: { isProtocolHandled: () => false, handle: (scheme, fn) => { if (scheme === 'biclutch') handler = fn; } } });
      const wc = new EventEmitter();
      app.emit('web-contents-created', {}, wc);
      wc.emit('did-start-navigation', { url: 'biclutch://history/', isMainFrame: true, isSameDocument: false });
    });
    const got = await outcome(handler(req('biclutch://history/', { ua: false })));
    assert.equal(got.ok, true, JSON.stringify(got).slice(0, 200));
  });
});
