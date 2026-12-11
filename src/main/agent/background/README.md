# Background mode

Background mode lets an agent work on a site without touching the person's
visible tabs. The page runs in Obscura (the separate `dhiva-labs/obscura`
repository), a lightweight headless browser engine written in Rust that
speaks the Chrome DevTools Protocol (CDP). The
person's signed-in session for that one site is copied into it, locally.

Status: done and wired in (`bridge.js`, `tools.js`, the chrome and
`biclutch://activity`), tested by `test/background-session.test.js`,
`test/background-obscura.test.js` (the real engine), `test/background-routing.test.js`,
`test/bridge-v2.test.js` and the smoke runs. The integration plan at the end
of this file is kept as the design record.

## Files

| file | what it does |
|---|---|
| `obscura-process.js` | Starts and stops `obscura serve` as a child process (`ObscuraProcess`). |
| `cdp.js` | A small CDP client over Node's built-in `WebSocket` (`CdpConnection`). |
| `session-transfer.js` | Reads the person's session for one site from Electron and puts it into an engine tab (`collectSession`, `applySession`); for Take over, copies that site's cookies back (`electronCookiesFor`, `copyCookiesBack`). |
| `background-driver.js` | `createBackgroundDriver()`: the same functions as `page-driver.js`, for background tabs. |

None of them import Electron at the top level. Electron objects (the session
and the person's `webContents`) are passed in, so everything runs under
`node --test`.

## How it works

1. `driver.openTab({ url, sessionFrom: { session, url, webContents } })` checks
   `url` with `policy.checkAgentUrl` and the blocked-sites list.
2. `collectSession` reads, from the person's Electron session:
   - the cookies `session.cookies.get({ url })` returns, plus every cookie of
     the URL's registrable domain and its subdomains (so a sign-in hop within
     the site, such as `accounts.example.com`, still works). The domain is
     found with `tldts-experimental`, counting private suffixes, so
     `alice.github.io` never picks up `bob.github.io`'s cookies. A host with
     no registrable domain of its own (an IP, `localhost`, or a public or
     private suffix itself, such as `github.io`, `vercel.app` or `co.uk`) gets
     only cookies of exactly that host, never its subdomains', which are other
     people's sites. Expired cookies are dropped; at most 500 are copied.
   - that exact origin's `localStorage`, only when `webContents` (the person's
     tab) is showing the same origin and is not loading. It is read in the
     isolated world 1777 and capped at 2 MB (2M UTF-16 code units of keys and
     values). Electron holds that call until a loading tab stops loading, so
     a loading tab is skipped, and a tab that does not answer within 3 s is
     skipped too (`localStorage: null`). `openTab`'s abort signal stops the
     read at once.
3. The engine is started if it is not running. The driver creates a new
   Obscura browser context for the tab (its own cookie jar and storage), then
   a page in it. Obscura's `Target.createTarget` already attaches a flattened
   session to the page (`<targetId>-session`, announced with
   `Target.attachedToTarget`); the driver uses that one session for the tab
   and never calls `Target.attachToTarget`. Obscura sends a page's frame,
   lifecycle and loading events to only one of its sessions (whichever its
   session map lists first), so a second session would miss the navigations
   the page makes itself. If the automatic session is missing, the driver
   attaches one of its own.
4. `applySession` puts the cookies in with `Network.setCookies`, mapping
   Electron's fields to CDP's: host-only cookies are given by `url` (no
   `domain`), domain cookies keep their leading dot; `secure`, `httpOnly`,
   `sameSite` (`strict`/`lax`/`no_restriction` to `Strict`/`Lax`/`None`,
   `unspecified` left out) and `expirationDate` (left out for session
   cookies) carry over. `localStorage` goes in with
   `Page.addScriptToEvaluateOnNewDocument`: a script that writes the items only
   when `location.origin` is exactly the copied origin. The driver removes the
   script once the first document of that origin has loaded, so a later
   sign-out that clears storage is not undone.
