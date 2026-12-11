'use strict';

// Smoke checks for navigation, pop-ups, tabs and downloads (src/main/tabs.js,
// menus.js, downloads.js, turbo.js), in the real app: a web page can't get a
// local file opened in a tab (page menu, window.open, navigation); pop-ups
// need a real click or key press (not a shortcut's keys, not in a tab the
// person left), and a blocked one can be opened from the page menu; a
// page closing its own tab leaves the strip and the next tab still opens; a
// private window's downloads stay out of downloads.json and out of other
// windows' list; a download whose frame is gone before the server answers,
// in a tab the agent holds, still waits for the person; Turbo goes through
// the tab's session (its proxy) and refuses file: links. Everything is
// served from 127.0.0.1, or through a local proxy for a reserved .example
// name; nothing here reaches the internet.

const http = require('http');
const net = require('net');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}

module.exports = async function smokeNavigation(ctx, { t, w, settle, waitLoad }) {
  const { Menu } = require('electron');
  const settings = ctx.stores.settings;
  const agents = ctx.agents;
  const outDir = process.env.BICLUTCH_SMOKE_OUT || path.join(require('os').tmpdir(), 'biclutch-smoke');
  const dlDir = path.join(outDir, 'navigation-downloads');
  fs.rmSync(dlDir, { recursive: true, force: true });
  fs.mkdirSync(dlDir, { recursive: true });
  const saved = { downloadDir: settings.get().downloadDir, mode: settings.get().mode };
  settings.set({ downloadDir: dlDir });

  const fileBody = crypto.randomBytes(64 * 1024);
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const html = (body) => { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end(body); };
    switch (u.pathname) {
      case '/links':
        return html(`<title>links</title>
          <a id="file" href="file:///etc/hostname">local file</a>
          <a id="web" href="/plain">web</a>
          <img id="img" src="/plain" width="10" height="10">`);
      case '/popups':
        // Pop-ups at load, with no click.
        return html(`<title>popups</title><script>
          for (let i = 0; i < 5; i++) window.open('/plain?pop=' + i);
        </script>`);
      case '/button':
        return html(`<title>button</title><body style="margin:0">
          <button id="b" style="display:block;width:300px;height:120px" onclick="window.open('/plain?clicked=1')">open</button>
          <iframe id="f" style="display:block;width:400px;height:200px;border:0" src="http://localhost:${port}/framebutton"></iframe></body>`);
      case '/framebutton':
        return html(`<body style="margin:0"><button style="width:300px;height:150px" onclick="window.open('http://127.0.0.1:${port}/plain?frame=1')">frame</button></body>`);
      case '/typing':
        return html('<title>typing</title><input id="i" autofocus>');
      case '/closer':
        return html('<title>closer</title><script>setTimeout(() => window.close(), 300)</script>');
      case '/plain':
        return html('<title>plain</title><p>plain</p>');
      case '/to-internal':
        res.writeHead(302, { Location: 'biclutch://settings' });
        return res.end();
      case '/files/private.bin':
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Disposition': 'attachment; filename="private-secret.bin"' });
        return res.end(fileBody);
      case '/slowlink':
        return html(`<title>slow</title><a id="dl" href="/files/slow.bin" download>slow</a>`);
      case '/files/slow.bin':
        // Answers after the page has moved on.
        setTimeout(() => {
          res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Disposition': 'attachment; filename="framegone.bin"' });
          res.end(fileBody);
        }, 1500);
        return undefined;
      default:
        res.writeHead(404);
        return res.end();
    }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;

  const until = async (fn, ms = 10000, what = 'condition') => {
    const end = Date.now() + ms;
    for (;;) {
      const v = await fn();
      if (v) return v;
      if (Date.now() > end) throw new Error('timed out waiting for ' + what);
      await settle(100);
    }
  };
  const open = async (url, win = w) => {
    const tab = win.tabs.create(url);
    await settle(300);
    await waitLoad(tab.wc);
    await settle(300);
    return tab;
  };
  const closeTabs = (ids) => { for (const id of ids) { try { w.tabs.close(id); } catch { /* closed */ } } };
  const newTabsSince = (before) => w.tabs.tabs.filter((x) => !before.has(x.id));
  /** The page menu for `params` (the native menu stubbed out), as the person right-clicks. */
  const pageMenu = (tab, params) => {
    const realBuild = Menu.buildFromTemplate;
    let items = null;
    Menu.buildFromTemplate = (template) => { items = template; return { popup() { } }; };
    try {
      tab.wc.emit('context-menu', { preventDefault() { } }, {
        x: 1, y: 1, linkURL: '', srcURL: '', mediaType: 'none', selectionText: '', isEditable: false, ...params,
      });
    } finally {
      Menu.buildFromTemplate = realBuild;
    }
    return items || [];
  };

  try {
    await t('navigation: a web page can\'t get a local file opened in a tab (page menu, window.open, links)', async () => {
      const tab = await open(`${base}/links`);
      const before = new Set(w.tabs.tabs.map((x) => x.id));
      try {
        const fileMenu = pageMenu(tab, { linkURL: 'file:///etc/hostname' });
        if (fileMenu.some((i) => i && i.label === 'Open Link in New Tab')) throw new Error('the menu offers to open a local file');
        if (fileMenu.some((i) => i && i.label === 'Turbo Download Link')) throw new Error('Turbo offered for a local file');
        const imgMenu = pageMenu(tab, { mediaType: 'image', srcURL: 'file:///etc/hostname' });
        if (imgMenu.some((i) => i && (i.label === 'Open Image in New Tab' || i.label === 'Save Image'))) throw new Error('image items offered for a local file');
        const internal = pageMenu(tab, { linkURL: 'biclutch://settings' });
        if (internal.some((i) => i && i.label === 'Open Link in New Tab')) throw new Error('the menu offers to open Settings from a web page');
        await tab.wc.executeJavaScript(`window.open('file:///etc/hostname'); window.open('view-source:${base}/plain'); true`, true);
        await tab.wc.executeJavaScript(`document.getElementById('file').click(); true`, true);
        await settle(800);
        const local = w.tabs.tabs.filter((x) => /^(file|view-source):/i.test(x.currentUrl()));
        if (local.length) throw new Error('local tabs: ' + local.map((x) => x.currentUrl()));
        if (!tab.currentUrl().startsWith(base)) throw new Error('the page went to ' + tab.currentUrl());
        // A web link still opens from the menu.
        const webMenu = pageMenu(tab, { linkURL: `${base}/plain` });
        const openItem = webMenu.find((i) => i && i.label === 'Open Link in New Tab');
        if (!openItem) throw new Error('no "Open Link in New Tab" for a web link');
        openItem.click();
        await until(() => newTabsSince(before).some((x) => x.currentUrl() === `${base}/plain`), 5000, 'the web link to open');
      } finally {
        closeTabs([tab.id, ...newTabsSince(before).map((x) => x.id)]);
      }
    });

    await t('pop-ups: a page opening pop-ups with no click opens none, and the page menu can open one', async () => {
      const before = new Set(w.tabs.tabs.map((x) => x.id));
      const tab = await open(`${base}/popups`);
      try {
        await settle(500);
        const opened = newTabsSince(before).filter((x) => x.id !== tab.id);
        if (opened.length) throw new Error('pop-ups opened with no click: ' + opened.map((x) => x.currentUrl()));
        if (!tab.blockedPopups.length) throw new Error('nothing kept for the page menu');
        const items = pageMenu(tab, {});
        const openIt = items.find((i) => i && /^Open Blocked Pop-up/.test(i.label || ''));
        if (!openIt) throw new Error('no "Open Blocked Pop-up" item: ' + items.map((i) => i && i.label));
        if (!items.some((i) => i && i.label === 'Allow Pop-ups from 127.0.0.1')) throw new Error('no "Allow Pop-ups" item');
        openIt.click();
        await until(() => newTabsSince(before).some((x) => x.id !== tab.id && /\?pop=4$/.test(x.currentUrl())), 5000, 'the blocked pop-up to open');
      } finally {
        closeTabs(newTabsSince(before).map((x) => x.id));
      }
    });

    await t('pop-ups: a real click opens one, in the page and in a frame from another site', async () => {
      const before = new Set(w.tabs.tabs.map((x) => x.id));
      const tab = await open(`${base}/button`);
      try {
        w.tabs.activate(tab.id);
        await settle(300);
        // A click on the page's own button.
        tab.wc.sendInputEvent({ type: 'mouseMove', x: 60, y: 40 });
        tab.wc.sendInputEvent({ type: 'mouseDown', x: 60, y: 40, button: 'left', clickCount: 1 });
        tab.wc.sendInputEvent({ type: 'mouseUp', x: 60, y: 40, button: 'left', clickCount: 1 });
        await until(() => newTabsSince(before).some((x) => /\?clicked=1$/.test(x.currentUrl())), 5000, 'the clicked pop-up');
        // A click in a frame from another site (localhost vs 127.0.0.1), sent as
        // the system would route it (DevTools input goes through the same router).
        w.tabs.activate(tab.id);
        await settle(300);
        tab.wc.debugger.attach('1.3');
        try {
          const click = (type) => tab.wc.debugger.sendCommand('Input.dispatchMouseEvent', { type, x: 60, y: 190, button: 'left', clickCount: 1 });
          await click('mousePressed');
          await click('mouseReleased');
        } finally {
          try { tab.wc.debugger.detach(); } catch { /* detached */ }
        }
        await until(() => newTabsSince(before).some((x) => /\?frame=1$/.test(x.currentUrl())), 5000, 'the pop-up from the frame');
        // The click is used up: a later pop-up with no click is blocked.
        const count = w.tabs.tabs.length;
        await tab.wc.executeJavaScript(`setTimeout(() => window.open('/plain?late=1'), 6000); true`);
        await settle(6800);
        if (w.tabs.tabs.length !== count) throw new Error('a pop-up opened long after the click');
      } finally {
        closeTabs(newTabsSince(before).map((x) => x.id));
      }
    });

    await t('pop-ups: Ctrl alone, Esc and a tab left behind give no pop-up; typing gives one', async () => {
      const before = new Set(w.tabs.tabs.map((x) => x.id));
      const tab = await open(`${base}/typing`);
      const other = await open(`${base}/plain`);
      try {
        const popups = (tag) => newTabsSince(before).filter((x) => x.currentUrl().includes(`?${tag}=1`)).length;
        // window.open from the page with no gesture of its own: only the
        // keys sent here can let it through.
        const tryOpen = async (tag) => { await tab.wc.executeJavaScript(`window.open('/plain?${tag}=1'); true`); await settle(600); return popups(tag); };
        const key = (keyCode, modifiers = []) => {
          tab.wc.sendInputEvent({ type: 'keyDown', keyCode, modifiers });
          tab.wc.sendInputEvent({ type: 'keyUp', keyCode, modifiers: modifiers.filter((m) => m !== 'control') });
        };
        w.tabs.activate(tab.id);
        await settle(300);
        key('Control', ['control']);
        if (await tryOpen('ctrl')) throw new Error('Ctrl alone let a pop-up through');
        key('Escape');
        if (await tryOpen('esc')) throw new Error('Esc let a pop-up through');
        key('a');
        await tryOpen('typed');
        await until(() => popups('typed') === 1, 5000, 'the pop-up after typing');
        // A key press, then the person moves to another tab.
        w.tabs.activate(tab.id);
        await settle(300);
        key('b');
        w.tabs.activate(other.id);
        await settle(200);
        if (await tryOpen('left')) throw new Error('the tab left behind opened a pop-up');
        if (w.tabs.activeId !== other.id) throw new Error('the person was moved off the tab they went to');
      } finally {
        closeTabs(newTabsSince(before).map((x) => x.id));
      }
    });

    await t('tabs: a page that closes its own tab leaves the strip, and the next tab still opens', async () => {
      const closer = w.tabs.create(`${base}/closer`);
      const id = closer.id;
      await until(() => !w.tabs.tabs.some((x) => x.id === id), 8000, 'the tab to leave the strip');
      const next = await open(`${base}/plain`);
      try {
        if (!/plain/.test(next.wc.getTitle())) throw new Error('the next tab did not load: ' + next.wc.getTitle());
        w.tabs.sync();
      } finally {
        closeTabs([next.id]);
      }
    });

    await t('downloads: a private window\'s download is not written to downloads.json nor listed in other windows', async () => {
      const pw = ctx.wm.create({ incognito: true });
      try {
        await settle(500);
        const ses = pw.tabs.session;
        if (!ses || ses === w.tabs.session) throw new Error('the private window has no session of its own');
        pw.tabs.active.load(`${base}/files/private.bin?token=PRIVATE_TOKEN_42`);
        const rec = await until(() => ctx.dl.list({ session: ses }).find((r) => r.filename === 'private-secret.bin' && r.state === 'done'), 10000, 'the private download');
        if (ctx.dl.list().some((r) => r.id === rec.id)) throw new Error('listed for every window');
        await settle(400);
        ctx.stores.downloads.flush();
        const onDisk = fs.readFileSync(ctx.stores.downloads.file, 'utf8');
        if (onDisk.includes('PRIVATE_TOKEN_42') || onDisk.includes('private-secret')) throw new Error('written to downloads.json');
        if (!fs.readFileSync(path.join(dlDir, 'private-secret.bin')).equals(fileBody)) throw new Error('bytes differ');
        pw.win.close();
        await until(() => !ctx.wm.windows.includes(pw), 5000, 'the private window to close');
        if (ctx.dl.list({ session: ses }).some((r) => r.id === rec.id)) throw new Error('still listed after its window closed');
      } finally {
        if (ctx.wm.windows.includes(pw)) pw.win.close();
      }
    });

    await t('turbo: requests go through the tab\'s session (its proxy and cookies), and file: links are refused', async () => {
      const host = 'turbo.biclutch.example';
      const seen = [];
      const data = crypto.randomBytes(9 * 1024 * 1024);
      // An HTTP proxy that is also the server for the reserved name: the
      // download only works if Turbo goes through the session's proxy.
      const proxy = http.createServer((req, res) => {
        seen.push({ url: req.url, cookie: req.headers.cookie || '' });
        if (!req.url.startsWith(`http://${host}/`)) { res.writeHead(502); return res.end(); }
        const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
        if (m) {
          const s = Number(m[1]);
          const e = m[2] ? Number(m[2]) : data.length - 1;
          res.writeHead(206, { 'Content-Range': `bytes ${s}-${e}/${data.length}`, 'Content-Length': e - s + 1 });
          return res.end(data.subarray(s, e + 1));
        }
        res.writeHead(200, { 'Content-Length': data.length });
        return res.end(data);
      });
      await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
      const pw = ctx.wm.create({ incognito: true });
      try {
        await settle(500);
        const ses = pw.tabs.session;
        await ses.setProxy({ proxyRules: `http=127.0.0.1:${proxy.address().port}` });
        await ses.cookies.set({ url: `http://${host}/`, name: 'turbo_session', value: 'yes' });
        const rec = await ctx.dl.startTurbo(`http://${host}/big%20file.bin`, ses, { wc: pw.tabs.active.wc, incognito: true });
        if (!rec) throw new Error('not started');
        const done = await until(() => ctx.dl.list({ session: ses }).find((r) => r.id === rec.id && (r.state === 'done' || r.state === 'interrupted')), 20000, 'the Turbo download');
        if (done.state !== 'done') throw new Error('Turbo failed: ' + done.error);
        if (!fs.readFileSync(done.path).equals(data)) throw new Error('bytes differ');
        if (seen.length < 2) throw new Error('requests through the proxy: ' + seen.length);
        if (!seen.every((r) => /turbo_session=yes/.test(r.cookie))) throw new Error('the session\'s cookie was not sent: ' + JSON.stringify(seen));
        if (ctx.dl.list().some((r) => r.id === rec.id)) throw new Error('a private Turbo download is listed for every window');
        if (await ctx.dl.startTurbo('file:///etc/hostname', ses) !== null) throw new Error('Turbo started on a file: link');
        fs.rmSync(done.path, { force: true });
        // A web link that redirects to an internal page saves nothing.
        const inner = await ctx.dl.startTurbo(`${base}/to-internal`, w.tabs.session, { wc: w.tabs.active.wc });
        if (!inner) throw new Error('the redirecting link was not started');
        const ended = await until(() => ctx.dl.list().find((r) => r.id === inner.id && r.state !== 'running'), 15000, 'the redirect to end');
        if (ended.state === 'done') throw new Error('an internal page was saved through a redirect');
        if (fs.existsSync(ended.path) && fs.readFileSync(ended.path, 'utf8').includes('<')) throw new Error('internal page content written to ' + ended.path);
        await ctx.dl.action(inner.id, 'remove');
      } finally {
        try { await pw.tabs.session.setProxy({ mode: 'direct' }); } catch { /* closed */ }
        if (ctx.wm.windows.includes(pw)) pw.win.close();
        proxy.closeAllConnections();
        await new Promise((r) => { proxy.close(() => r()); setTimeout(r, 2000).unref(); });
      }
    });

    await t('downloads: a download whose frame is gone before the server answers, in a tab the agent holds, still waits for the person', async () => {
      const mcpPort = await freePort();
      settings.set({ mode: 'agents', agents: { port: mcpPort } });
      await agents.applyMode();
      const tab = await open(`${base}/slowlink`);
      try {
        if (!agents.share(tab, w)) throw new Error('share refused');
        // The click, then the page moves on before the server answers: Electron
        // names no tab for the download.
        await tab.wc.executeJavaScript(`document.getElementById('dl').click(); setTimeout(() => { location.href = '/plain'; }, 100); true`, true);
        const rec = await until(() => ctx.dl.list().find((r) => r.filename === 'framegone.bin'), 10000, 'the download to start');
        if (rec.state !== 'approval' || rec.tabId !== tab.id || rec.byAgent !== true) throw new Error('not held for the person: ' + JSON.stringify(rec));
        if (fs.existsSync(path.join(dlDir, 'framegone.bin'))) throw new Error('saved under its real name before the answer');
        const ask = await until(() => agents.pendingApproval(tab.id), 10000, 'the question');
        if (!/^download "framegone\.bin"/.test(ask.text)) throw new Error('question: ' + ask.text);
        if (!agents.approve(ask.id, false, w)) throw new Error('answer not taken');
        await until(() => (ctx.dl.list().find((r) => r.id === rec.id) || {}).state === 'cancelled', 10000, 'the download to be cancelled');
        await settle(300);
        if (fs.readdirSync(dlDir).some((f) => f.startsWith('framegone'))) throw new Error('file left: ' + fs.readdirSync(dlDir));
      } finally {
        try { agents.takeBack(tab, 'person'); } catch { /* not shared */ }
        closeTabs([tab.id]);
        settings.set({ mode: saved.mode });
        await agents.applyMode();
      }
    });
  } finally {
    settings.set({ downloadDir: saved.downloadDir });
    server.closeAllConnections();
    await new Promise((r) => { server.close(() => r()); setTimeout(r, 3000).unref(); });
  }
};
