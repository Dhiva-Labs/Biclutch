# Agent mode: design and interfaces

Biclutch lets a person browse and sign in normally, then hand a tab to an AI
agent that continues in that same logged-in session. The agent never sees a
password or a cookie. This document is the contract between the modules that
implement it. The built-in assistant and the stdio connection are in
`docs/assistant.md`.

## Modes

`settings.mode` is one of:

| value | meaning |
|---|---|
| `null` | Not chosen yet. Launch opens `biclutch://welcome`. Tabs saved from earlier launches are restored next to it, so closing the window does not overwrite them. |
| `'browse'` | Just browse. The agent bridge is stopped and nothing listens on any port. No agent UI is shown. |
| `'agents'` | Browse with agents. The MCP server runs on `127.0.0.1`, and the hand-off button and banner are shown. |

The user picks the mode on the welcome page and can change it any time with
the toolbar switch, Ctrl+Shift+M (Cmd+Shift+M on macOS), the menus or Settings.

## Mode switch

- **Toolbar switch** (`#mode-switch`, two halves "Browse" and "Agents", the
  active one highlighted, Agents in violet): at the start of the right-side
  toolbar buttons in normal windows, hidden in private windows. It shows
  `agent:state.mode`.
- **Ctrl+Shift+M / Cmd+Shift+M** switches to the other mode. The application
  menu ("Agents") and the hamburger menu have two radio items, "Just browse" and
  "Browse with agents" (the shortcut sits on the one not checked), and
  "Connect AI apps…", which opens `biclutch://connect`. The application menu is
  rebuilt after every mode change, wherever it came from.
- The chrome sends `mode:set` (`'browse' | 'agents'`). Main checks the value,
  saves `settings.mode`, awaits `applyMode()`, and the usual `agent:state`
  broadcast carries the new mode. The menus and the shortcut go through the
  same function (`ctx.setMode(mode, win)` in `ipc.js`).
- Switching to Just browse takes back every handed-over tab and stops the
  background engine, as `applyMode()` always has, and shows the toast
  "Agents are off. Biclutch is in Just browse mode." Switching to agents shows
  "Agents are on." (or why the connection could not start).
- The first time agents are turned on this way while no AI app is connected
  (`pages:clients-list` shows none connected), `biclutch://connect` opens in a
  new tab of that window. `settings.agents.connectHubShown` remembers that it
  was shown; it is never opened again by the switch.
- `pages:set-mode` (welcome page, Settings) still sets the mode without a toast
  or the connect hub: the welcome page has its own "Connect your AI apps" button.

## Settings (`src/main/state.js` defaults)

```js
mode: null,
agents: {
  port: 0,              // 0 until agents mode first starts, then this install's own port
  token: '',            // 64 hex chars, generated the first time agents mode starts
  blockedHosts: [       // agents can never act on these hosts (an entry covers its subdomains)
    '1password.com', 'bitwarden.com', 'lastpass.com', 'dashlane.com', 'passwords.google.com', /* ... */
  ],
  // connectHubShown: true once the mode switch has opened biclutch://connect
  // by itself (not in the defaults: absent means it hasn't).
},
```

`settings.json` holds the token, so it is written with mode `0600` on POSIX.
The `agents.token` field is never accepted from `pages:set-settings`; only
`pages:agents-regenerate-token` changes it.

## Port and token

- There is no default port. The first time agents mode starts, the bridge picks
  a random port from 20000 to 32767 (below the usual ephemeral ranges), saves
  it, and keeps it. Each install has its own port, so there is no well-known
  port for another program to wait on.
- An agent sends the token to whatever listens on its configured port. If
  Biclutch is not running, another program on that port could collect it.
- So if the saved port is busy at start, Biclutch assumes the token may have
  leaked: it makes a new token, moves to a new random port, sets
  `status().notice` to say so, and shows a toast in every window. The person
  must set up their agent again. If the new port is busy too, `status().error`
  says the port is in use.
