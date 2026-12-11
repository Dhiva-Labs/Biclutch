'use strict';

// Per-site reset: cookies for the whole registrable domain (youtube.com also
// covers m.youtube.com, music.youtube.com, ...) plus all of the current
// origin's storage. Used by the shield panel's "Clear cookies & site data".
// The storage clear names no storage types: Electron then clears every kind
// the origin has, including ones a list can't name (origin-private files,
// extra storage buckets from navigator.storageBuckets), so no copy of a
// tracking ID is left to bring the others back.

const { parse } = require('tldts-experimental');

/** @returns {Promise<string|null>} the cleared site, or null if `url` is not a web page */
async function clearSiteData(ses, url) {
  let u;
  try { u = new URL(url); } catch { return null; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  const site = parse(u.hostname).domain || u.hostname;

  // cookies.get({ domain }) only returns cookies that would be *sent to* that
  // domain, missing subdomain cookies (www.youtube.com), so filter ourselves.
  const cookies = (await ses.cookies.get({})).filter((c) => {
    const d = c.domain.replace(/^\./, '');
    return d === site || d.endsWith('.' + site);
  });
  await Promise.all(cookies.map((c) => {
    const host = c.domain.replace(/^\./, '');
    return ses.cookies.remove(`${c.secure ? 'https' : 'http'}://${host}${c.path || '/'}`, c.name).catch(() => { });
  }));
  await ses.clearStorageData({ origin: u.origin });
  return site;
}

module.exports = { clearSiteData };