5. The page is loaded with `Page.navigate`. Every main-frame navigation is
   checked with `policy.checkAgentUrl`, including the ones the page makes
   itself (a link, a form, a script): `Page.frameNavigated` and the lifecycle
   events are matched by the main frame's id (Obscura's frame id is the
   target id) whatever session they arrive on, the browser-level
   `Target.targetInfoChanged` (sent for every navigation, with the new URL) is
   checked too, and every page call also returns the document's
   `location.href`, which is checked before its result is used. A tab that
   reaches a page agents may not use refuses every later call; the action
   that took it there (a click, a key) reports it.

All tools then work as in `page-driver.js`, with the same names and result
shapes, taking a `BackgroundTab` instead of a `webContents`:
`snapshot`, `elementCenter`, `click`, `typeText`, `pressKey`, `selectOption`,
`scroll`, `readText`, `waitFor`, `screenshot`, `settle`. Background tabs also
need `navigate(tab, { url })` / `navigate(tab, { action: 'back' | 'forward' |
'reload' })`, because tools.js navigates Chromium tabs through the
`webContents` itself. `closeTab(tab)` closes the page and disposes of its
browser context. `shutdown()` closes everything and stops the engine.

### Same rules as Chromium tabs

- The in-page code is `page-driver.js`'s own: the same snapshot, the same
  element refs (numbering carries on across documents, so an old ref never
  names an element on a new page), and `policy.isSensitiveField` embedded from
  source. `page-driver.js` does not export that code yet, so
  `background-driver.js` compiles `page-driver.js` once more from its source
  with an extra export line (see "Changes needed elsewhere").
- Sensitive values show as `redacted`, `typeText` refuses sensitive fields
  with `policy.SENSITIVE_FIELD_MESSAGE` (checked on the element and again on
  what actually has focus), and `selectOption` refuses payment selects.
- Screenshots: Obscura's render build captures PNG. The driver measures the
  sensitive fields and the frames it cannot look into before and after the
  capture (retrying while they move, as `page-driver.js` does), decodes the
  PNG, paints those regions opaque black on the real pixels with
  `page-driver.js`'s `paintMasks`, and encodes a baseline JPEG (quality 75).
  The decoder and encoder are plain JavaScript, no dependencies. If the PNG
  cannot be decoded, or the page is too large to check, no screenshot is
  returned. A background tab is never "hidden", so the Chromium refusal for
  tabs behind the active one does not apply. Only Obscura's "requires a build
  with the render feature" error is reported as an engine without
  rendering; a page with nothing rendered yet is reported as an empty
  screenshot to try again. `captureImage(tab)` returns the masked bitmap
  before JPEG encoding; the tests use it to check the masked pixels.
- Input is trusted CDP input: `Input.dispatchMouseEvent`, `Input.insertText`
  and `Input.dispatchKeyEvent`. If the engine's hit test misses the element (the
  press never reaches it), the click falls back to `element.click()`, as
  `page-driver.js` does for hidden tabs.
- Abort signals are honoured by every call, `openTab`'s reading of the
  person's tab included.
- Blocked sites come from `getBlockedHosts()`, checked before every
  navigation and after every main-frame navigation.

### Main world, not an isolated world

Obscura's `Page.createIsolatedWorld` returns an execution context id, but that
context shares the page's global object: Obscura's worlds are logical (they
label object handles), not separate JavaScript realms. So the in-page code
runs in the page's main world, and the page's own scripts (third-party
scripts included) can see and change everything it does.

Its state (the element refs, the set of fields found sensitive, the click
probe) lives on the page's global object under a random name chosen per
driver (`__bc<16 hex>`). The name only keeps drivers apart; it is not
hidden. The driver defines it as a non-enumerable, non-configurable property
with a fixed shape (the ref map and the sensitive-field set cannot be
swapped out), so it does not show in `Object.keys(window)` and a careless
script does not clobber it. But any script can still find it with
`Object.getOwnPropertyNames(window)`, change the entries of the ref map (so
that a ref the agent took from a snapshot, say `e12` "Search", now names
another element, say "Delete"), remove fields from the sensitive set, patch
the built-ins and DOM prototypes the in-page code uses, and tell that an
agent is driving it.

So in background tabs, snapshots and ref-based actions are only as
trustworthy as the page's own scripts. That is no weaker than what a page
can already do to itself (it can relabel its own "Delete" button "Search"
without touching the driver), which is why the driver does not try to
re-check an element's role and name on Node's side before a click: the page
controls those too.

