'use strict';

// Drives one tab's webContents for the agent tools. Page code runs only in an
// isolated world, so page scripts can neither see these helpers nor tamper
// with their results; input goes in as trusted events (sendInputEvent and
// insertText), exactly as if the person used the mouse and keyboard. Only
// <select> lists and date and time pickers, which typed text does not reach,
// get their value set directly, with input and change events.

const crypto = require('crypto');
const policy = require('./policy');
const cdpTab = require('./cdp-tab');

const WORLD_ID = 1777;
const PAGE_TIMEOUT_MS = 10000;
const SETTLE_GRACE_MS = 150;
const SETTLE_POLL_MS = 100;
const WAIT_POLL_MS = 250;
const WAIT_MAX_MS = 30000;
// Lets the page handle the trusted click (focus, caret) before we select or
// type: input events and script execution travel on different channels.
const FOCUS_DELAY_MS = 100;
const KEY_DELAY_MS = 50;
// How long a click waits before checking that its mouse press reached the page.
const PRESS_CHECK_MS = 150;
// Bounds one snapshot's DOM walk so a giant page cannot stall the call.
const SCAN_LIMIT = 50000;
// A screenshot must find every sensitive field, so its walk may go further.
const MASK_SCAN_LIMIT = 200000;
// Extra CSS px blacked out around each hidden region.
const MASK_PAD = 2;
// Captures retried while the hidden regions move between the measurements.
const SHOT_ATTEMPTS = 3;
const SHOT_RETRY_MS = 150;

const CRASHED = 'The page crashed. Reload it with navigate {action: "reload"}.';
const STILL_LOADING = 'The page has not finished loading (something on it, often an ad, image or embedded frame, is '
  + 'still downloading), and it cannot be read or used until it does. Wait a few seconds and try again, reload it '
  + 'with navigate {action: "reload"}, or ask the person to stop it loading.';
const NOT_RESPONDING = 'The page did not respond in time. It may be busy or showing a dialog.';
const UNSAFE_SHOT = 'The screenshot could not be checked for password and payment fields, so none was taken. Use snapshot instead.';

// Date and time pickers ignore typed text (insertText), so `type` sets their
// value directly, in the format each one takes.
const DATE_FORMATS = {
  date: 'a date as YYYY-MM-DD, for example 2026-12-24',
  time: 'a time as HH:MM (24-hour), for example 14:30',
  'datetime-local': 'a date and time as YYYY-MM-DDTHH:MM, for example 2026-12-24T14:30',
  month: 'a month as YYYY-MM, for example 2026-12',
  week: 'a week as YYYY-Www, for example 2026-W52',
};

const ROLES = [
  'button', 'link', 'checkbox', 'radio', 'switch', 'tab', 'menuitem', 'menuitemcheckbox',
  'menuitemradio', 'option', 'combobox', 'textbox', 'searchbox', 'slider', 'spinbutton', 'treeitem',
];

// Electron accelerator key codes for sendInputEvent. Only Enter and Space
// also get a `char` event: that is what fires keypress, submits forms and
// types the space.
const KEYS = {
  Enter: { code: 'Enter', char: '\r' },
  Tab: { code: 'Tab' },
  Escape: { code: 'Escape' },
  Backspace: { code: 'Backspace' },
  Delete: { code: 'Delete' },
  ArrowUp: { code: 'Up' },
  ArrowDown: { code: 'Down' },
  ArrowLeft: { code: 'Left' },
  ArrowRight: { code: 'Right' },
  PageUp: { code: 'PageUp' },
  PageDown: { code: 'PageDown' },
  Home: { code: 'Home' },
  End: { code: 'End' },
  Space: { code: 'Space', char: ' ' },
};
const KEY_NAMES = Object.keys(KEYS);

// ---------------------------------------------------------------------------
// In-page code. pageLib and the *Op functions are serialized with
// Function#toString and run in the isolated world, so they must not use
// anything from this module's scope.
// ---------------------------------------------------------------------------

function pageLib(cfg, isSensitiveField) {
  // Survives between calls for the life of the document, and disappears on
  // navigation, which is what invalidates old refs.
  const state = globalThis.__biclutch
    || (globalThis.__biclutch = { refs: new Map(), ids: new WeakMap(), next: 1 });
  // Fields once found sensitive stay so for the life of the document: a page's
  // "Show password" toggle turns type=password into type=text.
  if (!state.secret) state.secret = new WeakSet();
  const roles = new Set(cfg.roles);
  const CHECKABLE = new Set(['checkbox', 'radio', 'switch', 'menuitemcheckbox', 'menuitemradio']);
  // Also the inputs typed text reaches. Date and time inputs are not among
  // them: their pickers ignore it, so `type` sets those (setValueOp).
  const TEXT_INPUTS = new Set(['text', 'search', 'email', 'url', 'tel', 'password', 'number']);
  const DATE_INPUTS = new Set(cfg.dateInputs);
  const NO_VALUE_INPUTS = new Set(['checkbox', 'radio', 'button', 'submit', 'reset', 'image', 'file']);
  const FRAMES = new Set(['iframe', 'frame', 'object', 'embed']);

  const clean = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  const cut = (s, n) => (s.length > n ? s.slice(0, n - 1).trimEnd() + '…' : s);
  const textOf = (node) => clean(node.innerText != null ? node.innerText : node.textContent);

  function refFor(el) {
    let ref = state.ids.get(el);
    if (!ref) {
      ref = 'e' + state.next++;
      state.ids.set(el, ref);
    }
    state.refs.set(ref, el);
    return ref;
  }

  function get(ref) {
    const el = state.refs.get(ref);
    if (!el || !el.isConnected) throw new Error('Element ' + ref + ' is gone; take a new snapshot.');
    return el;
  }

  function prune() {
    for (const [ref, el] of state.refs) if (!el.isConnected) state.refs.delete(ref);
  }

  function styleOf(el) {
    const view = (el.ownerDocument && el.ownerDocument.defaultView) || window;
    try { return view.getComputedStyle(el); } catch { return null; }
  }

  /** What policy.isSensitiveField looks at, for `el`. */
  function fieldOf(el, withGroup = true) {
    const tag = el.localName || '';
    const input = tag === 'input';
    const style = styleOf(el);
    const field = {
      tag,
      type: input ? el.type : (el.getAttribute('type') || ''),
      autocomplete: el.getAttribute('autocomplete') || '',
      name: el.getAttribute('name') || '',
      id: el.getAttribute('id') || '',
      label: clean([el.getAttribute('aria-label'), labelledBy(el), labelText(el)].join(' ')),
      placeholder: el.getAttribute('placeholder') || '',
      textSecurity: (style && (style.webkitTextSecurity
        || (typeof style.getPropertyValue === 'function' && style.getPropertyValue('-webkit-text-security')))) || '',
      maxLength: input ? el.maxLength : undefined,
    };
    // Segmented code entry: one box per character, next to each other.
    if (withGroup && input && Number(el.maxLength) === 1) {
      let box = el.parentElement;
      for (let i = 0; box && i < 3 && !field.group; i++, box = box.parentElement) {
        if (typeof box.querySelectorAll !== 'function') break;
        const others = Array.from(box.querySelectorAll('input')).filter((x) => x !== el);
        if (others.length) field.group = others.slice(0, 12).map((x) => fieldOf(x, false));
      }
    }
    return field;
  }

  function sensitive(el) {
    if (state.secret.has(el)) return true;
    if (!isSensitiveField(fieldOf(el))) return false;
    state.secret.add(el);
    return true;
  }

  /** Remembers every password input in the document before the agent acts on it. */
  function markPasswords() {
    if (typeof document.querySelectorAll !== 'function') return;
    for (const el of document.querySelectorAll('input[type=password]')) state.secret.add(el);
  }

  /** Form fields, and editing hosts, that can hold what the person typed. */
  function isField(el) {
    const tag = el.localName;
    if (tag === 'input') return el.type !== 'hidden';
    if (tag === 'textarea' || tag === 'select') return true;
    return !!el.isContentEditable && !(el.parentElement && el.parentElement.isContentEditable);
  }

  function explicitRole(el) {
    return clean(el.getAttribute('role')).toLowerCase().split(' ')[0];
  }

  function roleOf(el) {
    const explicit = explicitRole(el);
    if (roles.has(explicit)) return explicit;
    const tag = el.localName;
    if (tag === 'a') return 'link';
    if (tag === 'button' || tag === 'summary') return 'button';
    if (tag === 'textarea') return 'textbox';
    if (tag === 'select') return el.multiple || el.size > 1 ? 'listbox' : 'combobox';
    if (tag === 'input') {
      const t = el.type;
      if (t === 'checkbox' || t === 'radio') return t;
      if (t === 'button' || t === 'submit' || t === 'reset' || t === 'image') return 'button';
      if (t === 'search') return 'searchbox';
      if (t === 'range') return 'slider';
      if (t === 'number') return 'spinbutton';
      if (TEXT_INPUTS.has(t)) return 'textbox';
      return t || 'textbox';
    }
    if (el.isContentEditable) return 'textbox';
    return explicit || tag;
  }

  function isCandidate(el) {
    switch (el.localName) {
      case 'a': return el.hasAttribute('href');
      case 'button': case 'textarea': case 'select': case 'summary': return true;
      case 'input': return el.type !== 'hidden';
      default: break;
    }
    // Only the editing host, not every node inside a rich-text editor.
    if (el.isContentEditable && !(el.parentElement && el.parentElement.isContentEditable)) return true;
    return roles.has(explicitRole(el));
  }

  function inClosedDetails(el) {
    const closedAbove = (node) => (node && node.parentElement ? node.parentElement.closest('details:not([open])') : null);
    for (let d = closedAbove(el); d; d = closedAbove(d)) {
      const summary = Array.from(d.children).find((c) => c.localName === 'summary');
      if (!summary || !summary.contains(el)) return true;
    }
    return false;
  }

  /** The element's box when it is rendered and can be seen, else null. */
  function visibleRect(el) {
    if (!el.isConnected || el.closest('[inert]')) return null;
    if (typeof el.checkVisibility === 'function'
      && !el.checkVisibility({ checkVisibilityCSS: true, visibilityProperty: true })) return null;
    const style = getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') return null;
    const rect = el.getBoundingClientRect();
    if (!(rect.width > 0 && rect.height > 0)) return null;
    if (inClosedDetails(el)) return null;
    return rect;
  }

  /**
   * Visits every element of `doc` (default: this document) in document order,
   * open shadow roots included. False when it stopped at the scan limit.
   */
  function walk(visit, doc = document, limit = cfg.scanLimit) {
    let count = 0;
    const maker = typeof doc.createTreeWalker === 'function' ? doc : document;
    const go = (root) => {
      const walker = maker.createTreeWalker(root, 1 /* NodeFilter.SHOW_ELEMENT */);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        if (++count > limit) return false;
        visit(node);
        if (node.shadowRoot && !go(node.shadowRoot)) return false;
      }
      return true;
    };
    return doc.documentElement ? go(doc.documentElement) : true;
  }

  function labelledBy(el) {
    const ids = clean(el.getAttribute('aria-labelledby'));
    if (!ids) return '';
    const root = typeof el.getRootNode === 'function' ? el.getRootNode() : document;
    return clean(ids.split(' ').map((id) => {
      const target = (root && typeof root.getElementById === 'function' && root.getElementById(id))
        || document.getElementById(id);
      return target ? textOf(target) : '';
    }).join(' '));
  }

  // A <label> that wraps its control would otherwise repeat the control's
  // own text (every <option> of a wrapped <select>, for example).
  function textExcept(label, control) {
    const parts = [];
    const walker = document.createTreeWalker(label, 4 /* NodeFilter.SHOW_TEXT */);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const parent = node.parentElement;
      if (control.contains(node) || (parent && parent.closest('select, textarea, script, style'))) continue;
      parts.push(node.data);
    }
    return parts.join(' ');
  }

  function labelText(el) {
    const labels = el.labels ? Array.from(el.labels) : [];
    return clean(labels.map((l) => (l.contains(el) ? textExcept(l, el) : textOf(l))).join(' '));
  }

  function nameOf(el) {
    const tag = el.localName;
    const field = tag === 'input' || tag === 'textarea' || tag === 'select';
    const type = tag === 'input' ? el.type : '';
    let name = clean(el.getAttribute('aria-label')) || labelledBy(el);
    if (!name && field) name = labelText(el);
    if (!name && (type === 'button' || type === 'submit' || type === 'reset')) {
      name = clean(el.value) || (type === 'submit' ? 'Submit' : type === 'reset' ? 'Reset' : '');
    }
    if (!name && type === 'image') name = clean(el.getAttribute('alt'));
    if (!name && !field && !el.isContentEditable) name = textOf(el);
    if (!name) name = clean(el.getAttribute('placeholder') || el.getAttribute('aria-placeholder'));
    if (!name) name = clean(el.getAttribute('title'));
    if (!name) name = clean(el.getAttribute('alt'));
    if (!name && !field && typeof el.querySelector === 'function') {
      const inner = el.querySelector('img[alt], svg title, [aria-label], [title]');
      if (inner) {
        name = clean(inner.getAttribute('alt') || inner.getAttribute('aria-label')
          || inner.getAttribute('title') || inner.textContent);
      }
    }
    if (!name && tag === 'button') name = clean(el.value);
    return cut(name, 80);
  }

  function valueOf(el, role) {
    const tag = el.localName;
    if (tag === 'select') return Array.from(el.selectedOptions || []).map((o) => o.label || o.text).join(', ');
    if (tag === 'textarea') return el.value;
    if (tag === 'input') return NO_VALUE_INPUTS.has(el.type) ? '' : el.value;
    if (el.isContentEditable) return el.innerText;
    if (role === 'slider' || role === 'spinbutton') {
      return el.getAttribute('aria-valuetext') || el.getAttribute('aria-valuenow') || '';
    }
    return '';
  }

  function checkedOf(el, role) {
    if (el.localName === 'input' && (el.type === 'checkbox' || el.type === 'radio')) {
      return el.type === 'checkbox' && el.indeterminate ? 'mixed' : !!el.checked;
    }
    const aria = el.getAttribute('aria-checked');
    if (aria === 'true') return true;
    if (aria === 'mixed') return 'mixed';
    if (CHECKABLE.has(role)) return false;
    return undefined;
  }

  function disabledOf(el) {
    return (typeof el.matches === 'function' && el.matches(':disabled')) || el.getAttribute('aria-disabled') === 'true';
  }

  function describe(el) {
    const role = roleOf(el);
    const item = { ref: refFor(el), role, name: nameOf(el) };
    if (sensitive(el)) {
      item.redacted = true;
    } else {
      const value = cut(clean(valueOf(el, role)), 200);
      if (value) item.value = value;
    }
    const checked = checkedOf(el, role);
    if (checked !== undefined) item.checked = checked;
    if (disabledOf(el)) item.disabled = true;
    if (el.localName === 'a' && typeof el.href === 'string' && el.href && !/^javascript:/i.test(el.href)) {
      item.href = cut(el.href, 300);
    }
    return item;
  }

  /** The document inside a same-origin frame element, else null. */
  function frameDocument(el) {
    if (!el || !FRAMES.has(el.localName)) return null;
    try { return el.contentDocument || null; } catch { return null; }
  }

  /**
   * The element that really has focus, through open shadow roots and
   * same-origin frames. Focus in a closed shadow root or a cross-origin frame
   * stops at the host or the frame element.
   */
  function deepActive() {
    let active = document.activeElement;
    for (;;) {
      const inner = (active && active.shadowRoot) || frameDocument(active);
      if (!inner || !inner.activeElement) return active;
      active = inner.activeElement;
    }
  }

  function above(node) {
    if (node.parentNode) return node.parentNode;
    if (node.nodeType === 11 /* shadow root */ && node.host) return node.host;
    if (node.nodeType !== 9) return null;
    try { return (node.defaultView && node.defaultView.frameElement) || null; } catch { return null; }
  }

  /** True when `node` is `el` or inside it, crossing shadow roots and same-origin frames. */
  function owns(el, node) {
    for (let n = node; n; n = above(n)) if (n === el) return true;
    return false;
  }

  function isEditable(el) {
    if (!el) return false;
    if (el.localName === 'textarea') return true;
    if (el.localName === 'input') return TEXT_INPUTS.has(el.type);
    return !!el.isContentEditable;
  }

  /** What a click at (x, y) would hit instead of `el`, or ''. */
  function coveredBy(el, x, y) {
    const root = typeof el.getRootNode === 'function' ? el.getRootNode() : null;
    const scope = root && typeof root.elementFromPoint === 'function' ? root : document;
    const hit = typeof scope.elementFromPoint === 'function' ? scope.elementFromPoint(x, y) : null;
    if (!hit || owns(el, hit) || owns(hit, el)) return '';
    if (el.labels && Array.from(el.labels).some((l) => owns(l, hit))) return '';
    const name = nameOf(hit);
    return cut(hit.localName + (hit.id ? '#' + hit.id : '') + (name ? ' "' + name + '"' : ''), 120);
  }

  function scrollContainer(sign) {
    let best = null;
    let bestArea = 0;
    walk((el) => {
      if (el.scrollHeight <= el.clientHeight + 20) return;
      const can = sign > 0 ? el.scrollTop + el.clientHeight < el.scrollHeight - 1 : el.scrollTop > 0;
      if (!can) return;
      const overflow = getComputedStyle(el).overflowY;
      if (overflow !== 'auto' && overflow !== 'scroll' && overflow !== 'overlay') return;
      const area = el.clientWidth * el.clientHeight;
      if (area > bestArea) { best = el; bestArea = area; }
    });
    return best;
  }

  /** The file input `el` stands for: itself, the control of a <label>, or the one file input inside it; else null. */
  function fileInputOf(el) {
    const isFile = (n) => !!n && n.localName === 'input' && n.type === 'file';
    if (isFile(el)) return el;
    if (el.localName === 'label' && isFile(el.control)) return el.control;
    if (typeof el.querySelectorAll === 'function') {
      let found = [];
      try { found = Array.from(el.querySelectorAll('input[type=file]')); } catch { found = []; }
      if (found.length === 1) return found[0];
    }
    return null;
  }

  /** The element a click on `el` acts on: `el` or its nearest interactive ancestor (through open shadow roots). */
  function actionable(el) {
    let n = el;
    for (let i = 0; n && i < 12; i++) {
      if (n.nodeType === 1 && (isCandidate(n) || n.localName === 'label'
        || (typeof n.hasAttribute === 'function' && n.hasAttribute('onclick')))) return n;
      if (n.parentElement) n = n.parentElement;
      else {
        const root = typeof n.getRootNode === 'function' ? n.getRootNode() : null;
        n = root && root.host ? root.host : null;
      }
    }
    return null;
  }

  return {
    state, clean, cut, get, prune, fieldOf, sensitive, markPasswords, isField, roleOf, nameOf, isCandidate,
    visibleRect, walk, describe, frameDocument, deepActive, owns, isEditable, coveredBy, scrollContainer, styleOf,
    fileInputOf, actionable, FRAMES, DATE_INPUTS,
  };
}

