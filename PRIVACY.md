# Biclutch Privacy Policy

Last updated: 11 December 2026 (draft, before first release)

Biclutch is a desktop web browser made by Dhiva Labs. It has no accounts, no
sync and no servers run by Dhiva Labs. **Dhiva Labs does not collect, receive
or store any information about you or your browsing.**

## What Biclutch stores on your device

Everything below stays in Biclutch's user-data folder on your device:

- Browsing history (page addresses, titles, visit counts), bookmarks, open tabs
  for session restore, settings and per-site permission decisions, the
  download list and, if you turned on the update check, the latest version
  it found. Private windows record no history, keep no tabs and save no
  permission answers. Their downloads never go into the saved download
  list: Biclutch keeps them in memory until the window closes.
- Cookies, site storage and cache, kept by the Chromium engine. Private
  windows keep theirs in memory only, until the window closes.
- In "Browse with agents" mode: the agent connection token and your blocked
  sites list. The settings file that holds them is readable only by your user
  account on Linux and macOS. While the agent connection runs,
  `agent-server.json` holds its process id, port and start time, so the
  stdio bridge can tell it is running.
- If you set up the built-in assistant: its settings, and your API key in
  `assistant-keys.json`, encrypted with your operating system's key store.
  That file is readable only by your user account on Linux and macOS. On
  Linux without a keyring the key is only obscured, or can't be saved at
  all; Settings says which. You can instead keep a key for the current
  session only; it is then never written to disk.

## Agents

When you choose "Browse with agents", Biclutch runs a connection point for AI
agents (an MCP server) that listens only on your own computer (`127.0.0.1`)
and acts only on requests that carry your token.

- **Agents use only the tabs you hand over and the tabs agents open.** An
  agent can read and act on a tab after you hand it over, or on a tab an
  agent opened (any connected agent, the built-in assistant included), until
  you take it back. Agents can never use private windows, Biclutch's own
  pages, or sites on your blocked list. An agent can open any other site in
  a new tab, and your sign-ins for that site apply there.
- **Passwords, payment details and cookies stay with you.** Biclutch never
  gives an agent your cookies, stored site data, or the contents of password,
  one-time-code or payment-card fields, and agents cannot type into those
  fields. Screenshots black out those fields. In a visible tab this needs
  Biclutch's DevTools connection to the tab, and without it no screenshot is
  taken.
- **Risky steps ask you first.** Unless you turn this off in Settings >
  Agents, a step that would buy, pay, send, post, delete or agree to something
  asks you first, and a file upload always asks. Biclutch spots such steps
  by the words in their names, from a list in 15 languages: English, German,
  French, Spanish, Italian, Portuguese, Dutch, Polish, Turkish, Russian,
  Indonesian, Japanese, Chinese, Korean and Hindi. A button worded in a way
  the list doesn't cover, or named only in another language, is not asked
  about.
- **What the agent does with page content is up to the agent.** The text,
  element list and screenshots of the tabs it uses are sent to the agent you
  connected. If that agent uses an online AI service, that service's privacy
  policy applies to what it receives.
- **The built-in assistant** is the one case where Biclutch itself sends page
  content to an AI service. When you use it, your messages and what it reads
  (page text, element lists, screenshots, and the titles and addresses of the
  tabs it works with) go to the provider you chose in Settings: Anthropic,
  OpenAI, Google (Gemini), OpenRouter, an address you entered, or a server on
  your own computer (Ollama, LM Studio). That provider's privacy policy
  applies, and it decides what the assistant does: the assistant works in the
  tabs you hand over and in tabs it or another connected agent opens, where
  your sign-ins apply. It never gets your cookies or the contents of
  password, one-time-code or payment-card fields. Ollama, LM Studio and an
  address you enter that is on this computer (such as localhost or
  127.0.0.1) are used only after you confirm in Settings that you run that
  server yourself. A host name that only DNS points to this computer is not
  recognised as one. Your API key goes only to the provider it was entered
  for. A key for an address you entered, or for Ollama or LM Studio, goes
  only to the exact address it was saved for. Nothing is sent until you set
  it up and send a message, apart from the model list and test request you
  start from Settings.
- **Background tabs.** An agent can open a tab in the background, which runs
  in the Obscura engine, a separate program on your computer. Biclutch copies
  that site's cookies from your normal windows (never a private one) into
  the engine, on your computer only. When a tab agents can use is open on
  the same address (such as `https://www.example.com`), that address's
  local storage is copied too. Cookies a site set while it was embedded in
  another site (partitioned cookies) are not copied. The engine loads pages
  itself: Biclutch's ad and tracker blocking and Secure DNS do not apply
  there, and its name lookups go through your system's normal DNS. If you
  take a background tab over, or the agent brings it to the front, that
  site's cookies are copied back into Biclutch, but only while the tab is
  still on the site it opened on.

In "Just browse" mode the agent connection and the engine are off and
nothing listens on your computer. The built-in assistant sends no messages
then: switching to Just browse stops it and closes its panel.

## Network connections Biclutch makes