What a hostile page cannot do: it can only lie about itself. The person's
passwords and card numbers are never in the engine (there is no autofill and
no password manager in it, and the agent cannot type into fields found
sensitive), the agent has no JavaScript tool, cookies never come back out of the engine, and the URL
checks above run on the Node side. A page that hides its own password field
from the redaction only exposes a value it already had.

## Where everything stays

- The engine is a local child process: `obscura serve --host 127.0.0.1
  --port 0 --ready-file <tmp>/ready.json --quiet`. The OS picks the port;
  Obscura writes the bound address to the ready file (in a fresh 0700 temp
  directory, removed as soon as the port has been read) after V8 has started.
- A fresh 64-hex `OBSCURA_CDP_TOKEN` is generated per start. Obscura checks it
  as `Authorization: Bearer <token>`, in constant time, on the discovery
  endpoints and on the WebSocket upgrade; it also refuses requests whose
  `Host` header does not match the loopback bind, and browser `Origin`s other
  than its own. The token travels only in that header (undici's `WebSocket`
  accepts `headers` and sends no `Origin`), never in a URL or a log.
- The readiness check (`GET /json/version` with the token) confirms that the
  process on the port is ours.
- Inherited `OBSCURA_*` environment variables are removed before the engine
  starts, so a stray `OBSCURA_CDP_ALLOWED_ORIGINS=*`, proxy or storage setting
  cannot change it. `OBSCURA_TIMEZONE` is set to this computer's time zone
  (Obscura otherwise reports Europe/Berlin).
- No `--storage-dir`: the profile is ephemeral. Copied cookies and storage
  live in the engine's memory only, in a browser context per tab, and are
  dropped when the tab closes. No `--stealth`.
- Private-network fetches stay blocked (Obscura's SSRF guard), so a page in
  the engine cannot reach `localhost` or the LAN. `allowPrivateNetwork: true`
  is for tests only.
- The engine stops when the last background tab closes, on `shutdown()`, and
  when Biclutch exits (a `process.on('exit')` hook kills any engine still
  running). If Biclutch itself is killed with SIGKILL or crashes, Node gets no
  chance to run that hook and the engine is left running until it is killed;
  there is no portable parent-death signal in Node.
- Nothing logs cookie values or page output. The engine's stderr is kept
  (last 8 KB, in memory) only to explain a failed start.

## Take over and bring to front

`bridge.takeOver(win, tabId)` (the agent bar, the "N in background" menu,
`biclutch://activity`) and `bridge.promote(tabId)` (the `bring_to_front`
tool) turn a background tab into a visible tab:

1. Take over stops the agent's calls on the background tab first (they fail
   with "The person took over this background tab"); promote stops them at
   the end, with an error naming the new tabId.
2. `driver.getCookies(tab)` reads the tab's jar with `Network.getCookies` on
   its own session. Obscura returns its whole browser-context jar and ignores
   the `urls` filter, so the jar also holds cookies other sites set while the
   page was open (checked on the real engine). `copyCookiesBack` keeps only
   cookies of the tab's registrable domain (`siteScope`, the same rule as the
   copy in; a host without one, such as an IP or `github.io`, gets exactly its
   own host's), drops expired ones, and sets them in Biclutch's default
   session, never a private window's. Cookies are added or updated, never
   removed: a sign-out in the engine does not sign the person out.
3. Obscura's `Network.getCookies` does not say whether a cookie is host-only
   (its jar stores domains without the leading dot and the CDP reply has no
   `hostOnly`). Guessing wide would put cookies in the person's real profile
   that every subdomain of the site then gets (a host-only session cookie
   the apex set during a redirect would reach user-content subdomains), so a
   cookie becomes a domain cookie only on evidence: the engine says so
   (`hostOnly: false`, or a leading dot, for an engine that reports scope);
   the person already has that cookie (same name, domain and path), which
   keeps its scope; or the person has a domain cookie of that name on that
   domain with another path. Every other cookie comes back host-only on its
   own domain. The cost: a domain cookie with a new name set only in the
   background (a sign-in on `accounts.example.com` for `example.com`) reaches
   `example.com` itself after take-over but not `www.example.com`, so the
   person may have to sign in again there. Obscura reporting `hostOnly` in
   `Network.getCookies` would remove the guess (`electronCookiesFor` already
   uses it). An engine `sameSite` of `Lax` on a cookie the person has as
   `unspecified` stays `unspecified`.
