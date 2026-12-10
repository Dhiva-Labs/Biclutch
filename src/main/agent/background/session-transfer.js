'use strict';

// Copies the person's signed-in session for ONE site from Biclutch's Chromium
// session into a background (Obscura) tab, locally:
// - cookies the site's pages would get (session.cookies.get({ url })), plus
//   every cookie of the site's registrable domain and its subdomains, so a
//   sign-in hop within the site (accounts.example.com) still works. A host
//   with no registrable domain (an IP, localhost, or a public suffix such as
//   github.io or co.uk) gets its own host's cookies only, never its
//   subdomains', which are other people's sites;
// - that exact origin's localStorage, read from the person's tab, only when
//   that tab is on the same origin and not loading.
// Nothing here logs or returns cookie values to anything but the engine.

const { parse } = require('tldts-experimental');

const WORLD_ID = 1777;
// localStorage copied per origin, counted in UTF-16 code units of keys and values.
const MAX_STORAGE_UNITS = 2 * 1024 * 1024;
const MAX_COOKIES = 500;
// How long the person's tab gets to hand over its localStorage before it is skipped.
const STORAGE_READ_TIMEOUT_MS = 3000;

const SAME_SITE_TO_CDP = { strict: 'Strict', lax: 'Lax', no_restriction: 'None' };

function normalHost(hostname) {
  return String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
}

/**
 * The cookie scope of a host: { site, exact }. `site` is the registrable
 * domain (mail.google.com -> google.com). A host without one (an IP,
 * localhost, a single label, or a public or private suffix itself such as
 * github.io or co.uk) is its own site with `exact: true`: its subdomains are
 * separate sites, so only cookies of exactly that host belong to it.
 */
function siteScope(hostname) {
  const host = normalHost(hostname);
  if (!host) return { site: '', exact: true };
  // Private suffixes count (foo.github.io is its own site), so other people's sites are never copied.
  const info = parse(host, { allowPrivateDomains: true });
  const domain = info && !info.isIp && info.domain;
  return domain ? { site: domain, exact: false } : { site: host, exact: true };
}

/** The registrable domain ("site") of a host: mail.google.com -> google.com; IPs, localhost and bare suffixes stay as they are. */
function siteOf(hostname) {
  return siteScope(hostname).site;
}

/**
 * True when an Electron cookie belongs to `site`: its domain is the site or,
 * unless `exact`, a subdomain of it.
 */
function cookieInSite(cookie, site, exact = false) {
  const domain = String((cookie && cookie.domain) || '').toLowerCase().replace(/^\./, '');
  if (!site || !domain) return false;
  return domain === site || (!exact && domain.endsWith('.' + site));
}

/** Electron sameSite ('strict' | 'lax' | 'no_restriction' | 'unspecified') -> CDP ('Strict' | 'Lax' | 'None' | undefined). */
function toCdpSameSite(value) {
  return SAME_SITE_TO_CDP[String(value || '').toLowerCase()];
}

/**
 * One Electron cookie as a CDP Network.CookieParam. Host-only cookies are
 * given by `url` (no domain), as CDP treats a cookie with a domain as a
 * domain cookie. Returns null for a cookie that cannot be expressed.
 */