function snapshotOp(lib, args) {
  // Numbering carries on from the tab's earlier documents, so a ref from a
  // page the tab has left can never name an element on this one.
  if (lib.state.next < args.base) lib.state.next = args.base;
  lib.prune();
  const found = [];
  const complete = lib.walk((el) => {
    // Every field is checked, seen or not, so one revealed later stays hidden.
    if (lib.isField(el)) lib.sensitive(el);
    if (!lib.isCandidate(el)) return;
    const rect = lib.visibleRect(el);
    if (rect) found.push({ el, rect, index: found.length });
    // File inputs are often hidden behind a styled button, which opens them.
    else if (el.localName === 'input' && el.type === 'file' && el.isConnected && !el.closest('[inert]')) {
      found.push({ el, rect: { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0 }, index: found.length, hidden: true });
    }
  });
  let truncated = !complete;
  let chosen = found;
  if (found.length > args.maxElements) {
    truncated = true;
    // Keep what is on screen or nearest to it, so scrolling and taking a new
    // snapshot reaches the rest of a long page.
    const vw = innerWidth;
    const vh = innerHeight;
    const away = (r) => Math.max(0, -r.bottom, r.top - vh) + Math.max(0, -r.right, r.left - vw);
    chosen = found.slice()
      .sort((a, b) => away(a.rect) - away(b.rect) || a.index - b.index)
      .slice(0, args.maxElements)
      .sort((a, b) => a.index - b.index);
  }
  const elements = chosen.map((c) => {
    const item = lib.describe(c.el);
    if (c.hidden) item.hidden = true;
    return item;
  });
  const body = document.body || document.documentElement;
  let text = lib.clean(body ? body.innerText : '');
  if (text.length > args.maxText) {
    text = text.slice(0, args.maxText).trimEnd() + ' …';
    truncated = true;
  }
  return { title: document.title || '', url: location.href, elements, text, truncated, next: lib.state.next };
}

function centerOp(lib, args) {
  const el = lib.get(args.ref);
  // Before the click, which may be a page's "Show password" toggle.
  lib.markPasswords();
  if (!args.noScroll && typeof el.scrollIntoView === 'function') {
    // 'instant' overrides CSS smooth scrolling, which would leave the box
    // mid-animation when we measure it.
    el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
  }
  const role = lib.roleOf(el);
  const name = lib.nameOf(el);
  const label = role + (name ? ' "' + name + '"' : '');
  const rect = el.getBoundingClientRect();
  if (!(rect.width > 0 && rect.height > 0)) {
    throw new Error('Element ' + args.ref + ' (' + label + ') has no size on the page, so it cannot be used. It may be hidden; take a new snapshot.');
  }
  const x = rect.left + rect.width / 2;
  const y = rect.top + rect.height / 2;
  if (x < 0 || y < 0 || x > innerWidth || y > innerHeight) {
    throw new Error('Element ' + args.ref + ' (' + label + ') is outside the visible part of the page and could not be scrolled into view.');
  }
  // Pinch zoom: client coordinates are layout-viewport based.
  const vv = window.visualViewport;
  const scale = vv && vv.scale > 0 ? vv.scale : 1;
  const field = lib.fieldOf(el);
  return {
    x: (x - (vv ? vv.offsetLeft : 0)) * scale,
    y: (y - (vv ? vv.offsetTop : 0)) * scale,
    // The centre in this document's client (layout viewport) px, for hitTest.
    cx: x,
    cy: y,
    tag: field.tag,
    type: field.type,
    autocomplete: field.autocomplete,
    redacted: lib.sensitive(el),
    editable: lib.isEditable(el),
    role,
    name,
    coveredBy: lib.coveredBy(el, x, y),
  };
}

function focusOp(lib, args) {
  const el = lib.get(args.ref);
  lib.markPasswords();
  let active = lib.deepActive();
  if (!active || !lib.owns(el, active)) {
    if (typeof el.focus === 'function') el.focus({ preventScroll: true });
    active = lib.deepActive();
  }
  const focused = !!active && lib.owns(el, active);
  const target = focused ? active : el;
  const field = lib.fieldOf(target);
  const redacted = lib.sensitive(target);
  const editable = lib.isEditable(target);
  // The click left the caret where it landed, mid-text: replacing selects it
  // all, adding moves the caret to the end.
  let atEnd = false;
  if (focused && !redacted && editable) {
    if (target.localName === 'input' || target.localName === 'textarea') {
      try {
        if (args.clear) {
          target.select();
        } else {
          const end = String(target.value == null ? '' : target.value).length;
          target.setSelectionRange(end, end);
          atEnd = true;
        }
      } catch { /* email and number inputs have no selection API */ }
    } else {
      try {
        // The target may sit in a same-origin frame, which has its own selection.
        const doc = target.ownerDocument || document;
        const range = doc.createRange();
        range.selectNodeContents(target);
        if (!args.clear) range.collapse(false);
        const selection = (doc.defaultView || window).getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
        atEnd = !args.clear;
      } catch { /* leave the caret where the click put it */ }
    }
  }
  return {
    focused,
    tag: field.tag,
    type: field.type,
    autocomplete: field.autocomplete,
    redacted,
    editable,
    atEnd,
    frame: lib.FRAMES.has(target.localName),
  };
}

/**
 * Where the keyboard focus is in this document: the focused element, through
 * open shadow roots, or the frame element focus has gone into (kept in this
 * world's global for the caller to match against the frame tree). With
 * args.descend, same-origin frames are looked into here instead. `selection`
 * is true when text in a password or payment field is selected (or might
 * be: inputs without a selection API count), which a drag or a copy would
 * carry out of it.
 */
function activeOp(lib, args) {
  lib.markPasswords();
  let el = args.descend ? lib.deepActive() : document.activeElement;
  if (!args.descend) {
    for (let i = 0; el && el.shadowRoot && el.shadowRoot.activeElement && i < 30; i++) el = el.shadowRoot.activeElement;
  }
  const fieldAround = (node) => {
    for (let n = node && node.nodeType === 1 ? node : node && node.parentElement, i = 0; n && i < 50; n = n.parentElement, i++) {
      if (lib.isField(n)) return n;
    }
    return null;
  };
  let selection = false;
  try {
    const doc = (el && el.ownerDocument) || document;
    const sel = (doc.defaultView || window).getSelection();
    if (sel && sel.rangeCount && !sel.isCollapsed) {
      const host = fieldAround(sel.anchorNode) || fieldAround(sel.focusNode);
      if (host && lib.sensitive(host)) selection = true;
    }
  } catch { /* no selection API here */ }
  if (!el || el === document.body || el === document.documentElement) return { none: true, selection };
  if (lib.FRAMES.has(el.localName)) {
    globalThis.__biclutchFocus = el;
    return { frame: true, name: lib.nameOf(el), selection };
  }
  const field = lib.fieldOf(el);
  const redacted = lib.isField(el) && lib.sensitive(el);
  if (redacted && (el.localName === 'input' || el.localName === 'textarea')) {
    let start = null;
    let end = null;
    try {
      start = el.selectionStart;
      end = el.selectionEnd;
    } catch { start = null; }
    if (typeof start !== 'number' || typeof end !== 'number' || start !== end) selection = true;
  }
  return {
    info: {
      tag: field.tag,
      type: field.type,
      autocomplete: field.autocomplete,
      role: lib.roleOf(el),
      name: lib.nameOf(el),
      editable: lib.isEditable(el),
      redacted,
    },
    selection,
  };
}

// Click delivery check. Chromium can drop mouse input sent to a tab that sits
// behind the active one, so a click in a hidden document confirms that its press
// arrived; the isolated-world listener is invisible to the page.
function armPressOp(lib, args) {
  const el = lib.get(args.ref);
  const prev = globalThis.__biclutchPress;
  if (prev && typeof prev.off === 'function') prev.off();
  const probe = { down: false };
  const onDown = () => { probe.down = true; };
  window.addEventListener('pointerdown', onDown, true);
  window.addEventListener('mousedown', onDown, true);
  probe.off = () => {
    window.removeEventListener('pointerdown', onDown, true);
    window.removeEventListener('mousedown', onDown, true);
  };
  probe.el = el;
  globalThis.__biclutchPress = probe;
  return { hidden: document.visibilityState === 'hidden' };
}

function checkPressOp(lib, args) {
  const probe = globalThis.__biclutchPress;
  const down = !!(probe && probe.down);
  if (args.disarm && probe) {
    probe.off();
    globalThis.__biclutchPress = null;
  }
  return { down };
}

function visibilityOp() {
  return { hidden: document.visibilityState === 'hidden' };
}

function domClickOp(lib, args) {
  const el = lib.get(args.ref);
  if (typeof el.click !== 'function') throw new Error('Element ' + args.ref + ' cannot be clicked.');
  el.click();
  return { clicked: true };
}

