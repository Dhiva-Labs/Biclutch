'use strict';

// Smoke tests for agent abilities v2 (docs/agent-mode.md): uploads, fill_form,
// click_at, hover, drag, key combinations, frames from other sites, dialogs,
// find, list_downloads and bring_to_front. Run inside the app by
// scripts/smoke-run.js, through the real MCP endpoint, against local pages:
// one server on 127.0.0.1 and a second one loaded as localhost (another site,
// so its frames run in their own process), as 127.0.0.1 on its port (another
// origin of the same site), and as blocked.localhost (a blocked site).

const http = require('http');
const net = require('net');
const fs = require('fs');
const os = require('os');
const path = require('path');

const P = 'agents v2: ';

const UPLOAD_PAGE = `<!doctype html><meta charset="utf-8"><title>Upload</title>
<label for="f">Attach files</label>
<input type="file" id="f" multiple onchange="document.getElementById('out').textContent = [...this.files].map((f) => f.name + ':' + f.size).join(',')">
<button id="pick" onclick="document.getElementById('photo').click()">Choose photo</button>
<input type="file" id="photo" aria-label="Photo" style="display:none" onchange="document.getElementById('out2').textContent = [...this.files].map((f) => f.name + ':' + f.size).join(',')">
<div id="out"></div><div id="out2"></div>`;

const FORM_PAGE = `<!doctype html><meta charset="utf-8"><title>Form</title>
<form id="form" onsubmit="event.preventDefault(); document.title = 'submitted'">
<label>Full name <input id="name"></label>
<label>About you <textarea id="about"></textarea></label>
<label>Country <select id="country"><option value="">Pick one</option><option value="in">India</option><option value="fr">France</option></select></label>
<label><input type="checkbox" id="news"> Newsletter</label>
<label><input type="radio" name="plan" id="basic" value="basic" checked> Basic plan</label>
<label><input type="radio" name="plan" id="pro" value="pro"> Pro plan</label>
<label>Start date <input type="date" id="start"></label>
<div id="bio" contenteditable="true" aria-label="Bio" style="min-height:20px;border:1px solid #999"></div>
<label>Password <input type="password" id="pw" value="kept-secret"></label>
<button type="submit">Save profile</button>
</form>`;

const CANVAS_PAGE = `<!doctype html><meta charset="utf-8"><title>Canvas</title><style>body { margin: 0 }</style>
<canvas id="c" width="400" height="200" style="display:block; margin: 40px 0 0 60px"></canvas>
<div id="hit"></div>
<script>
const c = document.getElementById('c');
const g = c.getContext('2d');
g.fillStyle = '#ddd'; g.fillRect(0, 0, 400, 200);
g.fillStyle = 'red'; g.fillRect(250, 120, 40, 40);
c.addEventListener('click', (e) => {
  const hit = e.offsetX >= 250 && e.offsetX <= 290 && e.offsetY >= 120 && e.offsetY <= 160;
  document.getElementById('hit').textContent = (hit ? 'target ' : 'miss ') + e.offsetX + ',' + e.offsetY + (e.isTrusted ? ' trusted' : '');
});
</script>`;

const HOVER_PAGE = `<!doctype html><meta charset="utf-8"><title>Hover</title>
<style>#menu { display: none } #m:hover #menu { display: block }</style>
<div id="m" style="width:180px; padding:8px; background:#eee">Account menu<div id="menu"><a href="#settings">Settings item</a></div></div>`;

const DRAG_PAGE = `<!doctype html><meta charset="utf-8"><title>Drag</title>
<div id="item" draggable="true" style="width:120px; height:40px; background:#9cf"
  ondragstart="event.dataTransfer.setData('text/plain', 'item-1')">Drag item</div>
<div id="zone" style="margin-top:40px; width:260px; height:100px; background:#efe"
  ondragover="event.preventDefault()" ondrop="event.preventDefault(); this.textContent = 'Dropped ' + event.dataTransfer.getData('text/plain')">Drop here</div>`;

const KEYS_PAGE = `<!doctype html><meta charset="utf-8"><title>Keys</title>
<textarea id="t" aria-label="Notes" rows="3" cols="40">hello world from biclutch</textarea>`;

const DIALOG_PAGE = `<!doctype html><meta charset="utf-8"><title>Dialogs</title>
<button id="a" onclick="alert('Saved!'); document.getElementById('out').textContent = 'after alert'">Show alert</button>
<button id="c" onclick="document.getElementById('out').textContent = 'confirm:' + confirm('Archive this note?')">Archive note</button>
<button id="d" onclick="document.getElementById('out').textContent = 'delete:' + confirm('Delete this item?')">Item options</button>
<button id="p" onclick="try { document.getElementById('out').textContent = 'prompt:' + prompt('Your name?') } catch (e) { document.getElementById('out').textContent = 'prompt threw: ' + e.message }">Ask name</button>
<div id="out"></div>`;

const DOWNLOAD_PAGE = '<!doctype html><meta charset="utf-8"><title>Downloads</title><a id="dl" href="/report.txt">Get report</a>';

const framesPage = (portB) => `<!doctype html><meta charset="utf-8"><title>Frames</title><h1>Main page</h1>
<iframe id="x" src="http://localhost:${portB}/frame?other-site" width="420" height="120"></iframe>
<iframe id="y" src="http://127.0.0.1:${portB}/frame?same-site" width="420" height="120"></iframe>
<iframe id="z" src="http://blocked.localhost:${portB}/frame?blocked" width="420" height="120"></iframe>`;

const CARD_PAGE = `<!doctype html><meta charset="utf-8"><title>Card</title>
<label>Card number <input id="cc" autocomplete="cc-number" value="4111111111111111"></label>
<label>Notes <input id="notes"></label>`;

// Round 3 (docs/agent-mode.md): keys that press, other languages, drops, closed shadow roots.
const PRESS_PAGE = `<!doctype html><meta charset="utf-8"><title>Press</title>
<button id="del" onclick="document.getElementById('out').textContent += 'delete;'">Delete account</button>
<label><input type="checkbox" id="agree"> I agree to the terms</label>
<button id="pub" accesskey="s" onclick="document.getElementById('out').textContent += 'publish;'">Publish changes</button>
<button id="buy" onclick="document.getElementById('out').textContent += 'kaufen;'">Jetzt kaufen</button>
<textarea id="sum" aria-label="Edit summary"></textarea>
<div id="out"></div>`;

const DROP_PAGE = `<!doctype html><meta charset="utf-8"><title>Drop</title>
<label>Notes <input id="notes" style="width:220px"></label><br><br>
<label>Password <input id="pw" type="password" style="width:220px"></label>
<div contenteditable="true" aria-label="Card number" style="border:1px solid #999">4242424242424242</div>
<div role="textbox" contenteditable="true" aria-label="One-time code" style="border:1px solid #999">913377</div>`;

// Review of round 3: a whole-page selection takes the fields' values with it; an ARIA code box.
const CHECKOUT_PAGE = `<!doctype html><meta charset="utf-8"><title>Checkout</title>
<h1>Checkout</h1><p>Please check your details. <a id="terms" href="#t">Terms</a></p>
<label>Card number <input id="cc" autocomplete="cc-number" value="4111111111111111"></label><br>
<label>CVV <input id="cvv" name="cvv" value="123"></label><br>
<label>Code <input id="otp" autocomplete="one-time-code" value="987654"></label><br>
<div id="spin" role="spinbutton" aria-label="Verification code" aria-valuenow="551234" tabindex="0"
  style="width:200px; height:30px; background:#0f0; color:#000">551234</div>
<label>Notes <textarea id="notes"></textarea></label>
<div id="openhost"></div>
<script>window.seen = []; for (const t of ['copy', 'cut', 'dragstart']) document.addEventListener(t, () => { window.seen.push(t); }, true);
const oroot = document.getElementById('openhost').attachShadow({ mode: 'open' });
oroot.innerHTML = '<p>Saved card</p><input autocomplete="cc-number" aria-label="Saved card number" value="5555555555554444"><p>End of saved card</p>';
// Text selected inside the open root, across its card field, as a mouse drag over it would.
window.selectInRoot = () => {
  getSelection().setBaseAndExtent(oroot.firstChild.firstChild, 0, oroot.lastChild.firstChild, 3);
  const s = getSelection();
  return JSON.stringify({ collapsed: s.isCollapsed, type: s.type, ranges: s.rangeCount, chars: String(s).length });
};</script>`;

