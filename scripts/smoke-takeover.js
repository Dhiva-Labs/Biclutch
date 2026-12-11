'use strict';

// Smoke tests for Take over, the bot-block note and agent-server.json, run
// inside the app by scripts/smoke-run.js. They drive the real MCP endpoint
// and the real stdio bridge against local test pages. The background-tab
// parts need the Obscura engine (BICLUTCH_OBSCURA_BIN) and skip without it.

const http = require('http');
const net = require('net');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { PassThrough } = require('stream');
const { spawnSync } = require('child_process');

const HOME_PAGE = (cookie) => `<!doctype html>
<html><head><meta charset="utf-8"><title>Take over test</title></head>
<body>
  <h1>Take over test</h1>
  <p id="sid">sid: ${/(?:^|;\s*)sid=abc123(?:;|$)/.test(cookie) ? 'yes' : 'no'}</p>
  <p id="bg">background cookie: ${/(?:^|;\s*)bgonly=1(?:;|$)/.test(cookie) ? 'yes' : 'no'}</p>
  <p><a href="/home">Home</a></p>
</body></html>`;

const UPLOAD_PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><title>Upload test</title></head>
<body>
  <label for="f">Attach files</label>
  <input type="file" id="f" multiple onchange="document.getElementById('out').textContent = String(this.files.length)">
  <p id="out">0</p>
</body></html>`;

const BLOCKED_PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><title>Just a moment...</title></head>
<body><div id="challenge-form"><p>Verify you are human by completing the action below.</p></div></body></html>`;

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}

/**
 * The pid of a child that has already exited. It runs the system shell by
 * its full path (PATH is an empty folder during the smoke run), never the
 * app binary: in a packaged build ELECTRON_RUN_AS_NODE is off, so that would
 * start a second Biclutch.
 */
function deadPid() {
  const shell = process.platform === 'win32'
    ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe')
    : '/bin/sh';
  const args = process.platform === 'win32' ? ['/d', '/c', 'exit 0'] : ['-c', 'exit 0'];
  const res = spawnSync(shell, args, { stdio: 'ignore', windowsHide: true });
  const pid = res.pid;
  if (res.error || !Number.isInteger(pid) || pid <= 0) {
    throw new Error('no pid from the child: ' + ((res.error && res.error.message) || String(pid)));
  }
  return pid;
}

