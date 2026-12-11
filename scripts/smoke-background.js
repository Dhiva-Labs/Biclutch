'use strict';

// Smoke tests for background mode (open_tab with background: true, see
// docs/agent-mode.md), run inside the app by scripts/smoke-run.js after the
// agent and assistant smoke tests. They drive the real MCP endpoint against
// a local test page in the real Obscura engine. Skipped unless
// BICLUTCH_OBSCURA_BIN names the engine binary.

const http = require('http');
const net = require('net');
const fs = require('fs');

const SIGNED_IN = 'Signed in as Ada';

// The sign-in shows only with the cookie set in Biclutch's own session, so
// seeing it in the engine proves the session was copied.
const HOME_PAGE = (signedIn) => `<!doctype html>
<html><head><meta charset="utf-8"><title>Background test</title></head>
<body>
  <h1>Background test</h1>
  <div id="account">${signedIn ? SIGNED_IN : 'Not signed in'}</div>
  <div id="note"></div>
  <div><label for="name">Your name</label> <input id="name" name="name"></div>
  <div><label for="pw">Password</label> <input id="pw" name="pw" type="password" value="secret-pw-123"></div>
  <div><button id="go" type="button" onclick="document.getElementById('out').textContent = 'Hello ' + document.getElementById('name').value">Greet</button></div>
  <p id="out"></p>
  <p><a href="/shop">Shop</a></p>
  <script>document.getElementById('note').textContent = 'Note: ' + (localStorage.getItem('note') || 'none');</script>
</body></html>`;

const SHOP_PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><title>Shop</title></head>
<body>
  <h1>Shop</h1>
  <div><button id="place" type="button" onclick="document.getElementById('out').textContent = 'Order placed'">Place order</button></div>
  <p id="out"></p>
</body></html>`;

// A "Next page" button with a nearly transparent frame from another site
// on top of it; with `hide`, the page also hides the frame from
// elementFromPoint, as a hostile page could.
const FRAMED_PAGE = (frameUrl, hide) => `<!doctype html>
<html><head><meta charset="utf-8"><title>Framed</title></head>
<body style="margin:0">
  <button id="next" style="position:absolute;left:20px;top:20px;width:300px;height:80px" onclick="fetch('/hit?next')">Next page</button>
  <iframe src="${frameUrl}" style="position:absolute;left:20px;top:20px;width:300px;height:80px;border:0;opacity:0.01"></iframe>
  ${hide ? "<script>Document.prototype.elementFromPoint = function () { return document.getElementById('next'); };</script>" : ''}
</body></html>`;

const FRAME_PAGE = `<!doctype html><body style="margin:0">
  <button style="width:300px;height:80px" onclick="fetch('/hit?frame-click')">Delete my account</button>
  <script>document.addEventListener('mousedown', () => fetch('/hit?frame-mousedown'));</script>
