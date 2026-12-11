# Built-in assistant and direct agent connections (milestone 2)

This builds on `docs/agent-mode.md`: same tools, same access rules, same never-expose rules.
There are two additions:

1. **Built-in assistant panel**: a chat side panel inside Biclutch. It runs an agent loop
   against the existing tools (`src/main/agent/tools.js`) with an AI provider the person
   configures: Claude, OpenAI, Gemini, OpenRouter, Ollama, LM Studio, or any
   OpenAI-compatible endpoint.
2. **Direct connection from Claude sessions**: besides the HTTP MCP endpoint, a stdio MCP
   bridge (`biclutch --mcp-stdio`) lets Claude Code, Claude Desktop and other stdio MCP clients
   connect without the token on any command line. An "Add to Claude Desktop" button in
   Settings > Agents writes the entry into Claude Desktop's config.

## Panel engine (`src/main/agent/panel/`)

No Electron imports at module top level except `keys.js`, and even that takes `safeStorage`
injected so it can be tested. Everything is unit-testable with fakes.

### `providers.js`: presets

```js
const PRESETS = {
  anthropic:  { kind: 'anthropic', label: 'Claude (Anthropic)', needsKey: true,
                models: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-2'],
                defaultModel: 'claude-opus-5-5', vision: true },
  openai:     { kind: 'openai', label: 'OpenAI', baseUrl: 'https://api.openai.com/v1', needsKey: true, vision: true },
  gemini:     { kind: 'openai', label: 'Google Gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', needsKey: true, vision: true },
  openrouter: { kind: 'openai', label: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', needsKey: true, vision: true },
  ollama:     { kind: 'openai', label: 'Ollama (on this computer)', baseUrl: 'http://127.0.0.1:11434/v1', needsKey: false, local: true, vision: false },
  lmstudio:   { kind: 'openai', label: 'LM Studio (on this computer)', baseUrl: 'http://127.0.0.1:1234/v1', needsKey: false, local: true, vision: false },
  custom:     { kind: 'openai', label: 'Other OpenAI-compatible', baseUrl: '', needsKey: false, vision: false },
};
```

Only the Claude models are hard-coded. Every other provider lists its models through
`GET {baseUrl}/models` (`listModels`), and the person can also type a model name.

Ollama and LM Studio talk to a fixed port on 127.0.0.1. Biclutch can't tell which program is
listening there, so any program on this computer that takes that port first receives the
conversation, including page text the assistant reads. A cloud provider's key is never sent to
a local or custom address: presets that need a key always use their own base URL. The assistant
only sends to the provider and address chosen in Settings. Choose a local preset only when you
run that server yourself.

### `anthropic.js`: Claude provider

It uses the official `@anthropic-ai/sdk`.

- `new Anthropic({ apiKey, maxRetries: 2 })`, injectable for tests.
- One model turn is
  `client.beta.messages.stream({ model, max_tokens: 64000, system, tools, messages, thinking: { type: 'adaptive' }, output_config: { effort }, cache_control: ... }, { signal })`,
  with `await stream.finalMessage()`. Text deltas come from `stream.on('text', ...)`.
- `system` is
  `[{ type: 'text', text: SYSTEM_PROMPT, cache_control: { type: 'ephemeral' } }]`. It must stay
  byte-identical across requests: no dates and no tab info in it.
- Tools are converted from the MCP definitions as `{ name, description, input_schema, eager_input_streaming: true }`.
  The last tool gets `cache_control: { type: 'ephemeral' }`, and tool order is deterministic.
- Refusal fallbacks: for `claude-opus-5-5`, `claude-sonnet-5-5` and `claude-fable-5-2`, add
  `betas: ['server-side-fallback-2026-07-01']` and `fallbacks: 'default'`.
  `claude-haiku-5-5` gets neither.
- Effort: `'low' | 'medium' | 'high' | 'xhigh' | 'max'`, default `'high'`, from settings.
- Append the full `response.content` to the history as the assistant turn. Thinking blocks,
  fallback blocks and tool_use blocks are kept unchanged.
