'use strict';

// Approval prompts before risky agent actions, and the in-memory activity log
// (docs/agent-mode.md). The bridge runs without Electron: windows, tabs and
// the page driver are test doubles.

const { test, describe } = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('events');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('node:vm');
const { JsonStore, SETTINGS_DEFAULTS } = require('../src/main/state');
const {
  AgentBridge, APPROVAL_TIMEOUT_MS, APPROVAL_MARGIN_MS, APPROVAL_MIN_MS, ACTIVITY_LOG_CAP,
} = require('../src/main/agent/bridge');
const { CALL_TIMEOUT_MS } = require('../src/main/agent/mcp-server');
const {
  createTools, riskyWord, clickRisk, submitRisk, submitContextOp, NO_ANSWER,
} = require('../src/main/agent/tools');

const tick = () => new Promise((r) => setImmediate(r));

async function until(fn, ms = 2000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = fn();
    if (value) return value;
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 5));
  }
}

// ---------------------------------------------------------------------------
// risk detection
// ---------------------------------------------------------------------------

const button = (name, extra = {}) => ({ role: 'button', name, tag: 'button', type: 'submit', ...extra });

describe('risk detection', () => {
  test('risky words are matched whole, in any case, and sign in / up / out are not', () => {
    const cases = [
      ['Place your order', 'order'], ['BUY NOW', 'buy'], ['Pay $12.99', 'pay'], ['Proceed to checkout', 'checkout'],
      ['Check out', 'check out'], ['Check-out', 'check out'], ['Send message', 'send'], ['Delete account', 'delete'],
      ['Sign', 'sign'], ['Sign the petition', 'sign'], ['Sign up and pay', 'pay'], ['I agree', 'agree'],
      ['Search', ''], ['Next', ''], ['Sign in', ''], ['Sign-in', ''], ['Sign up', ''], ['Sign out', ''], ['Log in', ''],
      ['Sign in with Google', ''], ['Your orders', ''], ['Order history', ''], ['Track your order', ''],
      ['Posts', ''], ['Facebook', ''], ['Disagree', ''], ['Resend code', ''], ['Bookmarks', ''], ['', ''], [null, ''],
    ];
    for (const [text, want] of cases) assert.equal(riskyWord(text), want, String(text));
  });

  test('clicks that buy, pay, send, post, delete, book or agree are risky', () => {
    const risky = [
      'Place order', 'Place your order', 'Buy now', 'Purchase', 'Pay now', 'Continue to payment', 'Proceed to checkout',
      'Donate', 'Subscribe', 'Unsubscribe', 'Confirm purchase', 'Submit order', 'Send', 'Send message', 'Post',
      'Publish', 'Tweet', 'Reply', 'Share', 'Delete', 'Delete account', 'Remove from cart', 'Erase all data',
      'Transfer funds', 'Withdraw', 'Book now', 'Reserve a table', 'Sign', 'Sign document', 'Accept all', 'I agree',
    ];
    for (const name of risky) assert.equal(clickRisk(button(name)), `click “${name}”`, name);
    // Submit inputs are named by their value; short action links count too.
    assert.equal(clickRisk({ role: 'button', name: 'Place order', tag: 'input', type: 'submit' }), 'click “Place order”');
    assert.equal(clickRisk({ role: 'link', name: 'Delete', tag: 'a', type: '' }), 'click “Delete”');
    assert.equal(clickRisk({ role: 'checkbox', name: 'I agree to the terms', tag: 'input', type: 'checkbox' }),
      'click “I agree to the terms”');
    assert.equal(clickRisk({ role: 'menuitem', name: 'Remove', tag: 'div', type: '' }), 'click “Remove”');
    // A risky button on top of a harmless one takes the click.
    assert.equal(clickRisk(button('Search', { coveredBy: 'button#buy "Buy now"' })),
      'click “Search”, which may press “Buy now” on top of it');
    assert.equal(clickRisk(button('Search', { coveredBy: 'div#cookie "Cookie settings"' })), '');
  });

  test('searching, moving on and signing in are not risky', () => {
    const safe = [
      'Search', 'Next', 'Continue', 'Sign in', 'Sign up', 'Sign out', 'Log in', 'Sign in with Google', 'Add to cart',
      'Your orders', 'Order history', 'Track your order', 'Settings', 'Cancel', 'Submit', 'Close', 'Greet', '',
    ];
    for (const name of safe) assert.equal(clickRisk(button(name)), '', name);
    // Clicking into a field only focuses it.
    assert.equal(clickRisk({ role: 'textbox', name: 'Reason to delete', tag: 'input', type: 'text' }), '');
    assert.equal(clickRisk({ role: 'combobox', name: 'Payment method', tag: 'select', type: '' }), '');
    assert.equal(clickRisk({ role: 'textbox', name: 'Post a comment', tag: 'textarea', type: '' }), '');
    // Headlines and results are links with long text, not actions.
    assert.equal(clickRisk({ role: 'link', name: 'How to delete your account in five steps', tag: 'a' }), '');
    assert.equal(clickRisk(null), '');
    assert.equal(clickRisk({}), '');
  });

  test('Enter in a form with a risky submit button, or in a chat box, is risky', () => {
    const ctx = (field, submits = [], form = submits.length > 0) => ({ field, form, submits });
    const qty = { tag: 'input', type: 'text', role: 'textbox', name: 'Quantity', editable: true };
    assert.equal(submitRisk({ action: 'type', context: ctx(qty, ['Place order']) }),
      'type into “Quantity” and press Enter, which submits “Place order”');
    assert.equal(submitRisk({ action: 'press_key', key: 'Enter', context: ctx(qty, ['Place your order']) }),
      'press Enter in “Quantity”, which submits “Place your order”');
    const email = { tag: 'input', type: 'email', role: 'textbox', name: 'Email', editable: true };
    assert.equal(submitRisk({ action: 'type', context: ctx(email, ['Subscribe']) }),
      'type into “Email” and press Enter, which submits “Subscribe”');
    const chat = { tag: 'div', type: '', role: 'textbox', name: 'Message #general', editable: true };
    assert.equal(submitRisk({ action: 'press_key', key: 'Enter', context: ctx(chat) }),
      'press Enter in “Message #general”, which may send it');
    assert.equal(submitRisk({ action: 'type', context: ctx({ ...chat, name: 'Write a reply' }) }),
      'type into “Write a reply” and press Enter, which may send it');
    // Enter or Space on a focused button presses it.
    const del = { tag: 'button', type: 'submit', role: 'button', name: 'Delete account', editable: false };
    assert.equal(submitRisk({ action: 'press_key', key: 'Enter', context: ctx(del) }), 'press Enter on “Delete account”');
    assert.equal(submitRisk({ action: 'press_key', key: 'Space', context: ctx(del) }), 'press Space on “Delete account”');
  });

  test('Enter in search and sign-in forms, other keys, and unknown fields are not risky', () => {
    const ctx = (field, submits = []) => ({ field, form: submits.length > 0, submits });
    const search = { tag: 'input', type: 'search', role: 'searchbox', name: 'Search', editable: true };
    assert.equal(submitRisk({ action: 'type', context: ctx(search, ['Search']) }), '');
    const user = { tag: 'input', type: 'text', role: 'textbox', name: 'Username', editable: true };
    assert.equal(submitRisk({ action: 'type', context: ctx(user, ['Sign in']) }), '');
    assert.equal(submitRisk({ action: 'type', context: ctx(user, ['Submit']) }), '');
    // Composer words do not count in search boxes or in forms with a harmless submit button.
    assert.equal(submitRisk({ action: 'press_key', key: 'Enter', context: ctx({ ...user, name: 'Search messages' }) }), '');
    assert.equal(submitRisk({ action: 'press_key', key: 'Enter', context: ctx({ ...search, name: 'Search chat' }) }), '');
    assert.equal(submitRisk({ action: 'type', context: ctx({ ...user, name: 'Post code' }, ['Save address']) }), '');
    const del = { tag: 'button', type: 'submit', role: 'button', name: 'Delete account', editable: false };
    assert.equal(submitRisk({ action: 'press_key', key: 'Escape', context: ctx(del) }), '');
    assert.equal(submitRisk({ action: 'press_key', key: 'Space', context: ctx({ tag: 'a', role: 'link', name: 'Delete' }) }), '');
    assert.equal(submitRisk({ action: 'press_key', key: 'Enter', context: ctx({ tag: 'button', role: 'button', name: 'Search' }) }), '');
    // A ref that is gone (the action reports it) and nothing focused.
    assert.equal(submitRisk({ action: 'type', context: { gone: true, field: null, form: false, submits: [] } }), '');
    assert.equal(submitRisk({ action: 'press_key', key: 'Enter', context: { field: null, form: false, submits: [] } }), '');
  });

  test('Enter on a checkbox or radio button in a form submits it through its submit button', () => {
    const ctx = (field, submits = []) => ({ field, form: submits.length > 0, submits });
    const radio = { tag: 'input', type: 'radio', role: 'radio', name: 'Standard delivery', editable: false };
    const check = { tag: 'input', type: 'checkbox', role: 'checkbox', name: 'Gift wrap', editable: false };
    const rows = [
      // [field, key, submits, question]
      [radio, 'Enter', ['Place order'], 'press Enter on “Standard delivery”, which submits “Place order”'],
      [check, 'Enter', ['Place order'], 'press Enter on “Gift wrap”, which submits “Place order”'],
      [{ ...check, role: 'switch' }, 'Enter', ['Pay now'], 'press Enter on “Gift wrap”, which submits “Pay now”'],
      [{ ...radio, name: '' }, 'Enter', ['Place order'], 'press Enter on a radio button, which submits “Place order”'],
      [{ ...check, name: '' }, 'Enter', ['Place order'], 'press Enter on a checkbox, which submits “Place order”'],
      // Another input that is neither a text field nor a button (a range with a custom role).
      [{ tag: 'input', type: 'range', role: 'presentation', name: 'Tip', editable: false }, 'Enter', ['Pay now'],
        'press Enter on “Tip”, which submits “Pay now”'],
      // Space only ticks them; harmless submit buttons and no form ask nothing.
      [radio, 'Space', ['Place order'], ''],
      [check, 'Space', ['Place order'], ''],
      [radio, 'Enter', ['Save'], ''],
      [check, 'Enter', [], ''],
      // Their own risky name still counts first.
      [{ ...check, name: 'I agree to the terms' }, 'Space', [], 'press Space on “I agree to the terms”'],
      [{ ...check, name: 'I agree to the terms' }, 'Enter', ['Save'], 'press Enter on “I agree to the terms”'],
      [{ ...check, name: 'I agree to the terms' }, 'Enter', ['Place order'],
        'press Enter on “I agree to the terms”, which submits “Place order”'],
      // Button inputs act alone: Enter presses them, not the form's default button.
      [{ tag: 'input', type: 'button', role: 'button', name: 'Show details', editable: false }, 'Enter', ['Place order'], ''],
      [{ tag: 'button', type: 'button', role: 'button', name: 'Show details', editable: false }, 'Enter', ['Place order'], ''],
      // A div that only looks like a checkbox does not submit the form.
      [{ tag: 'div', type: '', role: 'checkbox', name: 'Gift wrap', editable: false }, 'Enter', ['Place order'], ''],
    ];
    for (const [field, key, submits, want] of rows) {
      assert.equal(submitRisk({ action: 'press_key', key, context: ctx(field, submits) }), want, `${key} on ${JSON.stringify(field)}`);
    }
    // type refuses checkboxes, so nothing is asked before it fails.
    assert.equal(submitRisk({ action: 'type', context: ctx(radio, ['Place order']) }), '');
  });

  test('when the page could not be asked, or focus is in a frame from another site, the question says so', () => {
    const unchecked = '(Biclutch could not check what that does)';
    assert.equal(submitRisk({ action: 'press_key', key: 'Enter', context: null, site: 'shop.example' }),
      `press Enter on shop.example ${unchecked}`);
    assert.equal(submitRisk({ action: 'press_key', key: 'Space', context: null, site: 'shop.example' }),
      `press Space on shop.example ${unchecked}`);
    assert.equal(submitRisk({ action: 'type', context: null, site: 'shop.example' }),
      `type into a field on shop.example and press Enter ${unchecked}`);
    assert.equal(submitRisk(), `press Enter on this page ${unchecked}`);
    const frame = { field: { tag: 'iframe', type: '', role: 'iframe', name: 'Secure payment', editable: false }, form: false, submits: [] };
    assert.equal(submitRisk({ action: 'press_key', key: 'Enter', context: frame, site: 'shop.example' }),
      `press Enter in a frame on shop.example ${unchecked}`);
    assert.equal(submitRisk({ action: 'press_key', key: 'Enter', context: { ...frame, field: { ...frame.field, tag: 'frame' } } }),
      `press Enter in a frame on this page ${unchecked}`);
    // Keys that never submit or press anything still ask nothing.
    assert.equal(submitRisk({ action: 'press_key', key: 'Tab', context: null }), '');
    assert.equal(submitRisk({ action: 'press_key', key: 'Escape', context: frame }), '');
  });
});

