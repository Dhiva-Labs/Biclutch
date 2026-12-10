'use strict';

// AI provider presets for the assistant panel, and the merge of a person's
// saved assistant settings with those presets. Plain Node, no Electron.

const PRESETS = deepFreeze({
  anthropic:  { kind: 'anthropic', label: 'Claude (Anthropic)', needsKey: true,
                models: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-2'],
                defaultModel: 'claude-opus-5-5', vision: true },
  openai:     { kind: 'openai', label: 'OpenAI', baseUrl: 'https://api.openai.com/v1', needsKey: true, vision: true },
  gemini:     { kind: 'openai', label: 'Google Gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', needsKey: true, vision: true },
  openrouter: { kind: 'openai', label: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', needsKey: true, vision: true },
  ollama:     { kind: 'openai', label: 'Ollama (on this computer)', baseUrl: 'http://127.0.0.1:11434/v1', needsKey: false, local: true, vision: false },
  lmstudio:   { kind: 'openai', label: 'LM Studio (on this computer)', baseUrl: 'http://127.0.0.1:1234/v1', needsKey: false, local: true, vision: false },
  custom:     { kind: 'openai', label: 'Other OpenAI-compatible', baseUrl: '', needsKey: false, vision: false },
});

const PROVIDER_IDS = Object.freeze(Object.keys(PRESETS));
const DEFAULT_PROVIDER = 'anthropic';
const EFFORTS = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']);
const DEFAULT_EFFORT = 'high';
const MAX_BASE_URL = 2048;
const MAX_MODEL = 200;

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const key of Object.keys(value)) deepFreeze(value[key]);
    Object.freeze(value);
  }
  return value;
}

function hasPreset(id) {
  return typeof id === 'string' && Object.prototype.hasOwnProperty.call(PRESETS, id);
}

/** A frozen copy of one preset. Throws for an unknown id. */
function getPreset(id) {
  if (!hasPreset(id)) {
    const shown = typeof id === 'string' ? JSON.stringify(id.slice(0, 60)) : String(typeof id);
    throw new Error(`Unknown assistant provider ${shown}.`);
  }
  const copy = { ...PRESETS[id] };
  if (copy.models) copy.models = Object.freeze([...copy.models]);
  return Object.freeze(copy);
}

function present(value) {
  return value !== undefined && value !== null && value !== '';
}

/**
 * Checks a base URL the person typed: http(s) only, no credentials, no query
 * or fragment. Returns it without trailing slashes, or '' when empty.
 */
function normalizeBaseUrl(value) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw new Error('The base URL must be text.');
  const text = value.trim();
  if (!text) return '';
  if (text.length > MAX_BASE_URL) throw new Error('The base URL is too long.');
  let url;
  try {
    url = new URL(text);
  } catch {
    throw new Error('The base URL is not a valid address. It should look like http://127.0.0.1:11434/v1.');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('The base URL must start with http:// or https://.');
  }
  if (url.username || url.password) throw new Error('The base URL must not include a user name or password.');
  if (text.includes('?') || text.includes('#')) throw new Error('The base URL must not include ? or #.');
  return (url.origin + url.pathname).replace(/\/+$/, '');
}

function normalizeModel(value) {
  if (!present(value)) return '';
  if (typeof value !== 'string') throw new Error('The model name must be text.');
  const model = value.trim();
  if (model.length > MAX_MODEL) throw new Error('The model name is too long.');
  if (/[\u0000-\u001f\u007f]/.test(model)) throw new Error('The model name is not valid.');
  return model;
}

/**
 * Merges saved assistant settings { provider, baseUrl, model, effort, fallbacks }
 * with the preset's defaults. Missing values get defaults; values that are
 * present but invalid throw an Error with a plain message.
 *
 * Presets that need a key always use their own base URL, so a saved URL left
 * over from another provider can never receive that provider's key. Only
 * keyless presets (Ollama, LM Studio, custom) take the saved base URL.
 */
function resolveConfig(settings) {
  let saved = settings && typeof settings === 'object' ? settings : {};
  // Also accept the whole settings object, with the assistant section inside it.
  if (!present(saved.provider) && saved.assistant && typeof saved.assistant === 'object') saved = saved.assistant;

  const provider = present(saved.provider) ? saved.provider : DEFAULT_PROVIDER;
  const preset = getPreset(provider);

  const baseUrl = preset.needsKey
    ? (preset.baseUrl || '')
    : (normalizeBaseUrl(saved.baseUrl) || preset.baseUrl || '');

  let model = normalizeModel(saved.model);
  // A model name left over from another provider is not a Claude model.
  if (preset.kind === 'anthropic' && !model.startsWith('claude-')) model = preset.defaultModel;
  if (!model && preset.defaultModel) model = preset.defaultModel;

  const effort = present(saved.effort) ? saved.effort : DEFAULT_EFFORT;
  if (!EFFORTS.includes(effort)) throw new Error(`Effort must be one of: ${EFFORTS.join(', ')}.`);

  const fallbacks = saved.fallbacks === undefined || saved.fallbacks === null ? true : saved.fallbacks;
  if (typeof fallbacks !== 'boolean') throw new Error('Fallbacks must be true or false.');

  return { provider, baseUrl, model, effort, fallbacks };
}

module.exports = {
  PRESETS,
  PROVIDER_IDS,
  DEFAULT_PROVIDER,
  EFFORTS,
  DEFAULT_EFFORT,
  getPreset,
  resolveConfig,
  normalizeBaseUrl,
};
