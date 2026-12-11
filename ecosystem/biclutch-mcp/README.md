# biclutch-mcp

Connect your AI apps to Biclutch, the desktop browser where you browse and
sign in yourself, then hand tabs to your AI agents. This package is a small
MCP server over stdio. Your AI app starts it with `npx -y biclutch-mcp`, and
it forwards the app's messages to the Biclutch running on your computer.

- Agents can use only the tabs you hand over, or the tabs they open themselves.
  They never see your passwords or cookies, and they never type into password or
  payment fields.
- The connection token stays in Biclutch's own settings. It is read fresh for
  every message and never goes into your AI app's settings or onto a command line.
- No dependencies. Node.js 18 or later.

## Requirements

1. **Biclutch is running**, in **Browse with agents** mode. Switch with the
   Browse / Agents switch in the toolbar, or with Ctrl+Shift+M (Cmd+Shift+M on
   a Mac). In Just browse mode nothing listens on your computer, and every
   request gets the error "Biclutch is not running with "Browse with agents"
   turned on."
2. **Node.js 18 or later**, so that `npx` is available to your AI app.
3. **A tab handed over.** Click the two-rings button in Biclutch's toolbar on
   the tab you want your agent to use.

You may not need this package at all: Biclutch can connect most of these apps
for you with its own built-in bridge (no Node.js needed). Open
`biclutch://connect` (in the toolbar menu, **Connect AI apps…**). Use
`npx -y biclutch-mcp` when you set an app up yourself, or through the Biclutch
plugin or extension for that app.

**Folders you do not trust:** `npx` runs a `biclutch-mcp` that the current
folder provides (its `package.json` or `node_modules/.bin`, or a registry set in
its `.npmrc`) before the published one, and command-line apps such as Claude
Code, Codex and Gemini CLI start MCP servers in the folder you work in. So a
cloned repository could run its own program in place of this one. Prefer
Biclutch's own bridge from `biclutch://connect` for those apps, which does not
use `npx`. The Biclutch plugin for Claude Code and the extensions for Claude
Desktop and VS Code never run `npx` in your project folder.

## Add it to your AI app

Every app below gets the same thing: a stdio server named `biclutch` that runs
`npx -y biclutch-mcp`.

### Claude Code

```bash
claude mcp add --scope user biclutch -- npx -y biclutch-mcp
```

### Codex (CLI and IDE extension)

```bash
codex mcp add biclutch -- npx -y biclutch-mcp
```

Or in `~/.codex/config.toml`, which the Codex CLI, the IDE extension and the
ChatGPT desktop app share:

```toml
[mcp_servers.biclutch]
command = "npx"
args = ["-y", "biclutch-mcp"]
# The first run downloads the package; give it longer than the 10 s default.
startup_timeout_sec = 30
# Biclutch ends a tool call after 60 s itself and says why.
tool_timeout_sec = 90
```

### Cursor

`~/.cursor/mcp.json` (all projects) or `.cursor/mcp.json` (one project):

```json
{
  "mcpServers": {
    "biclutch": {
      "command": "npx",
      "args": ["-y", "biclutch-mcp"]
    }
  }
}
```

### VS Code (GitHub Copilot agent mode)

```bash
code --add-mcp '{"name":"biclutch","type":"stdio","command":"npx","args":["-y","biclutch-mcp"]}'
```

Or in `.vscode/mcp.json` in a workspace:

```json
{
  "servers": {
    "biclutch": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "biclutch-mcp"]
    }
  }
}
```

### Windsurf / Devin Desktop

Windsurf was renamed Devin Desktop in June 2026. The surest way to find the
right file is to let the app open it: in Devin Desktop, **Customize** >
**MCPs** > **This computer** can open its config file.
Current builds document the user file as `~/.config/devin/mcp_config.json`
(`$XDG_CONFIG_HOME/devin/mcp_config.json` when that is set,
`%APPDATA%\devin\mcp_config.json` on Windows). Windsurf builds from before the
rename used `~/.codeium/windsurf/mcp_config.json`. The entry is the same in
either file:

```json
{
  "mcpServers": {
    "biclutch": {
      "command": "npx",
      "args": ["-y", "biclutch-mcp"]
    }
  }
}
```

The Devin CLI uses the same user file:
`devin mcp add -s user biclutch -- npx -y biclutch-mcp`.

### Gemini CLI

```bash
gemini mcp add --scope user biclutch npx -- -y biclutch-mcp
```

The `--` keeps `-y` from being read as a Gemini CLI option. Or in
`~/.gemini/settings.json`:

```json
{
  "mcpServers": {
    "biclutch": {
      "command": "npx",
      "args": ["-y", "biclutch-mcp"]
    }
  }
}
```