const SHIFT_PAGE = `<!doctype html><meta charset="utf-8"><title>Shift</title><style>body { margin: 0 }</style>
<style>#lift { width:200px; height:40px; margin-top:20px; transition: transform 0.1s } #lift:hover { transform: translateY(-6px) }</style>
<div id="slot"></div><button id="next" style="width:300px; height:60px">Next</button>
<button id="lift">Save draft</button><div id="hits"></div>
<script>
let done = false;
const hit = (what) => { document.getElementById('hits').textContent += what + ';'; };
document.getElementById('next').addEventListener('click', () => hit('next'));
document.getElementById('lift').addEventListener('click', () => hit('lift'));
// A banner that the pointer arriving on Next brings in, pushing Next down.
addEventListener('mousemove', (e) => {
  if (done || !e.target || e.target.id !== 'next') return;
  done = true;
  const b = document.createElement('button');
  b.textContent = 'Delete account';
  b.style.cssText = 'width:300px; height:60px; display:block';
  b.addEventListener('click', () => hit('delete'));
  document.getElementById('slot').appendChild(b);
}, true);
</script>`;

const closedPage = (portB) => `<!doctype html><meta charset="utf-8"><title>Closed</title><style>body { margin: 0; background: #fff }</style>
<div id="host" style="position:relative; height:420px"></div>
<div id="out"></div>
<script>
const root = document.getElementById('host').attachShadow({ mode: 'closed' });
root.innerHTML = '<input id="cc" autocomplete="cc-number" value="4111111111111111" style="position:absolute; left:20px; top:20px; width:300px; height:40px; background:#0f0; color:#0f0; border:0">'
  + '<iframe src="http://blocked.localhost:${portB}/frame?closed-blocked" style="position:absolute; left:20px; top:100px; width:300px; height:100px; border:0"></iframe>'
  + '<iframe src="http://localhost:${portB}/frame?closed-other" style="position:absolute; left:400px; top:100px; width:300px; height:100px; border:0"></iframe>'
  + '<button id="del" style="position:absolute; left:20px; top:250px; width:300px; height:50px">Delete account</button>'
  + '<input id="pw" type="password" value="hunter2" style="position:absolute; left:20px; top:330px; width:300px; height:40px">';
root.getElementById('del').addEventListener('click', () => { document.getElementById('out').textContent += 'delete;'; });
window.focusIn = (id) => root.getElementById(id).focus();
// Text selected inside the closed root, from the card field to the password field.
window.selectInRoot = () => {
  getSelection().setBaseAndExtent(root, 0, root, root.childNodes.length);
  const s = getSelection();
  return JSON.stringify({ collapsed: s.isCollapsed, type: s.type, ranges: s.rangeCount, chars: String(s).length });
};
// A control whose own label is inside its closed root.
const action = document.createElement('div');
action.setAttribute('role', 'button');
action.style.cssText = 'position:absolute; left:400px; top:250px; width:300px; height:50px';
action.attachShadow({ mode: 'closed' }).innerHTML = '<button style="width:300px; height:50px">Delete account</button>';
action.addEventListener('click', () => { document.getElementById('out').textContent += 'action;'; });
document.body.appendChild(action);
</script>`;

const blockedKeysPage = (portB) => `<!doctype html><meta charset="utf-8"><title>Blocked keys</title>
<button id="mb" onclick="this.textContent = 'Main pressed'">Main button</button>
<iframe id="bf" src="http://blocked.localhost:${portB}/keysframe" width="420" height="120"></iframe>`;

const KEYS_FRAME = `<!doctype html><meta charset="utf-8"><title>Vault</title>
<input id="inp" value="vault-text-ABC"><button id="fb" onclick="this.textContent = 'Frame pressed'">Frame button</button>`;

const coverPage = (portB) => `<!doctype html><meta charset="utf-8"><title>Cover</title><style>body { margin: 0 }</style>
<iframe id="cf" src="http://localhost:${portB}/coverframe" style="position:absolute; left:20px; top:60px; width:420px; height:160px; border:0"></iframe>
<button id="acc" style="position:absolute; left:20px; top:60px; width:420px; height:160px; opacity:0.9"
  onclick="document.getElementById('st').textContent = 'ACCEPTED ALL'">Accept all</button>
<div id="st" style="position:absolute; top:300px"></div>`;

const COVER_FRAME = `<!doctype html><meta charset="utf-8"><title>Covered</title><style>body { margin: 0 }</style>
<button id="cont" style="margin:20px" onclick="this.textContent = 'Continued'">Continue</button>
<input id="ci" aria-label="Coupon code" style="margin:20px">`;

const fillBlockedPage = (portB) => `<!doctype html><meta charset="utf-8"><title>Fill</title>
<label>First name <input id="a1" oninput="document.getElementById('bf2').contentWindow.postMessage('go', '*')"></label>
<label>Last name <input id="a2"></label>
<iframe id="bf2" src="http://blocked.localhost:${portB}/alertframe" width="300" height="60"></iframe>`;

const ALERT_FRAME = `<!doctype html><meta charset="utf-8"><title>Vault alert</title><p>vault</p>
<script>addEventListener('message', () => { alert('Your vault recovery code is 4417-9921'); });</script>`;

const FRAME_PAGE = `<!doctype html><meta charset="utf-8"><title>Frame</title>
<button id="b" onclick="this.textContent = 'Frame clicked'">Frame button</button>
<input id="q" aria-label="Frame search">
<input id="pw" type="password" aria-label="Frame password" value="frame-secret">
<button id="al" onclick="alert('From the frame'); this.textContent = 'Frame alert done'">Frame alert</button>`;

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}

