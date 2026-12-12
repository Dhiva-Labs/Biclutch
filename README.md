# Biclutch

**You browse and sign in. Your agents continue where you left off.**

Biclutch is a desktop web browser by Dhiva Labs for people who work with AI
agents. You use it like any browser and sign in to sites yourself. When you
want help, hand a tab to your agent with one click: it continues in that
signed-in tab without ever seeing your password or your cookies, and you can
take the tab back at any moment.

## Two ways to use it

On first launch Biclutch asks how you want to use it. You can switch any time
with the **Browse | Agents** switch in the toolbar, with **Ctrl+Shift+M**
(Cmd+Shift+M on macOS), from the menu, or in Settings. Switching to Just browse
takes back every tab you handed over or an agent opened, turns the agent
connection off, and stops the built-in assistant and closes its panel.

| | **Just browse** | **Browse with agents** |
|---|---|---|
| Fast, private browsing, ad and tracker blocking, secure DNS, reader mode | ✅ | ✅ |
| Hand a tab to your AI agent | — | ✅ |
| Built-in AI assistant | — | ✅ |
| Local agent connection (MCP) | Off: nothing listens on your computer | On `127.0.0.1` only, token protected |

## How hand-off works

1. Sign in to a site yourself, the usual way.
2. Click the two-rings button in the toolbar. The tab turns violet: your agent can use it.
3. Your agent reads the page and clicks, types, scrolls and fills in forms in
   it with real input. A violet bar shows its latest action.
4. Click **Take back** in the bar, or the two-rings button again, whenever you want.

Agents can only use tabs you handed over, or tabs an agent opened (any
connected agent, the built-in assistant included). They can never use private
windows, Biclutch's own pages, or sites on your blocked list, and they never
type into password or payment fields. Screenshots black out those fields; in a
visible tab this needs Biclutch's DevTools connection to the tab, and without
it no screenshot is taken. A step that would buy, pay, send, post, delete or
agree to something asks you first (you can turn this off in
**Settings > Agents**), and a file upload always asks you. Biclutch spots such
steps by the words in their names, from a list in 15 languages: English,
German, French, Spanish, Italian, Portuguese, Dutch, Polish, Turkish, Russian,
Indonesian, Japanese, Chinese, Korean and Hindi. A button worded in a way the
list doesn't cover, or named only in another language, is not asked about.

## Connect an agent

Turn on **Browse with agents**, then open **Connect your AI apps**
(`biclutch://connect`, also in the menu and in **Settings > Agents**; it opens by
itself the first time you turn agents on). One click adds Biclutch to:

Claude Code, Claude Desktop, Codex (CLI and IDE), Cursor, VS Code, Windsurf,
Gemini CLI, Google Antigravity and Zed.

Biclutch uses the app's own command where it has one (`claude mcp add`,
`codex mcp add`, `gemini mcp add`, `code --add-mcp`) and otherwise edits the
app's MCP settings file itself, changing only Biclutch's entry. Either way it
keeps a backup of the file first (`<file>.bak`, next to the real file when the
config is a link), leaving out an old Biclutch entry that held your token; an
app's own command may reformat its file (`code --add-mcp` does). Every app gets
the same small stdio command, never the HTTP address or your token. Biclutch
must be running in Browse with agents mode for the apps to use it.

Devin Desktop (Windsurf's new name) documents its user file as
`~/.config/devin/mcp_config.json`. The connect hub doesn't change that file,
so add the stdio command there by hand.

To set an app up by hand, copy the connection details from the welcome page
or **Settings > Agents**.

**Claude Code** (recommended): copy the stdio command from Settings. It has
`--scope user`, so Claude Code uses Biclutch in every folder (without it,
Biclutch is set up for the current folder only). It looks like this, with the
path of Biclutch on your computer:

```bash
claude mcp add --scope user biclutch -- "/path/to/biclutch" --mcp-stdio
```

Connect your AI apps sets up the same user-scope entry. A folder-only entry
shows there as "Added for one folder only"; Connect then adds it for every
folder.

Claude Code starts Biclutch's small stdio bridge, which reads the connection
token from Biclutch's settings each time. The token never appears on your
command line or in Claude Code's config. The bridge sends it only to a running
Biclutch that first proves it knows the token.

**Claude Desktop**: click **Connect** next to it in Connect your AI apps (or
**Add to Claude Desktop** in Settings > Agents). It adds Biclutch to Claude
Desktop's config and keeps a backup of the file. Then restart Claude Desktop.

**Other MCP clients**: use the same stdio command, or the HTTP endpoint
`http://127.0.0.1:<port>/mcp` with the header `Authorization: Bearer <token>`.
Each install picks its own port; Settings shows it.

The full design is in [docs/agent-mode.md](docs/agent-mode.md).

## Built-in assistant

In Browse with agents mode, click **Assistant** in the toolbar for a chat panel
beside the page. It works in the tabs you hand over and in tabs it or another
connected agent opens, with the same rules as any other agent. Choose a
provider in **Settings > Assistant**: Claude, OpenAI, Gemini, OpenRouter,
Ollama, LM Studio, or any other OpenAI-compatible server. When you use it,
your messages and what it reads in those tabs (page text and screenshots) go
to that provider, which decides what the assistant does. Ollama and LM Studio
run on your computer and need no API key. They, and any address on this computer you enter (such as localhost), are
used only after you confirm in Settings that you run that server yourself,
because whatever answers there runs the assistant. A host name that only DNS
points to this computer is not recognised as one. Keys are stored encrypted
with your system's keychain where available, and are never shown to web pages.
A key for Ollama, LM Studio or an address you entered goes only to the address
it was saved for. Details are in [docs/assistant.md](docs/assistant.md).

## Privacy and security

- **Ad and tracker blocking** and **secure DNS** are on from the start in
  Biclutch's tabs. (An agent's background tabs run in the Obscura engine,
  which has neither; see below.)
