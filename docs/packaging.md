# Packaging and releases

How Biclutch is built into installers, what CI does, how to cut a release, and
notes for the app stores.

| Platform | Formats | Files (for version 0.1.0) |
|---|---|---|
| Linux x64 | .deb, AppImage, .tar.gz | `biclutch-0.1.0-amd64.deb`, `biclutch-0.1.0-x86_64.AppImage`, `biclutch-0.1.0-x64.tar.gz` |
| Linux arm64 | .deb, AppImage, .tar.gz | `biclutch-0.1.0-arm64.deb`, `biclutch-0.1.0-arm64.AppImage`, `biclutch-0.1.0-arm64.tar.gz` |
| Windows x64 | NSIS installer | `biclutch-0.1.0-x64.exe` |
| Linux (Snap Store) | snap, amd64 and arm64 | `biclutch_0.1.0_amd64.snap`, `biclutch_0.1.0_arm64.snap` |

Identity (name `biclutch`, app ID `com.dhivalabs.biclutch`, executable
`biclutch`) and the electron-builder settings live in `package.json` > `build`.

## Building locally

You need Node 24 (the version CI uses) and the dependencies:

```bash
npm ci
npm test
npm run dist
```

`npm run dist` (`scripts/dist.js`) builds for the machine it runs on, into
`dist/`: .deb, AppImage and .tar.gz on Linux, the NSIS installer on Windows.
electron-builder packages for the CPU it runs on, so arm64 packages are built
on an arm64 machine. The Windows installer is not code-signed, so SmartScreen
warns the first time it runs.

The adblock engine (`build/adblock-engine.bin`) and the icons (`build/icons/`,
`build/icon.ico`) are committed, so a build works offline. Refresh them with
`npm run build:engine` and `npm run build:icons` and commit the result.

To try the in-app smoke suite before packaging (it needs a display; on a
headless machine wrap it in `xvfb-run -a`):

```bash
npx electron . --no-sandbox --smoke --profile-dir=/tmp/biclutch-smoke-profile
```

It exits non-zero if a check fails and saves screenshots to
`$BICLUTCH_SMOKE_OUT` (default `$TMPDIR/biclutch-smoke`).

Keep `--no-sandbox` on stock Ubuntu 24.04: npm's
`node_modules/electron/dist/chrome-sandbox` is not SUID root and AppArmor
restricts unprivileged user namespaces
(`kernel.apparmor_restrict_unprivileged_userns = 1`), so without it Chromium
aborts at startup with "The SUID sandbox helper binary was found, but is not
configured correctly". The stdio bridge the suite starts as a second process
inherits the switch through the app's stdio command.

### Snap

```bash
snapcraft pack
```

`snap/snapcraft.yaml` builds Biclutch from source inside a snapcraft build
instance (LXD or Multipass): `npm ci`, then electron-builder's unpacked `dir`
output, shipped on core24 with the `gnome` extension under strict
confinement. The part's source is a git clone of the **committed** HEAD, so
uncommitted changes and the host's `node_modules/` and `dist/` never get in:
check out the release tag first. The snap's version is read from
`package.json`. Each architecture builds on a machine of that architecture
(or with `snapcraft remote-build`).

To try a local build:

```bash
sudo snap install --dangerous biclutch_0.1.0_amd64.snap
sudo snap connect biclutch:browser-sandbox
snap run biclutch
```

`browser-sandbox` is the snap's only `browser-support` plug, so without that
connection Chromium has neither its sandbox nor the shared-memory access it
needs, and the app does not start. If snapd refuses that
connection for a locally built snap (the store's rule denies it until a snap
declaration exists, see below), test with `--devmode` instead of
`--dangerous`.

`snapcraft clean` resets a build after editing parts.

## CI

`.github/workflows/build.yml` ("Build") runs only when:

- a tag starting with `v` is pushed, or
- someone starts it by hand (Actions > Build > Run workflow).

