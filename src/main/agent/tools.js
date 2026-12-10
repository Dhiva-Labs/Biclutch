'use strict';

// MCP tool definitions for agent mode. Handlers validate their own arguments,
// because MCP clients do not reliably enforce inputSchema, and reach a tab
// only through bridge.requireTab, which applies the access rules.
//
// requireTab names the target's kind: a Chromium tab ('tab', worked through
// page-driver.js on its webContents) or a background tab ('background', a
// page in the local Obscura engine, worked through the background driver).
// Both drivers have the same function names and result shapes, so every tool
// routes by kind; only navigate and release_tab differ.

const policy = require('./policy');
const { formatSnapshot, formatTabs, formatPageText, formatHidden } = require('./format');
const { KEY_NAMES, WORLD_ID } = require('./page-driver');
const { CALL_TIMEOUT_MS } = require('./mcp-server');

const NAV_SETTLE_MS = 15000;
const MAX_URL = 8192;
const MAX_TYPE = 10000;
const WAIT_MAX_MS = 30000;
// Looking up a field's form before Enter is pressed: how long to wait for a
// loading page, then for the page to answer, before asking the person anyway.
const FORM_LOOKUP_LOAD_MS = 5000;
const FORM_LOOKUP_MS = 3000;

const NO_ANSWER = 'The person did not answer in time; ask them in chat before trying again.';

// ---------- risky actions (docs/agent-mode.md, "Approval prompts") ----------

// Words on a control that commits something the person may not want done for
// them: spending money, sending or posting, deleting, booking, agreeing.
const RISKY_WORDS = [
  'buy', 'purchase', 'order', 'check out', 'checkout', 'pay', 'payment', 'donate', 'subscribe', 'unsubscribe',
  'confirm', 'send', 'post', 'repost', 'publish', 'tweet', 'retweet', 'reply', 'share', 'delete', 'remove',
  'erase', 'deactivate', 'transfer', 'withdraw', 'book', 'reserve', 'sign', 'accept', 'agree',
];
const RISKY_RE = new RegExp(`\\b(?:${RISKY_WORDS.map((w) => w.replace(' ', '[\\s-]*')).join('|')})\\b`, 'i');
// Phrases with one of those words that only sign in or look something up.
const SAFE_PHRASES = new RegExp([
  '\\bsign[\\s-]*(?:in|up|out|on|off)\\b',
  '\\b(?:order|purchase|booking)s?\\s+(?:history|status|details|summary)\\b',
  '\\b(?:track|view|find)\\s+(?:your\\s+|my\\s+|an?\\s+)?(?:order|booking)s?\\b',
].join('|'), 'gi');
// Words on a text field whose Enter may send what was typed (chat and comment boxes).
const COMPOSER_RE = /\b(?:message|comment|reply|chat|tweet|post|send|compose)\b/i;
// Controls that only take input; clicking one acts on nothing.
const FIELD_ROLES = new Set(['textbox', 'searchbox', 'combobox', 'listbox', 'spinbutton', 'slider']);
const TEXT_INPUT_TYPES = new Set(['', 'text', 'search', 'email', 'url', 'tel', 'password', 'number']);
// Roles whose element acts when Enter (or Space, except links) is pressed on it.
const PRESSABLE_ROLES = new Set([
  'button', 'link', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'checkbox', 'radio', 'switch', 'tab', 'option',
]);
// <input> types that are buttons: Enter on one presses it alone. Enter on any
// other input in a form (a checkbox, a radio button) submits the form.
const BUTTON_INPUT_TYPES = new Set(['submit', 'button', 'image', 'reset']);
// Focus inside one of these (a frame from another site) can't be looked into.
const FRAME_TAGS = new Set(['iframe', 'frame', 'fencedframe', 'object', 'embed']);
// Long link text is a headline or a result ("How to delete your account"),
// not an action; buttons say what they do in a few words.
const MAX_LINK_WORDS = 4;
const MAX_NAME_WORDS = 10;

function clean(text) {
  return String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
}

function words(text) {
  const s = clean(text);
  return s ? s.split(' ').length : 0;
}

/** The risky word in `text` ("order" in "Place your order"), lower-cased, or ''. */
function riskyWord(text) {
  const s = clean(text).replace(SAFE_PHRASES, ' ');
  const m = s.match(RISKY_RE);
  return m ? m[0].toLowerCase().replace(/[\s-]+/g, ' ') : '';
}

