# Biclutch Vault — plan (to build after the browser)

Biclutch Vault is a separate password manager in the Biclutch family. It runs
on every platform listed under [Platforms](#platforms): desktop, phone and
tablet apps, extensions for other browsers and a command-line tool, all
reading the same vault. It is planned here and built once the browser work is
done. People can opt out of it entirely; the browser works without it.

## Decisions already made

- Unlock with a **master password**, recover with a **24-word seed** (BIP39,
  like a crypto wallet). Either one opens the vault and any export. Losing both
  means the data is gone.
- Backups go wherever the person chooses, and every option is offered:
  an encrypted export file at any time, auto-sync to a folder they pick
  (Dropbox, Google Drive, Syncthing, Nextcloud), or WebDAV / S3 storage they
  run. Nothing ever goes to Dhiva Labs.
- AI agents can sign in to sites **only with the person's approval**, and never
  see the password: the Vault fills the form itself.
- **Every platform is covered** (decided 2026-12-13): Windows, macOS and Linux;
  Android and iOS, phones and tablets; Biclutch plus Chrome, Edge, Firefox and
  Safari; and a command-line tool.
- **One crypto core, written in Rust**, on every platform (decided
  2026-12-13). No second implementation of the format or the cryptography.

## Platforms

| Platform | What ships | Where it fills | Device unlock |
|---|---|---|---|
| Linux (x64, arm64) | Electron app | Biclutch; Chrome, Edge and Firefox through the extension | Secret Service keyring (GNOME Keyring, KWallet) |
| Windows (x64) | Electron app | Biclutch; Chrome, Edge and Firefox through the extension | DPAPI |
| macOS (arm64, x64) | Electron app with a native AutoFill extension | Biclutch; Chrome, Edge and Firefox through the extension; Safari and other apps through system AutoFill | Keychain, Touch ID |
| Android phones and tablets | Flutter app | Apps and browsers through the system autofill service | Android Keystore, biometrics |
| iPhone and iPad | Flutter app with a native AutoFill extension | Safari and apps through system AutoFill | iOS Keychain, Face ID or Touch ID |
| Chrome, Edge, Firefox (desktop) | Browser extension | The browser it is installed in | None: it holds no keys |
| Command line | `biclutch-vault` for Linux, Windows and macOS | Scripts and servers | The desktop app's, or the master password |

- CPU targets follow Biclutch's own (`docs/packaging.md`).
- Tablets are the phone apps with a two-pane layout, not separate builds.
- Biclutch has no iOS app, so on iPhone and iPad the Vault works on its own.
- Apple targets (macOS signing and notarization, the two AutoFill extensions,
  iOS, any Safari extension) need a Mac with Xcode and an Apple Developer
  account. None of them can be built or tested on the Linux machine.
- On Windows and Apple platforms the Vault ships code-signed, unlike today's
  Biclutch installers. The AutoFill extensions cannot run unsigned, and nobody
  should be asked to wave an unsigned password manager past a warning.
- Store packages are sandboxed (Snap, Flatpak, MSIX, Mac App Store), and the
  sandbox can block both the channel to Biclutch and the native-messaging host
  the extensions need. The plain installers (.deb, AppImage, NSIS, .dmg) come
  first; each store package ships only after both are proven inside it.
- The same goes for sandboxed browsers. Firefox is a snap by default on
  Ubuntu, and a snap or Flatpak browser reaches a native-messaging host only
  through a portal, so the extension is proven there too.

## Cryptography

- A random 256-bit **vault key** encrypts every record with **AES-256-GCM**
  (random 96-bit nonces, per-record authenticated data).
- The vault key is wrapped twice:
  - by a key from **Argon2id**(master password, random salt, memory-hard
    parameters), and
  - by a key derived from the **24-word seed** (BIP39 entropy, then HKDF-SHA-256).
- The Argon2id parameters travel in the vault file, so one set has to run on
  every device that opens it: a cheap phone as well as a desktop. They are
  capped to a portable set instead of being tuned to the device that created
  the vault (see [Open decisions](#open-decisions)).
- Optional device unlock: the vault key cached in the OS keychain (Electron
  safeStorage on desktop, Android Keystore, iOS Keychain), with auto-lock. If
  the OS has no real keychain, the person is told and it stays off.
- Quantum resistance: data at rest uses only 256-bit symmetric cryptography,
  which keeps about 128-bit strength against quantum attacks (Grover's
  algorithm). Anything that needs a key exchange — device pairing and sync —
  uses hybrid **X25519 + ML-KEM-768**, so it stays safe if either one breaks.
- **One Rust core** holds all of the above: the file format, key derivation,
  key wrapping, record encryption and the hybrid key exchange. The desktop app
  calls it from Node, the mobile apps from Dart, and the AutoFill extensions
  from Swift and Kotlin; the command-line and recovery tools are built from it
  directly. It uses existing, reviewed Rust crypto crates and writes no
  primitive of its own. The apps hold screens and storage, never cryptography.
- Published **test vectors** for vault format v1 gate every release of the
  core on every platform.
- An **open, documented file format** (vault format v1) and a small
  open-source recovery tool that decrypts an export with the seed or the
  password, without Biclutch.

## Features

- Password generator: CSPRNG passwords with chosen length and character sets,
  and word passphrases; the strength (entropy in bits) is shown.
- Logins, notes, cards; TOTP two-factor codes; passkeys later.
- Import from Chrome, Firefox, Bitwarden and 1Password exports; export at any
  time (encrypted; plain CSV only after an explicit warning).
- Optional breach check using k-anonymity (only a hash prefix leaves the device).
- Phishing protection: autofill only on the exact site the login belongs to,
  never inside frames from other sites.

## Browser integration

- A local authenticated channel between Biclutch and the Vault (a Unix socket
  or Windows named pipe, with a per-install key exchanged on first pairing).
- Autofill offers in Biclutch, and "save this login?" after a sign-in.
- **Agent sign-in with approval**: an agent asks to sign in; Biclutch's violet
  bar shows "Your agent wants to sign in to github.com as you@mail — Allow?";
  on Allow the Vault fills the form directly in the page. The agent only learns
  that the sign-in was filled, never the password. Biclutch's existing rule —
  agents cannot read or type into password fields — stays in force.
- Agent sign-in stays **Biclutch only**. The approval bar and the
  password-field rule are Biclutch's; in any other browser the Vault cannot
  tell an agent from the person.

## Other browsers and the command line

- **Chrome, Edge, Firefox (desktop).** One extension that talks to the desktop
  Vault through a native-messaging host. It is a thin client: no vault data,
  no keys and no cryptography live in it. The Vault checks the site and hands
  over one login, only after the person picks it. Without the desktop Vault
  running the extension does nothing.
- **Safari.** The AutoFill extensions on macOS and iOS already fill Safari. A
  separate Safari extension (it must ship inside an Xcode-built app) is added
  only if AutoFill turns out to be missing something people need, such as the
  "save this login?" offer.
- **Mobile browsers** get the system autofill service, not an extension.
- **Command line.** `biclutch-vault` works two ways: it asks the unlocked
  desktop Vault over the local channel, or on a machine with no desktop it
  opens the vault file itself with the master password. It is built from the
  Rust core. The recovery tool stays separate and small.
- The command line must not become a way around the agent rule: an agent with
  a shell could run it. Every read through the desktop Vault shows an approval
  prompt in the Vault's own window, and the headless mode asks for the master
  password at a terminal prompt (see [Open decisions](#open-decisions) for
  unattended use).

## Mobile

- The Vault on mobile uses the same format and the same Rust core, unlocks
  with the password or biometrics, and syncs through the same encrypted folder
  or server the person chose. Pairing with desktop uses the hybrid key
  exchange over the local network (QR code).
- **Android.** The Vault registers as the system autofill service, so it fills
  apps and browsers. Chrome fills natively from version 135 once "Autofill
  using another service" is turned on. Filling Biclutch Mobile the same way
  has to be proven, on its WebView today and on GeckoView after the engine
  move (`docs/next-engine-plan.md`).
- **Agent sign-in on Android.** Biclutch Mobile has the same agent rule as the
  desktop, so it can get the same approval flow. The channel there is a bound
  service that only apps signed with the Dhiva Labs key can call.
- **iPhone and iPad.** A native AutoFill credential provider extension fills
  Safari and apps. It runs in a small memory budget: Apple documents no
  figure, other password managers report about 120 MB and advise keeping
  Argon2 under 64 MB. The extension normally unlocks with Face ID or Touch ID
  from the Keychain. With device unlock off it asks for the master password
  and runs Argon2id itself, which is why the parameters must fit in that
  budget. It reads the local encrypted copy and never syncs.
- **Folder sync on phones has to be proven.** "A folder they pick" is simple
  on a desktop, where Dropbox or Syncthing keeps a real folder on disk. A
  phone app only reaches another app's storage through the system file picker
  (Android's Storage Access Framework, the iOS Files app), and whether
  Dropbox, Google Drive and Nextcloud offer a usable folder that way is
  untested. Other password managers on iOS report the Files route as
  unreliable and prefer connecting to the service directly. WebDAV and S3
  work the same everywhere, and are the fallback on phones.

## Open decisions

The first changes the file format, so it is settled before any code.

1. **Portable Argon2id parameters.** Recommended: one fixed set for vault
   format v1 with memory at or below 64 MiB (RFC 9106's low-memory option is
   64 MiB, 3 passes, 4 lanes), run on a low-end Android phone and inside the
   iOS AutoFill extension before it is fixed, and lowered if it does not fit
   there. Phones set the memory; the number of passes is then raised until an
   unlock takes about 1 s on a mid-range phone, which replaces the old target
   of 1 s on whichever device made the vault. The parameters stay in the file
   header so a later format can raise them.
2. **Sync conflicts.** More devices writing through a folder service means more
   conflict copies. Format v1 needs a merge rule (per-record timestamps and
   deletion markers) so that two devices editing offline never lose a login.
3. **Pairing without a camera.** Desktop to desktop and headless machines
   cannot scan a QR code; they need a typed code or the seed.
4. **Unattended command-line use.** A script on a server cannot type a
   password, but a stored unlock would let anything with a shell, an agent
   included, read every login. Recommended: leave it out of the first version.

## Build order

1. Vault format v1, test vectors, the Rust core and the recovery tool.
2. Desktop Vault on Linux, where Biclutch ships today, with the Biclutch
   integration: autofill, save and agent sign-in. Then Windows and macOS.
3. Android phones and tablets: autofill service, biometrics, sync and pairing.
4. The Chrome, Edge and Firefox extension, and the command-line tool.
5. iPhone and iPad, and the macOS AutoFill extension. This step needs the Mac
   and the Apple Developer account.
6. Passkeys on every platform, and the Safari extension if it is still wanted.
