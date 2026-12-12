# Packaging and releases

How Biclutch is built into installers, what CI does, how to cut a release, and
notes for the app stores.

| Platform | Formats | Files (for version 0.1.0) |
|---|---|---|
| Linux x64 | .deb, AppImage, .tar.gz | `biclutch-0.1.0-amd64.deb`, `biclutch-0.1.0-x86_64.AppImage`, `biclutch-0.1.0-x64.tar.gz` |
| Linux arm64 | .deb, AppImage, .tar.gz | `biclutch-0.1.0-arm64.deb`, `biclutch-0.1.0-arm64.AppImage`, `biclutch-0.1.0-arm64.tar.gz` |
| Windows x64 | NSIS installer | `biclutch-0.1.0-x64.exe` |
| macOS arm64 | .dmg, .zip (unsigned, no background mode) | `biclutch-0.1.0-arm64.dmg`, `biclutch-0.1.0-arm64.zip` |
| macOS x64 | .dmg, .zip (unsigned, no background mode) | `biclutch-0.1.0-x64.dmg`, `biclutch-0.1.0-x64.zip` |
| Linux (Snap Store) | snap, amd64 and arm64 | `biclutch_0.1.0_amd64.snap`, `biclutch_0.1.0_arm64.snap` |

Identity (name `biclutch`, app ID `com.dhivalabs.biclutch`, executable
`biclutch`) and the electron-builder settings live in `package.json` > `build`.

## Building locally

You need Node 24 (the version CI uses) and the dependencies:

```bash
npm ci
npm test
npm run build:obscura
npm run dist
```

