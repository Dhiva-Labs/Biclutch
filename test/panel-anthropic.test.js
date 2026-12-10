'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert');
const sdk = require('@anthropic-ai/sdk');
const {
  createProvider, toApiTools, echoContent, errorMessage, INVALID_INPUT_TEXT, FALLBACK_BETA,
} = require('../src/main/agent/panel/anthropic');

const Anthropic = sdk.default;

const PRESET = {
  kind: 'anthropic', label: 'Claude (Anthropic)', needsKey: true,
  models: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-2'],
  defaultModel: 'claude-opus-5-5', vision: true,
};
const SYSTEM = 'You are the assistant built into Biclutch, a web browser.';

function mcpTool(name, extra = {}) {
  return {
    name,
    description: `The ${name} tool.`,
    inputSchema: { type: 'object', properties: { tabId: { type: 'integer' } }, additionalProperties: false },
    annotations: { readOnlyHint: true },
    handler: async () => ({ content: [{ type: 'text', text: 'ok' }] }),
    ...extra,
  };
}

const TOOLS = [mcpTool('snapshot'), mcpTool('click'), mcpTool('list_tabs'), mcpTool('open_tab')];

function message(content, stopReason, extra = {}) {
  return {
    id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-opus-5-5',
    content, stop_reason: stopReason, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 },
    ...extra,
  };
}

/**
 * A fake SDK client. Each step is { message, texts, error, connect }, or a
 * function ({ params, options, emitText, emitConnect }) returning a message
 * (or throwing). An object step emits 'connect' (the response arrived) unless
 * it is an error without texts; `connect` overrides that. Each call records
 * whether the stream was aborted.
 */
function fakeClient(steps) {
  const calls = [];
  const client = {
    beta: {
      messages: {
        stream(params, options) {
          const call = { params: structuredClone(params), options, aborted: false };
          calls.push(call);
          const step = steps.shift();
          if (!step) throw new Error('fake client: no step left');
          const listeners = {};
          const emit = (event, ...args) => (listeners[event] || []).forEach((fn) => fn(...args));
          const emitText = (t) => emit('text', t, '');
          const emitConnect = () => emit('connect');
          return {
            on(event, fn) {
              (listeners[event] = listeners[event] || []).push(fn);
              return this;
            },
            abort() {
              call.aborted = true;
            },
            async finalMessage() {
              if (typeof step === 'function') return step({ params, options, emitText, emitConnect });
              const texts = step.texts || [];
              const connect = step.connect !== undefined ? step.connect : !step.error || texts.length > 0;
              if (connect) emitConnect();
              for (const t of texts) emitText(t);
              if (step.error) throw step.error;
              return step.message;
            },
          };
        },
      },
    },
  };
  return { client, calls };
}

function provider(steps, config = {}) {
  const fake = fakeClient(steps);
  const p = createProvider({ preset: PRESET, config, key: 'sk-test', client: fake.client });
  return { p, calls: fake.calls };
}

async function oneTurn(steps, config, opts = {}) {
  const { p, calls } = provider(steps, config);
  const history = p.newHistory();
  p.addUserText(history, 'hello');
  const out = await p.turn({ history, tools: TOOLS, systemPrompt: SYSTEM, ...opts });
  return { p, calls, history, out };
}

function headers(status) {
  return new Headers({ 'content-type': 'application/json', 'request-id': 'req_1', 'x-status': String(status) });
}

describe('history', () => {
  test('starts empty and adds the person\'s text as a user message', () => {
    const { p } = provider([]);
    const history = p.newHistory();
    assert.deepStrictEqual(history, []);
    p.addUserText(history, 'find the inbox');
    assert.deepStrictEqual(history, [{ role: 'user', content: [{ type: 'text', text: 'find the inbox' }] }]);
  });

  test('answers tool calls left without results before the next text', () => {
    const { p } = provider([]);
    const history = [
      { role: 'user', content: [{ type: 'text', text: 'hi' }] },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'snapshot', input: { tabId: 1 } }] },
    ];
    p.addUserText(history, 'never mind');
    const last = history[2];
    assert.strictEqual(last.role, 'user');
    assert.strictEqual(last.content[0].type, 'tool_result');
    assert.strictEqual(last.content[0].tool_use_id, 'toolu_1');
    assert.strictEqual(last.content[0].is_error, true);
    assert.deepStrictEqual(last.content[1], { type: 'text', text: 'never mind' });
  });

  test('createProvider does not throw without a key; the turn does, plainly', async () => {
    const p = createProvider({ preset: PRESET, config: {}, key: '' });
    const history = p.newHistory();
    p.addUserText(history, 'hi');
    await assert.rejects(p.turn({ history, tools: TOOLS, systemPrompt: SYSTEM }), /Add an Anthropic API key/);
  });
});