- The stdio bridge never guesses a port either (see `docs/assistant.md`).

## Access model

An agent can act only on a tab that is accessible:

- **shared**: the person clicked the two-rings button ("Hand this tab to your agent") on it, or
- **agent**: the agent opened it with `open_tab`, or a page opened it while the
  agent was acting on one of its tabs (see "New tabs" below).

A tab is never accessible when any of these hold, whatever its state:

- it is in a private window;
- its URL is not `http:` or `https:` (internal `biclutch://` pages, `file:`,
  `devtools:`, `chrome:`, `data:` and so on), or carries a user name or password;
- its host matches `agents.blockedHosts` (exact host or a subdomain of an entry).

Access is checked again on every navigation. A tab that leaves an allowed page
loses access at once.

"Take back" (the banner button, the toolbar button, or closing the tab) makes
the tab inaccessible at once: in-flight tool calls are aborted and later calls
fail with `The person took back this tab.`

Tab ids given to agents are the tab's `webContents.id` (a number).

## New tabs

A tab that a page opens (a `target=_blank` link, `window.open`) within 5 s of
the agent acting on the opener belongs to the agent: it opens in the
background, behind the person's current tab, with access `agent`, if its URL
is allowed. `click` names these tabs in its result. Tabs a page opens on its
own, at other times, are the person's.

## Internal pages are out of reach

Websites, and agents through them, can never reach `biclutch://` pages
(Settings holds the token and the blocked-sites list):

- `window.open` and links to an internal page from a website are denied;
- a website navigating its main frame or a subframe to an internal page is cancelled;
- any server or service-worker redirect to an internal page is cancelled,
  whatever page started it;
- `navigate` refuses internal URLs, and `navigate` back or forward refuses
  when the history entry it would go to is one agents cannot use.

## Never-expose rules

- No tool returns cookies, storage, headers, or the value of a sensitive field.
- A field is sensitive when it is any of:
  - `<input type=password>`;
  - `autocomplete` starting with `cc-` (card number, CVC, expiry), or
    `one-time-code`, `current-password`, `new-password`;
  - masked with CSS (`-webkit-text-security`);
  - a text field whose name, id, label or placeholder suggests a card number,
    CVC, expiry, one-time or verification code, password or PIN;
  - one box of a segmented code (inputs with `maxlength=1`: four or more side
    by side, or next to a sensitive one).

  `policy.isSensitiveField` is the one rule for all of this. A field found
  sensitive stays sensitive for the life of the document.
- Snapshots show sensitive values as `value=[hidden]`.
- `type` refuses sensitive fields with
  `Password and payment fields are for the person. Ask them to fill it in.`
  It also types nothing when the focus moves into a frame from another site,
  which cannot be checked.
- Screenshots black out sensitive fields and frames from other sites, and say
  how many were blacked out. A tab in the background is refused with a reason
  (Chromium cannot capture it without bringing it to the front); the agent is
  told to use `snapshot` or `read_page`, or ask the person to switch to the tab.
- There is no JavaScript-evaluation tool.

## MCP server (`src/main/agent/mcp-server.js`)

Plain Node (`http`), no Electron imports, unit-testable.