It never runs on ordinary pushes or pull requests: the repository is private,
and Actions minutes are spent only on releases and manual runs. It needs no
secrets.

Jobs:

| Job | Runner | Steps |
|---|---|---|
| Linux x64 | `ubuntu-24.04` | `npm ci`, `npm test`, the in-app smoke run under Xvfb, `npm run dist`, check every native binary is x64, upload the packages |
| Linux arm64 | `ubuntu-24.04-arm` | the same, for arm64 |
| Windows x64 | `windows-latest` | `core.autocrlf false` (LF checkout), `npm ci`, `npm test`, `npm run dist`, check the app is x64, upload the installer |
| Draft GitHub release | `ubuntu-24.04` | tags only: collects all packages, adds `SHA256SUMS` and creates a **draft** release |

Details:

- The smoke run is
  `npx electron . --no-sandbox --disable-gpu --smoke --profile-dir=$RUNNER_TEMP/profile`
  under `xvfb-run`, with `TMPDIR` inside the workspace. Its screenshots are
  kept as the `smoke-linux-<arch>` artifact, also when it fails.
- On a tag, each build job first checks the tag matches `package.json`
  (`v0.1.0` for version `0.1.0`) and fails otherwise.
- The architecture check (`scripts/verify-arch.js`) reads the header of every
  native binary in the unpacked app, the .deb and the .tar.gz, so an arm64
  package can never ship an x64 Electron.
- Packages are kept for 14 days as the `biclutch-linux-x64`,
  `biclutch-linux-arm64` and `biclutch-windows-x64` artifacts. A manual run
  stops there.
- The release job is the only one with write access to the repository. It
  creates the release as a draft, so nothing is public until a person
  publishes it. Run again on the same tag, it replaces the files of a draft
  and refuses to touch a release that is already published.
- CI does not build the snap or upload to any store.
- In a private repository, Windows and Linux arm64 runners use minutes at
  their own rates. If `ubuntu-24.04-arm` is not available on the account's
  plan, the arm64 job waits for a runner: change its label or remove it from
  the matrix.

## Cutting a release

1. Set the version and commit it:

   ```bash
   npm version 0.2.0 --no-git-tag-version
   git commit -am "Release 0.2.0"
   git push origin main
   ```

2. Tag that commit and push the tag:

   ```bash
   git tag v0.2.0
   git push origin v0.2.0
   ```

3. Wait for the Build run of the tag to finish (Actions > Build).
4. Review the draft on the Releases page: download the packages for each
   platform, install and start them, check the files against `SHA256SUMS`,
   and edit the generated notes.
5. Click **Publish release**.

If a job fails, fix the cause and use **Re-run failed jobs**, or start the
workflow by hand on the tag. If the fix needs a code change, delete the draft
and the tag, commit the fix, and tag again.

For the Snap Store, build the snap from a checkout of the same tag on each
architecture, then upload it (see below).

## Snap Store

- **Register the name first:** `snapcraft register biclutch`. Names are
  first come, first served; do it before announcing the snap.