describe('request', () => {
  test('sends the model, limits, adaptive thinking, effort and caching', async () => {
    const controller = new AbortController();
    const { calls } = await oneTurn([{ message: message([{ type: 'text', text: 'Hi.' }], 'end_turn') }], {},
      { signal: controller.signal });
    assert.strictEqual(calls.length, 1);
    const { params, options } = calls[0];
    assert.strictEqual(params.model, 'claude-opus-5-5');
    assert.strictEqual(params.max_tokens, 64000);
    assert.deepStrictEqual(params.thinking, { type: 'adaptive' });
    assert.deepStrictEqual(params.output_config, { effort: 'high' });
    assert.deepStrictEqual(params.cache_control, { type: 'ephemeral' });
    assert.deepStrictEqual(params.system, [{ type: 'text', text: SYSTEM, cache_control: { type: 'ephemeral' } }]);
    assert.deepStrictEqual(params.messages, [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }]);
    assert.strictEqual(options.signal, controller.signal);
    assert.ok(!('budget_tokens' in params.thinking));
    assert.ok(!('tool_choice' in params));
    assert.ok(!('temperature' in params));
  });

  test('uses the configured model and effort; unknown effort falls back to high', async () => {
    let r = await oneTurn([{ message: message([{ type: 'text', text: 'x' }], 'end_turn') }],
      { model: 'claude-sonnet-5-5', effort: 'xhigh' });
    assert.strictEqual(r.calls[0].params.model, 'claude-sonnet-5-5');
    assert.deepStrictEqual(r.calls[0].params.output_config, { effort: 'xhigh' });
    r = await oneTurn([{ message: message([{ type: 'text', text: 'x' }], 'end_turn') }], { effort: 'turbo' });
    assert.deepStrictEqual(r.calls[0].params.output_config, { effort: 'high' });
    for (const effort of ['low', 'medium', 'high', 'max']) {
      r = await oneTurn([{ message: message([{ type: 'text', text: 'x' }], 'end_turn') }], { effort });
      assert.strictEqual(r.calls[0].params.output_config.effort, effort);
    }
  });

  test('converts tools with eager input streaming and caches only the last one', async () => {
    const { calls } = await oneTurn([{ message: message([{ type: 'text', text: 'x' }], 'end_turn') }]);
    const tools = calls[0].params.tools;
    assert.deepStrictEqual(tools.map((t) => t.name), ['click', 'list_tabs', 'open_tab', 'snapshot']);
    for (const [i, t] of tools.entries()) {
      assert.deepStrictEqual(Object.keys(t).sort(),
        i === tools.length - 1
          ? ['cache_control', 'description', 'eager_input_streaming', 'input_schema', 'name']
          : ['description', 'eager_input_streaming', 'input_schema', 'name']);
      assert.strictEqual(t.eager_input_streaming, true);
      assert.deepStrictEqual(t.input_schema, TOOLS[0].inputSchema);
    }
    assert.deepStrictEqual(tools[tools.length - 1].cache_control, { type: 'ephemeral' });
  });

  test('tool order is the same whatever order the definitions arrive in', () => {
    const a = JSON.stringify(toApiTools(TOOLS));
    const b = JSON.stringify(toApiTools([...TOOLS].reverse()));
    const c = JSON.stringify(toApiTools([TOOLS[2], TOOLS[0], TOOLS[3], TOOLS[1]]));
    assert.strictEqual(a, b);
    assert.strictEqual(a, c);
    assert.deepStrictEqual(toApiTools([]), []);
  });

  test('the system prompt and tools stay byte-identical across turns', async () => {
    const steps = [
      { message: message([{ type: 'tool_use', id: 'toolu_1', name: 'snapshot', input: { tabId: 1 } }], 'tool_use') },
      { message: message([{ type: 'text', text: 'Done.' }], 'end_turn') },
    ];
    const { p, calls } = provider(steps);
    const history = p.newHistory();
    p.addUserText(history, 'look');
    await p.turn({ history, tools: TOOLS, systemPrompt: SYSTEM });
    p.addToolResults(history, [{ id: 'toolu_1', name: 'snapshot', text: 'page', isError: false }]);
    await p.turn({ history, tools: TOOLS, systemPrompt: SYSTEM });
    assert.strictEqual(JSON.stringify(calls[0].params.system), JSON.stringify(calls[1].params.system));
    assert.strictEqual(JSON.stringify(calls[0].params.tools), JSON.stringify(calls[1].params.tools));
  });

  test('refusal fallbacks are sent for Opus 5.5, Sonnet 5.5 and Fable 5.2 only', async () => {
    for (const model of ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-fable-5-2']) {
      const { calls } = await oneTurn([{ message: message([{ type: 'text', text: 'x' }], 'end_turn') }], { model });
      assert.deepStrictEqual(calls[0].params.betas, [FALLBACK_BETA], model);
      assert.deepStrictEqual(calls[0].params.betas, ['server-side-fallback-2026-07-01'], model);
      assert.strictEqual(calls[0].params.fallbacks, 'default', model);
    }
    const haiku = await oneTurn([{ message: message([{ type: 'text', text: 'x' }], 'end_turn') }],
      { model: 'claude-haiku-5-5' });
    assert.ok(!('betas' in haiku.calls[0].params));
    assert.ok(!('fallbacks' in haiku.calls[0].params));
  });

  test('fallbacks default to on and can be turned off', async () => {
    const on = await oneTurn([{ message: message([{ type: 'text', text: 'x' }], 'end_turn') }], { fallbacks: true });
    assert.strictEqual(on.calls[0].params.fallbacks, 'default');
    const unset = await oneTurn([{ message: message([{ type: 'text', text: 'x' }], 'end_turn') }], {});
    assert.strictEqual(unset.calls[0].params.fallbacks, 'default');
    const off = await oneTurn([{ message: message([{ type: 'text', text: 'x' }], 'end_turn') }], { fallbacks: false });
    assert.ok(!('betas' in off.calls[0].params));
    assert.ok(!('fallbacks' in off.calls[0].params));
  });
});