```js
class McpServer {
  constructor({ host = '127.0.0.1', port, getToken, tools, serverInfo, instructions, onCall,
                callTimeoutMs = 60000, requestTimeoutMs = 10000 })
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

Requests are checked in this order:

1. The `Host` header must be `127.0.0.1:<port>` or `localhost:<port>`, otherwise `403`. This blocks DNS rebinding.
2. A request with an `Origin` header gets `403`. Browsers always send it; MCP clients do not. This stops web pages from calling the server.
3. Only `/mcp` is served (any other path: `404`), and only `POST` (`405` with `Allow: POST`).
4. `Authorization: Bearer <token>` must match `getToken()`, compared in constant time. Otherwise `401` with `WWW-Authenticate: Bearer`. An empty configured token always fails.
5. The body must be at most 1 MiB (otherwise `413`) and parse as a JSON object (otherwise a JSON-RPC parse error `-32700`, HTTP 400). Arrays (batches) get `-32600`.
6. When the `MCP-Protocol-Version` header is present and not in the supported list: `400`.

A request turned away in steps 1 to 4 gets its reply with `Connection: close`,
and the connection is closed; requests pipelined behind it are dropped.

Limits:

- At most 16 connections at once.
- A whole request (headers and body) must arrive within 10 s.
- Tool calls time out after 60 s (the handler's `signal` aborts) and return an `isError` result.

Protocol:

- Supported versions, newest first: `2025-11-25`, `2025-06-18`, `2025-03-26`, `2024-11-05`.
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

## Bridge (`src/main/agent/bridge.js`)

Owns the server, the port, the token and the access registry. Electron-aware.

```js
class AgentBridge {
  constructor(ctx)                  // ctx: { wm, stores, product, stdioCommand? }
  async applyMode()                 // start or stop to match settings.mode (calls are serialized)
  status()                          // { mode, running, port, url, error, notice }
  connectionInfo()                  // status() plus the connection details below
  stdioCommand()                    // { command, args } that run the stdio bridge (main decides)
  desktopStatus() / installDesktop() / removeDesktop()   // the Claude Desktop button
  regenerateToken()
  setBlockedHosts(list)
  blockedHosts()
  findTab(tabId)                    // { win, tab } across all windows, or null
  accessOf(tab)                     // 'shared' | 'agent' | null (applies the never-accessible rules)
  share(tab, win) / takeBack(tab, reason) / toggleShare(win)
  async openTab(url)                // new background tab in the focused normal window, owner 'agent'
  isAgentActing(tab, win)           // the agent acted on this tab in the last 5 s
  adoptPopup(opener, tab, url)      // a tab the page opened while the agent acted becomes the agent's
  openedFrom(tabId, since)          // ids of tabs adopted from tabId since `since` (ms)
  listAccessible()
  requireTab(tabId)                 // returns { win, tab, signal } or throws a readable Error
  activity(tabId, text)             // records and shows "Agent: <text>" in the banner
  onTabClosed(tabId)
}
```

`connectionInfo()` adds to `status()`:

- `token`, `blockedHosts`;
- `stdio`: `{ command, args }`, the command that runs the stdio bridge;
- `claudeCodeStdioCommand`: `claude mcp add biclutch -- "<command>" <args...>`.
  No token on the command line, so this is the one to recommend first. Without
  `--scope` Claude Code adds it for the current folder only; the connect hub
  and the README use `--scope user`;
- `claudeCodeCommand`: the HTTP form, with the token in a header;
- `mcpJson`: generic HTTP MCP client config;
- `desktopJson`: `{ "mcpServers": { "biclutch": { "command", "args" } } }` for stdio clients.

The URL-based fields are empty until the port and token exist.

`share` refuses, with a toast, when the server is not running, since no agent
could connect.

The bridge broadcasts `agent:state` to every chrome view whenever access or
activity changes:

```js
{ mode, running: boolean, error: string,
  tabs: { [tabId]: { access: 'shared' | 'agent', busy: boolean, last: string } } }
