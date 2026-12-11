'use strict';

// Background mode: the same tools as page-driver.js, but on a page in the
// local Obscura engine instead of one of the person's Chromium tabs. Each
// background tab gets its own Obscura browser context (its own cookie jar and
// storage), filled with the person's session for that one site, and is
// disposed of when the tab closes. The engine stops when the last background
// tab closes.
//
// Function names and result shapes match page-driver.js, taking a
// BackgroundTab where page-driver takes a webContents, so tools.js can route
// by the tab's kind. The in-page code is page-driver.js's own (the same
// snapshot, element refs and policy.isSensitiveField redaction), run with
// Runtime.evaluate. Obscura's isolated worlds share the page's global object
// (they are logical worlds for object handles, not separate JS realms), so
// that code runs in the page's main world. Its state sits on the page's
// global object under a random per-driver name, as a non-enumerable property,
// but the page's own scripts can still find it (Object.getOwnPropertyNames)
// and change it; see README.md for what that means for tampering.

const { EventEmitter } = require('events');
const crypto = require('crypto');
const fs = require('fs');
const Module = require('module');
const path = require('path');
const vm = require('vm');
const zlib = require('zlib');

const policy = require('../policy');
const pageDriver = require('../page-driver');
const { CdpConnection } = require('./cdp');
const { collectSession, applySession, siteOf } = require('./session-transfer');

const PAGE_TIMEOUT_MS = 10000;
const NAV_TIMEOUT_MS = 45000;
const SETTLE_GRACE_MS = 150;
const SETTLE_POLL_MS = 100;
const WAIT_POLL_MS = 250;
const WAIT_MAX_MS = 30000;
const FOCUS_DELAY_MS = 100;
const KEY_DELAY_MS = 50;
const SHOT_ATTEMPTS = 3;
const SHOT_RETRY_MS = 150;
const SHOT_TIMEOUT_MS = 20000;
const JPEG_QUALITY = 75;
const DEFAULT_VIEWPORT = { width: 1280, height: 800 };
// Background tab ids sit far above webContents ids, so the two never collide.
const TAB_ID_BASE = 1000000;

// Added to an open_tab or navigate result when the page looks like a site
// turning away automated browsers. Background mode never tries to get past
// one (no stealth, no fingerprint changes, no CAPTCHA solving).
const BOT_BLOCK_NOTE = 'This site seems to block automated browsers in background mode. '
  + 'Open it in a normal tab (open_tab without background) or ask the person.';
// A page with nothing on it gets this long to draw something before it counts as empty.
const EMPTY_RECHECK_MS = 1200;
const NOT_RESPONDING = 'The page did not respond in time. It may be busy or showing a dialog.';
const UNSAFE_SHOT = 'The screenshot could not be checked for password and payment fields, so none was taken. Use snapshot instead.';
const ENGINE_GONE = 'The background engine stopped, so this background tab is gone.';
const EMPTY_SHOT = 'The screenshot came out empty. The page may not be rendered yet; wait a moment and try again, or use snapshot.';

// ---------------------------------------------------------------------------
// page-driver.js's in-page code. page-driver.js does not export it yet, so it
// is compiled once more from its own source with an extra export line. When
// page-driver.js exports `inPage` (see README.md), that is used instead.
// ---------------------------------------------------------------------------

const IN_PAGE_NAMES = [
  'pageScript', 'snapshotOp', 'centerOp', 'focusOp', 'armPressOp', 'domClickOp', 'setValueOp', 'maskOp',
  'selectOp', 'scrollOp', 'readOp', 'hasTextOp', 'paintMasks', 'DATE_FORMATS', 'MASK_SCAN_LIMIT', 'KEY_NAMES',
];

function loadInPage() {
  const driver = require('../page-driver');
  if (driver.inPage && IN_PAGE_NAMES.every((name) => driver.inPage[name] !== undefined)) return driver.inPage;
  const file = require.resolve('../page-driver');
  const source = fs.readFileSync(file, 'utf8');
  const tail = `\n;module.exports = { ${IN_PAGE_NAMES.join(', ')} };\n`;
  const fn = vm.compileFunction(source + tail, ['exports', 'require', 'module', '__filename', '__dirname'], { filename: file });
  const mod = { exports: {} };
  fn.call(mod.exports, mod.exports, Module.createRequire(file), mod, file, path.dirname(file));
  return mod.exports;
}

const inPage = loadInPage();
const { DATE_FORMATS, KEY_NAMES } = inPage;

// Our own small ops, in the same form as page-driver's (serialized, run with lib).
function pressStateOp() {
  const probe = globalThis.__biclutchPress;
  if (probe && typeof probe.off === 'function') probe.off();
  globalThis.__biclutchPress = null;
  // No probe: the click replaced the document (a link or a form), so it landed.
  return { armed: !!probe, down: !!(probe && probe.down) };
}

function locationOp() {
  return { url: location.href, title: document.title || '' };
}

// Where the keyboard focus is, for pressKey, in the form page-driver's
// keyFocusRefusal reads: the focused element (lib.activeInfo: redacted for a
// password or payment field), or { frame: true } for a frame element, or
// { none: true }; and `selection`, true when the page's selection takes in
// such a field (or might: a walk that could not finish). Obscura sends keys
// to the main frame's focused element.
function keyFocusOp(lib) {
  lib.markPasswords();
  let selection = false;
  try {
    const sel = window.getSelection();
    if (sel && sel.rangeCount && (!sel.isCollapsed || sel.type === 'Range')) {
      const ranges = [];
      for (let i = 0; i < sel.rangeCount; i++) ranges.push(sel.getRangeAt(i));
      // Where the ranges cannot say what they hold, the whole page counts.
      const placed = !sel.isCollapsed && ranges.every((r) => !r.collapsed);
      selection = lib.secretWithin(document.documentElement, placed ? ranges : null);
    }
  } catch (err) { /* no selection API here */ }
  const el = lib.deepActive();
  if (!el || el === document.body || el === document.documentElement) return { none: true, selection };
  return lib.activeInfo(el, selection);
}

// What a page that turns away automated browsers looks like: a challenge or
// CAPTCHA page (Cloudflare, Turnstile, reCAPTCHA, hCaptcha, DataDome, HUMAN,
// Arkose, Akamai, Imperva), or a page with (next to) nothing on it: under
// NEAR_EMPTY_CHARS characters of text and nothing to use (a link, a field, a
// button, a frame, a video or canvas), such as a lone "Please wait…" or a
// noscript stub. Images and SVGs (spinners, logos) do not count. Read-only.
function botCheckOp() {
  const NEAR_EMPTY_CHARS = 30;
  const has = (sel) => {
    try { return !!document.querySelector(sel); } catch (err) { return false; }
  };
  const body = document.body;
  let text = '';
  try {
    // innerText leaves out scripts, styles, noscript and hidden elements;
    // textContent, only where there is no innerText, would count their source.
    const raw = body ? (typeof body.innerText === 'string' ? body.innerText : body.textContent) : '';
    text = String(raw || '').replace(/\s+/g, ' ').trim();
  } catch (err) { text = ''; }
  const title = String(document.title || '').trim();
  const lowerTitle = title.toLowerCase();
  const lower = text.slice(0, 5000).toLowerCase();
  const markers = [];
  // Challenge pages that never show on a page a person could use.
  const strong = [
    ['#challenge-form', 'cloudflare'], ['#challenge-running', 'cloudflare'], ['#cf-challenge-running', 'cloudflare'],
    ['.cf-browser-verification', 'cloudflare'], ['#cf-please-wait', 'cloudflare'], ['#challenge-stage', 'cloudflare'],
    ['script[src*="/cdn-cgi/challenge-platform/"]', 'cloudflare'], ['iframe[src*="captcha-delivery.com"]', 'datadome'],
    ['#px-captcha', 'human'], ['#sec-if-cpt-container', 'akamai'], ['iframe[src*="/_Incapsula_Resource"]', 'imperva'],
  ];
  for (const [sel, name] of strong) if (has(sel)) markers.push(name);
  const titles = [
    'just a moment...', 'just a moment', 'attention required! | cloudflare', 'access denied', 'are you a robot?',
    'are you a human?', 'pardon our interruption', 'security check', 'human verification', 'verifying you are human',
    'one more step', 'please verify you are a human', 'access to this page has been denied',
  ];
  if (titles.includes(lowerTitle)) markers.push('title');
  // Phrases and CAPTCHA widgets count on a short page only: an article can
  // quote "verify you are human", and a sign-up form can carry a CAPTCHA.
  if (text.length < 3000) {
    const phrases = [
      'verify you are human', 'verify you\'re human', 'verifying you are human', 'checking your browser',
      'checking if the site connection is secure', 'are you a robot', 'press & hold', 'press and hold',
      'enable javascript and cookies to continue', 'unusual traffic from your computer network',
      'request unsuccessful. incapsula', 'access to this page has been denied', 'sorry, you have been blocked',
      'you have been blocked', 'please complete the security check', 'complete the captcha',
    ];
    for (const phrase of phrases) if (lower.includes(phrase)) { markers.push('text'); break; }
    const widgets = [
      'iframe[src*="challenges.cloudflare.com"]', '.cf-turnstile', 'iframe[src*="hcaptcha.com"]:not([src*="size=invisible"])',
      '.h-captcha', 'iframe[src*="/recaptcha/"]:not([src*="size=invisible"])', '.g-recaptcha:not([data-size="invisible"])',
      'iframe[src*="arkoselabs"]', '#FunCaptcha', 'iframe[title*="captcha" i]',
    ];
    for (const sel of widgets) if (has(sel)) { markers.push('captcha'); break; }
  }
  let things = 0;
  try {
    things = document.querySelectorAll('a[href], button, input:not([type="hidden"]), select, textarea, video, canvas, iframe, frame, object, embed, [role="button"], [role="link"], [contenteditable]:not([contenteditable="false"])').length;
  } catch (err) { things = 0; }
  return { markers, empty: text.length < NEAR_EMPTY_CHARS && things === 0 };
}

