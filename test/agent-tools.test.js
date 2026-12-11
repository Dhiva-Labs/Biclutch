'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert');
const vm = require('node:vm');
const policy = require('../src/main/agent/policy');
const { createTools } = require('../src/main/agent/tools');
const { formatSnapshot, formatPageText, formatHidden, formatTabs, NO_TABS_HINT } = require('../src/main/agent/format');
const driver = require('../src/main/agent/page-driver');

const TOOL_NAMES = [
  'list_tabs', 'open_tab', 'navigate', 'snapshot', 'click', 'type', 'press_key',
  'select_option', 'scroll', 'read_page', 'wait_for', 'screenshot', 'release_tab',
  'fill_form', 'upload_file', 'click_at', 'hover', 'drag', 'find', 'handle_dialog', 'list_downloads', 'bring_to_front',
];
const DOC_KEYS = [
  'Enter', 'Tab', 'Escape', 'Backspace', 'Delete', 'ArrowUp', 'ArrowDown', 'ArrowLeft',
  'ArrowRight', 'PageUp', 'PageDown', 'Home', 'End', 'Space',
];
const TOOK_BACK = 'The person took back this tab.';

const SNAPSHOT = {
  title: 'Sign in',
  url: 'https://example.com/login',
  elements: [
    { ref: 'e1', role: 'textbox', name: 'Email', value: 'me@example.com' },
    { ref: 'e2', role: 'textbox', name: 'Password', redacted: true },
    { ref: 'e3', role: 'button', name: 'Sign in' },
  ],
  text: 'Sign in Email Password',
  truncated: false,
};

// Valid arguments for every tool that works on a tab.
const VALID = {
  navigate: { tabId: 7, url: 'https://example.com/next' },
  snapshot: { tabId: 7 },
  click: { tabId: 7, ref: 'e3' },
  type: { tabId: 7, ref: 'e1', text: 'me@example.com' },
  press_key: { tabId: 7, key: 'Enter' },
  select_option: { tabId: 7, ref: 'e5', value: 'India' },
  scroll: { tabId: 7, direction: 'down' },
  read_page: { tabId: 7 },
  wait_for: { tabId: 7, text: 'Welcome' },
  screenshot: { tabId: 7 },
  release_tab: { tabId: 7 },
};

function fakeTabWc(id, url = 'https://example.com/') {
  const wc = {
    id,
    url,
    title: 'Example',
    calls: [],
    getURL() { return wc.url; },
    getTitle() { return wc.title; },
    loadURL(u) { wc.calls.push(['loadURL', u]); wc.url = u; return Promise.resolve(); },
    reload() { wc.calls.push(['reload']); },
    // Like Electron's NavigationHistory: getEntryAtIndex is null out of bounds.
    navigationHistory: {
      entries: [url],
      index: 0,
      getActiveIndex() { return this.index; },
      getEntryAtIndex(i) {
        const entryUrl = this.entries[i];
        return entryUrl === undefined ? null : { url: entryUrl, title: '' };
      },
      goToIndex(i) {
        wc.calls.push(['goToIndex', i]);
        this.index = i;
        wc.url = this.entries[i];
      },
      goBack() { wc.calls.push(['goBack']); },
      goForward() { wc.calls.push(['goForward']); },
    },
  };
  return wc;
}

function setup({ blocked = ['lastpass.com'], accessible } = {}) {
  const log = [];
  const ac = new AbortController();
  const wc = fakeTabWc(7);
  const tab = {
    id: 7,
    wc,
    load(url) { log.push(['load', url]); wc.url = url; },
  };
  const opened = { id: 9, wc: fakeTabWc(9, 'https://example.com/') };
  const bridge = {
    blocked,
    accessible: accessible || [{ tabId: 7, title: 'Example', url: 'https://example.com/', access: 'shared' }],
    requireTab(tabId) {
      log.push(['requireTab', tabId]);
      if (tabId !== 7) throw new Error(TOOK_BACK);
      return { tab, win: { id: 1 }, signal: ac.signal };
    },
    activity(tabId, text, kind) { log.push(kind ? ['activity', tabId, text, kind] : ['activity', tabId, text]); },
    // Approval prompts: the person's answer, and what was asked.
    answer: true,
    async requestApproval(tabId, text, opts) {
      log.push(['approval', tabId, text, !!(opts && opts.signal)]);
      return this.answer;
    },
    blockedHosts() { return this.blocked; },
    listAccessible() { log.push(['listAccessible']); return this.accessible; },
    async openTab(url) { log.push(['openTab', url]); return opened; },
    takeBack(t, reason) { log.push(['takeBack', t, reason]); },
    grants: new Map([[7, 'shared'], [9, 'agent']]),
    accessOf(t) { return this.grants.get(t.id) || null; },
    popups: [],
    openedFrom(tabId, since) { log.push(['openedFrom', tabId, since]); return this.popups; },
  };
  const calls = [];
  const record = (name, result) => async (...args) => {
    const opts = args[args.length - 1];
    calls.push({ name, args, signal: opts && opts.signal });
    return typeof result === 'function' ? result(...args) : result;
  };
  // What a click would press, as driver.elementCenter reports it (not in `calls`).
  const targets = { e3: { role: 'button', name: 'Sign in', tag: 'button', type: 'submit' } };
  const fakeDriver = {
    async elementCenter(wcArg, ref) {
      log.push(['elementCenter', ref]);
      return targets[ref] || { role: 'button', name: '', tag: 'button', type: 'submit' };
    },
    snapshot: record('snapshot', SNAPSHOT),
    click: record('click', { role: 'button', name: 'Sign in', coveredBy: '' }),
    typeText: record('typeText', { role: 'textbox', name: 'Email' }),
    pressKey: record('pressKey', (wcArg, key) => ({ key })),
    selectOption: record('selectOption', { role: 'combobox', name: 'Country', label: 'India', value: 'in' }),
    scroll: record('scroll', { moved: true, container: false, scrollY: 680, atTop: false, atBottom: false }),
    readText: record('readText', { title: 'Example', url: 'https://example.com/', text: 'Hello', truncated: false }),
    waitFor: record('waitFor', { found: true, elapsedMs: 1234 }),
    screenshot: record('screenshot', { data: 'QUJD', width: 1280, height: 720 }),
    settle: record('settle', undefined),
  };
  const tools = createTools(bridge, fakeDriver);
  const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
  const call = (name, args, ctx) => byName[name].handler(args, ctx);
  return { log, ac, wc, tab, opened, bridge, calls, fakeDriver, targets, tools, byName, call };
}

const textOf = (result) => {
  assert.equal(result.content.length, 1);
  assert.equal(result.content[0].type, 'text');
  return result.content[0].text;
};

describe('tool definitions', () => {
  test('the 22 documented tools, in order, with descriptions and handlers', () => {
    const { tools } = setup();
    assert.deepStrictEqual(tools.map((t) => t.name), TOOL_NAMES);
    for (const t of tools) {
      assert.equal(typeof t.description, 'string');
      assert.ok(t.description.length > 20, t.name);
      assert.equal(typeof t.handler, 'function');
      assert.equal(typeof t.annotations, 'object');
    }
  });

  test('input schemas are closed JSON Schema objects that survive JSON', () => {
    const { tools } = setup();
    for (const t of tools) {
      const s = t.inputSchema;
      assert.equal(s.type, 'object', t.name);
      assert.equal(s.additionalProperties, false, t.name);
      assert.equal(typeof s.properties, 'object', t.name);
      assert.deepStrictEqual(JSON.parse(JSON.stringify(s)), s, t.name);
      for (const key of s.required || []) assert.ok(key in s.properties, `${t.name}.${key}`);
    }
  });

  test('required fields', () => {
    const { byName } = setup();
    const required = (name) => byName[name].inputSchema.required || [];
    assert.deepStrictEqual(byName.list_tabs.inputSchema.properties, {});
    assert.deepStrictEqual(required('list_tabs'), []);
    assert.deepStrictEqual(required('open_tab'), ['url']);
    assert.deepStrictEqual(required('navigate'), ['tabId']);
    assert.deepStrictEqual(required('click'), ['tabId', 'ref']);
    assert.deepStrictEqual(required('type'), ['tabId', 'ref', 'text']);
    assert.deepStrictEqual(required('press_key'), ['tabId', 'key']);
    assert.deepStrictEqual(required('select_option'), ['tabId', 'ref', 'value']);
    assert.deepStrictEqual(required('scroll'), ['tabId', 'direction']);
    for (const name of ['snapshot', 'read_page', 'wait_for', 'screenshot', 'release_tab']) {
      assert.deepStrictEqual(required(name), ['tabId'], name);
    }
    for (const name of TOOL_NAMES.filter((n) => n !== 'list_tabs' && n !== 'open_tab')) {
      assert.equal(byName[name].inputSchema.properties.tabId.type, 'integer', name);
    }
  });

  test('enums match the contract', () => {
    const { byName } = setup();
    // press_key takes combinations too, so its key is free text checked by the tool.
    assert.equal(byName.press_key.inputSchema.properties.key.type, 'string');
    assert.equal(byName.press_key.inputSchema.properties.key.maxLength, 40);
    for (const name of DOC_KEYS) assert.ok(byName.press_key.description.includes(name), name);
    assert.deepStrictEqual(driver.KEY_NAMES, DOC_KEYS);
    assert.deepStrictEqual(byName.navigate.inputSchema.properties.action.enum, ['back', 'forward', 'reload']);
    assert.deepStrictEqual(byName.scroll.inputSchema.properties.direction.enum, ['up', 'down']);
    assert.equal(byName.wait_for.inputSchema.properties.timeoutMs.maximum, 30000);
  });

  test('annotations: readOnlyHint and openWorldHint exactly where documented', () => {
    const { tools } = setup();
    const readOnly = tools.filter((t) => t.annotations.readOnlyHint === true).map((t) => t.name);
    const openWorld = tools.filter((t) => t.annotations.openWorldHint === true).map((t) => t.name);
    assert.deepStrictEqual(readOnly, ['list_tabs', 'snapshot', 'read_page', 'wait_for', 'screenshot', 'find', 'list_downloads']);
    assert.deepStrictEqual(openWorld, ['open_tab', 'navigate']);
  });

  test('open_tab takes an optional background boolean, false by default, and says what it does', () => {
    const { byName } = setup();
    const schema = byName.open_tab.inputSchema;
    assert.deepStrictEqual(Object.keys(schema.properties), ['url', 'background']);
    assert.deepStrictEqual(schema.required, ['url']);
    assert.equal(schema.properties.background.type, 'boolean');
    assert.equal(schema.properties.background.default, false);
    assert.ok(byName.open_tab.description.includes('Set background to true to work in a hidden local engine without opening '
      + 'a visible tab; the site\'s sign-in is copied in. Some sites (video, live chat, heavy web apps) may not work there.'));
    assert.match(byName.list_tabs.description, /background/);
    assert.match(byName.release_tab.description, /background tab is closed/);
  });
});

describe('tab access', () => {
  test('every tool except list_tabs and open_tab goes through requireTab and records activity', async () => {
    for (const [name, args] of Object.entries(VALID)) {
      const { log, call } = setup();
      await call(name, args);
      assert.deepStrictEqual(log.find((e) => e[0] === 'requireTab'), ['requireTab', 7], name);
      const activity = log.filter((e) => e[0] === 'activity');
      assert.equal(activity.length, 1, name);
      assert.equal(activity[0][1], 7, name);
      assert.ok(typeof activity[0][2] === 'string' && activity[0][2].length > 0, name);
      // Activity is recorded only after access was granted.
      assert.ok(log.indexOf(activity[0]) > log.findIndex((e) => e[0] === 'requireTab'), name);
    }
  });

  test('list_tabs and open_tab do not call requireTab', async () => {
    const { log, call } = setup();
    await call('list_tabs', {});
    await call('open_tab', { url: 'https://example.com/' });
    assert.equal(log.filter((e) => e[0] === 'requireTab').length, 0);
  });

  test('access errors from requireTab propagate unchanged, before any action', async () => {
    for (const [name, args] of Object.entries(VALID)) {
      const { log, calls, call } = setup();
      await assert.rejects(call(name, { ...args, tabId: 99 }), { message: TOOK_BACK }, name);
      assert.equal(calls.length, 0, name);
      assert.equal(log.filter((e) => e[0] !== 'requireTab').length, 0, name);
    }
  });

  test('driver calls get the tab webContents and a signal that aborts on take-back', async () => {
    const { ac, wc, calls, fakeDriver, call } = setup();
    fakeDriver.snapshot = (wcArg, { signal }) => {
      calls.push({ name: 'snapshot', wc: wcArg, signal });
      return new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    };
    const pending = call('snapshot', { tabId: 7 });
    await new Promise((r) => setImmediate(r));
    assert.equal(calls[0].wc, wc);
    assert.equal(calls[0].signal.aborted, false);
    ac.abort(new Error(TOOK_BACK));
    await assert.rejects(pending, { message: TOOK_BACK });
  });

  test('the per-call signal (timeouts) also reaches the driver', async () => {
    const { calls, call } = setup();
    const callAbort = new AbortController();
    await call('click', { tabId: 7, ref: 'e3' }, { signal: callAbort.signal });
    const signal = calls.find((c) => c.name === 'click').signal;
    assert.equal(signal.aborted, false);
    callAbort.abort(new Error('Timed out'));
    assert.equal(signal.aborted, true);
  });
});

