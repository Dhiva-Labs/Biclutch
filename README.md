# Biclutch

**You browse and sign in. Your agents continue where you left off.**

Biclutch is a desktop web browser by Dhiva Labs for people who work with AI
agents. You use it like any browser and sign in to sites yourself. When you
want help, hand a tab to your agent with one click: it continues in that
signed-in tab without ever seeing your password or your cookies, and you can
take the tab back at any moment.

## Two ways to use it

On first launch Biclutch asks how you want to use it. You can change this any
time in Settings.

| | **Just browse** | **Browse with agents** |
|---|---|---|
| Fast, private browsing, ad and tracker blocking, secure DNS, reader mode | ✅ | ✅ |
| Hand a tab to your AI agent | — | ✅ |
| Local agent connection (MCP) | Off: nothing listens on your computer | On `127.0.0.1` only, token protected |

## How hand-off works

1. Sign in to a site yourself, the usual way.
2. Click the two-rings button in the toolbar. The tab turns violet: your agent can use it.
3. Your agent reads the page and clicks, types and scrolls in it with real input.
   A violet bar shows its latest action.
4. Click **Take back** in the bar, or the two-rings button again, whenever you want.

Agents can only use tabs you handed over, or tabs they opened themselves. They
can never use private windows, Biclutch's own pages, or sites on your blocked
list, and they never type into password or payment fields.

## Connect an agent

Turn on **Browse with agents**, then copy the connection details from the
welcome page or **Settings > Agents**. For Claude Code:

```bash
claude mcp add --transport http biclutch http://127.0.0.1:47821/mcp --header "Authorization: Bearer <token>"
```

Any MCP client that supports HTTP servers works the same way. The full design
is in [docs/agent-mode.md](docs/agent-mode.md).

## Build from source

```bash
npm install
npm run build:engine   # compile the ad-block engine from EasyList/EasyPrivacy/uBlock Origin
npm run build:icons
npm start
```

Tests: `npm test` (unit) and `npm run smoke` (in-app checks, including the
agent connection end to end).

Installers: `npm run dist` builds packages for the machine you run it on.

## Architecture

Biclutch is an Electron app built on [Flint Browser](https://github.com/Dhiva-Labs/FlintBrowser):
every tab is an isolated, sandboxed Chromium `WebContentsView`. The agent
connection is an MCP server inside the app (`src/main/agent/`). Page reading
runs in an isolated JavaScript world the page cannot see, and input reaches the
page as trusted browser events.

Planned: a built-in AI panel, and a background mode that runs agent work in the
lightweight [Obscura](https://github.com/h4ckf0r0day/obscura) engine with your
session copied in locally.

## License

[MIT](LICENSE) © Dhiva Labs. See [THIRD_PARTY_NOTICES](THIRD_PARTY_NOTICES.md)
for bundled open-source components.
