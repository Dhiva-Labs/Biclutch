'use strict';

// Privacy and security decisions that need no Electron, so they are unit
// tested (test/hardening.test.js): what a page learns when it checks or asks
// for a permission, which cookies "Block third-party cookies" strips, the
// WebRTC policy, the privacy settings' allowed values, and the opt-in update
// check. main.js, tabs.js, windows.js and ipc.js wire them in.

const { parse } = require('tldts-experimental');

// ---------- privacy settings (settings.privacy) ----------

const PRIVACY_VALUES = Object.freeze({
  // 'block' strips cookies from cross-site requests and responses; 'allow'
  // (the default) keeps signing in through another site (SSO) working.
  thirdPartyCookies: ['allow', 'block'],
  // 'protect' (the default) keeps local network addresses out of WebRTC.
  webrtc: ['protect', 'default'],
  // Opt-in: at most once a day, ask GitHub for the latest release.
  updateCheck: [true, false],
});

/**
 * The valid part of a settings.privacy patch from a page: known keys with
 * allowed values only. Returns null when nothing valid is left.
 */
function cleanPrivacyPatch(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const out = {};
  for (const [key, allowed] of Object.entries(PRIVACY_VALUES)) {
    if (Object.prototype.hasOwnProperty.call(value, key) && allowed.includes(value[key])) out[key] = value[key];
  }
  return Object.keys(out).length ? out : null;
}

/** settings.privacy with every key valid (defaults for anything missing or wrong). */
function privacyOf(settings) {
  const p = (settings && settings.privacy) || {};
  return {
    thirdPartyCookies: p.thirdPartyCookies === 'block' ? 'block' : 'allow',
    webrtc: p.webrtc === 'default' ? 'default' : 'protect',
    updateCheck: p.updateCheck === true,
  };
}

/** The webContents WebRTC IP handling policy for these settings. */
function webrtcPolicy(settings) {
  // Only the default route's public address may appear in ICE candidates:
  // no host candidates with LAN, VPN or container addresses. Calls through
  // STUN and TURN servers work as before.
  return privacyOf(settings).webrtc === 'default' ? 'default' : 'default_public_interface_only';
}

// ---------- permissions ----------

// Granted without asking (same list as before this module existed).
const AUTO_ALLOW = new Set(['fullscreen', 'pointerLock', 'clipboard-sanitized-write', 'mediaKeySystem']);
// Asked in a dialog; the answer is remembered per site in settings.sitePermissions.
const PROMPTABLE = new Set(['media', 'geolocation', 'notifications', 'midi', 'midiSysex']);
// Never granted, and reported as denied when a page only checks. Without a
// check handler Electron answers "granted" to every check, and some features
// use the check alone: queryLocalFonts() listed every installed font that way.
const DENIED_CHECKS = new Set([
  'sensors', 'accelerometer', 'gyroscope', 'magnetometer', 'ambient-light-sensor',
  'idle-detection',
  'window-management', 'window-placement',
  'local-fonts',
  'hid', 'serial', 'usb', 'bluetooth', 'bluetooth-scanning', 'nfc',
  // Reading the clipboard is always refused when asked, so the check says so too.
  'clipboard-read', 'deprecated-sync-clipboard-read',
]);

/**
 * What to do with a permission request: 'allow', 'deny', or 'ask' (show the
 * dialog). `saved` is the site's remembered answer ('allow' | 'deny' | undefined).
 */
function permissionRequestDecision(permission, { incognito = false, saved } = {}) {
  if (AUTO_ALLOW.has(permission)) return 'allow';
  if (!PROMPTABLE.has(permission)) return 'deny';
  if (incognito && permission === 'notifications') return 'deny';
  if (saved === 'allow') return 'allow';
  if (saved === 'deny') return 'deny';
  return 'ask';
}

/**
 * The answer to a permission check (navigator.permissions.query and the
 * checks Chromium makes before using a feature). Denied features say so; a
 * site's saved "Block" says so; everything else keeps Electron's default
 * answer (granted), so prompts, media and Copy buttons work as before.
 */
function permissionCheckDecision(permission, { incognito = false, saved } = {}) {
  if (DENIED_CHECKS.has(permission)) return false;
  if (PROMPTABLE.has(permission)) {
    if (incognito && permission === 'notifications') return false;
    return saved !== 'deny';
  }
  return true;
}

// ---------- third-party cookies ----------

function normalHost(hostname) {
  return String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
}

/**
 * The site (registrable domain) of a host: mail.google.com -> google.com.
 * Private suffixes count, so alice.github.io and bob.github.io are two
 * sites; an IP, localhost or a bare suffix is its own site.
 */
function siteOf(hostname) {
  const host = normalHost(hostname);
  if (!host) return '';
  const info = parse(host, { allowPrivateDomains: true });
  return (info && !info.isIp && info.domain) || host;
}

