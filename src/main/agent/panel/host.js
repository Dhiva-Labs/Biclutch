'use strict';

// Main-process host of the built-in assistant panel (docs/assistant.md). It
// owns the API key store, turns the saved assistant settings into a provider,
// and keeps one Assistant (loop.js) and a short transcript per window. The
// tools are the agent-mode tools on the same bridge as the MCP server, so the
// panel gets the same access rules, never-expose rules and per-tab queue.
//
// Electron is only touched through injectable defaults (safeStorage and the
// userData path), so this file is unit-tested with fakes.

const os = require('os');
const path = require('path');
const { SecretStore } = require('./keys');
const providers = require('./providers');
const anthropic = require('./anthropic');
const openai = require('./openai');
const { Assistant } = require('./loop');
const { createTools } = require('../tools');

const TRANSCRIPT_CAP = 200;
const MAX_MESSAGE = 20000;
const MAX_ENTRY_TEXT = 100000;
const MAX_MODEL = 200;
const TEST_TIMEOUT_MS = 15000;
const ANTHROPIC_API = 'https://api.anthropic.com';
// Local servers the person said they run themselves, as '<provider> <base URL>'.
const MAX_LOCAL_CONFIRMED = 8;

const BUSY = 'The assistant is still working.';
const NOT_SET_UP = 'Set up the assistant in Settings first.';
// The assistant works only in Browse with agents mode (settings.mode 'agents').
const AGENTS_OFF = 'The assistant works only in Browse with agents mode.';
const EMPTY_MESSAGE = 'Type a message first.';
const TOO_LONG = 'That message is too long.';
const keyElsewhere = (label) => `The API key for ${label} was saved for another address. Enter it again in Settings, or remove it.`;
const confirmLocal = (preset, baseUrl) => (preset.local
  ? `Confirm in Settings that you run ${preset.label} yourself.`
  : `Confirm in Settings that you run the server at ${hostOf(baseUrl)} yourself.`);

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function checkProvider(id) {
  if (typeof id !== 'string' || !hasOwn(providers.PRESETS, id)) {
    throw new Error('That isn\'t a known assistant provider.');
  }
  return id;
}

function checkModel(value) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw new Error('The model name must be text.');
  const model = value.trim();
  if (model.length > MAX_MODEL) throw new Error('The model name is too long.');
  if (/[\u0000-\u001f\u007f]/.test(model)) throw new Error('The model name is not valid.');
  return model;
}

/** The base URL as normalizeBaseUrl() gives it, or '' when it isn't a valid one. */
function safeBase(value) {
  try {
    return providers.normalizeBaseUrl(value);
  } catch {
    return '';
  }
}

const localEntry = (provider, baseUrl) => `${provider} ${baseUrl}`;

function hostOf(baseUrl) {
  try {
    return new URL(baseUrl).host;
  } catch {
    return String(baseUrl || '');
  }
}

/** This computer's own network addresses (lower case, without brackets). */
function ownAddresses() {
  try {
    return Object.values(os.networkInterfaces()).flat()
      .filter((a) => a && typeof a.address === 'string')
      .map((a) => a.address.toLowerCase().replace(/%.*$/, ''));
  } catch {
    return [];
  }
}

/**
 * Whether `baseUrl` points at this computer, as typed: localhost and
 * *.localhost, 127.0.0.0/8, 0.0.0.0 (0.0.0.0/8), ::1, ::, those as IPv4-mapped
 * IPv6, or one of this computer's own network addresses. The URL parser has
 * already turned forms like 127.1, 2130706433 and 0x7f.1 into 127.0.0.1. A
 * name that DNS resolves to this computer isn't seen.
 */
