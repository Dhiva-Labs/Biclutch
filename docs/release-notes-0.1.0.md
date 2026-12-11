# Biclutch 0.1.0

The first release of Biclutch: a desktop browser you use yourself and can
hand a tab to an AI agent, which continues in your signed-in session without
ever getting your passwords or cookies.

## What is in it

- Browse normally, or switch to **Browse with agents** with one click.
- Hand a tab to your own agent (Claude Code, Claude Desktop, Codex and other
  MCP clients; one-click connect for nine apps) or to the built-in assistant
  (Claude, or an OpenAI-compatible provider, including one on your computer).
- 22 agent tools: reading pages, clicking, typing, forms, uploads, dialogs,
  frames, downloads, background tabs, and take-over so you continue where
  the agent stopped.
- Agents never see password, one-time-code or payment fields. Risky actions,
  uploads and downloads wait for your Allow.
- Ad blocking, secure DNS, private windows, no telemetry.

## Known limits

- **Google sign-in is refused.** Google does not accept browsers built on
  Electron. Sign in to Google in another browser.
- **Some YouTube videos stop mid-play** with "Something went wrong". Reloading
  does not reliably fix it. Other videos play normally.
- **No DRM**, so Netflix, Spotify and similar services do not play.
- **Background tabs** work well on about 9 of 22 sites tested; the agent can
  fall back to a normal tab.
- **Linux only for now** (x64 and arm64: .deb, AppImage and .tar.gz). Windows
  and macOS installers are not included, because the test suite does not pass
  on those systems yet.

A version on a real browser engine that removes the first three limits is
planned as a separate project: see `docs/next-engine-plan.md`.