`npm run build:obscura` puts the Obscura engine for background mode in
`build/obscura/` (see [Background engine (Obscura)](#background-engine-obscura));
skip it to build without the engine.

`npm run dist` (`scripts/dist.js`) builds for the machine it runs on, into
`dist/`: .deb, AppImage and .tar.gz on Linux, the NSIS installer on Windows,
a .dmg and a .zip on macOS.
electron-builder packages for the CPU it runs on, so arm64 packages are built
on an arm64 machine. The Windows installer is not code-signed, so SmartScreen
warns the first time it runs.

The adblock engine (`build/adblock-engine.bin`) and the icons (`build/icons/`,
`build/icon.ico`) are committed, so a build works offline. Refresh them with
`npm run build:engine` and `npm run build:icons` and commit the result.

To try the in-app smoke suite before packaging (it needs a display; on a
headless machine wrap it in `xvfb-run -a`):

```bash
npx electron . --no-sandbox --smoke --profile-dir=/tmp/biclutch-smoke-profile
```

It exits non-zero if a check fails and saves screenshots to
`$BICLUTCH_SMOKE_OUT` (default `$TMPDIR/biclutch-smoke`).

Keep `--no-sandbox` on stock Ubuntu 24.04: npm's
`node_modules/electron/dist/chrome-sandbox` is not SUID root and AppArmor
restricts unprivileged user namespaces
(`kernel.apparmor_restrict_unprivileged_userns = 1`), so without it Chromium
aborts at startup with "The SUID sandbox helper binary was found, but is not
configured correctly". The stdio bridge the suite starts as a second process
inherits the switch through the app's stdio command.

### Electron fuses

Fuses are switches compiled into the Electron binary; electron-builder flips
them in every packaged app right before signing, from `package.json` >
`build.electronFuses` (electron-builder 26 passes that object to
`@electron/fuses`, which it already depends on). `npx electron .` runs the
unmodified Electron from `node_modules`, so the smoke suite runs without them.

| Fuse | Packaged Biclutch | Why |
|---|---|---|
| `RunAsNode` | off | `ELECTRON_RUN_AS_NODE=1 biclutch script.js` can't turn the browser into a general Node.js runtime. Biclutch never needs it: `biclutch --mcp-stdio` is the app itself (`src/main/main.js`), and the connect hub already removes the variable from programs it starts. |
| `EnableNodeOptionsEnvironmentVariable` | off | `NODE_OPTIONS` (and `NODE_EXTRA_CA_CERTS`) can't inject code or flags into the main process. |
| `EnableNodeCliInspectArguments` | off | `--inspect` / `--inspect-brk` and `SIGUSR1` can't open a debugger on the main process, which holds the agent token and API keys. |
| `EnableCookieEncryption` | on | Cookies on disk are encrypted with an OS key, as Chrome does (see below). |
| `EnableEmbeddedAsarIntegrityValidation` | on | The app checks `app.asar` against the hash electron-builder embeds (in `Info.plist` on macOS, an `INTEGRITY` resource in the .exe on Windows). Electron supports this on macOS (since 16) and Windows (since 30) only; on Linux the fuse is set but has no effect yet. |
| `OnlyLoadAppFromAsar` | on | Electron loads the app only from `app.asar`, never from a planted `resources/app/` folder or `default_app.asar`. |
| `GrantFileProtocolExtraPrivileges` | off | `file:` pages get only what a normal browser gives them. With the fuse on, Electron gives them more, such as `fetch` of other local files. The toolbar (`src/ui/chrome.html`, `chrome.css`, `chrome.js`) is not loaded from `file:`: it is served by the `biclutch:` scheme at `biclutch://toolbar/<folder>/chrome.html` (`pages.js`, see Internal pages below), and that handler reads its files with the main process's `fs`, which reads inside `app.asar`. CI fails a package unless this fuse reads Disabled. |

Check a build with the fuses reader (CI does this for every package):

```bash
npx --no-install @electron/fuses read --app dist/linux-unpacked/biclutch
npx --no-install @electron/fuses read --app dist/mac-arm64/Biclutch.app
npx --no-install @electron/fuses read --app dist/win-unpacked/Biclutch.exe
```

Electron 43 has a ninth fuse that `@electron/fuses` 1.8 doesn't know by name;
the reader prints it as `undefined is Enabled` and it is left as it is.

**Cookie encryption is a one-way change.** Electron's documentation: when the
fuse is turned on, existing plain-text cookies are encrypted as they are next
written, but turning it off again leaves a cookie store the app can no longer
read. Never ship a build with this fuse off after one with it on: everyone
would be signed out of every site. The key comes from the OS: the Keychain on
macOS, DPAPI on Windows, and on Linux the Secret Service (GNOME Keyring,
KWallet); where Linux has no keyring Chromium falls back to a fixed key, which
only obscures the values. A profile copied to another computer or user
account can't decrypt its cookies there. Development runs (`npx electron .`)
keep plain-text cookies, so don't point one at a packaged build's profile.
To run a packaged build without touching the real keyring (tests), pass
`--password-store=basic` and a `--profile-dir` of its own.

### Downloads: marks and warnings

- **Windows Mark of the Web.** Chromium marks every finished download with a
  `Zone.Identifier` stream (`ZoneId=3`), so SmartScreen and Office treat it as
  coming from the internet. Electron wires up no quarantine service, and
  Chromium's download code (`components/download/internal/common/base_file.cc`,
  `AnnotateWithSourceInformation`) then falls back to writing the stream
  directly on Windows. Turbo downloads bypass Chromium's download code, so
  `src/main/downloads.js` writes the same stream for them.
- **macOS quarantine.** The same fallback does nothing on macOS, so Electron
  sets no `com.apple.quarantine` attribute. Biclutch adds it to every finished
  download with `/usr/bin/xattr`, so Gatekeeper checks downloaded apps.
- **Programs.** The downloads page marks files that run code when opened
  and warns before opening one: Windows programs, installers, shortcuts and
  scripts (exe, msi, scr, pif, cpl, msc, lnk, url, scf, application, chm,
  bat, cmd, ps1, vbs, js, ws, wsh, hta, jar, iso, img, vhd and more), macOS
  ones (app, command, terminal, workflow, scpt, webloc, fileloc, dmg, pkg)
  and Linux ones (sh, run, bin, AppImage, deb, rpm, desktop), plus Python,
  Perl and Ruby scripts; the full list is `DANGEROUS_EXTENSIONS` in
  `downloads.js`, after Chromium's `download_file_types`. Each name is judged
  without invisible characters and without the dots and spaces Windows drops
  at its end, so `setup.exe.` counts as `setup.exe`.
- **File names.** `sanitizeFilename` (used for native and Turbo downloads)
  removes control and invisible format characters, the bidi overrides among
  them (`invoice\u202Efdp.exe` would show as `invoiceexe.pdf`), path and
  Windows-reserved characters, and dots and spaces at either end; it puts
  `_` before a Windows device name (`CON.txt`), and a name shortened to 150
  characters keeps its extension.
- **Turbo downloads** go through the tab's session (`session.fetch`, with
  that session's cookies), so Secure DNS, the system or session proxy and
  the session's cookie rules apply as for the page. Only http(s) addresses:
  `session.fetch` would also read `file:` and Biclutch's own pages, so it is
  called with `bypassCustomProtocolHandlers` (a redirect to `biclutch:` then
  fails; checked on Electron 43) and Chromium refuses redirects to `file:`.
  `session.fetch` gives no final URL, so these two are what keep redirects
  on the web. With no session that can fetch, the menu item falls
  back to a normal download. A Turbo download resumed after a restart uses
  the default session.
- **Private windows.** Their downloads are never written to
  `downloads.json`: they are kept in memory only, and dropped when the
  window closes, which also cancels any still under way (a Turbo download's
  partial file is deleted). `main.js` attaches the download manager to
  every session; a session that is not persistent (`isPersistent()` false,
  as a private window's partition is) counts as private. The download
  manager gives them only to their own window's session (`list`, `action`,
  `clearFinished` and `summary` with `{ session }`). The downloads page
  passes its own session (`ipc.js` `pages:downloads`,
  `pages:download-action`, `pages:downloads-clear`), and each window's
  toolbar badge counts the saved downloads plus its own private ones
  (`main.js` `dl.onChange`, `windows.js`), so a private window's downloads
  show only in that window.
- **Agent downloads.** A download from a tab an agent holds waits, paused,
  for the person to allow it in the tab's agent bar (asked even with "Ask
  before risky actions" off), under a `.biclutch-pending` name until allowed;
  a refused or unanswered one (45 s) is cancelled and deleted. That covers a
  tab whose first navigation is the download (`open_tab` straight to a file,
  a `target=_blank` link to one): the agent's grant counts, not the tab's
  URL, which is still empty, and the agent bar shows for that tab though
  the agent can't use it. A download that starts in the minute after the
  agent let go of a tab (it released the tab, or the tab left the site; a
  server can answer the agent's click late) waits and is asked about the
  same way, in that tab's agent bar, worded as one that started after the
  agent let go. So does one in a tab a page opened while the agent was
  acting on it, at an address agents may not use (a blocked site, a user
  name in the URL): the agent gets nothing from that tab, and the question
  says a page the agent was using opened it. If the tab has closed, or
  Biclutch is in Just browse, such a download is cancelled, as there is
  nowhere to ask. The bridge's `agentCaused(tabId)` says which downloads
  those are; it is off when the person ended the agent's access (took the
  tab back or over, or turned agent mode off while the agent held it).
  Their records carry `maybeAgent: true` and `byAgent: false`, so
  `list_downloads` never shows them to the agent. A download question
  showing when the agent releases the tab, or the tab leaves the site,
  stays with its time left (no answer is still a no), now saying the agent
  let go of the tab; the tab closing, the person taking it back or over, or
  Just browse cancel it. A tab a page opens from a tab the agent holds,
  when the agent doesn't get the new tab (a pop-up the page opens after the
  person's own press there, in a shared tab too, or a blocked pop-up the
  person opens from the page menu), is marked the same way (`tabs.js` calls
  `popupOpened`), and so is every pop-up such a tab opens, however deep.
  The mark lasts while the agent holds the tab the chain started from and
  for a minute after it lets go of it, however its access ended, and at
  least a minute after the pop-up opened (`_causeLasts` in the bridge). "Save
  Image" in the page's menu is the person's own download: it marks that one
  URL from that tab for 5 s (`markPersonDownload`), and that download is
  not asked about.