// ---------------------------------------------------------------------------
// submitContextOp, run as the page would run it (isolated world)
// ---------------------------------------------------------------------------

function fakeNode(localName, props = {}, attrs = {}) {
  return {
    localName,
    isConnected: true,
    isContentEditable: false,
    getAttribute: (name) => (Object.prototype.hasOwnProperty.call(attrs, name) ? attrs[name] : null),
    ...props,
  };
}

function pageContext({ refs = {}, active = null } = {}) {
  const doc = { body: fakeNode('body'), documentElement: fakeNode('html'), getElementById: () => null };
  doc.activeElement = active || doc.body;
  const ctx = { document: doc, __biclutch: { refs: new Map(Object.entries(refs)) } };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  return { ctx, doc };
}

const runOp = (ctx, ref) => JSON.parse(JSON.stringify(vm.runInContext(`(${submitContextOp.toString()})(${JSON.stringify(ref)})`, ctx)));

describe('submitContextOp', () => {
  function shopForm() {
    const form = fakeNode('form', { elements: [] });
    const qty = fakeNode('input', { type: 'text', form, labels: [{ innerText: 'Quantity' }], value: '1' });
    const place = fakeNode('button', { type: 'submit', form, innerText: 'Place order' });
    const reset = fakeNode('button', { type: 'button', form, innerText: 'Clear' });
    const image = fakeNode('input', { type: 'image', form }, { alt: 'Pay with card' });
    form.elements.push(qty, place, reset, image);
    return { form, qty, place, reset, image };
  }

  test('a field by ref: its name, role, and its form\'s submit controls', () => {
    const { qty } = shopForm();
    const { ctx } = pageContext({ refs: { e4: qty } });
    assert.deepStrictEqual(runOp(ctx, 'e4'), {
      field: { tag: 'input', type: 'text', role: 'textbox', name: 'Quantity', editable: true },
      form: true,
      submits: ['Place order', 'Pay with card'],
    });
  });

  test('the focused element when no ref is given, and nothing for the page body', () => {
    const { place } = shopForm();
    const { ctx } = pageContext({ active: place });
    const res = runOp(ctx, '');
    assert.deepStrictEqual(res.field, { tag: 'button', type: 'submit', role: 'button', name: 'Place order', editable: false });
    assert.deepStrictEqual(runOp(pageContext().ctx, ''), { field: null, form: false, submits: [] });
  });

  test('a focused radio button in an order form: Enter asks, through the form\'s submit button', () => {
    const { form } = shopForm();
    const radio = fakeNode('input', { type: 'radio', form, labels: [{ innerText: 'Standard delivery' }] });
    form.elements.unshift(radio);
    const { ctx } = pageContext({ active: radio });
    const context = runOp(ctx, '');
    assert.deepStrictEqual(context, {
      field: { tag: 'input', type: 'radio', role: 'radio', name: 'Standard delivery', editable: false },
      form: true,
      submits: ['Place order', 'Pay with card'],
    });
    assert.equal(submitRisk({ action: 'press_key', key: 'Enter', context }),
      'press Enter on “Standard delivery”, which submits “Place order”');
  });

  test('a field outside any form, and a ref that is gone', () => {
    const chat = fakeNode('div', { isContentEditable: true, closest: () => null }, { 'aria-label': 'Message #general' });
    const { ctx } = pageContext({ refs: { e2: chat, e3: fakeNode('input', { isConnected: false }) } });
    assert.deepStrictEqual(runOp(ctx, 'e2'), {
      field: { tag: 'div', type: '', role: 'textbox', name: 'Message #general', editable: true },
      form: false,
      submits: [],
    });
    assert.equal(runOp(ctx, 'e3').gone, true);
    assert.equal(runOp(ctx, 'e9').gone, true);
  });
});

