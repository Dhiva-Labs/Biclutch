'use strict';

// Security and privacy hardening (src/main/hardening.js, src/main/downloads.js):
// permission decisions, third-party cookie stripping, privacy settings
// validation, the opt-in update check, and the approval agent-caused
// downloads wait for. Everything runs without Electron, on test doubles.

const { test, describe } = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('events');
const fs = require('fs');
const os = require('os');
const path = require('path');
const h = require('../src/main/hardening');
const { JsonStore, SETTINGS_DEFAULTS } = require('../src/main/state');
const {
  DownloadManager, isDangerousFile, formatSize, sourceOrigin, zoneUrl, dedupePath, PENDING_SUFFIX, PERSON_MARK_MS,
} = require('../src/main/downloads');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'biclutch-hardening-'));
const tick = () => new Promise((r) => setImmediate(r));

async function until(fn, ms = 2000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = fn();
    if (value) return value;
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 5));
  }
}

// ---------------------------------------------------------------------------
// permissions
// ---------------------------------------------------------------------------

describe('permission decisions', () => {
  test('sensors, idle detection, devices, window management and local fonts are refused when asked', () => {
    for (const p of ['sensors', 'idle-detection', 'window-management', 'local-fonts', 'hid', 'serial', 'usb', 'bluetooth',
      'clipboard-read', 'storage-access', 'display-capture', 'keyboardLock', 'unknown', 'openExternal']) {
      assert.equal(h.permissionRequestDecision(p), 'deny', p);
    }
  });

  test('checks for those features say denied, whatever was saved', () => {
    for (const p of ['sensors', 'accelerometer', 'gyroscope', 'magnetometer', 'idle-detection', 'window-management',
      'window-placement', 'local-fonts', 'hid', 'serial', 'usb', 'bluetooth', 'nfc', 'clipboard-read',
      'deprecated-sync-clipboard-read']) {
      assert.equal(h.permissionCheckDecision(p), false, p);
      assert.equal(h.permissionCheckDecision(p, { saved: 'allow' }), false, `${p} saved allow`);
    }
  });

  test('fullscreen, pointer lock, clipboard writes and DRM keep working without a prompt', () => {
    for (const p of ['fullscreen', 'pointerLock', 'clipboard-sanitized-write', 'mediaKeySystem']) {
      assert.equal(h.permissionRequestDecision(p), 'allow', p);
      assert.equal(h.permissionCheckDecision(p), true, p);
    }
  });

  test('camera, location, notifications and MIDI ask, and follow the saved answer', () => {
    for (const p of ['media', 'geolocation', 'notifications', 'midi', 'midiSysex']) {
      assert.equal(h.permissionRequestDecision(p), 'ask', p);
      assert.equal(h.permissionRequestDecision(p, { saved: 'allow' }), 'allow', p);
      assert.equal(h.permissionRequestDecision(p, { saved: 'deny' }), 'deny', p);
      // A check before asking keeps Electron's answer, so sites still ask; camera and microphone say granted only after an Allow (device names stay hidden).
      assert.equal(h.permissionCheckDecision(p), p !== 'media', p);
      assert.equal(h.permissionCheckDecision(p, { saved: 'deny' }), false, `${p} saved deny`);
    }
    assert.equal(h.permissionCheckDecision('media', { saved: 'allow' }), true);
  });

  test('private windows never show notifications', () => {
    assert.equal(h.permissionRequestDecision('notifications', { incognito: true, saved: 'allow' }), 'deny');
    assert.equal(h.permissionCheckDecision('notifications', { incognito: true }), false);
    assert.equal(h.permissionRequestDecision('geolocation', { incognito: true }), 'ask');
  });

  test('other checks keep Electron\'s default answer', () => {
    for (const p of ['background-sync', 'screen-wake-lock', 'storage-access', 'top-level-storage-access', 'fileSystem', 'openExternal']) {
      assert.equal(h.permissionCheckDecision(p), true, p);
    }
  });
});

// ---------------------------------------------------------------------------
// privacy settings
// ---------------------------------------------------------------------------

describe('privacy settings', () => {
  test('defaults: third-party cookies allowed, WebRTC protected, no update check', () => {
    assert.deepEqual(SETTINGS_DEFAULTS.privacy, { thirdPartyCookies: 'allow', webrtc: 'protect', updateCheck: false });
    assert.deepEqual(h.privacyOf(SETTINGS_DEFAULTS), { thirdPartyCookies: 'allow', webrtc: 'protect', updateCheck: false });
    assert.deepEqual(h.privacyOf({}), { thirdPartyCookies: 'allow', webrtc: 'protect', updateCheck: false });
  });

  test('a page\'s patch keeps known keys with allowed values only', () => {
    assert.deepEqual(h.cleanPrivacyPatch({ thirdPartyCookies: 'block' }), { thirdPartyCookies: 'block' });
    assert.deepEqual(h.cleanPrivacyPatch({ webrtc: 'default', updateCheck: true }), { webrtc: 'default', updateCheck: true });
    assert.deepEqual(h.cleanPrivacyPatch({ thirdPartyCookies: 'block', webrtc: 'off', extra: 1 }), { thirdPartyCookies: 'block' });
    for (const bad of [null, undefined, 'block', [], { updateCheck: 'true' }, { updateCheck: 1 }, { thirdPartyCookies: 'BLOCK' },
      { webrtc: '' }, { __proto__: { thirdPartyCookies: 'block' } }]) {
      assert.equal(h.cleanPrivacyPatch(bad), null, JSON.stringify(bad));
    }
  });

  test('wrong values in settings.json fall back to the defaults', () => {
    assert.deepEqual(h.privacyOf({ privacy: { thirdPartyCookies: 'nope', webrtc: 42, updateCheck: 'yes' } }),
      { thirdPartyCookies: 'allow', webrtc: 'protect', updateCheck: false });
  });

  test('WebRTC policy: protect hides local addresses, default is Chromium\'s', () => {
    assert.equal(h.webrtcPolicy({}), 'default_public_interface_only');
    assert.equal(h.webrtcPolicy({ privacy: { webrtc: 'protect' } }), 'default_public_interface_only');
    assert.equal(h.webrtcPolicy({ privacy: { webrtc: 'default' } }), 'default');
  });

  test('the launch-time cookie mode is read from settings.json, allow when unreadable', () => {
    const file = path.join(tmpRoot, 'launch-settings.json');
    fs.writeFileSync(file, JSON.stringify({ privacy: { thirdPartyCookies: 'block' } }));
    assert.equal(h.launchCookieMode(fs.readFileSync, file), 'block');
    fs.writeFileSync(file, '{not json');
    assert.equal(h.launchCookieMode(fs.readFileSync, file), 'allow');
    assert.equal(h.launchCookieMode(fs.readFileSync, path.join(tmpRoot, 'missing.json')), 'allow');
  });
});

