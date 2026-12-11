'use strict';

// Privacy and security decisions that need no Electron, so they are unit
// tested (test/hardening.test.js, test/r3-privacy.test.js): what a page
// learns when it checks or asks for a permission, which cookies "Block
// third-party cookies" strips, the WebRTC policy, spellcheck, the privacy
// settings' allowed values, and the opt-in update check. main.js, tabs.js,
// windows.js and ipc.js wire them in.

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
  // Opt-in: spellcheck. Chromium downloads its dictionaries from Google, so
  // it is off until the person turns it on (read with spellcheckOf).
  spellcheck: [true, false],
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

/**
 * True when the person turned spellcheck on (settings.privacy.spellcheck).
 * Off when missing or not exactly true. Kept out of privacyOf so its shape
 * stays as it was.
 */
function spellcheckOf(settings) {
  const p = settings && settings.privacy;
  return !!(p && p.spellcheck === true);
}

/** spellcheckOf a settings.json read before the app is ready (off when unreadable). */
function launchSpellcheck(readFile, file) {
  try {
    return spellcheckOf(JSON.parse(readFile(file, 'utf8')));
  } catch {
    return false;
  }
}

/**
 * Spellcheck for a session. Off: no dictionary language at all, which is
 * what stops Chromium from downloading a Hunspell dictionary from Google's
 * servers (turning the checker off alone does not). On: the languages in
 * `wanted` that Chromium has a dictionary for, else en-US; Chromium then
 * downloads those dictionaries. Never throws (macOS uses its own checker).
 * Returns whether spellcheck is on.
 */
function applySpellcheck(ses, on, wanted = []) {
  if (!ses) return false;
  try {
    if (!on) {
      if (typeof ses.setSpellCheckerLanguages === 'function') ses.setSpellCheckerLanguages([]);
      if (typeof ses.setSpellCheckerEnabled === 'function') ses.setSpellCheckerEnabled(false);
      return false;
    }
    const available = Array.isArray(ses.availableSpellCheckerLanguages) ? ses.availableSpellCheckerLanguages : [];
    const langs = [...new Set((Array.isArray(wanted) ? wanted : []).filter((l) => available.includes(l)))];
    if (typeof ses.setSpellCheckerEnabled === 'function') ses.setSpellCheckerEnabled(true);
    if (typeof ses.setSpellCheckerLanguages === 'function') ses.setSpellCheckerLanguages(langs.length ? langs : ['en-US']);
    return true;
  } catch {
    return false;
  }
}

/** The webContents WebRTC IP handling policy for these settings. */
function webrtcPolicy(settings) {
  // Only the default route's public address may appear in ICE candidates:
  // no host candidates with LAN, VPN or container addresses. Calls through
  // STUN and TURN servers work as before.
  return privacyOf(settings).webrtc === 'default' ? 'default' : 'default_public_interface_only';
}

// ---------- permissions ----------

// Granted without asking (same list as before this module existed). The
// window shows a notice for full screen and pointer lock (windows.js).
const AUTO_ALLOW = new Set(['fullscreen', 'pointerLock', 'clipboard-sanitized-write', 'mediaKeySystem']);
// Asked in a dialog; the answer is remembered per site in settings.sitePermissions.
const PROMPTABLE = new Set(['media', 'geolocation', 'notifications', 'midi', 'midiSysex']);
// Checks Chromium makes before giving a page the names and ids of cameras,
// microphones and speakers (enumerateDevices). They say granted only after
// the person allowed that site's camera/microphone, as in Chrome; until then
// a page sees blank entries. (navigator.permissions.query for camera and
// microphone then says "denied" rather than "prompt"; asking still works.)
const MEDIA_CHECKS = new Set(['media', 'speaker-selection']);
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

/** The settings.sitePermissions key a permission's answer is kept under. */
function savedKeyOf(permission) {
  return permission === 'speaker-selection' ? 'media' : permission;
}

/**
 * The answer that counts for a site: in a normal window its saved answer; in
 * a private window the answer given in that window (`sessionAnswer`), else
 * only a saved Block. A saved Allow never carries into a private window, so
 * it asks again and the site can't tell it is the same person.
 */
function rememberedAnswer({ incognito = false, saved, sessionAnswer } = {}) {
  const known = (v) => (v === 'allow' || v === 'deny' ? v : undefined);
  if (!incognito) return known(saved);
  return known(sessionAnswer) || (saved === 'deny' ? 'deny' : undefined);
}

/**
 * What to do with a permission request: 'allow', 'deny', or 'ask' (show the
 * dialog). `saved` is the site's remembered answer in the normal profile
 * ('allow' | 'deny' | undefined); `sessionAnswer` the answer given in this
 * private window.
 */
