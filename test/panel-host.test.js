'use strict';

const { test, describe, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const sdk = require('@anthropic-ai/sdk');
const { AssistantHost, TRANSCRIPT_CAP } = require('../src/main/agent/panel/host');

const Anthropic = sdk.default || sdk.Anthropic;

const TMP_ROOT = path.join(__dirname, '..', '.tmp');
fs.mkdirSync(TMP_ROOT, { recursive: true });
const tmp = fs.mkdtempSync(path.join(TMP_ROOT, 'biclutch-host-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const BUSY = 'The assistant is still working.';
const NOT_SET_UP = 'Set up the assistant in Settings first.';
const KEY = 'sk-test-abcdefghijklmnop';

// ---- fakes ----

function deferred() {
  let resolve;
  const promise = new Promise((res) => { resolve = res; });
  return { promise, resolve };
}

function fakeSafeStorage() {
  return {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptString: (s) => Buffer.from(`ENC:${Buffer.from(s, 'utf8').toString('hex')}`),
    decryptString: (buf) => Buffer.from(Buffer.from(buf).toString('utf8').slice(4), 'hex').toString('utf8'),
  };
}

function fakeSettings(initial = {}) {
  return {
    data: { mode: 'agents', ...initial },
    get() { return this.data; },
    set(patch) {
      for (const [k, v] of Object.entries(patch)) {
        this.data[k] = v && typeof v === 'object' && !Array.isArray(v) ? { ...(this.data[k] || {}), ...v } : v;
      }
      return this.data;
    },
    flush() { },
  };
}

function fakeTab(id = 12, { title = 'Inbox', url = 'https://mail.example.com/' } = {}) {
  return {
    id,
    pendingUrl: null,
    wc: { getTitle: () => title, getURL: () => url },
    currentUrl() { return url; },
  };
}

function fakeWindow(id = 1, tab = fakeTab()) {
  const sent = [];
  return {
    id,
    tabs: { active: tab },
    sent,
    panelView: {
      webContents: {
        isDestroyed: () => false,
        send: (channel, event) => sent.push({ channel, event }),
      },
    },
  };
}

function fakeBridge() {
  const access = new Map();
  return {
    access,
    shared: [],
    accessOf(tab) { return access.get(tab.id) || null; },
    share(tab, win) {
      this.shared.push({ tab, win });
      access.set(tab.id, 'shared');
      return true;
    },
  };
}

const TOOLS = [
  { name: 'list_tabs', handler: async () => ({ content: [{ type: 'text', text: 'Tabs you can use: tabId 12' }] }) },
  { name: 'snapshot', handler: async ({ tabId }) => ({ content: [{ type: 'text', text: `Page: Inbox (tab ${tabId})` }] }) },
];

/** An OpenAI-kind provider factory whose turns are scripted. */
function scripted(steps) {
  const log = { created: [], userTexts: [], turns: 0 };
  const factory = ({ preset, config, key }) => {
    log.created.push({ preset, config, key });
    return {
      newHistory: () => [],
      addUserText(history, text) { log.userTexts.push(text); history.push({ role: 'user', text }); },
      async turn(args) {
        log.turns += 1;
        const step = steps.shift();
        if (!step) throw new Error('The script ran out of turns.');
        return step(args);
      },
      addToolResults(history, results) { history.push({ role: 'tool', results }); },
    };
  };
  return { factory, log };
}

const callTool = (name, args) => () => ({ stopReason: 'tool_use', toolCalls: [{ id: `c-${name}`, name, args }] });
const say = (...chunks) => ({ onText }) => {
  for (const c of chunks) onText(c);
  return { stopReason: 'end', toolCalls: [] };
};

let dirCount = 0;
function makeHost({ settings = {}, steps = [], deps = {}, mode } = {}) {
  dirCount += 1;
  const userData = path.join(tmp, `profile-${dirCount}`);
  const stores = { settings: fakeSettings(mode === undefined ? {} : { mode }) };
  if (Object.keys(settings).length) stores.settings.data.assistant = settings;
  const agents = fakeBridge();
  const script = scripted(steps);
  const host = new AssistantHost({ stores, agents }, {
    safeStorage: fakeSafeStorage(),
    userData,
    tools: TOOLS,
    createOpenAI: script.factory,
    createAnthropic: script.factory,
    ...deps,
  });
  return { host, stores, agents, script, userData };
}

// A server on this computer: the person has confirmed they run it, as in
// Settings ("I run this server"), or the assistant wouldn't use it.
const CUSTOM = { provider: 'custom', baseUrl: 'http://127.0.0.1:9/v1', model: 'fake-model', localConfirmed: ['custom http://127.0.0.1:9/v1'] };

async function runToEnd(host, win) {
  await host.idle(win);
  return win.sent.filter((s) => s.event.type !== 'tab').map((s) => s.event);
}

// ---- tests ----

describe('settings', () => {
  test('settingsInfo lists every preset, the defaults and key presence only', () => {
    const { host } = makeHost();
    const info = host.settingsInfo();
    assert.deepStrictEqual(info.presets.map((p) => p.id), ['anthropic', 'openai', 'gemini', 'openrouter', 'ollama', 'lmstudio', 'custom']);
    const claude = info.presets[0];
    assert.strictEqual(claude.kind, 'anthropic');
    assert.strictEqual(claude.needsKey, true);
    assert.strictEqual(claude.defaultModel, 'claude-opus-5-5');
    assert.ok(claude.models.includes('claude-haiku-5-5'));
    const ollama = info.presets.find((p) => p.id === 'ollama');
    assert.deepStrictEqual(
      { kind: ollama.kind, needsKey: ollama.needsKey, local: ollama.local, baseUrl: ollama.baseUrl, models: ollama.models, vision: ollama.vision },
      { kind: 'openai', needsKey: false, local: true, baseUrl: 'http://127.0.0.1:11434/v1', models: [], vision: false },
    );
    assert.deepStrictEqual(info.settings, { provider: 'anthropic', baseUrl: '', model: '', effort: 'high', fallbacks: true });
    assert.strictEqual(Object.values(info.keys).every((v) => v === false), true);
    assert.deepStrictEqual(Object.keys(info.sessionKeys), Object.keys(info.keys));
    assert.strictEqual(Object.values(info.sessionKeys).every((v) => v === false), true);
    assert.deepStrictEqual(info.keyStore, { ok: true, backend: 'gnome_libsecret', weak: false, sessionOnlyAvailable: true });
  });

  test('save rejects unknown providers, non-http base URLs, bad effort, fallbacks and long models', () => {
    const { host, stores } = makeHost();
    const bad = [
      [{ provider: 'evil' }, /known assistant provider/],
      [{ provider: '__proto__' }, /known assistant provider/],
      [{ provider: 42 }, /known assistant provider/],
      [{ baseUrl: 'file:///etc/passwd' }, /http:\/\/ or https:\/\//],
      [{ baseUrl: 'javascript:alert(1)' }, /http:\/\/ or https:\/\//],
      [{ baseUrl: 'http://user:pw@host/v1' }, /user name or password/],
      [{ effort: 'extreme' }, /Effort must be one of/],
      [{ fallbacks: 'yes' }, /true or false/],
      [{ model: 'x'.repeat(201) }, /too long/],
      [{ model: 7 }, /must be text/],
      [null, /Nothing to save/],
    ];
    for (const [patch, pattern] of bad) {
      assert.throws(() => host.save(patch), pattern, JSON.stringify(patch));
    }
    assert.strictEqual(stores.settings.data.assistant, undefined);
  });

  test('save merges a partial patch, normalizes and returns the settings info', () => {
    const { host, stores } = makeHost();
    let info = host.save({ provider: 'ollama', baseUrl: ' http://127.0.0.1:11434/v1/ ', model: ' llama3 ' });
    assert.deepStrictEqual(info.settings, { provider: 'ollama', baseUrl: 'http://127.0.0.1:11434/v1', model: 'llama3', effort: 'high', fallbacks: true });
    info = host.save({ effort: 'max', fallbacks: false, ignored: 'x' });
    assert.deepStrictEqual(stores.settings.data.assistant, { provider: 'ollama', baseUrl: 'http://127.0.0.1:11434/v1', model: 'llama3', effort: 'max', fallbacks: false });
    assert.strictEqual(info.settings.effort, 'max');
    assert.strictEqual('ignored' in stores.settings.data.assistant, false);
    host.save({ model: 'x'.repeat(200) });
    assert.strictEqual(stores.settings.data.assistant.model.length, 200);
  });

  test('keys go to <userData>/assistant-keys.json, never into settings or any reply', () => {
    const { host, stores, userData } = makeHost();
    const info = host.setKey('openai', KEY);
    assert.strictEqual(info.keys.openai, true);
    assert.strictEqual(info.keys.anthropic, false);
    assert.ok(!JSON.stringify(info).includes(KEY));
    assert.ok(!JSON.stringify(stores.settings.data).includes(KEY));
    const file = path.join(userData, 'assistant-keys.json');
    const raw = fs.readFileSync(file, 'utf8');
    assert.ok(raw.includes('openai') && !raw.includes(KEY));
    assert.strictEqual(host.keys.get('openai'), KEY);
    assert.strictEqual(host.clearKey('openai').keys.openai, false);
    assert.throws(() => host.setKey('evil', KEY), /known assistant provider/);
    assert.throws(() => host.clearKey(undefined), /known assistant provider/);
  });
});

describe('keys for this session only', () => {
  /** safeStorage on Linux without a keyring: basic_text, and isEncryptionAvailable() is false. */
  function noKeyring() {
    return { ...fakeSafeStorage(), isEncryptionAvailable: () => false, getSelectedStorageBackend: () => 'basic_text' };
  }

  const keysFile = (userData) => path.join(userData, 'assistant-keys.json');

  test('setKey with sessionOnly keeps the key in memory, reports it, and never writes it', () => {
    const { host, stores, userData } = makeHost();
    const win = fakeWindow();
    const info = host.setKey('anthropic', KEY, { sessionOnly: true });
    assert.strictEqual(info.keys.anthropic, true);
    assert.strictEqual(info.sessionKeys.anthropic, true);
    assert.strictEqual(info.sessionKeys.openai, false);
    assert.ok(!JSON.stringify(info).includes(KEY), 'the reply has only booleans');
    assert.ok(!JSON.stringify(stores.settings.data).includes(KEY));
    assert.strictEqual(fs.existsSync(keysFile(userData)), false, 'no keys file');
    const st = host.state(win);
    assert.strictEqual(st.configured, true);
    assert.ok(!JSON.stringify(st).includes(KEY));
    assert.strictEqual(host.setup().key, KEY, 'the run gets the session key');
  });

  test('a restart forgets the session key; a saved key of another provider survives', () => {
    const { host, stores, agents, userData } = makeHost();
    host.setKey('openai', 'sk-openai-saved-0001');
    host.setKey('anthropic', KEY, { sessionOnly: true });
    const raw = fs.readFileSync(keysFile(userData), 'utf8');
    assert.ok(!raw.includes(KEY));
    assert.deepStrictEqual(Object.keys(JSON.parse(raw)), ['openai']);
    const again = new AssistantHost({ stores, agents }, { safeStorage: fakeSafeStorage(), userData, tools: TOOLS });
    const info = again.settingsInfo();
    assert.strictEqual(info.keys.anthropic, false);
    assert.strictEqual(info.sessionKeys.anthropic, false);
    assert.strictEqual(info.keys.openai, true);
    assert.strictEqual(again.state(fakeWindow()).configured, false);
  });

  test('without a keyring: saving is refused, a session key works, and clearKey forgets it', () => {
    const { host, userData } = makeHost({ deps: { safeStorage: noKeyring() } });
    const win = fakeWindow();
    let info = host.settingsInfo();
    assert.deepStrictEqual(info.keyStore, { ok: false, backend: 'basic_text', weak: true, sessionOnlyAvailable: true });
    assert.throws(() => host.setKey('anthropic', KEY), /Secure storage isn't available/);
    assert.throws(() => host.setKey('anthropic', KEY, { sessionOnly: false }), /Secure storage isn't available/);
    assert.strictEqual(host.state(win).configured, false);
    assert.strictEqual(host.state(win).keyWeak, false, 'saving is refused, so no key is on disk to be weakly stored');

    info = host.setKey('anthropic', KEY, { sessionOnly: true });
    assert.strictEqual(info.keys.anthropic, true);
    assert.strictEqual(info.sessionKeys.anthropic, true);
    let st = host.state(win);
    assert.strictEqual(st.configured, true);
    assert.strictEqual(st.keyWeak, false, 'a session key is never on disk, so it is not weakly stored');
    assert.strictEqual(fs.existsSync(keysFile(userData)), false);

    info = host.clearKey('anthropic');
    assert.strictEqual(info.keys.anthropic, false);
    assert.strictEqual(info.sessionKeys.anthropic, false);
    st = host.state(win);
    assert.strictEqual(st.configured, false);
    assert.strictEqual(fs.existsSync(keysFile(userData)), false);
  });

  test('the session key is used for model lists and connection tests', async () => {
    const seen = [];
    const { host } = makeHost({
      deps: {
        safeStorage: noKeyring(),
        listModels: async ({ key }) => { seen.push(`list:${key}`); return ['m1']; },
        anthropicClient: (key) => ({ models: { list: async () => { seen.push(`claude:${key}`); return { data: [] }; } } }),
      },
    });
    host.setKey('openai', KEY, { sessionOnly: true });
    await host.models({ provider: 'openai' });
    host.setKey('anthropic', KEY, { sessionOnly: true });
    const res = await host.test();
    assert.strictEqual(res.ok, true, res.message);
    assert.deepStrictEqual(seen, [`list:${KEY}`, `claude:${KEY}`]);
  });

  test('saving a key for good replaces the session key; setKey pushes state to open panels', () => {
    const { host, userData } = makeHost();
    const win = fakeWindow();
    host.state(win); // opens the window's slot
    host.setKey('anthropic', 'sk-session-abcdefghij', { sessionOnly: true });
    assert.ok(win.sent.some((s) => s.event.type === 'tab'), 'the panel is told to refresh');
    const info = host.setKey('anthropic', KEY);
    assert.strictEqual(info.sessionKeys.anthropic, false);
    assert.strictEqual(info.keys.anthropic, true);
    assert.ok(fs.readFileSync(keysFile(userData), 'utf8').includes('anthropic'));
    assert.strictEqual(host.setup().key, KEY);
  });

  test('sessionOnly must be a boolean; unknown providers are refused', () => {
    const { host } = makeHost();
    assert.throws(() => host.setKey('anthropic', KEY, { sessionOnly: 'yes' }), /sessionOnly must be true or false/);
    assert.throws(() => host.setKey('anthropic', KEY, { sessionOnly: 1 }), /sessionOnly must be true or false/);
    assert.throws(() => host.setKey('evil', KEY, { sessionOnly: true }), /known assistant provider/);
    assert.strictEqual(host.settingsInfo().keys.anthropic, false);
  });

  test('clearKey drops a session key first; a saved key under it is used again', () => {
    const { host, userData } = makeHost();
    host.setKey('anthropic', 'sk-ant-saved-key-0001');
    host.setKey('anthropic', KEY, { sessionOnly: true });
    let info = host.clearKey('anthropic');
    assert.strictEqual(info.keys.anthropic, true, 'the saved key is still set');
    assert.strictEqual(info.sessionKeys.anthropic, false);
    assert.strictEqual(host.setup().key, 'sk-ant-saved-key-0001');
    assert.deepStrictEqual(Object.keys(JSON.parse(fs.readFileSync(keysFile(userData), 'utf8'))), ['anthropic']);
    info = host.clearKey('anthropic');
    assert.strictEqual(info.keys.anthropic, false);
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(keysFile(userData), 'utf8')), {});
  });

  test('clearKey tells open panels to refresh even when removing the key fails', () => {
    const fake = {
      has: () => false,
      get: () => '',
      set() { },
      clear() { throw new Error('The key file couldn\'t be read.'); },
      available: () => ({ ok: true, backend: 'keychain', weak: false }),
    };
    const { host } = makeHost({ deps: { keyStore: fake } });
    const win = fakeWindow();
    host.state(win); // opens the window's slot
    assert.throws(() => host.clearKey('anthropic'), /couldn't be read/);
    assert.ok(win.sent.some((s) => s.event.type === 'tab'), 'the panel is told to refresh');
  });

  test('keyWeak follows a saved key on a weak store, also under a session key', () => {
    const safe = { ...fakeSafeStorage(), getSelectedStorageBackend: () => 'basic_text' };
    const { host } = makeHost({ deps: { safeStorage: safe } });
    const win = fakeWindow();
    host.setKey('anthropic', KEY, { sessionOnly: true });
    assert.strictEqual(host.state(win).keyWeak, false, 'only a session key: nothing on disk');
    host.setKey('anthropic', 'sk-ant-saved-key-0001');
    host.setKey('anthropic', KEY, { sessionOnly: true });
    assert.strictEqual(host.state(win).keyWeak, true, 'the saved key under the session key is still on disk');
    host.clearKey('anthropic');
    assert.strictEqual(host.state(win).keyWeak, true);
    host.clearKey('anthropic');
    assert.strictEqual(host.state(win).keyWeak, false);
  });

  test('a key store without isSessionOnly reports no session keys', () => {
    const fake = {
      has: (id) => id === 'anthropic',
      get: () => KEY,
      set() { },
      clear() { },
      available: () => ({ ok: true, backend: 'keychain', weak: false }),
    };
    const { host } = makeHost({ deps: { keyStore: fake } });
    const info = host.settingsInfo();
    assert.strictEqual(info.keys.anthropic, true);
    assert.strictEqual(info.sessionKeys.anthropic, false);
  });
});


describe('state and send', () => {
  test('state says configured only with a key, base URL and model as the preset needs', () => {
    const { host, stores } = makeHost();
    const win = fakeWindow();
    let st = host.state(win);
    assert.strictEqual(st.configured, false);
    assert.strictEqual(st.providerLabel, 'Claude (Anthropic)');
    assert.strictEqual(st.model, 'claude-opus-5-5');
    assert.strictEqual(st.busy, false);
    assert.strictEqual(st.keyWeak, false);
    assert.deepStrictEqual(st.messages, []);
    assert.deepStrictEqual(st.tab, { tabId: 12, title: 'Inbox', url: 'https://mail.example.com/', access: null });
    host.setKey('anthropic', KEY);
    assert.strictEqual(host.state(win).configured, true);

    stores.settings.data.assistant = { provider: 'custom', baseUrl: '', model: 'm' };
    assert.strictEqual(host.state(win).configured, false);
    stores.settings.data.assistant = { provider: 'custom', baseUrl: 'http://127.0.0.1:1/v1', model: '' };
    assert.strictEqual(host.state(win).configured, false);
    stores.settings.data.assistant = { ...CUSTOM, localConfirmed: [] };
    st = host.state(win);
    assert.strictEqual(st.configured, false, 'a server on this computer needs the person\'s confirmation');
    assert.strictEqual(st.error, 'Confirm in Settings that you run the server at 127.0.0.1:9 yourself.');
    stores.settings.data.assistant = { ...CUSTOM };
    st = host.state(win);
    assert.strictEqual(st.configured, true);
    assert.strictEqual(st.providerLabel, 'Other OpenAI-compatible');
    assert.strictEqual(st.model, 'fake-model');
  });

  test('keyWeak is true for keyed presets with a key saved on a basic_text key store', () => {
    const safe = { ...fakeSafeStorage(), getSelectedStorageBackend: () => 'basic_text' };
    const { host, stores } = makeHost({ deps: { safeStorage: safe } });
    const win = fakeWindow();
    assert.strictEqual(host.state(win).keyWeak, false, 'no key saved yet');
    host.setKey('anthropic', KEY);
    assert.strictEqual(host.state(win).keyWeak, true);
    stores.settings.data.assistant = { ...CUSTOM };
    assert.strictEqual(host.state(win).keyWeak, false);
  });

  test('keyWeak works with a key store without hasSaved', () => {
    let session = false;
    const fake = {
      has: (id) => id === 'anthropic',
      isSessionOnly: () => session,
      get: () => KEY,
      set() { },
      clear() { },
      available: () => ({ ok: true, backend: 'basic_text', weak: true }),
    };
    const { host } = makeHost({ deps: { keyStore: fake } });
    const win = fakeWindow();
    assert.strictEqual(host.state(win).keyWeak, true);
    session = true;
    assert.strictEqual(host.state(win).keyWeak, false);
  });

  test('send refuses until the assistant is set up', async () => {
    const { host } = makeHost();
    await assert.rejects(host.send(fakeWindow(), 'hi'), { message: NOT_SET_UP });
  });

  test('send starts a run, forwards events in order on assistant:event, and keeps a transcript', async () => {
    const { host, agents, script } = makeHost({
      settings: CUSTOM,
      steps: [callTool('list_tabs', {}), callTool('snapshot', { tabId: 12 }), say('All ', 'done.')],
    });
    const win = fakeWindow();
    agents.access.set(12, 'shared');
    const seen = [];
    host.observe((w, e) => seen.push({ w, e }));
    const res = await host.send(win, 'look at this page');
    assert.deepStrictEqual(res, { ok: true });
    assert.strictEqual(host.state(win).busy, true);
    const events = await runToEnd(host, win);
    assert.ok(win.sent.every((s) => s.channel === 'assistant:event'));
    assert.deepStrictEqual(events.map((e) => e.type), ['start', 'tool', 'tool_result', 'tool', 'tool_result', 'text', 'text', 'done']);
    assert.deepStrictEqual(events[1], { type: 'tool', name: 'list_tabs', args: {} });
    assert.strictEqual(events[4].ok, true);
    assert.strictEqual(events[7].stopReason, 'end');
    assert.strictEqual(seen.length, win.sent.length);
    assert.ok(seen.every((s) => s.w === win));

    // The config, key and tab preamble reached the provider.
    assert.strictEqual(script.log.created[0].config.model, 'fake-model');
    assert.strictEqual(script.log.created[0].preset.label, 'Other OpenAI-compatible');
    // Only the tab id and access: the page sets its title and address.
    assert.strictEqual(script.log.userTexts[0], '[Current tab 12: handed over]\n\nlook at this page');

    const st = host.state(win);
    assert.strictEqual(st.busy, false);
    assert.deepStrictEqual(st.messages, [
      { role: 'user', text: 'look at this page' },
      { role: 'tool', name: 'list_tabs', text: 'Tabs you can use: tabId 12', ok: true },
      { role: 'tool', name: 'snapshot', text: 'Page: Inbox (tab 12)', ok: true },
      { role: 'assistant', text: 'All done.' },
    ]);
  });

  test('a second send while busy throws, stop ends the run as stopped', async () => {
    const gate = deferred();
    const { host } = makeHost({
      settings: CUSTOM,
      steps: [({ signal }) => new Promise((resolve) => {
        signal.addEventListener('abort', () => resolve({ stopReason: 'stopped', toolCalls: [] }));
        gate.resolve();
      })],
    });
    const win = fakeWindow();
    await host.send(win, 'first');
    await gate.promise;
    await assert.rejects(host.send(win, 'second'), { message: BUSY });
    assert.strictEqual(host.stop(win), true);
    const events = await runToEnd(host, win);
    assert.deepStrictEqual(events.map((e) => e.type), ['start', 'done']);
    assert.strictEqual(events[1].stopReason, 'stopped');
    assert.strictEqual(host.stop(fakeWindow(99)), true);
  });

  test('empty and huge messages are refused before a run starts', async () => {
    const { host } = makeHost({ settings: CUSTOM });
    const win = fakeWindow();
    await assert.rejects(host.send(win, '   '), /Type a message/);
    await assert.rejects(host.send(win, 'x'.repeat(20001)), /too long/);
    assert.deepStrictEqual(host.state(win).messages, []);
  });

  test('provider errors become error entries in the transcript', async () => {
    const { host } = makeHost({ settings: CUSTOM, steps: [() => { throw new Error('Rate limited: try again in a moment.'); }] });
    const win = fakeWindow();
    await host.send(win, 'hi');
    const events = await runToEnd(host, win);
    assert.deepStrictEqual(events.map((e) => e.type), ['start', 'error', 'done']);
    assert.deepStrictEqual(host.state(win).messages.at(-1), { role: 'error', text: 'Rate limited: try again in a moment.' });
  });

  test('reset clears the transcript and history, stopping a run first', async () => {
    const gate = deferred();
    const lengths = [];
    const { host, script } = makeHost({
      settings: CUSTOM,
      steps: [
        say('one'),
        ({ signal }) => new Promise((resolve) => {
          signal.addEventListener('abort', () => resolve({ stopReason: 'stopped', toolCalls: [] }));
          gate.resolve();
        }),
        (args) => { lengths.push(args.history.length); return say('fresh')(args); },
      ],
    });
    const win = fakeWindow();
    await host.send(win, 'a');
    await host.idle(win);
    await host.send(win, 'b');
    await gate.promise;
    assert.strictEqual(await host.reset(win), true);
    assert.deepStrictEqual(host.state(win).messages, []);
    assert.strictEqual(host.state(win).busy, false);
    await host.send(win, 'c');
    await host.idle(win);
    // The provider got a new history: only the newest person message is in it.
    assert.deepStrictEqual(host.state(win).messages.map((m) => m.text), ['c', 'fresh']);
    assert.strictEqual(script.log.userTexts.length, 3);
    assert.deepStrictEqual(lengths, [1]);
  });

  test('the transcript keeps the newest entries only', async () => {
    const steps = [];
    for (let i = 0; i < TRANSCRIPT_CAP; i++) steps.push(say(`reply ${i}`));
    const { host } = makeHost({ settings: CUSTOM, steps });
    const win = fakeWindow();
    for (let i = 0; i < TRANSCRIPT_CAP; i++) {
      await host.send(win, `msg ${i}`);
      await host.idle(win);
    }
    const msgs = host.state(win).messages;
    assert.strictEqual(msgs.length, TRANSCRIPT_CAP);
    assert.deepStrictEqual(msgs.at(-1), { role: 'assistant', text: `reply ${TRANSCRIPT_CAP - 1}` });
    assert.deepStrictEqual(msgs[0], { role: 'user', text: `msg ${TRANSCRIPT_CAP / 2}` });
  });

  test('windows have separate assistants; forget stops and drops a window', async () => {
    const gate = deferred();
    const { host } = makeHost({
      settings: CUSTOM,
      steps: [({ signal }) => new Promise((resolve) => {
        signal.addEventListener('abort', () => resolve({ stopReason: 'stopped', toolCalls: [] }));
        gate.resolve();
      })],
    });
    const a = fakeWindow(1);
    const b = fakeWindow(2);
    await host.send(a, 'busy here');
    await gate.promise;
    assert.strictEqual(host.state(b).busy, false);
    const sentBefore = a.sent.length;
    host.forget(a);
    await new Promise((r) => setTimeout(r, 20));
    assert.strictEqual(a.sent.length, sentBefore, 'no events after the window is gone');
    assert.deepStrictEqual(host.state(a).messages, []);
  });
});

describe('tabs', () => {
  test('tabChanged sends a tab event only when the tab or its access changed, and only with a panel', () => {
    const { host, agents } = makeHost();
    const win = fakeWindow();
    host.tabChanged(win);
    host.tabChanged(win);
    assert.strictEqual(win.sent.length, 1);
    assert.deepStrictEqual(win.sent[0], {
      channel: 'assistant:event',
      event: { type: 'tab', tab: { tabId: 12, title: 'Inbox', url: 'https://mail.example.com/', access: null } },
    });
    agents.access.set(12, 'agent');
    host.tabChanged(win);
    assert.strictEqual(win.sent.at(-1).event.tab.access, 'agent');
    win.tabs.active = fakeTab(13, { title: 'Docs', url: 'https://docs.example.com/' });
    host.tabChanged(win);
    assert.strictEqual(win.sent.at(-1).event.tab.tabId, 13);
    win.tabs.active = null;
    host.tabChanged(win);
    assert.deepStrictEqual(win.sent.at(-1).event, { type: 'tab', tab: null });
    assert.strictEqual(win.sent.length, 4);

    const noPanel = fakeWindow(5);
    noPanel.panelView = null;
    host.tabChanged(noPanel);
    assert.strictEqual(noPanel.sent.length, 0);
    const destroyed = fakeWindow(6);
    destroyed.panelView.webContents.isDestroyed = () => true;
    host.tabChanged(destroyed);
    assert.strictEqual(destroyed.sent.length, 0);
  });

  test('a restored tab shows its pending title and address', () => {
    const { host } = makeHost();
    const tab = fakeTab(20, { url: 'https://later.example.com/' });
    tab.pendingUrl = 'https://later.example.com/';
    tab.pendingTitle = 'Later';
    assert.deepStrictEqual(host.tabInfo(fakeWindow(1, tab)), { tabId: 20, title: 'Later', url: 'https://later.example.com/', access: null });
  });

  test('handoff shares the active tab through the bridge', () => {
    const { host, agents } = makeHost();
    const win = fakeWindow();
    const res = host.handoff(win);
    assert.strictEqual(agents.shared.length, 1);
    assert.strictEqual(agents.shared[0].win, win);
    assert.deepStrictEqual(res.tab, { tabId: 12, title: 'Inbox', url: 'https://mail.example.com/', access: 'shared' });
    assert.strictEqual(win.sent.at(-1).event.tab.access, 'shared');
    host.handoff(win);
    assert.strictEqual(agents.shared.length, 1, 'an accessible tab is not shared again');
    const empty = fakeWindow(2, null);
    assert.deepStrictEqual(host.handoff(empty), { tab: null, shared: false });
  });
});

describe('providers, models and test', () => {
  test('the provider factory follows the preset kind', async () => {
    const made = [];
    const provider = (kind) => (opts) => {
      made.push({ kind, opts });
      return { newHistory: () => [], addUserText() { }, turn: async () => ({ stopReason: 'end', toolCalls: [] }), addToolResults() { } };
    };
    const { host } = makeHost({ deps: { createAnthropic: provider('anthropic'), createOpenAI: provider('openai') } });
    host.setKey('anthropic', KEY);
    const win = fakeWindow();
    await host.send(win, 'hi');
    await host.idle(win);
    host.save({ provider: 'custom', baseUrl: 'http://127.0.0.1:2/v1', model: 'm', confirmLocal: true });
    await host.send(win, 'hi');
    await host.idle(win);
    assert.deepStrictEqual(made.map((m) => m.kind), ['anthropic', 'openai']);
    assert.strictEqual(made[0].opts.key, KEY);
    assert.strictEqual(made[0].opts.config.effort, 'high');
    assert.strictEqual(made[0].opts.config.fallbacks, true);
    assert.strictEqual(made[1].opts.key, '');
    assert.strictEqual(made[1].opts.config.baseUrl, 'http://127.0.0.1:2/v1');
  });

  test('models: Claude from the preset, others from GET /models with the saved key', async () => {
    const calls = [];
    const listModels = async (opts) => { calls.push(opts); return ['b-model', 'a-model']; };
    const { host } = makeHost({ deps: { listModels } });
    assert.deepStrictEqual((await host.models({ provider: 'anthropic' })).models, ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-2']);
    assert.strictEqual(calls.length, 0);

    assert.deepStrictEqual(await host.models({ provider: 'custom', baseUrl: 'http://127.0.0.1:8080/v1/' }), { models: ['b-model', 'a-model'] });
    assert.strictEqual(calls[0].baseUrl, 'http://127.0.0.1:8080/v1');
    assert.strictEqual(calls[0].key, '');
    assert.strictEqual(calls[0].preset.label, 'Other OpenAI-compatible');

    host.setKey('openai', KEY);
    await host.models({ provider: 'openai', baseUrl: 'http://evil.example/v1' });
    assert.strictEqual(calls[1].baseUrl, 'https://api.openai.com/v1', 'a keyed preset never sends its key elsewhere');
    assert.strictEqual(calls[1].key, KEY);

    await host.models({ provider: 'ollama' });
    assert.strictEqual(calls[2].baseUrl, 'http://127.0.0.1:11434/v1');

    await assert.rejects(host.models({ provider: 'custom' }), /base URL/);
    await assert.rejects(host.models({ provider: 'custom', baseUrl: 'ftp://x' }), /http:\/\/ or https:\/\//);
    await assert.rejects(host.models({ provider: 'nope' }), /known assistant provider/);
  });

  test('models: an error quoting the key is masked', async () => {
    const listModels = async ({ key }) => { throw new Error(`bad key ${key}`); };
    const { host } = makeHost({ deps: { listModels } });
    host.setKey('openai', KEY);
    await assert.rejects(host.models({ provider: 'openai' }), { message: 'bad key [key]' });
  });

  test('test(): Claude lists models with the saved key, without spending tokens', async () => {
    const keys = [];
    let fail = null;
    const anthropicClient = (key) => {
      keys.push(key);
      return { models: { list: async () => { if (fail) throw fail; return { data: [] }; } } };
    };
    const { host } = makeHost({ deps: { anthropicClient } });
    let res = await host.test();
    assert.strictEqual(res.ok, false);
    assert.match(res.message, /API key/);
    assert.strictEqual(keys.length, 0);

    host.setKey('anthropic', KEY);
    res = await host.test();
    assert.strictEqual(res.ok, true);
    assert.deepStrictEqual(keys, [KEY]);

    fail = Object.create(Anthropic.AuthenticationError.prototype);
    res = await host.test();
    assert.deepStrictEqual(res, { ok: false, message: 'The Anthropic API key was rejected.' });
  });

  test('test(): OpenAI-compatible servers are checked with GET /models', async () => {
    let result = ['fake-model'];
    const listModels = async () => { if (result instanceof Error) throw result; return result; };
    const { host } = makeHost({ settings: { provider: 'custom', baseUrl: 'http://127.0.0.1:3/v1', model: '' }, deps: { listModels } });
    let res = await host.test();
    assert.strictEqual(res.ok, true);
    assert.match(res.message, /1 model available/);
    assert.match(res.message, /Choose a model/);
    host.save({ model: 'other' });
    res = await host.test();
    assert.match(res.message, /isn't in its list/);
    result = new Error("Couldn't reach Other OpenAI-compatible at http://127.0.0.1:3/v1. Is it running?");
    res = await host.test();
    assert.deepStrictEqual(res, { ok: false, message: result.message });
    host.save({ baseUrl: '' });
    res = await host.test();
    assert.strictEqual(res.ok, false);
    assert.match(res.message, /base URL/);
  });
});

describe('bridge: stdio connection details and Claude Desktop config', () => {
  const { AgentBridge } = require('../src/main/agent/bridge');
  const TOKEN = 'ab'.repeat(32);

  function makeBridge({ stdio, mode = 'agents' } = {}) {
    const settings = fakeSettings({ mode });
    settings.data.agents = { port: 23456, token: TOKEN, blockedHosts: [] };
    return new AgentBridge({
      stores: { settings },
      wm: { windows: [] },
      product: { name: 'Biclutch', version: '0.0.0' },
      stdioCommand: stdio === undefined ? () => ({ command: '/opt/Bi clutch/biclutch', args: ['/home/me/my app', '--mcp-stdio'] }) : stdio,
    });
  }

  test('connectionInfo adds a token-free stdio command, Claude Code command and Desktop JSON', () => {
    const info = makeBridge().connectionInfo();
    assert.deepStrictEqual(info.stdio, { command: '/opt/Bi clutch/biclutch', args: ['/home/me/my app', '--mcp-stdio'] });
    if (process.platform !== 'win32') {
      assert.strictEqual(info.claudeCodeStdioCommand, 'claude mcp add --scope user biclutch -- "/opt/Bi clutch/biclutch" "/home/me/my app" --mcp-stdio');
    }
    assert.ok(!info.claudeCodeStdioCommand.includes(TOKEN));
    assert.deepStrictEqual(JSON.parse(info.desktopJson), {
      mcpServers: { biclutch: { command: '/opt/Bi clutch/biclutch', args: ['/home/me/my app', '--mcp-stdio'] } },
    });
    assert.ok(!info.desktopJson.includes(TOKEN));
    assert.strictEqual(typeof info.notice, 'string');
    assert.ok(info.claudeCodeCommand.includes(TOKEN), 'the HTTP command still carries the token');
  });

  test('without a stdio command the stdio fields are empty', () => {
    const info = makeBridge({ stdio: null }).connectionInfo();
    assert.deepStrictEqual(info.stdio, { command: '', args: [] });
    assert.strictEqual(info.claudeCodeStdioCommand, '');
    assert.strictEqual(info.desktopJson, '');
  });

  test('statePayload reports running and error', () => {
    const st = makeBridge({ mode: 'browse' }).statePayload();
    assert.deepStrictEqual(st, { mode: 'browse', running: false, error: '', tabs: {}, pending: null, background: [] });
  });

  test('desktop install and remove use BICLUTCH_CLAUDE_DESKTOP_CONFIG and keep other servers', () => {
    const configPath = path.join(tmp, 'claude-desktop', 'claude_desktop_config.json');
    const previous = process.env.BICLUTCH_CLAUDE_DESKTOP_CONFIG;
    process.env.BICLUTCH_CLAUDE_DESKTOP_CONFIG = configPath;
    try {
      const bridge = makeBridge();
      let st = bridge.desktopStatus();
      assert.strictEqual(st.path, configPath);
      assert.strictEqual(st.exists, false);
      assert.strictEqual(st.installed, false);
      assert.strictEqual(st.command, '/opt/Bi clutch/biclutch');
      fs.mkdirSync(path.dirname(configPath), { recursive: true });
      fs.writeFileSync(configPath, JSON.stringify({ mcpServers: { other: { command: 'x' } }, theme: 'dark' }));
      st = bridge.installDesktop();
      assert.strictEqual(st.installed, true);
      const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      assert.deepStrictEqual(cfg.mcpServers.biclutch, { command: '/opt/Bi clutch/biclutch', args: ['/home/me/my app', '--mcp-stdio'] });
      assert.deepStrictEqual(cfg.mcpServers.other, { command: 'x' });
      assert.strictEqual(cfg.theme, 'dark');
      assert.ok(fs.existsSync(`${configPath}.bak`));
      st = bridge.removeDesktop();
      assert.strictEqual(st.installed, false);
      assert.deepStrictEqual(JSON.parse(fs.readFileSync(configPath, 'utf8')).mcpServers, { other: { command: 'x' } });

      fs.writeFileSync(configPath, '{ not json');
      assert.throws(() => bridge.installDesktop(), /isn't valid JSON/);
      assert.strictEqual(fs.readFileSync(configPath, 'utf8'), '{ not json');
      assert.throws(() => makeBridge({ stdio: null }).installDesktop(), /start itself/);
    } finally {
      if (previous === undefined) delete process.env.BICLUTCH_CLAUDE_DESKTOP_CONFIG;
      else process.env.BICLUTCH_CLAUDE_DESKTOP_CONFIG = previous;
    }
  });

  // Settings needs `stale` to offer adding Biclutch again.
  test('desktop status says when the entry starts another copy of Biclutch', () => {
    const configPath = path.join(tmp, 'claude-desktop-stale', 'claude_desktop_config.json');
    const previous = process.env.BICLUTCH_CLAUDE_DESKTOP_CONFIG;
    process.env.BICLUTCH_CLAUDE_DESKTOP_CONFIG = configPath;
    try {
      fs.mkdirSync(path.dirname(configPath), { recursive: true });
      fs.writeFileSync(configPath, JSON.stringify({
        mcpServers: { biclutch: { command: '/tmp/.mount_BiclutXYZ/biclutch', args: ['--mcp-stdio'] } },
      }));
      const bridge = makeBridge();
      let st = bridge.desktopStatus();
      assert.strictEqual(st.installed, true);
      assert.strictEqual(st.stale, true);
      st = bridge.installDesktop();
      assert.strictEqual(st.installed, true);
      assert.strictEqual(st.stale, false);
    } finally {
      if (previous === undefined) delete process.env.BICLUTCH_CLAUDE_DESKTOP_CONFIG;
      else process.env.BICLUTCH_CLAUDE_DESKTOP_CONFIG = previous;
    }
  });
});

// ---- local presets and keys (security review: local providers) ----

describe('local presets', () => {
  test('changing the provider without an address clears the old one; an address typed for it is kept', () => {
    const { host, stores } = makeHost();
    host.save({ provider: 'custom', baseUrl: 'https://gateway.example.com/v1', model: 'm' });
    // Only the provider changes (not how the Settings page saves, which clears it too).
    host.save({ provider: 'ollama' });
    assert.strictEqual(stores.settings.data.assistant.baseUrl, '');
    assert.strictEqual(host.setup().config.baseUrl, 'http://127.0.0.1:11434/v1', 'Ollama, not the gateway left from before');
    // An address the person gives with the provider, or later, is theirs.
    host.save({ provider: 'custom', baseUrl: 'https://gateway.example.com/v1' });
    assert.strictEqual(host.setup().config.baseUrl, 'https://gateway.example.com/v1');
    host.save({ provider: 'ollama', baseUrl: 'http://192.168.1.5:11434/v1' });
    assert.strictEqual(host.setup().config.baseUrl, 'http://192.168.1.5:11434/v1');
    // The same provider again keeps its address.
    host.save({ provider: 'ollama', model: 'llama3' });
    assert.strictEqual(stores.settings.data.assistant.baseUrl, 'http://192.168.1.5:11434/v1');
  });

  test('a cloud provider\'s key never goes to a local or custom endpoint', async () => {
    const requests = [];
    const reply = 'data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n';
    const fetchImpl = async (url, init = {}) => {
      requests.push({ url: String(url), headers: { ...(init.headers || {}) }, body: init.body ? String(init.body) : '' });
      if (String(url).endsWith('/models')) {
        return new Response(JSON.stringify({ data: [{ id: 'llama3' }] }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(reply, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    };
    // The real OpenAI-compatible provider and model list, not the scripted fakes.
    const { host } = makeHost({ deps: { fetchImpl, createOpenAI: undefined, listModels: undefined } });
    for (const id of ['openai', 'gemini', 'openrouter', 'anthropic']) host.setKey(id, `${KEY}-${id}`);
    const win = fakeWindow();
    for (const settings of [
      // The person confirms they run the local servers (docs/assistant.md).
      { provider: 'ollama', baseUrl: '', model: 'llama3', confirmLocal: true },
      { provider: 'lmstudio', baseUrl: '', model: 'llama3', confirmLocal: true },
      { provider: 'custom', baseUrl: 'https://gateway.example.com/v1', model: 'llama3' },
    ]) {
      host.save(settings);
      await host.send(win, 'hello');
      await host.idle(win);
      await host.models({ provider: settings.provider, baseUrl: settings.baseUrl });
      assert.strictEqual((await host.test()).ok, true);
    }
    assert.deepStrictEqual([...new Set(requests.map((r) => new URL(r.url).origin))],
      ['http://127.0.0.1:11434', 'http://127.0.0.1:1234', 'https://gateway.example.com']);
    assert.ok(requests.some((r) => r.url.endsWith('/chat/completions')));
    for (const r of requests) {
      assert.ok(!Object.keys(r.headers).some((h) => h.toLowerCase() === 'authorization'), `${r.url} got an Authorization header`);
      assert.ok(!JSON.stringify(r).includes(KEY), `${r.url} got a key`);
    }
  });
});

// ---- the built-in assistant goes through the same approvals as MCP clients ----

describe('approvals with the real tools', () => {
  const { EventEmitter } = require('node:events');
  const { createTools } = require('../src/main/agent/tools');

  /** A webContents with a debugger that attaches and answers every command with {}. */
  function cdpWc() {
    const wc = new EventEmitter();
    wc.id = 7;
    wc.getURL = () => 'https://shop.example/page';
    wc.getTitle = () => 'Shop';
    wc.isDestroyed = () => false;
    const dbg = new EventEmitter();
    let on = false;
    Object.assign(dbg, {
      attach() { on = true; },
      detach() { on = false; },
      isAttached: () => on,
      sendCommand: async () => ({}),
    });
    wc.debugger = dbg;
    return wc;
  }

  function realTools(answer) {
    const wc = cdpWc();
    const ac = new AbortController();
    const asked = [];
    const done = [];
    const bridge = {
      requireTab(tabId) {
        if (tabId !== 7) throw new Error('The person took back this tab.');
        return { kind: 'tab', tab: { id: 7, wc }, win: { id: 1 }, wc, signal: ac.signal };
      },
      activity() { },
      // `answer` is the outcome, or a function giving it (a real bridge's approval).
      async approval(tabId, text, opts) {
        asked.push({ tabId, text, always: opts.always, kind: opts.kind });
        return typeof answer === 'function' ? answer(tabId, text, opts) : answer;
      },
      blockedHosts: () => [],
      openedFrom: () => [],
    };
    const rec = (name, value) => async (...args) => { done.push(name); return typeof value === 'function' ? value(...args) : value; };
    const driver = {
      elementCenter: rec('elementCenter', (w, ref) => (ref === 'e3'
        ? { role: 'button', name: 'Delete account', tag: 'button', type: 'submit' }
        : { role: 'button', name: 'Attach', tag: 'input', type: 'file' })),
      click: rec('click', { role: 'button', name: 'Delete account' }),
      fileInput: rec('fileInput', { multiple: false, role: 'file', name: 'Attach', origin: 'https://shop.example' }),
      setFiles: rec('setFiles', (w, ref, files) => ({ count: files.length })),
      settle: rec('settle', undefined),
    };
    const profileDir = path.join(tmp, 'approvals-profile');
    const home = path.join(tmp, 'approvals-home');
    fs.mkdirSync(profileDir, { recursive: true });
    fs.mkdirSync(home, { recursive: true });
    const tools = createTools(bridge, driver, { profileDir, home });
    return { tools, asked, done, ac };
  }

  async function run(answer) {
    const file = path.join(tmp, 'approvals-files', 'cv.txt');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'hello');
    const real = realTools(answer);
    let toolsSeen = null;
    const { host } = makeHost({
      settings: CUSTOM,
      deps: { tools: real.tools },
      steps: [
        (args) => { toolsSeen = args.tools; return callTool('upload_file', { tabId: 7, ref: 'e9', paths: [file] })(); },
        callTool('click', { tabId: 7, ref: 'e3' }),
        say('ok'),
      ],
    });
    const win = fakeWindow();
    await host.send(win, 'attach my CV, then delete my account');
    const events = await runToEnd(host, win);
    real.ac.abort();
    return { ...real, events, toolsSeen, file };
  }

  test('upload_file and a risky click ask the person, and a No stops both', async () => {
    const { asked, done, events, toolsSeen, file } = await run({ allow: false, reason: 'denied' });
    // The model is offered every agent tool, the same list MCP clients get.
    assert.strictEqual(toolsSeen.length, 22);
    assert.ok(toolsSeen.some((t) => t.name === 'upload_file'));
    // Both asked, the upload whatever the "ask before risky actions" setting says.
    assert.deepStrictEqual(asked.map((a) => [a.tabId, a.kind, a.always]), [[7, 'upload', true], [7, 'risky', false]]);
    assert.ok(asked[0].text.includes(fs.realpathSync(file)) && asked[0].text.includes('https://shop.example'));
    assert.match(asked[1].text, /Delete account/);
    // Neither action was taken, and the model was told no.
    assert.ok(!done.includes('setFiles'), 'the file was given to the page');
    assert.ok(!done.includes('click'), 'the button was clicked');
    const results = events.filter((e) => e.type === 'tool_result');
    assert.deepStrictEqual(results.map((e) => [e.name, e.ok]), [['upload_file', false], ['click', false]]);
    assert.ok(results.every((e) => /said no/.test(e.summary)), JSON.stringify(results));
  });

  test('a Yes lets them through; a bridge that could not ask about an upload refuses it', async () => {
    const yes = await run({ allow: true, reason: 'allowed' });
    assert.ok(yes.done.includes('setFiles') && yes.done.includes('click'));
    assert.deepStrictEqual(yes.events.filter((e) => e.type === 'tool_result').map((e) => e.ok), [true, true]);
    // The real bridge never answers 'off' to an upload question (it is asked
    // with always: true; see the next test). Should one ever do so, the
    // upload is refused rather than done without the person's yes.
    const off = await run({ allow: true, reason: 'off' });
    assert.ok(!off.done.includes('setFiles'), 'an upload went ahead without asking');
    assert.ok(off.done.includes('click'));
    const [upload] = off.events.filter((e) => e.type === 'tool_result');
    assert.strictEqual(upload.ok, false);
    assert.match(upload.summary, /could not ask the person/);
  });

  /** A real AgentBridge with one handed-over tab, its settings saved with `agents`. */
  function realBridge(agents) {
    const { AgentBridge } = require('../src/main/agent/bridge');
    const { JsonStore, SETTINGS_DEFAULTS } = require('../src/main/state');
    const dir = fs.mkdtempSync(path.join(tmp, 'real-bridge-'));
    const file = path.join(dir, 'settings.json');
    fs.writeFileSync(file, JSON.stringify({ mode: 'agents', agents }));
    const settings = new JsonStore(file, SETTINGS_DEFAULTS, { fileMode: 0o600 });
    const url = 'https://shop.example/cart';
    const wc = new EventEmitter();
    Object.assign(wc, { id: 0, getTitle: () => 'Shop', getURL: () => url });
    const tab = { id: 501, url, pendingUrl: null, currentUrl: () => url, wake() { }, wc };
    const win = {
      incognito: false,
      list: [tab],
      sendChrome() { },
      layout() { },
      tabs: { get active() { return tab; }, byWebContentsId: (id) => (id === wc.id ? tab : null) },
    };
    const wm = { windows: [win], focused: () => win, create() { throw new Error('no new windows in tests'); } };
    const bridge = new AgentBridge({ wm, stores: { settings }, product: { name: 'Biclutch', version: '0.0.0' } });
    // No real server: share() only needs to see one.
    bridge.server = { port: 0, stop: async () => { } };
    assert.strictEqual(bridge.share(tab, win), true);
    const cleanup = () => {
      for (const id of [...bridge.access.keys()]) bridge._end(id, 'mode');
      clearTimeout(bridge._busyTimer);
    };
    return { bridge, tab, cleanup };
  }

  test('with "ask before risky actions" off, the real bridge still asks the person about an upload', async () => {
    const { bridge, tab, cleanup } = realBridge({ confirmRisky: false });
    try {
      assert.strictEqual(bridge.confirmRisky, false);
      // Each question the built-in assistant's tools put to the real bridge,
      // and whether it showed in the agent bar; the person answers `allow`.
      const answerAs = (allow, shown) => (tabId, text, opts) => {
        const outcome = bridge.approval(tab.id, text, opts);
        const pending = bridge.pendingApproval(tab.id);
        shown.push(pending && { kind: pending.kind, text: pending.text });
        if (pending) assert.strictEqual(bridge.approve(pending.id, allow), true);
        return outcome;
      };
      const shownNo = [];
      const no = await run(answerAs(false, shownNo));
      // Only the upload was put to the person; the risky click went ahead unasked.
      assert.deepStrictEqual(shownNo.map((s) => s && s.kind), ['upload', null]);
      assert.ok(shownNo[0].text.includes(fs.realpathSync(no.file)));
      assert.ok(!no.done.includes('setFiles'), 'the file was given to the page after a No');
      assert.ok(no.done.includes('click'));
      const noResults = no.events.filter((e) => e.type === 'tool_result');
      assert.deepStrictEqual(noResults.map((e) => [e.name, e.ok]), [['upload_file', false], ['click', true]]);
      assert.match(noResults[0].summary, /said no/);

      const shownYes = [];
      const yes = await run(answerAs(true, shownYes));
      assert.deepStrictEqual(shownYes.map((s) => s && s.kind), ['upload', null]);
      assert.ok(yes.done.includes('setFiles') && yes.done.includes('click'));
      assert.strictEqual(bridge.pendingApproval(tab.id), null);
    } finally {
      cleanup();
    }
  });
});