/** Text for the person, without double quotes (the refusal wraps it in them). */
function quote(text, max = 60) {
  return `“${short(clean(text).replace(/"/g, '\''), max)}”`;
}

function isTextField(info) {
  const role = String(info.role || '').toLowerCase();
  const tag = String(info.tag || '').toLowerCase();
  const type = String(info.type || '').toLowerCase();
  return FIELD_ROLES.has(role) || tag === 'select' || tag === 'textarea'
    || (tag === 'input' && TEXT_INPUT_TYPES.has(type)) || info.editable === true;
}

/** The risky name a press on `info` would act on, or ''. */
function pressedName(info) {
  if (!info || typeof info !== 'object' || isTextField(info)) return '';
  const role = String(info.role || '').toLowerCase();
  const limit = role === 'link' ? MAX_LINK_WORDS : MAX_NAME_WORDS;
  for (const candidate of [info.name, info.value, info.text]) {
    const name = clean(candidate);
    if (name && words(name) <= limit && riskyWord(name)) return name;
  }
  return '';
}

/**
 * What a click on the element `info` describes (driver.elementCenter: role,
 * name, tag, type) would do, for the approval prompt, or '' when not risky.
 */
function clickRisk(info) {
  const name = pressedName(info);
  if (name) return `click ${quote(name)}`;
  const over = riskyCover(info);
  if (over) {
    const own = clean(info.name);
    return `click ${own ? quote(own, 40) : 'an element'}, which may press ${quote(over)} on top of it`;
  }
  return '';
}

/** The risky name of something on top of the element that takes the click (coveredBy: `tag#id "name"`), or ''. */
function riskyCover(info) {
  const cover = info && typeof info.coveredBy === 'string' ? info.coveredBy.match(/"(.+)"\s*$/) : null;
  const over = cover ? clean(cover[1]) : '';
  return over && words(over) <= MAX_NAME_WORDS && riskyWord(over) ? over : '';
}

/**
 * What changed between the element as the person was asked about it and as
 * it is now, when the change makes the click do something else risky (a
 * Delete dialog now on top of the approved button), or ''.
 */
function clickChange(before, after) {
  const name = pressedName(after);
  if (name && name !== pressedName(before)) return `the element now reads ${quote(name)}`;
  const over = riskyCover(after);
  if (over && over !== riskyCover(before)) return `${quote(over)} is now on top of the element and would take the click`;
  return '';
}

/** The first risky submit control name in `context.submits`, or ''. */
function riskySubmit(context) {
  const submits = context && Array.isArray(context.submits) ? context.submits : [];
  return submits.map(clean).find((name) => name && words(name) <= MAX_NAME_WORDS && riskyWord(name)) || '';
}

/**
 * What pressing Enter (type with submit, press_key Enter) or Space would do,
 * or '' when not risky. `context` is { field, form, submits } from the page:
 * the field typed into or the focused element ({ tag, type, role, name,
 * editable }), whether it is in a form, and the names of that form's submit
 * controls. Without a context (the page could not be asked) or with focus in
 * a frame from another site, what the key does is unknown, and that is asked
 * about too; `site` (the tab's host) names the page in that question.
 */
