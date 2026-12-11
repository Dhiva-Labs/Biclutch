# Biclutch on a real browser engine — plan (a separate project)

Biclutch 0.1 is built on Electron. Google refuses sign-in from Electron-based
browsers, YouTube rejects some streams from an embedded Chromium that is a few
versions behind Chrome, and there is no DRM. This plan is for a version where
all of that works. It is a separate project: Biclutch 0.1 is released as it is
and stays in maintenance while this is built.

## Goal

Everything a person expects from a browser works: Google sign-in, YouTube,
DRM streaming (Netflix, Spotify), and ordinary sites, together with
Biclutch's agent hand-off, approvals and never-expose rules.

## Engine

Only a real browser engine is accepted by Google, so this means leaving
Electron.

- **Recommended: a Firefox fork on desktop, GeckoView on Android.** It builds
  in under an hour on one machine, interface-only changes build in minutes,
  and one engine covers desktop and mobile.
- **Fallback: a Chromium fork.** Best site compatibility, but a build needs
  about 100 GB of disk and hours, and it must be rebased every month.
- Not options: CEF and system webviews are refused the same way Electron is.

What stays a cost either way: a few sites support only Chrome, and the engine
must be updated every month.

## What carries over

The agent side is not tied to Electron and is kept: the local MCP server and
stdio bridge, the 22 tools, the policy rules (sensitive fields, blocked sites,
upload paths), approvals, the assistant's providers, the connect hub and the
ecosystem packages. The toolbar, windows and page driver are rewritten for
the new engine.

## Phases

1. **Proof (2–3 days).** On a stock build of the engine, confirm four things
   before committing: Google sign-in works (done by a person), the YouTube
   video that fails today plays, a DRM test plays, and an agent can click and
   type in a tab while password fields stay hidden. If any fails, evaluate
   the Chromium fork instead.
2. **Agent core (2–3 weeks).** Attach the existing agent service to the new
   engine; all 22 tools; the unit tests for policy and tools pass; the smoke
   suite is ported.
3. **Interface (2–3 weeks).** The Browse | Agents switch, hand-off button,
   approval bar, activity page, assistant panel and connect page. Tabs,
   downloads, private windows and a password manager come from the engine.
4. **Privacy defaults (1 week).** Telemetry and vendor services off, strict
   tracking protection, secure DNS, and uBlock Origin for ad blocking.
5. **Background tabs.** A hidden instance of the same engine replaces
   Obscura, so sites behave the same in the background and the Obscura
   licence question goes away.
6. **Installers, updates, security review, release (2 weeks).**
7. **Mobile.** Move Biclutch Mobile to GeckoView.

Realistic total: 2–3 months.

## Open questions for the proof

- Whether a fork keeps Widevine (DRM) working without its own agreement
  with Google.
- How agents get trusted input and isolated page access: WebDriver BiDi,
  or privileged code inside the fork.
- Branding: the fork cannot use the Firefox name or logo.
- How Biclutch Vault (docs/vault-plan.md) fits with the engine's own
  password manager.