- **Downloads whose frame is gone.** Electron names no tab (no
  `webContents`) for a download whose starting frame is gone by the time the
  server answers: the page moved on, the frame was removed, or the tab
  closed. `downloads.js` notes which tab sends each request that may turn
  into a download (`webRequest.onSendHeaders`, the download manager's own
  listener on each session; Electron keeps one per event) and judges the
  download by the tabs that asked for its address, so one from a tab the
  agent holds still waits in that tab's agent bar. When no tab is known
  (blob: and data: addresses never pass through webRequest) and an agent
  could have caused it, it is not saved. An agent could have caused it when
  agent mode is on and the agent holds a tab, or `agents.anyAgentCaused()`
  says so; a bridge without that function counts as yes.

Both marks are written by code that can't be tested on Linux; check them on
a Windows and a macOS machine before a release (`Get-Item <file> -Stream
Zone.Identifier`, `xattr -l <file>`).

### Pages, pop-ups and local files

What `src/main/tabs.js` and `src/main/menus.js` let a page do
(`scripts/smoke-navigation.js` checks each in the app):

- **No local pages from a page.** A page can't have `file:`, `view-source:`,
  `devtools:`, `chrome:` or `about:` pages (other than `about:blank` and
  `about:srcdoc`) opened or loaded: not with `window.open` or a
  `target=_blank` link, not in its tab or a frame (`will-navigate`,
  `will-frame-navigate`), not through a redirect, and not through the page
  menu's "Open Link in New Tab" and "Open Image in New Tab". Those two items
  load from the main process, where Chromium's own "Not allowed to load
  local resource" check doesn't apply, so they appear only for http(s)
  addresses (and internal pages from internal pages); "Save Image" only for
  web, `data:` and `blob:` images, and "Turbo Download Link" only for
  http(s). The person can still type a `file:` address or drop a file on a
  new tab, and a `file:` page they opened can follow links to other `file:`
  pages; a file dropped on a web page is not opened.
- **Pop-ups need a press.** A page may open a pop-up (`window.open`, a
  `target=_blank` link) only within 5 s of the person's mouse button, key or
  tap going down in its tab, one pop-up per press. A new page starts with
  none, so the click on a link that led to it opens nothing, and the tab the
  person leaves loses its press, so a tab left behind can't open a pop-up
  over the one they moved to. Not every key counts: Esc, a held-down key
  repeating, a modifier or lock key alone, the menu key, F1-F24 and the
  browser, app and media keys don't, nor
  any key pressed with Ctrl, Alt or Cmd (Biclutch's own shortcuts, like
  Ctrl+Tab and Ctrl+L, reach the page before the menu acts on them), except
  Enter (Ctrl+Enter opens a link in a new tab). Mouse presses are seen
  through `before-mouse-event`, the only event that also sees a click in a
  frame from another site; keys through `before-input-event` and
  `input-event`, judged the same way. While the agent acts on the
  tab, a page there may open two pop-ups in 5 s. A blocked pop-up shows
  "Pop-up blocked. Right-click the page to open it." (at most every 10 s),
  and the page menu then offers "Open Blocked Pop-up" and "Allow Pop-ups
  from <site>" (for that window, until it closes).
- **A page closing its own tab** (`window.close()` in a tab with one history
  entry) takes the tab out of the strip, as if closed; the window closes
  with its last tab.

### Privacy defaults

What Settings > Privacy and the session setup in `src/main/main.js` do, and
how each was checked (`scripts/smoke-hardening.js` runs them in the app):

- **WebRTC** (`privacy.webrtc`, default `protect`): every tab and the panel
  get `setWebRTCIPHandlingPolicy('default_public_interface_only')`. Without it
  Electron put every local address (LAN, VPN, container bridges, IPv6 ULA) in
  ICE host candidates, readable by any page with no permission; with it a
  page sees no host candidates, only a STUN server's view of the public
  address when it uses one. Changing the setting applies to the next
  RTCPeerConnection in open tabs.
- **Permissions**: a permission check handler answers "denied" for sensors
  (motion, orientation), idle detection, window management, local fonts,
  clipboard reads and USB, HID, serial, Bluetooth and NFC. Without one,
  Electron answers "granted" to every check, and `queryLocalFonts()` listed
  every installed font that way. Requests for those were already refused; the
  device choosers cancel and Web Bluetooth (which picks the first device
  unless told not to) is refused. Camera, microphone, location, notifications
  and MIDI ask. The camera/microphone check (`media`, and
  `speaker-selection`) says granted only after the site was allowed, so
  `enumerateDevices()` gives a never-asked site blank entries
  (`permissions.query` for camera and microphone then says denied instead
  of prompt; asking still works). A private window never uses the normal
  profile's saved Allow (a Block still applies), refuses notifications
  without asking, and keeps its own answers in memory until it closes
  (`hardening.createPermissionHandlers`).