function submitRisk({ action = 'press_key', key = 'Enter', context, site = '' } = {}) {
  const typing = action === 'type';
  if (key !== 'Enter' && (typing || key !== 'Space')) return '';
  const where = site ? `on ${clean(site).replace(/"/g, '')}` : 'on this page';
  const unchecked = 'Biclutch could not check what that does';
  if (!context || typeof context !== 'object') {
    return typing ? `type into a field ${where} and press Enter (${unchecked})` : `press ${key} ${where} (${unchecked})`;
  }
  const field = context.field;
  // No field: the ref is gone (the action reports it) or nothing has focus.
  if (!field || typeof field !== 'object') return '';
  const role = String(field.role || '').toLowerCase();
  const tag = String(field.tag || '').toLowerCase();
  const type = String(field.type || '').toLowerCase();
  if (FRAME_TAGS.has(tag)) {
    return typing ? `type into a frame ${where} and press Enter (${unchecked})` : `press ${key} in a frame ${where} (${unchecked})`;
  }
  const textField = isTextField(field);
  const buttonLike = tag === 'button' || (tag === 'input' && BUTTON_INPUT_TYPES.has(type));
  const pressable = PRESSABLE_ROLES.has(role) || buttonLike || tag === 'a'
    || (tag === 'input' && (type === 'checkbox' || type === 'radio'));
  // Enter or Space on a focused button presses it, like a click. Enter on a
  // checkbox or radio button submits its form instead (said below, if risky).
  if (!typing && pressable && !textField) {
    if (key === 'Space' && (role === 'link' || tag === 'a')) return '';
    const formInput = tag === 'input' && !buttonLike;
    const name = pressedName(field);
    if (name && !(formInput && key === 'Enter' && riskySubmit(context))) return `press ${key} on ${quote(name)}`;
    if (!formInput) return '';
  }
  if (key !== 'Enter') return '';
  // Enter in a text field, or on any other <input> in a form (a checkbox, a
  // radio button), submits the form through its default button.
  if (!textField && (typing || tag !== 'input' || buttonLike)) return '';
  const fieldName = clean(field.name);
  const kind = type === 'checkbox' ? 'a checkbox' : type === 'radio' ? 'a radio button' : 'a field';
  const named = fieldName ? quote(fieldName, 40) : kind;
  const what = typing ? `type into ${named} and press Enter`
    : textField ? `press Enter in ${named}` : `press Enter on ${named}`;
  const risky = riskySubmit(context);
  if (risky) return `${what}, which submits ${quote(risky)}`;
  // A chat or comment box outside a form (or in one without a submit button)
  // usually sends on Enter.
  const submits = Array.isArray(context.submits) ? context.submits : [];
  if (textField && !submits.length && fieldName && COMPOSER_RE.test(fieldName) && !/\bsearch\b/i.test(fieldName)
    && role !== 'searchbox' && type !== 'search') {
    return `${what}, which may send it`;
  }
  return '';
}

/**
 * Runs in the page, in the driver's isolated world: the field `ref` names (or
 * the focused element when `ref` is empty) and the submit controls of its form.
 */
function submitContextOp(ref) {
  const tidy = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, 120);
  const textOf = (n) => tidy(n.innerText != null ? n.innerText : n.textContent);
  const attr = (n, name) => (typeof n.getAttribute === 'function' ? n.getAttribute(name) || '' : '');
  let el = null;
  if (ref) {
    const state = globalThis.__biclutch;
    el = state && state.refs ? state.refs.get(ref) : null;
    if (!el || !el.isConnected) return { gone: true, field: null, form: false, submits: [] };
  } else {
    el = document.activeElement;
    for (let i = 0; el && i < 20; i++) {
      let inner = el.shadowRoot ? el.shadowRoot.activeElement : null;
      if (!inner && (el.localName === 'iframe' || el.localName === 'frame')) {
        try { inner = el.contentDocument ? el.contentDocument.activeElement : null; } catch { inner = null; }
      }
      if (!inner || inner === el) break;
      el = inner;
    }
    if (!el || el === document.body || el === document.documentElement) return { field: null, form: false, submits: [] };
  }
  const typeOf = (n) => (n.localName === 'input' || n.localName === 'button' ? String(n.type || '').toLowerCase() : '');
  const nameOf = (n) => {
    const tag = n.localName;
    const type = tag === 'input' ? typeOf(n) : '';
    let s = tidy(attr(n, 'aria-label'));
    const ids = tidy(attr(n, 'aria-labelledby'));
    if (!s && ids) {
      s = tidy(ids.split(' ').map((id) => {
        const t = document.getElementById(id);
        return t ? textOf(t) : '';
      }).join(' '));
    }
    if (!s && n.labels && n.labels.length) s = tidy(Array.from(n.labels).map(textOf).join(' '));
    if (!s && (type === 'submit' || type === 'button' || type === 'reset')) s = tidy(n.value) || (type === 'submit' ? 'Submit' : '');
    if (!s && type === 'image') s = tidy(attr(n, 'alt'));
    if (!s && tag !== 'input' && tag !== 'textarea' && tag !== 'select' && !n.isContentEditable) s = textOf(n);
    if (!s) s = tidy(attr(n, 'placeholder') || attr(n, 'aria-placeholder') || attr(n, 'title'));
    if (!s && tag === 'button') s = tidy(n.value);
    return s.slice(0, 80);
  };
  const tag = el.localName || '';
  const type = typeOf(el);
  let role = tidy(attr(el, 'role')).toLowerCase().split(' ')[0];
  if (!role) {
    if (tag === 'a') role = 'link';
    else if (tag === 'button' || (tag === 'input' && ['submit', 'button', 'image', 'reset'].includes(type))) role = 'button';
    else if (tag === 'input' && (type === 'checkbox' || type === 'radio')) role = type;
    else if (tag === 'input' && type === 'search') role = 'searchbox';
    else if (tag === 'textarea' || tag === 'input' || el.isContentEditable) role = 'textbox';
    else if (tag === 'select') role = 'combobox';
    else role = tag;
  }
  const editable = tag === 'textarea' || !!el.isContentEditable
    || (tag === 'input' && !['submit', 'button', 'image', 'reset', 'checkbox', 'radio', 'file', 'hidden', 'range', 'color'].includes(type));
  let form = el.form || null;
  if (!form && typeof el.closest === 'function') {
    try { form = el.closest('form'); } catch { form = null; }
  }
  const submits = [];
  if (form && form.elements) {
    for (const c of Array.from(form.elements)) {
      const ct = typeOf(c);
      if ((c.localName === 'button' && ct === 'submit') || (c.localName === 'input' && (ct === 'submit' || ct === 'image'))) {
        submits.push(nameOf(c));
        if (submits.length >= 10) break;
      }
    }
  }
  return { field: { tag, type, role, name: nameOf(el), editable }, form: !!form, submits };
}

