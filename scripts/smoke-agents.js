'use strict';

// Smoke tests for agent mode (docs/agent-mode.md), run inside the app by
// scripts/smoke-run.js. They drive the real MCP endpoint over HTTP against a
// local test page, the way an outside agent would.

const http = require('http');
const net = require('net');
const fs = require('fs');
const path = require('path');
const { ACTIVITY_LOG_CAP } = require('../src/main/agent/bridge');

const FORM_PAGE = `<!doctype html><meta charset="utf-8"><title>Agent test</title>
<h1>Agent test</h1>
<label>Your name <input id="name"></label>
<input id="pw" type="password" aria-label="Password" value="secret-pw-123">
<input id="card" autocomplete="cc-number" aria-label="Card number" value="4111111111111111">
<select id="color" aria-label="Color"><option value="r">Red</option><option value="b">Blue</option></select>
<button id="go" onclick="document.getElementById('out').textContent='Hello ' + document.getElementById('name').value">Greet</button>
<div id="out"></div>
<a href="/two">Next page</a>`;

const PAGE_TWO = '<!doctype html><meta charset="utf-8"><title>Page two</title><p>Second page reached</p>';

// Secret fields with neither type=password nor an autocomplete token.
const SECRETS_PAGE = `<!doctype html><meta charset="utf-8"><title>Secrets</title>
<input id="cvc" type="tel" autocomplete="off" name="stripe-card-cvc" placeholder="CVC" value="737">
<input id="word" type="text" autocomplete="off" aria-label="Memorable word" style="-webkit-text-security:disc" value="tulip42">
<div id="otp">${[5, 3, 9, 1, 7, 2].map((d, i) => `<input maxlength="1" inputmode="numeric" aria-label="Digit ${i + 1}"${i ? '' : ' autocomplete="one-time-code"'} value="${d}">`).join('')}</div>
<select name="exp_month" aria-label="Expiry month"><option value="01">01</option><option value="07" selected>07</option></select>`;

// /r answers with a redirect to an internal page.
const LINKS_PAGE = `<!doctype html><meta charset="utf-8"><title>Links</title>
<a href="/r">Redirect link</a>
<a href="/two" target="_blank">New tab link</a>`;

// A risky button (Place order submits the form) next to a harmless one.
const SHOP_PAGE = `<!doctype html><meta charset="utf-8"><title>Shop</title>
<form id="order" onsubmit="event.preventDefault(); document.getElementById('out').textContent = 'Order placed ' + Date.now()">
<label>Quantity <input id="qty" value="1"></label>
<button type="submit">Place order</button>
</form>
<button id="search" onclick="document.getElementById('out').textContent = 'Searched'">Search</button>
<div id="out"></div>`;

// Every agent tool, in the order createTools (src/main/agent/tools.js) defines
// them and tools/list returns them. smoke-assistant.js checks the stdio
// bridge against the same list.
const TOOL_NAMES = [
  'list_tabs', 'open_tab', 'navigate', 'snapshot', 'click', 'type', 'press_key', 'select_option',
  'scroll', 'read_page', 'wait_for', 'screenshot', 'release_tab', 'fill_form', 'upload_file',
  'click_at', 'hover', 'drag', 'find', 'handle_dialog', 'list_downloads', 'bring_to_front',
];

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}

