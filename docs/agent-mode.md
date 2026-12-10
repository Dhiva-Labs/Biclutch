# Agent mode: design and interfaces

Biclutch lets a person browse and sign in normally, then hand a tab to an AI
agent that continues in that same logged-in session. The agent never sees a
password or a cookie. This document is the contract between the modules that
implement it.

## Modes

`settings.mode` is one of:

| value | meaning |
|---|---|
| `null` | Not chosen yet. First launch opens `biclutch://welcome` instead of restoring the session. |
| `'browse'` | Just browse. The agent bridge is stopped and nothing listens on any port. No agent UI is shown. |
| `'agents'` | Browse with agents. The MCP server runs on `127.0.0.1`, and the hand-off button and banner are shown. |

The user picks the mode on the welcome page and can change it in Settings.

## Settings (`src/main/state.js` defaults)

```js
mode: null,
agents: {
  port: 47821,          // MCP server port on 127.0.0.1
  token: '',            // 64 hex chars, generated the first time agents mode starts
  blockedHosts: [       // agents can never act on these hosts (suffix match)
    'vault.bitwarden.com', 'my.1password.com', 'lastpass.com', 'app.dashlane.com',
  ],
},
```

`settings.json` holds the token, so it is written with mode `0600` on POSIX.
The `agents.token` field is never accepted from `pages:set-settings`; only
`pages:agents-regenerate-token` changes it.

## Access model

An agent can act only on a tab that is accessible:

- **shared**: the person clicked "Hand to agent" on it, or
- **agent**: the agent opened it with `open_tab`.

A tab is never accessible when any of these hold, whatever its state:

- it is in a private window;
- its URL is not `http:` or `https:` (internal `biclutch://` pages, `file:`,
  `devtools:`, `chrome:`, `data:` and so on);
- its host matches `agents.blockedHosts` (exact host or a subdomain of an entry).

"Take back" (the banner button, the toolbar button, or closing the tab) makes
the tab inaccessible at once: in-flight tool calls are aborted and later calls
fail with `The person took back this tab.`

Tab ids given to agents are the tab's `webContents.id` (a number).

## Never-expose rules

- No tool returns cookies, storage, headers, or the value of an
  `<input type=password>`.
- Inputs whose `autocomplete` starts with `cc-` (card number, CVC, expiry),
  `one-time-code`, `current-password` or `new-password` are redacted in
  snapshots (`value=[hidden]`).
- `type` refuses to type into password fields and the fields above, with:
  `Password and payment fields are for the person. Ask them to fill it in.`
- There is no JavaScript-evaluation tool.

## MCP server (`src/main/agent/mcp-server.js`)

Plain Node (`http`), no Electron imports, unit-testable.

```js
class McpServer {
  constructor({ host = '127.0.0.1', port, getToken, tools, serverInfo, instructions, onCall })
  async start()   // resolves { port } (the real port, so port 0 works in tests)
  async stop()
  get port()
}
```

- `tools`: array of `{ name, description, inputSchema, annotations?, handler(args, { signal }) }`.
  `handler` resolves an MCP tool result `{ content: [...], isError? }`. If it
  throws, the server returns `{ content: [{ type: 'text', text: err.message }], isError: true }`.
- `onCall(name, args)`: optional hook, called before each `tools/call`.

Transport: MCP Streamable HTTP, stateless (no `Mcp-Session-Id`), JSON responses only.

- Only `POST /mcp` is served. `GET /mcp` and `DELETE /mcp` get `405`. Any other
  path gets `404`.
- Requests are checked in this order:
  1. The `Host` header must be `127.0.0.1:<port>` or `localhost:<port>`, otherwise `403`. This blocks DNS rebinding.
  2. A request with an `Origin` header gets `403`. Browsers always send it; MCP clients do not. This stops web pages from calling the server.
  3. `Authorization: Bearer <token>` must match `getToken()`, compared in constant time (`crypto.timingSafeEqual` on equal-length buffers). Otherwise `401` with `WWW-Authenticate: Bearer`. An empty configured token always fails.
  4. The body must be at most 1 MiB (otherwise `413`) and parse as a JSON object (otherwise a JSON-RPC parse error `-32700`, HTTP 400). Arrays (batches) get `-32600`.
  5. When the `MCP-Protocol-Version` header is present and not in the supported list: `400`.