function permissionRequestDecision(permission, { incognito = false, saved, sessionAnswer } = {}) {
  if (AUTO_ALLOW.has(permission)) return 'allow';
  if (!PROMPTABLE.has(permission)) return 'deny';
  if (incognito && permission === 'notifications') return 'deny';
  const answer = rememberedAnswer({ incognito, saved, sessionAnswer });
  if (answer === 'allow') return 'allow';
  if (answer === 'deny') return 'deny';
  return 'ask';
}

/**
 * The answer to a permission check (navigator.permissions.query and the
 * checks Chromium makes before using a feature). Denied features say so;
 * camera, microphone and speaker names need an Allow (MEDIA_CHECKS); a
 * site's Block says so; everything else keeps Electron's default answer
 * (granted), so prompts and Copy buttons work as before.
 */
function permissionCheckDecision(permission, { incognito = false, saved, sessionAnswer } = {}) {
  if (DENIED_CHECKS.has(permission)) return false;
  const answer = rememberedAnswer({ incognito, saved, sessionAnswer });
  if (MEDIA_CHECKS.has(permission)) return answer === 'allow';
  if (PROMPTABLE.has(permission)) {
    if (incognito && permission === 'notifications') return false;
    return answer !== 'deny';
  }
  return true;
}

/** The origin of a URL ('' for anything without one). */
function originOf(url) {
  try {
    const o = new URL(String(url || '')).origin;
    return o && o !== 'null' ? o : '';
  } catch {
    return '';
  }
}

/**
 * The check and request handlers main.js installs on a session.
 * - savedPermission(origin, key): the normal profile's remembered answer.
 * - savePermission(origin, key, 'allow' | 'deny'): remembers one (normal
 *   windows only).
 * - ask(origin, permission, wc): shows the dialog; resolves true for Allow.
 * - onAllowed(wc, permission, origin): told when full screen or pointer
 *   lock is granted, so the window can show its notice.
 * A private session keeps its own answers in memory, for as long as the
 * session lives, and never saves them. A failed dialog is a no.
 */
function createPermissionHandlers({ incognito = false, savedPermission, savePermission, ask, onAllowed } = {}) {
  const answers = new Map(); // private sessions: `${origin} ${key}` -> 'allow' | 'deny'
  const lookup = (origin, permission) => {
    if (!origin) return {};
    const key = savedKeyOf(permission);
    let saved;
    try { saved = typeof savedPermission === 'function' ? savedPermission(origin, key) : undefined; } catch { saved = undefined; }
    return { saved, sessionAnswer: incognito ? answers.get(`${origin} ${key}`) : undefined };
  };
  const check = (wc, permission, requestingOrigin) => {
    try {
      return permissionCheckDecision(permission, { incognito, ...lookup(originOf(requestingOrigin), permission) });
    } catch {
      return false;
    }
  };
  const request = (wc, permission, callback, details) => {
    let origin = '';
    try { origin = originOf((details && details.requestingUrl) || (wc && typeof wc.getURL === 'function' ? wc.getURL() : '')); } catch { origin = ''; }
    const decision = permissionRequestDecision(permission, { incognito, ...lookup(origin, permission) });
    if (decision === 'allow') {
      if (AUTO_ALLOW.has(permission) && typeof onAllowed === 'function') {
        try { onAllowed(wc, permission, origin); } catch { /* the window is closing */ }
      }
      return callback(true);
    }
    if (decision === 'deny') return callback(false);
    Promise.resolve()
      .then(() => (typeof ask === 'function' ? ask(origin, permission, wc) : false))
      .then((answer) => {
        const allow = answer === true;
        if (origin) {
          const value = allow ? 'allow' : 'deny';
          const key = savedKeyOf(permission);
          if (incognito) answers.set(`${origin} ${key}`, value);
          else if (typeof savePermission === 'function') {
            try { savePermission(origin, key, value); } catch { /* still answer the page */ }
          }
        }
        callback(allow);
      })
      .catch(() => callback(false));
    return undefined;
  };
  return { check, request };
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
 * counted. Internal pages (biclutch://) and local files, the toolbar
 * included, never need any site's cookies.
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
  // Internal pages and the toolbar (a file: page) never need any site's cookies.
  if (top.protocol === 'biclutch:' || top.protocol === 'file:') return true;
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
  spellcheckOf,
  launchSpellcheck,
  applySpellcheck,
  webrtcPolicy,
  AUTO_ALLOW,
  PROMPTABLE,
  MEDIA_CHECKS,
  DENIED_CHECKS,
  savedKeyOf,
  permissionRequestDecision,
  permissionCheckDecision,
  createPermissionHandlers,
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
