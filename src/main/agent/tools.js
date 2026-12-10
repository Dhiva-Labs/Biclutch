'use strict';

// MCP tool definitions for agent mode. Handlers validate their own arguments,
// because MCP clients do not reliably enforce inputSchema, and reach a tab
// only through bridge.requireTab, which applies the access rules.

const policy = require('./policy');
const { formatSnapshot, formatTabs, formatPageText, formatHidden } = require('./format');
const { KEY_NAMES } = require('./page-driver');

const NAV_SETTLE_MS = 15000;
const MAX_URL = 8192;
const MAX_TYPE = 10000;
const WAIT_MAX_MS = 30000;

const TAB_ID = { type: 'integer', minimum: 1, description: 'Tab id from list_tabs or open_tab.' };
const REF = { type: 'string', pattern: '^e[0-9]+$', description: 'Element ref from the latest snapshot, for example "e12".' };

const PATTERN_HINTS = {
  ref: '"ref" must be an element ref like "e12" from the latest snapshot.',
};

function objectSchema(properties, required = []) {
  const schema = { type: 'object', properties, additionalProperties: false };
  if (required.length) schema.required = required;
  return schema;
}

function rangeMessage(name, lo, hi) {
  if (lo !== undefined && hi !== undefined) return `${name} must be between ${lo} and ${hi}.`;
  return lo !== undefined ? `${name} must be at least ${lo}.` : `${name} must be at most ${hi}.`;
}

function checkValue(key, value, spec) {
  const name = `"${key}"`;
  if (spec.type === 'integer' && !Number.isInteger(value)) throw new Error(`${name} must be a whole number.`);
  if (spec.type === 'number' && (typeof value !== 'number' || !Number.isFinite(value))) throw new Error(`${name} must be a number.`);
  if (spec.type === 'string' && typeof value !== 'string') throw new Error(`${name} must be a string.`);
  if (spec.type === 'boolean' && typeof value !== 'boolean') throw new Error(`${name} must be true or false.`);
  if (spec.enum && !spec.enum.includes(value)) throw new Error(`${name} must be one of: ${spec.enum.join(', ')}.`);
  if (typeof value === 'number'
    && ((spec.minimum !== undefined && value < spec.minimum) || (spec.maximum !== undefined && value > spec.maximum))) {
    throw new Error(rangeMessage(name, spec.minimum, spec.maximum));
  }
  if (typeof value === 'string') {
    if (spec.minLength && value.length < spec.minLength) {
      throw new Error(spec.minLength === 1 ? `${name} must not be empty.` : `${name} must be at least ${spec.minLength} characters.`);
    }
    if (spec.maxLength !== undefined && value.length > spec.maxLength) {
      throw new Error(`${name} is too long (at most ${spec.maxLength} characters).`);
    }
    if (spec.pattern && !new RegExp(spec.pattern).test(value)) {
      throw new Error(PATTERN_HINTS[key] || `${name} is not in the expected format.`);
    }
  }
  return value;
}

/** Checks `args` against the subset of JSON Schema the tools use; returns the known keys. */
function validate(args, schema) {
  const input = args === undefined || args === null ? {} : args;
  if (typeof input !== 'object' || Array.isArray(input)) throw new Error('Arguments must be a JSON object.');
  const props = schema.properties || {};
  const names = Object.keys(props);
  for (const key of Object.keys(input)) {
    if (!Object.prototype.hasOwnProperty.call(props, key)) {
      throw new Error(names.length
        ? `Unknown argument "${key}". This tool takes: ${names.join(', ')}.`
        : `Unknown argument "${key}". This tool takes no arguments.`);
    }
  }
  const out = {};
  for (const key of names) {
    const value = input[key];
    // Some clients send null for optional arguments they leave out.
    if (value === undefined || value === null) {
      if ((schema.required || []).includes(key)) throw new Error(`Missing required argument "${key}".`);
      continue;
    }
    out[key] = checkValue(key, value, props[key]);
  }
  return out;
}

function textResult(text) {
  return { content: [{ type: 'text', text }] };
}

function anySignal(...signals) {
  const list = signals.filter(Boolean);
  if (list.length <= 1) return list[0];
  return AbortSignal.any(list);
}

/** Resolves once `prev` has, or rejects as soon as `signal` aborts. */
function turn(prev, signal) {
  if (!signal) return prev;
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason instanceof Error ? signal.reason : new Error('The action was stopped.'));
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
    prev.then(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    });
  });
}

