'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert');
const vm = require('node:vm');
const st = require('../src/main/agent/background/session-transfer');

const NOW = 1_800_000_000;

function electronCookie(over = {}) {
  return {
    name: 'sid', value: 'abc123', domain: 'example.com', hostOnly: true, path: '/',
    secure: true, httpOnly: true, session: true, sameSite: 'lax', ...over,
  };
}

/** A fake Electron session holding `jar`, which answers cookies.get like Electron does. */
function fakeSession(jar) {
  const calls = [];
  return {
    calls,
    cookies: {
      async get(filter) {
        calls.push(filter);
        if (filter && filter.url) {
          const u = new URL(filter.url);
          return jar.filter((c) => {
            const d = c.domain.replace(/^\./, '');
            const domainOk = c.hostOnly ? u.hostname === d : (u.hostname === d || u.hostname.endsWith('.' + d));
            return domainOk && u.pathname.startsWith(c.path) && (!c.secure || u.protocol === 'https:');
          });
        }
        return jar.slice();
      },
    },
  };
}

function fakeCdp() {
  const sent = [];
  return {
    sent,
    async send(method, params, sessionId) {
      sent.push({ method, params, sessionId });
      if (method === 'Page.addScriptToEvaluateOnNewDocument') return { identifier: '7' };
      return {};
    },
  };
}

function fakeStorage(entries = []) {
  const map = new Map(entries);
  return {
    get length() { return map.size; },
    key: (i) => [...map.keys()][i] ?? null,
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(String(k), String(v)); },
    map,
  };
}

describe('siteOf', () => {
  test('uses the registrable domain', () => {
    assert.strictEqual(st.siteOf('mail.google.com'), 'google.com');
    assert.strictEqual(st.siteOf('a.b.example.co.uk'), 'example.co.uk');
    assert.strictEqual(st.siteOf('Example.COM.'), 'example.com');
  });
  test('keeps private suffixes apart, so other people\'s sites are not copied', () => {
    assert.strictEqual(st.siteOf('alice.github.io'), 'alice.github.io');
  });
  test('a host that is itself a public or private suffix is its own, exact site', () => {
    assert.strictEqual(st.siteOf('github.io'), 'github.io');
    assert.strictEqual(st.siteOf('co.uk'), 'co.uk');
    assert.deepStrictEqual(st.siteScope('github.io'), { site: 'github.io', exact: true });
    assert.deepStrictEqual(st.siteScope('vercel.app'), { site: 'vercel.app', exact: true });
    assert.deepStrictEqual(st.siteScope('co.uk'), { site: 'co.uk', exact: true });
    assert.deepStrictEqual(st.siteScope('localhost'), { site: 'localhost', exact: true });
    assert.deepStrictEqual(st.siteScope('127.0.0.1'), { site: '127.0.0.1', exact: true });
    assert.deepStrictEqual(st.siteScope('mail.google.com'), { site: 'google.com', exact: false });
    assert.deepStrictEqual(st.siteScope('alice.github.io'), { site: 'alice.github.io', exact: false });
  });
  test('IP addresses and single-label hosts stay as they are', () => {
    assert.strictEqual(st.siteOf('127.0.0.1'), '127.0.0.1');
    assert.strictEqual(st.siteOf('localhost'), 'localhost');
    assert.strictEqual(st.siteOf('[::1]'), '::1');
    assert.strictEqual(st.siteOf(''), '');
  });
});

