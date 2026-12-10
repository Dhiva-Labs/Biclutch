# Biclutch setup

Biclutch is a desktop browser. You browse and sign in yourself, then hand a
tab to an AI agent, which carries on in that tab without seeing your
passwords. This extension lets the agents in this editor use the tabs you
hand over.

## 1. Get Biclutch ready

1. Install and open Biclutch.
2. Switch it to **Browse with agents**: the **Agents** half of the switch in
   its toolbar, or `Ctrl+Shift+M` (`Cmd+Shift+M` on a Mac).
3. On a tab you want the agent to use, click the two-rings button (**Hand this tab to your agent**). You can take
   it back at any time.

## 2. Use it here

- **VS Code**: open Chat in Agent mode. Biclutch is in the MCP server list
  (run **MCP: List Servers** from the Command Palette). Start it if it is not
  running, and allow it when VS Code asks.
- **Cursor**: Biclutch shows up in Cursor Settings, under MCP, as a server
  added by an extension. If it shows no tools, turn it off and on again.
- **Google Antigravity** does not start MCP servers from extensions, and other
  editors (Windsurf and others) may not either. Add Biclutch with the
  **Connect your AI apps** page in Biclutch (menu > Connect AI apps), or add
  this server to the editor's own MCP settings by hand:

  ```json
  { "mcpServers": { "biclutch": { "command": "npx", "args": ["-y", "biclutch-mcp"] } } }
  ```

## 3. Check it

Run **Biclutch: Check connection** from the Command Palette. It starts the
bridge once and tells you whether Biclutch answered, or what to fix:
Biclutch not running, set to Just browse, or the bridge not starting.

## What starts

The editor runs `npx -y biclutch-mcp`, a small bridge that needs Node.js 18 or
later. To use the Biclutch app instead of `npx`, set **Biclutch: Command** in
your user settings to the app (for example `/snap/bin/biclutch` or
`C:\Users\you\AppData\Local\Programs\Biclutch\Biclutch.exe`) and leave
**Biclutch: Args** empty; `--mcp-stdio` is added for you. If you start
Biclutch with `--profile-dir`, add that too: `["--mcp-stdio",
"--profile-dir=/path/to/profile"]` for the app, or set **Biclutch: Settings
File** for `npx`. On Linux, if Biclutch only runs with `--no-sandbox` (an
AppImage on Ubuntu 24.04, for example), the bridge needs it too:
`["--mcp-stdio", "--no-sandbox"]`.

## Privacy

Biclutch's connection token stays on this computer. Only the bridge reads it,
from Biclutch's own settings file, and sends it to Biclutch at `127.0.0.1`.
This extension never reads it and never writes it into any settings.
