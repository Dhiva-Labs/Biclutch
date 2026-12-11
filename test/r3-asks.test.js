'use strict';

// Round-3 follow-ups other owners asked for in these files:
//  - adblock.js: a stand-in is served only under a random id of its own, only
//    in the session it was made for, and anything else on biclutch-res: is a
//    network error (no sequential ids to walk, no id shared between sites);
//  - sitedata.js: the shield's clear names no storage types, so every kind
//    of the origin's storage goes (buckets and origin-private files too);
//  - panel/host.js: the assistant sends nothing outside Browse with agents
//    mode, and a switch to Just browse stops its runs and closes its panels
//    (ipc.js tells it);
//  - tabs.js: activate(id, { focus: false }) and create(url, { focus: false })
//    show a tab without giving its page keyboard focus; a page closing itself
//    in front of a tab an agent holds doesn't focus that tab; a pop-up from a
//    tab an agent holds opens behind;
//  - ipc.js: the downloads page passes its own session (a private window's
//    downloads show only there);
//  - Settings has a Spellcheck switch for privacy.spellcheck;
//  - state.js: assistant.localConfirmed defaults to [].
// Everything runs on plain Node with a fake electron module.

const { describe, test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const ROOT = path.join(__dirname, '..');
const TMP_ROOT = path.join(ROOT, '.tmp');
fs.mkdirSync(TMP_ROOT, { recursive: true });
const tmp = fs.mkdtempSync(path.join(TMP_ROOT, 'biclutch-r3-asks-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

// ---------------------------------------------------------------------------
// A fake electron module, in place before any module under test loads.
// ---------------------------------------------------------------------------

class FakeWebContents extends EventEmitter {
  constructor(id) {
    super();
    this.id = id;
    this.session = { name: 'default' };
    this.url = '';
    this.destroyed = false;
    this.openHandler = null;
    this.focusCalls = 0;
    this.navigationHistory = { canGoBack: () => false, canGoForward: () => false };
  }

  isDestroyed() { return this.destroyed; }

  getURL() { return this.url; }

  getTitle() { return ''; }

  loadURL(url) { this.url = url; return Promise.resolve(); }

  setWindowOpenHandler(fn) { this.openHandler = fn; }

  setWebRTCIPHandlingPolicy() { }

  isLoading() { return false; }

  isCurrentlyAudible() { return false; }

  isAudioMuted() { return false; }

  getZoomFactor() { return 1; }

  focus() { this.focusCalls += 1; }

  close() { if (!this.destroyed) { this.destroyed = true; this.emit('destroyed'); } }
}

let nextWcId = 500;
class FakeWebContentsView {
  constructor() {
    this.webContents = new FakeWebContents(nextWcId++);
    this.visible = false;
  }

  setBackgroundColor() { }

  setBounds() { }

  setVisible(v) { this.visible = v; }
}

const ipcHandlers = {};
const ipcListeners = {};
const fakeElectron = {
  WebContentsView: FakeWebContentsView,
  ipcMain: { handle: (ch, fn) => { ipcHandlers[ch] = fn; }, on: (ch, fn) => { ipcListeners[ch] = fn; } },
  app: { getVersion: () => '0.0.0', getPath: () => tmp },
  dialog: {},
  nativeTheme: {},
  shell: {},
};
const electronKey = require.resolve('electron');
require.cache[electronKey] = { id: electronKey, filename: electronKey, loaded: true, exports: fakeElectron, children: [], paths: [] };

const { AdBlocker, decodeDataUrl } = require('../src/main/adblock');
const { clearSiteData } = require('../src/main/sitedata');
const { AssistantHost, AGENTS_OFF, NOT_SET_UP } = require('../src/main/agent/panel/host');
const { TabManager } = require('../src/main/tabs');
const { registerIpc } = require('../src/main/ipc');
const { SETTINGS_DEFAULTS } = require('../src/main/state');

// ---------------------------------------------------------------------------
// adblock.js: stand-ins
// ---------------------------------------------------------------------------

const AD_STATUS = 'data:application/javascript,window.google_ad_status%20%3D%201%3B';
const GIF = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
const STUB_URL = /^biclutch-res:\/\/stub\/([0-9a-f]{32})$/;

function blocker() {
  const s = { adblockEnabled: true, adblockAllowlist: [] };
  return new AdBlocker({ get: () => s, set: (p) => Object.assign(s, p) });
}

/** A session as AdBlocker.attach uses it: the scheme handler and onBeforeRequest are kept. */
function fakeAdSession(name) {
  const ses = { name, handler: null, onBefore: null };
  ses.protocol = {
    isProtocolHandled: () => !!ses.handler,
    handle: (scheme, fn) => { assert.equal(scheme, 'biclutch-res'); ses.handler = fn; },
  };
  ses.webRequest = { onBeforeRequest: (filter, fn) => { ses.onBefore = fn; } };
  return ses;
}

const request = (url, origin = null) => ({ url, headers: new Headers(origin ? { origin } : {}) });

/** The handler's answer: { status, body } for a served stand-in, or { error } for a network error. */
async function fetchStub(handler, url, origin) {
  try {
    const res = await handler(request(url, origin));
    return { status: res.status, body: Buffer.from(await res.arrayBuffer()), type: res.headers.get('content-type') };
  } catch (err) {
    return { error: err.message };
  }
}

describe('adblock.js: stand-ins only under a random id of their own, in their own session', () => {
  test('every redirect gets a new unguessable id, so no id is shared between pages or sites', () => {
    const b = blocker();
    const ses = fakeAdSession('normal');
    const a = b.stubUrl(AD_STATUS, ses);
    const again = b.stubUrl(AD_STATUS, ses);
    assert.match(a, STUB_URL);
    assert.match(again, STUB_URL);
    assert.notEqual(a, again, 'the same stand-in got the same id twice');
    assert.equal(b.stubUrl('not a data url', ses), null);
  });

  test('the session it was made in serves it; another session, a sequential id or a made-up id get a network error, not a 404', async () => {
    const b = blocker();
    const normal = fakeAdSession('normal');
    const priv = fakeAdSession('private');
    b.attach(normal);
    b.attach(priv);
    const url = b.stubUrl(AD_STATUS, priv);

    const served = await fetchStub(priv.handler, url, 'https://news.example');
    assert.equal(served.status, 200);
    assert.equal(served.body.toString(), decodeDataUrl(AD_STATUS).body.toString());
    assert.equal(served.type, 'application/javascript');

    // A page in another window can't read a private window's stand-in.
    assert.deepEqual(await fetchStub(normal.handler, url), { error: 'not available' });
    // The old sequential ids, and anything else, fail like an unknown scheme.
    const id = STUB_URL.exec(url)[1];
    for (const other of [
      'biclutch-res://stub/0', 'biclutch-res://stub/1', `biclutch-res://stub/${'0'.repeat(32)}`,
      `biclutch-res://stub/${id}?x=1`, `biclutch-res://stub/${id}/`, `biclutch-res://other/${id}`,
      `biclutch-res://stub/${id.toUpperCase()}`, 'biclutch-res://stub/', 'biclutch-res://stub/../stub/0',
    ]) {
      assert.deepEqual(await fetchStub(priv.handler, other), { error: 'not available' }, other);
    }
  });

  test('a blocked request with a redirect filter is sent to a stand-in its own session serves', async () => {
    const b = blocker();
    const ses = fakeAdSession('normal');
    const other = fakeAdSession('other');
    b.attach(ses);
    b.attach(other);
    // A stand-in engine: every request matches, with the ad_status redirect.
    b.engine = { match: () => ({ match: true, redirect: { dataUrl: AD_STATUS } }) };
    const answer = await new Promise((resolve) => ses.onBefore({
      url: 'https://static.doubleclick.net/instream/ad_status.js',
      resourceType: 'script',
      referrer: 'https://video.example/',
      webContentsId: 0,
    }, resolve));
    assert.match(answer.redirectURL, STUB_URL);
    assert.equal((await fetchStub(ses.handler, answer.redirectURL)).status, 200);
    assert.deepEqual(await fetchStub(other.handler, answer.redirectURL), { error: 'not available' });
  });

  test('a session keeps a bounded number of ids; the oldest go first', async () => {
    const b = blocker();
    const ses = fakeAdSession('normal');
    b.attach(ses);
    const first = b.stubUrl(GIF, ses);
    for (let i = 0; i < 2000; i++) b.stubUrl(GIF, ses);
    const last = b.stubUrl(GIF, ses);
    assert.deepEqual(await fetchStub(ses.handler, first), { error: 'not available' });
    assert.equal((await fetchStub(ses.handler, last)).status, 200);
  });
});

// ---------------------------------------------------------------------------
// sitedata.js: the shield's clear
// ---------------------------------------------------------------------------

describe('sitedata.js clears every kind of the origin\'s storage', () => {
  test('cookies of the whole site, then clearStorageData({ origin }) with no list of storage types', async () => {
    const removed = [];
    const clears = [];
    const ses = {
      cookies: {
        get: async () => [
          { domain: '.track.example', name: 'a', path: '/', secure: true },
          { domain: 'www.track.example', name: 'b', path: '/x', secure: false },
          { domain: '.other.example', name: 'keep', path: '/', secure: true },
        ],
        remove: async (url, name) => { removed.push([url, name]); },
      },
      clearStorageData: async (opts) => { clears.push(opts); },
    };
    assert.equal(await clearSiteData(ses, 'https://www.track.example/page?q=1'), 'track.example');
    assert.deepEqual(removed, [['https://track.example/', 'a'], ['http://www.track.example/x', 'b']]);
    // No storages or quotas list: Electron then clears every kind, storage
    // buckets and origin-private files included.
    assert.deepEqual(clears, [{ origin: 'https://www.track.example' }]);
  });

  test('an internal page or a non-web address is not a site: nothing is cleared', async () => {
    const ses = {
      cookies: { get: async () => { throw new Error('read cookies'); }, remove: async () => { throw new Error('removed'); } },
      clearStorageData: async () => { throw new Error('cleared'); },
    };
    assert.equal(await clearSiteData(ses, 'biclutch://settings'), null);
    assert.equal(await clearSiteData(ses, 'file:///etc/passwd'), null);
    assert.equal(await clearSiteData(ses, 'not a url'), null);
  });
});

// ---------------------------------------------------------------------------
// panel/host.js: nothing is sent outside Browse with agents mode
// ---------------------------------------------------------------------------

function fakeSettings(data) {
  return {
    data,
    get() { return this.data; },
    set(patch) { Object.assign(this.data, patch); return this.data; },
    flush() { },
  };
}

function fakeSafeStorage() {
  return {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptString: (s) => Buffer.from(`ENC:${s}`),
    decryptString: (buf) => Buffer.from(buf).toString('utf8').slice(4),
  };
}

let hostCount = 0;
/** An AssistantHost set up for a confirmed custom server on this computer, its provider scripted. */
function makeHost(mode, { windows = [] } = {}) {
  hostCount += 1;
  const settings = fakeSettings({
    mode,
    assistant: { provider: 'custom', baseUrl: 'http://127.0.0.1:9/v1', model: 'fake-model', localConfirmed: ['custom http://127.0.0.1:9/v1'] },
  });
  const created = [];
  const turns = [];
  const factory = () => {
    created.push(true);
    return {
      newHistory: () => [],
      addUserText(history, text) { history.push({ role: 'user', text }); },
      // Each turn waits until the test lets it go.
      turn: () => new Promise((resolve) => turns.push(() => resolve({ stopReason: 'end', toolCalls: [] }))),
      addToolResults() { },
    };
  };
  const host = new AssistantHost({ stores: { settings }, agents: { accessOf: () => null }, wm: { windows } }, {
    safeStorage: fakeSafeStorage(),
    userData: path.join(tmp, `host-${hostCount}`),
    tools: [],
    createOpenAI: factory,
    createAnthropic: factory,
  });
  return { host, settings, created, turns };
}

function panelWindow(id = 1) {
  const sent = [];
  const win = {
    id,
    sent,
    tabs: { active: null },
    panelOpen: true,
    toggled: [],
    panelView: { webContents: { isDestroyed: () => false, send: (channel, event) => sent.push(event) } },
    togglePanel(open) { this.toggled.push(open); this.panelOpen = !!open; return this.panelOpen; },
  };
  return win;
}

describe('panel/host.js: the assistant works only in Browse with agents mode', () => {
  for (const mode of ['browse', null, undefined]) {
    test(`in mode ${mode}, send is refused with a short message and nothing reaches the provider`, async () => {
      const { host, created } = makeHost(mode);
      const win = panelWindow();
      await assert.rejects(host.send(win, 'What is on this page?'), { message: AGENTS_OFF });
      assert.equal(created.length, 0, 'a provider was made');
      assert.deepEqual(host.state(win).messages, [], 'the message was recorded');
      assert.deepEqual(win.sent, []);
    });
  }

  test('in Browse with agents mode the same send starts a run (control)', async () => {
    const { host, created } = makeHost('agents');
    const win = panelWindow();
    assert.deepEqual(await host.send(win, 'hi'), { ok: true });
    await new Promise((r) => setImmediate(r));
    assert.equal(created.length, 1);
    host.stop(win);
    await host.idle(win);
  });

  test('the mode check comes first: a not-set-up assistant in Just browse still says it is off', async () => {
    const { host, settings } = makeHost('browse');
    settings.data.assistant = { provider: 'anthropic', baseUrl: '', model: '' };
    await assert.rejects(host.send(panelWindow(), 'hi'), { message: AGENTS_OFF });
    settings.data.mode = 'agents';
    await assert.rejects(host.send(panelWindow(), 'hi'), { message: NOT_SET_UP });
  });

  test('switching to Just browse stops a run under way and closes every open panel; the transcript stays', async () => {
    const a = panelWindow(1);
    const b = panelWindow(2);
    const closed = panelWindow(3);
    closed.panelOpen = false;
    const { host, settings, turns } = makeHost('agents', { windows: [a, b, closed] });
    await host.send(a, 'start something');
    await new Promise((r) => setImmediate(r));
    assert.equal(host.state(a).busy, true);

    // Still in agents mode: nothing happens.
    host.modeChanged();
    assert.equal(host.state(a).busy, true);
    assert.deepEqual(a.toggled, []);

    settings.data.mode = 'browse';
    host.modeChanged();
    // The provider never answers: only the stop can end the run.
    let timer;
    await Promise.race([host.idle(a), new Promise((r) => { timer = setTimeout(r, 2000); })]);
    clearTimeout(timer);
    assert.equal(host.state(a).busy, false, 'the run kept going');
    assert.equal(a.sent.filter((e) => e.type === 'done').pop().stopReason, 'stopped');
    for (const release of turns) release();
    assert.deepEqual(a.toggled, [false]);
    assert.deepEqual(b.toggled, [false]);
    assert.deepEqual(closed.toggled, [], 'a closed panel was toggled');
    assert.equal(host.state(a).messages[0].text, 'start something');
  });

  test('ipc.js tells the assistant after a mode switch (toolbar, menus and Settings)', async () => {
    const calls = [];
    const settings = fakeSettings({ mode: 'agents' });
    const toasts = [];
    const w = { id: 1, sendChrome: (ch, p) => { if (ch === 'toast') toasts.push(p.text); } };
    const ctx = {
      wm: { windows: [w], byChromeWebContents: () => w, byPanelWebContents: () => null, byTabWebContents: () => null, focused: () => w, broadcast() { } },
      stores: { settings, history: { clear() { } } },
      blocker: {}, dl: {}, menus: {}, reader: {}, doh: {},
      assistant: { modeChanged: () => calls.push(['assistant', settings.data.mode]) },
      agents: {
        applyMode: async () => { calls.push(['applyMode', settings.data.mode]); }, status: () => ({ running: false, error: '' }), connectionInfo: () => ({}),
        stdioCommand: () => ({}), desktopConfigPath: () => '',
      },
      product: { name: 'Biclutch' },
    };
    registerIpc(ctx);
    // The toolbar switch, the menus and Ctrl+Shift+M (ctx.setMode, mode:set).
    await ctx.setMode('browse', w);
    assert.deepEqual(calls, [['applyMode', 'browse'], ['assistant', 'browse']]);
    assert.deepEqual(toasts, ['Agents are off. Biclutch is in Just browse mode.']);
    // Settings (pages:set-mode).
    calls.length = 0;
    settings.data.mode = 'agents';
    await ipcHandlers['pages:set-mode']({ senderFrame: { url: 'biclutch://settings/', top: { url: 'biclutch://settings/' } } }, 'browse');
    assert.deepEqual(calls, [['applyMode', 'browse'], ['assistant', 'browse']]);
  });
});

// ---------------------------------------------------------------------------
// tabs.js: showing a tab without focusing its page
// ---------------------------------------------------------------------------

function fakeWindow({ agents = null } = {}) {
  const fwin = {
    incognito: false,
    partition: undefined,
    closed: false,
    appCtx: {
      darkTheme: () => false,
      stores: {
        settings: { get: () => ({}) },
        history: { faviconOf: () => '', record() { }, updateTitle() { }, setFavicon() { } },
        bookmarks: { has: () => false },
      },
      blocker: { activeFor: () => true },
      agents,
      menus: { pageContextMenu() { } },
    },
    win: {
      contentView: { addChildView() { }, removeChildView() { } },
      isDestroyed: () => false,
      close() { fwin.closed = true; },
    },
    tabBounds: () => ({ x: 0, y: 0, width: 800, height: 600 }),
    keepChromeOnTop() { },
    layout() { },
    sendChrome() { },
  };
  fwin.tabs = new TabManager(fwin);
  return fwin;
}

function openTab(fwin, url, opts) {
  const tab = fwin.tabs.create(url, opts);
  tab.wc.url = url;
  return tab;
}

/** What Electron does on window.close(): the page is destroyed and view.webContents goes away. */
function pageCloses(tab) {
  const wc = tab.view.webContents;
  tab.view.webContents = undefined;
  wc.destroyed = true;
  wc.emit('destroyed');
}

describe('tabs.js: { focus: false }', () => {
  test('activate(id) focuses the page; activate(id, { focus: false }) shows it without focus', () => {
    const fwin = fakeWindow();
    const a = openTab(fwin, 'https://a.example/');
    const b = openTab(fwin, 'https://b.example/', { background: true });
    assert.equal(b.wc.focusCalls, 0);
    fwin.tabs.activate(b.id, { focus: false });
    assert.equal(fwin.tabs.activeId, b.id);
    assert.equal(b.view.visible, true);
    assert.equal(a.view.visible, false);
    assert.equal(b.wc.focusCalls, 0, 'the page got keyboard focus');
    fwin.tabs.activate(a.id);
    assert.equal(a.wc.focusCalls, 2, 'created in front, then activated');
  });

  test('create(url, { focus: false }) shows the new tab without focus; the default still focuses it', () => {
    const fwin = fakeWindow();
    openTab(fwin, 'https://a.example/');
    const shown = openTab(fwin, 'https://b.example/', { focus: false });
    assert.equal(fwin.tabs.activeId, shown.id);
    assert.equal(shown.wc.focusCalls, 0);
    const normal = openTab(fwin, 'https://c.example/');
    assert.equal(normal.wc.focusCalls, 1);
  });

  test('create(url, { background: true, focus: false }): a first tab is shown anyway, still without focus', () => {
    const fwin = fakeWindow();
    const first = openTab(fwin, 'https://a.example/', { background: true, focus: false });
    assert.equal(fwin.tabs.activeId, first.id);
    assert.equal(first.wc.focusCalls, 0);
    const behind = openTab(fwin, 'https://b.example/', { background: true, focus: false });
    assert.equal(fwin.tabs.activeId, first.id);
    assert.equal(behind.wc.focusCalls, 0);
  });

  test('a page closing itself in front of a tab an agent holds shows that tab without focus; a person\'s tab still gets it', () => {
    const held = new Set();
    const fwin = fakeWindow({ agents: { accessOf: (tab) => (held.has(tab.id) ? 'agent' : null), isAgentActing: () => false } });
    const agentTab = openTab(fwin, 'https://agent.example/', { background: true });
    const front = openTab(fwin, 'https://front.example/');
    held.add(agentTab.id);
    fwin.tabs.move(agentTab.id, 1); // the agent's tab is next after the front one
    const before = agentTab.wc.focusCalls;
    pageCloses(front);
    assert.equal(fwin.tabs.activeId, agentTab.id);
    assert.equal(agentTab.wc.focusCalls, before, 'the agent\'s tab got keyboard focus');

    // Control: the next tab is the person's own.
    const mine = openTab(fwin, 'https://mine.example/', { background: true });
    const front2 = openTab(fwin, 'https://front2.example/');
    fwin.tabs.move(mine.id, fwin.tabs.tabs.length - 1);
    const mineBefore = mine.wc.focusCalls;
    pageCloses(front2);
    assert.equal(fwin.tabs.activeId, mine.id);
    assert.equal(mine.wc.focusCalls, mineBefore + 1);
  });

  test('a pop-up from a tab an agent holds opens behind, even with the person\'s press; elsewhere it opens in front', () => {
    const held = new Set();
    const fwin = fakeWindow({ agents: { accessOf: (tab) => (held.has(tab.id) ? 'shared' : null), isAgentActing: () => false, popupOpened: () => true } });
    const tab = openTab(fwin, 'https://shop.example/');
    held.add(tab.id);
    tab.wc.emit('before-mouse-event', {}, { type: 'mouseDown' });
    tab.wc.openHandler({ url: 'https://pop.example/a', disposition: 'foreground-tab' });
    const popup = fwin.tabs.tabs[fwin.tabs.tabs.length - 1];
    assert.equal(popup.wc.url, 'https://pop.example/a');
    assert.equal(fwin.tabs.activeId, tab.id, 'the pop-up took the front');
    assert.equal(popup.wc.focusCalls, 0);

    // Control: the same from a tab no agent holds.
    held.delete(tab.id);
    tab.wc.emit('before-mouse-event', {}, { type: 'mouseDown' });
    tab.wc.openHandler({ url: 'https://pop.example/b', disposition: 'foreground-tab' });
    const front = fwin.tabs.tabs[fwin.tabs.tabs.length - 1];
    assert.equal(fwin.tabs.activeId, front.id);
  });
});

// ---------------------------------------------------------------------------
// ipc.js: the downloads page passes its own session
// ---------------------------------------------------------------------------

describe('ipc.js: downloads page handlers pass the page\'s session', () => {
  test('list, action and clear finished get { session } of the calling page', async () => {
    const calls = [];
    const dl = {
      list: (opts) => { calls.push(['list', opts]); return []; },
      action: (id, act, opts) => { calls.push(['action', id, act, opts]); return true; },
      clearFinished: (opts) => { calls.push(['clear', opts]); },
      dir: () => tmp,
    };
    const w = { id: 1 };
    registerIpc({
      wm: { windows: [w], byChromeWebContents: () => null, byPanelWebContents: () => null, byTabWebContents: () => null, focused: () => w, broadcast() { } },
      stores: { settings: fakeSettings({}), history: { clear() { } } },
      blocker: {}, dl, menus: {}, reader: {}, doh: {}, assistant: {},
      agents: { stdioCommand: () => ({}), desktopConfigPath: () => '' },
      product: { name: 'Biclutch' },
    });
    const privateSession = { name: 'private window' };
    const event = { sender: { session: privateSession }, senderFrame: { url: 'biclutch://downloads/', top: { url: 'biclutch://downloads/' } } };
    await ipcHandlers['pages:downloads'](event);
    await ipcHandlers['pages:download-action'](event, { id: '7', action: 'cancel' });
    await ipcHandlers['pages:downloads-clear'](event);
    assert.deepEqual(calls, [
      ['list', { session: privateSession }],
      ['action', '7', 'cancel', { session: privateSession }],
      ['clear', { session: privateSession }],
    ]);
    // A web page still can't call them.
    const web = { sender: { session: privateSession }, senderFrame: { url: 'https://evil.example/', top: { url: 'https://evil.example/' } } };
    assert.throws(() => ipcHandlers['pages:downloads'](web), /not an internal page/);
  });
});

// ---------------------------------------------------------------------------
// Settings: the Spellcheck switch; state.js defaults
// ---------------------------------------------------------------------------

describe('Settings > Privacy: Spellcheck switch', () => {
  const html = fs.readFileSync(path.join(ROOT, 'src', 'pages', 'settings.html'), 'utf8');
  const js = fs.readFileSync(path.join(ROOT, 'src', 'pages', 'pages.js'), 'utf8');

  test('the switch is in the Privacy card, after "Check for updates", and says what turning it on does', () => {
    const privacy = html.indexOf('Privacy &amp; blocking');
    const updates = html.indexOf('id="updateCheck"');
    const spell = html.indexOf('<input type="checkbox" id="spellcheck">');
    const network = html.indexOf('<h2>Network</h2>');
    assert.ok(privacy > 0 && updates > privacy && spell > updates && spell < network, 'Spellcheck switch placement');
    assert.match(html, /<div class="label">Spellcheck<\/div><div class="sub multiline">Turning it on downloads dictionaries for your language from Google\.<\/div>/);
  });

  test('it shows privacy.spellcheck and saves it through the privacy patch the main side accepts', () => {
    assert.match(js, /\$\('spellcheck'\)\.checked = p\.spellcheck === true;/);
    assert.match(js, /\$\('spellcheck'\)\.addEventListener\('change', \(e\) => savePrivacy\(\{ spellcheck: e\.target\.checked \}, e\.target\)\);/);
    const { cleanPrivacyPatch } = require('../src/main/hardening');
    assert.deepEqual(cleanPrivacyPatch({ spellcheck: true }), { spellcheck: true });
    assert.deepEqual(cleanPrivacyPatch({ spellcheck: false }), { spellcheck: false });
    assert.equal(cleanPrivacyPatch({ spellcheck: 'yes' }), null);
  });
});

describe('state.js defaults', () => {
  test('assistant.localConfirmed starts empty', () => {
    assert.deepEqual(SETTINGS_DEFAULTS.assistant.localConfirmed, []);
  });
});
