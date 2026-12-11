'use strict';

// Smoke checks for security and privacy hardening, in the real app:
// WebRTC keeps local addresses private (and the setting applies live),
// third-party cookies on two hostnames (localhost and 127.0.0.1 are two
// sites) are sent by default and stripped when blocked, features with no
// prompt (sensors, idle detection, local fonts, devices, battery) are refused,
// agent-caused downloads wait for Allow or Deny, answered with the real
// buttons in the agent bar where the question must show (also for a tab with
// no page yet, one the agent let go of just before or while the question
// showed, and a tab a page it was using opened on a blocked site), "Save
// Image" from the page's own menu is not asked about, the downloads page
// warns before opening a program, Settings > Privacy saves
// through the page, and the opt-in update check sends nothing while off and
// no cookies when on. Everything is served from 127.0.0.1; nothing here
// reaches the internet.

const http = require('http');
const net = require('net');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { UpdateChecker } = require('../src/main/hardening');
const { PENDING_SUFFIX } = require('../src/main/downloads');

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}

/**
 * True for a loopback, private (RFC 1918), CGNAT, link-local or unique-local
 * address. 0.0.0.0, the SDP placeholder for "no address", is not one.
 */
function isLocalAddress(addr) {
  const a = String(addr || '').toLowerCase().replace(/^\[|\]$/g, '');
  const v4 = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(a);
  if (v4) {
    const [p, q] = [Number(v4[1]), Number(v4[2])];
    return p === 10 || p === 127 || (p === 172 && q >= 16 && q <= 31) || (p === 192 && q === 168)
      || (p === 169 && q === 254) || (p === 100 && q >= 64 && q <= 127);
  }
  if (a.includes(':')) return a === '::1' || /^f[cd]/.test(a) || /^fe[89ab]/.test(a);
  return false;
}

const RTC_GATHER = `(async () => {
  const pc = new RTCPeerConnection({ iceServers: [] });
  pc.createDataChannel('probe');
  const cands = [];
  pc.onicecandidate = (e) => { if (e.candidate && e.candidate.candidate) cands.push(e.candidate.candidate); };
  await pc.setLocalDescription(await pc.createOffer());
  await new Promise((resolve) => {
    const t = setTimeout(resolve, 4000);
    const done = () => { if (pc.iceGatheringState === 'complete') { clearTimeout(t); resolve(); } };
    pc.onicegatheringstatechange = done;
    done();
  });
  const sdp = pc.localDescription.sdp;
  pc.close();
  return { cands, sdp };
})()`;

/** The addresses an RTC probe exposed: candidate addresses and SDP connection lines. */
function rtcAddresses({ cands, sdp }) {
  const out = [];
  for (const c of cands) {
    const parts = c.split(/\s+/);
    if (parts[4]) out.push({ addr: parts[4], type: parts[7] || '' });
  }
  for (const m of String(sdp).matchAll(/c=IN IP[46] (\S+)/g)) out.push({ addr: m[1], type: 'sdp' });
  return out;
}

const PERMISSION_PROBE = `(async () => {
  const out = {};
  for (const n of ['accelerometer', 'gyroscope', 'magnetometer', 'idle-detection', 'window-management', 'local-fonts', 'clipboard-read']) {
    try { out['q:' + n] = (await navigator.permissions.query({ name: n })).state; } catch (e) { out['q:' + n] = 'error:' + e.name; }
  }
  try { out.fonts = (await window.queryLocalFonts()).length; } catch (e) { out.fonts = 'error:' + e.name; }
  try {
    await new Promise((resolve, reject) => {
      const s = new Accelerometer();
      s.onerror = (e) => reject(e.error);
      s.onreading = () => resolve();
      s.start();
      setTimeout(() => resolve(), 1500);
    });
    out.accelerometer = 'started';
  } catch (e) { out.accelerometer = 'error:' + (e && e.name); }
  try { out.idle = await IdleDetector.requestPermission(); } catch (e) { out.idle = 'error:' + e.name; }
  try { out.screens = (await window.getScreenDetails()).screens.length; } catch (e) { out.screens = 'error:' + e.name; }
  try { out.hid = (await navigator.hid.requestDevice({ filters: [] })).length; } catch (e) { out.hid = 'error:' + e.name; }
  try { await navigator.usb.requestDevice({ filters: [] }); out.usb = 'granted'; } catch (e) { out.usb = 'error:' + e.name; }
  try { await navigator.serial.requestPort(); out.serial = 'granted'; } catch (e) { out.serial = 'error:' + e.name; }
  out.battery = typeof navigator.getBattery;
  out.batteryEarly = window.batteryEarly;
  out.batteryFrame = await new Promise((resolve) => {
    const f = document.getElementById('xframe');
    const ask = () => f.contentWindow.postMessage('battery?', '*');
    addEventListener('message', (e) => { if (e.data && e.data.battery) resolve(e.data.battery); });
    if (f.dataset.loaded) ask(); else f.addEventListener('load', ask);
    setTimeout(() => resolve('no answer'), 3000);
  });
  const blank = document.createElement('iframe');
  document.body.appendChild(blank);
  out.batteryBlank = typeof blank.contentWindow.navigator.getBattery;
  const blank2 = document.createElement('iframe');
  document.body.appendChild(blank2);
  out.batteryBlankDoc = typeof blank2.contentDocument.defaultView.navigator.getBattery;
  const blank3 = document.createElement('iframe');
  document.body.appendChild(blank3);
  out.batteryBlankFrames = typeof window.frames[window.frames.length - 1].navigator.getBattery;
  return out;
})()`;