- Websites you visit and everything they load, and the search engine you chose
  (DuckDuckGo by default) when you type a search. Address-bar suggestions
  come only from your history and bookmarks; Biclutch sends no suggestion
  requests.
- Secure DNS: by default ("When available"), website names are looked up
  through Cloudflare's DNS-over-HTTPS resolver (`cloudflare-dns.com`), from
  the moment Biclutch starts, and through your system's DNS when that
  resolver can't be reached. In Settings you can pick another provider, make
  it strict, or turn it off.
- Website icons, from the address each site names for its icon. They load in
  the same window's session, so a private window's icons stay in that window.
- Downloads, straight from the file's server. Turbo download opens several
  connections to that server with your cookies for that site, through the
  same Secure DNS and proxy, as a normal download would.
- The built-in assistant's provider, only when you use the assistant: each
  message you send it, with what it reads (only in "Browse with agents"
  mode), and the model list and test request you start from Settings, in
  either mode (see Agents above).
- The background tabs' engine, only in "Browse with agents" mode and only
  when an agent opens a background tab (see Agents above).
- Spellcheck dictionaries, **only if you turn spellcheck on** (Settings >
  Privacy > Spellcheck; it is off by default). Chromium then downloads
  dictionaries from Google's servers (`redirector.gvt1.com`) for your
  system's languages that it has one for, or for US English. While
  spellcheck is off, Biclutch makes no such request.
- Update check, **only if you turn it on** (Settings > Privacy > Check for
  updates; it is off by default). At most once a day Biclutch asks GitHub
  (`api.github.com`) for the latest Biclutch release. The request carries no
  cookies, no account, no identifier and nothing about your browsing: only
  the user agent `Biclutch`, a fixed language (`en`) and the generic headers
  every browser request has. GitHub sees your IP address, as with any
  request. If a newer version exists, Settings shows a link to
  its release page; Biclutch never downloads or installs anything itself.
  While the check is off, Biclutch makes no such request at all.

## Privacy settings and protections

- **WebRTC**: by default sites can't learn this computer's addresses on your
  home, office or VPN network through WebRTC (Settings > Privacy > Hide your
  local network address from WebRTC). Video calls keep working.
- **Third-party cookies**: allowed by default, because signing in through
  another site (single sign-on, embedded sign-in) needs them. Turn on
  Settings > Privacy > Block third-party cookies to stop sites embedded in a
  page from using their cookies; restart Biclutch for it to cover those sites'
  scripts as well. If Biclutch started with it on, turning it off takes a
  restart.
- **No silent access**: sites can't use motion sensors, idle detection, your
  installed fonts list, multi-screen details, the clipboard's contents, or
  USB, HID, serial and Bluetooth devices, and Biclutch removes the battery
  status API from the pages you load. Camera, microphone, location,
  notifications and MIDI ask you first and remember your answer per site.
  Until you allow a site your camera or microphone, it can't see the names
  of your cameras, microphones and speakers either. A private window asks
  again even where you said Allow in a normal window (a Block still
  applies), and forgets its answers when it closes. It refuses
  notifications without asking.
- **Clear browsing data > Cookies** (Settings > Privacy) removes cookies and
  all site storage; the cache is a separate choice. The shield's "Clear
  cookies & site data" removes the cookies of the site you're on (its
  subdomains too) and all site storage of the page's own address, such as
  `https://www.example.com` (not `https://mail.example.com`), then reloads
  the page. A page that stays open while you clear, in this or another tab,
  can save what it still holds in memory again; close the site's other tabs
  first for a clean start.
- **Downloads an agent starts** wait for you to allow them in the tab's agent
  bar, and are deleted if you don't (no answer counts as no). Downloads that
  may be the agent's are asked about the same way. That is one that starts
  in the minute after an agent stops using a tab, because the agent's last
  click may have started it. It is also one in a tab that a page opened from
  a tab an agent can use, when the agent doesn't get the new tab: because
  agents can't use that site, or because the page opened it after your own
  click there (in a tab you handed over, say). Pop-ups that those tabs open
  count too, however many steps on: while the agent holds the tab they
  started from, for a minute after it lets go, and at least a minute after
  each one opens. The agent isn't told about those downloads. If that tab
  has closed, or you switched to Just browse, it is not saved. A question
  already showing when the agent lets go of the tab stays for the rest of
  its time, and no answer still counts as no. Downloaded programs show a
  warning before you open them.
- **Cookies on disk** are encrypted in the installed app with your operating
  system's key store: the Keychain on macOS, DPAPI on Windows, and the Secret
  Service (GNOME Keyring, KWallet) on Linux. On Linux without a keyring, or
  when Biclutch can't reach it, Chromium uses a fixed key instead, which only
  obscures the values. Development runs (`npx electron .`) keep them in plain
  text.

## What Biclutch does not do

- No telemetry, analytics, usage statistics or advertising identifiers.
- No crash reports are uploaded.
- No update checks or dictionary downloads unless you turn them on (see
  above), and no filter-list downloads: the ad-blocking rules are compiled in
  when Biclutch is built.

## Contact

Dhiva Labs, reachout@dhivalabs.com