```

## Page driver (`src/main/agent/page-driver.js`)

Functions over a tab's `webContents`. Page code runs in isolated world `1777`
(`executeJavaScriptInIsolatedWorld`), so page scripts cannot see or tamper
with it. Input is sent as trusted events with `webContents.sendInputEvent` and
`webContents.insertText`. Every function takes `{ signal }`.

```js
async snapshot(wc, { maxElements = 300, maxText = 4000 })  // -> { title, url, elements: [...], text, truncated }
async elementCenter(wc, ref)       // scrolls ref into view; -> { x, y, tag, type, redacted } in DIP, zoom applied
async click(wc, ref)               // -> { role, name, coveredBy?, via: 'mouse' | 'devtools' | 'dom' }
async typeText(wc, ref, text, { clear = true, submit = false })
async pressKey(wc, key)            // Enter Tab Escape Backspace Delete ArrowUp ArrowDown ArrowLeft ArrowRight PageUp PageDown Home End Space
async selectOption(wc, ref, value) // by value or visible label
async scroll(wc, direction, amount = 1)   // 'up' | 'down', amount in screens
async readText(wc, { maxChars = 20000 })  // -> { title, url, text, truncated }
async waitFor(wc, { text, timeoutMs = 10000 })
async screenshot(wc, { maxWidth = 1280 })  // -> { data: base64 JPEG, width, height, hidden: { fields, frames } }
async settle(wc, ms = 800)          // waits for loading to stop (or ms) after an action
```

Clicks in a background tab: Chromium may not deliver a mouse event to a tab
that is not shown, so the driver checks that the press reached the element.
If it did not, it tries again through the DevTools protocol, and then falls
back to a simulated DOM click (`via: 'dom'`). The `click` result then says it
was a simulated click, which a few sites ignore.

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
`bridge.requireTab`. Each call records a short activity line. Handlers
validate their own arguments.

Calls on the same tab run one at a time, in order, across every tool set on
the bridge (the MCP server and the assistant panel share one queue per tab).
Run together, clicks and typing would move focus and scroll under each other.
A queued call that is cancelled never runs. Calls without a `tabId` are not
queued.

| tool | input | result |
|---|---|---|
| `list_tabs` | `{}` | Accessible tabs (`tabId`, title, url, access). If none, a hint: ask the person to click the two-rings button ("Hand this tab to your agent"), or use `open_tab`. |
| `open_tab` | `{ url }` | `tabId` of a new background tab opened by the agent. http(s) only; blocked hosts refused. A redirect to a page agents cannot use fails without echoing its address. |
| `navigate` | `{ tabId, url?, action? }` | `action`: `back`, `forward` or `reload`. Exactly one of `url` / `action`. Back and forward check the history entry they go to first (and go to exactly that entry); one agents cannot use is refused without echoing its address. If any navigate ends up on a page agents cannot use (a redirect, say), it fails without echoing that address either. |
| `snapshot` | `{ tabId }` | Formatted snapshot text. |
| `click` | `{ tabId, ref }` | `Clicked <role> "<name>"` and the URL afterwards, plus notes: an element on top, a simulated click, and `Opened new tab N in the background (you can use it).` for each tab the page opened. |
| `type` | `{ tabId, ref, text, submit?, clear? }` | Refuses sensitive fields. |
| `press_key` | `{ tabId, key }` | |
| `select_option` | `{ tabId, ref, value }` | |
| `scroll` | `{ tabId, direction, amount? }` | |
| `read_page` | `{ tabId, maxChars? }` | Page text. |
| `wait_for` | `{ tabId, text?, timeoutMs? }` | Waits for text to appear, or just waits. Max 30 s. |
| `screenshot` | `{ tabId }` | MCP image content (`image/jpeg`), and a note when something was blacked out. Refused for a background tab. |
| `release_tab` | `{ tabId }` | The agent gives the tab back to the person. |

Annotations: `readOnlyHint` on `list_tabs`, `snapshot`, `read_page`,
`wait_for` and `screenshot`. `openWorldHint` on `navigate` and `open_tab`.

## Chrome UI

- **Hand-off button** (`#btn-agent`, toolbar, shown only in agents mode).
  Click: shares the active tab, or takes it back if already shared.
- **Tab badge**: shared and agent tabs show a small violet ring. A busy tab pulses.
- **Mode switch** (`#mode-switch`), see "Mode switch" above.
- **Agent bar** (`#agentbar`, 30 px, under the toolbar, only when the
  active tab is accessible): `Your agent can use this tab · <last action>` and a
  **Take back** button. The window adds 30 px to the chrome height while it shows.

