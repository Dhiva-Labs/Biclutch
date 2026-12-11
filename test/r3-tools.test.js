'use strict';

// Round-3 review fixes in the agent tools, the page driver and the policy.
// Each test reproduces a reviewer's exploit (the finding's index is in its
// name) and passes only with the fix. R3_AGENT_DIR=<folder> runs them against
// another copy of src/main/agent, to show that they fail without the fix.

const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');

const AGENT = process.env.R3_AGENT_DIR
  ? path.resolve(process.env.R3_AGENT_DIR)
  : path.join(__dirname, '..', 'src', 'main', 'agent');
const policy = require(path.join(AGENT, 'policy'));
const tools = require(path.join(AGENT, 'tools'));
const driver = require(path.join(AGENT, 'page-driver'));
const cdpTab = require(path.join(AGENT, 'cdp-tab'));

const textOf = (r) => (r.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('\n');

// ---------------------------------------------------------------------------
// A small DOM that page-driver's in-page code really runs in (node:vm), with
// closed shadow roots: el.closedRoot is the root page code attached in
// "closed" mode, so el.shadowRoot stays null, as in every browser world.
// ---------------------------------------------------------------------------

class El {
  constructor(doc, localName, attrs = {}, props = {}) {
    this.doc = doc;
    this.ownerDocument = doc;
    this.localName = localName;
    this.nodeType = 1;
    this.attrs = { ...attrs };
    this.children = [];
    this.parentNode = null;
    this.root = false;
    this.text = '';
    this.rect = { left: 10, top: 10, width: 100, height: 20 };
    this.style = {};
    this.isContentEditable = false;
    this.shadowRoot = null;
    Object.assign(this, props);
  }

  get id() { return this.attrs.id || ''; }
  get parentElement() { return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null; }
  get isConnected() { return this.root || (!!this.parentNode && this.parentNode.isConnected); }
  get innerText() {
    if (this.style.textSecurity && this.style.textSecurity !== 'none' && this.doc.masksText) return '•'.repeat(this.text.length);
    return [this.text, ...this.children.map((c) => c.innerText)].filter(Boolean).join(' ');
  }
  get textContent() { return [this.text, ...this.children.map((c) => c.textContent)].filter(Boolean).join(' '); }
  get childNodes() { return this.text ? [{ nodeType: 3, data: this.text }, ...this.children] : this.children; }

  append(...kids) {
    for (const kid of kids) {
      kid.parentNode = this;
      this.children.push(kid);
    }
    return this;
  }

  attachClosed(...kids) {
    const host = this;
    const root = {
      nodeType: 11, mode: 'closed', host, children: [], activeElement: null,
      get isConnected() { return host.isConnected; },
      append(...more) { for (const k of more) { k.parentNode = root; root.children.push(k); } return root; },
      elementFromPoint: (x, y) => hitIn(root.children, x, y) || host,
      getElementById: (id) => descendants(root).find((n) => n.attrs.id === id) || null,
    };
    root.append(...kids);
    this.closedRoot = root;
    return root;
  }

  getAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attrs, name) ? String(this.attrs[name]) : null; }
  hasAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attrs, name); }
  matches(sel) { return matchesSel(this, sel); }
  closest(sel) {
    for (let n = this; n && n.nodeType === 1; n = n.parentNode) if (n.matches(sel)) return n;
    return null;
  }
  contains(node) {
    for (let n = node; n; n = n.parentNode) if (n === this) return true;
    return false;
  }
  getBoundingClientRect() {
    const { left, top, width, height } = this.rect;
    return { left, top, width, height, right: left + width, bottom: top + height };
  }
  scrollIntoView() { }
  querySelector() { return null; }
  querySelectorAll(sel) { return descendants(this).filter((n) => matchesSel(n, sel)); }
  getRootNode() {
    let n = this;
    while (n.parentNode) n = n.parentNode;
    return n.nodeType === 11 ? n : this.doc;
  }
  focus() { focusOn(this); }
  select() { this.selectionStart = 0; this.selectionEnd = String(this.value || '').length; }
  setSelectionRange(a, b) { this.selectionStart = a; this.selectionEnd = b; }
  dispatchEvent(event) { (this.events || (this.events = [])).push(event.type); return true; }
}

function matchesSel(n, sel) {
  return String(sel).split(',').map((s) => s.trim()).some((one) => {
    if (one === '[inert]') return n.hasAttribute('inert');
    if (one === 'details:not([open])') return n.localName === 'details' && !n.hasAttribute('open');
    if (one === ':disabled') return !!n.disabled;
    if (one === 'input[type=password]') return n.localName === 'input' && n.type === 'password';
    if (one === '[accesskey]') return n.hasAttribute('accesskey');
    if (one === '[contenteditable]') return n.hasAttribute('contenteditable');
    if (one.startsWith('.')) return String(n.attrs.class || '').split(/\s+/).includes(one.slice(1));
    return n.localName === one;
  });
}

function descendants(root) {
  const out = [];
  const visit = (n) => { for (const c of n.children) { out.push(c); visit(c); } };
  visit(root);
  return out;
}

/** The last element in tree order whose box holds the point (later siblings paint on top). */
function hitIn(list, x, y) {
  const all = [];
  for (const n of list) all.push(n, ...descendants(n));
  const hits = all.filter((n) => n.localName !== 'body' && n.rect.width > 0 && n.rect.height > 0
    && x >= n.rect.left && x < n.rect.left + n.rect.width && y >= n.rect.top && y < n.rect.top + n.rect.height);
  return hits.length ? hits[hits.length - 1] : null;
}

/** Focus on `el`: the document's activeElement is the outermost host, each closed root's its own child. */
function focusOn(el) {
  let n = el;
  for (;;) {
    let top = n;
    while (top.parentNode && top.parentNode.nodeType !== 11) top = top.parentNode;
    const root = top.parentNode;
    if (root && root.nodeType === 11) {
      root.activeElement = n;
      n = root.host;
      continue;
    }
    break;
  }
  el.doc.activeElement = n;
}

