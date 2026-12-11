'use strict';

// Smoke tests for the connect hub and the mode switch (docs/agent-mode.md),
// run inside the app by scripts/smoke-run.js. HOME, XDG_CONFIG_HOME and PATH
// point into the smoke output folder while they run, with fake `claude` and
// `cursor` programs that record their arguments, so no real app's settings
// are read or changed.

const fs = require('fs');
const path = require('path');

const FAKE_CLAUDE = `
const fs = require('fs');
const path = require('path');
const argv = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ bin: 'claude', argv }) + '\\n');
const file = path.join(process.env.HOME, '.claude.json');
let d = {};
try { d = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
d.mcpServers = d.mcpServers || {};
const name = argv[4];
if (argv[1] === 'add') {
  if (d.mcpServers[name]) { process.stderr.write('MCP server ' + name + ' already exists in user config\\n'); process.exit(1); }
  const rest = argv.slice(argv.indexOf('--') + 1);
  d.mcpServers[name] = { type: 'stdio', command: rest[0], args: rest.slice(1), env: {} };
} else if (argv[1] === 'remove') {
  if (!d.mcpServers[name]) process.exit(1);
  delete d.mcpServers[name];
}
fs.writeFileSync(file, JSON.stringify(d, null, 2));
`;

// Cursor's program only shows that Cursor is installed: Biclutch never runs it.
const FAKE_CURSOR = `
require('fs').appendFileSync(process.env.FAKE_LOG, JSON.stringify({ bin: 'cursor', argv: process.argv.slice(2) }) + '\\n');
`;