function delay(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    if (timer.unref) timer.unref();
  });
}

/**
 * The page's answer to submitContextOp, or null when it can't be had (a page
 * still loading or not answering, a test double); submitRisk then asks the
 * person anyway. Never throws: the action itself reports a stale ref or a
 * closed tab.
 */
async function pageSubmitContext(wc, ref, signal) {
  if (!wc || typeof wc.executeJavaScriptInIsolatedWorld !== 'function') return null;
  const loading = () => {
    try {
      return !wc.getURL() || (typeof wc.isLoadingMainFrame === 'function' && wc.isLoadingMainFrame() === true);
    } catch {
      return true;
    }
  };
  // Electron holds isolated-world calls until a loading page has finished.
  const end = Date.now() + FORM_LOOKUP_LOAD_MS;
  while (loading()) {
    if (Date.now() > end || (signal && signal.aborted)) return null;
    await delay(100);
  }
  const code = `(${submitContextOp.toString()})(${JSON.stringify(ref || '')})`;
  let timer = null;
  try {
    const value = await Promise.race([
      Promise.resolve().then(() => wc.executeJavaScriptInIsolatedWorld(WORLD_ID, [{ code }])),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(null), FORM_LOOKUP_MS);
        if (timer.unref) timer.unref();
      }),
    ]);
    return value && typeof value === 'object' ? value : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function stopReason(signal) {
  const reason = signal && signal.reason;
  return reason instanceof Error ? reason : new Error('The action was stopped.');
}

function errorResult(text) {
  return { content: [{ type: 'text', text }], isError: true };
}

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