- Check `stop_reason` before running tools:
  - `refusal`: emit an error carrying `stop_details.category` and `stop_details.explanation` if present.
  - `max_tokens`: emit an error. Never run tools from a truncated turn.
  - `tool_use`: run every `tool_use` block, then send **all** `tool_result` blocks in **one** user message.
  - `pause_turn`: continue the turn.
  - `end_turn`: done.
- Tool input comes from eager streaming, so it may be malformed or incomplete. Validate it as
  an object; anything else becomes a
  `tool_result` with `is_error: true, content: 'Tool input was not valid JSON; try again.'`.
- A tool result's text goes in as text content. A screenshot's image goes in as
  `{ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data } }` inside the `tool_result` content.
- Errors: catch the SDK's typed classes, most specific first, and map them to plain messages:
  - `AuthenticationError`: "The Anthropic API key was rejected."
  - `PermissionDeniedError`: "This key can't use that model."
  - `NotFoundError`: "Model not found."
  - `RateLimitError`: "Rate limited: try again in a moment."
  - `APIConnectionError`: "Couldn't reach Anthropic."
  - `APIError`: "Anthropic error <status>."
  An abort is not an error. The run just ends with `{ type: 'done', stopReason: 'stopped' }`.

### `openai.js`: OpenAI-compatible provider

Plain `fetch` (Node 24, built in), no new dependency.

- `POST {baseUrl}/chat/completions` with
  `{ model, messages, tools: [{ type: 'function', function: { name, description, parameters } }], stream: true }`.
  Send `Authorization: Bearer <key>` only when a key is set.
- Parse server-sent events (lines starting `data:`, ending at `[DONE]`). Assemble
  `delta.content` and the `delta.tool_calls` chunks by `index` (`id`, `function.name`,
  `function.arguments` concatenated).
- History:
  - the assistant message is `{ role: 'assistant', content, tool_calls }`;
  - each tool result is `{ role: 'tool', tool_call_id, content: <text> }`;
  - a screenshot's image is never placed in a tool message. When `vision` is true, a user
    message `{ role: 'user', content: [{ type: 'text', text: 'Screenshot of tab N:' }, { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,...' } }] }`
    follows the tool messages. When `vision` is false, the screenshot tool result text says
    the model can't see images, so it should use snapshot.
- `finish_reason`: `tool_calls` runs the tools and continues; `stop` means done; `length` is an error.
- A 200 reply that holds no chat reply is an error, never an empty answer:
  - "<label> sent something that isn't a chat reply: \"<excerpt>\"" for an HTML page, JSON of
    another shape, or text with no chat chunk. The excerpt is one line, with markup dropped and
    the key and bearer tokens masked.
  - "<label> sent an empty reply."
  - "<label> sent a reply that isn't valid JSON." for a body labelled `application/json` that doesn't parse.
- Unparseable `function.arguments` becomes the tool result text
  `Tool input was not valid JSON; try again.`.
- HTTP errors:
  - 401 or 403: "The API key was rejected."
  - 404: "Model or endpoint not found."
  - 429: "Rate limited: try again in a moment."
  - connection refused (local presets): "Couldn't reach <label> at <baseUrl>. Is it running?"
  - anything else: "<label> error <status>".
- `listModels({ baseUrl, key })` calls `GET {baseUrl}/models` and returns a sorted `string[]` of `data[].id`.

### `loop.js`: the assistant

```js
class Assistant {
  constructor({ tools, providerFactory, systemPrompt, maxSteps = 40 })
  async send({ text, tabContext, config, key, onEvent })  // one person message; resolves when the run ends
  stop()                                                   // aborts the current run
  reset()                                                  // clears history
  get busy()
}
```

- `tools` are the MCP tool definitions from `createTools(bridge, driver)`. The loop calls
  `tool.handler(args, { signal })` directly. The access checks and never-expose rules in the
  tools apply unchanged, so the panel can use only handed-over tabs or tabs it opened itself.
- `tabContext` is `{ tabId, title, url, access }` for the tab the person is looking at. Only its
  id and the assistant's access go in the person's message, as a short preamble such as
  `[Current tab 12: handed over]`. The page sets the title and address, so they never go in the
  person's turn or the system prompt. The model reads them in tool results (`list_tabs`, `snapshot`).