// tools.js's submitContextOp (the field a ref names, or the focused element,
// and its form's submit buttons; what Enter would submit), wrapped in the
// (lib, args) form the ops run in. Built from its source the first time.
let submitContextOp = null;
function submitContextPageOp() {
  if (!submitContextOp) {
    const source = require('../tools').submitContextOp.toString();
    submitContextOp = vm.runInThisContext(`(function submitContextPageOp(lib, args) { return (${source})(args.ref); })`);
  }
  return submitContextOp;
}
// How long the page gets to answer that before tools.js asks the person anyway.
const SUBMIT_CONTEXT_TIMEOUT_MS = 3000;

// CDP key events for the documented key names (page-driver's KEY_NAMES).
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

const CLICK_ONLY_ROLES = new Set([
  'button', 'link', 'checkbox', 'radio', 'switch', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio',
  'option', 'treeitem', 'slider',
]);
const NOT_TEXT_HINT = 'Use click for buttons, links and custom dropdowns, or select_option for <select> lists.';

// ---------------------------------------------------------------------------
// Helpers shared with page-driver's behaviour.
// ---------------------------------------------------------------------------

function abortError(signal) {
  const reason = signal && signal.reason;
  if (reason instanceof Error && reason.name !== 'AbortError') return reason;
  if (typeof reason === 'string' && reason) return new Error(reason);
  return new Error('The action was stopped.');
}

function throwIfAborted(signal) {
  if (signal && signal.aborted) throw abortError(signal);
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

function clampNumber(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function keyName(key) {
  const wanted = String(key == null ? '' : key).trim().toLowerCase();
  return KEY_NAMES.find((k) => k.toLowerCase() === wanted) || null;
}

function describeTarget(at) {
  return `${at.role || at.tag || 'element'}${at.name ? ` "${at.name}"` : ''}`;
}

// What the in-page coveredBy names when a frame element is on top: "iframe#ad", "embed".
const FRAME_COVER_RE = /^(iframe|frame|object|embed)\b/;
// A frame turned up on the page while the element was being pressed.
const FRAME_DURING_PRESS = 'An embedded frame appeared on the page during the click, so the click was stopped. '
  + 'Take a new snapshot, or call bring_to_front to use the page in a visible tab.';

// ---------------------------------------------------------------------------
// Image handling: Obscura's PNG is decoded, the sensitive regions are painted
// black on the real pixels (page-driver's paintMasks), and the result is
// encoded as a baseline JPEG. No native modules, no dependencies.
// ---------------------------------------------------------------------------

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Decodes an 8-bit RGB or RGBA, non-interlaced PNG to { width, height, data (RGBA) }. */
function decodePng(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 45 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) throw new Error('Not a PNG image.');
  let pos = 8;
  let header = null;
  const idat = [];
  while (pos + 12 <= buf.length) {
    const length = buf.readUInt32BE(pos);
    const type = buf.toString('latin1', pos + 4, pos + 8);
    const start = pos + 8;
    const end = start + length;
    if (end + 4 > buf.length) throw new Error('Truncated PNG image.');
    if (type === 'IHDR') {
      header = {
        width: buf.readUInt32BE(start), height: buf.readUInt32BE(start + 4),
        depth: buf[start + 8], colorType: buf[start + 9], interlace: buf[start + 12],
      };
    } else if (type === 'IDAT') {
      idat.push(buf.subarray(start, end));
    } else if (type === 'IEND') {
      break;
    }
    pos = end + 4;
  }
  if (!header) throw new Error('PNG image has no header.');
  const { width, height, depth, colorType, interlace } = header;
  if (!(width > 0 && height > 0) || width > 16384 || height > 65535 || width * height > 64e6) throw new Error('PNG image size is out of range.');
  if (depth !== 8 || (colorType !== 6 && colorType !== 2) || interlace !== 0) throw new Error('Unsupported PNG format.');
  const channels = colorType === 6 ? 4 : 3;
  const stride = width * channels;
  const raw = zlib.inflateSync(Buffer.concat(idat));
  if (raw.length < (stride + 1) * height) throw new Error('Truncated PNG image data.');
  const out = Buffer.alloc(width * height * 4);
  let prev = Buffer.alloc(stride);
  let cur = Buffer.alloc(stride);
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    const filter = raw[rowStart];
    if (filter > 4) throw new Error('Bad PNG filter.');
    for (let i = 0; i < stride; i++) {
      const left = i >= channels ? cur[i - channels] : 0;
      const up = prev[i];
      const upLeft = i >= channels ? prev[i - channels] : 0;
      let v = raw[rowStart + 1 + i];
      if (filter === 1) v += left;
      else if (filter === 2) v += up;
      else if (filter === 3) v += (left + up) >> 1;
      else if (filter === 4) {
        const p = left + up - upLeft;
        const pa = Math.abs(p - left);
        const pb = Math.abs(p - up);
        const pc = Math.abs(p - upLeft);
        v += pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
      }
      cur[i] = v & 255;
    }
    let o = y * width * 4;
    for (let s = 0; s < stride; s += channels, o += 4) {
      out[o] = cur[s];
      out[o + 1] = cur[s + 1];
      out[o + 2] = cur[s + 2];
      out[o + 3] = channels === 4 ? cur[s + 3] : 255;
    }
    const swap = prev;
    prev = cur;
    cur = swap;
  }
  return { width, height, data: out };
}

/** Box-filter downscale of an RGBA bitmap to `newWidth` (aspect kept). */
function downscale(src, width, height, newWidth) {
  const nw = Math.max(1, Math.min(width, Math.floor(newWidth)));
  const nh = Math.max(1, Math.round((height * nw) / width));
  const out = Buffer.alloc(nw * nh * 4);
  for (let y = 0; y < nh; y++) {
    const y0 = Math.floor((y * height) / nh);
    const y1 = Math.max(y0 + 1, Math.floor(((y + 1) * height) / nh));
    for (let x = 0; x < nw; x++) {
      const x0 = Math.floor((x * width) / nw);
      const x1 = Math.max(x0 + 1, Math.floor(((x + 1) * width) / nw));
      let r = 0; let g = 0; let b = 0; let a = 0;
      for (let sy = y0; sy < y1; sy++) {
        for (let sx = x0, i = (sy * width + x0) * 4; sx < x1; sx++, i += 4) {
          r += src[i]; g += src[i + 1]; b += src[i + 2]; a += src[i + 3];
        }
      }
      const n = (y1 - y0) * (x1 - x0);
      const o = (y * nw + x) * 4;
      out[o] = Math.round(r / n); out[o + 1] = Math.round(g / n); out[o + 2] = Math.round(b / n); out[o + 3] = Math.round(a / n);
    }
  }
  return { width: nw, height: nh, data: out };
}

