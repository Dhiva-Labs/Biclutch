'use strict';

// biclutch:// internal pages served from src/pages via a privileged scheme.
//
// Only Biclutch itself loads them. A page is served only to a main-frame
// navigation that Biclutch or another internal page started (main.js passes
// on did-start-navigation, which comes before the request; a navigation
// request also carries no User-Agent header, unlike a page's own requests),
// and its CSS and scripts only under a folder name chosen at random each
// launch, which the page's HTML is rewritten to use. A web page can't read
// internal pages, frame them or navigate to them (tabs.js), so it can't learn
// that name: the request its <link>, <script>, <img> or fetch() of a
// biclutch:// address makes fails the same way as one to an unknown scheme.
// A page can still tell it runs in Biclutch without any request: both schemes
// are registered as standard, so its URL parser gives biclutch:// and
// biclutch-res:// addresses a real origin, unlike an unknown scheme's 'null'.
// (The ad blocker's biclutch-res:// stand-ins are served by adblock.js.)
//
// Internal pages must link their assets as src="/name.js" or
// href="/name.css" (double quotes, root path, lower-case name): only those
// are rewritten and served.
//
// The toolbar (src/ui/chrome.html, chrome.css, chrome.js) is served here too,
// as biclutch://toolbar/<folder>/chrome.html, where the folder is another
// random name chosen each launch. windows.js asks for that address
// (toolbarUrl) right before it loads it, and each ask lets one navigation
// without a User-Agent header get chrome.html. No other page is ever served
// at biclutch://toolbar, so nothing else shares the toolbar's origin.
// Files are read with the main process's fs, which reads inside app.asar, so
// nothing needs Electron's privileged file: handler (the
// GrantFileProtocolExtraPrivileges fuse is off in packaged builds).

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { protocol } = require('electron');
const { STUB_SCHEME } = require('./adblock');

const PAGES_DIR = path.join(__dirname, '..', 'pages');
const UI_DIR = path.join(__dirname, '..', 'ui');
const KNOWN = new Set(['home', 'settings', 'history', 'bookmarks', 'downloads', 'about', 'reader', 'welcome', 'panel', 'activity', 'connect']);
// The assets internal pages link to (as "/pages.css", "/pages.js", ...).
const ASSET = /^[a-z][a-z0-9-]*\.(css|js)$/;
const NOT_ASSETS = new Set(['preload-pages.js']);
// Picked once per launch; only internal pages' HTML contains it.
const ASSET_DIR = crypto.randomBytes(16).toString('hex');
// A noted navigation that never reached the handler (cancelled, or restored
// from the back-forward cache) is dropped after this long.
const NAV_TTL_MS = 30 * 1000;
const pendingNavs = new Map(); // URL without its #fragment -> [expiry times]

// The toolbar: its host, its folder (picked once per launch, and never in
// any internal page's HTML) and the only files served from it. The preload
// next to them (preload-chrome.js) is never served.
const TOOLBAR_HOST = 'toolbar';
const TOOLBAR_DIR = crypto.randomBytes(16).toString('hex');
const TOOLBAR_DOC = 'chrome.html';
const TOOLBAR_FILES = new Set([TOOLBAR_DOC, 'chrome.css', 'chrome.js']);
const TOOLBAR_URL = `biclutch://${TOOLBAR_HOST}/${TOOLBAR_DIR}/${TOOLBAR_DOC}`;
let toolbarLoads = []; // expiry times, one per toolbarUrl() not yet used

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
};

function registerScheme() {
  // Electron accepts a single call, so every privileged scheme is listed here.
  protocol.registerSchemesAsPrivileged([
    { scheme: 'biclutch', privileges: { standard: true, secure: true, supportFetchAPI: true } },
    // Neutered stand-ins (noop.js, ad_status.js, ...) that filter rules
    // redirect blocked requests to; see adblock.js. They replace resources
    // the page already allowed, so the page's CSP must not reject them.
    { scheme: STUB_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, bypassCSP: true } },
  ]);
}

/** The URL a navigation is noted under: parsed, without its #fragment. */
function navKey(url) {
  try {
    const u = new URL(String(url || ''));
    if (u.protocol !== 'biclutch:' || u.hostname === TOOLBAR_HOST) return '';
    u.hash = '';
    return u.href;
  } catch {
    return '';
  }
}

/**
 * True when a navigation was started by Biclutch itself (no initiator: the
 * address bar, a restored tab, loadURL) or by an internal page. A web page's
 * attempt also reaches did-start-navigation before tabs.js cancels it, so it
 * must never count.
 */
function internalInitiator(details) {
  let initiator;
  try { initiator = details.initiator; } catch { return false; }
  if (initiator === undefined || initiator === null) return true;
  try {
    return /^biclutch:/i.test(String(initiator.url || ''));
  } catch {
    return false;
  }
}

/**
 * main.js calls this from every webContents' did-start-navigation, which
 * Chromium emits before the navigation's request reaches the handler. Only
 * a new document in a main frame, started by Biclutch or an internal page,
 * counts.
 */