function short(text, max = 40) {
  const s = String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}

function where(url) {
  try {
    const u = new URL(url);
    return short(u.host + (u.pathname === '/' ? '' : u.pathname), 60);
  } catch {
    return short(url, 60);
  }
}

function label(info, ref) {
  const role = (info && info.role) || 'element';
  return info && info.name ? `${role} ${JSON.stringify(info.name)}` : `${role} ${ref}`;
}

function urlOf(wc) {
  try { return wc.getURL() || ''; } catch { return ''; }
}

function titleOf(wc) {
  try { return wc.getTitle() || ''; } catch { return ''; }
}

function checkedUrl(bridge, url) {
  const check = policy.checkAgentUrl(url, bridge.blockedHosts());
  if (!check.ok) throw new Error(check.reason);
  return check.url;
}

/** The history entry `step` (-1 or 1) away from the current one: { index, url }, or null. */
function historyEntry(history, step) {
  try {
    const index = history.getActiveIndex() + step;
    if (!Number.isInteger(index) || index < 0) return null;
    const entry = history.getEntryAtIndex(index);
    return entry && typeof entry.url === 'string' && entry.url ? { index, url: entry.url } : null;
  } catch {
    return null;
  }
}

const tabQueues = new WeakMap(); // bridge -> Map(tabId -> queue tail)