// ---------------------------------------------------------------------------
// the bridge: requestApproval, approve, the log
// ---------------------------------------------------------------------------

let nextTabId = 500;

function fakeWin() {
  const win = {
    incognito: false,
    list: [],
    activeId: null,
    sent: [],
    sendChrome(channel, payload) { win.sent.push([channel, payload]); },
    layout() { },
    add(url) {
      const tab = {
        id: nextTabId++,
        url,
        pendingUrl: null,
        currentUrl() { return this.url; },
        wake() { },
        wc: { id: 0, on() { }, once() { }, getTitle: () => 'Shop', getURL: () => url },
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

function bridgeSetup(saved = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'biclutch-approvals-'));
  const file = path.join(dir, 'settings.json');
  fs.writeFileSync(file, JSON.stringify({ mode: 'agents', ...saved }));
  const settings = new JsonStore(file, SETTINGS_DEFAULTS, { fileMode: 0o600 });
  const win = fakeWin();
  const other = fakeWin();
  const wm = { windows: [win, other], focused: () => win, create() { throw new Error('no new windows in tests'); } };
  const bridge = new AgentBridge({ wm, stores: { settings }, product: { name: 'Biclutch', version: '0.0.0' } });
  // No real server: share() only needs to see one.
  bridge.server = { port: 0, stop: async () => { } };
  const tab = win.add('https://shop.example/cart');
  win.activeId = tab.id;
  assert.equal(bridge.share(tab, win), true);
  const cleanup = () => {
    for (const id of [...bridge.access.keys()]) bridge._end(id, 'mode');
    clearTimeout(bridge._busyTimer);
    fs.rmSync(dir, { recursive: true, force: true });
  };
  return { bridge, settings, win, other, tab, file, cleanup };
}

const kinds = (bridge) => bridge.log.map((e) => `${e.kind}: ${e.text}`);

describe('requestApproval', () => {
  test('the default waits well under the MCP call timeout', () => {
    assert.equal(SETTINGS_DEFAULTS.agents.confirmRisky, true);
    assert.equal(APPROVAL_TIMEOUT_MS, 45000);
    assert.ok(APPROVAL_TIMEOUT_MS <= CALL_TIMEOUT_MS - 10000);
  });

  test('Allow: the question shows for the tab\'s window, and the answer lets it through', async () => {
    const { bridge, win, other, tab, cleanup } = bridgeSetup();
    try {
      const answer = bridge.requestApproval(tab.id, 'click “Place order”');
      const pending = bridge.pendingApproval(tab.id);
      assert.equal(pending.tabId, tab.id);
      assert.equal(pending.text, 'click “Place order”');
      assert.match(pending.id, /^[0-9a-f]{24}$/);
      const st = win.lastState();
      assert.deepStrictEqual(st.pending, pending);
      assert.deepStrictEqual(st.tabs[tab.id].pending, pending);
      assert.deepStrictEqual(bridge.statePayload(win).pending, pending);
      // Another window sees the tab's state but has no question of its own.
      assert.equal(other.lastState().pending, null);
      assert.equal(bridge.statePayload().pending, null);
      // Only the chrome of the tab's window can answer, and only this question.
      assert.equal(bridge.approve(pending.id, true, other), false);
      assert.equal(bridge.approve('not-the-id', true, win), false);
      assert.equal(bridge.approve(42, true, win), false);
      assert.ok(bridge.pendingApproval(tab.id));
      assert.equal(bridge.approve(pending.id, true, win), true);
      assert.equal(await answer, true);
      assert.equal(bridge.pendingApproval(tab.id), null);
      assert.equal(win.lastState().pending, null);
      assert.equal(win.lastState().tabs[tab.id].pending, null);
      assert.equal(bridge.approve(pending.id, true, win), false, 'answered once only');
      assert.deepStrictEqual(kinds(bridge), [
        'access: You handed this tab to your agent',
        'approval: Wants to click “Place order”',
        'approval: You allowed: click “Place order”',
      ]);
    } finally {
      cleanup();
    }
  });

  test('Deny, and any answer but allow: true, says no', async () => {
    const { bridge, win, tab, cleanup } = bridgeSetup();
    try {
      const first = bridge.approval(tab.id, 'click “Delete account”');
      bridge.approve(bridge.pendingApproval(tab.id).id, false, win);
      assert.deepStrictEqual(await first, { allow: false, reason: 'denied' });
      const second = bridge.requestApproval(tab.id, 'click “Send”');
      bridge.approve(bridge.pendingApproval(tab.id).id, 'yes', win);
      assert.equal(await second, false);
      assert.deepStrictEqual(kinds(bridge).slice(-2), ['approval: Wants to click “Send”', 'denied: You said no: click “Send”']);
    } finally {
      cleanup();
    }
  });

  test('no answer in time is a no', async () => {
    const { bridge, tab, cleanup } = bridgeSetup();
    try {
      const outcome = await bridge.approval(tab.id, 'click “Pay”', { timeoutMs: 20 });
      assert.deepStrictEqual(outcome, { allow: false, reason: 'timeout' });
      assert.equal(bridge.pendingApproval(tab.id), null);
      assert.equal(kinds(bridge).at(-1), 'denied: No answer in time: click “Pay”');
    } finally {
      cleanup();
    }
  });

  test('take-back, a closed tab, a mode change and an aborted signal all end the question with a no', async () => {
    const { bridge, settings, win, tab, cleanup } = bridgeSetup();
    try {
      let asked = bridge.approval(tab.id, 'click “Post”');
      bridge.takeBack(tab, 'person');
      assert.deepStrictEqual(await asked, { allow: false, reason: 'stopped' });
      assert.equal(bridge.statePayload(win).pending, null);
      assert.deepStrictEqual(kinds(bridge).slice(-2), ['access: You took back this tab', 'denied: Cancelled: click “Post”']);

      bridge.share(tab, win);
      asked = bridge.approval(tab.id, 'click “Post”');
      bridge.onTabClosed(tab.id);
      assert.equal((await asked).allow, false);
      assert.ok(kinds(bridge).includes('access: Access ended: the tab was closed'));

      bridge.share(tab, win);
      const ac = new AbortController();
      asked = bridge.approval(tab.id, 'click “Post”', { signal: ac.signal });
      ac.abort(new Error('The click call timed out after 60 s.'));
      assert.deepStrictEqual(await asked, { allow: false, reason: 'stopped' });
      assert.deepStrictEqual(await bridge.approval(tab.id, 'click “Post”', { signal: ac.signal }), { allow: false, reason: 'stopped' });

      asked = bridge.approval(tab.id, 'click “Post”');
      settings.set({ mode: 'browse' });
      await bridge.applyMode();
      assert.equal((await asked).allow, false);
      assert.ok(kinds(bridge).includes('access: Access ended: agent mode was turned off'));
      // A tab the agent may not use is never asked about.
      assert.deepStrictEqual(await bridge.approval(tab.id, 'click “Post”'), { allow: false, reason: 'stopped' });
    } finally {
      cleanup();
    }
  });

  test('one question per tab at a time; the next one waits its turn', async () => {
    const { bridge, win, tab, cleanup } = bridgeSetup();
    try {
      const a = bridge.requestApproval(tab.id, 'click “Buy”');
      const b = bridge.requestApproval(tab.id, 'click “Send”');
      const first = bridge.pendingApproval(tab.id);
      assert.equal(first.text, 'click “Buy”');
      bridge.approve(first.id, true, win);
      assert.equal(await a, true);
      const second = bridge.pendingApproval(tab.id);
      assert.equal(second.text, 'click “Send”');
      assert.notEqual(second.id, first.id);
      assert.deepStrictEqual(win.lastState().pending, second);
      bridge.approve(second.id, false, win);
      assert.equal(await b, false);
      // A waiting question cancelled before it showed leaves no line.
      const c = bridge.requestApproval(tab.id, 'click “One”');
      const ac = new AbortController();
      const d = bridge.requestApproval(tab.id, 'click “Two”', { signal: ac.signal });
      ac.abort();
      assert.equal(await d, false);
      bridge.approve(bridge.pendingApproval(tab.id).id, true, win);
      assert.equal(await c, true);
      assert.ok(!kinds(bridge).some((line) => line.includes('Two')));
    } finally {
      cleanup();
    }
  });

  test('a call that has already waited gets a shorter question, or none when too little time is left', async (t) => {
    const { bridge, tab, cleanup } = bridgeSetup();
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000000 });
    try {
      const start = Date.now();
      // Too late to ask: "no answer" at once, never shown, and logged.
      const before = bridge.log.length;
      const late = await bridge.approval(tab.id, 'click “Pay”', { deadline: start + APPROVAL_MARGIN_MS + APPROVAL_MIN_MS - 1 });
      assert.deepStrictEqual(late, { allow: false, reason: 'timeout' });
      assert.equal(bridge.pendingApproval(tab.id), null);
      assert.deepStrictEqual(kinds(bridge).slice(before), ['denied: No time left to ask: click “Pay”']);

      // 25 s left in the call: the question ends the margin before the deadline.
      let outcome = null;
      bridge.approval(tab.id, 'click “Pay”', { deadline: start + 25000 }).then((o) => { outcome = o; });
      assert.ok(bridge.pendingApproval(tab.id));
      t.mock.timers.tick(25000 - APPROVAL_MARGIN_MS - 1);
      await tick();
      assert.equal(outcome, null);
      t.mock.timers.tick(1);
      await tick();
      assert.deepStrictEqual(outcome, { allow: false, reason: 'timeout' });

      // A whole call ahead: the usual wait.
      outcome = null;
      bridge.approval(tab.id, 'click “Pay”', { deadline: Date.now() + CALL_TIMEOUT_MS }).then((o) => { outcome = o; });
      t.mock.timers.tick(APPROVAL_TIMEOUT_MS - 1);
      await tick();
      assert.equal(outcome, null);
      t.mock.timers.tick(1);
      await tick();
      assert.deepStrictEqual(outcome, { allow: false, reason: 'timeout' });
    } finally {
      t.mock.timers.reset();
      cleanup();
    }
  });

  test('Escape pressed in the page answers no while the agent bar shows the question', async () => {
    const { bridge, win, tab, cleanup } = bridgeSetup();
    try {
      tab.wc = Object.assign(new EventEmitter(), { id: 0, getTitle: () => 'Shop', getURL: () => tab.url });
      const press = (input = {}) => {
        let prevented = false;
        tab.wc.emit('before-input-event', { preventDefault() { prevented = true; } }, { type: 'keyDown', key: 'Escape', ...input });
        return prevented;
      };
      // No question: the page keeps its Escape.
      assert.equal(press(), false);
      const asked = bridge.approval(tab.id, 'click “Place order”');
      assert.equal(tab.wc.listenerCount('before-input-event'), 1);
      // Other keys, key-up, repeats and Escape with a modifier go to the page.
      for (const input of [{ key: 'Enter' }, { key: ' ' }, { type: 'keyUp' }, { isAutoRepeat: true }, { shift: true }, { control: true }]) {
        assert.equal(press(input), false, JSON.stringify(input));
      }
      // Not while the bar doesn't show it: the tab in the background, or the page in full screen.
      win.activeId = null;
      assert.equal(press(), false);
      win.activeId = tab.id;
      win.htmlFullscreen = true;
      assert.equal(press(), false);
      win.htmlFullscreen = false;
      assert.ok(bridge.pendingApproval(tab.id));
      assert.equal(press(), true);
      assert.deepStrictEqual(await asked, { allow: false, reason: 'denied' });
      assert.equal(tab.wc.listenerCount('before-input-event'), 0);
      assert.equal(kinds(bridge).at(-1), 'denied: You said no: click “Place order”');
      // An answer from the bar, a timeout and a take-back stop listening too.
      const allowed = bridge.approval(tab.id, 'click “Send”');
      bridge.approve(bridge.pendingApproval(tab.id).id, true, win);
      assert.deepStrictEqual(await allowed, { allow: true, reason: 'allowed' });
      assert.equal(tab.wc.listenerCount('before-input-event'), 0);
      assert.deepStrictEqual(await bridge.approval(tab.id, 'click “Send”', { timeoutMs: 20 }), { allow: false, reason: 'timeout' });
      assert.equal(tab.wc.listenerCount('before-input-event'), 0);
      const taken = bridge.approval(tab.id, 'click “Send”');
      bridge.takeBack(tab, 'person');
      assert.deepStrictEqual(await taken, { allow: false, reason: 'stopped' });
      assert.equal(tab.wc.listenerCount('before-input-event'), 0);
      assert.equal(press(), false);
    } finally {
      cleanup();
    }
  });

  test('with confirmRisky off, nothing is asked', async () => {
    const { bridge, tab, cleanup } = bridgeSetup({ agents: { confirmRisky: false } });
    try {
      const before = bridge.log.length;
      assert.equal(await bridge.requestApproval(tab.id, 'click “Place order”'), true);
      assert.deepStrictEqual(await bridge.approval(tab.id, 'click “Place order”'), { allow: true, reason: 'off' });
      assert.equal(bridge.pendingApproval(tab.id), null);
      assert.equal(bridge.log.length, before);
    } finally {
      cleanup();
    }
  });

  test('connectionInfo carries confirmRisky; setConfirmRisky saves a boolean', () => {
    const { bridge, settings, file, cleanup } = bridgeSetup();
    try {
      assert.equal(bridge.connectionInfo().confirmRisky, true);
      const info = bridge.setConfirmRisky(false);
      assert.equal(info.confirmRisky, false);
      assert.equal(settings.get().agents.confirmRisky, false);
      assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).agents.confirmRisky, false);
      assert.throws(() => bridge.setConfirmRisky('no'), /true or false/);
      assert.equal(bridge.setConfirmRisky(true).confirmRisky, true);
    } finally {
      cleanup();
    }
  });
});

