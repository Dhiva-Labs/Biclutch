'use strict';

// Round-3 review fixes for navigation, pop-ups, tabs and downloads
// (src/main/tabs.js, menus.js, downloads.js, turbo.js), each written as the
// reviewer's exploit against the real modules on test doubles:
//  - a page gets a file:// page opened in a tab (page menu, window.open,
//    navigations and redirects): refused;
//  - a download whose starting frame is gone (Electron gives no tab) is not
//    the person's when the agent's tab asked for it, and is not saved when
//    nobody knows which tab asked while an agent could have;
//  - private windows' downloads stay out of downloads.json and out of the
//    list, count and "Clear finished" of other windows, and closing the
//    window cancels those under way (Turbo too, even before its first byte);
//  - a page that closes its own tab no longer breaks the next new tab;
//  - pop-ups need the person's press (not a shortcut's keys, Esc or a
//    held-down key, and not in a tab they left) or the agent's action;
//  - Turbo goes through the tab's session, never Node's own network stack;
//  - more program types are flagged, and file names lose bidi characters
//    and trailing dots and spaces.
// Everything runs on plain Node with a fake electron module.

const { describe, test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { EventEmitter } = require('node:events');

// ---------------------------------------------------------------------------
// A fake electron module, in place before any module under test loads.
// ---------------------------------------------------------------------------

const built = []; // menu templates given to Menu.buildFromTemplate

class FakeWebContents extends EventEmitter {
  constructor(id, session) {
    super();
    this.id = id;
    this.session = session;
    this.url = '';
    this.destroyed = false;
    this.openHandler = null;
    this.loads = [];
    this.navigationHistory = { canGoBack: () => false, canGoForward: () => false };
  }

  _live() { if (this.destroyed) throw new TypeError('Object has been destroyed'); }

  isDestroyed() { return this.destroyed; }

  getURL() { this._live(); return this.url; }

  getTitle() { this._live(); return ''; }

  loadURL(url) { this._live(); this.loads.push(url); this.url = url; return Promise.resolve(); }

  setWindowOpenHandler(fn) { this.openHandler = fn; }

  setWebRTCIPHandlingPolicy() { }

  isLoading() { this._live(); return false; }

  isCurrentlyAudible() { this._live(); return false; }

  isAudioMuted() { this._live(); return false; }

  getZoomFactor() { this._live(); return 1; }

  focus() { this._live(); }

  close() { if (!this.destroyed) { this.destroyed = true; this.emit('destroyed'); } }
}

let nextWcId = 100;
class FakeWebContentsView {
  constructor(opts = {}) {
    this.opts = opts;
    this.webContents = new FakeWebContents(nextWcId++, FakeWebContentsView.session);
    this.visible = false;
  }

  setBackgroundColor() { }

  setBounds() { }

  setVisible(v) { this.visible = v; }
}
FakeWebContentsView.session = { name: 'default' };

const fakeElectron = {
  WebContentsView: FakeWebContentsView,
  Menu: {
    buildFromTemplate(template) { built.push(template); return { popup() { } }; },
    setApplicationMenu() { },
  },
  clipboard: { writeText() { } },
  app: { quit() { }, getPath: () => os.tmpdir() },
  shell: { openPath() { }, showItemInFolder() { } },
};
const electronKey = require.resolve('electron');
require.cache[electronKey] = { id: electronKey, filename: electronKey, loaded: true, exports: fakeElectron, children: [], paths: [] };

const { TabManager, isLocalUrl, webMayOpen, webMayNavigate, ACTIVATION_MS } = require('../src/main/tabs');
const { buildMenus } = require('../src/main/menus');
const { DownloadManager, sanitizeFilename, isDangerousFile } = require('../src/main/downloads');
const { JsonStore } = require('../src/main/state');

const tmpRoot = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'biclutch-r3-navdl-'));
after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

const tick = () => new Promise((r) => setImmediate(r));
const until = async (fn, ms = 3000) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
};

/** A window as tabs.js sees it: chrome messages and the native window are recorded. */
function fakeWindow({ agents = null, incognito = false, dl = null } = {}) {
  const toasts = [];
  const fwin = {
    incognito,
    partition: incognito ? 'incog:1:1' : undefined,
    toasts,
    closed: false,
    appCtx: {
      darkTheme: () => false,
      stores: {
        settings: { get: () => ({ searchEngine: 'ddg' }) },
        history: { faviconOf: () => '', record() { }, updateTitle() { }, setFavicon() { } },
        bookmarks: { has: () => false },
      },
      blocker: { activeFor: () => true },
      agents,
      dl,
      menus: { pageContextMenu() { } },
    },
    win: {
      destroyed: false,
      contentView: { addChildView() { }, removeChildView() { } },
      isDestroyed() { return this.destroyed; },
      close() { fwin.closed = true; },
    },
    tabBounds: () => ({ x: 0, y: 0, width: 800, height: 600 }),
    keepChromeOnTop() { },
    layout() { },
    sendChrome(channel, payload) { if (channel === 'toast') toasts.push(payload.text); },
  };
  fwin.tabs = new TabManager(fwin);
  return fwin;
}

/** A tab on `url` whose page has committed (wc.url set), as after a load. */
function openTab(fwin, url) {
  const tab = fwin.tabs.create(url);
  tab.wc.url = url;
  return tab;
}

// ---------------------------------------------------------------------------
// Finding 2 (high): a web page gets a file:// page opened in a tab
// ---------------------------------------------------------------------------

