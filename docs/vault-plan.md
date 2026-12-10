# Biclutch Vault — plan (to build after the browser)

Biclutch Vault is a separate password-manager app in the Biclutch family: a
desktop app and a mobile app that work alongside the browser. It is planned
here and built once the browser work is done. People can opt out of it
entirely; the browser works without it.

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

## Cryptography

- A random 256-bit **vault key** encrypts every record with **AES-256-GCM**
  (random 96-bit nonces, per-record authenticated data).
- The vault key is wrapped twice:
  - by a key from **Argon2id**(master password, random salt, memory-hard
    parameters chosen for about 1 s on the device), and
  - by a key derived from the **24-word seed** (BIP39 entropy, then HKDF-SHA-256).
- Optional device unlock: the vault key cached in the OS keychain
  (Electron safeStorage / Android Keystore / macOS Keychain), with auto-lock.
  If the OS has no real keychain, the person is told and it stays off.
- Quantum resistance: data at rest uses only 256-bit symmetric cryptography,
  which keeps about 128-bit strength against quantum attacks (Grover's
  algorithm). Anything that needs a key exchange — device pairing and sync —
  uses hybrid **X25519 + ML-KEM-768**, so it stays safe if either one breaks.
  ML-KEM is built into Node 24 (Electron 43); mobile uses a Dart library.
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

## Mobile

- The Vault on mobile shares the same format and crypto core (Dart), unlocks
  with the password or biometrics, and syncs through the same encrypted folder
  or server the person chose. Pairing with desktop uses the hybrid key
  exchange over the local network (QR code).
