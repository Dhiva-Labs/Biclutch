'use strict';

// Claude provider for the built-in assistant panel. It speaks the shared
// provider interface that loop.js uses (newHistory, addUserText, turn,
// addToolResults) and talks to the Messages API through the official SDK.
// No Electron imports: everything here runs under node:test with a fake client.

const sdk = require('@anthropic-ai/sdk');

const Anthropic = sdk.default || sdk.Anthropic;

// The key only ever goes to the real API host. This also keeps an
// ANTHROPIC_BASE_URL in the environment from redirecting it elsewhere.
const API_BASE_URL = 'https://api.anthropic.com';
const MAX_TOKENS = 64000;
const MAX_RETRIES = 2;
const DEFAULT_MODEL = 'claude-opus-5-5';
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const DEFAULT_EFFORT = 'high';
const FALLBACK_BETA = 'server-side-fallback-2026-07-01';
const FALLBACK_MODELS = new Set(['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-fable-5-2']);
const IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp']);
const EPHEMERAL = Object.freeze({ type: 'ephemeral' });
// Re-issues of one request whose stream broke after it started: tool input that
// could not be parsed at all (a plain AnthropicError), or a connection dropped
// mid-stream (an APIConnectionError raised after the response arrived). Only an
// attempt that had passed no text to the panel yet is re-issued, so the panel
// never shows a reply twice.
const MAX_STREAM_RETRIES = 2;
// pause_turn continuations within one turn.
const MAX_CONTINUATIONS = 5;

const INVALID_INPUT_TEXT = 'Tool input was not valid JSON; try again.';
const NOT_RUN_TEXT = 'This tool call was not run.';
const NO_KEY_TEXT = 'Add an Anthropic API key in Settings first.';
const TRUNCATED_TEXT = "Claude's reply hit the output limit and was cut off, so nothing in it was run. Try a smaller request.";
const CONTEXT_FULL_TEXT = 'This conversation is too long for the model. Clear the chat and try again.';
const PAUSED_TEXT = 'Claude paused too many times in one turn. Try again.';
const UNREADABLE_TEXT = "Claude's reply was cut off or couldn't be read. Try again.";
const NO_REPLY_TEXT = "Couldn't get a reply from Anthropic.";

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function byName(a, b) {
  if (a.name < b.name) return -1;
  return a.name > b.name ? 1 : 0;
}

/**
 * Converts MCP tool definitions to Messages API tools. The order is sorted by
 * name so the tools prefix stays byte-identical for prompt caching, and only
 * the last tool carries the cache breakpoint.
 */
function toApiTools(tools) {
  const list = (Array.isArray(tools) ? tools : [])
    .filter((t) => t && typeof t.name === 'string' && t.name)
    .map((t) => {
      const out = { name: t.name };
      if (typeof t.description === 'string' && t.description) out.description = t.description;
      out.input_schema = isPlainObject(t.inputSchema) ? t.inputSchema : { type: 'object', properties: {} };
      out.eager_input_streaming = true;
      return out;
    })
    .sort(byName);
  if (list.length) list[list.length - 1] = { ...list[list.length - 1], cache_control: { ...EPHEMERAL } };
  return list;
}

function pickModel(preset, config) {
  const fromConfig = config && typeof config.model === 'string' ? config.model.trim() : '';
  if (fromConfig) return fromConfig;
  return (preset && typeof preset.defaultModel === 'string' && preset.defaultModel) || DEFAULT_MODEL;
}

function pickEffort(config) {
  const effort = config && config.effort;
  return EFFORTS.includes(effort) ? effort : DEFAULT_EFFORT;
}

/** The request body for one model call (without the SDK's own `stream: true`). */
function buildParams({ model, effort, fallbacks, systemPrompt, tools, messages }) {
  const params = { model, max_tokens: MAX_TOKENS };
  if (typeof systemPrompt === 'string' && systemPrompt) {
    params.system = [{ type: 'text', text: systemPrompt, cache_control: { ...EPHEMERAL } }];
  }
  if (tools && tools.length) params.tools = tools;
  params.messages = messages;
  params.thinking = { type: 'adaptive' };
  params.output_config = { effort };
  // Caches the conversation so far; the breakpoint moves forward each turn.
  params.cache_control = { ...EPHEMERAL };
  if (fallbacks && FALLBACK_MODELS.has(model)) {
    params.betas = [FALLBACK_BETA];
    params.fallbacks = 'default';
  }
  return params;
}