module.exports = async function hardeningSmoke(ctx, { t, w, settle, waitLoad, shot }) {
  const settings = ctx.stores.settings;
  const agents = ctx.agents;
  const ses = w.tabs.active.wc.session;
  const outDir = process.env.BICLUTCH_SMOKE_OUT || path.join(require('os').tmpdir(), 'biclutch-smoke');
  const dlDir = path.join(outDir, 'hardening-downloads');
  fs.rmSync(dlDir, { recursive: true, force: true });
  fs.mkdirSync(dlDir, { recursive: true });

  const saved = {
    privacy: { ...settings.get().privacy },
    downloadDir: settings.get().downloadDir,
    mode: settings.get().mode,
    confirmRisky: settings.get().agents.confirmRisky,
    updatesUrl: ctx.updates && ctx.updates.url,
    updatesData: ctx.stores.updates.get(),
  };
  settings.set({ downloadDir: dlDir });

  // ---------- one local server for every page ----------
  const seen = []; // { path, host, cookie }
  const updateRequests = []; // header objects
  const fileBody = crypto.randomBytes(200 * 1024);
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const host = String(req.headers.host || '').split(':')[0];
    const html = (body, extra = {}) => { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', ...extra }); res.end(body); };
    seen.push({ path: u.pathname + u.search, host, cookie: req.headers.cookie || '' });
    switch (u.pathname) {
      case '/rtc': return html('<title>rtc</title><p>WebRTC probe</p>');
      case '/perm': {
        const other = u.searchParams.get('other');
        return html(`<title>perm</title><script>window.batteryEarly = typeof navigator.getBattery;</script>
          <iframe id="xframe" src="http://${other}/perm-frame" onload="this.dataset.loaded=1"></iframe>`);
      }
      case '/perm-frame':
        return html(`<script>addEventListener('message', (e) => parent.postMessage({ battery: typeof navigator.getBattery }, '*'));</script>`);
      case '/set':
        return html('<p>first-party visit</p>', { 'Set-Cookie': ['tp_none=1; SameSite=None; Secure; Path=/', 'tp_lax=1; Path=/'] });
      case '/echo':
        res.writeHead(200, {
          'Content-Type': 'text/plain',
          'Access-Control-Allow-Origin': req.headers.origin || '*',
          'Access-Control-Allow-Credentials': 'true',
        });
        return res.end(req.headers.cookie || '');
      case '/frame': {
        const tag = u.searchParams.get('tag') || 'x';
        return html(`<script>
          document.cookie = 'js_${tag}=1; SameSite=None; Secure; path=/';
          parent.postMessage({ dc: document.cookie }, '*');
        </script>`, { 'Set-Cookie': `hdr_${tag}=1; SameSite=None; Secure; Path=/` });
      }
      case '/top': {
        const other = u.searchParams.get('other');
        const tag = u.searchParams.get('tag') || 'x';
        return html(`<title>top</title><script>
          window.out = {};
          addEventListener('message', (e) => { if (e.data && 'dc' in e.data) window.out.dc = e.data.dc; });
          fetch('http://${other}/echo?k=fetch-${tag}', { credentials: 'include' })
            .then((r) => r.text()).then((x) => { window.out.fetch = x; }).catch((e) => { window.out.fetch = 'error:' + e.message; });
        </script>
        <img src="http://${other}/echo?k=img-${tag}">
        <iframe src="http://${other}/frame?tag=${tag}"></iframe>`);
      }
      case '/dl':
        return html(`<title>files</title>
          <a id="big" href="/files/report.bin" download>report</a>
          <a id="tiny" href="/files/tiny.txt" download>tiny</a>
          <a id="other" href="/files/second.bin" download>second</a>
          <a id="setup" href="/files/setup.exe" download>setup</a>
          <a id="blank" href="/files/popup.bin" target="_blank">popup</a>
          <a id="slow" href="/files/slow.bin" download>slow</a>
          <a id="kept" href="/files/kept.bin" download>kept</a>`);
      case '/files/report.bin':
      case '/files/second.bin':
      case '/files/direct.bin':
      case '/files/kept.bin':
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': fileBody.length });
        return res.end(fileBody);
      case '/files/popup.bin':
      case '/files/away.bin':
        // Served as an attachment: a target=_blank link to it turns the new
        // tab's first navigation into a download.
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream', 'Content-Length': fileBody.length,
          'Content-Disposition': `attachment; filename="${path.basename(u.pathname)}"`,
        });
        return res.end(fileBody);
      case '/files/slow.bin':
        // The headers come 2 s late: long after a click settles, so the agent
        // can give the tab back before the download starts.
        setTimeout(() => {
          res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': fileBody.length });
          res.end(fileBody);
        }, 2000);
        return;
      case '/files/cat.png':
        // A tiny image for "Save Image" (downloadURL).
        res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': 8 });
        return res.end(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
      case '/files/tiny.txt':
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': 4 });
        return res.end('tiny');
      case '/files/setup.exe':
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': 2 });
        return res.end('MZ');
      case '/releases/latest':
        updateRequests.push({ ...req.headers });
        res.writeHead(200, { 'Content-Type': 'application/json', 'Set-Cookie': 'gh=1; Path=/' });
        return res.end(JSON.stringify({ tag_name: 'v99.0.0', html_url: 'https://evil.example/', draft: false, prerelease: false }));
      default:
        res.writeHead(404);
        return res.end();
    }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const A = `localhost:${port}`;
  const B = `127.0.0.1:${port}`;

  const open = async (url) => {
    const tab = w.tabs.create(url);
    await settle(300);
    await waitLoad(tab.wc);
    await settle(300);
    return tab;
  };
  const navigate = async (tab, url) => {
    tab.load(url);
    await settle(300);
    await waitLoad(tab.wc);
    await settle(300);
  };
  const setPrivacy = (patch) => {
    settings.set({ privacy: patch });
    ctx.applyPrivacy();
  };
  const until = async (fn, ms = 10000, what = 'condition') => {
    const end = Date.now() + ms;
    for (;;) {
      const v = await fn();
      if (v) return v;
      if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
      await settle(50);
    }
  };

  try {
    // ---------- WebRTC ----------
    await t('privacy: WebRTC shows no local network address by default', async () => {
      if (settings.get().privacy.webrtc !== 'protect') throw new Error('default is ' + settings.get().privacy.webrtc);
      const tab = await open(`http://${B}/rtc`);
      try {
        const res = await tab.wc.executeJavaScript(RTC_GATHER);
        const leaked = rtcAddresses(res).filter((x) => isLocalAddress(x.addr) || x.type === 'host');
        if (leaked.length) throw new Error('exposed: ' + JSON.stringify(leaked));
        console.log(`    protect: ${res.cands.length} candidates, sdp ${JSON.stringify(rtcAddresses(res).filter((x) => x.type === 'sdp'))}`);
      } finally {
        w.tabs.close(tab.id);
      }
    });

    await t('privacy: the WebRTC setting applies to an open tab without a reload', async () => {
      const tab = await open(`http://${B}/rtc`);
      try {
        // The policy reaches the page's renderer as an update of its
        // preferences, a moment after the setting changes.
        setPrivacy({ webrtc: 'default' });
        await settle(500);
        const open1 = await tab.wc.executeJavaScript(RTC_GATHER);
        const hosts = rtcAddresses(open1).filter((x) => x.type === 'host');
        console.log(`    default: ${hosts.length} host candidates (${hosts.filter((x) => isLocalAddress(x.addr)).length} with local addresses)`);
        if (!hosts.length) throw new Error('Chromium\'s default policy gathered no host candidates here, so the switch can\'t be told apart');
        setPrivacy({ webrtc: 'protect' });
        await settle(500);
        const again = await tab.wc.executeJavaScript(RTC_GATHER);
        const leaked = rtcAddresses(again).filter((x) => isLocalAddress(x.addr) || x.type === 'host');
        if (leaked.length) throw new Error('still exposed after protect: ' + JSON.stringify(leaked));
      } finally {
        setPrivacy({ webrtc: 'protect' });
        w.tabs.close(tab.id);
      }
    });

    // ---------- third-party cookies ----------
    const blockedAtLaunch = ctx.thirdPartyCookiesAtLaunch === 'block';
    const cookieRun = async (tag) => {
      const tab = await open(`http://${A}/top?other=${B}&tag=${tag}`);
      try {
        await until(async () => {
          const o = await tab.wc.executeJavaScript('window.out');
          return o && 'fetch' in o && 'dc' in o;
        }, 8000, 'the third-party probe');
        const out = await tab.wc.executeJavaScript('window.out');
        const req = (k) => (seen.find((s) => s.path === `/echo?k=${k}-${tag}`) || {}).cookie;
        const frameReq = (seen.find((s) => s.path === `/frame?tag=${tag}`) || {}).cookie;
        const jar = (await ses.cookies.get({ url: `http://${B}/` })).map((c) => c.name);
        return { img: req('img'), fetch: req('fetch'), frame: frameReq, dc: out.dc, jar };
      } finally {
        w.tabs.close(tab.id);
      }
    };

    await t('privacy: a first-party visit sets cookies on the second site', async () => {
      const tab = await open(`http://${B}/set`);
      w.tabs.close(tab.id);
      const names = (await ses.cookies.get({ url: `http://${B}/` })).map((c) => c.name);
      if (!names.includes('tp_none')) throw new Error('cookies: ' + names);
    });

    await t(`privacy: third-party cookies are ${blockedAtLaunch ? 'blocked (blocked at launch)' : 'sent by default (SSO keeps working)'}`, async () => {
      if (settings.get().privacy.thirdPartyCookies !== (blockedAtLaunch ? 'block' : 'allow')) {
        throw new Error('setting: ' + settings.get().privacy.thirdPartyCookies);
      }
      const r = await cookieRun('allow');
      console.log('    ' + JSON.stringify(r));
      if (blockedAtLaunch) {
        if (/tp_none/.test(r.img + r.fetch + r.frame + r.dc)) throw new Error('sent: ' + JSON.stringify(r));
        if (r.jar.includes('hdr_allow') || r.jar.includes('js_allow')) throw new Error('third-party frame set cookies: ' + r.jar);
      } else {
        for (const k of ['img', 'fetch', 'frame', 'dc']) if (!/tp_none=1/.test(r[k] || '')) throw new Error(`${k} lacks the cookie: ${JSON.stringify(r)}`);
        if (/tp_lax/.test(r.img + r.fetch + r.frame)) throw new Error('a SameSite=Lax cookie went cross-site');
      }
    });

    await t('privacy: blocking third-party cookies strips them from the next requests', async () => {
      setPrivacy({ thirdPartyCookies: 'block' });
      const r = await cookieRun('block');
      console.log('    ' + JSON.stringify(r));
      for (const k of ['img', 'fetch', 'frame']) if (r[k]) throw new Error(`${k} still carried cookies: ${JSON.stringify(r)}`);
      if (r.jar.includes('hdr_block')) throw new Error('a third-party response set a cookie');
      if (blockedAtLaunch && /tp_none|js_block/.test(r.dc || '')) throw new Error('frame script read cookies: ' + r.dc);
      // Without the launch switch, a third-party frame's own script still
      // sees its site's cookies until Biclutch restarts (Settings says so).
      if (!blockedAtLaunch) console.log(`    frame document.cookie before a restart: ${JSON.stringify(r.dc)}`);
    });

    await t('privacy: top-level visits keep their cookies while blocking', async () => {
      const before = seen.length;
      const tab = await open(`http://${B}/echo?k=top`);
      w.tabs.close(tab.id);
      const hit = seen.slice(before).find((s) => s.path === '/echo?k=top');
      if (!hit || !/tp_none=1/.test(hit.cookie)) throw new Error('top-level request lost its cookie: ' + JSON.stringify(hit));
    });

    await t('privacy: allowing them again sends them again', async () => {
      setPrivacy({ thirdPartyCookies: 'allow' });
      const r = await cookieRun('again');
      if (blockedAtLaunch) return; // the launch switch keeps blocking until a restart
      for (const k of ['img', 'fetch', 'frame']) if (!/tp_none=1/.test(r[k] || '')) throw new Error(`${k} lacks the cookie: ${JSON.stringify(r)}`);
    });

    // ---------- permissions ----------
    await t('privacy: sensors, idle detection, local fonts, devices, screens and battery are refused', async () => {
      const tab = await open(`http://${A}/perm?other=${B}`);
      try {
        tab.wc.focus();
        const r = await tab.wc.executeJavaScript(PERMISSION_PROBE, true);
        console.log('    ' + JSON.stringify(r));
        const bad = [];
        for (const n of ['accelerometer', 'gyroscope', 'magnetometer', 'idle-detection', 'window-management', 'local-fonts', 'clipboard-read']) {
          if (r['q:' + n] !== 'denied') bad.push(`${n}: ${r['q:' + n]}`);
        }
        if (r.fonts !== 0 && !/^error/.test(String(r.fonts))) bad.push('local fonts listed: ' + r.fonts);
        if (!/^error:NotAllowedError/.test(r.accelerometer)) bad.push('accelerometer: ' + r.accelerometer);
        if (r.idle !== 'denied' && !/^error/.test(r.idle)) bad.push('idle: ' + r.idle);
        if (!/^error/.test(String(r.screens))) bad.push('screens: ' + r.screens);
        if (r.hid !== 0 && !/^error/.test(String(r.hid))) bad.push('hid: ' + r.hid);
        if (!/^error/.test(r.usb)) bad.push('usb: ' + r.usb);
        if (!/^error/.test(r.serial)) bad.push('serial: ' + r.serial);
        for (const k of ['battery', 'batteryEarly', 'batteryFrame']) if (r[k] !== 'undefined') bad.push(`${k}: ${r[k]}`);
        // Known gap (docs/packaging.md): preloads don't run in a script-made about:blank frame.
        console.log(`    script-made about:blank frames: getBattery is ${r.batteryBlank} / ${r.batteryBlankDoc} / ${r.batteryBlankFrames}`);
        if (bad.length) throw new Error(bad.join('; '));
      } finally {
        w.tabs.close(tab.id);
      }
    });

    // ---------- downloads ----------
    const files = () => fs.readdirSync(dlDir).sort();
    const recByName = (name) => ctx.dl.list().find((r) => r.filename === name || r.filename === name.replace(/(\.\w+)$/, ' (1)$1'));
    let mcpPort = 0;
    // Tabs whose first navigation became a download: they stay blank, closed at the end.
    ctx.__hardeningBlankTabs = [];
    /**
     * Answers the question showing for `tabId` the way the person does: its
     * tab in front, the question in that window's agent bar (the full text
     * under it), then a real mouse click on Allow or Deny once armed. Fails
     * when the bar does not show it, or the page view or anything else covers
     * the button. `before` runs once the bar shows it (for a screenshot).
     * Returns what the bar showed.
     */
    const answerInChrome = async (tabId, allow, before) => {
      const ask = agents.pendingApproval(tabId);
      if (!ask) throw new Error('no question for tab ' + tabId);
      const found = agents.findTab(tabId);
      if (!found) throw new Error('no tab ' + tabId);
      const p = agents.statePayload(found.win);
      if (!p.tabs[tabId] || !p.tabs[tabId].pending || p.tabs[tabId].pending.id !== ask.id) {
        throw new Error('agent:state does not carry the question: ' + JSON.stringify(p.tabs[tabId] || null));
      }
      found.win.tabs.activate(tabId);
      const cwc = found.win.chromeView.webContents;
      const button = allow ? 'agentbar-allow' : 'agentbar-deny';
      let last = null;
      const ui = await until(async () => {
        last = await cwc.executeJavaScript(`(() => {
          const btn = document.getElementById(${JSON.stringify(button)});
          const box = btn.getBoundingClientRect();
          const x = box.left + box.width / 2;
          const y = box.top + box.height / 2;
          return {
            bar: !document.getElementById('agentbar').hidden,
            text: document.getElementById('agentbar-text').textContent,
            details: !document.getElementById('ask-details').hidden,
            head: document.getElementById('ask-details-head').textContent,
            full: document.getElementById('ask-details-text').textContent,
            shown: !btn.hidden, armed: !btn.disabled, x, y, bottom: box.bottom, width: box.width,
            onTop: document.elementFromPoint(x, y) === btn,
          };
        })()`);
        return last.bar && last.details && last.full === ask.text && last.shown && last.armed ? last : null;
      }, 5000, 'the question in the agent bar').catch((err) => { throw new Error(`${err.message}: ${JSON.stringify(last)}`); });
      // The page view starts below the bar, and nothing covers the button.
      if (!(ui.width > 0) || !(ui.bottom <= found.win.chromeHeight) || !ui.onTop) {
        throw new Error('the button is covered or out of view: ' + JSON.stringify({ ...ui, chromeHeight: found.win.chromeHeight }));
      }
      if (before) await before(found.win);
      const x = Math.round(ui.x);
      const y = Math.round(ui.y);
      cwc.sendInputEvent({ type: 'mouseMove', x, y });
      cwc.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 });
      cwc.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 });
      await until(() => { const now = agents.pendingApproval(tabId); return !now || now.id !== ask.id; }, 5000, `the click on ${allow ? 'Allow' : 'Deny'} to answer`);
      return { ask, ui };
    };

    await t('downloads: an agent-caused download waits for Allow, then saves under its real name', async () => {
      mcpPort = await freePort();
      settings.set({ mode: 'agents', agents: { port: mcpPort } });
      await agents.applyMode();
      if (!agents.status().running) throw new Error('agent connection not running: ' + agents.status().error);
      const tab = await open(`http://${B}/dl`);
      if (!agents.share(tab, w)) throw new Error('share refused');
      await tab.wc.executeJavaScript(`document.getElementById('big').click()`, true);
      const ask = await until(() => agents.pendingApproval(tab.id), 10000, 'the download question');
      const want = new RegExp(`^download "report\\.bin" \\(200 KB\\) from http://127\\.0\\.0\\.1:${port}$`);
      if (!want.test(ask.text)) throw new Error('question: ' + ask.text);
      const rec = recByName('report.bin');
      if (!rec || rec.state !== 'approval' || rec.byAgent !== true || rec.tabId !== tab.id) throw new Error('record: ' + JSON.stringify(rec));
      if (files().includes('report.bin')) throw new Error('saved under its real name before Allow');
      await settle(300);
      await shot('hardening-download-approval.png', w.chromeView.webContents);
      if (!agents.approve(ask.id, true, w)) throw new Error('answer not taken');
      await until(() => (recByName('report.bin') || {}).state === 'done', 15000, 'the download to finish');
      if (!fs.readFileSync(path.join(dlDir, 'report.bin')).equals(fileBody)) throw new Error('bytes differ');
      if (files().some((f) => f.endsWith(PENDING_SUFFIX))) throw new Error('holding file left: ' + files());
      ctx.__hardeningTab = tab;
    });

    await t('downloads: Deny cancels it and leaves no file, even with "Ask before risky actions" off', async () => {
      const tab = ctx.__hardeningTab;
      if (!tab) throw new Error('no shared tab from the step before');
      agents.setConfirmRisky(false);
      await tab.wc.executeJavaScript(`document.getElementById('other').click()`, true);
      const ask = await until(() => agents.pendingApproval(tab.id), 10000, 'the download question (always asked)');
      if (!/^download "second\.bin"/.test(ask.text)) throw new Error('question: ' + ask.text);
      if (!agents.approve(ask.id, false, w)) throw new Error('answer not taken');
      await until(() => (recByName('second.bin') || {}).state === 'cancelled', 10000, 'the download to be cancelled');
      await settle(500);
      if (files().some((f) => f.startsWith('second'))) throw new Error('file left: ' + files());
    });

    await t('downloads: a tiny agent download that finishes before the answer is deleted on Deny', async () => {
      const tab = ctx.__hardeningTab;
      await tab.wc.executeJavaScript(`document.getElementById('tiny').click()`, true);
      const ask = await until(() => agents.pendingApproval(tab.id), 10000, 'the download question');
      await settle(1000); // a 4-byte file has every chance to finish
      const rec = recByName('tiny.txt');
      console.log(`    tiny download while waiting: state ${rec && rec.state}, received ${rec && rec.received}, files ${JSON.stringify(files())}`);
      if (files().includes('tiny.txt')) throw new Error('saved under its real name before the answer');
      agents.approve(ask.id, false, w);
      await until(() => (recByName('tiny.txt') || {}).state === 'cancelled', 10000, 'the download to be cancelled');
      await settle(500);
      if (files().some((f) => f.startsWith('tiny'))) throw new Error('file left: ' + files());
    });

    await t('downloads: open_tab straight to a file waits for Allow, though the tab never commits a page', async () => {
      const tab = await agents.openTab(`http://${B}/files/direct.bin`);
      ctx.__hardeningBlankTabs.push(tab.id);
      const ask = await until(() => agents.pendingApproval(tab.id), 10000, 'the download question');
      const want = new RegExp(`^download "direct\\.bin" \\(200 KB\\) from http://127\\.0\\.0\\.1:${port}$`);
      if (!want.test(ask.text)) throw new Error('question: ' + ask.text);
      const rec = recByName('direct.bin');
      if (!rec || rec.state !== 'approval' || rec.byAgent !== true || rec.tabId !== tab.id) throw new Error('record: ' + JSON.stringify(rec));
      if (files().includes('direct.bin')) throw new Error('saved under its real name before Allow');
      if (!ctx.dl.agentList(tab.id).some((r) => r.filename === 'direct.bin')) throw new Error('missing from list_downloads');
      // The case under test: a tab with no address at all.
      if (tab.currentUrl() !== '') throw new Error(`the tab has an address, so this tests nothing: ${JSON.stringify(tab.currentUrl())}`);
      // The question shows in the bar though the tab has no page, and Allow there saves it.
      const { ui } = await answerInChrome(tab.id, true, (win) => shot('hardening-download-blank-tab.png', win.chromeView.webContents));
      if (!ui.text.startsWith(`Your agent wants to download from http://127.0.0.1:${port}`)) throw new Error('bar: ' + ui.text);
      // Still nothing for the agent: it may not use a tab with no page.
      if (agents.accessOf(tab)) throw new Error('the agent can use a tab with no page');
      await until(() => (recByName('direct.bin') || {}).state === 'done', 15000, 'the download to finish');
      if (!fs.readFileSync(path.join(dlDir, 'direct.bin')).equals(fileBody)) throw new Error('bytes differ');
      if (files().some((f) => f.endsWith(PENDING_SUFFIX))) throw new Error('holding file left: ' + files());
    });

    await t('downloads: a target=_blank file link the agent clicks waits for the person in the new tab', async () => {
      const tab = ctx.__hardeningTab;
      if (!tab) throw new Error('no shared tab from the steps before');
      const since = Date.now();
      // What a tool does before it clicks: the bridge then adopts the tab the click opens.
      agents.activity(tab.id, 'Clicking the popup link');
      await tab.wc.executeJavaScript(`document.getElementById('blank').click()`, true);
      const popupId = await until(() => agents.openedFrom(tab.id, since)[0], 5000, 'the new tab');
      ctx.__hardeningBlankTabs.push(popupId);
      const ask = await until(() => agents.pendingApproval(popupId), 10000, 'the download question');
      if (!/^download "popup\.bin" \(200 KB\) from http:\/\/127\.0\.0\.1:\d+$/.test(ask.text)) throw new Error('question: ' + ask.text);
      const rec = recByName('popup.bin');
      if (!rec || rec.state !== 'approval' || rec.byAgent !== true || rec.tabId !== popupId) throw new Error('record: ' + JSON.stringify(rec));
      if (files().includes('popup.bin')) throw new Error('saved under its real name before the answer');
      // Shown in the new tab's bar; Deny there cancels it.
      await answerInChrome(popupId, false);
      await until(() => (recByName('popup.bin') || {}).state === 'cancelled', 10000, 'the download to be cancelled');
      await settle(500);
      if (files().some((f) => f.startsWith('popup'))) throw new Error('file left: ' + files());
    });

    await t('downloads: a download that starts just after the agent let go of the tab waits, asked in that tab\'s bar; Allow saves it', async () => {
      const tab = await open(`http://${B}/dl`);
      try {
        if (!agents.share(tab, w)) throw new Error('share refused');
        // What a click tool does, then release_tab, before the server answers.
        agents.activity(tab.id, 'Clicking slow');
        await tab.wc.executeJavaScript(`document.getElementById('slow').click()`, true);
        await settle(300);
        agents.activity(tab.id, 'Giving the tab back', 'access');
        if (!agents.takeBack(tab, 'agent')) throw new Error('release refused');
        if (recByName('slow.bin')) throw new Error('the download started before the release; the step tests nothing');
        const ask = await until(() => agents.pendingApproval(tab.id), 10000, 'the question');
        if (ask.released !== true || ask.kind !== 'download') throw new Error('question: ' + JSON.stringify(ask));
        // Asked about, but not listed to the agent: it no longer holds the tab.
        const rec = recByName('slow.bin');
        if (!rec || rec.state !== 'approval' || rec.byAgent !== false || rec.maybeAgent !== true || rec.tabId !== tab.id) throw new Error('record: ' + JSON.stringify(rec));
        if (ctx.dl.agentList().some((r) => r.filename === 'slow.bin')) throw new Error('listed to the agent');
        if (files().includes('slow.bin')) throw new Error('saved under its real name before the answer');
        // The question gives the agent nothing back.
        if (agents.accessOf(tab) || agents.access.has(tab.id)) throw new Error('the agent has the tab again');
        const { ui } = await answerInChrome(tab.id, true, (win) => shot('hardening-download-after-release.png', win.chromeView.webContents));
        if (!/^A download from http:\/\/127\.0\.0\.1:\d+ started just after your agent let go of this tab/.test(ui.text)) throw new Error('bar: ' + ui.text);
        if (/Your agent wants/.test(ui.text + ui.head)) throw new Error('said to be the agent\'s wish: ' + ui.text + ' / ' + ui.head);
        await until(() => (recByName('slow.bin') || {}).state === 'done', 15000, 'the download to finish');
        if (!fs.readFileSync(path.join(dlDir, 'slow.bin')).equals(fileBody)) throw new Error('bytes differ');
        if (files().some((f) => f.endsWith(PENDING_SUFFIX))) throw new Error('holding file left: ' + files());
        await settle(300);
        if (!(await w.chromeView.webContents.executeJavaScript("document.getElementById('agentbar').hidden"))) throw new Error('the bar stayed after the answer');
      } finally {
        try { w.tabs.close(tab.id); } catch { /* closed */ }
      }
    });

    await t('downloads: a question showing when the agent lets go of the tab stays, saying the agent let go; Allow saves it', async () => {
      const tab = await open(`http://${B}/dl`);
      try {
        if (!agents.share(tab, w)) throw new Error('share refused');
        agents.activity(tab.id, 'Clicking kept');
        await tab.wc.executeJavaScript(`document.getElementById('kept').click()`, true);
        const ask = await until(() => agents.pendingApproval(tab.id), 10000, 'the question');
        if (ask.released) throw new Error('asked as released while held: ' + JSON.stringify(ask));
        w.tabs.activate(tab.id);
        const cwc = w.chromeView.webContents;
        await until(async () => (await cwc.executeJavaScript("document.getElementById('agentbar-text').textContent")).startsWith('Your agent wants to download'),
          5000, 'the agent\'s question in the bar');
        // release_tab while the question shows.
        agents.activity(tab.id, 'Giving the tab back', 'access');
        if (!agents.takeBack(tab, 'agent')) throw new Error('release refused');
        const kept = agents.pendingApproval(tab.id);
        if (!kept || kept.id !== ask.id || kept.released !== true || kept.kept !== true) throw new Error('question after release: ' + JSON.stringify(kept));
        if (agents.accessOf(tab) || agents.access.has(tab.id)) throw new Error('the agent has the tab again');
        const rec = recByName('kept.bin');
        if (!rec || rec.state !== 'approval' || rec.byAgent !== true) throw new Error('record: ' + JSON.stringify(rec));
        let title = '';
        const { ui } = await answerInChrome(tab.id, true, async () => {
          title = await cwc.executeJavaScript("document.getElementById('agentbar-allow').title");
        });
        // It started while the agent held the tab: not said to have started after.
        if (!/^Your agent let go of this tab, but a download from http:\/\/127\.0\.0\.1:\d+ is still waiting/.test(ui.text)) throw new Error('bar: ' + ui.text);
        if (title !== 'Save this download') throw new Error('Allow still says: ' + title);
        await until(() => (recByName('kept.bin') || {}).state === 'done', 15000, 'the download to finish');
        if (!fs.readFileSync(path.join(dlDir, 'kept.bin')).equals(fileBody)) throw new Error('bytes differ');
        if (files().some((f) => f.endsWith(PENDING_SUFFIX))) throw new Error('holding file left: ' + files());
      } finally {
        try { w.tabs.close(tab.id); } catch { /* closed */ }
      }
    });

    await t('downloads: a target=_blank link the agent clicks to a blocked site gives it nothing, and its download is asked about there', async () => {
      const opener = await open(`http://${B}/dl`);
      const blocked = agents.blockedHosts();
      let popupId = null;
      try {
        if (!agents.share(opener, w)) throw new Error('share refused');
        // localhost and 127.0.0.1 are two sites: block the other one.
        agents.setBlockedHosts([...blocked, 'localhost']);
        if (agents.accessOf(opener) !== 'shared') throw new Error('the opener lost access');
        await opener.wc.executeJavaScript(`(() => {
          const a = document.createElement('a');
          a.id = 'away'; a.href = 'http://${A}/files/away.bin'; a.target = '_blank'; a.textContent = 'away';
          document.body.appendChild(a);
        })()`);
        const since = Date.now();
        agents.activity(opener.id, 'Clicking away');
        await opener.wc.executeJavaScript(`document.getElementById('away').click()`, true);
        const rec = await until(() => recByName('away.bin'), 10000, 'the download to start');
        popupId = rec.tabId;
        if (!popupId || popupId === opener.id || !agents.findTab(popupId)) throw new Error('record: ' + JSON.stringify(rec));
        // The agent gets nothing: not adopted, no access, not listed.
        if (agents.openedFrom(opener.id, since).length || agents.access.has(popupId)) throw new Error('the agent got the blocked tab');
        if (rec.state !== 'approval' || rec.byAgent !== false || rec.maybeAgent !== true) throw new Error('record: ' + JSON.stringify(rec));
        if (ctx.dl.agentList().some((r) => r.filename === 'away.bin')) throw new Error('listed to the agent');
        const ask = await until(() => agents.pendingApproval(popupId), 10000, 'the question');
        if (ask.released !== true || ask.opened !== true) throw new Error('question: ' + JSON.stringify(ask));
        if (files().includes('away.bin')) throw new Error('saved under its real name before the answer');
        const { ui } = await answerInChrome(popupId, false, (win) => shot('hardening-download-blocked-popup.png', win.chromeView.webContents));
        if (!ui.text.startsWith(`A download from http://${A} started in a tab opened by a page your agent was using`)) throw new Error('bar: ' + ui.text);
        await until(() => (recByName('away.bin') || {}).state === 'cancelled', 10000, 'the download to be cancelled');
        if (recByName('away.bin').error !== 'You didn’t allow this download') throw new Error('error: ' + recByName('away.bin').error);
        await settle(500);
        if (files().some((f) => f.startsWith('away'))) throw new Error('file left: ' + files());
      } finally {
        agents.setBlockedHosts(blocked);
        if (popupId && agents.findTab(popupId)) { try { agents.findTab(popupId).win.tabs.close(popupId); } catch { /* closed */ } }
        try { w.tabs.close(opener.id); } catch { /* closed */ }
      }
    });

    await t('downloads: "Save Image" from the page\'s menu in a shared tab is not asked about; its mark covers that one download only', async () => {
      const tab = ctx.__hardeningTab;
      if (!tab || agents.accessOf(tab) !== 'shared') throw new Error('no shared tab from the steps before');
      const url = `http://${B}/files/cat.png`;
      // The page's own context menu (tabs.js, menus.js), with the native menu
      // swapped for a stub so nothing pops up; then its "Save Image" item.
      const { Menu } = require('electron');
      const realBuild = Menu.buildFromTemplate;
      let items = null;
      Menu.buildFromTemplate = (template) => { items = template; return { popup() { } }; };
      try {
        tab.wc.emit('context-menu', { preventDefault() { } }, {
          x: 1, y: 1, linkURL: '', srcURL: url, mediaType: 'image', selectionText: '', isEditable: false,
        });
      } finally {
        Menu.buildFromTemplate = realBuild;
      }
      const save = (items || []).find((i) => i && i.label === 'Save Image');
      if (!save) throw new Error('no "Save Image" item: ' + JSON.stringify((items || []).map((i) => i && (i.label || i.role || i.type))));
      save.click();
      // list() gives copies: look again each time.
      const mineNow = () => ctx.dl.list().find((r) => r.url === url);
      await until(() => (mineNow() || {}).state === 'done', 10000, 'the download to finish');
      const mine = mineNow();
      if (mine.byAgent !== false || mine.maybeAgent || agents.pendingApproval(tab.id)) throw new Error('asked: ' + JSON.stringify(mine));
      if (mine.filename !== 'cat.png') throw new Error('saved as ' + mine.filename);
      // Used up: the same download again, unmarked, is the agent's to ask about.
      tab.wc.downloadURL(url);
      const ask = await until(() => agents.pendingApproval(tab.id), 10000, 'the question for the unmarked one');
      if (!/^download "cat \(1\)\.png"/.test(ask.text)) throw new Error('question: ' + ask.text);
      if (!agents.approve(ask.id, false, w)) throw new Error('answer not taken');
      await until(() => ctx.dl.list().some((r) => r.url === url && r.byAgent === true && r.state === 'cancelled'), 10000, 'the second one to be cancelled');
    });

    await t('downloads: the person\'s own downloads are not asked about', async () => {
      const tab = ctx.__hardeningTab;
      agents.takeBack(tab, 'person');
      await tab.wc.executeJavaScript(`document.getElementById('setup').click()`, true);
      await until(() => (recByName('setup.exe') || {}).state === 'done', 10000, 'the download to finish');
      const rec = recByName('setup.exe');
      if (rec.byAgent !== false || agents.pendingApproval(tab.id)) throw new Error('asked: ' + JSON.stringify(rec));
      if (rec.dangerous !== true) throw new Error('setup.exe not flagged as a program');
      w.tabs.close(tab.id);
      ctx.__hardeningTab = null;
    });

    await t('downloads: the downloads page warns before opening a program', async () => {
      const tab = await open('biclutch://downloads');
      try {
        const clicked = await tab.wc.executeJavaScript(`(() => {
          const row = [...document.querySelectorAll('#list .row')].find((r) => r.querySelector('.label').textContent.startsWith('setup.exe'));
          if (!row) return 'no row';
          const flag = row.querySelector('.dl-flag');
          const open = [...row.querySelectorAll('button')].find((b) => b.textContent === 'Open');
          if (!open) return 'no Open button';
          open.click();
          return flag ? 'ok' : 'no flag';
        })()`, true);
        if (clicked !== 'ok') throw new Error(clicked);
        const warn = await until(() => tab.wc.executeJavaScript(`(() => {
          const box = document.querySelector('.dl-warning');
          return box ? box.textContent : '';
        })()`), 3000, 'the warning');
        if (!/runs it on your computer/.test(warn) || !/Open anyway/.test(warn)) throw new Error('warning: ' + warn);
        await shot('hardening-downloads-warning.png', tab.wc);
        // Leave without opening it.
        await tab.wc.executeJavaScript(`[...document.querySelectorAll('.dl-warning button')].find((b) => /Don/.test(b.textContent)).click()`, true);
        await settle(900);
        const still = await tab.wc.executeJavaScript(`!!document.querySelector('.dl-warning')`);
        if (still) throw new Error('warning did not close');
      } finally {
        w.tabs.close(tab.id);
      }
    });

    // ---------- Settings > Privacy and the update check ----------
    await t('privacy: the update check sends nothing while it is off', async () => {
      if (settings.get().privacy.updateCheck !== false) throw new Error('on by default');
      ctx.updates.url = `http://${B}/releases/latest`;
      const res = await ctx.updates.checkIfDue({ force: true });
      if (res.reason !== 'off') throw new Error('result: ' + JSON.stringify(res));
      await settle(300);
      if (updateRequests.length) throw new Error('requests sent: ' + updateRequests.length);
    });

    await t('privacy: Settings saves the privacy switches and refuses unknown values', async () => {
      // Start from the mode Biclutch launched with: no restart note.
      const launch = blockedAtLaunch ? 'block' : 'allow';
      const other = blockedAtLaunch ? 'allow' : 'block';
      setPrivacy({ thirdPartyCookies: launch });
      const tab = await open('biclutch://settings');
      const noteText = () => tab.wc.executeJavaScript(`(() => { const n = document.getElementById('thirdPartyCookiesRestart'); return n.hidden ? '' : n.textContent; })()`);
      try {
        const has = await tab.wc.executeJavaScript(`['thirdPartyCookies', 'webrtcProtect', 'updateCheck'].map((id) => !!document.getElementById(id))`);
        if (has.includes(false)) throw new Error('rows: ' + has);
        if (await noteText()) throw new Error('restart note shown with the launch setting');
        await tab.wc.executeJavaScript(`document.getElementById('thirdPartyCookies').click()`, true);
        await until(() => settings.get().privacy.thirdPartyCookies === other, 3000, 'the cookie setting');
        const note = await until(noteText, 3000, 'the restart note');
        if (!/restart Biclutch/i.test(note)) throw new Error('note: ' + note);
        await tab.wc.executeJavaScript(`document.getElementById('thirdPartyCookies').click()`, true);
        await until(() => settings.get().privacy.thirdPartyCookies === launch, 3000, 'the cookie setting back');
        await until(async () => !(await noteText()), 3000, 'the restart note to go');
        const res = await tab.wc.executeJavaScript(`biclutchPages.invoke('pages:set-settings', { privacy: { thirdPartyCookies: 'evil', webrtc: 'default', other: 1 } })`);
        const p = settings.get().privacy;
        if (p.thirdPartyCookies !== launch || p.webrtc !== 'default' || 'other' in p) throw new Error('stored: ' + JSON.stringify(p));
        if (res.agents.token !== undefined) throw new Error('the reply carried the agent token');
        const bogus = await tab.wc.executeJavaScript(`biclutchPages.invoke('pages:set-settings', { privacy: 'block' }).then((r) => r.privacy)`);
        if (JSON.stringify(bogus) !== JSON.stringify(settings.get().privacy)) throw new Error('changed by a bad patch');
        setPrivacy({ webrtc: 'protect' });
      } finally {
        w.tabs.close(tab.id);
      }
    });

    await t('privacy: turning on the update check asks once, with no cookies, and shows the link', async () => {
      // A cookie for the update server's host that must not be sent.
      await ses.cookies.set({ url: `http://${B}/`, name: 'must_not_leak', value: '1' });
      ctx.stores.updates.replace({ checkedAt: 0, latest: '', url: '', error: '' });
      const tab = await open('biclutch://settings');
      try {
        await tab.wc.executeJavaScript(`document.getElementById('updateCheck').click()`, true);
        const status = await until(() => tab.wc.executeJavaScript(`(() => {
          const s = document.getElementById('updateStatus');
          const a = document.getElementById('updateLink');
          return /available/.test(s.textContent) ? { text: s.textContent, href: a.href, linkShown: !a.hidden } : null;
        })()`), 15000, 'the update status');
        await tab.wc.executeJavaScript(`document.getElementById('thirdPartyCookies').closest('.card').scrollIntoView()`);
        await settle(200);
        await shot('hardening-settings-privacy.png', tab.wc);
        if (status.text !== `${ctx.product.name} 99.0.0 is available`) throw new Error('status: ' + JSON.stringify(status));
        if (status.href !== 'https://github.com/Dhiva-Labs/Biclutch/releases/tag/v99.0.0' || !status.linkShown) throw new Error('link: ' + JSON.stringify(status));
        if (updateRequests.length !== 1) throw new Error('requests: ' + updateRequests.length);
        const hdr = updateRequests[0];
        console.log('    update request headers: ' + JSON.stringify(Object.fromEntries(Object.entries(hdr).filter(([k]) => k !== 'host').sort())));
        if (hdr.cookie) throw new Error('sent a cookie: ' + hdr.cookie);
        if (hdr['user-agent'] !== 'Biclutch') throw new Error('user agent: ' + hdr['user-agent']);
        if (hdr['accept-language'] && hdr['accept-language'] !== 'en') throw new Error('accept-language: ' + hdr['accept-language']);
        if (hdr.referer || hdr.origin) throw new Error('referer/origin sent');
        const extra = Object.keys(hdr).filter((k) => !['host', 'connection', 'accept', 'user-agent', 'accept-encoding', 'accept-language',
          'sec-fetch-site', 'sec-fetch-mode', 'sec-fetch-dest', 'priority'].includes(k));
        if (extra.length) throw new Error('unexpected headers: ' + extra);
        // Its reply's cookie stayed out of the browsing session.
        if ((await ses.cookies.get({ name: 'gh' })).length) throw new Error('the reply set a cookie in the browsing session');
        // A second turn-on within a day asks nothing.
        await tab.wc.executeJavaScript(`document.getElementById('updateCheck').click()`, true);
        await until(() => settings.get().privacy.updateCheck === false, 3000, 'off');
        const hidden = await tab.wc.executeJavaScript(`document.getElementById('updateStatus').hidden && document.getElementById('updateLink').hidden`);
        if (!hidden) throw new Error('status still shown while off');
        await tab.wc.executeJavaScript(`document.getElementById('updateCheck').click()`, true);
        await until(() => settings.get().privacy.updateCheck === true, 3000, 'on');
        await settle(500);
        if (updateRequests.length !== 1) throw new Error('asked again within a day: ' + updateRequests.length);
      } finally {
        w.tabs.close(tab.id);
        await ses.cookies.remove(`http://${B}/`, 'must_not_leak').catch(() => { });
      }
    });
  } finally {
    if (ctx.__hardeningTab) { try { w.tabs.close(ctx.__hardeningTab.id); } catch { /* closed */ } }
    delete ctx.__hardeningTab;
    for (const id of ctx.__hardeningBlankTabs || []) {
      const found = agents.findTab(id);
      if (found) { try { found.win.tabs.close(id); } catch { /* closed */ } }
    }
    delete ctx.__hardeningBlankTabs;
    settings.set({ privacy: saved.privacy, downloadDir: saved.downloadDir });
    ctx.applyPrivacy();
    if (ctx.updates) ctx.updates.url = saved.updatesUrl;
    ctx.stores.updates.replace(saved.updatesData);
    if (typeof saved.confirmRisky === 'boolean') agents.setConfirmRisky(saved.confirmRisky);
    else settings.set({ agents: { confirmRisky: true } });
    if (settings.get().mode !== saved.mode) {
      settings.set({ mode: saved.mode });
      await agents.applyMode();
    }
    for (const c of await ses.cookies.get({})) {
      if (c.domain === '127.0.0.1' || c.domain === 'localhost') {
        await ses.cookies.remove(`http://${c.domain}${c.path || '/'}`, c.name).catch(() => { });
      }
    }
    // A download Chromium paused or cancelled can leave its connection open,
    // and close() waits for every open connection.
    server.closeAllConnections();
    await new Promise((r) => { server.close(() => r()); setTimeout(r, 3000).unref(); });
  }
};