- Events passed to `onEvent`:
  - `{ type: 'start' }`
  - `{ type: 'text', delta }`
  - `{ type: 'tool', name, args }`, with string args cut at 200 chars
  - `{ type: 'tool_result', name, ok, summary }`, with the summary cut at 300 chars
  - `{ type: 'done', stopReason }`
  - `{ type: 'error', message }`
- There are at most `maxSteps` model turns per person message. When the limit is hit, emit an
  error saying the step limit was reached.
- One run at a time. A `send` while busy throws `'The assistant is still working.'`.
- History is kept per window in memory only and never written to disk.

`SYSTEM_PROMPT` (constant, exported):

> You are the assistant built into Biclutch, a web browser. The person signs in to sites themselves; you work in their signed-in tabs through tools, without ever seeing passwords or cookies. You can use only tabs the person handed to you (the two-rings button) or tabs you open with open_tab. If the tab you need isn't handed over, ask the person to hand it over. Start with snapshot to see the page and its element refs; refs change after navigation. Password and payment fields are for the person. Be brief: say what you did and what you found. Ask before anything that sends, buys, deletes or publishes.

### `keys.js`: API key storage

```js
class SecretStore {
  constructor({ file, safeStorage })     // file: <userData>/assistant-keys.json, written with mode 0600
  available()   // { ok, backend, weak }; weak is true when the backend is 'basic_text' (Linux without a keyring)
  set(provider, key)                      // encryptString -> base64; refuses when !safeStorage.isEncryptionAvailable()
  get(provider)                           // decrypted string or ''
  has(provider)
  clear(provider)
}
```

Keys never leave the main process. IPC returns only `has` and `available()`, never the key itself.

## stdio bridge (`src/main/agent/stdio-bridge.js`)

```js
async function runStdioBridge({ settingsFile, input, output, fetchImpl, errorLog, requestTimeoutMs })  // resolves when input ends
```

- MCP stdio transport: newline-delimited JSON-RPC on `input`, replies on `output`. Only JSON
  goes to `output`; diagnostics go to `errorLog`, and the token is never logged.
- For each message, re-read `settingsFile`, because the token or port may have changed. Take
  `mode`, `agents.port` and `agents.token` from it and POST the message to
  `http://127.0.0.1:<port>/mcp` with `Authorization: Bearer <token>`,
  `Content-Type: application/json` and `Accept: application/json, text/event-stream`.
  Never send an Origin header, and never follow a redirect.
- **No default port.** Each install picks its own port the first time agents mode starts
  (`agents.port` is 0 until then). A missing, zero or invalid port means Biclutch is not
  running, so the token is never sent to a guessed port where another program could be
  listening.
- **Only to a running Biclutch.** Settings keep the port after Biclutch quits or crashes. So
  before sending the token, read `agent-server.json` next to `settingsFile`. Biclutch writes it
  (`{ pid, port, startedAt }`, mode `0600`) while its MCP server listens and removes it when the
  server stops. The token is sent only when `pid` is a live process and `port` equals
  `agents.port`. Otherwise the request gets the not-running error, with one of these details on
  `errorLog`: no `agent-server.json` next to the settings file, it cannot be read, it is not
  valid JSON, it has no valid pid, the process (pid N) is not running, or it names port X
  while the settings say Y.
- Requests (with an `id`) write the server's JSON reply plus `\n`. Notifications (no `id`)
  and the client's own responses write nothing.
- A request gets the JSON-RPC error
  `{ code: -32000, message: 'Biclutch is not running with "Browse with agents" turned on. Open Biclutch and choose Browse with agents.' }`
  when `mode !== 'agents'`, the settings file is missing or not JSON, the port is missing,
  zero or invalid, there is no token yet, `agent-server.json` does not show a running
  Biclutch on that port, or the connection is refused.
  A 401 gets `{ code: -32000, message: 'Biclutch rejected the connection token.' }`.
  No reply within 120 s gets `Biclutch did not answer within 120 s.`