- **Battery**: no permission gates `navigator.getBattery()` and no response
  header (`Permissions-Policy: battery=()` was tried) turns it off, so a
  session preload (`src/main/privacy-preload.js`) deletes it in every frame
  that loads a page, before page scripts run. Preloads don't run in an
  iframe a script creates without loading a page (about:blank), so such a
  frame still has it; patching the iframe getters would put a detectable
  non-native getter on every page and `window.frames[i]` would still reach
  the frame, so that gap is left.
- **Third-party cookies** (`privacy.thirdPartyCookies`, default `allow`, so
  single sign-on and embedded sign-in keep working): `block` removes `Cookie`
  from cross-site subresource, frame, fetch and WebSocket requests and
  `Set-Cookie` from their responses, through the session's
  `onBeforeSendHeaders` / `onHeadersReceived` hooks, from the next request
  (top-level navigations keep their cookies). A third-party frame's own
  `document.cookie` never passes through webRequest, so when Biclutch starts
  with `block` saved it also starts Chromium with
  `--test-third-party-cookie-phaseout`, which makes the network service
  refuse third-party cookies everywhere, scripts included (checked on
  Electron 43: with it the frame's `document.cookie` was empty). Chromium
  only reads that switch at launch, so after a change Settings says a
  restart is needed: turned on, requests are stripped at once and frames'
  scripts follow after a restart; turned off after a launch with `block`,
  third-party cookies stay blocked everywhere until Biclutch restarts. The
  switch is meant for testing and may disappear from a later Chromium; the
  webRequest stripping keeps working without it. Electron's
  `ForceThirdPartyCookieBlocking` feature flag had no effect. A request
  whose top page is an internal `biclutch:` page (the toolbar is one) or a
  `file:` page counts as third-party (`hardening.isThirdPartyRequest`), so
  with `block` the site icons the toolbar loads carry no cookies.
- **Private windows' toolbar**: a private window's toolbar view (and its
  panel) uses that window's in-memory partition, as its tabs do
  (`windows.js`). The toolbar draws each tab's icon from the address the
  page named, so before this a private tab's icon request went out with the
  normal profile's cookies and landed in its disk cache. Checked in the app:
  the request now carries no cookie, nothing is set in the normal cookie
  jar, and the icon still shows.
- **Spellcheck** (`privacy.spellcheck`, default off; the Spellcheck switch in
  Settings > Privacy turns it on, and `ctx.applyPrivacy` applies it to open
  sessions at once): by default Chromium downloads a Hunspell dictionary
  from Google (`redirector.gvt1.com`) as soon as a session exists, and
  turning the checker off alone doesn't stop it. `main.js` gives every
  session no dictionary language on `session-created`, before any page
  loads (`hardening.applySpellcheck`).
  When on, a session gets the system's languages that Chromium has a
  dictionary for, else en-US. Checked by logging a fresh profile's
  startup through a proxy that refuses everything: before,
  `CONNECT redirector.gvt1.com:443` came at 0.79 s; after, only the
  Cloudflare DoH requests; with `privacy.spellcheck: true` the gvt1 request
  comes back.
- **Full screen and pointer lock** are still granted without asking, but
  the window shows a notice on top of the page for 4 s: "<site> is full
  screen." / "Press Esc to exit full screen.", or "<site> hid your
  pointer." / "Press Esc to show it." (`windows.js`). The site is the
  registrable domain (`hardening.siteOf`), cut from the left past 24
  characters, so a long crafted host can't pass for another site. Each line
  is its own row that never wraps, so the Esc line always shows. The notice
  is a static page in its own view, with JavaScript off; it hands keyboard
  focus straight back to the page, so Esc still reaches it.
- **Clear cookies**: "Clear browsing data > Cookies" calls
  `clearStorageData()` with no list of storage types, which clears cookies
  and every kind of site storage, including ones a list can't name
  (origin-private files, storage buckets); the HTTP cache is its own
  choice. The shield's "Clear cookies & site data" removes the cookies of
  the site (its registrable domain and subdomains), clears all of the page
  origin's storage (`clearStorageData({ origin })` with no list, in
  `sitedata.js`), empties the tab's `sessionStorage` from an isolated world
  (Chromium can't clear one origin's sessionStorage, and the reload keeps
  it; it waits at most 1.5 s), then reloads. `smoke-hardening.js` writes a cookie,
  localStorage, sessionStorage, an origin-private file and a storage bucket
  and checks all are gone after each. A page still open can write back what
  it holds in memory, and another tab's sessionStorage is not cleared.