// ---------------------------------------------------------------------------
// third-party cookies
// ---------------------------------------------------------------------------

describe('third-party cookie stripping', () => {
  test('sites are registrable domains, counting private suffixes', () => {
    assert.equal(h.siteOf('mail.google.com'), 'google.com');
    assert.equal(h.siteOf('WWW.Example.co.uk.'), 'example.co.uk');
    assert.equal(h.siteOf('alice.github.io'), 'alice.github.io');
    assert.equal(h.siteOf('127.0.0.1'), '127.0.0.1');
    assert.equal(h.siteOf('localhost'), 'localhost');
    assert.equal(h.siteOf('[::1]'), '::1');
  });

  test('cross-site subresources, frames, fetches and WebSockets are third-party', () => {
    const top = 'https://news.example.com/article';
    const third = (url, resourceType = 'image') => h.isThirdPartyRequest({ url, resourceType, topUrl: top });
    assert.equal(third('https://tracker.example.net/pixel.gif'), true);
    assert.equal(third('https://ads.example.org/frame', 'subFrame'), true);
    assert.equal(third('https://api.other.example/data', 'xhr'), true);
    assert.equal(third('wss://live.other.example/socket', 'webSocket'), true);
    assert.equal(third('https://bob.github.io/x', 'script'), true);
    // Same site, other subdomain: first-party.
    assert.equal(third('https://static.example.com/app.js', 'script'), false);
    assert.equal(third('http://example.com/img.png'), false);
  });

  test('top-level navigations (sign-in redirects) and unknown pages are never stripped', () => {
    assert.equal(h.isThirdPartyRequest({ url: 'https://accounts.idp.example/login', resourceType: 'mainFrame', topUrl: 'https://app.example.com/' }), false);
    assert.equal(h.isThirdPartyRequest({ url: 'https://tracker.example.net/', resourceType: 'image', topUrl: '' }), false);
    assert.equal(h.isThirdPartyRequest({ url: 'https://tracker.example.net/', resourceType: 'image', topUrl: 'about:blank' }), false);
    assert.equal(h.isThirdPartyRequest({ url: 'data:text/plain,x', resourceType: 'image', topUrl: 'https://a.example/' }), false);
  });

  test('internal pages never send a site\'s cookies', () => {
    assert.equal(h.isThirdPartyRequest({ url: 'https://example.com/favicon.ico', resourceType: 'image', topUrl: 'biclutch://home/' }), true);
  });

  test('withoutHeader drops a header in any letter case', () => {
    const { headers, removed } = h.withoutHeader({ Cookie: 'a=1', 'User-Agent': 'x', cookie: 'b=2' }, 'cookie');
    assert.equal(removed, true);
    assert.deepEqual(headers, { 'User-Agent': 'x' });
    assert.deepEqual(h.withoutHeader({ Accept: '*/*' }, 'set-cookie'), { headers: { Accept: '*/*' }, removed: false });
  });

  function fakeSession() {
    const hooks = {};
    return {
      hooks,
      webRequest: {
        onBeforeSendHeaders(filter, fn) { hooks.send = fn === undefined ? filter : fn; hooks.sendFilter = fn === undefined ? null : filter; },
        onHeadersReceived(filter, fn) { hooks.recv = fn === undefined ? filter : fn; hooks.recvFilter = fn === undefined ? null : filter; },
      },
    };
  }
  const run = (fn, details) => new Promise((resolve) => fn(details, resolve));
  const frameDetails = (url, resourceType, top, headers) => ({ url, resourceType, frame: { top: { url: top } }, ...headers });

  test('block: Cookie leaves third-party requests and Set-Cookie leaves their responses', async () => {
    const ses = fakeSession();
    assert.equal(h.applyThirdPartyCookies(ses, 'block'), true);
    assert.deepEqual(ses.hooks.sendFilter.urls, ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*']);
    const top = 'http://localhost:8000/top';
    let out = await run(ses.hooks.send, frameDetails('http://127.0.0.1:8000/echo', 'xhr', top, { requestHeaders: { Cookie: 'tp=1', Accept: '*/*' } }));
    assert.deepEqual(out, { requestHeaders: { Accept: '*/*' } });
    out = await run(ses.hooks.recv, frameDetails('http://127.0.0.1:8000/frame', 'subFrame', top, { responseHeaders: { 'Set-Cookie': ['a=1'], 'Content-Type': ['text/html'] } }));
    assert.deepEqual(out, { responseHeaders: { 'Content-Type': ['text/html'] } });
    // First-party and top-level requests are left alone.
    out = await run(ses.hooks.send, frameDetails('http://localhost:8000/api', 'xhr', top, { requestHeaders: { Cookie: 'fp=1' } }));
    assert.deepEqual(out, {});
    out = await run(ses.hooks.recv, frameDetails('http://127.0.0.1:8000/login', 'mainFrame', top, { responseHeaders: { 'set-cookie': ['s=1'] } }));
    assert.deepEqual(out, {});
    // The page comes from webContents when the frame is gone.
    out = await run(ses.hooks.send, {
      url: 'http://127.0.0.1:8000/px', resourceType: 'image', frame: null,
      webContents: { isDestroyed: () => false, getURL: () => top }, requestHeaders: { cookie: 'tp=1' },
    });
    assert.deepEqual(out, { requestHeaders: {} });
    // A frame that throws when read counts as unknown: nothing is changed.
    const broken = { url: 'http://127.0.0.1:8000/px', resourceType: 'image', get frame() { throw new Error('gone'); }, requestHeaders: { cookie: 'x' } };
    assert.deepEqual(await run(ses.hooks.send, broken), {});
  });

  test('allow removes both hooks, so nothing is changed or slowed', () => {
    const ses = fakeSession();
    h.applyThirdPartyCookies(ses, 'block');
    assert.equal(typeof ses.hooks.send, 'function');
    assert.equal(h.applyThirdPartyCookies(ses, 'allow'), false);
    assert.equal(ses.hooks.send, null);
    assert.equal(ses.hooks.recv, null);
    assert.equal(h.applyThirdPartyCookies(null, 'block'), false);
  });
});

// ---------------------------------------------------------------------------
// update check
// ---------------------------------------------------------------------------

function memStore(initial = {}) {
  let data = { checkedAt: 0, latest: '', url: '', error: '', ...initial };
  return { get: () => data, set: (p) => { data = { ...data, ...p }; return data; } };
}

describe('opt-in update check', () => {
  test('versions and release replies', () => {
    assert.ok(h.compareVersions('0.2.0', '0.1.9') > 0);
    assert.ok(h.compareVersions('v1.0.0', '0.9.9') > 0);
    assert.equal(h.compareVersions('0.1.0', 'v0.1.0'), 0);
    assert.ok(h.compareVersions('0.1.0', '0.1.1') < 0);
    assert.equal(h.compareVersions('1.0.0-beta.1', '0.1.0'), 0);
    assert.equal(h.parseVersion('v1.2'), null);
    assert.deepEqual(h.parseRelease({ tag_name: 'v0.3.1', html_url: 'https://evil.example/' }),
      { version: '0.3.1', url: 'https://github.com/Dhiva-Labs/Biclutch/releases/tag/v0.3.1' });
    assert.equal(h.parseRelease({ tag_name: 'v0.3.1', draft: true }), null);
    assert.equal(h.parseRelease({ tag_name: 'v0.3.1', prerelease: true }), null);
    assert.equal(h.parseRelease({ tag_name: '"><script>' }), null);
    assert.equal(h.parseRelease(null), null);
  });

  test('while off it sends nothing: not on demand, not from its timers', async () => {
    let calls = 0;
    const timers = [];
    const checker = new h.UpdateChecker({
      enabled: () => false,
      fetchJson: async () => { calls++; return { tag_name: 'v9.9.9' }; },
      store: memStore(),
      currentVersion: '0.1.0',
    });
    const res = await checker.checkIfDue({ force: true });
    assert.equal(res.checked, false);
    assert.equal(res.reason, 'off');
    assert.deepEqual(checker.status(), { enabled: false });
    checker.start({
      setTimeoutImpl: (fn) => { timers.push(fn); return 1; },
      setIntervalImpl: (fn) => { timers.push(fn); return 2; },
    });
    assert.equal(timers.length, 2);
    for (const fn of timers) fn();
    await tick();
    assert.equal(calls, 0);
    checker.stop();
  });

  test('when on it checks once a day, remembers the answer and offers the link', async () => {
    let calls = 0;
    let now = 1_000_000_000_000;
    const seen = [];
    const store = memStore();
    const checker = new h.UpdateChecker({
      enabled: () => true,
      fetchJson: async (url) => { calls++; seen.push(url); return { tag_name: 'v0.2.0' }; },
      store,
      currentVersion: '0.1.0',
      now: () => now,
      onAvailable: (st) => seen.push(st.text),
    });
    const first = await checker.checkIfDue();
    assert.equal(first.checked, true);
    assert.equal(calls, 1);
    assert.equal(seen[0], h.RELEASES_API);
    assert.equal(seen[1], 'Biclutch 0.2.0 is available');
    assert.deepEqual(
      { available: first.status.available, latest: first.status.latest, url: first.status.url },
      { available: true, latest: '0.2.0', url: 'https://github.com/Dhiva-Labs/Biclutch/releases/tag/v0.2.0' },
    );
    now += h.UPDATE_EVERY_MS - 1;
    assert.equal((await checker.checkIfDue()).reason, 'recent');
    assert.equal(calls, 1);
    now += 2;
    await checker.checkIfDue();
    assert.equal(calls, 2);
    // Same version again: no second toast.
    assert.equal(seen.filter((x) => /available/.test(x)).length, 1);
  });

  test('a failed check waits a day too, and says it could not check', async () => {
    let calls = 0;
    const checker = new h.UpdateChecker({
      enabled: () => true,
      fetchJson: async () => { calls++; throw new Error('HTTP 404'); },
      store: memStore(),
      currentVersion: '0.1.0',
    });
    const res = await checker.checkIfDue();
    assert.equal(res.status.available, false);
    assert.match(res.status.error, /Couldn't check for updates: HTTP 404/);
    await checker.checkIfDue();
    assert.equal(calls, 1);
  });

  test('turning it off again hides the result at once', async () => {
    let on = true;
    const checker = new h.UpdateChecker({
      enabled: () => on, fetchJson: async () => ({ tag_name: 'v0.5.0' }), store: memStore(), currentVersion: '0.1.0',
    });
    await checker.checkIfDue();
    assert.equal(checker.status().available, true);
    on = false;
    assert.deepEqual(checker.status(), { enabled: false });
  });
});

// ---------------------------------------------------------------------------
// downloads
// ---------------------------------------------------------------------------

describe('download helpers', () => {
  test('programs and scripts are flagged as dangerous', () => {
    for (const name of ['setup.exe', 'a.MSI', 'run.bat', 'x.cmd', 'y.scr', 'z.ps1', 'v.vbs', 'app.js', 'tool.jar', 'install.sh',
      'Thing-1.0.AppImage', 'pkg.deb', 'pkg.rpm', 'app.apk', 'Disk.dmg', 'Installer.pkg']) {
      assert.equal(isDangerousFile(name), true, name);
    }
    for (const name of ['report.pdf', 'photo.jpg', 'archive.zip', 'notes.txt', 'noext', '', 'js']) {
      assert.equal(isDangerousFile(name), false, name);
    }
  });

  test('sizes, origins and Zone.Identifier URLs', () => {
    assert.equal(formatSize(0), 'unknown size');
    assert.equal(formatSize(-1), 'unknown size');
    assert.equal(formatSize(512), '512 bytes');
    assert.equal(formatSize(1536), '1.5 KB');
    assert.equal(formatSize(25 * 1024 * 1024), '25 MB');
    assert.equal(sourceOrigin('https://cdn.example.com/f.zip?x=1', ''), 'https://cdn.example.com');
    assert.equal(sourceOrigin('data:text/plain,hi', 'https://page.example/'), 'https://page.example');
    assert.equal(sourceOrigin('blob:https://app.example/123', ''), 'https://app.example');
    assert.equal(sourceOrigin('', ''), 'this page');
    assert.equal(zoneUrl('https://user:pw@files.example/a.exe'), 'https://files.example/a.exe');
    assert.equal(zoneUrl('blob:https://x.example/1'), 'about:internet');
  });

  test('a holding file keeps its name taken', () => {
    const dir = fs.mkdtempSync(path.join(tmpRoot, 'dedupe-'));
    fs.writeFileSync(path.join(dir, 'a.pdf' + PENDING_SUFFIX), '');
    assert.equal(dedupePath(dir, 'a.pdf'), path.join(dir, 'a (1).pdf'));
  });
});

class FakeItem extends EventEmitter {
  constructor({ filename = 'report.pdf', url = 'https://files.example.com/report.pdf', total = 2048, chain } = {}) {
    super();
    this.filename = filename;
    this.url = url;
    this.total = total;
    this.chain = chain || [url];
    this.savePath = '';
    this.paused = false;
    this.calls = [];
    this.state = 'progressing';
  }
  getFilename() { return this.filename; }
  getURL() { return this.url; }
  getURLChain() { return this.chain; }
  getTotalBytes() { return this.total; }
  getReceivedBytes() { return this.state === 'completed' ? this.total : 0; }
  setSavePath(p) { this.savePath = p; this.calls.push('setSavePath'); }
  pause() { this.paused = true; this.calls.push('pause'); }
  isPaused() { return this.paused; }
  canResume() { return this.paused; }
  resume() { this.paused = false; this.calls.push('resume'); }
  cancel() { this.calls.push('cancel'); this.state = 'cancelled'; setImmediate(() => this.emit('done', {}, 'cancelled')); }
  /** What Chromium does when the bytes are all in: the file appears and done fires. */
  complete(body = 'file body') {
    fs.writeFileSync(this.savePath, body);
    this.state = 'completed';
    this.emit('done', {}, 'completed');
  }
}

/**
 * A download manager on fakes. `access` is what accessOf says for tab 7;
 * `grants` stands for the bridge's access map (tab ids the agent holds) and
 * `caused` for agents.agentCaused; `pageUrl` is tab 7's committed URL.
 * With `outcome`, the bridge answers through approval() with it ({ allow,
 * reason }) instead of through requestApproval; `mode` is settings.mode.
 */
function setup({
  access = 'shared', approvalImpl, grants, caused, accessOfImpl, pageUrl = 'https://files.example.com/list', outcome, mode = 'agents',
} = {}) {
  const dir = fs.mkdtempSync(path.join(tmpRoot, 'dl-'));
  const records = new JsonStore(path.join(dir, 'downloads.json'), { items: [] });
  const settings = new JsonStore(path.join(dir, 'settings.json'), { downloadDir: dir, turboSegments: 4, mode });
  const asked = [];
  let answer = null;
  const tab = { id: 7, currentUrl: () => pageUrl };
  const win = { id: 1 };
  const ctx = {
    wm: { byTabWebContents: (wc) => (wc.id === 7 ? { win, tab } : null) },
    agents: {
      accessOf: accessOfImpl || ((t) => (t === tab ? access : null)),
      requestApproval: approvalImpl || ((tabId, text, opts) => {
        asked.push({ tabId, text, opts });
        return new Promise((resolve) => {
          answer = resolve;
          // As the bridge does: an aborted question is answered no.
          if (opts && opts.signal) opts.signal.addEventListener('abort', () => resolve(false), { once: true });
        });
      }),
    },
  };
  if (grants) ctx.agents.access = new Map(grants.map((id) => [id, { access: 'agent' }]));
  if (caused) ctx.agents.agentCaused = caused;
  if (outcome !== undefined) {
    ctx.agents.approval = (tabId, text, opts) => {
      asked.push({ tabId, text, opts });
      return typeof outcome === 'function' ? outcome() : Promise.resolve(outcome);
    };
  }
  const dm = new DownloadManager(records, settings, ctx, { platform: 'linux' });
  const ses = new EventEmitter();
  dm.attach(ses);
  const wc = { id: 7, isDestroyed: () => false };
  const start = (opts) => {
    const item = new FakeItem(opts);
    ses.emit('will-download', {}, item, wc);
    return item;
  };
  return { dm, dir, asked, start, answer: (yes) => answer(yes), ses, records };
}

describe('agent-caused downloads wait for the person', () => {
  test('the download is held and paused, and the person is asked with always: true', async () => {
    const { dm, dir, asked, start } = setup();
    const item = start({ total: 3 * 1024 * 1024 });
    assert.deepEqual(item.calls, ['setSavePath', 'pause']);
    assert.equal(item.savePath, path.join(dir, 'report.pdf' + PENDING_SUFFIX));
    await until(() => asked.length);
    assert.equal(asked[0].tabId, 7);
    assert.equal(asked[0].text, 'download "report.pdf" (3.0 MB) from https://files.example.com');
    assert.equal(asked[0].opts.always, true);
    assert.equal(asked[0].opts.kind, 'download');
    assert.equal(asked[0].opts.signal.aborted, false);
    const rec = dm.list()[0];
    assert.equal(rec.state, 'approval');
    assert.equal(rec.byAgent, true);
    assert.equal(rec.maybeAgent, undefined);
    assert.equal(rec.tabId, 7);
    assert.equal(rec.path, path.join(dir, 'report.pdf'));
  });

  test('Allow resumes it and the finished file takes its real name', async () => {
    const { dm, dir, start, answer, asked } = setup();
    const item = start();
    await until(() => asked.length);
    answer(true);
    await until(() => item.calls.includes('resume'));
    assert.equal(dm.list()[0].state, 'running');
    item.complete('PDF');
    const rec = dm.list()[0];
    assert.equal(rec.state, 'done');
    assert.equal(rec.path, path.join(dir, 'report.pdf'));
    assert.equal(fs.readFileSync(rec.path, 'utf8'), 'PDF');
    assert.equal(fs.existsSync(rec.path + PENDING_SUFFIX), false);
    assert.equal(rec.hold, undefined);
    assert.deepEqual(dm.agentList(7).map((r) => r.filename), ['report.pdf']);
  });

  test('Deny cancels it and leaves no file', async () => {
    const { dm, dir, start, answer, asked } = setup();
    const item = start();
    await until(() => asked.length);
    answer(false);
    await until(() => item.calls.includes('cancel'));
    await until(() => dm.list()[0].state === 'cancelled');
    await tick();
    const rec = dm.list()[0];
    assert.equal(rec.state, 'cancelled');
    assert.match(rec.error, /didn.t allow/);
    assert.equal(item.calls.includes('resume'), false);
    assert.deepEqual(fs.readdirSync(dir).filter((f) => f.startsWith('report')), []);
  });

  test('a download that finishes before the answer keeps its holding name until allowed', async () => {
    const { dm, dir, start, answer, asked } = setup();
    const item = start({ filename: 'tiny.txt', total: 4 });
    await until(() => asked.length);
    item.complete('tiny');
    assert.equal(dm.list()[0].state, 'approval');
    assert.equal(fs.existsSync(path.join(dir, 'tiny.txt')), false);
    assert.equal(fs.existsSync(path.join(dir, 'tiny.txt' + PENDING_SUFFIX)), true);
    answer(true);
    await until(() => dm.list()[0].state === 'done');
    assert.equal(fs.readFileSync(path.join(dir, 'tiny.txt'), 'utf8'), 'tiny');
    assert.equal(fs.existsSync(path.join(dir, 'tiny.txt' + PENDING_SUFFIX)), false);
  });

  test('a download that finished before a No is deleted', async () => {
    const { dm, dir, start, answer, asked } = setup();
    const item = start({ filename: 'tiny.txt', total: 4 });
    await until(() => asked.length);
    item.complete('tiny');
    answer(false);
    await until(() => dm.list()[0].state === 'cancelled');
    assert.deepEqual(fs.readdirSync(dir).filter((f) => f.startsWith('tiny')), []);
  });

  test('while waiting, the downloads page can cancel it but not resume, pause or remove it', async () => {
    const { dm, dir, start, answer, asked } = setup();
    const item = start();
    await until(() => asked.length);
    const id = dm.list()[0].id;
    assert.equal(await dm.action(id, 'resume'), false);
    assert.equal(await dm.action(id, 'pause'), false);
    assert.equal(await dm.action(id, 'remove'), false);
    assert.equal(await dm.action(id, 'open'), false);
    assert.equal(item.calls.includes('resume'), false);
    assert.equal(dm.list().length, 1);
    assert.equal(await dm.action(id, 'cancel'), true);
    assert.equal(item.calls.includes('cancel'), true);
    // A late Allow changes nothing.
    answer(true);
    await tick(); await tick();
    assert.equal(item.calls.includes('resume'), false);
    assert.equal(dm.list()[0].state, 'cancelled');
    assert.deepEqual(fs.readdirSync(dir).filter((f) => f.startsWith('report')), []);
    // Clear finished keeps nothing that is still waiting, and removes this one.
    dm.clearFinished();
    assert.equal(dm.list().length, 0);
  });

  test('a tab\'s first navigation that turns into a download is asked about: the grant counts, not the URL', async () => {
    // open_tab straight to a file, or a target=_blank link the agent clicked:
    // the page never commits, so the URL is '' and accessOf says null.
    const { dm, dir, asked, start } = setup({ access: null, grants: [7], pageUrl: '' });
    const item = start({ filename: 'direct.bin', url: 'https://files.example.com/direct.bin' });
    assert.deepEqual(item.calls, ['setSavePath', 'pause']);
    assert.equal(item.savePath, path.join(dir, 'direct.bin' + PENDING_SUFFIX));
    await until(() => asked.length);
    assert.equal(asked[0].text, 'download "direct.bin" (2.0 KB) from https://files.example.com');
    const rec = dm.list()[0];
    assert.equal(rec.byAgent, true);
    assert.equal(rec.state, 'approval');
    assert.deepEqual(dm.agentList(7).map((r) => r.filename), ['direct.bin']);
  });

  test('a download right after the agent let go of the tab waits and is asked about in that tab, as started after it let go', async () => {
    // The agent clicked a link, then released the tab before the server sent
    // the headers; the bridge remembers it let go moments ago (agentCaused).
    const { dm, dir, asked, start, answer } = setup({ access: null, caused: (id) => id === 7 });
    const item = start({ filename: 'late.bin' });
    assert.deepEqual(item.calls, ['setSavePath', 'pause']);
    assert.equal(item.savePath, path.join(dir, 'late.bin' + PENDING_SUFFIX));
    await until(() => asked.length);
    assert.equal(asked[0].tabId, 7);
    assert.equal(asked[0].text, 'download "late.bin" (2.0 KB) from https://files.example.com');
    assert.equal(asked[0].opts.released, true);
    assert.equal(asked[0].opts.always, true);
    assert.equal(asked[0].opts.kind, 'download');
    // Asked about, but not listed to the agent (list_downloads reads
    // byAgent): it no longer holds the tab, and it may be the person's own.
    const rec = dm.list()[0];
    assert.equal(rec.state, 'approval');
    assert.equal(rec.byAgent, false);
    assert.equal(rec.maybeAgent, true);
    assert.deepEqual(dm.agentList(7), []);
    assert.deepEqual(dm.agentList(), []);
    // No: cancelled, nothing kept.
    answer(false);
    await until(() => dm.list()[0].state === 'cancelled');
    assert.equal(item.calls.includes('resume'), false);
    assert.equal(dm.list()[0].error, 'You didn’t allow this download');
    await tick();
    assert.deepEqual(fs.readdirSync(dir).filter((f) => f.startsWith('late')), []);
  });

  test('Allow on a download that started after the agent let go saves it under its real name', async () => {
    const { dm, dir, asked, start, answer } = setup({ access: null, caused: (id) => id === 7 });
    const item = start({ filename: 'mine-after-all.zip' });
    await until(() => asked.length);
    answer(true);
    await until(() => item.calls.includes('resume'));
    item.complete('zip');
    const rec = dm.list()[0];
    assert.equal(rec.state, 'done');
    assert.equal(fs.readFileSync(path.join(dir, 'mine-after-all.zip'), 'utf8'), 'zip');
  });

  test('the person\'s download is theirs when the bridge says the agent did not cause it', async () => {
    // agentCaused is false once the person took the tab back or over, turned
    // agent mode off, or a minute after the agent let go.
    const { dm, asked, start } = setup({ access: null, caused: () => false });
    const item = start({ filename: 'mine.zip' });
    assert.deepEqual(item.calls, ['setSavePath']);
    await tick();
    assert.equal(asked.length, 0);
    assert.equal(dm.list()[0].byAgent, false);
    assert.equal(dm.list()[0].state, 'running');
  });

  test('agentCaused only counts when it says true', async () => {
    for (const caused of [() => 1, () => 'yes', () => undefined]) {
      const { dm, asked, start } = setup({ access: null, caused });
      start({ filename: 'mine.zip' });
      await tick();
      assert.equal(asked.length, 0);
      assert.equal(dm.list()[0].byAgent, false);
    }
  });

  test('a closed tab\'s download the agent caused is cancelled at once: there is nowhere to ask', async () => {
    const { dm, asked, ses } = setup({ access: null, caused: (id) => id === 9 });
    const item = new FakeItem({ filename: 'closed.bin' });
    ses.emit('will-download', {}, item, { id: 9, isDestroyed: () => true });
    await until(() => dm.list()[0].state === 'cancelled');
    assert.equal(asked.length, 0);
    assert.equal(item.calls.includes('resume'), false);
    const rec = dm.list()[0];
    assert.equal(rec.byAgent, false);
    assert.equal(rec.maybeAgent, true);
    assert.equal(rec.tabId, 9);
    assert.equal(rec.error, 'Not saved: it may have come from your agent, and its tab closed, so you couldn’t be asked. Start it again if you want it.');
  });

  test('in "Just browse" a download right after the agent let go is not saved, and the record says why', async () => {
    // The bridge can't ask then (approval says 'stopped'): nothing was declined.
    const { dm, asked, start } = setup({ access: null, caused: (id) => id === 7, mode: 'browse', outcome: { allow: false, reason: 'stopped' } });
    const item = start({ filename: 'late.bin' });
    await until(() => dm.list()[0].state === 'cancelled');
    assert.equal(asked[0].opts.released, true);
    assert.equal(item.calls.includes('resume'), false);
    assert.equal(dm.list()[0].error, 'Not saved: it may have come from your agent, and agent mode is off, so you couldn’t be asked. Start it again if you want it.');
  });

  test('the record says why it was not saved, from the bridge\'s reason; only allow === true saves', async () => {
    const cases = [
      [{ allow: false, reason: 'denied' }, 'You didn’t allow this download'],
      [{ allow: false, reason: 'timeout' }, 'Not saved: no answer in time'],
      // The person took the tab back or over, closed it, or turned agent mode off.
      [{ allow: false, reason: 'stopped' }, 'Not saved: it was cancelled before you answered. Start it again if you want it.'],
      [{ allow: false, reason: 'too-long' }, 'Not saved: its name is too long to show in a question'],
      [{ allow: 'yes', reason: 'allowed' }, 'Not saved: you couldn’t be asked about it. Start it again if you want it.'],
      [() => Promise.reject(new Error('bridge gone')), 'Not saved: you couldn’t be asked about it. Start it again if you want it.'],
      [null, 'Not saved: you couldn’t be asked about it. Start it again if you want it.'],
    ];
    for (const [outcome, error] of cases) {
      const { dm, start } = setup({ outcome });
      const item = start();
      await until(() => dm.list()[0].state === 'cancelled');
      assert.equal(item.calls.includes('resume'), false, JSON.stringify(outcome));
      assert.equal(dm.list()[0].error, error, JSON.stringify(outcome));
    }
    const { dm, start } = setup({ outcome: { allow: true, reason: 'allowed' } });
    const item = start();
    await until(() => item.calls.includes('resume'));
    assert.equal(dm.list()[0].state, 'running');
  });

  test('agentCaused that throws counts as the agent\'s (fails closed)', async () => {
    const { dm, asked, start } = setup({ access: null, caused: () => { throw new Error('bridge broke'); } });
    const item = start({ filename: 'x.bin' });
    assert.deepEqual(item.calls, ['setSavePath', 'pause']);
    await until(() => asked.length);
    assert.equal(dm.list()[0].byAgent, true);
  });

  test('when who caused it cannot be told, it is asked about (fails closed)', async () => {
    const { dm, asked, start } = setup({ accessOfImpl: () => { throw new Error('bridge broke'); } });
    const item = start();
    assert.deepEqual(item.calls, ['setSavePath', 'pause']);
    await until(() => asked.length);
    assert.equal(dm.list()[0].byAgent, true);
  });

  test('a download that fails while its question shows keeps its failed state; a late Allow resumes nothing', async () => {
    const { dm, dir, asked, start, answer } = setup();
    const item = start({ filename: 'flaky.bin' });
    await until(() => asked.length);
    fs.writeFileSync(item.savePath, 'partial');
    item.state = 'interrupted';
    item.emit('done', {}, 'interrupted');
    // The question leaves the agent bar.
    assert.equal(asked[0].opts.signal.aborted, true);
    answer(true);
    await tick(); await tick();
    const rec = dm.list()[0];
    assert.equal(rec.state, 'interrupted');
    assert.equal(rec.hold, undefined);
    assert.equal(item.calls.includes('resume'), false);
    assert.deepEqual(fs.readdirSync(dir).filter((f) => f.startsWith('flaky')), []);
    assert.equal(dm.summary().active, 0);
    assert.equal(await dm.action(rec.id, 'remove'), true);
    assert.equal(dm.list().length, 0);
  });

  test('cancelling a waiting download on the downloads page takes its question away', async () => {
    const { dm, asked, start } = setup();
    start();
    await until(() => asked.length);
    assert.equal(await dm.action(dm.list()[0].id, 'cancel'), true);
    assert.equal(asked[0].opts.signal.aborted, true);
    await until(() => dm.list()[0].state === 'cancelled');
  });

  test('a failing or missing approval counts as no', async () => {
    const { dm, start } = setup({ approvalImpl: () => Promise.reject(new Error('bridge gone')) });
    const item = start();
    await until(() => item.calls.includes('cancel'));
    await until(() => dm.list()[0].state === 'cancelled');
  });

  test('the person\'s own downloads are not asked about', async () => {
    const { dm, dir, asked, start } = setup({ access: null });
    const item = start({ filename: 'mine.zip' });
    assert.deepEqual(item.calls, ['setSavePath']);
    assert.equal(item.savePath, path.join(dir, 'mine.zip'));
    await tick();
    assert.equal(asked.length, 0);
    const rec = dm.list()[0];
    assert.equal(rec.byAgent, false);
    assert.equal(rec.tabId, 7);
    assert.equal(rec.state, 'running');
    item.complete('zip');
    assert.equal(dm.list()[0].state, 'done');
    assert.deepEqual(dm.agentList(), []);
  });

  test('a download the person asked for from the context menu is not asked about, even in a shared tab', async () => {
    const { dm, asked, ses } = setup();
    const wc = { id: 7, isDestroyed: () => false };
    dm.markPersonDownload(wc, 'https://files.example.com/cat.png');
    const item = new FakeItem({ filename: 'cat.png', url: 'https://files.example.com/cat.png' });
    ses.emit('will-download', {}, item, wc);
    await tick();
    assert.equal(asked.length, 0);
    assert.equal(dm.list()[0].byAgent, false);
    // The mark is used up: the next download from that tab is asked about.
    const next = new FakeItem({ filename: 'cat.png', url: 'https://files.example.com/cat.png' });
    ses.emit('will-download', {}, next, wc);
    await until(() => asked.length === 1);
  });

  test('the person\'s mark covers one download, of that URL, from that tab, for a few seconds', async () => {
    assert.ok(PERSON_MARK_MS > 0 && PERSON_MARK_MS <= 10000, 'a few seconds');
    const cat = 'https://files.example.com/cat.png';
    const wc = { id: 7, isDestroyed: () => false };
    const emit = (env, url, from = wc, chain) => {
      const item = new FakeItem({ filename: 'x.bin', url, chain });
      env.ses.emit('will-download', {}, item, from);
      return item;
    };

    // Another URL from that tab: asked about, and the mark is used up by it.
    let env = setup();
    env.dm.markPersonDownload(wc, cat);
    emit(env, 'https://files.example.com/other.bin');
    await until(() => env.asked.length === 1);
    emit(env, cat);
    await until(() => env.asked.length === 2);

    // The same URL from another tab: not covered (that tab's own mark is unset).
    env = setup({ accessOfImpl: () => 'shared' });
    env.dm.markPersonDownload({ id: 8 }, cat);
    emit(env, cat, wc);
    await until(() => env.asked.length === 1);

    // Too late: an expired mark covers nothing.
    env = setup();
    const realNow = Date.now;
    try {
      env.dm.markPersonDownload(wc, cat);
      const t0 = realNow();
      Date.now = () => t0 + PERSON_MARK_MS + 1;
      emit(env, cat);
    } finally {
      Date.now = realNow;
    }
    await until(() => env.asked.length === 1);

    // An empty URL marks nothing.
    env = setup();
    env.dm.markPersonDownload(wc, '');
    emit(env, '', wc, ['']);
    await until(() => env.asked.length === 1);

    // A redirected image: the URL asked for is the first of the chain.
    env = setup();
    env.dm.markPersonDownload(wc, cat);
    emit(env, 'https://cdn.example.com/cat.png', wc, [cat, 'https://cdn.example.com/cat.png']);
    await tick();
    assert.equal(env.asked.length, 0);
    assert.equal(env.dm.list()[0].byAgent, false);
  });

  test('opening a finished program asks the page to warn first', async () => {
    const { dm, start } = setup({ access: null });
    const item = start({ filename: 'setup.exe' });
    item.complete('MZ');
    const rec = dm.list()[0];
    assert.equal(rec.dangerous, true);
    assert.equal(await dm.action(rec.id, 'open'), 'confirm');
  });

  test('a download still waiting when Biclutch quit is cancelled and its holding file deleted on the next start', () => {
    const dir = fs.mkdtempSync(path.join(tmpRoot, 'stale-'));
    const hold = path.join(dir, 'x.bin' + PENDING_SUFFIX);
    fs.writeFileSync(hold, 'partial');
    const records = new JsonStore(path.join(dir, 'downloads.json'), {
      items: [{ id: 3, kind: 'native', filename: 'x.bin', path: path.join(dir, 'x.bin'), hold, state: 'approval', ts: 1, byAgent: true, tabId: 9 }],
    });
    const dm = new DownloadManager(records, new JsonStore(path.join(dir, 's.json'), { downloadDir: dir }), {});
    assert.equal(dm.list()[0].state, 'cancelled');
    assert.equal(fs.existsSync(hold), false);
  });

  test('Turbo downloads get a Zone.Identifier stream on Windows, and macOS downloads a quarantine attribute', () => {
    const dir = fs.mkdtempSync(path.join(tmpRoot, 'motw-'));
    const writes = [];
    const realWrite = fs.writeFileSync;
    const records = new JsonStore(path.join(dir, 'downloads.json'), { items: [] });
    const settings = new JsonStore(path.join(dir, 's.json'), { downloadDir: dir });
    const win = new DownloadManager(records, settings, {}, { platform: 'win32' });
    fs.writeFileSync = (file, data) => { writes.push([file, data]); };
    try {
      win._quarantine({ path: 'C:\\dl\\a.exe', url: 'https://u:p@files.example/a.exe' }, { native: false });
      win._quarantine({ path: 'C:\\dl\\b.exe', url: 'https://files.example/b.exe' }, { native: true });
    } finally {
      fs.writeFileSync = realWrite;
    }
    assert.deepEqual(writes, [['C:\\dl\\a.exe:Zone.Identifier', '[ZoneTransfer]\r\nZoneId=3\r\nHostUrl=https://files.example/a.exe\r\n']]);
    const runs = [];
    const mac = new DownloadManager(records, settings, {}, { platform: 'darwin', execFile: (...args) => runs.push(args.slice(0, 2)) });
    mac._quarantine({ path: '/Users/x/Downloads/a.dmg', url: 'https://files.example/a.dmg' }, { native: true });
    assert.equal(runs.length, 1);
    assert.equal(runs[0][0], '/usr/bin/xattr');
    assert.deepEqual(runs[0][1].slice(0, 2), ['-w', 'com.apple.quarantine']);
    assert.match(runs[0][1][2], /^0081;[0-9a-f]+;Biclutch;[0-9A-F-]{36}$/);
    assert.equal(runs[0][1][3], '/Users/x/Downloads/a.dmg');
  });
});

// ---------------------------------------------------------------------------
// "Save Image" (menus.js) and the agent bar's room (windows.js)
// ---------------------------------------------------------------------------

/** menus.js loaded on a fake electron module: Menu records what it is given. */
function loadMenusWithFakeElectron() {
  const built = [];
  const fakeElectron = {
    Menu: {
      buildFromTemplate(template) {
        built.push(template);
        return { popup() { } };
      },
      setApplicationMenu() { },
    },
    clipboard: { writeText() { } },
    app: { quit() { } },
  };
  const electronKey = require.resolve('electron');
  const menusKey = require.resolve('../src/main/menus');
  const prev = require.cache[electronKey];
  delete require.cache[menusKey];
  require.cache[electronKey] = { id: electronKey, filename: electronKey, loaded: true, exports: fakeElectron, children: [], paths: [] };
  try {
    return { buildMenus: require('../src/main/menus').buildMenus, built };
  } finally {
    if (prev) require.cache[electronKey] = prev;
    else delete require.cache[electronKey];
    delete require.cache[menusKey];
  }
}

describe('"Save Image" and the agent bar', () => {
  test('"Save Image" marks that image as the person\'s own download right before starting it, and the mark is the one the download manager reads', async () => {
    const { buildMenus, built } = loadMenusWithFakeElectron();
    const order = [];
    const env = setup();
    const wc = {
      id: 7,
      isDestroyed: () => false,
      downloadURL(url) {
        order.push(['downloadURL', url]);
        // What Chromium does next: the download starts in this tab.
        env.ses.emit('will-download', {}, new FakeItem({ filename: 'cat.png', url }), wc);
      },
    };
    const realMark = env.dm.markPersonDownload.bind(env.dm);
    env.dm.markPersonDownload = (w, url) => {
      order.push(['mark', w, url]);
      return realMark(w, url);
    };
    const ctx = {
      wm: { focused: () => null },
      stores: { settings: { get: () => ({ mode: 'agents', searchEngine: 'ddg' }) } },
      product: { name: 'Biclutch' },
      dl: env.dm,
    };
    const menus = buildMenus(ctx);
    const tab = { wc, snapshot: () => ({ canBack: false, canFwd: false }) };
    const fwin = { win: {}, tabs: { activeId: 7, create() { } } };
    const url = 'https://files.example.com/cat.png';
    menus.pageContextMenu(fwin, tab, { x: 1, y: 1, linkURL: '', srcURL: url, mediaType: 'image', selectionText: '', isEditable: false });
    const items = built[built.length - 1];
    const save = items.find((i) => i.label === 'Save Image');
    assert.ok(save, 'the menu has "Save Image"');
    save.click();
    assert.deepEqual(order, [['mark', wc, url], ['downloadURL', url]]);
    await tick();
    // In a shared tab (setup's tab 7), the person's own image is not asked about.
    assert.equal(env.asked.length, 0);
    assert.equal(env.dm.list()[0].byAgent, false);
    assert.equal(env.dm.list()[0].state, 'running');
  });

  test('a private window makes no room for a background tab\'s question: it never shows one', () => {
    const { AppWindow } = require('../src/main/windows');
    const shown = ({ incognito, payload, activeId = 5 }) => AppWindow.prototype._agentBarShown.call({
      incognito,
      tabs: { active: { id: activeId } },
      appCtx: { agents: { statePayload: () => payload } },
    });
    const ask = { tabs: {}, background: [{ tabId: 1000001, pending: { id: 'q' } }] };
    assert.equal(shown({ incognito: false, payload: ask }), true);
    assert.equal(shown({ incognito: true, payload: ask }), false);
    // No question, no room; the active tab in agent:state's tabs, room (in a
    // normal window; the bridge never lists a private window's tabs).
    assert.equal(shown({ incognito: false, payload: { tabs: {}, background: [{ tabId: 1000001, pending: null }] } }), false);
    assert.equal(shown({ incognito: false, payload: { tabs: { 5: { access: 'shared' } }, background: [] } }), true);
    assert.equal(shown({ incognito: false, payload: { tabs: { 6: { access: 'shared' } }, background: [] } }), false);
  });
});
