# Biclutch Privacy Policy

Last updated: 10 December 2026 (draft, before first release)

Biclutch is a desktop web browser made by Dhiva Labs. It has no accounts, no
sync and no servers run by Dhiva Labs. **Dhiva Labs does not collect, receive
or store any information about you or your browsing.**

## What Biclutch stores on your device

Everything below stays in Biclutch's user-data folder on your device:

- Browsing history (page addresses, titles, visit counts), bookmarks, open tabs
  for session restore, settings and per-site permission decisions, and the
  download list. Private windows record no history and keep no tabs.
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

## What Biclutch does not do

- No telemetry, analytics, usage statistics or advertising identifiers.
- No crash reports are uploaded.
- No update checks of its own, and no filter-list downloads: the ad-blocking
  rules are compiled in when Biclutch is built.

## Contact

Dhiva Labs, reachout@dhivalabs.com