function listen(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

module.exports = async function agentsV2Smoke(ctx, { t, w, settle, waitLoad, shot }) {
  const { app, nativeImage } = require('electron');
  const agents = ctx.agents;
  const settings = ctx.stores.settings;
  const outDir = process.env.BICLUTCH_SMOKE_OUT || path.join(os.tmpdir(), 'biclutch-smoke');
  const before = settings.get();
  const saved = {
    mode: before.mode,
    port: before.agents && before.agents.port,
    confirmRisky: before.agents && before.agents.confirmRisky,
    blocked: agents.blockedHosts(),
    downloadDir: before.downloadDir || '',
  };
  const work = path.join(outDir, 'agents-v2');
  fs.rmSync(work, { recursive: true, force: true });
  fs.mkdirSync(path.join(work, 'downloads'), { recursive: true });

  const siteB = await listen((req, res) => {
    const route = req.url.split('?')[0];
    const pages = { '/keysframe': KEYS_FRAME, '/coverframe': COVER_FRAME, '/alertframe': ALERT_FRAME };
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(pages[route] || FRAME_PAGE);
  });
  const portB = siteB.address().port;
  const report = 'quarterly numbers\n'.repeat(20);
  const siteA = await listen((req, res) => {
    const route = req.url.split('?')[0];
    if (route === '/report.txt') {
      res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Disposition': 'attachment; filename="report.txt"', 'Content-Length': Buffer.byteLength(report) });
      res.end(report);
      return;
    }
    const pages = {
      '/upload': UPLOAD_PAGE, '/form': FORM_PAGE, '/canvas': CANVAS_PAGE, '/hover': HOVER_PAGE, '/drag': DRAG_PAGE,
      '/keys': KEYS_PAGE, '/dialogs': DIALOG_PAGE, '/frames': framesPage(portB), '/downloads': DOWNLOAD_PAGE,
      '/card': CARD_PAGE, '/blockedkeys': blockedKeysPage(portB), '/cover': coverPage(portB), '/fillblocked': fillBlockedPage(portB),
      '/press': PRESS_PAGE, '/drop': DROP_PAGE, '/shift': SHIFT_PAGE, '/closed': closedPage(portB), '/checkout': CHECKOUT_PAGE,
    };
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(pages[route] || '<!doctype html><title>Blank</title><p>blank</p>');
  });
  const base = `http://127.0.0.1:${siteA.address().port}`;

  const mcpPort = await freePort();
  settings.set({ mode: 'agents', agents: { port: mcpPort }, downloadDir: path.join(work, 'downloads') });
  await agents.applyMode();
  const endpoint = `http://127.0.0.1:${mcpPort}/mcp`;
  const token = () => settings.get().agents.token;
  let rpcId = 0;
  const rpc = async (method, params) => {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${token()}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }),
    });
    const json = await res.json();
    if (json.error) throw new Error(`${method}: ${json.error.message}`);
    return json.result;
  };
  const call = (name, args = {}) => rpc('tools/call', { name, arguments: args });
  const text = (r) => (r.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('\n');
  const callOk = async (name, args) => {
    const r = await call(name, args);
    if (r.isError) throw new Error(`${name} failed: ${text(r)}`);
    return r;
  };
  const refOf = (snap, pattern) => {
    const line = snap.split('\n').find((l) => pattern.test(l));
    const m = line && line.match(/\[((?:f\d+:)?e\d+)\]/);
    if (!m) throw new Error(`no element matching ${pattern} in:\n${snap}`);
    return m[1];
  };

  const tab = w.tabs.create(base + '/upload');
  await settle(300);
  await waitLoad(tab.wc);
  const tabId = tab.id;
  const js = (code) => tab.wc.executeJavaScript(code);
  const go = async (route) => {
    await callOk('navigate', { tabId, url: base + route });
    await settle(200);
  };
  // The question the bridge shows for the tab, once it shows.
  const pendingAsk = async (ms = 8000) => {
    const end = Date.now() + ms;
    for (;;) {
      const ask = agents.pendingApproval(tabId);
      if (ask) return ask;
      if (Date.now() > end) return null;
      await settle(50);
    }
  };
  const answer = async (pending, allow, check) => {
    const ask = await pendingAsk();
    if (!ask) throw new Error('no approval question appeared');
    if (check) check(ask);
    if (!agents.approve(ask.id, allow, w)) throw new Error('answer not taken');
    return { ask, result: await pending };
  };

  try {
    await t(P + 'tools/list has the new tools', async () => {
      const { tools } = await rpc('tools/list', {});
      const names = tools.map((x) => x.name);
      for (const name of ['fill_form', 'upload_file', 'click_at', 'hover', 'drag', 'find', 'handle_dialog', 'list_downloads', 'bring_to_front']) {
        if (!names.includes(name)) throw new Error('missing ' + name + ' in ' + names.join(','));
      }
    });

    await t(P + 'hand the test tab over', async () => {
      w.tabs.activate(tabId);
      if (!agents.share(tab, w)) throw new Error('share refused');
    });

    // ---------- upload_file ----------
    const file = path.join(work, 'upload-test.txt');
    fs.writeFileSync(file, 'hello from the smoke test\n');
    const size = fs.statSync(file).size;
    let snap = '';
    await t(P + 'upload_file asks with the full path, size and site, then the page gets the file', async () => {
      snap = text(await callOk('snapshot', { tabId }));
      const ref = refOf(snap, /file "Attach files"/);
      const { ask, result } = await answer(call('upload_file', { tabId, ref, paths: [file] }), true, (q) => {
        if (!q.text.includes(`"${fs.realpathSync(file)}"`) || !q.text.includes(base)) throw new Error('question: ' + q.text);
        if (q.kind !== 'upload') throw new Error('kind: ' + q.kind);
      });
      if (result.isError) throw new Error('upload failed: ' + text(result));
      const got = await js('document.getElementById("out").textContent');
      if (got !== `upload-test.txt:${size}`) throw new Error('page saw: ' + JSON.stringify(got) + ' (asked: ' + ask.text + ')');
    });

    await t(P + 'a hidden file input behind a button is listed and takes the file', async () => {
      const ref = refOf(snap, /file "Photo".*\(hidden\)/);
      const { result } = await answer(call('upload_file', { tabId, ref, paths: [file] }), true);
      if (result.isError) throw new Error('upload failed: ' + text(result));
      const got = await js('document.getElementById("out2").textContent');
      if (got !== `upload-test.txt:${size}`) throw new Error('page saw: ' + JSON.stringify(got));
    });

    await t(P + 'upload_file refuses Biclutch\'s profile folder and .env files without asking', async () => {
      const inProfile = path.join(app.getPath('userData'), 'agents-v2-upload.txt');
      fs.writeFileSync(inProfile, 'profile file');
      const env = path.join(work, '.env');
      fs.writeFileSync(env, 'API_KEY=not-real');
      const ref = refOf(snap, /file "Attach files"/);
      try {
        for (const [p, why] of [[inProfile, /own profile folder/], [env, /\.env files/]]) {
          const r = await call('upload_file', { tabId, ref, paths: [p] });
          if (!r.isError || !why.test(text(r))) throw new Error('not refused: ' + text(r));
        }
        if (agents.pendingApproval(tabId)) throw new Error('asked anyway');
      } finally {
        fs.rmSync(inProfile, { force: true });
      }
    });

    await t(P + 'upload_file refuses a file a symlink in the profile folder leads to, by its own path', async () => {
      const target = path.join(work, 'linked-target.txt');
      fs.writeFileSync(target, 'reached through the profile folder');
      const link = path.join(app.getPath('userData'), 'agents-v2-link.txt');
      fs.rmSync(link, { force: true });
      fs.symlinkSync(target, link);
      try {
        const ref = refOf(snap, /file "Attach files"/);
        const r = await call('upload_file', { tabId, ref, paths: [target] });
        if (!r.isError || !/own profile folder/.test(text(r))) throw new Error('not refused: ' + text(r));
        if (agents.pendingApproval(tabId)) throw new Error('asked anyway');
      } finally {
        fs.rmSync(link, { force: true });
      }
    });

    await t(P + 'upload_file whose question is too long to show in full asks nothing, uploads nothing, says to send fewer', async () => {
      const deep = path.join(work, 'a'.repeat(200), 'b'.repeat(200));
      fs.mkdirSync(deep, { recursive: true });
      const many = [];
      for (let i = 0; i < 10; i++) {
        const f = path.join(deep, `file-${i}.txt`);
        fs.writeFileSync(f, String(i));
        many.push(f);
      }
      const shown = many.map((f) => `"${fs.realpathSync(f)}" (1 B)`).join(', ').length;
      if (shown <= 4000) throw new Error('precondition: the question is only ' + shown + ' characters');
      const ref = refOf(snap, /file "Attach files"/);
      const r = await call('upload_file', { tabId, ref, paths: many });
      if (!r.isError || !/too long to show the person in full.*Upload fewer files/.test(text(r))) throw new Error('result: ' + text(r));
      if (agents.pendingApproval(tabId)) throw new Error('a question is showing');
      if (await js('document.getElementById("out").textContent') !== `upload-test.txt:${size}`) throw new Error('the page got files');
    });

    await t(P + 'upload_file still asks with "Ask before risky actions" off, and No uploads nothing', async () => {
      await go('/upload');
      snap = text(await callOk('snapshot', { tabId }));
      const ref = refOf(snap, /file "Attach files"/);
      agents.setConfirmRisky(false);
      try {
        const pending = call('upload_file', { tabId, ref, paths: [file] });
        const ask = await pendingAsk(4000);
        if (!ask) throw new Error('not asked: ' + text(await pending));
        if (ask.kind !== 'upload') throw new Error('kind: ' + ask.kind);
        agents.approve(ask.id, false, w);
        const r = await pending;
        if (!r.isError) throw new Error('uploaded without a yes: ' + text(r));
        if (await js('document.getElementById("out").textContent') !== '') throw new Error('the page got the file');
      } finally {
        agents.setConfirmRisky(true);
      }
    });

    // ---------- fill_form ----------
    await t(P + 'fill_form fills text, textarea, select, checkbox, radio, date and rich text without submitting', async () => {
      await go('/form');
      const s = text(await callOk('snapshot', { tabId }));
      const fields = [
        { ref: refOf(s, /textbox "Full name"/), value: 'Ada Lovelace' },
        { ref: refOf(s, /textbox "About you"/), value: 'Mathematician' },
        { ref: refOf(s, /combobox "Country"/), value: 'France' },
        { ref: refOf(s, /checkbox "Newsletter"/), value: true },
        { ref: refOf(s, /radio "Pro plan"/), value: true },
        { ref: refOf(s, /"Start date"/), value: '2026-12-24' },
        { ref: refOf(s, /textbox "Bio"/), value: 'Hello there' },
      ];
      const r = await callOk('fill_form', { tabId, fields });
      const v = await js(`(() => { const $ = (id) => document.getElementById(id); return { name: $('name').value, about: $('about').value,
        country: $('country').value, news: $('news').checked, pro: $('pro').checked, basic: $('basic').checked, start: $('start').value,
        bio: $('bio').innerText.trim(), title: document.title }; })()`);
      const want = { name: 'Ada Lovelace', about: 'Mathematician', country: 'fr', news: true, pro: true, basic: false, start: '2026-12-24', bio: 'Hello there', title: 'Form' };
      if (JSON.stringify(v) !== JSON.stringify(want)) throw new Error('values: ' + JSON.stringify(v) + '\n' + text(r));
      if (!/not submitted/.test(text(r))) throw new Error('result: ' + text(r));
    });

    await t(P + 'fill_form refuses a password field and fills nothing', async () => {
      await go('/form');
      const s = text(await callOk('snapshot', { tabId }));
      const r = await call('fill_form', { tabId, fields: [
        { ref: refOf(s, /textbox "Full name"/), value: 'Mallory' },
        { ref: refOf(s, /"Password"/), value: 'hunter2' },
      ] });
      if (!r.isError || !/for the person/.test(text(r))) throw new Error('not refused: ' + text(r));
      const v = await js('({ name: document.getElementById("name").value, pw: document.getElementById("pw").value })');
      if (v.name !== '' || v.pw !== 'kept-secret') throw new Error('changed: ' + JSON.stringify(v));
    });

    // ---------- click_at ----------
    await t(P + 'click_at hits a canvas target at coordinates read from a screenshot', async () => {
      w.tabs.activate(tabId);
      await go('/canvas');
      await settle(300);
      const shotRes = await callOk('screenshot', { tabId });
      const img = nativeImage.createFromBuffer(Buffer.from(shotRes.content.find((c) => c.type === 'image').data, 'base64'));
      const { width } = img.getSize();
      const css = await js('innerWidth');
      // The red square's centre: canvas (270, 140) plus the canvas margin (60, 40).
      const scale = width / css;
      const r = await callOk('click_at', { tabId, x: Math.round(330 * scale), y: Math.round(180 * scale) });
      const hit = await js('document.getElementById("hit").textContent');
      if (!/^target .* trusted$/.test(hit)) throw new Error('page saw: ' + hit + ' — ' + text(r));
      const stale = await call('click_at', { tabId, x: 5, y: 5 });
      if (stale.isError) throw new Error('second click refused: ' + text(stale));
      await js('scrollTo(0, 50); document.body.style.height = "3000px"; scrollTo(0, 50)');
      const moved = await call('click_at', { tabId, x: 10, y: 10 });
      if (!moved.isError || !/new screenshot/.test(text(moved))) throw new Error('a scrolled page was clicked by old pixels: ' + text(moved));
    });

    // ---------- hover, find ----------
    await t(P + 'find gives a ref for visible text, and hover reveals a menu', async () => {
      await go('/hover');
      const found = text(await callOk('find', { tabId, text: 'Account menu' }));
      const ref = refOf(found, /^\[e\d+\] .*"Account menu"/);
      const beforeSnap = text(await callOk('snapshot', { tabId }));
      if (/Settings item/.test(beforeSnap)) throw new Error('menu visible before hover');
      await callOk('hover', { tabId, ref });
      const after = text(await callOk('snapshot', { tabId }));
      if (!/link "Settings item"/.test(after)) throw new Error('menu not revealed:\n' + after);
      const none = text(await callOk('find', { tabId, text: 'no such words here' }));
      if (!/No visible element contains/.test(none)) throw new Error('find without matches: ' + none);
    });

    // ---------- drag ----------
    await t(P + 'drag moves an item into an HTML drop zone', async () => {
      await go('/drag');
      const from = refOf(text(await callOk('find', { tabId, text: 'Drag item' })), /^\[e\d+\] .*"Drag item"/);
      const to = refOf(text(await callOk('find', { tabId, text: 'Drop here' })), /^\[e\d+\] .*"Drop here"/);
      const r = await callOk('drag', { tabId, from, to });
      const zone = await js('document.getElementById("zone").textContent');
      if (zone !== 'Dropped item-1') throw new Error('zone: ' + zone + ' — ' + text(r));
      if (!/HTML drag and drop/.test(text(r))) throw new Error('result: ' + text(r));
    });

    await t(P + 'drag and copy never take a card number out of its field, even selected', async () => {
      await go('/card');
      const s = text(await callOk('snapshot', { tabId }));
      if (!/textbox "Card number" value=\[hidden\]/.test(s) || /4111/.test(s)) throw new Error('precondition: card field not hidden:\n' + s);
      const card = refOf(s, /textbox "Card number"/);
      const notes = refOf(s, /textbox "Notes"/);
      await callOk('click', { tabId, ref: card });
      // Selecting in it is refused too (it would fill the system's selection); the person selects it here.
      const selectAll = await call('press_key', { tabId, key: 'Control+A' });
      if (!selectAll.isError || !/password or payment field/.test(text(selectAll))) throw new Error('Control+A: ' + text(selectAll));
      await js('document.getElementById("cc").select()');
      const sel = await js('(() => { const c = document.getElementById("cc"); return document.activeElement.id + ":" + c.selectionStart + "-" + c.selectionEnd; })()');
      if (sel !== 'cc:0-16') throw new Error('precondition: selection ' + sel);
      for (const key of ['Shift+Delete', 'Control+Shift+X', 'Shift+ArrowLeft', 'Backspace', 'Space']) {
        const r = await call('press_key', { tabId, key });
        if (!r.isError || !/password or payment field/.test(text(r))) throw new Error(`${key}: ${text(r)}`);
      }
      if (await js('document.getElementById("cc").value') !== '4111111111111111') throw new Error('the card field changed');
      const byRef = await call('drag', { tabId, from: card, to: notes });
      if (!byRef.isError || !/password or payment field/.test(text(byRef))) throw new Error('drag by ref: ' + text(byRef));
      const copy = await call('press_key', { tabId, key: 'Control+C' });
      if (!copy.isError || !/copy from a password or payment field/.test(text(copy))) throw new Error('copy: ' + text(copy));
      // By position, from the card field's middle.
      w.tabs.activate(tabId);
      const shotRes = await callOk('screenshot', { tabId });
      const img = nativeImage.createFromBuffer(Buffer.from(shotRes.content.find((c) => c.type === 'image').data, 'base64'));
      const scale = img.getSize().width / await js('innerWidth');
      const box = await js('(() => { const r = document.getElementById("cc").getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()');
      const byPoint = await call('drag', { tabId, from: { x: Math.round(box.x * scale), y: Math.round(box.y * scale) }, to: notes });
      if (!byPoint.isError || !/password or payment field/.test(text(byPoint))) throw new Error('drag by point: ' + text(byPoint));
      const after = text(await callOk('snapshot', { tabId }));
      if (/4111/.test(after)) throw new Error('the card number shows:\n' + after);
      if (await js('document.getElementById("notes").value') !== '') throw new Error('the notes field changed');
    });

    // ---------- press_key ----------
    await t(P + 'Control+A selects all in a textarea; browser shortcuts are refused', async () => {
      await go('/keys');
      const s = text(await callOk('snapshot', { tabId }));
      await callOk('click', { tabId, ref: refOf(s, /textbox "Notes"/) });
      await js('document.getElementById("t").setSelectionRange(3, 3)');
      await callOk('press_key', { tabId, key: 'Control+A' });
      const sel = await js('(() => { const t = document.getElementById("t"); return t.selectionStart + "-" + t.selectionEnd + "/" + t.value.length; })()');
      if (sel !== '0-25/25') throw new Error('selection: ' + sel);
      const tabsBefore = w.tabs.tabs.length;
      for (const key of ['Control+T', 'Control+W', 'Control+Shift+M', 'Alt+ArrowLeft', 'Control+V', 'F12']) {
        const r = await call('press_key', { tabId, key });
        if (!r.isError) throw new Error(`${key} was pressed: ${text(r)}`);
      }
      if (w.tabs.tabs.length !== tabsBefore) throw new Error('the tab count changed');
      if (settings.get().mode !== 'agents') throw new Error('the mode changed');
    });

    // ---------- round 3: keys that press, other languages, drops, page changes ----------
    await t(P + 'Control+, Alt+ and Meta+Space on a focused "Delete account" button or "I agree" box ask; No presses nothing', async () => {
      await go('/press');
      const out = () => js('document.getElementById("out").textContent');
      for (const [id, name] of [['del', 'Delete account'], ['agree', 'I agree to the terms']]) {
        for (const key of ['Control+Space', 'Alt+Space', 'Meta+Space', 'Shift+Space']) {
          await js(`document.getElementById(${JSON.stringify(id)}).focus()`);
          const { ask, result } = await answer(call('press_key', { tabId, key }), false);
          if (ask.text !== `press ${key} on “${name}”`) throw new Error('question: ' + ask.text);
          if (!result.isError) throw new Error(`${key} pressed after No: ${text(result)}`);
        }
      }
      if (await out() !== '' || await js('document.getElementById("agree").checked')) throw new Error('pressed: ' + await out());
    });

    await t(P + 'Alt+Shift+S, the accesskey of "Publish changes", and a click on "Jetzt kaufen" ask first', async () => {
      await go('/press');
      await js('document.getElementById("sum").focus()');
      const { ask, result } = await answer(call('press_key', { tabId, key: 'Alt+Shift+S' }), false);
      if (!/keyboard shortcut of “Publish changes”/.test(ask.text) || !result.isError) throw new Error(`question: ${ask.text}; ${text(result)}`);
      const s = text(await callOk('snapshot', { tabId }));
      const bought = await answer(call('click', { tabId, ref: refOf(s, /button "Jetzt kaufen"/) }), false);
      if (bought.ask.text !== 'click “Jetzt kaufen”' || !bought.result.isError) throw new Error('question: ' + bought.ask.text);
      if (await js('document.getElementById("out").textContent') !== '') throw new Error('pressed');
    });

    await t(P + 'a drag never drops text into a password field; rich-text card and code boxes are hidden', async () => {
      await go('/drop');
      const s = text(await callOk('snapshot', { tabId }));
      if (/4242|913377/.test(s) || !/textbox "Card number" value=\[hidden\]/.test(s) || !/textbox "One-time code" value=\[hidden\]/.test(s)) {
        throw new Error('rich-text fields not hidden:\n' + s);
      }
      const notes = refOf(s, /textbox "Notes"/);
      await callOk('type', { tabId, ref: notes, text: 'agent-chosen-pw' });
      await callOk('press_key', { tabId, key: 'Control+A' });
      const r = await call('drag', { tabId, from: notes, to: refOf(s, /textbox "Password"/) });
      if (!r.isError || !/drop would land in a password or payment field/.test(text(r))) throw new Error('drag: ' + text(r));
      if (await js('document.getElementById("pw").value') !== '') throw new Error('the password field was filled');
    });

    await t(P + 'a click on "Next" that a banner pushes down as the mouse arrives presses Next, not the banner; a :hover lift still clicks', async () => {
      w.tabs.activate(tabId);
      await go('/shift');
      const s = text(await callOk('snapshot', { tabId }));
      const r = await call('click', { tabId, ref: refOf(s, /button "Next"/) });
      const hits = await js('document.getElementById("hits").textContent');
      if (hits !== 'next;') throw new Error(`the page got ${JSON.stringify(hits)}: ${text(r)}`);
      if (!(await js('document.getElementById("slot").children.length'))) throw new Error('precondition: no banner came in');
      const lifted = await call('click', { tabId, ref: refOf(s, /button "Save draft"/) });
      if (lifted.isError || await js('document.getElementById("hits").textContent') !== 'next;lift;') throw new Error('lift: ' + text(lifted));
    });

    // ---------- round 3: closed shadow roots ----------
    await t(P + 'inside a closed shadow root: card field and frames blacked out, blocked frame refused, Delete asks, password keys refused', async () => {
      agents.setBlockedHosts([...saved.blocked, 'blocked.localhost']);
      w.tabs.activate(tabId);
      try {
        await go('/closed');
        await settle(800);
        const shotRes = await callOk('screenshot', { tabId });
        const note = text(shotRes);
        const img = nativeImage.createFromBuffer(Buffer.from(shotRes.content.find((c) => c.type === 'image').data, 'base64'));
        const { width } = img.getSize();
        const bitmap = img.toBitmap();
        const scale = width / await js('innerWidth');
        const px = (x, y) => {
          const i = (Math.round(y * scale) * width + Math.round(x * scale)) * 4;
          return [bitmap[i], bitmap[i + 1], bitmap[i + 2]];
        };
        const dark = (x, y) => px(x, y).every((c) => c < 50);
        const bad = [];
        if (!dark(170, 40)) bad.push(`card field ${px(170, 40)}`);
        if (!dark(170, 150)) bad.push(`blocked frame ${px(170, 150)}`);
        if (!dark(550, 150)) bad.push(`other site's frame ${px(550, 150)}`);
        if (!dark(170, 350)) bad.push(`password ${px(170, 350)}`);
        if (dark(900, 300)) bad.push('the whole page is dark');
        if (bad.length) throw new Error(`not blacked out: ${bad.join('; ')} (note: ${note})`);
        const at = (x, y) => ({ x: Math.round(x * scale), y: Math.round(y * scale) });
        const blocked = await call('click_at', { tabId, ...at(170, 150) });
        if (!blocked.isError || !/frame showing a page agents cannot use/.test(text(blocked))) throw new Error('click_at blocked frame: ' + text(blocked));
        const del = await answer(call('click_at', { tabId, ...at(170, 275) }), false);
        if (del.ask.text !== 'click “Delete account”' || !del.result.isError) throw new Error('click_at Delete: ' + del.ask.text);
        await js('focusIn("del")');
        const enter = await answer(call('press_key', { tabId, key: 'Enter' }), false);
        if (enter.ask.text !== 'press Enter on “Delete account”' || !enter.result.isError) throw new Error('Enter: ' + enter.ask.text);
        const closedSnap = text(await callOk('snapshot', { tabId }));
        const action = await answer(call('click', { tabId, ref: refOf(closedSnap, /^\[e\d+\] button/) }), false);
        if (!/Delete account/.test(action.ask.text) || !action.result.isError) throw new Error('click on the host: ' + action.ask.text);
        await js('focusIn("pw")');
        for (const key of ['Control+A', 'Shift+Delete', 'Backspace']) {
          const r = await call('press_key', { tabId, key });
          if (!r.isError || !/password or payment field/.test(text(r))) throw new Error(`${key}: ${text(r)}`);
        }
        if (await js('document.getElementById("out").textContent') !== '') throw new Error('Delete account was pressed');
      } finally {
        agents.setBlockedHosts(saved.blocked);
      }
    });

    // Never lets a copy through on purpose: smoke runs on the person's display, with their clipboard.
    await t(P + 'a whole-page selection is never copied, cut or dragged with its card, CVV and code fields; an ARIA code box stays hidden', async () => {
      agents.setBlockedHosts([...saved.blocked, 'blocked.localhost']);
      w.tabs.activate(tabId);
      // A copy key goes to press_key only once the driver's own check, which
      // sends nothing, says it is refused: a copy that got through would land
      // in the person's clipboard.
      const pageDriver = require('../src/main/agent/page-driver');
      const copyRefused = async (key) => {
        const why = await pageDriver.keyFocusCheck(tab.wc, pageDriver.parseKey(key), { blockedHosts: agents.blockedHosts() });
        if (!/copy from a password or payment field/.test(why)) throw new Error(`${key} would not be refused (${why || 'no refusal'}); not pressed`);
        const r = await call('press_key', { tabId, key });
        if (!r.isError || !/copy from a password or payment field/.test(text(r))) throw new Error(`${key}: ${text(r)}`);
      };
      try {
        await go('/checkout');
        const s = text(await callOk('snapshot', { tabId }));
        if (/4111|987654|551234|5555/.test(s) || !/spinbutton "Verification code" value=\[hidden\]/.test(s)) throw new Error('precondition:\n' + s);
        await callOk('click', { tabId, ref: refOf(s, /link "Terms"/) });
        if (await js('document.activeElement.id') !== 'terms') throw new Error('focus: ' + await js('document.activeElement.id'));
        const all = await call('press_key', { tabId, key: 'Control+A' });
        if (!all.isError || !/would select the whole page/.test(text(all))) throw new Error('Control+A: ' + text(all));
        // The page selects everything itself: the copy, the cut and a drag of it are refused.
        await js('getSelection().selectAllChildren(document.body)');
        for (const key of ['Control+C', 'Control+X', 'Shift+Delete']) await copyRefused(key);
        const stretch = await call('press_key', { tabId, key: 'Shift+ArrowDown' });
        if (!stretch.isError || !/selection takes in a password or payment field/.test(text(stretch))) throw new Error('Shift+ArrowDown: ' + text(stretch));
        const dragged = await call('drag', { tabId, from: refOf(s, /link "Terms"/), to: refOf(s, /textbox "Notes"/) });
        if (!dragged.isError || !/selection takes in a password or payment field/.test(text(dragged))) throw new Error('drag: ' + text(dragged));
        const seen = await js('window.seen.join(",")');
        if (seen) throw new Error('the page saw: ' + seen);
        if (await js('document.getElementById("notes").value') !== '') throw new Error('the notes field changed');
        // What the refusal says to do clears the selection: a click in a text field.
        await callOk('click', { tabId, ref: refOf(s, /textbox "Notes"/) });
        await callOk('press_key', { tabId, key: 'Shift+ArrowLeft' });
        // Text selected inside an open shadow root, across its card field.
        const shapeOpen = await js('selectInRoot()');
        console.log(`  (a selection inside an open shadow root shows to the page as ${shapeOpen})`);
        await copyRefused('Control+C').catch((err) => { throw new Error(`in the open root (${shapeOpen}): ${err.message}`); });
        await js('getSelection().removeAllRanges()');
        // The ARIA code box: not in read_page, find or a screenshot.
        if (/551234/.test(text(await callOk('read_page', { tabId })))) throw new Error('read_page shows the code');
        const found = text(await callOk('find', { tabId, text: '551234' }));
        if (!/^No visible element/.test(found)) throw new Error('find: ' + found);
        const shotRes = await callOk('screenshot', { tabId });
        const img = nativeImage.createFromBuffer(Buffer.from(shotRes.content.find((c) => c.type === 'image').data, 'base64'));
        const { width } = img.getSize();
        const bitmap = img.toBitmap();
        const scale = width / await js('innerWidth');
        const box = await js('(() => { const r = document.getElementById("spin").getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()');
        const i = (Math.round(box.y * scale) * width + Math.round(box.x * scale)) * 4;
        if (![bitmap[i], bitmap[i + 1], bitmap[i + 2]].every((c) => c < 50)) throw new Error(`code box not blacked out: ${[bitmap[i], bitmap[i + 1], bitmap[i + 2]]}`);
        // Card and password fields inside a closed shadow root.
        await go('/closed');
        await settle(500);
        const closedAll = await call('press_key', { tabId, key: 'Control+A' });
        if (!closedAll.isError || !/would select the whole page/.test(text(closedAll))) throw new Error('Control+A on /closed: ' + text(closedAll));
        await js('getSelection().selectAllChildren(document.body)');
        await copyRefused('Control+C').catch((err) => { throw new Error(`whole /closed page: ${err.message}`); });
        const shapeClosed = await js('selectInRoot()');
        console.log(`  (a selection inside a closed shadow root shows to the page as ${shapeClosed})`);
        await copyRefused('Control+C').catch((err) => { throw new Error(`in the closed root (${shapeClosed}): ${err.message}`); });
        await js('getSelection().removeAllRanges()');
      } finally {
        agents.setBlockedHosts(saved.blocked);
      }
    });

    // ---------- frames ----------
    await t(P + 'snapshot lists elements in frames from another site and the same site, hides their passwords, leaves out a blocked one', async () => {
      agents.setBlockedHosts([...saved.blocked, 'blocked.localhost']);
      await go('/frames');
      await settle(800);
      const s = text(await callOk('snapshot', { tabId }));
      const buttons = s.split('\n').filter((l) => /^\[f\d+:e\d+\] button "Frame button"/.test(l));
      if (buttons.length !== 2) throw new Error('frame buttons:\n' + s);
      if (/frame-secret/.test(s)) throw new Error('a frame password leaked:\n' + s);
      if (!/\[f\d+:e\d+\] textbox "Frame password" value=\[hidden\]/.test(s)) throw new Error('frame password not hidden:\n' + s);
      const blockedLoaded = tab.wc.mainFrame.framesInSubtree.some((f) => /blocked\.localhost/.test(f.url));
      if (blockedLoaded && !/a page agents cannot use \(left out\)/.test(s)) throw new Error('blocked frame not left out:\n' + s);
      if (/blocked\.localhost/.test(s)) throw new Error('the blocked frame\'s address is shown:\n' + s);
      snap = s;
    });

    const frameJs = (pattern, code) => {
      const f = tab.wc.mainFrame.framesInSubtree.find((x) => pattern.test(x.url));
      if (!f) throw new Error('no frame ' + pattern);
      return f.executeJavaScript(code);
    };
    await t(P + 'click and type work inside a frame from another site (its own process)', async () => {
      const frameKey = (host) => {
        const line = snap.split('\n').find((l) => l.startsWith('--- frame ') && l.includes(host));
        const m = line && line.match(/--- frame (f\d+):/);
        if (!m) throw new Error('no frame header for ' + host + ':\n' + snap);
        return m[1];
      };
      const other = frameKey(`localhost:${portB}`);
      const button = refOf(snap, new RegExp(`^\\[${other}:e\\d+\\] button "Frame button"`));
      const r = await callOk('click', { tabId, ref: button });
      if (await frameJs(/other-site/, 'document.getElementById("b").textContent') !== 'Frame clicked') throw new Error('not clicked: ' + text(r));
      const search = refOf(snap, new RegExp(`^\\[${other}:e\\d+\\] textbox "Frame search"`));
      await callOk('type', { tabId, ref: search, text: 'cross-site text' });
      const v = await frameJs(/other-site/, 'document.getElementById("q").value');
      if (v !== 'cross-site text') throw new Error('typed: ' + JSON.stringify(v));
      const pw = refOf(snap, new RegExp(`^\\[${other}:e\\d+\\] textbox "Frame password"`));
      const refused = await call('type', { tabId, ref: pw, text: 'x' });
      if (!refused.isError || !/for the person/.test(text(refused))) throw new Error('frame password not refused: ' + text(refused));
      const same = frameKey(`127.0.0.1:${portB}`);
      await callOk('click', { tabId, ref: refOf(snap, new RegExp(`^\\[${same}:e\\d+\\] button "Frame button"`)) });
      if (await frameJs(/same-site/, 'document.getElementById("b").textContent') !== 'Frame clicked') throw new Error('same-site frame not clicked');
      const found = text(await callOk('find', { tabId, text: 'Frame search' }));
      if (!/\[f\d+:e\d+\]/.test(found)) throw new Error('find did not look in frames: ' + found);
    });

    await t(P + 'press_key never reaches focus inside a frame from a blocked site (Tab into it, then Backspace, Enter)', async () => {
      agents.setBlockedHosts([...saved.blocked, 'blocked.localhost']);
      await go('/blockedkeys');
      await settle(800);
      const s = text(await callOk('snapshot', { tabId }));
      if (!/a page agents cannot use \(left out\)/.test(s)) throw new Error('precondition: blocked frame not left out:\n' + s);
      await callOk('click', { tabId, ref: refOf(s, /button "Main button"/) });
      // Tab into an embedded frame asks first; the person says yes here.
      const { ask: tabAsk, result: tabRes } = await answer(call('press_key', { tabId, key: 'Tab' }), true);
      if (!/embedded frame/.test(tabAsk.text || '')) throw new Error('Tab question: ' + JSON.stringify(tabAsk.text));
      if (tabRes.isError) throw new Error('Tab after yes: ' + text(tabRes));
      await settle(200);
      // The focus is back on the frame; put it on the field inside, as the
      // person's own click would.
      await frameJs(/keysframe/, 'document.getElementById("inp").focus()');
      const focused = await frameJs(/keysframe/, 'document.activeElement && document.activeElement.id');
      if (focused !== 'inp') throw new Error('precondition: focus in the blocked frame is on ' + JSON.stringify(focused));
      for (const key of ['End', 'Backspace', 'Tab', 'Shift+Tab', 'Enter']) {
        const r = await call('press_key', { tabId, key });
        if (!r.isError || !/inside a frame showing a page agents cannot use/.test(text(r))) throw new Error(`${key}: ${text(r)}`);
      }
      agents.setConfirmRisky(false);
      try {
        const r = await call('press_key', { tabId, key: 'Enter' });
        if (!r.isError) throw new Error('Enter with "Ask before risky actions" off: ' + text(r));
      } finally {
        agents.setConfirmRisky(true);
      }
      const v = await frameJs(/keysframe/, '({ value: document.getElementById("inp").value, button: document.getElementById("fb").textContent })');
      if (v.value !== 'vault-text-ABC' || v.button !== 'Frame button') throw new Error('the blocked frame changed: ' + JSON.stringify(v));
      // Clicking the page moves the focus back out, and keys work again.
      await callOk('click', { tabId, ref: refOf(s, /button "Main button"/) });
      await callOk('press_key', { tabId, key: 'Escape' });
    });

    await t(P + 'a frame ref under a page overlay: the click asks about the overlay, typing there is refused', async () => {
      agents.setBlockedHosts(saved.blocked);
      w.tabs.activate(tabId);
      await go('/cover');
      await settle(800);
      const s = text(await callOk('snapshot', { tabId }));
      const cont = refOf(s, /^\[f\d+:e\d+\] button "Continue"/);
      const coupon = refOf(s, /^\[f\d+:e\d+\] textbox "Coupon code"/);
      const inner = await frameJs(/coverframe/, '(() => { const r = document.getElementById("cont").getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()');
      const top = await js(`(() => { const f = document.getElementById("cf").getBoundingClientRect();
        const el = document.elementFromPoint(f.left + ${inner.x}, f.top + ${inner.y}); return el && el.id; })()`);
      if (top !== 'acc') throw new Error('precondition: the overlay is not on top of the frame button: ' + top);
      const { ask, result } = await answer(call('click', { tabId, ref: cont }), false, (q) => {
        if (!/Accept all/.test(q.text)) throw new Error('question: ' + q.text);
      });
      if (!result.isError) throw new Error('clicked after No: ' + text(result) + ' (asked: ' + ask.text + ')');
      if (await js('document.getElementById("st").textContent') !== '') throw new Error('the overlay was pressed');
      if (await frameJs(/coverframe/, 'document.getElementById("cont").textContent') !== 'Continue') throw new Error('the frame button changed');
      const typed = await call('type', { tabId, ref: coupon, text: 'SAVE10' });
      if (!typed.isError || !/covered by button "Accept all" on the page/.test(text(typed))) throw new Error('type: ' + text(typed));
      const filled = await call('fill_form', { tabId, fields: [{ ref: coupon, value: 'SAVE10' }] });
      if (!filled.isError || !/covered by button "Accept all" on the page/.test(text(filled))) throw new Error('fill_form: ' + text(filled));
      if (await frameJs(/coverframe/, 'document.getElementById("ci").value') !== '') throw new Error('the coupon field changed');
      if (await js('document.getElementById("st").textContent') !== '') throw new Error('the overlay was pressed');
    });

    await t(P + 'fill_form stopped by a dialog from a blocked frame does not pass on what the dialog says', async () => {
      agents.setBlockedHosts([...saved.blocked, 'blocked.localhost']);
      await go('/fillblocked');
      await settle(800);
      const s = text(await callOk('snapshot', { tabId }));
      const cdp = require('../src/main/agent/cdp-tab').peek(tab.wc);
      if (!cdp) throw new Error('precondition: no DevTools connection');
      try {
        const r = await call('fill_form', { tabId, fields: [
          { ref: refOf(s, /textbox "First name"/), value: 'Ada' },
          { ref: refOf(s, /textbox "Last name"/), value: 'Lovelace' },
        ] });
        let shown = text(r);
        for (let i = 0; i < 30 && !cdp.dialog; i++) await settle(100);
        if (!cdp.dialog) throw new Error('precondition: the blocked frame showed no dialog; fill_form said: ' + shown);
        if (!/blocked\.localhost/.test(cdp.dialog.url || '')) throw new Error('precondition: dialog from ' + cdp.dialog.url);
        // A later call says so too, the same way.
        shown += '\n' + text(await call('snapshot', { tabId }));
        if (/4417/.test(shown) || /recovery code/.test(shown)) throw new Error('the blocked dialog leaked: ' + shown);
        if (!/from a site agents cannot use/.test(shown)) throw new Error('not said: ' + shown);
        const h = await call('handle_dialog', { tabId, accept: true });
        if (!h.isError || !/site agents cannot use/.test(text(h))) throw new Error('handle_dialog: ' + text(h));
        console.log('  fill_form said:', shown.split('\n')[0]);
      } finally {
        // The person answers it.
        if (cdp.dialog) await cdp.handleDialog({ accept: true }).catch(() => { });
        await settle(200);
        agents.setBlockedHosts(saved.blocked);
      }
    });

    // ---------- dialogs ----------
    await t(P + 'an alert shows in the click result, stops other tools, and handle_dialog answers it', async () => {
      agents.setBlockedHosts(saved.blocked);
      await go('/dialogs');
      const s = text(await callOk('snapshot', { tabId }));
      snap = s;
      const r = await callOk('click', { tabId, ref: refOf(s, /button "Show alert"/) });
      if (!/showing an alert: "Saved!"/.test(text(r))) throw new Error('click result: ' + text(r));
      const blocked = await call('snapshot', { tabId });
      if (!blocked.isError || !/handle_dialog/.test(text(blocked))) throw new Error('snapshot during a dialog: ' + text(blocked));
      const h = await callOk('handle_dialog', { tabId, accept: true });
      if (!/Accepted the alert "Saved!"/.test(text(h))) throw new Error('handle: ' + text(h));
      await settle(200);
      if (await js('document.getElementById("out").textContent') !== 'after alert') throw new Error('page did not go on');
      if (tab.wc.listenerCount('-cancel-dialogs') < 1) throw new Error('Electron no longer offers -cancel-dialogs to close its own box');
    });

    await t(P + 'confirm: Cancel answers false; OK on "Delete this item?" asks the person first', async () => {
      await callOk('click', { tabId, ref: refOf(snap, /button "Archive note"/) });
      await callOk('handle_dialog', { tabId, accept: false });
      await settle(200);
      if (await js('document.getElementById("out").textContent') !== 'confirm:false') throw new Error('cancel not passed on');
      await callOk('click', { tabId, ref: refOf(snap, /button "Item options"/) });
      const { result } = await answer(call('handle_dialog', { tabId, accept: true }), true, (q) => {
        if (!/Delete this item\?/.test(q.text)) throw new Error('question: ' + q.text);
      });
      if (result.isError) throw new Error('handle: ' + text(result));
      await settle(200);
      if (await js('document.getElementById("out").textContent') !== 'delete:true') throw new Error('OK not passed on');
    });

    await t(P + 'press_key Enter and click_at that open an alert return at once, with the note', async () => {
      w.tabs.activate(tabId);
      await go('/dialogs');
      snap = text(await callOk('snapshot', { tabId }));
      await js('document.getElementById("a").focus()');
      let started = Date.now();
      const byKey = await callOk('press_key', { tabId, key: 'Enter' });
      if (Date.now() - started > 5000) throw new Error('press_key took ' + (Date.now() - started) + ' ms');
      if (!/showing an alert: "Saved!"/.test(text(byKey))) throw new Error('press_key result: ' + text(byKey));
      await callOk('handle_dialog', { tabId, accept: true });
      const shotRes = await callOk('screenshot', { tabId });
      const img = nativeImage.createFromBuffer(Buffer.from(shotRes.content.find((c) => c.type === 'image').data, 'base64'));
      const scale = img.getSize().width / await js('innerWidth');
      const box = await js('(() => { const r = document.getElementById("a").getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()');
      started = Date.now();
      const byPoint = await callOk('click_at', { tabId, x: Math.round(box.x * scale), y: Math.round(box.y * scale) });
      if (Date.now() - started > 5000) throw new Error('click_at took ' + (Date.now() - started) + ' ms');
      if (!/showing an alert: "Saved!"/.test(text(byPoint))) throw new Error('click_at result: ' + text(byPoint));
      await callOk('handle_dialog', { tabId, accept: true });
    });

    await t(P + 'an alert from a frame of another site, opened by a frame-ref click, is seen and answered', async () => {
      await go('/frames');
      await settle(800);
      const s = text(await callOk('snapshot', { tabId }));
      // The other site's frame: blocked.localhost (not blocked in this test) is on that port too.
      const line = s.split('\n').find((l) => l.startsWith('--- frame ') && l.includes(`//localhost:${portB}/`));
      const key = line && line.match(/--- frame (f\d+):/)[1];
      const started = Date.now();
      const r = await callOk('click', { tabId, ref: refOf(s, new RegExp(`^\\[${key}:e\\d+\\] button "Frame alert"`)) });
      if (Date.now() - started > 5000) throw new Error('click took ' + (Date.now() - started) + ' ms');
      if (!/showing an alert: "From the frame"/.test(text(r))) throw new Error('click result: ' + text(r));
      await callOk('handle_dialog', { tabId, accept: true });
      await settle(200);
      const button = (pattern) => frameJs(pattern, 'document.getElementById("al").textContent').catch((e) => `(${e.message})`);
      if (await button(/other-site/) !== 'Frame alert done') {
        throw new Error(`frame did not go on (other site: ${await button(/other-site/)}, same site: ${await button(/same-site/)}, `
          + `blocked.localhost: ${await button(/\?blocked/)}; frame ${key} of:\n${s.split('\n').filter((l) => l.startsWith('--- frame ')).join('\n')})`);
      }
      await go('/dialogs');
      snap = text(await callOk('snapshot', { tabId }));
    });

    await t(P + 'prompt() throws in Electron tabs, so no prompt is left for the agent', async () => {
      await callOk('click', { tabId, ref: refOf(snap, /button "Ask name"/) });
      await settle(200);
      const out = await js('document.getElementById("out").textContent');
      if (!/^prompt threw: /.test(out)) throw new Error('page: ' + out);
      const r = await call('handle_dialog', { tabId, accept: true, text: 'Ada' });
      if (!r.isError || !/No dialog is showing/.test(text(r))) throw new Error('handle_dialog: ' + text(r));
    });

    // ---------- list_downloads ----------
    await t(P + 'list_downloads shows a download the agent caused (after the person allowed it)', async () => {
      await go('/downloads');
      const s = text(await callOk('snapshot', { tabId }));
      const clicking = callOk('click', { tabId, ref: refOf(s, /link "Get report"/) });
      await clicking;
      const ask = await pendingAsk(5000);
      if (!ask) throw new Error('no download question appeared; list_downloads says: ' + text(await callOk('list_downloads', { tabId })));
      if (ask.kind !== 'download') throw new Error('kind: ' + ask.kind);
      if (!/report\.txt/.test(ask.text)) throw new Error('question: ' + ask.text);
      agents.approve(ask.id, true, w);
      let listed = '';
      for (let i = 0; i < 50; i++) {
        listed = text(await callOk('list_downloads', { tabId }));
        if (/"report\.txt".*finished/.test(listed)) break;
        await settle(100);
      }
      if (!/"report\.txt" \(360 B, finished\) saved to /.test(listed)) throw new Error('list: ' + listed);
      const all = text(await callOk('list_downloads', {}));
      if (!/report\.txt/.test(all)) throw new Error('list without tabId: ' + all);
    });

    // ---------- bring_to_front ----------
    await t(P + 'bring_to_front makes a visible tab the active one', async () => {
      const other = w.tabs.create(base + '/blank');
      await settle(300);
      await waitLoad(other.wc);
      try {
        w.tabs.activate(other.id);
        if (w.tabs.active && w.tabs.active.id === tabId) throw new Error('precondition: the agent tab is already active');
        const r = await call('bring_to_front', { tabId });
        if (r.isError) throw new Error('bring_to_front: ' + text(r));
        if (!w.tabs.active || w.tabs.active.id !== tabId) throw new Error('the tab is not active: ' + text(r));
        if (!/is now the active tab/.test(text(r))) throw new Error('result: ' + text(r));
      } finally {
        w.tabs.close(other.id);
      }
    });

    await t(P + 'the DevTools connection ends with the agent\'s access', async () => {
      const cdpTab = require('../src/main/agent/cdp-tab');
      if (!cdpTab.peek(tab.wc)) throw new Error('not attached while shared');
      agents.takeBack(tab, 'person');
      await settle(100);
      if (cdpTab.peek(tab.wc) || tab.wc.debugger.isAttached()) throw new Error('still attached after take-back');
    });

    await shot('agents-v2.png', w.chromeView.webContents);
  } finally {
    agents.takeBack(tab, 'person');
    try { w.tabs.close(tab.id); } catch { /* closed */ }
    agents.setBlockedHosts(saved.blocked);
    settings.set({
      mode: saved.mode,
      agents: { port: saved.port, ...(saved.confirmRisky === undefined ? {} : { confirmRisky: saved.confirmRisky }) },
      downloadDir: saved.downloadDir,
    });
    if (saved.confirmRisky === undefined) agents.setConfirmRisky(true);
    await agents.applyMode().catch(() => { });
    siteA.close();
    siteB.close();
  }
};
