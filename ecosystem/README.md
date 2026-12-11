# Biclutch ecosystem

Everything that puts Biclutch inside other AI apps. **Nothing here has been
published.** Every command under "Publish" below is marked
**do not run until approved**: each one creates a public, permanent listing
under the Dhiva Labs name.

There are two ways an AI app reaches Biclutch, and both start a stdio bridge
that forwards to the Biclutch running on the person's computer in
**Browse with agents** mode:

- **From inside Biclutch:** the `biclutch://connect` page (Connect AI apps…)
  writes Biclutch's own bridge command (`ctx.stdioCommand()`, the Biclutch
  executable with `--mcp-stdio`) into each app's config. It needs no Node.js
  and nothing published.
- **From the app's side:** the store channels below (VS Code extension, MCP
  Registry listings) and the hand-written snippets in `biclutch-mcp/README.md`
  run `npx -y biclutch-mcp`, the npm package in `biclutch-mcp/`. These need the
  npm package published. The Claude Code plugin and the Claude Desktop
  extension carry their own copy of that package instead, because Claude Code
  starts plugin servers in the person's project folder, where `npx` would run a
  `biclutch-mcp` the project itself provides.

Neither route ever carries the connection token or the HTTP endpoint.

| Folder | What it is | Channel |
|---|---|---|
| `biclutch-mcp/` | npm package `biclutch-mcp` (the stdio bridge) and `server.json` | npm, official MCP Registry, and every channel below |
| `claude-plugin/` | Claude Code plugin marketplace `biclutch` with the plugin `biclutch` | Claude Code `/plugin`, Anthropic's directory |
| `vscode-extension/` | VS Code extension `dhiva-labs.biclutch` | VS Code Marketplace, Open VSX (for VS Code forks) |
| Claude Desktop extension (its own folder, built separately) | `.mcpb` bundle with a bundled copy of `biclutch-mcp` | GitHub Releases, optionally the MCP Registry |

Codex, Gemini CLI, Zed and the others need no package of their own: Biclutch's
`biclutch://connect` page connects them with Biclutch's own command, and
`biclutch-mcp/README.md` has `npx -y biclutch-mcp` snippets for doing it by hand.

## Before anything is published

1. **MCP Registry name: settled as `io.github.Dhiva-Labs/biclutch`.** The registry
   grants GitHub logins exactly as GitHub spells them (`Dhiva-Labs`, checked
   2026-12-11) and compares names case-sensitively. `package.json` `mcpName` and
   `server.json` `name` both use it, and `npm run check-name` (run by
   `prepublishOnly`) confirms the spelling with GitHub before any publish.
2. **Make the repositories public.** `Dhiva-Labs/Biclutch` is private, so
   every link to it is a 404 for the public. The npm package and `server.json`
   point at `https://github.com/Dhiva-Labs/biclutch-mcp` (a placeholder; it
   does not exist yet). The VS Code extension's `repository` points at the
   private repository. Create the public repositories (or change the URLs)
   first: npm, the VS Code Marketplace, Glama and Anthropic's directory all
   show or require a public source.
3. **Run the checks.**
   ```bash
   cd ecosystem/biclutch-mcp
   npm run check-sync     # lib/stdio-bridge.js still matches src/main/agent/stdio-bridge.js
   node ../claude-plugin/build.js --check   # the plugin's bundled copy still matches this package
   npm run check-name     # the registry name is spelled as GitHub spells the account (asks api.github.com)
   npm test
   npm pack --dry-run     # LICENSE, README.md, package.json, bin/, lib/ only
   ```

## Accounts needed

| Channel | Account | Notes |
|---|---|---|
| npm | npmjs.com account with 2FA (optionally an npm org) | Unscoped name `biclutch-mcp` was free on 2026-12-11 |
| MCP Registry | GitHub (see the namespace rules above) or a domain for DNS auth | Hosts metadata only; the npm package must be published first |
| GitHub MCP Registry, VS Code discovery | none beyond the MCP Registry | Downstream of the MCP Registry |
| Claude Code marketplace | public GitHub repository | Users add it with one command |
| Anthropic's directory | claude.ai Pro, Max, Ultra, Team or Enterprise plan | Plugin bundle from a public GitHub repository |
| VS Code Marketplace | Microsoft account, publisher `dhiva-labs` at marketplace.visualstudio.com/manage | Azure DevOps global PATs were retired on 2026-12-01: publish from GitHub Actions (Trusted Publishing) or Entra ID |
| Open VSX | Eclipse Foundation account linked to GitHub, Publisher Agreement signed, access token | Namespace `dhiva-labs` |
| Claude Desktop extension | GitHub Releases on a public repository | Anthropic's directory no longer takes desktop extensions |
| Glama, mcp.so, Smithery, PulseMCP | per directory | See below; most now take listings from the MCP Registry |