function noteNavigation(details) {
  if (!details || details.isMainFrame !== true || details.isSameDocument === true) return;
  if (!internalInitiator(details)) return;
  const key = navKey(details.url);
  if (!key) return;
  const now = Date.now();
  const list = (pendingNavs.get(key) || []).filter((t) => t > now);
  list.push(now + NAV_TTL_MS);
  pendingNavs.set(key, list);
}

/** Uses up a noted navigation to `url`; false when there is none. */
function takeNavigation(url) {
  const key = navKey(url);
  const list = key && pendingNavs.get(key);
  if (!list) return false;
  const now = Date.now();
  const live = list.filter((t) => t > now);
  const ok = live.length > 0;
  if (ok) live.shift();
  if (live.length) pendingNavs.set(key, live);
  else pendingNavs.delete(key);
  return ok;
}

/**
 * The toolbar's address, for windows.js to load right away: each call lets
 * one navigation (within NAV_TTL_MS) get the toolbar page.
 */
function toolbarUrl() {
  const now = Date.now();
  toolbarLoads = toolbarLoads.filter((t) => t > now);
  toolbarLoads.push(now + NAV_TTL_MS);
  return TOOLBAR_URL;
}

/** Uses up one toolbarUrl() call; false when there is none left. */
function takeToolbarLoad() {
  const now = Date.now();
  toolbarLoads = toolbarLoads.filter((t) => t > now);
  if (!toolbarLoads.length) return false;
  toolbarLoads.shift();
  return true;
}

/** A request the handler refuses: a network error, as for an unknown scheme. */
function refuse() {
  return Promise.reject(new Error('not available'));
}

/** Reads one of Biclutch's own files (inside app.asar in packaged builds). */
function readOwnFile(file) {
  return fs.promises.readFile(file).catch(() => { throw new Error('not available'); });
}

/** Points the page's asset links ("/pages.css") at this launch's folder. */
function rewriteAssets(html) {
  return html.replace(/(\s(?:src|href)=")\/([a-z][a-z0-9-]*\.(?:css|js))"/g, (m, attr, name) => `${attr}/${ASSET_DIR}/${name}"`);
}

/** Headers for a served file: its type, and never framed or cached. */
const frameHeaders = (file) => {
  // Internal pages and the toolbar must never be framed by a website (clickjacking).
  const headers = new Headers();
  headers.set('Content-Type', TYPES[path.extname(file)] || 'application/octet-stream');
  headers.set('Content-Security-Policy', "frame-ancestors 'none'");
  headers.set('X-Frame-Options', 'DENY');
  headers.set('Cache-Control', 'no-store');
  return headers;
};

/**
 * The toolbar's files, only under this launch's folder. chrome.html only for
 * a navigation (no User-Agent header) that toolbarUrl() allowed. Its
 * requests (site icons) carry no Referer, so its address never leaves.
 */
function serveToolbar(u, hasUserAgent) {
  const parts = u.pathname.split('/');
  if (parts.length !== 3 || parts[1] !== TOOLBAR_DIR || !TOOLBAR_FILES.has(parts[2])) return refuse();
  const name = parts[2];
  if (name === TOOLBAR_DOC && (hasUserAgent || !takeToolbarLoad())) return refuse();
  const file = path.join(UI_DIR, name);
  return readOwnFile(file).then((body) => {
    const headers = frameHeaders(file);
    headers.set('Referrer-Policy', 'no-referrer');
    return new Response(body, { status: 200, headers });
  });
}

function handler(request) {
  let u;
  try { u = new URL(request.url); } catch { return refuse(); }
  const headers = request.headers;
  const hasUserAgent = !!(headers && typeof headers.has === 'function' && headers.has('user-agent'));
  if (u.hostname === TOOLBAR_HOST) return serveToolbar(u, hasUserAgent);
  if (!u.pathname || u.pathname === '/') {
    // A page: only for a navigation the browser started.
    if (hasUserAgent || !takeNavigation(request.url)) return refuse();
    const host = KNOWN.has(u.hostname) ? u.hostname : 'home';
    const file = path.join(PAGES_DIR, host + '.html');
    return readOwnFile(file).then((body) => {
      const html = rewriteAssets(body.toString('utf8'));
      return new Response(html, { status: 200, headers: frameHeaders(file) });
    });
  }
  // An asset: only under this launch's folder, and only a page asset.
  const parts = u.pathname.split('/');
  if (parts.length !== 3 || parts[1] !== ASSET_DIR) return refuse();
  const name = parts[2];
  if (!ASSET.test(name) || NOT_ASSETS.has(name)) return refuse();
  const file = path.join(PAGES_DIR, name);
  return readOwnFile(file).then((body) => new Response(body, { status: 200, headers: frameHeaders(file) }));
}

function attach(ses) {
  if (!ses.protocol.isProtocolHandled('biclutch')) {
    ses.protocol.handle('biclutch', handler);
  }
}

module.exports = { registerScheme, attach, noteNavigation, toolbarUrl, KNOWN };