describe('cookie conversion', () => {
  test('maps Electron sameSite to CDP', () => {
    assert.strictEqual(st.toCdpSameSite('strict'), 'Strict');
    assert.strictEqual(st.toCdpSameSite('lax'), 'Lax');
    assert.strictEqual(st.toCdpSameSite('no_restriction'), 'None');
    assert.strictEqual(st.toCdpSameSite('unspecified'), undefined);
    assert.strictEqual(st.toCdpSameSite(undefined), undefined);
  });

  test('a host-only cookie is given by url, without a domain', () => {
    const out = st.toCdpCookie(electronCookie({ path: '/app' }));
    assert.deepStrictEqual(out, {
      name: 'sid', value: 'abc123', path: '/app', url: 'https://example.com/app', secure: true, httpOnly: true, sameSite: 'Lax',
    });
    assert.ok(!('domain' in out));
    assert.ok(!('expires' in out), 'session cookies stay session cookies');
  });

  test('a domain cookie keeps its leading-dot domain', () => {
    const out = st.toCdpCookie(electronCookie({
      domain: '.example.com', hostOnly: false, secure: false, httpOnly: false, session: false,
      expirationDate: NOW + 3600.5, sameSite: 'no_restriction',
    }));
    assert.deepStrictEqual(out, {
      name: 'sid', value: 'abc123', path: '/', domain: '.example.com', secure: false, httpOnly: false,
      sameSite: 'None', expires: NOW + 3600.5,
    });
  });

  test('unspecified sameSite is left out, and an http host-only cookie gets an http url', () => {
    const out = st.toCdpCookie(electronCookie({ secure: false, sameSite: 'unspecified', domain: '127.0.0.1' }));
    assert.strictEqual(out.url, 'http://127.0.0.1/');
    assert.ok(!('sameSite' in out));
  });

  test('rejects cookies that cannot be expressed', () => {
    assert.strictEqual(st.toCdpCookie(null), null);
    assert.strictEqual(st.toCdpCookie({ name: 'a', domain: '' }), null);
    assert.strictEqual(st.toCdpCookie({ name: 'a', domain: 'evil.com/path' }), null);
  });

  test('mergeCookies drops expired cookies and duplicates', () => {
    const live = electronCookie({ session: false, expirationDate: NOW + 10 });
    const dead = electronCookie({ name: 'old', session: false, expirationDate: NOW - 10 });
    const merged = st.mergeCookies([[live, dead], [{ ...live, value: 'other' }]], { now: NOW });
    assert.strictEqual(merged.length, 1);
    assert.strictEqual(merged[0].value, 'abc123');
  });

  test('cookieInSite matches the site and its subdomains only', () => {
    assert.ok(st.cookieInSite({ domain: '.google.com' }, 'google.com'));
    assert.ok(st.cookieInSite({ domain: 'accounts.google.com' }, 'google.com'));
    assert.ok(!st.cookieInSite({ domain: 'notgoogle.com' }, 'google.com'));
    assert.ok(!st.cookieInSite({ domain: 'google.com.evil.net' }, 'google.com'));
  });

  test('cookieInSite with exact matches that host only', () => {
    assert.ok(st.cookieInSite({ domain: 'github.io' }, 'github.io', true));
    assert.ok(!st.cookieInSite({ domain: 'bob.github.io' }, 'github.io', true));
    assert.ok(!st.cookieInSite({ domain: '.bbc.co.uk' }, 'co.uk', true));
  });
});

describe('collectCookies', () => {
  const jar = [
    electronCookie({ name: 'host', domain: 'mail.example.com' }),
    electronCookie({ name: 'wide', domain: '.example.com', hostOnly: false }),
    electronCookie({ name: 'sso', domain: 'accounts.example.com' }),
    electronCookie({ name: 'other', domain: 'tracker.net' }),
    electronCookie({ name: 'lookalike', domain: 'notexample.com' }),
  ];

  test('copies the url\'s cookies plus the rest of its site, and nothing else', async () => {
    const ses = fakeSession(jar);
    const cookies = await st.collectCookies(ses, 'https://mail.example.com/inbox');
    assert.deepStrictEqual(cookies.map((c) => c.name).sort(), ['host', 'sso', 'wide']);
    assert.deepStrictEqual(ses.calls[0], { url: 'https://mail.example.com/inbox' });
    const host = cookies.find((c) => c.name === 'host');
    assert.strictEqual(host.url, 'https://mail.example.com/');
    assert.strictEqual(cookies.find((c) => c.name === 'wide').domain, '.example.com');
  });

  test('a bare suffix host never gets its subdomains\' cookies', async () => {
    const suffixJar = [
      electronCookie({ name: 'own', domain: 'github.io' }),
      electronCookie({ name: 'bob', domain: 'bob.github.io' }),
      electronCookie({ name: 'alice', domain: '.alice.github.io', hostOnly: false }),
      electronCookie({ name: 'bbc', domain: '.bbc.co.uk', hostOnly: false }),
      electronCookie({ name: 'shop', domain: 'shop.co.uk' }),
    ];
    const gh = await st.collectCookies(fakeSession(suffixJar), 'https://github.io/');
    assert.deepStrictEqual(gh.map((c) => c.name), ['own']);
    const uk = await st.collectCookies(fakeSession(suffixJar), 'https://co.uk/');
    assert.deepStrictEqual(uk.map((c) => c.name), []);
    // A real site under the suffix keeps its own subdomains, and only those.
    const alice = await st.collectCookies(fakeSession(suffixJar), 'https://www.alice.github.io/');
    assert.deepStrictEqual(alice.map((c) => c.name), ['alice']);
  });

  test('refuses non-web URLs and a missing session', async () => {
    await assert.rejects(st.collectCookies(fakeSession(jar), 'file:///etc/passwd'), /http and https/);
    await assert.rejects(st.collectCookies(fakeSession(jar), 'https://u:p@example.com/'), /user name or password/);
    await assert.rejects(st.collectCookies(null, 'https://example.com/'), /no browser session/);
  });
});