4. A visible tab opens at the background tab's address in `win` (a normal
   window; from a private window, the focused normal one) and is shown; take
   over leaves it the person's, promote grants it access `agent`. The
   background page closes. If the cookies cannot be read, the tab still
   opens and a toast says the sign-in could not be brought over.

`takeOver` never rejects: it resolves `{ ok: true, tabId }` or
`{ ok: false, error }` after a toast. On a visible tab it ends the agent's
access, shows the tab, and toasts "This tab is yours now".

`bring_to_front` on a visible tab goes through `bridge.bringToFront(tabId)`:
the tab becomes its window's active tab and a toast says the agent brought
it there. The window itself is neither raised nor focused, so the person's
typing never lands in a page the agent reads because the agent asked. Given
a background id, `bringToFront` calls `promote`.

## Sites that block automated browsers

After `openTab` and every `navigate`, `checkBotBlock` looks at the page:

- the main document's HTTP status from `Network.responseReceived` (type
  `Document`, matched by the main frame id; Obscura sends it without
  `Network.enable`, and `Page.navigate` returns no error for a 4xx, it loads
  the body). Any status >= 400 counts;
- challenge and CAPTCHA markers: Cloudflare's challenge elements and
  `/cdn-cgi/challenge-platform/` script, DataDome, HUMAN (`#px-captcha`),
  Akamai and Imperva elements, and titles such as "Just a moment...". On a
  short page only (under 3,000 characters of text), phrases such as "verify
  you are human" and visible reCAPTCHA, hCaptcha, Turnstile or Arkose widgets
  (invisible reCAPTCHA badges never count);
- a (near-)empty page: under 30 characters of text (`innerText`, so script,
  style, noscript and hidden text do not count) and nothing to use (no
  links, buttons, fields, frames, videos or canvases; images and SVGs, which
  may be spinners or logos, do not count), such as a lone "Please wait…" or
  a noscript stub; looked at again after 1.2 s.

It sets `tab.botBlock` (`{ reason: 'status' | 'challenge' | 'empty', status,
markers }` or null), emits `bot-block`, and `navigate` resolves with `note`:
"This site seems to block automated browsers in background mode. Open it in
a normal tab (open_tab without background) or ask the person."
(`BOT_BLOCK_NOTE`). `bridge.openBackgroundTab` returns `{ botBlock, note }`
too, and the bridge's MCP tools add the note to `open_tab` and `navigate`
results. The fallback is always a normal tab or the person: no `--stealth`,
no fingerprint changes, no CAPTCHA solving.

## Uploads

Obscura refuses `DOM.setFileInputFiles` unless it was started with
`--allow-file-access`, which `ObscuraProcess` does not pass, and the driver
offers no file-input call. An upload tool has to refuse background tabs
with a reason (open the page in a normal tab) until both change.

## What is not copied

- IndexedDB, Cache Storage, service workers and their registrations,
  `sessionStorage`, WebSQL.
- Any other origin's `localStorage`, and cookies of other sites (in either
  direction: Take over copies back the site's own cookies only).
- HTTP authentication, client certificates, saved passwords, autofill,
  extensions, permissions.

Sites that keep the session in IndexedDB or a service worker (some Google and
Microsoft apps, many PWAs) will look signed out.

## Limits of the engine

From Obscura's documentation and source:

- `WebSocket` and `EventSource` are stubs: they "open" but never deliver
  messages. Live chat, notifications and realtime dashboards will not update.
- No service workers, no native media playback (video and audio do not play),
  WebGL only in a separate preview build, and some Web APIs and long-tail CSS
  are incomplete.
- Layout: inline elements that share a line with a form control can come out
  with no layout box (`getClientRects()` empty, `getBoundingClientRect()`
  0x0), so they are left out of snapshots and cannot be clicked. Found while
  testing this module; to be reported upstream.
