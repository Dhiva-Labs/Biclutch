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
const { TOOL_NAMES } = require('./smoke-agents');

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

/** A server that only lists models and records each request's Authorization header. */
function modelServer() {
  const seen = { auth: [], urls: [] };
  const server = http.createServer((req, res) => {
    seen.urls.push(req.url);
    seen.auth.push(req.headers.authorization || '');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ object: 'list', data: [{ id: 'fake-model', object: 'model' }] }));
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
      // No keyring: saving is refused, and a key for this session only works instead.
      let message = '';
      try { assistant.setKey(provider, secret); } catch (err) { message = err.message; }
      if (!/secure storage/i.test(message)) throw new Error('setKey without secure storage gave: ' + (message || 'no error'));
      if (fs.existsSync(keysFile) && fs.readFileSync(keysFile, 'utf8').includes(secret)) throw new Error('the key was written without encryption');
      await checkSessionKey(settingsPath);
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
      // A custom key is saved with the address it is for; a cloud key has its own fixed address.
      const entry = JSON.parse(raw)[provider];
      const stored = entry && typeof entry === 'object' ? entry.encrypted : entry;
      if (typeof stored !== 'string' || !stored) throw new Error('no entry for ' + provider + ' in assistant-keys.json');
      if (provider === 'custom' && (!entry || entry.address !== providerUrl)) throw new Error('custom key saved for ' + JSON.stringify(entry && entry.address));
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
    // With a keyring, a key for this session only is still the person's choice.
    await checkSessionKey(settingsPath);
  }

  /**
   * Switches to a provider that needs a key (OpenAI) with no key, runs
   * fn(secret) with a made-up key, then forgets any OpenAI key and puts the
   * saved assistant settings back. Checks that clearKey forgets the key and
   * that assistant-keys.json is never touched. Returns false, running
   * nothing, when the profile already has an OpenAI key, which is never
   * touched.
   */
  async function withOpenAI(fn) {
    const keysFile = path.join(app.getPath('userData'), 'assistant-keys.json');
    const provider = 'openai';
    const info = assistant.settingsInfo();
    if (info.keys[provider]) return false;
    if (!info.keyStore || info.keyStore.sessionOnlyAvailable !== true) throw new Error('keyStore: ' + JSON.stringify(info.keyStore));
    const secret = `sk-smoke-session-${crypto.randomBytes(16).toString('hex')}`;
    const read = () => (fs.existsSync(keysFile) ? fs.readFileSync(keysFile) : null);
    const before = read();
    const untouched = () => {
      const now = read();
      return before === null ? now === null : now !== null && now.equals(before);
    };
    const previous = assistant.saved();
    try {
      assistant.save({ provider, baseUrl: '', model: 'fake-model' });
      if (assistant.state(w).configured) throw new Error('configured before a key was set');
      await fn(secret, untouched);
    } finally {
      try {
        const cleared = assistant.clearKey(provider);
        if (cleared.keys[provider] !== false || cleared.sessionKeys[provider] !== false) throw new Error('clearKey kept the session key');
        if (assistant.keys.get(provider) !== '') throw new Error('the session key is still there after clearKey');
        if (assistant.state(w).configured) throw new Error('still configured after the session key was cleared');
      } finally {
        assistant.save(previous);
      }
    }
    if (!untouched()) throw new Error('assistant-keys.json changed');
    return true;
  }

  /** withOpenAI() with the key kept for this session only through the host; only booleans report it. */
  function withSessionKey(fn) {
    return withOpenAI(async (secret, untouched) => {
      const saved = assistant.setKey('openai', secret, { sessionOnly: true });
      if (saved.keys.openai !== true || !saved.sessionKeys || saved.sessionKeys.openai !== true) {
        throw new Error('session key not reported: ' + JSON.stringify({ keys: saved.keys, sessionKeys: saved.sessionKeys }));
      }
      if (JSON.stringify(saved).includes(secret)) throw new Error('setKey() returned the key');
      if (!untouched()) throw new Error('assistant-keys.json changed for a key kept for this session only');
      await fn(secret);
    });
  }

  /** A key for this session only makes state() configured and stays in memory only. */
  async function checkSessionKey(settingsPath) {
    const ran = await withSessionKey(async (secret) => {
      const st = assistant.state(w);
      if (!st.configured) throw new Error('not configured with a session key: ' + st.error);
      if (st.keyWeak) throw new Error('a session key was reported as weakly stored');
      settings.flush();
      if (fs.readFileSync(settingsPath, 'utf8').includes(secret)) throw new Error('the session key reached settings.json');
      for (const [name, value] of Object.entries({ settingsInfo: assistant.settingsInfo(), state: st })) {
        if (JSON.stringify(value).includes(secret)) throw new Error(`${name}() returned the session key`);
      }
      if (assistant.keys.get('openai') !== secret) throw new Error('the session key does not come back');
    });
    if (!ran) console.log('  (session key checks skipped: this profile already has an OpenAI key)');
  }

  /** Runs `expr` in the page until it returns something truthy. */
  async function waitFor(wc, expr, what, timeoutMs = 8000) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const value = await wc.executeJavaScript(expr);
      if (value) return value;
      if (Date.now() > deadline) throw new Error('timed out waiting for ' + what);
      await settle(100);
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
      const info = assistant.save({ provider: 'custom', baseUrl: providerUrl, model: 'fake-model', confirmLocal: false });
      if (info.settings.provider !== 'custom' || info.settings.baseUrl !== providerUrl || info.settings.model !== 'fake-model') {
        throw new Error('not saved: ' + JSON.stringify(info.settings));
      }
      // The fake provider is on this computer: like Ollama, it runs the
      // assistant only after the person confirms they run it.
      const host = new URL(providerUrl).host;
      const unconfirmed = assistant.state(w);
      if (unconfirmed.configured || unconfirmed.error !== `Confirm in Settings that you run the server at ${host} yourself.`) {
        throw new Error('custom on this computer before confirming: ' + JSON.stringify({ configured: unconfirmed.configured, error: unconfirmed.error }));
      }
      if (!info.localServer || info.localConfirmed) throw new Error('settingsInfo: ' + JSON.stringify({ localServer: info.localServer, localConfirmed: info.localConfirmed }));
      const chatsBefore = fake.seen.requests.length;
      let refused = '';
      try { await assistant.send(w, 'hi'); } catch (err) { refused = err.message; }
      if (refused !== 'Set up the assistant in Settings first.') throw new Error('send before confirming: ' + (refused || 'accepted'));
      if (fake.seen.requests.length !== chatsBefore) throw new Error('the unconfirmed server got a chat request');
      if (!assistant.save({ confirmLocal: true }).localConfirmed) throw new Error('confirmLocal not recorded');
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

    await t('assistant: a custom key goes only to the address it was saved for', async () => {
      if (assistant.settingsInfo().keys.custom) {
        console.log('  (skipped: this profile already has a custom key)');
        return;
      }
      const a = modelServer();
      const b = modelServer();
      await new Promise((r) => a.server.listen(0, '127.0.0.1', r));
      await new Promise((r) => b.server.listen(0, '127.0.0.1', r));
      const urlA = `http://127.0.0.1:${a.server.address().port}/v1`;
      const urlB = `http://127.0.0.1:${b.server.address().port}/v1`;
      const secret = `sk-smoke-bound-${crypto.randomBytes(12).toString('hex')}`;
      try {
        assistant.save({ provider: 'custom', baseUrl: urlA, model: 'fake-model' });
        assistant.setKey('custom', secret, { sessionOnly: true });
        await assistant.models({ provider: 'custom', baseUrl: urlA });
        if (a.seen.auth.at(-1) !== `Bearer ${secret}`) throw new Error('the key did not reach its own address');
        assistant.save({ baseUrl: urlB });
        const res = await assistant.test();
        if (res.ok || !/saved for another address/.test(res.message)) throw new Error('test() at the new address: ' + JSON.stringify(res));
        if (assistant.state(w).configured) throw new Error('configured with a key saved for another address');
        if (!assistant.settingsInfo().keyElsewhere.custom) throw new Error('keyElsewhere not reported');
        let message = '';
        try { await assistant.models({ provider: 'custom', baseUrl: urlB }); } catch (err) { message = err.message; }
        if (!/saved for another address/.test(message)) throw new Error('models() at the new address: ' + (message || 'no error'));
        if (b.seen.auth.length) throw new Error('the new address got requests: ' + JSON.stringify(b.seen));
      } finally {
        assistant.clearKey('custom');
        assistant.save({ provider: 'custom', baseUrl: providerUrl, model: 'fake-model' });
        a.server.close();
        b.server.close();
      }
    });

    await t('assistant: a local preset is used only after the person confirms it in Settings', async () => {
      const previous = assistant.saved();
      let page = null;
      try {
        assistant.save({ provider: 'lmstudio', baseUrl: '', model: 'fake-model', confirmLocal: false });
        page = w.tabs.create('biclutch://settings');
        let st = assistant.state(w);
        if (st.configured || !/Confirm in Settings that you run LM Studio/.test(st.error)) throw new Error('state before: ' + JSON.stringify({ configured: st.configured, error: st.error }));
        let refused = '';
        try { await assistant.send(w, 'hi'); } catch (err) { refused = err.message; }
        if (refused !== 'Set up the assistant in Settings first.') throw new Error('send before confirming: ' + (refused || 'accepted'));
        await settle(300);
        await waitLoad(page.wc);
        const wc = page.wc;
        await waitFor(wc, 'document.getElementById("asProvider").value === "lmstudio" && !document.getElementById("asLocalRow").hidden', 'the local server row');
        const before = await wc.executeJavaScript(`(() => {
          const $ = (id) => document.getElementById(id);
          return { button: !$('asLocalConfirm').hidden, text: $('asLocalRow').textContent, note: $('assistantCard').textContent };
        })()`);
        if (!before.button || !/decides what the assistant does/.test(before.text)) throw new Error('local row: ' + JSON.stringify(before));
        if (!/page text and screenshots/.test(before.note) || !/tabs it or another connected agent opens/.test(before.note)) throw new Error('assistant note: ' + before.note);
        await wc.executeJavaScript('document.getElementById("asLocalRow").scrollIntoView({ block: "center" }); true');
        await settle(200);
        await shot('assistant-settings-local.png', wc);
        await wc.executeJavaScript('document.getElementById("asLocalConfirm").click(); true');
        await waitFor(wc, 'document.getElementById("asLocalConfirm").hidden && document.getElementById("asLocalStatus").textContent === "You said you run this server."', 'the confirmation');
        if (!assistant.settingsInfo().localConfirmed) throw new Error('not confirmed in settings');
        st = assistant.state(w);
        if (!st.configured) throw new Error('not configured after confirming: ' + st.error);
      } finally {
        if (page && !page.wc.isDestroyed()) w.tabs.close(page.id);
        assistant.save({ provider: 'lmstudio', baseUrl: '', confirmLocal: false });
        assistant.save(previous);
      }
    });

    await t('assistant: a custom base URL on this computer gets the same row and confirmation', async () => {
      const previous = assistant.saved();
      const other = `http://localhost:${fake.server.address().port}/v1`;
      let page = null;
      try {
        assistant.save({ provider: 'custom', baseUrl: other, model: 'fake-model', confirmLocal: false });
        if (assistant.state(w).configured) throw new Error('custom at localhost ran without a confirmation');
        page = w.tabs.create('biclutch://settings');
        await settle(300);
        await waitLoad(page.wc);
        const wc = page.wc;
        await waitFor(wc, 'document.getElementById("asProvider").value === "custom" && !document.getElementById("asLocalRow").hidden && !document.getElementById("asLocalConfirm").hidden', 'the local server row for custom');
        await wc.executeJavaScript('document.getElementById("asLocalConfirm").click(); true');
        await waitFor(wc, 'document.getElementById("asLocalConfirm").hidden && document.getElementById("asLocalStatus").textContent === "You said you run this server."', 'the confirmation');
        const st = assistant.state(w);
        if (!st.configured) throw new Error('not configured after confirming: ' + st.error);
      } finally {
        if (page && !page.wc.isDestroyed()) w.tabs.close(page.id);
        assistant.save({ provider: 'custom', baseUrl: other, confirmLocal: false });
        assistant.save(previous);
      }
    });

    await t('assistant: Settings shows the key state, the risky-actions switch and the activity button', async () => {
      const page = w.tabs.create('biclutch://settings');
      try {
        await settle(300);
        await waitLoad(page.wc);
        const wc = page.wc;
        const read = () => wc.executeJavaScript(`(() => {
          const $ = (id) => document.getElementById(id);
          return {
            status: $('asKeyStatus').textContent,
            noStore: !$('asKeyNoStore').hidden,
            save: !$('asKeySave').hidden,
            session: !$('asKeySession').hidden,
            sessionBox: !$('asKeySessionRow').hidden,
            risky: !!$('agentConfirmRisky') && $('agentConfirmRisky').type === 'checkbox',
            riskyShown: !$('agentConfirmRisky').closest('.row').hidden,
            riskyChecked: $('agentConfirmRisky').checked,
            activity: $('agentActivity').textContent,
          };
        })()`);
        await waitFor(wc, 'document.getElementById("asKeyStatus").textContent === "No key" || document.getElementById("asKeyStatus").textContent === "Key saved"', 'the key status');
        await waitFor(wc, '!document.getElementById("agentConfirmRisky").closest(".row").hidden', 'the Agents section in agents mode');
        const store = assistant.settingsInfo().keyStore;
        const ok = store.ok;
        console.log(`  (key store: ${ok ? 'encrypted' : 'no encryption'}, backend ${store.backend})`);
        const ui = await read();
        if (ui.noStore === ok || ui.save !== ok || ui.session === ok || ui.sessionBox !== ok) throw new Error(`key controls with keyStore.ok=${ok}: ${JSON.stringify(ui)}`);
        if (!ui.risky || !ui.riskyShown || ui.activity !== 'View agent activity') throw new Error('agents controls: ' + JSON.stringify(ui));
        if (ui.riskyChecked !== agents.connectionInfo().confirmRisky) throw new Error('switch does not match confirmRisky: ' + JSON.stringify(ui));

        // A key kept for this session only shows as such once the page reloads its settings.
        const ran = await withSessionKey(async (secret) => {
          wc.reload();
          await settle(300);
          await waitLoad(wc);
          await waitFor(wc, 'document.getElementById("asKeyStatus").textContent === "Key for this session only"', 'the session key status');
          const html = await wc.executeJavaScript('document.documentElement.outerHTML + document.getElementById("asKey").value');
          if (html.includes(secret)) throw new Error('the session key reached the Settings page');
          await wc.executeJavaScript('document.getElementById("asKeyRow").scrollIntoView({ block: "center" }); true');
          await settle(200);
          await shot('assistant-settings-key.png', wc);
        });
        if (!ran) console.log('  (session key status skipped: this profile already has an OpenAI key)');

        // The person types a key and keeps it for this session only: "Use for
        // this session only" without a keyring, the checkbox with one.
        await withOpenAI(async (secret, untouched) => {
          wc.reload();
          await settle(300);
          await waitLoad(wc);
          await waitFor(wc, 'document.getElementById("asProvider").value === "openai" && document.getElementById("asKeyStatus").textContent === "No key"', 'the OpenAI key row');
          await wc.executeJavaScript(`(() => {
            const $ = (id) => document.getElementById(id);
            $('asKey').value = ${JSON.stringify(secret)};
            if (!$('asKeySessionRow').hidden) $('asKeySessionOnly').checked = true;
            ($('asKeySession').hidden ? $('asKeySave') : $('asKeySession')).click();
            return true;
          })()`);
          const res = await waitFor(wc, `(() => {
            const status = document.getElementById('asKeyStatus').textContent;
            const error = document.getElementById('asErrorRow').hidden ? '' : document.getElementById('asError').textContent;
            return status === 'Key for this session only' || error ? { status, error, typed: document.getElementById('asKey').value } : null;
          })()`, 'the key to be kept');
          if (!untouched()) throw new Error('assistant-keys.json changed for a key typed for this session only');
          if (res.error) throw new Error('keeping the key for this session failed: ' + res.error);
          const info = assistant.settingsInfo();
          if (res.typed) throw new Error('the key field was not emptied');
          if (info.keys.openai !== true || info.sessionKeys.openai !== true) throw new Error('not kept for this session: ' + JSON.stringify(info.sessionKeys));
          if (assistant.keys.get('openai') !== secret) throw new Error('the typed key does not come back');
          if (!assistant.state(w).configured) throw new Error('not configured with the typed session key');
        });

        // The switch changes the setting and changes it back.
        wc.reload();
        await settle(300);
        await waitLoad(wc);
        await waitFor(wc, 'document.getElementById("asKeyStatus").textContent !== ""', 'the settings');
        await waitFor(wc, '!document.getElementById("agentConfirmRisky").closest(".row").hidden', 'the Agents section in agents mode');
        const start = (await read()).riskyChecked;
        const flip = async () => {
          await wc.executeJavaScript('document.getElementById("agentConfirmRisky").click(); true');
          await waitFor(wc, '!document.getElementById("agentConfirmRisky").disabled', 'the switch');
          await settle(100);
          return wc.executeJavaScript('({ checked: document.getElementById("agentConfirmRisky").checked, error: document.getElementById("agentConfirmRiskyError").hidden ? "" : document.getElementById("agentConfirmRiskyError").textContent })');
        };
        if (start !== agents.connectionInfo().confirmRisky) throw new Error('the switch does not show confirmRisky');
        const first = await flip();
        if (first.error) throw new Error('the switch failed: ' + first.error);
        if (first.checked === start) throw new Error('the switch did not change');
        if (agents.connectionInfo().confirmRisky !== first.checked) throw new Error('confirmRisky not saved: ' + agents.connectionInfo().confirmRisky);
        const second = await flip();
        if (second.error || second.checked !== start) throw new Error('the switch did not change back: ' + JSON.stringify(second));
        if (agents.connectionInfo().confirmRisky !== start) throw new Error('confirmRisky not restored');
        await wc.executeJavaScript('document.getElementById("agentConfirmRisky").scrollIntoView({ block: "center" }); true');
        await settle(200);
        await shot('assistant-settings-agents.png', wc);

        await wc.executeJavaScript('document.getElementById("agentActivity").click(); true');
        const deadline = Date.now() + 8000;
        while (!wc.getURL().startsWith('biclutch://activity') && Date.now() < deadline) await settle(100);
        if (!wc.getURL().startsWith('biclutch://activity')) throw new Error('activity button went to ' + wc.getURL());
      } finally {
        if (!page.wc.isDestroyed()) w.tabs.close(page.id);
      }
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
        if (!info.claudeCodeStdioCommand.startsWith('claude mcp add --scope user biclutch -- "') || info.claudeCodeStdioCommand.includes(info.token)) {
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
      const names = list.result && Array.isArray(list.result.tools) ? list.result.tools.map((x) => x.name).join(',') : '';
      if (names !== TOOL_NAMES.join(',')) throw new Error('tools/list: ' + (names || JSON.stringify(list).slice(0, 300)));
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
