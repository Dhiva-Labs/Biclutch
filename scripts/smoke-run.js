'use strict';

// Smoke test: runs inside the app when started with --smoke.
// Exercises real navigation, adblock, stores, internal pages and the turbo
// downloader, saving screenshots as proof. Exits 0 on success.

const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { ENV_VARS } = require('../src/main/agent/clients');

const smokeOut = () => process.env.BICLUTCH_SMOKE_OUT || path.join(os.tmpdir(), 'biclutch-smoke');

/** The first program called `name` in PATH's absolute folders, or ''. */
function onPath(name, pathVar) {
  for (const dir of String(pathVar || '').split(path.delimiter)) {
    if (!dir || !path.isAbsolute(dir)) continue;
    const file = path.join(dir, name);
    try {
      if (fs.statSync(file).isFile()) {
        fs.accessSync(file, fs.constants.X_OK);
        return file;
      }
    } catch { /* not here */ }
  }
  return '';
}

/**
 * Points everything that locates other apps' settings and programs (the
 * connect hub's ENV_VARS, Claude Desktop's config) into `<out>/home` and
 * `<out>/bin` for the whole run: Settings > Agents and the connect hub
 * read those apps' config files as soon as they open. `<out>/bin` holds only
 * a link to bwrap (Linux), which GTK's image loader runs from PATH: without
 * it GTK aborts the app when it loads an icon on a display. Returns a
 * function that puts the environment back.
 */
function isolateAppConfigs(outDir) {
  const names = [...new Set([...ENV_VARS, 'BICLUTCH_CLAUDE_DESKTOP_CONFIG'])];
  const saved = {};
  for (const name of names) saved[name] = process.env[name];
  const bwrap = process.platform === 'linux' ? onPath('bwrap', process.env.PATH) : '';
  const home = path.join(outDir, 'home');
  const bin = path.join(outDir, 'bin');
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(bin, { recursive: true, force: true });
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(bin, { recursive: true });
  if (bwrap) {
    try { fs.symlinkSync(bwrap, path.join(bin, 'bwrap')); } catch (err) { console.log(`  note: could not link bwrap: ${err.message}`); }
  }
  for (const name of names) delete process.env[name];
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.XDG_CONFIG_HOME = path.join(home, '.config');
  process.env.APPDATA = path.join(home, 'AppData', 'Roaming');
  process.env.LOCALAPPDATA = path.join(home, 'AppData', 'Local');
  process.env.PATH = bin;
  return () => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
}

module.exports = async function smoke(ctx) {
  const outDir = smokeOut();
  fs.mkdirSync(outDir, { recursive: true });
  const restoreEnv = isolateAppConfigs(outDir);
  try {
    return await runSmoke(ctx, outDir);
  } finally {
    restoreEnv();
  }
};

// For test/r3-bridge.test.js.
module.exports.isolateAppConfigs = isolateAppConfigs;

