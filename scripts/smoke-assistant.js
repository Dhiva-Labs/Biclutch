'use strict';

// Smoke tests for the built-in assistant panel and the direct Claude
// connections (docs/assistant.md), run inside the app by scripts/smoke-run.js
// after the agent-mode smoke tests. A fake OpenAI-compatible server stands in
// for the AI provider, so the real loop, provider, tools and bridge run end to
// end without a network or an API key.

const http = require('http');
const net = require('net');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

const SECRET = 'hunter2-assistant-pw';

const PAGE = `<!doctype html><meta charset="utf-8"><title>Assistant test</title>
<h1>Assistant test</h1>
<label>Your name <input id="name" value="Ada"></label>
<input id="pw" type="password" aria-label="Password" value="${SECRET}">
<button id="go">Greet</button>`;

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}

/** One streamed Chat Completions reply, as server-sent events. */
function sse(res, chunks) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
  for (const delta of chunks.slice(0, -1)) {
    res.write(`data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', choices: [{ index: 0, delta }] })}\n\n`);
  }
  const last = chunks[chunks.length - 1];
  res.write(`data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: last.finish_reason }] })}\n\n`);
  res.end('data: [DONE]\n\n');
}

function toolCall(id, name, args) {
  return { role: 'assistant', tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] };
}

/**
 * The fake provider. Its reply depends on how many tool results the request
 * carries: none -> call list_tabs; one -> snapshot the tab list_tabs showed;
 * more -> answer "All done.".
 */
function fakeProvider() {
  const seen = { requests: [], auth: [] };
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      seen.auth.push(req.headers.authorization || '');
      if (req.method === 'GET' && req.url === '/v1/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ object: 'list', data: [{ id: 'fake-model', object: 'model' }] }));
        return;
      }
      if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
        res.writeHead(404);
        res.end();
        return;
      }
      let json;
      try { json = JSON.parse(body); } catch { res.writeHead(400); res.end(); return; }
      seen.requests.push(json);
      const toolMessages = (json.messages || []).filter((m) => m.role === 'tool');
      if (toolMessages.length === 0) {
        sse(res, [toolCall('call_1', 'list_tabs', {}), { finish_reason: 'tool_calls' }]);
      } else if (toolMessages.length === 1) {
        const m = String(toolMessages[0].content).match(/tabId (\d+)/);
        seen.listedTabId = m ? Number(m[1]) : null;
        sse(res, [toolCall('call_2', 'snapshot', { tabId: seen.listedTabId }), { finish_reason: 'tool_calls' }]);
      } else {
        sse(res, [{ role: 'assistant', content: 'All ' }, { content: 'done.' }, { finish_reason: 'stop' }]);
      }
    });
  });
  return { server, seen };
}

/** Runs `command args`, writes `lines` to its stdin, and collects JSON replies from stdout. */
function runStdio(command, args, lines, { expect, timeoutMs = 30000 }) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const child = spawn(command, args, { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    const replies = [];
    let closedStdin = false;
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`timed out; replies=${replies.length} stdout=${out.slice(0, 500)} stderr=${err.slice(-800)}`));
    }, timeoutMs);
    child.stdout.on('data', (chunk) => {
      out += chunk;
      let nl;
      while ((nl = out.indexOf('\n')) >= 0) {
        const line = out.slice(0, nl).trim();
        out = out.slice(nl + 1);
        if (!line) continue;
        try {
          replies.push(JSON.parse(line));
        } catch {
          replies.push({ notJson: line });
        }
      }
      if (replies.length >= expect && !closedStdin) {
        closedStdin = true;
        child.stdin.end();
      }
    });
    child.stderr.on('data', (chunk) => { err += chunk; });
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('exit', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, replies, stderr: err, rest: out });
    });
    for (const line of lines) child.stdin.write(`${JSON.stringify(line)}\n`);
  });
}