## Publish

### 1. npm: `biclutch-mcp`

Everything else depends on this.

```bash
# do not run until approved
cd ecosystem/biclutch-mcp
npm login
npm publish            # unscoped packages are public; prepublishOnly runs check-sync, check-name and the tests
npm view biclutch-mcp version
```

After the first publish, trusted publishing (OIDC from GitHub Actions, with
provenance) can be set up on the package's settings page on npmjs.com, so later
versions need no token on a laptop.

New version: bump `version` in `package.json` **and** both `version` fields in
`server.json`, run `npm run sync` if Biclutch's `stdio-bridge.js` changed, then
`node build.js` in `../claude-plugin` (the plugin's bundled copy) and in
`../claude-desktop-extension`, then publish. If the package moves to its own repository, run the drift check from
the Biclutch checkout with `BICLUTCH_SRC=/path/to/biclutch npm run check-sync`.

### 2. Official MCP Registry

`ecosystem/biclutch-mcp/server.json` follows the current released schema,
`https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json`
(the registry repository's `docs/reference/server-json/CHANGELOG.md` lists
2025-12-11 as the latest release; only a draft is newer). It validates against
that schema. The registry checks that npm's `biclutch-mcp` has `mcpName` equal
to `server.json`'s `name`, so publish to npm first.

```bash
# do not run until approved, and only after fixing the name (see above)
# mcp-publisher: https://github.com/modelcontextprotocol/registry/releases
# (v1.8.23 was the latest on 2026-12-11; verify the .sigstore.json bundle with cosign)
cd ecosystem/biclutch-mcp
mcp-publisher validate
mcp-publisher login github --token "$GITHUB_PAT_WITH_READ_ORG"   # org namespace
# or: mcp-publisher login github                                  # personal namespace
mcp-publisher publish
curl "https://registry.modelcontextprotocol.io/v0.1/servers?search=biclutch"
```

For the organization namespace, the documented route is a GitHub Actions
workflow in a Dhiva-Labs repository with `permissions: id-token: write`, running
`./mcp-publisher login github-oidc` then `./mcp-publisher publish` (see
modelcontextprotocol.io/registry/github-actions, which pins and verifies the
`mcp-publisher` download). This route has no Owner check: any workflow in any
Dhiva-Labs repository can publish to `io.github.Dhiva-Labs/*` (see step 1 of
"Before anything is published"), so limit who can change workflows first.

Once the Claude Desktop extension has a GitHub release, it can be added to
`server.json` as a second package (`"registryType": "mcpb"`, the release URL
as `identifier`, `fileSha256`, `"transport": {"type": "stdio"}`).

**Downstream of the registry:**

- **GitHub MCP Registry** (github.com/mcp) takes servers from the official
  registry. In October 2025 GitHub said downstream registries "automatically
  pick up updates", but inclusion in GitHub's own list was curated: email
  partnerships@github.com to nominate a server. Self-publishing was "expected
  in the next couple months". Check its current state before relying on either.
- **VS Code** installs servers from the GitHub MCP Registry with one click
  ("Install in VS Code"). Its in-editor MCP discovery is labelled experimental.
  The VS Code extension below is the dependable VS Code channel.
- **PulseMCP** has paused submissions and says it will pick up servers from the
  official registry automatically once it is back.

### 3. Claude Code plugin marketplace

`ecosystem/claude-plugin/` is a marketplace named `biclutch` with one plugin,
`biclutch`, whose `.mcp.json` runs `node ${CLAUDE_PLUGIN_ROOT}/server/bin/biclutch-mcp.js`,
a copy of the npm package that `node build.js` in that folder writes (commit
it: the plugin is installed from the repository as it is). Claude Code reads
`.claude-plugin/marketplace.json` from the root of the repository it is given,
so the folder's contents go to the root of a public repository (for example
`Dhiva-Labs/biclutch-plugins`).

```bash
# do not run until approved
claude plugin validate ./ecosystem/claude-plugin
claude plugin validate ./ecosystem/claude-plugin/plugins/biclutch --strict
# push the folder's contents to the root of the public repository, then people run:
claude plugin marketplace add Dhiva-Labs/biclutch-plugins
claude plugin install biclutch@biclutch
```

**Anthropic's directory** (claude.ai/directory, which also reaches claude.ai
and Cowork): submit the plugin bundle at claude.ai/directory/manage (Submit
new > Plugin bundle) from a paid claude.ai account. The repository must be
public before the listing goes live, and the first organization to submit a
repository folder owns that listing. The official `claude-plugins-official`
marketplace does not take submissions through this portal.

### 4. Claude Desktop extension (`.mcpb`)