function onThisComputer(baseUrl) {
  let host;
  try {
    host = new URL(baseUrl).hostname.toLowerCase();
  } catch {
    return false;
  }
  host = host.replace(/\.+$/, '');
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (/^(127|0)\.\d+\.\d+\.\d+$/.test(host)) return true;
  if (host === '::1' || host === '::') return true;
  // IPv4-mapped: ::ffff:7f00:1 is 127.0.0.1, ::ffff:0:0 is 0.0.0.0.
  const mapped = /^::ffff:([0-9a-f]{1,4}):[0-9a-f]{1,4}$/.exec(host);
  const first = mapped ? parseInt(mapped[1], 16) >> 8 : -1;
  if (first === 127 || first === 0) return true;
  return ownAddresses().includes(host);
}

/** Replaces a key that an error message happens to quote. */
function masked(message, key) {
  const text = String(message || '');
  return typeof key === 'string' && key.length >= 8 && text.includes(key) ? text.split(key).join('[key]') : text;
}

function presetInfo(id) {
  const p = providers.PRESETS[id];
  return {
    id,
    label: p.label,
    kind: p.kind,
    needsKey: !!p.needsKey,
    local: !!p.local,
    baseUrl: p.baseUrl || '',
    models: p.models ? [...p.models] : [],
    defaultModel: p.defaultModel || '',
    vision: !!p.vision,
  };
}

class AssistantHost {
  /**
   * @param {object} ctx  { stores, agents, wm }
   * @param {object} [deps]  injectable parts, for tests:
   *   safeStorage, userData, keyStore, tools, driver, createAnthropic,
   *   createOpenAI, listModels, anthropicClient(key), fetchImpl, maxSteps
   */
  constructor(ctx, deps = {}) {
    this.ctx = ctx;
    this.deps = deps;
    this.keys = deps.keyStore || new SecretStore({
      file: path.join(deps.userData || electron().app.getPath('userData'), 'assistant-keys.json'),
      safeStorage: deps.safeStorage || electron().safeStorage,
    });
    this._tools = deps.tools || null;
    this._slots = new Map(); // window id -> { win, assistant, transcript, current, tools, run, lastTab }
    this._observers = new Set();
  }

  get tools() {
    if (!this._tools) {
      // Wrapped as the MCP server's tools are, so a call's notes (such as
      // bring_to_front's sign-in note) reach the assistant too.
      const agents = this.ctx.agents;
      const tools = createTools(agents, this.deps.driver || require('../page-driver'));
      this._tools = agents && typeof agents.withCallNotes === 'function' ? agents.withCallNotes(tools) : tools;
    }
    return this._tools;
  }

  // ---------- settings ----------

  /** The saved assistant settings, with anything unusable replaced by its default. */
  saved() {
    const s = (this.ctx.stores.settings.get() || {}).assistant;
    const a = s && typeof s === 'object' ? s : {};
    return {
      provider: typeof a.provider === 'string' && hasOwn(providers.PRESETS, a.provider) ? a.provider : providers.DEFAULT_PROVIDER,
      baseUrl: typeof a.baseUrl === 'string' ? a.baseUrl : '',
      model: typeof a.model === 'string' ? a.model : '',
      effort: providers.EFFORTS.includes(a.effort) ? a.effort : providers.DEFAULT_EFFORT,
      fallbacks: typeof a.fallbacks === 'boolean' ? a.fallbacks : true,
    };
  }

  /** The local servers the person confirmed, as '<provider> <base URL>' entries. */
  _localConfirmedList() {
    const a = (this.ctx.stores.settings.get() || {}).assistant;
    const list = a && typeof a === 'object' && Array.isArray(a.localConfirmed) ? a.localConfirmed : [];
    return list.filter((e) => typeof e === 'string' && e.length <= 2200).slice(0, MAX_LOCAL_CONFIRMED);
  }

  /**
   * Whether the person confirmed they run the local server at `baseUrl`
   * themselves. Whatever answers there chooses the assistant's actions, and
   * any program on this computer can take a local port first.
   */
  _localConfirmed(provider, baseUrl) {
    return !!baseUrl && this._localConfirmedList().includes(localEntry(provider, baseUrl));
  }