function setValueOp(lib, args) {
  const el = lib.get(args.ref);
  const role = lib.roleOf(el);
  const name = lib.nameOf(el);
  const label = role + (name ? ' "' + name + '"' : '');
  if (lib.sensitive(el)) return { refused: true };
  if (el.localName !== 'input' || !lib.DATE_INPUTS.has(el.type)) {
    throw new Error('Element ' + args.ref + ' (' + label + ') is no longer a date or time field; take a new snapshot.');
  }
  if (el.disabled) throw new Error('Element ' + args.ref + ' (' + label + ') is disabled.');
  if (el.readOnly) throw new Error('Element ' + args.ref + ' (' + label + ') is read-only.');
  if (typeof el.focus === 'function') el.focus({ preventScroll: true });
  const active = lib.deepActive();
  const before = el.value;
  el.value = args.value;
  // The browser turns a value in the wrong format into ''.
  if (args.value && !el.value) {
    el.value = before;
    return { invalid: true, type: el.type, role, name };
  }
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  return { type: el.type, value: el.value, role, name, focused: !!active && lib.owns(el, active) };
}

/**
 * Where the screenshot must be blacked out, in CSS px of the visible
 * viewport: every sensitive field, through open shadow roots and same-origin
 * frames, and every frame this world cannot look into (another site's card
 * or login form may be inside).
 */
function maskOp(lib, args) {
  const vv = window.visualViewport;
  const scale = vv && vv.scale > 0 ? vv.scale : 1;
  const ox = vv ? vv.offsetLeft : 0;
  const oy = vv ? vv.offsetTop : 0;
  const rects = [];
  let fields = 0;
  let frames = 0;
  let complete = true;
  const add = (r, dx, dy) => {
    const box = [(r.left + dx - ox) * scale, (r.top + dy - oy) * scale, r.width * scale, r.height * scale];
    if (!box.every(Number.isFinite) || !(box[2] > 0 && box[3] > 0)) return false;
    if (box[0] + box[2] < 0 || box[1] + box[3] < 0 || box[0] > innerWidth || box[1] > innerHeight) return false;
    rects.push(box);
    return true;
  };
  const visit = (doc, dx, dy, depth) => {
    const done = lib.walk((el) => {
      if (lib.FRAMES.has(el.localName)) {
        const r = el.getBoundingClientRect();
        const inner = depth < 10 ? lib.frameDocument(el) : null;
        // A scaled or rotated frame: its insides cannot be placed exactly.
        const off = (box, size) => typeof size === 'number' && size > 0 && Math.abs(box - size) > 1;
        if (inner && !off(r.width, el.offsetWidth) && !off(r.height, el.offsetHeight)) {
          const style = lib.styleOf(el) || {};
          visit(inner,
            dx + r.left + (el.clientLeft || 0) + (parseFloat(style.paddingLeft) || 0),
            dy + r.top + (el.clientTop || 0) + (parseFloat(style.paddingTop) || 0),
            depth + 1);
        } else if (add(r, dx, dy)) {
          frames++;
        }
        return;
      }
      if (lib.isField(el) && lib.sensitive(el) && add(el.getBoundingClientRect(), dx, dy)) fields++;
    }, doc, args.scanLimit);
    if (!done) complete = false;
  };
  visit(document, 0, 0, 0);
  return {
    complete, width: innerWidth, height: innerHeight, rects, fields, frames, scrollX: window.scrollX, scrollY: window.scrollY,
  };
}

function selectOp(lib, args) {
  const el = lib.get(args.ref);
  const role = lib.roleOf(el);
  const name = lib.nameOf(el);
  const label = role + (name ? ' "' + name + '"' : '');
  if (el.localName !== 'select') {
    throw new Error('Element ' + args.ref + ' (' + label + ') is not a <select> list. For a custom dropdown, click it, take a snapshot and click the option.');
  }
  // Checked before options are read or listed: payment selects (card expiry
  // and type) belong to the person.
  if (lib.sensitive(el)) return { refused: true };
  if (el.disabled) throw new Error('Element ' + args.ref + ' (' + label + ') is disabled.');
  const want = String(args.value);
  const norm = (s) => lib.clean(s).toLowerCase();
  const textOfOption = (o) => lib.clean(o.label || o.text);
  const options = Array.from(el.options || []);
  const option = options.find((o) => o.value === want)
    || options.find((o) => norm(textOfOption(o)) === norm(want))
    || options.find((o) => norm(o.value) === norm(want));
  if (!option) {
    if (!options.length) throw new Error('Element ' + args.ref + ' (' + label + ') has no options.');
    const shown = options.slice(0, 20).map((o) => JSON.stringify(lib.cut(textOfOption(o), 60)));
    const more = options.length > 20 ? ', and ' + (options.length - 20) + ' more' : '';
    throw new Error('No option ' + JSON.stringify(want) + ' in ' + args.ref + ' (' + label + '). Options: ' + shown.join(', ') + more + '.');
  }
  if (option.disabled) throw new Error('Option ' + JSON.stringify(textOfOption(option)) + ' is disabled.');
  option.selected = true;
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  return { role, name, label: textOfOption(option), value: option.value };
}

function scrollOp(lib, args) {
  const sign = args.direction === 'up' ? -1 : 1;
  const page = document.scrollingElement || document.documentElement;
  const before = window.scrollY;
  window.scrollBy({ top: sign * args.amount * innerHeight * 0.85, behavior: 'instant' });
  const pageState = (moved) => ({
    moved,
    container: false,
    scrollY: Math.round(window.scrollY),
    atTop: window.scrollY <= 0,
    atBottom: !page || Math.ceil(window.scrollY + innerHeight) >= page.scrollHeight - 1,
  });
  if (window.scrollY !== before) return pageState(true);
  // Many apps scroll an inner panel instead of the window.
  const box = lib.scrollContainer(sign);
  if (!box) return pageState(false);
  const top = box.scrollTop;
  box.scrollBy({ top: sign * args.amount * box.clientHeight * 0.85, behavior: 'instant' });
  return {
    moved: box.scrollTop !== top,
    container: true,
    scrollY: Math.round(box.scrollTop),
    atTop: box.scrollTop <= 0,
    atBottom: Math.ceil(box.scrollTop + box.clientHeight) >= box.scrollHeight - 1,
  };
}