- Supported protocol versions, newest first: `2025-11-25`, `2025-06-18`, `2025-03-26`, `2024-11-05`.
  `initialize` replies with the client's requested version when supported, otherwise the newest.
- Methods:
  - `initialize`: `{ protocolVersion, capabilities: { tools: { listChanged: false } }, serverInfo, instructions }`
  - `notifications/*` (no `id`): HTTP `202`, empty body.
  - `ping`: `{}`
  - `tools/list`: `{ tools: [{ name, description, inputSchema, annotations }] }`
  - `tools/call`: `{ name, arguments }`. Unknown tool: JSON-RPC error `-32602`.
  - Anything else: `-32601`.
- Responses are `Content-Type: application/json`. Every response carries
  `Cache-Control: no-store`.
- Calls time out after 60 s (the handler's `signal` aborts) and return an `isError` result.

## Bridge (`src/main/agent/bridge.js`)

Owns the server, the token and the access registry. Electron-aware.

```js
class AgentBridge {
  constructor(ctx)                  // ctx: { wm, stores, product }
  async applyMode()                 // start or stop to match settings.mode
  status()                          // { mode, running, port, url, error }
  connectionInfo()                  // status() plus { token, claudeCodeCommand, mcpJson }
  regenerateToken()
  findTab(tabId)                    // { win, tab } across all windows, or null
  accessOf(tab)                     // 'shared' | 'agent' | null (applies the never-accessible rules)
  share(tab) / takeBack(tab, reason)
  async openTab(url)                // new background tab in the focused normal window, owner 'agent'
  requireTab(tabId)                 // returns { win, tab, signal } or throws a readable Error
  activity(tabId, text)             // records and shows "Agent: <text>" in the banner
  onTabClosed(tab)
}
```

The bridge broadcasts `agent:state` to every chrome view whenever access or
activity changes:

```js
{ mode, tabs: { [tabId]: { access: 'shared' | 'agent', busy: boolean, last: string } } }
```

## Page driver (`src/main/agent/page-driver.js`)

Functions over a tab's `webContents`. Page code runs in isolated world `1777`
(`executeJavaScriptInIsolatedWorld`), so page scripts cannot see or tamper
with it. Input is sent as trusted events with `webContents.sendInputEvent` and
`webContents.insertText`.

```js
async snapshot(wc, { maxElements = 300, maxText = 4000 })  // -> { title, url, elements: [...], text, truncated }
async elementCenter(wc, ref)       // scrolls ref into view; -> { x, y, tag, type, redacted } in DIP, zoom applied
async click(wc, ref)
async typeText(wc, ref, text, { clear = true, submit = false })
async pressKey(wc, key)            // Enter Tab Escape Backspace Delete ArrowUp ArrowDown ArrowLeft ArrowRight PageUp PageDown Home End Space
async selectOption(wc, ref, value) // by value or visible label
async scroll(wc, direction, amount = 1)   // 'up' | 'down', amount in screens
async readText(wc, { maxChars = 20000 })  // -> { title, url, text, truncated }
async waitFor(wc, { text, timeoutMs = 10000 })
async screenshot(wc, { maxWidth = 1280 })  // -> { data: base64 JPEG, width, height }
async settle(wc, ms = 800)          // waits for loading to stop (or ms) after an action
```

A snapshot element is
`{ ref: 'e12', role, name, value?, checked?, disabled?, href?, redacted? }`.
Refs are stable within one document and stored in the isolated world.
After a navigation they are invalid: a stale ref fails with
`Element e12 is gone; take a new snapshot.`

`format.js` turns a snapshot into compact text for the agent:

```
Page: Example Domain
URL: https://example.com/
[e1] link "More information..." -> https://www.iana.org/domains/example
[e2] textbox "Email" value="me@example.com"
[e3] textbox "Password" value=[hidden]
[e4] button "Sign in"
--- text ---
Example Domain This domain is for use in illustrative examples...
```

## Tools (`src/main/agent/tools.js`)

`createTools(bridge, driver)` returns MCP tool definitions. Every tool except
`list_tabs` and `open_tab` takes `tabId` (number) and goes through
`bridge.requireTab`. Each call records a short activity line.

| tool | input | result |
|---|---|---|
| `list_tabs` | `{}` | Accessible tabs (`tabId`, title, url, access). If none, a hint: ask the person to click "Hand to agent", or use `open_tab`. |
| `open_tab` | `{ url }` | `tabId` of a new background tab opened by the agent. http(s) only; blocked hosts refused. |
| `navigate` | `{ tabId, url?, action? }` | `action`: `back`, `forward` or `reload`. Exactly one of `url` / `action`. |
| `snapshot` | `{ tabId }` | Formatted snapshot text. |
| `click` | `{ tabId, ref }` | `Clicked <role> "<name>"` and the URL afterwards. |
| `type` | `{ tabId, ref, text, submit?, clear? }` | Refuses password and payment fields. |
| `press_key` | `{ tabId, key }` | |
| `select_option` | `{ tabId, ref, value }` | |
| `scroll` | `{ tabId, direction, amount? }` | |
| `read_page` | `{ tabId, maxChars? }` | Page text. |
| `wait_for` | `{ tabId, text?, timeoutMs? }` | Waits for text to appear, or just waits. Max 30 s. |
| `screenshot` | `{ tabId }` | MCP image content (`image/jpeg`). |
| `release_tab` | `{ tabId }` | The agent gives the tab back to the person. |

Annotations: `readOnlyHint` on `list_tabs`, `snapshot`, `read_page`,
`wait_for` and `screenshot`. `openWorldHint` on `navigate` and `open_tab`.

## Chrome UI

- **Hand-off button** (`#btn-agent`, toolbar, shown only in agents mode).
  Click: shares the active tab, or takes it back if already shared.
- **Tab badge**: shared and agent tabs show a small violet ring. A busy tab pulses.
- **Agent bar** (`#agentbar`, 30 px, under the toolbar, only when the
  active tab is accessible): `Your agent can use this tab · <last action>` and a
  **Take back** button. The window adds 30 px to the chrome height while it shows.

IPC (chrome to main): `agent:toggle-share` (no args, active tab),
`agent:take-back` (tabId). Main to chrome: `agent:state` (above).

## Internal pages

- `biclutch://welcome`: choose "Just browse" or "Browse with agents". The
  agents path shows the connection details (endpoint, token with copy and
  reveal, a ready Claude Code command, and generic MCP JSON) and says the
  built-in AI panel is coming. Finish opens `biclutch://home`.
- Settings, "Agents" section: the mode, connection details, regenerate token,
  and the blocked-sites list.

Page IPC: `pages:agents-info` returns `connectionInfo()`.
`pages:set-mode` (mode) sets it and applies it, returning `connectionInfo()`.
`pages:agents-regenerate-token` returns `connectionInfo()`.
`pages:agents-blocked` (string[]) saves the blocked hosts.

## Connecting an agent

Claude Code:

```bash
claude mcp add --transport http biclutch http://127.0.0.1:47821/mcp --header "Authorization: Bearer <token>"
```

Generic MCP client config:

```json
{ "mcpServers": { "biclutch": { "type": "http", "url": "http://127.0.0.1:47821/mcp",
  "headers": { "Authorization": "Bearer <token>" } } } }
```

## Later milestones

- Built-in AI panel: a side panel that runs an agent loop against these same tools with the person's API key.
- Background mode: copy the shared site's session into an Obscura page and work headless.
- Approval prompts before risky actions (submit, pay, send, delete).