/** Index of the last `fallback` block, or -1. Blocks before it come from a model that declined. */
function fallbackBoundary(blocks) {
  for (let i = blocks.length - 1; i >= 0; i--) {
    if (blocks[i] && blocks[i].type === 'fallback') return i;
  }
  return -1;
}

/**
 * The content to keep as the assistant turn. It is the full response content,
 * unchanged, except after a mid-output refusal fallback: the declined model's
 * thinking, tool_use and unpaired server-tool blocks before the last `fallback`
 * block are left out, as the API requires when echoing a fallback turn back.
 * Text, paired server-tool blocks and the `fallback` blocks stay in place.
 */
function echoContent(content) {
  const blocks = Array.isArray(content) ? content.filter(Boolean) : [];
  const boundary = fallbackBoundary(blocks);
  if (boundary < 0) return blocks;
  const before = blocks.slice(0, boundary);
  const serverIds = new Set(before.filter((b) => b.type === 'server_tool_use').map((b) => b.id));
  const resultIds = new Set(before
    .filter((b) => b.type !== 'tool_result' && typeof b.tool_use_id === 'string')
    .map((b) => b.tool_use_id));
  return blocks.filter((b, i) => {
    if (i >= boundary || b.type === 'text' || b.type === 'fallback') return true;
    if (b.type === 'server_tool_use') return resultIds.has(b.id);
    if (b.type !== 'tool_result' && typeof b.tool_use_id === 'string') return serverIds.has(b.tool_use_id);
    return false;
  });
}

/** tool_use blocks of the model that served the reply, with their input checked to be an object. */
function toolCallsOf(content) {
  const blocks = Array.isArray(content) ? content.filter(Boolean) : [];
  return blocks.slice(fallbackBoundary(blocks) + 1)
    .filter((b) => b.type === 'tool_use')
    .map((b) => {
      const valid = isPlainObject(b.input);
      return { id: b.id, name: b.name, args: valid ? b.input : {}, invalid: !valid };
    });
}

function refusalMessage(details) {
  const category = details && typeof details.category === 'string' ? details.category.trim() : '';
  const explanation = details && typeof details.explanation === 'string' ? details.explanation.trim() : '';
  let message = category ? `Claude declined this request (${category}).` : 'Claude declined this request.';
  if (explanation) message += ` ${explanation}`;
  return message;
}

/** Maps an SDK error to a plain message, most specific class first. */
function errorMessage(err) {
  if (err instanceof Anthropic.AuthenticationError) return 'The Anthropic API key was rejected.';
  if (err instanceof Anthropic.PermissionDeniedError) return "This key can't use that model.";
  if (err instanceof Anthropic.NotFoundError) return 'Model not found.';
  if (err instanceof Anthropic.RateLimitError) return 'Rate limited: try again in a moment.';
  if (err instanceof Anthropic.APIConnectionError) return "Couldn't reach Anthropic.";
  // An abort the person did not ask for (their stops never get here).
  if (err instanceof Anthropic.APIUserAbortError) return NO_REPLY_TEXT;
  if (err instanceof Anthropic.APIError) {
    // The conversation outgrew the model: say so instead of a bare status code.
    if (err.status === 413 || (err.status === 400 && /prompt is too long|context.{0,20}(window|length|limit)|maximum context|too many (input )?tokens/i.test(String(err.message || '')))) return CONTEXT_FULL_TEXT;
    if (Number.isInteger(err.status)) return `Anthropic error ${err.status}.`;
    // An error event in the middle of a stream has no HTTP status, only a type.
    const body = err.error;
    const type = typeof err.type === 'string' ? err.type
      : body && body.error && typeof body.error.type === 'string' ? body.error.type : '';
    return type ? `Anthropic error (${type}).` : 'Anthropic error.';
  }
  if (err instanceof Anthropic.AnthropicError) return UNREADABLE_TEXT;
  return NO_REPLY_TEXT;
}