function readOp(lib, args) {
  const body = document.body || document.documentElement;
  let text = String((body && body.innerText) || '')
    .replace(/[ \t\f\v ]+/g, ' ')
    .replace(/ ?\n ?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  let truncated = false;
  if (text.length > args.maxChars) {
    text = text.slice(0, args.maxChars).trimEnd() + ' …';
    truncated = true;
  }
  return { title: document.title || '', url: location.href, text, truncated };
}

function hasTextOp(lib, args) {
  const body = document.body || document.documentElement;
  return lib.clean(body ? body.innerText : '').toLowerCase().includes(args.needle);
}

/** The viewport: its size, scroll position and pinch zoom, for turning screenshot pixels into page points. */
function viewportOp() {
  const vv = window.visualViewport;
  return {
    width: innerWidth,
    height: innerHeight,
    scrollX: window.scrollX,
    scrollY: window.scrollY,
    scale: vv && vv.scale > 0 ? vv.scale : 1,
    ox: vv ? vv.offsetLeft : 0,
    oy: vv ? vv.offsetTop : 0,
    url: location.href,
    hidden: document.visibilityState === 'hidden',
  };
}

/**
 * What is at the point (x, y) in this document's viewport (CSS px): the
 * element a click there acts on (its nearest interactive ancestor), or, when
 * the point is over a frame this world does not look into, the point in that
 * frame's own viewport. With args.descend, same-origin frames are looked into.
 * The frame element hit is kept in this world's own global, where the caller
 * can match it against the frame tree.
 */
function pointOp(lib, args) {
  let doc = document;
  let x = args.x;
  let y = args.y;
  for (let depth = 0; depth < 10; depth++) {
    let hit = typeof doc.elementFromPoint === 'function' ? doc.elementFromPoint(x, y) : null;
    for (let i = 0; hit && hit.shadowRoot && i < 30; i++) {
      const inner = typeof hit.shadowRoot.elementFromPoint === 'function' ? hit.shadowRoot.elementFromPoint(x, y) : null;
      if (!inner || inner === hit) break;
      hit = inner;
    }
    if (!hit) return { none: true };
    if (lib.FRAMES.has(hit.localName)) {
      const r = hit.getBoundingClientRect();
      const style = lib.styleOf(hit) || {};
      const lx = x - r.left - (hit.clientLeft || 0) - (parseFloat(style.paddingLeft) || 0);
      const ly = y - r.top - (hit.clientTop || 0) - (parseFloat(style.paddingTop) || 0);
      const off = (box, size) => typeof size === 'number' && size > 0 && Math.abs(box - size) > 1;
      const scaled = off(r.width, hit.offsetWidth) || off(r.height, hit.offsetHeight);
      const inner = args.descend && !scaled ? lib.frameDocument(hit) : null;
      if (inner) {
        doc = inner;
        x = lx;
        y = ly;
        continue;
      }
      globalThis.__biclutchHit = hit;
      return { frame: true, x: lx, y: ly, scaled, name: lib.nameOf(hit) };
    }
    const target = lib.actionable(hit) || hit;
    const field = lib.fieldOf(target);
    return {
      info: {
        tag: field.tag,
        type: field.type,
        autocomplete: field.autocomplete,
        role: lib.roleOf(target),
        name: lib.nameOf(target),
        editable: lib.isEditable(target),
        redacted: lib.isField(target) && lib.sensitive(target),
        text: lib.cut(lib.clean(hit.innerText != null ? hit.innerText : hit.textContent), 80),
      },
    };
  }
  return { frame: true, deep: true };
}

/** Visible elements whose text, label or title contains args.needle (lower case), each with a ref. */
function findOp(lib, args) {
  // Numbering carries on from the tab's earlier documents, as in snapshotOp.
  if (args.base && lib.state.next < args.base) lib.state.next = args.base;
  const needle = args.needle;
  const out = [];
  const seen = new Set();
  const skip = new Set(['script', 'style', 'noscript', 'template', 'head', 'title', 'svg']);
  const norm = (s) => lib.clean(s).toLowerCase();
  const textOf = (el) => norm(el.innerText != null ? el.innerText : el.textContent);
  const own = (el) => {
    let s = '';
    for (const n of Array.from(el.childNodes || [])) if (n.nodeType === 3) s += ' ' + n.data;
    return norm(s);
  };
  const labels = (el) => norm([
    el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('alt'), el.getAttribute('placeholder'),
    el.localName === 'input' && ['button', 'submit', 'reset'].includes(el.type) ? el.value : '',
  ].filter(Boolean).join(' '));
  let more = false;
  const complete = lib.walk((el) => {
    if (skip.has(el.localName)) return;
    let match = labels(el).includes(needle) || own(el).includes(needle);
    if (!match) {
      // Text split over several nodes ("Sign <b>in</b>"): the smallest element holding all of it.
      const all = textOf(el);
      match = all.length <= 300 && all.includes(needle)
        && !Array.from(el.children || []).some((c) => textOf(c).includes(needle));
    }
    if (!match) return;
    const target = lib.actionable(el) || el;
    if (seen.has(target) || !lib.visibleRect(target)) return;
    seen.add(target);
    if (out.length >= args.max) {
      more = true;
      return;
    }
    const item = lib.describe(target);
    const text = lib.clean(target.innerText != null ? target.innerText : target.textContent);
    if (text && text !== item.name) item.text = lib.cut(text, 100);
    out.push(item);
  });
  return { matches: out, more: more || !complete, next: lib.state.next };
}

/** The file input behind args.ref: { multiple, accept, role, name, disabled } or { none: true }. */
function fileInputOp(lib, args) {
  const el = lib.get(args.ref);
  const input = lib.fileInputOf(el);
  const role = lib.roleOf(el);
  const name = lib.nameOf(el);
  if (!input) return { none: true, role, name, tag: el.localName };
  return {
    multiple: !!input.multiple,
    accept: String(input.getAttribute('accept') || ''),
    disabled: !!input.disabled,
    role,
    name: name || lib.nameOf(input),
  };
}

/** Hands the file input behind args.ref to another isolated world, with an event only that world listens for. */
function fileHandoffOp(lib, args) {
  const input = lib.fileInputOf(lib.get(args.ref));
  if (!input) throw new Error('Element ' + args.ref + ' is no longer a file input; take a new snapshot.');
  // Composed, so a listener on the window sees it through open shadow roots (capture phase).
  input.dispatchEvent(new CustomEvent(args.event, { bubbles: false, composed: true }));
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Node side.
// ---------------------------------------------------------------------------

// The redaction rule is policy.isSensitiveField itself, embedded by source,
// so what snapshots hide and what `type` refuses cannot drift apart.
const PRELUDE = [
  `const SENSITIVE_AUTOCOMPLETE = new Set(${JSON.stringify([...policy.SENSITIVE_AUTOCOMPLETE])});`,
  `const isSensitiveField = ${policy.isSensitiveField.toString()};`,
  `const lib = (${pageLib.toString()})(${JSON.stringify({
    roles: ROLES, scanLimit: SCAN_LIMIT, dateInputs: Object.keys(DATE_FORMATS),
  })}, isSensitiveField);`,
].join('\n');

function pageScript(op, args) {
  // Errors come back as data: rejections from executeJavaScript lose the message.
  return `(() => {
'use strict';
try {
${PRELUDE}
return { ok: true, value: (${op.toString()})(lib, ${JSON.stringify(args || {})}) };
} catch (err) {
return { ok: false, error: String((err && err.message) || err) };
}
})()`;
}

function abortError(signal) {
  const reason = signal && signal.reason;
  if (reason instanceof Error && reason.name !== 'AbortError') return reason;
  if (typeof reason === 'string' && reason) return new Error(reason);
  return new Error('The action was stopped.');
}

function throwIfAborted(signal) {
  if (signal && signal.aborted) throw abortError(signal);
}

function crashed(wc) {
  return typeof wc.isCrashed === 'function' && safeCall(() => wc.isCrashed(), false) === true;
}

function checkAlive(wc) {
  if (!wc || (typeof wc.isDestroyed === 'function' && wc.isDestroyed())) throw new Error('The tab was closed.');
  // A dead renderer never answers: nothing but a reload brings it back.
  if (crashed(wc)) throw new Error(CRASHED);
}

// ---------- JavaScript dialogs ----------

const DIALOG_KINDS = { alert: 'an alert', confirm: 'a confirm dialog', prompt: 'a prompt', beforeunload: 'a "leave this page?" dialog' };

/**
 * What the agent is told about a dialog the page shows. `blockedHosts`: a
 * dialog from a frame of a site agents cannot use keeps its message to itself.
 */
function dialogNote(d, blockedHosts = []) {
  if (!d) return '';
  const kind = DIALOG_KINDS[d.type] || 'a dialog';
  let from = '';
  try { from = d.url ? new URL(d.url).hostname : ''; } catch { from = ''; }
  if (from && policy.hostBlocked(from, blockedHosts)) {
    return `The page is showing ${kind} from a site agents cannot use. Ask the person to answer it.`;
  }
  const message = String(d.message || '').replace(/\s+/g, ' ').trim();
  const shown = message.length > 300 ? `${message.slice(0, 299)}…` : message;
  return `The page is showing ${kind}${shown ? `: ${JSON.stringify(shown)}` : ''}. Answer it with handle_dialog `
    + '(accept true or false) before doing anything else in this tab.';
}

/**
 * The error for an action a dialog stopped. Its message leaves out what the
 * dialog says: the blocked sites are not known here, and tools.js describes
 * the dialog again from err.dialog with them (dialogNote).
 */
function dialogError(d) {
  const kind = (d && DIALOG_KINDS[d.type]) || 'a dialog';
  const err = new Error(`The page is showing ${kind}. Answer it with handle_dialog (accept true or false) before doing `
    + 'anything else in this tab.');
  err.dialog = d;
  return err;
}

// ---------- keys and key combinations (press_key) ----------

const MODIFIER_NAMES = {
  control: 'control', ctrl: 'control', shift: 'shift', alt: 'alt', option: 'alt', opt: 'alt',
  meta: 'meta', cmd: 'meta', command: 'meta', super: 'meta', win: 'meta', os: 'meta',
};
const KEY_ALIASES = {
  esc: 'Escape', return: 'Enter', del: 'Delete', up: 'ArrowUp', down: 'ArrowDown', left: 'ArrowLeft', right: 'ArrowRight',
  pgup: 'PageUp', pgdn: 'PageDown', pagedn: 'PageDown', spacebar: 'Space', plus: '+', minus: '-',
};
const CHAR_KEYS = '0123456789abcdefghijklmnopqrstuvwxyz-=[]\\;\',./`+';
const PUNCT_CODES = {
  '-': ['Minus', 189], '=': ['Equal', 187], '+': ['Equal', 187], '[': ['BracketLeft', 219], ']': ['BracketRight', 221],
  '\\': ['Backslash', 220], ';': ['Semicolon', 186], '\'': ['Quote', 222], ',': ['Comma', 188], '.': ['Period', 190],
  '/': ['Slash', 191], '`': ['Backquote', 192],
};
// CDP key events for the named keys, as the background driver sends them.
const CDP_KEYS = {
  Enter: { key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' },
  Tab: { key: 'Tab', code: 'Tab', keyCode: 9 },
  Escape: { key: 'Escape', code: 'Escape', keyCode: 27 },
  Backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8 },
  Delete: { key: 'Delete', code: 'Delete', keyCode: 46 },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
  PageUp: { key: 'PageUp', code: 'PageUp', keyCode: 33 },
  PageDown: { key: 'PageDown', code: 'PageDown', keyCode: 34 },
  Home: { key: 'Home', code: 'Home', keyCode: 36 },
  End: { key: 'End', code: 'End', keyCode: 35 },
  Space: { key: ' ', code: 'Space', keyCode: 32, text: ' ' },
};

/**
 * Parses a key or a combination: "Enter", "Control+A", "Shift+Tab",
 * "Meta+Enter", "Control+Shift+K", "Alt+F4". Returns
 * { control, shift, alt, meta, name?, char?, fkey?, label } (name: one of
 * KEY_NAMES; char: one lower-case character; fkey: 'F1'..'F12'), or null.
 */
function parseKey(input) {
  const raw = String(input == null ? '' : input).trim();
  if (!raw || raw.length > 40) return null;
  let parts = raw.split('+').map((p) => p.trim());
  // "Control++" and "+" name the plus key.
  if (parts.length > 1 && parts[parts.length - 1] === '' && parts[parts.length - 2] === '') parts = [...parts.slice(0, -2), '+'];
  else if (raw === '+') parts = ['+'];
  const out = { control: false, shift: false, alt: false, meta: false };
  const keyPart = parts.pop();
  for (const p of parts) {
    const mod = MODIFIER_NAMES[p.toLowerCase()];
    if (!mod || out[mod]) return null;
    out[mod] = true;
  }
  if (!keyPart) return null;
  const lower = keyPart.toLowerCase();
  const named = KEY_NAMES.find((k) => k.toLowerCase() === lower) || KEY_ALIASES[lower];
  if (named && KEY_NAMES.includes(named)) out.name = named;
  else if (/^f([1-9]|1[0-2])$/.test(lower)) out.fkey = lower.toUpperCase();
  else {
    const ch = named && named.length === 1 ? named : keyPart.length === 1 ? keyPart.toLowerCase() : '';
    if (!ch || !CHAR_KEYS.includes(ch)) return null;
    out.char = ch;
  }
  const mods = [out.control && 'Control', out.alt && 'Alt', out.shift && 'Shift', out.meta && 'Meta'].filter(Boolean);
  out.label = [...mods, out.name || out.fkey || out.char.toUpperCase()].join('+');
  return out;
}

const hasModifiers = (k) => k.control || k.shift || k.alt || k.meta;

/** The key itself in the form menu accelerators use ("T", "Left", "F5", "="). */
function acceleratorKey(k) {
  if (k.fkey) return k.fkey;
  if (k.char) return k.char === '+' ? 'PLUS' : k.char.toUpperCase();
  const map = { ArrowUp: 'UP', ArrowDown: 'DOWN', ArrowLeft: 'LEFT', ArrowRight: 'RIGHT', Escape: 'ESC', Enter: 'RETURN' };
  return (map[k.name] || k.name).toUpperCase();
}

/** Does `accelerator` ("CmdOrCtrl+Shift+T") match `k`? CmdOrCtrl counts as Control or Meta. */
function acceleratorMatches(accelerator, k) {
  const parts = String(accelerator || '').split('+').map((p) => p.trim().toLowerCase()).filter(Boolean);
  if (!parts.length) return false;
  let key = parts.pop();
  const want = { primary: false, control: false, meta: false, shift: false, alt: false };
  for (const p of parts) {
    if (p === 'cmdorctrl' || p === 'commandorcontrol') want.primary = true;
    else if (p === 'ctrl' || p === 'control') want.control = true;
    else if (p === 'cmd' || p === 'command' || p === 'super' || p === 'meta') want.meta = true;
    else if (p === 'alt' || p === 'option' || p === 'altgr') want.alt = true;
    else if (p === 'shift') want.shift = true;
    else return false;
  }
  const aliases = { plus: 'PLUS', '+': 'PLUS', left: 'LEFT', right: 'RIGHT', up: 'UP', down: 'DOWN', esc: 'ESC', escape: 'ESC', return: 'RETURN', enter: 'RETURN' };
  key = (aliases[key] || key).toUpperCase();
  if (key !== acceleratorKey(k)) return false;
  if (want.shift !== k.shift || want.alt !== k.alt) return false;
  if (want.primary) return (k.control || k.meta) && !(k.control && k.meta && !want.control && !want.meta);
  return want.control === k.control && want.meta === k.meta;
}

const EDIT_ROLES = new Set(['undo', 'redo', 'cut', 'copy', 'paste', 'pasteandmatchstyle', 'delete', 'selectall']);

/** Accelerators of Biclutch's application menu, read when asked (none outside Electron). */
function menuAccelerators() {
  let menu = null;
  try { menu = require('electron').Menu.getApplicationMenu(); } catch { return []; }
  const out = [];
  const visit = (m, depth) => {
    if (!m || !Array.isArray(m.items) || depth > 5) return;
    for (const item of m.items) {
      // The Edit menu's roles (undo, copy, select all...) edit the page itself; paste is refused on its own.
      const editing = EDIT_ROLES.has(String(item.role || '').toLowerCase());
      if (item.accelerator && !editing) out.push({ accelerator: String(item.accelerator), label: String(item.label || '') });
      if (item.submenu) visit(item.submenu, depth + 1);
    }
  };
  visit(menu, 0);
  return out;
}

/**
 * Why press_key refuses `k`, or ''. Browser-level shortcuts would act on the
 * person's browser instead of the page (Electron passes keys the page leaves
 * alone on to the application menu): new, close and reopen tabs and windows,
 * switching tabs, quit, the address bar, back and forward (which skip
 * navigate's checks), reload, zoom, print, find, DevTools, full screen, and
 * Biclutch's own Control+Shift+M. Paste would put the person's clipboard in
 * the page. A letter, digit or symbol without Control, Meta or Alt types
 * text, which is type's job (it refuses password and payment fields).
 */
function keyRefusal(k, { menu = menuAccelerators } = {}) {
  if (!k) return 'Unknown key.';
  const primary = k.control || k.meta;
  const key = k.name || k.fkey || k.char;
  const no = (what, hint = '') => `${k.label} is a browser shortcut (${what}), which agents cannot press.${hint ? ` ${hint}` : ''}`;
  if (k.char && !primary && !k.alt) {
    return `${k.label} would type text. Use type to enter text; press_key takes letters, digits and symbols only with Control, Meta or Alt.`;
  }
  if ((primary && k.char === 'v') || (k.shift && !primary && !k.alt && key === 'Insert')) {
    return `${k.label} would paste the person's clipboard into the page, which agents cannot do. Use type to enter text.`;
  }
  if (primary && !k.alt) {
    const reload = 'Use navigate {action: "reload"} instead.';
    const history = 'Use navigate {action: "back"} or {action: "forward"} instead.';
    if (k.char && /^[1-9]$/.test(k.char) && !k.shift) return no('switches tabs');
    const table = k.shift ? {
      t: ['reopens a closed tab'], n: ['opens a private window'], w: ['closes the window'], q: ['quits the browser'],
      r: ['reloads the page', reload], j: ['opens DevTools'], i: ['opens DevTools'], c: ['opens DevTools'],
      m: ['switches Biclutch\'s mode'], o: ['opens bookmarks'], b: ['shows the bookmarks bar'],
      '=': ['zooms'], '+': ['zooms'], '-': ['zooms'],
    } : {
      t: ['opens a new tab', 'Use open_tab instead.'], n: ['opens a new window'], w: ['closes the tab'], q: ['quits the browser'],
      l: ['focuses the address bar'], d: ['bookmarks the page'], h: ['opens history'], j: ['opens downloads'], p: ['prints'],
      r: ['reloads the page', reload], f: ['opens the find bar'], u: ['shows the page source'],
      '=': ['zooms'], '+': ['zooms'], '-': ['zooms'], 0: ['resets zoom'],
    };
    // macOS's Command shortcuts.
    const command = {
      y: ['opens history'], m: ['minimizes the window'], ',': ['opens settings'], '[': ['goes back', history], ']': ['goes forward', history],
    };
    const hit = k.char ? table[k.char] || (k.meta && !k.shift ? command[k.char] : null) : null;
    if (hit) return no(hit[0], hit[1] || '');
    if (key === 'Tab' || key === 'PageUp' || key === 'PageDown') return no('switches tabs');
    if (key === 'Delete' && k.shift) return no('clears browsing data');
    if (key === 'F4') return no('closes the tab');
    if (key === 'F5') return no('reloads the page', 'Use navigate {action: "reload"} instead.');
  }
  if (primary && k.alt) {
    if (['i', 'j', 'c'].includes(k.char)) return no('opens DevTools');
    if (k.char === 'u') return no('shows the page source');
    if (k.char === 'r') return no('opens reader view');
  }
  if (k.control && k.meta && k.char === 'f') return no('full screen');
  if (k.alt && !primary) {
    if (key === 'ArrowLeft' || key === 'ArrowRight') return no(key === 'ArrowLeft' ? 'goes back' : 'goes forward', 'Use navigate {action: "back"} or {action: "forward"} instead.');
    if (key === 'Home') return no('opens the home page');
    if (key === 'F4') return no('closes the window');
    if (k.char === 'd') return no('focuses the address bar');
    if (k.char === 'f' || k.char === 'e') return no('opens the browser menu');
  }
  if (k.fkey && !primary && !k.alt) {
    const fkeys = {
      F3: 'finds the next match', F5: 'reloads the page', F6: 'focuses the address bar', F7: 'turns on caret browsing',
      F10: 'opens the menu bar', F11: 'full screen', F12: 'opens DevTools',
    };
    if (fkeys[k.fkey]) return no(fkeys[k.fkey], k.fkey === 'F5' ? 'Use navigate {action: "reload"} instead.' : '');
  }
  // Whatever Biclutch's own menu answers to, even if added after this list was written.
  for (const item of menu()) {
    if (acceleratorMatches(item.accelerator, k)) return no(item.label ? `Biclutch's "${item.label}"` : 'one of Biclutch\'s menu shortcuts');
  }
  return '';
}

/** The CDP keyDown and keyUp events for `k`. */
function cdpKeyEvents(k) {
  const mods = (k.alt ? 1 : 0) | (k.control ? 2 : 0) | (k.meta ? 4 : 0) | (k.shift ? 8 : 0);
  let spec;
  if (k.name) spec = CDP_KEYS[k.name];
  else if (k.fkey) spec = { key: k.fkey, code: k.fkey, keyCode: 111 + Number(k.fkey.slice(1)) };
  else if (/^[a-z]$/.test(k.char)) spec = { key: k.shift ? k.char.toUpperCase() : k.char, code: `Key${k.char.toUpperCase()}`, keyCode: k.char.toUpperCase().charCodeAt(0) };
  else if (/^[0-9]$/.test(k.char)) spec = { key: k.char, code: `Digit${k.char}`, keyCode: k.char.charCodeAt(0) };
  else {
    const [code, keyCode] = PUNCT_CODES[k.char] || ['', 0];
    spec = { key: k.char, code, keyCode };
  }
  const plain = !k.control && !k.meta && !k.alt;
  const text = plain && spec.text ? spec.text : '';
  const base = { key: spec.key, code: spec.code, windowsVirtualKeyCode: spec.keyCode, nativeVirtualKeyCode: spec.keyCode, modifiers: mods };
  const down = { type: text ? 'keyDown' : 'rawKeyDown', ...base };
  if (text) {
    down.text = text;
    down.unmodifiedText = text;
  }
  // macOS edits through commands, not key events.
  if (process.platform === 'darwin' && k.meta && !k.control && !k.alt) {
    const commands = { a: 'selectAll', c: 'copy', x: 'cut', z: k.shift ? 'redo' : 'undo' };
    if (commands[k.char]) down.commands = [commands[k.char]];
  }
  return [down, { type: 'keyUp', ...base }];
}

/** Electron sendInputEvent events for `k` (used when the DevTools connection is not there). */
function electronKeyEvents(k) {
  const modifiers = [k.control && 'control', k.shift && 'shift', k.alt && 'alt', k.meta && 'meta'].filter(Boolean);
  const keyCode = k.name ? KEYS[k.name].code : k.fkey || k.char.toUpperCase();
  const events = [{ type: 'keyDown', keyCode, modifiers }];
  const char = k.name && KEYS[k.name].char;
  if (char && !k.control && !k.meta && !k.alt) events.push({ type: 'char', keyCode: char, modifiers });
  events.push({ type: 'keyUp', keyCode, modifiers });
  return events;
}

/**
 * True while executeJavaScriptInIsolatedWorld would hold the call: Electron
 * waits for did-stop-loading (the page's load event, every image and frame
 * included) whenever the main frame is loading or nothing has committed.
 */
function pageLoading(wc) {
  return safeCall(() => !wc.getURL()
    || (typeof wc.isLoadingMainFrame === 'function' && wc.isLoadingMainFrame() === true), false);
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      reject(abortError(signal));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError(signal));
    };
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, Math.max(0, ms));
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Races `promise` against the signal and an optional timeout; never leaves it
 * unhandled. `timeoutMessage` may be a function, called when the time runs out.
 */
