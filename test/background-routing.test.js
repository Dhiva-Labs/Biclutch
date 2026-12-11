'use strict';

// Background tabs (open_tab with background: true) through the bridge and the
// tools, on a fake engine: ids, listing, routing to the background driver,
// approvals in agent:state, release and Stop, the engine-missing error and
// the engine's idle stop. No Electron and no Obscura; the last tests run the
// real background driver on a scripted CDP connection.

const { test, describe, mock } = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('events');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('node:vm');
const { JsonStore, SETTINGS_DEFAULTS } = require('../src/main/state');
const {
  AgentBridge, BACKGROUND_ID_BASE, BACKGROUND_IDLE_MS, ENGINE_MISSING,
} = require('../src/main/agent/bridge');
const { createTools } = require('../src/main/agent/tools');
const { formatSnapshot, formatPageText } = require('../src/main/agent/format');
const bg = require('../src/main/agent/background/background-driver');

const tick = () => new Promise((r) => setImmediate(r));

async function until(fn, ms = 2000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = fn();
    if (value) return value;
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setImmediate(r));
  }
}

const textOf = (result) => (result.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('\n');

// ---------------------------------------------------------------------------
// fakes
// ---------------------------------------------------------------------------

/** The background driver's tab, as far as the bridge and the tools see it. */
class FakeHandle extends EventEmitter {
  constructor(id, url) {
    super();
    this.kind = 'background';
    this.id = id; // the driver's own id, which the bridge does not use
    this.targetId = `target-${id}`;
    this.url = url;
    this.title = 'Shop';
    this.closed = false;
    this.closedReason = '';
    this.blockedReason = '';
    this.loading = false;
  }

  getURL() { return this.url; }

  getTitle() { return this.title; }

  isDestroyed() { return this.closed; }
}

const SNAPSHOT = {
  title: 'Shop',
  url: 'https://shop.example/',
  elements: [{ ref: 'e1', role: 'button', name: 'Place order' }, { ref: 'e2', role: 'textbox', name: 'Quantity' }],
  text: 'Signed in as Ada',
  truncated: false,
};

function fakeEngine({ installed = true } = {}) {
  const calls = [];
  const handles = [];
  let next = 1000001;
  const obscura = { running: false, pid: null };
  const targets = {
    e1: { role: 'button', name: 'Place order', tag: 'button', type: 'submit' },
    e3: { role: 'button', name: 'Search', tag: 'button', type: 'submit' },
  };
  const record = (name, result) => async (...args) => {
    calls.push([name, ...args]);
    return typeof result === 'function' ? result(...args) : result;
  };
  const engine = {
    calls,
    handles,
    obscura,
    targets,
    created: [],
    openGate: null,
    submitContextResult: { field: { tag: 'input', type: 'text', role: 'textbox', name: 'Quantity', editable: true }, form: true, submits: ['Place order'] },
    installed: () => installed,
    create(options) {
      engine.created.push(options);
      return { obscura, driver: engine.driver };
    },
  };
  engine.driver = {
    kind: 'background',
    async openTab({ url, sessionFrom, signal }) {
      calls.push(['openTab', url, sessionFrom, signal]);
      if (engine.openGate) await engine.openGate;
      obscura.running = true;
      obscura.pid = 4242;
      const handle = new FakeHandle(next++, url);
      handles.push(handle);
      return handle;
    },
    async closeTab(handle) {
      calls.push(['closeTab', handle]);
      if (handle.closed) return;
      handle.closed = true;
      handle.closedReason = 'The background tab was closed.';
      handle.emit('closed', handle.closedReason);
    },
    async shutdown() {
      calls.push(['shutdown']);
      for (const handle of handles) {
        if (handle.closed) continue;
        handle.closed = true;
        handle.emit('closed', 'The background tab was closed.');
      }
      obscura.running = false;
      obscura.pid = null;
    },
    navigate: record('navigate', (handle, opts) => {
      if (opts.url) handle.url = opts.url;
      else if (opts.action === 'back') handle.url = 'https://shop.example/';
      return { url: handle.url, title: handle.title };
    }),
    async elementCenter(handle, ref) {
      calls.push(['elementCenter', handle, ref]);
      return targets[ref] || { role: 'button', name: 'Go', tag: 'button', type: 'submit' };
    },
    async submitContext(handle, ref) {
      calls.push(['submitContext', handle, ref]);
      if (engine.submitContextResult instanceof Error) throw engine.submitContextResult;
      return engine.submitContextResult;
    },
    snapshot: record('snapshot', SNAPSHOT),
    click: record('click', (handle, ref) => ({ ...(targets[ref] || { role: 'button', name: 'Go' }), via: 'mouse' })),
    typeText: record('typeText', { role: 'textbox', name: 'Quantity' }),
    pressKey: record('pressKey', (handle, key) => ({ key })),
    selectOption: record('selectOption', { role: 'combobox', name: 'Size', label: 'Large', value: 'l' }),
    scroll: record('scroll', { moved: true, container: false, scrollY: 800, atTop: false, atBottom: false }),
    readText: record('readText', { title: 'Shop', url: 'https://shop.example/', text: 'Signed in as Ada', truncated: false }),
    waitFor: record('waitFor', { found: true, elapsedMs: 300 }),
    screenshot: record('screenshot', { data: 'QUJD', width: 1280, height: 800, hidden: { fields: 1, frames: 0 } }),
    settle: record('settle', undefined),
  };
  return engine;
}

let nextChromiumId = 700;

function fakeWin({ incognito = false } = {}) {
  const win = {
    incognito,
    list: [],
    activeId: null,
    sent: [],
    sendChrome(channel, payload) { win.sent.push([channel, payload]); },
    layout() { },
    add(url) {
      const tab = {
        id: nextChromiumId++,
        url,
        pendingUrl: null,
        currentUrl() { return this.url; },
        wake() { },
        wc: { id: 0, on() { }, once() { }, getTitle: () => 'Chromium tab', getURL: () => url },
      };
      win.list.push(tab);
      return tab;
    },
    lastState() {
      const states = win.sent.filter((m) => m[0] === 'agent:state');
      return states.length ? states[states.length - 1][1] : null;
    },
    tabs: {
      get active() { return win.list.find((t) => t.id === win.activeId) || null; },
      byWebContentsId: (id) => win.list.find((t) => t.id === id) || null,
    },
  };
  return win;
}

/** A page driver that must not be used for background tabs. */
function chromiumDriver() {
  const used = [];
  const driver = new Proxy({}, {
    get(target, name) {
      if (name === 'then') return undefined;
      return async (...args) => {
        used.push([name, ...args]);
        return {};
      };
    },
  });
  return { driver, used };
}

function setup({ engine = fakeEngine(), mode = 'agents', ctxExtra = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'biclutch-background-'));
  const file = path.join(dir, 'settings.json');
  fs.writeFileSync(file, JSON.stringify({ mode }));
  const settings = new JsonStore(file, SETTINGS_DEFAULTS, { fileMode: 0o600 });
  const win = fakeWin();
  const other = fakeWin();
  const wm = { windows: [win, other], focused: () => win, create() { throw new Error('no new windows in tests'); } };
  const session = { getUserAgent: () => 'Mozilla/5.0 Test', cookies: { get: async () => [] } };
  const bridge = new AgentBridge({
    wm, stores: { settings }, product: { name: 'Biclutch', version: '0.0.0' }, defaultSession: session, backgroundEngine: engine, ...ctxExtra,
  });
  // No real MCP server: share() only needs to see one.
  bridge.server = { port: 0, stop: async () => { } };
  const page = chromiumDriver();
  const tools = createTools(bridge, page.driver);
  const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
  const call = (name, args, ctx) => byName[name].handler(args, ctx);
  const openBackground = async (url = 'https://shop.example/') => {
    const text = textOf(await call('open_tab', { url, background: true }));
    return Number(text.match(/^Opened tabId (\d+) \(background\)/)[1]);
  };
  const cleanup = async () => {
    for (const id of [...bridge.access.keys()]) bridge._end(id, 'mode');
    await bridge.shutdownBackground('quit');
    clearTimeout(bridge._busyTimer);
    clearTimeout(bridge._engineIdle);
    fs.rmSync(dir, { recursive: true, force: true });
  };
  return { bridge, settings, win, other, session, engine, page, tools, byName, call, openBackground, cleanup };
}