function plainError(message, cause) {
  return cause === undefined ? new Error(message) : new Error(message, { cause });
}

/**
 * Whether a failed request may be sent again. `attempt` says whether the
 * response had arrived and how many text deltas went to the panel. A failure
 * before the response is not re-issued here: the SDK has already retried it.
 */
function canReissue(err, attempt) {
  if (attempt.shown > 0) return false;
  if (err instanceof Anthropic.APIConnectionError) {
    return attempt.connected && !(err instanceof Anthropic.APIConnectionTimeoutError);
  }
  return err instanceof Anthropic.AnthropicError && !(err instanceof Anthropic.APIError);
}

function textBlock(text) {
  return { type: 'text', text };
}

function toolResultBlock(result, invalidIds) {
  if (invalidIds && invalidIds.has(result.id)) {
    return { type: 'tool_result', tool_use_id: result.id, is_error: true, content: INVALID_INPUT_TEXT };
  }
  const content = [];
  const text = result && typeof result.text === 'string' ? result.text : '';
  if (text) content.push(textBlock(text));
  const image = result && result.image;
  if (image && typeof image.data === 'string' && image.data) {
    const mediaType = IMAGE_TYPES.has(image.mimeType) ? image.mimeType : 'image/jpeg';
    content.push({ type: 'image', source: { type: 'base64', media_type: mediaType, data: image.data } });
  }
  // The API rejects empty text blocks, and an error result needs some content.
  if (!content.length) content.push(textBlock('(no output)'));
  const block = { type: 'tool_result', tool_use_id: result.id, content };
  if (result.isError) block.is_error = true;
  return block;
}

/** tool_use blocks of the last assistant turn that no tool_result answers yet. */
function unansweredToolUses(history) {
  const last = history[history.length - 1];
  if (!last || last.role !== 'assistant' || !Array.isArray(last.content)) return [];
  return last.content.filter((b) => b && b.type === 'tool_use');
}