// Baseline JPEG (ITU T.81 Annex K tables), 4:4:4, quality-scaled tables.
const LUMA_Q = [
  16, 11, 10, 16, 24, 40, 51, 61, 12, 12, 14, 19, 26, 58, 60, 55, 14, 13, 16, 24, 40, 57, 69, 56,
  14, 17, 22, 29, 51, 87, 80, 62, 18, 22, 37, 56, 68, 109, 103, 77, 24, 35, 55, 64, 81, 104, 113, 92,
  49, 64, 78, 87, 103, 121, 120, 101, 72, 92, 95, 98, 112, 100, 103, 99,
];
const CHROMA_Q = [
  17, 18, 24, 47, 99, 99, 99, 99, 18, 21, 26, 66, 99, 99, 99, 99, 24, 26, 56, 99, 99, 99, 99, 99,
  47, 66, 99, 99, 99, 99, 99, 99, ...new Array(32).fill(99),
];
const DC_LUMA_BITS = [0, 1, 5, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0];
const DC_CHROMA_BITS = [0, 3, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0];
const DC_VALS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
const AC_LUMA_BITS = [0, 2, 1, 3, 3, 2, 4, 3, 5, 5, 4, 4, 0, 0, 1, 0x7d];
const AC_CHROMA_BITS = [0, 2, 1, 2, 4, 4, 3, 4, 7, 5, 4, 4, 0, 1, 2, 0x77];
const range = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
const acTail = (rows) => rows.flatMap(([from, to]) => range(from, to));
const AC_LUMA_VALS = [
  0x01, 0x02, 0x03, 0x00, 0x04, 0x11, 0x05, 0x12, 0x21, 0x31, 0x41, 0x06, 0x13, 0x51, 0x61, 0x07,
  0x22, 0x71, 0x14, 0x32, 0x81, 0x91, 0xa1, 0x08, 0x23, 0x42, 0xb1, 0xc1, 0x15, 0x52, 0xd1, 0xf0,
  0x24, 0x33, 0x62, 0x72, 0x82, 0x09, 0x0a,
  ...acTail([[0x16, 0x1a], [0x25, 0x2a], [0x34, 0x3a], [0x43, 0x4a], [0x53, 0x5a], [0x63, 0x6a], [0x73, 0x7a],
    [0x83, 0x8a], [0x92, 0x9a], [0xa2, 0xaa], [0xb2, 0xba], [0xc2, 0xca], [0xd2, 0xda], [0xe1, 0xea], [0xf1, 0xfa]]),
];
const AC_CHROMA_VALS = [
  0x00, 0x01, 0x02, 0x03, 0x11, 0x04, 0x05, 0x21, 0x31, 0x06, 0x12, 0x41, 0x51, 0x07, 0x61, 0x71,
  0x13, 0x22, 0x32, 0x81, 0x08, 0x14, 0x42, 0x91, 0xa1, 0xb1, 0xc1, 0x09, 0x23, 0x33, 0x52, 0xf0,
  0x15, 0x62, 0x72, 0xd1, 0x0a, 0x16, 0x24, 0x34, 0xe1, 0x25, 0xf1,
  ...acTail([[0x17, 0x1a], [0x26, 0x2a], [0x35, 0x3a], [0x43, 0x4a], [0x53, 0x5a], [0x63, 0x6a], [0x73, 0x7a],
    [0x82, 0x8a], [0x92, 0x9a], [0xa2, 0xaa], [0xb2, 0xba], [0xc2, 0xca], [0xd2, 0xda], [0xe2, 0xea], [0xf2, 0xfa]]),
];

// Natural-order index of each zigzag position.
const ZIGZAG = (() => {
  const order = [];
  for (let s = 0; s < 15; s++) {
    const cells = [];
    for (let y = 0; y < 8; y++) {
      const x = s - y;
      if (x >= 0 && x < 8) cells.push(y * 8 + x);
    }
    // Even diagonals run bottom-left to top-right.
    order.push(...(s % 2 === 0 ? cells.reverse() : cells));
  }
  return order;
})();

const DCT_COS = (() => {
  const table = new Float64Array(64);
  for (let u = 0; u < 8; u++) {
    const c = u === 0 ? Math.SQRT1_2 : 1;
    for (let x = 0; x < 8; x++) table[u * 8 + x] = (c / 2) * Math.cos(((2 * x + 1) * u * Math.PI) / 16);
  }
  return table;
})();

function huffmanTable(bits, vals) {
  const code = new Int32Array(256);
  const size = new Int32Array(256);
  let next = 0;
  let k = 0;
  for (let len = 1; len <= 16; len++) {
    for (let i = 0; i < bits[len - 1]; i++) {
      code[vals[k]] = next++;
      size[vals[k]] = len;
      k++;
    }
    next <<= 1;
  }
  return { code, size };
}

const HUFF = {
  dcL: huffmanTable(DC_LUMA_BITS, DC_VALS),
  acL: huffmanTable(AC_LUMA_BITS, AC_LUMA_VALS),
  dcC: huffmanTable(DC_CHROMA_BITS, DC_VALS),
  acC: huffmanTable(AC_CHROMA_BITS, AC_CHROMA_VALS),
};

class ByteWriter {
  constructor(size) {
    this.buf = Buffer.alloc(Math.max(1024, size));
    this.len = 0;
    this.bitBuf = 0;
    this.bitCnt = 0;
  }

  ensure(n) {
    if (this.len + n <= this.buf.length) return;
    const next = Buffer.alloc(Math.max(this.buf.length * 2, this.len + n));
    this.buf.copy(next, 0, 0, this.len);
    this.buf = next;
  }

  byte(b) {
    this.ensure(1);
    this.buf[this.len++] = b & 255;
  }

  bytes(list) {
    for (const b of list) this.byte(b);
  }

  word(w) {
    this.byte(w >> 8);
    this.byte(w);
  }

  bits(value, count) {
    this.bitBuf = (this.bitBuf << count) | (value & ((1 << count) - 1));
    this.bitCnt += count;
    while (this.bitCnt >= 8) {
      const b = (this.bitBuf >>> (this.bitCnt - 8)) & 255;
      this.byte(b);
      if (b === 255) this.byte(0); // byte stuffing
      this.bitCnt -= 8;
    }
    this.bitBuf &= (1 << this.bitCnt) - 1;
  }

  flushBits() {
    if (this.bitCnt > 0) this.bits((1 << (8 - this.bitCnt)) - 1, 8 - this.bitCnt);
  }

  result() {
    return this.buf.subarray(0, this.len);
  }
}

function bitLength(n) {
  let v = Math.abs(n);
  let len = 0;
  while (v) { len++; v >>= 1; }
  return len;
}

/** Encodes an RGBA bitmap as a baseline JPEG; transparent pixels are put on white. */
function encodeJpeg(rgba, width, height, quality = JPEG_QUALITY) {
  if (!(width > 0 && height > 0 && width <= 65535 && height <= 65535) || rgba.length < width * height * 4) {
    throw new Error('Bad image for JPEG encoding.');
  }
  const q = clampNumber(quality, 1, 100, JPEG_QUALITY);
  const scale = q < 50 ? 5000 / q : 200 - q * 2;
  const scaleTable = (base) => base.map((v) => Math.min(255, Math.max(1, Math.floor((v * scale + 50) / 100))));
  const lumaQ = scaleTable(LUMA_Q);
  const chromaQ = scaleTable(CHROMA_Q);
  const w = new ByteWriter(Math.ceil(width * height * 0.5) + 1024);
  // SOI, APP0 (JFIF)
  w.bytes([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0]);
  // DQT: both tables, in zigzag order
  w.bytes([0xff, 0xdb]);
  w.word(2 + 65 * 2);
  w.byte(0);
  for (let k = 0; k < 64; k++) w.byte(lumaQ[ZIGZAG[k]]);
  w.byte(1);
  for (let k = 0; k < 64; k++) w.byte(chromaQ[ZIGZAG[k]]);
  // SOF0: 8-bit, three components, no subsampling
  w.bytes([0xff, 0xc0]);
  w.word(17);
  w.byte(8);
  w.word(height);
  w.word(width);
  w.bytes([3, 1, 0x11, 0, 2, 0x11, 1, 3, 0x11, 1]);
  // DHT
  const tables = [[0x00, DC_LUMA_BITS, DC_VALS], [0x10, AC_LUMA_BITS, AC_LUMA_VALS],
    [0x01, DC_CHROMA_BITS, DC_VALS], [0x11, AC_CHROMA_BITS, AC_CHROMA_VALS]];
  w.bytes([0xff, 0xc4]);
  w.word(2 + tables.reduce((n, [, , vals]) => n + 17 + vals.length, 0));
  for (const [id, bits, vals] of tables) {
    w.byte(id);
    w.bytes(bits);
    w.bytes(vals);
  }
  // SOS
  w.bytes([0xff, 0xda, 0, 12, 3, 1, 0x00, 2, 0x11, 3, 0x11, 0, 63, 0]);

  const Y = new Float64Array(64);
  const Cb = new Float64Array(64);
  const Cr = new Float64Array(64);
  const tmp = new Float64Array(64);
  const coef = new Float64Array(64);
  const prevDc = [0, 0, 0];

  const encodeBlock = (block, quant, dc, ac, index) => {
    for (let y = 0; y < 8; y++) {
      for (let u = 0; u < 8; u++) {
        let s = 0;
        for (let x = 0; x < 8; x++) s += DCT_COS[u * 8 + x] * block[y * 8 + x];
        tmp[y * 8 + u] = s;
      }
    }
    for (let u = 0; u < 8; u++) {
      for (let v = 0; v < 8; v++) {
        let s = 0;
        for (let y = 0; y < 8; y++) s += DCT_COS[v * 8 + y] * tmp[y * 8 + u];
        coef[v * 8 + u] = s;
      }
    }
    const zz = new Int32Array(64);
    for (let k = 0; k < 64; k++) {
      const n = ZIGZAG[k];
      const limit = k === 0 ? 2047 : 1023;
      zz[k] = Math.max(-limit, Math.min(limit, Math.round(coef[n] / quant[n])));
    }
    const diff = zz[0] - prevDc[index];
    prevDc[index] = zz[0];
    const dcLen = bitLength(diff);
    w.bits(dc.code[dcLen], dc.size[dcLen]);
    if (dcLen) w.bits(diff < 0 ? diff + (1 << dcLen) - 1 : diff, dcLen);
    let run = 0;
    for (let k = 1; k < 64; k++) {
      const value = zz[k];
      if (value === 0) {
        run++;
        continue;
      }
      while (run > 15) {
        w.bits(ac.code[0xf0], ac.size[0xf0]);
        run -= 16;
      }
      const len = bitLength(value);
      const symbol = (run << 4) | len;
      w.bits(ac.code[symbol], ac.size[symbol]);
      w.bits(value < 0 ? value + (1 << len) - 1 : value, len);
      run = 0;
    }
    if (run > 0) w.bits(ac.code[0], ac.size[0]);
  };

  for (let by = 0; by < height; by += 8) {
    for (let bx = 0; bx < width; bx += 8) {
      for (let y = 0; y < 8; y++) {
        const sy = Math.min(height - 1, by + y);
        for (let x = 0; x < 8; x++) {
          const sx = Math.min(width - 1, bx + x);
          const i = (sy * width + sx) * 4;
          const a = rgba[i + 3];
          const r = a === 255 ? rgba[i] : (rgba[i] * a + 255 * (255 - a)) / 255;
          const g = a === 255 ? rgba[i + 1] : (rgba[i + 1] * a + 255 * (255 - a)) / 255;
          const b = a === 255 ? rgba[i + 2] : (rgba[i + 2] * a + 255 * (255 - a)) / 255;
          const k = y * 8 + x;
          Y[k] = 0.299 * r + 0.587 * g + 0.114 * b - 128;
          Cb[k] = -0.168736 * r - 0.331264 * g + 0.5 * b;
          Cr[k] = 0.5 * r - 0.418688 * g - 0.081312 * b;
        }
      }
      encodeBlock(Y, lumaQ, HUFF.dcL, HUFF.acL, 0);
      encodeBlock(Cb, chromaQ, HUFF.dcC, HUFF.acC, 1);
      encodeBlock(Cr, chromaQ, HUFF.dcC, HUFF.acC, 2);
    }
  }
  w.flushBits();
  w.bytes([0xff, 0xd9]);
  return Buffer.from(w.result());
}