describe('argument validation', () => {
  const cases = [
    ['list_tabs', { x: 1 }, 'Unknown argument "x". This tool takes no arguments.'],
    ['snapshot', null, 'Missing required argument "tabId".'],
    ['snapshot', undefined, 'Missing required argument "tabId".'],
    ['snapshot', [], 'Arguments must be a JSON object.'],
    ['snapshot', 'tab 7', 'Arguments must be a JSON object.'],
    ['snapshot', { tabId: '7' }, '"tabId" must be a whole number.'],
    ['snapshot', { tabId: 7.5 }, '"tabId" must be a whole number.'],
    ['snapshot', { tabId: 0 }, '"tabId" must be at least 1.'],
    ['snapshot', { tabId: null }, 'Missing required argument "tabId".'],
    ['click', { tabId: 7 }, 'Missing required argument "ref".'],
    ['click', { tabId: 7, ref: 'button' }, '"ref" must be an element ref like "e12" (or "f2:e5" inside a frame) from the latest snapshot.'],
    ['click', { tabId: 7, ref: '[e12]' }, '"ref" must be an element ref like "e12" (or "f2:e5" inside a frame) from the latest snapshot.'],
    ['click', { tabId: 7, ref: 'f:e12' }, '"ref" must be an element ref like "e12" (or "f2:e5" inside a frame) from the latest snapshot.'],
    ['click', { tabId: 7, ref: 12 }, '"ref" must be a string.'],
    ['click', { tabId: 7, ref: 'e1', selector: '#go' }, 'Unknown argument "selector". This tool takes: tabId, ref.'],
    ['type', { tabId: 7, ref: 'e1' }, 'Missing required argument "text".'],
    ['type', { tabId: 7, ref: 'e1', text: 5 }, '"text" must be a string.'],
    ['type', { tabId: 7, ref: 'e1', text: 'x', submit: 'yes' }, '"submit" must be true or false.'],
    ['type', { tabId: 7, ref: 'e1', text: 'x', clear: 0 }, '"clear" must be true or false.'],
    ['type', { tabId: 7, ref: 'e1', text: 'x'.repeat(10001) }, '"text" is too long (at most 10000 characters).'],
    ['press_key', { tabId: 7, key: 'F5' }, 'F5 is a browser shortcut (reloads the page), which agents cannot press. Use navigate {action: "reload"} instead.'],
    ['press_key', { tabId: 7, key: 'Control+T' }, 'Control+T is a browser shortcut (opens a new tab), which agents cannot press. Use open_tab instead.'],
    ['press_key', { tabId: 7, key: 'Hyper+Q' }, 'Unknown key "Hyper+Q". Give a key name (Enter, Tab, Escape, Backspace, Delete, ArrowUp, ArrowDown, ArrowLeft, ArrowRight, PageUp, PageDown, Home, End, Space, or F1 to F12), or a combination such as "Control+A", "Shift+Tab" or "Meta+Enter".'],
    ['press_key', { tabId: 7, key: 'a' }, 'A would type text. Use type to enter text; press_key takes letters, digits and symbols only with Control, Meta or Alt.'],
    ['press_key', { tabId: 7, key: 13 }, '"key" must be a string.'],
    ['select_option', { tabId: 7, ref: 'e5' }, 'Missing required argument "value".'],
    ['select_option', { tabId: 7, ref: 'e5', value: 3 }, '"value" must be a string.'],
    ['scroll', { tabId: 7, direction: 'left' }, '"direction" must be one of: up, down.'],
    ['scroll', { tabId: 7, direction: 'down', amount: 0 }, '"amount" must be between 0.1 and 10.'],
    ['scroll', { tabId: 7, direction: 'down', amount: 11 }, '"amount" must be between 0.1 and 10.'],
    ['scroll', { tabId: 7, direction: 'down', amount: '2' }, '"amount" must be a number.'],
    ['scroll', { tabId: 7, direction: 'down', amount: Infinity }, '"amount" must be a number.'],
    ['read_page', { tabId: 7, maxChars: 5 }, '"maxChars" must be between 100 and 100000.'],
    ['read_page', { tabId: 7, maxChars: 500.5 }, '"maxChars" must be a whole number.'],
    ['wait_for', { tabId: 7, timeoutMs: 60000 }, '"timeoutMs" must be between 0 and 30000.'],
    ['wait_for', { tabId: 7, timeoutMs: -1 }, '"timeoutMs" must be between 0 and 30000.'],
    ['wait_for', { tabId: 7, text: '' }, '"text" must not be empty.'],
    ['navigate', { tabId: 7 }, 'Give a url, or an action: back, forward or reload.'],
    ['navigate', { tabId: 7, url: 'https://a.example/', action: 'back' }, 'Give either url or action, not both.'],
    ['navigate', { tabId: 7, action: 'home' }, '"action" must be one of: back, forward, reload.'],
    ['navigate', { tabId: 7, url: 42 }, '"url" must be a string.'],
    ['open_tab', {}, 'Missing required argument "url".'],
    ['open_tab', { url: 'https://example.com/', tabId: 7 }, 'Unknown argument "tabId". This tool takes: url, background.'],
    ['open_tab', { url: 'https://example.com/', background: 'yes' }, '"background" must be true or false.'],
    ['release_tab', { tabId: 7, reason: 'done' }, 'Unknown argument "reason". This tool takes: tabId.'],
  ];

  for (const [name, args, message] of cases) {
    test(`${name} ${JSON.stringify(args) === undefined ? 'undefined' : JSON.stringify(args).slice(0, 60)}`, async () => {
      const { log, calls, call } = setup();
      await assert.rejects(call(name, args), { message });
      assert.equal(log.filter((e) => e[0] === 'requireTab' || e[0] === 'activity').length, 0);
      assert.equal(calls.length, 0);
    });
  }

  test('null optional arguments count as left out', async () => {
    const { wc, call } = setup();
    await call('navigate', { tabId: 7, url: null, action: 'reload' });
    assert.deepStrictEqual(wc.calls, [['reload']]);
  });

  test('press_key accepts key names in any case', async () => {
    const { calls, call } = setup();
    const text = textOf(await call('press_key', { tabId: 7, key: 'arrowdown' }));
    assert.equal(calls[0].args[1], 'ArrowDown');
    assert.match(text, /^Pressed ArrowDown\nURL: /);
  });
});

describe('URL rules', () => {
  test('navigate refuses non-http(s) URLs, credentials and blocked hosts without loading', async () => {
    const refusals = [
      ['file:///etc/passwd', 'Agents can only use http and https pages.'],
      ['javascript:alert(1)', 'Agents can only use http and https pages.'],
      ['biclutch://settings', 'Agents can only use http and https pages.'],
      ['example.com', 'That is not a valid URL.'],
      ['https://user:pw@example.com/', 'URLs with a user name or password in them are not allowed.'],
      ['https://eu.lastpass.com/vault', 'Agents are blocked on eu.lastpass.com in Settings.'],
    ];
    for (const [url, message] of refusals) {
      const { log, calls, call } = setup();
      await assert.rejects(call('navigate', { tabId: 7, url }), { message }, url);
      assert.equal(log.filter((e) => e[0] === 'load' || e[0] === 'activity').length, 0, url);
      assert.equal(calls.length, 0, url);
    }
  });

  test('blocked hosts are read from the bridge on every call', async () => {
    const { bridge, call } = setup({ blocked: [] });
    await call('navigate', { tabId: 7, url: 'https://example.com/' });
    bridge.blocked = ['example.com'];
    await assert.rejects(call('navigate', { tabId: 7, url: 'https://www.example.com/' }),
      { message: 'Agents are blocked on www.example.com in Settings.' });
  });

  test('open_tab refuses bad URLs and never opens a tab for them', async () => {
    for (const url of ['https://lastpass.com/', 'data:text/html,hi', 'https://a@example.com/']) {
      const { log, call } = setup();
      await assert.rejects(call('open_tab', { url }), { message: policy.checkAgentUrl(url, ['lastpass.com']).reason }, url);
      assert.equal(log.filter((e) => e[0] === 'openTab').length, 0, url);
    }
  });

  test('navigate fails when the tab ends up on a page agents cannot use, without echoing it', async () => {
    const { tab, wc, call } = setup();
    tab.load = (url) => { wc.url = 'https://lastpass.com/login?token=abc123'; };
    await assert.rejects(call('navigate', { tabId: 7, url: 'https://example.com/redirect' }), (err) => {
      assert.equal(err.message, 'Tab 7 ended up on a page agents cannot use, so you cannot use it. Agents are blocked on lastpass.com in Settings.');
      assert.doesNotMatch(err.message, /login|token|abc123/);
      return true;
    });
    // A reload that lands somewhere blocked is reported the same way.
    tab.load = undefined;
    wc.url = 'https://example.com/';
    wc.reload = () => { wc.url = 'file:///home/me/notes.txt'; };
    await assert.rejects(call('navigate', { tabId: 7, action: 'reload' }), {
      message: 'Tab 7 ended up on a page agents cannot use, so you cannot use it. Agents can only use http and https pages.',
    });
  });

  test('open_tab fails when the new tab is redirected to a page agents cannot use, without echoing it', async () => {
    const { opened, call } = setup();
    opened.wc.url = 'https://eu.lastpass.com/vault?token=abc123';
    opened.wc.title = 'My Vault';
    await assert.rejects(call('open_tab', { url: 'https://example.com/go' }), {
      message: 'Tab 9 was redirected to a page agents cannot use, so you cannot use it. Agents are blocked on eu.lastpass.com in Settings.',
    });
    opened.wc.url = 'file:///home/me/notes.txt';
    await assert.rejects(call('open_tab', { url: 'https://example.com/go' }), {
      message: 'Tab 9 was redirected to a page agents cannot use, so you cannot use it. Agents can only use http and https pages.',
    });
  });
});

