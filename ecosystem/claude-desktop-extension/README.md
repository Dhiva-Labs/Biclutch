# Biclutch for Claude Desktop

A Claude Desktop extension (an MCP Bundle, `.mcpb`) that lets Claude work in
the [Biclutch](../../README.md) browser tabs you hand over, signed in as you,
without your passwords.

The bundle carries its own copy of the `biclutch-mcp` bridge
(`../biclutch-mcp`), so it needs no `npx` and downloads nothing. Claude
Desktop starts the bridge with its own Node.js, and the bridge talks only to
the Biclutch on your computer (127.0.0.1).

## Requirements

- **Claude Desktop** for macOS or Windows, or the Linux beta (Ubuntu and
  Debian). On macOS and Windows, Claude Desktop includes Node.js, so there is
  nothing else to install. On the Linux beta, install Node.js 18 or later and
  make sure `node` is on your PATH; this extension is not yet tested there.
- **Biclutch**, installed and running in **Browse with agents** mode: use the
  Browse | Agents switch in the toolbar, or press Ctrl+Shift+M (Cmd+Shift+M on
  macOS).
- Biclutch's profile in its usual place. The bridge reads the port and token of
  Biclutch's local server from Biclutch's `settings.json`, and reads it again
  for every message:

  | System | `settings.json` |
  |---|---|
  | Linux | `$XDG_CONFIG_HOME/Biclutch` or `~/.config/Biclutch` (Snap: `~/snap/biclutch/current/.config/Biclutch`) |
  | macOS | `~/Library/Application Support/Biclutch` |
  | Windows | `%APPDATA%\Biclutch` |

  If you start Biclutch with `--profile-dir`, connect Claude Desktop from
  Biclutch instead (see below): that route passes the profile along. The
  extension has no settings of its own.

## Install

1. Get `biclutch-<version>.mcpb`.
2. Open it with Claude Desktop in any of these ways:
   - Double-click the file.
   - Drag it into the Claude Desktop window.
   - In Claude Desktop, go to **Settings > Desktop app** and select **Manage**
     next to **Extensions** (in the older Settings layout: **Settings >
     Extensions**). Select **Advanced settings**, then under **Extension
     Developer** select **Install Extension…** and pick the file.
3. Review the details and install. There is nothing to configure.

To update, install the newer `.mcpb` the same way. To remove the extension,
use the Extensions page in Claude Desktop's settings.

## Use

1. In Biclutch, switch to **Agents**.
2. On the tab you want Claude to use, click the two-rings button in the
   toolbar (**Hand this tab to your agent**). Claude can also open tabs of its
   own.
3. Ask Claude, for example: "In Biclutch, check my open orders on the tab I
   handed you."

Claude gets 22 tools: `list_tabs`, `open_tab`, `navigate`, `snapshot`,
`click`, `type`, `press_key`, `select_option`, `scroll`, `read_page`,
`wait_for`, `screenshot`, `release_tab`, `fill_form`, `upload_file`,
`click_at`, `hover`, `drag`, `find`, `handle_dialog`, `list_downloads` and
`bring_to_front`. A click, key press, drop or dialog answer that would buy,
pay, send, post, delete or agree to something asks you in Biclutch first,
unless you turned off **Ask before risky actions** in Biclutch's **Settings >
Agents**. Uploading a file always asks you, whatever that setting says, and
`fill_form` never submits a form. Claude never types into password,
one-time-code or payment card fields and does not see their values.

Start Biclutch in Browse with agents mode before Claude Desktop. Claude
Desktop connects to the extension when it starts. If Biclutch was closed or in
Just browse mode then, the connection fails with: Biclutch is not running with
"Browse with agents" turned on. Turn agents on in Biclutch, then restart
Claude Desktop. If you close Biclutch or switch to Just browse later, the tools
answer with the same message until you switch back to agents; then they work
again without a restart.

## Connected from Biclutch already?

Biclutch's **Connect AI apps** page (`biclutch://connect`) can add Biclutch to
Claude Desktop's `claude_desktop_config.json` instead, with Biclutch's own
command. Use one or the other: with both, Claude Desktop lists the Biclutch
tools twice. To undo the page's change, select **Disconnect** next to Claude
Desktop on that page.

## Troubleshooting

- Check the connection: select **+** at the bottom of the chat box, then
  **Connectors**. The Extensions page also shows each local server's status
  and logs.
- Claude Desktop's logs are in `~/Library/Logs/Claude` on macOS and
  `%LOCALAPPDATA%\Claude\logs` on Windows. The bridge writes its messages,
  prefixed `[biclutch-mcp]`, to the server's `mcp-server-*.log`.
- If Biclutch is open in Browse with agents mode and the log still says
  `agent-server.json` is missing, names a process that is not running, or
  names another port, restart Biclutch. The bridge sends the token only when
  this file shows Biclutch running and the program on its port then proves it
  knows the token.
- "Biclutch must be updated or restarted before it can connect.": the Biclutch
  that is running is older than this extension. Update Biclutch, or quit and
  reopen it if you just updated.
- "The program on Biclutch's port did not prove it is Biclutch": the token was
  not sent. Quit and reopen Biclutch.

## For maintainers

The folder holds `manifest.json` (MCPB manifest 0.3), `LICENSE` and
`build.js`. `build.js` writes `server/` (the package's `bin/` and `lib/`,
unchanged, plus a small `package.json`) and `icon.png` (Biclutch's
`build/icons/256x256.png`). `server/` is not kept in git. `.mcpbignore` keeps
`build.js`, `test/` and this file out of the bundle, which holds
`manifest.json`, `icon.png`, `LICENSE` and `server/` only.

```bash
cd ecosystem/claude-desktop-extension
node build.js                                    # server/ and icon.png from ../biclutch-mcp
npx -y @anthropic-ai/mcpb validate manifest.json
npx -y @anthropic-ai/mcpb pack . ../../.tmp/biclutch-0.1.0.mcpb
BICLUTCH_MCPB=$PWD/../../.tmp/biclutch-0.1.0.mcpb node --test
```

The tests check the manifest against the MCPB 0.3 schema's fields and against
the tools in `src/main/agent/tools.js`, check that `build.js` copies the
package exactly, and run the server the way Claude Desktop starts it against
a stand-in Biclutch. With `BICLUTCH_MCPB` they also check the packed file:
that it holds only the files above, that they match a fresh build, and that
the server inside it runs.

A new version: change `version` in `manifest.json` together with
`../biclutch-mcp/package.json` (`build.js` refuses to build when they differ).
If a tool is added to or renamed in Biclutch, update the `tools` list (the
tests fail until it matches).

Distribution is a GitHub release asset on a public repository. Anthropic's
directory no longer accepts `.mcpb` submissions. Do not publish until
approved; see `../README.md` for the release steps.

The manifest follows
[MANIFEST.md](https://github.com/modelcontextprotocol/mcpb/blob/main/MANIFEST.md)
and the schema in `src/schemas/0.3.ts` of
[modelcontextprotocol/mcpb](https://github.com/modelcontextprotocol/mcpb)
(formerly `anthropics/mcpb`), and was validated and packed with
`@anthropic-ai/mcpb` 2.1.2.
