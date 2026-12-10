'use strict';

// What agents may touch. Pure functions, no Electron, so they are unit-tested
// directly and shared by the bridge (access checks) and the tools (refusals).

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

module.exports = {
  normalizeHost,
  normalizeHosts,
  hostBlocked,
  checkAgentUrl,
  isSensitiveField,
  SENSITIVE_FIELD_MESSAGE,
  SENSITIVE_AUTOCOMPLETE,
};