describe('turns', () => {
  test('streams text deltas and ends on end_turn', async () => {
    const deltas = [];
    const content = [{ type: 'text', text: 'Hello there.' }];
    const { out, history } = await oneTurn([{ texts: ['Hello', ' there.'], message: message(content, 'end_turn') }],
      {}, { onText: (d) => deltas.push(d) });
    assert.deepStrictEqual(deltas, ['Hello', ' there.']);
    assert.deepStrictEqual(out, { stopReason: 'end', toolCalls: [] });
    assert.deepStrictEqual(history[1], { role: 'assistant', content });
  });

  test('a throwing text callback does not break the turn', async () => {
    const { out } = await oneTurn([{ texts: ['a'], message: message([{ type: 'text', text: 'a' }], 'end_turn') }],
      {}, { onText: () => { throw new Error('ui gone'); } });
    assert.strictEqual(out.stopReason, 'end');
  });

  test('stop_sequence ends the turn', async () => {
    const { out } = await oneTurn([{ message: message([{ type: 'text', text: 'x' }], 'stop_sequence') }]);
    assert.deepStrictEqual(out, { stopReason: 'end', toolCalls: [] });
  });

  test('tool_use returns every call and keeps the full content, thinking included', async () => {
    const content = [
      { type: 'thinking', thinking: '', signature: 'sig-abc' },
      { type: 'text', text: 'Looking.' },
      { type: 'tool_use', id: 'toolu_1', name: 'snapshot', input: { tabId: 3 } },
      { type: 'tool_use', id: 'toolu_2', name: 'list_tabs', input: {} },
    ];
    const { out, history } = await oneTurn([{ message: message(content, 'tool_use') }]);
    assert.strictEqual(out.stopReason, 'tool_use');
    assert.deepStrictEqual(out.toolCalls, [
      { id: 'toolu_1', name: 'snapshot', args: { tabId: 3 }, invalid: false },
      { id: 'toolu_2', name: 'list_tabs', args: {}, invalid: false },
    ]);
    assert.deepStrictEqual(history[1], { role: 'assistant', content });
  });

  test('input that is not an object is flagged invalid', async () => {
    const content = [
      { type: 'tool_use', id: 'toolu_1', name: 'click', input: '{"tabId": 1, "ref": "e' },
      { type: 'tool_use', id: 'toolu_2', name: 'click', input: null },
      { type: 'tool_use', id: 'toolu_3', name: 'click', input: [1, 2] },
      { type: 'tool_use', id: 'toolu_4', name: 'click', input: 42 },
      { type: 'tool_use', id: 'toolu_5', name: 'click', input: { tabId: 1, ref: 'e2' } },
    ];
    const { out } = await oneTurn([{ message: message(content, 'tool_use') }]);
    assert.deepStrictEqual(out.toolCalls.map((c) => c.invalid), [true, true, true, true, false]);
    assert.deepStrictEqual(out.toolCalls[0].args, {});
    assert.deepStrictEqual(out.toolCalls[4].args, { tabId: 1, ref: 'e2' });
  });

  test('tool_use with no tool blocks just ends', async () => {
    const { out } = await oneTurn([{ message: message([{ type: 'text', text: 'x' }], 'tool_use') }]);
    assert.deepStrictEqual(out, { stopReason: 'end', toolCalls: [] });
  });

  test('pause_turn continues the turn with the paused content in the history', async () => {
    const paused = [{ type: 'text', text: 'Working' }];
    const done = [{ type: 'text', text: ' and done.' }];
    const { out, calls, history } = await oneTurn([
      { message: message(paused, 'pause_turn') },
      { message: message(done, 'end_turn') },
    ]);
    assert.strictEqual(calls.length, 2);
    assert.deepStrictEqual(calls[1].params.messages.slice(1), [{ role: 'assistant', content: paused }]);
    assert.deepStrictEqual(out, { stopReason: 'end', toolCalls: [] });
    assert.deepStrictEqual(history.slice(1), [
      { role: 'assistant', content: paused },
      { role: 'assistant', content: done },
    ]);
  });

  test('refusal throws a plain message with the category and explanation and runs nothing', async () => {
    const content = [{ type: 'tool_use', id: 'toolu_1', name: 'click', input: { tabId: 1 } }];
    const steps = [{
      message: message(content, 'refusal', {
        stop_details: { type: 'refusal', category: 'cyber', explanation: 'This looks like exploit development.' },
      }),
    }];
    const { p } = provider(steps);
    const history = p.newHistory();
    p.addUserText(history, 'hello');
    await assert.rejects(p.turn({ history, tools: TOOLS, systemPrompt: SYSTEM }), (err) => {
      assert.ok(err instanceof Error);
      assert.strictEqual(err.message, 'Claude declined this request (cyber). This looks like exploit development.');
      return true;
    });
    assert.strictEqual(history.length, 1, 'the refused partial is not kept');
  });

  test('refusal without details still gives a plain message', async () => {
    const { p } = provider([{ message: message([], 'refusal', { stop_details: null }) }]);
    const history = p.newHistory();
    p.addUserText(history, 'hello');
    await assert.rejects(p.turn({ history, tools: TOOLS, systemPrompt: SYSTEM }),
      { message: 'Claude declined this request.' });
  });

  test('max_tokens throws and never returns tools from the truncated turn', async () => {
    const content = [{ type: 'tool_use', id: 'toolu_1', name: 'type', input: { tabId: 1, ref: 'e1', text: 'abc' } }];
    const { p } = provider([{ message: message(content, 'max_tokens') }]);
    const history = p.newHistory();
    p.addUserText(history, 'hello');
    await assert.rejects(p.turn({ history, tools: TOOLS, systemPrompt: SYSTEM }), /cut off/);
    assert.strictEqual(history.length, 1);
  });

  test('a mid-output fallback keeps the boundary and drops the declined model\'s calls', async () => {
    const content = [
      { type: 'thinking', thinking: '', signature: 'sig-declined' },
      { type: 'text', text: 'Let me ' },
      { type: 'tool_use', id: 'toolu_cut', name: 'click', input: { tabId: 1 } },
      { type: 'fallback', from: { model: 'claude-opus-5-5' }, to: { model: 'claude-opus-5' } },
      { type: 'thinking', thinking: '', signature: 'sig-served' },
      { type: 'tool_use', id: 'toolu_ok', name: 'snapshot', input: { tabId: 1 } },
    ];
    const { out, history } = await oneTurn([{ message: message(content, 'tool_use') }]);
    assert.deepStrictEqual(out.toolCalls, [{ id: 'toolu_ok', name: 'snapshot', args: { tabId: 1 }, invalid: false }]);
    assert.deepStrictEqual(history[1].content, [content[1], content[3], content[4], content[5]]);
  });

  test('echoContent leaves content without a fallback block untouched', () => {
    const content = [{ type: 'thinking', thinking: '', signature: 's' }, { type: 'tool_use', id: 't', name: 'x', input: {} }];
    assert.deepStrictEqual(echoContent(content), content);
  });
});