  /**
   * Whether resolved settings talk to a server that must be confirmed first:
   * a local preset (Ollama, LM Studio), at any address, or a preset without
   * a fixed address (custom) whose base URL is on this computer. Presets
   * that need a key always use their own address.
   */
  _needsConfirm(config) {
    const preset = providers.getPreset(config.provider);
    if (preset.needsKey) return false;
    return !!preset.local || onThisComputer(config.baseUrl);
  }

  /** { localServer, localConfirmed } for the saved settings. */
  _savedLocal() {
    let config;
    try {
      config = providers.resolveConfig(this.saved());
    } catch {
      return { localServer: false, localConfirmed: false };
    }
    const localServer = this._needsConfirm(config);
    return { localServer, localConfirmed: localServer && this._localConfirmed(config.provider, config.baseUrl) };
  }

  /**
   * The base URL a key for provider `id` is sent to now: a preset's own
   * address when it needs a key, else the saved address when `id` is the
   * saved provider, else the preset's default (Ollama, LM Studio).
   */
  _currentBase(id) {
    const preset = providers.getPreset(id);
    if (preset.needsKey) return preset.baseUrl || '';
    const saved = this.saved();
    return (saved.provider === id && safeBase(saved.baseUrl)) || preset.baseUrl || '';
  }

  /**
   * Whether provider `id` has a key that must not go to `baseUrl`: a preset
   * without a fixed address whose key in use was saved for another address
   * (or before keys were tied to one). Never decrypts, so it never triggers a
   * keychain prompt.
   */
  _keyElsewhere(id, baseUrl) {
    if (providers.getPreset(id).needsKey || !this.keys.has(id)) return false;
    const bound = typeof this.keys.address === 'function' ? this.keys.address(id) : '';
    return !(typeof bound === 'string' && bound && bound === safeBase(baseUrl));
  }

  /**
   * The key to send to `baseUrl` for provider `id`: { key, elsewhere }. A
   * preset that needs a key has its own fixed address, and its key goes only
   * there. Any other preset's key goes only to the exact base URL it was
   * saved for: `elsewhere` is true, and `key` empty, when the key in use was
   * saved for another address (see _keyElsewhere).
   */
  _keyFor(id, baseUrl) {
    if (this._keyElsewhere(id, baseUrl)) return { key: '', elsewhere: true };
    return { key: this.keys.get(id), elsewhere: false };
  }

  /** Whether the provider's key is kept for this session only (never on disk). */
  _sessionOnly(id) {
    return typeof this.keys.isSessionOnly === 'function' && this.keys.isSessionOnly(id) === true;
  }

  /** Whether a saved key for the provider is on disk, even under a key for this session. Never decrypts. */
  _savedOnDisk(id) {
    if (typeof this.keys.hasSaved === 'function') return this.keys.hasSaved(id) === true;
    return this.keys.has(id) === true && !this._sessionOnly(id);
  }

  /**
   * Only whether each key is set, whether it is for this session only, and
   * whether it was saved for another address than the current one ever
   * leaves this process, never a key.
   */
  settingsInfo() {
    const keys = {};
    const sessionKeys = {};
    const keyElsewhere = {};
    for (const id of providers.PROVIDER_IDS) {
      keys[id] = this.keys.has(id);
      sessionKeys[id] = keys[id] && this._sessionOnly(id);
      keyElsewhere[id] = keys[id] && this._keyElsewhere(id, this._currentBase(id));
    }
    return {
      presets: providers.PROVIDER_IDS.map(presetInfo),
      settings: this.saved(),
      keys,
      sessionKeys,
      keyElsewhere,
      ...this._savedLocal(),
      keyStore: this.keys.available(),
    };
  }