describe('results', () => {
  test('list_tabs formats the accessible tabs', async () => {
    const { bridge, call } = setup();
    assert.equal(textOf(await call('list_tabs', {})), formatTabs(bridge.accessible));
    assert.equal(textOf(await call('list_tabs')), formatTabs(bridge.accessible));
  });

  test('list_tabs with none gives the hand-off hint', async () => {
    const { call } = setup({ accessible: [] });
    assert.equal(textOf(await call('list_tabs', {})), NO_TABS_HINT);
  });

  test('open_tab opens through the bridge, records activity on the new tab and returns its id', async () => {
    const { log, opened, calls, call } = setup();
    const text = textOf(await call('open_tab', { url: 'https://Example.com' }));
    assert.deepStrictEqual(log.find((e) => e[0] === 'openTab'), ['openTab', 'https://example.com/']);
    assert.deepStrictEqual(log.find((e) => e[0] === 'activity'), ['activity', 9, 'Opened example.com', 'access']);
    assert.equal(calls[0].name, 'settle');
    assert.equal(calls[0].args[0], opened.wc);
    assert.equal(text, 'Opened tabId 9: https://example.com/\nTitle: Example');
  });

  test('open_tab with background: false opens a normal tab, as without it', async () => {
    const { log, call } = setup();
    const text = textOf(await call('open_tab', { url: 'https://example.com/', background: false }));
    assert.deepStrictEqual(log.find((e) => e[0] === 'openTab'), ['openTab', 'https://example.com/']);
    assert.equal(text, 'Opened tabId 9: https://example.com/\nTitle: Example');
  });

  test('a requireTab target with kind "tab" and its own wc works like the plain { tab, win, signal } form', async () => {
    const { bridge, wc, tab, ac, calls, call } = setup();
    bridge.requireTab = () => ({ kind: 'tab', win: { id: 1 }, tab, wc, signal: ac.signal });
    assert.equal(textOf(await call('read_page', { tabId: 7 })), formatPageText({ title: 'Example', url: 'https://example.com/', text: 'Hello', truncated: false }));
    assert.equal(calls[0].args[0], wc);
  });

  test('navigate loads the normalized URL through the tab and waits for it', async () => {
    const { log, wc, calls, call } = setup();
    const text = textOf(await call('navigate', { tabId: 7, url: 'https://Example.com/next' }));
    assert.deepStrictEqual(log.find((e) => e[0] === 'load'), ['load', 'https://example.com/next']);
    assert.equal(calls[0].name, 'settle');
    assert.equal(calls[0].args[0], wc);
    assert.equal(calls[0].args[1], 15000);
    assert.equal(text, 'Now at https://example.com/next\nTitle: Example');
  });

  test('navigate back and forward go to the neighbouring history entry; reload reloads', async () => {
    const { wc, log, call } = setup();
    const history = wc.navigationHistory;
    await assert.rejects(call('navigate', { tabId: 7, action: 'back' }), { message: 'There is no earlier page in this tab.' });
    await assert.rejects(call('navigate', { tabId: 7, action: 'forward' }), { message: 'There is no later page in this tab.' });
    assert.equal(log.filter((e) => e[0] === 'activity').length, 0);
    history.entries = ['https://example.com/a', 'https://example.com/b', 'https://example.com/c'];
    history.index = 1;
    wc.url = history.entries[1];
    assert.equal(textOf(await call('navigate', { tabId: 7, action: 'back' })), 'Now at https://example.com/a\nTitle: Example');
    assert.equal(textOf(await call('navigate', { tabId: 7, action: 'forward' })), 'Now at https://example.com/b\nTitle: Example');
    assert.equal(textOf(await call('navigate', { tabId: 7, action: 'forward' })), 'Now at https://example.com/c\nTitle: Example');
    await assert.rejects(call('navigate', { tabId: 7, action: 'forward' }), { message: 'There is no later page in this tab.' });
    await call('navigate', { tabId: 7, action: 'reload' });
    assert.deepStrictEqual(wc.calls, [['goToIndex', 0], ['goToIndex', 1], ['goToIndex', 2], ['reload']]);
    assert.deepStrictEqual(log.filter((e) => e[0] === 'activity').map((e) => e[2]),
      ['Going back', 'Going forward', 'Going forward', 'Reloading']);
  });

  test('navigate back and forward refuse a history entry agents cannot use, without going there or echoing it', async () => {
    const cases = [
      ['back', 'biclutch://settings', 'The earlier page in this tab is one agents cannot use, so you cannot go back to it. Agents can only use http and https pages.'],
      ['back', 'file:///home/me/notes.txt', 'The earlier page in this tab is one agents cannot use, so you cannot go back to it. Agents can only use http and https pages.'],
      ['back', 'https://user:pw@example.com/', 'The earlier page in this tab is one agents cannot use, so you cannot go back to it. URLs with a user name or password in them are not allowed.'],
      ['forward', 'https://eu.lastpass.com/vault?token=abc123', 'The later page in this tab is one agents cannot use, so you cannot go forward to it. Agents are blocked on eu.lastpass.com in Settings.'],
      ['forward', 'about:blank', 'The later page in this tab is one agents cannot use, so you cannot go forward to it. Agents can only use http and https pages.'],
    ];
    for (const [action, bad, message] of cases) {
      const { wc, log, calls, call } = setup();
      const history = wc.navigationHistory;
      history.entries = action === 'back' ? [bad, 'https://example.com/'] : ['https://example.com/', bad];
      history.index = action === 'back' ? 1 : 0;
      await assert.rejects(call('navigate', { tabId: 7, action }), (err) => {
        assert.equal(err.message, message, bad);
        assert.ok(!err.message.includes('token=abc123') && !err.message.includes('/vault'), bad);
        return true;
      });
      assert.deepStrictEqual(wc.calls, [], bad);
      assert.equal(wc.url, 'https://example.com/', bad);
      assert.equal(log.filter((e) => e[0] === 'activity').length, 0, bad);
      assert.equal(calls.length, 0, bad);
    }
  });

  test('navigate back reads the blocked hosts at call time and checks only the neighbouring entry', async () => {
    const { bridge, wc, call } = setup({ blocked: [] });
    const history = wc.navigationHistory;
    history.entries = ['biclutch://settings', 'https://news.example/', 'https://example.com/'];
    history.index = 2;
    bridge.blocked = ['news.example'];
    await assert.rejects(call('navigate', { tabId: 7, action: 'back' }), /Agents are blocked on news\.example in Settings\.$/);
    bridge.blocked = [];
    // An internal page further back does not stop going back one step.
    assert.equal(textOf(await call('navigate', { tabId: 7, action: 'back' })), 'Now at https://news.example/\nTitle: Example');
    await assert.rejects(call('navigate', { tabId: 7, action: 'back' }), /^Error: The earlier page in this tab is one agents cannot use/);
    assert.deepStrictEqual(wc.calls, [['goToIndex', 1]]);
  });

  test('navigate back and forward without a usable history API say there is no such page', async () => {
    const broken = [
      undefined,
      { getActiveIndex() { throw new Error('destroyed'); }, getEntryAtIndex() { return null; } },
      { getActiveIndex() { return 1; }, getEntryAtIndex() { return { url: '', title: '' }; } },
    ];
    for (const history of broken) {
      const { wc, call } = setup();
      wc.navigationHistory = history;
      await assert.rejects(call('navigate', { tabId: 7, action: 'back' }), { message: 'There is no earlier page in this tab.' });
      await assert.rejects(call('navigate', { tabId: 7, action: 'forward' }), { message: 'There is no later page in this tab.' });
    }
  });

  test('navigate back and forward fall back to goBack and goForward when goToIndex is missing', async () => {
    const { wc, call } = setup();
    const history = wc.navigationHistory;
    history.entries = ['https://example.com/a', 'https://example.com/b', 'https://example.com/c'];
    history.index = 1;
    delete history.goToIndex;
    await call('navigate', { tabId: 7, action: 'back' });
    await call('navigate', { tabId: 7, action: 'forward' });
    assert.deepStrictEqual(wc.calls, [['goBack'], ['goForward']]);
  });

  test('snapshot returns the formatted snapshot', async () => {
    const { calls, call } = setup();
    assert.equal(textOf(await call('snapshot', { tabId: 7 })), formatSnapshot(SNAPSHOT));
    assert.ok(calls[0].signal);
  });

  test('click reports role, name and the URL afterwards', async () => {
    const { calls, fakeDriver, call } = setup();
    assert.equal(textOf(await call('click', { tabId: 7, ref: 'e3' })), 'Clicked button "Sign in"\nURL: https://example.com/');
    assert.equal(calls[0].args[1], 'e3');
    fakeDriver.click = async () => ({ role: 'link', name: '', coveredBy: 'div#cookie "Accept"' });
    const text = textOf(await call('click', { tabId: 7, ref: 'e8' }));
    assert.equal(text, 'Clicked link e8\nURL: https://example.com/\nNote: div#cookie "Accept" was on top of it, so the click may have gone there.');
  });

  test('click names the tabs the page opened while the agent clicked', async () => {
    const { bridge, log, fakeDriver, call } = setup();
    let clickedAt = 0;
    fakeDriver.click = async () => {
      log.push(['click']);
      clickedAt = Date.now();
      return { role: 'link', name: 'Docs', via: 'dom' };
    };
    bridge.popups = [12, 15];
    const before = Date.now();
    const text = textOf(await call('click', { tabId: 7, ref: 'e4' }));
    assert.equal(text, 'Clicked link "Docs"\nURL: https://example.com/'
      + '\nNote: the tab is in the background, so this was a simulated click; a few sites ignore those.'
      + '\nOpened new tab 12 in the background (you can use it).'
      + '\nOpened new tab 15 in the background (you can use it).');
    const asked = log.find((e) => e[0] === 'openedFrom');
    assert.equal(asked[1], 7);
    // The time is taken before the click, and the bridge is asked after it.
    assert.ok(asked[2] >= before && asked[2] <= clickedAt, `${before} <= ${asked[2]} <= ${clickedAt}`);
    assert.ok(log.indexOf(asked) > log.findIndex((e) => e[0] === 'click'));
  });

  test('a click that opens no tab says nothing about tabs', async () => {
    const { log, call } = setup();
    const text = textOf(await call('click', { tabId: 7, ref: 'e3' }));
    assert.ok(!/new tab/.test(text));
    assert.equal(log.filter((e) => e[0] === 'openedFrom').length, 1);
  });

  test('type passes clear and submit and reports what it did', async () => {
    const { calls, call } = setup();
    const text = textOf(await call('type', { tabId: 7, ref: 'e1', text: 'me@example.com' }));
    assert.equal(text, 'Typed 14 characters into textbox "Email"\nURL: https://example.com/');
    assert.deepStrictEqual(calls[0].args.slice(1, 3), ['e1', 'me@example.com']);
    assert.equal(calls[0].args[3].clear, true);
    assert.equal(calls[0].args[3].submit, false);
    const text2 = textOf(await call('type', { tabId: 7, ref: 'e1', text: 'x', clear: false, submit: true }));
    assert.equal(text2, 'Typed 1 character into textbox "Email" and pressed Enter\nURL: https://example.com/');
    assert.equal(calls[1].args[3].clear, false);
    assert.equal(calls[1].args[3].submit, true);
  });

  test('type passes the sensitive-field refusal through unchanged', async () => {
    const { fakeDriver, call } = setup();
    fakeDriver.typeText = async () => { throw new Error(policy.SENSITIVE_FIELD_MESSAGE); };
    await assert.rejects(call('type', { tabId: 7, ref: 'e2', text: 'hunter2' }), { message: policy.SENSITIVE_FIELD_MESSAGE });
  });

  test('driver errors such as stale refs reach the caller', async () => {
    const { fakeDriver, call } = setup();
    fakeDriver.click = async () => { throw new Error('Element e3 is gone; take a new snapshot.'); };
    await assert.rejects(call('click', { tabId: 7, ref: 'e3' }), { message: 'Element e3 is gone; take a new snapshot.' });
  });

  test('press_key, select_option and scroll results', async () => {
    const { calls, fakeDriver, call } = setup();
    assert.equal(textOf(await call('press_key', { tabId: 7, key: 'Escape' })), 'Pressed Escape\nURL: https://example.com/');
    assert.equal(textOf(await call('select_option', { tabId: 7, ref: 'e5', value: 'india' })),
      'Selected "India" in combobox "Country"');
    assert.deepStrictEqual(calls[1].args.slice(1, 3), ['e5', 'india']);
    assert.equal(textOf(await call('scroll', { tabId: 7, direction: 'down' })), 'Scrolled the page down; now 680 px from the top.');
    assert.equal(calls[2].args[2], 1);
    fakeDriver.scroll = async () => ({ moved: false, container: false, scrollY: 0, atTop: true, atBottom: false });
    assert.equal(textOf(await call('scroll', { tabId: 7, direction: 'up', amount: 2 })),
      'Could not scroll up: the page is already at the top.');
    fakeDriver.scroll = async () => ({ moved: true, container: true, scrollY: 900, atTop: false, atBottom: true });
    assert.equal(textOf(await call('scroll', { tabId: 7, direction: 'down', amount: 0.5 })),
      'Scrolled the main panel down; now 900 px from the top (at the bottom).');
  });

  test('read_page returns the formatted text and passes maxChars', async () => {
    const { calls, call } = setup();
    const text = textOf(await call('read_page', { tabId: 7 }));
    assert.equal(text, formatPageText({ title: 'Example', url: 'https://example.com/', text: 'Hello', truncated: false }));
    assert.equal(calls[0].args[1].maxChars, 20000);
    await call('read_page', { tabId: 7, maxChars: 500 });
    assert.equal(calls[1].args[1].maxChars, 500);
  });

  test('wait_for: found, not found, and a plain wait', async () => {
    const { calls, fakeDriver, call } = setup();
    assert.equal(textOf(await call('wait_for', { tabId: 7, text: 'Welcome' })), 'Found "Welcome" after 1.2 s.');
    assert.equal(calls[0].args[1].text, 'Welcome');
    assert.equal(calls[0].args[1].timeoutMs, 10000);
    fakeDriver.waitFor = async () => ({ found: false, elapsedMs: 3000 });
    await assert.rejects(call('wait_for', { tabId: 7, text: 'Welcome', timeoutMs: 3000 }),
      { message: '"Welcome" did not appear within 3 s.' });
    fakeDriver.waitFor = async (wcArg, opts) => { calls.push({ name: 'waitFor', args: [wcArg, opts] }); return { found: false, elapsedMs: 2000 }; };
    assert.equal(textOf(await call('wait_for', { tabId: 7, timeoutMs: 2000 })), 'Waited 2 s.');
    assert.equal(calls[calls.length - 1].args[1].text, undefined);
  });

  test('screenshot returns MCP image content', async () => {
    const { call } = setup();
    assert.deepStrictEqual(await call('screenshot', { tabId: 7 }),
      { content: [{ type: 'image', data: 'QUJD', mimeType: 'image/jpeg' }] });
  });

  test('release_tab hands the tab back as the agent', async () => {
    const { log, tab, call } = setup();
    const text = textOf(await call('release_tab', { tabId: 7 }));
    assert.deepStrictEqual(log.find((e) => e[0] === 'takeBack'), ['takeBack', tab, 'agent']);
    assert.deepStrictEqual(log.find((e) => e[0] === 'activity'), ['activity', 7, 'Giving the tab back', 'access']);
    assert.equal(text, 'Tab 7 is back with the person. You can no longer use it.');
  });

  test('screenshot says what it blacked out', async () => {
    const { fakeDriver, call } = setup();
    fakeDriver.screenshot = async () => ({ data: 'QUJD', width: 1280, height: 720, hidden: { fields: 2, frames: 1 } });
    assert.deepStrictEqual(await call('screenshot', { tabId: 7 }), {
      content: [
        { type: 'image', data: 'QUJD', mimeType: 'image/jpeg' },
        { type: 'text', text: formatHidden({ fields: 2, frames: 1 }) },
      ],
    });
  });

  test('type reports a date or time value it set', async () => {
    const { fakeDriver, call } = setup();
    fakeDriver.typeText = async () => ({ role: 'date', name: 'Departure', valueSet: true, value: '2026-12-24' });
    assert.equal(textOf(await call('type', { tabId: 7, ref: 'e4', text: '2026-12-24' })),
      'Set date "Departure" to "2026-12-24"\nURL: https://example.com/');
  });

  test('wait_for on a page that is still loading says so instead of "did not appear"', async () => {
    const { fakeDriver, call } = setup();
    fakeDriver.waitFor = async () => ({ found: false, loading: true, elapsedMs: 3000 });
    await assert.rejects(call('wait_for', { tabId: 7, text: 'Welcome', timeoutMs: 3000 }), {
      message: 'The page was still loading after 3 s, so "Welcome" could not be looked for. '
        + 'Call wait_for again, or reload the page with navigate {action: "reload"}.',
    });
  });
});