function toCdpCookie(cookie) {
  if (!cookie || typeof cookie.name !== 'string') return null;
  const domain = String(cookie.domain || '').toLowerCase();
  const host = domain.replace(/^\./, '');
  if (!host || /[/\s?#@]/.test(host)) return null;
  const path = typeof cookie.path === 'string' && cookie.path.startsWith('/') ? cookie.path : '/';
  const out = { name: cookie.name, value: String(cookie.value == null ? '' : cookie.value), path };
  const hostOnly = cookie.hostOnly === true || (cookie.hostOnly === undefined && !domain.startsWith('.'));
  if (hostOnly) {
    const hostPart = host.includes(':') ? `[${host}]` : host;
    out.url = `${cookie.secure ? 'https' : 'http'}://${hostPart}${path}`;
  } else {
    out.domain = '.' + host;
  }
  out.secure = !!cookie.secure;
  out.httpOnly = !!cookie.httpOnly;
  const sameSite = toCdpSameSite(cookie.sameSite);
  if (sameSite) out.sameSite = sameSite;
  // Session cookies (no expiry) stay session cookies.
  const expires = Number(cookie.expirationDate);
  if (!cookie.session && Number.isFinite(expires) && expires > 0) out.expires = expires;
  return out;
}

function cookieKey(cookie) {
  return `${cookie.name}\n${String(cookie.domain || '').toLowerCase()}\n${cookie.path || '/'}`;
}

/** Drops cookies that have expired, and merges duplicates. Pure, for tests. */
function mergeCookies(lists, { now = Date.now() / 1000 } = {}) {
  const seen = new Map();
  for (const list of lists) {
    for (const cookie of Array.isArray(list) ? list : []) {
      if (!cookie || typeof cookie.name !== 'string') continue;
      const expires = Number(cookie.expirationDate);
      if (!cookie.session && Number.isFinite(expires) && expires > 0 && expires <= now) continue;
      const key = cookieKey(cookie);
      if (!seen.has(key)) seen.set(key, cookie);
    }
  }
  return [...seen.values()];
}

function webUrl(url) {
  let u;
  try { u = new URL(String(url || '')); } catch { throw new Error('That is not a valid URL.'); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('Only http and https sessions can be copied.');
  if (u.username || u.password) throw new Error('URLs with a user name or password in them are not allowed.');
  return u;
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

/**
 * Settles with `promise`, or with `fallback` after `ms`, or rejects when
 * `signal` aborts, whichever comes first.
 */
function within(promise, ms, fallback, signal) {
  return new Promise((resolve, reject) => {
    let done = false;
    const finish = (fn, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      fn(value);
    };
    const onAbort = () => finish(reject, abortError(signal));
    const timer = setTimeout(() => finish(resolve, fallback), Math.max(0, ms));
    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    Promise.resolve(promise).then((value) => finish(resolve, value), (err) => finish(reject, err));
  });
}

/** The person's cookies for `url`'s site, as CDP CookieParams. */
async function collectCookies(session, url, { signal } = {}) {
  const u = webUrl(url);
  if (!session || !session.cookies || typeof session.cookies.get !== 'function') {
    throw new Error('There is no browser session to copy.');
  }
  throwIfAborted(signal);
  const { site, exact } = siteScope(u.hostname);
  const forUrl = await session.cookies.get({ url: u.href });
  throwIfAborted(signal);
  // cookies.get({ domain }) leaves out subdomain cookies, so filter all of them here.
  const all = await session.cookies.get({});
  throwIfAborted(signal);
  const merged = mergeCookies([forUrl, (all || []).filter((c) => cookieInSite(c, site, exact))]);
  return merged.slice(0, MAX_COOKIES).map(toCdpCookie).filter(Boolean);
}

/** Page code that reads this origin's localStorage, capped. Run in the isolated world. */
function storageReaderScript(origin, maxUnits = MAX_STORAGE_UNITS) {
  return `(() => {
'use strict';
try {
  if (location.origin !== ${JSON.stringify(origin)}) return null;
  const store = window.localStorage;
  const items = [];
  let size = 0;
  let truncated = false;
  for (let i = 0; i < store.length; i++) {
    const key = store.key(i);
    if (key === null) continue;
    const value = store.getItem(key);
    if (value === null) continue;
    const cost = key.length + value.length;
    if (size + cost > ${Number(maxUnits)}) { truncated = true; continue; }
    size += cost;
    items.push([key, value]);
  }
  return { origin: location.origin, items, truncated };
} catch (err) {
  return null;
}
})()`;
}

/** Checks what the page returned: string pairs only, for `origin`, within the cap. */
function cleanStorage(result, origin, maxUnits = MAX_STORAGE_UNITS) {
  if (!result || typeof result !== 'object' || result.origin !== origin || !Array.isArray(result.items)) return null;
  const items = [];
  let size = 0;
  let truncated = !!result.truncated;
  for (const pair of result.items) {
    if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== 'string' || typeof pair[1] !== 'string') continue;
    const cost = pair[0].length + pair[1].length;
    if (size + cost > maxUnits) { truncated = true; continue; }
    size += cost;
    items.push([pair[0], pair[1]]);
  }
  return { origin, items, truncated };
}

/**
 * That origin's localStorage from the person's tab, or null (other origin,
 * closed, loading, unreadable, or no answer within `timeoutMs`). Rejects only
 * when `signal` aborts.
 *
 * Electron holds executeJavaScriptInIsolatedWorld until did-stop-loading
 * whenever the main frame is loading or nothing has committed (see
 * page-driver.js), so a loading tab is skipped, and the call is raced against
 * a short timeout and the signal.
 */
async function collectLocalStorage(webContents, url, { signal, timeoutMs = STORAGE_READ_TIMEOUT_MS } = {}) {
  const u = webUrl(url);
  throwIfAborted(signal);
  if (!webContents || typeof webContents.executeJavaScriptInIsolatedWorld !== 'function') return null;
  try {
    if (typeof webContents.isDestroyed === 'function' && webContents.isDestroyed()) return null;
    const href = webContents.getURL();
    if (!href) return null;
    if (typeof webContents.isLoadingMainFrame === 'function' && webContents.isLoadingMainFrame() === true) return null;
    const current = new URL(href);
    if (current.origin !== u.origin) return null;
  } catch {
    return null;
  }
  let call;
  try {
    call = Promise.resolve(webContents.executeJavaScriptInIsolatedWorld(WORLD_ID, [{ code: storageReaderScript(u.origin) }]))
      .catch(() => null);
  } catch {
    return null;
  }
  const result = await within(call, timeoutMs, null, signal);
  return cleanStorage(result, u.origin);
}

/**
 * What background mode copies for `url`: { url, origin, site, cookies,
 * localStorage }. `webContents` (the person's tab) is optional; localStorage
 * is read only when it shows the same origin. `signal` stops it.
 */
async function collectSession({ session, url, webContents, signal, storageTimeoutMs } = {}) {
  const u = webUrl(url);
  const cookies = await collectCookies(session, u.href, { signal });
  const localStorage = webContents
    ? await collectLocalStorage(webContents, u.href, { signal, timeoutMs: storageTimeoutMs })
    : null;
  throwIfAborted(signal);
  return { url: u.href, origin: u.origin, site: siteOf(u.hostname), cookies, localStorage };
}

/**
 * Page code for Page.addScriptToEvaluateOnNewDocument that fills localStorage,
 * on documents of exactly `origin` only.
 */
function storageWriterScript(origin, items) {
  return `(() => {
try {
  if (location.origin !== ${JSON.stringify(origin)}) return;
  const store = window.localStorage;
  for (const [key, value] of ${JSON.stringify(items)}) store.setItem(key, value);
} catch (err) { /* storage disabled or full */ }
})();`;
}

/**
 * Puts `collected` into a background tab before it navigates: cookies with
 * Network.setCookies (into that tab's own browser context), localStorage with
 * a document-start script scoped to the exact origin. Resolves
 * { cookies: <count>, storageScriptId: <id or null>, storageOrigin }.
 */
async function applySession(cdp, sessionId, collected, { signal } = {}) {
  const result = { cookies: 0, storageScriptId: null, storageOrigin: null };
  if (!collected) return result;
  const cookies = Array.isArray(collected.cookies) ? collected.cookies.filter((c) => c && typeof c.name === 'string') : [];
  if (cookies.length) {
    await cdp.send('Network.setCookies', { cookies }, sessionId, { signal });
    result.cookies = cookies.length;
  }
  const storage = collected.localStorage;
  if (storage && typeof storage.origin === 'string' && Array.isArray(storage.items) && storage.items.length) {
    const clean = cleanStorage({ origin: storage.origin, items: storage.items, truncated: storage.truncated }, storage.origin);
    if (clean && clean.items.length) {
      const res = await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
        source: storageWriterScript(clean.origin, clean.items),
      }, sessionId, { signal });
      result.storageScriptId = (res && res.identifier) || null;
      result.storageOrigin = clean.origin;
    }
  }
  return result;
}

module.exports = {
  WORLD_ID,
  MAX_STORAGE_UNITS,
  STORAGE_READ_TIMEOUT_MS,
  siteOf,
  siteScope,
  cookieInSite,
  toCdpSameSite,
  toCdpCookie,
  mergeCookies,
  collectCookies,
  collectLocalStorage,
  collectSession,
  storageReaderScript,
  storageWriterScript,
  cleanStorage,
  applySession,
};