- **Internal pages** (`biclutch://`, `src/main/pages.js`): a page is served
  only to a main-frame navigation that Biclutch or an internal page started
  (`main.js` notes it on `did-start-navigation`, which comes before the
  request; a note not used within 30 s is dropped) and that carries no
  User-Agent header (a page's own requests do). The internal pages' CSS and
  scripts are served only under a folder name picked at random each launch,
  which only their HTML contains. Anything else gets a network error, as an
  unknown scheme does, so a web page's `<link>`, `<script>`, `<img>` or
  `fetch()` of a `biclutch://` address fails. Internal pages must link
  their assets as `src="/name.js"` or `href="/name.css"`. The toolbar is
  served the same way, at `biclutch://toolbar/<folder>/chrome.html` with
  its own random folder: `windows.js` asks `pages.toolbarUrl()` for the
  address right before it loads it, and each ask lets one navigation with
  no User-Agent header get `chrome.html`. Only `chrome.html`, `chrome.css`
  and `chrome.js` are served there, never its preload, and no other page
  is served at `biclutch://toolbar`. The toolbar's view refuses every
  navigation and new window, so no other page gets its preload.
- **Known limits: pages can tell they run in Biclutch.** `biclutch:` and
  `biclutch-res:` are registered as standard schemes, so a page's URL
  parser gives them a real origin (`new URL('biclutch://x').origin` is not
  `'null'`), with no request at all. A page also sees the ad blocker's
  stand-in address (`biclutch-res://stub/<id>`) on a response that was
  redirected to one. Each redirect gets a new random id (32 hex
  characters), served only in the session that made it, which keeps its
  last 2000 (`adblock.js`). Any other `biclutch-res:` address gets a
  network error, as an unknown scheme does, so a page can't load the
  stand-ins made for other pages or for private windows.
- **Update check** (`privacy.updateCheck`, default off): see PRIVACY.md.
  `src/main/hardening.js` `UpdateChecker` does nothing while it is off, not
  even from its timers; when on it sends one GET to
  `api.github.com/repos/Dhiva-Labs/Biclutch/releases/latest` at most once a
  day, from an in-memory session with no cookies or cache, with only
  `Accept`, `User-Agent: Biclutch` and a fixed `Accept-Language: en` (plus
  the headers Chromium's network stack always adds: `Accept-Encoding` and
  `Sec-Fetch-*`), and builds the release link from the checked tag. While the repository is
  private GitHub answers 404 and Settings shows "Couldn't check for updates";
  it tries again a day later.

### macOS

`npm run dist` on a Mac builds a .dmg and a .zip for that Mac's CPU. There
is no Apple Developer ID yet: `package.json` > `build.mac` sets
`identity: "-"`, so electron-builder signs the app ad hoc (which also
re-signs it after the fuses change the binary; Apple silicon refuses to run
an unsigned or wrongly signed binary), with `hardenedRuntime: false` and
`notarize: false`. Gatekeeper blocks the first launch of a downloaded copy:
open it once from System Settings > Privacy & Security > Open Anyway. To
ship properly, get a Developer ID certificate, remove `identity`, turn
`hardenedRuntime` back on with the entitlements Electron needs, and notarize.

The Obscura engine has no pinned macOS build (`scripts/fetch-obscura.js`), so
macOS packages are built without it and background mode reports the engine
is not installed; everything else works. The CI job builds on `macos-15`
(arm64) and `macos-15-intel` (x64) runners. None of the macOS steps can be
checked on Linux: try the first CI run's packages on a Mac.

### Snap

```bash
snapcraft pack
```

`snap/snapcraft.yaml` builds Biclutch from source inside a snapcraft build
instance (LXD or Multipass): `npm ci`, then electron-builder's unpacked `dir`
output, shipped on core24 with the `gnome` extension under strict
confinement. The part's source is a git clone of the **committed** HEAD, so
uncommitted changes and the host's `node_modules/` and `dist/` never get in:
check out the release tag first. The snap's version is read from
`package.json`. Each architecture builds on a machine of that architecture
(or with `snapcraft remote-build`). The build step also runs
`scripts/fetch-obscura.js`, so the snap carries the same pinned Obscura engine
as the other packages; the build instance needs network access to GitHub for
it, as it does for `npm ci`.

To try a local build:

```bash
sudo snap install --dangerous biclutch_0.1.0_amd64.snap
sudo snap connect biclutch:browser-sandbox
snap run biclutch
```

`browser-sandbox` is the snap's only `browser-support` plug, so without that
connection Chromium has neither its sandbox nor the shared-memory access it
needs, and the app does not start. If snapd refuses that
connection for a locally built snap (the store's rule denies it until a snap
declaration exists, see below), test with `--devmode` instead of
`--dangerous`.

`snapcraft clean` resets a build after editing parts.

## Background engine (Obscura)

Background mode (`src/main/agent/background/`) runs pages in
[Obscura](https://github.com/h4ckf0r0day/obscura), a headless browser engine
(Apache-2.0), started as `obscura serve` on 127.0.0.1. The app looks for it at
`<resources>/obscura/obscura` (`obscura.exe` on Windows), or wherever
`BICLUTCH_OBSCURA_BIN` points.

### What is bundled

`scripts/fetch-obscura.js` (`npm run build:obscura`) puts the engine in
`build/obscura/` (ignored by git), and the afterPack hook
(`scripts/after-pack.js`) copies it into every package as
`resources/obscura/`, trying again while a file is busy (a virus scanner on
a Windows build machine). It
takes Obscura's pinned release, currently **v0.2.9**, render-enabled build
(the archive without a suffix: not `-stealth`, `-no-render` or
`-webgl-preview`):

| Target | Release archive | Files shipped in `resources/obscura/` |
|---|---|---|
| Linux x64 (.deb, AppImage, .tar.gz, snap) | `obscura-x86_64-linux.tar.gz` | `obscura`, `LICENSE` |
| Linux arm64 (.deb, AppImage, .tar.gz, snap) | `obscura-aarch64-linux.tar.gz` | `obscura`, `LICENSE` |
| Windows x64 (NSIS) | `obscura-x86_64-windows.zip` | `obscura.exe`, `vcruntime140.dll`, `vcruntime140_1.dll`, `LICENSE` |

- Only the `obscura` executable is taken. The archive's `obscura-worker` is
  the helper for `obscura scrape`, which background mode does not use.
- On Windows, `obscura.exe` links against the Visual C++ runtime
  (`VCRUNTIME140.dll`, `VCRUNTIME140_1.dll`), so the two DLLs from the same
  archive ship next to it; machines without the Visual C++ Redistributable
  could not start it otherwise. The Universal CRT it also uses is part of
  Windows 10 and later.
- `LICENSE` is Obscura's Apache License 2.0 text from the same tag (Obscura
  has no NOTICE file). The components compiled into the engine (V8 with ICU,
  the Liberation, DejaVu and Noto Color Emoji fonts, MPL-2.0 and IJG-licensed
  Rust crates, and others) carry their own licenses, several of which require
  their notices or license text to go along with the executable.
  `THIRD_PARTY_NOTICES.md` lists them and holds those notices and texts, and
  the afterPack hook (`scripts/after-pack.js`) copies it into every package as
  `resources/THIRD_PARTY_NOTICES.md`.
- electron-builder keeps the executable bit when it copies the file (it
  copies the source's mode), so `obscura` is mode 0755 in the unpacked app,
  and therefore in the .deb, AppImage, .tar.gz and snap built from it. NSIS
  has no such bit. CI checks that the unpacked Linux app, the .deb and the
  .tar.gz each have an executable `resources/obscura/obscura` for the right
  CPU and `resources/THIRD_PARTY_NOTICES.md` (the AppImage is built from the
  same unpacked app and is not opened), and that the Windows app has
  `obscura.exe`, both DLLs and the notices file.

The script refuses the download unless all of these agree with the SHA-256
values pinned in it: the archive itself, the release's `SHA256SUMS` file,
the asset digest the GitHub API reports (when the API answers; it is only a
cross-check), and every file taken out of the archive. Nothing downloaded is
ever run. `GITHUB_TOKEN`, when set, is sent to `api.github.com` only, to raise
the API rate limit; CI sets it to the run's own token.

```bash
npm run build:obscura                         # this machine's platform and CPU
node scripts/fetch-obscura.js --check         # verify build/obscura against the pins
node scripts/fetch-obscura.js --force         # download again even if it matches
node scripts/fetch-obscura.js --platform win32 --arch x64   # another target
```

A run that finds `build/obscura/` already matching the pins does nothing.

### Size

Measured for v0.2.9 (the engine is a single executable; on Linux it needs
only glibc 2.35 or later, libm and libgcc_s):

| Target | On disk | gzip -6 | xz -6 |
|---|---|---|---|
| Linux x64 `obscura` | 81.5 MB | 37.3 MB | 28.9 MB |
| Linux arm64 `obscura` | 78.8 MB | 36.1 MB | 27.1 MB |
| Windows x64 `obscura.exe` (+ 0.2 MB of DLLs) | 80.2 MB | 36.7 MB | 28.7 MB |

So each installer grows by roughly 30 to 37 MB, depending on its compression,
and the installed app by about 80 MB. A local `cargo build --release` is not
stripped and is larger (124.6 MB measured for an x86-64 build), so prefer the
pinned release for packages.

### Platforms without a prebuilt, and local builds

Obscura publishes no Windows arm64 build, and the macOS builds are not pinned
here (Biclutch's macOS packages ship without the engine). For those, or to
package an engine built from source, build Obscura with rendering on a
machine of the target platform and CPU (see `docs/Build-from-source.md` in
Obscura's repository) and copy it in:

```bash
cargo build --release -p obscura-cli --bins --features render   # in the Obscura checkout
node scripts/fetch-obscura.js --from ../obscura/target/release/obscura
```

`--from` (a file, or a folder holding `obscura`/`obscura.exe`) needs no pinned
hash: it checks the executable is for the target platform and CPU, copies it
with mode 0755, prints its SHA-256 and whether it is the pinned release
binary, and copies Obscura's `LICENSE` from the checkout (and, on Windows,
`vcruntime140*.dll` from next to the executable, when they are there).
`--check` reports a local build as not matching the pins.

### Updating the pinned version

1. Find the new release and its assets:

   ```bash
   gh api repos/h4ckf0r0day/obscura/releases --jq '.[0:5][] | [.tag_name, .published_at, ([.assets[].name] | join(" "))] | @tsv'
   ```

   It must have the render-enabled archives for all three targets, named as
   in the table above. Read its release notes for changes to `obscura serve`,
   `OBSCURA_CDP_TOKEN` or `OBSCURA_TIMEZONE`, which background mode relies on.

2. Print the new pins:

   ```bash
   node scripts/fetch-obscura.js --pin v0.3.0
   ```

   This downloads the three archives into `.tmp/obscura-pin-v0.3.0/` (about
   215 MB), checks each against the release's `SHA256SUMS` and the API's
   digest, hashes the files taken out of them and Obscura's `LICENSE` at that
   tag, and prints `VERSION`, `TARGETS` and `LICENSE` blocks. It runs nothing
   and changes no file.

3. Paste them over the constants at the top of `scripts/fetch-obscura.js`
   (keep the archive names in `TARGETS` the ones from the table), delete
   `.tmp/obscura-pin-*`, then:

   ```bash
   npm run build:obscura -- --force
   node scripts/fetch-obscura.js --check
   node --test test/fetch-obscura.test.js
   ```

4. Try background mode with the new engine, update the version, sizes and
   components here and in `THIRD_PARTY_NOTICES.md` (its component table and
   its notices and license texts, checked against the new tag's `Cargo.lock`
   and the fonts it embeds), and commit.

### Building without it

Skip `npm run build:obscura` (or delete `build/obscura/`). electron-builder
then prints a "file source doesn't exist" warning for `build/obscura` and
builds the packages without the engine, and background mode reports
"Background mode needs the Obscura engine, which is not installed." until
`BICLUTCH_OBSCURA_BIN` points at one. Everything else works as before. CI
always bundles it, and fails if the unpacked app, .deb, .tar.gz or Windows
app lacks it.

### Licensing to review before a public release

- Obscura compiles Peter Lowe's ad and tracking server list (pgl.yoyo.org)
  into every build, for the tracker blocklist it applies with `--stealth`
  (background mode does not pass it); no build option leaves the list out.
  `scripts/build-adblock.js` leaves the same list out of Biclutch's own ad
  blocker because its redistribution terms are unclear, so check those terms
  (or ask Obscura upstream) before publishing installers that include the
  engine.
- The Visual C++ runtime DLLs are Microsoft's, redistributable with an
  application under the Visual Studio license terms; they come unchanged from
  Obscura's Windows release.
- The engine contains three MPL-2.0 Rust crates (`selectors`, `cssparser`,
  `dtoa-short`). MPL-2.0 lets the executable ship under other terms, but
  recipients must be told where to get the source of those files.
  `THIRD_PARTY_NOTICES.md` points at the exact crates.io versions; keep that
  pointer right when the pin changes.
- The engine contains `jpeg-encoder`, whose IJG-derived code requires the
  documentation of an executable-only distribution to state that "this
  software is based in part on the work of the Independent JPEG Group".
  `THIRD_PARTY_NOTICES.md`, shipped as `resources/THIRD_PARTY_NOTICES.md`,
  carries that sentence; check it is still there before each release.
- The Liberation Fonts 1.07 compiled into the engine are GPL-2.0 (with the
  font exception). The packages carry the GPL text and point at the fonts'
  upstream source, but GPL-2.0 section 3 asks a distributor of object code
  to ship the source with it or give a written offer. Decide whether to
  attach the Liberation 1.07 sources to each release, or ask Obscura upstream
  to switch to the OFL-licensed Liberation 2.x.
- Not reproduced yet: the notices of the several hundred permissive Rust
  crates compiled into the engine (MIT, BSD and similar licenses ask for
  their copyright and license text to accompany binaries), and of the
  libraries V8 links in besides ICU (see `third_party/` in the `v8` crate:
  abseil-cpp, libc++ and others). Generate a complete list from Obscura's
  `Cargo.lock` at the pinned tag (for example with `cargo about`) and from
  the `v8` crate's `third_party/` licenses, and add it to
  `THIRD_PARTY_NOTICES.md` before a public release.

## CI

`.github/workflows/build.yml` ("Build") runs only when:

- a tag starting with `v` is pushed, or
- someone starts it by hand (Actions > Build > Run workflow).

It never runs on ordinary pushes or pull requests: the repository is private,
and Actions minutes are spent only on releases and manual runs. It needs no
secrets.

Jobs:

| Job | Runner | Steps |
|---|---|---|
| Linux x64 | `ubuntu-24.04` | `npm ci`, `npm test`, the in-app smoke run under Xvfb, `npm run build:obscura`, `npm run dist`, check every native binary is x64 and the unpacked app, .deb and .tar.gz each have an executable Obscura and `THIRD_PARTY_NOTICES.md`, upload the packages |
| Linux arm64 | `ubuntu-24.04-arm` | the same, for arm64 |
| Windows x64 | `windows-latest` | `core.autocrlf false` (LF checkout), `npm ci`, `npm test`, `npm run build:obscura`, `npm run dist`, check the app is x64 and has Obscura and `THIRD_PARTY_NOTICES.md`, check the fuses, upload the installer |
| macOS arm64 | `macos-15` | `npm ci`, `npm test`, `npm run dist` (no Obscura), check the .dmg and .zip exist, the app is arm64, its ad-hoc signature verifies and the fuses are set, upload the packages |
| macOS x64 | `macos-15-intel` | the same, for x64 |
| Draft GitHub release | `ubuntu-24.04` | tags only: collects all packages, adds `SHA256SUMS` and creates a **draft** release |

The Linux jobs also check the fuses of the unpacked app and run the packaged
`biclutch --mcp-stdio` once (with `--password-store=basic` and a profile of
its own), which must answer `initialize` with a JSON-RPC line.

Details:

- The smoke run is
  `npx electron . --no-sandbox --disable-gpu --smoke --profile-dir=$RUNNER_TEMP/profile`
  under `xvfb-run`, with `TMPDIR` inside the workspace. Its screenshots are
  kept as the `smoke-linux-<arch>` artifact, also when it fails.
- On a tag, each build job first checks the tag matches `package.json`
  (`v0.1.0` for version `0.1.0`) and fails otherwise.
- The architecture check (`scripts/verify-arch.js`) reads the header of every
  native binary in the unpacked app, the .deb and the .tar.gz, so an arm64
  package can never ship an x64 Electron.
- Packages are kept for 14 days as the `biclutch-linux-x64`,
  `biclutch-linux-arm64`, `biclutch-windows-x64`, `biclutch-macos-arm64` and
  `biclutch-macos-x64` artifacts. A manual run stops there.
- The release job is the only one with write access to the repository. It
  creates the release as a draft, so nothing is public until a person
  publishes it. Run again on the same tag, it replaces the files of a draft
  and refuses to touch a release that is already published.
- CI does not build the snap or upload to any store.
- In a private repository, Windows, macOS and Linux arm64 runners use
  minutes at their own rates (macOS ones cost the most). If `ubuntu-24.04-arm` is not available on the account's
  plan, the arm64 job waits for a runner: change its label or remove it from
  the matrix.

## Cutting a release

1. Set the version and commit it:

   ```bash
   npm version 0.2.0 --no-git-tag-version
   git commit -am "Release 0.2.0"
   git push origin main
   ```

2. Tag that commit and push the tag:

   ```bash
   git tag v0.2.0
   git push origin v0.2.0
   ```

3. Wait for the Build run of the tag to finish (Actions > Build).
4. Review the draft on the Releases page: download the packages for each
   platform, install and start them, check the files against `SHA256SUMS`,
   and edit the generated notes.
5. Click **Publish release**.

If a job fails, fix the cause and use **Re-run failed jobs**, or start the
workflow by hand on the tag. If the fix needs a code change, delete the draft
and the tag, commit the fix, and tag again.

For the Snap Store, build the snap from a checkout of the same tag on each
architecture, then upload it (see below).

## Snap Store

- **Register the name first:** `snapcraft register biclutch`. Names are
  first come, first served; do it before announcing the snap.
- **The renderer sandbox needs manual review.** Snaps cannot ship the setuid
  `chrome-sandbox` helper, so Chromium has to use its user-namespace sandbox,
  which needs `browser-support` with `allow-sandbox: true` (the
  `browser-sandbox` plug). snapd's base declaration denies that attribute,
  so the store holds the upload for human review until a snap declaration is
  granted. Ask for it on the forum (forum.snapcraft.io, category "store
  requests"), as the Chromium and Firefox snaps did, explaining that
  Biclutch is a web browser.
- **Do not upload before the declaration is granted.** A revision waiting in
  manual review blocks releasing every later revision of the snap until it is
  approved or rejected.
- If the request is refused, the alternative is the one Flint used: plain
  `browser-support` (auto-connects), a launcher that adds `--no-sandbox`, and
  only the snap's own AppArmor and seccomp confinement around renderers. That
  is a weaker trade-off for a browser that loads arbitrary pages and lets
  agents drive them, so it is not the default here.
- Check a build with the store's own review tool before uploading
  (`snap install review-tools`, then `review-tools.snap-review <file>`; it is
  confined to its own `$SNAP_COMMON`, so copy the snap there). It reports the
  `allow-sandbox` manual-review flag; anything else must be fixed.
- Upload each architecture to the same channel:

  ```bash
  snapcraft upload --release=stable biclutch_0.2.0_amd64.snap
  snapcraft upload --release=stable biclutch_0.2.0_arm64.snap
  ```

Interfaces:

| Plug | Auto-connected | Why |
|---|---|---|
| browser-sandbox (`browser-support`, `allow-sandbox`) | after the snap declaration | Chromium's renderer sandbox |
| network | yes | browsing |
| network-bind | yes | the local MCP server on `127.0.0.1` in agents mode; WebRTC sockets |
| home | yes | downloads to `~/Downloads`, uploads from home |
| audio-playback | yes | media |
| desktop, desktop-legacy, wayland, x11, opengl, gsettings | yes | the `gnome` extension |
| removable-media | no | files under `/media` and `/mnt` |

Not plugged yet (Flint's snap had them; add them when wanted): `audio-record`
and `camera` (WebRTC sites), `cups-control` (printing to system printers),
`screen-inhibit-control` (keep the screen on during video).

Behaviour under strict confinement to know about:

- The profile is in `~/snap/biclutch/<revision>/.config/Biclutch` (the
  `gnome` extension's launcher points `XDG_CONFIG_HOME` there). snapd copies
  that folder on every refresh, HTTP cache included.
- The stdio command for MCP clients outside the snap is
  `/snap/bin/biclutch --mcp-stdio`, not the path of the binary inside the
  snap: that path changes with every revision and cannot run outside the
  snap's runtime. It runs the bridge inside the snap, so it reads the same
  `settings.json` as the browser.
- "Add to Claude Desktop" cannot reach Claude Desktop's real config: in the
  snap, `XDG_CONFIG_HOME` is the snap's own folder, and the `home` plug does
  not cover hidden folders such as `~/.config`. Writing it would need a
  `personal-files` plug for `~/.config/Claude`, which also needs store
  approval. Until then, add the server to Claude Desktop's config by hand.
- Known issue: the app does not handle the snap yet. The stdio command shown
  in Settings (and in the Claude Code command to copy) is the revision path
  `/snap/biclutch/<revision>/opt/biclutch/biclutch`, and "Add to Claude
  Desktop" writes to the snap's private config folder and reports success,
  so both look like they worked but do not. Use
  `/snap/bin/biclutch --mcp-stdio` by hand instead.
- Hidden files and folders in home cannot be opened or uploaded, and nothing
  outside home without `removable-media`.
- Setting Biclutch as the default browser from inside the app only changes
  the snap's private settings; choose it in the desktop's Default
  Applications settings instead (the desktop file declares the http, https
  and HTML types).

## Flathub

No Flathub manifest is generated in this repository. Since September 2026
Flathub requires submissions to disclose AI-generated code, and the manifest
must be written by a person and the submission pull request opened by a
person, not by an AI tool. A Flatpak of Biclutch is therefore left for a
person to write and submit. Check the current requirements at
docs.flathub.org before starting.

## Microsoft Store (future MSIX)

Not built yet. Notes for when it is:

- The Store requires browsers to use the Chromium or Gecko engine. Biclutch
  meets this: its tabs are Chromium, through Electron.
- Live generative-AI features must be declared in the Store listing. That
  covers the built-in assistant and handing tabs to agents.
- The package would be electron-builder's `appx` target, unsigned (the Store
  signs it), with the identity name and publisher from Partner Center.
  `scripts/dist.js` and `package.json` do not have that target yet.