describe('approval prompts before risky actions', () => {
  const NOT_ASKED = (log) => !log.some((e) => e[0] === 'approval');

  test('the click, type and press_key descriptions say risky actions ask the person first', () => {
    const { byName } = setup();
    for (const name of ['click', 'type', 'press_key']) assert.match(byName[name].description, /asks the person/, name);
  });

  test('a click on a harmless element looks it up and goes ahead without asking', async () => {
    const { log, calls, call } = setup();
    assert.match(textOf(await call('click', { tabId: 7, ref: 'e3' })), /^Clicked button "Sign in"/);
    assert.deepStrictEqual(log.find((e) => e[0] === 'elementCenter'), ['elementCenter', 'e3']);
    assert.ok(NOT_ASKED(log));
    assert.equal(calls.length, 1);
  });

  test('a click on a Buy or Delete button asks first, with the call\'s signal, and clicks only on yes', async () => {
    const { log, bridge, calls, targets, call } = setup();
    targets.e9 = { role: 'button', name: 'Place your order', tag: 'button', type: 'submit' };
    const ok = await call('click', { tabId: 7, ref: 'e9' });
    assert.ok(!ok.isError);
    assert.deepStrictEqual(log.find((e) => e[0] === 'approval'), ['approval', 7, 'click “Place your order”', true]);
    // Asked before anything was recorded or clicked.
    assert.ok(log.findIndex((e) => e[0] === 'approval') < log.findIndex((e) => e[0] === 'activity'));
    assert.equal(calls.filter((c) => c.name === 'click').length, 1);
    bridge.answer = false;
    const no = await call('click', { tabId: 7, ref: 'e9' });
    assert.deepStrictEqual(no, { content: [{ type: 'text', text: 'The person said no to "click “Place your order”".' }], isError: true });
    assert.equal(calls.filter((c) => c.name === 'click').length, 1);
    assert.equal(log.filter((e) => e[0] === 'activity').length, 1, 'a refused click records no action');
  });

  test('type looks up the form only with submit, and asks when its submit button is risky', async () => {
    const { log, bridge, calls, fakeDriver, call } = setup();
    const looked = [];
    fakeDriver.submitContext = async (wcArg, ref) => {
      looked.push(ref);
      return { field: { tag: 'input', type: 'text', role: 'textbox', name: 'Email', editable: true }, form: true, submits: ['Subscribe'] };
    };
    await call('type', { tabId: 7, ref: 'e1', text: 'me@example.com' });
    assert.deepStrictEqual(looked, []);
    assert.ok(NOT_ASKED(log));
    bridge.answer = false;
    const res = await call('type', { tabId: 7, ref: 'e1', text: 'me@example.com', submit: true });
    assert.deepStrictEqual(looked, ['e1']);
    assert.equal(res.isError, true);
    assert.equal(res.content[0].text, 'The person said no to "type into “Email” and press Enter, which submits “Subscribe”".');
    assert.equal(calls.filter((c) => c.name === 'typeText').length, 1);
  });

  test('press_key looks up the focused element for Enter and Space, and where Tab put the focus', async () => {
    const { log, calls, fakeDriver, call } = setup();
    const looked = [];
    fakeDriver.submitContext = async (wcArg, ref) => {
      looked.push(ref);
      return { field: { tag: 'button', type: 'submit', role: 'button', name: 'Delete account', editable: false }, form: true, submits: [] };
    };
    await call('press_key', { tabId: 7, key: 'Escape' });
    assert.deepStrictEqual(looked, []);
    // Tab is pressed first; landing on a risky control then asks, and the
    // landing is looked at again after the yes.
    await call('press_key', { tabId: 7, key: 'Tab' });
    assert.deepStrictEqual(calls.filter((c) => c.name === 'pressKey').map((c) => c.args[1]), ['Escape', 'Tab']);
    assert.deepStrictEqual(looked, [null, null]);
    await call('press_key', { tabId: 7, key: 'Enter' });
    await call('press_key', { tabId: 7, key: 'Space' });
    // Once before the question and once after the yes, in case focus moved.
    assert.deepStrictEqual(looked, [null, null, null, null, null, null]);
    assert.deepStrictEqual(log.filter((e) => e[0] === 'approval').map((e) => e[2]), [
      'press Tab, which puts the keyboard focus on “Delete account” (Enter or Space there would press it)',
      'press Enter on “Delete account”',
      'press Space on “Delete account”',
    ]);
  });

  test('without a form lookup from the driver or the page, Enter and Space ask anyway, naming the site', async () => {
    const { log, bridge, calls, fakeDriver, call } = setup();
    // The fake webContents cannot run page code: the lookup gives nothing.
    await call('type', { tabId: 7, ref: 'e1', text: 'x', submit: true });
    await call('press_key', { tabId: 7, key: 'Enter' });
    await call('press_key', { tabId: 7, key: 'Space' });
    // A driver lookup that fails counts the same.
    fakeDriver.submitContext = async () => { throw new Error('The page did not answer.'); };
    bridge.answer = false;
    const no = await call('press_key', { tabId: 7, key: 'Enter' });
    assert.deepStrictEqual(log.filter((e) => e[0] === 'approval').map((e) => e[2]), [
      'type into a field on example.com and press Enter (Biclutch could not check what that does)',
      'press Enter on example.com (Biclutch could not check what that does)',
      'press Space on example.com (Biclutch could not check what that does)',
      'press Enter on example.com (Biclutch could not check what that does)',
    ]);
    assert.equal(no.isError, true);
    assert.deepStrictEqual(calls.filter((c) => c.name === 'pressKey').map((c) => c.args[1]), ['Enter', 'Space']);
    // Other keys still need no lookup and no question.
    await call('press_key', { tabId: 7, key: 'Escape' });
    assert.equal(log.filter((e) => e[0] === 'approval').length, 4);
    // Tab whose landing can't be checked asks after the key.
    const tab = await call('press_key', { tabId: 7, key: 'Tab' });
    assert.equal(log.filter((e) => e[0] === 'approval').at(-1)[2],
      'press Tab on example.com (Biclutch could not check where that puts the keyboard focus)');
    assert.equal(tab.isError, true);
  });

  test('focus in a frame from another site asks before Enter', async () => {
    const { log, fakeDriver, call } = setup();
    fakeDriver.submitContext = async () => ({
      field: { tag: 'iframe', type: '', role: 'iframe', name: 'Secure card payment', editable: false }, form: false, submits: [],
    });
    await call('press_key', { tabId: 7, key: 'Enter' });
    assert.deepStrictEqual(log.filter((e) => e[0] === 'approval').map((e) => e[2]),
      ['press Enter in a frame on example.com (Biclutch could not check what that does)']);
  });
});

describe('one call at a time per tab, and take-back during open_tab', () => {
  const tick = () => new Promise((r) => setImmediate(r));

  test('calls on the same tab run one after another, in order', async () => {
    const { fakeDriver, call } = setup();
    const order = [];
    let releaseFirst;
    fakeDriver.click = async (wcArg, ref) => {
      order.push(`start ${ref}`);
      if (ref === 'e3') await new Promise((r) => { releaseFirst = r; });
      order.push(`end ${ref}`);
      return { role: 'button', name: ref, coveredBy: '' };
    };
    fakeDriver.typeText = async (wcArg, ref) => {
      order.push(`type ${ref}`);
      return { role: 'textbox', name: ref };
    };
    const a = call('click', { tabId: 7, ref: 'e3' });
    const b = call('click', { tabId: 7, ref: 'e40' });
    const c = call('type', { tabId: 7, ref: 'e2', text: 'Ada' });
    await tick();
    assert.deepStrictEqual(order, ['start e3']);
    // Calls without a tab are not held up.
    await call('list_tabs', {});
    releaseFirst();
    await Promise.all([a, b, c]);
    assert.deepStrictEqual(order, ['start e3', 'end e3', 'start e40', 'end e40', 'type e2']);
  });

  test('tool sets on the same bridge (MCP server and panel) share one queue per tab', async () => {
    const { bridge, fakeDriver, call } = setup();
    const other = Object.fromEntries(createTools(bridge, fakeDriver).map((t) => [t.name, t]));
    let releaseFirst;
    let snapped = false;
    fakeDriver.click = async () => {
      await new Promise((r) => { releaseFirst = r; });
      return { role: 'button', name: 'Sign in', coveredBy: '' };
    };
    fakeDriver.snapshot = async () => { snapped = true; return SNAPSHOT; };
    const a = call('click', { tabId: 7, ref: 'e3' });
    const b = other.snapshot.handler({ tabId: 7 });
    await tick();
    assert.equal(snapped, false);
    releaseFirst();
    await Promise.all([a, b]);
    assert.equal(snapped, true);
  });

  test('a failed call frees the tab, and a queued call that is cancelled never runs', async () => {
    const { log, fakeDriver, call } = setup();
    let releaseFirst;
    fakeDriver.typeText = async () => {
      await new Promise((r) => { releaseFirst = r; });
      throw new Error('boom');
    };
    let clicked = 0;
    fakeDriver.click = async () => { clicked++; return { role: 'button', name: 'Sign in', coveredBy: '' }; };
    const first = call('type', { tabId: 7, ref: 'e2', text: 'Ada' });
    const cancel = new AbortController();
    const second = call('click', { tabId: 7, ref: 'e3' }, { signal: cancel.signal });
    await tick();
    cancel.abort(new Error('The click call timed out after 60 s.'));
    await assert.rejects(second, { message: 'The click call timed out after 60 s.' });
    assert.equal(clicked, 0);
    releaseFirst();
    await assert.rejects(first, { message: 'boom' });
    assert.match(textOf(await call('click', { tabId: 7, ref: 'e3' })), /^Clicked button "Sign in"/);
    assert.equal(clicked, 1);
    // The cancelled call never reached the tab.
    assert.equal(log.filter((e) => e[0] === 'requireTab').length, 2);
  });

  test('open_tab leaves out the page when the person took the tab back while it loaded', async () => {
    const { bridge, opened, fakeDriver, call } = setup();
    fakeDriver.settle = async () => {
      bridge.grants.delete(9);
      opened.wc.url = 'https://bank.example/accounts';
      opened.wc.title = 'Your accounts';
    };
    await assert.rejects(call('open_tab', { url: 'https://example.com/slow' }), (err) => {
      assert.equal(err.message, 'The person took back tab 9 while it loaded, so you cannot use it.');
      assert.ok(!/bank|accounts/i.test(err.message));
      return true;
    });
  });

  test('open_tab before anything loaded reports only the address it was given', async () => {
    const { opened, call } = setup();
    opened.wc.url = '';
    opened.wc.title = 'https://bank.example/accounts';
    assert.equal(textOf(await call('open_tab', { url: 'https://example.com/slow' })),
      'Opened tabId 9: https://example.com/slow\nThe page is still loading.');
  });
});