/** The tab's host, for the person ("shop.example"), or ''. */
function siteOf(wc) {
  try { return new URL(urlOf(wc)).host; } catch { return ''; }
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

/** `text` with " (background)" at the end of its first line when `target` is a background tab. */
function say(target, text) {
  if (!target || target.kind !== 'background') return text;
  const nl = text.indexOf('\n');
  return nl < 0 ? `${text} (background)` : `${text.slice(0, nl)} (background)${text.slice(nl)}`;
}

const tabQueues = new WeakMap(); // bridge -> Map(tabId -> queue tail)

/**
 * `driver` works Chromium tabs (page-driver.js); background tabs go to
 * `options.backgroundDriver`, else to the bridge's (bridge.backgroundDriver()).
 */
function createTools(bridge, driver = require('./page-driver'), { backgroundDriver } = {}) {
  if (!bridge) throw new TypeError('createTools needs a bridge');

  function backgroundDriverNow() {
    const bg = backgroundDriver || (typeof bridge.backgroundDriver === 'function' ? bridge.backgroundDriver() : null);
    if (!bg) throw new Error('Background tabs are not available in this copy of Biclutch.');
    return bg;
  }

  /**
   * The tab a tool works on: { kind, page, driver, signal, tab, win, wc }.
   * `page` is what the driver takes (the webContents, or the background
   * driver's tab); tab, win and wc are set for Chromium tabs only.
   */
  async function useTab(tabId, ctx) {
    const target = await bridge.requireTab(tabId);
    const signal = anySignal(target.signal, ctx && ctx.signal);
    if (target.kind === 'background') {
      return {
        kind: 'background', page: target.handle, driver: backgroundDriverNow(), signal, tab: null, win: null, wc: null,
      };
    }
    const { tab, win } = target;
    const wc = target.wc || tab.wc;
    return { kind: 'tab', page: wc, driver, signal, tab, win, wc };
  }

  /**
   * Asks the person before a risky action (`text` says what it would do),
   * within the call's `deadline` (ms since the epoch). Resolves
   * { refused, asked }: refused is null to go ahead, or the MCP error result
   * to return instead; asked says whether the person was asked at all. A take-back, a closed tab or a cancelled call
   * rejects with its reason.
   */
  async function confirmRisky(tabId, text, signal, deadline) {
    let outcome;
    if (typeof bridge.approval === 'function') {
      outcome = await bridge.approval(tabId, text, { signal, deadline });
    } else if (typeof bridge.requestApproval === 'function') {
      outcome = { allow: await bridge.requestApproval(tabId, text, { signal, deadline }) === true, reason: 'denied' };
    } else {
      // Nothing can ask the person, so the action is not taken for them.
      return { refused: errorResult(`The person has not allowed "${text}"; ask them in chat.`), asked: false };
    }
    if (outcome && outcome.allow === true) return { refused: null, asked: outcome.reason !== 'off' };
    if (signal && signal.aborted) throw stopReason(signal);
    const why = outcome && outcome.reason === 'timeout' ? NO_ANSWER : `The person said no to "${text}".`;
    return { refused: errorResult(why), asked: true };
  }

  /**
   * Asks before a risky action, then looks again before it is taken: the
   * person can take a while to answer, and by then a dialog may sit on top of
   * the approved button or focus may have moved. `measure` resolves
   * { text, ... } (text: what the action would do, '' when not risky);
   * `changed(before, now)` says how a new measurement differs in a way that
   * makes the action do something else risky, or ''. Resolves null to go
   * ahead, or the MCP error result to return instead.
   */
  async function askFirst(tabId, ctx, signal, measure, changed) {
    const before = await measure();
    if (!before || !before.text) return null;
    const { refused, asked } = await confirmRisky(tabId, before.text, signal, ctx && ctx.deadline);
    if (refused || !asked) return refused;
    const change = changed(before, await measure());
    if (!change) return null;
    bridge.activity(tabId, 'Stopped: the page changed after you allowed it');
    return errorResult(`The page changed while the person was being asked: ${change}. Nothing was done; `
      + 'take a new snapshot and try again.');
  }

  // For type with submit and press_key: the question changed, to something still risky.
  const keyChange = (before, now) => (now.text && now.text !== before.text ? `it would now ${now.text}` : '');

  /** submitContextOp's answer for `ref` (or the focused element), from the driver when it offers one. */
  async function submitContext(target, ref, signal) {
    const d = target.driver;
    if (typeof d.submitContext === 'function') {
      try { return await d.submitContext(target.page, ref || null, { signal }); } catch { return null; }
    }
    if (target.kind === 'background') return null;
    return pageSubmitContext(target.page, ref, signal);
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
      // The MCP server gives up on a call after CALL_TIMEOUT_MS: a question to
      // the person must end before then, however long the call has waited.
      const startedAt = Date.now();
      const input = validate(prepare ? prepare(args) : args, inputSchema);
      const given = ctx && Number(ctx.deadline);
      const context = { ...(ctx || {}), deadline: given > 0 ? given : startedAt + CALL_TIMEOUT_MS };
      if (input.tabId === undefined) return run(input, context);
      return oneAtATime(input.tabId, context.signal, () => run(input, context));
    },
  });

  return [
    tool('list_tabs',
      'List the browser tabs you may use, with their tabId, title, URL and access: "shared" (the person handed it '
      + 'to you) or "agent" (you opened it with open_tab). Background tabs (open_tab with background: true) are '
      + 'marked "background". Pass the tabId to the other tools.',
      objectSchema({}),
      { readOnlyHint: true },
      async () => {
        const list = await bridge.listAccessible();
        const tabs = Array.isArray(list) ? list : [];
        const background = tabs.some((t) => t && t.kind === 'background');
        // format.js prints the access in brackets: "(agent, background)".
        const shown = background ? tabs.map((t) => (t && t.kind === 'background' ? { ...t, access: `${t.access}, background` } : t)) : list;
        const text = formatTabs(shown);
        return textResult(background
          ? `${text}\nBackground tabs run in a hidden local engine; the person does not see them. release_tab closes one.`
          : text);
      }),

    tool('open_tab',
      'Open a new tab at an http(s) URL, behind the person\'s current tab, in their browser session (their sign-ins '
      + 'apply). Returns the new tabId. Sites the person has blocked are refused. Set background to true to work in a '
      + 'hidden local engine without opening a visible tab; the site\'s sign-in is copied in. Some sites (video, live '
      + 'chat, heavy web apps) may not work there.',
      objectSchema({
        url: { type: 'string', maxLength: MAX_URL, description: 'Absolute http:// or https:// URL.' },
        background: {
          type: 'boolean',
          default: false,
          description: 'Open the page in a hidden local engine instead of a visible tab, with the site\'s sign-in copied in.',
        },
      }, ['url']),
      { openWorldHint: true },
      async ({ url, background = false }, ctx) => {
        const target = checkedUrl(bridge, url);
        if (background) {
          if (typeof bridge.openBackgroundTab !== 'function') throw new Error('Background tabs are not available in this copy of Biclutch.');
          const opened = await bridge.openBackgroundTab(target, { signal: ctx.signal });
          const bgId = opened && opened.tabId;
          if (bgId == null) throw new Error('The background tab could not be opened.');
          bridge.activity(bgId, `Opened ${where(target)} in the background`, 'access');
          // The driver checked the address it landed on before handing the tab over.
          const title = (opened && opened.title) || '';
          return textResult(`Opened tabId ${bgId} (background): ${(opened && opened.url) || target}${title ? `\nTitle: ${title}` : ''}\n`
            + 'It runs in a hidden local engine, so the person does not see it. Call release_tab when you are done; it closes the tab.');
        }
        const tab = await bridge.openTab(target);
        const wc = tab && tab.wc;
        const tabId = tab && tab.id != null ? tab.id : wc && wc.id;
        if (tabId == null) throw new Error('The tab could not be opened.');
        bridge.activity(tabId, `Opened ${where(target)}`, 'access');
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
        const on = await useTab(tabId, ctx);
        const { tab, wc, signal } = on;
        if (on.kind === 'background') {
          bridge.activity(tabId, target ? `Opening ${where(target)}`
            : action === 'reload' ? 'Reloading' : action === 'back' ? 'Going back' : 'Going forward');
          // The background driver checks the address before it goes (the
          // history entry, for back and forward) and every page it lands on;
          // its errors leave out a blocked page's address.
          const res = (await on.driver.navigate(on.page, target ? { url: target, signal } : { action, signal })) || {};
          const now = res.url || urlOf(on.page);
          const title = res.title || titleOf(on.page);
          return textResult(say(on, `Now at ${now || target || '(unknown)'}${title ? `\nTitle: ${title}` : ''}`));
        }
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
        const on = await useTab(tabId, ctx);
        bridge.activity(tabId, 'Looking at the page');
        return textResult(say(on, formatSnapshot(await on.driver.snapshot(on.page, { signal: on.signal }))));
      }),

    tool('click',
      'Click an element by its ref from the latest snapshot, with a real mouse click. A new tab the page opens '
      + 'because of the click is yours, in the background; the result gives its tabId. Clicking something that buys, '
      + 'pays, sends, posts, deletes or agrees to something first asks the person, who may say no.',
      objectSchema({ tabId: TAB_ID, ref: REF }, ['tabId', 'ref']),
      {},
      async ({ tabId, ref }, ctx) => {
        const on = await useTab(tabId, ctx);
        const { page, signal } = on;
        const d = on.driver;
        // What the click would press, looked up first: a Buy, Send or Delete
        // button waits for the person's go-ahead.
        if (typeof d.elementCenter === 'function') {
          const refused = await askFirst(tabId, ctx, signal, async () => {
            const info = await d.elementCenter(page, ref, { signal });
            return { info, text: clickRisk(info) };
          }, (before, now) => clickChange(before.info, now.info));
          if (refused) return refused;
        }
        bridge.activity(tabId, `Clicking ${ref}`);
        const startedAt = Date.now();
        const info = await d.click(page, ref, { signal });
        let text = `Clicked ${label(info, ref)}\nURL: ${urlOf(page)}`;
        if (info && info.coveredBy) text += `\nNote: ${info.coveredBy} was on top of it, so the click may have gone there.`;
        if (info && info.via === 'dom') {
          text += on.kind === 'background'
            ? '\nNote: the engine\'s mouse click did not reach the element, so this was a simulated click; a few sites ignore those.'
            : '\nNote: the tab is in the background, so this was a simulated click; a few sites ignore those.';
        }
        // Tabs the page opened while the agent clicked (target=_blank links,
        // window.open) are the agent's, behind the person's current tab.
        // Background tabs open none (the engine does not follow them).
        if (on.kind === 'tab') {
          for (const id of bridge.openedFrom(tabId, startedAt)) {
            text += `\nOpened new tab ${id} in the background (you can use it).`;
          }
        }
        return textResult(say(on, text));
      }),

    tool('type',
      'Type text into a text field by ref. Replaces what is in the field unless clear is false; set submit to press '
      + 'Enter afterwards. Date and time fields take their value in ISO form, for example 2026-12-24 or 14:30. '
      + 'Password, one-time-code and payment card fields are refused: the person fills those in. Submitting a form '
      + 'that buys, pays, sends, posts or deletes first asks the person, who may say no.',
      objectSchema({
        tabId: TAB_ID,
        ref: REF,
        text: { type: 'string', maxLength: MAX_TYPE, description: 'Text to type. An empty string with clear empties the field.' },
        submit: { type: 'boolean', default: false, description: 'Press Enter after typing.' },
        clear: { type: 'boolean', default: true, description: 'Replace the existing content (default) instead of adding to it.' },
      }, ['tabId', 'ref', 'text']),
      {},
      async ({ tabId, ref, text, submit = false, clear = true }, ctx) => {
        const on = await useTab(tabId, ctx);
        const { page, signal } = on;
        if (submit) {
          const refused = await askFirst(tabId, ctx, signal, async () => ({
            text: submitRisk({ action: 'type', key: 'Enter', context: await submitContext(on, ref, signal), site: siteOf(page) }),
          }), keyChange);
          if (refused) return refused;
        }
        bridge.activity(tabId, `Typing into ${ref}`);
        const info = await on.driver.typeText(page, ref, text, { clear, submit, signal });
        const enter = submit ? ' and pressed Enter' : '';
        // Date and time pickers get their value set rather than typed.
        if (info && info.valueSet) {
          return textResult(say(on, `Set ${label(info, ref)} to ${JSON.stringify(String(info.value || ''))}${enter}\nURL: ${urlOf(page)}`));
        }
        const count = `${text.length} character${text.length === 1 ? '' : 's'}`;
        return textResult(say(on, `Typed ${count} into ${label(info, ref)}${enter}\nURL: ${urlOf(page)}`));
      }),

    tool('press_key',
      'Press a key. It goes to the element that has focus (click or type into an element first to focus it). '
      + 'Enter or Space that would buy, pay, send, post or delete first asks the person, who may say no.',
      objectSchema({ tabId: TAB_ID, key: { type: 'string', enum: KEY_NAMES } }, ['tabId', 'key']),
      {},
      async ({ tabId, key }, ctx) => {
        const on = await useTab(tabId, ctx);
        const { page, signal } = on;
        if (key === 'Enter' || key === 'Space') {
          const refused = await askFirst(tabId, ctx, signal, async () => ({
            text: submitRisk({ action: 'press_key', key, context: await submitContext(on, null, signal), site: siteOf(page) }),
          }), keyChange);
          if (refused) return refused;
        }
        bridge.activity(tabId, `Pressing ${key}`);
        await on.driver.pressKey(page, key, { signal });
        return textResult(say(on, `Pressed ${key}\nURL: ${urlOf(page)}`));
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
        const on = await useTab(tabId, ctx);
        bridge.activity(tabId, `Choosing "${short(value, 30)}" in ${ref}`);
        const res = await on.driver.selectOption(on.page, ref, value, { signal: on.signal });
        const chosen = res && res.label != null ? res.label : value;
        return textResult(say(on, `Selected ${JSON.stringify(chosen)} in ${label(res, ref)}`));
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
        const on = await useTab(tabId, ctx);
        bridge.activity(tabId, `Scrolling ${direction}`);
        const res = (await on.driver.scroll(on.page, direction, amount, { signal: on.signal })) || {};
        const what = res.container ? 'the main panel' : 'the page';
        const edge = res.atBottom ? ' (at the bottom)' : res.atTop ? ' (at the top)' : '';
        if (res.moved === false) {
          return textResult(say(on, `Could not scroll ${direction}: ${what} is already at the ${direction === 'up' ? 'top' : 'bottom'}.`));
        }
        const pos = Number.isFinite(res.scrollY) ? `; now ${res.scrollY} px from the top${edge}` : edge;
        return textResult(say(on, `Scrolled ${what} ${direction}${pos}.`));
      }),

    tool('read_page',
      'Read the page\'s visible text (with title and URL). Use snapshot to find elements to act on.',
      objectSchema({
        tabId: TAB_ID,
        maxChars: { type: 'integer', minimum: 100, maximum: 100000, default: 20000 },
      }, ['tabId']),
      { readOnlyHint: true },
      async ({ tabId, maxChars = 20000 }, ctx) => {
        const on = await useTab(tabId, ctx);
        bridge.activity(tabId, 'Reading the page');
        return textResult(say(on, formatPageText(await on.driver.readText(on.page, { maxChars, signal: on.signal }))));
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
        const on = await useTab(tabId, ctx);
        bridge.activity(tabId, text ? `Waiting for "${short(text, 30)}"` : 'Waiting');
        const res = (await on.driver.waitFor(on.page, { text, timeoutMs, signal: on.signal })) || {};
        const seconds = (ms) => `${Math.round((Number(ms) || 0) / 100) / 10} s`;
        if (!text) return textResult(say(on, `Waited ${seconds(timeoutMs)}.`));
        if (!res.found && res.loading) {
          throw new Error(`The page was still loading after ${seconds(timeoutMs)}, so ${JSON.stringify(text)} could not be looked for. `
            + 'Call wait_for again, or reload the page with navigate {action: "reload"}.');
        }
        if (!res.found) throw new Error(`${JSON.stringify(text)} did not appear within ${seconds(timeoutMs)}.`);
        return textResult(say(on, `Found ${JSON.stringify(text)} after ${seconds(res.elapsedMs)}.`));
      }),

    tool('screenshot',
      'Take a JPEG screenshot of the visible part of the tab. Password, payment and one-time-code fields, and '
      + 'embedded frames from other sites, are blacked out.',
      objectSchema({ tabId: TAB_ID }, ['tabId']),
      { readOnlyHint: true },
      async ({ tabId }, ctx) => {
        const on = await useTab(tabId, ctx);
        bridge.activity(tabId, 'Taking a screenshot');
        const shot = await on.driver.screenshot(on.page, { signal: on.signal });
        const content = [{ type: 'image', data: shot.data, mimeType: 'image/jpeg' }];
        const note = formatHidden(shot.hidden);
        if (on.kind === 'background') {
          const first = `Tab ${tabId} (background), drawn by the local engine; some pages look a little different from Chromium.`;
          content.push({ type: 'text', text: note ? `${first}\n${note}` : first });
        } else if (note) {
          content.push({ type: 'text', text: note });
        }
        return { content };
      }),

    tool('release_tab',
      'Give the tab back to the person when you are done with it. You cannot use it again unless they hand it over. '
      + 'A background tab is closed.',
      objectSchema({ tabId: TAB_ID }, ['tabId']),
      {},
      async ({ tabId }, ctx) => {
        const on = await useTab(tabId, ctx);
        if (on.kind === 'background') {
          bridge.activity(tabId, 'Closing the background tab', 'access');
          bridge.takeBack({ id: tabId, kind: 'background' }, 'agent');
          return textResult(`Tab ${tabId} (background) is closed. You can no longer use it.`);
        }
        bridge.activity(tabId, 'Giving the tab back', 'access');
        bridge.takeBack(on.tab, 'agent');
        return textResult(`Tab ${tabId} is back with the person. You can no longer use it.`);
      }),
  ];
}

module.exports = {
  createTools, validate, riskyWord, clickRisk, submitRisk, submitContextOp, NO_ANSWER,
};