describe('2: pages cannot get local pages opened in a tab', () => {
  const fileLink = 'file:///proc/self/cwd/Downloads/report.html';

  function contextMenu(pageUrl, params) {
    const fwin = fakeWindow();
    const tab = openTab(fwin, pageUrl);
    const created = [];
    const realCreate = fwin.tabs.create.bind(fwin.tabs);
    fwin.tabs.create = (url, opts) => { created.push(url); return realCreate(url, opts); };
    const turbo = [];
    const menus = buildMenus({
      wm: { focused: () => fwin },
      stores: { settings: { get: () => ({ searchEngine: 'ddg', mode: 'browse' }) }, bookmarks: { has: () => false } },
      product: { name: 'Biclutch' },
      dl: { startTurbo: (url) => turbo.push(url), markPersonDownload() { } },
    });
    built.length = 0;
    menus.pageContextMenu(fwin, tab, {
      x: 1, y: 1, linkURL: '', srcURL: '', mediaType: 'none', selectionText: '', isEditable: false, ...params,
    });
    const items = built[built.length - 1];
    const item = (label) => items.find((i) => i && i.label === label);
    return { items, item, created, turbo };
  }

  test('the reviewer\'s exploit: "Open Link in New Tab" on a file: link from a web page opens nothing', () => {
    const { item, created } = contextMenu('http://127.0.0.1:47811/', { linkURL: fileLink });
    const open = item('Open Link in New Tab');
    if (open) open.click();
    assert.deepEqual(created, [], 'a file: tab was opened from the page menu');
    assert.equal(open, undefined, 'the menu offers to open a local file');
  });

  test('"Open Image in New Tab" and "Save Image" refuse a file: image; Turbo is offered for web links only', () => {
    const { item, created } = contextMenu('https://site.example/', { mediaType: 'image', srcURL: 'file:///etc/passwd' });
    for (const label of ['Open Image in New Tab', 'Save Image']) {
      const it = item(label);
      if (it) it.click();
      assert.equal(it, undefined, label);
    }
    assert.deepEqual(created, []);
    const link = contextMenu('https://site.example/', { linkURL: 'file:///etc/passwd' });
    assert.equal(link.item('Turbo Download Link'), undefined);
  });

  test('internal pages and other local schemes are refused from a web page; web links still open', () => {
    for (const linkURL of ['biclutch://settings', 'view-source:https://site.example/', 'chrome://gpu', 'devtools://devtools/x', 'about:config', 'javascript:alert(1)']) {
      const { item, created } = contextMenu('https://site.example/', { linkURL });
      const open = item('Open Link in New Tab');
      if (open) open.click();
      assert.deepEqual(created, [], linkURL);
    }
    const ok = contextMenu('https://site.example/', { linkURL: 'https://other.example/a' });
    ok.item('Open Link in New Tab').click();
    assert.deepEqual(ok.created, ['https://other.example/a']);
    assert.ok(ok.item('Turbo Download Link'));
    // An internal page may open another internal page.
    const internal = contextMenu('biclutch://bookmarks', { linkURL: 'biclutch://history' });
    internal.item('Open Link in New Tab').click();
    assert.deepEqual(internal.created, ['biclutch://history']);
  });

  test('window.open and target=_blank to a local page open nothing', () => {
    const fwin = fakeWindow();
    const tab = openTab(fwin, 'https://site.example/');
    tab.wc.emit('before-mouse-event', {}, { type: 'mouseDown' });
    const before = fwin.tabs.tabs.length;
    for (const url of [fileLink, 'view-source:file:///etc/passwd', 'biclutch://settings', 'chrome://version']) {
      assert.deepEqual(tab.wc.openHandler({ url, disposition: 'foreground-tab' }), { action: 'deny' });
    }
    assert.equal(fwin.tabs.tabs.length, before);
  });

  test('a page can\'t navigate a tab or a frame to a local page, nor be redirected to one', () => {
    const fwin = fakeWindow();
    const tab = openTab(fwin, 'https://site.example/');
    const nav = (url) => {
      let prevented = false;
      tab.wc.emit('will-navigate', { preventDefault() { prevented = true; } }, url);
      return prevented;
    };
    const frame = (url) => {
      let prevented = false;
      tab.wc.emit('will-frame-navigate', { url, isMainFrame: false, preventDefault() { prevented = true; } });
      return prevented;
    };
    const redirect = (url) => {
      let prevented = false;
      tab.wc.emit('will-redirect', { url, preventDefault() { prevented = true; } }, url);
      return prevented;
    };
    for (const url of [fileLink, 'view-source:https://x.example/', 'chrome://settings', 'devtools://devtools/', 'about:version']) {
      assert.equal(nav(url), true, `navigate ${url}`);
      assert.equal(frame(url), true, `frame ${url}`);
      assert.equal(redirect(url), true, `redirect ${url}`);
    }
    for (const url of ['https://other.example/', 'about:blank', 'about:srcdoc', 'data:text/html,hi']) {
      assert.equal(nav(url), false, `navigate ${url}`);
      assert.equal(frame(url), false, `frame ${url}`);
    }
    // A local page the person opened keeps its links to other local pages.
    tab.wc.url = 'file:///home/me/docs/index.html';
    assert.equal(nav('file:///home/me/docs/next.html'), false);
    assert.equal(nav('view-source:file:///home/me/docs/next.html'), true);
  });

  test('the rules themselves', () => {
    assert.equal(webMayOpen('https://a.example/', 'https://b.example/'), true);
    assert.equal(webMayOpen('http://a.example/', ''), true);
    assert.equal(webMayOpen('biclutch://settings', 'https://b.example/'), false);
    assert.equal(webMayOpen('biclutch://settings', 'biclutch://home'), true);
    assert.equal(webMayOpen('file:///etc/passwd', 'file:///home/x.html'), false);
    assert.equal(webMayOpen('not a url', 'https://b.example/'), false);
    assert.equal(isLocalUrl('about:blank'), false);
    assert.equal(isLocalUrl('about:blank#blocked'), false);
    assert.equal(isLocalUrl('about:srcdoc'), false);
    assert.equal(isLocalUrl('about:config'), true);
    assert.equal(isLocalUrl('FILE:///etc/passwd'), true);
    assert.equal(isLocalUrl('https://a.example/'), false);
    assert.equal(webMayNavigate('file:///a', 'biclutch://home'), true, 'a file dropped on the new tab page');
    assert.equal(webMayNavigate('file:///a', 'https://x.example/'), false);
  });
});

// ---------------------------------------------------------------------------
// Downloads: test doubles
// ---------------------------------------------------------------------------

class FakeItem extends EventEmitter {
  constructor({ filename = 'file.bin', url = 'https://files.example/file.bin', chain } = {}) {
    super();
    this.filename = filename;
    this.url = url;
    this.chain = chain || [url];
    this.savePath = '';
    this.paused = false;
    this.calls = [];
    this.state = 'progressing';
  }

  getFilename() { return this.filename; }

  getURL() { return this.url; }

  getURLChain() { return this.chain; }

  getTotalBytes() { return 2048; }

  getReceivedBytes() { return this.state === 'completed' ? 2048 : 0; }

  setSavePath(p) { this.savePath = p; this.calls.push('setSavePath'); }

  pause() { this.paused = true; this.calls.push('pause'); }

  isPaused() { return this.paused; }

  canResume() { return this.paused; }

  resume() { this.paused = false; this.calls.push('resume'); }

