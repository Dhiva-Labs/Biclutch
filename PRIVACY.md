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
  it found. Private windows record no history and keep no tabs.
- Cookies, site storage and cache, kept by the Chromium engine.
- In "Browse with agents" mode: the agent connection token and your blocked
  sites list. The settings file that holds them is readable only by your user
  account on Linux and macOS.

## Agents

When you choose "Browse with agents", Biclutch runs a connection point for AI
agents (an MCP server) that listens only on your own computer (`127.0.0.1`)
and accepts only requests that carry your token.

- **Agents see only what you hand them.** An agent can read and act on a tab
  only after you hand it over, or on a tab the agent opened itself, until you
  take it back. It can never use private windows, Biclutch's own pages, or
  sites on your blocked list.
- **Passwords, payment details and cookies stay with you.** Biclutch never
  gives an agent your cookies, stored site data, or the contents of password,
  one-time-code or payment-card fields, and agents cannot type into those fields.
- **What the agent does with page content is up to the agent.** The text,
  element list and screenshots of a tab you hand over are sent to the agent you
  connected. If that agent uses an online AI service, that service's privacy
  policy applies to what it receives. Biclutch does not send it anywhere else.

In "Just browse" mode the agent connection is off and nothing listens on your
computer.

## Network connections Biclutch makes

- Websites you visit and everything they load, and the search engine you chose
  (DuckDuckGo by default) when you type a search.
- Secure DNS: by default, website names are looked up through Cloudflare's
  DNS-over-HTTPS resolver. You can pick another provider or turn it off in Settings.
- Website icons, from the sites you visit.
- Downloads, straight from the file's server. Turbo download opens several
  connections to that server with your cookies for that site, as a normal
  download would.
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
  status API from the pages you load. Camera, microphone, location, notifications and MIDI ask you
  first and remember your answer per site.
- **Downloads an agent starts** wait for you to allow them in the tab's agent
  bar, and are deleted if you don't (no answer counts as no). A download
  that starts in the minute after an agent stops using a tab, or in a tab
  that a page the agent was using opened on a site agents can't use, is
  asked about the same way, because the agent's last click may have started
  it. The agent isn't told about those downloads. If that tab has closed, or
  you switched to Just browse, it is not saved. A question already showing
  when the agent lets go of the tab stays for the rest of its time, and no
  answer still counts as no. Downloaded programs show a warning before you
  open them.
- **Cookies on disk** are encrypted in the installed app with your operating
  system's key store: the Keychain on macOS, DPAPI on Windows, and the Secret
  Service (GNOME Keyring, KWallet) on Linux. On Linux without a keyring, or
  when Biclutch can't reach it, Chromium uses a fixed key instead, which only
  obscures the values. Development runs (`npx electron .`) keep them in plain
  text.

## What Biclutch does not do

- No telemetry, analytics, usage statistics or advertising identifiers.
- No crash reports are uploaded.
- No update checks unless you turn them on (see above), and no filter-list
  downloads: the ad-blocking rules are compiled in when Biclutch is built.

## Contact

Dhiva Labs, reachout@dhivalabs.com