- Messages are handled in order, one at a time. Invalid JSON lines get the JSON-RPC parse
  error `-32700` with `id: null`. Batches get `-32600`. A message over 1 MiB is answered
  without being forwarded.

## Claude Desktop config (`src/main/agent/desktop-config.js`)

```js
function claudeDesktopConfigPath({ platform, env, homedir })
// linux:  $XDG_CONFIG_HOME/Claude/claude_desktop_config.json, or ~/.config/Claude/claude_desktop_config.json
// darwin: ~/Library/Application Support/Claude/claude_desktop_config.json
// win32:  see below
function desktopStatus({ configPath, command, args })     // { path, exists, installed, entry, stale? }
function installDesktopEntry({ configPath, command, args }) // sets mcpServers.biclutch = { command, args }
function removeDesktopEntry({ configPath })
```

- On Windows the config is looked up in this order: the Microsoft Store build's own copy,
  `%LOCALAPPDATA%\Packages\Claude_<id>\LocalCache\Roaming\Claude\claude_desktop_config.json`, when it
  exists; else `%APPDATA%\Claude\claude_desktop_config.json` when that exists; else a new file in the
  Store build's `LocalCache\Roaming\Claude` folder when that folder exists; else
  `%APPDATA%\Claude\claude_desktop_config.json`.
- `stale` (only when `command` is given) is true when the existing entry runs another command or
  other args; installing again updates it, and Settings offers that.
- A config file or folder that is a link to something missing is never replaced: "Claude Desktop's
  config file is a link to a file that doesn't exist; fix or remove the link first." (or "config
  folder ... to a folder").
- Keep every other key and server untouched.
- An invalid JSON file is never overwritten: throw "Claude Desktop's config file isn't valid JSON; fix it first."
- Write a backup (`.bak`) before changing an existing file, and write atomically (tmp file + rename).
- Create the folder if it is missing.

Main decides `command` and `args` (`stdioCommand()` in `src/main/main.js`).

- `command`: in a packaged build, `process.execPath`, except on Linux where that path changes
  with each update or launch. In a Snap it is `/snap/bin/biclutch` (`/snap/bin/<instance>` for
  a parallel install), which starts whichever revision is installed. In an AppImage it is the
  AppImage file (`$APPIMAGE`), not its mount point, which is new every launch. `SNAP` counts
  only when `process.execPath` is inside `$SNAP`, and `APPIMAGE` only when it names an
  existing file, `APPDIR` is set (the AppImage runtime always sets it) and `process.execPath`
  is inside `$APPDIR`, because programs started from another snap or AppImage, such as an
  editor's terminal, inherit them. Both sides are compared after resolving symlinks:
  `process.execPath` comes from `/proc/self/exe`, while the AppImage runtime builds `APPDIR`
  from `TMPDIR` as given (a symlinked `TMPDIR`, or `TMPDIR=/tmp/` giving `/tmp//.mount_...`).
  In development, `command` is the Electron binary.
- `args`: `['--mcp-stdio']` in a packaged build, `[appPath, '--mcp-stdio']` in development,
  then:
  - `--profile-dir=<userData>` when Biclutch runs with `--profile-dir`, so the bridge reads
    that profile's `settings.json` (port and token).
  - `--no-sandbox` when the browser itself runs with it. The bridge is a Chromium process too
    and would abort before writing any JSON where the sandbox can't start (Linux without a
    SUID `chrome-sandbox` and with user namespaces restricted, as on Ubuntu 24.04). It opens
    no web content.
  - On Linux, `--ozone-platform=headless`, Chromium's display-less platform, so the bridge
    also starts without `DISPLAY` or `WAYLAND_DISPLAY`, for example in an SSH session.
    Without it Chromium exits with "Missing X server or $DISPLAY" before any JSON is written.
    The switch has to be on the command line: Electron picks the platform before `main.js`
    runs, so `app.commandLine.appendSwitch` is too late, and `--ozone-platform-hint=headless`
    doesn't work either. When the bridge starts on Linux with no `--ozone-platform=` on its
    command line (a command typed by hand, such as `/snap/bin/biclutch --mcp-stdio`), it runs
    itself once more with the switch added, on the same stdin, stdout and stderr, and exits
    with that run's exit code. It does this whatever `DISPLAY` and `WAYLAND_DISPLAY` say: they
    can be set and still unusable (a tmux session attached over SSH, `ssh -X` with no X
    server), and the bridge never needs a display. The extra start costs about 120 ms.