- **WebRTC can't reveal your local network address**: video calls work, but
  sites don't see this computer's LAN or VPN addresses.
- **Block third-party cookies** with one switch in **Settings > Privacy** (off
  by default, so signing in through another site keeps working).
- **No silent access** to motion sensors, idle detection, your installed
  fonts, other screens, the clipboard, battery status, or USB, HID, serial and
  Bluetooth devices. Camera, microphone, location and notifications ask first,
  and sites can't read your camera and microphone names until you allow them.
  Private windows ask again instead of reusing an Allow from a normal window
  (and refuse notifications), and their toolbar loads site icons in the
  private session.
- **Full screen shows a notice**: when a page goes full screen or hides the
  pointer, Biclutch says which site did it and that Esc gets you out.
- **Downloads your agent starts wait for you** to allow them, and downloaded
  programs show a warning before they open.
- **Hardened app**: the installed app can't be run as a plain Node.js runtime
  or debugged through `NODE_OPTIONS` and `--inspect`, and loads its code only
  from its own archive, which the macOS and Windows builds also check for
  changes (Electron can't check it on Linux yet). Cookies on disk are
  encrypted with your system's key store where there is one; on Linux without
  a keyring they are only obscured. See [docs/packaging.md](docs/packaging.md).
- **Nothing phones home.** No telemetry and no accounts. The update check is
  off unless you turn it on, and then only asks GitHub for the latest version
  once a day. Spellcheck is off too, because its dictionaries come from
  Google. Every connection Biclutch makes is listed in
  [PRIVACY.md](PRIVACY.md).

## Known limits

Biclutch is built on Electron, which some services do not accept:

- Google refuses sign-in, so sign in to Google in another browser.
- Some YouTube videos stop mid-play with "Something went wrong".
- There is no DRM, so Netflix, Spotify and similar services do not play.
- The Windows and macOS builds are less tested than Linux and are not
  code-signed. On Windows, one-click connect for outside agents is not
  verified yet.

See `docs/release-notes-0.1.0.md`. A version on a real browser engine that
removes these limits is planned as a separate project
(`docs/next-engine-plan.md`).

## Build from source

```bash
npm install
npm run build:engine   # compile the ad-block engine from EasyList/EasyPrivacy/uBlock Origin
npm run build:icons
npm start
```

Tests: `npm test` (unit) and `npm run smoke` (in-app checks, including the
agent connection end to end).

Installers: `npm run dist` builds packages for the machine you run it on
(Linux, Windows, or an unsigned macOS build). See
[docs/packaging.md](docs/packaging.md).

## Architecture

Biclutch is an Electron app built on [Flint Browser](https://github.com/Dhiva-Labs/FlintBrowser):
every tab is an isolated, sandboxed Chromium `WebContentsView`. The agent
connection is an MCP server inside the app (`src/main/agent/`), and the
built-in assistant runs its agent loop against the same tools
(`src/main/agent/panel/`). Page reading runs in an isolated JavaScript world
the page cannot see, and input reaches the page as trusted browser events.

Background mode: an agent can open a tab in the background, which runs in
the lightweight [Obscura](https://github.com/h4ckf0r0day/obscura) engine on
your computer, with that site's sign-in copied in locally
(`src/main/agent/background/`). The engine loads pages itself, so Biclutch's
ad and tracker blocking and secure DNS don't apply to those tabs.

## License

[MIT](LICENSE) © Dhiva Labs. See [THIRD_PARTY_NOTICES](THIRD_PARTY_NOTICES.md)
for bundled open-source components.
