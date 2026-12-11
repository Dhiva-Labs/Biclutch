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
| `'browse'` | Just browse. The agent bridge is stopped and nothing listens on any port. No agent UI is shown: the built-in assistant's panels close, and it sends nothing. |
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
  background engine, as `applyMode()` always has; the built-in assistant
  stops every window's run and closes its panels (`modeChanged()` in
  `panel/host.js`, also after `pages:set-mode`) and refuses new messages
  ("The assistant works only in Browse with agents mode."); and the switch
  shows the toast "Agents are off. Biclutch is in Just browse mode."
  Switching to agents shows "Agents are on." (or why the connection could
  not start).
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
- While the MCP server listens, Biclutch writes `agent-server.json`
  (`{ pid, port, startedAt }`, mode `0600`) next to `settings.json`, and
  removes it when the server stops or Biclutch exits (a file left by a
  process that is gone is removed too). The stdio bridge sends the token only
  when that file names a live process and the saved port, and the server on
  that port then proves it knows the token (`POST /mcp-hello`, see "Server
  check" under "MCP server"). A live pid alone is not proof: after a crash
  the number can belong to any process, and another program can take the
  port.
- The stdio bridge connects with `node:net` straight to `127.0.0.1`, never
  through a proxy (`HTTP_PROXY`, `HTTPS_PROXY` and `NODE_USE_ENV_PROXY` are
  ignored), and sends the token only on the connection the server proved
  itself on; it never opens a second one for it.
- The stdio bridge never guesses a port either (see `docs/assistant.md`,
  which also has its replies when the check fails).

## Access model

An agent can act only on a tab that is accessible:

- **shared**: the person clicked the two-rings button ("Hand this tab to your agent") on it, or
- **agent**: an agent opened it with `open_tab` (or `bring_to_front` moved a
  background tab into it), or a page opened it while an agent was acting on
  one of its tabs (see "New tabs" below).

Access belongs to the agents together, not to one of them: they all use the
same token, and the bridge does not record which agent opened a tab, so every
connected agent (the built-in assistant included) can use every accessible
tab. `list_tabs` (`formatTabs` in `format.js`) words the labels as
`shared = handed to you by the person, agent = opened by an agent, you or
another`, and marks background tabs `(agent, background)`.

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

A page opens a tab (a `target=_blank` link, `window.open`) only with a press
behind it (`src/main/tabs.js`): the person's mouse button, key or tap in that
tab within the last 5 s (one tab per press; Escape, a held-down key, a
modifier or lock key alone, F keys, media keys and keys pressed with
Control, Alt or Meta, Enter apart, do not count, and the press is dropped
when the person switches tabs), a site the person allowed pop-ups from, or
an agent acting on the tab (at most 2 tabs per 5 s). Any other is blocked,
and the page menu can open it.

A tab a page opens while an agent is acting on the opener belongs to the
agents: it opens in the background, behind the person's current tab, with
access `agent`, if its URL is allowed. Acting (`isAgentActing`) means within
5 s of the agent's last action on the tab, of input reaching the page while
the agent acted on it (its own click or key, which Chromium lets the page
open a tab on), or of the end of a call that acted on it. `click` names
these tabs in its result. Tabs a page opens at other times are the
person's; from a tab an agent holds they still open behind the person's
current tab, never in front with keyboard focus, and a download in them is
asked about (see "Downloads").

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
  - masked with CSS (`-webkit-text-security`), from the style attribute or a
    stylesheet (an engine whose computed style leaves the property out, such
    as Obscura, has the page's style rules read instead);
  - a text field, text area, list, rich-text box (`contenteditable`) or ARIA
    text field (`role=textbox`, `searchbox`, `spinbutton`, `combobox`) whose
    name, id, label or placeholder suggests a card number, CVC, expiry,
    one-time or verification code, password or PIN;
  - one box of a segmented code (inputs with `maxlength=1`, read from the
    attribute where an engine has no `maxLength` property: four or more side
    by side, or next to a sensitive one).

  `policy.isSensitiveField` is the one rule for all of this. A field found
  sensitive stays sensitive for the life of the document.
- Snapshots show sensitive values as `value=[hidden]`. The page text in
  snapshots, `read_page` and `wait_for` leaves out what sensitive text areas,
  rich-text boxes and ARIA text fields hold, and their `aria-valuetext` and
  `aria-valuenow` (Chromium leaves a text area's text out itself, but shows a
  `<div role=spinbutton>`'s text; Obscura's `innerText` includes them all),
  and `find` never matches text inside a sensitive field, nor through an
  element around it. Obscura has no `isContentEditable`: there the
  `contenteditable` attribute (the element's own or the nearest one above it)
  says what is a rich-text box.
- `type` refuses sensitive fields with
  `Password and payment fields are for the person. Ask them to fill it in.`
  It also types nothing when the focus moves into a frame from another site,
  which cannot be checked.
- Screenshots black out sensitive fields and frames from other sites, and say
  how many were blacked out, inside closed shadow roots too (see "Closed
  shadow roots"); without the DevTools connection no screenshot of a
  Chromium tab is taken, as those cannot be looked into (a background-engine
  tab is drawn and masked by the engine, see "Background tabs"). A Chromium
  tab behind the active one is refused with a reason (Chromium cannot
  capture it without bringing it to the front); the agent is told to use
  `snapshot` or `read_page`, or ask the person to switch to the tab.
- The same rules hold inside frames, each judged by its own page (see
  "Frames"): a frame from a blocked site is left out of snapshots and `find`,
  its address and dialogs are not shown, and nothing in it can be used;
  sensitive fields in any frame are `[hidden]` and refused.
- `fill_form` refuses the whole form when any field is sensitive, before
  typing anything. `press_key` never types characters (that is `type`'s job,
  with its refusals) and never pastes the person's clipboard. In a Chromium
  tab (background tabs differ, see "Background tabs"), while the focus is in
  a sensitive field, or the page's selection takes one in, it presses only
  Tab, Shift+Tab, Escape and Enter: copy and cut (`Control+C`, `Control+X`,
  `Meta+C`, `Meta+X`, with any other modifier, and `Shift+Delete`; `Insert`
  is no key `press_key` takes, so `Control+Insert` and `Shift+Insert` are
  never pressed) are refused as copying, and every other key (`Control+A`
  and `Shift`+arrows, which fill the system's selection; Space, Backspace,
  Delete, which change the field) as something for the person. A selection
  takes a field in when any of its ranges reaches the field, or the host of
  a shadow root it is in (Chromium copies what text fields and shadow roots,
  closed ones too, hold along with the page's text): a whole-page
  `Control+A` followed by `Control+C` would otherwise copy the card number.
  Text selected inside a shadow root may show to the page only as a
  collapsed selection at its host (of type `Range`); then every such field
  around it counts as taken in. `Control+A` itself is refused where it would
  select such a field: with the focus outside a text field (on a link, a
  button, a checkbox), it selects the whole page (or the rich-text box the
  focus is in). Closed shadow roots are looked into through the DevTools
  connection; without it, a copy, cut or `Control+A` that might take one in is
  refused.
- `drag` never starts on a sensitive field (by ref or by point), nor while
  the selection takes one in: dropped into a plain field, the value would
  show in the next snapshot. It never ends on one either: a drop target that
  is a sensitive field (by ref or by point) is refused in tools.js before
  asking, and what is at the drop point is looked at again just before
  `dragEnter` and again after `dragOver`, before the drop; a field that turned
  into a password field there in the meantime cancels the drag
  (`dragCancel`).
- `upload_file` always asks the person, whatever "Ask before risky actions"
  says, and never takes keys, credentials, tokens, keyrings, password
  databases, wallets, `.env` files, other browsers' and mail apps' profiles or
  Biclutch's own profile (see "Uploads").
- A `prompt()` asking for a password, code or card number is the person's to
  answer.
- There is no JavaScript-evaluation tool.

## MCP server (`src/main/agent/mcp-server.js`)

Plain Node (`http`), no Electron imports, unit-testable.

```js
class McpServer {
  constructor({ host = '127.0.0.1', port, getToken, tools, serverInfo, instructions, onCall,
                callTimeoutMs = 60000, requestTimeoutMs = 10000, idleTimeoutMs = 2000 })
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
3. Only `/mcp` and `/mcp-hello` are served (any other path: `404`), and only `POST` (`405` with `Allow: POST`). `/mcp-hello` needs no token and is answered here (see "Server check" below).
4. `Authorization: Bearer <token>` must match `getToken()`, compared in constant time. Otherwise `401` with `WWW-Authenticate: Bearer`. An empty configured token always fails.
5. The body must be at most 1 MiB (otherwise `413`) and parse as a JSON object (otherwise a JSON-RPC parse error `-32700`, HTTP 400). Arrays (batches) get `-32600`.
6. When the `MCP-Protocol-Version` header is present and not in the supported list: `400`.

A request turned away in steps 1 to 4, or by the server check, gets its reply
with `Connection: close`, and the connection is closed; requests pipelined
behind it are dropped.

Limits:

- At most 16 connections at once. A new connection over the cap closes the
  connection that never sent the token and has been quiet longest (by its
  last request or `/mcp-hello` answer, so a bridge that has just been
  answered is not the one closed); when every other connection has sent the
  token, the new one is closed.
- A connection that sends no request within 2 s of connecting gets `408` and
  is closed.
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

### Server check (`POST /mcp-hello`)

For the stdio bridge, before it sends the token (see "Port and token"). It
comes after steps 1 to 3 and never marks the connection as having sent the
token.

- Body: `{"nonce": "<64 lowercase hex characters>"}` (32 random bytes, new
  for every check), at most 256 bytes.
- Reply `200 {"proof": "<64 hex>"}`: HMAC-SHA256 keyed with the token (its
  UTF-8 bytes) over the 32 nonce bytes followed by the ASCII label
  `biclutch-mcp-hello-v1`. It reveals nothing about the token and is good
  only for that nonce. The bridge then sends the token on that same
  connection.
- One answer per connection: a second `/mcp-hello` on it gets `429` with
  `Retry-After: 1`. A body over 256 bytes gets `413`, a missing or malformed
  nonce `400`, and no token set `401` (never a proof made with an empty key).
  Each of these closes the connection.
- There is no limit for the whole server: every local client looks the same
  before it sends the token, so a program without it could use up such a
  budget and lock every bridge out. The connection cap and the timeouts
  under "Limits" bound the cost.

## Bridge (`src/main/agent/bridge.js`)

Owns the server, the port, the token and the access registry. Electron-aware.

```js
class AgentBridge {
  constructor(ctx)                  // ctx: { wm, stores, product, stdioCommand?, defaultSession?, ... }
  async applyMode()                 // start or stop to match settings.mode (calls are serialized)
  status()                          // { mode, running, port, url, error, notice }
  connectionInfo()                  // status() plus the connection details below
  stdioCommand()                    // { command, args } that run the stdio bridge (main decides)
  desktopStatus() / installDesktop() / removeDesktop()   // the Claude Desktop button
  regenerateToken()
  setBlockedHosts(list)
  blockedHosts()
  withCallNotes(tools)              // tools as the MCP server serves them (notes, pop-up timing; see "Tools")
  findTab(tabId)                    // { win, tab } across all windows, or null
  accessOf(tab, win)                // 'shared' | 'agent' | null (applies the never-accessible rules)
  share(tab, win) / takeBack(tab, reason) / toggleShare(win)
  async openTab(url)                // new tab behind the person's, in the focused normal window, access 'agent'
  isAgentActing(tab, win)           // an agent is acting on this tab (see "New tabs")
  adoptPopup(opener, tab, url)      // a tab the page opened while an agent acted becomes the agents'
  popupOpened(opener, tab)          // marks any other tab a held (or marked) tab's page opened, for downloads
  agentCaused(tabId)                // its downloads count as an agent's (see "Downloads")
  openedFrom(tabId, since)          // ids of tabs adopted from tabId since `since` (ms)
  listAccessible()                  // [{ tabId, title, url, access, kind: 'tab' | 'background' }]
  requireTab(tabId)                 // { kind: 'tab', win, tab, wc, signal } or { kind: 'background', handle, signal }; else throws a readable Error
  activity(tabId, text)             // records and shows "Agent: <text>" in the banner
  approval(tabId, text, opts) / requestApproval(tabId, text, opts)   // asks the person (see "Approval prompts")
  async openBackgroundTab(url, { signal })   // a background (Obscura) tab, see "Background tabs"
  async promote(tabId) / async bringToFront(tabId)   // bring_to_front
  async takeOver(win, tabId)        // the person's Take over; never rejects
  stopBackground(tabId)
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
  tabs: { [tabId]: { access: 'shared' | 'agent' | null, busy: boolean, last: string, pending } },
  pending,      // the question showing for this window's tabs (its active tab's first), or null
  background }  // backgroundList(): the background tabs, the same in every window
```

`pending` is `{ id, tabId, text, kind, site, released? }` or null. A tab
with `access: null` is one the agent gave back moments ago (or one a page it
used opened) with a download question still to answer; it gives the agent
nothing.

## Page driver (`src/main/agent/page-driver.js`)

Functions over a tab's `webContents`. Page code runs in isolated world `1777`
(`executeJavaScriptInIsolatedWorld`), so page scripts cannot see or tamper
with it. Input is sent as trusted events with `webContents.sendInputEvent` and
`webContents.insertText`, or through the DevTools protocol where those do not
reach (frames in another process, see below). Every function takes
`{ signal }`; functions that take a ref also take `{ blockedHosts }`, against
which frames are checked.

```js
async snapshot(wc, { maxElements = 300, maxText = 4000, blockedHosts })  // -> { title, url, elements, text, truncated, frames?, framesNote? }
async elementCenter(wc, ref, { noScroll })  // scrolls ref into view; -> { x, y, cx, cy, tag, type, redacted, coveredBy, coverAbove?, css?, frame? } (x, y in DIP, zoom applied)
async click(wc, ref)               // -> { role, name, coveredBy?, via: 'mouse' | 'devtools' | 'dom' }
async typeText(wc, ref, text, { clear = true, submit = false })
async pressKey(wc, key)            // a key name or a combination ("Control+A"), see "Keys"
async selectOption(wc, ref, value) // by value or visible label
async scroll(wc, direction, amount = 1)   // 'up' | 'down', amount in screens
async readText(wc, { maxChars = 20000 })  // -> { title, url, text, truncated }
async waitFor(wc, { text, timeoutMs = 10000 })
async screenshot(wc, { maxWidth = 1280 })  // -> { data: base64 JPEG, width, height, hidden: { fields, frames } }
async settle(wc, ms = 800)          // waits for loading to stop (or ms) after an action
async pointAt(wc, x, y)            // (x, y) in the last screenshot's pixels -> { x, y, css, client, info?, frame? }
async clickAt(wc, point)           // a trusted click at a point from pointAt
async hover(wc, { ref } | { point })
async drag(wc, from, to)           // each { ref } or { point }; -> { from, to, html5 }
async find(wc, text)               // -> { matches: [element], more, framesNote? }
async fileInput(wc, ref)           // -> { multiple, accept, disabled, role, name, origin } or { none: true }
async setFiles(wc, ref, paths)     // DOM.setFileInputFiles on the file input behind ref
```

It also exports `parseKey`, `keyRefusal`, `dialogNote`, `splitRef`,
`frameVerdict`, `focusedElement(wc, { blockedHosts, selectAll })` (where the
keyboard focus is: `{ info, frame, selection, selectAll?, unchecked?, closed?,
context? }`; `selection` is true when the selection takes in a password or
payment field, `selectAll` when `Control+A` there would, and `unchecked` when
that cannot be told without the protocol; through the
protocol when it is attached, so a loading page is not waited for; see "Keys"
and "Closed shadow roots"),
`keyFocusCheck(wc, key, { blockedHosts })` (the refusal for a key there, or
'', looking only when the page has frames or the key is one a password field
does not take), `keyFocusRefusal`, `keyOkInSecret`, `dragRefusal`,
`dropRefusal`, `copyKey`, `selectAllKey`, and `inPage` (the in-page code, for
the background driver).

An error for an action a dialog stopped carries the dialog as `err.dialog`,
and its message leaves out what the dialog says; tools.js words it again with
the blocked sites (`dialogNote`).

`click` moves the pointer onto the element first, waits a moment for what
that sets off (hover menus, banners, layout shifts), and measures the element
again before pressing, so the press goes where the element is then. In a
shown tab it first waits, up to 3 s, until the page has got that mouse move
(a script sent after the move can run before it, and a busy computer delays
it); a page that does not get it in time is not clicked (`did not get the
mouse move in time`). An
element that moved more than 2 px (a banner pushed it down, its `:hover`
style lifts it) has the pointer follow it, up to 3 times; one that keeps
moving is not clicked (`kept moving when the mouse reached it`). `check(now)`,
which tools.js passes, stops the click when a new measurement makes it do
something risky nobody was asked about (a "Delete" control now on top, the
element now reading "Delete account"): `The page changed just before the
click: ...`.

Clicks in a Chromium tab that is not shown (behind the active tab): Chromium
may not deliver a mouse event to it, so the driver checks that the press
reached the element. If it did not, it tries again through the DevTools
protocol, and then falls back to a simulated DOM click (`via: 'dom'`), also
when something on top of the element may have taken the press (background
engine tabs do not click again then). The `click` result then says it was a
simulated click, which a few sites ignore.

A snapshot element is
`{ ref: 'e12', role, name, value?, checked?, disabled?, href?, redacted?, hidden?, frame? }`.
File inputs are listed even when hidden (`hidden: true`, shown as
`(hidden)`): pages often hide them behind a styled button. Refs are stable
within one document and stored in the isolated world. After a navigation they
are invalid: a stale ref fails with `Element e12 is gone; take a new snapshot.`
Elements inside frames have refs like `f2:e5` (see "Frames").

`format.js` turns a snapshot into compact text for the agent:

```
Page: Example Domain
URL: https://example.com/
[e1] link "More information..." -> https://www.iana.org/domains/example
[e2] textbox "Email" value="me@example.com"
[e3] textbox "Password" value=[hidden]
[e4] button "Sign in"
--- frame f1: https://maps.example/embed ---
[f1:e1] button "Zoom in"
--- frame f2: a page agents cannot use (left out) ---
--- text ---
Example Domain This domain is for use in illustrative examples...
--- frame f1 text ---
Map data
```

## DevTools connection (`src/main/agent/cdp-tab.js`)

`webContents.debugger` (the Chrome DevTools protocol, version 1.3), attached
only while an agent may use the tab: the first tool call on a Chromium tab
attaches it, and it detaches when access ends (release, take-back, the tab
leaving its site, a mode change) or the tab closes. It sends `Page.enable`
(for dialog events) and nothing that reads cookies, storage or network
traffic. It never sends `Runtime.enable`, which sites can notice.

When the debugger cannot attach (another debugger holds the tab), every
tool still works on the main frame; frames, dialogs, uploads, drags and
screenshots fail with a message saying so. DevTools opened by the person on the tab does not
get in the way: Chromium lets both connect.

```js
attach(wc, { signal })   // -> CdpTab, attached for the access period `signal`; throws DEVTOOLS_BUSY
peek(wc)                 // the attached CdpTab, or null
class CdpTab {
  send(method, params, sessionId, { signal, timeoutMs })
  dialog                 // { type, message, defaultPrompt, url, frameId } while a JavaScript dialog shows
  handleDialog({ accept, promptText })
  frames()               // [{ key, frameId, parentId, sessionId, url, main }], main frame first
  world(frame) / evaluate(frame, expression, { byValue })   // our isolated world in that frame
  frameOffset(frame, all)                                   // where its viewport starts, in the main frame's CSS px
  mouse(type, x, y) / click(x, y) / key(event) / insertText(text) / setFileInputFiles(objectId, paths, sessionId)
}
```

## Frames

`snapshot`, `find` and every tool that takes a ref work inside frames, from
the same site or another one:

- Frames are found with `Page.getFrameTree`, and frames from another site,
  which Chromium runs in their own process, with `Target.setAutoAttach`
  (`flatten: true`), each in its own protocol session (frames inside those
  too).
- Each frame's page code runs in an isolated world of our own in that frame
  (`Page.createIsolatedWorld`, the same world for the life of the document;
  `Runtime.evaluate` in it): the same snapshot, refs and
  `policy.isSensitiveField` as the main frame, out of the page's reach.
- A frame's elements get refs `f<n>:e<m>`. `f<n>` stays with its frame for the
  life of the tab and is never given to another frame; `e<m>` numbering
  carries on across the frame's documents, as in the main frame.
- Each frame is judged by its own page, with the tab rules: an http(s)
  address checked with `policy.checkAgentUrl` and the blocked sites;
  `about:blank` and `srcdoc` frames take their parent's answer; `blob:` pages
  their creator's origin; anything else (data:, file:, internal pages) is left
  out. A frame inside one agents cannot use is left out too. The check runs
  again at every action on the frame's current page.
- Positions: an element's centre in its frame plus the content box of each
  frame element above it. A frame that is hidden, scaled or rotated cannot be
  used by position.
- The protocol's input goes to that point of the main frame, so whatever is
  on top of the frame there takes it. `elementCenter` for a frame ref hit-tests
  the point from the main frame down (as `click_at` does): when it lands
  outside the frame's document, `coveredBy` names what is there (`button
  "Accept all"`) and `coverAbove` is set. `click` then asks first when what
  is on top has a risky name, as for any covered element (`click “Continue”,
  which may press “Accept all” on top of it`), and says where it may have gone;
  `type` and `fill_form` refuse (their focusing click is never asked about).
  A frame of a blocked site on top, or one that cannot be checked, is refused;
  so is a main-frame element with a blocked site's frame on top of it.
- Keys reach focus wherever it is. When the page has frames, `press_key` first
  walks `document.activeElement` from the main frame down, matching each
  focused frame element to its frame, and refuses any key while the focus is
  in a frame of a blocked site or one it cannot identify (without the
  protocol, any frame from another site): `The keyboard focus is inside a
  frame showing a page agents cannot use, so Backspace was not pressed. Click
  an element on the page outside that frame to move the focus first.`
- Input to elements in frames goes through the protocol
  (`Input.dispatchMouseEvent`, `Input.insertText`, `Input.dispatchKeyEvent`):
  Electron's `sendInputEvent` and `insertText` stop at the main frame's process.
- At most 20 frames are looked into per snapshot; frames with nothing in them
  are not shown.
- Screenshots still black out frames from other sites.

## Closed shadow roots

A page can attach a shadow root in "closed" mode. No JavaScript world can
then reach inside it through the page (`el.shadowRoot` is null), so the
in-page walks, hit tests and focus lookups stop at its host. With the
DevTools connection, page-driver follows such roots through the protocol:

- `hitTest` (`click_at`, `hover` and `drag` by point, the cover check of
  `elementCenter`) and `focusedElement` (`press_key`'s refusals) ask
  `DOM.describeNode` whether the element they stopped at hosts a closed
  root, have the root handed to our isolated world (`DOM.resolveNode`), and
  carry on inside it there (`Runtime.callFunctionOn`), up to 8 roots deep.
  What they find is named and judged as anywhere else: a "Delete account"
  button asks, a frame of a blocked site is refused, a password field takes
  only the keys above. The result carries `closed: true`. Deeper than 8 roots
  counts as a frame that cannot be checked.
- A main-frame element with something on top (`coveredBy`), or whose centre
  is on an element that may host a shadow root (a custom element, `div`,
  `span` and the other hosts), has the point looked at through the protocol,
  so a frame of a blocked site in a closed root refuses, and a risky control
  in a closed root (on top, or inside the element itself, such as a custom
  button whose "Delete account" label is in its closed root) is named in
  `coveredBy` and asked about. A frame ref's own point is looked at the same
  way.
- Enter and Space take the question from the element that really has focus
  (`focusedElement` with `closed: true` carries its form's submit buttons as
  `context`); when that lookup fails, they are asked about as unchecked.
- Screenshots list the main page's closed roots (`DOM.getDocument` with
  `pierce`, then `DOM.disable`) and black out every sensitive field and frame
  in them; a frame of the page's process whose own page has a closed root is
  blacked out whole.

Elements inside closed roots get no refs: snapshots and `find` do not list
them. Without the DevTools connection none of this is possible: hit tests
and focus lookups stop at a closed root's host (screenshots are refused).

## JavaScript dialogs

While a dialog (alert, confirm, `beforeunload`) is showing, the page's
scripts stop, so page calls would hang. With the protocol attached:

- A call that opens one returns at once, and its result (or error) ends with
  `The page is showing a confirm dialog: "Delete it?". Answer it with
  handle_dialog (accept true or false) before doing anything else in this tab.`
- Every later tool on the tab, except `handle_dialog`, `release_tab` and
  `bring_to_front`, fails with that note. `handle_dialog` does not wait in the
  tab's queue behind a call the dialog holds up.
- `handle_dialog` answers with `Page.handleJavaScriptDialog`. Accepting a
  confirm whose message has a risky word, or a `beforeunload` (leaving the
  page), asks the person first. A prompt asking for a password, code or card
  number is refused. A dialog from a frame of a blocked site keeps its message
  (in every tool's result and error, `fill_form`'s part-way errors included),
  and is left to the person.
- Electron shows alert and confirm in a message box of its own, which stays on
  screen after the protocol has answered. Biclutch then emits
  `-cancel-dialogs` on the webContents, the internal event Electron itself
  uses to close its boxes on navigation (lib/browser/api/web-contents.ts),
  only when Electron listens for it.
- `prompt()` throws "prompt() is not supported." in Electron tabs, so no
  prompt is ever left for an agent there; the prompt rules apply where one
  is (background engines).

## Uploads (`upload_file`)

1. Each path must be absolute (`~/` is the home folder). It is resolved with
   `fs.realpath` (symlinks followed) and checked with
   `policy.checkUploadPath(path, { home, profileDir, realpath, linked, stat,
   name })`. Both the path given and the real path are checked, against the
   home and profile folders as configured and as resolved, and each refused
   folder counts as written, as resolved (`realpath`: a `~/.ssh` that is a
   symlink to a dotfiles folder) and through the symlinks directly inside it
   (`linked`: `~/.aws/credentials` linked elsewhere), so a refused file stays
   refused by any name. Refused:
   - `~/.ssh`, `~/.gnupg`, `~/.aws`, `~/.azure`, `~/.config/gcloud`, `~/.kube`,
     `~/.docker`, `~/.oci`, `~/.netrc`, `~/.pgpass`, `~/.git-credentials`,
     `~/.password-store`, `~/.vault-token`, `~/.terraform.d`, `~/.config/rclone`
     and other cloud tools' credentials;
   - developer tokens: `~/.npmrc`, `~/.yarnrc.yml`, `~/.pypirc`, Cargo,
     RubyGems, Maven, Gradle and Composer credentials, `~/.config/gh` (GitHub
     CLI), hub, glab and GitHub Copilot;
   - AI agents and their apps: `~/.claude`, `~/.claude.json` (and its
     `.backup`), Claude's app settings (`~/.config/Claude` and the macOS and
     Windows folders),
     `~/.codex`, `~/.gemini`, `~/.cursor` and Cursor's app settings,
     `~/.codeium`, `~/.continue`, `~/.ollama`, opencode's
     (`~/.local/share/opencode`, `~/.config/opencode`);
   - editors' settings, which may hold MCP servers' API keys (Connect writes
     these files): VS Code's, VS Code Insiders' and VSCodium's `User` folder
     and Zed's settings folder, on Linux, macOS and Windows;
   - keyrings and keychains (`~/.local/share/keyrings`, KWallet,
     `~/Library/Keychains`, `/Library/Keychains`, Windows credential stores),
     and the 1Password and Bitwarden command-line tools' folders;
   - wallets: Bitcoin, Electrum, Ethereum, Monero and Exodus;
   - other browsers' profiles (Chrome, Chromium, Brave, Edge, Firefox,
     Vivaldi, Opera, Yandex, Arc and others) and mail apps' (Thunderbird), on
     Linux (also snap and Flatpak), macOS and Windows, each named as what it
     is in the refusal;
   - Biclutch's own profile folder (`app.getPath('userData')`);
   - any file named `.env` or `.env.*`, and, wherever they are, private SSH
     keys (`id_rsa`, `id_ed25519`...), `.netrc`, `.npmrc`, `.pypirc`,
     `.pgpass`, `.git-credentials`, `.vault-token`, `wallet.dat`, and password
     databases and keychains (`.kdbx`, `.kdb`, `.keychain-db`, `.opvault`...),
     by the real name or the name given;
   - anything that is not an ordinary file, and files over 100 MB;
   - files Biclutch cannot read;
   - on Windows, network and device paths (`\\server\share`, `\\?\`,
     `\\.\`), since one can lead back to this computer's own folders under
     another name; this refuses files on network shares too.
   Windows and macOS paths compare without case. A name inside a refused
   folder that starts with `..` (`~/.ssh/..id_rsa`) is inside it.
2. The ref must be a file input, a `<label>` for one, or an element with one
   file input inside. More than one file needs a `multiple` input.
3. The person is always asked, even with "Ask before risky actions" off
   (`approval(tabId, text, { always: true, kind: 'upload' })`), in one
   question for all files: `upload "/home/me/cv.pdf" (120.4 KB) to
   https://jobs.example`. The site is the frame's for an input in a frame.
   A file in a hidden folder of the home folder, where apps keep settings
   and keys, says so: `"/home/me/.config/app/x.json" (1.0 KB, in a hidden
   settings folder)`.
   Each path is JSON-quoted (on Windows, where names hold no quotes or
   control characters, just quoted), so a double quote or line break in a
   name is shown escaped and cannot close the quotes to read as another file
   or site; the bridge shows bidi marks and other invisible characters as
   escapes too. An allow that comes back as "not asked" counts as no. The
   bridge shows a file question in full or not at all: one longer than
   `APPROVAL_FULL_TEXT_MAX` (4000 characters) is answered `too-long` without
   being shown, and the agent is told to upload fewer files at a time.
4. After the answer the files are checked again (same real path, size, time
   and inode), and so are the input and the site; any change uploads nothing.
5. `DOM.setFileInputFiles` gives the real paths to the input; the page gets
   `input` and `change` events as if the person had picked them. Nothing is
   submitted. A main-frame element is handed from world 1777 to the
   protocol's world with an event whose name is new each time.

## Downloads (`list_downloads`)

`src/main/downloads.js` pauses a download that starts from a tab agents can
use and asks the person (`kind: 'download'`), then resumes or cancels it. Its
records carry `tabId` (the source webContents), `byAgent` and `ts`.
`list_downloads { tabId? }` lists only records with `byAgent: true` (from the
app's download list, `bridge.ctx.dl`) started in this run of Biclutch (`ts`
at or after the process started): after a restart, webContents ids start
again from 1, so an old record would name some other tab. It shows name,
size, state and the saved path ("not saved" for a cancelled or failed
download), newest first, at most 50. Records from before the agents'
current token was made in this run (`bridge.tokenIssuedAt()`, set by every
new token: the first one, the one made when the port moved, and
`regenerateToken()`; 0 for a token saved by an earlier run) are left out
too, so an agent set up again with a new token does not see what the one
before it downloaded. Records do not say which agent caused them, so
otherwise an agent sees every agent's downloads in this run, those of tabs
the person has taken back included; the tool and its result say "downloads
by agents in this run of Biclutch".

Records with `maybeAgent: true` (and `byAgent: false`) are downloads that
may be an agent's (`bridge.agentCaused(tabId)`). They are asked about too,
in that tab's agent bar, but never listed to the agent; the downloads page
marks them "May have come from your agent". They are downloads that started:

- in a tab the agent let go of in the last minute (it released the tab, or
  the tab closed or left the site), since its click may start one once the
  server answers; not when the person took the tab back or over;
- in a tab a page opened from a tab the agent holds, which the agent did not
  get (an address agents may not use, or opened on its own, after the 5 s),
  or in a tab such a tab opened, however deep the chain
  (`bridge.popupOpened`). The mark lasts while the agent holds the tab the
  chain started from, and for a minute after it lets go; each tab's mark
  lasts at least a minute from when it opened. This covers tabs the person
  opens from a tab they shared too, while the agent holds it.

When there is nowhere to ask (the tab has closed, or Biclutch is in Just
browse), such a download is not saved. A download whose frame is gone when
the server answers names no tab; it is judged by the tabs that asked for its
address, and when none is known and an agent could have caused it, it is
not saved: agents mode is on and the agent holds a tab, or a tab is still
marked as above (`bridge.anyAgentCaused()`; a bridge that cannot say counts
as yes).

## Keys

`press_key` takes a key name (`Enter`, `Tab`, `Escape`, `Backspace`,
`Delete`, arrows, `PageUp`, `PageDown`, `Home`, `End`, `Space`, `F1`–`F12`)
or a combination with `Control`, `Shift`, `Alt` and `Meta` (`Control+A`,
`Shift+Tab`, `Meta+Enter`, `Control+Shift+K`). Refused:

- browser-level shortcuts: new, close and reopen tabs and windows, switching
  tabs, quit, the address bar, back and forward (they would skip
  `navigate`'s history checks), reload, zoom, print, the find bar, page
  source, DevTools, full screen, history, downloads and bookmarks, and
  Biclutch's own `Control+Shift+M`; plus anything Biclutch's application menu
  answers to (read from the menu at call time), except the Edit menu's
  editing roles. Electron passes keys a page leaves alone on to the
  application menu, so a synthetic `Control+T` would open a tab;
- paste (`Control+V`, `Meta+V`), which would put the person's clipboard in
  the page. `Insert` is not a key name `press_key` takes, so `Shift+Insert`
  (paste) and `Control+Insert` (copy) are refused as unknown keys;
- letters, digits and symbols without `Control`, `Meta` or `Alt`, which would
  type text: `type` does that, with its refusals.

With the protocol attached, keys go through `Input.dispatchKeyEvent` (they
reach focus in frames from other sites, and the application menu never sees
them); otherwise through `sendInputEvent`. `NumpadEnter` is Enter. Every key
that presses the focused control gets the approval check described for
`press_key`, like a click, the question naming the combination (`press
Control+Enter in “Message body”, which may send it`, `press Control+Space on
“Delete account”`): Enter and Space with any modifiers, since Chromium
presses a focused button or checks a box on the key itself. Alt with a
letter, digit or symbol (Shift may come too; Control+Alt on macOS) presses
the element whose keyboard shortcut (`accesskey`) it is: the page is asked
which elements have it (`submitContextOp`'s `access`), and one with a risky
name asks (`press Alt+Shift+S, the keyboard shortcut of “Publish changes”,
which presses it`); when that cannot be looked up, or the focus is in a frame
from another site, it is asked about as unchecked.

In a Chromium tab, where the focus is decides more refusals, checked just
before the key is sent (`keyFocusCheck`, when the page has frames, and for
every key except Tab, Shift+Tab, Escape and Enter; background tabs do not
check, see "Background tabs"): no key goes into a frame of a blocked site
or one Biclutch cannot identify (see "Frames"; for Enter, Space and access
keys this is checked before the person is asked), while the focus is in a
password or payment field, or the selection takes one in, only those four
keys are pressed, and `Control+A` is refused where it would select one (see
"Never-expose rules").

## By position (`click_at`, `hover`, `drag`)

`x` and `y` are pixels in the tab's last screenshot. The driver keeps that
screenshot's size and the page it showed (address, viewport size, scroll
position, zoom), and refuses a point once any of those changed, or the tab is
no longer in front: take a new screenshot. Pixels become page points through
the viewport width the screenshot showed (and pinch zoom).

- What is at the point is looked up in the page (the nearest interactive
  ancestor of the element there), descending into frames through the
  protocol. `click_at` asks before a risky click, as `click` does, and always
  asks (`kind: 'frame'`) for a point inside a frame it cannot look into; a
  point in a frame of a blocked site is refused.
- `hover` moves the mouse there and leaves it.
- `drag` presses at `from`, moves to `to` in 12 steps and lets go. A drop
  onto a password or payment field is refused (see "Never-expose rules"). Drags are
  intercepted before the press (`Input.setInterceptDrags`), so a page's HTML5
  drag and drop is finished with `Input.dispatchDragEvent` (`dragEnter`,
  `dragOver`, `drop`) instead of the system's drag loop, which would wait for
  the real mouse; drags that follow mouse events get the moves. Interception
  ends whatever happens, and `drag` is refused without the protocol. Dropping
  onto something with a risky name, or onto an element with something risky on
  top of it, asks first. With a point at either end, refs are not scrolled
  (the screenshot would no longer match). A drag that would start on a
  password or payment field, or while the selection takes one in, is
  refused, in tools.js before asking and again in the driver just before the
  press.

## Tools (`src/main/agent/tools.js`)

`createTools(bridge, driver, options)` returns MCP tool definitions. Every
tool except `list_tabs`, `open_tab` and `list_downloads` takes `tabId`
(number) and goes through `bridge.requireTab`. Each call records a short
activity line. Handlers validate their own arguments (including lists,
objects and either-or arguments such as `drag`'s `from`). `options`:
`backgroundDriver`; `profileDir`, `home` and `downloads` stand in for the
app's in tests.

Calls on the same tab run one at a time, in order, across every tool set on
the bridge (the MCP server and the assistant panel share one queue per tab).
Run together, clicks and typing would move focus and scroll under each other.
A queued call that is cancelled never runs. Calls without a `tabId` are not
queued, and neither is `handle_dialog`.

The MCP server serves the tools through `bridge.withCallNotes(tools)`:
`open_tab`, `navigate` and `bring_to_front` results get the notes their
call collected (a background page that seems to block automated browsers, a
sign-in `bring_to_front` did not bring over), and while a call on a Chromium
tab runs, input reaching its page counts as the agent's, so a tab the page
opens on a slow click is still the agents' (`isAgentActing`). The assistant
panel's tools (`panel/host.js`) are wrapped the same way.

Refs are `e12`, or `f2:e5` for an element in a frame, in every tool.

| tool | input | result |
|---|---|---|
| `list_tabs` | `{}` | Accessible tabs (`tabId`, title, url, access). If none, a hint: ask the person to click the two-rings button ("Hand this tab to your agent"), or use `open_tab`. |
| `open_tab` | `{ url, background? }` | `tabId` of a new tab opened by the agent. http(s) only; blocked hosts refused. A redirect to a page agents cannot use fails without echoing its address. |
| `navigate` | `{ tabId, url?, action? }` | `action`: `back`, `forward` or `reload`. Exactly one of `url` / `action`. Back and forward check the history entry they go to first (and go to exactly that entry); one agents cannot use is refused without echoing its address. If any navigate ends up on a page agents cannot use (a redirect, say), it fails without echoing that address either. |
| `snapshot` | `{ tabId }` | Formatted snapshot text, frames included. |
| `click` | `{ tabId, ref }` | `Clicked <role> "<name>"` and the URL afterwards, plus notes: an element on top, a simulated click, and `Opened new tab N in the background (you can use it).` for each tab the page opened. |
| `type` | `{ tabId, ref, text, submit?, clear? }` | Refuses sensitive fields. |
| `press_key` | `{ tabId, key }` | A key or a combination (see "Keys"). |
| `select_option` | `{ tabId, ref, value }` | |
| `scroll` | `{ tabId, direction, amount? }` | |
| `read_page` | `{ tabId, maxChars? }` | Page text. |
| `wait_for` | `{ tabId, text?, timeoutMs? }` | Waits for text to appear, or just waits. Max 30 s. |
| `screenshot` | `{ tabId }` | MCP image content (`image/jpeg`), and a note when something was blacked out. Refused for a visible tab behind the active one in its window (`bring_to_front` first), and without the DevTools connection; a background-engine tab is drawn by the local engine. |
| `release_tab` | `{ tabId }` | The agent gives the tab back to the person. |
| `fill_form` | `{ tabId, fields: [{ ref, value }] }` (1–50) | Text fields, text areas and rich-text boxes (text), date and time fields (ISO text), `<select>` (value or label), checkboxes, switches and radio buttons (`true` / `false`). Every field is looked at first; one sensitive field refuses the whole form. Checkbox states come from a snapshot; checking one with a risky name ("I agree to the terms") asks first. Never submits. A failure part way says what was filled. |
| `upload_file` | `{ tabId, ref, paths }` (1–10) | See "Uploads". Always asks. |
| `click_at` | `{ tabId, x, y }` | See "By position". |
| `hover` | `{ tabId, ref }` or `{ tabId, x, y }` | Moves the mouse there and leaves it. |
| `drag` | `{ tabId, from, to }`, each a ref or `{ x, y }` | See "By position". |
| `find` | `{ tabId, text }` | Refs of visible elements containing the text (case-insensitive), the smallest element holding it or its nearest interactive ancestor, frames included; at most 20. Text inside a password or payment field never matches. Background tabs: the interactive elements of a snapshot. |
| `handle_dialog` | `{ tabId, accept, text? }` | See "JavaScript dialogs". |
| `list_downloads` | `{ tabId? }` | See "Downloads". |
| `bring_to_front` | `{ tabId }` | A background tab becomes a visible tab in the person's focused normal window through `bridge.promote(tabId)` (it keeps agent access, under the new `tabId` it returns), with the site's cookies copied back only while it is on the site it opened on (see "Background tabs"); a visible tab becomes its window's active tab through `bridge.bringToFront(tabId)`. Either way a toast says so, and the page does not get keyboard focus (see "`bring_to_front` and keyboard focus"). A background tab's result says "with its sign-in", or "without its sign-in (it was not brought over)" when `promote` resolves `signIn: false`; the MCP server's tools add the reason (`Note: the sign-in was not brought over: the background tab moved to another site.`). Without those bridge methods: "not available". |

Annotations: `readOnlyHint` on `list_tabs`, `snapshot`, `read_page`,
`wait_for`, `screenshot`, `find` and `list_downloads`. `openWorldHint` on
`navigate` and `open_tab`.

### Approval prompts

Approval questions go through `bridge.approval(tabId, text, { signal,
deadline, always, kind })` (or `requestApproval` with the same options):
`always: true` for uploads and frames that cannot be checked, `kind` one of
`'risky'`, `'upload'`, `'download'`, `'frame'`.

What counts as risky (`riskyWord`) is the name of the control (or of what is
on top of it, a form's submit button, a dialog's message): words that buy,
pay, order, check out, donate, subscribe or unsubscribe, confirm, send,
post, publish, share, reply, delete, remove, deactivate, transfer, withdraw,
book or reserve, sign, accept or agree, in 15 languages: English
(`RISKY_WORDS`), and in `RISKY_WORDS_INTL` and `RISKY_PARTS_INTL` German
(`de`), French (`fr`), Spanish (`es`), Italian (`it`), Portuguese (`pt`),
Dutch (`nl`), Polish (`pl`), Turkish (`tr`), Russian (`ru`), Indonesian
(`id`), Japanese (`ja`), Chinese (`zh`), Korean (`ko`) and Hindi (`hi`).
Names are compared without case and accents ("KONTO LÖSCHEN" is "konto
loschen"; ß, ı and ł are written plainly, and Spanish ñ stays ñ, so "Doña"
is not Italian "dona"). Words in scripts with spaces are matched whole, each
inflected form listed (French "Commandez", "Valider ma commande", German
"Bestellung aufgeben", Turkish "Alışverişi tamamla"); Japanese, Chinese,
Korean and Hindi ones anywhere in the name. For the length limits (a link of
more than 4 words, any other control of more than 10, is a headline, not a
button), about two Chinese, Japanese or Korean characters count as a word,
three in text with kana (a short link such as "アカウントを削除する" asks, a
long headline does not). Phrases that only sign in, sort, list or look
something up ("Sign in", "Order history", "Ordina per prezzo", "注文履歴",
"주문 내역") and plain nouns that name lists ("Meine Bestellungen", "Mis
pedidos") do not ask. "Payment methods" asks,
and so does Turkish "Ödeme yöntemleri" (the Chinese and Korean names are
listed as safe). Other languages are not covered: a control named only in
one of them is not asked about.

### Background tabs

Background tabs (`open_tab` with `background: true`) run in the local
Obscura engine; `src/main/agent/background/README.md` has the details. They
get every tool whose function their driver has. `find` and `fill_form` work
through `snapshot`, `typeText`, `selectOption` and `click`. `upload_file`
(`fileInput`, `setFiles`), `click_at` (`pointAt`, `clickAt`), `hover`,
`drag`, `handle_dialog`, and key combinations and F keys (`combos: true`)
are refused with a message pointing to `bring_to_front`, which moves the tab
into a visible one. What differs from Chromium tabs:

- **Frames.** Obscura does not enforce `X-Frame-Options` or
  `frame-ancestors`, so a page there can frame sites that refuse to be
  framed, blocked sites included, and the engine sends a press into whatever
  child frame is at the point. What a frame shows cannot be checked there.
  So an element the page says has a frame on top (`coveredBy` naming an
  `iframe`, `frame`, `object` or `embed`) is refused for `click`, `type` and
  `fill_form`, with the advice to use `bring_to_front`. A real mouse press
  is sent only when the engine reports no child frame (`Page.getFrameTree`),
  asked after the mouse moves there and again together with the press; a
  frame that turns up with the press stops the click before the button is
  released.
- **Simulated clicks.** A page with any frame gets `element.click()` on the
  element instead of a press (`via: 'dom'`), and `type` focuses the field
  without a click. A press the engine's hit test sent past the element is
  followed by `element.click()` too, but not when something was on top of
  the element: the press went there, and a second click would be a second
  action. The `click` result then says "the page has embedded frames, or the
  engine's mouse click did not reach the element, so this was a simulated
  click".
- **Keys.** Single keys only. `press_key` does not look at where the focus
  is, so Space, Backspace, Delete and the arrows reach a password or payment
  field that has focus; the person's own values are never in the engine (it
  has no autofill, and `type` refuses those fields). Enter and Space still
  ask first.
- **The page's own code** runs in the same world as Biclutch's in-page code
  (Obscura's isolated worlds share the page's globals), so snapshots and refs
  are only as trustworthy as the page. The tab's address comes from the
  engine (navigation events and `Target.getTargetInfo`); the page's own
  `location.href` can only block the tab or move it within its own origin.
- **Engine gaps the rules make up for** (see "Never-expose rules"): Obscura
  has no `maxLength` property (segmented code boxes are found by the
  attribute), its computed style leaves `-webkit-text-security` out (the
  page's style rules are read), its `innerText` includes what text areas
  hold (left out of the page text), and it has no `isContentEditable` (the
  attribute is read).
- **Screenshots** are drawn by the engine, with sensitive fields and frames
  painted black on the pixels before the JPEG is made. No DevTools
  connection is involved, and a background tab is never "behind the active
  one".
- **Sign-in in.** Opening a background tab copies, from Biclutch's default
  session (never a private window's), the person's cookies for that one site
  (its registrable domain), and that origin's `localStorage` when a tab
  agents can use shows that origin, into a new engine context of its own.
  Partitioned (CHIPS) cookies are never copied: only cookies the DevTools
  protocol (`Storage.getCookies`, read through a Biclutch window's toolbar
  page) lists without a partition key are. When that cannot be read,
  nothing is copied and the tab does not open (`The sign-in could not be
  copied: ...`).
- **Sign-in out.** `bring_to_front` and the person's Take over open a
  visible tab at the address the engine reports, and copy the engine's
  cookies back into Biclutch's default session only while that address is
  still on the site the tab opened on; a tab that went to another site (by
  the agent or the page) brings nothing back, and a toast says so. Only that
  site's cookies come back, expired ones are dropped, none are removed, a
  session cookie never replaces a lasting cookie the person has, and the
  person's partitioned cookies are not taken as theirs; when partitions
  cannot be read, nothing is copied. Take over stops the agent's calls on
  the tab first, before anything is waited for.
- **Engine.** A local child process on `127.0.0.1` with a fresh token each
  start. An engine without `--ready-file` (Obscura before v0.2.4) is refused
  (`This Obscura engine is too old for background mode`): it is never given
  a port, so the token never goes to a port another program may hold.

### `bring_to_front` and keyboard focus

`bring_to_front` never gives the page keyboard focus, so what the person
types never lands in a page an agent reads because the agent asked
(`bridge._keepKeysOut`; the background README's "Take over and bring to
front" has the details):

- The tab is shown without focusing its page or raising the window
  (`activate(id, { focus: false })`), what the agent had focused in it is
  blurred, and a toast says to click the page to type in it.
- Chromium still moves focus into a shown tab by itself, for one when a page
  of it commits, however late the site answers. Each time, focus the
  assistant panel had goes back to it, and any other focus in that window
  (the page, the address bar) goes to a spot in the toolbar that acts on no
  key.
- No timer ends this. It ends when the person clicks in the page while no
  agent is acting on it (that click focuses the page), when the tab closes,
  when the agents' access to it ends, or once another tab is shown in its
  place.
- A page in front that closes itself, when the next tab is one an agent
  holds, gets the same for that tab, with a toast.
- The person's own Take over gives the tab focus, as any tab they open.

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
  app's command changes it), with its permission bits; for a config that is a
  link, the backup goes next to the file the link points to (`<target>.bak`),
  nothing beside the link. A `biclutch` entry holding a credential (headers,
  `http_headers`, a bearer token, or `Bearer ...` in any string, such as a
  wrapper's `--header` argument) is left out of the backup, so a token that
  Connect or Disconnect takes out of the file is not kept there; a Codex
  entry that cannot be cut out that way makes Connect and Disconnect refuse,
  writing nothing. When Biclutch edits the file itself, it writes it
  atomically and every other entry, key, comment and byte stays as it was;
  files with comments (JSONC) are edited in place, and an edit that would lose
  comments is refused. An app's own command writes the file its own way:
  `code --add-mcp`, for one, reformats `mcp.json` (tabs, `"type": "stdio"`
  filled in on other servers, `"inputs": []` added), so it is used only for a
  file without comments, and `.bak` keeps the original (less a credential
  entry, as above).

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

- The background driver's own `fileInput`, `setFiles`, `pointAt`, `clickAt`,
  `hover`, `drag` and key combinations, so background tabs need no
  `bring_to_front` for them.