function guard(promise, { signal, timeoutMs, timeoutMessage, cdp } = {}) {
  return new Promise((resolve, reject) => {
    let done = false;
    let timer = null;
    const onAbort = () => finish(reject, abortError(signal));
    // A JavaScript dialog stops the page until it is answered: say so at once.
    const onDialog = (d) => finish(reject, dialogError(d));
    const finish = (fn, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      if (cdp) cdp.removeListener('dialog', onDialog);
      fn(value);
    };
    // First, so a late rejection is always handled.
    Promise.resolve(promise).then((v) => finish(resolve, v), (e) => finish(reject, e));
    if (cdp) {
      if (cdp.dialog) {
        onDialog(cdp.dialog);
        return;
      }
      cdp.on('dialog', onDialog);
    }
    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        const message = typeof timeoutMessage === 'function' ? timeoutMessage() : timeoutMessage;
        finish(reject, new Error(message || 'Timed out.'));
      }, timeoutMs);
    }
  });
}

function clampNumber(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function safeCall(fn, fallback = '') {
  try { return fn(); } catch { return fallback; }
}

/** Waits up to `ms` for the main frame to finish loading, else fails saying so. */
async function untilLoaded(wc, ms, signal) {
  const end = Date.now() + ms;
  while (pageLoading(wc)) {
    const cdp = cdpTab.peek(wc);
    if (cdp && cdp.dialog) throw dialogError(cdp.dialog);
    const left = end - Date.now();
    if (left <= 0) throw new Error(STILL_LOADING);
    await sleep(Math.min(SETTLE_POLL_MS, left), signal);
    checkAlive(wc);
  }
}

async function run(wc, op, args, { signal, timeoutMs = PAGE_TIMEOUT_MS } = {}) {
  checkAlive(wc);
  throwIfAborted(signal);
  const cdp = cdpTab.peek(wc);
  if (cdp && cdp.dialog) throw dialogError(cdp.dialog);
  // Checked here rather than left to Electron, which would hold the call
  // without a word and add a did-stop-loading listener for each one.
  await untilLoaded(wc, timeoutMs, signal);
  const code = pageScript(op, args);
  const exec = Promise.resolve()
    .then(() => wc.executeJavaScriptInIsolatedWorld(WORLD_ID, [{ code }]))
    .catch((err) => {
      checkAlive(wc);
      throw new Error(`The page could not run the action (${(err && err.message) || err}). It may be loading; try again.`);
    });
  const res = await guard(exec, {
    signal,
    timeoutMs,
    timeoutMessage: () => (crashed(wc) ? CRASHED : pageLoading(wc) ? STILL_LOADING : NOT_RESPONDING),
    cdp,
  });
  if (!res || typeof res !== 'object') throw new Error('The page returned no result. It may be loading; try again.');
  if (!res.ok) throw new Error(res.error || 'The page action failed.');
  return res.value;
}

function zoomOf(wc) {
  const zoom = Number(safeCall(() => wc.getZoomFactor(), 1));
  return zoom > 0 ? zoom : 1;
}

function sendMouseClick(wc, x, y) {
  checkAlive(wc);
  wc.sendInputEvent({ type: 'mouseMove', x, y });
  wc.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 });
  wc.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 });
}

function sendKey(wc, spec) {
  checkAlive(wc);
  wc.sendInputEvent({ type: 'keyDown', keyCode: spec.code });
  if (spec.char) wc.sendInputEvent({ type: 'char', keyCode: spec.char });
  wc.sendInputEvent({ type: 'keyUp', keyCode: spec.code });
}

/** Waits for loading to stop after a short grace, or `ms`, whichever comes first. */
async function settle(wc, ms = 800, { signal } = {}) {
  const limit = clampNumber(ms, 0, 120000, 800);
  const end = Date.now() + limit;
  await sleep(Math.min(SETTLE_GRACE_MS, limit), signal);
  for (;;) {
    const left = end - Date.now();
    if (left <= 0) return;
    if (!wc || safeCall(() => wc.isDestroyed(), false)) return;
    if (!safeCall(() => wc.isLoading(), false)) return;
    await sleep(Math.min(SETTLE_POLL_MS, left), signal);
  }
}

// Per tab: the first ref number not yet handed out in any of its documents.
const refFloor = new WeakMap();
// Per tab and frame key: the same, for each frame's own refs ("f2:e7").
const frameRefFloor = new WeakMap();

// ---------- frames ----------

// Frames looked into per snapshot, and the text kept from each.
const MAX_FRAMES = 20;
const FRAME_TEXT = 1500;
const FRAME_REF_RE = /^(f[0-9]+):(e[0-9]+)$/;

/** { key, local } for a ref: key is '' for the main frame ("e12"), "f2" for "f2:e12". */
function splitRef(ref) {
  const m = FRAME_REF_RE.exec(String(ref));
  return m ? { key: m[1], local: m[2] } : { key: '', local: String(ref) };
}

/**
 * Whether agents may use the page in a frame: { ok, reason }. http(s) pages
 * follow the same rules as tabs (policy.checkAgentUrl, blocked hosts);
 * about:blank and srcdoc frames belong to the page that made them, so they
 * take their parent's answer; blob: pages take their creator's origin. Any
 * other kind (data:, file:, internal pages) is left alone.
 */