  cancel() { this.calls.push('cancel'); this.state = 'cancelled'; setImmediate(() => this.emit('done', {}, 'cancelled')); }

  complete(body = 'body') {
    fs.writeFileSync(this.savePath, body);
    this.state = 'completed';
    this.emit('done', {}, 'completed');
  }
}

/** A session as downloads.js uses it: will-download, webRequest.onSendHeaders, isPersistent. */
function fakeSession({ persistent = true } = {}) {
  const ses = new EventEmitter();
  ses.isPersistent = () => persistent;
  // A request leaving a tab: reaches the download manager once it listens.
  ses.sent = () => { };
  ses.webRequest = { onSendHeaders(filter, fn) { ses.sent = fn; } };
  return ses;
}

function manager({ agents = null, wm = null, mode = 'agents' } = {}) {
  const dir = fs.mkdtempSync(path.join(tmpRoot, 'dl-'));
  const records = new JsonStore(path.join(dir, 'downloads.json'), { items: [] });
  const settings = new JsonStore(path.join(dir, 'settings.json'), { downloadDir: dir, turboSegments: 4, mode });
  const ctx = {};
  if (agents) ctx.agents = agents;
  if (wm) ctx.wm = wm;
  const dm = new DownloadManager(records, settings, ctx, { platform: 'linux' });
  return { dm, dir, records };
}

/** The agent holds tab 7 (agents.access); the bridge asks through approval(). */
function agentHolding({ held = [7], caused = () => false, anyCaused } = {}) {
  const asked = [];
  const tab = { id: 7, currentUrl: () => 'https://site.example/landing' };
  const win = { id: 1 };
  const agents = {
    access: new Map(held.map((id) => [id, { access: 'agent' }])),
    accessOf: (t) => (held.includes(t.id) ? 'agent' : null),
    agentCaused: caused,
    approval: (tabId, text, opts) => {
      asked.push({ tabId, text, opts });
      return new Promise((resolve) => opts.signal.addEventListener('abort', () => resolve({ allow: false, reason: 'stopped' }), { once: true }));
    },
  };
  if (anyCaused) agents.anyAgentCaused = anyCaused;
  const wm = { byTabWebContents: (wc) => (wc && wc.id === 7 ? { win, tab } : null) };
  return { agents, wm, asked };
}

// ---------------------------------------------------------------------------
// Finding 11 (medium): a download whose starting frame is gone counts as the person's
// ---------------------------------------------------------------------------

describe('11: a download whose frame is gone is judged by the tab that asked for it', () => {
  const url = 'http://127.0.0.1:41873/file?name=agentnav.exe';

  test('the reviewer\'s exploit: the agent clicks a slow download link, then navigates the tab; it still waits for the person', async () => {
    const { agents, wm, asked } = agentHolding();
    const { dm, dir } = manager({ agents, wm });
    const ses = fakeSession();
    dm.attach(ses);
    // The click: the request leaves tab 7.
    ses.sent({ webContentsId: 7, url, resourceType: 'other' });
    // The tab moved on; the server answers later, and Electron names no tab.
    const item = new FakeItem({ filename: 'agentnav.exe', url });
    ses.emit('will-download', {}, item, null);
    const rec = dm.list()[0];
    assert.equal(rec.state, 'approval', 'saved without asking: ' + JSON.stringify(rec));
    assert.equal(rec.byAgent, true);
    assert.equal(rec.tabId, 7);
    assert.deepEqual(item.calls, ['setSavePath', 'pause']);
    assert.ok(item.savePath.endsWith('.biclutch-pending'));
    await until(() => asked.length);
    assert.equal(asked[0].tabId, 7);
    assert.equal(fs.existsSync(path.join(dir, 'agentnav.exe')), false);
  });

  test('a tab the agent let go of a moment ago (agentCaused) that asked for it: not saved, as nobody can be asked there', async () => {
    const { agents, wm, asked } = agentHolding({ held: [], caused: (id) => id === 9 });
    const { dm } = manager({ agents, wm });
    const ses = fakeSession();
    dm.attach(ses);
    ses.sent({ webContentsId: 9, url, resourceType: 'other' });
    const item = new FakeItem({ filename: 'closed.bin', url });
    ses.emit('will-download', {}, item, null);
    await until(() => dm.list()[0].state === 'cancelled');
    assert.equal(asked.length, 0);
    assert.equal(dm.list()[0].maybeAgent, true);
    assert.equal(dm.list()[0].tabId, 9);
  });

  test('no tab known while the agent holds a tab: not saved (fails closed)', async () => {
    const { agents, wm, asked } = agentHolding();
    const { dm, dir } = manager({ agents, wm });
    const ses = fakeSession();
    dm.attach(ses);
    const item = new FakeItem({ filename: 'frame.bin', url: 'blob:https://site.example/1' });
    ses.emit('will-download', {}, item, null);
    await until(() => dm.list()[0].state === 'cancelled');
    assert.equal(asked.length, 0);
    assert.equal(item.calls.includes('resume'), false);
    assert.match(dm.list()[0].error, /the page that started it is gone/);
    assert.deepEqual(fs.readdirSync(dir).filter((f) => f.startsWith('frame')), []);
  });

  test('the person\'s own downloads stay theirs: their tab asked, or no agent could have', async () => {
    // Their tab (8) asked for it while the agent holds tab 7.
    let env = agentHolding();
    let m = manager({ agents: env.agents, wm: env.wm });
    let ses = fakeSession();
    m.dm.attach(ses);
    ses.sent({ webContentsId: 8, url: 'https://files.example/mine.zip', resourceType: 'other' });
    let item = new FakeItem({ filename: 'mine.zip', url: 'https://files.example/mine.zip' });
    ses.emit('will-download', {}, item, null);
    assert.equal(m.dm.list()[0].state, 'running');
    assert.equal(m.dm.list()[0].tabId, 8);
    assert.deepEqual(item.calls, ['setSavePath']);

    // Just browse: no agent could have caused it.
    env = agentHolding({ held: [] });
    m = manager({ agents: env.agents, wm: env.wm, mode: 'browse' });
    ses = fakeSession();
    m.dm.attach(ses);
    item = new FakeItem({ filename: 'mine.zip' });
    ses.emit('will-download', {}, item, null);
    assert.equal(m.dm.list()[0].state, 'running');

    // Agent mode, no tab held, and the bridge says nothing was let go of lately.
    env = agentHolding({ held: [], anyCaused: () => false });
    m = manager({ agents: env.agents, wm: env.wm });
    ses = fakeSession();
    m.dm.attach(ses);
    item = new FakeItem({ filename: 'mine.zip' });
    ses.emit('will-download', {}, item, null);
    assert.equal(m.dm.list()[0].state, 'running');
  });

  test('when the tabs that asked can\'t be judged (an error), it is held and not saved', async () => {
    for (const broken of ['byTabWebContents', 'agentCaused']) {
      const env = broken === 'agentCaused'
        ? agentHolding({ held: [], caused: () => { throw new Error('bridge gone'); } })
        : agentHolding();
      if (broken === 'byTabWebContents') env.wm.byTabWebContents = () => { throw new Error('window gone'); };
      const { dm, dir } = manager({ agents: env.agents, wm: env.wm });
      const ses = fakeSession();
      dm.attach(ses);
      ses.sent({ webContentsId: 9, url, resourceType: 'other' });
      const item = new FakeItem({ filename: 'unjudged.bin', url });
      ses.emit('will-download', {}, item, null);
      // Held (and, with nowhere to ask, cancelled at once), never running.
      assert.ok(['approval', 'cancelled'].includes(dm.list()[0].state), broken + ': saved without asking ' + JSON.stringify(dm.list()[0]));
      assert.equal(dm.list()[0].tabId, 9);
      assert.ok(item.calls.includes('pause'), broken);
      assert.ok(item.savePath.endsWith('.biclutch-pending'), broken);
      await until(() => dm.list()[0].state === 'cancelled');
      assert.equal(item.calls.includes('resume'), false, broken);
      assert.equal(fs.existsSync(path.join(dir, 'unjudged.bin')), false, broken);
    }
  });

  test('when several tabs asked for the same address, any of them the agent\'s makes it the agent\'s', () => {
    const { agents, wm } = agentHolding();
    const { dm } = manager({ agents, wm });
    const ses = fakeSession();
    dm.attach(ses);
    ses.sent({ webContentsId: 8, url, resourceType: 'other' });
    ses.sent({ webContentsId: 7, url, resourceType: 'other' });
    ses.sent({ webContentsId: 8, url: 'https://x.example/img.png', resourceType: 'image' });
    ses.emit('will-download', {}, new FakeItem({ url }), null);
    assert.equal(dm.list()[0].state, 'approval');
    assert.equal(dm.list()[0].tabId, 7);
  });
});

