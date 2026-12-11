# Biclutch plugins for Claude Code

A Claude Code plugin marketplace for [Biclutch](https://github.com/Dhiva-Labs/Biclutch),
the desktop browser by Dhiva Labs where you browse and sign in yourself, then
hand tabs to your AI agents. They continue in your signed-in tabs without ever
seeing your passwords or cookies, and you can take a tab back at any moment.

It holds one plugin, `biclutch`, which gives Claude Code:

- **Biclutch's browser tools** through a local MCP server: list the tabs you
  handed over, read pages, click, type, fill forms, upload files (Biclutch
  always asks you first), answer page dialogs, scroll, open tabs in the
  background, and give tabs back.
- **A skill** that teaches Claude how to use them well: find tabs with
  `list_tabs` first, act on snapshot refs, use background tabs for reading,
  wait for your go-ahead on risky actions, and never ask for your passwords.

## Requirements

- **Biclutch**, running, in **Browse with agents** mode before you start the
  Claude Code session. Choose it on the welcome page, flip the
  **Browse | Agents** switch in the toolbar, or press Ctrl+Shift+M
  (Cmd+Shift+M on a Mac).
- **Node.js 18 or later**, so that Claude Code can start the connection with
  `node`.
- **Claude Code** with plugin support.

## Install

In a Claude Code session:

```
/plugin marketplace add Dhiva-Labs/biclutch-plugins
/plugin install biclutch@biclutch
```

Or from your shell:

```bash
claude plugin marketplace add Dhiva-Labs/biclutch-plugins
claude plugin install biclutch@biclutch
```

On Claude Code 2.1.275 or later you can do both in one step:

```
/plugin install biclutch --marketplace Dhiva-Labs/biclutch-plugins
```

Switch Biclutch to **Agents** first, then start a new session or run
`/reload-plugins` to load the plugin. `/mcp` then lists the
`plugin:biclutch:biclutch` server as connected. If it shows as failed, see
[Troubleshooting](#troubleshooting).

## Use it

1. Switch Biclutch to **Agents** before you start the Claude Code session.
   Claude Code connects to the server once, when the session starts; if
   Biclutch is off or in Just browse mode then, the server stays failed until
   you reconnect it (see [Troubleshooting](#troubleshooting)).
2. Sign in to a site in Biclutch, the usual way.
3. Click the two-rings button in Biclutch's toolbar. The tab turns violet: your
   agent can use it.
4. Ask Claude, for example: "In the tab I handed you, find last month's
   invoices and list their totals."
5. Click **Take back** in the violet bar whenever you want.

Claude can also open its own tabs, including background tabs that run in a
hidden local engine with the site's sign-in copied in, so your window is left
alone while it reads.

## How the connection works

The plugin starts its own copy of a small stdio bridge, the same code as the
npm package [`biclutch-mcp`](https://www.npmjs.com/package/biclutch-mcp),
with `node` from the plugin's `server/` folder. It never uses `npx`: Claude
Code starts plugin servers in the folder you work in, and there `npx` would
run whatever `biclutch-mcp` that folder provides. For each message the bridge
reads Biclutch's `settings.json` for this install's port and connection token,
and forwards the message to Biclutch on `127.0.0.1` only, never through a
proxy.

- Your token is never written into Claude Code's config or onto a command line.
- Before the token is sent, the program on Biclutch's port must prove that it
  knows the token. If it cannot (an older Biclutch, or another program left on
  the port after Biclutch crashed), nothing is sent.
- If Biclutch is not running in Browse with agents mode, the bridge sends
  nothing anywhere and answers with a message asking you to turn it on. When
  that happens as the session starts, Claude Code marks the server as failed
  and shows the message in `/mcp`; later in the session, Claude gets it as the
  tool's result.

The bridge finds `settings.json` here:

| OS | Location |
|---|---|
| Linux | `$XDG_CONFIG_HOME/Biclutch` or `~/.config/Biclutch` |
| macOS | `~/Library/Application Support/Biclutch` |
| Windows | `%APPDATA%\Biclutch` |

If you start Biclutch with `--profile-dir`, set `BICLUTCH_SETTINGS` to that
profile's `settings.json` in the environment you start Claude Code from.

## What your agent can and cannot do

- It can use only tabs you handed over, or tabs it opened itself.
- It never sees passwords or cookies, and never types into password, one-time
  code or payment fields. Those are always yours to fill in.
- Clicks and submits that buy, pay, send, post, delete or agree to something
  wait for you to allow them in Biclutch (**Ask before risky actions** in
  Settings > Agents, on by default).
- Private windows, Biclutch's own pages and the sites on your blocked list are
  out of its reach.

## Troubleshooting

Claude Code starts the plugin's server once, when the session starts. If that
first connection fails, the server stays failed for the whole session, even
after you fix the cause. To bring it back, fix the cause, then in Claude Code
run `/mcp`, select `plugin:biclutch:biclutch` and choose **Reconnect** (or
run `/mcp reconnect all` on Claude Code 2.1.284 or later). Starting a new
session does not help for 15 minutes: Claude Code skips a plugin server whose
connection failed less than 15 minutes earlier. `claude -p` runs skip it the
same way; wait 15 minutes, or reconnect it once from `/mcp` in an interactive
session with the same `CLAUDE_CONFIG_DIR`, and the next run tries again.

- **"Biclutch is not running with Browse with agents turned on"**: open
  Biclutch and switch it to **Agents**. If `/mcp` shows the server as failed,
  reconnect it as described above. If the message comes back as a tool result
  instead, Claude can simply try again.
- **"Skipping connection (recent failure cached; ...)"** in `/mcp`: the server
  failed to connect less than 15 minutes ago. Fix the earlier cause, then
  reconnect it as described above.
- **"No tabs are available to you"**: hand a tab over with the two-rings button.
- **Biclutch's tools show up twice**: you also added Biclutch to Claude Code
  another way, from Biclutch's **Connect your AI apps** page or with
  `claude mcp add biclutch`. Keep one: remove the other entry with
  `claude mcp remove biclutch` (run it in the same folder if you added it
  without `--scope user`), or uninstall this plugin.
- **The server fails to start**: check that `node --version` prints 18 or
  later and that `node` is on the `PATH` Claude Code starts with, then
  reconnect it as described above.
- **"Biclutch must be updated or restarted before it can connect."**: the
  Biclutch that is running is older than this plugin. Update Biclutch, or quit
  and reopen it if you just updated.
- **"The program on Biclutch's port did not prove it is Biclutch"**: the token
  was not sent. Quit and reopen Biclutch; if the port is taken, it moves to a
  new one and makes a new token.

## License

[MIT](LICENSE) © Dhiva Labs