IPC (chrome to main): `agent:toggle-share` (no args, active tab),
`agent:take-back` (tabId), `mode:set` (`'browse' | 'agents'`). Main to chrome:
`agent:state` (above), `toast`.

## Internal pages

- `biclutch://welcome`: choose "Just browse" or "Browse with agents". The
  agents path shows the connection details. Finish opens `biclutch://home`.
- Settings, "Agents" section: the mode, any notice, the connection details
  (the Claude Code stdio command first, then the HTTP endpoint, token, HTTP
  command and MCP JSON), the Claude Desktop button, regenerate token, and the
  blocked-sites list.

Page IPC:

- `pages:agents-info` returns `connectionInfo()`.
- `pages:set-mode` (mode) sets it and applies it, returning `connectionInfo()`.
- `pages:agents-regenerate-token` returns `connectionInfo()`.
- `pages:agents-blocked` (string[]) saves the blocked hosts.
- `pages:agents-desktop-status`, `pages:agents-desktop-install` and
  `pages:agents-desktop-remove` return `{ supported, path, exists, installed, command, args }`.
  The page asks the person to confirm before installing.
- `pages:clients-list`, `pages:clients-connect` (id) and `pages:clients-disconnect` (id),
  see "Connect hub" below.

## Connect hub (`biclutch://connect`, `src/main/agent/clients.js`)

"Connect your AI apps": one row per app with its name, where it connects, its
status (Not installed, Ready to connect, Connected, or an error) and a Connect
or Disconnect button, which asks first. Settings > Agents shows "N connected"
with an Open button, and the welcome page links to it.

Every app gets the stdio bridge command (`stdioCommand()`, see
`docs/assistant.md`) as a server named `biclutch`: never the HTTP endpoint,
never the token.