describe('localStorage', () => {
  test('the reader script reads only its own origin, capped', () => {
    const store = fakeStorage([['a', '1'], ['big', 'x'.repeat(50)], ['b', '2']]);
    const run = (origin) => vm.runInNewContext(st.storageReaderScript('https://example.com', 20), {
      location: { origin }, window: { localStorage: store },
    });
    assert.strictEqual(run('https://evil.com'), null);
    const out = run('https://example.com');
    assert.strictEqual(out.origin, 'https://example.com');
    assert.deepStrictEqual(JSON.parse(JSON.stringify(out.items)), [['a', '1'], ['b', '2']]);
    assert.strictEqual(out.truncated, true);
  });

  test('cleanStorage keeps string pairs for the expected origin only', () => {
    const items = [['k', 'v'], ['n', 5], 'junk', ['a', 'b', 'c'], ['k2', 'v2']];
    assert.deepStrictEqual(st.cleanStorage({ origin: 'https://a.com', items }, 'https://a.com'),
      { origin: 'https://a.com', items: [['k', 'v'], ['k2', 'v2']], truncated: false });
    assert.strictEqual(st.cleanStorage({ origin: 'https://b.com', items }, 'https://a.com'), null);
    assert.strictEqual(st.cleanStorage(null, 'https://a.com'), null);
  });

  test('collectLocalStorage asks the person\'s tab in the isolated world, same origin only', async () => {
    const calls = [];
    const wc = (url) => ({
      getURL: () => url,
      isDestroyed: () => false,
      async executeJavaScriptInIsolatedWorld(world, scripts) {
        calls.push({ world, code: scripts[0].code });
        return { origin: 'https://app.example.com', items: [['theme', 'dark']], truncated: false };
      },
    });
    const got = await st.collectLocalStorage(wc('https://app.example.com/x'), 'https://app.example.com/y');
    assert.deepStrictEqual(got, { origin: 'https://app.example.com', items: [['theme', 'dark']], truncated: false });
    assert.strictEqual(calls[0].world, 1777);
    assert.match(calls[0].code, /"https:\/\/app\.example\.com"/);
    assert.strictEqual(await st.collectLocalStorage(wc('https://other.example.com/'), 'https://app.example.com/'), null);
    assert.strictEqual(calls.length, 1, 'a tab on another origin is not read');
    const broken = { getURL: () => 'https://app.example.com/', executeJavaScriptInIsolatedWorld: async () => { throw new Error('x'); } };
    assert.strictEqual(await st.collectLocalStorage(broken, 'https://app.example.com/'), null);
  });

  test('collectLocalStorage gives up on a tab that never answers', async () => {
    let calls = 0;
    const silent = {
      getURL: () => 'https://app.example.com/', isDestroyed: () => false, isLoadingMainFrame: () => false,
      executeJavaScriptInIsolatedWorld: () => { calls++; return new Promise(() => { }); },
    };
    const t0 = Date.now();
    assert.strictEqual(await st.collectLocalStorage(silent, 'https://app.example.com/', { timeoutMs: 100 }), null);
    assert.ok(Date.now() - t0 < 1000);
    assert.strictEqual(calls, 1);
    assert.ok(st.STORAGE_READ_TIMEOUT_MS > 0 && st.STORAGE_READ_TIMEOUT_MS <= 5000);

    // An abort stops it at once, with the abort's reason.
    const ctl = new AbortController();
    setTimeout(() => ctl.abort(new Error('The person took back this tab.')), 50);
    const t1 = Date.now();
    await assert.rejects(st.collectLocalStorage(silent, 'https://app.example.com/', { signal: ctl.signal, timeoutMs: 60000 }), /took back/);
    assert.ok(Date.now() - t1 < 1000);
    await assert.rejects(st.collectSession({
      session: fakeSession([]), url: 'https://app.example.com/', webContents: silent, signal: ctl.signal,
    }), /took back/);
  });

  test('collectLocalStorage skips a tab that is loading or has nothing committed', async () => {
    let calls = 0;
    const tab = (url, loading) => ({
      getURL: () => url, isDestroyed: () => false, isLoadingMainFrame: () => loading,
      executeJavaScriptInIsolatedWorld: async () => { calls++; return { origin: 'https://app.example.com', items: [['a', 'b']] }; },
    });
    assert.strictEqual(await st.collectLocalStorage(tab('https://app.example.com/', true), 'https://app.example.com/'), null);
    assert.strictEqual(await st.collectLocalStorage(tab('', false), 'https://app.example.com/'), null);
    assert.strictEqual(calls, 0, 'a loading tab is not asked');
    assert.ok(await st.collectLocalStorage(tab('https://app.example.com/', false), 'https://app.example.com/'));
    assert.strictEqual(calls, 1);
  });

  test('collectSession without a tab copies cookies only', async () => {
    const out = await st.collectSession({ session: fakeSession([electronCookie()]), url: 'https://example.com/a' });
    assert.strictEqual(out.origin, 'https://example.com');
    assert.strictEqual(out.site, 'example.com');
    assert.strictEqual(out.cookies.length, 1);
    assert.strictEqual(out.localStorage, null);
  });
});