module.exports = async function assistantSmoke(ctx, { t, w, settle, waitLoad, shot }) {
  const { app } = require('electron');
  const agents = ctx.agents;
  const assistant = ctx.assistant;
  const settings = ctx.stores.settings;
  const outDir = process.env.BICLUTCH_SMOKE_OUT || path.join(require('os').tmpdir(), 'biclutch-smoke');
  const savedAssistant = { ...settings.get().assistant };

  const site = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(PAGE);
  });
  await new Promise((r) => site.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${site.address().port}`;

  const fake = fakeProvider();
  await new Promise((r) => fake.server.listen(0, '127.0.0.1', r));
  const providerUrl = `http://127.0.0.1:${fake.server.address().port}/v1`;

  settings.set({ mode: 'agents', agents: { port: await freePort() } });
  await agents.applyMode();

  /**
   * Saves a made-up key with the real safeStorage and checks it lands only in
   * <userData>/assistant-keys.json, encrypted and mode 0600, and that no page
   * payload carries it. The key goes on the active provider ('custom'), so
   * state() decrypts it too. A key the profile already has is never touched.
   */
  async function checkKeyStorage(info, settingsPath) {
    const keysFile = path.join(app.getPath('userData'), 'assistant-keys.json');
    const provider = ['custom', 'openai'].find((id) => !info.keys[id]);
    if (!provider) {
      console.log('  (key storage checks skipped: this profile already has keys for custom and openai)');
      return;
    }
    const secret = `sk-smoke-${crypto.randomBytes(16).toString('hex')}`;
    const fileExisted = fs.existsSync(keysFile);
    if (!info.keyStore.ok) {
      let message = '';
      try { assistant.setKey(provider, secret); } catch (err) { message = err.message; }
      if (!/secure storage/i.test(message)) throw new Error('setKey without secure storage gave: ' + (message || 'no error'));
      if (fs.existsSync(keysFile) && fs.readFileSync(keysFile, 'utf8').includes(secret)) throw new Error('the key was written without encryption');
      return;
    }
    try {
      const saved = assistant.setKey(provider, secret);
      if (saved.keys[provider] !== true || assistant.settingsInfo().keys[provider] !== true) throw new Error('keys: ' + JSON.stringify(saved.keys));
      settings.flush();
      if (fs.readFileSync(settingsPath, 'utf8').includes(secret)) throw new Error('the key reached settings.json');
      const payloads = { setKey: saved, settingsInfo: assistant.settingsInfo(), state: assistant.state(w) };
      for (const [name, value] of Object.entries(payloads)) {
        if (JSON.stringify(value).includes(secret)) throw new Error(`${name}() returned the key`);
      }
      const stat = fs.statSync(keysFile);
      if (process.platform !== 'win32' && (stat.mode & 0o777) !== 0o600) throw new Error('assistant-keys.json mode ' + (stat.mode & 0o777).toString(8));
      const raw = fs.readFileSync(keysFile, 'utf8');
      const stored = JSON.parse(raw)[provider];
      if (typeof stored !== 'string' || !stored) throw new Error('no entry for ' + provider + ' in assistant-keys.json');
      if (raw.includes(secret) || Buffer.from(stored, 'base64').includes(secret)) throw new Error('assistant-keys.json holds the key unencrypted');
      if (assistant.keys.get(provider) !== secret) throw new Error('the saved key does not decrypt back');
    } finally {
      const cleared = assistant.clearKey(provider);
      if (cleared.keys[provider] !== false) throw new Error('clearKey kept the key');
      if (!fileExisted) {
        try {
          if (!Object.keys(JSON.parse(fs.readFileSync(keysFile, 'utf8'))).length) fs.unlinkSync(keysFile);
        } catch { /* left as it is */ }
      }
    }
  }

  const events = [];
  const unobserve = assistant.observe((win, event) => { if (win === w) events.push(event); });
  let tab = null;

  try {
    await t('assistant: agents mode is on for the panel', async () => {
      if (!agents.status().running) throw new Error('bridge not running: ' + agents.status().error);
    });

    await t('assistant: settings are validated and saved, keys stay out of settings.json', async () => {
      const bad = [
        [{ provider: 'nope' }, /provider/i],
        [{ baseUrl: 'file:///etc/passwd' }, /http/i],
        [{ effort: 'extreme' }, /effort/i],
        [{ fallbacks: 'yes' }, /true or false/i],
        [{ model: 'm'.repeat(201) }, /too long/i],
      ];
      for (const [patch, pattern] of bad) {
        let message = '';
        try { assistant.save(patch); } catch (err) { message = err.message; }
        if (!pattern.test(message)) throw new Error(`${JSON.stringify(patch).slice(0, 60)} gave: ${message || 'no error'}`);
      }
      const info = assistant.save({ provider: 'custom', baseUrl: providerUrl, model: 'fake-model' });
      if (info.settings.provider !== 'custom' || info.settings.baseUrl !== providerUrl || info.settings.model !== 'fake-model') {
        throw new Error('not saved: ' + JSON.stringify(info.settings));
      }
      if (info.presets.length !== 7 || !info.presets.some((p) => p.id === 'anthropic' && p.needsKey)) throw new Error('presets: ' + JSON.stringify(info.presets));
      if (!info.keyStore || typeof info.keyStore.ok !== 'boolean') throw new Error('keyStore: ' + JSON.stringify(info.keyStore));
      settings.flush();
      const settingsPath = path.join(app.getPath('userData'), 'settings.json');
      const onDisk = fs.readFileSync(settingsPath, 'utf8');
      if (!/"assistant"/.test(onDisk) || /apiKey|"key"/.test(onDisk)) throw new Error('settings.json assistant section looks wrong');
      const st = assistant.state(w);
      if (!st.configured) throw new Error('not configured: ' + st.error);
      await checkKeyStorage(info, settingsPath);
    });

    await t('assistant: assistant-models lists the fake server\'s models; test() spends no tokens', async () => {
      const { models } = await assistant.models({ provider: 'custom', baseUrl: providerUrl });
      if (JSON.stringify(models) !== '["fake-model"]') throw new Error('models: ' + JSON.stringify(models));
      const before = fake.seen.requests.length;
      const res = await assistant.test();
      if (!res.ok) throw new Error('test failed: ' + res.message);
      if (fake.seen.requests.length !== before) throw new Error('test() sent a chat request');
      const claude = await assistant.models({ provider: 'anthropic' });
      if (!claude.models.includes('claude-opus-5-5')) throw new Error('claude models: ' + JSON.stringify(claude));
    });

    await t('assistant: the panel opens at the right and the tab area shrinks', async () => {
      tab = w.tabs.create(base + '/');
      await settle(300);
      await waitLoad(tab.wc);
      await settle(300);
      const fullWidth = w.win.getContentBounds().width;
      w.togglePanel(true);
      if (!w.panelOpen || !w.panelView) throw new Error('panel did not open');
      await settle(300);
      await waitLoad(w.panelView.webContents);
      await settle(800);
      const pb = w.panelView.getBounds();
      const tb = tab.view.getBounds();
      if (pb.width !== 380 || pb.x !== fullWidth - 380 || pb.y !== w.chromeHeight) throw new Error('panel bounds: ' + JSON.stringify(pb));
      if (tb.width !== fullWidth - 380) throw new Error('tab bounds: ' + JSON.stringify(tb));
      if (w.tabBounds().width !== fullWidth - 380) throw new Error('tabBounds: ' + JSON.stringify(w.tabBounds()));
      const url = w.panelView.webContents.getURL();
      if (!/^biclutch:\/\/panel\/?$/.test(url)) throw new Error('panel url: ' + url);
      const bridge = await w.panelView.webContents.executeJavaScript('typeof window.biclutchPages + "/" + typeof (window.biclutchPages && window.biclutchPages.on)');
      if (bridge !== 'object/function') throw new Error('panel page bridge: ' + bridge);
    });

    await t('assistant: hand-off shares the active tab and the panel hears about it', async () => {
      const res = assistant.handoff(w);
      if (!res.tab || res.tab.tabId !== tab.id || res.tab.access !== 'shared') throw new Error('handoff: ' + JSON.stringify(res));
      const tabEvent = events.filter((e) => e.type === 'tab').pop();
      if (!tabEvent || !tabEvent.tab || tabEvent.tab.access !== 'shared') throw new Error('no tab event: ' + JSON.stringify(events));
      const st = assistant.state(w);
      if (!st.tab || st.tab.access !== 'shared') throw new Error('state tab: ' + JSON.stringify(st.tab));
    });

    await t('assistant: a message runs list_tabs, snapshot and answers, in order', async () => {
      events.length = 0;
      const sent = await assistant.send(w, 'look at this page');
      if (!sent || sent.ok !== true) throw new Error('send: ' + JSON.stringify(sent));
      let busyError = '';
      try { await assistant.send(w, 'again'); } catch (err) { busyError = err.message; }
      if (busyError !== 'The assistant is still working.') throw new Error('second send: ' + (busyError || 'accepted'));
      const deadline = Date.now() + 30000;
      while (!events.some((e) => e.type === 'done') && Date.now() < deadline) await settle(100);
      const kinds = events.filter((e) => e.type !== 'tab').map((e) => (e.type === 'tool' || e.type === 'tool_result' ? `${e.type}:${e.name}` : e.type));
      const order = kinds.filter((k, i) => k !== 'text' || kinds[i - 1] !== 'text').join(',');
      const want = 'start,tool:list_tabs,tool_result:list_tabs,tool:snapshot,tool_result:snapshot,text,done';
      if (order !== want) throw new Error(`events: ${order} ${JSON.stringify(events.filter((e) => e.type === 'error'))}`);
      const results = events.filter((e) => e.type === 'tool_result');
      if (!results.every((e) => e.ok)) throw new Error('a tool failed: ' + JSON.stringify(results));
      const text = events.filter((e) => e.type === 'text').map((e) => e.delta).join('');
      if (text !== 'All done.') throw new Error('text: ' + text);
      const done = events.find((e) => e.type === 'done');
      if (done.stopReason !== 'end') throw new Error('stopReason: ' + done.stopReason);
    });

    await t('assistant: the provider got the snapshot, the tab preamble, and no password', async () => {
      const reqs = fake.seen.requests;
      if (reqs.length !== 3) throw new Error('chat requests: ' + reqs.length);
      if (fake.seen.listedTabId !== tab.id) throw new Error('list_tabs showed tab ' + fake.seen.listedTabId);
      const first = reqs[0].messages.find((m) => m.role === 'user');
      if (!first || !String(first.content).includes(`[Current tab ${tab.id}:`) || !/handed over/.test(first.content)) {
        throw new Error('no tab preamble: ' + JSON.stringify(first));
      }
      const tools = reqs[2].messages.filter((m) => m.role === 'tool').map((m) => String(m.content));
      const snap = tools[1] || '';
      if (!/textbox "Your name"/.test(snap) || !/Password.*\[hidden\]/.test(snap)) throw new Error('snapshot result:\n' + snap);
      const everything = JSON.stringify(reqs);
      if (everything.includes(SECRET)) throw new Error('the password value reached the provider');
      if (fake.seen.auth.some(Boolean)) throw new Error('an Authorization header was sent without a key');
    });

    await t('assistant: the transcript keeps the conversation for the panel', async () => {
      const st = assistant.state(w);
      const roles = st.messages.map((m) => m.role).join(',');
      if (roles !== 'user,tool,tool,assistant') throw new Error('roles: ' + roles + ' ' + JSON.stringify(st.messages));
      if (st.messages[3].text !== 'All done.' || st.messages[1].name !== 'list_tabs' || st.messages[2].ok !== true) {
        throw new Error('messages: ' + JSON.stringify(st.messages));
      }
      if (st.busy) throw new Error('still busy');
      await settle(600);
      await shot('assistant-panel.png', w.panelView.webContents);
      await shot('assistant-chrome.png', w.chromeView.webContents);
      await assistant.reset(w);
      if (assistant.state(w).messages.length) throw new Error('reset kept messages');
    });

    await t('assistant: closing the panel gives the tab its width back', async () => {
      w.togglePanel(false);
      const fullWidth = w.win.getContentBounds().width;
      if (w.panelOpen || w.panelView.getVisible()) throw new Error('panel still shown');
      if (tab.view.getBounds().width !== fullWidth) throw new Error('tab bounds: ' + JSON.stringify(tab.view.getBounds()));
    });

    await t('assistant: Claude Desktop config install and remove (test file only)', async () => {
      const configPath = path.join(outDir, 'claude-desktop', 'claude_desktop_config.json');
      fs.rmSync(path.dirname(configPath), { recursive: true, force: true });
      const previous = process.env.BICLUTCH_CLAUDE_DESKTOP_CONFIG;
      process.env.BICLUTCH_CLAUDE_DESKTOP_CONFIG = configPath;
      try {
        let st = agents.desktopStatus();
        if (st.path !== configPath || st.installed || st.exists) throw new Error('status before: ' + JSON.stringify(st));
        if (st.command !== process.execPath || !st.args.includes('--mcp-stdio')) throw new Error('command: ' + JSON.stringify(st));
        // The bridge needs the browser's own sandbox setting, or it can abort where the sandbox can't start.
        if (st.args.includes('--no-sandbox') !== app.commandLine.hasSwitch('no-sandbox')) throw new Error('sandbox switch: ' + JSON.stringify(st.args));
        st = agents.installDesktop();
        if (!st.installed) throw new Error('not installed: ' + JSON.stringify(st));
        const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
        const entry = cfg.mcpServers && cfg.mcpServers.biclutch;
        if (!entry || entry.command !== process.execPath || JSON.stringify(entry.args) !== JSON.stringify(st.args)) {
          throw new Error('entry: ' + JSON.stringify(cfg));
        }
        st = agents.removeDesktop();
        if (st.installed) throw new Error('still installed');
        const after = JSON.parse(fs.readFileSync(configPath, 'utf8'));
        if (after.mcpServers && after.mcpServers.biclutch) throw new Error('entry left: ' + JSON.stringify(after));
        const info = agents.connectionInfo();
        if (!info.claudeCodeStdioCommand.startsWith('claude mcp add biclutch -- "') || info.claudeCodeStdioCommand.includes(info.token)) {
          throw new Error('stdio command: ' + info.claudeCodeStdioCommand);
        }
        if (!JSON.parse(info.desktopJson).mcpServers.biclutch.args.includes('--mcp-stdio')) throw new Error('desktopJson: ' + info.desktopJson);
      } finally {
        if (previous === undefined) delete process.env.BICLUTCH_CLAUDE_DESKTOP_CONFIG;
        else process.env.BICLUTCH_CLAUDE_DESKTOP_CONFIG = previous;
      }
    });

    await t('assistant: the stdio bridge answers initialize and tools/list, then exits', async () => {
      settings.flush();
      // Exactly the command Settings shows and "Add to Claude Desktop" writes.
      const { command, args } = ctx.stdioCommand();
      const scratchDir = path.join(app.getPath('userData'), 'mcp-stdio');
      const res = await runStdio(command, args, [
        { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'smoke', version: '1' } } },
        { jsonrpc: '2.0', method: 'notifications/initialized' },
        { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
      ], { expect: 2 });
      if (res.replies.length !== 2) throw new Error(`replies: ${JSON.stringify(res.replies).slice(0, 400)} stderr: ${res.stderr.slice(-600)}`);
      const [init, list] = res.replies;
      if (!init.result || init.result.serverInfo.name !== 'biclutch') throw new Error('initialize: ' + JSON.stringify(init).slice(0, 300));
      if (!list.result || list.result.tools.length !== 13) throw new Error('tools/list: ' + JSON.stringify(list).slice(0, 300));
      if (res.rest.trim()) throw new Error('extra stdout: ' + res.rest.slice(0, 200));
      if (res.code !== 0) throw new Error(`exit code ${res.code} ${res.signal || ''} stderr: ${res.stderr.slice(-600)}`);
      // Chromium's own files go in the profile's mcp-stdio folder, not a shared temp folder.
      if (!fs.statSync(scratchDir).isDirectory()) throw new Error('no mcp-stdio folder in the profile');
      if (process.platform !== 'win32' && (fs.statSync(scratchDir).mode & 0o077)) throw new Error('mcp-stdio folder mode ' + (fs.statSync(scratchDir).mode & 0o777).toString(8));
    });
  } finally {
    unobserve();
    if (w.panelOpen) w.togglePanel(false);
    if (tab && !tab.wc.isDestroyed()) {
      agents.takeBack(tab, 'person');
      w.tabs.close(tab.id);
    }
    settings.set({ assistant: savedAssistant, mode: 'browse' });
    await agents.applyMode();
    settings.flush();
    site.close();
    fake.server.close();
  }
};
