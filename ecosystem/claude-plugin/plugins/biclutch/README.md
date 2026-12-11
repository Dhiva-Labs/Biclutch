# Biclutch plugin for Claude Code

Lets Claude Code work in the tabs you hand over in
[Biclutch](https://github.com/Dhiva-Labs/Biclutch): read pages, click, type
and fill forms in your signed-in sessions, without ever seeing your passwords
or cookies.

## What it adds

- `.mcp.json`: the `biclutch` MCP server, started with `node` from `server/`.
  The bridge reads Biclutch's own settings for the port and token each time,
  so the token never lands in Claude Code's config.
- `server/`: a copy of the `biclutch-mcp` bridge, written by `build.js` in the
  marketplace folder. It runs from the plugin's own folder, so a project you
  open can never put its own program in its place, and it downloads nothing.
- `skills/biclutch`: when and how to use Biclutch's tools (`list_tabs` first,
  snapshot refs, background tabs for reading, approvals for risky actions, and
  never asking for passwords).

## Requirements

- Biclutch running in **Browse with agents** mode before the Claude Code
  session starts. If it was off, switch it on, then reconnect the server from
  `/mcp` (select `plugin:biclutch:biclutch`, then **Reconnect**).
- Node.js 18 or later.

## Install

```
/plugin marketplace add Dhiva-Labs/biclutch-plugins
/plugin install biclutch@biclutch
```

See the [marketplace README](../../README.md) for details and troubleshooting.

## License

[MIT](LICENSE) © Dhiva Labs