function makePage({ url = 'https://shop.example/', engine = 'chromium' } = {}) {
  const doc = { nodeType: 9, title: 'Page', activeElement: null, styleSheets: [], masksText: engine === 'chromium' };
  const el = (tag, attrs, props) => new El(doc, tag, attrs, props);
  const html = el('html', {}, { root: true, rect: { left: 0, top: 0, width: 1000, height: 800 } });
  const body = el('body', {}, { rect: { left: 0, top: 0, width: 1000, height: 800 } });
  html.append(body);
  doc.documentElement = html;
  doc.body = body;
  doc.activeElement = body;
  doc.createTreeWalker = (root, what) => {
    const list = what === 1 ? descendants(root) : [];
    let i = 0;
    return { nextNode: () => list[i++] || null };
  };
  doc.getElementById = (id) => descendants(html).find((n) => n.attrs.id === id) || null;
  doc.querySelectorAll = (sel) => descendants(html).filter((n) => matchesSel(n, sel));
  doc.elementFromPoint = (x, y) => hitIn(body.children, x, y) || body;
  doc.createRange = () => ({ selectNodeContents() { }, collapse() { } });
  const ctx = {
    document: doc,
    location: { href: url },
    innerWidth: 1000,
    innerHeight: 800,
    scrollX: 0,
    scrollY: 0,
    getComputedStyle: (n) => {
      // Obscura leaves -webkit-text-security out unless it is in the style attribute.
      const mask = engine === 'chromium' ? (n.style.textSecurity || 'none') : (n.style.inlineTextSecurity || '');
      return {
        display: n.style.display || 'block', visibility: n.style.visibility || 'visible', overflowY: 'visible',
        webkitTextSecurity: mask, getPropertyValue: (p) => (p === '-webkit-text-security' ? mask : ''),
      };
    },
    getSelection: () => ({ rangeCount: 0, isCollapsed: true, removeAllRanges() { }, addRange() { } }),
    Event: class { constructor(type) { this.type = type; } },
    // window's listeners (the driver's own, in its world), which fire() calls.
    listeners: [],
    addEventListener(type, fn) { ctx.listeners.push({ type, fn }); },
    removeEventListener(type, fn) { ctx.listeners = ctx.listeners.filter((l) => l.type !== type || l.fn !== fn); },
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  /** The page takes an input event: window's listeners get it. */
  const fire = (type, props = {}) => {
    for (const l of ctx.listeners.filter((x) => x.type === type)) l.fn({ type, ...props });
  };
  return { doc, el, html, body, ctx, fire };
}

/** A webContents whose page is `page`; with `cdp`, a DevTools connection that works it (frames: `frames`). */
function pageWc(page, { cdp = false, frames = [], url = 'https://shop.example/' } = {}) {
  const wc = new EventEmitter();
  Object.assign(wc, {
    id: 7, events: [], inserted: [],
    isDestroyed: () => false, isLoading: () => false, isLoadingMainFrame: () => false, getZoomFactor: () => 1,
    getURL: () => url, getTitle: () => 'Page',
    executeJavaScriptInIsolatedWorld: async (world, sources) => vm.runInContext(sources[0].code, page.ctx),
    // A mouse move reaches the page as it is sent, unless the test delivers it itself (lateMoves).
    sendInputEvent(e) {
      wc.events.push(e);
      if (wc.onInput) wc.onInput(e);
      if (e.type === 'mouseMove' && !wc.lateMoves) page.fire('mousemove', { clientX: e.x, clientY: e.y });
    },
    async insertText(text) { wc.inserted.push(text); },
    delete() { },
  });
  wc.mainFrame = { framesInSubtree: [{}, ...frames.map(() => ({}))] };
  if (cdp) wc.debugger = fakeDebugger(page, frames, url);
  return wc;
}

/** A webContents.debugger over `page`: frames, our world, nodes and closed shadow roots, through the protocol. */
function fakeDebugger(page, frames, url) {
  const dbg = new EventEmitter();
  let on = false;
  const objects = new Map();
  let nextObject = 1;
  const ids = new WeakMap();
  const byId = new Map();
  let nextId = 100;
  const idOf = (n) => {
    if (!ids.has(n)) { ids.set(n, nextId); byId.set(nextId, n); nextId++; }
    return ids.get(n);
  };
  const store = (v) => {
    const id = `obj${nextObject++}`;
    objects.set(id, v);
    return id;
  };
  const toNode = (n) => ({
    nodeType: n.nodeType, backendNodeId: idOf(n), localName: n.localName || '',
    children: (n.children || []).map(toNode),
    shadowRoots: n.closedRoot ? [{ ...toNode(n.closedRoot), shadowRootType: 'closed' }] : [],
  });
  dbg.sent = [];
  dbg.attach = () => { on = true; };
  dbg.detach = () => { on = false; };
  dbg.isAttached = () => on;
  dbg.sendCommand = async (method, p = {}) => {
    dbg.sent.push({ method, params: p });
    // A test's own reaction to a command (the page changing, an event the browser sends).
    if (typeof dbg.onCommand === 'function') dbg.onCommand(method, p);
    if (method === 'Input.dispatchMouseEvent' && p.type === 'mouseMoved') page.fire('mousemove', { clientX: p.x, clientY: p.y });
    switch (method) {
      case 'Page.getFrameTree':
        return { frameTree: { frame: { id: 'MAIN', url }, childFrames: frames.map((f) => ({ frame: { id: f.id, parentId: 'MAIN', url: f.url } })) } };
      case 'Page.createIsolatedWorld': return { executionContextId: 1 };
      case 'Runtime.evaluate': {
        const v = vm.runInContext(p.expression, page.ctx);
        if (p.returnByValue === false) {
          if (v == null) return { result: { type: 'object', subtype: 'null' } };
          return { result: { objectId: store(v), subtype: v.nodeType ? 'node' : undefined } };
        }
        return { result: { value: v === undefined ? undefined : JSON.parse(JSON.stringify(v)) } };
      }
      case 'Runtime.callFunctionOn': {
        const fn = vm.runInContext(`(${p.functionDeclaration})`, page.ctx);
        const v = fn.apply(objects.get(p.objectId), (p.arguments || []).map((a) => a.value));
        return { result: { value: v === undefined ? undefined : JSON.parse(JSON.stringify(v)) } };
      }
      case 'Runtime.releaseObject': objects.delete(p.objectId); return {};
      case 'DOM.describeNode': return { node: toNode(objects.get(p.objectId)) };
      case 'DOM.resolveNode': {
        const n = byId.get(p.backendNodeId);
        return n ? { object: { objectId: store(n) } } : {};
      }
      case 'DOM.getFrameOwner': {
        const f = frames.find((x) => x.id === p.frameId);
        return { backendNodeId: idOf(f.owner) };
      }
      case 'DOM.getDocument': return { root: toNode(page.doc.documentElement.parentNode || { nodeType: 9, children: [page.doc.documentElement] }) };
      default: return {};
    }
  };
  return dbg;
}

/** A bridge that records every question and answers No. */
function setupTools({ wc, driverImpl, driverExtra = {}, options = {}, blocked = ['lastpass.com'] } = {}) {
  const asked = [];
  const ac = new AbortController();
  const page = wc || pageWc(makePage(), { cdp: true });
  const tab = { id: 7, wc: page };
  const bridge = {
    requireTab: (tabId) => {
      if (tabId !== 7) throw new Error('The person took back this tab.');
      return { kind: 'tab', tab, win: { id: 1 }, wc: page, signal: ac.signal };
    },
    activity() { },
    async approval(tabId, text) { asked.push(text); return { allow: false, reason: 'denied' }; },
    blockedHosts: () => blocked,
    openedFrom: () => [],
  };
  const calls = [];
  const rec = (name, fn) => async (...args) => { calls.push({ name, args }); return typeof fn === 'function' ? fn(...args) : fn; };
  const fake = {
    elementCenter: rec('elementCenter', { role: 'button', name: 'Thing', tag: 'button' }),
    click: rec('click', { role: 'button', name: 'Thing' }),
    pressKey: rec('pressKey', (w, key) => ({ key })),
    settle: rec('settle', undefined),
    drag: rec('drag', { html5: true }),
    pointAt: rec('pointAt', (w, x, y) => ({ x, y, css: { x, y }, info: { role: 'button', name: 'Search', tag: 'button' }, frame: null })),
    clickAt: rec('clickAt', (w, point) => point),
    ...driverExtra,
  };
  const list = tools.createTools(bridge, driverImpl || fake, options);
  const byName = Object.fromEntries(list.map((t) => [t.name, t]));
  const call = (name, args) => byName[name].handler(args, {});
  return { asked, calls, call, bridge, page };
}

// ---------------------------------------------------------------------------
// Index 1: Space with modifiers, NumpadEnter and access keys press without asking
// ---------------------------------------------------------------------------

describe('index 1: every key that presses the focused control asks like a click', () => {
  const deleteButton = { field: { tag: 'button', type: 'submit', role: 'button', name: 'Delete account', editable: false }, form: true, submits: [] };

  test('Control/Alt/Meta/Shift+Space and NumpadEnter on a focused "Delete account" button ask first; No presses nothing', async () => {
    const { call, asked, calls } = setupTools({ driverExtra: { submitContext: async () => deleteButton } });
    const keys = ['Space', 'Control+Space', 'Alt+Space', 'Meta+Space', 'Shift+Space', 'Control+Shift+Space', 'NumpadEnter', 'Control+NumpadEnter'];
    for (const key of keys) {
      const r = await call('press_key', { tabId: 7, key });
      assert.equal(r.isError, true, `${key} was pressed: ${textOf(r)}`);
    }
    assert.deepStrictEqual(calls.filter((c) => c.name === 'pressKey'), []);
    assert.equal(asked.length, keys.length);
    assert.equal(asked[1], 'press Control+Space on “Delete account”');
    assert.equal(asked[3], 'press Meta+Space on “Delete account”');
    assert.equal(asked[6], 'press Enter on “Delete account”');
  });

  test('the same on a focused "I agree to the terms" checkbox', async () => {
    const agree = { field: { tag: 'input', type: 'checkbox', role: 'checkbox', name: 'I agree to the terms', editable: false }, form: false, submits: [] };
    const { call, asked, calls } = setupTools({ driverExtra: { submitContext: async () => agree } });
    for (const key of ['Control+Space', 'Alt+Space']) assert.equal((await call('press_key', { tabId: 7, key })).isError, true, key);
    assert.deepStrictEqual(asked, ['press Control+Space on “I agree to the terms”', 'press Alt+Space on “I agree to the terms”']);
    assert.ok(!calls.some((c) => c.name === 'pressKey'));
  });

  test('Alt+Shift+S, the accesskey of a "Publish changes" button elsewhere on the page, asks first', async () => {
    const page = makePage();
    const { el, body } = page;
    body.append(el('textarea', { 'aria-label': 'Edit summary' }, { value: '' }),
      el('button', { accesskey: 's' }, { type: 'submit', text: 'Publish changes' }));
    page.doc.activeElement = body.children[0];
    const wc = pageWc(page);
    const { call, asked, calls } = setupTools({ wc });
    const r = await call('press_key', { tabId: 7, key: 'Alt+Shift+S' });
    assert.equal(r.isError, true, textOf(r));
    assert.deepStrictEqual(asked, ['press Alt+Shift+S, the keyboard shortcut of “Publish changes”, which presses it']);
    assert.ok(!calls.some((c) => c.name === 'pressKey'));
    // A shortcut of something harmless goes ahead.
    body.children[1].attrs.accesskey = 'p';
    await call('press_key', { tabId: 7, key: 'Alt+Shift+S' });
    assert.equal(calls.filter((c) => c.name === 'pressKey').length, 1);
  });
});

// ---------------------------------------------------------------------------
// Index 4: Shift+Delete cuts a card number, CVC or one-time code
// ---------------------------------------------------------------------------

describe('index 4: no key copies, cuts or selects in a password or payment field', () => {
  function cvvPage() {
    const page = makePage();
    const cvv = page.el('input', { name: 'cvv' }, { type: 'text', value: '123', selectionStart: 0, selectionEnd: 3 });
    const notes = page.el('input', { name: 'notes' }, { type: 'text', value: '' });
    page.body.append(cvv, notes);
    page.doc.activeElement = cvv;
    return { page, cvv, notes };
  }

  test('Shift+Delete, Control+Shift+X, Control+A, Shift+ArrowLeft and Space are refused in a CVC field; nothing is sent', async () => {
    const { page } = cvvPage();
    const wc = pageWc(page);
    for (const key of ['Shift+Delete', 'Control+Shift+X', 'Control+A', 'Shift+ArrowLeft', 'Space', 'Backspace']) {
      await assert.rejects(driver.pressKey(wc, key, { settleMs: 0 }), /password or payment field/, key);
    }
    assert.deepStrictEqual(wc.events, []);
    // Tab and Escape move the focus away, and may be pressed.
    await driver.pressKey(wc, 'Tab', { settleMs: 0 });
    assert.equal(wc.events.length, 2);
  });

  test('the same through press_key, with the real driver', async () => {
    const { page } = cvvPage();
    const wc = pageWc(page);
    const { call } = setupTools({ wc, driverImpl: driver });
    await assert.rejects(call('press_key', { tabId: 7, key: 'Shift+Delete' }), /would copy from a password or payment field/);
    assert.deepStrictEqual(wc.events, []);
  });

  test('Shift+Insert and Control+Insert are not keys press_key takes', async () => {
    const { page } = cvvPage();
    const wc = pageWc(page);
    for (const key of ['Shift+Insert', 'Control+Insert']) await assert.rejects(driver.pressKey(wc, key, { settleMs: 0 }), /Unknown key/, key);
    assert.deepStrictEqual(wc.events, []);
  });
});

// ---------------------------------------------------------------------------
// Index 5: closed shadow roots blind masking, hit tests and questions
// ---------------------------------------------------------------------------

describe('index 5: inside closed shadow roots, through the DevTools connection', () => {
  const blockedFrame = 'https://vault.lastpass.com/';

  function closedPage() {
    const page = makePage();
    const { el, body } = page;
    const host = el('div', { id: 'host' }, { rect: { left: 0, top: 0, width: 500, height: 400 } });
    const card = el('input', { autocomplete: 'cc-number', 'aria-label': 'Card number' },
      { type: 'text', value: '4111111111111111', rect: { left: 20, top: 20, width: 200, height: 30 } });
    const frame = el('iframe', { title: 'Vault' }, { rect: { left: 20, top: 100, width: 300, height: 100 }, offsetWidth: 300, offsetHeight: 100 });
    const del = el('button', {}, { type: 'submit', text: 'Delete account', rect: { left: 20, top: 250, width: 200, height: 40 } });
    const pw = el('input', { type: 'password', 'aria-label': 'Password' }, { type: 'password', value: 'hunter2', rect: { left: 20, top: 320, width: 200, height: 30 } });
    body.append(host);
    host.attachClosed(card, frame, del, pw);
    const frames = [{ id: 'BAD', url: blockedFrame, owner: frame }];
    const wc = pageWc(page, { cdp: true, frames });
    return { page, wc, card, frame, del, pw, host };
  }

  test('screenshots black out a card field and a frame inside a closed root', async () => {
    const { wc } = closedPage();
    await cdpTab.attach(wc, { signal: new AbortController().signal });
    const pixels = Buffer.alloc(1000 * 800 * 4, 255);
    const made = [];
    const image = (w, h, buf) => ({
      isEmpty: () => false, getSize: () => ({ width: w, height: h }), toBitmap: () => Buffer.from(buf),
      resize: () => { throw new Error('no resize'); }, toJPEG: () => Buffer.from('jpeg'),
    });
    wc.capturePage = async () => image(1000, 800, pixels);
    const nativeImage = { createFromBitmap: (buf, size) => { made.push(buf); return image(size.width, size.height, buf); } };
    const shot = await driver.screenshot(wc, { nativeImage });
    assert.deepStrictEqual(shot.hidden, { fields: 2, frames: 1 });
    const at = (x, y) => [...made[0].subarray((y * 1000 + x) * 4, (y * 1000 + x) * 4 + 4)];
    assert.deepStrictEqual(at(100, 35), [0, 0, 0, 255], 'card number');
    assert.deepStrictEqual(at(150, 150), [0, 0, 0, 255], 'frame');
    assert.deepStrictEqual(at(100, 335), [0, 0, 0, 255], 'password');
    assert.deepStrictEqual(at(700, 600), [255, 255, 255, 255]);
  });

  test('a point on a blocked site\'s frame inside a closed root is refused; a "Delete account" button there is named', async () => {
    const { wc } = closedPage();
    await cdpTab.attach(wc, { signal: new AbortController().signal });
    const blockedHosts = ['lastpass.com'];
    const hitFrame = await driverHit(wc, { x: 100, y: 150 }, blockedHosts);
    assert.equal(hitFrame.frame && hitFrame.frame.usable, false, JSON.stringify(hitFrame));
    const hitButton = await driverHit(wc, { x: 100, y: 270 }, blockedHosts);
    assert.equal(hitButton.info && hitButton.info.name, 'Delete account', JSON.stringify(hitButton));
    assert.equal(tools.clickRisk(hitButton.info), 'click “Delete account”');
  });

  test('keys with the focus on a password field in a closed root are refused; Enter on "Delete account" there asks', async () => {
    const { wc, pw, del } = closedPage();
    await cdpTab.attach(wc, { signal: new AbortController().signal });
    pw.focus();
    await assert.rejects(driver.pressKey(wc, 'Control+A', { settleMs: 0, blockedHosts: ['lastpass.com'] }), /password or payment field/);
    assert.ok(!wc.debugger.sent.some((c) => c.method === 'Input.dispatchKeyEvent'));
    del.focus();
    const { call, asked } = setupTools({ wc, driverImpl: driver });
    const r = await call('press_key', { tabId: 7, key: 'Enter' });
    assert.equal(r.isError, true, textOf(r));
    assert.deepStrictEqual(asked, ['press Enter on “Delete account”']);
    assert.ok(!wc.debugger.sent.some((c) => c.method === 'Input.dispatchKeyEvent'));
  });

  test('a ref on a host whose "Delete account" button is inside its closed root: the click asks', async () => {
    const page = makePage();
    const host = page.el('div', { role: 'button', id: 'action' }, { rect: { left: 20, top: 20, width: 300, height: 50 } });
    host.attachClosed(page.el('button', {}, { type: 'submit', text: 'Delete account', rect: { left: 20, top: 20, width: 300, height: 50 } }));
    page.body.append(host);
    const wc = pageWc(page, { cdp: true });
    await cdpTab.attach(wc, { signal: new AbortController().signal });
    await driver.snapshot(wc, { blockedHosts: [] });
    const { call, asked } = setupTools({ wc, driverImpl: driver });
    const r = await call('click', { tabId: 7, ref: 'e1' });
    assert.equal(r.isError, true, textOf(r));
    assert.deepStrictEqual(asked, ['click an element, which may press “Delete account” on top of it']);
    assert.ok(!wc.events.some((e) => e.type === 'mouseDown'));
  });

  /** What is at `client` in the main frame, as click_at sees it: through pointAt's hit test. */
  async function driverHit(wc, client, blockedHosts) {
    // pointAt needs a screenshot first; the hit test behind it is what this checks.
    wc.capturePage = async () => ({
      isEmpty: () => false, getSize: () => ({ width: 1000, height: 800 }), toBitmap: () => Buffer.alloc(1000 * 800 * 4, 255),
      toJPEG: () => Buffer.from('jpeg'),
    });
    const nativeImage = { createFromBitmap: (buf, size) => ({ isEmpty: () => false, getSize: () => size, toJPEG: () => Buffer.from('jpeg') }) };
    await driver.screenshot(wc, { nativeImage, blockedHosts });
    return driver.pointAt(wc, client.x, client.y, { blockedHosts });
  }
});

// ---------------------------------------------------------------------------
// Index 6: approval words in other languages
// ---------------------------------------------------------------------------

describe('index 6: buy, pay, send, delete and agree in other languages ask first', () => {
  const button = (name) => ({ role: 'button', name, tag: 'button', type: 'submit' });
  const risky = {
    de: ['Jetzt kaufen', 'Zahlungspflichtig bestellen', 'Konto löschen', 'KONTO LÖSCHEN', 'Bestätigen', 'Senden'],
    fr: ['Supprimer le compte', 'Payer maintenant', 'Passer la commande', 'Envoyer', 'J’accepte'],
    es: ['Comprar ahora', 'Enviar', 'Eliminar cuenta', 'Realizar pedido', 'Suscríbete'],
    it: ['Acquista ora', 'Elimina account', 'Procedi all’acquisto', 'Invia', 'Paga ora'],
    pt: ['Excluir conta', 'Finalizar compra', 'Enviar', 'Inscrever-se', 'Pagar'],
    nl: ['Nu kopen', 'Bestelling plaatsen', 'Verwijder account', 'Betalen', 'Verzenden'],
    pl: ['Kupuję i płacę', 'Zamawiam z obowiązkiem zapłaty', 'Usuń konto', 'Wyślij', 'Zapłać'],
    tr: ['Satın al', 'SATIN AL', 'Siparişi tamamla', 'Hesabı sil', 'Gönder', 'Ödeme yap'],
    ru: ['Купить', 'Оформить заказ', 'Удалить аккаунт', 'Отправить', 'Оплатить'],
    ja: ['今すぐ購入', '注文を確定する', 'アカウントを削除', '送信', '支払う'],
    zh: ['立即购买', '提交订单', '删除账户', '發送', '确认付款'],
    ko: ['구매하기', '결제하기', '계정 삭제', '보내기', '주문하기'],
    hi: ['अभी खरीदें', 'भुगतान करें', 'खाता हटाएं', 'भेजें', 'ऑर्डर करें'],
    id: ['Beli sekarang', 'Bayar', 'Hapus akun', 'Kirim', 'Saya setuju'],
  };
  const safe = {
    de: ['Meine Bestellungen', 'Bestellstatus', 'Anmelden'], fr: ['Historique', 'Se connecter'], es: ['Mis pedidos', 'Buscar'],
    it: ['Ordina per prezzo', 'Accedi'], pt: ['Meus pedidos', 'Entrar'], nl: ['Mijn bestellingen', 'Zoeken'],
    pl: ['Moje zamówienia', 'Szukaj'], tr: ['Siparişlerim', 'Giriş yap'], ru: ['Мои заказы', 'Войти'],
    ja: ['注文履歴', '検索'], zh: ['购买记录', '搜索'], ko: ['주문 내역', '검색', '내보내기'], hi: ['मेरे ऑर्डर', 'खोजें'],
    id: ['Pesan', 'Terima kasih', 'Cari'],
  };

  for (const lang of Object.keys(risky)) {
    test(`${lang}: action buttons ask, list and search links do not`, () => {
      for (const name of risky[lang]) assert.equal(tools.clickRisk(button(name)), `click “${name}”`, name);
      for (const name of safe[lang]) assert.equal(tools.clickRisk(button(name)), '', name);
    });
  }

  test('through the click tool, a dialog and Enter in a German order form', async () => {
    const { call, asked, calls } = setupTools({
      driverExtra: { elementCenter: async () => button('Zahlungspflichtig bestellen') },
    });
    const r = await call('click', { tabId: 7, ref: 'e1' });
    assert.equal(r.isError, true);
    assert.deepStrictEqual(asked, ['click “Zahlungspflichtig bestellen”']);
    assert.ok(!calls.some((c) => c.name === 'click'));
    assert.ok(tools.riskyWord('Diese Nachricht löschen?'));
    const qty = { tag: 'input', type: 'text', role: 'textbox', name: 'Menge', editable: true };
    assert.equal(tools.submitRisk({ action: 'press_key', key: 'Enter', context: { field: qty, form: true, submits: ['Zahlungspflichtig bestellen'] } }),
      'press Enter in “Menge”, which submits “Zahlungspflichtig bestellen”');
  });

  test('a long headline in Japanese or Chinese is not taken for a button', () => {
    assert.equal(tools.clickRisk({ role: 'link', name: 'アカウントを削除する方法についての完全なガイドとよくある質問', tag: 'a' }), '');
    assert.equal(tools.clickRisk({ role: 'link', name: '删除', tag: 'a' }), 'click “删除”');
  });
});

// ---------------------------------------------------------------------------
// Index 7: drag puts text into password, OTP and card fields
// ---------------------------------------------------------------------------

describe('index 7: a drag never drops into a password or payment field', () => {
  test('drag onto a password field by ref, or onto a card field by point, is refused before anything moves', async () => {
    const infos = {
      e1: { role: 'textbox', name: 'Notes', tag: 'input', type: 'text', editable: true },
      e2: { role: 'textbox', name: 'Password', tag: 'input', type: 'password', redacted: true },
      e3: { role: 'textbox', name: 'Code', tag: 'input', type: 'text', autocomplete: 'one-time-code', editable: true },
    };
    const card = { role: 'textbox', name: 'Card number', tag: 'input', type: 'text', autocomplete: 'cc-number', redacted: true };
    const { call, calls } = setupTools({
      driverExtra: {
        elementCenter: async (w, ref) => infos[ref],
        pointAt: async (w, x, y) => ({ x, y, css: { x, y }, client: { x, y }, info: card, frame: null }),
      },
    });
    for (const to of ['e2', 'e3', { x: 50, y: 60 }]) {
      await assert.rejects(call('drag', { tabId: 7, from: 'e1', to }), /drop would land in a password or payment field/, JSON.stringify(to));
    }
    assert.ok(!calls.some((c) => c.name === 'drag'));
  });

  test('the driver refuses too, before the drag starts, when the drop target is a password field', async () => {
    const page = makePage();
    const notes = page.el('input', { 'aria-label': 'Notes' }, { type: 'text', value: 'agent-chosen-pw', rect: { left: 10, top: 10, width: 200, height: 30 } });
    const pw = page.el('input', { type: 'password', 'aria-label': 'Password' }, { type: 'password', value: '', rect: { left: 10, top: 100, width: 200, height: 30 } });
    page.body.append(notes, pw);
    const wc = pageWc(page, { cdp: true });
    await cdpTab.attach(wc, { signal: new AbortController().signal });
    await driver.snapshot(wc, { blockedHosts: [] });
    await assert.rejects(driver.drag(wc, { ref: 'e1' }, { ref: 'e2' }, { blockedHosts: [] }), /password or payment field/);
    const sent = wc.debugger.sent.map((c) => c.method);
    assert.ok(!sent.includes('Input.setInterceptDrags'), sent.join(','));
    assert.ok(!sent.includes('Input.dispatchDragEvent'));
    assert.equal(pw.value, '');
  });
});

// ---------------------------------------------------------------------------
// Index 12, 43, 46: what Obscura does differently, in the shared in-page code
// ---------------------------------------------------------------------------

describe('index 12, 43, 46: background tabs (an engine like Obscura) keep the same rules', () => {
  function obscuraPage() {
    const page = makePage({ engine: 'obscura' });
    const { el, body, doc } = page;
    // No maxLength property on inputs (Obscura has none); the attribute is there.
    const boxes = [];
    for (let i = 1; i <= 6; i++) {
      const attrs = { maxlength: '1', inputmode: 'numeric', 'aria-label': `Digit ${i}` };
      if (i === 1) attrs.autocomplete = 'one-time-code';
      boxes.push(el('input', attrs, { type: 'text', value: String((i * 3) % 10), maxLength: undefined }));
    }
    const group = el('div');
    group.append(...boxes);
    // Masked by a stylesheet rule, which Obscura's getComputedStyle leaves out.
    const word = el('input', { class: 'm', 'aria-label': 'Memorable word' }, { type: 'text', value: 'tulip42css' });
    doc.styleSheets = [{ cssRules: [{ selectorText: '.m', style: { getPropertyValue: (p) => (p === '-webkit-text-security' ? 'disc' : '') }, cssText: '.m { -webkit-text-security: disc; }' }] }];
    // Obscura's innerText includes a <textarea>'s text.
    const secret = el('textarea', { name: 'password' }, { value: 'TEXTAREA_DEFAULT_SECRET', text: 'TEXTAREA_DEFAULT_SECRET' });
    body.append(el('h1', {}, { text: 'Verify' }), group, word, secret);
    return { page, boxes, word, secret };
  }

  test('index 12: every box of a six-box code is hidden and refused without a maxLength property', async () => {
    const { page } = obscuraPage();
    const wc = pageWc(page);
    const snap = await driver.snapshot(wc);
    for (let i = 1; i <= 6; i++) {
      const box = snap.elements.find((e) => e.name === `Digit ${i}`);
      assert.equal(box.redacted, true, `Digit ${i}: ${JSON.stringify(box)}`);
      assert.ok(!('value' in box));
    }
    await assert.rejects(driver.typeText(wc, snap.elements.find((e) => e.name === 'Digit 2').ref, '0'), { message: policy.SENSITIVE_FIELD_MESSAGE });
  });

  test('index 43: a field masked by a stylesheet rule is hidden and refused', async () => {
    const { page } = obscuraPage();
    const wc = pageWc(page);
    const snap = await driver.snapshot(wc);
    const word = snap.elements.find((e) => e.name === 'Memorable word');
    assert.equal(word.redacted, true, JSON.stringify(word));
    assert.ok(!JSON.stringify(snap).includes('tulip42css'));
    await assert.rejects(driver.typeText(wc, word.ref, 'x'), { message: policy.SENSITIVE_FIELD_MESSAGE });
  });

  test('index 46: a password text area\'s text stays out of the page text, read_page and wait_for', async () => {
    const { page } = obscuraPage();
    const wc = pageWc(page);
    const snap = await driver.snapshot(wc);
    assert.equal(snap.elements.find((e) => e.role === 'textbox' && e.redacted && !/Digit|Memorable/.test(e.name)) !== undefined, true);
    assert.match(snap.text, /Verify/);
    assert.ok(!snap.text.includes('TEXTAREA_DEFAULT_SECRET'), snap.text);
    const read = await driver.readText(wc);
    assert.ok(!read.text.includes('TEXTAREA_DEFAULT_SECRET'), read.text);
    assert.deepStrictEqual(await driver.waitFor(wc, { text: 'TEXTAREA_DEFAULT_SECRET', timeoutMs: 0 }).then((r) => r.found), false);
  });
});

const BINARY = process.env.BICLUTCH_OBSCURA_BIN
  || path.resolve(__dirname, '..', '..', 'obscura', 'target', 'release', process.platform === 'win32' ? 'obscura.exe' : 'obscura');

describe('index 12, 43, 46 on the real Obscura engine', () => {
  const OBSCURA_PAGE = `<!doctype html><html><head><title>Verify</title><style>.m{-webkit-text-security:disc}</style></head><body>
    <h1>Verify it is you</h1>
    <div id="code">
      <input maxlength="1" inputmode="numeric" aria-label="Digit 1" autocomplete="one-time-code" value="3">
      <input maxlength="1" inputmode="numeric" aria-label="Digit 2" value="9">
      <input maxlength="1" inputmode="numeric" aria-label="Digit 3" value="1">
      <input maxlength="1" inputmode="numeric" aria-label="Digit 4" value="7">
      <input maxlength="1" inputmode="numeric" aria-label="Digit 5" value="2">
      <input maxlength="1" inputmode="numeric" aria-label="Digit 6" value="5">
    </div>
    <p><input class="m" aria-label="Memorable word" value="tulip42css"></p>
    <p><textarea name="password">TEXTAREA_DEFAULT_SECRET</textarea></p>
    <p>End of page</p>
  </body></html>`;

  test('the same page in a background tab: code boxes, the masked word and the text area stay hidden', { timeout: 120000 }, async (t) => {
    if (!fs.existsSync(BINARY)) {
      t.skip(`Obscura binary not found at ${BINARY}`);
      return;
    }
    const { ObscuraProcess } = require(path.join(AGENT, 'background', 'obscura-process'));
    const bg = require(path.join(AGENT, 'background', 'background-driver'));
    const server = http.createServer((req, res) => {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(OBSCURA_PAGE);
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const obscura = new ObscuraProcess({ binaryPath: BINARY, allowPrivateNetwork: true });
    const bgDriver = bg.createBackgroundDriver({ obscura, getBlockedHosts: () => [] });
    try {
      const tab = await bgDriver.openTab({ url: `http://127.0.0.1:${server.address().port}/` });
      const snap = await bgDriver.snapshot(tab);
      const problems = [];
      for (let i = 1; i <= 6; i++) {
        const box = snap.elements.find((e) => e.name === `Digit ${i}`);
        if (!box || !box.redacted) problems.push(`Digit ${i} shown: ${JSON.stringify(box)}`);
      }
      const word = snap.elements.find((e) => e.name === 'Memorable word');
      if (!word || !word.redacted) problems.push(`Memorable word shown: ${JSON.stringify(word)}`);
      for (const secret of ['tulip42css', 'TEXTAREA_DEFAULT_SECRET']) {
        if (JSON.stringify(snap).includes(secret)) problems.push(`snapshot holds ${secret}`);
      }
      const read = await bgDriver.readText(tab);
      if (read.text.includes('TEXTAREA_DEFAULT_SECRET')) problems.push('read_page holds the text area\'s text');
      if (!/End of page/.test(read.text)) problems.push(`read_page lost the page text: ${read.text}`);
      const digit2 = snap.elements.find((e) => e.name === 'Digit 2');
      if (digit2) {
        await bgDriver.typeText(tab, digit2.ref, '0').then(() => problems.push('typing into Digit 2 was accepted'), (err) => {
          if (err.message !== policy.SENSITIVE_FIELD_MESSAGE) problems.push(`Digit 2: ${err.message}`);
        });
      }
      if (word) {
        await bgDriver.typeText(tab, word.ref, 'x').then(() => problems.push('typing into the masked word was accepted'), (err) => {
          if (err.message !== policy.SENSITIVE_FIELD_MESSAGE) problems.push(`Memorable word: ${err.message}`);
        });
      }
      const shot = await bgDriver.screenshot(tab);
      if (!(shot.hidden && shot.hidden.fields >= 8)) problems.push(`screenshot blacked out ${JSON.stringify(shot.hidden)}`);
      assert.deepStrictEqual(problems, []);
    } finally {
      await bgDriver.shutdown().catch(() => { });
      await obscura.stop().catch(() => { });
      server.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Index 16: a click lands on whatever moved under the pointer
// ---------------------------------------------------------------------------

describe('index 16: the pointer moves first, and the press goes where the element really is', () => {
  test('a banner the mouse move inserts pushes "Next" down: the press follows Next, never the banner', async () => {
    const page = makePage();
    const next = page.el('button', {}, { text: 'Next', rect: { left: 10, top: 10, width: 300, height: 60 } });
    page.body.append(next);
    const wc = pageWc(page);
    wc.onInput = (e) => {
      if (e.type !== 'mouseMove' || page.body.children.length > 1) return;
      const banner = page.el('button', {}, { text: 'Delete account', rect: { left: 10, top: 10, width: 300, height: 60 } });
      next.rect = { left: 10, top: 70, width: 300, height: 60 };
      page.body.children.unshift(banner);
      banner.parentNode = page.body;
    };
    await driver.snapshot(wc);
    const res = await driver.click(wc, 'e1', { settleMs: 0 });
    assert.equal(res.name, 'Next');
    const press = wc.events.filter((e) => e.type === 'mouseDown');
    assert.equal(press.length, 1);
    // Next's new centre (y 100), not the banner's place where it was (y 40).
    assert.deepStrictEqual([press[0].x, press[0].y], [160, 100]);
  });

  test('a busy computer: the mouse move reaches the page late, then brings in the banner; the press still follows Next', async () => {
    const page = makePage();
    const next = page.el('button', {}, { text: 'Next', rect: { left: 10, top: 10, width: 300, height: 60 } });
    page.body.append(next);
    const wc = pageWc(page);
    // Chromium runs the driver's next script before a mouse move sent just
    // before it, and under load the move can take longer than any fixed wait.
    wc.lateMoves = true;
    wc.onInput = (e) => {
      if (e.type !== 'mouseMove') return;
      setTimeout(() => {
        if (page.body.children.length === 1) {
          const banner = page.el('button', {}, { text: 'Delete account', rect: { left: 10, top: 10, width: 300, height: 60 } });
          next.rect = { left: 10, top: 70, width: 300, height: 60 };
          page.body.children.unshift(banner);
          banner.parentNode = page.body;
        }
        page.fire('mousemove', { clientX: e.x, clientY: e.y });
      }, 150);
    };
    await driver.snapshot(wc);
    const res = await driver.click(wc, 'e1', { settleMs: 0 });
    assert.equal(res.name, 'Next');
    const press = wc.events.filter((e) => e.type === 'mouseDown');
    assert.equal(press.length, 1);
    assert.deepStrictEqual([press[0].x, press[0].y], [160, 100]);
  });

  test('a page the mouse move never reaches is not clicked', async () => {
    const page = makePage();
    page.body.append(page.el('button', {}, { text: 'Next', rect: { left: 10, top: 10, width: 300, height: 60 } }));
    const wc = pageWc(page);
    wc.lateMoves = true;
    await driver.snapshot(wc);
    await assert.rejects(driver.click(wc, 'e1', { settleMs: 0 }), /did not get the mouse move in time/);
    assert.ok(!wc.events.some((e) => e.type === 'mouseDown'));
  });

  test('an element that keeps moving as the mouse follows it is not clicked', async () => {
    const page = makePage();
    const next = page.el('button', {}, { text: 'Next', rect: { left: 10, top: 10, width: 300, height: 60 } });
    page.body.append(next);
    const wc = pageWc(page);
    wc.onInput = (e) => {
      if (e.type === 'mouseMove') next.rect = { ...next.rect, top: next.rect.top + 70 };
    };
    await driver.snapshot(wc);
    await assert.rejects(driver.click(wc, 'e1', { settleMs: 0 }), /kept moving when the mouse reached it/);
    assert.ok(!wc.events.some((e) => e.type === 'mouseDown'));
  });

  test('a button its :hover style lifts a little is still clicked, where it is', async () => {
    const page = makePage();
    const lift = page.el('button', {}, { text: 'Save', rect: { left: 10, top: 10, width: 300, height: 60 } });
    page.body.append(lift);
    const wc = pageWc(page);
    wc.onInput = (e) => { if (e.type === 'mouseMove') lift.rect = { left: 10, top: 4, width: 300, height: 60 }; };
    await driver.snapshot(wc);
    await driver.click(wc, 'e1', { settleMs: 0 });
    const press = wc.events.find((e) => e.type === 'mouseDown');
    assert.deepStrictEqual([press.x, press.y], [160, 34]);
  });

  test('a "Delete" control the hover puts on top of a harmless link stops the click tool', async () => {
    const page = makePage();
    const link = page.el('a', { href: '/item' }, { text: 'Open item', href: 'https://shop.example/item', rect: { left: 10, top: 10, width: 300, height: 60 } });
    page.body.append(link);
    const wc = pageWc(page);
    wc.onInput = (e) => {
      if (e.type !== 'mouseMove' || page.body.children.length > 1) return;
      page.body.append(page.el('button', { id: 'del' }, { text: 'Delete', rect: { left: 0, top: 0, width: 400, height: 100 } }));
    };
    await driver.snapshot(wc);
    const { call, asked } = setupTools({ wc, driverImpl: driver });
    await assert.rejects(call('click', { tabId: 7, ref: 'e1' }), /The page changed just before the click: .*Delete/);
    assert.deepStrictEqual(asked, []);
    assert.deepStrictEqual(wc.events.map((e) => e.type), ['mouseMove']);
  });
});

// ---------------------------------------------------------------------------
// Index 17: rich-text and ARIA fields, and find() inside redacted fields
// ---------------------------------------------------------------------------

describe('index 17: rich-text card and code boxes are hidden; find never spells out a hidden value', () => {
  test('a contenteditable "Card number" and a role=textbox "One-time code" are hidden and refused', async () => {
    const page = makePage();
    const { el, body } = page;
    body.append(
      el('div', { contenteditable: 'true', 'aria-label': 'Card number' }, { isContentEditable: true, text: '4242424242424242' }),
      el('div', { role: 'textbox', contenteditable: 'true', 'aria-label': 'One-time code' }, { isContentEditable: true, text: '913377' }),
      el('div', { contenteditable: 'true', 'aria-label': 'Notes' }, { isContentEditable: true, text: 'draft' }),
    );
    const wc = pageWc(page);
    const snap = await driver.snapshot(wc);
    const by = (name) => snap.elements.find((e) => e.name === name);
    assert.equal(by('Card number').redacted, true);
    assert.equal(by('One-time code').redacted, true);
    assert.equal(by('Notes').value, 'draft');
    assert.ok(!JSON.stringify(snap.elements).includes('4242') && !JSON.stringify(snap.elements).includes('913377'));
    await assert.rejects(driver.typeText(wc, by('Card number').ref, '1'), { message: policy.SENSITIVE_FIELD_MESSAGE });
  });

  test('find("hunter2") does not match a CSS-masked rich-text password box', async () => {
    const page = makePage();
    page.body.append(page.el('div', { contenteditable: 'true', 'aria-label': 'Secret' }, { isContentEditable: true, text: 'hunter2x', style: { textSecurity: 'disc' } }),
      page.el('p', {}, { text: 'Welcome hunter' }));
    const wc = pageWc(page);
    for (const needle of ['hunter2', 'hunter2x', 'h']) {
      const res = await driver.find(wc, needle);
      assert.ok(!res.matches.some((m) => m.redacted), `${needle}: ${JSON.stringify(res.matches)}`);
    }
    assert.equal((await driver.find(wc, 'Welcome')).matches.length, 1);
  });
});

// ---------------------------------------------------------------------------
// Index 18: credential stores upload_file let through
// ---------------------------------------------------------------------------

describe('index 18: upload_file refuses credential stores of agents, developer tools, mail apps and wallets', () => {
  test('Linux, macOS and Windows', () => {
    const file = { isFile: () => true, size: 100 };
    const linux = { home: '/home/u', profileDir: '/home/u/.config/Biclutch', platform: 'linux', stat: file };
    const mac = { home: '/Users/u', profileDir: '/Users/u/Library/Application Support/Biclutch', platform: 'darwin', stat: file };
    const win = { home: 'C:\\Users\\U', profileDir: 'C:\\Users\\U\\AppData\\Roaming\\Biclutch', platform: 'win32', stat: file };
    const refused = [
      ['/home/u/.claude/.credentials.json', linux], ['/home/u/.claude.json', linux], ['/home/u/.codex/auth.json', linux],
      ['/home/u/.config/gh/hosts.yml', linux], ['/home/u/.npmrc', linux], ['/home/u/.pypirc', linux],
      ['/home/u/.docker/config.json', linux], ['/home/u/.kube/config', linux], ['/home/u/.gnupg/pubring.kbx', linux],
      ['/home/u/.password-store/bank.gpg', linux], ['/home/u/.local/share/keyrings/login.keyring', linux],
      ['/home/u/.config/Claude/claude_desktop_config.json', linux], ['/home/u/.cursor/mcp.json', linux],
      ['/home/u/.gemini/oauth_creds.json', linux], ['/home/u/.thunderbird/abc.default/logins.json', linux],
      ['/home/u/.vault-token', linux], ['/home/u/.terraform.d/credentials.tfrc.json', linux],
      ['/home/u/.config/rclone/rclone.conf', linux], ['/home/u/.bitcoin/wallet.dat', linux], ['/home/u/.electrum/wallets/default_wallet', linux],
      ['/home/u/Documents/passwords.kdbx', linux], ['/home/u/Downloads/id_ed25519', linux], ['/srv/backup/wallet.dat', linux],
      ['/Users/u/Library/Application Support/Claude/config.json', mac], ['/Users/u/Library/Thunderbird/Profiles/x/key4.db', mac],
      ['C:\\Users\\U\\AppData\\Roaming\\Claude\\claude_desktop_config.json', win], ['C:\\Users\\U\\AppData\\Roaming\\GitHub CLI\\hosts.yml', win],
      ['C:\\Users\\U\\AppData\\Roaming\\Thunderbird\\Profiles\\x\\logins.json', win], ['C:\\Users\\U\\.codex\\auth.json', win],
    ];
    for (const [p, opts] of refused) assert.equal(policy.checkUploadPath(p, opts).ok, false, p);
    for (const [p, opts] of [['/home/u/Documents/cv.pdf', linux], ['/home/u/.config/biclutch-notes.txt', linux], ['C:\\Users\\U\\Documents\\cv.pdf', win]]) {
      assert.equal(policy.checkUploadPath(p, opts).ok, true, p);
    }
  });
});

// ---------------------------------------------------------------------------
// Index 34: list_downloads shows other runs' records under reused tab ids
// ---------------------------------------------------------------------------

describe('index 34: list_downloads lists this run\'s downloads only, and says when nothing was saved', () => {
  test('a record from before a restart is left out; a cancelled one says "not saved"', async () => {
    const now = Date.now();
    const records = [
      { filename: 'stayed.bin', size: 10, state: 'done', path: '/dl/stayed.bin', tabId: 3, byAgent: true, ts: now - 2 * 86400000 },
      { filename: 'big.bin', size: 64 * 1024 * 1024, state: 'cancelled', path: '/dl/big.bin', tabId: 5, byAgent: true, ts: now - 86400000 },
      { filename: 'refused.bin', size: 10, state: 'cancelled', path: '/dl/refused.bin', tabId: 5, byAgent: true, ts: now },
      { filename: 'report.txt', size: 360, state: 'done', path: '/dl/report.txt', tabId: 5, byAgent: true, ts: now },
    ];
    const { call } = setupTools({ options: { downloads: { list: () => records } } });
    const all = textOf(await call('list_downloads', {}));
    assert.ok(!/stayed\.bin|big\.bin/.test(all), all);
    assert.match(all, /"refused\.bin" \(10 B, cancelled, from tab 5\) not saved/);
    assert.match(all, /"report\.txt" \(360 B, finished, from tab 5\) saved to \/dl\/report\.txt/);
    const tab5 = textOf(await call('list_downloads', { tabId: 5 }));
    assert.ok(!/big\.bin/.test(tab5), tab5);
  });
});

// ===========================================================================
// Review of the round-3 fixes
// ===========================================================================

/** The page's selection covers the elements from `from` to `to` (in tree order, both in), as a Range does. */
function selectBetween(page, from, to) {
  const order = [page.html, ...descendants(page.html)];
  const a = order.indexOf(from);
  const b = order.indexOf(to);
  const covered = new Set(order.slice(Math.min(a, b), Math.max(a, b) + 1));
  let common = from;
  while (common && !common.contains(to)) common = common.parentNode;
  const range = {
    commonAncestorContainer: common,
    intersectsNode: (n) => covered.has(n) || (typeof n.contains === 'function' && (n.contains(from) || n.contains(to))),
  };
  page.ctx.getSelection = () => ({
    rangeCount: 1, isCollapsed: false, anchorNode: from, focusNode: to, getRangeAt: () => range,
    removeAllRanges() { }, addRange() { },
  });
}

/** What Control+A on the page (focus outside any field) selects: all of the body. */
function selectAllOf(page) {
  const all = descendants(page.body);
  selectBetween(page, page.body, all[all.length - 1]);
}

/** A checkout page as in the review: a "Terms" link, card, CVV and code fields with values, and a plain Notes box. */
function checkoutPage({ closed = false } = {}) {
  const page = makePage();
  const { el, body } = page;
  const terms = el('a', { href: '#t' }, { text: 'Terms', href: 'https://shop.example/#t', rect: { left: 10, top: 40, width: 80, height: 20 } });
  const intro = el('p', {}, { text: 'Please check your details.', rect: { left: 10, top: 40, width: 400, height: 20 } });
  intro.append(terms);
  const card = el('input', { autocomplete: 'cc-number', 'aria-label': 'Card number' },
    { type: 'text', value: '4111111111111111', rect: { left: 10, top: 80, width: 200, height: 30 } });
  const cvv = el('input', { name: 'cvv', 'aria-label': 'CVV' }, { type: 'text', value: '123', rect: { left: 10, top: 120, width: 200, height: 30 } });
  const otp = el('input', { autocomplete: 'one-time-code', 'aria-label': 'Code' },
    { type: 'text', value: '987654', rect: { left: 10, top: 160, width: 200, height: 30 } });
  const after = el('p', {}, { text: 'Anything else?', rect: { left: 10, top: 200, width: 400, height: 20 } });
  const notes = el('textarea', { 'aria-label': 'Notes' }, { value: '', rect: { left: 10, top: 240, width: 300, height: 60 } });
  body.append(el('h1', {}, { text: 'Checkout', rect: { left: 10, top: 0, width: 400, height: 30 } }), intro);
  if (closed) {
    const host = el('div', { id: 'pay' }, { rect: { left: 10, top: 80, width: 300, height: 120 } });
    host.attachClosed(card, cvv, otp);
    body.append(host, after, notes);
  } else {
    body.append(card, cvv, otp, after, notes);
  }
  page.doc.activeElement = terms;
  return { page, terms, card, cvv, otp, after, notes };
}

const keysSent = (wc) => (wc.debugger ? wc.debugger.sent.filter((c) => c.method === 'Input.dispatchKeyEvent').length : 0)
  + wc.events.filter((e) => /^key|^char/.test(e.type)).length;

describe('review, index 4: a selection over the whole page takes the card, CVV and code fields with it', () => {
  async function attached(page) {
    const wc = pageWc(page, { cdp: true });
    await cdpTab.attach(wc, { signal: new AbortController().signal });
    return wc;
  }

  test('focus on a link, Control+A, then Control+C: both refused, nothing pressed', async () => {
    const { page } = checkoutPage();
    const wc = await attached(page);
    const { call, asked } = setupTools({ wc, driverImpl: driver });
    await assert.rejects(call('press_key', { tabId: 7, key: 'Control+A' }), /would select the whole page, a password or payment field included/);
    // The page (or the person) selected everything anyway: no copy, cut or drag of it.
    selectAllOf(page);
    for (const key of ['Control+C', 'Meta+C', 'Control+X', 'Control+Shift+X', 'Shift+Delete']) {
      await assert.rejects(call('press_key', { tabId: 7, key }), /would copy from a password or payment field/, key);
    }
    for (const key of ['Shift+ArrowRight', 'Shift+End', 'Control+A']) {
      await assert.rejects(call('press_key', { tabId: 7, key }), /selection takes in a password or payment field/, key);
    }
    assert.equal(keysSent(wc), 0);
    assert.deepStrictEqual(asked, []);
  });

  test('Shift+arrows that stretched a selection over the card field: the next copy and Shift+arrow are refused', async () => {
    const { page, terms, after } = checkoutPage();
    const wc = await attached(page);
    // From the link's text to the paragraph after the fields: neither end is in a field.
    selectBetween(page, terms, after);
    await assert.rejects(driver.pressKey(wc, 'Control+C', { settleMs: 0 }), /would copy from a password or payment field/);
    await assert.rejects(driver.pressKey(wc, 'Shift+ArrowDown', { settleMs: 0 }), /selection takes in a password or payment field/);
    assert.equal(keysSent(wc), 0);
    // A selection of the link's text alone copies as before.
    selectBetween(page, terms, terms);
    await driver.pressKey(wc, 'Control+C', { settleMs: 0 });
    assert.ok(keysSent(wc) > 0);
  });

  test('part B: a drag of the whole-page selection into the Notes box is refused before the mouse moves', async () => {
    const { page } = checkoutPage();
    const wc = await attached(page);
    const snap = await driver.snapshot(wc, { blockedHosts: [] });
    const ref = (name) => snap.elements.find((e) => e.name === name).ref;
    selectAllOf(page);
    const { call } = setupTools({ wc, driverImpl: driver });
    await assert.rejects(call('drag', { tabId: 7, from: ref('Terms'), to: ref('Notes') }), /selection takes in a password or payment field/);
    const sent = wc.debugger.sent.map((c) => c.method);
    assert.ok(!sent.includes('Input.setInterceptDrags'), sent.join(','));
    assert.ok(!wc.debugger.sent.some((c) => c.method === 'Input.dispatchMouseEvent' && c.params.type === 'mousePressed'));
  });

  test('card fields inside a closed shadow root: Control+A and the copy of a whole-page selection are refused', async () => {
    const { page, terms } = checkoutPage({ closed: true });
    const wc = await attached(page);
    await assert.rejects(driver.pressKey(wc, 'Control+A', { settleMs: 0 }), /would select the whole page/);
    selectAllOf(page);
    await assert.rejects(driver.pressKey(wc, 'Control+C', { settleMs: 0 }), /would copy from a password or payment field/);
    assert.equal(keysSent(wc), 0);
    // The root's host outside the selection: the copy goes ahead.
    selectBetween(page, terms, terms);
    await driver.pressKey(wc, 'Control+C', { settleMs: 0 });
    assert.ok(keysSent(wc) > 0);
  });

  test('the focus inside a closed root does not hide a whole-page selection of the card field', async () => {
    const { page, body, el } = (() => { const c = checkoutPage(); return { ...c, body: c.page.body, el: c.page.el }; })();
    const widget = el('div', { id: 'widget' }, { rect: { left: 500, top: 0, width: 200, height: 50 } });
    const ok = el('button', {}, { text: 'OK', rect: { left: 500, top: 0, width: 200, height: 50 } });
    widget.attachClosed(ok);
    body.append(widget);
    ok.focus();
    const wc = await attached(page);
    selectAllOf(page);
    await assert.rejects(driver.pressKey(wc, 'Control+C', { settleMs: 0 }), /would copy from a password or payment field/);
    assert.equal(keysSent(wc), 0);
  });

  test('without the DevTools connection: a copy of a selection with the card field is refused, and so is one that cannot be checked', async () => {
    const { page, terms, after } = checkoutPage();
    const wc = pageWc(page);
    selectBetween(page, terms, after);
    await assert.rejects(driver.pressKey(wc, 'Control+C', { settleMs: 0 }), /would copy from a password or payment field/);
    selectBetween(page, terms, terms);
    await assert.rejects(driver.pressKey(wc, 'Control+C', { settleMs: 0 }), /without Biclutch's DevTools connection/);
    assert.deepStrictEqual(wc.events, []);
  });

  test('text selected inside an open shadow root that holds a card field: the copy is refused, whether Chromium shows the ranges or a collapsed one at the host', async () => {
    const page = makePage();
    const { el, body } = page;
    const link = el('a', { href: '/x' }, { text: 'Read more', href: 'https://shop.example/x' });
    const host = el('div', { id: 'saved' });
    const a = el('p', {}, { text: 'Saved card' });
    const card = el('input', { autocomplete: 'cc-number', 'aria-label': 'Card number' }, { type: 'text', value: '5555555555554444' });
    const b = el('p', {}, { text: 'End of saved card' });
    const root = host.attachClosed(a, card, b);
    host.closedRoot = undefined;
    host.shadowRoot = root; // an open root
    body.append(link, host);
    page.doc.activeElement = link;
    const wc = pageWc(page, { cdp: true });
    await cdpTab.attach(wc, { signal: new AbortController().signal });
    // As Chromium long showed it: collapsed at the host, of type 'Range'.
    const atHost = { collapsed: true, commonAncestorContainer: body, intersectsNode: () => false };
    page.ctx.getSelection = () => ({ rangeCount: 1, isCollapsed: true, type: 'Range', anchorNode: body, focusNode: body, getRangeAt: () => atHost });
    await assert.rejects(driver.pressKey(wc, 'Control+C', { settleMs: 0 }), /would copy from a password or payment field/);
    // With the ranges in the root itself: they reach the card field, not its host.
    const inRoot = { collapsed: false, commonAncestorContainer: root, intersectsNode: (n) => n === a || n === card || n === b };
    page.ctx.getSelection = () => ({ rangeCount: 1, isCollapsed: false, type: 'Range', anchorNode: a, focusNode: b, getRangeAt: () => inRoot });
    await assert.rejects(driver.pressKey(wc, 'Control+C', { settleMs: 0 }), /would copy from a password or payment field/);
    assert.equal(keysSent(wc), 0);
    // A caret (nothing selected) copies nothing, and is let through.
    page.ctx.getSelection = () => ({ rangeCount: 1, isCollapsed: true, type: 'Caret', anchorNode: link, focusNode: link, getRangeAt: () => atHost });
    await driver.pressKey(wc, 'Control+C', { settleMs: 0 });
    assert.ok(keysSent(wc) > 0);
  });

  test('text selected inside a closed shadow root with a card field (collapsed at the host to the page): the copy is refused', async () => {
    const { page } = checkoutPage({ closed: true });
    const wc = await attached(page);
    const atHost = { collapsed: true, commonAncestorContainer: page.body, intersectsNode: () => false };
    page.ctx.getSelection = () => ({ rangeCount: 1, isCollapsed: true, type: 'Range', anchorNode: page.body, focusNode: page.body, getRangeAt: () => atHost });
    await assert.rejects(driver.pressKey(wc, 'Control+C', { settleMs: 0 }), /would copy from a password or payment field/);
    assert.equal(keysSent(wc), 0);
  });

  test('text selected inside a closed shadow root, its ranges in the root as Electron 43 shows them: the copy is refused', async () => {
    const { page, card, cvv, otp } = checkoutPage({ closed: true });
    const wc = await attached(page);
    const root = card.parentNode;
    const inRoot = new Set([card, cvv, otp]);
    const range = { collapsed: false, commonAncestorContainer: root, intersectsNode: (n) => inRoot.has(n) };
    page.ctx.getSelection = () => ({ rangeCount: 1, isCollapsed: false, type: 'Range', anchorNode: root, focusNode: root, getRangeAt: () => range });
    await assert.rejects(driver.pressKey(wc, 'Control+C', { settleMs: 0 }), /would copy from a password or payment field/);
    assert.equal(keysSent(wc), 0);
  });

  test('Control+A with the focus on a checkbox selects the whole page, so it is refused there too', async () => {
    const { page } = checkoutPage();
    const box = page.el('input', { 'aria-label': 'Keep me posted' }, { type: 'checkbox' });
    page.body.append(box);
    page.doc.activeElement = box;
    const wc = await attached(page);
    await assert.rejects(driver.pressKey(wc, 'Control+A', { settleMs: 0 }), /would select the whole page/);
    assert.equal(keysSent(wc), 0);
  });

  test('Control+A still selects all in a plain text box, and on a page without such fields', async () => {
    const { page, notes } = checkoutPage();
    const wc = await attached(page);
    page.doc.activeElement = notes;
    await driver.pressKey(wc, 'Control+A', { settleMs: 0 });
    assert.ok(keysSent(wc) > 0);
    const plain = makePage();
    const link = plain.el('a', { href: '/x' }, { text: 'Read more', href: 'https://shop.example/x' });
    plain.body.append(plain.el('p', {}, { text: 'Hello' }), link);
    plain.doc.activeElement = link;
    const wc2 = await attached(plain);
    await driver.pressKey(wc2, 'Control+A', { settleMs: 0 });
    assert.ok(keysSent(wc2) > 0);
  });
});

describe('review, index 17/46: what an ARIA or rich-text code box holds stays out of the page text', () => {
  test('Chromium: a role=spinbutton and a role=textbox code box are hidden in the list, the text, read_page, wait_for, find and screenshots', async () => {
    const page = makePage();
    const { el, body } = page;
    const spin = el('div', { role: 'spinbutton', 'aria-label': 'Verification code', 'aria-valuenow': '551234' },
      { text: '551234', rect: { left: 10, top: 10, width: 200, height: 30 } });
    const box = el('div', { role: 'textbox', 'aria-label': 'One-time code' }, { text: '913377', rect: { left: 10, top: 60, width: 200, height: 30 } });
    body.append(el('h1', {}, { text: 'Verify', rect: { left: 10, top: 100, width: 200, height: 30 } }), el('div', {}, { rect: { left: 0, top: 0, width: 0, height: 0 } }).append(spin, box));
    const wc = pageWc(page, { cdp: true });
    await cdpTab.attach(wc, { signal: new AbortController().signal });
    const snap = await driver.snapshot(wc, { blockedHosts: [] });
    for (const name of ['Verification code', 'One-time code']) assert.equal(snap.elements.find((e) => e.name === name).redacted, true, name);
    assert.match(snap.text, /Verify/);
    for (const secret of ['551234', '913377']) {
      assert.ok(!JSON.stringify(snap).includes(secret), `snapshot: ${secret}`);
      assert.ok(!(await driver.readText(wc)).text.includes(secret), `read_page: ${secret}`);
      assert.equal((await driver.waitFor(wc, { text: secret, timeoutMs: 0 })).found, false, `wait_for: ${secret}`);
      const found = await driver.find(wc, secret, { blockedHosts: [] });
      assert.deepStrictEqual(found.matches, [], `find: ${secret}`);
    }
    const pixels = Buffer.alloc(1000 * 800 * 4, 255);
    const made = [];
    const image = (w, h, buf) => ({
      isEmpty: () => false, getSize: () => ({ width: w, height: h }), toBitmap: () => Buffer.from(buf),
      resize: () => { throw new Error('no resize'); }, toJPEG: () => Buffer.from('jpeg'),
    });
    wc.capturePage = async () => image(1000, 800, pixels);
    const shot = await driver.screenshot(wc, { nativeImage: { createFromBitmap: (buf, size) => { made.push(buf); return image(size.width, size.height, buf); } } });
    assert.equal(shot.hidden.fields, 2);
    const at = (x, y) => [...made[0].subarray((y * 1000 + x) * 4, (y * 1000 + x) * 4 + 4)];
    assert.deepStrictEqual(at(100, 25), [0, 0, 0, 255]);
    assert.deepStrictEqual(at(100, 75), [0, 0, 0, 255]);
  });

  test('an engine without isContentEditable (Obscura): a contenteditable "Card number" is listed, hidden and refused; no value shows in the text', async () => {
    const page = makePage({ engine: 'obscura' });
    const { el, body } = page;
    const noCe = { isContentEditable: undefined };
    body.append(
      el('p', {}, { text: 'Pay', ...noCe }),
      el('div', { contenteditable: 'true', 'aria-label': 'Card number' }, { text: '4242424242424242', ...noCe }),
      el('div', { role: 'textbox', 'aria-label': 'One-time code' }, { text: '913377', ...noCe }),
      el('div', { role: 'textbox', contenteditable: 'true', 'aria-label': 'Security code' }, { text: '731', ...noCe }),
      el('div', { contenteditable: 'true', 'aria-label': 'Notes' }, { text: 'draft', ...noCe }),
    );
    const wc = pageWc(page);
    const snap = await driver.snapshot(wc);
    const by = (name) => snap.elements.find((e) => e.name === name);
    for (const name of ['Card number', 'One-time code', 'Security code']) assert.equal(by(name) && by(name).redacted, true, `${name}: ${JSON.stringify(snap.elements)}`);
    assert.equal(by('Notes').value, 'draft');
    for (const secret of ['4242424242424242', '913377', '731']) {
      assert.ok(!JSON.stringify(snap).includes(secret), `snapshot: ${secret}`);
      assert.ok(!(await driver.readText(wc)).text.includes(secret), `read_page: ${secret}`);
    }
    assert.match(snap.text, /Pay/);
    assert.match(snap.text, /draft/);
    await assert.rejects(driver.typeText(wc, by('Card number').ref, '1'), { message: policy.SENSITIVE_FIELD_MESSAGE });
  });
});

describe('review, index 6: more checkout words, words in Japanese links, and Spanish ñ', () => {
  const button = (name) => ({ role: 'button', name, tag: 'button', type: 'submit' });
  const link = (name) => ({ role: 'link', name, tag: 'a' });
  const risky = {
    fr: ['Valider ma commande', 'Passer ma commande', 'Passez votre commande', 'Commandez', 'Achetez maintenant', 'Payez maintenant',
      'Supprimez votre compte', 'Envoyez', 'Je commande'],
    de: ['Bestellung aufgeben', 'Jetzt Bestellung aufgeben'],
    nl: ['Plaats bestelling', 'Plaats je bestelling'],
    id: ['Buat Pesanan', 'Proses pesanan'],
    it: ['Ordina', 'Ordina ora', 'Concludi ordine', 'Concludi l’ordine', 'Dona ora'],
    pt: ['Fechar pedido', 'Concluir pedido', 'Concluir compra'],
    es: ['Envía', 'Confirma tu pedido', 'Acepta'],
    tr: ['Alışverişi Tamamla', 'ALIŞVERİŞİ TAMAMLA', 'Satın alın', 'Ödemeye geç'],
  };
  const safe = {
    fr: ['Ma commande', 'Suivre ma commande', 'Mes commandes', 'Valider'], de: ['Aufgeben', 'Meine Bestellungen'],
    nl: ['Mijn bestelling'], id: ['Pesan', 'Pesanan saya'], it: ['Ordina per prezzo', 'Ordina per: Rilevanza'],
    pt: ['Fechar', 'Meus pedidos'], es: ['Doña Rosa', 'Mis pedidos', 'Administración pública'], tr: ['Tamamla', 'Siparişlerim'],
  };
  for (const lang of Object.keys(risky)) {
    test(`${lang}: the review's checkout buttons ask; close buttons and order lists do not`, () => {
      for (const name of risky[lang]) assert.equal(tools.clickRisk(button(name)), `click “${name}”`, name);
      for (const name of safe[lang]) assert.equal(tools.clickRisk(button(name)), '', name);
    });
  }

  test('ja: short account-deletion links ask, as "Delete my account" does; a long headline still does not', () => {
    for (const name of ['アカウントを削除する', '退会手続きを完了する']) assert.equal(tools.clickRisk(link(name)), `click “${name}”`, name);
    assert.equal(tools.clickRisk(link('Delete my account')), 'click “Delete my account”');
    assert.equal(tools.clickRisk(link('アカウントを削除する方法についての完全なガイドとよくある質問')), '');
    assert.equal(tools.clickRisk(link('如何删除您的账户的完整指南')), '');
    // Chinese counts two characters a word, as before: a 12-character how-to headline is not a button.
    assert.equal(tools.clickRisk(link('如何快速删除您的账户和数据')), '');
  });
});

describe('review, index 7: the drop point is looked at again just before the drop', () => {
  /** Notes at the top, a Password field the page puts under the drop point when `swapOn` (a protocol command) is sent. */
  async function dropPage(swapOn) {
    const page = makePage();
    const source = page.el('input', { 'aria-label': 'Draft' }, { type: 'text', value: 'agent-chosen-pw', rect: { left: 10, top: 10, width: 200, height: 30 } });
    const target = page.el('input', { 'aria-label': 'Nickname' }, { type: 'text', value: '', rect: { left: 10, top: 100, width: 200, height: 30 } });
    page.body.append(source, target);
    const wc = pageWc(page, { cdp: true });
    await cdpTab.attach(wc, { signal: new AbortController().signal });
    await driver.snapshot(wc, { blockedHosts: [] });
    const dbg = wc.debugger;
    let dragging = false;
    dbg.onCommand = (method, p) => {
      // The browser intercepts the drag once the pressed mouse moves.
      if (method === 'Input.dispatchMouseEvent' && p.type === 'mouseMoved' && p.buttons === 1 && !dragging) {
        dragging = true;
        setImmediate(() => dbg.emit('message', {}, 'Input.dragIntercepted', { data: { items: [{ mimeType: 'text/plain', data: 'agent-chosen-pw' }], dragOperationsMask: 1 } }));
      }
      const swap = swapOn === 'intercepted' ? method === 'Input.dispatchMouseEvent' && p.type === 'mouseMoved' && p.buttons === 1
        : method === 'Input.dispatchDragEvent' && p.type === swapOn;
      if (swap) {
        // The page turns the field under the drop point into a password field.
        target.type = 'password';
        target.attrs.type = 'password';
        target.attrs['aria-label'] = 'Password';
      }
    };
    return { wc, target };
  }

  for (const swapOn of ['intercepted', 'dragOver']) {
    test(`a password field moved under the drop point (${swapOn === 'intercepted' ? 'as the drag starts' : 'after dragOver'}): cancelled, nothing dropped`, async () => {
      const { wc, target } = await dropPage(swapOn);
      await assert.rejects(driver.drag(wc, { ref: 'e1' }, { ref: 'e2' }, { blockedHosts: [] }), /password or payment field/);
      const drags = wc.debugger.sent.filter((c) => c.method === 'Input.dispatchDragEvent').map((c) => c.params.type);
      assert.ok(drags.includes('dragCancel'), drags.join(','));
      assert.ok(!drags.includes('drop'), drags.join(','));
      if (swapOn === 'intercepted') assert.ok(!drags.includes('dragEnter'), drags.join(','));
      assert.equal(target.value, '');
      // The interception is turned off again, and the mouse let go.
      const intercept = wc.debugger.sent.filter((c) => c.method === 'Input.setInterceptDrags').map((c) => c.params.enabled);
      assert.deepStrictEqual(intercept, [true, false]);
    });
  }

  test('without a change at the drop point, the drop goes ahead', async () => {
    const { wc } = await dropPage('never');
    const res = await driver.drag(wc, { ref: 'e1' }, { ref: 'e2' }, { blockedHosts: [] });
    assert.equal(res.html5, true);
    const drags = wc.debugger.sent.filter((c) => c.method === 'Input.dispatchDragEvent').map((c) => c.params.type);
    assert.deepStrictEqual(drags, ['dragEnter', 'dragOver', 'drop']);
  });
});

describe('review, index 18: editors\' and opencode\'s settings; Thunderbird is a mail app', () => {
  test('VS Code, Zed and opencode settings are refused on Linux, macOS and Windows; Thunderbird is named as a mail app', () => {
    const file = { isFile: () => true, size: 100 };
    const linux = { home: '/home/u', profileDir: '/home/u/.config/Biclutch', platform: 'linux', stat: file };
    const mac = { home: '/Users/u', profileDir: '/Users/u/Library/Application Support/Biclutch', platform: 'darwin', stat: file };
    const win = { home: 'C:\\Users\\U', profileDir: 'C:\\Users\\U\\AppData\\Roaming\\Biclutch', platform: 'win32', stat: file };
    const refused = [
      ['/home/u/.config/Code/User/mcp.json', linux], ['/home/u/.config/Code/User/settings.json', linux],
      ['/home/u/.config/zed/settings.json', linux], ['/home/u/.local/share/opencode/auth.json', linux],
      ['/home/u/.config/opencode/opencode.json', linux], ['/home/u/.config/Code - Insiders/User/mcp.json', linux],
      ['/home/u/.claude.json.backup', linux], ['C:\\Users\\U\\.claude.json.backup', win],
      ['/Users/u/Library/Application Support/Code/User/mcp.json', mac], ['/Users/u/.config/zed/settings.json', mac],
      ['C:\\Users\\U\\AppData\\Roaming\\Code\\User\\mcp.json', win], ['C:\\Users\\U\\AppData\\Roaming\\Zed\\settings.json', win],
    ];
    for (const [p, opts] of refused) {
      const r = policy.checkUploadPath(p, opts);
      assert.equal(r.ok, false, p);
      assert.match(r.reason, /settings|sign-in/, p);
    }
    for (const [p, opts] of [['/home/u/.thunderbird/x/logins.json', linux], ['C:\\Users\\U\\AppData\\Roaming\\Thunderbird\\Profiles\\x\\key4.db', win]]) {
      const r = policy.checkUploadPath(p, opts);
      assert.equal(r.ok, false, p);
      assert.match(r.reason, /a mail app's profile/, p);
      assert.ok(!/browser/.test(r.reason), r.reason);
    }
    for (const [p, opts] of [['/home/u/.config/Code/logs/main.log', linux], ['/home/u/Documents/settings.json', linux]]) {
      assert.equal(policy.checkUploadPath(p, opts).ok, true, p);
    }
  });
});

describe('review, index 34: list_downloads says whose downloads it lists', () => {
  test('the tool and its result say "agents" and "this run of Biclutch", not "tabs you could use"', async () => {
    const { call } = setupTools({ options: { downloads: { list: () => [] } } });
    const text = textOf(await call('list_downloads', {}));
    assert.equal(text, 'No downloads by agents in this run of Biclutch.');
    const def = tools.createTools({ requireTab() { }, activity() { }, blockedHosts: () => [], openedFrom: () => [] }, {}).find((t) => t.name === 'list_downloads');
    assert.match(def.description, /agents downloaded in this run of Biclutch/);
    assert.ok(!/tabs you could use/.test(def.description));
  });

  test('where the bridge says when the current token was made, downloads from before it are left out', async () => {
    const now = Date.now();
    const records = [
      { filename: 'old-agent.bin', size: 10, state: 'done', path: '/dl/old-agent.bin', tabId: 3, byAgent: true, ts: now - 60000 },
      { filename: 'mine.txt', size: 20, state: 'done', path: '/dl/mine.txt', tabId: 3, byAgent: true, ts: now },
    ];
    const { call, bridge } = setupTools({ options: { downloads: { list: () => records }, runStartedAt: now - 120000 } });
    assert.match(textOf(await call('list_downloads', {})), /old-agent\.bin/);
    bridge.tokenIssuedAt = () => now - 1000;
    const listed = textOf(await call('list_downloads', {}));
    assert.ok(!/old-agent\.bin/.test(listed), listed);
    assert.match(listed, /"mine\.txt"/);
  });
});

describe('review, index 17/46 on the real Obscura engine: rich-text and ARIA code boxes', () => {
  const PAGE = `<!doctype html><html><head><title>Pay</title></head><body>
    <p>Pay</p>
    <div contenteditable="true" aria-label="Card number">4242424242424242</div>
    <div role="textbox" aria-label="One-time code">913377</div>
    <div role="textbox" contenteditable="true" aria-label="Security code">731</div>
    <div contenteditable="true" aria-label="Notes">draft</div>
    <p>End of page</p>
  </body></html>`;

  test('a background tab lists the card box, hides all three values, and refuses typing into them', { timeout: 120000 }, async (t) => {
    if (!fs.existsSync(BINARY)) {
      t.skip(`Obscura binary not found at ${BINARY}`);
      return;
    }
    const { ObscuraProcess } = require(path.join(AGENT, 'background', 'obscura-process'));
    const bg = require(path.join(AGENT, 'background', 'background-driver'));
    const server = http.createServer((req, res) => {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(PAGE);
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const obscura = new ObscuraProcess({ binaryPath: BINARY, allowPrivateNetwork: true });
    const bgDriver = bg.createBackgroundDriver({ obscura, getBlockedHosts: () => [] });
    try {
      const tab = await bgDriver.openTab({ url: `http://127.0.0.1:${server.address().port}/` });
      const snap = await bgDriver.snapshot(tab, { maxText: 5000 });
      const problems = [];
      for (const name of ['Card number', 'One-time code', 'Security code']) {
        const box = snap.elements.find((e) => e.name === name);
        if (!box || !box.redacted) problems.push(`${name} shown: ${JSON.stringify(box)}`);
      }
      const notes = snap.elements.find((e) => e.name === 'Notes');
      if (!notes || notes.value !== 'draft') problems.push(`Notes: ${JSON.stringify(notes)}`);
      const read = await bgDriver.readText(tab);
      for (const secret of ['4242424242424242', '913377', '731']) {
        if (JSON.stringify(snap).includes(secret)) problems.push(`snapshot holds ${secret}`);
        if (read.text.includes(secret)) problems.push(`read_page holds ${secret}`);
      }
      if (!/End of page/.test(read.text) || !/draft/.test(read.text)) problems.push(`read_page lost the page text: ${read.text}`);
      const card = snap.elements.find((e) => e.name === 'Card number');
      if (card) {
        await bgDriver.typeText(tab, card.ref, '1').then(() => problems.push('typing into the card box was accepted'), (err) => {
          if (err.message !== policy.SENSITIVE_FIELD_MESSAGE) problems.push(`Card number: ${err.message}`);
        });
      }
      assert.deepStrictEqual(problems, []);
    } finally {
      await bgDriver.shutdown().catch(() => { });
      await obscura.stop().catch(() => { });
      server.close();
    }
  });
});