module.exports = async function agentSmoke(ctx, { t, w, settle, waitLoad, shot }) {
  const agents = ctx.agents;
  const settings = ctx.stores.settings;

  const site = http.createServer((req, res) => {
    if (req.url.startsWith('/r')) {
      res.writeHead(302, { Location: 'biclutch://settings' });
      res.end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    const pages = { '/two': PAGE_TWO, '/secrets': SECRETS_PAGE, '/links': LINKS_PAGE, '/shop': SHOP_PAGE };
    res.end(pages[req.url.split('?')[0]] || FORM_PAGE);
  });
  await new Promise((r) => site.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${site.address().port}`;

  const mcpPort = await freePort();
  settings.set({ mode: 'agents', agents: { port: mcpPort } });
  await agents.applyMode();
  const endpoint = `http://127.0.0.1:${mcpPort}/mcp`;
  const token = () => settings.get().agents.token;

  let rpcId = 0;
  const post = (body, headers = {}) => fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...headers },
    body: JSON.stringify(body),
  });
  const rpc = async (method, params) => {
    const res = await post({ jsonrpc: '2.0', id: ++rpcId, method, params }, { Authorization: `Bearer ${token()}` });
    const json = await res.json();
    if (json.error) throw new Error(`${method}: ${json.error.message}`);
    return json.result;
  };
  const call = async (name, args = {}) => rpc('tools/call', { name, arguments: args });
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

  await t('agents: server starts in agents mode', async () => {
    const st = agents.status();
    if (!st.running) throw new Error('not running: ' + st.error);
    if (!/^[0-9a-f]{64}$/.test(token())) throw new Error('token not generated');
  });

  await t('agents: settings.json is private to the user', async () => {
    settings.flush();
    if (process.platform === 'win32') return;
    const mode = fs.statSync(path.join(require('electron').app.getPath('userData'), 'settings.json')).mode & 0o777;
    if (mode !== 0o600) throw new Error('mode is ' + mode.toString(8));
  });

  await t('agents: requests without the token, from a web origin, or for another host are refused', async () => {
    const init = { jsonrpc: '2.0', id: 1, method: 'ping' };
    const noAuth = await post(init);
    if (noAuth.status !== 401) throw new Error('no token: ' + noAuth.status);
    const wrong = await post(init, { Authorization: 'Bearer ' + 'f'.repeat(64) });
    if (wrong.status !== 401) throw new Error('wrong token: ' + wrong.status);
    const origin = await post(init, { Authorization: `Bearer ${token()}`, Origin: 'https://evil.example' });
    if (origin.status !== 403) throw new Error('origin: ' + origin.status);
    const host = await new Promise((resolve) => {
      const req = http.request({ host: '127.0.0.1', port: mcpPort, path: '/mcp', method: 'POST',
        headers: { Host: 'evil.example', Authorization: `Bearer ${token()}`, 'Content-Type': 'application/json' } },
      (res) => { res.resume(); resolve(res.statusCode); });
      req.end(JSON.stringify(init));
    });
    if (host !== 403) throw new Error('host: ' + host);
  });

  await t('agents: MCP initialize and tools/list', async () => {
    const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'smoke', version: '1' } });
    if (init.serverInfo.name !== 'biclutch') throw new Error('serverInfo: ' + JSON.stringify(init.serverInfo));
    if (init.protocolVersion !== '2025-06-18') throw new Error('version: ' + init.protocolVersion);
    const { tools } = await rpc('tools/list', {});
    const names = tools.map((x) => x.name).join(',');
    if (names !== TOOL_NAMES.join(',')) throw new Error('tools: ' + names);
  });

  await t('agents: nothing is shared until the person hands a tab over', async () => {
    const r = await callOk('list_tabs');
    if (!/hand|open_tab/i.test(text(r))) throw new Error('no hint: ' + text(r));
  });

  const tab = w.tabs.create(base + '/');
  await settle(300);
  await waitLoad(tab.wc);
  await settle(300);
  const tabId = tab.id;

  await t('agents: an unshared tab is refused', async () => {
    const r = await call('snapshot', { tabId });
    if (!r.isError || !/not shared/i.test(text(r))) throw new Error('expected refusal: ' + text(r));
  });

  await t('agents: hand the tab over', async () => {
    if (!agents.share(tab, w)) throw new Error('share refused');
    const state = agents.statePayload();
    if (!state.tabs[tabId] || state.tabs[tabId].access !== 'shared') throw new Error('state: ' + JSON.stringify(state));
    await settle(400);
    await shot('agent-shared-tab.png', w.chromeView.webContents);
  });

  let snap = '';
  await t('agents: snapshot lists elements and hides password and card values', async () => {
    snap = text(await callOk('snapshot', { tabId }));
    if (!/textbox "Your name"/.test(snap)) throw new Error('name field missing:\n' + snap);
    if (/secret-pw-123|4111111111111111/.test(snap)) throw new Error('sensitive value leaked:\n' + snap);
    if (!/Password.*\[hidden\]/.test(snap) || !/Card number.*\[hidden\]/.test(snap)) throw new Error('not redacted:\n' + snap);
  });

  await t('agents: type and click with trusted input', async () => {
    await callOk('type', { tabId, ref: refOf(snap, /textbox "Your name"/), text: 'Ada' });
    await callOk('click', { tabId, ref: refOf(snap, /button "Greet"/) });
    const page = text(await callOk('read_page', { tabId }));
    if (!/Hello Ada/.test(page)) throw new Error('click had no effect:\n' + page);
    const trusted = await tab.wc.executeJavaScript('document.getElementById("name").value');
    if (trusted !== 'Ada') throw new Error('value: ' + trusted);
  });

  await t('agents: typing into password and card fields is refused', async () => {
    for (const pattern of [/Password/, /Card number/]) {
      const r = await call('type', { tabId, ref: refOf(snap, pattern), text: 'x' });
      if (!r.isError || !/for the person/.test(text(r))) throw new Error('not refused: ' + text(r));
    }
    const pw = await tab.wc.executeJavaScript('document.getElementById("pw").value');
    if (pw !== 'secret-pw-123') throw new Error('password changed');
  });

  await t('agents: select an option', async () => {
    await callOk('select_option', { tabId, ref: refOf(snap, /Color/), value: 'Blue' });
    const v = await tab.wc.executeJavaScript('document.getElementById("color").value');
    if (v !== 'b') throw new Error('value: ' + v);
  });

  await t('agents: screenshot returns an image', async () => {
    const r = await callOk('screenshot', { tabId });
    const img = (r.content || []).find((c) => c.type === 'image');
    if (!img || img.mimeType !== 'image/jpeg' || img.data.length < 1000) throw new Error('no image');
  });

  await t('agents: refs go stale after navigation, back works', async () => {
    const linkRef = refOf(snap, /link "Next page"/);
    await callOk('click', { tabId, ref: linkRef });
    await settle(500);
    if (!tab.wc.getURL().endsWith('/two')) throw new Error('did not navigate: ' + tab.wc.getURL());
    const stale = await call('click', { tabId, ref: linkRef });
    if (!stale.isError || !/gone|snapshot/i.test(text(stale))) throw new Error('stale ref accepted: ' + text(stale));
    await callOk('navigate', { tabId, action: 'back' });
    await settle(500);
    if (!tab.wc.getURL().endsWith('/')) throw new Error('back failed: ' + tab.wc.getURL());
  });

  await t('agents: internal pages and other schemes are refused', async () => {
    for (const url of ['biclutch://settings', 'file:///etc/passwd', 'javascript:alert(1)']) {
      const r = await call('navigate', { tabId, url });
      if (!r.isError) throw new Error('accepted ' + url);
    }
  });

  await t('agents: websites cannot navigate to internal pages', async () => {
    const before = tab.wc.getURL();
    await tab.wc.executeJavaScript('location.href = "biclutch://settings"; true');
    await settle(600);
    if (tab.wc.getURL() !== before) throw new Error('navigated to ' + tab.wc.getURL());
  });

  await t('agents: secret fields without type=password or autocomplete are hidden and refused', async () => {
    await callOk('navigate', { tabId, url: base + '/secrets' });
    const s = text(await callOk('snapshot', { tabId }));
    // (The URL holds a random port, so only values are matched.)
    if (/value="(737|07|\d)"|tulip42/.test(s)) throw new Error('secret value leaked:\n' + s);
    for (const name of ['CVC', 'Memorable word', 'Digit 1', 'Digit 2', 'Digit 6', 'Expiry month']) {
      const line = s.split('\n').find((l) => l.includes(`"${name}"`));
      if (!line || !line.includes('value=[hidden]')) throw new Error(`${name} not redacted:\n${s}`);
    }
    for (const pattern of [/"CVC"/, /"Memorable word"/, /"Digit 3"/]) {
      const r = await call('type', { tabId, ref: refOf(s, pattern), text: '1' });
      if (!r.isError || !/for the person/.test(text(r))) throw new Error('type not refused: ' + text(r));
    }
    const sel = await call('select_option', { tabId, ref: refOf(s, /"Expiry month"/), value: '01' });
    if (!sel.isError || !/for the person/.test(text(sel))) throw new Error('select_option not refused: ' + text(sel));
    const values = await tab.wc.executeJavaScript('[document.getElementById("cvc").value, document.querySelector("select").value].join()');
    if (values !== '737,07') throw new Error('values changed: ' + values);
  });

  await t('agents: redirects cannot land on internal pages (navigate, a clicked link, window.open)', async () => {
    const internal = (url) => /^biclutch:/i.test(url || '');
    await call('navigate', { tabId, url: base + '/r' });
    await settle(500);
    if (internal(tab.wc.getURL())) throw new Error('navigate followed the redirect to ' + tab.wc.getURL());
    await callOk('navigate', { tabId, url: base + '/links' });
    const s = text(await callOk('snapshot', { tabId }));
    await call('click', { tabId, ref: refOf(s, /link "Redirect link"/) });
    await settle(800);
    if (internal(tab.wc.getURL())) throw new Error('a clicked link followed the redirect to ' + tab.wc.getURL());
    const before = new Set(w.tabs.tabs.map((x) => x.id));
    await tab.wc.executeJavaScript('window.open("/r"); true', true);
    await settle(1200);
    const opened = w.tabs.tabs.filter((x) => !before.has(x.id));
    const landed = opened.filter((x) => internal(x.wc.getURL()));
    for (const x of opened) w.tabs.close(x.id);
    if (landed.length) throw new Error('window.open followed the redirect to an internal page');
  });

  await t('agents: a target=_blank link the agent clicks opens behind, for the agent', async () => {
    await callOk('navigate', { tabId, url: base + '/links' });
    const s = text(await callOk('snapshot', { tabId }));
    const activeBefore = w.tabs.activeId;
    const since = Date.now();
    await callOk('click', { tabId, ref: refOf(s, /link "New tab link"/) });
    await settle(800);
    const opened = agents.openedFrom(tabId, since);
    try {
      if (opened.length !== 1) throw new Error('opened: ' + JSON.stringify(opened));
      if (w.tabs.activeId !== activeBefore) throw new Error('the new tab took over the person\'s view');
      const found = agents.findTab(opened[0]);
      if (!found || agents.accessOf(found.tab, found.win) !== 'agent') throw new Error('new tab is not the agent\'s');
      const list = text(await callOk('list_tabs'));
      if (!list.includes(`tabId ${opened[0]} `)) throw new Error('not in list_tabs:\n' + list);
    } finally {
      for (const id of opened) { const f = agents.findTab(id); if (f) f.win.tabs.close(id); }
    }
  });

  // ---------- approval prompts and the activity log ----------

  const outText = () => tab.wc.executeJavaScript('document.getElementById("out").textContent');
  const chromeText = () => w.chromeView.webContents.executeJavaScript(`({
    bar: !document.getElementById('agentbar').hidden,
    text: document.getElementById('agentbar-text').textContent,
    allow: !document.getElementById('agentbar-allow').hidden,
    deny: !document.getElementById('agentbar-deny').hidden,
    takeBack: !document.getElementById('agentbar-takeback').hidden,
    focused: document.activeElement && document.activeElement.id,
  })`);
  // Waits for the question the bridge shows in the agent bar for the tab.
  const pendingAsk = async (ms = 8000) => {
    const end = Date.now() + ms;
    for (;;) {
      const ask = agents.pendingApproval(tabId);
      if (ask) return ask;
      if (Date.now() > end) throw new Error('no approval question appeared');
      await settle(50);
    }
  };
  let shop = '';
  // The questions logged at or after `since`. The activity log is capped
  // (ACTIVITY_LOG_CAP): once full, each new line drops the oldest, so a count
  // of all the questions in it can go down without anything being asked.
  const approvalsSince = (since) => agents.log.filter((e) => e.kind === 'approval' && e.at >= since);

  await t('agents: clicking Search needs no approval', async () => {
    w.tabs.activate(tabId);
    await callOk('navigate', { tabId, url: base + '/shop' });
    shop = text(await callOk('snapshot', { tabId }));
    const since = Date.now();
    await callOk('click', { tabId, ref: refOf(shop, /button "Search"/) });
    if (await outText() !== 'Searched') throw new Error('Search had no effect: ' + await outText());
    const asked = approvalsSince(since);
    if (asked.length) throw new Error('Search asked for approval: ' + asked.map((e) => e.text).join('; '));
    console.log(`  (activity log: ${agents.log.length} lines, capped at ${ACTIVITY_LOG_CAP})`);
  });

  await t('agents: Place order waits for the person; Allow lets it through', async () => {
    const placing = call('click', { tabId, ref: refOf(shop, /button "Place order"/) });
    const ask = await pendingAsk();
    if (ask.text !== 'click “Place order”') throw new Error('question: ' + ask.text);
    const state = agents.statePayload(w);
    if (!state.pending || state.pending.id !== ask.id) throw new Error('state: ' + JSON.stringify(state.pending));
    if (/Order placed/.test(await outText())) throw new Error('clicked before the answer');
    await settle(400);
    const ui = await chromeText();
    await shot('agent-approval.png', w.chromeView.webContents);
    if (!ui.bar || !ui.allow || !ui.deny || ui.takeBack) throw new Error('agent bar: ' + JSON.stringify(ui));
    if (ui.text !== 'Your agent wants to click “Place order”') throw new Error('bar text: ' + ui.text);
    // Within the chrome, Deny is the focused element, for when keyboard focus
    // is there; it does not take keyboard focus from the page (Escape in the
    // page is tested below).
    if (ui.focused !== 'agentbar-deny') throw new Error('Deny is not the chrome\'s focused element: ' + ui.focused);
    // The chrome's Allow button sends this; only the tab's window may answer.
    if (!agents.approve(ask.id, true, w)) throw new Error('answer not taken');
    const r = await placing;
    if (r.isError) throw new Error('click failed: ' + text(r));
    await settle(200);
    if (!/Order placed/.test(await outText())) throw new Error('order not placed: ' + await outText());
    const after = await chromeText();
    if (after.allow || after.deny || !after.takeBack) throw new Error('agent bar after the answer: ' + JSON.stringify(after));
  });

  await t('agents: Deny returns the "said no" error and nothing is ordered', async () => {
    await callOk('navigate', { tabId, url: base + '/shop' });
    shop = text(await callOk('snapshot', { tabId }));
    const placing = call('click', { tabId, ref: refOf(shop, /button "Place order"/) });
    const ask = await pendingAsk();
    if (!agents.approve(ask.id, false, w)) throw new Error('answer not taken');
    const r = await placing;
    if (!r.isError || !/said no/.test(text(r))) throw new Error('expected a refusal: ' + text(r));
    if (await outText() !== '') throw new Error('ordered anyway: ' + await outText());
  });

  await t('agents: Escape pressed in the page says no', async () => {
    w.tabs.activate(tabId);
    await callOk('navigate', { tabId, url: base + '/shop' });
    shop = text(await callOk('snapshot', { tabId }));
    const placing = call('click', { tabId, ref: refOf(shop, /button "Place order"/) });
    const ask = await pendingAsk();
    // The person is reading the page: keyboard focus is the tab's, not the chrome's.
    tab.wc.focus();
    await settle(100);
    if (w.chromeView.webContents.isFocused()) throw new Error('the chrome has keyboard focus');
    tab.wc.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
    tab.wc.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
    const r = await placing;
    if (!r.isError || !/said no/.test(text(r))) throw new Error('expected a refusal: ' + text(r));
    if (agents.pendingApproval(tabId)) throw new Error('the question is still showing');
    if (await outText() !== '') throw new Error('ordered anyway: ' + await outText());
    const last = agents.activityLog()[0];
    if (!last || last.text !== `You said no: ${ask.text}`) throw new Error('log: ' + JSON.stringify(last));
    // With no question showing, Escape reaches the page again.
    await tab.wc.executeJavaScript('window.__escSeen = ""; addEventListener("keydown", (e) => { window.__escSeen = e.key; }, { once: true }); true');
    tab.wc.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
    tab.wc.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
    await settle(300);
    if (await tab.wc.executeJavaScript('window.__escSeen') !== 'Escape') throw new Error('the page no longer gets Escape');
  });

  await t('agents: Enter in the order form asks too', async () => {
    const typing = call('type', { tabId, ref: refOf(shop, /textbox "Quantity"/), text: '2', submit: true });
    const ask = await pendingAsk();
    if (!/press Enter, which submits “Place order”/.test(ask.text)) throw new Error('question: ' + ask.text);
    agents.approve(ask.id, false, w);
    const r = await typing;
    if (!r.isError || !/said no/.test(text(r))) throw new Error('expected a refusal: ' + text(r));
    if (await outText() !== '') throw new Error('submitted anyway: ' + await outText());
  });

  await t('agents: with "Ask before risky actions" off, Place order goes straight through', async () => {
    agents.setConfirmRisky(false);
    try {
      if (agents.connectionInfo().confirmRisky !== false) throw new Error('setting not saved');
      await callOk('click', { tabId, ref: refOf(shop, /button "Place order"/) });
      if (agents.pendingApproval(tabId)) throw new Error('asked anyway');
      if (!/Order placed/.test(await outText())) throw new Error('order not placed');
    } finally {
      agents.setConfirmRisky(true);
    }
  });

  await t('agents: the activity page lists what happened', async () => {
    const log = agents.activityLog();
    for (const kind of ['action', 'approval', 'denied', 'access']) {
      if (!log.some((e) => e.kind === kind)) throw new Error(`no ${kind} entry: ` + JSON.stringify(log.slice(0, 8)));
    }
    if (log[0].at < log[log.length - 1].at) throw new Error('not newest first');
    const at = w.tabs.create('biclutch://activity');
    try {
      await settle(300);
      await waitLoad(at.wc);
      await settle(800);
      const page = await at.wc.executeJavaScript(`({
        text: document.body.innerText,
        rows: document.querySelectorAll('#list .row').length,
        kinds: [...new Set([...document.querySelectorAll('#list .row')].map((r) => r.dataset.kind))].sort().join(','),
      })`);
      await shot('agent-activity.png', at.wc);
      if (!page.text.includes('Kept in memory only; cleared when Biclutch quits.')) throw new Error('note missing');
      if (!page.text.includes('Wants to click “Place order”')) throw new Error('question missing:\n' + page.text.slice(0, 800));
      if (!page.text.includes('You said no: click “Place order”')) throw new Error('refusal missing');
      if (page.rows < 5) throw new Error('rows: ' + page.rows);
      if (page.kinds !== 'access,action,approval,denied') throw new Error('kinds: ' + page.kinds);
      // The page refreshes itself.
      agents.activity(tabId, 'Smoke marker for the activity page');
      await settle(2600);
      const fresh = await at.wc.executeJavaScript('document.body.innerText');
      if (!fresh.includes('Smoke marker for the activity page')) throw new Error('did not refresh');
    } finally {
      w.tabs.close(at.id);
    }
  });

  await t('agents: take back ends access immediately', async () => {
    agents.takeBack(tab, 'person');
    const r = await call('snapshot', { tabId });
    if (!r.isError) throw new Error('still accessible after take back');
    if (agents.statePayload().tabs[tabId]) throw new Error('still in state');
  });

  await t('agents: a tab opened with open_tab works in the background', async () => {
    const opened = text(await callOk('open_tab', { url: base + '/' }));
    const m = opened.match(/tabId (\d+)/);
    if (!m) throw new Error('no tab id: ' + opened);
    const newId = Number(m[1]);
    const found = agents.findTab(newId);
    if (!found) throw new Error('tab not found');
    try {
      await waitLoad(found.tab.wc);
      await settle(300);
      if (found.win.tabs.activeId === newId) throw new Error('opened in the foreground');
      const s = text(await callOk('snapshot', { tabId: newId }));
      await callOk('type', { tabId: newId, ref: refOf(s, /textbox "Your name"/), text: 'Bo' });
      await callOk('click', { tabId: newId, ref: refOf(s, /button "Greet"/) });
      const page = text(await callOk('read_page', { tabId: newId }));
      if (!/Hello Bo/.test(page)) throw new Error('click had no effect:\n' + page);
      if (found.win.tabs.activeId === newId) throw new Error('the agent pulled the tab to the front');
      const shotRes = await call('screenshot', { tabId: newId });
      if (!shotRes.isError || !/background/.test(text(shotRes))) throw new Error('background screenshot should be refused with a reason: ' + text(shotRes));
    } finally {
      await call('release_tab', { tabId: newId });
      found.win.tabs.close(newId);
    }
  });

  await t('agents: open_tab and release_tab', async () => {
    const opened = text(await callOk('open_tab', { url: base + '/two' }));
    const m = opened.match(/\d+/);
    if (!m) throw new Error('no tab id: ' + opened);
    const newId = Number(m[0]);
    const found = agents.findTab(newId);
    if (!found || agents.accessOf(found.tab, found.win) !== 'agent') throw new Error('not agent-owned');
    await waitLoad(found.tab.wc);
    await callOk('release_tab', { tabId: newId });
    if (agents.access.has(newId)) throw new Error('not released');
    found.win.tabs.close(newId);
  });

  await t('agents: blocked hosts are refused', async () => {
    const saved = agents.blockedHosts();
    agents.setBlockedHosts(['127.0.0.1']);
    const r = await call('open_tab', { url: base + '/' });
    agents.setBlockedHosts(saved);
    if (!r.isError || !/blocked/i.test(text(r))) throw new Error('not refused: ' + text(r));
  });

  await t('agents: private windows cannot be handed over', async () => {
    const pw = ctx.wm.create({ incognito: true, urls: [base + '/'] });
    await settle(300);
    await waitLoad(pw.tabs.active.wc);
    const ok = agents.share(pw.tabs.active, pw);
    pw.win.close();
    if (ok) throw new Error('private tab was shared');
  });

  await t('agents: welcome page renders', async () => {
    const wt = w.tabs.create('biclutch://welcome');
    await settle(300);
    await waitLoad(wt.wc);
    await settle(600);
    const hasCards = await wt.wc.executeJavaScript('document.body.innerText.includes("Just browse") && document.body.innerText.includes("Browse with agents")');
    await shot('agent-welcome.png', wt.wc);
    if (!hasCards) throw new Error('welcome choices missing');
  });

  await t('agents: settings shows the Agents section', async () => {
    const st = w.tabs.create('biclutch://settings');
    await settle(300);
    await waitLoad(st.wc);
    await settle(800);
    const has = await st.wc.executeJavaScript('document.body.innerText.includes("Agents")');
    await shot('agent-settings.png', st.wc);
    if (!has) throw new Error('Agents section missing');
  });

  await t('agents: "Just browse" stops the server', async () => {
    settings.set({ mode: 'browse' });
    await agents.applyMode();
    if (agents.status().running) throw new Error('still running');
    let refused = false;
    try { await post({ jsonrpc: '2.0', id: 1, method: 'ping' }, { Authorization: `Bearer ${token()}` }); } catch { refused = true; }
    if (!refused) throw new Error('port still answering');
  });

  await t('agents: a busy port gets a new port and a new token', async () => {
    const squatter = net.createServer((socket) => socket.destroy());
    await new Promise((resolve, reject) => { squatter.once('error', reject); squatter.listen(mcpPort, '127.0.0.1', resolve); });
    const oldToken = token();
    const pingWith = (url, tok) => fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${tok}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    }).then((res) => res.status);
    try {
      settings.set({ mode: 'agents' });
      await agents.applyMode();
      const st = agents.status();
      if (!st.running) throw new Error('not running: ' + st.error);
      if (st.port === mcpPort) throw new Error('still on the busy port');
      if (token() === oldToken) throw new Error('the token that may have leaked is still valid');
      if (!st.notice.includes(String(mcpPort))) throw new Error('no notice: ' + st.notice);
      if (await pingWith(st.url, token()) !== 200) throw new Error('new token refused');
      if (await pingWith(st.url, oldToken) !== 401) throw new Error('old token accepted');
    } finally {
      settings.set({ mode: 'browse' });
      await agents.applyMode();
      await new Promise((resolve) => squatter.close(resolve));
    }
  });

  site.close();
};

module.exports.TOOL_NAMES = TOOL_NAMES;