- `pages:clients-list` returns `[{ id, name, installed, connected, detail, method: 'cli' | 'file', needsRestart, error }]`.
  `detail` is where it connects (the command and/or the file). `connected` means
  the app's file has a `biclutch` entry with this install's command that the
  app has not turned off. Otherwise `error` says why and Connect fixes it:
  "Set up for another copy of Biclutch" (Connect replaces the entry), "Turned
  off in <app>" (Codex `enabled = false`, Zed `"enabled": false`, Antigravity
  and Windsurf `"disabled": true`; Connect drops the switch), or, for Claude
  Code, "Added for one folder only" (an entry under `projects[<folder>].mcpServers`
  of `~/.claude.json`, from `claude mcp add` without `--scope`; Connect adds
  the user-scope entry and leaves the folder's own entry alone).
- `pages:clients-connect` (id) and `pages:clients-disconnect` (id) return the same
  list, or throw a short message. Changes run one at a time.
- Status is always read from the app's own config file; listing starts no
  program. `installed` means the app's program is on PATH (or in a usual
  folder such as `~/.local/bin` or nvm's) or its config folder exists.
- Connect and Disconnect use the app's own command when it has one Biclutch can
  run (`execFile`, no shell, fixed arguments, a 30 s timeout; on Windows only an
  `.exe`), and otherwise edit the file. If the command fails, the file is
  edited instead. Its output reaches the page only as one short error line.
- A file that does not parse is never written and the app's command is not
  run on it. An existing file is copied to `<file>.bak` first (also before an
  app's command changes it). When Biclutch edits the file itself, it writes it
  atomically and every other entry, key, comment and byte stays as it was;
  files with comments (JSONC) are edited in place, and an edit that would lose
  comments is refused. An app's own command writes the file its own way:
  `code --add-mcp`, for one, reformats `mcp.json` (tabs, `"type": "stdio"`
  filled in on other servers, `"inputs": []` added), so it is used only for a
  file without comments, and `.bak` keeps the original.

| id | name | how | file (Linux; macOS and Windows in `clients.js`) | entry |
|---|---|---|---|---|
| `claude-code` | Claude Code | `claude mcp add --scope user biclutch -- <cmd> <args>` / `claude mcp remove --scope user biclutch` | `~/.claude.json` (`$CLAUDE_CONFIG_DIR/.claude.json`), `mcpServers` | `{ type: 'stdio', command, args, env: {} }` |
| `claude-desktop` | Claude Desktop | file | `~/.config/Claude/claude_desktop_config.json`, `mcpServers` | `{ command, args }` |
| `codex` | Codex (CLI and IDE) | `codex mcp add biclutch -- <cmd> <args>` / `codex mcp remove biclutch` | `~/.codex/config.toml` (`$CODEX_HOME`), `[mcp_servers.biclutch]` | `command`, `args` |
| `cursor` | Cursor | file | `~/.cursor/mcp.json`, `mcpServers` | `{ type: 'stdio', command, args }` |
| `vscode` | VS Code | `code --add-mcp '{"name":"biclutch",...}'` when the file has no comments; remove by file | `~/.config/Code/User/mcp.json`, `servers` | `{ type: 'stdio', command, args }` |
| `windsurf` | Windsurf | file | `~/.codeium/windsurf/mcp_config.json`, `mcpServers` | `{ command, args }` |
| `gemini-cli` | Gemini CLI | `gemini mcp add --scope user biclutch <cmd> -- <args>` / `gemini mcp remove --scope user biclutch` | `~/.gemini/settings.json`, `mcpServers` | `{ command, args }` |
| `antigravity` | Google Antigravity | file | `~/.gemini/antigravity/mcp_config.json`, `mcpServers` | `{ command, args }` |
| `zed` | Zed | file | `~/.config/zed/settings.json`, `context_servers` | `{ command, args }` |

Codex's TOML is edited by line: a new `[mcp_servers.biclutch]` table goes at
the end of the file; an existing one has only its `command` and `args` lines
changed (HTTP keys such as `url` go), and Disconnect removes it with its
sub-tables. biclutch set up through dotted keys or an inline table is left for
the person to change. A snap has its own home folder, so no app is offered there.

Windsurf counts as installed when the `windsurf` program, `~/.codeium/windsurf`
or (macOS) `Windsurf.app` is there; not for `surf`, an unrelated browser.
Devin Desktop, Windsurf's new name, is not one of the apps: its current docs
list only `~/.config/devin/mcp_config.json` (`%AppData%\devin` on Windows),
while older Windsurf docs list both that file and `~/.codeium/windsurf/mcp_config.json`,
so it is set up by hand.

## Connecting an agent

Biclutch must be running with "Browse with agents" on. The connect hub
(`biclutch://connect`) adds Biclutch to the apps above with one click. By
hand, copy the real values from Settings; `<port>` is this install's own port.

Claude Code, through the stdio bridge (recommended: the token stays out of the
command line and Claude Code's config). `--scope user` makes it work in every
folder, as the connect hub sets it up; the command Settings shows leaves it
out, which adds it for the current folder only:

```bash
claude mcp add --scope user biclutch -- "<command>" <args...>
```

`<command>` and `<args...>` come from Settings: `--mcp-stdio`, after the app
path in development, plus `--profile-dir=<userData>` when Biclutch runs with
`--profile-dir`.

Claude Desktop: the "Add to Claude Desktop" button in Settings > Agents adds the
same stdio command to Claude Desktop's config, keeping a backup of the file.

Claude Code over HTTP:

```bash
claude mcp add --transport http biclutch http://127.0.0.1:<port>/mcp --header "Authorization: Bearer <token>"
```

Generic HTTP MCP client config:

```json
{ "mcpServers": { "biclutch": { "type": "http", "url": "http://127.0.0.1:<port>/mcp",
  "headers": { "Authorization": "Bearer <token>" } } } }
```

## Later milestones

- Background mode: copy the shared site's session into an Obscura page and work headless.
- Approval prompts before risky actions (submit, pay, send, delete).