</body>`;

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}

function alive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

module.exports = async function backgroundSmoke(ctx, { t, w, settle, waitLoad, shot }) {
  const binary = process.env.BICLUTCH_OBSCURA_BIN;
  if (!binary || !fs.existsSync(binary)) {
    console.log('  SKIP background mode: BICLUTCH_OBSCURA_BIN is not set or names no file');
    return;
  }
  const { session } = require('electron');
  const agents = ctx.agents;
  const settings = ctx.stores.settings;
  // The test pages are on 127.0.0.1, which the engine refuses to load otherwise.
  const allowBefore = process.env.BICLUTCH_OBSCURA_ALLOW_PRIVATE;
  process.env.BICLUTCH_OBSCURA_ALLOW_PRIVATE = '1';

  // What the framed pages saw: a press in the frame, a click on the button under it.
  const hits = [];
  const site = http.createServer((req, res) => {
    const signedIn = /(?:^|;\s*)sid=abc123(?:;|$)/.test(req.headers.cookie || '');
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    if (req.url.startsWith('/hit?')) {
      hits.push(req.url.slice(5));
      res.end('ok');
      return;
    }
    if (req.url.startsWith('/framed')) {
      res.end(FRAMED_PAGE(`http://localhost:${req.socket.localPort}/frame`, req.url.includes('hide')));
      return;
    }
    if (req.url.startsWith('/frame')) {
      res.end(FRAME_PAGE);
      return;
    }
    res.end(req.url.startsWith('/shop') ? SHOP_PAGE : HOME_PAGE(signedIn));
  });
  await new Promise((r) => site.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${site.address().port}`;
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
  const refOf = (snapshotText, pattern) => {
    const line = snapshotText.split('\n').find((l) => pattern.test(l));
    const m = line && line.match(/\[(e\d+)\]/);
    if (!m) throw new Error(`no element matching ${pattern} in snapshot:\n${snapshotText}`);
    return m[1];
  };
  const openBackground = async (url) => {
    const r = text(await callOk('open_tab', { url, background: true }));
    const m = r.match(/^Opened tabId (\d+) \(background\)/);
    if (!m) throw new Error('no background tab id: ' + r);
    return Number(m[1]);
  };

  let tabId = 0;
  let snap = '';
  try {
    await t('background: the engine is found', async () => {
      if (agents.connectionInfo().backgroundEngine.installed !== true) throw new Error('backgroundEngine.installed is not true');
    });

    await t('background: open_tab with background: true opens a page in the engine, not a tab', async () => {
      const tabsBefore = w.tabs.tabs.length;
      tabId = await openBackground(`${base}/`);
      if (tabId < 1000000) throw new Error('background tab id below 1000000: ' + tabId);
      if (w.tabs.tabs.length !== tabsBefore) throw new Error('a Chromium tab was opened');
      if (agents.findTab(tabId)) throw new Error('the id names a Chromium tab');
      const engine = agents.backgroundEngineState();
      if (!engine.running || !alive(engine.pid)) throw new Error('the engine is not running: ' + JSON.stringify(engine));
    });

    await t('background: list_tabs shows it with kind background', async () => {
      const list = text(await callOk('list_tabs'));
      if (!list.includes(`tabId ${tabId} (agent, background) "Background test" ${base}/`)) throw new Error('not listed:\n' + list);
      const entry = agents.listAccessible().find((x) => x.tabId === tabId);
      if (!entry || entry.kind !== 'background' || entry.access !== 'agent') throw new Error('listAccessible: ' + JSON.stringify(entry));
    });

    await t('background: snapshot shows the sign-in copied from Biclutch\'s session', async () => {
      snap = text(await callOk('snapshot', { tabId }));
      if (!snap.startsWith('Page: Background test (background)')) throw new Error('no (background) mark:\n' + snap);
      if (!snap.includes(SIGNED_IN)) throw new Error('session not copied:\n' + snap);
      if (snap.includes('secret-pw-123')) throw new Error('password value leaked');
      if (!/textbox "Password" value=\[hidden\]/.test(snap)) throw new Error('password not hidden:\n' + snap);
    });

    await t('background: type and click work on the form', async () => {
      await callOk('type', { tabId, ref: refOf(snap, /textbox "Your name"/), text: 'Bo' });
      await callOk('click', { tabId, ref: refOf(snap, /button "Greet"/) });
      await callOk('wait_for', { tabId, text: 'Hello Bo', timeoutMs: 5000 });
      const page = text(await callOk('read_page', { tabId }));
      if (!/Hello Bo/.test(page)) throw new Error('click had no effect:\n' + page);
    });

    await t('background: typing into the password field is refused', async () => {
      const r = await call('type', { tabId, ref: refOf(snap, /textbox "Password"/), text: 'guess' });
      if (!r.isError || !/for the person/.test(text(r))) throw new Error('not refused: ' + text(r));
    });

    await t('background: navigate to another page and back', async () => {
      const to = text(await callOk('navigate', { tabId, url: `${base}/shop` }));
      if (!to.startsWith(`Now at ${base}/shop (background)`)) throw new Error('navigate: ' + to);
      const back = text(await callOk('navigate', { tabId, action: 'back' }));
      if (!back.startsWith(`Now at ${base}/ (background)`)) throw new Error('back: ' + back);
    });

    await t('background: Place order waits for the person, in agent:state.background; Allow lets it through', async () => {
      await callOk('navigate', { tabId, url: `${base}/shop` });
      const shop = text(await callOk('snapshot', { tabId }));
      const placing = call('click', { tabId, ref: refOf(shop, /button "Place order"/) });
      let pending = null;
      for (let end = Date.now() + 8000; !pending; await settle(50)) {
        const entry = agents.statePayload(w).background.find((b) => b.tabId === tabId);
        pending = entry && entry.pending;
        if (!pending && Date.now() > end) throw new Error('no question in agent:state.background');
      }
      if (pending.text !== 'click “Place order”') throw new Error('question: ' + pending.text);
      // The same list goes to every window, whatever tab is active there.
      const other = agents.statePayload(null).background.find((b) => b.tabId === tabId);
      if (!other || !other.pending || other.pending.id !== pending.id) throw new Error('not in every window\'s state');
      // (Calls on one tab run one at a time, so the page cannot be read until the click is answered.)
      await settle(300);
      if (shot) await shot('background-approval.png', w.chromeView.webContents);
      // The chrome's Allow button sends this.
      if (!agents.approve(pending.id, true, w)) throw new Error('answer not taken');
      const r = await placing;
      if (r.isError) throw new Error('click failed: ' + text(r));
      const page = text(await callOk('read_page', { tabId }));
      if (!/Order placed/.test(page)) throw new Error('order not placed:\n' + page);
      if (!agents.activityLog().some((e) => e.tabId === tabId && e.text === 'You allowed: click “Place order”')) {
        throw new Error('no approval line in the activity log');
      }
    });

    await t('background: localStorage comes from a handed-over tab on the same origin', async () => {
      const tab = w.tabs.create(`${base}/`);
      await settle(300);
      await waitLoad(tab.wc);
      await tab.wc.executeJavaScript('localStorage.setItem("note", "from the person"); true');
      if (!agents.share(tab, w)) throw new Error('share refused');
      let second = 0;
      try {
        second = await openBackground(`${base}/`);
        const s = text(await callOk('snapshot', { tabId: second }));
        if (!s.includes('Note: from the person')) throw new Error('localStorage not copied:\n' + s);
      } finally {
        if (second) await call('release_tab', { tabId: second });
        agents.takeBack(tab, 'person');
        w.tabs.close(tab.id);
      }
    });

    await t('background: a click never lands in a frame on top of the element: refused, or a click on the element itself', async () => {
      const framed = await openBackground(`${base}/framed`);
      try {
        await callOk('wait_for', { tabId: framed, text: 'Next page', timeoutMs: 5000 });
        await settle(500);
        hits.length = 0;
        const s1 = text(await callOk('snapshot', { tabId: framed }));
        const refused = await call('click', { tabId: framed, ref: refOf(s1, /button "Next page"/) });
        if (!refused.isError || !/embedded frame/.test(text(refused))) throw new Error('not refused: ' + text(refused));
        await settle(400);
        if (hits.length) throw new Error('something was pressed: ' + hits.join(', '));
        // The page hides its frame from elementFromPoint: the engine still says it has one.
        await callOk('navigate', { tabId: framed, url: `${base}/framed?hide` });
        await settle(500);
        const s2 = text(await callOk('snapshot', { tabId: framed }));
        const clicked = text(await callOk('click', { tabId: framed, ref: refOf(s2, /button "Next page"/) }));
        await settle(400);
        if (hits.some((h) => h.startsWith('frame'))) throw new Error('the frame was pressed: ' + hits.join(', ') + '\n' + clicked);
        if (hits.join(',') !== 'next') throw new Error('the button was not clicked once: ' + hits.join(', '));
      } finally {
        await call('release_tab', { tabId: framed });
      }
    });

    await t('background: release_tab closes it', async () => {
      const r = text(await callOk('release_tab', { tabId }));
      if (!/closed/.test(r)) throw new Error('release: ' + r);
      const list = text(await callOk('list_tabs'));
      if (list.includes(`tabId ${tabId} `)) throw new Error('still listed:\n' + list);
      const again = await call('snapshot', { tabId });
      if (!again.isError) throw new Error('still usable after release');
      if (agents.statePayload(w).background.length) throw new Error('still in agent:state');
      if (!agents.activityLog().some((e) => e.tabId === tabId && e.kind === 'access' && e.text === 'Closing the background tab')) {
        throw new Error('no access line for the release');
      }
    });

    await t('background: "Just browse" stops the engine process', async () => {
      const { pid } = agents.backgroundEngineState();
      // Released tabs leave the engine idle for two minutes; the mode change stops it at once.
      if (!alive(pid)) throw new Error('the engine was not running before the mode change');
      settings.set({ mode: 'browse' });
      await agents.applyMode();
      for (let end = Date.now() + 5000; alive(pid); await settle(50)) {
        if (Date.now() > end) throw new Error(`engine process ${pid} is still running`);
      }
      if (agents.backgroundEngineState().running) throw new Error('reported as running');
    });
  } finally {
    if (allowBefore === undefined) delete process.env.BICLUTCH_OBSCURA_ALLOW_PRIVATE;
    else process.env.BICLUTCH_OBSCURA_ALLOW_PRIVATE = allowBefore;
    await ses.cookies.remove(`${base}/`, 'sid').catch(() => { });
    settings.set({ mode: 'browse' });
    await agents.applyMode();
    settings.flush();
    site.close();
  }
};
