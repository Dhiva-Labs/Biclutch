# Changelog

## 0.1.0

First release.

- Registers Biclutch's MCP server with VS Code 1.101+ through the MCP server
  definition API (and with Cursor through its extension API). The server runs
  `npx -y biclutch-mcp`, or the Biclutch app if you set `biclutch.command`.
- **Biclutch: Check connection** starts the bridge once and says whether
  Biclutch answered, or what to fix.
- **Biclutch: Show setup help** opens a short guide.
- Settings `biclutch.command`, `biclutch.args` and `biclutch.settingsFile`,
  user settings only.