describe('activity log', () => {
  test('actions, access changes and answers, newest first, in memory only', async () => {
    const { bridge, win, tab, file, settings, cleanup } = bridgeSetup();
    try {
      bridge.activity(tab.id, 'Looking at   the page');
      bridge.activity(tab.id, 'Opened shop.example', 'access');
      const asked = bridge.requestApproval(tab.id, 'click “Place order”');
      bridge.approve(bridge.pendingApproval(tab.id).id, false, win);
      await asked;
      bridge.takeBack(tab, 'person');
      const log = bridge.activityLog();
      assert.deepStrictEqual(log.map((e) => [e.kind, e.text]), [
        ['access', 'You took back this tab'],
        ['denied', 'You said no: click “Place order”'],
        ['approval', 'Wants to click “Place order”'],
        ['access', 'Opened shop.example'],
        ['action', 'Looking at the page'],
        ['access', 'You handed this tab to your agent'],
      ]);
      for (const e of log) {
        // Lines about a question say what it was about (ask); the tab was taken back, so none can be taken over.
        const asked = /Place order/.test(e.text);
        assert.deepStrictEqual(Object.keys(e).sort(), asked ? ['ask', 'at', 'canTakeOver', 'kind', 'tabId', 'text'] : ['at', 'canTakeOver', 'kind', 'tabId', 'text']);
        if (asked) assert.equal(e.ask, 'risky');
        assert.equal(e.canTakeOver, false);
        assert.equal(e.tabId, tab.id);
        assert.ok(Number.isFinite(e.at));
      }
      for (let i = 1; i < log.length; i++) assert.ok(log[i - 1].at >= log[i].at);
      // A copy: changing it changes nothing.
      log[0].text = 'changed';
      assert.equal(bridge.activityLog()[0].text, 'You took back this tab');
      settings.flush();
      assert.ok(!fs.readFileSync(file, 'utf8').includes('Place order'));
    } finally {
      cleanup();
    }
  });

  test('the log is capped', () => {
    const { bridge, tab, cleanup } = bridgeSetup();
    try {
      for (let i = 0; i < ACTIVITY_LOG_CAP + 25; i++) bridge.activity(tab.id, `step ${i}`);
      const log = bridge.activityLog();
      assert.equal(log.length, ACTIVITY_LOG_CAP);
      assert.equal(log[0].text, `step ${ACTIVITY_LOG_CAP + 24}`);
    } finally {
      cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// the tools ask through the bridge (the MCP server and the assistant share them)
// ---------------------------------------------------------------------------

function toolsSetup(saved) {
  const env = bridgeSetup(saved);
  const targets = {
    e1: button('Search'),
    e2: button('Place order'),
    e3: { role: 'textbox', name: 'Quantity', tag: 'input', type: 'text', editable: true },
  };
  const calls = [];
  const driver = {
    context: null,
    async elementCenter(wc, ref) {
      calls.push(['elementCenter', ref]);
      if (!targets[ref]) throw new Error(`Element ${ref} is gone; take a new snapshot.`);
      return targets[ref];
    },
    async click(wc, ref) { calls.push(['click', ref]); return targets[ref]; },
    async typeText(wc, ref, text, opts) { calls.push(['typeText', ref, opts.submit]); return targets[ref]; },
    async pressKey(wc, key) { calls.push(['pressKey', key]); return { key }; },
    async submitContext(wc, ref) { calls.push(['submitContext', ref]); return driver.context; },
    async settle() { },
  };
  const tools = Object.fromEntries(createTools(env.bridge, driver).map((t) => [t.name, t]));
  const call = (name, args, ctx) => tools[name].handler(args, ctx);
  const pending = () => until(() => env.bridge.pendingApproval(env.tab.id));
  return { ...env, driver, calls, call, pending };
}

const resultText = (r) => r.content.map((c) => c.text).join('\n');

describe('tools ask before risky actions', () => {
  test('clicking Search needs no approval; Place order waits for Allow, then clicks', async () => {
    const { bridge, win, tab, calls, call, pending, cleanup } = toolsSetup();
    try {
      const search = await call('click', { tabId: tab.id, ref: 'e1' });
      assert.match(resultText(search), /^Clicked button "Search"/);
      assert.ok(!bridge.log.some((e) => e.kind === 'approval'));
      const placing = call('click', { tabId: tab.id, ref: 'e2' });
      const ask = await pending();
      assert.equal(ask.text, 'click “Place order”');
      assert.ok(!calls.some((c) => c[0] === 'click' && c[1] === 'e2'), 'nothing is clicked before the answer');
      bridge.approve(ask.id, true, win);
      const done = await placing;
      assert.ok(!done.isError);
      assert.match(resultText(done), /^Clicked button "Place order"/);
      assert.deepStrictEqual(calls.filter((c) => c[0] === 'click').map((c) => c[1]), ['e1', 'e2']);
      // The click is recorded after the answer, as the agent's action.
      assert.deepStrictEqual(bridge.log.slice(-3).map((e) => `${e.kind}: ${e.text}`), [
        'approval: Wants to click “Place order”', 'approval: You allowed: click “Place order”', 'action: Clicking e2',
      ]);
    } finally {
      cleanup();
    }
  });

  test('Deny returns the "said no" error and never clicks', async () => {
    const { bridge, win, tab, calls, call, pending, cleanup } = toolsSetup();
    try {
      const placing = call('click', { tabId: tab.id, ref: 'e2' });
      bridge.approve((await pending()).id, false, win);
      const res = await placing;
      assert.equal(res.isError, true);
      assert.equal(resultText(res), 'The person said no to "click “Place order”".');
      assert.ok(!calls.some((c) => c[0] === 'click'));
    } finally {
      cleanup();
    }
  });

  test('no answer in time says to ask in chat', async () => {
    const { bridge, tab, calls, call, cleanup } = toolsSetup();
    try {
      const approval = bridge.approval.bind(bridge);
      bridge.approval = (tabId, text, opts) => approval(tabId, text, { ...opts, timeoutMs: 20 });
      const res = await call('click', { tabId: tab.id, ref: 'e2' });
      assert.equal(res.isError, true);
      assert.equal(resultText(res), NO_ANSWER);
      assert.equal(NO_ANSWER, 'The person did not answer in time; ask them in chat before trying again.');
      assert.ok(!calls.some((c) => c[0] === 'click'));
    } finally {
      cleanup();
    }
  });

  test('take-back and a cancelled call while waiting fail with their reason', async () => {
    const { bridge, win, tab, calls, call, pending, cleanup } = toolsSetup();
    try {
      let placing = call('click', { tabId: tab.id, ref: 'e2' });
      await pending();
      bridge.takeBack(tab, 'person');
      await assert.rejects(placing, { message: 'The person took back this tab.' });

      bridge.share(tab, win);
      const ac = new AbortController();
      placing = call('click', { tabId: tab.id, ref: 'e2' }, { signal: ac.signal });
      await pending();
      ac.abort(new Error('The click call timed out after 60 s.'));
      await assert.rejects(placing, { message: 'The click call timed out after 60 s.' });
      assert.equal(bridge.pendingApproval(tab.id), null);
      assert.ok(!calls.some((c) => c[0] === 'click'));
    } finally {
      cleanup();
    }
  });

  test('a stale ref fails as before, without asking', async () => {
    const { bridge, tab, call, cleanup } = toolsSetup();
    try {
      await assert.rejects(call('click', { tabId: tab.id, ref: 'e99' }), { message: 'Element e99 is gone; take a new snapshot.' });
      assert.ok(!bridge.log.some((e) => e.kind === 'approval'));
    } finally {
      cleanup();
    }
  });

  test('with confirmRisky off, Place order is clicked straight away', async () => {
    const { bridge, tab, calls, call, cleanup } = toolsSetup({ agents: { confirmRisky: false } });
    try {
      const res = await call('click', { tabId: tab.id, ref: 'e2' });
      assert.match(resultText(res), /^Clicked button "Place order"/);
      assert.ok(calls.some((c) => c[0] === 'click' && c[1] === 'e2'));
      assert.ok(!bridge.log.some((e) => e.kind === 'approval'));
    } finally {
      cleanup();
    }
  });

  test('type with submit and press_key Enter ask when the form would place an order', async () => {
    const { bridge, win, tab, driver, calls, call, pending, cleanup } = toolsSetup();
    try {
      driver.context = { field: { tag: 'input', type: 'text', role: 'textbox', name: 'Quantity', editable: true }, form: true, submits: ['Place order'] };
      // Without submit, the form is not looked up.
      await call('type', { tabId: tab.id, ref: 'e3', text: '2' });
      assert.ok(!calls.some((c) => c[0] === 'submitContext'));
      const typing = call('type', { tabId: tab.id, ref: 'e3', text: '2', submit: true });
      const ask = await pending();
      assert.equal(ask.text, 'type into “Quantity” and press Enter, which submits “Place order”');
      bridge.approve(ask.id, false, win);
      assert.equal(resultText(await typing), 'The person said no to "type into “Quantity” and press Enter, which submits “Place order”".');
      assert.deepStrictEqual(calls.filter((c) => c[0] === 'typeText'), [['typeText', 'e3', false]]);
      assert.deepStrictEqual(calls.find((c) => c[0] === 'submitContext'), ['submitContext', 'e3']);

      const pressing = call('press_key', { tabId: tab.id, key: 'enter' });
      const ask2 = await pending();
      assert.equal(ask2.text, 'press Enter in “Quantity”, which submits “Place order”');
      assert.deepStrictEqual(calls.at(-1), ['submitContext', null]);
      bridge.approve(ask2.id, true, win);
      assert.equal(resultText(await pressing), `Pressed Enter\nURL: ${tab.wc.getURL()}`);

      // Other keys, and Enter in a search form, go straight through.
      const asks = bridge.log.filter((e) => e.text.startsWith('Wants to')).length;
      await call('press_key', { tabId: tab.id, key: 'Tab' });
      driver.context = { field: { tag: 'input', type: 'search', role: 'searchbox', name: 'Search', editable: true }, form: true, submits: ['Search'] };
      await call('press_key', { tabId: tab.id, key: 'Enter' });
      await call('type', { tabId: tab.id, ref: 'e3', text: 'socks', submit: true });
      assert.equal(bridge.log.filter((e) => e.text.startsWith('Wants to')).length, asks);
      assert.deepStrictEqual(calls.filter((c) => c[0] === 'pressKey').map((c) => c[1]), ['Enter', 'Tab', 'Enter']);
    } finally {
      cleanup();
    }
  });

  test('after Allow, the target is looked at again: a risky dialog now on top stops the click', async () => {
    const { bridge, win, tab, driver, calls, call, pending, cleanup } = toolsSetup();
    try {
      const placing = call('click', { tabId: tab.id, ref: 'e2' });
      const ask = await pending();
      // While the person reads the question, a dialog covers the button.
      const covered = { ...button('Place order'), coveredBy: 'button#confirm-delete "Delete account"' };
      driver.elementCenter = async (wc, ref) => { calls.push(['elementCenter', ref]); return covered; };
      bridge.approve(ask.id, true, win);
      const res = await placing;
      assert.equal(res.isError, true);
      assert.equal(resultText(res), 'The page changed while the person was being asked: “Delete account” is now on top of the '
        + 'element and would take the click. Nothing was done; take a new snapshot and try again.');
      assert.ok(!calls.some((c) => c[0] === 'click'));
      assert.equal(bridge.activityLog()[0].text, 'Stopped: the page changed after you allowed it');
    } finally {
      cleanup();
    }
  });

  test('after Allow, an unchanged target, or a harmless cover, is clicked', async () => {
    const { bridge, win, tab, driver, calls, call, pending, cleanup } = toolsSetup();
    try {
      let placing = call('click', { tabId: tab.id, ref: 'e2' });
      bridge.approve((await pending()).id, true, win);
      assert.ok(!(await placing).isError);
      assert.deepStrictEqual(calls.filter((c) => c[0] === 'elementCenter').map((c) => c[1]), ['e2', 'e2']);
      const center = driver.elementCenter;
      let n = 0;
      driver.elementCenter = async (wc, ref) => {
        n++;
        return n === 1 ? button('Place order') : { ...button('Place order'), coveredBy: 'div#toast "Saved"' };
      };
      placing = call('click', { tabId: tab.id, ref: 'e2' });
      bridge.approve((await pending()).id, true, win);
      assert.ok(!(await placing).isError);
      driver.elementCenter = center;
      assert.equal(calls.filter((c) => c[0] === 'click').length, 2);
    } finally {
      cleanup();
    }
  });

  test('after Allow, Enter is looked at again: focus that moved to something else risky stops it', async () => {
    const { bridge, win, tab, driver, calls, call, pending, cleanup } = toolsSetup();
    try {
      driver.context = { field: { tag: 'input', type: 'text', role: 'textbox', name: 'Quantity', editable: true }, form: true, submits: ['Place order'] };
      const pressing = call('press_key', { tabId: tab.id, key: 'Enter' });
      const ask = await pending();
      driver.context = { field: { tag: 'button', type: 'submit', role: 'button', name: 'Delete account', editable: false }, form: true, submits: [] };
      bridge.approve(ask.id, true, win);
      const res = await pressing;
      assert.equal(res.isError, true);
      assert.match(resultText(res), /^The page changed while the person was being asked: it would now press Enter on “Delete account”\./);
      assert.ok(!calls.some((c) => c[0] === 'pressKey'));
      // Focus that moved somewhere harmless: Enter goes ahead.
      driver.context = { field: { tag: 'input', type: 'text', role: 'textbox', name: 'Quantity', editable: true }, form: true, submits: ['Place order'] };
      const again = call('press_key', { tabId: tab.id, key: 'Enter' });
      const ask2 = await pending();
      driver.context = { field: { tag: 'input', type: 'search', role: 'searchbox', name: 'Search', editable: true }, form: true, submits: ['Search'] };
      bridge.approve(ask2.id, true, win);
      assert.ok(!(await again).isError);
      assert.deepStrictEqual(calls.filter((c) => c[0] === 'pressKey').map((c) => c[1]), ['Enter']);
    } finally {
      cleanup();
    }
  });

  test('a form lookup that fails asks anyway, naming the site', async () => {
    const { bridge, win, tab, driver, calls, call, pending, cleanup } = toolsSetup();
    try {
      driver.submitContext = async (wc, ref) => { calls.push(['submitContext', ref]); throw new Error('page busy'); };
      const pressing = call('press_key', { tabId: tab.id, key: 'Enter' });
      const ask = await pending();
      assert.equal(ask.text, 'press Enter on shop.example (Biclutch could not check what that does)');
      bridge.approve(ask.id, false, win);
      assert.equal((await pressing).isError, true);
      assert.ok(!calls.some((c) => c[0] === 'pressKey'));
    } finally {
      cleanup();
    }
  });

  test('a question with too little of the call left is not shown, and the agent hears "no answer"', async () => {
    const { bridge, tab, calls, call, cleanup } = toolsSetup();
    try {
      const res = await call('click', { tabId: tab.id, ref: 'e2' }, { deadline: Date.now() + APPROVAL_MARGIN_MS + 1000 });
      assert.equal(res.isError, true);
      assert.equal(resultText(res), NO_ANSWER);
      assert.ok(!calls.some((c) => c[0] === 'click'));
      assert.equal(bridge.activityLog()[0].text, 'No time left to ask: click “Place order”');
      // Without a deadline from the caller, the call's start plus the MCP call
      // timeout counts, so time spent waiting for the tab comes off the question.
      const seen = [];
      const approval = bridge.approval.bind(bridge);
      bridge.approval = (tabId, text, opts) => { seen.push(opts.deadline); return approval(tabId, text, { ...opts, timeoutMs: 20 }); };
      const before = Date.now();
      await call('click', { tabId: tab.id, ref: 'e2' });
      assert.ok(seen[0] >= before + CALL_TIMEOUT_MS && seen[0] <= Date.now() + CALL_TIMEOUT_MS, String(seen[0] - before));
    } finally {
      cleanup();
    }
  });

  test('open_tab and release_tab are recorded as access changes', async () => {
    const { bridge, win, tab, call, cleanup } = toolsSetup();
    try {
      // The bridge's own openTab, in a test window.
      win.tabs.create = (url) => win.add(url);
      const opened = resultText(await call('open_tab', { url: 'https://shop.example/deals' }));
      const newId = Number(opened.match(/^Opened tabId (\d+)/)[1]);
      assert.equal(bridge.access.get(newId).access, 'agent');
      assert.deepStrictEqual(bridge.activityLog()[0], {
        ...bridge.activityLog()[0], tabId: newId, kind: 'access', text: 'Opened shop.example/deals',
      });
      await call('release_tab', { tabId: tab.id });
      assert.deepStrictEqual(bridge.activityLog()[0], { ...bridge.activityLog()[0], kind: 'access', text: 'Giving the tab back' });
      assert.equal(bridge.access.has(tab.id), false);
      // Released by the agent: no second "You took back" line.
      assert.ok(!bridge.log.some((e) => e.text === 'You took back this tab'));
    } finally {
      cleanup();
    }
  });
});

test('a bridge that cannot ask the person never takes the risky action', async () => {
  const tab = { id: 7, wc: { getURL: () => 'https://shop.example/' } };
  const ac = new AbortController();
  const bridge = {
    requireTab: () => ({ tab, win: {}, signal: ac.signal }),
    activity() { },
    openedFrom: () => [],
    blockedHosts: () => [],
  };
  let clicked = false;
  const driver = {
    elementCenter: async () => button('Delete account'),
    click: async () => { clicked = true; return button('Delete account'); },
  };
  const click = createTools(bridge, driver).find((t) => t.name === 'click');
  const res = await click.handler({ tabId: 7, ref: 'e1' });
  assert.equal(res.isError, true);
  assert.match(resultText(res), /has not allowed "click “Delete account”"/);
  assert.equal(clicked, false);
  // A bridge with only the contract's requestApproval works too.
  bridge.requestApproval = async () => true;
  assert.match(resultText(await click.handler({ tabId: 7, ref: 'e1' })), /^Clicked button "Delete account"/);
  bridge.requestApproval = async () => false;
  assert.equal(resultText(await click.handler({ tabId: 7, ref: 'e1' })), 'The person said no to "click “Delete account”".');
});