function createProvider({ preset, config, key, client, fetchImpl } = {}) {
  const model = pickModel(preset, config);
  const effort = pickEffort(config);
  const fallbacks = !config || config.fallbacks !== false;
  const converted = new WeakMap();
  // Calls of the latest turn whose input was not an object. Their results
  // always go back as the invalid-input error, whatever the loop passes.
  let invalidIds = new Set();
  let sdkClient = client || null;

  function getClient() {
    if (!sdkClient) {
      if (typeof key !== 'string' || !key) throw plainError(NO_KEY_TEXT);
      const options = { apiKey: key, maxRetries: MAX_RETRIES, baseURL: API_BASE_URL };
      if (fetchImpl) options.fetch = fetchImpl;
      sdkClient = new Anthropic(options);
    }
    return sdkClient;
  }

  function apiTools(tools) {
    if (!Array.isArray(tools)) return [];
    let out = converted.get(tools);
    if (!out) {
      out = toApiTools(tools);
      converted.set(tools, out);
    }
    return out;
  }

  function newHistory() {
    return [];
  }

  function addUserText(history, text) {
    const content = [];
    // A run stopped between a tool_use turn and its results would leave the
    // calls unanswered, which the API rejects on the next request.
    for (const call of unansweredToolUses(history)) {
      content.push({ type: 'tool_result', tool_use_id: call.id, content: [textBlock(NOT_RUN_TEXT)], is_error: true });
    }
    const value = String(text == null ? '' : text);
    content.push(textBlock(value.trim() ? value : '(empty message)'));
    history.push({ role: 'user', content });
  }

  function addToolResults(history, results) {
    const list = Array.isArray(results) ? results.filter(Boolean) : [];
    if (!list.length) return;
    // Every tool_result of one assistant turn goes back in a single user
    // message, and every call of that turn gets one, even if it never ran.
    const content = list.map((r) => toolResultBlock(r, invalidIds));
    const answered = new Set(list.map((r) => r.id));
    for (const call of unansweredToolUses(history)) {
      if (!answered.has(call.id)) {
        content.push({ type: 'tool_result', tool_use_id: call.id, content: [textBlock(NOT_RUN_TEXT)], is_error: true });
      }
    }
    history.push({ role: 'user', content });
  }

  /** One request. Records in `attempt` whether the response arrived and how many deltas went to onText. */
  async function streamOnce(api, params, signal, onText, attempt) {
    const stream = api.beta.messages.stream(params, { signal });
    stream.on('connect', () => { attempt.connected = true; });
    if (typeof onText === 'function') {
      stream.on('text', (delta) => {
        if (typeof delta !== 'string' || !delta) return;
        attempt.shown++;
        try { onText(delta); } catch { /* a UI callback must not break the stream */ }
      });
    }
    try {
      return await stream.finalMessage();
    } catch (err) {
      // After some failures (tool input it cannot parse) the SDK keeps reading
      // the response while the model keeps generating. Cancel the request so
      // it does not run on next to a re-issue or after the error is reported.
      if (typeof stream.abort === 'function') {
        try { stream.abort(); } catch { /* already ended */ }
      }
      throw err;
    }
  }

  async function turn({ history, tools, systemPrompt, signal, onText }) {
    const stopped = { stopReason: 'stopped', toolCalls: [] };
    invalidIds = new Set();
    if (signal && signal.aborted) return stopped;
    const api = getClient();
    const base = { model, effort, fallbacks, systemPrompt, tools: apiTools(tools) };
    let retries = 0;
    let continuations = 0;
    for (;;) {
      if (signal && signal.aborted) return stopped;
      let message;
      const attempt = { connected: false, shown: 0 };
      try {
        message = await streamOnce(api, buildParams({ ...base, messages: history.slice() }), signal, onText, attempt);
      } catch (err) {
        // Only the person's stop ends the turn quietly; any other abort is a failure.
        if (signal && signal.aborted) return stopped;
        // The failed reply was never added to the history, so nothing runs twice.
        if (retries < MAX_STREAM_RETRIES && canReissue(err, attempt)) {
          retries++;
          continue;
        }
        throw plainError(errorMessage(err), err);
      }
      retries = 0;

      const reason = message && message.stop_reason;
      // A refused or truncated reply is discarded: a refusal can cut a tool_use
      // off mid-input, and truncated input can still parse as an object.
      if (reason === 'refusal') {
        if (signal && signal.aborted) return stopped;
        throw plainError(refusalMessage(message.stop_details));
      }
      if (reason === 'max_tokens' || reason === 'model_context_window_exceeded') {
        if (signal && signal.aborted) return stopped;
        throw plainError(reason === 'max_tokens' ? TRUNCATED_TEXT : CONTEXT_FULL_TEXT);
      }

      const content = echoContent(message && message.content);
      if (content.length) history.push({ role: 'assistant', content });
      if (signal && signal.aborted) return stopped;

      if (reason === 'pause_turn') {
        if (++continuations > MAX_CONTINUATIONS) throw plainError(PAUSED_TEXT);
        continue;
      }
      if (reason === 'tool_use') {
        const toolCalls = toolCallsOf(message.content);
        invalidIds = new Set(toolCalls.filter((c) => c.invalid).map((c) => c.id));
        if (toolCalls.length) return { stopReason: 'tool_use', toolCalls };
      }
      return { stopReason: 'end', toolCalls: [] };
    }
  }

  return { newHistory, addUserText, turn, addToolResults };
}

module.exports = {
  createProvider,
  toApiTools,
  buildParams,
  echoContent,
  toolCallsOf,
  errorMessage,
  refusalMessage,
  INVALID_INPUT_TEXT,
  FALLBACK_MODELS,
  FALLBACK_BETA,
  MAX_TOKENS,
  EFFORTS,
  DEFAULT_EFFORT,
};