// ---------------------------------------------------------------------------
// Background tabs.
// ---------------------------------------------------------------------------

class BackgroundTab extends EventEmitter {
  constructor({ id, targetId, sessionId, browserContextId, conn, url }) {
    super();
    this.kind = 'background';
    this.id = id;
    this.targetId = targetId;
    this.sessionId = sessionId;
    this.browserContextId = browserContextId;
    this.conn = conn;
    this.url = url || 'about:blank';
    this.title = '';
    this.loading = false;
    this.closed = false;
    this.closedReason = '';
    // Set when the tab reaches a page agents may not use; every later call fails.
    this.blockedReason = '';
    this.refFloor = 1;
    this.storageScriptId = null;
    this.storageOrigin = null;
    this.navigations = 0;
    // The HTTP status of the main document, from Network.responseReceived (0: not known yet).
    this.documentStatus = 0;
    // After open_tab and navigate: null, or { reason: 'status' | 'challenge' | 'empty', status, markers }
    // when the page looks like a site turning away automated browsers.
    this.botBlock = null;
  }

  getURL() { return this.url; }

  getTitle() { return this.title; }

  isDestroyed() { return this.closed; }

  isLoading() { return this.loading; }
}

/**
 * @param {object} options
 * @param {import('./obscura-process').ObscuraProcess} options.obscura the engine
 * @param {Function} [options.cdpFactory] ({ host, port, token }) => Promise<CdpConnection>, for tests
 * @param {Function} [options.getBlockedHosts] () => settings.agents.blockedHosts
 * @param {{width:number,height:number}} [options.viewport]
 * @param {boolean} [options.stopWhenIdle] stop the engine when the last background tab closes (default true)
 */