// ---------------------------------------------------------------------------
// page-driver against a fake webContents. Page code is evaluated in a vm
// context holding a small fake DOM, so the injected scripts really run.
// ---------------------------------------------------------------------------

class FakeEl {
  constructor(doc, localName, attrs = {}, props = {}) {
    this.doc = doc;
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
    this.events = [];
    Object.assign(this, props);
  }

  get id() { return this.attrs.id || ''; }
  get parentElement() { return this.parentNode; }
  get isConnected() { return this.root || (!!this.parentNode && this.parentNode.isConnected); }
  get innerText() { return [this.text, ...this.children.map((c) => c.innerText)].filter(Boolean).join(' '); }
  get textContent() { return this.innerText; }

  append(...kids) {
    for (const kid of kids) {
      kid.parentNode = this;
      this.children.push(kid);
    }
    return this;
  }

  remove() {
    this.parentNode.children.splice(this.parentNode.children.indexOf(this), 1);
    this.parentNode = null;
  }

  getAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attrs, name) ? String(this.attrs[name]) : null; }
  hasAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attrs, name); }

  matches(sel) {
    if (sel === '[inert]') return this.hasAttribute('inert');
    if (sel === 'details:not([open])') return this.localName === 'details' && !this.hasAttribute('open');
    if (sel === ':disabled') return !!this.disabled;
    if (sel === 'select, textarea, script, style') return ['select', 'textarea', 'script', 'style'].includes(this.localName);
    throw new Error(`fake DOM does not support selector ${sel}`);
  }

  closest(sel) {
    for (let n = this; n; n = n.parentNode) if (n.matches(sel)) return n;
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

  scrollIntoView(opts) { this.scrolledWith = opts; }
  querySelector() { return null; }
  querySelectorAll(sel) {
    if (sel !== 'input') throw new Error(`fake DOM does not support selector ${sel}`);
    return descendants(this).filter((n) => n.localName === 'input');
  }
  getRootNode() { return this.doc; }
  focus() { this.doc.activeElement = this; }
  select() { this.selectedAll = true; }
  dispatchEvent(event) { this.events.push(event.type); return true; }
}

function descendants(root) {
  const out = [];
  const visit = (n) => {
    for (const c of n.children) {
      out.push(c);
      visit(c);
    }
  };
  visit(root);
  return out;
}

function makePage() {
  const doc = { nodeType: 9, title: 'Sign in', activeElement: null, hitTest: null };
  const el = (tag, attrs, props) => new FakeEl(doc, tag, attrs, props);
  const html = el('html', {}, { root: true });
  const body = el('body');
  html.append(body);
  doc.documentElement = html;
  doc.body = body;
  doc.activeElement = body;
  doc.scrollingElement = { scrollHeight: 3000 };
  doc.createTreeWalker = (root, what) => {
    const list = what === 1 ? descendants(root) : [];
    let i = 0;
    return { nextNode: () => list[i++] || null };
  };
  doc.getElementById = (id) => descendants(html).find((n) => n.attrs.id === id) || null;
  doc.querySelectorAll = (sel) => {
    if (sel !== 'input[type=password]') throw new Error(`fake DOM does not support selector ${sel}`);
    return descendants(html).filter((n) => n.localName === 'input' && n.attrs.type === 'password');
  };
  doc.elementFromPoint = (x, y) => (doc.hitTest ? doc.hitTest(x, y) : null);
  doc.createRange = () => ({
    selectNodeContents(node) { this.node = node; },
    collapse(toStart) { this.collapsed = toStart ? 'start' : 'end'; },
  });

  const ctx = {
    document: doc,
    location: { href: 'https://example.com/login' },
    innerWidth: 1000,
    innerHeight: 800,
    scrollY: 0,
    getComputedStyle: (n) => ({ display: n.style.display || 'block', visibility: n.style.visibility || 'visible', overflowY: 'visible' }),
    getSelection: () => ({ removeAllRanges() {}, addRange(r) { doc.selectedRange = r; } }),
    Event: class { constructor(type, init) { this.type = type; this.bubbles = !!(init && init.bubbles); } },
  };
  ctx.window = ctx;
  ctx.scrollBy = ({ top }) => { ctx.scrollY = Math.max(0, Math.min(3000 - 800, ctx.scrollY + top)); };
  vm.createContext(ctx);
  return { doc, el, html, body, ctx };
}

function fakeWc(ctx, extra = {}) {
  const wc = {
    id: 7,
    zoom: 1,
    loading: false,
    destroyed: false,
    worlds: [],
    events: [],
    inserted: [],
    deleted: 0,
    isDestroyed: () => wc.destroyed,
    isLoading: () => wc.loading,
    getZoomFactor: () => wc.zoom,
    getURL: () => 'https://example.com/login',
    getTitle: () => 'Sign in',
    executeJavaScriptInIsolatedWorld(world, sources) {
      wc.worlds.push(world);
      assert.equal(sources.length, 1);
      return Promise.resolve(vm.runInContext(sources[0].code, ctx));
    },
    executeJavaScript() { throw new Error('page code must not run in the main world'); },
    sendInputEvent(event) {
      wc.events.push(event);
      if (wc.onInput) wc.onInput(event);
    },
    async insertText(text) { wc.inserted.push(text); },
    delete() { wc.deleted++; },
    ...extra,
  };
  return wc;
}

const plain = (value) => JSON.parse(JSON.stringify(value));

/**
 * Gives `wc` a DevTools connection that finds no closed shadow roots on the
 * page (screenshots need the connection to look for them).
 */
async function withCdp(wc) {
  const { EventEmitter } = require('node:events');
  const cdpTab = require('../src/main/agent/cdp-tab');
  const dbg = new EventEmitter();
  let on = false;
  dbg.attach = () => { on = true; };
  dbg.detach = () => { on = false; };
  dbg.isAttached = () => on;
  dbg.sendCommand = async (method) => (method === 'DOM.getDocument'
    ? { root: { nodeId: 1, backendNodeId: 1, nodeType: 9, children: [{ nodeId: 2, backendNodeId: 2, nodeType: 1, children: [] }] } }
    : {});
  wc.debugger = dbg;
  await cdpTab.attach(wc, { signal: new AbortController().signal });
  return wc;
}

function loginPage() {
  const page = makePage();
  const { el, body } = page;
  const emailLabel = el('label', {}, { text: 'Email' });
  const nodes = {
    heading: el('h1', {}, { text: 'Welcome back' }),
    help: el('a', { href: '/help' }, { text: 'Help', href: 'https://example.com/help' }),
    emailLabel,
    email: el('input', { id: 'email', type: 'email', autocomplete: 'username' }, { type: 'email', value: 'me@example.com', labels: [emailLabel] }),
    password: el('input', { type: 'password', placeholder: 'Password' }, { type: 'password', value: 'hunter2' }),
    card: el('input', { 'aria-label': 'Card number', autocomplete: 'section-pay billing cc-number' }, { type: 'text', value: '4111111111111111' }),
    otp: el('input', { 'aria-label': 'Code', autocomplete: 'one-time-code' }, { type: 'text', value: '123456' }),
    csrf: el('input', { type: 'hidden' }, { type: 'hidden', value: 'csrf-token' }),
    submit: el('button', {}, { text: 'Sign in', type: 'submit' }),
    hidden: el('div', { role: 'button' }, { text: 'Hidden', style: { display: 'none' } }),
    invisible: el('button', {}, { text: 'Invisible', style: { visibility: 'hidden' } }),
    zero: el('button', {}, { text: 'Zero', rect: { left: 0, top: 0, width: 0, height: 0 } }),
    details: el('details'),
    summary: el('summary', {}, { text: 'More options' }),
    inDetails: el('button', {}, { text: 'Inside details' }),
    remember: el('input', { 'aria-label': 'Remember me' }, { type: 'checkbox', checked: true }),
    country: el('select', { 'aria-label': 'Country' }, { multiple: false, size: 0, selectedOptions: [{ label: 'India', text: 'India' }] }),
    notes: el('div', { contenteditable: 'true', 'aria-label': 'Notes' }, { isContentEditable: true, text: 'draft' }),
    disabled: el('button', {}, { text: 'Disabled', disabled: true }),
    inertBox: el('div', { inert: '' }),
    inertButton: el('button', {}, { text: 'Inert' }),
    tab: el('div', { role: 'tab', 'aria-selected': 'true' }, { text: 'Profile' }),
  };
  nodes.details.append(nodes.summary, nodes.inDetails);
  nodes.notes.append(el('span', {}, { isContentEditable: true, text: '' }));
  nodes.inertBox.append(nodes.inertButton);
  body.append(...[
    'heading', 'help', 'emailLabel', 'email', 'password', 'card', 'otp', 'csrf', 'submit', 'hidden', 'invisible',
    'zero', 'details', 'remember', 'country', 'notes', 'disabled', 'inertBox', 'tab',
  ].map((k) => nodes[k]));
  return { ...page, nodes };
}