/** One ping through the real stdio bridge; resolves { reply, fetched } (fetched: whether anything was sent). */
async function stdioPing(settingsFile) {
  const { runStdioBridge } = require('../src/main/agent/stdio-bridge');
  const input = new PassThrough();
  const output = new PassThrough();
  let out = '';
  let fetched = 0;
  output.on('data', (c) => { out += c; });
  const done = runStdioBridge({
    settingsFile,
    input,
    output,
    errorLog: () => { },
    fetchImpl: (...args) => { fetched++; return fetch(...args); },
  });
  input.end(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' })}\n`);
  await done;
  return { reply: JSON.parse(out.trim()), fetched };
}

module.exports = async function takeoverSmoke(ctx, { t, w, settle, waitLoad, shot }) {
  const { app, session } = require('electron');
  const agents = ctx.agents;
  const settings = ctx.stores.settings;
  const binary = process.env.BICLUTCH_OBSCURA_BIN;
  const haveEngine = !!binary && fs.existsSync(binary);
  const allowBefore = process.env.BICLUTCH_OBSCURA_ALLOW_PRIVATE;
  // The test pages are on 127.0.0.1, which the engine refuses to load otherwise.
  process.env.BICLUTCH_OBSCURA_ALLOW_PRIVATE = '1';

  const site = http.createServer((req, res) => {
    const route = req.url.split('?')[0];
    if (route === '/login') {
      // Signs in inside the page: the cookie exists only where this ran.
      res.writeHead(302, { Location: '/home', 'Set-Cookie': 'bgonly=1; Path=/' });
      res.end();
      return;
    }
    if (route === '/other') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Set-Cookie': 'othersite=1; Path=/' });
      res.end('<!doctype html><html><head><title>Other site</title></head><body><p>Another site</p><p><a href="/home">Home</a></p></body></html>');
      return;
    }
    if (route === '/slow') {
      // Answers late: Chromium gives a shown tab keyboard focus when this page commits.
      setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><title>Slow page</title><input id="q" autofocus>');
      }, 1500);
      return;
    }
    if (route === '/upload') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(UPLOAD_PAGE);
      return;
    }
    if (route === '/blocked') {
      res.writeHead(403, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(BLOCKED_PAGE);
      return;
    }
    if (route === '/chips-top') {
      // Served on localhost: its frame on 127.0.0.1 is another site.
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      const frame = req.url.includes('clear') ? 'chips-clear' : 'chips';
      res.end(`<!doctype html><title>Embeds</title><iframe src="http://127.0.0.1:${req.socket.localPort}/${frame}"></iframe>`);
      return;
    }
    if (route === '/chips' || route === '/chips-clear') {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Set-Cookie': `chipsid=${route === '/chips' ? 'under-localhost' : '; Max-Age=0'}; Secure; SameSite=None; Partitioned; Path=/`,
      });
      res.end('<!doctype html><p>embedded</p>');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(HOME_PAGE(req.headers.cookie || ''));
  });
  await new Promise((r) => site.listen(0, '127.0.0.1', r));
  const port = site.address().port;
  const base = `http://127.0.0.1:${port}`;
  const ses = session.defaultSession;
  await ses.cookies.set({ url: `${base}/`, name: 'sid', value: 'abc123' });

  const mcpPort = await freePort();
  settings.set({ mode: 'agents', agents: { port: mcpPort } });
  await agents.applyMode();
  const endpoint = `http://127.0.0.1:${mcpPort}/mcp`;
  const token = () => settings.get().agents.token;
  let rpcId = 0;
  const call = async (name, args = {}) => {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${token()}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method: 'tools/call', params: { name, arguments: args } }),
    });
    const json = await res.json();
    if (json.error) throw new Error(`${name}: ${json.error.message}`);
    return json.result;
  };
  const text = (result) => (result.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('\n');
  const callOk = async (name, args) => {
    const r = await call(name, args);
    if (r.isError) throw new Error(`${name} failed: ${text(r)}`);
    return r;
  };
  const chrome = (js) => w.chromeView.webContents.executeJavaScript(js);
  const chromeOf = (win) => (js) => win.chromeView.webContents.executeJavaScript(js);
  const opened = [];

  try {
    await t('take over: agent-server.json names this process and the port while agents mode listens', async () => {
      if (!agents.status().running) throw new Error('the agent connection is not running: ' + agents.status().error);
      const file = path.join(app.getPath('userData'), 'agent-server.json');
      if (agents.serverFilePath() !== file) throw new Error('serverFilePath: ' + agents.serverFilePath());
      const info = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (info.pid !== process.pid || info.port !== mcpPort || !(info.startedAt > 0)) throw new Error('agent-server.json: ' + JSON.stringify(info));
      if (process.platform !== 'win32' && (fs.statSync(file).mode & 0o777) !== 0o600) {
        throw new Error('mode ' + (fs.statSync(file).mode & 0o777).toString(8));
      }
    });

    await t('take over: the stdio bridge connects, and refuses (sending nothing) when agent-server.json is missing or its pid is dead', async () => {
      const settingsFile = path.join(app.getPath('userData'), 'settings.json');
      const serverFile = path.join(app.getPath('userData'), 'agent-server.json');
      settings.flush();
      const ok = await stdioPing(settingsFile);
      if (!ok.reply.result || ok.fetched !== 1) throw new Error('with the file: ' + JSON.stringify(ok));
      const saved = fs.readFileSync(serverFile);
      try {
        fs.rmSync(serverFile);
        const missing = await stdioPing(settingsFile);
        if (!missing.reply.error || !/not running/.test(missing.reply.error.message) || missing.fetched !== 0) {
          throw new Error('without the file: ' + JSON.stringify(missing));
        }
        fs.writeFileSync(serverFile, JSON.stringify({ pid: deadPid(), port: mcpPort, startedAt: Date.now() }), { mode: 0o600 });
        const dead = await stdioPing(settingsFile);
        if (!dead.reply.error || !/not running/.test(dead.reply.error.message) || dead.fetched !== 0) {
          throw new Error('with a dead pid: ' + JSON.stringify(dead));
        }
      } finally {
        fs.writeFileSync(serverFile, saved, { mode: 0o600 });
      }
      const again = await stdioPing(settingsFile);
      if (!again.reply.result) throw new Error('after restoring: ' + JSON.stringify(again));
    });

    await t('take over: upload_file asks with "ask before risky actions" off; the site stays in sight above a long, scrolling file list; the real Allow uploads', async () => {
      const r = text(await callOk('open_tab', { url: `${base}/upload` }));
      const id = Number((r.match(/^Opened tabId (\d+)/) || [])[1]);
      if (!id) throw new Error('open_tab: ' + r);
      opened.push(id);
      const found = agents.findTab(id);
      // The window the agent's tab opened in: its own agent bar shows the question.
      const chrome = chromeOf(found.win);
      found.win.tabs.activate(id);
      await waitLoad(found.tab.wc);
      // Ten files with long paths, one (where the file system allows it)
      // named to fake a line and turn text around.
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'biclutch-takeover-upload-'));
      const folder = path.join(dir, 'a-rather-long-folder-name-for-the-applications-sent-this-year');
      fs.mkdirSync(folder);
      const paths = [];
      for (let i = 0; i < 10; i++) {
        const p = path.join(folder, `cover-letter-and-references-for-application-number-${i}-final-version.pdf`);
        fs.writeFileSync(p, `file ${i}\n`);
        paths.push(p);
      }
      const sneaky = process.platform === 'win32' ? ''
        : path.join(folder, `cv.pdf\nto jobs.example ${String.fromCodePoint(0x202e)}fdp.exe`);
      if (sneaky) {
        fs.writeFileSync(sneaky, 'sneaky\n');
        paths[9] = sneaky;
      }
      const confirmBefore = agents.confirmRisky;
      agents.setConfirmRisky(false);
      try {
        const snap = text(await callOk('snapshot', { tabId: id }));
        const line = snap.split('\n').find((l) => /file "Attach files"/.test(l));
        const ref = line && (line.match(/\[((?:f\d+:)?e\d+)\]/) || [])[1];
        if (!ref) throw new Error('no file input in:\n' + snap);
        const pending = call('upload_file', { tabId: id, ref, paths });
        let ask = null;
        for (let end = Date.now() + 5000; !(ask = agents.pendingApproval(id)); await settle(20)) {
          if (Date.now() > end) throw new Error('not asked: ' + text(await pending));
        }
        if (ask.kind !== 'upload' || ask.site !== base) throw new Error('pending: ' + JSON.stringify(ask));
        if (!ask.text.endsWith(` to ${base}`) && !ask.text.startsWith(`upload to ${base}`)) throw new Error('text: ' + ask.text);
        if (sneaky && (/[\n\u2028]/.test(ask.text) || !ask.text.includes('cv.pdf\\nto jobs.example \\u202efdp.exe'))) {
          throw new Error('the sneaky name is not shown escaped: ' + ask.text);
        }
        await settle(400);
        const ui = await chrome(`(() => {
          const head = document.getElementById('ask-details-head');
          const list = document.getElementById('ask-details-text');
          const bar = document.getElementById('agentbar-text');
          const box = head.getBoundingClientRect();
          return {
            details: !document.getElementById('ask-details').hidden,
            head: head.textContent, text: list.textContent, bar: bar.textContent,
            scrolls: list.scrollHeight > list.clientHeight + 4,
            headInView: box.height > 0 && box.top >= 0 && box.bottom <= window.innerHeight,
            allow: !document.getElementById('agentbar-allow').hidden, deny: !document.getElementById('agentbar-deny').hidden,
          };
        })()`);
        if (!ui.details || ui.text !== ask.text || !ui.allow || !ui.deny) throw new Error('chrome: ' + JSON.stringify(ui));
        if (ui.head !== `Your agent wants to upload to ${base}:` || !ui.headInView) throw new Error('details head: ' + JSON.stringify(ui));
        if (!ui.bar.startsWith(`Your agent wants to upload to ${base}`)) throw new Error('bar: ' + ui.bar);
        if (!ui.scrolls) throw new Error('the list was expected to be long enough to scroll: ' + JSON.stringify(ui));
        await shot('takeover-upload-question.png', found.win.chromeView.webContents);
        agents.approve(ask.id, false, found.win);
        const res = await pending;
        if (!res.isError) throw new Error('uploaded without a yes: ' + text(res));
        if ((await found.tab.wc.executeJavaScript("document.getElementById('out').textContent")) !== '0') throw new Error('the page got files');
        await settle(300);
        if (!(await chrome("document.getElementById('ask-details').hidden"))) throw new Error('the details stayed');
        const logged = agents.activityLog().find((e) => e.tabId === id && e.kind === 'approval');
        if (!logged || logged.ask !== 'upload' || !logged.text.includes('application-number-3') || !logged.text.includes(base)) {
          throw new Error('log: ' + JSON.stringify(logged));
        }

        // Too long to show in full: never cut, never shown, answered no and logged with its site.
        const long = `/home/ann/${'very-deep-folder-name/'.repeat(17)}file`;
        const huge = `upload ${Array.from({ length: 10 }, (_, i) => `"${long}-${i}.pdf" (1 KB)`).join(', ')} to ${base}`;
        if ((await agents.requestApproval(id, huge, { always: true, kind: 'upload' })) !== false) throw new Error('a too-long question was not a no');
        if (agents.pendingApproval(id)) throw new Error('a too-long question was shown');
        const tooLong = agents.activityLog().find((e) => e.tabId === id && e.kind === 'denied' && /^Not asked, too long/.test(e.text));
        if (!tooLong || !tooLong.text.endsWith(`to ${base}`)) throw new Error('too-long log: ' + JSON.stringify(tooLong));

        // One file, allowed the way the person does: a real click on Allow in the agent bar, once armed.
        const one = call('upload_file', { tabId: id, ref, paths: [paths[0]] });
        let ask1 = null;
        for (let end = Date.now() + 5000; !(ask1 = agents.pendingApproval(id)); await settle(20)) {
          if (Date.now() > end) throw new Error('not asked: ' + text(await one));
        }
        let btn = null;
        for (let end = Date.now() + 5000; ; await settle(50)) {
          btn = await chrome(`(() => {
            const b = document.getElementById('agentbar-allow');
            const box = b.getBoundingClientRect();
            const x = box.left + box.width / 2;
            const y = box.top + box.height / 2;
            return {
              bar: !document.getElementById('agentbar').hidden, full: document.getElementById('ask-details-text').textContent,
              shown: !b.hidden, armed: !b.disabled, x, y, bottom: box.bottom, width: box.width, onTop: document.elementFromPoint(x, y) === b,
            };
          })()`);
          if (btn.bar && btn.shown && btn.armed && btn.full === ask1.text) break;
          if (Date.now() > end) throw new Error('the question is not in the agent bar: ' + JSON.stringify(btn));
        }
        // The page view starts below the bar, and nothing covers the button.
        if (!(btn.width > 0) || !(btn.bottom <= found.win.chromeHeight) || !btn.onTop) {
          throw new Error('Allow is covered or out of view: ' + JSON.stringify({ ...btn, chromeHeight: found.win.chromeHeight }));
        }
        const cwc = found.win.chromeView.webContents;
        const [x, y] = [Math.round(btn.x), Math.round(btn.y)];
        cwc.sendInputEvent({ type: 'mouseMove', x, y });
        cwc.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 });
        cwc.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 });
        const res1 = await one;
        if (res1.isError) throw new Error('upload after Allow failed: ' + text(res1));
        if ((await found.tab.wc.executeJavaScript("document.getElementById('out').textContent")) !== '1') throw new Error('the page did not get the file');
        if (!agents.activityLog().some((e) => e.tabId === id && e.kind === 'approval' && e.text.startsWith('You allowed: upload'))) {
          throw new Error('no "You allowed" line');
        }
      } finally {
        agents.setConfirmRisky(confirmBefore);
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    await t('take over: the bring_to_front tool makes a visible agent tab its window\'s active tab', async () => {
      const r = text(await callOk('open_tab', { url: `${base}/home` }));
      const id = Number((r.match(/^Opened tabId (\d+)/) || [])[1]);
      if (!id) throw new Error('open_tab: ' + r);
      opened.push(id);
      const found = agents.findTab(id);
      await waitLoad(found.tab.wc);
      // Not /other: its cookie would land in the person's session.
      const other = found.win.tabs.create(`${base}/home`);
      opened.push(other.id);
      await settle(300);
      found.win.tabs.activate(other.id);
      if (found.win.tabs.active.id !== other.id) throw new Error('the other tab did not become active');
      await waitLoad(other.wc);
      // The person types in their own tab; the agent has focused a link in its tab.
      other.wc.focus();
      await settle(150);
      // Only while this window has the keyboard: a page of a window in the background can still say it is focused.
      const personHadFocus = other.wc.isFocused() && found.win.win.isFocused();
      await found.tab.wc.executeJavaScript("document.querySelector('a').focus(); document.activeElement.tagName");
      const res = await callOk('bring_to_front', { tabId: id });
      if (found.win.tabs.active.id !== id) throw new Error('not active: ' + text(res));
      if (!/is now the active tab/.test(text(res))) throw new Error('result: ' + text(res));
      if (agents.accessOf(found.tab) !== 'agent') throw new Error('access changed');
      await settle(300);
      // The agent's tab never gets the keyboard, and what it focused is blurred.
      const { webContents } = require('electron');
      if (found.tab.wc.isFocused() || webContents.getFocusedWebContents() === found.tab.wc) throw new Error('the agent\'s tab took keyboard focus');
      if (personHadFocus && webContents.getFocusedWebContents() === found.tab.wc) throw new Error('focus moved to the agent\'s tab');
      const active = await found.tab.wc.executeJavaScript('document.activeElement && document.activeElement.tagName');
      if (active !== 'BODY') throw new Error('the agent\'s focused element kept focus: ' + active);
      // Where the keyboard went instead: the toolbar's spot that acts on no key.
      if (found.win === w && personHadFocus) {
        const parked = await chrome('document.activeElement && document.activeElement.id');
        if (parked !== 'focus-park') {
          const now = require('electron').webContents.getFocusedWebContents();
          throw new Error(`the toolbar's focus is on "${parked}" (focused page: ${now ? now.id : 'none'}, window focused: ${found.win.win.isFocused()})`);
        }
      }
      // The person was typing in the address bar: their text never loads in
      // the agent's tab. Only while this window has the keyboard: keys never
      // reach a window without it.
      if (found.win === w && w.win.isFocused()) {
        found.win.tabs.activate(other.id);
        w.focusOmni();
        await settle(200);
        await chrome("document.getElementById('omni').value = 'my private search'; document.getElementById('omni').dispatchEvent(new Event('input'))");
        const omniHadFocus = await chrome("document.activeElement === document.getElementById('omni')");
        const urlBefore = found.tab.wc.getURL();
        await callOk('bring_to_front', { tabId: id });
        await settle(300);
        const still = await chrome("document.activeElement === document.getElementById('omni')");
        if (omniHadFocus && still) throw new Error('the address bar kept the keyboard after the agent switched tabs');
        // Enter now reaches nothing that navigates.
        w.chromeView.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Enter' });
        w.chromeView.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Enter' });
        await settle(500);
        if (found.tab.wc.getURL() !== urlBefore) throw new Error('the agent\'s tab loaded ' + found.tab.wc.getURL());
      }
      // From the assistant panel too: the panel keeps the keyboard.
      found.win.tabs.activate(other.id);
      found.win.togglePanel(true);
      await settle(400);
      const panelWc = found.win.panelView.webContents;
      const panelHadFocus = panelWc.isFocused() && found.win.win.isFocused();
      await callOk('bring_to_front', { tabId: id });
      await settle(300);
      if (found.tab.wc.isFocused()) throw new Error('the agent\'s tab took focus from the panel');
      if (panelHadFocus && !panelWc.isFocused()) throw new Error('the panel lost focus');
      // Its next page commits well after that (the agent's navigate to a page
      // that answers late): the panel still keeps the keyboard.
      if (panelHadFocus) {
        await settle(1800);
        const went = text(await callOk('navigate', { tabId: id, url: `${base}/slow` }));
        await settle(400);
        if (found.tab.wc.isFocused() || webContents.getFocusedWebContents() === found.tab.wc) {
          throw new Error('the agent\'s tab took focus from the panel when its next page came: ' + went);
        }
        if (!panelWc.isFocused()) throw new Error('the panel lost focus when the agent\'s next page came');
      }
      found.win.togglePanel(false);
      const refused = await call('bring_to_front', { tabId: other.id });
      if (!refused.isError || found.win.tabs.active.id !== id) throw new Error('a tab the agent cannot use was brought forward: ' + text(refused));
      await call('release_tab', { tabId: id });
    });

    await t('take over: a visible agent tab shows Take over in the agent bar; Take over ends access and keeps the tab', async () => {
      const r = text(await callOk('open_tab', { url: `${base}/home` }));
      const m = r.match(/^Opened tabId (\d+)/);
      if (!m) throw new Error('open_tab: ' + r);
      const id = Number(m[1]);
      opened.push(id);
      const found = agents.findTab(id);
      if (!found || agents.accessOf(found.tab) !== 'agent') throw new Error('not an agent tab');
      found.win.tabs.activate(id);
      await settle(400);
      if (found.win === w) {
        const bar = await chrome(`({ takeover: !document.getElementById('agentbar-takeover').hidden,
          takeback: !document.getElementById('agentbar-takeback').hidden, bar: !document.getElementById('agentbar').hidden })`);
        if (!bar.bar || !bar.takeover || bar.takeback) throw new Error('agent bar: ' + JSON.stringify(bar));
        await shot('takeover-agentbar.png', w.chromeView.webContents);
      }
      const res = await agents.takeOver(found.win, id);
      if (!res || res.ok !== true || res.tabId !== id) throw new Error('takeOver: ' + JSON.stringify(res));
      if (agents.accessOf(found.tab)) throw new Error('still accessible');
      if (!found.win.tabs.byWebContentsId(id)) throw new Error('the tab was closed');
      if (found.win.tabs.active.id !== id) throw new Error('not shown');
      const after = await call('snapshot', { tabId: id });
      if (!after.isError || !/not shared with you/.test(text(after))) throw new Error('still usable: ' + text(after));
      if (!agents.activityLog().some((e) => e.tabId === id && e.text === 'You took over this tab')) throw new Error('no log line');
      await settle(200);
      if (found.win === w && !(await chrome("document.getElementById('agentbar').hidden"))) throw new Error('the agent bar still shows');
    });

    await t('take over: cookies copied back into the real session keep their scope, one per name, that site only', async () => {
      const { copyCookiesBack } = require('../src/main/agent/background/session-transfer');
      const site = 'https://www.takeover-smoke.example/';
      // The person's own domain cookie, changed in the engine.
      await ses.cookies.set({ url: 'https://takeover-smoke.example/', domain: 'takeover-smoke.example', name: 'tsid', value: 'old', secure: true });
      const engineJar = [
        { name: 'tsid', value: 'new', domain: 'takeover-smoke.example', path: '/', expires: -1, session: true, secure: true, httpOnly: false, sameSite: 'Lax' },
        { name: 'twide', value: '1', domain: 'takeover-smoke.example', path: '/', expires: -1, session: true, secure: true, httpOnly: false, sameSite: 'Lax' },
        { name: 'thost', value: '1', domain: 'www.takeover-smoke.example', path: '/', expires: -1, session: true, secure: true, httpOnly: false, sameSite: 'Lax' },
        { name: 'tother', value: '1', domain: 'elsewhere-smoke.example', path: '/', expires: -1, session: true, secure: true, httpOnly: false, sameSite: 'Lax' },
      ];
      try {
        const res = await copyCookiesBack(ses, engineJar, site, { cookieJar: () => agents._cookieJar() });
        if (res.copied !== 3 || res.failed !== 0) throw new Error('copied: ' + JSON.stringify(res));
        const all = await ses.cookies.get({});
        const mine = all.filter((c) => /takeover-smoke\.example$/.test(c.domain.replace(/^\./, '')));
        const by = (name) => mine.filter((c) => c.name === name);
        if (by('tsid').length !== 1 || by('tsid')[0].value !== 'new' || by('tsid')[0].hostOnly !== false) throw new Error('tsid: ' + JSON.stringify(by('tsid')));
        // A new cookie of the parent domain: the engine does not say it was a
        // domain cookie, so it comes back host-only on that domain, never
        // widened to every subdomain.
        if (by('twide').length !== 1 || by('twide')[0].hostOnly !== true || by('twide')[0].domain !== 'takeover-smoke.example') {
          throw new Error('twide: ' + JSON.stringify(by('twide')));
        }
        if (by('thost').length !== 1 || by('thost')[0].hostOnly !== true || by('thost')[0].domain !== 'www.takeover-smoke.example') {
          throw new Error('thost: ' + JSON.stringify(by('thost')));
        }
        if (all.some((c) => c.name === 'tother')) throw new Error('another site\'s cookie was set');
      } finally {
        for (const [url, name] of [['https://takeover-smoke.example/', 'tsid'], ['https://takeover-smoke.example/', 'twide'],
          ['https://www.takeover-smoke.example/', 'thost'], ['https://elsewhere-smoke.example/', 'tother']]) {
          await ses.cookies.remove(url, name).catch(() => { });
        }
      }
    });

    await t('take over: a partitioned cookie is never copied: the cookie jar read through Biclutch\'s own page names its partition', async () => {
      const { collectCookies } = require('../src/main/agent/background/session-transfer');
      const top = w.tabs.create(`http://localhost:${port}/chips-top`, { background: true });
      opened.push(top.id);
      await waitLoad(top.wc);
      await settle(800);
      try {
        // Electron's own cookie list has it, with nothing saying it is partitioned.
        const plain = await ses.cookies.get({ url: `${base}/` });
        if (!plain.some((c) => c.name === 'chipsid')) throw new Error('the partitioned cookie was not set: ' + plain.map((c) => c.name).join(', '));
        const jar = await agents._cookieJar();
        const chips = jar.find((c) => c.name === 'chipsid');
        if (!chips || !chips.partitionKey) throw new Error('no partition key: ' + JSON.stringify(chips));
        const copied = await collectCookies(ses, `${base}/`, { cookieJar: () => agents._cookieJar() });
        const names = copied.map((c) => c.name);
        if (names.includes('chipsid')) throw new Error('the partitioned cookie would be copied: ' + names.join(', '));
        if (!names.includes('sid')) throw new Error('the site\'s own cookie is missing: ' + names.join(', '));
        // Nothing is left attached to the toolbar.
        if (w.chromeView.webContents.debugger.isAttached()) throw new Error('the debugger is still attached to the toolbar');
      } finally {
        // The partitioned cookie goes, inside its own partition, so later tests do not see it.
        top.load(`http://localhost:${port}/chips-top?clear`);
        await settle(300);
        await waitLoad(top.wc).catch(() => { });
        await settle(500);
      }
    });

    if (!haveEngine) {
      console.log('  SKIP take over of background tabs and the bot-block note: BICLUTCH_OBSCURA_BIN is not set or names no file');
      return;
    }

    await t('take over: a background page answering 403 with a challenge gets the bot-block note', async () => {
      const { BOT_BLOCK_NOTE } = require('../src/main/agent/background/background-driver');
      const r = text(await callOk('open_tab', { url: `${base}/blocked`, background: true }));
      const m = r.match(/^Opened tabId (\d+) \(background\)/);
      if (!m) throw new Error('open_tab: ' + r);
      try {
        if (!r.includes(BOT_BLOCK_NOTE)) throw new Error('no note:\n' + r);
        if (r.split(BOT_BLOCK_NOTE).length !== 2) throw new Error('the note twice:\n' + r);
        // navigate to an ordinary page: no note; back to the blocked one: the note again.
        const fine = text(await callOk('navigate', { tabId: Number(m[1]), url: `${base}/home` }));
        if (fine.includes(BOT_BLOCK_NOTE)) throw new Error('note on an ordinary page:\n' + fine);
        const again = text(await callOk('navigate', { tabId: Number(m[1]), url: `${base}/blocked` }));
        if (!again.includes(BOT_BLOCK_NOTE)) throw new Error('no note after navigate:\n' + again);
      } finally {
        await call('release_tab', { tabId: Number(m[1]) });
      }
    });

    await t('take over: a background tab becomes a visible tab at its address, with the cookie set inside it and no other site\'s', async () => {
      const r = text(await callOk('open_tab', { url: `${base}/home`, background: true }));
      const m = r.match(/^Opened tabId (\d+) \(background\)/);
      if (!m) throw new Error('open_tab: ' + r);
      const id = Number(m[1]);
      // Another site (a different host) sets a cookie in the engine tab, then the site signs in.
      await callOk('navigate', { tabId: id, url: `http://localhost:${port}/other` });
      const signedIn = text(await callOk('navigate', { tabId: id, url: `${base}/login` }));
      if (!signedIn.includes(`${base}/home`)) throw new Error('login did not land on /home:\n' + signedIn);
      const page = text(await callOk('read_page', { tabId: id }));
      if (!page.includes('sid: yes') || !page.includes('background cookie: yes')) throw new Error('engine page:\n' + page);
      if ((await ses.cookies.get({ url: `${base}/`, name: 'bgonly' })).length) throw new Error('the cookie was already in Biclutch');
      // The engine's jar really holds the other site's cookie, so "none copied" below means something.
      const jar = await agents.backgroundDriver().getCookies(agents.background.get(id).handle);
      const names = jar.map((c) => `${c.name}@${c.domain}`).sort();
      if (!names.includes('othersite@localhost') || !names.includes('bgonly@127.0.0.1')) throw new Error('engine jar: ' + names.join(', '));

      // The chip's menu lists it with Take over and Stop.
      await settle(300);
      await chrome("document.getElementById('btn-agent-bg').click()");
      await settle(300);
      const menu = await chrome(`({ open: !document.getElementById('bg-menu').hidden,
        rows: document.querySelectorAll('#bm-list .bm-row').length,
        buttons: [...document.querySelectorAll('#bm-list .bm-row button')].map((b) => b.textContent) })`);
      if (!menu.open || menu.rows !== 1 || menu.buttons.join(',') !== 'Take over,Stop') throw new Error('menu: ' + JSON.stringify(menu));
      await shot('takeover-menu.png', w.chromeView.webContents);
      await chrome("document.getElementById('btn-agent-bg').click()");

      const tabsBefore = w.tabs.tabs.length;
      const res = await agents.takeOver(w, id);
      if (!res || res.ok !== true) throw new Error('takeOver: ' + JSON.stringify(res));
      const tab = w.tabs.byWebContentsId(res.tabId);
      if (!tab || w.tabs.tabs.length !== tabsBefore + 1) throw new Error('no new visible tab');
      opened.push(tab.id);
      if (w.tabs.active.id !== tab.id) throw new Error('the new tab is not shown');
      if (agents.accessOf(tab)) throw new Error('the visible tab is the agent\'s');
      await settle(300);
      await waitLoad(tab.wc);
      await settle(300);
      if (tab.wc.getURL() !== `${base}/home`) throw new Error('visible tab at ' + tab.wc.getURL());
      const shown = await tab.wc.executeJavaScript('document.body.innerText');
      if (!shown.includes('background cookie: yes') || !shown.includes('sid: yes')) throw new Error('visible page:\n' + shown);
      const bg = await ses.cookies.get({ url: `${base}/`, name: 'bgonly' });
      if (bg.length !== 1 || bg[0].value !== '1') throw new Error('bgonly in Biclutch: ' + JSON.stringify(bg));
      const other = (await ses.cookies.get({})).filter((c) => c.name === 'othersite');
      if (other.length) throw new Error('another site\'s cookie was copied: ' + JSON.stringify(other.map((c) => c.domain)));
      // The background tab is gone for the agent.
      const list = text(await callOk('list_tabs'));
      if (list.includes(`tabId ${id} `)) throw new Error('still listed:\n' + list);
      const stale = await call('snapshot', { tabId: id });
      if (!stale.isError) throw new Error('the background id still works');
      if (agents.statePayload(w).background.length) throw new Error('still in agent:state');
      if (!agents.activityLog().some((e) => e.tabId === id && e.text === 'You took over this background tab')) throw new Error('no log line');
      await shot('takeover-visible.png', tab.wc);
    });

    await t('take over: bring to front (promote) keeps the agent on the visible tab, shown without keyboard focus', async () => {
      const r = text(await callOk('open_tab', { url: `${base}/home`, background: true }));
      const id = Number((r.match(/^Opened tabId (\d+) \(background\)/) || [])[1]);
      if (!id) throw new Error('open_tab: ' + r);
      const mine = w.tabs.active;
      if (mine) mine.wc.focus();
      const moved = await agents.promote(id);
      opened.push(moved.tabId);
      const found = agents.findTab(moved.tabId);
      if (found && found.win.tabs.active.id !== moved.tabId) throw new Error('the new tab is not shown');
      if (found && found.tab.wc.isFocused()) throw new Error('the new tab took keyboard focus');
      await settle(300);
      if (found && found.tab.wc.isFocused()) throw new Error('the new tab took keyboard focus after its first page');
      // promote resolves once the page has committed, so the agent can use it at once.
      if (!found || agents.accessOf(found.tab) !== 'agent') {
        throw new Error('not the agent\'s: ' + JSON.stringify(moved) + ' at ' + (found && found.tab.currentUrl()));
      }
      if (found.tab.wc.getURL() !== `${base}/home`) throw new Error('visible tab at ' + found.tab.wc.getURL());
      await waitLoad(found.tab.wc);
      const snap = text(await callOk('snapshot', { tabId: moved.tabId }));
      if (!snap.includes('Take over test')) throw new Error('snapshot:\n' + snap);
      const stale = await call('snapshot', { tabId: id });
      if (!stale.isError) throw new Error('the background id still works');
      await call('release_tab', { tabId: moved.tabId });
    });
  } finally {
    for (const id of opened) {
      const found = agents.findTab(id);
      if (found) found.win.tabs.close(id);
    }
    if (allowBefore === undefined) delete process.env.BICLUTCH_OBSCURA_ALLOW_PRIVATE;
    else process.env.BICLUTCH_OBSCURA_ALLOW_PRIVATE = allowBefore;
    for (const name of ['sid', 'bgonly']) await ses.cookies.remove(`${base}/`, name).catch(() => { });
    await ses.cookies.remove(`http://localhost:${port}/`, 'othersite').catch(() => { });
    settings.set({ mode: 'browse' });
    await agents.applyMode();
    settings.flush();
    site.close();
  }
};

// For test/r3-bridge.test.js.
module.exports.deadPid = deadPid;