function createBackgroundDriver({
  obscura, cdpFactory, getBlockedHosts = () => [], viewport = DEFAULT_VIEWPORT, stopWhenIdle = true,
} = {}) {
  if (!obscura || typeof obscura.start !== 'function') throw new Error('createBackgroundDriver needs an ObscuraProcess.');
  const connect = cdpFactory || ((endpoint) => CdpConnection.connect(endpoint));
  // The in-page state lives on the page's global object under a random name.
  // That only keeps it apart from other drivers and out of Object.keys(): it is
  // NOT hidden from the page, whose scripts can list it with
  // Object.getOwnPropertyNames(window), rewrite its refs, or patch the built-ins
  // used below. See README.md ("Main world, not an isolated world").
  const stateKey = '__bc' + crypto.randomBytes(8).toString('hex');
  // Run before each op: makes the state (and the click probe slot) non-enumerable,
  // non-configurable properties, with a fixed shape whose collections cannot be
  // swapped out (a page could otherwise replace `secret` with an empty set).
  const STATE_PRELUDE = `(() => {
try {
  const g = globalThis;
  const key = ${JSON.stringify(stateKey)};
  if (!Object.prototype.hasOwnProperty.call(g, key)) {
    const state = Object.create(null);
    Object.defineProperties(state, {
      refs: { value: new Map(), enumerable: true },
      ids: { value: new WeakMap(), enumerable: true },
      secret: { value: new WeakSet(), enumerable: true },
      next: { value: 1, writable: true, enumerable: true },
    });
    Object.preventExtensions(state);
    Object.defineProperty(g, key, { value: state, enumerable: false, configurable: false, writable: false });
  }
  if (!Object.prototype.hasOwnProperty.call(g, key + 'Press')) {
    Object.defineProperty(g, key + 'Press', { value: null, enumerable: false, configurable: false, writable: true });
  }
} catch (err) { /* the page's own code falls back to a plain property */ }
})();
`;
  const tabs = new Map(); // sessionId -> tab
  let conn = null;
  let connecting = null;
  let opening = 0;
  let nextId = 1;

  // page-driver's script for each op, with the state renamed; the arguments
  // are put in afterwards, so text the agent passes is never renamed.
  const ARGS_MARK = '{"__backgroundArgs__":0}';
  const scripts = new Map();
  const expressionFor = (op, args) => {
    let parts = scripts.get(op);
    if (!parts) {
      parts = inPage.pageScript(op, { __backgroundArgs__: 0 }).split('__biclutch').join(stateKey).split(ARGS_MARK);
      if (parts.length !== 2) throw new Error('The page action could not be prepared.');
      scripts.set(op, parts);
    }
    // The op's result comes back with the document's own address, which run() checks.
    return `${STATE_PRELUDE}(() => { const result = ${parts[0]}${JSON.stringify(args || {})}${parts[1]}; `
      + 'let href = null; try { href = String(location.href); } catch (err) { /* no location */ } '
      + 'return { result, href }; })()';
  };

  const blockedHosts = () => {
    try { return getBlockedHosts() || []; } catch { return []; }
  };

  function markClosed(tab, reason) {
    if (tab.closed) return;
    tab.closed = true;
    tab.closedReason = reason || 'The tab was closed.';
    tabs.delete(tab.sessionId);
    tab.emit('closed', tab.closedReason);
  }

  function tabForTarget(targetId) {
    for (const tab of tabs.values()) if (tab.targetId === targetId) return tab;
    return null;
  }

  function onNavigated(tab, url) {
    tab.url = url;
    tab.navigations++;
    const check = policy.checkAgentUrl(url, blockedHosts());
    if (!check.ok && url !== 'about:blank') {
      tab.blockedReason = `This background tab went to a page agents cannot use, so you cannot use it. ${check.reason}`;
    } else {
      tab.blockedReason = '';
    }
    // The copied localStorage is put in once, by the first document of its origin.
    if (tab.storageScriptId && tab.storageOrigin) {
      let origin = '';
      try { origin = new URL(url).origin; } catch { /* about:blank */ }
      if (origin === tab.storageOrigin) {
        const identifier = tab.storageScriptId;
        tab.storageScriptId = null;
        tab.conn.send('Page.removeScriptToEvaluateOnNewDocument', { identifier }, tab.sessionId).catch(() => { });
      }
    }
    tab.emit('navigated', url);
  }

  /**
   * What the page's own code says its address is (each op returns
   * location.href, run in the page's main world, which the page controls).
   * Whatever events said, the document the op ran in must be one agents may
   * use, so an address agents may not use blocks the tab. Otherwise it is
   * taken only within the tab's current origin (history.pushState, a hash),
   * which is all a real same-document change can do: it never sets another
   * site's address, and never clears a block. Engine events set the rest.
   */
  function pageSaysHref(tab, href) {
    const check = policy.checkAgentUrl(href, blockedHosts());
    if (!check.ok && href !== 'about:blank') {
      tab.blockedReason = `This background tab went to a page agents cannot use, so you cannot use it. ${check.reason}`;
      tab.emit('navigated', tab.url);
      return;
    }
    let same = false;
    try { same = new URL(href).origin === new URL(tab.url).origin && new URL(href).origin !== 'null'; } catch { same = false; }
    if (!same || tab.blockedReason) return;
    tab.url = href;
    tab.emit('navigated', href);
  }

  /**
   * The tab a page event is about. Each tab has a single session, but Obscura
   * sends a page's frame events to whichever of its sessions it finds first,
   * so the main frame's id (Obscura's frame id is the target id) is matched
   * too, whatever session the event came on. `own` says it came on the tab's session.
   */
  function tabForFrame(sessionId, frameId) {
    const tab = tabs.get(sessionId);
    if (tab) return tab.targetId === frameId || !frameId ? { tab, own: true } : null;
    const other = frameId ? tabForTarget(frameId) : null;
    return other ? { tab: other, own: false } : null;
  }

  function wire(c) {
    c.on('Page.frameNavigated', (params, sessionId) => {
      const frame = params && params.frame;
      if (!frame || frame.parentId || typeof frame.url !== 'string') return;
      const hit = tabForFrame(sessionId, frame.id);
      if (!hit) return;
      // From another session, only a change of address counts (no double counting).
      if (!hit.own && frame.url === hit.tab.url) return;
      onNavigated(hit.tab, frame.url);
    });
    // A same-document change (history.pushState, a hash): same origin by
    // the engine's rules, so the address is followed and checked.
    c.on('Page.navigatedWithinDocument', (params, sessionId) => {
      if (!params || typeof params.url !== 'string' || !params.frameId) return;
      const hit = tabForFrame(sessionId, params.frameId);
      if (!hit || params.url === hit.tab.url) return;
      onNavigated(hit.tab, params.url);
    });
    c.on('Page.lifecycleEvent', (params, sessionId) => {
      const hit = params && params.frameId ? tabForFrame(sessionId, params.frameId) : null;
      if (!hit) return;
      if (params.name === 'init') hit.tab.loading = true;
      else if (params.name === 'load') hit.tab.loading = false;
    });
    // The main document's HTTP status. Obscura sends this without Network.enable.
    c.on('Network.responseReceived', (params, sessionId) => {
      if (!params || params.type !== 'Document' || !params.frameId) return;
      const hit = tabForFrame(sessionId, params.frameId);
      const status = Number(params.response && params.response.status);
      if (hit && Number.isInteger(status)) hit.tab.documentStatus = status;
    });
    c.on('Page.frameStartedLoading', (params, sessionId) => {
      const hit = params && params.frameId ? tabForFrame(sessionId, params.frameId) : null;
      if (hit) hit.tab.loading = true;
    });
    c.on('Page.frameStoppedLoading', (params, sessionId) => {
      const hit = params && params.frameId ? tabForFrame(sessionId, params.frameId) : null;
      if (hit) hit.tab.loading = false;
    });
    c.on('Target.targetInfoChanged', (params) => {
      const info = params && params.targetInfo;
      const tab = info && tabForTarget(info.targetId);
      if (!tab) return;
      if (typeof info.title === 'string') tab.title = info.title;
      // Sent browser-level for every navigation, so none goes unchecked.
      if (typeof info.url === 'string' && info.url && info.url !== tab.url) onNavigated(tab, info.url);
    });
    c.on('Target.targetDestroyed', (params) => {
      const tab = params && tabForTarget(params.targetId);
      if (tab) markClosed(tab, 'The background tab was closed.');
    });
    c.on('Target.detachedFromTarget', (params) => {
      const tab = params && tabs.get(params.sessionId);
      if (tab) markClosed(tab, 'The background tab was closed.');
    });
    c.on('close', () => {
      if (conn === c) conn = null;
      for (const tab of [...tabs.values()]) markClosed(tab, ENGINE_GONE);
    });
  }

  async function connection() {
    if (conn && !conn.closed) return conn;
    if (!connecting) {
      connecting = (async () => {
        const endpoint = await obscura.start();
        const c = await connect({ host: '127.0.0.1', port: endpoint.port, token: endpoint.token });
        wire(c);
        conn = c;
        return c;
      })();
      const clear = () => { connecting = null; };
      connecting.then(clear, clear);
    }
    return connecting;
  }

  if (typeof obscura.on === 'function') {
    obscura.on('exit', () => {
      const c = conn;
      conn = null;
      if (c) c.close();
      for (const tab of [...tabs.values()]) markClosed(tab, ENGINE_GONE);
    });
  }

  function checkTab(tab) {
    if (!(tab instanceof BackgroundTab)) throw new Error('Not a background tab.');
    if (tab.closed) throw new Error(tab.closedReason || 'The tab was closed.');
    if (tab.conn.closed) {
      markClosed(tab, ENGINE_GONE);
      throw new Error(ENGINE_GONE);
    }
    if (tab.blockedReason) throw new Error(tab.blockedReason);
  }

  function send(tab, method, params, { signal, timeoutMs = PAGE_TIMEOUT_MS } = {}) {
    checkTab(tab);
    return tab.conn.send(method, params, tab.sessionId, { signal, timeoutMs }).catch((err) => {
      if (tab.conn.closed) {
        markClosed(tab, ENGINE_GONE);
        throw new Error(ENGINE_GONE);
      }
      throw err;
    });
  }

  async function run(tab, op, args, { signal, timeoutMs = PAGE_TIMEOUT_MS } = {}) {
    checkTab(tab);
    throwIfAborted(signal);
    const expression = expressionFor(op, args);
    let res;
    try {
      res = await send(tab, 'Runtime.evaluate', { expression, returnByValue: true }, { signal, timeoutMs });
    } catch (err) {
      throwIfAborted(signal);
      checkTab(tab);
      if (/did not answer .* in time/.test(err.message)) throw new Error(NOT_RESPONDING);
      throw new Error(`The page could not run the action (${err.message}). It may be loading; try again.`);
    }
    if (res && res.exceptionDetails) {
      const detail = (res.exceptionDetails.exception && res.exceptionDetails.exception.description) || res.exceptionDetails.text || 'error';
      throw new Error(`The page could not run the action (${String(detail).split('\n')[0]}).`);
    }
    const wrapped = res && res.result && res.result.value;
    if (wrapped && typeof wrapped === 'object' && typeof wrapped.href === 'string' && wrapped.href !== tab.url) {
      pageSaysHref(tab, wrapped.href);
    }
    checkTab(tab);
    const value = wrapped && typeof wrapped === 'object' ? wrapped.result : null;
    if (!value || typeof value !== 'object') throw new Error('The page returned no result. It may be loading; try again.');
    if (!value.ok) throw new Error(value.error || 'The page action failed.');
    return value.value;
  }

  /** How many child frames the engine says the page has (Page.getFrameTree); Infinity when it cannot say. */
  function frameCount(reply) {
    const kids = reply && reply.frameTree && reply.frameTree.childFrames;
    return Array.isArray(kids) ? kids.length : Infinity;
  }

  /**
   * A real mouse click at (x, y), only where no frame can take it. The
   * engine's hit test sends a press into whatever child frame is at the
   * point, and what the page says is on top (coveredBy) comes from its own
   * code, which it can change. So the engine is asked whether the page has
   * any child frame: after the mouse moves there (a page can add one on
   * mousemove), and again sent together with the press, which Obscura
   * normally handles with no page code run in between (its message loop
   * takes queued messages before timers). Resolves true when it clicked,
   * false when the page has a frame (nothing pressed). A frame that turned
   * up with the press throws FRAME_DURING_PRESS, and the button is never
   * released, so no click lands in it.
   */
  async function pressAt(tab, x, y, signal) {
    const opts = { signal, timeoutMs: NAV_TIMEOUT_MS };
    await send(tab, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none' }, opts);
    const before = await send(tab, 'Page.getFrameTree', {}, { signal }).then(frameCount, () => Infinity);
    throwIfAborted(signal);
    if (before > 0) return false;
    const [, after] = await Promise.all([
      send(tab, 'Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 }, opts),
      send(tab, 'Page.getFrameTree', {}, { signal }).then(frameCount, () => Infinity),
    ]);
    if (after > 0) throw new Error(FRAME_DURING_PRESS);
    await send(tab, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 }, opts);
    return true;
  }

  async function sendKey(tab, spec, signal) {
    const base = { key: spec.key, code: spec.code, windowsVirtualKeyCode: spec.keyCode, nativeVirtualKeyCode: spec.keyCode };
    const down = { type: 'keyDown', ...base };
    if (spec.text) down.text = spec.text;
    await send(tab, 'Input.dispatchKeyEvent', down, { signal, timeoutMs: NAV_TIMEOUT_MS });
    await send(tab, 'Input.dispatchKeyEvent', { type: 'keyUp', ...base }, { signal, timeoutMs: NAV_TIMEOUT_MS });
  }

  /** Waits for loading to stop after a short grace, or `ms`, whichever comes first. */
  async function settle(tab, ms = 800, { signal } = {}) {
    const limit = clampNumber(ms, 0, 120000, 800);
    const end = Date.now() + limit;
    await sleep(Math.min(SETTLE_GRACE_MS, limit), signal);
    for (;;) {
      const left = end - Date.now();
      if (left <= 0 || !tab || tab.closed || !tab.loading) return;
      await sleep(Math.min(SETTLE_POLL_MS, left), signal);
    }
  }

  async function snapshot(tab, { maxElements = 300, maxText = 4000, signal } = {}) {
    const value = await run(tab, inPage.snapshotOp, {
      maxElements: Math.floor(clampNumber(maxElements, 1, 5000, 300)),
      maxText: Math.floor(clampNumber(maxText, 0, 200000, 4000)),
      base: tab.refFloor || 1,
    }, { signal });
    const next = Number(value.next);
    if (Number.isSafeInteger(next) && next > (tab.refFloor || 1)) tab.refFloor = next;
    return {
      title: value.title || tab.title || '',
      // The engine's address, never the page's own word for it.
      url: tab.url || value.url || '',
      elements: Array.isArray(value.elements) ? value.elements : [],
      text: value.text || '',
      truncated: !!value.truncated,
    };
  }

  async function elementCenter(tab, ref, { signal } = {}) {
    const info = await run(tab, inPage.centerOp, { ref: String(ref) }, { signal });
    // A frame on top would take the press, and what it shows cannot be checked here.
    if (info && typeof info.coveredBy === 'string' && FRAME_COVER_RE.test(info.coveredBy)) {
      throw new Error(`Element ${ref} (${describeTarget(info)}) has an embedded frame on top of it (${info.coveredBy}), so it `
        + 'was not used: background tabs cannot check what a frame shows. Call bring_to_front to use it in a visible tab.');
    }
    return {
      ...info,
      x: Math.round(info.x),
      y: Math.round(info.y),
      redacted: !!info.redacted || policy.isSensitiveField(info),
    };
  }

  /**
   * For tools.js's approval check before Enter (type with submit, press_key):
   * { field, form, submits } for the field `ref` names, or the focused
   * element when `ref` is empty; { gone: true, ... } for a ref that is gone.
   * Rejects when the page cannot answer; tools.js then asks the person anyway.
   */
  async function submitContext(tab, ref, { signal } = {}) {
    if (tab && tab.loading) throw new Error('The page is still loading.');
    return run(tab, submitContextPageOp(), { ref: ref ? String(ref) : '' }, { signal, timeoutMs: SUBMIT_CONTEXT_TIMEOUT_MS });
  }

  async function click(tab, ref, { signal, settleMs = 800 } = {}) {
    const at = await elementCenter(tab, ref, { signal });
    throwIfAborted(signal);
    const armed = await run(tab, inPage.armPressOp, { ref: String(ref) }, { signal }).catch(() => null);
    let via = 'mouse';
    if (!(await pressAt(tab, at.x, at.y, signal))) {
      // The page has a frame, which a press could reach: click the element itself in the page.
      await run(tab, pressStateOp, {}, { signal }).catch(() => null);
      throwIfAborted(signal);
      await run(tab, inPage.domClickOp, { ref: String(ref) }, { signal });
      via = 'dom';
    } else if (armed) {
      const press = await run(tab, pressStateOp, {}, { signal }).catch(() => ({ armed: false, down: true }));
      // The engine's hit test missed the element: click it in the page instead.
      // Not when something on the page was on top: the press went to it, and
      // a second click would be a second action.
      if (press.armed && !press.down && !at.coveredBy) {
        throwIfAborted(signal);
        await run(tab, inPage.domClickOp, { ref: String(ref) }, { signal });
        via = 'dom';
      }
    }
    await settle(tab, settleMs, { signal });
    // A click that took the page somewhere agents may not go says so now.
    checkTab(tab);
    return { ...at, via };
  }

  async function setDateValue(tab, ref, text, at, { submit, signal }) {
    const value = String(text == null ? '' : text).trim();
    throwIfAborted(signal);
    const res = await run(tab, inPage.setValueOp, { ref: String(ref), value }, { signal });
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
      await sendKey(tab, CDP_KEYS.Enter, signal);
    }
    await settle(tab, submit ? 1500 : 300, { signal });
    checkTab(tab);
    return { ...at, typed: value.length, submitted: !!submit, valueSet: true, value: res.value };
  }

  async function typeText(tab, ref, text, { clear = true, submit = false, signal } = {}) {
    const at = await elementCenter(tab, ref, { signal });
    if (at.redacted || policy.isSensitiveField(at)) throw new Error(policy.SENSITIVE_FIELD_MESSAGE);
    if (at.tag === 'select') throw new Error(`Element ${ref} is a dropdown list; use select_option instead.`);
    if (at.tag === 'input' && Object.prototype.hasOwnProperty.call(DATE_FORMATS, at.type)) {
      return setDateValue(tab, ref, text, at, { submit, signal });
    }
    if (!at.editable && (at.tag === 'input' || CLICK_ONLY_ROLES.has(at.role))) {
      throw new Error(`Element ${ref} (${describeTarget(at)}) is not a text field. ${NOT_TEXT_HINT}`);
    }
    throwIfAborted(signal);
    // The click that puts the cursor in the field, unless the page has a
    // frame a press could reach: focusOp then focuses the field itself.
    if (await pressAt(tab, at.x, at.y, signal)) await sleep(FOCUS_DELAY_MS, signal);
    const focus = await run(tab, inPage.focusOp, { ref: String(ref), clear: !!clear }, { signal });
    // Checked again on what actually has focus.
    if (focus.redacted || policy.isSensitiveField(focus)) throw new Error(policy.SENSITIVE_FIELD_MESSAGE);
    if (!focus.focused) {
      throw new Error(`Element ${ref} did not take keyboard focus, so nothing was typed. Take a new snapshot and pick the text field.`);
    }
    if (!focus.editable) {
      if (focus.frame) {
        throw new Error(`Element ${ref} moved the keyboard focus into an embedded frame that cannot be checked for password and payment fields, so nothing was typed.`);
      }
      throw new Error(`Element ${ref} (${describeTarget(at)}) did not put the cursor in a text field this tool can type into, `
        + `so nothing was typed. ${NOT_TEXT_HINT}`);
    }
    throwIfAborted(signal);
    if (!clear && !focus.atEnd && focus.tag === 'input') {
      await sendKey(tab, CDP_KEYS.End, signal);
      await sleep(KEY_DELAY_MS, signal);
    }
    const value = String(text == null ? '' : text);
    if (value) await send(tab, 'Input.insertText', { text: value }, { signal, timeoutMs: NAV_TIMEOUT_MS });
    else if (clear) await sendKey(tab, CDP_KEYS.Backspace, signal);
    if (submit) {
      await sleep(KEY_DELAY_MS, signal);
      await sendKey(tab, CDP_KEYS.Enter, signal);
    }
    await settle(tab, submit ? 1500 : 300, { signal });
    checkTab(tab);
    return { ...at, typed: value.length, submitted: !!submit };
  }

  /**
   * Why key `name` must not be pressed where the focus is now, or ''. Tab,
   * Escape and Enter move the focus away or submit, so they need no lookup
   * (keyOkInSecret). Any other key could change or select what a password or
   * payment field holds: it is pressed only when the focus, and the
   * selection, are known to be outside one (keyFocusRefusal). A lookup that
   * fails refuses the key.
   */
  async function keyRefusal(tab, name, signal) {
    const k = pageDriver.parseKey(name);
    if (k && pageDriver.keyOkInSecret(k)) return '';
    let found;
    try {
      found = await run(tab, keyFocusOp, {}, { signal });
    } catch (err) {
      throwIfAborted(signal);
      checkTab(tab);
      return `Biclutch could not check where the keyboard focus is (${err.message}), so ${name} was not pressed.`;
    }
    if (!k || !found || typeof found !== 'object') {
      return `Biclutch could not check where the keyboard focus is, so ${name} was not pressed.`;
    }
    const focus = found.frame
      ? { info: null, frame: { key: '', url: '', name: found.name || '', inspectable: false, usable: true }, selection: !!found.selection }
      : { info: found.info || null, frame: null, selection: !!found.selection };
    return pageDriver.keyFocusRefusal(focus, k);
  }

  async function pressKey(tab, key, { signal, settleMs = 500 } = {}) {
    const name = keyName(key);
    if (!name) throw new Error(`Unknown key ${JSON.stringify(String(key))}. Allowed keys: ${KEY_NAMES.join(', ')}.`);
    checkTab(tab);
    throwIfAborted(signal);
    const why = await keyRefusal(tab, name, signal);
    if (why) throw new Error(why);
    checkTab(tab);
    throwIfAborted(signal);
    await sendKey(tab, CDP_KEYS[name], signal);
    await settle(tab, settleMs, { signal });
    checkTab(tab);
    return { key: name };
  }

  async function selectOption(tab, ref, value, { signal } = {}) {
    const res = await run(tab, inPage.selectOp, { ref: String(ref), value: String(value == null ? '' : value) }, { signal });
    if (res.refused) throw new Error(policy.SENSITIVE_FIELD_MESSAGE);
    await settle(tab, 500, { signal });
    checkTab(tab);
    return res;
  }

  async function scroll(tab, direction, amount = 1, { signal } = {}) {
    if (direction !== 'up' && direction !== 'down') throw new Error('direction must be "up" or "down".');
    const screens = Number(amount);
    if (!Number.isFinite(screens) || screens <= 0) throw new Error('amount must be a positive number of screens.');
    const res = await run(tab, inPage.scrollOp, { direction, amount: Math.min(screens, 50) }, { signal });
    await settle(tab, 300, { signal });
    return res;
  }

  async function readText(tab, { maxChars = 20000, signal } = {}) {
    const value = await run(tab, inPage.readOp, { maxChars: Math.floor(clampNumber(maxChars, 0, 1000000, 20000)) }, { signal });
    return {
      title: value.title || tab.title || '',
      // The engine's address, never the page's own word for it.
      url: tab.url || value.url || '',
      text: value.text || '',
      truncated: !!value.truncated,
    };
  }

  async function waitFor(tab, { text, timeoutMs = 10000, signal } = {}) {
    const limit = clampNumber(timeoutMs, 0, WAIT_MAX_MS, 10000);
    const start = Date.now();
    checkTab(tab);
    const needle = String(text == null ? '' : text).replace(/\s+/g, ' ').trim().toLowerCase();
    if (!needle) {
      await sleep(limit, signal);
      return { found: false, elapsedMs: Date.now() - start };
    }
    for (;;) {
      const left = limit - (Date.now() - start);
      let loading = tab.loading;
      if (!loading) {
        try {
          const found = await run(tab, inPage.hasTextOp, { needle }, { signal, timeoutMs: Math.max(1000, Math.min(left, 3000)) });
          if (found) return { found: true, elapsedMs: Date.now() - start };
        } catch {
          throwIfAborted(signal);
          checkTab(tab);
          loading = tab.loading;
        }
      }
      const remaining = limit - (Date.now() - start);
      if (remaining <= 0) return { found: false, loading, elapsedMs: Date.now() - start };
      await sleep(Math.min(WAIT_POLL_MS, remaining), signal);
    }
  }

  async function measureMasks(tab, signal) {
    const res = await run(tab, inPage.maskOp, { scanLimit: inPage.MASK_SCAN_LIMIT }, { signal });
    if (!res || !res.complete) {
      throw new Error('The page is too large to check for password and payment fields, so no screenshot was taken. Use snapshot instead.');
    }
    if (!(res.width > 0 && res.height > 0) || !Array.isArray(res.rects)) throw new Error(UNSAFE_SHOT);
    return res;
  }

  const sameMasks = (a, b) => a.width === b.width && a.height === b.height
    && JSON.stringify(a.rects) === JSON.stringify(b.rects);

  /**
   * Same rules as page-driver: sensitive fields and frames this code cannot
   * look into are blacked out on the real pixels, measured before and after
   * the capture, which is retried while they move.
   */
  async function screenshot(tab, { maxWidth = 1280, signal } = {}) {
    const { image, hidden } = await captureImage(tab, { maxWidth, signal });
    const jpeg = encodeJpeg(image.data, image.width, image.height, JPEG_QUALITY);
    if (!jpeg.length) throw new Error(EMPTY_SHOT);
    return { data: jpeg.toString('base64'), width: image.width, height: image.height, hidden };
  }

  /**
   * The masked, scaled RGBA bitmap screenshot() encodes: { image: { width,
   * height, data }, hidden }. Exported so tests can check the masked pixels.
   */
  async function captureImage(tab, { maxWidth = 1280, signal } = {}) {
    checkTab(tab);
    throwIfAborted(signal);
    const empty = EMPTY_SHOT;
    let shot;
    let before;
    let after;
    for (let attempt = 1; ; attempt++) {
      before = await measureMasks(tab, signal);
      try {
        shot = await send(tab, 'Page.captureScreenshot', { format: 'png', fromSurface: true }, { signal, timeoutMs: SHOT_TIMEOUT_MS });
      } catch (err) {
        throwIfAborted(signal);
        checkTab(tab);
        if (/requires a build with the render feature/i.test(err.message)) {
          throw new Error('The background engine was built without rendering, so it cannot take screenshots. Use snapshot instead.');
        }
        if (/no DOM to render/i.test(err.message)) throw new Error(empty);
        throw new Error(`Taking the screenshot failed (${String(err.message).replace(/^Page\.captureScreenshot: /, '')}).`);
      }
      after = await measureMasks(tab, signal);
      if (sameMasks(before, after) || attempt >= SHOT_ATTEMPTS) break;
      await sleep(SHOT_RETRY_MS, signal);
    }
    if (!shot || typeof shot.data !== 'string' || !shot.data) throw new Error(empty);
    let image;
    try {
      image = decodePng(Buffer.from(shot.data, 'base64'));
    } catch {
      throw new Error(UNSAFE_SHOT);
    }
    const rects = sameMasks(before, after) ? after.rects : [...before.rects, ...after.rects];
    if (rects.length) inPage.paintMasks(image.data, image.width, image.height, rects, image.width / after.width, image.height / after.height);
    const limit = Math.floor(clampNumber(maxWidth, 100, 8000, 1280));
    if (image.width > limit) image = downscale(image.data, image.width, image.height, limit);
    return {
      image,
      hidden: { fields: Math.max(before.fields, after.fields), frames: Math.max(before.frames, after.frames) },
    };
  }

  /** Page.navigate, with the engine's errors put in words for the agent. */
  async function load(tab, url, signal) {
    tab.documentStatus = 0;
    try {
      return await send(tab, 'Page.navigate', { url }, { signal, timeoutMs: NAV_TIMEOUT_MS });
    } catch (err) {
      throwIfAborted(signal);
      checkTab(tab);
      throw new Error(`The page could not be opened (${String(err.message).replace(/^Page\.navigate: /, '')}).`);
    }
  }

  async function finishNavigation(tab, res, signal) {
    if (res && res.errorText) throw new Error(`The page could not be opened: ${res.errorText}.`);
    await settle(tab, 300, { signal });
    if (tab.closed) throw new Error(tab.closedReason);
    if (tab.blockedReason) throw new Error(tab.blockedReason);
    // The engine's word for where the tab is, should an event have gone missing.
    const engineUrl = await currentUrl(tab, { signal }).catch(() => '');
    throwIfAborted(signal);
    if (engineUrl && engineUrl !== tab.url && !tab.closed) onNavigated(tab, engineUrl);
    const where = await run(tab, locationOp, {}, { signal }).catch(() => null);
    if (where) {
      // The page's own word: it can only block the tab, or move it within its origin.
      if (where.url && where.url !== tab.url) pageSaysHref(tab, where.url);
      if (where.title) tab.title = where.title;
    }
    // run() fails, and so leaves `where` empty, on a tab that reached a blocked page.
    if (tab.closed) throw new Error(tab.closedReason);
    if (tab.blockedReason) throw new Error(tab.blockedReason);
    return { url: tab.url, title: tab.title };
  }

  /**
   * Whether the page the tab just loaded looks like a site turning away
   * automated browsers: an HTTP error status (403, 429, 503, any >= 400), a
   * challenge or CAPTCHA page, or a page with next to nothing on it (looked
   * at once more after EMPTY_RECHECK_MS; see botCheckOp). Sets and returns tab.botBlock (null when
   * not), and emits 'bot-block' with it. Never tries to get past one.
   */
  async function checkBotBlock(tab, signal) {
    tab.botBlock = null;
    const status = tab.documentStatus;
    const look = async () => {
      const v = await run(tab, botCheckOp, {}, { signal }).catch(() => null);
      if (!v || typeof v !== 'object') return null;
      return { markers: Array.isArray(v.markers) ? v.markers.filter((m) => typeof m === 'string') : [], empty: v.empty === true };
    };
    let seen = await look();
    if (seen && !seen.markers.length && seen.empty && !(status >= 400)) {
      await sleep(EMPTY_RECHECK_MS, signal);
      seen = await look();
    }
    throwIfAborted(signal);
    const markers = seen ? [...new Set(seen.markers)] : [];
    let found = null;
    if (status >= 400) found = { reason: 'status', status, markers };
    else if (markers.length) found = { reason: 'challenge', status, markers };
    else if (seen && seen.empty) found = { reason: 'empty', status, markers };
    tab.botBlock = found;
    if (found) tab.emit('bot-block', found);
    return found;
  }

  /** finishNavigation, then the bot check: { url, title, botBlock, note? }. */
  async function finishAndCheck(tab, res, signal) {
    const where = await finishNavigation(tab, res, signal);
    const botBlock = await checkBotBlock(tab, signal);
    return botBlock ? { ...where, botBlock, note: BOT_BLOCK_NOTE } : { ...where, botBlock: null };
  }

  /**
   * Loads `url` in the tab, or goes 'back' / 'forward' / 'reload'. Not in
   * page-driver (tools.js navigates webContents itself); background tabs need
   * it. Resolves { url, title, botBlock, note? }: `note` (BOT_BLOCK_NOTE) is
   * there when the page looks like a site turning away automated browsers.
   */
  async function navigate(tab, { url, action, signal } = {}) {
    checkTab(tab);
    throwIfAborted(signal);
    if (url !== undefined && url !== null) {
      const check = policy.checkAgentUrl(url, blockedHosts());
      if (!check.ok) throw new Error(check.reason);
      const res = await load(tab, check.url, signal);
      return finishAndCheck(tab, res, signal);
    }
    if (action === 'reload') {
      tab.documentStatus = 0;
      await send(tab, 'Page.reload', {}, { signal, timeoutMs: NAV_TIMEOUT_MS });
      return finishAndCheck(tab, null, signal);
    }
    if (action === 'back' || action === 'forward') {
      const history = await send(tab, 'Page.getNavigationHistory', {}, { signal });
      const entries = Array.isArray(history.entries) ? history.entries : [];
      const entry = entries[Number(history.currentIndex) + (action === 'back' ? -1 : 1)];
      // The blank page every background tab starts on is not a page to go back to.
      if (!entry || entry.url === 'about:blank') {
        throw new Error(action === 'back' ? 'There is no page to go back to.' : 'There is no page to go forward to.');
      }
      const check = policy.checkAgentUrl(entry.url, blockedHosts());
      if (!check.ok) throw new Error(`The ${action === 'back' ? 'previous' : 'next'} page is one agents cannot use. ${check.reason}`);
      tab.documentStatus = 0;
      await send(tab, 'Page.navigateToHistoryEntry', { entryId: entry.id }, { signal, timeoutMs: NAV_TIMEOUT_MS });
      return finishAndCheck(tab, null, signal);
    }
    throw new Error('Give a url, or an action: back, forward or reload.');
  }

  // Obscura's Target.createTarget attaches a session itself (announced with
  // Target.attachedToTarget, before the reply). Its page events go to only
  // one of a page's sessions, so the driver uses that session alone, never a
  // second one from Target.attachToTarget.
  /** Creates the page; resolves { targetId, autoSession } (the session the engine attached, if announced). */
  async function createTarget(c, browserContextId, signal) {
    const announced = new Map(); // targetId -> sessionId
    const onAttached = (params) => {
      const info = params && params.targetInfo;
      if (info && typeof info.targetId === 'string' && typeof params.sessionId === 'string' && !announced.has(info.targetId)) {
        announced.set(info.targetId, params.sessionId);
      }
    };
    c.on('Target.attachedToTarget', onAttached);
    try {
      const { targetId } = await c.send('Target.createTarget', { url: 'about:blank', browserContextId }, undefined, { signal });
      return { targetId, autoSession: announced.get(targetId) || null };
    } finally {
      c.off('Target.attachedToTarget', onAttached);
    }
  }

  /** The page's one session: the one createTarget attached, else one of our own. */
  async function pageSession(c, targetId, autoSession, signal) {
    const auto = autoSession || `${targetId}-session`;
    // Page.enable answers for any session id; Runtime.evaluate fails without a page.
    const ok = await c.send('Runtime.evaluate', { expression: '0', returnByValue: true }, auto, { signal })
      .then((res) => !!res && !res.exceptionDetails, () => false);
    throwIfAborted(signal);
    if (ok) return auto;
    const { sessionId } = await c.send('Target.attachToTarget', { targetId, flatten: true }, undefined, { signal });
    return sessionId;
  }

  /**
   * Opens `url` in a new background tab with the person's session for that
   * site copied in. `sessionFrom` is { session, url, webContents, cookieJar }:
   * the Electron session to copy from, the URL whose site's session is copied
   * (default: `url`; it must be the same site), optionally the person's
   * tab, whose localStorage is copied when it shows the same origin as `url`,
   * and the reader of that session's cookies with their partitions
   * (session-transfer's collectCookies; without it nothing is copied and
   * the tab does not open).
   * `collected` (a collectSession result) may be given instead of `sessionFrom`.
   */
  async function openTab({ url, sessionFrom, collected: given, signal } = {}) {
    const check = policy.checkAgentUrl(url, blockedHosts());
    if (!check.ok) throw new Error(check.reason);
    const target = new URL(check.url);
    opening++;
    let tab = null;
    let c = null;
    let browserContextId = null;
    let targetId = null;
    try {
      let collected = given || null;
      if (!collected && sessionFrom && sessionFrom.session) {
        const from = sessionFrom.url ? new URL(String(sessionFrom.url)) : target;
        if (siteOf(from.hostname) !== siteOf(target.hostname)) {
          throw new Error(`The session to copy is for ${from.hostname}, not ${target.hostname}, so it was not copied.`);
        }
        // Collected for the target's own URL: its site's cookies, and its origin's storage.
        collected = await collectSession({
          session: sessionFrom.session, url: check.url, webContents: sessionFrom.webContents, signal, cookieJar: sessionFrom.cookieJar,
        });
      }
      throwIfAborted(signal);
      c = await connection();
      throwIfAborted(signal);
      ({ browserContextId } = await c.send('Target.createBrowserContext', {}, undefined, { signal }));
      let autoSession;
      ({ targetId, autoSession } = await createTarget(c, browserContextId, signal));
      const sessionId = await pageSession(c, targetId, autoSession, signal);
      tab = new BackgroundTab({ id: TAB_ID_BASE + nextId++, targetId, sessionId, browserContextId, conn: c });
      tabs.set(sessionId, tab);
      await c.send('Page.enable', {}, sessionId, { signal });
      await c.send('Page.setLifecycleEventsEnabled', { enabled: true }, sessionId, { signal }).catch(() => { });
      await c.send('Emulation.setDeviceMetricsOverride', {
        width: viewport.width, height: viewport.height, deviceScaleFactor: 1, mobile: false,
      }, sessionId, { signal }).catch(() => { });
      const applied = await applySession(c, sessionId, collected, { signal });
      tab.storageScriptId = applied.storageScriptId;
      tab.storageOrigin = applied.storageOrigin;
      const res = await load(tab, check.url, signal);
      await finishNavigation(tab, res, signal);
      // tab.botBlock says whether the site seems to turn automated browsers away.
      await checkBotBlock(tab, signal);
      return tab;
    } catch (err) {
      if (tab) await closeTab(tab).catch(() => { });
      else if (c && !c.closed) {
        if (targetId) await c.send('Target.closeTarget', { targetId }).catch(() => { });
        if (browserContextId) await c.send('Target.disposeBrowserContext', { browserContextId }).catch(() => { });
      }
      throw err;
    } finally {
      opening--;
      if (!tab || tab.closed) maybeStop().catch(() => { });
    }
  }

  /**
   * The tab's address as the engine itself reports it (Target.getTargetInfo),
   * for take-over: never what the page's own code says.
   */
  async function currentUrl(tab, { signal } = {}) {
    if (!(tab instanceof BackgroundTab)) throw new Error('Not a background tab.');
    if (tab.closed) throw new Error(tab.closedReason || 'The tab was closed.');
    if (tab.conn.closed) throw new Error(ENGINE_GONE);
    const res = await tab.conn.send('Target.getTargetInfo', { targetId: tab.targetId }, undefined, { signal, timeoutMs: 5000 });
    const url = res && res.targetInfo && res.targetInfo.url;
    if (typeof url !== 'string' || !url) throw new Error('The engine did not say where the tab is.');
    return url;
  }

  /**
   * The cookies in the tab's own browser context (CDP Network.Cookie
   * objects), for take-over. The engine's jar holds every site's cookies the
   * page picked up; the caller keeps only the site's own (copyCookiesBack).
   */
  async function getCookies(tab, { signal } = {}) {
    const res = await send(tab, 'Network.getCookies', {}, { signal });
    return res && Array.isArray(res.cookies) ? res.cookies : [];
  }

  /** Closes the tab and drops its browser context: its cookies and storage are gone. */
  async function closeTab(tab) {
    if (!(tab instanceof BackgroundTab)) throw new Error('Not a background tab.');
    const c = tab.conn;
    const wasOpen = !tab.closed;
    markClosed(tab, 'The background tab was closed.');
    if (wasOpen && c && !c.closed) {
      await c.send('Target.closeTarget', { targetId: tab.targetId }, undefined, { timeoutMs: 5000 }).catch(() => { });
      await c.send('Target.disposeBrowserContext', { browserContextId: tab.browserContextId }, undefined, { timeoutMs: 5000 }).catch(() => { });
    }
    await maybeStop();
  }

  async function maybeStop() {
    if (!stopWhenIdle || tabs.size > 0 || opening > 0) return;
    await shutdown();
  }

  /** Closes every background tab and stops the engine. */
  async function shutdown() {
    for (const tab of [...tabs.values()]) markClosed(tab, 'The background tab was closed.');
    const c = conn;
    conn = null;
    if (c) c.close();
    await obscura.stop();
  }

  return {
    kind: 'background',
    KEY_NAMES,
    openTab,
    closeTab,
    navigate,
    getCookies,
    currentUrl,
    shutdown,
    tabs: () => [...tabs.values()],
    snapshot,
    elementCenter,
    submitContext,
    click,
    typeText,
    pressKey,
    selectOption,
    scroll,
    readText,
    waitFor,
    screenshot,
    captureImage,
    settle,
  };
}

module.exports = {
  createBackgroundDriver,
  BackgroundTab,
  BOT_BLOCK_NOTE,
  // Exported for tests.
  decodePng,
  encodeJpeg,
  downscale,
  ZIGZAG,
  AC_LUMA_VALS,
  AC_CHROMA_VALS,
};
