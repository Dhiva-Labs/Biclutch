# Changelog

All notable changes to Biclutch. Versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added

- First-launch choice between "Just browse" and "Browse with agents", changeable in Settings.
- Agent hand-off: a toolbar button hands the current tab to your AI agent, a violet bar shows what it is doing, and Take back ends its access at once.
- A local MCP server (127.0.0.1 only, bearer token) with tools to list, open and navigate tabs, read pages, click, type, select, scroll, wait and take screenshots.
- Agents never see cookies or the contents of password, one-time-code and payment-card fields, and cannot type into them. Private windows, internal pages and blocked sites are off limits.
- Biclutch name, icon and colours.

### Changed

- Built from Flint Browser 1.0.1 (standard edition): ad and tracker blocking, secure DNS, turbo downloads, reader mode and private windows carry over. The BitTorrent client and media grabber are not included.
- Electron 43.8 or later.