### Google Antigravity

Open Antigravity's MCP server settings and edit the raw config (the menu and
the file's location vary by version), then add:

```json
{
  "mcpServers": {
    "biclutch": {
      "command": "npx",
      "args": ["-y", "biclutch-mcp"]
    }
  }
}
```

### Zed

In Zed's `settings.json`:

```json
{
  "context_servers": {
    "biclutch": {
      "command": "npx",
      "args": ["-y", "biclutch-mcp"]
    }
  }
}
```

### Claude Desktop

`claude_desktop_config.json` (Settings > Developer > Edit Config):

```json
{
  "mcpServers": {
    "biclutch": {
      "command": "npx",
      "args": ["-y", "biclutch-mcp"]
    }
  }
}
```

Restart Claude Desktop afterwards. The Biclutch extension for Claude Desktop
does the same in one click.

### Windows

Some apps cannot start `npx` directly on Windows. If the server does not start,
use `"command": "cmd"` with `"args": ["/c", "C:\\Program Files\\nodejs\\npx.cmd", "-y", "biclutch-mcp"]`,
with the full path that `where npx` prints. Do not write a bare `npx` after
`/c`: `cmd` looks for it in the folder the app starts in first, where a cloned
repository could have put its own `npx.cmd`.

## Settings file

biclutch-mcp reads the port and token of Biclutch's local server from
Biclutch's `settings.json`:

| System | Location |
|---|---|
| Linux | `$XDG_CONFIG_HOME/Biclutch/settings.json`, or `~/.config/Biclutch/settings.json` |
| Linux, Snap Store build | `~/snap/biclutch/current/.config/Biclutch/settings.json` (used when the file above does not exist, or when the Snap build is the one running) |
| macOS | `~/Library/Application Support/Biclutch/settings.json` |
| Windows | `%APPDATA%\Biclutch\settings.json` |

If you start Biclutch with `--profile-dir`, point the bridge at that profile
with the `BICLUTCH_SETTINGS` environment variable, for example:

```bash
claude mcp add --scope user biclutch -e BICLUTCH_SETTINGS=/path/to/profile/settings.json -- npx -y biclutch-mcp
```

`npx -y biclutch-mcp --help` shows which file it reads on your computer.

## Troubleshooting

- **"Biclutch is not running with "Browse with agents" turned on."** Start
  Biclutch and switch to Browse with agents. The details (which file, which
  port) are written to the AI app's MCP log, on stderr. If Biclutch is open
  and in Browse with agents mode but the log says agent-server.json is
  missing, names a process that is not running, or names another port,
  restart Biclutch.
- **"Biclutch rejected the connection token."** The token changed (for
  example after **Regenerate** next to the token in Settings > Agents) while a request
  was on its way. Try again; the bridge reads the new token on the next message.
- **"Biclutch must be updated or restarted before it can connect."** The
  Biclutch that is running is older than this package. Update Biclutch, or quit
  and reopen it if you just updated.
- **"The program on Biclutch's port did not prove it is Biclutch"**: the token
  was not sent. Quit and reopen Biclutch. If another program holds the port,
  Biclutch moves to a new one and makes a new token.
- **Tools say the tab is not available.** Hand the tab over with the two-rings
  button first. Private windows, Biclutch's own pages and blocked sites are
  never available to agents.

## How it works

The MCP client writes newline-delimited JSON-RPC to the bridge's stdin. For
every message the bridge reads `settings.json`, checks that Biclutch is in
agents mode, and posts the message to `http://127.0.0.1:<port>/mcp` with the
token as a Bearer header, then writes the reply to stdout.

Before it sends the token, the bridge reads `agent-server.json`, which
Biclutch writes next to `settings.json` while its agent server is listening.
The process it names must be running, and its port must match the settings.
If not, the bridge answers that Biclutch is not running: after Biclutch quits,
another program could be waiting on that port for the token.

A running process is not proof enough (after a crash its number can belong to
any other program), so the server must also prove that it knows the token
before the token is sent: the bridge posts a fresh random nonce to
`/mcp-hello`, and Biclutch answers with an HMAC-SHA256 of the nonce keyed with
the token. Only then, and only on that same connection, does the bridge send
the token. An older Biclutch without `/mcp-hello`, or any other program, gets
nothing.

It connects straight to `127.0.0.1`, never through a proxy (`HTTP_PROXY`,
`HTTPS_PROXY` and `NODE_USE_ENV_PROXY` are ignored), never guesses a port,
never follows a redirect and never sends an `Origin` header. stdout carries only JSON-RPC; diagnostics go to stderr. The bridge is
the same code that ships inside Biclutch as `biclutch --mcp-stdio`.

## License

MIT