describe('page-driver with a fake webContents', () => {
  test('snapshot lists visible interactive elements with roles, names, values and states', async () => {
    const { ctx } = loginPage();
    const wc = fakeWc(ctx);
    const snap = plain(await driver.snapshot(wc));
    assert.equal(snap.title, 'Sign in');
    assert.equal(snap.url, 'https://example.com/login');
    assert.equal(snap.truncated, false);
    assert.deepStrictEqual(snap.elements, [
      { ref: 'e1', role: 'link', name: 'Help', href: 'https://example.com/help' },
      { ref: 'e2', role: 'textbox', name: 'Email', value: 'me@example.com' },
      { ref: 'e3', role: 'textbox', name: 'Password', redacted: true },
      { ref: 'e4', role: 'textbox', name: 'Card number', redacted: true },
      { ref: 'e5', role: 'textbox', name: 'Code', redacted: true },
      { ref: 'e6', role: 'button', name: 'Sign in' },
      { ref: 'e7', role: 'button', name: 'More options' },
      { ref: 'e8', role: 'checkbox', name: 'Remember me', checked: true },
      { ref: 'e9', role: 'combobox', name: 'Country', value: 'India' },
      { ref: 'e10', role: 'textbox', name: 'Notes', value: 'draft' },
      { ref: 'e11', role: 'button', name: 'Disabled', disabled: true },
      { ref: 'e12', role: 'tab', name: 'Profile' },
    ]);
    assert.match(snap.text, /^Welcome back Help Email/);
    assert.ok(wc.worlds.length > 0 && wc.worlds.every((w) => w === 1777));
  });

  test('snapshot never carries password, card or one-time-code values', async () => {
    const { ctx } = loginPage();
    const json = JSON.stringify(await driver.snapshot(fakeWc(ctx)));
    for (const secret of ['hunter2', '4111111111111111', '123456', 'csrf-token']) assert.ok(!json.includes(secret), secret);
    assert.match(formatSnapshot(JSON.parse(json)), /\[e3\] textbox "Password" value=\[hidden\]/);
  });

  test('refs stay stable across snapshots; removed elements fail as gone', async () => {
    const { ctx, el, body, nodes } = loginPage();
    const wc = fakeWc(ctx);
    const first = plain(await driver.snapshot(wc));
    nodes.help.remove();
    body.append(el('button', {}, { text: 'Later' }));
    const second = plain(await driver.snapshot(wc));
    const refOf = (snap, name) => (snap.elements.find((e) => e.name === name) || {}).ref;
    assert.equal(refOf(second, 'Help'), undefined);
    for (const name of ['Email', 'Sign in', 'Profile']) assert.equal(refOf(second, name), refOf(first, name), name);
    assert.equal(refOf(second, 'Later'), 'e13');
    await assert.rejects(driver.click(wc, 'e1'), { message: 'Element e1 is gone; take a new snapshot.' });
    await assert.rejects(driver.click(wc, 'e999'), { message: 'Element e999 is gone; take a new snapshot.' });
    assert.equal(wc.events.length, 0);
  });

  test('refs disappear with the document (a new isolated world after navigation)', async () => {
    const page = loginPage();
    const wc = fakeWc(page.ctx);
    await driver.snapshot(wc);
    vm.runInContext('delete globalThis.__biclutch', page.ctx);
    await assert.rejects(driver.elementCenter(wc, 'e2'), { message: 'Element e2 is gone; take a new snapshot.' });
  });

  test('refs keep counting across a tab\'s documents, so a stale ref never names an element on the new page', async () => {
    const { ctx, el, body } = makePage();
    const next = el('button', {}, { text: 'Next' });
    const del = el('button', {}, { text: 'Delete account' });
    body.append(next, del);
    const wc = fakeWc(ctx);
    const refs = (snap) => snap.elements.map((e) => `${e.ref} ${e.name}`);
    assert.deepStrictEqual(refs(plain(await driver.snapshot(wc))), ['e1 Next', 'e2 Delete account']);
    // Navigation: a new document whose isolated world starts empty.
    next.remove();
    del.remove();
    vm.runInContext('delete globalThis.__biclutch', ctx);
    body.append(el('button', {}, { text: 'Pay now' }), el('button', {}, { text: 'Cancel' }));
    assert.deepStrictEqual(refs(plain(await driver.snapshot(wc))), ['e3 Pay now', 'e4 Cancel']);
    await assert.rejects(driver.elementCenter(wc, 'e2'), { message: 'Element e2 is gone; take a new snapshot.' });
    await assert.rejects(driver.click(wc, 'e1'), { message: 'Element e1 is gone; take a new snapshot.' });
    assert.equal(wc.events.length, 0);
  });

  test('snapshot truncation keeps the elements nearest the viewport, in document order, and cuts text', async () => {
    const { ctx, el, body } = makePage();
    body.append(
      el('button', {}, { text: 'Far below', rect: { left: 10, top: 5000, width: 50, height: 20 } }),
      el('button', {}, { text: 'Top', rect: { left: 10, top: 10, width: 50, height: 20 } }),
      el('button', {}, { text: 'Middle', rect: { left: 10, top: 400, width: 50, height: 20 } }),
      el('p', {}, { text: 'x'.repeat(50) }),
    );
    const snap = plain(await driver.snapshot(fakeWc(ctx), { maxElements: 2, maxText: 20 }));
    assert.deepStrictEqual(snap.elements.map((e) => e.name), ['Top', 'Middle']);
    assert.equal(snap.truncated, true);
    assert.ok(snap.text.endsWith(' …'));
    assert.ok(snap.text.length <= 22);
  });

  test('elementCenter scrolls into view and converts CSS px to DIP with the zoom factor', async () => {
    const { ctx, nodes } = loginPage();
    const wc = fakeWc(ctx);
    await driver.snapshot(wc);
    nodes.submit.rect = { left: 100, top: 200, width: 80, height: 30 };
    wc.zoom = 1.5;
    const at = await driver.elementCenter(wc, 'e6');
    assert.deepStrictEqual(plain(nodes.submit.scrolledWith), { block: 'center', inline: 'center', behavior: 'instant' });
    assert.equal(at.x, Math.round(140 * 1.5));
    assert.equal(at.y, Math.round(215 * 1.5));
    assert.equal(at.role, 'button');
    assert.equal(at.name, 'Sign in');
    assert.equal(at.redacted, false);
    const pw = await driver.elementCenter(wc, 'e3');
    assert.equal(pw.redacted, true);
    assert.equal(pw.tag, 'input');
    assert.equal(pw.type, 'password');
  });

  test('elementCenter refuses elements with no size', async () => {
    const { ctx, nodes } = loginPage();
    const wc = fakeWc(ctx);
    await driver.snapshot(wc);
    nodes.submit.rect = { left: 0, top: 0, width: 0, height: 0 };
    await assert.rejects(driver.click(wc, 'e6'), /has no size on the page/);
    assert.equal(wc.events.length, 0);
  });

  test('click sends a trusted mouse move, down and up at the center', async () => {
    const { ctx, doc, el, nodes } = loginPage();
    const wc = fakeWc(ctx);
    await driver.snapshot(wc);
    nodes.submit.rect = { left: 0, top: 0, width: 100, height: 40 };
    const info = await driver.click(wc, 'e6', { settleMs: 0 });
    assert.deepStrictEqual(wc.events, [
      { type: 'mouseMove', x: 50, y: 20 },
      { type: 'mouseDown', x: 50, y: 20, button: 'left', clickCount: 1 },
      { type: 'mouseUp', x: 50, y: 20, button: 'left', clickCount: 1 },
    ]);
    assert.equal(info.coveredBy, '');
    const banner = el('div', { id: 'cookie' }, { text: 'Accept cookies' });
    doc.body.append(banner);
    doc.hitTest = () => banner;
    const covered = await driver.click(wc, 'e6', { settleMs: 0 });
    assert.equal(covered.coveredBy, 'div#cookie "Accept cookies"');
  });

  test('typeText refuses password, card and one-time-code fields before sending any input', async () => {
    const { ctx } = loginPage();
    const wc = fakeWc(ctx);
    await driver.snapshot(wc);
    for (const ref of ['e3', 'e4', 'e5']) {
      await assert.rejects(driver.typeText(wc, ref, 'secret'), { message: policy.SENSITIVE_FIELD_MESSAGE }, ref);
    }
    assert.equal(wc.events.length, 0);
    assert.equal(wc.inserted.length, 0);
  });

  test('typeText refuses when focus lands in a sensitive field inside the target', async () => {
    const { ctx, doc, el, body } = loginPage();
    const box = el('div', { role: 'textbox', 'aria-label': 'Login box' });
    const inner = el('input', { autocomplete: 'current-password' }, { type: 'text' });
    box.append(inner);
    body.append(box);
    const wc = fakeWc(ctx);
    const snap = plain(await driver.snapshot(wc));
    const ref = snap.elements.find((e) => e.name === 'Login box').ref;
    wc.onInput = (event) => { if (event.type === 'mouseDown') doc.activeElement = inner; };
    await assert.rejects(driver.typeText(wc, ref, 'secret'), { message: policy.SENSITIVE_FIELD_MESSAGE });
    assert.equal(wc.inserted.length, 0);
  });

  test('typeText refuses when focus lands inside a closed shadow root (only the host is visible)', async () => {
    const { ctx, doc, el, body } = makePage();
    const host = el('x-login', { role: 'textbox', 'aria-label': 'Login' }, { shadowRoot: null });
    body.append(host);
    const wc = fakeWc(ctx);
    await driver.snapshot(wc);
    wc.onInput = (event) => { if (event.type === 'mouseDown') doc.activeElement = host; };
    await assert.rejects(driver.typeText(wc, 'e1', 'hunter2'), {
      message: 'Element e1 (textbox "Login") did not put the cursor in a text field this tool can type into, so nothing was typed. '
        + 'Use click for buttons, links and custom dropdowns, or select_option for <select> lists.',
    });
    assert.deepStrictEqual(wc.inserted, []);
  });

  test('typeText refuses when focus moves into a frame it cannot look into', async () => {
    const { ctx, doc, el, body } = makePage();
    const box = el('div', { role: 'textbox', 'aria-label': 'Card' });
    const frame = el('iframe', {}, { contentDocument: null });
    box.append(frame);
    body.append(box);
    const wc = fakeWc(ctx);
    await driver.snapshot(wc);
    wc.onInput = (event) => { if (event.type === 'mouseDown') doc.activeElement = frame; };
    await assert.rejects(driver.typeText(wc, 'e1', '4111111111111111'), {
      message: 'Element e1 moved the keyboard focus into an embedded frame that cannot be checked for password and payment fields, so nothing was typed.',
    });
    assert.deepStrictEqual(wc.inserted, []);
  });

  function framedField(fieldProps) {
    const page = makePage();
    const box = page.el('div', { role: 'textbox', 'aria-label': 'Comment' });
    const frame = page.el('iframe');
    const inner = { nodeType: 9, activeElement: null, defaultView: { frameElement: frame } };
    const html = new FakeEl(inner, 'html', {}, { root: true, parentNode: inner });
    const field = new FakeEl(inner, 'input', {}, fieldProps);
    html.append(field);
    frame.contentDocument = inner;
    box.append(frame);
    page.body.append(box);
    const wc = fakeWc(page.ctx);
    wc.onInput = (event) => {
      if (event.type !== 'mouseDown') return;
      page.doc.activeElement = frame;
      inner.activeElement = field;
    };
    return { wc, field };
  }

  test('typeText follows focus into a same-origin frame and checks the field there', async () => {
    const ok = framedField({ type: 'text', value: '' });
    await driver.snapshot(ok.wc);
    await driver.typeText(ok.wc, 'e1', 'hello');
    assert.equal(ok.field.selectedAll, true);
    assert.deepStrictEqual(ok.wc.inserted, ['hello']);

    const pw = framedField({ type: 'password', value: '' });
    await driver.snapshot(pw.wc);
    await assert.rejects(driver.typeText(pw.wc, 'e1', 'hunter2'), { message: policy.SENSITIVE_FIELD_MESSAGE });
    assert.deepStrictEqual(pw.wc.inserted, []);
  });

  test('typeText refuses buttons and links before clicking them', async () => {
    const { ctx } = loginPage();
    const wc = fakeWc(ctx);
    await driver.snapshot(wc);
    await assert.rejects(driver.typeText(wc, 'e6', 'hello'), {
      message: 'Element e6 (button "Sign in") is not a text field. '
        + 'Use click for buttons, links and custom dropdowns, or select_option for <select> lists.',
    });
    await assert.rejects(driver.typeText(wc, 'e1', 'hello'), /^Error: Element e1 \(link "Help"\) is not a text field\./);
    await assert.rejects(driver.typeText(wc, 'e8', ''), /^Error: Element e8 \(checkbox "Remember me"\) is not a text field\./);
    assert.deepStrictEqual(wc.events, []);
    assert.deepStrictEqual(wc.inserted, []);
    assert.equal(wc.deleted, 0);
  });

  test('typeText refuses, rather than reporting typed text, when focus is not on a text field', async () => {
    const { ctx, el, body } = makePage();
    const picker = el('div', { role: 'combobox', 'aria-label': 'Size', tabindex: '0' }, { text: 'Medium' });
    body.append(picker);
    const wc = fakeWc(ctx);
    await driver.snapshot(wc);
    await assert.rejects(driver.typeText(wc, 'e1', 'Large'), /^Error: Element e1 \(combobox "Size"\) did not put the cursor in a text field/);
    await assert.rejects(driver.typeText(wc, 'e1', ''), /did not put the cursor in a text field/);
    assert.deepStrictEqual(wc.inserted, []);
    assert.equal(wc.deleted, 0);
  });

  test('typeText clicks, selects existing text, inserts trusted text and can submit with Enter', async () => {
    const { ctx, doc, nodes } = loginPage();
    const wc = fakeWc(ctx);
    await driver.snapshot(wc);
    const info = await driver.typeText(wc, 'e2', 'you@example.com', { submit: true });
    assert.equal(doc.activeElement, nodes.email);
    assert.equal(nodes.email.selectedAll, true);
    assert.deepStrictEqual(wc.inserted, ['you@example.com']);
    assert.deepStrictEqual(wc.events.map((e) => e.type), ['mouseMove', 'mouseDown', 'mouseUp', 'keyDown', 'char', 'keyUp']);
    assert.deepStrictEqual(wc.events.slice(3), [
      { type: 'keyDown', keyCode: 'Enter' }, { type: 'char', keyCode: '\r' }, { type: 'keyUp', keyCode: 'Enter' },
    ]);
    assert.equal(info.name, 'Email');
    assert.equal(info.typed, 15);
  });

  test('typeText with clear false keeps the content; empty text with clear deletes it', async () => {
    const { ctx, nodes } = loginPage();
    const wc = fakeWc(ctx);
    await driver.snapshot(wc);
    await driver.typeText(wc, 'e2', 'more', { clear: false });
    assert.equal(nodes.email.selectedAll, undefined);
    await driver.typeText(wc, 'e2', '');
    assert.equal(nodes.email.selectedAll, true);
    assert.equal(wc.deleted, 1);
    assert.deepStrictEqual(wc.inserted, ['more']);
  });

  test('typeText points dropdowns to select_option', async () => {
    const { ctx } = loginPage();
    const wc = fakeWc(ctx);
    await driver.snapshot(wc);
    await assert.rejects(driver.typeText(wc, 'e9', 'India'), /use select_option/);
  });

  test('pressKey maps names to Electron key codes and rejects unknown keys', async () => {
    const wc = fakeWc(makePage().ctx);
    await driver.pressKey(wc, 'Enter', { settleMs: 0 });
    await driver.pressKey(wc, 'arrowup', { settleMs: 0 });
    await driver.pressKey(wc, 'Space', { settleMs: 0 });
    assert.deepStrictEqual(wc.events, [
      { type: 'keyDown', keyCode: 'Enter' }, { type: 'char', keyCode: '\r' }, { type: 'keyUp', keyCode: 'Enter' },
      { type: 'keyDown', keyCode: 'Up' }, { type: 'keyUp', keyCode: 'Up' },
      { type: 'keyDown', keyCode: 'Space' }, { type: 'char', keyCode: ' ' }, { type: 'keyUp', keyCode: 'Space' },
    ]);
    await assert.rejects(driver.pressKey(wc, 'F5'), { message: /F5 is a browser shortcut \(reloads the page\)/ });
    await assert.rejects(driver.pressKey(wc, 'Hyper+Q'), { message: /^Unknown key "Hyper\+Q"\. Give a key name \(Enter, Tab/ });
  });

  function selectPage(attrs = {}) {
    const page = makePage();
    const options = Array.from({ length: 25 }, (_, i) => ({ value: `v${i}`, label: `Option ${i}`, text: `Option ${i}`, selected: false, disabled: false }));
    options[3] = { value: 'in', label: 'India', text: 'India', selected: false, disabled: false };
    options[4] = { value: 'xx', label: 'Closed', text: 'Closed', selected: false, disabled: true };
    const select = page.el('select', { 'aria-label': 'Country', ...attrs }, { options, selectedOptions: [], multiple: false, size: 0 });
    page.body.append(select);
    return { ...page, select, options };
  }

  test('selectOption matches value or label (case-insensitive) and fires input and change', async () => {
    const { ctx, select, options } = selectPage();
    const wc = fakeWc(ctx);
    await driver.snapshot(wc);
    const byLabel = plain(await driver.selectOption(wc, 'e1', 'INDIA'));
    assert.deepStrictEqual(byLabel, { role: 'combobox', name: 'Country', label: 'India', value: 'in' });
    assert.equal(options[3].selected, true);
    assert.deepStrictEqual(select.events, ['input', 'change']);
    const byValue = plain(await driver.selectOption(wc, 'e1', 'v7'));
    assert.equal(byValue.label, 'Option 7');
    await assert.rejects(driver.selectOption(wc, 'e1', 'Closed'), { message: 'Option "Closed" is disabled.' });
  });

  test('selectOption lists at most 20 options when nothing matches', async () => {
    const { ctx } = selectPage();
    const wc = fakeWc(ctx);
    await driver.snapshot(wc);
    await assert.rejects(driver.selectOption(wc, 'e1', 'Mars'), (err) => {
      assert.match(err.message, /^No option "Mars" in e1 \(combobox "Country"\)\. Options: "Option 0", "Option 1", "Option 2", "India", /);
      assert.match(err.message, /"Option 19", and 5 more\.$/);
      assert.ok(!err.message.includes('Option 20'));
      return true;
    });
  });

  test('selectOption refuses payment selects without listing their options', async () => {
    const { ctx, select } = selectPage({ autocomplete: 'cc-exp-month' });
    const wc = fakeWc(ctx);
    await driver.snapshot(wc);
    await assert.rejects(driver.selectOption(wc, 'e1', 'Mars'), { message: policy.SENSITIVE_FIELD_MESSAGE });
    assert.deepStrictEqual(select.events, []);
  });

  test('selectOption refuses elements that are not <select>', async () => {
    const { ctx } = loginPage();
    const wc = fakeWc(ctx);
    await driver.snapshot(wc);
    await assert.rejects(driver.selectOption(wc, 'e6', 'x'), /is not a <select> list/);
  });

  test('scroll moves the window by 85% of a screen per amount and reports the edges', async () => {
    const { ctx } = makePage();
    const wc = fakeWc(ctx);
    const down = plain(await driver.scroll(wc, 'down', 2));
    assert.deepStrictEqual(down, { moved: true, container: false, scrollY: 1360, atTop: false, atBottom: false });
    const bottom = plain(await driver.scroll(wc, 'down', 5));
    assert.equal(bottom.atBottom, true);
    const up = plain(await driver.scroll(wc, 'up', 10));
    assert.deepStrictEqual(up, { moved: true, container: false, scrollY: 0, atTop: true, atBottom: false });
    await assert.rejects(driver.scroll(wc, 'left'), /direction/);
  });

  test('readText returns the page text and cuts it at maxChars', async () => {
    const { ctx, body, el } = makePage();
    body.append(el('p', {}, { text: 'Hello   world' }));
    const res = plain(await driver.readText(fakeWc(ctx), { maxChars: 5 }));
    assert.deepStrictEqual(res, { title: 'Sign in', url: 'https://example.com/login', text: 'Hello …', truncated: true });
  });

  test('waitFor polls until the text appears, case-insensitively', async () => {
    const { ctx, body, el } = makePage();
    const wc = fakeWc(ctx);
    setTimeout(() => body.append(el('p', {}, { text: 'Welcome   BACK, Dhiva' })), 300);
    const res = await driver.waitFor(wc, { text: 'welcome back', timeoutMs: 3000 });
    assert.equal(res.found, true);
    assert.ok(res.elapsedMs >= 250);
  });

  test('waitFor gives up after timeoutMs, and a plain wait just waits', async () => {
    const wc = fakeWc(makePage().ctx);
    const res = await driver.waitFor(wc, { text: 'never', timeoutMs: 400 });
    assert.equal(res.found, false);
    assert.ok(res.elapsedMs >= 400);
    const start = Date.now();
    await driver.waitFor(wc, { timeoutMs: 200 });
    assert.ok(Date.now() - start >= 190);
  });

  test('screenshot captures hidden-safe, resizes wide images and returns base64 JPEG', async () => {
    const seen = {};
    const image = (w, h) => ({
      isEmpty: () => false,
      getSize: () => ({ width: w, height: h }),
      resize: (opts) => { seen.resize = opts; return image(opts.width, Math.round(h * opts.width / w)); },
      toJPEG: (quality) => { seen.quality = quality; return Buffer.from(`jpeg ${w}x${h}`); },
    });
    const wc = await withCdp(fakeWc(makePage().ctx, {
      capturePage: async (rect, opts) => { seen.rect = rect; seen.opts = opts; return image(2560, 1440); },
    }));
    const shot = await driver.screenshot(wc);
    assert.equal(seen.rect, undefined);
    assert.deepStrictEqual(seen.opts, { stayHidden: true });
    assert.equal(seen.resize.width, 1280);
    assert.equal(seen.quality, 75);
    assert.deepStrictEqual(plain(shot), {
      data: Buffer.from('jpeg 1280x720').toString('base64'), width: 1280, height: 720, hidden: { fields: 0, frames: 0 },
    });
  });

  test('screenshot keeps small images and fails readably on empty ones', async () => {
    const small = { isEmpty: () => false, getSize: () => ({ width: 800, height: 600 }), resize: () => { throw new Error('no resize'); }, toJPEG: () => Buffer.from('x') };
    const ok = await driver.screenshot(await withCdp(fakeWc(makePage().ctx, { capturePage: async () => small })));
    assert.equal(ok.width, 800);
    const empty = { isEmpty: () => true, getSize: () => ({ width: 0, height: 0 }) };
    await assert.rejects(driver.screenshot(await withCdp(fakeWc(makePage().ctx, { capturePage: async () => empty }))), /screenshot came out empty/);
    // Without the DevTools connection, closed parts of the page cannot be checked: no screenshot.
    await assert.rejects(driver.screenshot(fakeWc(makePage().ctx, { capturePage: async () => small })), /Without Biclutch's DevTools connection/);
  });

  test('settle resolves once loading stops, and never waits past its limit', async () => {
    const wc = fakeWc(makePage().ctx);
    let start = Date.now();
    await driver.settle(wc, 5000);
    assert.ok(Date.now() - start < 1000);
    wc.loading = true;
    start = Date.now();
    await driver.settle(wc, 400);
    const took = Date.now() - start;
    assert.ok(took >= 390 && took < 1500, String(took));
    wc.destroyed = true;
    await driver.settle(wc, 5000);
  });

  test('an aborted signal stops waits and page calls with the abort reason', async () => {
    const wc = fakeWc(makePage().ctx);
    const ac = new AbortController();
    const pending = driver.waitFor(wc, { timeoutMs: 20000, signal: ac.signal });
    setTimeout(() => ac.abort(new Error(TOOK_BACK)), 20);
    const start = Date.now();
    await assert.rejects(pending, { message: TOOK_BACK });
    assert.ok(Date.now() - start < 1000);
    await assert.rejects(driver.snapshot(wc, { signal: ac.signal }), { message: TOOK_BACK });
    await assert.rejects(driver.settle(wc, 5000, { signal: ac.signal }), { message: TOOK_BACK });

    const stuck = fakeWc(makePage().ctx, { executeJavaScriptInIsolatedWorld: () => new Promise(() => {}) });
    const ac2 = new AbortController();
    const hung = driver.snapshot(stuck, { signal: ac2.signal });
    setTimeout(() => ac2.abort(), 20);
    await assert.rejects(hung, { message: 'The action was stopped.' });
  });

  test('a closed tab fails readably', async () => {
    const wc = fakeWc(makePage().ctx);
    wc.destroyed = true;
    await assert.rejects(driver.snapshot(wc), { message: 'The tab was closed.' });
    await assert.rejects(driver.pressKey(wc, 'Enter'), { message: 'The tab was closed.' });
  });

  test('a failing page call explains itself', async () => {
    const wc = fakeWc(makePage().ctx, {
      executeJavaScriptInIsolatedWorld: () => Promise.reject(new Error('Script failed to execute')),
    });
    await assert.rejects(driver.readText(wc), /^Error: The page could not run the action \(Script failed to execute\)/);
  });

  test('a password field stays hidden and refused after the page reveals it (a "Show password" toggle)', async () => {
    const { ctx, el, body } = makePage();
    // No autocomplete and no telling name: only its type gives it away.
    const pw = el('input', { type: 'password', 'aria-label': 'Secret phrase' }, { type: 'password', value: 'hunter2' });
    body.append(pw, el('button', { 'aria-label': 'Show password' }));
    const wc = fakeWc(ctx);
    const first = plain(await driver.snapshot(wc));
    assert.deepStrictEqual(first.elements[0], { ref: 'e1', role: 'textbox', name: 'Secret phrase', redacted: true });
    // What the page's toggle does.
    pw.type = 'text';
    pw.attrs.type = 'text';
    const second = await driver.snapshot(wc);
    assert.ok(!JSON.stringify(second).includes('hunter2'));
    assert.deepStrictEqual(plain(second).elements[0], { ref: 'e1', role: 'textbox', name: 'Secret phrase', redacted: true });
    await assert.rejects(driver.typeText(wc, 'e1', 'guess'), { message: policy.SENSITIVE_FIELD_MESSAGE });
    assert.deepStrictEqual(wc.events, []);
    assert.deepStrictEqual(wc.inserted, []);
  });

  test('a password field added after the snapshot is remembered before a click can reveal it', async () => {
    const { ctx, el, body } = makePage();
    const toggle = el('button', { 'aria-label': 'Show password' });
    body.append(toggle);
    const wc = fakeWc(ctx);
    await driver.snapshot(wc);
    const pw = el('input', { type: 'password', 'aria-label': 'Secret phrase' }, { type: 'password', value: 'hunter2' });
    body.append(pw);
    wc.onInput = (event) => {
      if (event.type === 'mouseUp') { pw.type = 'text'; pw.attrs.type = 'text'; }
    };
    await driver.click(wc, 'e1', { settleMs: 0 });
    const snap = await driver.snapshot(wc);
    assert.ok(!JSON.stringify(snap).includes('hunter2'));
    assert.equal(plain(snap).elements.find((e) => e.name === 'Secret phrase').redacted, true);
  });

  test('a password the person revealed before handing over is still hidden by its name', async () => {
    const { ctx, el, body } = makePage();
    body.append(el('input', { name: 'password', id: 'pw' }, { type: 'text', value: 'hunter2' }));
    const wc = fakeWc(ctx);
    const snap = await driver.snapshot(wc);
    assert.ok(!JSON.stringify(snap).includes('hunter2'));
    assert.equal(plain(snap).elements[0].redacted, true);
    await assert.rejects(driver.typeText(wc, 'e1', 'guess'), { message: policy.SENSITIVE_FIELD_MESSAGE });
  });

  test('a one-time code typed one digit per box is hidden and refused', async () => {
    const { ctx, el, body } = makePage();
    const row = el('div');
    for (let i = 1; i <= 6; i++) {
      row.append(el('div').append(el('input', { 'aria-label': `Digit ${i}` }, { type: 'text', maxLength: 1, value: String(i) })));
    }
    // A lone one-character box among other fields is not a code.
    const names = el('div').append(
      el('input', { 'aria-label': 'First name' }, { type: 'text', value: 'Ada' }),
      el('input', { 'aria-label': 'Middle initial' }, { type: 'text', maxLength: 1, value: 'Q' }),
    );
    body.append(row, names);
    const wc = fakeWc(ctx);
    const snap = plain(await driver.snapshot(wc));
    assert.deepStrictEqual(snap.elements.map((e) => !!e.redacted), [true, true, true, true, true, true, false, false]);
    assert.ok(!JSON.stringify(snap).includes('"value":"1"'));
    assert.equal(snap.elements[7].value, 'Q');
    await assert.rejects(driver.typeText(wc, 'e1', '9'), { message: policy.SENSITIVE_FIELD_MESSAGE });
  });

  function bitmapImage(width, height, pixels = Buffer.alloc(width * height * 4, 255)) {
    return {
      pixels,
      isEmpty: () => false,
      getSize: () => ({ width, height }),
      toBitmap: () => Buffer.from(pixels),
      resize: () => { throw new Error('no resize expected'); },
      toJPEG: () => Buffer.from(`jpeg ${width}x${height}`),
    };
  }

  const fakeNativeImage = () => ({
    made: [],
    createFromBitmap(buf, size) {
      const image = bitmapImage(size.width, size.height, buf);
      this.made.push(image);
      return image;
    },
  });

  // [b, g, r, a] of the pixel at image coordinates (x, y).
  const pixel = (image, x, y) => {
    const i = (y * image.getSize().width + x) * 4;
    return [...image.pixels.subarray(i, i + 4)];
  };
  const BLACK = [0, 0, 0, 255];
  const WHITE = [255, 255, 255, 255];

  test('screenshot blacks out card, one-time-code and revealed password fields, and frames from other sites', async () => {
    const { ctx, el, body } = makePage();
    const card = el('input', { autocomplete: 'cc-number', 'aria-label': 'Card number' },
      { type: 'text', value: '4111111111111111', rect: { left: 100, top: 50, width: 200, height: 30 } });
    const name = el('input', { 'aria-label': 'Your name' },
      { type: 'text', value: 'Ada', rect: { left: 100, top: 150, width: 200, height: 30 } });
    const payFrame = el('iframe', {}, { contentDocument: null, rect: { left: 400, top: 300, width: 300, height: 150 } });
    const pw = el('input', { type: 'password', 'aria-label': 'Secret phrase' },
      { type: 'password', value: 'hunter2', rect: { left: 100, top: 600, width: 200, height: 30 } });
    // A same-origin frame holding a one-time-code field.
    const frame = el('iframe', {}, { rect: { left: 700, top: 50, width: 200, height: 100 } });
    const inner = { nodeType: 9, activeElement: null, defaultView: { frameElement: frame } };
    const innerHtml = new FakeEl(inner, 'html', {}, { root: true, parentNode: inner });
    inner.documentElement = innerHtml;
    innerHtml.append(new FakeEl(inner, 'input', { autocomplete: 'one-time-code' },
      { type: 'text', value: '123456', rect: { left: 10, top: 10, width: 50, height: 20 } }));
    frame.contentDocument = inner;
    body.append(card, name, payFrame, pw, frame);

    const images = fakeNativeImage();
    const wc = await withCdp(fakeWc(ctx, { capturePage: async () => bitmapImage(2000, 1600) })); // 2x device pixels
    await driver.snapshot(wc);
    pw.type = 'text';
    pw.attrs.type = 'text';
    const shot = await driver.screenshot(wc, { maxWidth: 2000, nativeImage: images });
    assert.equal(images.made.length, 1);
    const out = images.made[0];
    assert.deepStrictEqual(plain(shot), {
      data: Buffer.from('jpeg 2000x1600').toString('base64'), width: 2000, height: 1600, hidden: { fields: 3, frames: 1 },
    });
    assert.deepStrictEqual(pixel(out, 400, 130), BLACK, 'card number');
    assert.deepStrictEqual(pixel(out, 199, 99), BLACK, 'card number, padded edge');
    assert.deepStrictEqual(pixel(out, 1100, 750), BLACK, 'cross-origin frame');
    assert.deepStrictEqual(pixel(out, 400, 1230), BLACK, 'revealed password');
    assert.deepStrictEqual(pixel(out, 1470, 140), BLACK, 'one-time code in a same-origin frame');
    assert.deepStrictEqual(pixel(out, 400, 330), WHITE, 'a plain field stays visible');
    assert.deepStrictEqual(pixel(out, 1700, 260), WHITE, 'the rest of a same-origin frame stays visible');
    assert.deepStrictEqual(pixel(out, 20, 20), WHITE);
  });

  test('screenshot captures again while a hidden field moves, and masks where it ends up', async () => {
    const { ctx, el, body } = makePage();
    const card = el('input', { autocomplete: 'cc-number' },
      { type: 'text', value: '4111111111111111', rect: { left: 100, top: 50, width: 200, height: 30 } });
    body.append(card);
    let captures = 0;
    const wc = await withCdp(fakeWc(ctx, {
      capturePage: async () => {
        if (++captures === 1) card.rect = { left: 100, top: 400, width: 200, height: 30 };
        return bitmapImage(1000, 800);
      },
    }));
    const images = fakeNativeImage();
    await driver.screenshot(wc, { nativeImage: images });
    assert.equal(captures, 2);
    assert.deepStrictEqual(pixel(images.made[0], 200, 415), BLACK);
  });

  test('screenshot is refused when the sensitive fields cannot be blacked out', async () => {
    const { ctx, el, body } = makePage();
    body.append(el('input', { autocomplete: 'cc-csc' }, { type: 'text', value: '123' }));
    const message = 'The screenshot could not be checked for password and payment fields, so none was taken. Use snapshot instead.';
    const odd = { ...bitmapImage(1000, 800), toBitmap: () => Buffer.alloc(10) };
    await assert.rejects(driver.screenshot(await withCdp(fakeWc(ctx, { capturePage: async () => odd })), { nativeImage: fakeNativeImage() }),
      { message });
    // No way to encode the masked bitmap (plain Node has no nativeImage).
    await assert.rejects(driver.screenshot(await withCdp(fakeWc(ctx, { capturePage: async () => bitmapImage(1000, 800) }))), { message });
  });

  test('typeText with clear false puts the caret at the end before adding text', async () => {
    const { ctx, doc, el, body } = makePage();
    const notes = el('textarea', { 'aria-label': 'Notes' },
      { value: 'hello world', setSelectionRange(a, b) { this.caret = [a, b]; } });
    const email = el('input', { 'aria-label': 'Email' },
      { type: 'email', value: 'me@example.com', setSelectionRange() { throw new Error('InvalidStateError'); } });
    const rich = el('div', { contenteditable: 'true', 'aria-label': 'Message' }, { isContentEditable: true, text: 'Dear' });
    body.append(notes, email, rich);
    const wc = fakeWc(ctx);
    await driver.snapshot(wc);
    await driver.typeText(wc, 'e1', ' more', { clear: false });
    assert.deepStrictEqual(notes.caret, [11, 11]);
    assert.equal(notes.selectedAll, undefined);
    assert.deepStrictEqual(wc.events.map((e) => e.type), ['mouseMove', 'mouseDown', 'mouseUp']);
    // No selection API on email inputs: End moves the caret instead.
    wc.events.length = 0;
    await driver.typeText(wc, 'e2', '.uk', { clear: false });
    assert.deepStrictEqual(wc.events.slice(3), [{ type: 'keyDown', keyCode: 'End' }, { type: 'keyUp', keyCode: 'End' }]);
    wc.events.length = 0;
    await driver.typeText(wc, 'e3', ' Ada', { clear: false });
    assert.equal(doc.selectedRange.node, rich);
    assert.equal(doc.selectedRange.collapsed, 'end');
    assert.equal(wc.events.length, 3);
    assert.deepStrictEqual(wc.inserted, [' more', '.uk', ' Ada']);
  });

  function dateInput(el, type, attrs = {}, props = {}) {
    const input = el('input', { 'aria-label': 'Departure', ...attrs }, { type, ...props });
    const valid = { date: /^\d{4}-\d{2}-\d{2}$/, time: /^\d{2}:\d{2}(:\d{2})?$/ }[type];
    let value = '';
    // Like the browser: a value in the wrong format becomes ''.
    Object.defineProperty(input, 'value', {
      get: () => value,
      set: (v) => { value = valid.test(String(v)) ? String(v) : ''; },
    });
    return input;
  }

  test('typeText sets date and time inputs, which ignore typed text, after checking the format', async () => {
    const { ctx, doc, el, body } = makePage();
    const date = dateInput(el, 'date');
    const time = dateInput(el, 'time', { 'aria-label': 'Time' }, { readOnly: true });
    body.append(date, time);
    const wc = fakeWc(ctx);
    await driver.snapshot(wc);
    const info = await driver.typeText(wc, 'e1', '2026-12-24');
    assert.equal(date.value, '2026-12-24');
    assert.deepStrictEqual(date.events, ['input', 'change']);
    assert.equal(info.valueSet, true);
    assert.equal(info.value, '2026-12-24');
    // No click (it would open the picker) and no typed text.
    assert.deepStrictEqual(wc.events, []);
    assert.deepStrictEqual(wc.inserted, []);
    await assert.rejects(driver.typeText(wc, 'e1', '24/12/2026'), {
      message: 'Element e1 (date "Departure") takes a date as YYYY-MM-DD, for example 2026-12-24; "24/12/2026" is not one, so nothing was changed.',
    });
    assert.equal(date.value, '2026-12-24');
    await driver.typeText(wc, 'e1', '2026-12-25', { submit: true });
    assert.equal(doc.activeElement, date);
    assert.deepStrictEqual(wc.events, [
      { type: 'keyDown', keyCode: 'Enter' }, { type: 'char', keyCode: '\r' }, { type: 'keyUp', keyCode: 'Enter' },
    ]);
    await assert.rejects(driver.typeText(wc, 'e2', '14:30'), { message: 'Element e2 (time "Time") is read-only.' });
    assert.equal(time.value, '');
    assert.deepStrictEqual(wc.inserted, []);
  });

  test('page calls wait for a loading page rather than hang in Electron, and waitFor says it was loading', async () => {
    const { ctx, body, el } = makePage();
    body.append(el('p', {}, { text: 'Welcome' }));
    const wc = fakeWc(ctx, { isLoadingMainFrame: () => wc.mainLoading });
    wc.mainLoading = true;
    const exec = wc.executeJavaScriptInIsolatedWorld;
    let runs = 0;
    wc.executeJavaScriptInIsolatedWorld = (...args) => {
      runs++;
      assert.equal(wc.mainLoading, false, 'ran while the page was loading');
      return exec(...args);
    };
    const res = await driver.waitFor(wc, { text: 'welcome', timeoutMs: 400 });
    assert.equal(res.found, false);
    assert.equal(res.loading, true);
    assert.equal(runs, 0);
    setTimeout(() => { wc.mainLoading = false; }, 300);
    const start = Date.now();
    const page = await driver.readText(wc);
    assert.ok(Date.now() - start >= 250);
    assert.equal(page.text, 'Welcome');
    assert.equal(runs, 1);
    assert.deepStrictEqual(plain(await driver.waitFor(wc, { text: 'welcome', timeoutMs: 400 })).found, true);
  });

  test('a crashed page says to reload it instead of timing out', async () => {
    const wc = fakeWc(makePage().ctx, {
      isCrashed: () => true,
      executeJavaScriptInIsolatedWorld: () => new Promise(() => {}),
      capturePage: () => new Promise(() => {}),
    });
    const message = 'The page crashed. Reload it with navigate {action: "reload"}.';
    await assert.rejects(driver.snapshot(wc), { message });
    await assert.rejects(driver.click(wc, 'e1'), { message });
    await assert.rejects(driver.typeText(wc, 'e1', 'x'), { message });
    await assert.rejects(driver.pressKey(wc, 'Enter'), { message });
    await assert.rejects(driver.screenshot(wc), { message });
    await assert.rejects(driver.waitFor(wc, { text: 'x', timeoutMs: 200 }), { message });
    assert.deepStrictEqual(wc.events, []);
  });
});