Built by its own task (its folder in `ecosystem/`). Anthropic's directory
deprecated desktop extension listings and no longer accepts local MCP servers
packaged as `.mcpb`: it wants them inside a plugin bundle (step 3). So the
`.mcpb` file is distributed as a GitHub release asset, which people open with
Claude Desktop.

```bash
# do not run until approved; run in the Desktop extension's folder
npx -y @anthropic-ai/mcpb validate manifest.json
npx -y @anthropic-ai/mcpb pack .
gh release create desktop-v0.1.0 ./*.mcpb --repo Dhiva-Labs/<public-repo> --title "Biclutch for Claude Desktop 0.1.0"
sha256sum ./*.mcpb      # for the optional mcpb package in server.json
```

### 5. VS Code Marketplace and Open VSX

`ecosystem/vscode-extension/` is `dhiva-labs.biclutch`. VS Code itself uses the
Marketplace; VS Code forks such as VSCodium, Cursor and Windsurf generally
install from Open VSX (not re-checked for each fork on 2026-12-11).

```bash
# do not run until approved
cd ecosystem/vscode-extension
npx -y @vscode/vsce package                      # writes biclutch-<version>.vsix

# VS Code Marketplace, from a GitHub Actions job with id-token: write and a
# Trusted Publishing policy on the dhiva-labs publisher:
npx -y @vscode/vsce publish --oidc
# or from Azure Pipelines with a federated service connection:
npx -y @vscode/vsce publish --azure-credential

# Open VSX (token from open-vsx.org > Settings > Access Tokens):
npx -y ovsx create-namespace dhiva-labs -p "$OVSX_PAT"    # once
npx -y ovsx publish biclutch-<version>.vsix -p "$OVSX_PAT"
```

Creating the Open VSX namespace does not make Dhiva Labs its verified owner;
claim it afterwards (Open VSX wiki, "Namespace Access").

### 6. Codex

There is no store to publish to. Biclutch's `biclutch://connect` page connects
Codex in one click with Biclutch's own command (nothing published needed). By
hand, once the npm package is published, it is:

```bash
# do not run until approved (writes ~/.codex/config.toml; needs the npm package published)
codex mcp add biclutch -- npx -y biclutch-mcp
```

The Codex CLI, the IDE extension and the ChatGPT desktop app share
`~/.codex/config.toml`, so either way covers all three.

### 7. Directories

- **Glama** (glama.ai/mcp): lists servers, including official registry entries.
  To claim the listing, add `glama.json` to the root of the public repository,
  then use Glama's "Claim ownership" flow:
  ```json
  { "$schema": "https://glama.ai/mcp/schemas/server.json", "maintainers": ["<github-username>"] }
  ```
- **mcp.so**: the form at mcp.so/submit takes the repository URL and a name.
  The page offers a paid listing ($69, published without review) and does not
  describe a free route.
- **PulseMCP**: submissions are paused. It says it will pick up servers from the
  official registry automatically when it reopens. Nothing to do beyond step 2.
- **Smithery**: now part of Arcade. Its hosted proxy, API and CLI shut down on
  2026-10-31, and smithery.ai remains as a public, non-proxied directory.
  Reports say its submit page points to the official registry; that page could
  not be fetched to confirm. Its old stdio route (`smithery mcp publish` of an
  `.mcpb`) used the CLI that has shut down.

## Sources (fetched 2026-12-11)

- MCP Registry: schema `static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json`;
  `github.com/modelcontextprotocol/registry` docs
  (`docs/reference/server-json/CHANGELOG.md`, `official-registry-requirements.md`,
  `docs/modelcontextprotocol-io/{quickstart,package-types,authentication,github-actions}.mdx`)
  and code (`internal/api/handlers/v0/auth/github_at.go`,
  `internal/api/handlers/v0/auth/github_oidc.go`, `internal/auth/jwt.go`);
  GitHub API `GET /orgs/Dhiva-Labs` for the organization's spelling
- GitHub MCP Registry: GitHub blog, 2025-10-24, "How to find, install, and manage MCP servers with the GitHub MCP Registry"
- Claude Code plugins: code.claude.com/docs/en/plugin-marketplaces, code.claude.com/docs/en/plugins/publish;
  Anthropic's directory: claude.com/docs/directory/publish
- VS Code: code.visualstudio.com/docs/copilot/reference/mcp-configuration,
  code.visualstudio.com/api/working-with-extensions/publishing-extension
- Open VSX: github.com/eclipse/openvsx/wiki/Publishing-Extensions
- Codex: learn.chatgpt.com/docs/extend/mcp
- Directories: pulsemcp.com/submit, mcp.so/submit, smithery.ai/future,
  glama.ai/blog/2025-07-08-what-is-glamajson