The bridge keeps Chromium's own files ("Local State", crash reports) in `<profile>/mcp-stdio`
(mode `0700`), never in the profile folder the browser may be using or in the shared temp
folder, and only reads `<profile>/settings.json`. In this mode stdout carries only JSON-RPC:
the main process's `console` writes to stderr, as do Chromium's own logs.

## Settings and keys

`src/main/state.js` defaults:

```js
assistant: { provider: 'anthropic', baseUrl: '', model: '', effort: 'high', fallbacks: true },
```

API keys live in `<userData>/assistant-keys.json` through `SecretStore`, never in
`settings.json`, and are never sent to any page.

## IPC and UI

### Panel

A 380 px right-hand `WebContentsView` per window (preload `src/pages/preload-pages.js`) that
loads `biclutch://panel` (`src/pages/panel.html`). A toolbar "Assistant" button opens and
closes it.

- Chrome to main: `panel:toggle` (send, no args). Main to chrome: `panel:state` `{ open: boolean }`.
- Panel page (`ipcMain.handle`; the sender must be a `biclutch://` page):
  - `pages:assistant-state` returns
    `{ configured, providerLabel, model, busy, keyWeak, messages: [{ role: 'user' | 'assistant' | 'tool' | 'error', text, name?, ok? }], tab }`,
    where `tab` is `{ tabId, title, url, access: 'shared' | 'agent' | null }` or `null`.
  - `pages:assistant-send` (text) returns `{ ok: true }`. It throws
    `The assistant is still working.` or `Set up the assistant in Settings first.`
  - `pages:assistant-stop` and `pages:assistant-reset` return `true`.
  - `pages:assistant-handoff` hands the window's active tab to agents (`bridge.share`) and
    returns `{ tab }`.
  - `pages:assistant-open-settings` opens `biclutch://settings` in a new tab of that window
    and returns `true`.
- Main to panel, on channel `assistant:event`: the loop events above, plus `{ type: 'tab', tab }`
  whenever the window's active tab or its agent access changes. `preload-pages.js` exposes
  `biclutchPages.on(channel, cb)` for `assistant:event` only, and only on `biclutch:` pages.

### Settings, "Assistant" section

- `pages:assistant-settings` returns
  `{ presets: [{ id, label, kind, needsKey, local, baseUrl, models, defaultModel, vision }], settings: { provider, baseUrl, model, effort, fallbacks }, keys: { [providerId]: boolean }, keyStore: { ok, backend, weak } }`.
- `pages:assistant-save` (`{ provider, baseUrl, model, effort, fallbacks }`),
  `pages:assistant-set-key` (`{ provider, key }`) and `pages:assistant-clear-key` (provider)
  return the same shape.
- `pages:assistant-models` (`{ provider, baseUrl }`) returns `{ models: string[] }`, or throws a
  plain message.
- `pages:assistant-test` returns `{ ok, message }` without spending tokens: Claude lists its
  models (`client.models.list`), OpenAI-compatible providers call `listModels`.

### Settings, "Agents" section

- `pages:agents-info` returns `connectionInfo()`, which also has `notice` (may be empty),
  `stdio: { command, args }`, `claudeCodeStdioCommand`
  (`claude mcp add --scope user biclutch -- "<command>" <args...>`, recommended first because it has no
  token on the command line) and `desktopJson`
  (`{ "mcpServers": { "biclutch": { "command", "args" } } }`).
- `pages:agents-desktop-status`, `pages:agents-desktop-install` and `pages:agents-desktop-remove`
  return `{ supported, path, exists, installed, command, args }`. Before installing, the page
  asks: "Add Biclutch to Claude Desktop's config? A backup of the file is kept."
- The chrome's `agent:state` payload also has `running` (boolean) and `error` (string).
