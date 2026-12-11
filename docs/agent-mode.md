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
- While the MCP server listens, Biclutch writes `agent-server.json`
  (`{ pid, port, startedAt }`, mode `0600`) next to `settings.json`, and
  removes it when the server stops or Biclutch exits (a file left by a
  process that is gone is removed too). The stdio bridge sends the token only
  when that file names a live process and the saved port, so a port left in
  the settings after a crash never gets it.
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
- The same rules hold inside frames, each judged by its own page (see
  "Frames"): a frame from a blocked site is left out of snapshots and `find`,
  its address and dialogs are not shown, and nothing in it can be used;
  sensitive fields in any frame are `[hidden]` and refused.
- `fill_form` refuses the whole form when any field is sensitive, before
  typing anything. `press_key` never types characters (that is `type`'s job,
  with its refusals), never pastes the person's clipboard, and never copies or
  cuts (`Control+C`, `Control+X`, `Meta+C`, `Meta+X`) while the focus or a
  selection is in a sensitive field.
- `drag` never starts on a sensitive field (by ref or by point), nor while
  text in one is selected: dropped into a plain field, the value would show
  in the next snapshot.
- `upload_file` always asks the person, whatever "Ask before risky actions"
  says, and never takes keys, credentials, keyrings, `.env` files, other
  browsers' profiles or Biclutch's own profile (see "Uploads").
- A `prompt()` asking for a password, code or card number is the person's to
  answer.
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
`frameVerdict`, `focusedElement(wc, { blockedHosts })` (where the keyboard
focus is: `{ info, frame, selection }`, through the protocol when it is
attached, so a loading page is not waited for; see "Keys"),
`keyFocusCheck(wc, key, { blockedHosts })` (the refusal for a key there, or
'', looking only when the page has frames or the key copies), `keyFocusRefusal`,
`dragRefusal`, `copyKey`, and `inPage` (the in-page code, for the background
driver).

An error for an action a dialog stopped carries the dialog as `err.dialog`,
and its message leaves out what the dialog says; tools.js words it again with
the blocked sites (`dialogNote`).