module.exports = async function clientsSmoke(ctx, { t, w, settle, waitLoad, shot }) {
  const { ipcMain, Menu } = require('electron');
  const { ENV_VARS } = require('../src/main/agent/clients');
  const agents = ctx.agents;
  const settings = ctx.stores.settings;
  const outDir = process.env.BICLUTCH_SMOKE_OUT || path.join(require('os').tmpdir(), 'biclutch-smoke');
  const base = path.join(outDir, 'clients');
  const home = path.join(base, 'home');
  const bin = path.join(base, 'bin');
  const log = path.join(base, 'argv.log');
  fs.rmSync(base, { recursive: true, force: true });
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(log, '');
  const posix = process.platform !== 'win32';

  // The fakes are scripts run by Electron as Node, through sh, since
  // Biclutch runs programs without a shell and without ELECTRON_RUN_AS_NODE.
  const fake = (name, code) => {
    const js = path.join(base, `${name}.js`);
    fs.writeFileSync(js, code);
    const file = path.join(bin, name);
    fs.writeFileSync(file, `#!/bin/sh\nELECTRON_RUN_AS_NODE=1 exec "${process.execPath}" "${js}" "$@"\n`);
    fs.chmodSync(file, 0o755);
  };
  if (posix) {
    fake('claude', FAKE_CLAUDE);
    fake('cursor', FAKE_CURSOR);
  } else {
    // No sh on Windows: Claude Code is detected by its folder and set up through its file.
    fs.mkdirSync(path.join(home, '.claude'));
    fs.mkdirSync(path.join(home, '.cursor'));
  }

  const saved = {};
  for (const name of [...ENV_VARS, 'FAKE_LOG']) saved[name] = process.env[name];
  const restoreEnv = () => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
  for (const name of ENV_VARS) delete process.env[name];
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.XDG_CONFIG_HOME = path.join(home, '.config');
  process.env.APPDATA = path.join(home, 'AppData', 'Roaming');
  process.env.LOCALAPPDATA = path.join(home, 'AppData', 'Local');
  process.env.PATH = bin;
  process.env.FAKE_LOG = log;

  const calls = () => fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const claudeFile = path.join(home, '.claude.json');
  const cursorFile = path.join(home, '.cursor', 'mcp.json');
  const cmd = ctx.stdioCommand();
  let page = null;

  // The pages' own channels, from a real biclutch://connect tab.
  const invoke = async (channel, arg) => {
    const res = await page.wc.executeJavaScript(`window.biclutchPages.invoke(${JSON.stringify(channel)}${arg === undefined ? '' : `, ${JSON.stringify(arg)}`})
      .then((v) => ({ ok: true, v }), (e) => ({ ok: false, e: String(e && e.message || e) }))`);
    if (!res.ok) throw new Error(`${channel}: ${res.e}`);
    return res.v;
  };
  const row = (list, id) => {
    const r = list.find((c) => c.id === id);
    if (!r) throw new Error(`no ${id} row in ${JSON.stringify(list)}`);
    return r;
  };

  try {
    await t('clients: biclutch://connect lists the nine apps from the smoke home only', async () => {
      // Cursor's config already holds another server, which must survive.
      fs.mkdirSync(path.dirname(cursorFile), { recursive: true });
      fs.writeFileSync(cursorFile, '{\n  "mcpServers": {\n    "other": { "command": "x" }\n  }\n}\n');
      if (posix) fs.chmodSync(cursorFile, 0o640);
      page = w.tabs.create('biclutch://connect');
      await settle(300);
      await waitLoad(page.wc);
      await settle(600);
      const list = await invoke('pages:clients-list');
      const ids = list.map((c) => c.id).join(',');
      if (ids !== 'claude-code,claude-desktop,codex,cursor,vscode,windsurf,gemini-cli,antigravity,zed') throw new Error('ids: ' + ids);
      const claude = row(list, 'claude-code');
      if (!claude.installed || claude.connected || claude.method !== (posix ? 'cli' : 'file')) throw new Error('claude-code: ' + JSON.stringify(claude));
      const cursor = row(list, 'cursor');
      if (!cursor.installed || cursor.connected || cursor.method !== 'file' || cursor.detail !== '~/.cursor/mcp.json' && posix) {
        throw new Error('cursor: ' + JSON.stringify(cursor));
      }
      for (const id of ['codex', 'vscode', 'windsurf', 'gemini-cli', 'antigravity', 'zed', 'claude-desktop']) {
        const r = row(list, id);
        if (r.installed || r.connected || r.error) throw new Error(`${id} seen outside the smoke home: ${JSON.stringify(r)}`);
      }
      if (calls().length) throw new Error('listing ran a program: ' + JSON.stringify(calls()));
    });

    await t('clients: connect Claude Code (its command) and Cursor (its file) through the page channels', async () => {
      let list = await invoke('pages:clients-connect', 'claude-code');
      if (!row(list, 'claude-code').connected) throw new Error('claude-code: ' + JSON.stringify(row(list, 'claude-code')));
      if (posix) {
        const got = JSON.stringify(calls());
        const want = JSON.stringify([{ bin: 'claude', argv: ['mcp', 'add', '--scope', 'user', 'biclutch', '--', cmd.command, ...cmd.args] }]);
        if (got !== want) throw new Error(`argv: ${got}\nwant: ${want}`);
      }
      const claudeEntry = JSON.parse(fs.readFileSync(claudeFile, 'utf8')).mcpServers.biclutch;
      if (claudeEntry.command !== cmd.command || JSON.stringify(claudeEntry.args) !== JSON.stringify(cmd.args)) {
        throw new Error('claude entry: ' + JSON.stringify(claudeEntry));
      }
      list = await invoke('pages:clients-connect', 'cursor');
      if (!row(list, 'cursor').connected) throw new Error('cursor: ' + JSON.stringify(row(list, 'cursor')));
      const cursorCfg = JSON.parse(fs.readFileSync(cursorFile, 'utf8'));
      const entry = cursorCfg.mcpServers.biclutch;
      if (!cursorCfg.mcpServers.other || entry.command !== cmd.command || JSON.stringify(entry.args) !== JSON.stringify(cmd.args)) {
        throw new Error('cursor config: ' + JSON.stringify(cursorCfg));
      }
      if (!fs.existsSync(`${cursorFile}.bak`)) throw new Error('no backup of the Cursor config');
      if (posix && (fs.statSync(cursorFile).mode & 0o777) !== 0o640) throw new Error('cursor config mode changed');
      if (calls().some((c) => c.bin === 'cursor')) throw new Error('Cursor\'s program was run');
      // The token is never written into another app's settings.
      const token = settings.get().agents.token;
      for (const f of [claudeFile, cursorFile]) {
        const text = fs.readFileSync(f, 'utf8');
        if ((token && text.includes(token)) || /Bearer|\/mcp"/.test(text)) throw new Error('token or endpoint in ' + f);
      }
      // The page shows the apps as they are now.
      page.wc.reload();
      await settle(300);
      await waitLoad(page.wc);
      await settle(800);
      await shot('connect-hub.png', page.wc);
    });

    await t('clients: unknown apps are refused, and disconnect leaves the other entries', async () => {
      let refused = false;
      try { await invoke('pages:clients-connect', 'notepad'); } catch (err) { refused = /Unknown app/.test(err.message); }
      if (!refused) throw new Error('an unknown app was accepted');
      let list = await invoke('pages:clients-disconnect', 'claude-code');
      if (row(list, 'claude-code').connected) throw new Error('claude-code still connected');
      if (posix && JSON.stringify(calls()[1]) !== JSON.stringify({ bin: 'claude', argv: ['mcp', 'remove', '--scope', 'user', 'biclutch'] })) {
        throw new Error('remove argv: ' + JSON.stringify(calls()));
      }
      list = await invoke('pages:clients-disconnect', 'cursor');
      if (row(list, 'cursor').connected) throw new Error('cursor still connected');
      const text = fs.readFileSync(cursorFile, 'utf8');
      if (text !== '{\n  "mcpServers": {\n    "other": { "command": "x" }\n  }\n}\n') throw new Error('cursor config after: ' + text);
      if (list.some((c) => c.connected)) throw new Error('still connected: ' + JSON.stringify(list.filter((c) => c.connected)));
      w.tabs.close(page.id);
      page = null;
    });

    await t('clients: Connect over an old entry that holds the token leaves it in no file, backups included', async () => {
      page = w.tabs.create('biclutch://connect');
      await settle(300);
      await waitLoad(page.wc);
      await settle(300);
      try {
        const token = settings.get().agents.token || 'f0'.repeat(32);
        // The HTTP form Settings > Agents offers, as a person may have added it before.
        const httpEntry = `${JSON.stringify({ mcpServers: { other: { command: 'x' }, biclutch: { type: 'http', url: 'http://127.0.0.1:1/mcp', headers: { Authorization: `Bearer ${token}` } } } }, null, 2)}\n`;
        fs.writeFileSync(claudeFile, httpEntry);
        fs.writeFileSync(cursorFile, httpEntry);
        let list = await invoke('pages:clients-connect', 'claude-code');
        if (!row(list, 'claude-code').connected) throw new Error('claude-code: ' + JSON.stringify(row(list, 'claude-code')));
        list = await invoke('pages:clients-connect', 'cursor');
        if (!row(list, 'cursor').connected) throw new Error('cursor: ' + JSON.stringify(row(list, 'cursor')));
        for (const f of [`${claudeFile}.bak`, `${cursorFile}.bak`]) {
          if (!fs.existsSync(f)) throw new Error('no backup ' + f);
          if (!JSON.parse(fs.readFileSync(f, 'utf8')).mcpServers.other) throw new Error('the backup lost the other server: ' + f);
        }
        const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
          const p = path.join(dir, e.name);
          return e.isDirectory() ? walk(p) : e.isFile() ? [p] : [];
        });
        for (const f of walk(home)) {
          if (fs.readFileSync(f, 'utf8').includes(token)) throw new Error('the token is in ' + f);
        }
        await invoke('pages:clients-disconnect', 'claude-code');
        await invoke('pages:clients-disconnect', 'cursor');
      } finally {
        if (page && !page.wc.isDestroyed()) w.tabs.close(page.id);
        page = null;
      }
    });

    // ---------------------------------------------------------------- mode switch

    const toasts = [];
    const sendChrome = w.sendChrome;
    w.sendChrome = function (channel, payload) {
      if (channel === 'toast') toasts.push(payload && payload.text);
      return sendChrome.call(this, channel, payload);
    };
    const connectTabs = () => w.tabs.tabs.filter((tab) => /^biclutch:\/\/connect\/?$/.test(tab.currentUrl())).length;
    const waitFor = async (what, fn, ms = 15000) => {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        if (fn()) return;
        await settle(100);
      }
      throw new Error(`timed out waiting for ${what}`);
    };
    // The toolbar switch when the chrome has it, else the same IPC message.
    const flip = async (mode) => {
      const clicked = await w.chromeView.webContents.executeJavaScript(`(() => {
        const b = document.querySelector('#mode-switch [data-mode="${mode}"]');
        if (!b || document.getElementById('mode-switch').hidden) return false;
        b.click();
        return true;
      })()`);
      if (!clicked) ipcMain.emit('mode:set', { sender: w.chromeView.webContents }, mode);
      return clicked;
    };
    const pressed = () => w.chromeView.webContents.executeJavaScript(`(() => {
      const b = document.querySelector('#mode-switch [aria-pressed="true"]');
      return b ? b.dataset.mode : null;
    })()`);
    const menuChecked = () => {
      const menu = Menu.getApplicationMenu();
      const a = menu && menu.getMenuItemById('mode-agents');
      const b = menu && menu.getMenuItemById('mode-browse');
      return a && a.checked ? 'agents' : b && b.checked ? 'browse' : null;
    };

    try {
      await t('mode: Browse -> Agents starts the server, says so, and opens the connect hub once', async () => {
        settings.set({ mode: 'browse', agents: { connectHubShown: false } });
        await agents.applyMode();
        if (agents.status().running) throw new Error('server running in browse mode');
        const before = connectTabs();
        const viaSwitch = await flip('agents');
        await waitFor('the server', () => agents.status().running);
        await waitFor('the connect tab', () => connectTabs() === before + 1);
        if (settings.get().mode !== 'agents') throw new Error('mode: ' + settings.get().mode);
        if (settings.get().agents.connectHubShown !== true) throw new Error('connectHubShown not saved');
        await waitFor('the toast', () => toasts.includes('Agents are on.'));
        if (menuChecked() !== 'agents') throw new Error('menu shows ' + menuChecked());
        if (viaSwitch) {
          await settle(200);
          const p = await pressed();
          if (p !== 'agents') throw new Error('switch shows ' + p);
        }
        await shot('mode-agents-chrome.png', w.chromeView.webContents);
      });

      await t('mode: Agents -> Browse stops the server and takes tabs back', async () => {
        const tab = w.tabs.create('https://example.com');
        await settle(300);
        await waitLoad(tab.wc);
        agents.share(tab, w);
        if (!agents.accessOf(tab, w)) throw new Error('tab not shared');
        await flip('browse');
        await waitFor('the server to stop', () => !agents.status().running);
        if (settings.get().mode !== 'browse') throw new Error('mode: ' + settings.get().mode);
        if (agents.accessOf(tab, w) || agents.access.has(tab.id)) throw new Error('tab still shared');
        await waitFor('the toast', () => toasts.includes('Agents are off. Biclutch is in Just browse mode.'));
        if (menuChecked() !== 'browse') throw new Error('menu shows ' + menuChecked());
        w.tabs.close(tab.id);
      });

      await t('mode: turning agents on again does not open the connect hub again', async () => {
        for (const tab of [...w.tabs.tabs]) if (/^biclutch:\/\/connect/.test(tab.currentUrl())) w.tabs.close(tab.id);
        await flip('agents');
        await waitFor('the server', () => agents.status().running);
        await settle(800);
        if (connectTabs() !== 0) throw new Error('the connect hub opened again');
        // Ctrl+Shift+M sits on the item for the other mode.
        const item = Menu.getApplicationMenu().getMenuItemById('mode-browse');
        if (!item || item.accelerator !== 'CmdOrCtrl+Shift+M') throw new Error('shortcut on: ' + (item && item.accelerator));
      });

      await t('mode: the menu items switch modes too (the shortcut\'s item)', async () => {
        toasts.length = 0;
        // What Ctrl+Shift+M triggers: the click of the item it sits on.
        Menu.getApplicationMenu().getMenuItemById('mode-browse').click();
        await waitFor('the server to stop', () => !agents.status().running);
        if (settings.get().mode !== 'browse') throw new Error('mode: ' + settings.get().mode);
        await waitFor('the toast', () => toasts.includes('Agents are off. Biclutch is in Just browse mode.'));
        const next = Menu.getApplicationMenu().getMenuItemById('mode-agents');
        if (menuChecked() !== 'browse' || next.accelerator !== 'CmdOrCtrl+Shift+M') throw new Error('menu after: ' + menuChecked() + ' ' + next.accelerator);
        next.click();
        await waitFor('the server', () => agents.status().running);
        await waitFor('the toast', () => toasts.includes('Agents are on.'));
        if (connectTabs() !== 0) throw new Error('the connect hub opened again');
        Menu.getApplicationMenu().getMenuItemById('mode-browse').click();
        await waitFor('the server to stop', () => !agents.status().running);
      });
    } finally {
      w.sendChrome = sendChrome;
    }
  } finally {
    if (page && !page.wc.isDestroyed()) w.tabs.close(page.id);
    restoreEnv();
    settings.set({ mode: 'browse' });
    await agents.applyMode();
    settings.flush();
  }
};
