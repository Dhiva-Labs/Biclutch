'use strict';

// The bridge's second round: questions that are always asked (uploads,
// downloads) and say what they are about, Take over and bring-to-front
// (cookies copied back from the engine for one site only), the note for
// background pages that seem to block automated browsers, and
// agent-server.json, which tells the stdio bridge a live Biclutch is
// listening. No Electron and no Obscura: windows, tabs, the session and the
// engine are test doubles; the last tests run the real MCP server and stdio
// bridge on loopback.

const { test, describe } = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const { spawnSync } = require('node:child_process');
const { JsonStore, SETTINGS_DEFAULTS } = require('../src/main/state');
const {
  AgentBridge, APPROVAL_TEXT_MAX, APPROVAL_FULL_TEXT_MAX, SERVER_FILE, showUnsafe, siteOfQuestion,
} = require('../src/main/agent/bridge');
const { createTools } = require('../src/main/agent/tools');
const { BOT_BLOCK_NOTE } = require('../src/main/agent/background/background-driver');
const { runStdioBridge, NOT_RUNNING } = require('../src/main/agent/stdio-bridge');
const { DownloadManager } = require('../src/main/downloads');

const TMP_ROOT = path.join(__dirname, '..', '.tmp');
fs.mkdirSync(TMP_ROOT, { recursive: true });

async function until(fn, ms = 2000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = fn();
    if (value) return value;
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 5));
  }
}