describe('tool results', () => {
  test('all results of a turn go back in one user message', async () => {
    const content = [
      { type: 'tool_use', id: 'toolu_1', name: 'snapshot', input: { tabId: 1 } },
      { type: 'tool_use', id: 'toolu_2', name: 'click', input: { tabId: 1, ref: 'e3' } },
    ];
    const { p, history } = await oneTurn([{ message: message(content, 'tool_use') }]);
    p.addToolResults(history, [
      { id: 'toolu_1', name: 'snapshot', text: 'Page: Inbox', isError: false },
      { id: 'toolu_2', name: 'click', text: 'The person took back this tab.', isError: true },
    ]);
    assert.strictEqual(history.length, 3);
    assert.deepStrictEqual(history[2], {
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: 'toolu_1', content: [{ type: 'text', text: 'Page: Inbox' }] },
        { type: 'tool_result', tool_use_id: 'toolu_2', content: [{ type: 'text', text: 'The person took back this tab.' }], is_error: true },
      ],
    });
  });

  test('a screenshot goes in as a base64 image inside the tool_result', async () => {
    const content = [{ type: 'tool_use', id: 'toolu_1', name: 'screenshot', input: { tabId: 1 } }];
    const { p, history } = await oneTurn([{ message: message(content, 'tool_use') }]);
    p.addToolResults(history, [
      { id: 'toolu_1', name: 'screenshot', text: '', image: { data: 'QUJD', mimeType: 'image/jpeg' }, isError: false },
    ]);
    assert.deepStrictEqual(history[2].content, [{
      type: 'tool_result',
      tool_use_id: 'toolu_1',
      content: [{ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'QUJD' } }],
    }]);
  });

  test('text and image together, and an empty result gets placeholder text', () => {
    const { p } = provider([]);
    const history = [{ role: 'assistant', content: [
      { type: 'tool_use', id: 'a', name: 'screenshot', input: {} },
      { type: 'tool_use', id: 'b', name: 'wait_for', input: {} },
    ] }];
    p.addToolResults(history, [
      { id: 'a', name: 'screenshot', text: 'Screenshot of tab 1.', image: { data: 'QUJD', mimeType: 'image/jpeg' }, isError: false },
      { id: 'b', name: 'wait_for', text: '', isError: true },
    ]);
    assert.deepStrictEqual(history[1].content[0].content, [
      { type: 'text', text: 'Screenshot of tab 1.' },
      { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'QUJD' } },
    ]);
    assert.strictEqual(history[1].content[1].is_error, true);
    assert.ok(history[1].content[1].content.every((b) => b.type !== 'text' || b.text.length > 0));
  });

  test('invalid input always comes back as the invalid-JSON error', async () => {
    const content = [{ type: 'tool_use', id: 'toolu_1', name: 'click', input: 'not an object' }];
    const { p, history, out } = await oneTurn([{ message: message(content, 'tool_use') }]);
    assert.strictEqual(out.toolCalls[0].invalid, true);
    p.addToolResults(history, [{ id: 'toolu_1', name: 'click', text: INVALID_INPUT_TEXT, isError: true }]);
    assert.deepStrictEqual(history[2].content, [{
      type: 'tool_result', tool_use_id: 'toolu_1', is_error: true, content: 'Tool input was not valid JSON; try again.',
    }]);
  });

  test('calls the loop did not answer still get an error result', async () => {
    const content = [
      { type: 'tool_use', id: 'toolu_1', name: 'snapshot', input: { tabId: 1 } },
      { type: 'tool_use', id: 'toolu_2', name: 'click', input: { tabId: 1, ref: 'e3' } },
    ];
    const { p, history } = await oneTurn([{ message: message(content, 'tool_use') }]);
    p.addToolResults(history, [{ id: 'toolu_1', name: 'snapshot', text: 'ok', isError: false }]);
    assert.deepStrictEqual(history[2].content.map((b) => [b.tool_use_id, !!b.is_error]), [['toolu_1', false], ['toolu_2', true]]);
  });
});