- A page cannot open new tabs or windows that the driver picks up; links with
  `target=_blank` and `window.open` are not followed into new background
  tabs yet.
- Pages on one connection run their JavaScript one at a time (one thread per
  CDP connection), so several busy background tabs slow each other down.
- The `User-Agent` is Obscura's unless `ObscuraProcess` gets `userAgent`; pass
  Biclutch's (`session.getUserAgent()`) so sites see the same browser as in
  the person's tabs.
- Navigations time out after 30 s (`OBSCURA_NAV_TIMEOUT_MS`).

## Finding the engine

`ObscuraProcess` looks for the binary in this order: the `binaryPath` option,
`$BICLUTCH_OBSCURA_BIN`, then `<process.resourcesPath>/obscura/obscura`
(`obscura.exe` on Windows) when it exists. Without one, `start()` fails with
`Background mode needs the Obscura engine, which is not installed.` Builds
ship the binary through electron-builder `extraResources` (see below). A
binary without `--ready-file` is still supported: the process manager picks a
free port, polls `/json/version`, and retries if the port was taken.

## Integration plan (tools.js, bridge.js, UI)

1. **Tab kind.** Every tab the bridge hands to tools gets a `kind`:
   `'chromium'` (a `webContents`, as today) or `'background'` (a
   `BackgroundTab`). Background tab ids start above 1,000,000, so they never
   collide with `webContents.id`. `bridge.requireTab(tabId)` returns
   `{ tab, kind, handle, signal }`, where `handle` is the `webContents` or the
   `BackgroundTab`.
2. **Routing in tools.js.** One line per tool:
   `const driver = kind === 'background' ? backgroundDriver : pageDriver;`
   then `driver.snapshot(handle, ...)` and so on: the names and result shapes
   are the same. `navigate` calls `backgroundDriver.navigate(handle, { url })`
   or `{ action }` for background tabs. `release_tab` calls
   `backgroundDriver.closeTab(handle)`.
3. **"Run in background" on `open_tab`.** Add `background: boolean` to
   `open_tab`. When true, the bridge calls
   `backgroundDriver.openTab({ url, sessionFrom, signal })` with `sessionFrom`
   = the window's Electron session, `url`, and the `webContents` of an
   accessible (shared or agent) tab on the same origin, if any, for its
   localStorage. Never from a private window's session. The result names the
   tab as a background tab.
4. **Access and take-back.** Background tabs have access `agent` and appear in
   `list_tabs` with `kind: 'background'`. Taking back a background tab (from
   the agent banner or panel, which should list them with a Stop button)
   closes it and aborts in-flight calls, like closing a tab. `tab.on('closed')`
   and `tab.on('navigated')` let the bridge keep its list current; the driver
   already refuses calls on a tab that reached a blocked or non-web page.
5. **Lifecycle.** `main.js` creates one `ObscuraProcess({ userAgent })` and
   one driver lazily, the first time a background tab is asked for, with
   `getBlockedHosts: () => settings.agents.blockedHosts`. Switching to
   `'browse'` mode, stopping the agent bridge, and `will-quit` call
   `backgroundDriver.shutdown()`.
6. **Errors.** A missing engine turns into the `open_tab` error text above, so
   the agent can fall back to a normal tab.

### Changes needed elsewhere

- `src/main/agent/page-driver.js`: export the in-page code, so the
  source-recompile in `background-driver.js` can go:
  ```js
  inPage: {
    pageScript, snapshotOp, centerOp, focusOp, armPressOp, domClickOp, setValueOp, maskOp,
    selectOp, scrollOp, readOp, hasTextOp, paintMasks, DATE_FORMATS, MASK_SCAN_LIMIT, KEY_NAMES,
  },
  ```
  `background-driver.js` already prefers `require('../page-driver').inPage`
  when it is there.
- `package.json` (`build`): ship the engine, for example
  `"extraResources": [{ "from": "vendor/obscura/${os}-${arch}", "to": "obscura" }]`.
- `bridge.js`, `tools.js`, `main.js`, the agent banner and panel, and
  `docs/agent-mode.md`: as in the plan above.