/** The top-level page's URL for a webRequest details object ('' when unknown). */
function topUrlOf(details) {
  try {
    const frame = details && details.frame;
    const top = frame && frame.top;
    if (top && top.url) return String(top.url);
  } catch { /* frame gone */ }
  try {
    const wc = details && details.webContents;
    if (wc && !wc.isDestroyed()) return String(wc.getURL() || '');
  } catch { /* closing */ }
  return '';
}

/**
 * True when a request is third-party: a subresource, frame, fetch or
 * WebSocket of another site than the top-level page. Top-level navigations
 * are never third-party (sign-in redirects through another site keep their
 * cookies). Requests whose page is unknown (a service worker's, say) are not
 * counted. Internal pages (biclutch://) never need any site's cookies.
 */
function isThirdPartyRequest({ url, resourceType, topUrl }) {
  if (resourceType === 'mainFrame') return false;
  let req;
  let top;
  try {
    req = new URL(url);
    top = new URL(topUrl);
  } catch {
    return false;
  }
  if (!/^(https?|wss?):$/.test(req.protocol)) return false;
  if (top.protocol === 'biclutch:') return true;
  if (!/^https?:$/.test(top.protocol)) return false;
  return siteOf(req.hostname) !== siteOf(top.hostname);
}

/** `headers` without `name` (any letter case): { headers, removed }. */
function withoutHeader(headers, name) {
  const out = {};
  let removed = false;
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers || {})) {
    if (k.toLowerCase() === lower) removed = true;
    else out[k] = v;
  }
  return { headers: out, removed };
}

const COOKIE_FILTER = { urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] };

/**
 * Turns third-party cookie stripping on ('block') or off for a session: the
 * Cookie header leaves third-party requests and Set-Cookie leaves their
 * responses. These two webRequest hooks belong to this filter (Electron keeps
 * one listener per event and session; the ad blocker uses onBeforeRequest).
 * Takes effect for the next request. Cookies a third-party frame reads or
 * writes with document.cookie never pass through webRequest: main.js also
 * starts Chromium with test-third-party-cookie-phaseout when the setting was
 * 'block' at launch, which covers those too. Returns true when stripping is on.
 */
function applyThirdPartyCookies(ses, mode) {
  const wr = ses && ses.webRequest;
  if (!wr) return false;
  if (mode !== 'block') {
    wr.onBeforeSendHeaders(null);
    wr.onHeadersReceived(null);
    return false;
  }
  wr.onBeforeSendHeaders(COOKIE_FILTER, (details, callback) => {
    try {
      if (!isThirdPartyRequest({ url: details.url, resourceType: details.resourceType, topUrl: topUrlOf(details) })) return callback({});
      const { headers, removed } = withoutHeader(details.requestHeaders, 'cookie');
      return callback(removed ? { requestHeaders: headers } : {});
    } catch {
      return callback({});
    }
  });
  wr.onHeadersReceived(COOKIE_FILTER, (details, callback) => {
    try {
      if (!isThirdPartyRequest({ url: details.url, resourceType: details.resourceType, topUrl: topUrlOf(details) })) return callback({});
      const { headers, removed } = withoutHeader(details.responseHeaders, 'set-cookie');
      return callback(removed ? { responseHeaders: headers } : {});
    } catch {
      return callback({});
    }
  });
  return true;
}

/**
 * The third-party cookie mode in a settings.json read before the app is
 * ready ('allow' when the file is missing or unreadable). main.js uses it to
 * decide on the Chromium switch, which only works at launch.
 */
function launchCookieMode(readFile, file) {
  try {
    const raw = JSON.parse(readFile(file, 'utf8'));
    return privacyOf(raw).thirdPartyCookies;
  } catch {
    return 'allow';
  }
}

// ---------- update check (opt-in) ----------

const RELEASES_REPO = 'Dhiva-Labs/Biclutch';
const RELEASES_API = `https://api.github.com/repos/${RELEASES_REPO}/releases/latest`;
const RELEASE_PAGE = `https://github.com/${RELEASES_REPO}/releases/tag/`;
const UPDATE_EVERY_MS = 24 * 60 * 60 * 1000;
// How often the timer looks whether a day has passed (a check needs both).
const UPDATE_POLL_MS = 6 * 60 * 60 * 1000;
const UPDATE_FIRST_DELAY_MS = 30 * 1000;