// ---------------------------------------------------------------------------
// Findings 30, 32, 58 (medium/low): private-window downloads saved to downloads.json
// ---------------------------------------------------------------------------

describe('30/32/58: private windows\' downloads are never saved and are listed only there', () => {
  test('the reviewer\'s exploit: a download in a private window leaves no record in downloads.json or in the shared list', async () => {
    const { dm, dir, records } = manager({ mode: 'browse' });
    const priv = fakeSession({ persistent: false });
    dm.attach(priv);
    const secret = 'https://files.example.test/report.bin?token=SECRET123';
    const item = new FakeItem({ filename: 'private-secret.bin', url: secret });
    priv.emit('will-download', {}, item, { id: 3, isDestroyed: () => false });
    item.complete('x');
    await new Promise((r) => setTimeout(r, 300)); // _notify saves after 250 ms
    records.flush();
    const onDisk = fs.readFileSync(path.join(dir, 'downloads.json'), 'utf8');
    assert.equal(onDisk.includes('SECRET123'), false, 'written to downloads.json: ' + onDisk);
    assert.equal(onDisk.includes('private-secret'), false);
    assert.deepEqual(dm.list(), [], 'listed for every window');
    // Its own window (its session) sees it.
    const mine = dm.list({ session: priv });
    assert.equal(mine.length, 1);
    assert.equal(mine[0].state, 'done');
    // Another window's page can't act on it by id; its own can.
    assert.equal(await dm.action(mine[0].id, 'remove'), false);
    assert.equal(dm.list({ session: priv }).length, 1);
    // The window closes: gone from memory too; the file itself stays.
    dm.forgetSession(priv);
    assert.deepEqual(dm.list({ session: priv }), []);
    assert.equal(fs.existsSync(path.join(dir, 'private-secret.bin')), true);
  });

  test('normal windows\' downloads are saved as before, and a private window\'s page sees both', async () => {
    const { dm, dir, records } = manager({ mode: 'browse' });
    const normal = fakeSession();
    const priv = fakeSession({ persistent: false });
    dm.attach(normal);
    dm.attach(priv);
    normal.emit('will-download', {}, new FakeItem({ filename: 'kept.bin', url: 'https://a.example/kept.bin' }), { id: 1 });
    priv.emit('will-download', {}, new FakeItem({ filename: 'gone.bin', url: 'https://a.example/gone.bin' }), { id: 2 });
    await new Promise((r) => setTimeout(r, 300));
    records.flush();
    const onDisk = fs.readFileSync(path.join(dir, 'downloads.json'), 'utf8');
    assert.ok(onDisk.includes('kept.bin'));
    assert.equal(onDisk.includes('gone.bin'), false);
    assert.deepEqual(dm.list().map((r) => r.filename), ['kept.bin']);
    assert.deepEqual(dm.list({ session: priv }).map((r) => r.filename).sort(), ['gone.bin', 'kept.bin']);
    // A private download still under way is cancelled when its window closes.
    const live = dm.live.get(String(dm.list({ session: priv }).find((r) => r.filename === 'gone.bin').id));
    dm.forgetSession(priv);
    assert.ok(live.item.calls.includes('cancel'));
  });

  test('an explicit incognito flag counts too, and a session that can\'t answer is treated as private', () => {
    const { dm } = manager({ mode: 'browse' });
    const flagged = fakeSession();
    dm.attach(flagged, { incognito: true });
    flagged.emit('will-download', {}, new FakeItem({ filename: 'a.bin' }), { id: 1 });
    const broken = fakeSession();
    broken.isPersistent = () => { throw new Error('gone'); };
    dm.attach(broken);
    broken.emit('will-download', {}, new FakeItem({ filename: 'b.bin' }), { id: 2 });
    assert.deepEqual(dm.list(), []);
  });

  test('"Clear finished" in one private window leaves another private window\'s downloads', async () => {
    const { dm } = manager({ mode: 'browse' });
    const normal = fakeSession();
    const a = fakeSession({ persistent: false });
    const b = fakeSession({ persistent: false });
    for (const s of [normal, a, b]) dm.attach(s);
    const done = (ses, name, id) => {
      const item = new FakeItem({ filename: name, url: `https://a.example/${name}` });
      ses.emit('will-download', {}, item, { id });
      item.complete('x');
      return item;
    };
    done(normal, 'saved.bin', 1);
    done(a, 'a-done.bin', 2);
    done(b, 'b-done.bin', 3);
    a.emit('will-download', {}, new FakeItem({ filename: 'a-running.bin' }), { id: 2 });
    const names = (ses) => dm.list({ session: ses }).map((r) => r.filename).sort();
    // From a normal window: the private lists are not touched.
    dm.clearFinished();
    assert.deepEqual(names(a), ['a-done.bin', 'a-running.bin']);
    assert.deepEqual(names(b), ['b-done.bin']);
    // From private window A: A's finished ones go, B's stay.
    dm.clearFinished({ session: a });
    assert.deepEqual(names(a), ['a-running.bin']);
    assert.deepEqual(names(b), ['b-done.bin'], 'another private window\'s downloads were cleared');
    dm.forgetSession(a);
    dm.forgetSession(b);
  });

  test('the toolbar count for a window\'s session leaves out other private windows\' downloads', () => {
    const { dm } = manager({ mode: 'browse' });
    const normal = fakeSession();
    const priv = fakeSession({ persistent: false });
    dm.attach(normal);
    dm.attach(priv);
    normal.emit('will-download', {}, new FakeItem({ filename: 'n.bin' }), { id: 1 });
    priv.emit('will-download', {}, new FakeItem({ filename: 'p.bin' }), { id: 2 });
    assert.equal(dm.summary({ session: normal }).active, 1);
    assert.equal(dm.summary({ session: priv }).active, 2);
    assert.equal(dm.summary().active, 2, 'with no session: every window\'s, as the badge is sent today');
    dm.forgetSession(priv);
  });

  test('closing a private window cancels its Turbo download still under way, and its partial file goes', async () => {
    const data = Buffer.alloc(256 * 1024, 3);
    const server = http.createServer((req, res) => {
      const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
      const s = m ? Number(m[1]) : 0;
      const e = m && m[2] ? Number(m[2]) : data.length - 1;
      res.writeHead(206, { 'Content-Range': `bytes ${s}-${e}/${data.length}`, 'Content-Length': e - s + 1 });
      if (e === 0) return res.end(data.subarray(0, 1));
      res.write(data.subarray(s, s + 1024)); // then nothing more: it stays under way
      return undefined;
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const priv = fakeSession({ persistent: false });
    priv.fetch = (input, init) => fetch(input, init);
    try {
      const { dm } = manager({ mode: 'browse' });
      const rec = await dm.startTurbo(`http://127.0.0.1:${server.address().port}/partial.bin`, priv);
      const live = dm.live.get(String(rec.id));
      await until(() => live.turbo.received > 0 && fs.existsSync(rec.path));
      let cancels = 0;
      const cancel = live.turbo.cancel.bind(live.turbo);
      live.turbo.cancel = () => { cancels++; return cancel(); };
      dm.forgetSession(priv);
      assert.equal(cancels, 1, 'not cancelled');
      assert.deepEqual(dm.list({ session: priv }), []);
      await until(() => !fs.existsSync(rec.path));
      assert.equal(fs.existsSync(rec.path + '.biclutchdl'), false);
      assert.equal(dm.live.has(String(rec.id)), false);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  test('a Turbo download cancelled while it asks for the size writes no file and asks for nothing more', async () => {
    const priv = fakeSession({ persistent: false });
    const calls = [];
    let answer;
    priv.fetch = (input, init) => {
      calls.push(init && init.headers && init.headers.Range);
      if (calls.length === 1) return new Promise((r) => { answer = r; });
      return new Promise(() => { });
    };
    const { dm } = manager({ mode: 'browse' });
    const rec = await dm.startTurbo('https://files.example/early.bin', priv);
    await until(() => answer);
    dm.forgetSession(priv); // the window closes before the server answers
    answer({ url: 'https://files.example/early.bin', status: 206, ok: true, headers: new Map([['content-range', 'bytes 0-0/4096']]), body: null });
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(fs.existsSync(rec.path), false, 'an empty file was left: ' + rec.path);
    assert.deepEqual(calls, ['bytes=0-0'], 'asked for more after it was cancelled');
  });

  test('closing a private window drops its downloads (TabManager.destroy)', () => {
    const forgotten = [];
    const fwin = fakeWindow({ incognito: true, dl: { forgetSession: (s) => forgotten.push(s) } });
    openTab(fwin, 'https://site.example/');
    fwin.tabs.destroy();
    assert.deepEqual(forgotten, [FakeWebContentsView.session]);
    const normal = fakeWindow({ dl: { forgetSession: (s) => forgotten.push(s) } });
    openTab(normal, 'https://site.example/');
    normal.tabs.destroy();
    assert.equal(forgotten.length, 1);
  });
});

// ---------------------------------------------------------------------------
// Finding 33 (low): window.close() leaves a dead tab; the next new tab crashes
// ---------------------------------------------------------------------------

describe('33: a page that closes its own tab', () => {
  /** What Electron does on window.close(): the webContents is destroyed and view.webContents goes away. */
  function pageCloses(tab) {
    const wc = tab.view.webContents;
    tab.view.webContents = undefined;
    wc.destroyed = true;
    wc.emit('destroyed');
  }

  test('the reviewer\'s exploit: the next new tab works, and the dead tab leaves the strip', () => {
    const fwin = fakeWindow();
    const first = openTab(fwin, 'https://site.example/start');
    const closer = openTab(fwin, 'https://site.example/closeme');
    pageCloses(closer);
    assert.doesNotThrow(() => fwin.tabs.create('https://site.example/after'));
    assert.equal(fwin.tabs.tabs.includes(closer), false);
    assert.doesNotThrow(() => fwin.tabs.snapshot());
    assert.equal(fwin.tabs.tabs.length, 2);
    assert.ok(fwin.tabs.tabs.includes(first));
    assert.equal(fwin.closed, false);
  });

  test('the active tab closing itself hands over to its neighbour; the last one closes the window', () => {
    const fwin = fakeWindow();
    const a = openTab(fwin, 'https://a.example/');
    const b = openTab(fwin, 'https://b.example/');
    assert.equal(fwin.tabs.activeId, b.id);
    pageCloses(b);
    assert.equal(fwin.tabs.activeId, a.id);
    pageCloses(a);
    assert.equal(fwin.closed, true);
  });

  test('tabs Biclutch closes, and a closing window, are not handled twice', () => {
    const fwin = fakeWindow();
    const a = openTab(fwin, 'https://a.example/');
    openTab(fwin, 'https://b.example/');
    assert.doesNotThrow(() => fwin.tabs.close(a.id));
    assert.equal(fwin.tabs.tabs.length, 1);
    fwin.win.destroyed = true;
    assert.doesNotThrow(() => fwin.tabs.destroy());
    assert.equal(fwin.tabs.tabs.length, 0);
  });
});

// ---------------------------------------------------------------------------
// Finding 25 (low): no pop-up blocker
// ---------------------------------------------------------------------------

describe('25: pop-ups need the person\'s press', () => {
  test('the reviewer\'s exploit: 25 window.open calls at load open no tab, and the person hears of it once', () => {
    const fwin = fakeWindow();
    const tab = openTab(fwin, 'https://ads.example/');
    const before = fwin.tabs.tabs.length;
    for (let i = 0; i < 25; i++) tab.wc.openHandler({ url: `https://ad.example/${i}`, disposition: 'foreground-tab' });
    assert.equal(fwin.tabs.tabs.length, before, 'pop-ups opened with no click');
    assert.equal(fwin.toasts.length, 1);
    assert.match(fwin.toasts[0], /Pop-up blocked/);
    assert.ok(tab.blockedPopups.length <= 5);
    assert.equal(tab.blockedPopups[tab.blockedPopups.length - 1], 'https://ad.example/24');
  });

  test('a click, tap or key press lets one pop-up through, for a few seconds', () => {
    const fwin = fakeWindow();
    const tab = openTab(fwin, 'https://site.example/');
    const open = (url) => { tab.wc.openHandler({ url, disposition: 'foreground-tab' }); return fwin.tabs.tabs.length; };
    const start = fwin.tabs.tabs.length;
    tab.wc.emit('before-mouse-event', {}, { type: 'mouseMove' });
    assert.equal(open('https://a.example/'), start, 'moving the mouse is no press');
    tab.wc.emit('before-mouse-event', {}, { type: 'mouseDown' });
    assert.equal(open('https://a.example/'), start + 1);
    assert.equal(open('https://b.example/'), start + 1, 'one pop-up per press');
    tab.wc.emit('before-input-event', {}, { type: 'keyDown', key: 'Enter' });
    assert.equal(open('https://c.example/'), start + 2);
    tab.wc.emit('input-event', {}, { type: 'gestureTap' });
    assert.equal(open('https://d.example/'), start + 3);
    tab.wc.emit('before-input-event', {}, { type: 'keyDown', key: 'Escape' });
    assert.equal(open('https://e.example/'), start + 3, 'Esc is no press');
    // Too late: the press is more than ACTIVATION_MS old.
    tab.wc.emit('before-mouse-event', {}, { type: 'mouseDown' });
    tab._activation = Date.now() - ACTIVATION_MS - 1;
    assert.equal(open('https://f.example/'), start + 3);
  });

  test('the click on a link gives the page it leads to no pop-up', () => {
    const fwin = fakeWindow();
    const tab = openTab(fwin, 'https://site.example/');
    const start = fwin.tabs.tabs.length;
    tab.wc.emit('before-mouse-event', {}, { type: 'mouseDown' });
    tab.wc.url = 'https://evil.example/';
    tab.wc.emit('did-navigate', {}, 'https://evil.example/');
    tab.wc.openHandler({ url: 'https://ad.example/', disposition: 'foreground-tab' });
    assert.equal(fwin.tabs.tabs.length, start);
  });

  // Key inputs as Electron 43 gives them to before-input-event (keyDown) and
  // input-event (rawKeyDown): checked on a real window.
  const keyInput = (type, over = {}) => ({
    type, key: 'a', code: 'KeyA', isAutoRepeat: false, isComposing: false,
    shift: false, control: false, alt: false, meta: false, location: 0, modifiers: [], ...over,
  });
  /** Sends `over` through both key listeners, as a real key press does. */
  const press = (tab, over) => {
    tab.wc.emit('before-input-event', { preventDefault() { } }, keyInput('keyDown', over));
    tab.wc.emit('input-event', {}, keyInput('rawKeyDown', over));
  };
  const ctrl = { control: true, modifiers: ['control'] };

  test('the reviewer\'s Ctrl+Tab: the tab left behind can\'t open a pop-up over the one the person moved to', () => {
    const fwin = fakeWindow();
    const a = openTab(fwin, 'https://ads.example/a');
    const b = openTab(fwin, 'https://news.example/b');
    fwin.tabs.activate(a.id);
    const tryOpen = () => a.wc.openHandler({ url: 'https://ads.example/popunder', disposition: 'foreground-tab' });
    tryOpen();
    const count = fwin.tabs.tabs.length;
    // Ctrl+Tab: both keys reach A's page before the menu switches tabs.
    press(a, { key: 'Control', code: 'ControlLeft', ...ctrl });
    press(a, { key: 'Tab', code: 'Tab', ...ctrl });
    fwin.tabs.activate(b.id);
    tryOpen();
    assert.equal(fwin.tabs.tabs.length, count, 'a pop-up from the tab left behind');
    assert.equal(fwin.tabs.active, b);
  });

  test('shortcut keys, Esc, modifier keys alone and held-down keys are no press', () => {
    const fwin = fakeWindow();
    const tab = openTab(fwin, 'https://site.example/');
    const open = () => { tab.wc.openHandler({ url: 'https://pop.example/', disposition: 'foreground-tab' }); return fwin.tabs.tabs.length; };
    const start = fwin.tabs.tabs.length;
    const none = {
      'Ctrl alone': { key: 'Control', code: 'ControlLeft', ...ctrl },
      'Ctrl+Tab': { key: 'Tab', code: 'Tab', ...ctrl },
      'Ctrl+L': { key: 'l', code: 'KeyL', ...ctrl },
      'Ctrl+Shift+Tab': { key: 'Tab', code: 'Tab', shift: true, control: true, modifiers: ['shift', 'control'] },
      'Cmd+L': { key: 'l', code: 'KeyL', meta: true, modifiers: ['meta'] },
      'Alt+Left': { key: 'ArrowLeft', code: 'ArrowLeft', alt: true, modifiers: ['alt'] },
      'Shift alone': { key: 'Shift', code: 'ShiftLeft', shift: true, modifiers: ['shift'] },
      'Alt alone': { key: 'Alt', code: 'AltLeft', alt: true, modifiers: ['alt'] },
      'AltGr alone': { key: 'AltGraph', code: 'AltRight' },
      'Meta alone': { key: 'Meta', code: 'MetaLeft', meta: true, modifiers: ['meta'] },
      F5: { key: 'F5', code: 'F5' },
      F11: { key: 'F11', code: 'F11' },
      F12: { key: 'F12', code: 'F12' },
      'Browser Back key': { key: 'BrowserBack', code: 'BrowserBack' },
      'Mail key': { key: 'LaunchMail', code: 'LaunchMail' },
      'Play/Pause key': { key: 'MediaPlayPause', code: 'MediaPlayPause' },
      'Volume key': { key: 'AudioVolumeUp', code: 'AudioVolumeUp' },
      'menu key': { key: 'ContextMenu', code: 'ContextMenu' },
      'Caps Lock': { key: 'CapsLock', code: 'CapsLock' },
      Escape: { key: 'Escape', code: 'Escape' },
      'held-down a': { isAutoRepeat: true, modifiers: ['isautorepeat'] },
      'no key name': { key: '', code: '' },
    };
    for (const [label, over] of Object.entries(none)) {
      press(tab, over);
      assert.equal(open(), start, label + ' let a pop-up through');
    }
    // Through input-event alone (keys DevTools sends): the same rules.
    tab.wc.emit('input-event', {}, keyInput('rawKeyDown', { key: 'Escape', code: 'Escape' }));
    assert.equal(open(), start, 'Esc through input-event');
    tab.wc.emit('input-event', {}, { type: 'rawKeyDown', key: 'a', modifiers: ['isautorepeat'] });
    assert.equal(open(), start, 'a held-down key through input-event');
    tab.wc.emit('input-event', {}, { type: 'rawKeyDown', key: 'Tab', modifiers: ['control'] });
    assert.equal(open(), start, 'Ctrl+Tab through input-event');
    // Typing still counts, and so do Enter and Ctrl+Enter (a link opened in a new tab).
    let n = start;
    for (const over of [{}, { key: 'A', shift: true, modifiers: ['shift'] }, { key: 'Enter', code: 'Enter' },
      { key: 'Enter', code: 'Enter', ...ctrl }, { key: 'Enter', code: 'Enter', meta: true, modifiers: ['meta'] }, { key: ' ', code: 'Space' },
      { key: 'Dead', code: 'BracketLeft' }, { key: 'Process', code: 'KeyN' }, { key: 'F', code: 'KeyF', shift: true, modifiers: ['shift'] }]) {
      press(tab, over);
      assert.equal(open(), ++n, JSON.stringify(over) + ' is a press');
    }
  });

  test('switching tabs drops the press of the tab left behind', () => {
    const fwin = fakeWindow();
    const a = openTab(fwin, 'https://a.example/');
    const b = openTab(fwin, 'https://b.example/');
    fwin.tabs.activate(a.id);
    const fromA = () => a.wc.openHandler({ url: 'https://pop.example/', disposition: 'foreground-tab' });
    // A real click in A, then the person moves to B.
    a.wc.emit('before-mouse-event', {}, { type: 'mouseDown' });
    fwin.tabs.activate(b.id);
    const count = fwin.tabs.tabs.length;
    fromA();
    assert.equal(fwin.tabs.tabs.length, count, 'a pop-up from a tab the person left');
    assert.equal(fwin.tabs.active, b);
    // Coming back doesn't bring the old press back either.
    fwin.tabs.activate(a.id);
    fromA();
    assert.equal(fwin.tabs.tabs.length, count);
    // A press in the tab that stays active still works.
    press(a, { key: 'Enter', code: 'Enter' });
    fwin.tabs.activate(a.id);
    fromA();
    assert.equal(fwin.tabs.tabs.length, count + 1);
  });

  test('while the agent acts, a page may open a couple of pop-ups, not a flood', () => {
    const adopted = [];
    const agents = { isAgentActing: () => true, adoptPopup: (o, t) => adopted.push(t.id) };
    const fwin = fakeWindow({ agents });
    const tab = openTab(fwin, 'https://site.example/');
    for (let i = 0; i < 10; i++) tab.wc.openHandler({ url: `https://a.example/${i}`, disposition: 'foreground-tab' });
    assert.equal(adopted.length, 2);
  });

  test('the page menu opens a blocked pop-up, or allows pop-ups from the site', () => {
    const fwin = fakeWindow();
    const tab = openTab(fwin, 'https://site.example/');
    tab.wc.openHandler({ url: 'https://pop.example/login', disposition: 'foreground-tab' });
    const menus = buildMenus({
      wm: { focused: () => fwin },
      stores: { settings: { get: () => ({ searchEngine: 'ddg', mode: 'browse' }) }, bookmarks: { has: () => false } },
      product: { name: 'Biclutch' },
      dl: {},
    });
    built.length = 0;
    menus.pageContextMenu(fwin, tab, { x: 1, y: 1, linkURL: '', srcURL: '', mediaType: 'none', selectionText: '', isEditable: false });
    const items = built[built.length - 1];
    const openIt = items.find((i) => i.label === 'Open Blocked Pop-up (pop.example)');
    const allow = items.find((i) => i.label === 'Allow Pop-ups from site.example');
    assert.ok(openIt && allow);
    const before = fwin.tabs.tabs.length;
    openIt.click();
    assert.equal(fwin.tabs.tabs.length, before + 1);
    assert.equal(fwin.tabs.tabs[fwin.tabs.tabs.length - 1].wc.loads[0], 'https://pop.example/login');
    allow.click();
    tab.wc.openHandler({ url: 'https://pop.example/2', disposition: 'foreground-tab' });
    assert.equal(fwin.tabs.tabs.length, before + 2);
  });
});

// ---------------------------------------------------------------------------
// Finding 35 (low): Turbo bypasses the browser's network stack
// ---------------------------------------------------------------------------

describe('35: Turbo downloads go through the tab\'s session', () => {
  test('the reviewer\'s exploit: every Turbo request goes through session.fetch (Secure DNS, proxy, cookies), none through Node\'s fetch', async () => {
    const data = Buffer.alloc(64 * 1024, 7);
    const server = http.createServer((req, res) => {
      const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
      if (m) {
        const s = Number(m[1]);
        const e = m[2] ? Number(m[2]) : data.length - 1;
        res.writeHead(206, { 'Content-Range': `bytes ${s}-${e}/${data.length}`, 'Content-Length': e - s + 1 });
        return res.end(data.subarray(s, e + 1));
      }
      res.writeHead(200, { 'Content-Length': data.length });
      return res.end(data);
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const realFetch = globalThis.fetch;
    const viaSession = [];
    const ses = fakeSession();
    ses.getUserAgent = () => 'UA';
    ses.fetch = (input, init) => {
      viaSession.push({ input, credentials: init.credentials, bypass: init.bypassCustomProtocolHandlers });
      return realFetch(input, init);
    };
    let nodeFetches = 0;
    globalThis.fetch = (...args) => { nodeFetches++; return realFetch(...args); };
    try {
      const { dm, dir } = manager({ mode: 'browse' });
      const rec = await dm.startTurbo(`http://127.0.0.1:${server.address().port}/big.bin`, ses);
      await until(() => dm.list()[0].state === 'done', 5000);
      assert.equal(nodeFetches, 0, 'Turbo used Node\'s own fetch');
      assert.ok(viaSession.length >= 2);
      assert.ok(viaSession.every((c) => c.credentials === 'include'));
      // Biclutch's own scheme handlers are skipped: no redirect can reach an internal page.
      assert.ok(viaSession.every((c) => c.bypass === true));
      assert.ok(fs.readFileSync(path.join(dir, rec.filename)).equals(data));
    } finally {
      globalThis.fetch = realFetch;
      server.close();
    }
  });

  test('only web addresses: file: and internal pages are refused (session.fetch would read them)', async () => {
    const ses = fakeSession();
    const asked = [];
    ses.fetch = (input) => { asked.push(input); return Promise.reject(new Error('no')); };
    const { dm } = manager({ mode: 'browse' });
    for (const url of ['file:///etc/passwd', 'biclutch://settings', 'data:text/plain,x']) {
      assert.equal(await dm.startTurbo(url, ses), null, url);
    }
    assert.deepEqual(asked, []);
    assert.deepEqual(dm.list(), []);
  });

  test('a redirect away from the web stops it (when the response names its final URL)', async () => {
    const { TurboDownload } = require('../src/main/turbo');
    const dest = path.join(tmpRoot, 'redir.bin');
    const t = new TurboDownload('https://site.example/x', dest, {
      fetch: async () => ({ url: 'file:///etc/passwd', status: 200, ok: true, headers: new Map(), body: null }),
    });
    t.on('error', () => { });
    assert.equal(await t.start(), 'error');
    assert.match(t.error, /Only web addresses/);
  });

  test('with no session to fetch through, it takes the normal download path', async () => {
    const { dm } = manager({ mode: 'browse' });
    const calls = [];
    const wc = { id: 4, downloadURL: (u) => calls.push(u) };
    assert.equal(await dm.startTurbo('https://files.example/a.zip', {}, { wc }), null);
    assert.deepEqual(calls, ['https://files.example/a.zip']);
    assert.deepEqual(dm.list(), []);
    // A resumed Turbo download with no session anywhere fails instead of going around it.
    const rec = { id: 99, kind: 'turbo', url: 'https://files.example/b.zip', path: path.join(tmpRoot, 'b.zip'), state: 'paused' };
    assert.equal(dm._runTurbo(rec, null), null);
    assert.equal(rec.state, 'interrupted');
  });

  test('a private window\'s Turbo download stays out of downloads.json', async () => {
    const priv = fakeSession({ persistent: false });
    priv.fetch = () => new Promise(() => { }); // never answers: it stays running
    const { dm } = manager({ mode: 'browse' });
    const rec = await dm.startTurbo('https://files.example/p.bin', priv);
    assert.ok(rec);
    assert.deepEqual(dm.list(), []);
    assert.equal(dm.list({ session: priv }).length, 1);
    dm.forgetSession(priv);
  });
});

// ---------------------------------------------------------------------------
// Finding 36 (low): missing program types, bidi characters, trailing dots and spaces
// ---------------------------------------------------------------------------

describe('36: file names and the program warning', () => {
  test('the reviewer\'s names: all flagged as programs now', () => {
    for (const name of ['setup.exe ', 'setup.exe.', 'tool.pif', 'a.scf', 'x.url', 'disk.iso', 'x.cpl', 'x.msc', 'x.terminal',
      'x.application', 'x.appref-ms', 'x.xll', 'x.img', 'x.vhd', 'x.chm', 'x.ws', 'x.wsh', 'x.webloc', 'x.fileloc', 'invoice‮fdp.exe']) {
      assert.equal(isDangerousFile(name), true, JSON.stringify(name));
    }
    for (const name of ['report.pdf', 'photo.jpg', 'archive.zip', 'notes.txt', 'noext', '', 'js', 'page.html']) {
      assert.equal(isDangerousFile(name), false, name);
    }
  });

  test('names lose bidi and invisible characters, dots and spaces at the ends, and device names', () => {
    assert.equal(sanitizeFilename('invoice‮fdp.exe'), 'invoicefdp.exe');
    assert.equal(sanitizeFilename('a​b⁦c\u0007.txt'), 'abc.txt');
    assert.equal(sanitizeFilename('setup.exe. . '), 'setup.exe');
    assert.equal(sanitizeFilename('  ..hidden'), 'hidden');
    assert.equal(sanitizeFilename('CON.txt'), '_CON.txt');
    assert.equal(sanitizeFilename('a/b\\c:d*e?.pdf'), 'a_b_c_d_e_.pdf');
    assert.equal(sanitizeFilename('...'), 'download');
    assert.equal(sanitizeFilename(''), 'download');
    const long = sanitizeFilename('x'.repeat(300) + '.exe');
    assert.equal(Array.from(long).length, 150);
    assert.ok(long.endsWith('.exe'), 'a shortened name keeps its extension');
  });

  test('a Turbo download of "setup.exe%20" is saved and flagged as setup.exe', async () => {
    const ses = fakeSession();
    ses.fetch = () => new Promise(() => { });
    const { dm } = manager({ mode: 'browse' });
    const rec = await dm.startTurbo('https://site.example/setup.exe%20', ses);
    assert.equal(rec.filename, 'setup.exe');
    assert.equal(dm.list()[0].dangerous, true);
    const rtl = await dm.startTurbo('https://site.example/invoice%E2%80%AEfdp.exe', ses);
    assert.equal(rtl.filename, 'invoicefdp.exe');
  });
});
