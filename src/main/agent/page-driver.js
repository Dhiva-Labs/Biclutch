'use strict';

// Drives one tab's webContents for the agent tools. Page code runs only in an
// isolated world, so page scripts can neither see these helpers nor tamper
// with their results; input goes in as trusted events (sendInputEvent and
// insertText), exactly as if the person used the mouse and keyboard. Only
// <select> lists and date and time pickers, which typed text does not reach,
// get their value set directly, with input and change events.

const policy = require('./policy');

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

  return {
    state, clean, cut, get, prune, fieldOf, sensitive, markPasswords, isField, roleOf, nameOf, isCandidate,
    visibleRect, walk, describe, frameDocument, deepActive, owns, isEditable, coveredBy, scrollContainer, styleOf,
    FRAMES, DATE_INPUTS,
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
  const elements = chosen.map((c) => lib.describe(c.el));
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
  if (typeof el.scrollIntoView === 'function') {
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
  return { complete, width: innerWidth, height: innerHeight, rects, fields, frames };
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
function guard(promise, { signal, timeoutMs, timeoutMessage } = {}) {
  return new Promise((resolve, reject) => {
    let done = false;
    let timer = null;
    const onAbort = () => finish(reject, abortError(signal));
    const finish = (fn, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      fn(value);
    };
    Promise.resolve(promise).then((v) => finish(resolve, v), (e) => finish(reject, e));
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
    const left = end - Date.now();
    if (left <= 0) throw new Error(STILL_LOADING);
    await sleep(Math.min(SETTLE_POLL_MS, left), signal);
    checkAlive(wc);
  }
}

async function run(wc, op, args, { signal, timeoutMs = PAGE_TIMEOUT_MS } = {}) {
  checkAlive(wc);
  throwIfAborted(signal);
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

/** The documented key name for `key` (case-insensitive), or null. */
function keyName(key) {
  const wanted = String(key == null ? '' : key).trim().toLowerCase();
  return KEY_NAMES.find((k) => k.toLowerCase() === wanted) || null;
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

async function snapshot(wc, { maxElements = 300, maxText = 4000, signal } = {}) {
  const base = refFloor.get(wc) || 1;
  const value = await run(wc, snapshotOp, {
    maxElements: Math.floor(clampNumber(maxElements, 1, 5000, 300)),
    maxText: Math.floor(clampNumber(maxText, 0, 200000, 4000)),
    base,
  }, { signal });
  const next = Number(value.next);
  if (Number.isSafeInteger(next) && next > (refFloor.get(wc) || 1)) refFloor.set(wc, next);
  return {
    title: value.title || safeCall(() => wc.getTitle()) || '',
    url: value.url || safeCall(() => wc.getURL()) || '',
    elements: Array.isArray(value.elements) ? value.elements : [],
    text: value.text || '',
    truncated: !!value.truncated,
  };
}

async function elementCenter(wc, ref, { signal } = {}) {
  const info = await run(wc, centerOp, { ref: String(ref) }, { signal });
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

async function click(wc, ref, { signal, settleMs = 800 } = {}) {
  const at = await elementCenter(wc, ref, { signal });
  throwIfAborted(signal);
  const armed = await run(wc, armPressOp, { ref: String(ref) }, { signal }).catch(() => null);
  sendMouseClick(wc, at.x, at.y);
  let via = 'mouse';
  if (armed && armed.hidden) {
    // Background tab: make sure the press landed before reporting success.
    const pressed = async () => {
      await sleep(PRESS_CHECK_MS, signal);
      return (await run(wc, checkPressOp, {}, { signal }).catch(() => ({ down: true }))).down;
    };
    if (!(await pressed())) {
      const zoom = zoomOf(wc);
      if (await devtoolsClick(wc, at.x / zoom, at.y / zoom) && await pressed()) {
        via = 'devtools';
      } else {
        throwIfAborted(signal);
        await run(wc, domClickOp, { ref: String(ref) }, { signal });
        via = 'dom';
      }
    }
  }
  await run(wc, checkPressOp, { disarm: true }).catch(() => { });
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
async function setDateValue(wc, ref, text, at, { submit, signal }) {
  const value = String(text == null ? '' : text).trim();
  throwIfAborted(signal);
  const res = await run(wc, setValueOp, { ref: String(ref), value }, { signal });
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
    sendKey(wc, KEYS.Enter);
  }
  await settle(wc, submit ? 1500 : 300, { signal });
  return { ...at, typed: value.length, submitted: !!submit, valueSet: true, value: res.value };
}

async function typeText(wc, ref, text, { clear = true, submit = false, signal } = {}) {
  const at = await elementCenter(wc, ref, { signal });
  if (at.redacted || policy.isSensitiveField(at)) throw new Error(policy.SENSITIVE_FIELD_MESSAGE);
  if (at.tag === 'select') throw new Error(`Element ${ref} is a dropdown list; use select_option instead.`);
  if (at.tag === 'input' && Object.prototype.hasOwnProperty.call(DATE_FORMATS, at.type)) {
    return setDateValue(wc, ref, text, at, { submit, signal });
  }
  // Refused before the click, which on these would itself act (submit a
  // form, follow a link, toggle a box, open a file chooser).
  if (!at.editable && (at.tag === 'input' || CLICK_ONLY_ROLES.has(at.role))) {
    throw new Error(`Element ${ref} (${describeTarget(at)}) is not a text field. ${NOT_TEXT_HINT}`);
  }
  throwIfAborted(signal);
  sendMouseClick(wc, at.x, at.y);
  await sleep(FOCUS_DELAY_MS, signal);
  const focus = await run(wc, focusOp, { ref: String(ref), clear: !!clear }, { signal });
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
    sendKey(wc, KEYS.End);
    await sleep(KEY_DELAY_MS, signal);
  }
  const value = String(text == null ? '' : text);
  if (value) await wc.insertText(value);
  else if (clear && typeof wc.delete === 'function') wc.delete();
  if (submit) {
    await sleep(KEY_DELAY_MS, signal);
    sendKey(wc, KEYS.Enter);
  }
  await settle(wc, submit ? 1500 : 300, { signal });
  return { ...at, typed: value.length, submitted: !!submit };
}

async function pressKey(wc, key, { signal, settleMs = 500 } = {}) {
  const name = keyName(key);
  if (!name) throw new Error(`Unknown key ${JSON.stringify(String(key))}. Allowed keys: ${KEY_NAMES.join(', ')}.`);
  checkAlive(wc);
  throwIfAborted(signal);
  sendKey(wc, KEYS[name]);
  await settle(wc, settleMs, { signal });
  return { key: name };
}

async function selectOption(wc, ref, value, { signal } = {}) {
  const res = await run(wc, selectOp, { ref: String(ref), value: String(value == null ? '' : value) }, { signal });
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
  return {
    data: jpeg.toString('base64'),
    width,
    height,
    hidden: { fields: Math.max(before.fields, after.fields), frames: Math.max(before.frames, after.frames) },
  };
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
};
