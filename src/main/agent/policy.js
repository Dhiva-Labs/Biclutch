'use strict';

// What agents may touch. Pure functions, no Electron, so they are unit-tested
// directly and shared by the bridge (access checks) and the tools (refusals).

const path = require('path');

const MAX_BLOCKED_HOSTS = 200;
const HOST_RE = /^[a-z0-9-]+(\.[a-z0-9-]+)*$/;

// autocomplete tokens whose fields agents must neither read nor fill.
const SENSITIVE_AUTOCOMPLETE = new Set(['one-time-code', 'current-password', 'new-password']);

function normalizeHost(value) {
  return String(value || '').trim().toLowerCase()
    .replace(/^[a-z]+:\/\//, '') // tolerate a pasted URL
    .replace(/[/?#:].*$/, '')
    .replace(/^\*\./, '')
    .replace(/^\.+|\.+$/g, '');
}

/** Clean a user-supplied blocked-hosts list: valid, unique, bounded. */
function normalizeHosts(list) {
  const out = [];
  for (const item of Array.isArray(list) ? list : []) {
    const host = normalizeHost(item);
    if (host && HOST_RE.test(host) && !out.includes(host)) out.push(host);
    if (out.length >= MAX_BLOCKED_HOSTS) break;
  }
  return out;
}

/** True when `host` is a blocked host or a subdomain of one. */
function hostBlocked(host, blockedHosts) {
  const h = normalizeHost(host);
  if (!h) return false;
  return (blockedHosts || []).some((entry) => {
    const b = normalizeHost(entry);
    return b && (h === b || h.endsWith('.' + b));
  });
}

/**
 * Can an agent act on (or navigate to) this URL?
 * Only plain http(s) pages, never with credentials in the URL, never a
 * blocked host. Returns { ok: true, url } or { ok: false, reason }.
 */
function checkAgentUrl(url, blockedHosts) {
  let u;
  try { u = new URL(String(url || '')); } catch { return { ok: false, reason: 'That is not a valid URL.' }; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    return { ok: false, reason: 'Agents can only use http and https pages.' };
  }
  if (u.username || u.password) {
    return { ok: false, reason: 'URLs with a user name or password in them are not allowed.' };
  }
  if (hostBlocked(u.hostname, blockedHosts)) {
    return { ok: false, reason: `Agents are blocked on ${u.hostname} in Settings.` };
  }
  return { ok: true, url: u.href };
}

/**
 * Password, one-time-code and payment-card fields belong to the person:
 * agents never see their values and never type into them.
 *
 * `field` is { tag, type, autocomplete } plus, when the caller knows them:
 * - name, id, label, placeholder: the name attribute (or accessible name),
 *   id, label text and placeholder, matched against words such as CVC,
 *   card number, expiry, OTP, verification code, password and PIN;
 * - textSecurity: the computed -webkit-text-security (CSS-masked inputs);
 * - maxLength, and group: the same description of the other inputs in the
 *   field's container, for segmented codes typed one character per box.
 *
 * page-driver.js runs this function inside the page from its source, so it
 * may use nothing from this module except SENSITIVE_AUTOCOMPLETE.
 */
function isSensitiveField(field) {
  const { tag, type, autocomplete, textSecurity, group } = field || {};
  const tagName = String(tag || '').toLowerCase();
  const inputType = String(type || '').toLowerCase();
  if (tagName === 'input' && inputType === 'password') return true;
  for (const token of String(autocomplete || '').toLowerCase().split(/\s+/)) {
    if (!token) continue;
    if (token.startsWith('cc-') || SENSITIVE_AUTOCOMPLETE.has(token)) return true;
  }
  // Shown as dots with CSS instead of type=password.
  const masked = String(textSecurity || '').trim().toLowerCase();
  if (masked && masked !== 'none') return true;
  // The hints below only count on fields that hold typed text.
  const textEntry = tagName === 'textarea' || tagName === 'select'
    || (tagName === 'input' && ['', 'text', 'search', 'tel', 'number', 'password', 'month'].includes(inputType));
  if (!textEntry) return false;
  const words = ' ' + [field.name, field.id, field.label, field.placeholder]
    .map((s) => String(s == null ? '' : s)).join(' ')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/([a-zA-Z])(\d)/g, '$1 $2')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ') + ' ';
  const hints = [
    /\b(cvc|cvv|cvn|csc|ccv)\b/, // card security code
    /\b(credit |debit )?(card|cc) ?(number|num|no|nr)\b/,
    /\b(card|security|verification|sms|auth|authentication|login|2fa|mfa) ?code\b/,
    /\bcc ?(exp|month|year|mm|yy|yyyy)\b/,
    /\bexp(iry|iration|ires)?\b/, // card expiry: exp_month, expMonth, Expiry date
    /\bmm ?yy(yy)?\b/, // "MM / YY"
    /\b(otp|totp|passcode|one ?time ?(code|pass(word|code)?|pin))\b/,
    /\b(password|passwd|passphrase|pwd)\b/,
    /\bpin\b(?! ?code)/, // a PIN, but not an Indian "PIN code" (postal code)
  ];
  if (hints.some((re) => re.test(words))) return true;
  // Segmented code entry: one input per character. Four or more such boxes
  // side by side are a code, and so is any box whose neighbour is sensitive.
  const box = (f) => !!f && String(f.tag || '').toLowerCase() === 'input' && Number(f.maxLength) === 1;
  if (box(field) && Array.isArray(group)) {
    const boxes = group.filter((f) => f !== field && box(f));
    if (boxes.length >= 3) return true;
    if (boxes.some((f) => isSensitiveField({ ...f, group: null }))) return true;
  }
  return false;
}

const SENSITIVE_FIELD_MESSAGE = 'Password and payment fields are for the person. Ask them to fill it in.';

// ---------- files agents may upload (upload_file) ----------

const MAX_UPLOAD_BYTES = 100 * 1024 * 1024;

// Under the home folder: keys, credentials, keyrings and keychains. Each entry
// covers everything below it; a file entry (.netrc) covers just that file.
const SECRET_HOME_PATHS = [
  ['.ssh', 'SSH keys'],
  ['.gnupg', 'GnuPG keys'],
  ['.aws', 'AWS credentials'],
  ['.azure', 'Azure credentials'],
  ['.config/gcloud', 'Google Cloud credentials'],
  ['.kube', 'Kubernetes credentials'],
  ['.docker', 'Docker credentials'],
  ['.netrc', 'saved passwords'],
  ['_netrc', 'saved passwords'],
  ['.pgpass', 'database passwords'],
  ['.git-credentials', 'Git passwords'],
  ['.password-store', 'a password store'],
  ['.local/share/keyrings', 'the keyring'],
  ['.local/share/kwalletd', 'the keyring'],
  ['.kde/share/apps/kwallet', 'the keyring'],
  ['.kde4/share/apps/kwallet', 'the keyring'],
  ['Library/Keychains', 'the keychain'],
  ['AppData/Roaming/Microsoft/Credentials', 'Windows credentials'],
  ['AppData/Local/Microsoft/Credentials', 'Windows credentials'],
  ['AppData/Roaming/Microsoft/Protect', 'Windows credential keys'],
  ['AppData/Roaming/Microsoft/Vault', 'Windows credentials'],
  ['AppData/Local/Microsoft/Vault', 'Windows credentials'],
];

// Other browsers' profiles (their cookies, saved passwords and history), on
// Linux (also snap and Flatpak), macOS and Windows.
const BROWSER_HOME_PATHS = [
  '.config/google-chrome', '.config/google-chrome-beta', '.config/google-chrome-unstable', '.config/chromium',
  '.config/BraveSoftware', '.config/microsoft-edge', '.config/microsoft-edge-beta', '.config/microsoft-edge-dev',
  '.config/vivaldi', '.config/vivaldi-snapshot', '.config/opera', '.config/opera-beta', '.config/opera-developer',
  '.mozilla', '.librewolf', '.waterfox',
  'snap/chromium', 'snap/firefox', 'snap/brave', 'snap/opera',
  '.var/app/com.google.Chrome', '.var/app/org.chromium.Chromium', '.var/app/com.brave.Browser',
  '.var/app/com.microsoft.Edge', '.var/app/org.mozilla.firefox', '.var/app/com.vivaldi.Vivaldi', '.var/app/com.opera.Opera',
  'Library/Application Support/Google', 'Library/Application Support/Chromium', 'Library/Application Support/BraveSoftware',
  'Library/Application Support/Microsoft Edge', 'Library/Application Support/Microsoft Edge Beta',
  'Library/Application Support/Microsoft Edge Dev', 'Library/Application Support/Microsoft Edge Canary',
  'Library/Application Support/Firefox', 'Library/Application Support/Vivaldi',
  'Library/Application Support/com.operasoftware.Opera', 'Library/Application Support/com.operasoftware.OperaGX',
  'Library/Application Support/com.operasoftware.OperaNext',
  'Library/Safari', 'Library/Cookies',
  'AppData/Local/Google/Chrome', 'AppData/Local/Google/Chrome Beta', 'AppData/Local/Google/Chrome Dev',
  'AppData/Local/Google/Chrome SxS', 'AppData/Local/Chromium', 'AppData/Local/BraveSoftware',
  'AppData/Local/Microsoft/Edge', 'AppData/Local/Microsoft/Edge Beta', 'AppData/Local/Microsoft/Edge Dev',
  'AppData/Local/Microsoft/Edge SxS',
  'AppData/Roaming/Mozilla', 'AppData/Local/Mozilla', 'AppData/Local/Vivaldi', 'AppData/Roaming/Opera Software',
  'AppData/Local/Opera Software',
];

// Outside the home folder.
const SECRET_SYSTEM_PATHS = {
  darwin: [['/Library/Keychains', 'the keychain']],
  linux: [],
  win32: [],
};

function pathApi(platform) {
  return platform === 'win32' ? path.win32 : path.posix;
}

/** True when `child` is `parent` or inside it (both absolute, same platform rules). */
function within(child, parent, platform) {
  if (!child || !parent) return false;
  const api = pathApi(platform);
  const fold = platform === 'win32' || platform === 'darwin' ? (s) => s.toLowerCase() : (s) => s;
  const rel = api.relative(fold(api.resolve(parent)), fold(api.resolve(child)));
  // "..id_rsa" is a name inside the parent; only ".." itself or "../" leaves it.
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${api.sep}`) && !api.isAbsolute(rel));
}

/** A Windows network (\\server\share) or device (\\?\, \\.\) path. */
function isWindowsNetworkPath(file) {
  return /^[\\/]{2}/.test(String(file || ''));
}

/** `.env`, `.env.local`, `.env.production` and so on, in any folder. */
function isEnvFile(name) {
  return /^\.env(\..*)?$/i.test(String(name || ''));
}

/**
 * May an agent upload the file at `realPath` (already resolved with
 * fs.realpath, so symlinks cannot hide where it lives)? Returns { ok: true }
 * or { ok: false, reason }.
 *
 * options:
 * - home: the person's home folder, and profileDir: Biclutch's own profile
 *   folder (app.getPath('userData')), both resolved with fs.realpath too;
 * - realpath: (dir) => the folder's real path, or null when it does not
 *   exist. Each refused folder is checked as written and as resolved, so a
 *   ~/.ssh that is itself a symlink (dotfile managers make these) still
 *   covers the files it points to. Without it, only the written form counts;
 * - linked: (dir) => the real paths of the symlinks directly inside the
 *   folder ([] when none), so ~/.aws/credentials linked to a dotfiles folder
 *   covers that file too, whichever name the agent gives;
 * - stat: what fs.stat says about realPath ({ isFile(), size } or
 *   { isFile: boolean, size }); without it, the type and size are not checked;
 * - name: the file name the agent gave, when that was a symlink (".env" is
 *   refused whatever it points to);
 * - platform: 'linux' | 'darwin' | 'win32' (default process.platform), which
 *   picks the path rules: Windows and macOS compare without case, and
 *   Windows network and device paths (\\server\share, \\?\) are refused, as
 *   one can lead back to this computer's own folders under another name.
 */
function checkUploadPath(realPath, options = {}) {
  const { home = '', profileDir = '', stat = null, name = '' } = options || {};
  const platform = options.platform || process.platform;
  const resolve = typeof options.realpath === 'function' ? options.realpath : null;
  const linked = typeof options.linked === 'function' ? options.linked : null;
  const api = pathApi(platform);
  const file = String(realPath || '');
  if (!file || !api.isAbsolute(file)) return { ok: false, reason: 'Give the file\'s full path.' };
  const shown = file;
  if (platform === 'win32' && isWindowsNetworkPath(file)) {
    return { ok: false, reason: `Biclutch never uploads files through a network or device path; give a path on a drive: ${shown}` };
  }
  // A refused folder as written, where it really is, and where the symlinks in it lead.
  const inside = (dir) => {
    if (within(file, dir, platform)) return true;
    let real = null;
    try { real = resolve ? resolve(dir) : null; } catch { real = null; }
    if (typeof real === 'string' && real !== '' && real !== dir && within(file, real, platform)) return true;
    let links = [];
    try { links = linked ? linked(dir) : []; } catch { links = []; }
    return Array.isArray(links) && links.some((target) => typeof target === 'string' && target !== '' && within(file, target, platform));
  };
  const base = api.basename(file);
  if (isEnvFile(base) || isEnvFile(name)) {
    return { ok: false, reason: `Biclutch never uploads .env files (they hold passwords and keys): ${shown}` };
  }
  if (profileDir && inside(profileDir)) {
    return { ok: false, reason: `Biclutch never uploads files from its own profile folder: ${shown}` };
  }
  if (home) {
    for (const [rel, what] of SECRET_HOME_PATHS) {
      if (inside(api.join(home, ...rel.split('/')))) {
        return { ok: false, reason: `Biclutch never uploads files from ~/${rel} (${what}): ${shown}` };
      }
    }
    for (const rel of BROWSER_HOME_PATHS) {
      if (inside(api.join(home, ...rel.split('/')))) {
        return { ok: false, reason: `Biclutch never uploads files from another browser's profile (~/${rel}): ${shown}` };
      }
    }
  }
  for (const [dir, what] of SECRET_SYSTEM_PATHS[platform] || []) {
    if (inside(dir)) return { ok: false, reason: `Biclutch never uploads files from ${dir} (${what}): ${shown}` };
  }
  if (stat) {
    const regular = typeof stat.isFile === 'function' ? stat.isFile() : stat.isFile === true;
    if (!regular) return { ok: false, reason: `Only ordinary files can be uploaded, and this is not one: ${shown}` };
    const size = Number(stat.size);
    if (!Number.isFinite(size) || size < 0) return { ok: false, reason: `The size of this file could not be read: ${shown}` };
    if (size > MAX_UPLOAD_BYTES) {
      return { ok: false, reason: `This file is larger than ${MAX_UPLOAD_BYTES / (1024 * 1024)} MB, the most an agent may upload: ${shown}` };
    }
  }
  return { ok: true };
}

module.exports = {
  normalizeHost,
  normalizeHosts,
  hostBlocked,
  checkAgentUrl,
  isSensitiveField,
  checkUploadPath,
  isEnvFile,
  MAX_UPLOAD_BYTES,
  SENSITIVE_FIELD_MESSAGE,
  SENSITIVE_AUTOCOMPLETE,
};