async function runSmoke(ctx, outDir) {
  const { app } = require('electron');

  let failed = 0;
  let passed = 0;
  const t = async (name, fn) => {
    try {
      await fn();
      passed++;
      console.log('  PASS', name);
    } catch (err) {
      failed++;
      console.error('  FAIL', name, '—', err.message);
    }
  };

  const settle = (ms) => new Promise((r) => setTimeout(r, ms));
  const waitLoad = (wc, timeout = 30000) => new Promise((resolve, reject) => {
    if (!wc.isLoading()) return resolve();
    const to = setTimeout(() => reject(new Error('load timeout')), timeout);
    wc.once('did-stop-loading', () => { clearTimeout(to); resolve(); });
  });
  const shot = async (name, wc) => {
    const img = await wc.capturePage();
    fs.writeFileSync(path.join(outDir, name), img.toPNG());
  };

  console.log('[smoke] starting', ctx.product.name, ctx.product.version, '— output:', outDir);
  const w = ctx.wm.create({});
  await settle(1500);

  await t('chrome UI loaded', async () => {
    await waitLoad(w.chromeView.webContents);
  });

  await t('navigate to example.com', async () => {
    const tab = w.tabs.active;
    tab.load('https://example.com');
    await settle(300);
    await waitLoad(tab.wc);
    await settle(500);
    const title = tab.wc.getTitle();
    if (!/example/i.test(title)) throw new Error('unexpected title: ' + title);
  });

  await t('adblock engine blocks known ad/tracker URLs', async () => {
    if (!ctx.blocker.ready) throw new Error('engine not loaded');
    const cases = [
      ['https://securepubads.g.doubleclick.net/tag/js/gpt.js', 'script'],
      ['https://www.googletagmanager.com/gtm.js?id=GTM-XXXX', 'script'],
      ['https://connect.facebook.net/en_US/fbevents.js', 'script'],
    ];
    for (const [url, type] of cases) {
      if (!ctx.blocker.wouldBlock(url, type, 'https://example.com/')) {
        throw new Error('not blocked: ' + url);
      }
    }
  });

  await t('cosmetic blocking hides ad elements, in iframes too', async () => {
    // uBlock exempts localhost/127.0.0.1 from element hiding, so serve the
    // test page under a public-looking (reserved .example) hostname.
    const host = 'cosmetic.biclutch.example';
    const frame = '<div id="ad_banner">ad</div><div id="ok">content</div>';
    const page = `<div id="ok">content</div><iframe src="http://${host}/frame"></iframe>
      <script>setTimeout(() => { const d = document.createElement('div'); d.className = 'sponsored-post'; d.textContent = 'ad'; document.body.appendChild(d); }, 300);</script>`;
    const ses = w.tabs.active.wc.session;
    const { net } = require('electron');
    ses.protocol.handle('http', (req) => {
      const u = new URL(req.url);
      if (u.hostname !== host) return net.fetch(req, { bypassCustomProtocolHandlers: true });
      // The ad element is added after load, so the DOM watcher has to find it.
      return new Response(u.pathname === '/frame' ? frame : page, { headers: { 'content-type': 'text/html' } });
    });
    try {
      const tab = w.tabs.create(`http://${host}/`);
      await settle(300);
      await waitLoad(tab.wc);
      await settle(1200);
      const top = await tab.wc.executeJavaScript(`({
        ad: getComputedStyle(document.querySelector('.sponsored-post')).display,
        ok: getComputedStyle(document.getElementById('ok')).display,
        bridge: typeof window.biclutchPages,
      })`);
      if (top.ad !== 'none') throw new Error('late-added ad element still visible');
      if (top.ok === 'none') throw new Error('content element hidden');
      if (top.bridge !== 'undefined') throw new Error('internal-pages bridge exposed to a web page');
      const sub = tab.wc.mainFrame.frames[0];
      const inFrame = await sub.executeJavaScript(`getComputedStyle(document.getElementById('ad_banner')).display`);
      if (inFrame !== 'none') throw new Error('ad element in iframe still visible');
      w.tabs.close(tab.id);
    } finally {
      ses.protocol.unhandle('http');
    }
  });

  await t('redirect rules serve stand-ins instead of failing the request', async () => {
    // YouTube's ad_status.js check and gpt.js/analytics.js callers expect the
    // neutered resource to load; a failed request breaks pages or flags the
    // blocker.
    const host = 'stubs.biclutch.example';
    const page = `<script>
      window.results = {};
      const s = document.createElement('script');
      s.src = 'https://static.doubleclick.net/instream/ad_status.js';
      s.onload = () => { window.results.script = 'loaded:' + window.google_ad_status; };
      s.onerror = () => { window.results.script = 'error'; };
      document.head.appendChild(s);
      fetch('https://googleads.g.doubleclick.net/pagead/id', { credentials: 'include' })
        .then((r) => r.text().then((t) => { window.results.xhr = r.status + ':' + t.length; }))
        .catch((e) => { window.results.xhr = 'error:' + e.message; });
    </script>`;
    const ses = w.tabs.active.wc.session;
    const { net } = require('electron');
    ses.protocol.handle('http', (req) => {
      if (new URL(req.url).hostname !== host) return net.fetch(req, { bypassCustomProtocolHandlers: true });
      return new Response(page, { headers: { 'content-type': 'text/html', 'content-security-policy': "script-src 'unsafe-inline' https:; connect-src https:" } });
    });
    try {
      const tab = w.tabs.create(`http://${host}/`);
      await settle(300);
      await waitLoad(tab.wc);
      await settle(800);
      const r = await tab.wc.executeJavaScript('window.results');
      if (r.script !== 'loaded:1') throw new Error('ad_status.js stand-in: ' + r.script);
      if (r.xhr !== '200:0') throw new Error('pagead/id stand-in: ' + r.xhr);
      w.tabs.close(tab.id);
    } finally {
      ses.protocol.unhandle('http');
    }
  });

  await t('clearing one site removes its cookies and keeps other sites', async () => {
    const { clearSiteData } = require('../src/main/sitedata');
    const ses = w.tabs.active.wc.session;
    await ses.cookies.set({ url: 'https://a.reset.biclutch.example/', name: 'host_only', value: '1' });
    await ses.cookies.set({ url: 'https://reset.biclutch.example/', domain: '.reset.biclutch.example', name: 'whole_site', value: '1', secure: true });
    await ses.cookies.set({ url: 'https://keep.biclutch-other.example/', name: 'keep', value: '1' });
    const site = await clearSiteData(ses, 'https://a.reset.biclutch.example/watch?v=1');
    if (site !== 'biclutch.example' && site !== 'reset.biclutch.example') throw new Error('unexpected site: ' + site);
    const left = (await ses.cookies.get({})).map((c) => c.name);
    if (left.includes('host_only') || left.includes('whole_site')) throw new Error('site cookies survived: ' + left);
    if (!left.includes('keep')) throw new Error('another site lost its cookie');
    if (await clearSiteData(ses, 'biclutch://settings') !== null) throw new Error('cleared an internal page');
    await ses.cookies.remove('https://keep.biclutch-other.example/', 'keep');
  });

  await t('history recorded the visit', async () => {
    const rows = ctx.stores.history.query('example', 10);
    if (!rows.some((r) => r.url.includes('example.com'))) throw new Error('no history entry');
  });

  await t('bookmarks roundtrip', async () => {
    ctx.stores.bookmarks.add('https://example.com/', 'Example Domain');
    if (!ctx.stores.bookmarks.has('https://example.com/')) throw new Error('add failed');
    ctx.stores.bookmarks.remove('https://example.com/');
    if (ctx.stores.bookmarks.has('https://example.com/')) throw new Error('remove failed');
  });

  await t('settings roundtrip', async () => {
    ctx.stores.settings.set({ searchEngine: 'brave' });
    if (ctx.stores.settings.get().searchEngine !== 'brave') throw new Error('set failed');
    ctx.stores.settings.set({ searchEngine: 'ddg' });
  });

  await t('screenshots: example.com', async () => {
    await shot('content-example.png', w.tabs.active.wc);
    await shot('chrome-1.png', w.chromeView.webContents);
  });

  await t('other apps\' settings are looked for only inside the smoke home', async () => {
    const home = path.join(outDir, 'home');
    const inside = (file) => typeof file === 'string' && file.startsWith(home + path.sep);
    for (const c of ctx.clients.clients) {
      if (!inside(c.configPath())) throw new Error(`${c.id} reads ${c.configPath()}`);
    }
    const desktop = ctx.agents.desktopConfigPath();
    if (!inside(desktop)) throw new Error('Claude Desktop config: ' + desktop);
    const connected = ctx.clients.list().filter((c) => c.connected || c.error);
    if (connected.length) throw new Error('apps set up in an empty home: ' + JSON.stringify(connected));
  });

  await t('internal pages load (settings, home)', async () => {
    const tabS = w.tabs.create('biclutch://settings');
    await settle(300);
    await waitLoad(tabS.wc);
    await settle(500);
    await shot('content-settings.png', tabS.wc);
    const tabH = w.tabs.create('biclutch://home');
    await settle(300);
    await waitLoad(tabH.wc);
    await settle(500);
    await shot('content-home.png', tabH.wc);
    await shot('chrome-3tabs.png', w.chromeView.webContents);
  });

  await t('turbo download: segmented, byte-identical', async () => {
    const data = crypto.randomBytes(12 * 1024 * 1024);
    let rangeHits = 0;
    const server = http.createServer((req, res) => {
      const range = req.headers.range;
      if (range) {
        rangeHits++;
        const m = /bytes=(\d+)-(\d*)/.exec(range);
        const start = Number(m[1]);
        const end = m[2] ? Number(m[2]) : data.length - 1;
        res.writeHead(206, {
          'Content-Range': `bytes ${start}-${end}/${data.length}`,
          'Content-Length': end - start + 1,
          'Accept-Ranges': 'bytes',
          'Content-Type': 'application/octet-stream',
        });
        res.end(data.subarray(start, end + 1));
      } else {
        res.writeHead(200, { 'Content-Length': data.length, 'Accept-Ranges': 'bytes' });
        res.end(data);
      }
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const port = server.address().port;
    const dest = path.join(outDir, 'turbo-test.bin');
    try { fs.unlinkSync(dest); } catch { /* fresh */ }
    const { TurboDownload } = require('../src/main/turbo');
    const dl = new TurboDownload(`http://127.0.0.1:${port}/file.bin`, dest, { segments: 6 });
    const state = await dl.start();
    server.close();
    if (state !== 'done') throw new Error('final state: ' + state + (dl.error ? ' (' + dl.error + ')' : ''));
    const got = fs.readFileSync(dest);
    if (!got.equals(data)) throw new Error('bytes differ');
    if (rangeHits < 4) throw new Error('not segmented enough, range hits=' + rangeHits);
    fs.unlinkSync(dest);
  });

  await t('DoH configuration applies', async () => {
    if (!ctx.doh.apply(app, { mode: 'secure', provider: 'cloudflare' })) throw new Error('apply failed');
    ctx.doh.apply(app, ctx.stores.settings.get().doh);
  });

  await require('./smoke-tabstrip')(ctx, { t, settle, waitLoad });
  await require('./smoke-pagescroll')(ctx, { t, settle, waitLoad });
  await require('./smoke-agents-v2')(ctx, { t, w, settle, waitLoad, shot });
  await require('./smoke-takeover')(ctx, { t, w, settle, waitLoad, shot });
  await require('./smoke-hardening')(ctx, { t, w, settle, waitLoad, shot });
  await require('./smoke-agents')(ctx, { t, w, settle, waitLoad, shot });
  await require('./smoke-assistant')(ctx, { t, w, settle, waitLoad, shot });
  // Background mode needs the Obscura engine (BICLUTCH_OBSCURA_BIN); it skips itself without one.
  // A packaged build may leave the script out.
  if (fs.existsSync(path.join(__dirname, 'smoke-background.js'))) {
    await require('./smoke-background')(ctx, { t, w, settle, waitLoad, shot });
  }
  // Local pages, pop-ups, a page closing its tab, private and frame-less downloads, Turbo's network path.
  await require('./smoke-navigation')(ctx, { t, w, settle, waitLoad, shot });
  // The connect hub and the mode switch, with HOME and PATH in the output folder.
  await require('./smoke-clients')(ctx, { t, w, settle, waitLoad, shot });

  console.log(`[smoke] done: ${passed} passed, ${failed} failed`);
  return failed ? 1 : 0;
}