// ---------------------------------------------------------------------------
// ids, listing, opening
// ---------------------------------------------------------------------------

describe('opening background tabs', () => {
  test('ids start at 1000000, are the bridge\'s own, and requireTab returns a background target', async () => {
    const { bridge, engine, openBackground, cleanup } = setup();
    try {
      assert.equal(BACKGROUND_ID_BASE, 1000000);
      const first = await openBackground('https://shop.example/a');
      const second = await openBackground('https://shop.example/b');
      assert.equal(first, 1000000);
      assert.equal(second, 1000001);
      const target = bridge.requireTab(second);
      assert.equal(target.kind, 'background');
      assert.equal(target.handle, engine.handles[1]);
      assert.ok(target.signal instanceof AbortSignal);
      assert.equal(target.signal.aborted, false);
      // The driver's own ids (1000001, 1000002) never name a background tab.
      assert.notEqual(engine.handles[0].id, first);
      assert.throws(() => bridge.requireTab(1000002), /There is no tab 1000002/);
    } finally {
      await cleanup();
    }
  });

  test('Chromium tabs come back as { kind: "tab", win, tab, wc, signal }', async () => {
    const { bridge, win, cleanup } = setup();
    try {
      const tab = win.add('https://shop.example/cart');
      assert.equal(bridge.share(tab, win), true);
      const target = bridge.requireTab(tab.id);
      assert.equal(target.kind, 'tab');
      assert.equal(target.win, win);
      assert.equal(target.tab, tab);
      assert.equal(target.wc, tab.wc);
      assert.ok(target.signal instanceof AbortSignal);
    } finally {
      await cleanup();
    }
  });

  test('open_tab copies the default session, with a same-origin handed-over tab for localStorage', async () => {
    const { bridge, win, session, engine, call, cleanup } = setup();
    try {
      const same = win.add('https://shop.example/cart');
      const otherOrigin = win.add('https://www.shop.example/');
      bridge.share(otherOrigin, win);
      bridge.share(same, win);
      const text = textOf(await call('open_tab', { url: 'https://Shop.example/deals', background: true }));
      assert.equal(text, 'Opened tabId 1000000 (background): https://shop.example/deals\nTitle: Shop\n'
        + 'It runs in a hidden local engine, so the person does not see it. Call release_tab when you are done; it closes the tab.');
      const [, url, sessionFrom, signal] = engine.calls.find((c) => c[0] === 'openTab');
      assert.equal(url, 'https://shop.example/deals');
      assert.equal(sessionFrom.session, session);
      assert.equal(sessionFrom.url, 'https://shop.example/deals');
      assert.equal(sessionFrom.webContents, same.wc);
      assert.ok(signal instanceof AbortSignal);
      // No accessible tab on that origin: cookies only.
      await call('open_tab', { url: 'https://other.example/', background: true });
      assert.equal(engine.calls.filter((c) => c[0] === 'openTab')[1][2].webContents, null);
      // The engine got the app's user agent; private-network access stays off.
      assert.equal(engine.created.length, 1);
      assert.equal(engine.created[0].userAgent, 'Mozilla/5.0 Test');
      assert.equal(engine.created[0].allowPrivateNetwork, false);
      assert.deepStrictEqual(engine.created[0].getBlockedHosts(), bridge.blockedHosts());
      // The opening is an access line in the activity log.
      assert.ok(bridge.log.some((e) => e.tabId === 1000000 && e.kind === 'access' && e.text === 'Opened shop.example/deals in the background'));
    } finally {
      await cleanup();
    }
  });

  test('ctx.userAgent wins, and BICLUTCH_OBSCURA_ALLOW_PRIVATE=1 lets the engine reach private addresses', async () => {
    const previous = process.env.BICLUTCH_OBSCURA_ALLOW_PRIVATE;
    process.env.BICLUTCH_OBSCURA_ALLOW_PRIVATE = '1';
    const { engine, openBackground, cleanup } = setup({ ctxExtra: { userAgent: 'Biclutch UA' } });
    try {
      await openBackground();
      assert.equal(engine.created[0].userAgent, 'Biclutch UA');
      assert.equal(engine.created[0].allowPrivateNetwork, true);
    } finally {
      if (previous === undefined) delete process.env.BICLUTCH_OBSCURA_ALLOW_PRIVATE;
      else process.env.BICLUTCH_OBSCURA_ALLOW_PRIVATE = previous;
      await cleanup();
    }
  });

  test('blocked sites, bad URLs and "Just browse" are refused before the engine starts', async () => {
    const { call, engine, settings, bridge, cleanup } = setup();
    try {
      await assert.rejects(call('open_tab', { url: 'https://lastpass.com/vault', background: true }), /blocked on lastpass\.com/);
      await assert.rejects(call('open_tab', { url: 'file:///etc/passwd', background: true }), /http and https/);
      settings.set({ mode: 'browse' });
      await assert.rejects(bridge.openBackgroundTab('https://shop.example/'), /Agent mode is off/);
      assert.equal(engine.created.length, 0);
    } finally {
      await cleanup();
    }
  });

  test('list_tabs and listAccessible show background tabs with kind "background", Chromium tabs with kind "tab"', async () => {
    const { bridge, win, call, openBackground, cleanup } = setup();
    try {
      const tab = win.add('https://shop.example/cart');
      bridge.share(tab, win);
      const id = await openBackground('https://shop.example/');
      assert.deepStrictEqual(bridge.listAccessible(), [
        { tabId: tab.id, title: 'Chromium tab', url: 'https://shop.example/cart', access: 'shared', kind: 'tab' },
        { tabId: id, title: 'Shop', url: 'https://shop.example/', access: 'agent', kind: 'background' },
      ]);
      const text = textOf(await call('list_tabs', {}));
      assert.ok(text.includes(`- tabId ${tab.id} (shared) "Chromium tab" https://shop.example/cart`), text);
      assert.ok(text.includes(`- tabId ${id} (agent, background) "Shop" https://shop.example/`), text);
      assert.match(text, /hidden local engine/);
    } finally {
      await cleanup();
    }
  });

  test('without the engine, open_tab background says it is not installed and nothing breaks', async () => {
    const engine = fakeEngine({ installed: false });
    const { bridge, call, cleanup } = setup({ engine });
    try {
      assert.equal(ENGINE_MISSING, 'Background mode needs the Obscura engine, which is not installed.');
      await assert.rejects(call('open_tab', { url: 'https://shop.example/', background: true }), { message: ENGINE_MISSING });
      assert.equal(engine.created.length, 0);
      assert.equal(bridge.background.size, 0);
      assert.deepStrictEqual(bridge.connectionInfo().backgroundEngine, { installed: false });
      assert.equal(bridge._engineIdle, null);
      // Normal tabs still open.
      assert.equal(bridge.statePayload().background.length, 0);
    } finally {
      await cleanup();
    }
  });

  test('the real engine lookup: a missing $BICLUTCH_OBSCURA_BIN is "not installed", an existing one is installed', async () => {
    const previous = process.env.BICLUTCH_OBSCURA_BIN;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'biclutch-obscura-bin-'));
    const { bridge, call, cleanup } = setup({ engine: null });
    try {
      process.env.BICLUTCH_OBSCURA_BIN = path.join(dir, 'missing-obscura');
      assert.deepStrictEqual(bridge.connectionInfo().backgroundEngine, { installed: false });
      await assert.rejects(call('open_tab', { url: 'https://shop.example/', background: true }), { message: ENGINE_MISSING });
      assert.equal(bridge._engine, null);
      const file = path.join(dir, 'obscura');
      fs.writeFileSync(file, '');
      process.env.BICLUTCH_OBSCURA_BIN = file;
      assert.deepStrictEqual(bridge.connectionInfo().backgroundEngine, { installed: true });
      assert.equal(bridge.backgroundEngineState().installed, true);
      assert.equal(bridge.backgroundEngineState().running, false);
    } finally {
      if (previous === undefined) delete process.env.BICLUTCH_OBSCURA_BIN;
      else process.env.BICLUTCH_OBSCURA_BIN = previous;
      fs.rmSync(dir, { recursive: true, force: true });
      await cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// routing
// ---------------------------------------------------------------------------

describe('every tabId tool works on background tabs through the background driver', () => {
  const cases = {
    snapshot: [{}, 'snapshot', (text) => assert.equal(text, formatSnapshot(SNAPSHOT).replace('Page: Shop', 'Page: Shop (background)'))],
    click: [{ ref: 'e3' }, 'click', (text) => assert.equal(text, 'Clicked button "Search" (background)\nURL: https://shop.example/')],
    type: [{ ref: 'e2', text: 'Ada' }, 'typeText', (text) => assert.equal(text, 'Typed 3 characters into textbox "Quantity" (background)\nURL: https://shop.example/')],
    press_key: [{ key: 'Tab' }, 'pressKey', (text) => assert.equal(text, 'Pressed Tab (background)\nURL: https://shop.example/')],
    select_option: [{ ref: 'e4', value: 'Large' }, 'selectOption', (text) => assert.equal(text, 'Selected "Large" in combobox "Size" (background)')],
    scroll: [{ direction: 'down' }, 'scroll', (text) => assert.equal(text, 'Scrolled the page down; now 800 px from the top. (background)')],
    read_page: [{}, 'readText', (text) => assert.equal(text, formatPageText({ title: 'Shop', url: 'https://shop.example/', text: 'Signed in as Ada' })
      .replace('Page: Shop', 'Page: Shop (background)'))],
    wait_for: [{ text: 'Signed in' }, 'waitFor', (text) => assert.equal(text, 'Found "Signed in" after 0.3 s. (background)')],
  };

  for (const [name, [args, method, check]] of Object.entries(cases)) {
    test(name, async () => {
      const { engine, page, call, bridge, openBackground, cleanup } = setup();
      try {
        const id = await openBackground();
        const handle = engine.handles[0];
        const res = await call(name, { tabId: id, ...args });
        assert.notEqual(res.isError, true, textOf(res));
        const used = engine.calls.filter((c) => c[0] === method);
        assert.equal(used.length, 1, method);
        assert.equal(used[0][1], handle, 'the driver got the background tab');
        const opts = used[0][used[0].length - 1];
        assert.ok(opts.signal instanceof AbortSignal, 'with the tab\'s signal');
        assert.deepStrictEqual(page.used, [], 'the page driver was not used');
        check(textOf(res));
        // The agent bar line and the log.
        assert.ok(bridge.background.get(id).last.length > 0);
        assert.ok(bridge.log.some((e) => e.tabId === id && e.kind === 'action'));
      } finally {
        await cleanup();
      }
    });
  }

  test('screenshot returns the image and says it is a background tab', async () => {
    const { engine, call, openBackground, cleanup } = setup();
    try {
      const id = await openBackground();
      const res = await call('screenshot', { tabId: id });
      assert.deepStrictEqual(res.content[0], { type: 'image', data: 'QUJD', mimeType: 'image/jpeg' });
      assert.match(res.content[1].text, new RegExp(`^Tab ${id} \\(background\\), drawn by the local engine`));
      assert.match(res.content[1].text, /Blacked out in the image: 1 password, payment or one-time-code field/);
      assert.equal(engine.calls.filter((c) => c[0] === 'screenshot')[0][1], engine.handles[0]);
    } finally {
      await cleanup();
    }
  });

  test('navigate: a URL, back and reload go to the background driver', async () => {
    const { engine, page, call, openBackground, cleanup } = setup();
    try {
      const id = await openBackground();
      const handle = engine.handles[0];
      assert.equal(textOf(await call('navigate', { tabId: id, url: 'https://Shop.example/two' })),
        'Now at https://shop.example/two (background)\nTitle: Shop');
      assert.equal(textOf(await call('navigate', { tabId: id, action: 'back' })), 'Now at https://shop.example/ (background)\nTitle: Shop');
      await call('navigate', { tabId: id, action: 'reload' });
      const navs = engine.calls.filter((c) => c[0] === 'navigate');
      assert.deepStrictEqual(navs.map((c) => [c[1] === handle, c[2].url, c[2].action]), [
        [true, 'https://shop.example/two', undefined],
        [true, undefined, 'back'],
        [true, undefined, 'reload'],
      ]);
      assert.ok(navs.every((c) => c[2].signal instanceof AbortSignal));
      // The URL is checked before the driver is called.
      await assert.rejects(call('navigate', { tabId: id, url: 'biclutch://settings' }), /http and https/);
      assert.equal(engine.calls.filter((c) => c[0] === 'navigate').length, 3);
      assert.deepStrictEqual(page.used, []);
    } finally {
      await cleanup();
    }
  });

  test('calls on one background tab run one at a time', async () => {
    const { engine, call, openBackground, cleanup } = setup();
    try {
      const id = await openBackground();
      let release;
      const gate = new Promise((r) => { release = r; });
      let running = 0;
      let most = 0;
      engine.driver.readText = async () => {
        running++;
        most = Math.max(most, running);
        await gate;
        running--;
        return { title: 'Shop', url: 'https://shop.example/', text: '', truncated: false };
      };
      const a = call('read_page', { tabId: id });
      const b = call('read_page', { tabId: id });
      await tick();
      await tick();
      release();
      await Promise.all([a, b]);
      assert.equal(most, 1);
    } finally {
      await cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// approvals
// ---------------------------------------------------------------------------

describe('approvals on background tabs', () => {
  test('a risky click waits; the question is in agent:state.background for every window, and any window may answer', async () => {
    const { bridge, win, other, engine, call, openBackground, cleanup } = setup();
    try {
      const id = await openBackground();
      const clicking = call('click', { tabId: id, ref: 'e1' });
      const ask = await until(() => bridge.pendingApproval(id));
      assert.equal(ask.text, 'click “Place order”');
      for (const w of [win, other]) {
        const st = w.lastState();
        assert.equal(st.background.length, 1);
        assert.deepStrictEqual(st.background[0].pending, { id: ask.id, text: 'click “Place order”', kind: 'risky', site: '' });
        assert.equal(st.background[0].tabId, id);
        // The top-level pending stays for the window's own tabs.
        assert.equal(st.pending, null);
      }
      assert.deepStrictEqual(bridge.backgroundList()[0].pending, { id: ask.id, text: 'click “Place order”', kind: 'risky', site: '' });
      assert.equal(engine.calls.filter((c) => c[0] === 'click').length, 0, 'not clicked before the answer');
      // The window the question was answered from does not matter.
      assert.equal(bridge.approve(ask.id, true, other), true);
      const res = await clicking;
      assert.equal(textOf(res), 'Clicked button "Place order" (background)\nURL: https://shop.example/');
      assert.equal(engine.calls.filter((c) => c[0] === 'click').length, 1);
      assert.equal(win.lastState().background[0].pending, null);
      const lines = bridge.log.filter((e) => e.tabId === id).map((e) => `${e.kind}: ${e.text}`);
      assert.ok(lines.includes('approval: Wants to click “Place order”'), lines.join('\n'));
      assert.ok(lines.includes('approval: You allowed: click “Place order”'), lines.join('\n'));
    } finally {
      await cleanup();
    }
  });

  test('saying no stops the click; Enter in the order form asks with what it submits', async () => {
    const { bridge, engine, call, openBackground, cleanup } = setup();
    try {
      const id = await openBackground();
      const clicking = call('click', { tabId: id, ref: 'e1' });
      bridge.approve((await until(() => bridge.pendingApproval(id))).id, false);
      const res = await clicking;
      assert.equal(res.isError, true);
      assert.equal(textOf(res), 'The person said no to "click “Place order”".');
      assert.equal(engine.calls.filter((c) => c[0] === 'click').length, 0);

      const typing = call('type', { tabId: id, ref: 'e2', text: '2', submit: true });
      const ask = await until(() => bridge.pendingApproval(id));
      assert.equal(ask.text, 'type into “Quantity” and press Enter, which submits “Place order”');
      assert.equal(engine.calls.find((c) => c[0] === 'submitContext')[1], engine.handles[0]);
      bridge.approve(ask.id, false);
      assert.equal((await typing).isError, true);
      assert.equal(engine.calls.filter((c) => c[0] === 'typeText').length, 0);
    } finally {
      await cleanup();
    }
  });

  test('when the page cannot say what Enter does, the question says Biclutch could not check', async () => {
    const engine = fakeEngine();
    engine.submitContextResult = new Error('The page did not respond in time.');
    const { bridge, call, openBackground, cleanup } = setup({ engine });
    try {
      const id = await openBackground();
      const pressing = call('press_key', { tabId: id, key: 'Enter' });
      const ask = await until(() => bridge.pendingApproval(id));
      assert.equal(ask.text, 'press Enter on shop.example (Biclutch could not check what that does)');
      bridge.approve(ask.id, true);
      assert.equal(textOf(await pressing), 'Pressed Enter (background)\nURL: https://shop.example/');
    } finally {
      await cleanup();
    }
  });

  test('closing a background tab answers its question no', async () => {
    const { bridge, call, openBackground, cleanup } = setup();
    try {
      const id = await openBackground();
      const clicking = call('click', { tabId: id, ref: 'e1' });
      await until(() => bridge.pendingApproval(id));
      assert.equal(bridge.stopBackground(id), true);
      await assert.rejects(clicking, /The person stopped this background tab/);
      assert.equal(bridge.pendingApproval(id), null);
    } finally {
      await cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// release, Stop, engine events
// ---------------------------------------------------------------------------

describe('closing background tabs', () => {
  test('release_tab closes the page and logs it as an access change', async () => {
    const { bridge, engine, call, openBackground, cleanup } = setup();
    try {
      const id = await openBackground();
      const handle = engine.handles[0];
      assert.equal(textOf(await call('release_tab', { tabId: id })), `Tab ${id} (background) is closed. You can no longer use it.`);
      assert.equal(bridge.background.size, 0);
      await tick();
      assert.ok(engine.calls.some((c) => c[0] === 'closeTab' && c[1] === handle));
      assert.equal(handle.closed, true);
      await assert.rejects(call('snapshot', { tabId: id }), /There is no tab/);
      const lines = bridge.log.filter((e) => e.tabId === id).map((e) => `${e.kind}: ${e.text}`);
      assert.deepStrictEqual(lines, ['access: Opened shop.example in the background', 'access: Closing the background tab']);
      assert.deepStrictEqual(bridge.statePayload().background, []);
    } finally {
      await cleanup();
    }
  });

  test('Stop closes the page and aborts the call in flight', async () => {
    const { bridge, engine, win, call, openBackground, cleanup } = setup();
    try {
      const id = await openBackground();
      engine.driver.waitFor = (handle, { signal }) => new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
      const waiting = call('wait_for', { tabId: id, text: 'never' });
      await until(() => bridge.background.get(id).last === 'Waiting for "never"');
      assert.equal(win.lastState().background[0].busy, true);
      assert.equal(bridge.stopBackground(id), true);
      await assert.rejects(waiting, { message: 'The person stopped this background tab.' });
      await tick();
      assert.equal(engine.handles[0].closed, true);
      assert.equal(bridge.stopBackground(id), false);
      assert.ok(bridge.log.some((e) => e.tabId === id && e.kind === 'access' && e.text === 'You stopped this background tab'));
      assert.deepStrictEqual(win.lastState().background, []);
    } finally {
      await cleanup();
    }
  });

  test('takeBack accepts the id, a { id } object or the driver\'s tab, never matching the driver\'s own id', async () => {
    const { bridge, engine, openBackground, cleanup } = setup();
    try {
      const first = await openBackground('https://shop.example/1');
      const second = await openBackground('https://shop.example/2');
      // engine.handles[0].id is 1000001, which is the second tab's bridge id: only identity counts.
      assert.equal(engine.handles[0].id, second);
      assert.equal(bridge.takeBack(engine.handles[0], 'person'), true);
      assert.deepStrictEqual([...bridge.background.keys()], [second]);
      assert.equal(bridge.takeBack({ id: first }, 'person'), false);
      assert.equal(bridge.takeBack(second, 'agent'), true);
      assert.equal(bridge.background.size, 0);
    } finally {
      await cleanup();
    }
  });

  test('a page that closes itself or an engine that stops ends access; a blocked page ends it and closes the page', async () => {
    const { bridge, engine, call, openBackground, cleanup } = setup();
    try {
      const gone = await openBackground('https://shop.example/1');
      engine.handles[0].closed = true;
      engine.handles[0].emit('closed', 'The background engine stopped, so this background tab is gone.');
      assert.equal(bridge.background.has(gone), false);
      assert.ok(bridge.log.some((e) => e.tabId === gone && e.text === 'Access ended: the background engine stopped, so this background tab is gone'));

      const blocked = await openBackground('https://shop.example/2');
      const handle = engine.handles[1];
      handle.blockedReason = 'This background tab went to a page agents cannot use, so you cannot use it.';
      handle.url = 'https://lastpass.com/vault';
      handle.emit('navigated', handle.url);
      assert.equal(bridge.background.has(blocked), false);
      await tick();
      assert.equal(handle.closed, true);
      await assert.rejects(call('snapshot', { tabId: blocked }), /There is no tab/);

      // A navigation within allowed pages only updates the address.
      const fine = await openBackground('https://shop.example/3');
      engine.handles[2].url = 'https://shop.example/4';
      engine.handles[2].emit('navigated', 'https://shop.example/4');
      assert.equal(bridge.background.get(fine).url, 'https://shop.example/4');
      assert.equal(bridge.statePayload().background[0].url, 'https://shop.example/4');
    } finally {
      await cleanup();
    }
  });

  test('requireTab refuses a tab whose page is closed or blocked, even before the events arrive', async () => {
    const { bridge, engine, openBackground, cleanup } = setup();
    try {
      const a = await openBackground('https://shop.example/a');
      const b = await openBackground('https://shop.example/b');
      engine.handles[0].closed = true;
      engine.handles[0].closedReason = 'The background engine stopped, so this background tab is gone.';
      assert.throws(() => bridge.requireTab(a), { message: `Background tab ${a} is gone: the background engine stopped, so this background tab is gone.` });
      engine.handles[1].blockedReason = 'blocked';
      assert.throws(() => bridge.requireTab(b), { message: `Tab ${b} can no longer be used: it went to a page agents cannot use.` });
      assert.equal(bridge.background.size, 0);
    } finally {
      await cleanup();
    }
  });

  test('blocking the site in Settings closes a background tab on it', async () => {
    const { bridge, openBackground, cleanup } = setup();
    try {
      const id = await openBackground('https://shop.example/');
      bridge.setBlockedHosts(['shop.example']);
      assert.equal(bridge.background.has(id), false);
      assert.ok(bridge.log.some((e) => e.tabId === id && e.text === 'Access ended: the background tab went to a page agents cannot use'));
    } finally {
      await cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// the engine's lifetime
// ---------------------------------------------------------------------------

describe('the engine stops when it is not needed', () => {
  test('two minutes after the last background tab closed, not before; a new tab cancels the stop', async () => {
    const { bridge, engine, call, openBackground, cleanup } = setup();
    mock.timers.enable({ apis: ['setTimeout'] });
    try {
      assert.equal(BACKGROUND_IDLE_MS, 120000);
      const a = await openBackground('https://shop.example/a');
      await call('release_tab', { tabId: a });
      mock.timers.tick(60000);
      // A new tab within the two minutes keeps the engine.
      const b = await openBackground('https://shop.example/b');
      mock.timers.tick(BACKGROUND_IDLE_MS);
      await tick();
      assert.equal(engine.calls.filter((c) => c[0] === 'shutdown').length, 0);
      bridge.stopBackground(b);
      mock.timers.tick(BACKGROUND_IDLE_MS - 1);
      await tick();
      assert.equal(engine.calls.filter((c) => c[0] === 'shutdown').length, 0, 'stopped too early');
      mock.timers.tick(1);
      await tick();
      assert.equal(engine.calls.filter((c) => c[0] === 'shutdown').length, 1);
      assert.equal(engine.obscura.running, false);
      // The driver stays; the next background tab starts the engine again.
      mock.timers.reset();
      await openBackground('https://shop.example/c');
      assert.equal(engine.created.length, 1);
      assert.equal(engine.obscura.running, true);
    } finally {
      mock.timers.reset();
      await cleanup();
    }
  });

  test('"Just browse" closes every background tab and stops the engine at once', async () => {
    const { bridge, settings, engine, win, openBackground, cleanup } = setup();
    try {
      const a = await openBackground('https://shop.example/a');
      const b = await openBackground('https://shop.example/b');
      settings.set({ mode: 'browse' });
      await bridge.applyMode();
      assert.equal(bridge.background.size, 0);
      assert.equal(engine.calls.filter((c) => c[0] === 'shutdown').length, 1);
      assert.ok(engine.handles.every((h) => h.closed));
      assert.deepStrictEqual(win.lastState().background, []);
      for (const id of [a, b]) {
        assert.ok(bridge.log.some((e) => e.tabId === id && e.text === 'Access ended: agent mode was turned off'));
      }
      assert.throws(() => bridge.requireTab(a), /Agent mode is off/);
      assert.deepStrictEqual(bridge.listAccessible(), []);
    } finally {
      await cleanup();
    }
  });

  test('a background tab still opening when the mode changes is closed, never registered', async () => {
    const engine = fakeEngine();
    let open;
    engine.openGate = new Promise((r) => { open = r; });
    const { bridge, settings, call, cleanup } = setup({ engine });
    try {
      const opening = call('open_tab', { url: 'https://shop.example/', background: true });
      await until(() => engine.calls.some((c) => c[0] === 'openTab'));
      settings.set({ mode: 'browse' });
      await bridge.applyMode();
      open();
      await assert.rejects(opening, { message: 'Agent mode was turned off.' });
      await tick();
      assert.equal(bridge.background.size, 0);
      assert.equal(engine.handles[0].closed, true);
    } finally {
      await cleanup();
    }
  });

  test('shutdownBackground on quit closes everything without broadcasting', async () => {
    const { bridge, engine, win, openBackground, cleanup } = setup();
    try {
      await openBackground();
      const sentBefore = win.sent.length;
      await bridge.shutdownBackground('quit');
      assert.equal(bridge.background.size, 0);
      assert.equal(engine.calls.filter((c) => c[0] === 'shutdown').length, 1);
      assert.equal(win.sent.length, sentBefore);
    } finally {
      await cleanup();
    }
  });

  test('agent:state carries an empty background list when there are none', async () => {
    const { bridge, cleanup } = setup();
    try {
      assert.deepStrictEqual(bridge.statePayload().background, []);
      assert.deepStrictEqual(bridge.backgroundList(), []);
      assert.deepStrictEqual(bridge.connectionInfo().backgroundEngine, { installed: true });
    } finally {
      await cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// the real background driver on a scripted CDP connection
// ---------------------------------------------------------------------------

function scriptedConnection() {
  const conn = new EventEmitter();
  conn.setMaxListeners(0);
  conn.closed = false;
  conn.sent = [];
  conn.history = { currentIndex: 1, entries: [{ id: 1, url: 'about:blank' }, { id: 2, url: 'https://shop.example/' }] };
  const sessions = new Map();
  conn.close = () => {
    conn.closed = true;
    conn.emit('close');
  };
  conn.send = async (method, params = {}, sessionId) => {
    conn.sent.push({ method, params, sessionId });
    const page = sessionId ? sessions.get(sessionId) : null;
    switch (method) {
      case 'Target.createBrowserContext':
        return { browserContextId: 'ctx' };
      case 'Target.createTarget': {
        const targetId = 'page-1';
        sessions.set(`${targetId}-session`, { targetId, url: 'about:blank' });
        conn.emit('Target.attachedToTarget', { sessionId: `${targetId}-session`, targetInfo: { targetId, url: 'about:blank' } });
        return { targetId };
      }
      case 'Page.navigate':
        page.url = params.url;
        conn.emit('Page.frameNavigated', { frame: { id: page.targetId, url: params.url } }, sessionId);
        return { frameId: page.targetId };
      case 'Page.getNavigationHistory':
        return conn.history;
      case 'Runtime.evaluate': {
        if (!page) throw new Error('Runtime.evaluate: No page');
        const expr = String(params.expression);
        if (expr === '0') return { result: { type: 'number', value: 0 } };
        let value = {};
        if (expr.includes('function locationOp')) value = { url: page.url, title: 'Shop' };
        else if (expr.includes('submitContextPageOp')) value = { field: { tag: 'input', name: 'Quantity' }, form: true, submits: ['Place order'] };
        return { result: { type: 'object', value: { result: { ok: true, value }, href: page.url } } };
      }
      default:
        return {};
    }
  };
  return conn;
}

describe('background driver additions', () => {
  test('submitContext runs tools.js\'s submitContextOp in the page, on the driver\'s own state', async () => {
    const conn = scriptedConnection();
    const obscura = { start: async () => ({ port: 1, token: 't' }), stop: async () => { }, on() { } };
    const driver = bg.createBackgroundDriver({ obscura, cdpFactory: async () => conn, stopWhenIdle: false });
    const tab = await driver.openTab({ url: 'https://shop.example/' });
    assert.deepStrictEqual(await driver.submitContext(tab, 'e4'), { field: { tag: 'input', name: 'Quantity' }, form: true, submits: ['Place order'] });
    await driver.submitContext(tab, null);
    const exprs = conn.sent.filter((m) => m.method === 'Runtime.evaluate' && m.params.expression.includes('submitContextPageOp'))
      .map((m) => m.params.expression);
    assert.equal(exprs.length, 2);
    // The page-driver state name is replaced by the driver's random one.
    assert.ok(!exprs[0].includes('__biclutch'), 'no __biclutch left in the page code');
    assert.match(exprs[0], /__bc[0-9a-f]{16}/);

    // Run in a page: nothing focused, then a ref to a field in an order form.
    const form = { elements: [] };
    const button = {
      localName: 'button', type: 'submit', isConnected: true, isContentEditable: false, innerText: 'Place order', labels: [], getAttribute: () => null,
    };
    form.elements.push(button);
    const qty = {
      localName: 'input', type: 'text', isConnected: true, isContentEditable: false, labels: [{ innerText: 'Quantity' }], form, getAttribute: () => null,
    };
    const context = vm.createContext({
      location: { href: 'https://shop.example/' },
      document: { title: 'Shop', activeElement: null, body: {}, documentElement: {}, getElementById: () => null },
    });
    const focused = vm.runInContext(exprs[1], context);
    assert.deepStrictEqual(JSON.parse(JSON.stringify(focused.result)), { ok: true, value: { field: null, form: false, submits: [] } });
    const key = vm.runInContext('Object.getOwnPropertyNames(globalThis).find((n) => /^__bc[0-9a-f]{16}$/.test(n))', context);
    vm.runInContext(`globalThis[${JSON.stringify(key)}]`, context).refs.set('e4', qty);
    const named = vm.runInContext(exprs[0], context);
    assert.deepStrictEqual(JSON.parse(JSON.stringify(named.result)), {
      ok: true,
      value: { field: { tag: 'input', type: 'text', role: 'textbox', name: 'Quantity', editable: true }, form: true, submits: ['Place order'] },
    });
  });

  test('back to the blank page every background tab starts on says there is no earlier page', async () => {
    const conn = scriptedConnection();
    const obscura = { start: async () => ({ port: 1, token: 't' }), stop: async () => { }, on() { } };
    const driver = bg.createBackgroundDriver({ obscura, cdpFactory: async () => conn, stopWhenIdle: false });
    const tab = await driver.openTab({ url: 'https://shop.example/' });
    await assert.rejects(driver.navigate(tab, { action: 'back' }), { message: 'There is no page to go back to.' });
    assert.ok(!conn.sent.some((m) => m.method === 'Page.navigateToHistoryEntry'));
    await assert.rejects(driver.navigate(tab, { action: 'forward' }), { message: 'There is no page to go forward to.' });
  });
});