/** [major, minor, patch] of "1.2.3" or "v1.2.3"; null for anything else (pre-releases included). */
function parseVersion(text) {
  const m = /^v?(\d{1,6})\.(\d{1,6})\.(\d{1,6})$/.exec(String(text || '').trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** > 0 when `a` is newer than `b`, 0 when equal or either is not a version. */
function compareVersions(a, b) {
  const x = parseVersion(a);
  const y = parseVersion(b);
  if (!x || !y) return 0;
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
}

/**
 * { version, url } from a GitHub "latest release" reply, or null. The link
 * is built here from the checked tag, never taken from the reply.
 */
function parseRelease(json) {
  if (!json || typeof json !== 'object' || json.draft || json.prerelease) return null;
  const v = parseVersion(json.tag_name);
  if (!v) return null;
  const version = v.join('.');
  return { version, url: RELEASE_PAGE + encodeURIComponent(`v${version}`) };
}

/**
 * The opt-in update check. It does nothing unless enabled() is true: no
 * timer callback, no request. When on, it asks fetchJson(url) at most once
 * per UPDATE_EVERY_MS and remembers the answer in `store` ({ checkedAt,
 * latest, url, error }). It never downloads or installs anything; the
 * Settings page shows "Biclutch X is available" with a link.
 *
 * fetchJson must send nothing but the request itself (main.js uses an
 * in-memory session with no cookies).
 */
class UpdateChecker {
  constructor({ enabled, fetchJson, store, currentVersion, productName = 'Biclutch', now = Date.now, url = RELEASES_API, onAvailable = null }) {
    this.enabled = enabled;
    this.fetchJson = fetchJson;
    this.store = store;
    this.currentVersion = currentVersion;
    this.productName = productName;
    this.now = now;
    this.url = url;
    this.onAvailable = onAvailable;
    this._inflight = null;
    this._timers = [];
  }

  _on() {
    try { return this.enabled() === true; } catch { return false; }
  }

  /** What Settings shows. Nothing but { enabled: false } when the check is off. */
  status() {
    if (!this._on()) return { enabled: false };
    const st = this.store.get() || {};
    const available = !!st.latest && compareVersions(st.latest, this.currentVersion) > 0;
    return {
      enabled: true,
      checkedAt: Number(st.checkedAt) || 0,
      current: this.currentVersion,
      latest: st.latest || '',
      available,
      url: available ? st.url || '' : '',
      text: available ? `${this.productName} ${st.latest} is available` : '',
      error: st.error || '',
    };
  }

  /**
   * Checks when on and a day has passed since the last check (or `force`).
   * Resolves { checked, reason?, status }; never rejects.
   */
  checkIfDue({ force = false } = {}) {
    if (!this._on()) return Promise.resolve({ checked: false, reason: 'off', status: this.status() });
    if (this._inflight) return this._inflight;
    const st = this.store.get() || {};
    const last = Number(st.checkedAt) || 0;
    const t = this.now();
    if (!force && last && t - last < UPDATE_EVERY_MS && t >= last) {
      return Promise.resolve({ checked: false, reason: 'recent', status: this.status() });
    }
    this._inflight = (async () => {
      const before = this.status();
      try {
        const rel = parseRelease(await this.fetchJson(this.url));
        if (!rel) throw new Error('No release found.');
        this.store.set({ checkedAt: this.now(), latest: rel.version, url: rel.url, error: '' });
      } catch (err) {
        // A failed check also waits a day: no retry loop against GitHub.
        this.store.set({ checkedAt: this.now(), error: `Couldn't check for updates${err && err.message ? `: ${String(err.message).slice(0, 120)}` : ''}` });
      }
      const status = this.status();
      if (status.available && status.latest !== before.latest && typeof this.onAvailable === 'function') {
        try { this.onAvailable(status); } catch { /* the window is closing */ }
      }
      return { checked: true, status };
    })().finally(() => { this._inflight = null; });
    return this._inflight;
  }

  /** Starts the timers. Their callbacks return at once while the check is off. */
  start({ setTimeoutImpl = setTimeout, setIntervalImpl = setInterval } = {}) {
    this.stop();
    const tick = () => { this.checkIfDue().catch(() => { }); };
    const a = setTimeoutImpl(tick, UPDATE_FIRST_DELAY_MS);
    const b = setIntervalImpl(tick, UPDATE_POLL_MS);
    for (const timer of [a, b]) if (timer && typeof timer.unref === 'function') timer.unref();
    this._timers = [a, b];
    return this;
  }

  stop() {
    for (const timer of this._timers) { clearTimeout(timer); clearInterval(timer); }
    this._timers = [];
  }
}

module.exports = {
  PRIVACY_VALUES,
  cleanPrivacyPatch,
  privacyOf,
  webrtcPolicy,
  AUTO_ALLOW,
  PROMPTABLE,
  DENIED_CHECKS,
  permissionRequestDecision,
  permissionCheckDecision,
  siteOf,
  topUrlOf,
  isThirdPartyRequest,
  withoutHeader,
  applyThirdPartyCookies,
  launchCookieMode,
  RELEASES_API,
  RELEASE_PAGE,
  UPDATE_EVERY_MS,
  parseVersion,
  compareVersions,
  parseRelease,
  UpdateChecker,
};
