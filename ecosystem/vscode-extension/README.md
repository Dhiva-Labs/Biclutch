# Biclutch for VS Code

[Biclutch](https://github.com/Dhiva-Labs/Biclutch) is a desktop browser. You
browse and sign in yourself, then hand a tab to an AI agent, which carries on
in that tab without ever seeing your passwords or cookies. This extension makes
Biclutch's local MCP server available to the agents in your editor, so an agent
in VS Code's agent mode can read, click and type in the tabs you hand over.

It adds:

- **The Biclutch MCP server**, registered with the editor through VS Code's MCP
  server definition API. No `mcp.json` editing.
- **Biclutch: Check connection**: starts the bridge once and tells you whether
  Biclutch answered, or what to fix (not running, set to Just browse, Node.js
  missing, and so on).
- **Biclutch: Show setup help**: a short guide inside the editor.

## Requirements

- VS Code 1.101 or later, or a fork with the same MCP API (see "Editors").
- Biclutch installed and running in **Browse with agents** mode: the **Agents**
  half of the switch in its toolbar, or `Ctrl+Shift+M` (`Cmd+Shift+M` on a Mac).
- Node.js 18 or later, for the default `npx -y biclutch-mcp`. Or point the
  extension at the Biclutch app instead (see "Settings").

## Using it

1. Open Biclutch and switch it to Browse with agents.
2. Click the two-rings button (**Hand this tab to your agent**) on the tab you want the agent to use.
3. In VS Code, open Chat in Agent mode. Biclutch is in the MCP server list
   (**MCP: List Servers**). Start it if needed and allow it when asked.
4. Ask the agent to work in your tab. Take the tab back in Biclutch whenever
   you like.

If something does not work, run **Biclutch: Check connection**. The
**Biclutch** output channel has the details of every check.

## Editors

| Editor | How Biclutch is added |
|---|---|
| VS Code 1.101+, VSCodium | Automatically, through `vscode.lm.registerMcpServerDefinitionProvider`. Its tools appear as `mcp_biclutch_*`. |
| Cursor | Automatically, through Cursor's own `vscode.cursor.mcp.registerServer`, as a server added by an extension. If it shows no tools, turn it off and on again in Cursor Settings > MCP. |
| Google Antigravity | The extension loads and both commands work, but Antigravity does not start MCP servers from extensions; the extension tells you so once. Add the server with Biclutch's **Connect your AI apps** page (menu > Connect AI apps), or in Antigravity's own MCP settings. |
| Windsurf, other forks | Untested. If the editor has VS Code's MCP commands, it works as in VS Code; if not, you get the same one-time notice as in Antigravity. |

Only one registration is used in any editor, so Biclutch is never listed
twice by this extension. If you also added Biclutch to the same editor some
other way (Biclutch's Connect page, or `mcp.json` by hand), remove one of them
so its tools do not appear twice.

## Settings

These can only be set in your user settings. A workspace's
`.vscode/settings.json` cannot change what this extension starts. In a remote
window (SSH, WSL, a dev container) your local user settings apply, and the
remote side's settings cannot change them.

| Setting | Default | What it does |
|---|---|---|
| `biclutch.command` | `npx` | The program that starts the bridge. Set it to the Biclutch app, for example `/snap/bin/biclutch`, `/Applications/Biclutch.app/Contents/MacOS/Biclutch` or `C:\Users\you\AppData\Local\Programs\Biclutch\Biclutch.exe`, to skip `npx` and Node.js. |
| `biclutch.args` | `[]` | Arguments for the command. Empty means: `-y biclutch-mcp` for `npx`, `--mcp-stdio` for the Biclutch app, nothing for anything else. On Linux, if Biclutch only runs with `--no-sandbox` (an AppImage on Ubuntu 24.04, for example), the bridge needs it too: `["--mcp-stdio", "--no-sandbox"]`. |
| `biclutch.settingsFile` | empty | Biclutch's `settings.json`, when you start Biclutch with `--profile-dir`. Passed to `biclutch-mcp` as `BICLUTCH_SETTINGS`. The app ignores it: use `["--mcp-stdio", "--profile-dir=/path/to/profile"]` in `biclutch.args` instead. |

In VS Code the server is started from the extension's own folder, so `npx`
never picks up a `biclutch-mcp` from the `node_modules` of whatever workspace
you have open. Cursor's API has no such option; Cursor starts it in its own
default folder (your home folder, in our test).

## Privacy

- Biclutch's connection token never leaves your computer. The bridge reads it
  from Biclutch's settings file when it needs it and sends it only to Biclutch
  itself at `127.0.0.1`.
- This extension never opens Biclutch's settings file, never reads the token,
  and never writes it into VS Code's settings or anyone else's.
- The extension sends nothing anywhere and collects no telemetry. The only
  network access is `npx` fetching or updating the `biclutch-mcp` package from
  the npm registry when the server starts (none at all if you use the Biclutch
  app as the command).
- Agents can only use the tabs you hand over. Password and payment fields,
  cookies and Biclutch's own pages stay out of their reach (see Biclutch's
  documentation).

## Development

Plain JavaScript, no build step, no dependencies.

```bash
# from the repository root (or `npm test` in this folder)
node --test "ecosystem/vscode-extension/test/*.test.js"

# package into the repository's .tmp folder
cd ecosystem/vscode-extension
npx --yes @vscode/vsce package --no-dependencies --out ../../.tmp/
```

`scripts/host-smoke.js` runs the extension in a real VS Code with throwaway
profile folders, a stand-in Biclutch and the app's real stdio bridge, and
checks that VS Code starts the server and lists its tools.

## Publishing

Nothing here publishes automatically. Order matters:

1. **Publish `biclutch-mcp` to npm first.** The extension runs
   `npx -y biclutch-mcp`; until that package exists, the server fails to start
   and **Check connection** reports that npm could not find it.
2. **VS Code Marketplace.**
   - Create the publisher `dhiva-labs` at
     <https://marketplace.visualstudio.com/manage> (the ID cannot change later).
   - Global Azure DevOps personal access tokens were retired on 1 December
     2026, so publish from CI with a federated identity: GitHub Actions
     Trusted Publishing (add a policy in the publisher's Trusted Publishing
     section, give the job `id-token: write`, then
     `npx @vscode/vsce publish --oidc`), or Microsoft Entra ID from Azure
     Pipelines (`npx @vscode/vsce publish --azure-credential`).
   - To publish a file you already built and checked:
     `npx @vscode/vsce publish --packagePath biclutch-0.1.0.vsix --oidc`.
3. **Open VSX** (Windsurf, Google Antigravity, VSCodium and others install
   from there; Cursor's marketplace mirrors it):
   - Sign in at <https://open-vsx.org> with GitHub, link an Eclipse account and
     accept the Publisher Agreement in your profile settings.
   - Create an access token (profile > Access Tokens).
   - `npx ovsx create-namespace dhiva-labs -p <token>` once, then claim
     ownership of the namespace (Open VSX wiki, "Namespace Access").
     `npx ovsx verify-pat dhiva-labs -p <token>` checks the token.
   - `npx ovsx publish biclutch-0.1.0.vsix -p <token>`, or from CI without a
     stored token: `npx ovsx publish biclutch-0.1.0.vsix --trusted-publishing`
     once the repository is set up as a trusted publisher.

Publish the same `.vsix` to both, and bump `version` and `CHANGELOG.md` for
every release.

## License

MIT. See [LICENSE](https://github.com/Dhiva-Labs/Biclutch/blob/main/ecosystem/vscode-extension/LICENSE).