function frameVerdict(url, parent, blockedHosts = []) {
  const u = String(url || '');
  if (!u || /^about:(blank|srcdoc)([?#].*)?$/i.test(u)) {
    return parent || { ok: false, reason: 'The frame has no page of its own.' };
  }
  let target = u;
  if (/^blob:/i.test(u)) target = u.slice(5);
  const check = policy.checkAgentUrl(target, blockedHosts);
  return check.ok ? { ok: true } : { ok: false, reason: check.reason };
}

/** Every frame with its verdict; a frame inside one agents cannot use is not usable either. */
function framesWithVerdicts(all, blockedHosts) {
  const verdicts = new Map();
  for (const f of all) {
    const parent = f.parentId ? verdicts.get(f.parentId) : null;
    if (f.main) verdicts.set(f.frameId, { ok: true });
    else if (parent && !parent.ok) verdicts.set(f.frameId, parent);
    else verdicts.set(f.frameId, frameVerdict(f.url, parent, blockedHosts));
  }
  return all.map((f) => ({ ...f, verdict: verdicts.get(f.frameId) }));
}

/** True when the tab has frames below its main frame (Electron's frame tree; no protocol needed). */
function hasChildFrames(wc) {
  const frames = safeCall(() => wc.mainFrame && wc.mainFrame.framesInSubtree, null);
  return Array.isArray(frames) && frames.length > 1;
}

function needCdp(wc, what) {
  const cdp = cdpTab.peek(wc);
  if (!cdp) throw new Error(`${cdpTab.NO_CDP}, so ${what}.`);
  return cdp;
}

/** The frame `key` names, checked against the blocked sites now: { cdp, frame, all }. */
async function frameTarget(wc, key, { signal, blockedHosts = [] } = {}) {
  const cdp = needCdp(wc, 'elements inside frames cannot be used');
  // The frame tree of a stopped page would take until the timeout.
  if (cdp.dialog) throw dialogError(cdp.dialog);
  const all = framesWithVerdicts(await cdp.frames({ signal }), blockedHosts);
  const frame = all.find((f) => f.key === key);
  if (!frame) throw new Error(`Frame ${key} is no longer on the page; take a new snapshot.`);
  if (!frame.verdict.ok) throw new Error(`Frame ${key} shows a page agents cannot use, so nothing in it can be used.`);
  return { cdp, frame, all };
}

/** `message` with the frame's local ref ("e5") written as the agent knows it ("f2:e5"). */
function qualify(message, key, local) {
  if (!key || !local) return message;
  return String(message).replace(new RegExp(`(^|[^:\\w])${local}\\b`, 'g'), `$1${key}:${local}`);
}

/**
 * Runs page-driver's op in the frame's own isolated world. The document's
 * address comes back with the result and is checked again: the frame may
 * have moved to a page agents cannot use since it was looked up.
 */
async function runInFrame(wc, target, op, args, { signal, timeoutMs = PAGE_TIMEOUT_MS, blockedHosts = [], local = '' } = {}) {
  const { cdp, frame, all } = target;
  const expression = `(() => { const r = ${pageScript(op, args)}; let href = ''; try { href = String(location.href); } catch (e) { href = ''; } return { r, href }; })()`;
  const res = await guard(cdp.evaluate(frame, expression, { signal, timeoutMs }), {
    signal, timeoutMs, timeoutMessage: NOT_RESPONDING, cdp,
  });
  const parent = all.find((f) => f.frameId === frame.parentId);
  const now = frameVerdict(res && res.href, parent ? parent.verdict : null, blockedHosts);
  if (!now.ok) throw new Error(`Frame ${frame.key} went to a page agents cannot use, so nothing in it can be used.`);
  const value = res && res.r;
  if (!value || typeof value !== 'object') throw new Error('The frame returned no result. It may be loading; try again.');
  if (!value.ok) throw new Error(qualify(value.error || 'The frame action failed.', frame.key, local));
  return value.value;
}

/** Runs `op` for `ref`: in the main frame's isolated world, or in its frame's. */
async function runFor(wc, ref, op, args, opts = {}) {
  const { key, local } = splitRef(ref);
  if (!key) return run(wc, op, { ...args, ref: String(ref) }, opts);
  const target = await frameTarget(wc, key, opts);
  return runInFrame(wc, target, op, { ...args, ref: local }, { ...opts, local });
}

/** The snapshot of every frame agents may use, each element's ref carrying its frame's key. */
async function frameSnapshots(wc, cdp, { budget, signal, blockedHosts }) {
  if (cdp.dialog) throw dialogError(cdp.dialog);
  const all = framesWithVerdicts(await cdp.frames({ signal }), blockedHosts);
  const frames = [];
  let left = budget;
  let looked = 0;
  for (const frame of all) {
    if (frame.main) continue;
    if (!frame.verdict.ok) {
      // Only the frame's own entry: what it holds, and its address, are not shown.
      const parent = all.find((f) => f.frameId === frame.parentId);
      if (!parent || parent.verdict.ok) frames.push({ key: frame.key, usable: false });
      continue;
    }
    if (looked >= MAX_FRAMES || left <= 0) {
      frames.push({ key: frame.key, url: frame.url, usable: true, skipped: true });
      continue;
    }
    looked++;
    let floors = frameRefFloor.get(wc);
    if (!floors) frameRefFloor.set(wc, (floors = new Map()));
    try {
      const value = await runInFrame(wc, { cdp, frame, all }, snapshotOp, {
        maxElements: left, maxText: FRAME_TEXT, base: floors.get(frame.key) || 1,
      }, { signal, blockedHosts });
      const next = Number(value.next);
      if (Number.isSafeInteger(next) && next > (floors.get(frame.key) || 1)) floors.set(frame.key, next);
      const elements = (Array.isArray(value.elements) ? value.elements : []).map((el) => ({ ...el, ref: `${frame.key}:${el.ref}`, frame: frame.key }));
      left -= elements.length;
      if (!elements.length && !value.text) continue;
      frames.push({
        key: frame.key, url: value.url || frame.url, usable: true, elements, text: value.text || '', truncated: !!value.truncated,
      });
    } catch (err) {
      if (err && err.dialog) throw err;
      throwIfAborted(signal);
      // A frame still loading, or gone meanwhile: said, not fatal.
      frames.push({ key: frame.key, url: frame.url, usable: true, error: 'could not be read (it may still be loading)' });
    }
  }
  return frames;
}

async function snapshot(wc, { maxElements = 300, maxText = 4000, signal, blockedHosts = [] } = {}) {
  const base = refFloor.get(wc) || 1;
  const max = Math.floor(clampNumber(maxElements, 1, 5000, 300));
  const value = await run(wc, snapshotOp, {
    maxElements: max,
    maxText: Math.floor(clampNumber(maxText, 0, 200000, 4000)),
    base,
  }, { signal });
  const next = Number(value.next);
  if (Number.isSafeInteger(next) && next > (refFloor.get(wc) || 1)) refFloor.set(wc, next);
  const out = {
    title: value.title || safeCall(() => wc.getTitle()) || '',
    url: value.url || safeCall(() => wc.getURL()) || '',
    elements: Array.isArray(value.elements) ? value.elements : [],
    text: value.text || '',
    truncated: !!value.truncated,
  };
  if (hasChildFrames(wc)) {
    const cdp = cdpTab.peek(wc);
    if (!cdp) {
      out.framesNote = `This page has embedded frames, and ${cdpTab.NO_CDP.charAt(0).toLowerCase()}${cdpTab.NO_CDP.slice(1)} to look inside them.`;
    } else {
      const frames = await frameSnapshots(wc, cdp, { budget: Math.max(0, max - out.elements.length), signal, blockedHosts });
      if (frames.length) {
        out.frames = frames.map(({ elements, ...rest }) => ({ ...rest, count: elements ? elements.length : 0 }));
        for (const f of frames) if (f.elements) out.elements.push(...f.elements);
      }
    }
  }
  return out;
}

/** The main frame's viewport (viewportOp). */
function viewport(wc, signal) {
  return run(wc, viewportOp, {}, { signal });
}

// What lib.coveredBy names when a frame element is on top: "iframe#ad", "embed".
const FRAME_COVER_RE = /^(iframe|frame|object|embed)\b/;

/** An element hitTest found, as lib.coveredBy names it: `tag "name"`. */
function coverName(info) {
  const name = String(info.name || '').replace(/\s+/g, ' ').trim();
  const text = `${info.tag || info.role || 'element'}${name ? ` "${name}"` : ''}`;
  return text.length > 120 ? `${text.slice(0, 119)}…` : text;
}

/**
 * What takes a click at `client` (the main frame's client px), the centre of
 * frame ref `ref`, from outside the frame's own document (centerOp has
 * checked that one): an element of a document above it, such as a consent
 * banner over the frame. Returns its name (`tag "name"`), or '' when the
 * click reaches the frame. Throws when a frame showing a page agents cannot
 * use, or one that cannot be checked, would take the click, or when what is
 * there cannot be told.
 */
async function frameCover(wc, ref, client, label, { signal, blockedHosts = [] } = {}) {
  const { key } = splitRef(ref);
  const hit = await hitTest(wc, client, { signal, blockedHosts });
  if (hit.frame && hit.frame.key === key && hit.frame.usable !== false) return '';
  if (hit.frame && hit.frame.usable === false) {
    throw new Error(`Element ${ref} (${label}) is covered by an embedded frame showing a page agents cannot use, so it was not used.`);
  }
  if (hit.info) return coverName(hit.info);
  if (hit.frame) {
    throw new Error(`Element ${ref} (${label}) is covered by another embedded frame that Biclutch cannot check, so it was not `
      + 'used. Use click_at on it if the person wants that, or close what covers it first.');
  }
  throw new Error(`Biclutch could not tell what is on top of element ${ref} (${label}), so it was not used. Take a new snapshot.`);
}

/**
 * elementCenter for an element in a frame: its centre in the main frame's
 * viewport, in DIP (x, y, for sendInputEvent) and in the protocol's CSS px
 * (css), with the frame's key and protocol session. The protocol's input
 * goes to that point in the main frame, so whatever is on top of the frame
 * there takes it: coveredBy names it, and coverAbove says it is outside the
 * frame's document.
 */
async function frameCenter(wc, ref, { signal, blockedHosts = [], noScroll = false } = {}) {
  const { key, local } = splitRef(ref);
  const target = await frameTarget(wc, key, { signal, blockedHosts });
  const info = await runInFrame(wc, target, centerOp, { ref: local, noScroll }, { signal, blockedHosts, local });
  // Measured after centerOp, whose scrolling moves the frames above it too.
  const off = await target.cdp.frameOffset(target.frame, target.all, { signal });
  const vp = await viewport(wc, signal);
  const cx = off.x + info.x;
  const cy = off.y + info.y;
  const label = `${info.role || info.tag || 'element'}${info.name ? ` "${info.name}"` : ''}`;
  if (cx < 0 || cy < 0 || cx > vp.width || cy > vp.height) {
    throw new Error(`Element ${ref} (${label}) is outside the visible part of the page and could not be scrolled into view.`);
  }
  const above = await frameCover(wc, ref, { x: cx, y: cy }, label, { signal, blockedHosts });
  const css = { x: (cx - vp.ox) * vp.scale, y: (cy - vp.oy) * vp.scale };
  const zoom = zoomOf(wc);
  return {
    ...info,
    x: Math.round(css.x * zoom),
    y: Math.round(css.y * zoom),
    css,
    frame: key,
    frameUrl: target.frame.url,
    coveredBy: above || info.coveredBy || '',
    coverAbove: !!above,
    redacted: !!info.redacted || policy.isSensitiveField(info),
  };
}

async function elementCenter(wc, ref, { signal, blockedHosts = [], noScroll = false } = {}) {
  if (splitRef(ref).key) return frameCenter(wc, ref, { signal, blockedHosts, noScroll });
  const info = await run(wc, centerOp, noScroll ? { ref: String(ref), noScroll: true } : { ref: String(ref) }, { signal });
  // A frame on top of the element takes the click: never one showing a page agents cannot use.
  if (info.coveredBy && FRAME_COVER_RE.test(info.coveredBy) && cdpTab.peek(wc) && Number.isFinite(info.cx)) {
    const hit = await hitTest(wc, { x: info.cx, y: info.cy }, { signal, blockedHosts });
    if (hit.frame && hit.frame.usable === false) {
      throw new Error(`Element ${ref} (${describeTarget(info)}) is covered by an embedded frame showing a page agents cannot use, `
        + 'so it was not used.');
    }
  }
  const zoom = zoomOf(wc);
  return {
    ...info,
    x: Math.round(info.x * zoom),
    y: Math.round(info.y * zoom),
    redacted: !!info.redacted || policy.isSensitiveField(info),
  };
}

/** Mouse click through Chromium's DevTools input path; false when it can't attach (DevTools open). */
async function devtoolsClick(wc, x, y) {
  const cdp = cdpTab.peek(wc);
  if (cdp) {
    try {
      await cdp.click(x, y);
      return true;
    } catch {
      return false;
    }
  }
  const dbg = safeCall(() => wc.debugger, null);
  if (!dbg) return false;
  let attached = false;
  try {
    if (!dbg.isAttached()) { dbg.attach('1.3'); attached = true; }
    await dbg.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none' });
    await dbg.sendCommand('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
    await dbg.sendCommand('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
    return true;
  } catch {
    return false;
  } finally {
    if (attached) safeCall(() => dbg.detach());
  }
}

/**
 * Trusted input for an element: Electron's (sendInputEvent, insertText) for
 * the main frame, the protocol's for frames, which Electron's input does not
 * reach when they run in another process (insertText would never return).
 */
function inputFor(wc, ref) {
  if (!splitRef(ref).key) {
    return {
      click: async (at) => sendMouseClick(wc, at.x, at.y),
      key: async (name) => sendKey(wc, KEYS[name]),
      insert: (text) => wc.insertText(text),
      clear: async () => { if (typeof wc.delete === 'function') wc.delete(); },
    };
  }
  const cdp = needCdp(wc, 'elements inside frames cannot be used');
  const key = async (name, signal) => {
    for (const ev of cdpKeyEvents(parseKey(name))) await cdp.key(ev, { signal });
  };
  return {
    click: (at, signal) => cdp.click(at.css.x, at.css.y, { signal }),
    key,
    insert: (text, signal) => cdp.insertText(text, { signal }),
    clear: (signal) => key('Delete', signal),
  };
}

async function click(wc, ref, { signal, settleMs = 800, blockedHosts = [] } = {}) {
  const opts = { signal, blockedHosts };
  const at = await elementCenter(wc, ref, opts);
  throwIfAborted(signal);
  const inFrame = !!splitRef(ref).key;
  const armed = await runFor(wc, ref, armPressOp, {}, opts).catch(() => null);
  if (inFrame) await inputFor(wc, ref).click(at, signal);
  else sendMouseClick(wc, at.x, at.y);
  let via = 'mouse';
  if (armed && armed.hidden) {
    // Background tab: make sure the press landed before reporting success.
    const pressed = async () => {
      await sleep(PRESS_CHECK_MS, signal);
      return (await runFor(wc, ref, checkPressOp, {}, opts).catch(() => ({ down: true }))).down;
    };
    if (!(await pressed())) {
      const zoom = zoomOf(wc);
      if (!inFrame && await devtoolsClick(wc, at.x / zoom, at.y / zoom) && await pressed()) {
        via = 'devtools';
      } else {
        throwIfAborted(signal);
        await runFor(wc, ref, domClickOp, {}, opts);
        via = 'dom';
      }
    }
  }
  await runFor(wc, ref, checkPressOp, { disarm: true }, { blockedHosts }).catch(() => { });
  await settle(wc, settleMs, { signal });
  return { ...at, via };
}

const CLICK_ONLY_ROLES = new Set([
  'button', 'link', 'checkbox', 'radio', 'switch', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio',
  'option', 'treeitem', 'slider',
]);
const NOT_TEXT_HINT = 'Use click for buttons, links and custom dropdowns, or select_option for <select> lists.';

function describeTarget(at) {
  return `${at.role || at.tag || 'element'}${at.name ? ` "${at.name}"` : ''}`;
}

/** `type` on a date or time input: sets the value, as typed text never reaches it. */
async function setDateValue(wc, ref, text, at, { submit, signal, blockedHosts = [] }) {
  const value = String(text == null ? '' : text).trim();
  throwIfAborted(signal);
  const res = await runFor(wc, ref, setValueOp, { value }, { signal, blockedHosts });
  if (res.refused) throw new Error(policy.SENSITIVE_FIELD_MESSAGE);
  if (res.invalid) {
    const format = DATE_FORMATS[res.type] || DATE_FORMATS[at.type] || 'a value in the format the field shows';
    throw new Error(`Element ${ref} (${describeTarget(at)}) takes ${format}; ${JSON.stringify(value)} is not one, so nothing was changed.`);
  }
  if (submit) {
    if (!res.focused) {
      throw new Error(`Set element ${ref} (${describeTarget(at)}) to ${JSON.stringify(res.value)}, but it did not take keyboard `
        + 'focus, so Enter was not pressed. Click the form\'s submit button instead.');
    }
    await sleep(KEY_DELAY_MS, signal);
    await inputFor(wc, ref).key('Enter', signal);
  }
  await settle(wc, submit ? 1500 : 300, { signal });
  return { ...at, typed: value.length, submitted: !!submit, valueSet: true, value: res.value };
}

async function typeText(wc, ref, text, { clear = true, submit = false, signal, blockedHosts = [] } = {}) {
  const at = await elementCenter(wc, ref, { signal, blockedHosts });
  if (at.redacted || policy.isSensitiveField(at)) throw new Error(policy.SENSITIVE_FIELD_MESSAGE);
  // The click that focuses the field would go to what is on top of its frame,
  // which nobody was asked about.
  if (at.coverAbove) {
    throw new Error(`Element ${ref} (${describeTarget(at)}) is covered by ${at.coveredBy} on the page, so it was not clicked to `
      + 'type into. Close what covers it first (take a snapshot to find it).');
  }
  if (at.tag === 'select') throw new Error(`Element ${ref} is a dropdown list; use select_option instead.`);
  if (at.tag === 'input' && Object.prototype.hasOwnProperty.call(DATE_FORMATS, at.type)) {
    return setDateValue(wc, ref, text, at, { submit, signal, blockedHosts });
  }
  // Refused before the click, which on these would itself act (submit a
  // form, follow a link, toggle a box, open a file chooser).
  if (!at.editable && (at.tag === 'input' || CLICK_ONLY_ROLES.has(at.role))) {
    throw new Error(`Element ${ref} (${describeTarget(at)}) is not a text field. ${NOT_TEXT_HINT}`);
  }
  throwIfAborted(signal);
  const io = inputFor(wc, ref);
  await io.click(at, signal);
  await sleep(FOCUS_DELAY_MS, signal);
  const focus = await runFor(wc, ref, focusOp, { clear: !!clear }, { signal, blockedHosts });
  // Checked again on what actually has focus: a click can land in a password
  // field that sits under, or is moved onto, the element the agent named.
  if (focus.redacted || policy.isSensitiveField(focus)) throw new Error(policy.SENSITIVE_FIELD_MESSAGE);
  if (!focus.focused) {
    throw new Error(`Element ${ref} did not take keyboard focus, so nothing was typed. Take a new snapshot and pick the text field.`);
  }
  // insertText goes wherever focus really is. Focus inside a cross-origin frame
  // or a closed shadow root shows up here only as the frame or the host, which
  // the check above cannot look into, so anything but a text field it has
  // inspected is refused.
  if (!focus.editable) {
    if (focus.frame) {
      throw new Error(`Element ${ref} moved the keyboard focus into an embedded frame that cannot be checked for password and payment fields, so nothing was typed.`);
    }
    throw new Error(`Element ${ref} (${describeTarget(at)}) did not put the cursor in a text field this tool can type into, `
      + `so nothing was typed. ${NOT_TEXT_HINT}`);
  }
  throwIfAborted(signal);
  // Inputs without a selection API (email, number): End moves the caret.
  if (!clear && !focus.atEnd && focus.tag === 'input') {
    await io.key('End', signal);
    await sleep(KEY_DELAY_MS, signal);
  }
  const value = String(text == null ? '' : text);
  if (value) await io.insert(value, signal);
  else if (clear) await io.clear(signal);
  if (submit) {
    await sleep(KEY_DELAY_MS, signal);
    await io.key('Enter', signal);
  }
  await settle(wc, submit ? 1500 : 300, { signal });
  return { ...at, typed: value.length, submitted: !!submit };
}

/** True for the keys that copy or cut the selection: Control+C, Control+X (Meta on macOS). */
function copyKey(k) {
  return !!k && (k.control || k.meta) && !k.alt && !k.shift && (k.char === 'c' || k.char === 'x');
}

/**
 * Why a key must not go where the keyboard focus is (`focus` from
 * focusedElement), or ''. Keys reach focus wherever it is, frames from other
 * sites included: never a frame showing a page agents cannot use, nor one
 * Biclutch cannot identify; and a copy or cut never takes a password or
 * payment field's value.
 */
function keyFocusRefusal(focus, k) {
  const frame = focus && focus.frame;
  const label = (k && k.label) || 'The key';
  if (frame && frame.usable === false) {
    return `The keyboard focus is inside a frame showing a page agents cannot use, so ${label} was not pressed. Click an `
      + 'element on the page outside that frame to move the focus first.';
  }
  if (frame && !frame.inspectable) {
    return `The keyboard focus is inside an embedded frame Biclutch cannot check, so ${label} was not pressed. Click an `
      + 'element on the page to move the focus first.';
  }
  if (copyKey(k) && focus && ((focus.info && focus.info.redacted) || focus.selection)) {
    return `${label} would copy from a password or payment field, which agents cannot do. Those fields are for the person.`;
  }
  return '';
}

/**
 * Why key `k` (parseKey) must not be pressed where the focus is now, or ''
 * (keyFocusRefusal). The focus is looked up only when that can matter: the
 * page has frames, or `k` copies or cuts. Other keys on a page without frames
 * cost nothing, and never wait for a loading page.
 */
async function keyFocusCheck(wc, k, { signal, blockedHosts = [] } = {}) {
  if (!copyKey(k) && !hasChildFrames(wc)) return '';
  return keyFocusRefusal(await focusedElement(wc, { signal, blockedHosts }), k);
}

/**
 * Presses a key or a combination (parseKey). Refused: browser-level
 * shortcuts, paste, and plain characters (keyRefusal), and keys bound where
 * keyFocusRefusal says no (the focus is checked first when the page has
 * frames, and for copy and cut). Sent through the protocol when it is
 * attached (it reaches focus inside frames from other sites, and the
 * application menu never sees it), else with sendInputEvent.
 */
async function pressKey(wc, key, { signal, settleMs = 500, blockedHosts = [] } = {}) {
  const k = parseKey(key);
  if (!k) {
    throw new Error(`Unknown key ${JSON.stringify(String(key))}. Give a key name (${KEY_NAMES.join(', ')}, or F1 to F12), `
      + 'or a combination such as "Control+A", "Shift+Tab" or "Meta+Enter".');
  }
  const refusal = keyRefusal(k);
  if (refusal) throw new Error(refusal);
  checkAlive(wc);
  throwIfAborted(signal);
  const why = await keyFocusCheck(wc, k, { signal, blockedHosts });
  if (why) throw new Error(why);
  const cdp = cdpTab.peek(wc);
  if (cdp) {
    for (const ev of cdpKeyEvents(k)) await cdp.key(ev, { signal });
  } else if (k.name && !hasModifiers(k)) {
    sendKey(wc, KEYS[k.name]);
  } else {
    for (const ev of electronKeyEvents(k)) wc.sendInputEvent(ev);
  }
  await settle(wc, settleMs, { signal });
  return { key: k.label };
}

async function selectOption(wc, ref, value, { signal, blockedHosts = [] } = {}) {
  const res = await runFor(wc, ref, selectOp, { value: String(value == null ? '' : value) }, { signal, blockedHosts });
  if (res.refused) throw new Error(policy.SENSITIVE_FIELD_MESSAGE);
  await settle(wc, 500, { signal });
  return res;
}

async function scroll(wc, direction, amount = 1, { signal } = {}) {
  if (direction !== 'up' && direction !== 'down') throw new Error('direction must be "up" or "down".');
  const screens = Number(amount);
  if (!Number.isFinite(screens) || screens <= 0) throw new Error('amount must be a positive number of screens.');
  const res = await run(wc, scrollOp, { direction, amount: Math.min(screens, 50) }, { signal });
  await settle(wc, 300, { signal });
  return res;
}

async function readText(wc, { maxChars = 20000, signal } = {}) {
  const value = await run(wc, readOp, { maxChars: Math.floor(clampNumber(maxChars, 0, 1000000, 20000)) }, { signal });
  return {
    title: value.title || safeCall(() => wc.getTitle()) || '',
    url: value.url || safeCall(() => wc.getURL()) || '',
    text: value.text || '',
    truncated: !!value.truncated,
  };
}

async function waitFor(wc, { text, timeoutMs = 10000, signal } = {}) {
  const limit = clampNumber(timeoutMs, 0, WAIT_MAX_MS, 10000);
  const start = Date.now();
  checkAlive(wc);
  const needle = String(text == null ? '' : text).replace(/\s+/g, ' ').trim().toLowerCase();
  if (!needle) {
    await sleep(limit, signal);
    return { found: false, elapsedMs: Date.now() - start };
  }
  for (;;) {
    const left = limit - (Date.now() - start);
    // A loading page cannot be read: polling it would only pile up calls.
    let loading = pageLoading(wc);
    if (!loading) {
      try {
        const found = await run(wc, hasTextOp, { needle }, { signal, timeoutMs: Math.max(1000, Math.min(left, 3000)) });
        if (found) return { found: true, elapsedMs: Date.now() - start };
      } catch {
        throwIfAborted(signal);
        checkAlive(wc);
        // Otherwise the page was mid-navigation or busy; poll again.
        loading = pageLoading(wc);
      }
    }
    const remaining = limit - (Date.now() - start);
    // `loading`: the text could not be looked for, which is not "not there".
    if (remaining <= 0) return { found: false, loading, elapsedMs: Date.now() - start };
    await sleep(Math.min(WAIT_POLL_MS, remaining), signal);
  }
}

/** The regions a screenshot must black out right now (see maskOp). */
async function measureMasks(wc, signal) {
  const res = await run(wc, maskOp, { scanLimit: MASK_SCAN_LIMIT }, { signal });
  if (!res || !res.complete) {
    throw new Error('The page is too large to check for password and payment fields, so no screenshot was taken. Use snapshot instead.');
  }
  if (!(res.width > 0 && res.height > 0) || !Array.isArray(res.rects)) throw new Error(UNSAFE_SHOT);
  return res;
}

const sameMasks = (a, b) => a.width === b.width && a.height === b.height
  && JSON.stringify(a.rects) === JSON.stringify(b.rects);

/** Paints `rects` (CSS px, scaled by sx and sy) opaque black into a 4-byte-per-pixel bitmap. */
function paintMasks(bitmap, width, height, rects, sx, sy) {
  for (const rect of rects) {
    const [x, y, w, h] = Array.isArray(rect) ? rect.map(Number) : [];
    if (![x, y, w, h].every(Number.isFinite)) throw new Error(UNSAFE_SHOT);
    const left = Math.max(0, Math.floor((x - MASK_PAD) * sx));
    const top = Math.max(0, Math.floor((y - MASK_PAD) * sy));
    const right = Math.min(width, Math.ceil((x + w + MASK_PAD) * sx));
    const bottom = Math.min(height, Math.ceil((y + h + MASK_PAD) * sy));
    if (right <= left || bottom <= top) continue;
    const line = Buffer.alloc((right - left) * 4);
    // Black with full alpha in both BGRA and RGBA.
    for (let i = 3; i < line.length; i += 4) line[i] = 255;
    for (let row = top; row < bottom; row++) line.copy(bitmap, (row * width + left) * 4);
  }
}

function electronNativeImage() {
  try { return require('electron').nativeImage; } catch { return null; }
}

/**
 * The never-expose rules hold for pixels too: password, card and one-time-code
 * fields (whatever their type now) and frames from other sites are blacked
 * out. Their boxes are measured before and after the capture, and the capture
 * is retried while they move.
 */
// Per tab: the last screenshot's size and the page it showed (for click_at, hover and drag by position).
const lastShots = new WeakMap();

async function screenshot(wc, { maxWidth = 1280, signal, nativeImage } = {}) {
  checkAlive(wc);
  throwIfAborted(signal);
  const empty = 'The screenshot came out empty. The tab may not be rendered yet; wait a moment and try again, or use snapshot.';
  // Chromium has no picture of a tab that sits behind the active one (capturePage and the
  // DevTools capture both fail or hang), and showing it would take over the person's screen.
  const vis = await run(wc, visibilityOp, {}, { signal }).catch(() => null);
  if (vis && vis.hidden) {
    throw new Error('This tab is in the background, so it can\'t be photographed without bringing it to the front. '
      + 'Use snapshot or read_page instead, or ask the person to switch to the tab.');
  }
  let image;
  let masks;
  for (let attempt = 1; ; attempt++) {
    const before = await measureMasks(wc, signal);
    image = await guard(Promise.resolve().then(() => wc.capturePage(undefined, { stayHidden: true })), {
      signal,
      timeoutMs: 15000,
      timeoutMessage: 'Taking the screenshot took too long.',
    });
    const after = await measureMasks(wc, signal);
    masks = { before, after };
    if (sameMasks(before, after) || attempt >= SHOT_ATTEMPTS) break;
    await sleep(SHOT_RETRY_MS, signal);
  }
  if (!image || image.isEmpty()) {
    checkAlive(wc);
    throw new Error(empty);
  }
  let { width, height } = image.getSize();
  if (!(width > 0 && height > 0)) throw new Error(empty);
  const limit = Math.floor(clampNumber(maxWidth, 100, 8000, 1280));
  if (width > limit) {
    image = image.resize({ width: limit, quality: 'good' });
    ({ width, height } = image.getSize());
  }
  const { before, after } = masks;
  const rects = sameMasks(before, after) ? after.rects : [...before.rects, ...after.rects];
  if (rects.length) {
    const bitmap = image.toBitmap();
    const images = nativeImage || electronNativeImage();
    if (!Buffer.isBuffer(bitmap) || bitmap.length !== width * height * 4
      || !images || typeof images.createFromBitmap !== 'function') {
      throw new Error(UNSAFE_SHOT);
    }
    paintMasks(bitmap, width, height, rects, width / after.width, height / after.height);
    image = images.createFromBitmap(bitmap, { width, height });
  }
  const jpeg = image.toJPEG(75);
  if (!jpeg || !jpeg.length) throw new Error(empty);
  // click_at, hover and drag take points in this image's pixels.
  lastShots.set(wc, {
    width, height, vw: after.width, vh: after.height, scrollX: after.scrollX, scrollY: after.scrollY, zoom: zoomOf(wc),
    url: safeCall(() => wc.getURL(), ''),
  });
  return {
    data: jpeg.toString('base64'),
    width,
    height,
    hidden: { fields: Math.max(before.fields, after.fields), frames: Math.max(before.frames, after.frames) },
  };
}

// ---------- by position (click_at, hover, drag), find, uploads ----------

/**
 * Which child frame of `parent` is the frame element pointOp just hit there
 * (or, with slot '__biclutchFocus', the one activeOp found focus in).
 */
async function hitChild(cdp, parent, kids, signal, slot = '__biclutchHit') {
  for (const kid of kids) {
    const same = await cdp.callOnOwner(kid, parent, `function () { return this === globalThis.${slot}; }`, { signal })
      .catch(() => false);
    if (same) return kid;
  }
  return null;
}

/**
 * Where the keyboard focus is: { info, frame, selection }. info describes
 * the focused element (tag, type, autocomplete, role, name, editable,
 * redacted), or is null when nothing in particular has focus or it cannot
 * be told; frame is null for the main frame, { key, url, inspectable: true,
 * usable: true } for a frame agents may use, { usable: false } for one
 * showing a page agents cannot use, and { inspectable: false } for a frame
 * that cannot be identified (without the DevTools connection, any frame from
 * another site). selection: see activeOp.
 */
async function focusedElement(wc, { signal, blockedHosts = [] } = {}) {
  checkAlive(wc);
  // Through the protocol when it is there: it walks frames from other sites,
  // and does not wait for a loading page as Electron's isolated world does.
  const cdp = cdpTab.peek(wc);
  if (!cdp) {
    const r = await run(wc, activeOp, { descend: true }, { signal });
    if (r.frame) return { info: null, frame: { key: '', url: '', name: r.name || '', inspectable: false, usable: true }, selection: !!r.selection };
    return { info: r.info || null, frame: null, selection: !!r.selection };
  }
  if (cdp.dialog) throw dialogError(cdp.dialog);
  const all = framesWithVerdicts(await cdp.frames({ signal }), blockedHosts);
  let frame = all.find((f) => f.main);
  let selection = false;
  for (let depth = 0; frame && depth < 10; depth++) {
    const r = await runInFrame(wc, { cdp, frame, all }, activeOp, { descend: false }, { signal, blockedHosts });
    selection = selection || !!r.selection;
    const here = frame.main ? null : { key: frame.key, url: frame.url, inspectable: true, usable: true };
    if (!r.frame) return { info: r.info || null, frame: here, selection };
    const child = await hitChild(cdp, frame, all.filter((f) => f.parentId === frame.frameId), signal, '__biclutchFocus');
    if (!child) return { info: null, frame: { key: '', url: '', name: r.name || '', inspectable: false, usable: true }, selection };
    if (!child.verdict.ok) return { info: null, frame: { key: child.key, url: '', inspectable: true, usable: false }, selection };
    frame = child;
  }
  return { info: null, frame: { key: '', url: '', inspectable: false, usable: true }, selection };
}

/**
 * What is at `client` (the main frame's CSS px): { info } for an element
 * (info: role, name, tag, type, editable, redacted, text), with `frame` set
 * when it is inside a frame ({ key, url }); or { frame: { inspectable: false
 * } } for a frame that cannot be looked into, or { frame: { usable: false } }
 * for one showing a page agents cannot use.
 */
async function hitTest(wc, client, { signal, blockedHosts = [] } = {}) {
  const cdp = cdpTab.peek(wc);
  if (!cdp) {
    const r = await run(wc, pointOp, { x: client.x, y: client.y, descend: true }, { signal });
    if (r.info) return { info: r.info, frame: null };
    if (r.frame) return { info: null, frame: { key: '', url: '', name: r.name || '', inspectable: false, usable: true } };
    return { info: null, frame: null };
  }
  if (cdp.dialog) throw dialogError(cdp.dialog);
  const all = framesWithVerdicts(await cdp.frames({ signal }), blockedHosts);
  let frame = all.find((f) => f.main);
  let { x, y } = client;
  for (let depth = 0; frame && depth < 10; depth++) {
    const r = await runInFrame(wc, { cdp, frame, all }, pointOp, { x, y, descend: false }, { signal, blockedHosts });
    if (r.info) return { info: r.info, frame: frame.main ? null : { key: frame.key, url: frame.url, inspectable: true, usable: true } };
    if (!r.frame) return { info: null, frame: null };
    const child = await hitChild(cdp, frame, all.filter((f) => f.parentId === frame.frameId), signal);
    if (!child) return { info: null, frame: { key: '', url: '', name: r.name || '', inspectable: false, usable: true } };
    if (!child.verdict.ok) return { info: null, frame: { key: child.key, url: '', inspectable: true, usable: false } };
    if (r.scaled) return { info: null, frame: { key: child.key, url: child.url, name: r.name || '', inspectable: false, usable: true } };
    frame = child;
    x = r.x;
    y = r.y;
  }
  return { info: null, frame: { key: frame ? frame.key : '', url: '', inspectable: false, usable: true } };
}

/**
 * (x, y) in the last screenshot's pixels, as a point on the page: { x, y }
 * in DIP, css (the protocol's CSS px), client, and what is there (hitTest).
 * Refused without a screenshot, and when the page moved since it was taken
 * (another page, scrolled, resized, zoomed, the tab no longer in front).
 */
async function pointAt(wc, x, y, { signal, blockedHosts = [] } = {}) {
  const shot = lastShots.get(wc);
  if (!shot) throw new Error('Take a screenshot of this tab first: x and y are pixels in its last screenshot.');
  if (!(Number.isFinite(x) && Number.isFinite(y) && x >= 0 && y >= 0 && x < shot.width && y < shot.height)) {
    throw new Error(`The point (${x}, ${y}) is outside the last screenshot, which is ${shot.width}x${shot.height} pixels.`);
  }
  const vp = await viewport(wc, signal);
  const zoom = zoomOf(wc);
  const moved = vp.hidden ? 'the tab went to the background'
    : vp.url !== shot.url ? 'the tab moved to another page'
      : vp.width !== shot.vw || vp.height !== shot.vh ? 'the window changed size'
        : Math.abs(vp.scrollX - shot.scrollX) > 1 || Math.abs(vp.scrollY - shot.scrollY) > 1 ? 'the page scrolled'
          : zoom !== shot.zoom ? 'the zoom changed' : '';
  if (moved) throw new Error(`Since the last screenshot ${moved}, so its pixels no longer match the page. Take a new screenshot first.`);
  // The screenshot shows the visual viewport, maskOp's units (screenshot()).
  const css = { x: (x * shot.vw) / shot.width, y: (y * shot.vh) / shot.height };
  const client = { x: css.x / vp.scale + vp.ox, y: css.y / vp.scale + vp.oy };
  const hit = await hitTest(wc, client, { signal, blockedHosts });
  return { x: Math.round(css.x * zoom), y: Math.round(css.y * zoom), css, client, ...hit };
}

/** A trusted click at a point from pointAt. */
async function clickAt(wc, point, { signal, settleMs = 800 } = {}) {
  checkAlive(wc);
  throwIfAborted(signal);
  const cdp = cdpTab.peek(wc);
  // The protocol's input reaches frames from other sites; sendInputEvent stops at the main frame's process.
  if (cdp) await cdp.click(point.css.x, point.css.y, { signal });
  else sendMouseClick(wc, point.x, point.y);
  await settle(wc, settleMs, { signal });
  return point;
}

/** Where an end of a hover or drag is: a ref's centre, or a point from pointAt. */
async function placeOf(wc, end, opts) {
  if (end && end.point) return end.point;
  const at = await elementCenter(wc, end.ref, opts);
  const zoom = zoomOf(wc);
  return { ...at, css: at.css || { x: at.x / zoom, y: at.y / zoom } };
}

/** Moves the mouse over a ref ({ ref }) or a point ({ point } from pointAt), and leaves it there. */
async function hover(wc, target, { signal, blockedHosts = [] } = {}) {
  const at = await placeOf(wc, target, { signal, blockedHosts });
  checkAlive(wc);
  throwIfAborted(signal);
  const cdp = cdpTab.peek(wc);
  if (cdp) await cdp.mouse('mouseMoved', at.css.x, at.css.y, { signal });
  else if (target.ref && splitRef(target.ref).key) needCdp(wc, 'elements inside frames cannot be used');
  else wc.sendInputEvent({ type: 'mouseMove', x: at.x, y: at.y });
  await settle(wc, 300, { signal });
  return at;
}

/**
 * Why a drag must not start, or '': from a password or payment field (`source`,
 * what is at the start), or while text in one is selected (`focus` from
 * focusedElement). Dropped elsewhere, its value would show in a plain field.
 */
function dragRefusal(source, focus) {
  if (source && (source.redacted || policy.isSensitiveField(source))) {
    return 'The drag would start on a password or payment field, which agents cannot drag from. Those fields are for the person.';
  }
  if (focus && focus.selection) {
    return 'Text in a password or payment field is selected, and a drag could carry it out, so nothing was dragged. '
      + 'Click somewhere else on the page first.';
  }
  return '';
}

const DRAG_STEPS = 12;
const DRAG_STEP_MS = 16;
const DRAG_START_MS = 300;

/**
 * Presses the mouse at `from`, moves it to `to` in steps, and lets go.
 * from and to are { ref } or { point }. Drags are intercepted through the
 * protocol before the press, so a page's HTML5 drag and drop is finished
 * with Input.dispatchDragEvent instead of the system's drag loop, which
 * would wait for the real mouse; drags pages run on mouse events get the
 * moves. Needs the protocol; the interception ends whatever happens.
 */
async function drag(wc, from, to, { signal, blockedHosts = [] } = {}) {
  const cdp = needCdp(wc, 'drag cannot be used (without it, a page\'s drag would wait for the real mouse)');
  // A point is from the last screenshot: scrolling for a ref would move it.
  const noScroll = !!(from.point || to.point);
  const a = await placeOf(wc, from, { signal, blockedHosts, noScroll });
  const b = await placeOf(wc, to, { signal, blockedHosts, noScroll: true });
  const why = dragRefusal(from.point ? from.point.info : a, await focusedElement(wc, { signal, blockedHosts }));
  if (why) throw new Error(why);
  await cdp.send('Input.setInterceptDrags', { enabled: true }, '', { signal });
  let data = null;
  const onMessage = (method, params) => { if (method === 'Input.dragIntercepted') data = params && params.data; };
  cdp.on('message', onMessage);
  let down = false;
  try {
    await cdp.mouse('mouseMoved', a.css.x, a.css.y, { signal });
    await cdp.mouse('mousePressed', a.css.x, a.css.y, { signal });
    down = true;
    for (let i = 1; i <= DRAG_STEPS && !data; i++) {
      const x = a.css.x + ((b.css.x - a.css.x) * i) / DRAG_STEPS;
      const y = a.css.y + ((b.css.y - a.css.y) * i) / DRAG_STEPS;
      await cdp.mouse('mouseMoved', x, y, { buttons: 1, signal });
      await sleep(DRAG_STEP_MS, signal);
    }
    for (let waited = 0; !data && waited < DRAG_START_MS; waited += 50) await sleep(50, signal);
    if (data) {
      for (const type of ['dragEnter', 'dragOver', 'drop']) {
        await cdp.send('Input.dispatchDragEvent', { type, x: b.css.x, y: b.css.y, data, modifiers: 0 }, '', { signal });
      }
    } else {
      await cdp.mouse('mouseMoved', b.css.x, b.css.y, { buttons: 1, signal });
    }
    await cdp.mouse('mouseReleased', b.css.x, b.css.y, { signal });
    down = false;
  } finally {
    cdp.removeListener('message', onMessage);
    if (down) await cdp.mouse('mouseReleased', b.css.x, b.css.y).catch(() => { });
    await cdp.send('Input.setInterceptDrags', { enabled: false }).catch(() => { });
  }
  await settle(wc, 500, { signal });
  return { from: a, to: b, html5: !!data };
}

/**
 * Visible elements containing `text` (case-insensitive), frames included:
 * { matches: [{ ref, role, name, text?, frame? }], more, framesNote? }.
 */
async function find(wc, text, { signal, blockedHosts = [], max = 20 } = {}) {
  const needle = String(text == null ? '' : text).replace(/\s+/g, ' ').trim().toLowerCase();
  if (!needle) throw new Error('Give some text to look for.');
  const limit = Math.floor(clampNumber(max, 1, 100, 20));
  const main = await run(wc, findOp, { needle, max: limit, base: refFloor.get(wc) || 1 }, { signal });
  const next = Number(main.next);
  if (Number.isSafeInteger(next) && next > (refFloor.get(wc) || 1)) refFloor.set(wc, next);
  const out = { matches: Array.isArray(main.matches) ? [...main.matches] : [], more: !!main.more };
  if (!hasChildFrames(wc)) return out;
  const cdp = cdpTab.peek(wc);
  if (!cdp) {
    out.framesNote = 'This page has embedded frames, which could not be searched.';
    return out;
  }
  if (cdp.dialog) throw dialogError(cdp.dialog);
  const all = framesWithVerdicts(await cdp.frames({ signal }), blockedHosts);
  let floors = frameRefFloor.get(wc);
  if (!floors) frameRefFloor.set(wc, (floors = new Map()));
  let looked = 0;
  for (const frame of all) {
    if (frame.main || !frame.verdict.ok) continue;
    if (out.matches.length >= limit || looked >= MAX_FRAMES) {
      out.more = true;
      break;
    }
    looked++;
    try {
      const r = await runInFrame(wc, { cdp, frame, all }, findOp, {
        needle, max: limit - out.matches.length, base: floors.get(frame.key) || 1,
      }, { signal, blockedHosts });
      const n = Number(r.next);
      if (Number.isSafeInteger(n) && n > (floors.get(frame.key) || 1)) floors.set(frame.key, n);
      for (const m of r.matches || []) out.matches.push({ ...m, ref: `${frame.key}:${m.ref}`, frame: frame.key });
      if (r.more) out.more = true;
    } catch (err) {
      if (err && err.dialog) throw err;
      throwIfAborted(signal);
    }
  }
  return out;
}

/**
 * The file input behind `ref` (the input itself, a label for it, or an
 * element with one file input inside): { multiple, accept, disabled, role,
 * name, origin } or { none: true, role, name }. `origin` is the page's, or
 * for a frame ref the frame's.
 */
async function fileInput(wc, ref, { signal, blockedHosts = [] } = {}) {
  const { key } = splitRef(ref);
  let url = safeCall(() => wc.getURL(), '');
  if (key) url = (await frameTarget(wc, key, { signal, blockedHosts })).frame.url;
  const info = await runFor(wc, ref, fileInputOp, {}, { signal, blockedHosts });
  let origin = '';
  try { origin = new URL(/^blob:/i.test(url) ? url.slice(5) : url).origin; } catch { origin = ''; }
  return { ...info, origin: origin && origin !== 'null' ? origin : '' };
}

/**
 * Puts `files` (absolute paths, already checked) in the file input behind
 * `ref` with DOM.setFileInputFiles; the page gets input and change events as
 * if the person had picked them. A main-frame ref's element is handed from
 * page-driver's world to the protocol's with an event named afresh each time.
 */
async function setFiles(wc, ref, files, { signal, blockedHosts = [] } = {}) {
  const cdp = needCdp(wc, 'files cannot be given to the page');
  const { key, local } = splitRef(ref);
  let objectId = null;
  let sessionId = '';
  if (key) {
    const target = await frameTarget(wc, key, { signal, blockedHosts });
    sessionId = target.frame.sessionId;
    const expression = `(() => { 'use strict';\n${PRELUDE}\nlet el = null; try { el = lib.get(${JSON.stringify(local)}); } catch (e) { return null; }\nreturn lib.fileInputOf(el); })()`;
    ({ objectId } = await cdp.evaluate(target.frame, expression, { signal, byValue: false }));
  } else {
    const main = (await cdp.frames({ signal })).find((f) => f.main);
    const nonce = crypto.randomBytes(12).toString('hex');
    const event = `biclutch-file-${nonce}`;
    const slot = `__biclutchFile${nonce}`;
    await cdp.evaluate(main, `(() => { globalThis[${JSON.stringify(slot)}] = null; addEventListener(${JSON.stringify(event)}, (e) => {
      globalThis[${JSON.stringify(slot)}] = e.composedPath()[0] || null; e.stopImmediatePropagation(); }, { capture: true, once: true }); return true; })()`, { signal });
    await run(wc, fileHandoffOp, { ref: String(ref), event }, { signal });
    ({ objectId } = await cdp.evaluate(main, `(() => { const el = globalThis[${JSON.stringify(slot)}]; delete globalThis[${JSON.stringify(slot)}];
      return el && el.localName === 'input' && el.type === 'file' ? el : null; })()`, { signal, byValue: false }));
  }
  if (!objectId) throw new Error(`Element ${ref} is no longer a file input; take a new snapshot.`);
  try {
    await cdp.setFileInputFiles(objectId, files, sessionId, { signal });
  } finally {
    cdp.release(objectId, sessionId);
  }
  await settle(wc, 500, { signal });
  return { count: files.length };
}


module.exports = {
  WORLD_ID,
  KEY_NAMES,
  snapshot,
  elementCenter,
  click,
  typeText,
  pressKey,
  selectOption,
  scroll,
  readText,
  waitFor,
  screenshot,
  settle,
  hover,
  pointAt,
  clickAt,
  drag,
  find,
  fileInput,
  setFiles,
  parseKey,
  keyRefusal,
  acceleratorMatches,
  cdpKeyEvents,
  electronKeyEvents,
  dialogNote,
  splitRef,
  frameVerdict,
  focusedElement,
  keyFocusCheck,
  keyFocusRefusal,
  dragRefusal,
  copyKey,
  // page-driver's in-page code, for background-driver.js (which otherwise compiles this file again).
  inPage: {
    pageScript, snapshotOp, centerOp, focusOp, armPressOp, domClickOp, setValueOp, maskOp,
    selectOp, scrollOp, readOp, hasTextOp, paintMasks, DATE_FORMATS, MASK_SCAN_LIMIT, KEY_NAMES,
  },
};