Clicks in a background tab: Chromium may not deliver a mouse event to a tab
that is not shown, so the driver checks that the press reached the element.
If it did not, it tries again through the DevTools protocol, and then falls
back to a simulated DOM click (`via: 'dom'`). The `click` result then says it
was a simulated click, which a few sites ignore.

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
tool still works on the main frame; frames, dialogs, uploads and drags fail
with a message saying so. DevTools opened by the person on the tab does not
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
     `~/.docker`, `~/.netrc`, `~/.pgpass`, `~/.git-credentials`, `~/.password-store`;
   - keyrings and keychains (`~/.local/share/keyrings`, KWallet,
     `~/Library/Keychains`, `/Library/Keychains`, Windows credential stores);
   - other browsers' profiles: Chrome, Chromium, Brave, Edge, Firefox,
     Vivaldi and Opera on Linux (also snap and Flatpak), macOS and Windows;
   - Biclutch's own profile folder (`app.getPath('userData')`);
   - any file named `.env` or `.env.*` (by its real name or the name given);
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
records carry `tabId` (the source webContents) and `byAgent`.
`list_downloads { tabId? }` lists only records with `byAgent: true` (from the
app's download list, `bridge.ctx.dl`): name, size, state and the saved path,
newest first, at most 50.

Records with `maybeAgent: true` are downloads that started within a minute
after the agent let go of a tab, or in a popup opened from a page the agent
was using. They are asked about too, but never listed to the agent; the
downloads page marks them "May have come from your agent".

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
- paste (`Control+V`, `Meta+V`, `Shift+Insert`), which would put the person's
  clipboard in the page;
- letters, digits and symbols without `Control`, `Meta` or `Alt`, which would
  type text: `type` does that, with its refusals.

With the protocol attached, keys go through `Input.dispatchKeyEvent` (they
reach focus in frames from other sites, and the application menu never sees
them); otherwise through `sendInputEvent`. Enter with any modifier, and
Space, get the approval check described for `press_key`, the question naming
the combination (`press Control+Enter in “Message body”, which may send it`).

Where the focus is decides two more refusals, checked just before the key is
sent (`keyFocusCheck`, when the page has frames, and for copy and cut): no
key goes into a frame of a blocked site or one Biclutch cannot identify (see
"Frames"; for Enter and Space this is checked before the person is asked),
and `Control+C`, `Control+X` (`Meta` on macOS) are refused while the focus
or a selection is in a password or payment field.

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
- `drag` presses at `from`, moves to `to` in 12 steps and lets go. Drags are
  intercepted before the press (`Input.setInterceptDrags`), so a page's HTML5
  drag and drop is finished with `Input.dispatchDragEvent` (`dragEnter`,
  `dragOver`, `drop`) instead of the system's drag loop, which would wait for
  the real mouse; drags that follow mouse events get the moves. Interception
  ends whatever happens, and `drag` is refused without the protocol. Dropping
  onto something with a risky name, or onto an element with something risky on
  top of it, asks first. With a point at either end, refs are not scrolled
  (the screenshot would no longer match). A drag that would start on a
  password or payment field, or while text in one is selected, is refused,
  in tools.js before asking and again in the driver just before the press.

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
| `screenshot` | `{ tabId }` | MCP image content (`image/jpeg`), and a note when something was blacked out. Refused for a visible tab behind the active one in its window (`bring_to_front` first); a background-engine tab is drawn by the local engine. |
| `release_tab` | `{ tabId }` | The agent gives the tab back to the person. |
| `fill_form` | `{ tabId, fields: [{ ref, value }] }` (1–50) | Text fields, text areas and rich-text boxes (text), date and time fields (ISO text), `<select>` (value or label), checkboxes, switches and radio buttons (`true` / `false`). Every field is looked at first; one sensitive field refuses the whole form. Checkbox states come from a snapshot; checking one with a risky name ("I agree to the terms") asks first. Never submits. A failure part way says what was filled. |
| `upload_file` | `{ tabId, ref, paths }` (1–10) | See "Uploads". Always asks. |
| `click_at` | `{ tabId, x, y }` | See "By position". |
| `hover` | `{ tabId, ref }` or `{ tabId, x, y }` | Moves the mouse there and leaves it. |
| `drag` | `{ tabId, from, to }`, each a ref or `{ x, y }` | See "By position". |
| `find` | `{ tabId, text }` | Refs of visible elements containing the text (case-insensitive), the smallest element holding it or its nearest interactive ancestor, frames included; at most 20. Background tabs: the interactive elements of a snapshot. |
| `handle_dialog` | `{ tabId, accept, text? }` | See "JavaScript dialogs". |
| `list_downloads` | `{ tabId? }` | See "Downloads". |
| `bring_to_front` | `{ tabId }` | A background tab becomes a visible tab in the person's window through `bridge.promote(tabId)` (it keeps agent access, under the new `tabId` it returns); a visible tab becomes its window's active tab through `bridge.bringToFront(tabId)`, which shows a toast. Without those bridge methods: "not available". |

Annotations: `readOnlyHint` on `list_tabs`, `snapshot`, `read_page`,
`wait_for`, `screenshot`, `find` and `list_downloads`. `openWorldHint` on
`navigate` and `open_tab`.

Approval questions go through `bridge.approval(tabId, text, { signal,
deadline, always, kind })` (or `requestApproval` with the same options):
`always: true` for uploads and frames that cannot be checked, `kind` one of
`'risky'`, `'upload'`, `'download'`, `'frame'`.

### Background tabs

Background tabs (Obscura) get every tool whose function their driver has.
`find` and `fill_form` work through `snapshot`, `typeText`, `selectOption`
and `click`. `upload_file` (`fileInput`, `setFiles`), `click_at`
(`pointAt`, `clickAt`), `hover`, `drag`, `handle_dialog` and key
combinations (`combos: true`) are refused with a message pointing to
`bring_to_front`, which moves the tab into a visible one with its sign-in.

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

- The background driver's own `fileInput`, `setFiles`, `pointAt`, `clickAt`,
  `hover`, `drag` and key combinations, so background tabs need no
  `bring_to_front` for them.