describe('applySession', () => {
  test('sets cookies, then a document-start storage script, on the given session', async () => {
    const cdp = fakeCdp();
    const res = await st.applySession(cdp, 'S1', {
      cookies: [{ name: 'sid', value: 'abc123', url: 'https://example.com/' }],
      localStorage: { origin: 'https://example.com', items: [['theme', 'dark'], ['bad', 1]] },
    });
    assert.deepStrictEqual(res, { cookies: 1, storageScriptId: '7', storageOrigin: 'https://example.com' });
    assert.deepStrictEqual(cdp.sent.map((s) => [s.method, s.sessionId]), [
      ['Network.setCookies', 'S1'], ['Page.addScriptToEvaluateOnNewDocument', 'S1'],
    ]);
    assert.deepStrictEqual(cdp.sent[0].params.cookies, [{ name: 'sid', value: 'abc123', url: 'https://example.com/' }]);

    // The script fills storage on that exact origin and nowhere else.
    const source = cdp.sent[1].params.source;
    for (const [origin, expected] of [['https://example.com', 'dark'], ['https://evil.com', undefined],
      ['http://example.com', undefined], ['https://sub.example.com', undefined]]) {
      const store = fakeStorage();
      vm.runInNewContext(source, { location: { origin }, window: { localStorage: store } });
      assert.strictEqual(store.map.get('theme'), expected, origin);
      assert.ok(!store.map.has('bad'));
    }
  });

  test('does nothing for an empty or missing collection', async () => {
    const cdp = fakeCdp();
    assert.deepStrictEqual(await st.applySession(cdp, 'S1', null), { cookies: 0, storageScriptId: null, storageOrigin: null });
    assert.deepStrictEqual(await st.applySession(cdp, 'S1', { cookies: [], localStorage: { origin: 'https://a.com', items: [] } }),
      { cookies: 0, storageScriptId: null, storageOrigin: null });
    assert.strictEqual(cdp.sent.length, 0);
  });

  test('the storage script survives awkward keys and values', () => {
    const items = [['__proto__', 'x'], ['quote"\'`', '</script> \n'], ['emoji', '\u{1F600}']];
    const store = fakeStorage();
    vm.runInNewContext(st.storageWriterScript('https://a.com', items), { location: { origin: 'https://a.com' }, window: { localStorage: store } });
    assert.deepStrictEqual([...store.map.entries()], items);
  });
});