function createTools(bridge, driver = require('./page-driver')) {
  if (!bridge) throw new TypeError('createTools needs a bridge');

  async function useTab(tabId, ctx) {
    const { tab, win, signal } = await bridge.requireTab(tabId);
    return { tab, win, wc: tab.wc, signal: anySignal(signal, ctx && ctx.signal) };
  }

  // tabId -> the end of the queue of calls on that tab, shared by every tool
  // set on this bridge. One call at a time per tab: run together, clicks and
  // typing scroll and move focus under each other, land on the wrong element
  // and still report success.
  let queues = tabQueues.get(bridge);
  if (!queues) tabQueues.set(bridge, (queues = new Map()));

  async function oneAtATime(tabId, signal, fn) {
    const prev = queues.get(tabId) || Promise.resolve();
    let release;
    const mine = new Promise((resolve) => { release = resolve; });
    const tail = prev.then(() => mine);
    queues.set(tabId, tail);
    try {
      await turn(prev, signal);
      return await fn();
    } finally {
      release();
      if (queues.get(tabId) === tail) queues.delete(tabId);
    }
  }

  const tool = (name, description, inputSchema, annotations, run, prepare) => ({
    name,
    description,
    inputSchema,
    annotations,
    handler: async (args, ctx = {}) => {
      const input = validate(prepare ? prepare(args) : args, inputSchema);
      const context = ctx || {};
      if (input.tabId === undefined) return run(input, context);
      return oneAtATime(input.tabId, context.signal, () => run(input, context));
    },
  });

  return [
    tool('list_tabs',
      'List the browser tabs you may use, with their tabId, title, URL and access: "shared" (the person handed it '
      + 'to you) or "agent" (you opened it with open_tab). Pass the tabId to the other tools.',
      objectSchema({}),
      { readOnlyHint: true },
      async () => textResult(formatTabs(await bridge.listAccessible()))),

    tool('open_tab',
      'Open a new background tab at an http(s) URL, in the person\'s browser session (their sign-ins apply). '
      + 'Returns the new tabId. Sites the person has blocked are refused.',
      objectSchema({ url: { type: 'string', maxLength: MAX_URL, description: 'Absolute http:// or https:// URL.' } }, ['url']),
      { openWorldHint: true },
      async ({ url }, ctx) => {
        const target = checkedUrl(bridge, url);
        const tab = await bridge.openTab(target);
        const wc = tab && tab.wc;
        const tabId = tab && tab.id != null ? tab.id : wc && wc.id;
        if (tabId == null) throw new Error('The tab could not be opened.');
        bridge.activity(tabId, `Opened ${where(target)}`);
        if (wc) await driver.settle(wc, NAV_SETTLE_MS, { signal: ctx.signal });
        const landed = wc ? urlOf(wc) : '';
        const after = landed ? policy.checkAgentUrl(landed, bridge.blockedHosts()) : { ok: true };
        // The bridge has already ended access. The address and title are left
        // out: a redirect to a blocked site can carry tokens in its URL.
        if (!after.ok) throw new Error(`Tab ${tabId} was redirected to a page agents cannot use, so you cannot use it. ${after.reason}`);
        // Nothing has loaded yet: only the address the agent asked for is known.
        // The title is left out, as it may name a page the person opened instead.
        if (!landed) return textResult(`Opened tabId ${tabId}: ${target}\nThe page is still loading.`);
        // While it loaded, the person may have taken the tab back and opened
        // their own page in it, which the agent must not learn about.
        if (!bridge.accessOf(tab)) throw new Error(`The person took back tab ${tabId} while it loaded, so you cannot use it.`);
        const title = titleOf(wc);
        return textResult(`Opened tabId ${tabId}: ${landed}${title ? `\nTitle: ${title}` : ''}`);
      }),

    tool('navigate',
      'Load a URL in a tab, or go back, forward or reload. Give exactly one of url or action. Waits for the page to load.',
      objectSchema({
        tabId: TAB_ID,
        url: { type: 'string', maxLength: MAX_URL, description: 'Absolute http:// or https:// URL to load.' },
        action: { type: 'string', enum: ['back', 'forward', 'reload'] },
      }, ['tabId']),
      { openWorldHint: true },
      async ({ tabId, url, action }, ctx) => {
        if (url !== undefined && action !== undefined) throw new Error('Give either url or action, not both.');
        if (url === undefined && action === undefined) throw new Error('Give a url, or an action: back, forward or reload.');
        const target = url !== undefined ? checkedUrl(bridge, url) : null;
        const { tab, wc, signal } = await useTab(tabId, ctx);
        if (target) {
          bridge.activity(tabId, `Opening ${where(target)}`);
          if (typeof tab.load === 'function') tab.load(target);
          else wc.loadURL(target).catch(() => { /* the page shows the error */ });
        } else if (action === 'reload') {
          bridge.activity(tabId, 'Reloading');
          wc.reload();
        } else {
          // The page to go to is checked first: the tab's history can hold an
          // internal page or a blocked site from before it was handed over.
          const back = action === 'back';
          const history = wc.navigationHistory;
          const entry = history ? historyEntry(history, back ? -1 : 1) : null;
          if (!entry) throw new Error(back ? 'There is no earlier page in this tab.' : 'There is no later page in this tab.');
          const check = policy.checkAgentUrl(entry.url, bridge.blockedHosts());
          // The address is left out: a blocked site's URL can carry tokens.
          if (!check.ok) {
            throw new Error(`The ${back ? 'earlier' : 'later'} page in this tab is one agents cannot use, so you cannot go ${action} to it. ${check.reason}`);
          }
          bridge.activity(tabId, back ? 'Going back' : 'Going forward');
          // goToIndex lands on exactly the entry checked above; goBack and
          // goForward may skip entries a page added without a user gesture.
          if (typeof history.goToIndex === 'function') history.goToIndex(entry.index);
          else if (back) history.goBack();
          else history.goForward();
        }
        await driver.settle(wc, NAV_SETTLE_MS, { signal });
        const now = urlOf(wc);
        const after = now ? policy.checkAgentUrl(now, bridge.blockedHosts()) : { ok: true };
        // As in open_tab, the address is left out: a redirect to a blocked site can carry tokens in its URL.
        if (!after.ok) throw new Error(`Tab ${tabId} ended up on a page agents cannot use, so you cannot use it. ${after.reason}`);
        const title = titleOf(wc);
        return textResult(`Now at ${now || target || '(unknown)'}${title ? `\nTitle: ${title}` : ''}`);
      }),

    tool('snapshot',
      'Describe the page: its interactive elements, each with a ref like e12 for click, type and select_option, '
      + 'then the visible text. Take a new snapshot after the page changes; refs from an earlier page stop working. '
      + 'Values of password and payment fields show as [hidden].',
      objectSchema({ tabId: TAB_ID }, ['tabId']),
      { readOnlyHint: true },
      async ({ tabId }, ctx) => {
        const { wc, signal } = await useTab(tabId, ctx);
        bridge.activity(tabId, 'Looking at the page');
        return textResult(formatSnapshot(await driver.snapshot(wc, { signal })));
      }),

    tool('click',
      'Click an element by its ref from the latest snapshot, with a real mouse click. A new tab the page opens '
      + 'because of the click is yours, in the background; the result gives its tabId.',
      objectSchema({ tabId: TAB_ID, ref: REF }, ['tabId', 'ref']),
      {},
      async ({ tabId, ref }, ctx) => {
        const { wc, signal } = await useTab(tabId, ctx);
        bridge.activity(tabId, `Clicking ${ref}`);
        const startedAt = Date.now();
        const info = await driver.click(wc, ref, { signal });
        let text = `Clicked ${label(info, ref)}\nURL: ${urlOf(wc)}`;
        if (info && info.coveredBy) text += `\nNote: ${info.coveredBy} was on top of it, so the click may have gone there.`;
        if (info && info.via === 'dom') text += '\nNote: the tab is in the background, so this was a simulated click; a few sites ignore those.';
        // Tabs the page opened while the agent clicked (target=_blank links,
        // window.open) are the agent's, behind the person's current tab.
        for (const id of bridge.openedFrom(tabId, startedAt)) {
          text += `\nOpened new tab ${id} in the background (you can use it).`;
        }
        return textResult(text);
      }),

    tool('type',
      'Type text into a text field by ref. Replaces what is in the field unless clear is false; set submit to press '
      + 'Enter afterwards. Date and time fields take their value in ISO form, for example 2026-12-24 or 14:30. '
      + 'Password, one-time-code and payment card fields are refused: the person fills those in.',
      objectSchema({
        tabId: TAB_ID,
        ref: REF,
        text: { type: 'string', maxLength: MAX_TYPE, description: 'Text to type. An empty string with clear empties the field.' },
        submit: { type: 'boolean', default: false, description: 'Press Enter after typing.' },
        clear: { type: 'boolean', default: true, description: 'Replace the existing content (default) instead of adding to it.' },
      }, ['tabId', 'ref', 'text']),
      {},
      async ({ tabId, ref, text, submit = false, clear = true }, ctx) => {
        const { wc, signal } = await useTab(tabId, ctx);
        bridge.activity(tabId, `Typing into ${ref}`);
        const info = await driver.typeText(wc, ref, text, { clear, submit, signal });
        const enter = submit ? ' and pressed Enter' : '';
        // Date and time pickers get their value set rather than typed.
        if (info && info.valueSet) {
          return textResult(`Set ${label(info, ref)} to ${JSON.stringify(String(info.value || ''))}${enter}\nURL: ${urlOf(wc)}`);
        }
        const count = `${text.length} character${text.length === 1 ? '' : 's'}`;
        return textResult(`Typed ${count} into ${label(info, ref)}${enter}\nURL: ${urlOf(wc)}`);
      }),

    tool('press_key',
      'Press a key. It goes to the element that has focus (click or type into an element first to focus it).',
      objectSchema({ tabId: TAB_ID, key: { type: 'string', enum: KEY_NAMES } }, ['tabId', 'key']),
      {},
      async ({ tabId, key }, ctx) => {
        const { wc, signal } = await useTab(tabId, ctx);
        bridge.activity(tabId, `Pressing ${key}`);
        await driver.pressKey(wc, key, { signal });
        return textResult(`Pressed ${key}\nURL: ${urlOf(wc)}`);
      },
      (args) => {
        // Accept "enter" for "Enter"; the enum check then sees the canonical name.
        if (!args || typeof args !== 'object' || typeof args.key !== 'string') return args;
        const canonical = KEY_NAMES.find((k) => k.toLowerCase() === args.key.trim().toLowerCase());
        return canonical ? { ...args, key: canonical } : args;
      }),

    tool('select_option',
      'Choose an option in a dropdown list (<select>) by ref, matching the option\'s value or its visible label.',
      objectSchema({
        tabId: TAB_ID,
        ref: REF,
        value: { type: 'string', maxLength: 1000, description: 'The option\'s value or visible label (case-insensitive).' },
      }, ['tabId', 'ref', 'value']),
      {},
      async ({ tabId, ref, value }, ctx) => {
        const { wc, signal } = await useTab(tabId, ctx);
        bridge.activity(tabId, `Choosing "${short(value, 30)}" in ${ref}`);
        const res = await driver.selectOption(wc, ref, value, { signal });
        const chosen = res && res.label != null ? res.label : value;
        return textResult(`Selected ${JSON.stringify(chosen)} in ${label(res, ref)}`);
      }),

    tool('scroll',
      'Scroll the page up or down by a number of screens (default 1).',
      objectSchema({
        tabId: TAB_ID,
        direction: { type: 'string', enum: ['up', 'down'] },
        amount: { type: 'number', minimum: 0.1, maximum: 10, default: 1, description: 'Screens to scroll.' },
      }, ['tabId', 'direction']),
      {},
      async ({ tabId, direction, amount = 1 }, ctx) => {
        const { wc, signal } = await useTab(tabId, ctx);
        bridge.activity(tabId, `Scrolling ${direction}`);
        const res = (await driver.scroll(wc, direction, amount, { signal })) || {};
        const what = res.container ? 'the main panel' : 'the page';
        const edge = res.atBottom ? ' (at the bottom)' : res.atTop ? ' (at the top)' : '';
        if (res.moved === false) {
          return textResult(`Could not scroll ${direction}: ${what} is already at the ${direction === 'up' ? 'top' : 'bottom'}.`);
        }
        const pos = Number.isFinite(res.scrollY) ? `; now ${res.scrollY} px from the top${edge}` : edge;
        return textResult(`Scrolled ${what} ${direction}${pos}.`);
      }),

    tool('read_page',
      'Read the page\'s visible text (with title and URL). Use snapshot to find elements to act on.',
      objectSchema({
        tabId: TAB_ID,
        maxChars: { type: 'integer', minimum: 100, maximum: 100000, default: 20000 },
      }, ['tabId']),
      { readOnlyHint: true },
      async ({ tabId, maxChars = 20000 }, ctx) => {
        const { wc, signal } = await useTab(tabId, ctx);
        bridge.activity(tabId, 'Reading the page');
        return textResult(formatPageText(await driver.readText(wc, { maxChars, signal })));
      }),

    tool('wait_for',
      'Wait until text appears on the page (case-insensitive), up to timeoutMs. Without text, just wait timeoutMs. '
      + `At most ${WAIT_MAX_MS} ms.`,
      objectSchema({
        tabId: TAB_ID,
        text: { type: 'string', minLength: 1, maxLength: 500 },
        timeoutMs: { type: 'integer', minimum: 0, maximum: WAIT_MAX_MS, default: 10000 },
      }, ['tabId']),
      { readOnlyHint: true },
      async ({ tabId, text, timeoutMs = 10000 }, ctx) => {
        const { wc, signal } = await useTab(tabId, ctx);
        bridge.activity(tabId, text ? `Waiting for "${short(text, 30)}"` : 'Waiting');
        const res = (await driver.waitFor(wc, { text, timeoutMs, signal })) || {};
        const seconds = (ms) => `${Math.round((Number(ms) || 0) / 100) / 10} s`;
        if (!text) return textResult(`Waited ${seconds(timeoutMs)}.`);
        if (!res.found && res.loading) {
          throw new Error(`The page was still loading after ${seconds(timeoutMs)}, so ${JSON.stringify(text)} could not be looked for. `
            + 'Call wait_for again, or reload the page with navigate {action: "reload"}.');
        }
        if (!res.found) throw new Error(`${JSON.stringify(text)} did not appear within ${seconds(timeoutMs)}.`);
        return textResult(`Found ${JSON.stringify(text)} after ${seconds(res.elapsedMs)}.`);
      }),

    tool('screenshot',
      'Take a JPEG screenshot of the visible part of the tab. Password, payment and one-time-code fields, and '
      + 'embedded frames from other sites, are blacked out.',
      objectSchema({ tabId: TAB_ID }, ['tabId']),
      { readOnlyHint: true },
      async ({ tabId }, ctx) => {
        const { wc, signal } = await useTab(tabId, ctx);
        bridge.activity(tabId, 'Taking a screenshot');
        const shot = await driver.screenshot(wc, { signal });
        const content = [{ type: 'image', data: shot.data, mimeType: 'image/jpeg' }];
        const note = formatHidden(shot.hidden);
        if (note) content.push({ type: 'text', text: note });
        return { content };
      }),

    tool('release_tab',
      'Give the tab back to the person when you are done with it. You cannot use it again unless they hand it over.',
      objectSchema({ tabId: TAB_ID }, ['tabId']),
      {},
      async ({ tabId }, ctx) => {
        const { tab } = await useTab(tabId, ctx);
        bridge.activity(tabId, 'Giving the tab back');
        bridge.takeBack(tab, 'agent');
        return textResult(`Tab ${tabId} is back with the person. You can no longer use it.`);
      }),
  ];
}

module.exports = { createTools, validate };