  /**
   * Validates and saves { provider, baseUrl, model, effort, fallbacks };
   * missing fields keep their value. `confirmLocal: true` records that the
   * person runs the server on this computer (Ollama, LM Studio, or a custom
   * base URL there) at the resulting address themselves; `false` takes that
   * back.
   */
  save(patch) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('Nothing to save.');
    const next = this.saved();
    if (hasOwn(patch, 'provider')) {
      const provider = checkProvider(patch.provider);
      // An address typed for one provider is not one the person chose for
      // another (the Settings page clears it too): the conversation, page
      // text included, must not go to it under the new provider's name.
      if (provider !== next.provider && !hasOwn(patch, 'baseUrl')) next.baseUrl = '';
      next.provider = provider;
    }
    if (hasOwn(patch, 'baseUrl')) next.baseUrl = providers.normalizeBaseUrl(patch.baseUrl);
    if (hasOwn(patch, 'model')) next.model = checkModel(patch.model);
    if (hasOwn(patch, 'effort')) {
      if (!providers.EFFORTS.includes(patch.effort)) throw new Error(`Effort must be one of: ${providers.EFFORTS.join(', ')}.`);
      next.effort = patch.effort;
    }
    if (hasOwn(patch, 'fallbacks')) {
      if (typeof patch.fallbacks !== 'boolean') throw new Error('Fallbacks must be true or false.');
      next.fallbacks = patch.fallbacks;
    }
    let confirmed = null;
    if (hasOwn(patch, 'confirmLocal')) {
      if (typeof patch.confirmLocal !== 'boolean') throw new Error('confirmLocal must be true or false.');
      const config = providers.resolveConfig(next);
      if (this._needsConfirm(config) && config.baseUrl) {
        const entry = localEntry(config.provider, config.baseUrl);
        const rest = this._localConfirmedList().filter((e) => e !== entry);
        confirmed = (patch.confirmLocal ? [entry, ...rest] : rest).slice(0, MAX_LOCAL_CONFIRMED);
      }
    }
    this.ctx.stores.settings.set({ assistant: confirmed ? { ...next, localConfirmed: confirmed } : next });
    this.pushState();
    return this.settingsInfo();
  }

  /**
   * Saves the provider's key, or with `{ sessionOnly: true }` keeps it in
   * memory for this session only (also where keys can't be saved encrypted).
   */
  setKey(provider, key, opts) {
    const id = checkProvider(provider);
    const sessionOnly = opts && typeof opts === 'object' ? opts.sessionOnly : undefined;
    if (sessionOnly !== undefined && typeof sessionOnly !== 'boolean') throw new Error('sessionOnly must be true or false.');
    const options = sessionOnly ? { sessionOnly: true } : {};
    const preset = providers.getPreset(id);
    if (!preset.needsKey && typeof key === 'string' && key.trim()) {
      // No fixed address of its own: the key is for the address saved now,
      // and goes nowhere else (see _keyFor).
      const address = this._currentBase(id);
      if (!address) throw new Error(`Set the base URL for ${preset.label} first, then add its key.`);
      options.address = address;
    }
    this.keys.set(id, key, Object.keys(options).length ? options : undefined);
    this.pushState();
    return this.settingsInfo();
  }

  /**
   * Removes the key in use: the one for this session when there is one (a
   * saved key under it is used again), else the saved key. Open panels are
   * told to refresh even when removing it fails partway.
   */
  clearKey(provider) {
    const id = checkProvider(provider);
    try {
      this.keys.clear(id);
    } finally {
      this.pushState();
    }
    return this.settingsInfo();
  }

  /**
   * The settings ready to run: { config, preset, key }, or { error, missing }
   * with a plain message saying what is missing ('key', 'baseUrl', 'model',
   * or 'confirm' for a server on this computer the person hasn't confirmed).
   */
  setup() {
    let config;
    try {
      config = providers.resolveConfig(this.saved());
    } catch (err) {
      return { error: err.message };
    }
    const preset = providers.getPreset(config.provider);
    const { key, elsewhere } = this._keyFor(config.provider, config.baseUrl);
    const missing = (what, error) => ({ error, missing: what, config, preset, key });
    if (preset.needsKey && !key) return missing('key', `Add an API key for ${preset.label} in Settings first.`);
    if (preset.kind === 'openai' && !config.baseUrl) return missing('baseUrl', `Set the base URL for ${preset.label} in Settings first.`);
    if (elsewhere) return missing('key', keyElsewhere(preset.label));
    if (!config.model) return missing('model', `Choose a model for ${preset.label} in Settings first.`);
    if (this._needsConfirm(config) && !this._localConfirmed(config.provider, config.baseUrl)) {
      return missing('confirm', confirmLocal(preset, config.baseUrl));
    }
    return { config, preset, key };
  }

  /** GET the provider's model list: { models }. Claude models are the preset's own. */
  async models({ provider, baseUrl } = {}) {
    const id = checkProvider(provider);
    const preset = providers.getPreset(id);
    if (preset.kind === 'anthropic') return { models: [...(preset.models || [])] };
    let base = preset.needsKey ? preset.baseUrl : providers.normalizeBaseUrl(baseUrl);
    if (!base && !preset.needsKey) {
      const saved = this.saved();
      base = (saved.provider === id && saved.baseUrl) || preset.baseUrl || '';
    }
    if (!base) throw new Error(`Enter the base URL for ${preset.label} first.`);
    const { key, elsewhere } = this._keyFor(id, base);
    if (elsewhere) throw new Error(keyElsewhere(preset.label));
    const list = this.deps.listModels || openai.listModels;
    try {
      const models = await list({ baseUrl: base, key, preset, fetchImpl: this.deps.fetchImpl });
      return { models };
    } catch (err) {
      throw new Error(masked(err && err.message, key) || 'Couldn\'t get the model list.');
    }
  }

  /** Checks the saved settings and key without spending tokens: { ok, message }. */
  async test() {
    const ready = this.setup();
    // Without a model the connection can still be checked, and it lists the
    // models. Listing them sends no conversation, so it also works before a
    // local server is confirmed.
    if (ready.error && ready.missing !== 'model' && ready.missing !== 'confirm') return { ok: false, message: ready.error };
    const { config, preset } = ready;
    const key = ready.key || '';
    try {
      if (preset.kind === 'anthropic') {
        const client = this._anthropicClient(key);
        await client.models.list();
        return { ok: true, message: `Connected to ${preset.label}. The key works.` };
      }
      const list = this.deps.listModels || openai.listModels;
      const models = await list({ baseUrl: config.baseUrl, key, preset, fetchImpl: this.deps.fetchImpl });
      let message = `Connected to ${preset.label}: ${models.length} model${models.length === 1 ? '' : 's'} available.`;
      if (!config.model) message += ' Choose a model next.';
      else if (models.length && !models.includes(config.model)) message += ` The model ${config.model} isn't in its list.`;
      return { ok: true, message };
    } catch (err) {
      const message = preset.kind === 'anthropic' ? anthropic.errorMessage(err) : (err && err.message) || 'The connection failed.';
      return { ok: false, message: masked(message, key) };
    }
  }

  _anthropicClient(key) {
    if (this.deps.anthropicClient) return this.deps.anthropicClient(key);
    const sdk = require('@anthropic-ai/sdk');
    const Anthropic = sdk.default || sdk.Anthropic;
    const options = { apiKey: key, baseURL: ANTHROPIC_API, maxRetries: 0, timeout: TEST_TIMEOUT_MS };
    if (this.deps.fetchImpl) options.fetch = this.deps.fetchImpl;
    return new Anthropic(options);
  }

  _createProvider({ config, key }) {
    const preset = providers.getPreset(config.provider);
    if (preset.kind === 'anthropic') {
      return (this.deps.createAnthropic || anthropic.createProvider)({ preset, config, key, fetchImpl: this.deps.fetchImpl });
    }
    return (this.deps.createOpenAI || openai.createProvider)({ preset, config, key, fetchImpl: this.deps.fetchImpl });
  }

  // ---------- per window ----------

  _slot(win) {
    let slot = this._slots.get(win.id);
    if (!slot) {
      const opts = { tools: this.tools, providerFactory: (o) => this._createProvider(o) };
      if (this.deps.maxSteps) opts.maxSteps = this.deps.maxSteps;
      slot = { win, assistant: new Assistant(opts), transcript: [], current: null, run: null, lastTab: undefined };
      this._slots.set(win.id, slot);
    }
    return slot;
  }

  /** { tabId, title, url, access } for the window's active tab, or null. */
  tabInfo(win) {
    const tab = win && win.tabs && win.tabs.active;
    if (!tab) return null;
    const agents = this.ctx.agents;
    let title = '';
    let url = '';
    try {
      url = typeof tab.currentUrl === 'function' ? tab.currentUrl() : tab.wc.getURL();
      title = tab.pendingUrl ? (tab.pendingTitle || '') : tab.wc.getTitle();
    } catch { /* closing */ }
    return {
      tabId: tab.id,
      title: title || '',
      url: url || '',
      access: (agents && agents.accessOf(tab, win)) || null,
    };
  }

  state(win) {
    const slot = this._slot(win);
    const ready = this.setup();
    const config = ready.config || this.saved();
    const preset = providers.getPreset(config.provider);
    const store = this.keys.available();
    return {
      configured: !ready.error,
      providerLabel: preset.label,
      model: config.model || '',
      busy: slot.assistant.busy,
      // Only a key that is on disk can be weakly stored: never one kept for
      // this session only, and never where saving is refused (store.ok false).
      keyWeak: !!(preset.needsKey && store.ok !== false && store.weak && this._savedOnDisk(config.provider)),
      messages: slot.transcript.map((m) => ({ ...m })),
      tab: this.tabInfo(win),
      mode: (this.ctx.stores.settings.get() || {}).mode || null,
      error: ready.error || '',
    };
  }

  /** True while Biclutch is in Browse with agents mode, the only mode the assistant works in. */
  _agentsOn() {
    return (this.ctx.stores.settings.get() || {}).mode === 'agents';
  }

  /**
   * Starts a run for the person's message; events go to the window's panel.
   * Resolves { ok: true } at once. Refused, sending nothing, outside Browse
   * with agents mode.
   */
  async send(win, text) {
    if (!this._agentsOn()) throw new Error(AGENTS_OFF);
    const slot = this._slot(win);
    if (slot.assistant.busy) throw new Error(BUSY);
    const ready = this.setup();
    if (ready.error) throw new Error(NOT_SET_UP);
    if (typeof text !== 'string' || !text.trim()) throw new Error(EMPTY_MESSAGE);
    if (text.length > MAX_MESSAGE) throw new Error(TOO_LONG);
    const tabContext = this.tabInfo(win);
    this._record(slot, { role: 'user', text });
    slot.current = null;
    const run = slot.assistant.send({
      text,
      tabContext,
      config: ready.config,
      key: ready.key || '',
      onEvent: (event) => this._onEvent(slot, event),
    });
    slot.run = run.catch((err) => {
      // send() rejects only before the run starts; report it like a run error.
      this._onEvent(slot, { type: 'error', message: (err && err.message) || 'Something went wrong.' });
      this._onEvent(slot, { type: 'done', stopReason: 'error' });
    }).then(() => undefined);
    return { ok: true };
  }

  /** Resolves when the window's current run (if any) has ended. */
  idle(win) {
    const slot = this._slots.get(win.id);
    return (slot && slot.run) || Promise.resolve();
  }

  stop(win) {
    const slot = this._slots.get(win.id);
    if (slot) slot.assistant.stop();
    return true;
  }

  async reset(win) {
    const slot = this._slot(win);
    if (slot.assistant.busy) {
      slot.assistant.stop();
      await this.idle(win);
    }
    if (!slot.assistant.busy) slot.assistant.reset();
    slot.transcript = [];
    slot.current = null;
    return true;
  }

  /** Hands the window's active tab to agents (bridge.share): { tab }. */
  handoff(win) {
    const tab = win && win.tabs && win.tabs.active;
    const agents = this.ctx.agents;
    let shared = false;
    if (tab && agents) shared = agents.accessOf(tab, win) ? true : !!agents.share(tab, win);
    const info = this.tabInfo(win);
    this.tabChanged(win);
    return { tab: info, shared };
  }

  /**
   * After a mode switch (ipc.js): outside Browse with agents mode, stops
   * every window's run, so nothing more goes to the provider, and closes
   * every open panel. Transcripts are kept.
   */
  modeChanged() {
    if (this._agentsOn()) return;
    for (const slot of this._slots.values()) {
      try { slot.assistant.stop(); } catch { /* already stopped */ }
    }
    const wm = this.ctx.wm;
    for (const win of (wm && Array.isArray(wm.windows) ? wm.windows : [])) {
      try {
        if (win && win.panelOpen && typeof win.togglePanel === 'function') win.togglePanel(false);
      } catch { /* the window is closing */ }
    }
  }

  /** Stops the window's run and drops its state (the window closed). */
  forget(win) {
    const slot = this._slots.get(win.id);
    if (!slot) return;
    slot.assistant.stop();
    this._slots.delete(win.id);
  }

  // ---------- events ----------

  /** Calls fn(win, event) for every event sent to a panel. Returns an unsubscribe function. */
  observe(fn) {
    this._observers.add(fn);
    return () => this._observers.delete(fn);
  }

  /** Sends { type: 'tab', tab } to the window's panel when the active tab or its access changed. */
  tabChanged(win) {
    if (!win || !win.panelView) return;
    const tab = this.tabInfo(win);
    const slot = this._slot(win);
    const key = JSON.stringify(tab);
    if (key === slot.lastTab) return;
    slot.lastTab = key;
    this._emit(win, { type: 'tab', tab });
  }

  /** Tells every open panel to fetch its state again (settings or keys changed). */
  pushState() {
    for (const slot of this._slots.values()) {
      slot.lastTab = undefined;
      this.tabChanged(slot.win);
    }
  }

  _emit(win, event) {
    const view = win && win.panelView;
    if (view) {
      try {
        const wc = view.webContents;
        if (wc && !wc.isDestroyed()) wc.send('assistant:event', event);
      } catch { /* the panel is closing */ }
    }
    for (const fn of this._observers) {
      try { fn(win, event); } catch { /* an observer must not break the run */ }
    }
  }

  _onEvent(slot, event) {
    if (!event || typeof event !== 'object') return;
    switch (event.type) {
      case 'text':
        if (!slot.current) slot.current = this._record(slot, { role: 'assistant', text: '' });
        if (slot.current.text.length < MAX_ENTRY_TEXT) slot.current.text += String(event.delta || '');
        break;
      case 'tool':
        slot.current = null;
        slot.tool = this._record(slot, { role: 'tool', name: String(event.name || ''), text: argsText(event.args) });
        break;
      case 'tool_result':
        slot.current = null;
        if (slot.tool && slot.tool.name === event.name && slot.tool.ok === undefined) {
          slot.tool.ok = !!event.ok;
          slot.tool.text = String(event.summary || '');
        } else {
          this._record(slot, { role: 'tool', name: String(event.name || ''), text: String(event.summary || ''), ok: !!event.ok });
        }
        slot.tool = null;
        break;
      case 'error':
        slot.current = null;
        this._record(slot, { role: 'error', text: String(event.message || 'Something went wrong.') });
        break;
      case 'done':
        slot.current = null;
        slot.tool = null;
        break;
      default:
        break;
    }
    if (this._slots.get(slot.win.id) === slot) this._emit(slot.win, event);
  }

  _record(slot, entry) {
    slot.transcript.push(entry);
    if (slot.transcript.length > TRANSCRIPT_CAP) slot.transcript.splice(0, slot.transcript.length - TRANSCRIPT_CAP);
    return entry;
  }
}

/** A one-line view of tool arguments for the transcript. */
function argsText(args) {
  if (args === undefined || args === null) return '';
  try {
    const text = JSON.stringify(args);
    return text === '{}' ? '' : text.length > 300 ? text.slice(0, 299) + '…' : text;
  } catch {
    return '';
  }
}

function electron() {
  return require('electron');
}

module.exports = { AssistantHost, TRANSCRIPT_CAP, BUSY, NOT_SET_UP, AGENTS_OFF };