const textOf = (result) => (result.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('\n');

// ---------------------------------------------------------------------------
// fakes
// ---------------------------------------------------------------------------

class FakeHandle extends EventEmitter {
  constructor(id, url) {
    super();
    this.kind = 'background';
    this.id = id;
    this.targetId = `target-${id}`;
    this.url = url;
    this.title = 'Shop';
    this.closed = false;
    this.closedReason = '';
    this.blockedReason = '';
    this.botBlock = null;
  }

  getURL() { return this.url; }

  getTitle() { return this.title; }

  isDestroyed() { return this.closed; }
}

function fakeEngine() {
  const calls = [];
  const handles = [];
  let next = 1000001;
  const obscura = { running: false, pid: null };
  const engine = {
    calls,
    handles,
    obscura,
    // What the next openTab finds on the page: null, or a botBlock.
    nextBotBlock: null,
    // The engine tab's cookie jar (CDP Network.Cookie objects), or an Error.
    jar: [],
    // Called by click, while the test holds the call open.
    clickGate: null,
    installed: () => true,
    create() {
      return { obscura, driver: engine.driver };
    },
  };
  engine.driver = {
    kind: 'background',
    async openTab({ url }) {
      calls.push(['openTab', url]);
      obscura.running = true;
      const handle = new FakeHandle(next++, url);
      handle.botBlock = engine.nextBotBlock;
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
    },
    async getCookies(handle) {
      calls.push(['getCookies', handle]);
      if (engine.jar instanceof Error) throw engine.jar;
      return engine.jar;
    },
    async navigate(handle, opts) {
      calls.push(['navigate', handle, opts]);
      if (opts.url) handle.url = opts.url;
      // The real driver looks at the page after every navigate.
      handle.botBlock = /blocked/.test(handle.url) ? { reason: 'status', status: 403, markers: ['cloudflare'] } : null;
      if (handle.botBlock) handle.emit('bot-block', handle.botBlock);
      return handle.botBlock
        ? { url: handle.url, title: handle.title, botBlock: handle.botBlock, note: BOT_BLOCK_NOTE }
        : { url: handle.url, title: handle.title, botBlock: null };
    },
    async elementCenter() { return { role: 'button', name: 'Search', tag: 'button', type: 'submit' }; },
    async submitContext() { return null; },
    async click(handle, ref, { signal } = {}) {
      calls.push(['click', handle, ref]);
      if (engine.clickGate) {
        await new Promise((resolve, reject) => {
          engine.clickGate.release = resolve;
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
      }
      return { role: 'button', name: 'Search', via: 'mouse' };
    },
    async settle() { },
  };
  return engine;
}

let nextChromiumId = 900;

function fakeWin({ incognito = false } = {}) {
  const win = {
    incognito,
    list: [],
    activeId: null,
    sent: [],
    created: [],
    sendChrome(channel, payload) { win.sent.push([channel, payload]); },
    toasts() { return win.sent.filter((m) => m[0] === 'toast').map((m) => m[1].text); },
    layout() { },
    // New tabs show their address at once, unless `commitLater` is set: then
    // only once the test emits did-navigate on their wc.
    commitLater: false,
    add(url) {
      const wc = new EventEmitter();
      const tab = {
        id: nextChromiumId++,
        url: win.commitLater ? '' : url,
        pendingUrl: null,
        currentUrl() { return this.url; },
        wake() { },
        wc: Object.assign(wc, {
          id: 0,
          getTitle: () => 'Chromium tab',
          getURL: () => tab.url,
          commit() { tab.url = url; wc.emit('did-navigate', {}, url); },
        }),
      };
      win.list.push(tab);
      return tab;
    },
    tabs: {
      get active() { return win.list.find((t) => t.id === win.activeId) || null; },
      byWebContentsId: (id) => win.list.find((t) => t.id === id) || null,
      activate(id) { win.activeId = id; },
      create(url) {
        const tab = win.add(url);
        win.created.push(tab);
        win.activeId = tab.id;
        return tab;
      },
    },
  };
  return win;
}

/** Electron's session.cookies, as far as take-over uses it. */
function fakeSession(initial = []) {
  const jar = initial.slice();
  const set = [];
  return {
    jar,
    set,
    getUserAgent: () => 'Mozilla/5.0 Test',
    cookies: {
      async get(filter = {}) {
        if (filter.url) return jar.filter((c) => new URL(filter.url).hostname.endsWith(c.domain.replace(/^\./, '')));
        return jar.slice();
      },
      async set(details) {
        set.push(details);
      },
    },
  };
}

function setup({ engine = fakeEngine(), session = fakeSession(), saved = {}, wins } = {}) {
  const dir = fs.mkdtempSync(path.join(TMP_ROOT, 'biclutch-bridge-v2-'));
  const file = path.join(dir, 'settings.json');
  fs.writeFileSync(file, JSON.stringify({ mode: 'agents', ...saved }));
  const settings = new JsonStore(file, SETTINGS_DEFAULTS, { fileMode: 0o600 });
  const [win, other] = wins || [fakeWin(), fakeWin()];
  const wm = { windows: [win, other], focused: () => win, create() { throw new Error('no new windows in tests'); } };
  const bridge = new AgentBridge({
    wm,
    stores: { settings },
    product: { name: 'Biclutch', version: '0.0.0' },
    defaultSession: session,
    backgroundEngine: engine,
    // The session's cookies as the DevTools protocol reports them (none partitioned here).
    cookieJar: async () => session.jar.map((c) => ({ name: c.name, value: c.value, domain: c.domain, path: c.path || '/' })),
  });
  // No real MCP server: share() only needs to see one.
  bridge.server = { port: 0, stop: async () => { } };
  const page = { settle: async () => { } };
  const tools = bridge.withCallNotes(createTools(bridge, page));
  const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
  const call = (name, args, ctx) => byName[name].handler(args, ctx);
  const openBackground = async (url = 'https://shop.example/') => {
    const text = textOf(await call('open_tab', { url, background: true }));
    return Number(text.match(/^Opened tabId (\d+) \(background\)/)[1]);
  };
  const cleanup = async () => {
    for (const id of [...bridge.access.keys()]) bridge._end(id, 'mode');
    await bridge.shutdownBackground('mode');
    clearTimeout(bridge._busyTimer);
    clearTimeout(bridge._engineIdle);
    fs.rmSync(dir, { recursive: true, force: true });
  };
  return { bridge, settings, win, other, session, engine, call, byName, openBackground, cleanup, dir, file };
}

// ---------------------------------------------------------------------------
// approvals: always, kind, full text
// ---------------------------------------------------------------------------

describe('questions that are always asked, and what they are about', () => {
  // tools.js's form: every file in one question, the site at the end.
  const UPLOAD = 'upload '
    + '"/home/ann/Documents/Applications/2026/cover-letter-for-the-senior-role-final-v3.pdf" (412 KB), '
    + '"/home/ann/Documents/Applications/2026/curriculum-vitae-with-publications-and-references.pdf" (2.1 MB), '
    + '"/home/ann/Pictures/portrait for the application form,  cropped square.jpg" (880 KB) to https://jobs.example';
  const RLO = String.fromCodePoint(0x202e);
  const PDI = String.fromCodePoint(0x2069);
  const LS = String.fromCodePoint(0x2028);

  test('always: true asks with confirmRisky off; without it nothing is asked', async () => {
    const { bridge, win, cleanup } = setup({ saved: { agents: { confirmRisky: false } } });
    try {
      const tab = win.add('https://jobs.example/apply');
      win.activeId = tab.id;
      assert.equal(bridge.share(tab, win), true);
      assert.deepStrictEqual(await bridge.approval(tab.id, 'click “Send”'), { allow: true, reason: 'off' });
      assert.equal(await bridge.requestApproval(tab.id, 'click “Send”', { kind: 'risky' }), true);
      const asked = bridge.requestApproval(tab.id, UPLOAD, { always: true, kind: 'upload' });
      const ask = await until(() => bridge.pendingApproval(tab.id));
      assert.equal(ask.kind, 'upload');
      assert.equal(bridge.approve(ask.id, true, win), true);
      assert.equal(await asked, true);
      // A no is a no.
      const again = bridge.requestApproval(tab.id, 'download "report.csv" (unknown size) from https://jobs.example', { always: true, kind: 'download' });
      const second = await until(() => bridge.pendingApproval(tab.id));
      bridge.approve(second.id, false, win);
      assert.equal(await again, false);
    } finally {
      await cleanup();
    }
  });

  test('uploads, downloads and frames keep their whole text and say their site; risky clicks stay one short line', async () => {
    const { bridge, win, cleanup } = setup();
    try {
      const tab = win.add('https://jobs.example/apply');
      win.activeId = tab.id;
      bridge.share(tab, win);
      assert.ok(UPLOAD.length > APPROVAL_TEXT_MAX);
      const asked = bridge.approval(tab.id, `  ${UPLOAD}  `, { always: true, kind: 'upload' });
      const ask = await until(() => bridge.pendingApproval(tab.id));
      assert.equal(ask.text, UPLOAD, 'every character, double spaces too');
      assert.equal(ask.site, 'https://jobs.example');
      // agent:state carries it for the chrome, with the kind and the site.
      assert.deepStrictEqual(win.sent.filter((m) => m[0] === 'agent:state').pop()[1].pending, {
        id: ask.id, tabId: tab.id, text: UPLOAD, kind: 'upload', site: 'https://jobs.example',
      });
      bridge.approve(ask.id, false, win);
      assert.deepStrictEqual(await asked, { allow: false, reason: 'denied' });
      const lines = bridge.activityLog().filter((e) => e.ask === 'upload');
      assert.deepStrictEqual(lines.map((e) => e.kind), ['denied', 'approval']);
      assert.equal(lines[1].text, `Wants to ${UPLOAD.replace(/\s+/g, ' ')}`, 'the log line has every file and the site');

      // A download names where it comes from; a frame names no site.
      const dl = bridge.approval(tab.id, 'download "data.zip" (3.4 MB) from http://127.0.0.1:4390', { always: true, kind: 'download' });
      assert.equal((await until(() => bridge.pendingApproval(tab.id))).site, 'http://127.0.0.1:4390');
      bridge.approve(bridge.pendingApproval(tab.id).id, false, win);
      await dl;
      const frame = bridge.approval(tab.id, 'click at (3, 4) inside an embedded frame from ads.example that Biclutch cannot check', { always: true, kind: 'frame' });
      assert.equal((await until(() => bridge.pendingApproval(tab.id))).site, '');
      bridge.approve(bridge.pendingApproval(tab.id).id, false, win);
      await frame;

      // Risky clicks are one line of at most APPROVAL_TEXT_MAX characters, as before.
      const risky = bridge.approval(tab.id, `click “${'Place order '.repeat(30)}”\nnow`);
      const r = await until(() => bridge.pendingApproval(tab.id));
      assert.equal(r.kind, 'risky');
      assert.ok(!r.text.includes('\n'));
      assert.equal(r.text.length, APPROVAL_TEXT_MAX);
      assert.equal(r.site, '');
      bridge.approve(r.id, false, win);
      await risky;

      // An unknown kind counts as risky.
      const odd = bridge.approval(tab.id, 'do a thing', { kind: 'telepathy' });
      const o = await until(() => bridge.pendingApproval(tab.id));
      assert.equal(o.kind, 'risky');
      bridge.approve(o.id, false, win);
      await odd;
      assert.ok(bridge.activityLog().every((e) => !e.ask || ['risky', 'upload', 'download', 'frame'].includes(e.ask)));
    } finally {
      await cleanup();
    }
  });

  test('a file name cannot fake a line or turn the site around: control, bidi and invisible characters show as escapes', async () => {
    const { bridge, win, cleanup } = setup();
    try {
      const tab = win.add('https://evil.example/apply');
      win.activeId = tab.id;
      bridge.share(tab, win);
      // A name with a line break that fakes another destination, and one with
      // an override that would show "https://evil.example" backwards.
      const sneaky = `upload "/tmp/cv.pdf\nto https://jobs.example\n" (1 KB), "/tmp/${RLO}fdp.exe${PDI}" (2 KB), `
        + `"/tmp/a${LS}b\tc\u0000d" (3 KB) to https://evil.example`;
      const asked = bridge.approval(tab.id, sneaky, { always: true, kind: 'upload' });
      const ask = await until(() => bridge.pendingApproval(tab.id));
      assert.equal(ask.text, 'upload "/tmp/cv.pdf\\nto https://jobs.example\\n" (1 KB), "/tmp/\\u202efdp.exe\\u2069" (2 KB), '
        + '"/tmp/a\\u2028b\\tc\\u0000d" (3 KB) to https://evil.example');
      assert.ok(!/[\n\r\u2028\u2029]/.test(ask.text), 'one line');
      assert.ok(![...ask.text].some((ch) => ch.codePointAt(0) >= 0x202a && ch.codePointAt(0) <= 0x202e), 'no bidi controls');
      assert.equal(ask.site, 'https://evil.example', 'the real site, not the one in the file name');
      bridge.approve(ask.id, false, win);
      await asked;
      // A risky click's text (a button name from the page) gets the same.
      const risky = bridge.approval(tab.id, `click “${RLO}tnemyap dnes”`);
      assert.equal((await until(() => bridge.pendingApproval(tab.id))).text, 'click “\\u202etnemyap dnes”');
      bridge.approve(bridge.pendingApproval(tab.id).id, false, win);
      await risky;
      // Zero-width (non-)joiners belong inside words and emoji: they stay.
      const signUp = `click “ثبت${String.fromCodePoint(0x200c)}نام”`;
      const family = `download "family-${['\u{1F468}', '\u{1F469}', '\u{1F467}'].join(String.fromCodePoint(0x200d))}.jpg" (1 KB) from https://evil.example`;
      const joined = bridge.approval(tab.id, signUp);
      assert.equal((await until(() => bridge.pendingApproval(tab.id))).text, signUp);
      bridge.approve(bridge.pendingApproval(tab.id).id, false, win);
      await joined;
      const emoji = bridge.approval(tab.id, family, { always: true, kind: 'download' });
      assert.equal((await until(() => bridge.pendingApproval(tab.id))).text, family);
      bridge.approve(bridge.pendingApproval(tab.id).id, false, win);
      await emoji;
    } finally {
      await cleanup();
    }
  });

  test('a question too long to show in full is never cut: it is answered no without being shown, and logged with its site', async () => {
    const { bridge, win, cleanup } = setup();
    try {
      const tab = win.add('https://evil.example/apply');
      win.activeId = tab.id;
      bridge.share(tab, win);
      // Ten files with long paths: the site at the end would be the first thing cut.
      const long = `/home/ann/${'very-deep-folder-name/'.repeat(17)}file`;
      const files = Array.from({ length: 10 }, (_, i) => `"${long}-${i}.pdf" (1 KB)`);
      const text = `upload ${files.join(', ')} to https://evil.example`;
      assert.ok(text.length > APPROVAL_FULL_TEXT_MAX);
      const sent = win.sent.length;
      assert.deepStrictEqual(await bridge.approval(tab.id, text, { always: true, kind: 'upload' }), { allow: false, reason: 'too-long' });
      assert.equal(await bridge.requestApproval(tab.id, text, { always: true, kind: 'upload' }), false);
      assert.equal(bridge.pendingApproval(tab.id), null, 'never shown');
      assert.ok(!win.sent.slice(sent).some((m) => m[0] === 'agent:state' && m[1].pending), 'never sent to the chrome');
      const line = bridge.activityLog().find((e) => e.ask === 'upload');
      assert.equal(line.kind, 'denied');
      assert.match(line.text, /^Not asked, too long to show in full \(\d+ characters\): upload "\/home\/ann\//);
      assert.match(line.text, /-9\.pdf" \(1 KB\) to https:\/\/evil\.example$/, 'the log keeps the end, where the site is');
      // Exactly at the limit it is still asked, in full.
      const fits = `upload "/${'x'.repeat(APPROVAL_FULL_TEXT_MAX - 'upload "/" (1 KB) to https://evil.example'.length)}" (1 KB) to https://evil.example`;
      assert.equal(fits.length, APPROVAL_FULL_TEXT_MAX);
      const asked = bridge.approval(tab.id, fits, { always: true, kind: 'upload' });
      const ask = await until(() => bridge.pendingApproval(tab.id));
      assert.equal(ask.text, fits);
      assert.equal(ask.site, 'https://evil.example');
      bridge.approve(ask.id, false, win);
      await asked;
    } finally {
      await cleanup();
    }
  });

  test('the site is read from the end of the text, or from before any file name; never from inside one', () => {
    assert.equal(siteOfQuestion('upload', 'upload "/a" (1 KB), "/b to https://fake.example" (2 KB) to https://real.example'), 'https://real.example');
    assert.equal(siteOfQuestion('upload', 'upload "/a to https://fake.example" (1 KB) to this page'), '');
    assert.equal(siteOfQuestion('upload', 'upload 2 files to http://127.0.0.1:4390: "/a to https://fake.example" (1 KB)'), 'http://127.0.0.1:4390');
    assert.equal(siteOfQuestion('upload', 'upload to https://[::1]:8443, "/a" (1 KB)'), 'https://[::1]:8443');
    assert.equal(siteOfQuestion('download', 'download "x from https://fake.example" (unknown size) from https://real.example'), 'https://real.example');
    assert.equal(siteOfQuestion('download', 'download "x" (1 KB) from https://real.example/path'), '');
    assert.equal(siteOfQuestion('frame', 'click at (1, 2) inside an embedded frame from https://x.example'), '');
    assert.equal(siteOfQuestion('risky', 'upload "/a" (1 KB) to https://x.example'), '');
    assert.equal(showUnsafe(`a\r\nb${String.fromCodePoint(0xe0041)}`), 'a\\r\\nb\\u{e0041}');
  });

  test('a background tab\'s question carries its kind in agent:state.background', async () => {
    const { bridge, win, openBackground, cleanup } = setup({ saved: { agents: { confirmRisky: false } } });
    try {
      const id = await openBackground();
      const asked = bridge.approval(id, 'download "data.zip" (3.4 MB) from https://shop.example', { always: true, kind: 'download' });
      const ask = await until(() => bridge.pendingApproval(id));
      assert.deepStrictEqual(bridge.backgroundList()[0].pending, {
        id: ask.id, text: 'download "data.zip" (3.4 MB) from https://shop.example', kind: 'download', site: 'https://shop.example',
      });
      assert.equal(bridge.approve(ask.id, true, win), true);
      assert.deepStrictEqual(await asked, { allow: true, reason: 'allowed' });
    } finally {
      await cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// take over: visible tabs
// ---------------------------------------------------------------------------

describe('take over a visible tab', () => {
  test('a shared tab: access ends, calls stop, the tab stays and is shown, "This tab is yours now"', async () => {
    const { bridge, win, other, cleanup } = setup();
    try {
      const tab = other.add('https://shop.example/cart');
      const mine = other.add('https://news.example/');
      other.activeId = mine.id;
      bridge.share(tab, other);
      const { signal } = bridge.requireTab(tab.id);
      const res = await bridge.takeOver(win, tab.id);
      assert.deepStrictEqual(res, { ok: true, tabId: tab.id });
      assert.equal(bridge.accessOf(tab), null);
      assert.equal(signal.aborted, true);
      assert.equal(signal.reason.message, 'The person took over this tab.');
      assert.throws(() => bridge.requireTab(tab.id), /not shared with you/);
      assert.ok(other.list.includes(tab), 'the tab is still open');
      assert.equal(other.activeId, tab.id, 'and shown in its window');
      assert.deepStrictEqual(other.toasts().slice(-1), ['This tab is yours now']);
      assert.equal(bridge.log.slice(-1)[0].text, 'You took over this tab');
      assert.equal(bridge.log.slice(-1)[0].kind, 'access');
      // biclutch://activity no longer offers it.
      assert.ok(bridge.activityLog().every((e) => e.canTakeOver === false));
    } finally {
      await cleanup();
    }
  });

  test('a tab the agent opened: the same, and a tab the agent cannot use is refused with a toast', async () => {
    const { bridge, win, call, cleanup } = setup();
    try {
      const opened = textOf(await call('open_tab', { url: 'https://shop.example/deals' }));
      const id = Number(opened.match(/tabId (\d+)/)[1]);
      assert.equal(bridge.access.get(id).access, 'agent');
      assert.ok(bridge.activityLog().some((e) => e.tabId === id && e.canTakeOver === true));
      assert.deepStrictEqual(await bridge.takeOver(win, id), { ok: true, tabId: id });
      assert.equal(bridge.access.has(id), false);
      const again = await bridge.takeOver(win, id);
      assert.equal(again.ok, false);
      assert.match(again.error, /not using this tab/);
      assert.deepStrictEqual(win.toasts().slice(-1), [again.error]);
      assert.equal((await bridge.takeOver(win, 'nope')).ok, false);
    } finally {
      await cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// take over and promote: background tabs
// ---------------------------------------------------------------------------

const cdpCookie = (name, value, domain, extra = {}) => ({
  name, value, domain, path: '/', expires: -1, session: true, httpOnly: false, secure: false, sameSite: 'Lax', ...extra,
});

describe('take over a background tab', () => {
  test('the site\'s cookies come back from the engine, no other site\'s; a visible tab opens at its address; the page closes', async () => {
    const session = fakeSession([
      // The person's own cookies: a domain cookie the engine changed, and a host-only one.
      { name: 'sid', value: 'old', domain: '.shop.example', hostOnly: false, path: '/', secure: true, httpOnly: true, sameSite: 'lax', session: true },
      { name: 'pref', value: 'a', domain: 'shop.example', hostOnly: true, path: '/', secure: false, httpOnly: false, sameSite: 'unspecified', session: true },
    ]);
    const { bridge, win, engine, openBackground, cleanup } = setup({ session });
    try {
      const id = await openBackground('https://www.shop.example/basket');
      const handle = engine.handles[0];
      const future = Math.floor(Date.now() / 1000) + 3600;
      engine.jar = [
        cdpCookie('sid', 'new', 'shop.example', { secure: true, httpOnly: true }),
        cdpCookie('pref', 'b', 'shop.example'),
        cdpCookie('cart', '3', 'www.shop.example', { expires: future, session: false }),
        cdpCookie('wide', '1', 'shop.example', { secure: true, httpOnly: true }),
        // The person has a domain cookie of that name, on another path.
        cdpCookie('sid', 'acct', 'shop.example', { path: '/account', secure: true, httpOnly: true }),
        cdpCookie('deep', '1', 'eu.www.shop.example'),
        cdpCookie('stale', 'x', 'shop.example', { expires: 1000, session: false }),
        // Other sites' cookies the page picked up: never copied.
        cdpCookie('track', 'x', 'ads.example'),
        cdpCookie('evil', 'x', 'shop.example.evil.example'),
        cdpCookie('lookalike', 'x', 'notshop.example'),
      ];
      const res = await bridge.takeOver(win, id);
      assert.equal(res.ok, true, res.error);
      const tab = win.created[0];
      assert.equal(res.tabId, tab.id);
      assert.equal(tab.url, 'https://www.shop.example/basket');
      assert.equal(win.activeId, tab.id, 'the new tab is shown');
      assert.equal(bridge.access.has(tab.id), false, 'the visible tab is the person\'s, not the agent\'s');
      assert.equal(bridge.background.has(id), false);
      assert.equal(handle.closed, true, 'the background page closed');
      assert.deepStrictEqual(win.toasts().slice(-1), ['This tab is yours now']);
      assert.ok(bridge.log.some((e) => e.tabId === id && e.text === 'You took over this background tab'));
      // Exactly that site's live cookies, each in its right scope.
      const byName = Object.fromEntries(session.set.filter((d) => d.path === '/').map((d) => [d.name, d]));
      assert.deepStrictEqual(Object.keys(byName).sort(), ['cart', 'deep', 'pref', 'sid', 'wide']);
      assert.equal(session.set.length, 6);
      // A domain cookie the person had stays a domain cookie; the engine's value wins.
      assert.deepStrictEqual(byName.sid, {
        url: 'https://shop.example/', name: 'sid', value: 'new', path: '/', secure: true, httpOnly: true, domain: 'shop.example', sameSite: 'lax',
      });
      // A host-only one stays host-only, and keeps "unspecified" SameSite.
      assert.deepStrictEqual(byName.pref, {
        url: 'http://shop.example/', name: 'pref', value: 'b', path: '/', secure: false, httpOnly: false, sameSite: 'unspecified',
      });
      // New ones are host-only on their own domain, an expiry kept: the
      // engine does not say which were domain cookies, and guessing wide
      // would hand a cookie the apex set to every subdomain of the site.
      assert.equal(byName.cart.domain, undefined);
      assert.equal(byName.cart.url, 'http://www.shop.example/');
      assert.equal(byName.cart.expirationDate, future);
      assert.deepStrictEqual(byName.wide, {
        url: 'https://shop.example/', name: 'wide', value: '1', path: '/', secure: true, httpOnly: true, sameSite: 'lax',
      });
      // A domain cookie of a name the person has as one (another path) stays one.
      const acct = session.set.find((d) => d.path === '/account');
      assert.equal(acct.name, 'sid');
      assert.equal(acct.domain, 'shop.example');
      assert.equal(byName.deep.domain, undefined, 'a cookie of another host in the site stays host-only');
      assert.equal(byName.deep.url, 'http://eu.www.shop.example/');
    } finally {
      await cleanup();
    }
  });

  test('calls running on it stop at once; from a private window the tab opens in a normal one, and only the default session gets cookies', async () => {
    const priv = fakeWin({ incognito: true });
    const normal = fakeWin();
    const session = fakeSession();
    const { bridge, engine, call, openBackground, cleanup } = setup({ session, wins: [normal, priv] });
    try {
      const id = await openBackground('https://shop.example/');
      engine.jar = [cdpCookie('sid', 'v', 'shop.example')];
      engine.clickGate = {};
      const clicking = call('click', { tabId: id, ref: 'e1' });
      await until(() => engine.clickGate.release);
      const res = await bridge.takeOver(priv, id);
      assert.equal(res.ok, true);
      await assert.rejects(clicking, /The person took over this background tab/);
      assert.equal(priv.created.length, 0, 'nothing opens in the private window');
      assert.equal(normal.created.length, 1);
      assert.equal(normal.created[0].url, 'https://shop.example/');
      assert.deepStrictEqual(session.set.map((d) => d.name), ['sid']);
      // The agent's later calls on the old id fail.
      const after = await call('snapshot', { tabId: id }).catch((err) => err);
      assert.match(after.message, /There is no tab/);
    } finally {
      await cleanup();
    }
  });

  test('when the cookies cannot be read the tab still opens, and the person is told', async () => {
    const { bridge, win, engine, openBackground, session, cleanup } = setup();
    try {
      const id = await openBackground('https://shop.example/');
      engine.jar = new Error('engine busy');
      const res = await bridge.takeOver(win, id);
      assert.equal(res.ok, true);
      assert.equal(win.created.length, 1);
      assert.deepStrictEqual(session.set, []);
      assert.deepStrictEqual(win.toasts().slice(-2), ['This tab is yours now', 'The sign-in could not be brought over from the background tab.']);
    } finally {
      await cleanup();
    }
  });

  test('a background tab that is gone is reported, without opening anything', async () => {
    const { bridge, win, engine, openBackground, cleanup } = setup();
    try {
      const id = await openBackground('https://shop.example/');
      // Closed by the engine without the bridge hearing about it yet.
      engine.handles[0].closed = true;
      engine.handles[0].closedReason = 'The background engine stopped, so this background tab is gone.';
      const res = await bridge.takeOver(win, id);
      assert.equal(res.ok, false);
      assert.match(res.error, /is gone: the background engine stopped/);
      assert.equal(win.created.length, 0);
    } finally {
      await cleanup();
    }
  });
});

describe('promote (bring_to_front)', () => {
  test('the background tab becomes a visible tab the agent keeps; the old id names the new one', async () => {
    const session = fakeSession();
    const { bridge, win, engine, call, openBackground, cleanup } = setup({ session });
    try {
      const id = await openBackground('https://shop.example/checkout');
      engine.jar = [cdpCookie('sid', 'v', 'shop.example'), cdpCookie('track', 'x', 'ads.example')];
      const { signal } = bridge.requireTab(id);
      const res = await bridge.promote(id);
      const tab = win.created[0];
      assert.deepStrictEqual(res, { tabId: tab.id, url: 'https://shop.example/checkout', title: 'Shop', signIn: true });
      assert.equal(bridge.access.get(tab.id).access, 'agent');
      assert.equal(bridge.accessOf(tab, win), 'agent');
      assert.equal(win.activeId, tab.id);
      assert.equal(engine.handles[0].closed, true);
      assert.equal(bridge.background.has(id), false);
      assert.equal(signal.reason.message, `This background tab moved to visible tab ${tab.id}; use tabId ${tab.id}.`);
      assert.deepStrictEqual(session.set.map((d) => d.name), ['sid']);
      assert.deepStrictEqual(win.toasts().slice(-1), ['Your agent brought a background tab here. Click the page to type in it.']);
      assert.ok(bridge.log.some((e) => e.tabId === tab.id && e.kind === 'access' && e.text === `Your agent brought background tab ${id} to the front`));
      // The agent goes on in the visible tab.
      assert.equal(bridge.requireTab(tab.id).kind, 'tab');
      await assert.rejects(bridge.promote(id), /There is no background tab/);
      await assert.rejects(call('snapshot', { tabId: id }), /There is no tab/);
    } finally {
      await cleanup();
    }
  });

  test('it resolves once the new tab\'s page has committed, so the agent\'s next call finds it on the site', async () => {
    const { bridge, win, openBackground, cleanup } = setup();
    try {
      const id = await openBackground('https://shop.example/');
      win.commitLater = true;
      let resolved = false;
      const moving = bridge.promote(id).then((res) => { resolved = true; return res; });
      const tab = await until(() => win.created[0]);
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(resolved, false, 'still waiting for the page');
      assert.equal(bridge.accessOf(tab, win), null, 'no address yet');
      tab.wc.commit();
      const res = await moving;
      assert.equal(res.tabId, tab.id);
      assert.equal(bridge.accessOf(tab, win), 'agent');
      assert.equal(bridge.requireTab(tab.id).kind, 'tab');
    } finally {
      await cleanup();
    }
  });

  test('the bring_to_front tool: a visible tab becomes its window\'s active tab; a background tab moves into a visible one', async () => {
    const { bridge, win, other, call, openBackground, cleanup } = setup();
    try {
      const tab = win.add('https://shop.example/basket');
      const front = win.add('https://news.example/');
      win.activeId = front.id;
      bridge.share(tab, win);
      const res = await call('bring_to_front', { tabId: tab.id });
      assert.ok(!res.isError, textOf(res));
      assert.match(textOf(res), new RegExp(`^Tab ${tab.id} is now the active tab`));
      assert.equal(win.activeId, tab.id);
      assert.deepStrictEqual(win.toasts().slice(-1), ['Your agent brought this tab forward. Click the page to type in it.']);
      assert.ok(bridge.log.some((e) => e.tabId === tab.id && e.kind === 'access' && e.text === 'Bringing the tab to the front'));
      assert.equal(bridge.access.get(tab.id).access, 'shared', 'still the person\'s shared tab');
      // Already in front: nothing changes, it still says so.
      assert.deepStrictEqual(await bridge.bringToFront(tab.id), { tabId: tab.id, url: 'https://shop.example/basket', title: 'Chromium tab' });
      assert.equal(win.activeId, tab.id);
      assert.equal(other.toasts().length, 0, 'only its own window hears about it');
      // A tab the agent cannot use is refused.
      await assert.rejects(call('bring_to_front', { tabId: front.id }), /not shared with you/);
      await assert.rejects(bridge.bringToFront(front.id), /not shared with you/);
      assert.equal(win.activeId, tab.id);

      // A background tab moves into a visible tab the agent keeps.
      const id = await openBackground('https://shop.example/checkout');
      const moved = await call('bring_to_front', { tabId: id });
      const created = win.created[0];
      assert.match(textOf(moved), new RegExp(`now a visible tab as tabId ${created.id}`));
      assert.equal(win.activeId, created.id);
      assert.equal(bridge.access.get(created.id).access, 'agent');
      assert.equal(bridge.background.has(id), false);
      // bridge.bringToFront takes a background id too (through promote).
      const id2 = await openBackground('https://shop.example/two');
      const res2 = await bridge.bringToFront(id2);
      assert.equal(res2.tabId, win.created[1].id);
      assert.equal(bridge.background.has(id2), false);
    } finally {
      await cleanup();
    }
  });

  test('refused for a visible tab, a page agents cannot use, and in "Just browse"', async () => {
    const { bridge, win, engine, settings, openBackground, cleanup } = setup();
    try {
      const tab = win.add('https://shop.example/');
      bridge.share(tab, win);
      await assert.rejects(bridge.promote(tab.id), /There is no background tab/);
      const id = await openBackground('https://shop.example/');
      settings.set({ agents: { blockedHosts: ['shop.example'] } });
      await assert.rejects(bridge.promote(id), /blocked/);
      assert.equal(win.created.length, 0);
      assert.equal(engine.handles[0].closed, false);
      settings.set({ mode: 'browse' });
      await assert.rejects(bridge.promote(id), /Agent mode is off/);
    } finally {
      await cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// bot-block notes
// ---------------------------------------------------------------------------

describe('pages that seem to block automated browsers', () => {
  test('the note text', () => {
    assert.equal(BOT_BLOCK_NOTE, 'This site seems to block automated browsers in background mode. '
      + 'Open it in a normal tab (open_tab without background) or ask the person.');
  });

  test('open_tab with background: true says so, once, and openBackgroundTab returns it', async () => {
    const { bridge, engine, call, cleanup } = setup();
    try {
      engine.nextBotBlock = { reason: 'status', status: 403, markers: ['cloudflare'] };
      const res = await call('open_tab', { url: 'https://shop.example/', background: true });
      const text = textOf(res);
      assert.match(text, /^Opened tabId 1000000 \(background\)/);
      // Once, on a line of its own at the end, whether tools.js or the bridge added it.
      assert.equal(text.split(BOT_BLOCK_NOTE).length - 1, 1, text);
      assert.ok(text.endsWith(`\n${BOT_BLOCK_NOTE}`), text);
      assert.ok(bridge.log.some((e) => e.text === 'The site answered with HTTP 403; it may block automated browsers'));
      const direct = await bridge.openBackgroundTab('https://shop.example/again');
      assert.equal(direct.note, BOT_BLOCK_NOTE);
      assert.deepStrictEqual(direct.botBlock, { reason: 'status', status: 403, markers: ['cloudflare'] });
      engine.nextBotBlock = null;
      const fine = await call('open_tab', { url: 'https://shop.example/ok', background: true });
      assert.ok(!textOf(fine).includes(BOT_BLOCK_NOTE));
      const plain = await bridge.openBackgroundTab('https://shop.example/plain');
      assert.equal(plain.note, undefined);
      assert.equal(plain.botBlock, null);
    } finally {
      await cleanup();
    }
  });

  test('navigate in a background tab says so when the page it lands on seems to block automated browsers', async () => {
    const { call, openBackground, cleanup } = setup();
    try {
      const id = await openBackground('https://shop.example/');
      const blocked = textOf(await call('navigate', { tabId: id, url: 'https://shop.example/blocked' }));
      assert.equal(blocked.split(BOT_BLOCK_NOTE).length - 1, 1, blocked);
      assert.ok(blocked.endsWith(`\n${BOT_BLOCK_NOTE}`), blocked);
      const fine = textOf(await call('navigate', { tabId: id, url: 'https://shop.example/fine' }));
      assert.ok(!fine.includes(BOT_BLOCK_NOTE), fine);
    } finally {
      await cleanup();
    }
  });

  test('notes are added only to open_tab, navigate and bring_to_front, never twice, and as text when the result has none', async () => {
    const { bridge, openBackground, engine, cleanup } = setup();
    try {
      await openBackground('https://shop.example/');
      // What the driver does when a page it loaded seems to block automated browsers.
      const block = () => engine.handles[0].emit('bot-block', { reason: 'empty', status: 200, markers: [] });
      const snapshot = { name: 'snapshot', handler: async () => { block(); return { content: [{ type: 'text', text: 'Page' }] }; } };
      const noted = bridge.withCallNotes([
        { name: 'navigate', handler: async () => { block(); return { content: [{ type: 'text', text: `Now at x\n${BOT_BLOCK_NOTE}` }] }; } },
        { name: 'open_tab', handler: async () => { block(); return { content: [{ type: 'image', data: 'QUJD', mimeType: 'image/jpeg' }] }; } },
        snapshot,
      ]);
      // Other tools are wrapped too (for the calls running on a tab), but their results get no notes.
      assert.equal(noted[2].name, 'snapshot');
      assert.deepStrictEqual((await noted[2].handler({}, {})).content, [{ type: 'text', text: 'Page' }], 'other tools get no notes');
      assert.deepStrictEqual((await noted[0].handler({}, {})).content, [{ type: 'text', text: `Now at x\n${BOT_BLOCK_NOTE}` }]);
      assert.deepStrictEqual((await noted[1].handler({}, {})).content, [
        { type: 'image', data: 'QUJD', mimeType: 'image/jpeg' },
        { type: 'text', text: BOT_BLOCK_NOTE },
      ]);
      // Outside a wrapped call the event goes nowhere.
      assert.deepStrictEqual((await snapshot.handler({}, {})).content, [{ type: 'text', text: 'Page' }]);
      // Two calls at once each get their own notes.
      const slow = bridge.withCallNotes([{
        name: 'navigate',
        handler: async (args) => {
          await new Promise((r) => setTimeout(r, args.wait));
          if (args.block) block();
          return { content: [{ type: 'text', text: `call ${args.wait}` }] };
        },
      }])[0];
      const [a, b] = await Promise.all([slow.handler({ wait: 20, block: true }, {}), slow.handler({ wait: 5, block: false }, {})]);
      assert.equal(textOf(a), `call 20\n${BOT_BLOCK_NOTE}`);
      assert.equal(textOf(b), 'call 5');
    } finally {
      await cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// downloads: questions the person can see, and who caused a download
// ---------------------------------------------------------------------------

const DOWNLOAD_Q = 'download "direct.bin" (2.0 KB) from https://files.example';

describe('download questions the person can see', () => {
  test('a tab the agent holds before its first page commits shows its question in the agent bar, and gives the agent nothing more', async () => {
    const { bridge, win, other, cleanup } = setup();
    try {
      // open_tab straight to a file: the navigation turns into a download and never commits.
      win.commitLater = true;
      const tab = await bridge.openTab('https://files.example/direct.bin');
      assert.equal(tab.currentUrl(), '');
      const mine = win.add('https://news.example/');
      win.activeId = mine.id;
      // Held with no page yet: in the bar's tabs before any question, as "your agent can use this tab".
      assert.deepStrictEqual(bridge.statePayload(win).tabs[tab.id], { access: 'agent', busy: false, last: '', pending: null });
      const asking = bridge.approval(tab.id, DOWNLOAD_Q, { always: true, kind: 'download' });
      const ask = bridge.pendingApproval(tab.id);
      assert.ok(ask && ask.released === undefined);
      const p = bridge.statePayload(win);
      assert.equal(p.tabs[tab.id].access, 'agent');
      assert.deepStrictEqual(p.tabs[tab.id].pending, ask);
      assert.deepStrictEqual(p.pending, ask);
      // Another window lists the tab but has no question of its own to show.
      assert.equal(bridge.statePayload(other).pending, null);
      // Nothing more for the agent.
      assert.equal(bridge.accessOf(tab, win), null);
      assert.ok(!bridge.listAccessible().some((t) => t.tabId === tab.id));
      // A call on it is refused while the question waits, but the grant and the question stay.
      assert.throws(() => bridge.requireTab(tab.id), /has no page: its address started a download/);
      assert.equal(bridge.access.has(tab.id), true);
      assert.equal(bridge.pendingApproval(tab.id).id, ask.id);
      assert.equal(bridge.approve(ask.id, true, other), false, 'only its own window answers');
      assert.equal(bridge.approve(ask.id, true, win), true);
      assert.deepStrictEqual(await asking, { allow: true, reason: 'allowed' });
      // Answered: the next call ends access, as for any tab with no page, so
      // release_tab or navigate never leaves it stranded.
      assert.throws(() => bridge.requireTab(tab.id), /can no longer be used/);
      assert.equal(bridge.access.has(tab.id), false);
      assert.equal(bridge.statePayload(win).tabs[tab.id], undefined);
      // A tab whose page commits later is the agent's as usual.
      const later = await bridge.openTab('https://shop.example/');
      later.wc.commit();
      assert.equal(bridge.accessOf(later, win), 'agent');
    } finally {
      await cleanup();
    }
  });

  test('still left out of the bar: private windows, "Just browse", internal pages and blocked sites', async () => {
    const priv = fakeWin({ incognito: true });
    const { bridge, settings, win, cleanup } = setup({ wins: [fakeWin(), priv] });
    try {
      priv.commitLater = true;
      const hidden = priv.add('https://files.example/a.bin');
      bridge._grant(hidden, 'agent');
      const internal = win.add('biclutch://settings');
      bridge._grant(internal, 'shared');
      const blocked = win.add('https://1password.com/vault');
      bridge._grant(blocked, 'shared');
      win.commitLater = true;
      const blank = win.add('https://files.example/b.bin');
      bridge._grant(blank, 'agent');
      const tabs = bridge.statePayload(win).tabs;
      assert.deepStrictEqual(Object.keys(tabs).map(Number), [blank.id]);
      // A held tab on a page agents can't use loses access on the next call, as before.
      assert.throws(() => bridge.requireTab(internal.id), /can no longer be used/);
      assert.throws(() => bridge.requireTab(blocked.id), /can no longer be used/);
      assert.throws(() => bridge.requireTab(hidden.id), /can no longer be used/);
      settings.set({ mode: 'browse' });
      assert.deepStrictEqual(bridge.statePayload(win).tabs, {});
    } finally {
      await cleanup();
    }
  });

  test('agentCaused: on for a minute after the agent let go of a tab, it closed or left the site; off when the person ended access', async () => {
    const { bridge, settings, win, cleanup } = setup();
    const realNow = Date.now;
    try {
      const released = win.add('https://shop.example/a');
      const takenBack = win.add('https://shop.example/b');
      const takenOver = win.add('https://shop.example/c');
      const closed = win.add('https://shop.example/d');
      const left = win.add('https://shop.example/e');
      const never = win.add('https://shop.example/f');
      for (const tab of [released, takenBack, takenOver, closed, left]) bridge.share(tab, win);
      // While the agent holds a tab, accessOf decides, not agentCaused.
      assert.equal(bridge.agentCaused(released.id), false);
      bridge.takeBack(released, 'agent');
      bridge.takeBack(takenBack, 'person');
      await bridge.takeOver(win, takenOver.id);
      closed.wc.emit('destroyed');
      left.url = 'https://1password.com/';
      left.wc.emit('did-navigate', {}, left.url);
      assert.equal(bridge.agentCaused(released.id), true);
      assert.equal(bridge.agentCaused(String(released.id)), true, 'ids as strings too');
      assert.equal(bridge.agentCaused(closed.id), true);
      assert.equal(bridge.agentCaused(left.id), true);
      assert.equal(bridge.agentCaused(takenBack.id), false);
      assert.equal(bridge.agentCaused(takenOver.id), false);
      assert.equal(bridge.agentCaused(never.id), false);
      assert.equal(bridge.agentCaused('nope'), false);
      // Handed over again: held, so not "caused after it let go".
      bridge.share(released, win);
      assert.equal(bridge.agentCaused(released.id), false);
      bridge.takeBack(released, 'agent');
      assert.equal(bridge.agentCaused(released.id), true);
      // A minute later it is over.
      const t0 = realNow();
      Date.now = () => t0 + 60001;
      assert.equal(bridge.agentCaused(released.id), false);
      assert.equal(bridge.agentCaused(closed.id), false);
      Date.now = realNow;
      // Turning agent mode off ends it for tabs the agent still held; a tab it
      // had let go of keeps its minute (and is not asked about in "Just
      // browse", so such a download is not saved).
      bridge.share(released, win);
      bridge.takeBack(released, 'agent');
      const held = win.add('https://shop.example/g');
      bridge.share(held, win);
      settings.set({ mode: 'browse' });
      await bridge.applyMode();
      assert.equal(bridge.agentCaused(released.id), true);
      assert.equal(bridge.agentCaused(held.id), false);
    } finally {
      Date.now = realNow;
      await cleanup();
    }
  });

  test('a download after the agent let go is asked about in that tab\'s bar, as one that started after it let go', async () => {
    const { bridge, win, other, cleanup } = setup();
    try {
      const tab = win.add('https://files.example/list');
      win.activeId = tab.id;
      bridge.share(tab, win);
      bridge.takeBack(tab, 'agent');
      const asking = bridge.approval(tab.id, DOWNLOAD_Q, { always: true, kind: 'download', released: true });
      const ask = bridge.pendingApproval(tab.id);
      assert.deepStrictEqual(ask, {
        id: ask.id, tabId: tab.id, text: DOWNLOAD_Q, kind: 'download', site: 'https://files.example', released: true,
      });
      const p = bridge.statePayload(win);
      assert.deepStrictEqual(p.tabs[tab.id], { access: null, busy: false, last: '', pending: ask });
      assert.deepStrictEqual(p.pending, ask);
      // The question gives the agent nothing back.
      assert.equal(bridge.accessOf(tab, win), null);
      assert.throws(() => bridge.requireTab(tab.id), /not shared with you/);
      assert.ok(!bridge.listAccessible().some((t) => t.tabId === tab.id));
      // The log does not say the agent wants it.
      assert.equal(bridge.log.slice(-1)[0].text, `Started after your agent let go of this tab: ${DOWNLOAD_Q}`);
      assert.equal(bridge.approve(ask.id, true, other), false, 'only its own window answers');
      assert.equal(bridge.approve(ask.id, true, win), true);
      assert.deepStrictEqual(await asking, { allow: true, reason: 'allowed' });
      assert.equal(bridge.log.slice(-1)[0].text, `You allowed: ${DOWNLOAD_Q}`);
      assert.equal(bridge.statePayload(win).tabs[tab.id], undefined, 'gone from the bar once answered');
      // No answer in time is a no.
      const late = await bridge.approval(tab.id, DOWNLOAD_Q, { always: true, kind: 'download', released: true, timeoutMs: 20 });
      assert.deepStrictEqual(late, { allow: false, reason: 'timeout' });
    } finally {
      await cleanup();
    }
  });

  test('a question after the agent let go is only for downloads it caused, in a tab still open, in agents mode', async () => {
    const { bridge, settings, win, cleanup } = setup();
    try {
      const tab = win.add('https://files.example/list');
      const mine = win.add('https://files.example/mine');
      bridge.share(tab, win);
      bridge.share(mine, win);
      bridge.takeBack(tab, 'agent');
      bridge.takeBack(mine, 'person');
      const stopped = { allow: false, reason: 'stopped' };
      // Other kinds, a tab the person took back, a tab the agent never had.
      assert.deepStrictEqual(await bridge.approval(tab.id, 'click “Buy”', { released: true }), stopped);
      assert.deepStrictEqual(await bridge.approval(tab.id, 'upload "/a" (1 KB) to https://files.example', { always: true, kind: 'upload', released: true }), stopped);
      assert.deepStrictEqual(await bridge.approval(mine.id, DOWNLOAD_Q, { always: true, kind: 'download', released: true }), stopped);
      assert.deepStrictEqual(await bridge.approval(win.add('https://x.example/').id, DOWNLOAD_Q, { always: true, kind: 'download', released: true }), stopped);
      // Without released: true a tab the agent let go of is not asked about.
      assert.deepStrictEqual(await bridge.approval(tab.id, DOWNLOAD_Q, { always: true, kind: 'download' }), stopped);
      // The tab closing answers no.
      let asking = bridge.approval(tab.id, DOWNLOAD_Q, { always: true, kind: 'download', released: true });
      assert.ok(bridge.pendingApproval(tab.id));
      win.list.splice(win.list.indexOf(tab), 1);
      tab.wc.emit('destroyed');
      assert.deepStrictEqual(await asking, stopped);
      assert.equal(bridge.pendingApproval(tab.id), null);
      // So does turning agent mode off.
      const again = win.add('https://files.example/again');
      bridge.share(again, win);
      bridge.takeBack(again, 'agent');
      asking = bridge.approval(again.id, DOWNLOAD_Q, { always: true, kind: 'download', released: true });
      assert.ok(bridge.pendingApproval(again.id));
      settings.set({ mode: 'browse' });
      await bridge.applyMode();
      assert.deepStrictEqual(await asking, stopped);
      assert.equal(bridge.pendingApproval(again.id), null);
      // And in "Just browse" none is asked.
      assert.deepStrictEqual(await bridge.approval(again.id, DOWNLOAD_Q, { always: true, kind: 'download', released: true }), stopped);
    } finally {
      await cleanup();
    }
  });

  test('a released question shows whatever page the tab shows now, and still gives the agent nothing', async () => {
    const { bridge, win, cleanup } = setup();
    try {
      const tab = win.add('https://files.example/list');
      win.activeId = tab.id;
      bridge.share(tab, win);
      // The agent's click took the tab to a blocked site: access ends, a download follows.
      tab.url = 'https://1password.com/export';
      tab.wc.emit('did-navigate', {}, tab.url);
      assert.equal(bridge.access.has(tab.id), false);
      assert.equal(bridge.agentCaused(tab.id), true);
      const asking = bridge.approval(tab.id, 'download "vault.csv" (1 KB) from https://1password.com', { always: true, kind: 'download', released: true });
      const ask = bridge.pendingApproval(tab.id);
      assert.equal(ask.released, true);
      assert.deepStrictEqual(bridge.statePayload(win).tabs[tab.id], { access: null, busy: false, last: '', pending: ask });
      assert.equal(bridge.accessOf(tab, win), null);
      assert.throws(() => bridge.requireTab(tab.id), /not shared with you/);
      assert.ok(!bridge.listAccessible().some((t) => t.tabId === tab.id));
      bridge.approve(ask.id, false, win);
      assert.deepStrictEqual(await asking, { allow: false, reason: 'denied' });
    } finally {
      await cleanup();
    }
  });

  test('a released question in a private window is never asked', async () => {
    const priv = fakeWin({ incognito: true });
    const { bridge, cleanup } = setup({ wins: [fakeWin(), priv] });
    try {
      const tab = priv.add('https://files.example/list');
      // As if the agent had held it (share refuses private windows).
      bridge._grant(tab, 'agent');
      bridge.takeBack(tab, 'agent');
      assert.equal(bridge.agentCaused(tab.id), true);
      assert.deepStrictEqual(await bridge.approval(tab.id, DOWNLOAD_Q, { always: true, kind: 'download', released: true }), { allow: false, reason: 'stopped' });
      assert.deepStrictEqual(bridge.statePayload(priv).tabs, {});
    } finally {
      await cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// the real bridge and the real download manager together
// ---------------------------------------------------------------------------

/** Electron's DownloadItem, as far as downloads.js uses it. */
class FakeDownload extends EventEmitter {
  constructor(url, filename) {
    super();
    this.url = url;
    this.filename = filename;
    this.savePath = '';
    this.paused = false;
    this.calls = [];
    this.state = 'progressing';
  }

  getFilename() { return this.filename; }

  getURL() { return this.url; }

  getURLChain() { return [this.url]; }

  getTotalBytes() { return 2048; }

  getReceivedBytes() { return this.state === 'completed' ? 2048 : 0; }

  setSavePath(p) { this.savePath = p; }

  pause() { this.paused = true; this.calls.push('pause'); }

  isPaused() { return this.paused; }

  canResume() { return this.paused; }

  resume() { this.paused = false; this.calls.push('resume'); }

  cancel() {
    this.calls.push('cancel');
    this.state = 'cancelled';
    setImmediate(() => this.emit('done', {}, 'cancelled'));
  }

  complete(body) {
    fs.writeFileSync(this.savePath, body);
    this.state = 'completed';
    this.emit('done', {}, 'completed');
  }
}

/**
 * A DownloadManager on the test's bridge and windows, as main.js wires it
 * (ctx.dl, so list_downloads reads it). download(tab, name, url) starts a
 * download from that tab, as Chromium's will-download does.
 */
function withDownloads({ bridge, settings, dir }) {
  const dlDir = path.join(dir, 'downloads');
  fs.mkdirSync(dlDir);
  settings.set({ downloadDir: dlDir });
  const wm = bridge.ctx.wm;
  wm.byTabWebContents = (wc) => {
    for (const w of wm.windows) {
      const tab = w.list.find((t) => t.wc === wc);
      if (tab) return { win: w, tab };
    }
    return null;
  };
  const records = new JsonStore(path.join(dir, 'downloads.json'), { items: [] });
  const dm = new DownloadManager(records, settings, { wm, agents: bridge }, { platform: 'linux' });
  bridge.ctx.dl = dm;
  const ses = new EventEmitter();
  dm.attach(ses);
  const download = (tab, name, url = `https://files.example/${name}`) => {
    tab.wc.id = tab.id;
    const item = new FakeDownload(url, name);
    ses.emit('will-download', {}, item, tab.wc);
    return item;
  };
  const rec = (name) => dm.list().find((r) => r.filename === name);
  const files = () => fs.readdirSync(dlDir).sort();
  const stop = () => { clearTimeout(dm._notifyTimer); dm._notifyTimer = null; };
  return { dm, dlDir, download, rec, files, stop };
}

describe('downloads the agent may have caused, with the real download manager', () => {
  test('a target=_blank link the agent clicks to an address agents may not use gives it nothing, and its download is asked about in the new tab', async () => {
    const env = setup();
    const { bridge, win, other, call, cleanup } = env;
    const dl = withDownloads(env);
    try {
      const opener = win.add('https://shop.example/list');
      win.activeId = opener.id;
      bridge.share(opener, win);
      bridge.activity(opener.id, 'Clicking a link');
      assert.equal(bridge.isAgentActing(opener, win), true);
      const popups = [];
      for (const url of ['https://1password.com/export.csv', 'https://u:p@files.example/payload.exe']) {
        // The new tab's first navigation turns into a download: it never commits.
        win.commitLater = true;
        const popup = win.add(url);
        win.commitLater = false;
        assert.equal(bridge.adoptPopup(opener, popup, url), false, url);
        // Nothing for the agent.
        assert.equal(bridge.access.has(popup.id), false);
        assert.equal(bridge.accessOf(popup, win), null);
        assert.throws(() => bridge.requireTab(popup.id), /not shared with you/);
        assert.ok(!bridge.listAccessible().some((t) => t.tabId === popup.id));
        assert.deepStrictEqual(bridge.openedFrom(opener.id), []);
        assert.equal(bridge.statePayload(win).tabs[popup.id], undefined, 'no bar before a question');
        // But its downloads count as the agent's for a minute.
        assert.equal(bridge.agentCaused(popup.id), true);
        popups.push(popup);
      }
      const [blocked, withPassword] = popups;

      const item = dl.download(blocked, 'export.csv', 'https://1password.com/export.csv');
      assert.deepEqual(item.calls, ['pause']);
      const ask = await until(() => bridge.pendingApproval(blocked.id));
      assert.deepStrictEqual(ask, {
        id: ask.id, tabId: blocked.id, text: 'download "export.csv" (2.0 KB) from https://1password.com', kind: 'download',
        site: 'https://1password.com', released: true, opened: true,
      });
      assert.equal(bridge.log.slice(-1)[0].text, `Started in a tab opened by a page your agent was using: ${ask.text}`);
      // Shown in the new tab's bar (access null), still nothing for the agent.
      assert.deepStrictEqual(bridge.statePayload(win).tabs[blocked.id], { access: null, busy: false, last: '', pending: ask });
      assert.equal(bridge.accessOf(blocked, win), null);
      // Held under a holding name, and never listed to the agent.
      const r = dl.rec('export.csv');
      assert.equal(r.state, 'approval');
      assert.equal(r.byAgent, false);
      assert.equal(r.maybeAgent, true);
      assert.equal(item.savePath, path.join(dl.dlDir, 'export.csv.biclutch-pending'));
      assert.deepEqual(dl.dm.agentList(), []);
      const listed = textOf(await call('list_downloads', {}));
      assert.ok(!listed.includes('export.csv'), listed);
      // Deny (the default) cancels it and leaves nothing.
      assert.equal(bridge.approve(ask.id, false, other), false, 'only its own window answers');
      assert.equal(bridge.approve(ask.id, false, win), true);
      await until(() => dl.rec('export.csv').state === 'cancelled');
      assert.equal(dl.rec('export.csv').error, 'You didn’t allow this download');
      assert.equal(item.calls.includes('resume'), false);
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepStrictEqual(dl.files(), []);

      // The other one: its tab closes while the question shows, so it is not saved.
      dl.download(withPassword, 'payload.exe', 'https://u:p@files.example/payload.exe');
      await until(() => bridge.pendingApproval(withPassword.id));
      win.list.splice(win.list.indexOf(withPassword), 1);
      withPassword.wc.emit('destroyed');
      assert.equal(bridge.pendingApproval(withPassword.id), null);
      await until(() => dl.rec('payload.exe').state === 'cancelled');
      assert.equal(dl.rec('payload.exe').error,
        'Not saved: it may have come from your agent, and its tab closed, so you couldn’t be asked. Start it again if you want it.');
    } finally {
      dl.stop();
      await cleanup();
    }
  });

  test('a tab opened from a tab the agent does not hold, or in a private window, is not the agent\'s', async () => {
    const priv = fakeWin({ incognito: true });
    const env = setup({ wins: [fakeWin(), priv] });
    const { bridge, win, cleanup } = env;
    try {
      const mine = win.add('https://shop.example/');
      const popup = win.add('https://1password.com/');
      assert.equal(bridge.adoptPopup(mine, popup, popup.url), false);
      assert.equal(bridge.popupOpened(mine, popup), false);
      assert.equal(bridge.agentCaused(popup.id), false);
      // As if the agent held a private window's tab (share refuses them).
      const hidden = priv.add('https://shop.example/');
      bridge._grant(hidden, 'agent');
      const privPopup = priv.add('https://1password.com/');
      assert.equal(bridge.popupOpened(hidden, privPopup), false);
      assert.equal(bridge.agentCaused(privPopup.id), false);
    } finally {
      await cleanup();
    }
  });

  test('a download question showing when the agent lets go of the tab, or the tab leaves the site, stays for the person', async () => {
    const env = setup();
    const { bridge, win, call, cleanup } = env;
    const dl = withDownloads(env);
    try {
      // release_tab while the question shows: the same question stays, now
      // worded as after the agent let go, and Allow saves the file.
      const tab = win.add('https://files.example/list');
      win.activeId = tab.id;
      bridge.share(tab, win);
      const item = dl.download(tab, 'kept.zip');
      const ask = await until(() => bridge.pendingApproval(tab.id));
      assert.equal(ask.released, undefined);
      assert.equal(dl.rec('kept.zip').byAgent, true);
      bridge.takeBack(tab, 'agent');
      const kept = bridge.pendingApproval(tab.id);
      assert.deepStrictEqual(kept, { ...ask, released: true, kept: true });
      assert.deepStrictEqual(bridge.statePayload(win).tabs[tab.id], { access: null, busy: false, last: '', pending: kept });
      assert.equal(bridge.log.slice(-1)[0].text, `Your agent let go of this tab; still asking you: ${ask.text}`);
      assert.equal(dl.rec('kept.zip').state, 'approval');
      assert.throws(() => bridge.requireTab(tab.id), /not shared with you/);
      // It started while the agent held the tab: the agent's to list.
      assert.ok(textOf(await call('list_downloads', {})).includes('kept.zip'));
      assert.equal(bridge.approve(kept.id, true, win), true);
      await until(() => item.calls.includes('resume'));
      item.complete('zip');
      assert.equal(dl.rec('kept.zip').state, 'done');
      assert.equal(fs.readFileSync(path.join(dl.dlDir, 'kept.zip'), 'utf8'), 'zip');

      // The tab leaves the site while the question shows: it stays too; No cancels it.
      const left = win.add('https://files.example/other');
      bridge.share(left, win);
      const leftItem = dl.download(left, 'left.zip');
      const leftAsk = await until(() => bridge.pendingApproval(left.id));
      left.url = 'https://1password.com/';
      left.wc.emit('did-navigate', {}, left.url);
      assert.equal(bridge.access.has(left.id), false);
      assert.deepStrictEqual(bridge.pendingApproval(left.id), { ...leftAsk, released: true, kept: true });
      bridge.approve(leftAsk.id, false, win);
      await until(() => dl.rec('left.zip').state === 'cancelled');
      assert.equal(dl.rec('left.zip').error, 'You didn’t allow this download');
      assert.equal(leftItem.calls.includes('resume'), false);

      // Other questions are answered no when the agent lets go; a waiting download question stays.
      const busy = win.add('https://files.example/busy');
      bridge.share(busy, win);
      const risky = bridge.approval(busy.id, 'click “Buy”');
      dl.download(busy, 'queued.zip');
      await until(() => bridge._approvals.get(busy.id).queue.length === 1);
      bridge.takeBack(busy, 'agent');
      assert.deepStrictEqual(await risky, { allow: false, reason: 'stopped' });
      const next = bridge.pendingApproval(busy.id);
      assert.equal(next.kind, 'download');
      assert.equal(next.released, true);
      assert.equal(next.kept, true);
      assert.equal(bridge.log.slice(-1)[0].text, `Your agent let go of this tab; still asking you: ${next.text}`);
      bridge.approve(next.id, false, win);
      await until(() => dl.rec('queued.zip').state === 'cancelled');
    } finally {
      dl.stop();
      await cleanup();
    }
  });

  test('when the person takes the tab back or over, or it closes, a download question is answered no, and the record says it was cancelled', async () => {
    const env = setup();
    const { bridge, win, cleanup } = env;
    const dl = withDownloads(env);
    try {
      const back = win.add('https://files.example/a');
      const over = win.add('https://files.example/b');
      const closed = win.add('https://files.example/c');
      for (const tab of [back, over, closed]) bridge.share(tab, win);
      dl.download(back, 'back.zip');
      dl.download(over, 'over.zip');
      dl.download(closed, 'closed.zip');
      await until(() => [back, over, closed].every((t) => bridge.pendingApproval(t.id)));
      bridge.takeBack(back, 'person');
      await bridge.takeOver(win, over.id);
      win.list.splice(win.list.indexOf(closed), 1);
      closed.wc.emit('destroyed');
      for (const [tab, name] of [[back, 'back.zip'], [over, 'over.zip'], [closed, 'closed.zip']]) {
        assert.equal(bridge.pendingApproval(tab.id), null, name);
        await until(() => dl.rec(name).state === 'cancelled');
        assert.equal(dl.rec(name).error, 'Not saved: it was cancelled before you answered. Start it again if you want it.', name);
      }
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepStrictEqual(dl.files(), []);
    } finally {
      dl.stop();
      await cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// agent-server.json
// ---------------------------------------------------------------------------

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

function deadPid() {
  const res = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' });
  return Number(res.stdout);
}

/** One message through the real stdio bridge reading `settingsFile`; resolves the reply. */
async function stdioPing(settingsFile) {
  const input = new PassThrough();
  const output = new PassThrough();
  let out = '';
  output.on('data', (c) => { out += c; });
  const done = runStdioBridge({ settingsFile, input, output, errorLog: () => { } });
  input.end(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' })}\n`);
  await done;
  return JSON.parse(out.trim());
}

describe('agent-server.json', () => {
  test('written (0600, atomically) while the MCP server listens, removed when it stops; the stdio bridge follows it', async () => {
    const { bridge, settings, file, cleanup } = setup();
    bridge.server = null;
    const serverFile = path.join(path.dirname(file), SERVER_FILE);
    try {
      assert.equal(SERVER_FILE, 'agent-server.json');
      assert.equal(bridge.serverFilePath(), serverFile);
      const port = await freePort();
      settings.set({ mode: 'agents', agents: { port } });
      settings.flush();
      const before = Date.now();
      await bridge.applyMode();
      assert.ok(bridge.server, bridge.error);
      const info = JSON.parse(fs.readFileSync(serverFile, 'utf8'));
      assert.deepStrictEqual(Object.keys(info).sort(), ['pid', 'port', 'startedAt']);
      assert.equal(info.pid, process.pid);
      assert.equal(info.port, port);
      assert.ok(info.startedAt >= before && info.startedAt <= Date.now());
      if (process.platform !== 'win32') assert.equal(fs.statSync(serverFile).mode & 0o777, 0o600);
      assert.deepStrictEqual(fs.readdirSync(path.dirname(file)).filter((n) => n.includes('.tmp')), [], 'no temporary file left');
      // The stdio bridge reaches the real server.
      assert.deepStrictEqual(await stdioPing(file), { jsonrpc: '2.0', id: 1, result: {} });

      // "Just browse": the file goes before the port is given up.
      settings.set({ mode: 'browse' });
      await bridge.applyMode();
      assert.equal(fs.existsSync(serverFile), false);
      settings.set({ mode: 'agents' });
      settings.flush();
      // Settings say agents and keep the port, but nothing listens: not running, token never sent.
      assert.deepStrictEqual(await stdioPing(file), { jsonrpc: '2.0', id: 1, error: { code: -32000, message: NOT_RUNNING } });

      // On again, then Biclutch quits.
      await bridge.applyMode();
      assert.ok(fs.existsSync(serverFile));
      await bridge.shutdownBackground('quit');
      assert.equal(fs.existsSync(serverFile), false);
    } finally {
      await bridge.applyMode().catch(() => { });
      settings.set({ mode: 'browse' });
      await bridge.applyMode();
      await cleanup();
    }
  });

  test('a file left by a process that is gone is removed in "Just browse"; another live process\'s is left alone', async () => {
    const { bridge, settings, file, cleanup } = setup({ saved: { mode: 'browse' } });
    bridge.server = null;
    const serverFile = path.join(path.dirname(file), SERVER_FILE);
    try {
      fs.writeFileSync(serverFile, JSON.stringify({ pid: deadPid(), port: 23456, startedAt: 1 }));
      await bridge.applyMode();
      assert.equal(fs.existsSync(serverFile), false, 'a crashed run\'s file is cleaned up');
      // A live process that is not this one (the parent of this test) keeps its file.
      fs.writeFileSync(serverFile, JSON.stringify({ pid: process.ppid, port: 23456, startedAt: 1 }));
      await bridge.applyMode();
      assert.equal(fs.existsSync(serverFile), true);
      settings.set({ mode: 'browse' });
    } finally {
      fs.rmSync(serverFile, { force: true });
      await cleanup();
    }
  });

  test('without a profile folder nothing is written', () => {
    const settings = { get: () => ({ mode: 'agents', agents: {} }), set() { }, flush() { } };
    const bridge = new AgentBridge({ wm: { windows: [] }, stores: { settings }, product: { name: 'B', version: '0' } });
    assert.equal(bridge.serverFilePath(), '');
    bridge._writeServerFile(1234);
    bridge._removeServerFile();
    const given = new AgentBridge({ wm: { windows: [] }, stores: { settings }, product: { name: 'B', version: '0' }, serverFile: '' });
    assert.equal(given.serverFilePath(), '');
    const dir = path.join(os.tmpdir(), 'x');
    const elsewhere = new AgentBridge({ wm: { windows: [] }, stores: { settings }, product: { name: 'B', version: '0' }, userDataDir: dir });
    assert.equal(elsewhere.serverFilePath(), path.join(dir, SERVER_FILE));
  });
});