- **The renderer sandbox needs manual review.** Snaps cannot ship the setuid
  `chrome-sandbox` helper, so Chromium has to use its user-namespace sandbox,
  which needs `browser-support` with `allow-sandbox: true` (the
  `browser-sandbox` plug). snapd's base declaration denies that attribute,
  so the store holds the upload for human review until a snap declaration is
  granted. Ask for it on the forum (forum.snapcraft.io, category "store
  requests"), as the Chromium and Firefox snaps did, explaining that
  Biclutch is a web browser.
- **Do not upload before the declaration is granted.** A revision waiting in
  manual review blocks releasing every later revision of the snap until it is
  approved or rejected.
- If the request is refused, the alternative is the one Flint used: plain
  `browser-support` (auto-connects), a launcher that adds `--no-sandbox`, and
  only the snap's own AppArmor and seccomp confinement around renderers. That
  is a weaker trade-off for a browser that loads arbitrary pages and lets
  agents drive them, so it is not the default here.
- Check a build with the store's own review tool before uploading
  (`snap install review-tools`, then `review-tools.snap-review <file>`; it is
  confined to its own `$SNAP_COMMON`, so copy the snap there). It reports the
  `allow-sandbox` manual-review flag; anything else must be fixed.
- Upload each architecture to the same channel:

  ```bash
  snapcraft upload --release=stable biclutch_0.2.0_amd64.snap
  snapcraft upload --release=stable biclutch_0.2.0_arm64.snap
  ```

Interfaces:

| Plug | Auto-connected | Why |
|---|---|---|
| browser-sandbox (`browser-support`, `allow-sandbox`) | after the snap declaration | Chromium's renderer sandbox |
| network | yes | browsing |
| network-bind | yes | the local MCP server on `127.0.0.1` in agents mode; WebRTC sockets |
| home | yes | downloads to `~/Downloads`, uploads from home |
| audio-playback | yes | media |
| desktop, desktop-legacy, wayland, x11, opengl, gsettings | yes | the `gnome` extension |
| removable-media | no | files under `/media` and `/mnt` |

Not plugged yet (Flint's snap had them; add them when wanted): `audio-record`
and `camera` (WebRTC sites), `cups-control` (printing to system printers),
`screen-inhibit-control` (keep the screen on during video).

Behaviour under strict confinement to know about:

- The profile is in `~/snap/biclutch/<revision>/.config/Biclutch` (the
  `gnome` extension's launcher points `XDG_CONFIG_HOME` there). snapd copies
  that folder on every refresh, HTTP cache included.
- The stdio command for MCP clients outside the snap is
  `/snap/bin/biclutch --mcp-stdio`, not the path of the binary inside the
  snap: that path changes with every revision and cannot run outside the
  snap's runtime. It runs the bridge inside the snap, so it reads the same
  `settings.json` as the browser.
- "Add to Claude Desktop" cannot reach Claude Desktop's real config: in the
  snap, `XDG_CONFIG_HOME` is the snap's own folder, and the `home` plug does
  not cover hidden folders such as `~/.config`. Writing it would need a
  `personal-files` plug for `~/.config/Claude`, which also needs store
  approval. Until then, add the server to Claude Desktop's config by hand.
- Known issue: the app does not handle the snap yet. The stdio command shown
  in Settings (and in the Claude Code command to copy) is the revision path
  `/snap/biclutch/<revision>/opt/biclutch/biclutch`, and "Add to Claude
  Desktop" writes to the snap's private config folder and reports success,
  so both look like they worked but do not. Use
  `/snap/bin/biclutch --mcp-stdio` by hand instead.
- Hidden files and folders in home cannot be opened or uploaded, and nothing
  outside home without `removable-media`.
- Setting Biclutch as the default browser from inside the app only changes
  the snap's private settings; choose it in the desktop's Default
  Applications settings instead (the desktop file declares the http, https
  and HTML types).

## Flathub

No Flathub manifest is generated in this repository. Since September 2026
Flathub requires submissions to disclose AI-generated code, and the manifest
must be written by a person and the submission pull request opened by a
person, not by an AI tool. A Flatpak of Biclutch is therefore left for a
person to write and submit. Check the current requirements at
docs.flathub.org before starting.

## Microsoft Store (future MSIX)

Not built yet. Notes for when it is:

- The Store requires browsers to use the Chromium or Gecko engine. Biclutch
  meets this: its tabs are Chromium, through Electron.
- Live generative-AI features must be declared in the Store listing. That
  covers the built-in assistant and handing tabs to agents.
- The package would be electron-builder's `appx` target, unsigned (the Store
  signs it), with the identity name and publisher from Partner Center.
  `scripts/dist.js` and `package.json` do not have that target yet.