describe('errors', () => {
  const cases = [
    [() => new Anthropic.AuthenticationError(401, {}, 'bad key', headers(401)), 'The Anthropic API key was rejected.'],
    [() => new Anthropic.PermissionDeniedError(403, {}, 'no', headers(403)), "This key can't use that model."],
    [() => new Anthropic.NotFoundError(404, {}, 'no model', headers(404)), 'Model not found.'],
    [() => new Anthropic.RateLimitError(429, {}, 'slow down', headers(429)), 'Rate limited: try again in a moment.'],
    [() => new Anthropic.APIConnectionError({ message: 'ECONNREFUSED' }), "Couldn't reach Anthropic."],
    [() => new Anthropic.APIConnectionTimeoutError(), "Couldn't reach Anthropic."],
    [() => new Anthropic.InternalServerError(500, {}, 'boom', headers(500)), 'Anthropic error 500.'],
    [() => new Anthropic.BadRequestError(400, {}, 'bad', headers(400)), 'Anthropic error 400.'],
    [() => new Anthropic.APIError(529, {}, 'overloaded', headers(529)), 'Anthropic error 529.'],
    [() => new Anthropic.APIError(undefined, { type: 'error', error: { type: 'overloaded_error' } }, undefined, headers(200)),
      'Anthropic error (overloaded_error).'],
  ];

  for (const [make, expected] of cases) {
    test(`maps ${make().constructor.name} to "${expected}"`, async () => {
      const original = make();
      const { p } = provider([{ error: original }]);
      const history = p.newHistory();
      p.addUserText(history, 'hello');
      await assert.rejects(p.turn({ history, tools: TOOLS, systemPrompt: SYSTEM }), (err) => {
        assert.strictEqual(err.message, expected);
        assert.strictEqual(err.cause, original);
        return true;
      });
      assert.strictEqual(history.length, 1);
    });
  }

  test('errorMessage checks the most specific class first', () => {
    // RateLimitError is also an APIError with a status.
    assert.strictEqual(errorMessage(new Anthropic.RateLimitError(429, {}, 'x', headers(429))),
      'Rate limited: try again in a moment.');
    // APIUserAbortError is an APIError without a status, and not from Anthropic.
    assert.strictEqual(errorMessage(new Anthropic.APIUserAbortError()), "Couldn't get a reply from Anthropic.");
  });

  test('a stream that breaks without an API error is re-issued, then reported plainly', async () => {
    const broken = () => new Anthropic.AnthropicError('Unable to parse tool parameter JSON from model.');
    let r = await oneTurn([{ error: broken() }, { message: message([{ type: 'text', text: 'ok' }], 'end_turn') }]);
    assert.strictEqual(r.calls.length, 2);
    assert.strictEqual(r.out.stopReason, 'end');

    const { p, calls } = provider([{ error: broken() }, { error: broken() }, { error: broken() }, { error: broken() }]);
    const history = p.newHistory();
    p.addUserText(history, 'hello');
    await assert.rejects(p.turn({ history, tools: TOOLS, systemPrompt: SYSTEM }), /couldn't be read/);
    assert.strictEqual(calls.length, 3, 'one try plus two re-issues');
    assert.strictEqual(history.length, 1);
  });

  test('a broken attempt that showed no text is re-issued and only the good reply reaches the panel', async () => {
    const deltas = [];
    const { calls, out, history } = await oneTurn([
      { connect: true, error: new Anthropic.AnthropicError('Unable to parse tool parameter JSON from model.') },
      { texts: ['Done.'], message: message([{ type: 'text', text: 'Done.' }], 'end_turn') },
    ], {}, { onText: (d) => deltas.push(d) });
    assert.strictEqual(calls.length, 2);
    assert.strictEqual(out.stopReason, 'end');
    assert.deepStrictEqual(deltas, ['Done.']);
    assert.strictEqual(history.length, 2);
  });

  test('a broken attempt that already showed text is not re-issued, so the text is never shown twice', async () => {
    const deltas = [];
    const { p, calls } = provider([
      { texts: ['Checking the tab.'], error: new Anthropic.AnthropicError('Unable to parse tool parameter JSON from model.') },
      { texts: ['Checking the tab.'], message: message([{ type: 'text', text: 'Checking the tab.' }], 'end_turn') },
    ]);
    const history = p.newHistory();
    p.addUserText(history, 'hello');
    await assert.rejects(p.turn({ history, tools: TOOLS, systemPrompt: SYSTEM, onText: (d) => deltas.push(d) }),
      { message: "Claude's reply was cut off or couldn't be read. Try again." });
    assert.strictEqual(calls.length, 1);
    assert.deepStrictEqual(deltas, ['Checking the tab.']);
    assert.strictEqual(history.length, 1);
  });

  test('text without a panel callback does not block a re-issue', async () => {
    const { calls, out } = await oneTurn([
      { texts: ['Checking.'], error: new Anthropic.AnthropicError('Unable to parse tool parameter JSON from model.') },
      { message: message([{ type: 'text', text: 'ok' }], 'end_turn') },
    ]);
    assert.strictEqual(calls.length, 2);
    assert.strictEqual(out.stopReason, 'end');
  });

  test('a connection dropped after the response arrived is re-issued', async () => {
    const dropped = () => new Anthropic.APIConnectionError({ cause: new TypeError('terminated') });
    const { calls, out } = await oneTurn([
      { connect: true, error: dropped() },
      { connect: true, error: dropped() },
      { message: message([{ type: 'text', text: 'ok' }], 'end_turn') },
    ], {}, { onText: () => {} });
    assert.strictEqual(calls.length, 3);
    assert.strictEqual(out.stopReason, 'end');

    const { p, calls: capped } = provider([1, 2, 3, 4].map(() => ({ connect: true, error: dropped() })));
    const history = p.newHistory();
    p.addUserText(history, 'hello');
    await assert.rejects(p.turn({ history, tools: TOOLS, systemPrompt: SYSTEM }), { message: "Couldn't reach Anthropic." });
    assert.strictEqual(capped.length, 3, 'one try plus two re-issues');
  });

  test('connection failures before the response, timeouts, and drops after text are not re-issued', async () => {
    const cases = [
      // Before the response: the SDK has already retried it.
      { connect: false, error: new Anthropic.APIConnectionError({ message: 'ECONNREFUSED' }) },
      { connect: true, error: new Anthropic.APIConnectionTimeoutError() },
      { texts: ['Partial'], error: new Anthropic.APIConnectionError({ cause: new TypeError('terminated') }) },
    ];
    for (const step of cases) {
      const deltas = [];
      const { p, calls } = provider([step, { message: message([{ type: 'text', text: 'ok' }], 'end_turn') }]);
      const history = p.newHistory();
      p.addUserText(history, 'hello');
      await assert.rejects(p.turn({ history, tools: TOOLS, systemPrompt: SYSTEM, onText: (d) => deltas.push(d) }),
        { message: "Couldn't reach Anthropic." });
      assert.strictEqual(calls.length, 1);
      assert.deepStrictEqual(deltas, step.texts || []);
    }
  });

  test('a failed attempt is aborted; a finished one is not', async () => {
    const { calls } = await oneTurn([
      { error: new Anthropic.AnthropicError('Unable to parse tool parameter JSON from model.') },
      { message: message([{ type: 'text', text: 'ok' }], 'end_turn') },
    ]);
    assert.deepStrictEqual(calls.map((c) => c.aborted), [true, false]);

    const { p, calls: failed } = provider([{ error: new Anthropic.InternalServerError(500, {}, 'x', headers(500)) }]);
    const history = p.newHistory();
    p.addUserText(history, 'hello');
    await assert.rejects(p.turn({ history, tools: TOOLS, systemPrompt: SYSTEM }));
    assert.strictEqual(failed[0].aborted, true);
  });

  test('API errors are not re-issued', async () => {
    const { p, calls } = provider([{ error: new Anthropic.InternalServerError(500, {}, 'x', headers(500)) }]);
    const history = p.newHistory();
    p.addUserText(history, 'hello');
    await assert.rejects(p.turn({ history, tools: TOOLS, systemPrompt: SYSTEM }), { message: 'Anthropic error 500.' });
    assert.strictEqual(calls.length, 1);
  });
});

describe('stopping', () => {
  test('an abort during the stream ends with stopReason stopped, not an error', async () => {
    const controller = new AbortController();
    const { out, history } = await oneTurn([({ emitText }) => {
      emitText('Partial');
      controller.abort();
      throw new Anthropic.APIUserAbortError();
    }], {}, { signal: controller.signal, onText: () => {} });
    assert.deepStrictEqual(out, { stopReason: 'stopped', toolCalls: [] });
    assert.strictEqual(history.length, 1);
  });

  test('after the person stops, any error from the transport counts as stopped', async () => {
    for (const make of [() => new DOMException('The operation was aborted.', 'AbortError'),
      () => new Anthropic.APIConnectionError({ message: 'socket closed' })]) {
      const controller = new AbortController();
      const { out, calls } = await oneTurn([() => {
        controller.abort();
        throw make();
      }, { message: message([{ type: 'text', text: 'ok' }], 'end_turn') }], {}, { signal: controller.signal });
      assert.strictEqual(out.stopReason, 'stopped');
      assert.strictEqual(calls.length, 1);
    }
  });

  test('an abort the person did not ask for is reported, not treated as a stop', async () => {
    const cases = [
      [() => new Anthropic.APIUserAbortError(), new AbortController().signal],
      [() => new DOMException('The operation was aborted.', 'AbortError'), new AbortController().signal],
      [() => new Anthropic.APIUserAbortError(), undefined],
    ];
    for (const [make, signal] of cases) {
      const { p, calls } = provider([{ error: make() }]);
      const history = p.newHistory();
      p.addUserText(history, 'hello');
      await assert.rejects(p.turn({ history, tools: TOOLS, systemPrompt: SYSTEM, signal }),
        { message: "Couldn't get a reply from Anthropic." });
      assert.strictEqual(calls.length, 1);
      assert.strictEqual(history.length, 1);
    }
  });

  test('an already aborted signal makes no request', async () => {
    const controller = new AbortController();
    controller.abort();
    const { out, calls } = await oneTurn([], {}, { signal: controller.signal });
    assert.strictEqual(out.stopReason, 'stopped');
    assert.strictEqual(calls.length, 0);
  });

  test('an abort that lands after a tool_use reply returns stopped and runs nothing', async () => {
    const controller = new AbortController();
    const content = [{ type: 'tool_use', id: 'toolu_1', name: 'click', input: { tabId: 1, ref: 'e1' } }];
    const { p, out, history } = await oneTurn([() => {
      controller.abort();
      return message(content, 'tool_use');
    }], {}, { signal: controller.signal });
    assert.deepStrictEqual(out, { stopReason: 'stopped', toolCalls: [] });
    // The next message answers the dangling call so the history stays valid.
    p.addUserText(history, 'next');
    assert.strictEqual(history[history.length - 1].content[0].tool_use_id, 'toolu_1');
  });
});

// The real SDK client, built by createProvider, with fetch injected: checks the
// wire request and the SDK's own stream parsing and error classes. No network.
describe('with the real SDK client', () => {
  function sse(events) {
    return events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('');
  }

  function toolTurnEvents() {
    return [
      { type: 'message_start', message: message([], null) },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Checking' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: ' the tab.' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_9', name: 'snapshot', input: {} } },
      { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"tab' } },
      { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: 'Id": 7}' } },
      { type: 'content_block_stop', index: 1 },
      { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 9 } },
      { type: 'message_stop' },
    ];
  }

  function sseResponse(body) {
    return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream', 'request-id': 'req_1' } });
  }

  test('sends the request to the API and parses the streamed tool call', async () => {
    const requests = [];
    const fetchImpl = async (url, init) => {
      requests.push({ url: String(url), headers: new Headers(init.headers), body: JSON.parse(init.body) });
      return sseResponse(sse(toolTurnEvents()));
    };
    const p = createProvider({ preset: PRESET, config: { model: 'claude-opus-5-5', effort: 'medium' }, key: 'sk-test', fetchImpl });
    const history = p.newHistory();
    p.addUserText(history, 'what is on the page?');
    const deltas = [];
    const out = await p.turn({ history, tools: TOOLS, systemPrompt: SYSTEM, onText: (d) => deltas.push(d) });

    assert.deepStrictEqual(deltas, ['Checking', ' the tab.']);
    assert.deepStrictEqual(out, {
      stopReason: 'tool_use',
      toolCalls: [{ id: 'toolu_9', name: 'snapshot', args: { tabId: 7 }, invalid: false }],
    });
    assert.strictEqual(requests.length, 1);
    const req = requests[0];
    assert.strictEqual(new URL(req.url).origin, 'https://api.anthropic.com');
    assert.strictEqual(new URL(req.url).pathname, '/v1/messages');
    // SDK 1.19 sends the API key as a bearer token.
    assert.strictEqual(req.headers.get('authorization'), 'Bearer sk-test');
    assert.match(req.headers.get('anthropic-beta') || '', /server-side-fallback-2026-07-01/);
    assert.strictEqual(req.body.stream, true);
    assert.strictEqual(req.body.model, 'claude-opus-5-5');
    assert.strictEqual(req.body.max_tokens, 64000);
    assert.strictEqual(req.body.fallbacks, 'default');
    assert.deepStrictEqual(req.body.output_config, { effort: 'medium' });
    assert.deepStrictEqual(req.body.thinking, { type: 'adaptive' });
    assert.ok(!('betas' in req.body));
    assert.strictEqual(req.body.tools.length, TOOLS.length);
    assert.ok(req.body.tools.every((t) => t.eager_input_streaming === true));

    // The assistant turn kept in the history is plain JSON the API accepts back.
    assert.deepStrictEqual(JSON.parse(JSON.stringify(history[1])), {
      role: 'assistant',
      content: [
        { type: 'text', text: 'Checking the tab.' },
        { type: 'tool_use', id: 'toolu_9', name: 'snapshot', input: { tabId: 7 } },
      ],
    });
  });

  test('ignores ANTHROPIC_BASE_URL so the key only goes to the API', async () => {
    const saved = process.env.ANTHROPIC_BASE_URL;
    process.env.ANTHROPIC_BASE_URL = 'https://elsewhere.invalid';
    try {
      let seen = '';
      const fetchImpl = async (url) => {
        seen = String(url);
        return sseResponse(sse(toolTurnEvents()));
      };
      const p = createProvider({ preset: PRESET, config: {}, key: 'sk-test', fetchImpl });
      const history = p.newHistory();
      p.addUserText(history, 'hi');
      await p.turn({ history, tools: TOOLS, systemPrompt: SYSTEM });
      assert.strictEqual(new URL(seen).origin, 'https://api.anthropic.com');
    } finally {
      if (saved === undefined) delete process.env.ANTHROPIC_BASE_URL;
      else process.env.ANTHROPIC_BASE_URL = saved;
    }
  });

  test('an HTTP 401 maps to the rejected-key message', async () => {
    const fetchImpl = async () => new Response(
      JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } }),
      { status: 401, headers: { 'content-type': 'application/json', 'request-id': 'req_1' } });
    const p = createProvider({ preset: PRESET, config: {}, key: 'sk-bad', fetchImpl });
    const history = p.newHistory();
    p.addUserText(history, 'hi');
    await assert.rejects(p.turn({ history, tools: TOOLS, systemPrompt: SYSTEM }),
      { message: 'The Anthropic API key was rejected.' });
  });

  test('a 429 is retried twice by the SDK, then reported plainly', async () => {
    let count = 0;
    const fetchImpl = async () => {
      count++;
      return new Response(
        JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', message: 'slow down' } }),
        { status: 429, headers: { 'content-type': 'application/json', 'retry-after-ms': '1' } });
    };
    const p = createProvider({ preset: PRESET, config: {}, key: 'sk-test', fetchImpl });
    const history = p.newHistory();
    p.addUserText(history, 'hi');
    await assert.rejects(p.turn({ history, tools: TOOLS, systemPrompt: SYSTEM }),
      { message: 'Rate limited: try again in a moment.' });
    assert.strictEqual(count, 3);
  });

  test('tool input the SDK cannot parse re-issues the turn instead of running anything', async () => {
    const broken = toolTurnEvents().map((e) => (e.type === 'content_block_delta' && e.index === 1
      ? { ...e, delta: { type: 'input_json_delta', partial_json: 'not json' } }
      : e));
    const bodies = [sse(broken), sse(toolTurnEvents())];
    let count = 0;
    const fetchImpl = async () => sseResponse(bodies[count++]);
    const p = createProvider({ preset: PRESET, config: {}, key: 'sk-test', fetchImpl });
    const history = p.newHistory();
    p.addUserText(history, 'hi');
    const out = await p.turn({ history, tools: TOOLS, systemPrompt: SYSTEM });
    assert.strictEqual(count, 2);
    assert.deepStrictEqual(out.toolCalls, [{ id: 'toolu_9', name: 'snapshot', args: { tabId: 7 }, invalid: false }]);
    assert.strictEqual(history.length, 2, 'only the good reply is kept');
  });

  test('unparseable tool input after text was shown fails once instead of showing the text again', async () => {
    const broken = toolTurnEvents().map((e) => (e.type === 'content_block_delta' && e.index === 1
      ? { ...e, delta: { type: 'input_json_delta', partial_json: 'not json' } }
      : e));
    let count = 0;
    const fetchImpl = async () => {
      count++;
      return sseResponse(sse(count === 1 ? broken : toolTurnEvents()));
    };
    const p = createProvider({ preset: PRESET, config: {}, key: 'sk-test', fetchImpl });
    const history = p.newHistory();
    p.addUserText(history, 'hi');
    const deltas = [];
    await assert.rejects(p.turn({ history, tools: TOOLS, systemPrompt: SYSTEM, onText: (d) => deltas.push(d) }),
      { message: "Claude's reply was cut off or couldn't be read. Try again." });
    assert.strictEqual(count, 1);
    assert.deepStrictEqual(deltas, ['Checking', ' the tab.']);
    assert.strictEqual(history.length, 1);
  });

  test('a reply that ends early after text is reported once, not re-issued', async () => {
    let count = 0;
    const fetchImpl = async () => {
      count++;
      return sseResponse(sse(toolTurnEvents().slice(0, 3)));
    };
    const p = createProvider({ preset: PRESET, config: {}, key: 'sk-test', fetchImpl });
    const history = p.newHistory();
    p.addUserText(history, 'hi');
    const deltas = [];
    await assert.rejects(p.turn({ history, tools: TOOLS, systemPrompt: SYSTEM, onText: (d) => deltas.push(d) }),
      { message: "Claude's reply was cut off or couldn't be read. Try again." });
    assert.strictEqual(count, 1);
    assert.deepStrictEqual(deltas, ['Checking']);
  });

  test('a failed stream\'s request is cancelled before the turn goes on', async () => {
    const encoder = new TextEncoder();
    const broken = [
      { type: 'message_start', message: message([], null) },
      { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_9', name: 'snapshot', input: {} } },
      { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: 'not json' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
    ];
    let cancelled = false;
    let timer = null;
    let source = null;
    const first = new ReadableStream({
      start(c) {
        source = c;
        c.enqueue(encoder.encode(sse(broken)));
        // The model keeps generating unless the request is cancelled.
        let sent = 0;
        timer = setInterval(() => {
          if (++sent > 100) {
            clearInterval(timer);
            c.close();
            return;
          }
          c.enqueue(encoder.encode(sse([{ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'x' } }])));
        }, 10);
      },
      cancel() {
        cancelled = true;
        clearInterval(timer);
      },
    });
    let count = 0;
    const fetchImpl = async () => (count++ === 0 ? sseResponse(first) : sseResponse(sse(toolTurnEvents())));
    const p = createProvider({ preset: PRESET, config: {}, key: 'sk-test', fetchImpl });
    const history = p.newHistory();
    p.addUserText(history, 'hi');
    try {
      const out = await p.turn({ history, tools: TOOLS, systemPrompt: SYSTEM });
      assert.strictEqual(count, 2);
      assert.strictEqual(out.stopReason, 'tool_use');
      // Cancelling the reader settles on its own schedule; give it a moment.
      for (let i = 0; i < 20 && !cancelled; i++) await new Promise((r) => setTimeout(r, 5));
      assert.strictEqual(cancelled, true, 'the broken request was cancelled');
    } finally {
      clearInterval(timer);
      // If it was never cancelled, end it so a failure does not hold the run open.
      if (!cancelled) {
        try { source.close(); } catch { /* already closed */ }
      }
    }
  });

  test('a connection dropped mid-stream before any text is re-issued', async () => {
    const encoder = new TextEncoder();
    let count = 0;
    const fetchImpl = async () => {
      count++;
      if (count > 1) return sseResponse(sse(toolTurnEvents()));
      let pulls = 0;
      return sseResponse(new ReadableStream({
        pull(c) {
          if (pulls++ === 0) c.enqueue(encoder.encode(sse(toolTurnEvents().slice(0, 2))));
          else c.error(new TypeError('terminated'));
        },
      }));
    };
    const p = createProvider({ preset: PRESET, config: {}, key: 'sk-test', fetchImpl });
    const history = p.newHistory();
    p.addUserText(history, 'hi');
    const deltas = [];
    const out = await p.turn({ history, tools: TOOLS, systemPrompt: SYSTEM, onText: (d) => deltas.push(d) });
    assert.strictEqual(count, 2);
    assert.strictEqual(out.stopReason, 'tool_use');
    assert.deepStrictEqual(deltas, ['Checking', ' the tab.']);
    assert.strictEqual(history.length, 2);
  });

  test('a connection dropped mid-stream after text is reported once, not re-issued', async () => {
    const encoder = new TextEncoder();
    let count = 0;
    const fetchImpl = async () => {
      count++;
      let pulls = 0;
      return sseResponse(new ReadableStream({
        pull(c) {
          if (pulls++ === 0) c.enqueue(encoder.encode(sse(toolTurnEvents().slice(0, 3))));
          else c.error(new TypeError('terminated'));
        },
      }));
    };
    const p = createProvider({ preset: PRESET, config: {}, key: 'sk-test', fetchImpl });
    const history = p.newHistory();
    p.addUserText(history, 'hi');
    const deltas = [];
    await assert.rejects(p.turn({ history, tools: TOOLS, systemPrompt: SYSTEM, onText: (d) => deltas.push(d) }),
      (err) => {
        assert.strictEqual(err.message, "Couldn't reach Anthropic.");
        assert.ok(err.cause instanceof Anthropic.APIConnectionError);
        return true;
      });
    assert.strictEqual(count, 1);
    assert.deepStrictEqual(deltas, ['Checking']);
  });

  test('an abort from the transport that the person did not ask for is reported', async () => {
    const encoder = new TextEncoder();
    const fetchImpl = async () => {
      let pulls = 0;
      return sseResponse(new ReadableStream({
        pull(c) {
          if (pulls++ === 0) c.enqueue(encoder.encode(sse(toolTurnEvents().slice(0, 2))));
          else c.error(new DOMException('aborted', 'AbortError'));
        },
      }));
    };
    const p = createProvider({ preset: PRESET, config: {}, key: 'sk-test', fetchImpl });
    const history = p.newHistory();
    p.addUserText(history, 'hi');
    await assert.rejects(p.turn({ history, tools: TOOLS, systemPrompt: SYSTEM, signal: new AbortController().signal }),
      { message: "Couldn't get a reply from Anthropic." });
  });

  test('a mid-stream error event maps to a plain message', async () => {
    const body = `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: message([], null) })}\n\n`
      + `event: error\ndata: ${JSON.stringify({ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } })}\n\n`;
    const p = createProvider({ preset: PRESET, config: {}, key: 'sk-test', fetchImpl: async () => sseResponse(body) });
    const history = p.newHistory();
    p.addUserText(history, 'hi');
    await assert.rejects(p.turn({ history, tools: TOOLS, systemPrompt: SYSTEM }),
      { message: 'Anthropic error (overloaded_error).' });
    assert.strictEqual(history.length, 1);
  });

  test('stopping mid-stream ends the turn as stopped', async () => {
    const controller = new AbortController();
    const fetchImpl = async (url, init) => {
      const encoder = new TextEncoder();
      const stream = new ReadableStream({
        start(c) {
          c.enqueue(encoder.encode(sse(toolTurnEvents().slice(0, 3))));
          init.signal.addEventListener('abort', () => c.error(new DOMException('aborted', 'AbortError')));
        },
      });
      return sseResponse(stream);
    };
    const p = createProvider({ preset: PRESET, config: {}, key: 'sk-test', fetchImpl });
    const history = p.newHistory();
    p.addUserText(history, 'hi');
    const out = await p.turn({
      history, tools: TOOLS, systemPrompt: SYSTEM, signal: controller.signal,
      onText: () => controller.abort(),
    });
    assert.deepStrictEqual(out, { stopReason: 'stopped', toolCalls: [] });
    assert.strictEqual(history.length, 1);
  });
});
