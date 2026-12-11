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
// Take over goes the other way for cookies only: the engine tab's cookies of
// that same site (and no other site's) go back into the person's session
// (electronCookiesFor, copyCookiesBack), host-only unless something shows
// they were domain cookies.
// Nothing here logs or returns cookie values to anything but the engine and
// the person's own session.

const { parse } = require('tldts-experimental');

const WORLD_ID = 1777;
// localStorage copied per origin, counted in UTF-16 code units of keys and values.
const MAX_STORAGE_UNITS = 2 * 1024 * 1024;
const MAX_COOKIES = 500;
// How long the person's tab gets to hand over its localStorage before it is skipped.
const STORAGE_READ_TIMEOUT_MS = 3000;

const SAME_SITE_TO_CDP = { strict: 'Strict', lax: 'Lax', no_restriction: 'None' };
const SAME_SITE_FROM_CDP = { strict: 'strict', lax: 'lax', none: 'no_restriction' };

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

/** CDP sameSite ('Strict' | 'Lax' | 'None') -> Electron ('strict' | 'lax' | 'no_restriction' | undefined). */
function fromCdpSameSite(value) {
  return SAME_SITE_FROM_CDP[String(value || '').toLowerCase()];
}

/** A cookie domain without its leading dot, lower case: '.Example.com' -> 'example.com'. */
function bareDomain(domain) {
  return String(domain || '').toLowerCase().replace(/^\./, '');
}

/** True when an Electron cookie is host-only (set without a Domain attribute). */
function isHostOnly(cookie) {
  if (typeof cookie.hostOnly === 'boolean') return cookie.hostOnly;
  return !String(cookie.domain || '').startsWith('.');
}

/**
 * The engine tab's cookies (CDP Network.Cookie objects) that belong to
 * `url`'s site, as Electron `cookies.set()` details for the person's session.
 * Cookies of any other site are left out, as are expired ones, and at most
 * MAX_COOKIES are returned. Pure, for tests.
 *
 * Obscura does not say whether a cookie is host-only or a domain cookie
 * (its Network.getCookies reports both with a bare domain), and guessing
 * wide would put a cookie in the person's real profile that every subdomain
 * of the site gets: a host-only session cookie the apex set during a
 * redirect would reach user-content subdomains too. So a cookie is a domain
 * cookie only on evidence:
 * - the engine says so: hostOnly: false, or a domain with a leading dot
 *   (Chrome's way), for an engine that reports scope;
 * - the person already has that cookie (same name, domain and path, from
 *   `existing`, their Electron cookies): it keeps that cookie's scope;
 * - the person has a domain cookie of that name on that same domain (another
 *   path).
 * Every other cookie comes back host-only on its own domain, the narrower
 * scope. The cost: a domain cookie with a new name set in the background (a
 * sign-in on accounts.example.com for example.com) reaches only example.com
 * itself after take-over, not www.example.com, so the person may have to
 * sign in again there. A host with no registrable domain of its own (an IP,
 * localhost, a public suffix) only ever gets host-only cookies.
 */
function electronCookiesFor(cdpCookies, url, { existing = [], now = Date.now() / 1000 } = {}) {
  const u = webUrl(url);
  const host = normalHost(u.hostname);
  const { site, exact } = siteScope(host);
  const known = new Map();
  // "name\ndomain" of the person's domain cookies, whatever their path.
  const wide = new Set();
  for (const c of Array.isArray(existing) ? existing : []) {
    if (!c || typeof c.name !== 'string') continue;
    known.set(`${c.name}\n${bareDomain(c.domain)}\n${c.path || '/'}`, c);
    if (!isHostOnly(c)) wide.add(`${c.name}\n${bareDomain(c.domain)}`);
  }
  const out = [];
  const seen = new Set();
  for (const c of Array.isArray(cdpCookies) ? cdpCookies : []) {
    if (out.length >= MAX_COOKIES) break;
    if (!c || typeof c.name !== 'string') continue;
    const domain = bareDomain(c.domain);
    if (!domain || /[/\s?#@]/.test(domain)) continue;
    // That site only: the engine's jar also holds cookies other sites set.
    if (!cookieInSite({ domain }, site, exact)) continue;
    const expires = Number(c.expires);
    const session = c.session === true || !(Number.isFinite(expires) && expires > 0);
    if (!session && expires <= now) continue;
    const path = typeof c.path === 'string' && c.path.startsWith('/') ? c.path : '/';
    const key = `${c.name}\n${domain}\n${path}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const prior = known.get(key);
    let hostOnly;
    if (exact) hostOnly = true;
    else if (typeof c.hostOnly === 'boolean') hostOnly = c.hostOnly;
    else if (String(c.domain).startsWith('.')) hostOnly = false;
    else if (prior) hostOnly = isHostOnly(prior);
    else hostOnly = !wide.has(`${c.name}\n${domain}`);
    const hostPart = domain.includes(':') ? `[${domain}]` : domain;
    const secure = c.secure === true;
    const details = {
      url: `${secure ? 'https' : 'http'}://${hostPart}${path}`,
      name: c.name,
      value: String(c.value == null ? '' : c.value),
      path,
      secure,
      httpOnly: c.httpOnly === true,
    };
    // Electron makes a cookie with a domain a domain cookie (it adds the dot).
    if (!hostOnly) details.domain = domain;
    let sameSite = fromCdpSameSite(c.sameSite);
    // The engine reports a cookie without SameSite as Lax.
    if (prior && prior.sameSite === 'unspecified' && sameSite === 'lax') sameSite = 'unspecified';
    if (sameSite) details.sameSite = sameSite;
    if (!session) details.expirationDate = expires;
    out.push(details);
  }
  return out;
}

/**
 * Take over: copies the engine tab's cookies of `url`'s site (and only that
 * site) into the person's Electron `session`. Cookies are added or updated,
 * never removed. Resolves { copied, failed }.
 */
async function copyCookiesBack(session, cdpCookies, url, { signal } = {}) {
  const u = webUrl(url);
  if (!session || !session.cookies || typeof session.cookies.set !== 'function') {
    throw new Error('There is no browser session to copy into.');
  }
  throwIfAborted(signal);
  const { site, exact } = siteScope(u.hostname);
  const all = typeof session.cookies.get === 'function' ? await session.cookies.get({}) : [];
  throwIfAborted(signal);
  const existing = (all || []).filter((c) => cookieInSite(c, site, exact));
  const list = electronCookiesFor(cdpCookies, u.href, { existing });
  let copied = 0;
  let failed = 0;
  for (const details of list) {
    throwIfAborted(signal);
    try {
      await session.cookies.set(details);
      copied++;
    } catch {
      // Chromium refuses a few (a __Host- cookie with a domain, say); the rest still count.
      failed++;
    }
  }
  return { copied, failed };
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
  fromCdpSameSite,
  electronCookiesFor,
  copyCookiesBack,
};
