'use strict';

// API key storage for the built-in assistant (docs/assistant.md). Keys are
// encrypted with Electron's safeStorage, which is injected so this file has no
// Electron import and can be tested, and kept as base64 in a JSON file written
// atomically with mode 0600. A key can also be kept for this session only: it
// then lives in memory, never on disk, and is gone when the app quits. That is
// how the assistant works where safeStorage can't encrypt (Linux without a
// keyring). A key for this session sits on top of a saved key: clear() drops
// it first, and the saved key is used again until the next clear(). A key can
// be saved together with the address it is for (`{ address }`); the host then
// sends it to that address only. Keys never leave the main process: IPC
// exposes only has(), hasSaved(), isSessionOnly(), address() and available(),
// never a key.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const PROVIDER_ID = /^[a-z0-9-]{1,40}$/;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const MAX_KEY = 8192;
const MAX_ADDRESS = 2048;
const FILE_MODE = 0o600;
const DIR_MODE = 0o700;

const UNAVAILABLE = 'Secure storage isn\'t available on this computer, so the key can\'t be saved. You can use it for this session only.';
const READ_FAILED = 'The key file couldn\'t be read.';

function validProvider(provider) {
  return typeof provider === 'string' && PROVIDER_ID.test(provider);
}

function checkProvider(provider) {
  if (!validProvider(provider)) throw new Error('That isn\'t a known assistant provider.');
}

/** `opts.sessionOnly`, which must be a boolean when given. */
function sessionOnlyOption(opts) {
  if (opts === undefined || opts === null) return false;
  if (typeof opts !== 'object') throw new Error('The key options are not valid.');
  if (opts.sessionOnly === undefined) return false;
  if (typeof opts.sessionOnly !== 'boolean') throw new Error('sessionOnly must be true or false.');
  return opts.sessionOnly;
}

/** `opts.address`, the address the key is for: '' when not given. */
function addressOption(opts) {
  if (opts === undefined || opts === null || typeof opts !== 'object' || opts.address === undefined) return '';
  const { address } = opts;
  if (typeof address !== 'string' || address.length > MAX_ADDRESS || CONTROL_CHARS.test(address)) {
    throw new Error('The address for the key is not valid.');
  }
  return address;
}

function encryptionAvailable(safeStorage) {
  try {
    return safeStorage.isEncryptionAvailable() === true;
  } catch {
    return false;
  }
}

class SecretStore {
  /**
   * @param {object} opts
   * @param {string} opts.file  <userData>/assistant-keys.json
   * @param {object} opts.safeStorage  Electron's safeStorage, or a fake in tests
   * @param {string} [opts.platform]  process.platform, injectable for tests
   */
  constructor({ file, safeStorage, platform = process.platform } = {}) {
    if (typeof file !== 'string' || !file) throw new TypeError('SecretStore needs a file path');
    if (!safeStorage || typeof safeStorage.isEncryptionAvailable !== 'function'
      || typeof safeStorage.encryptString !== 'function' || typeof safeStorage.decryptString !== 'function') {
      throw new TypeError('SecretStore needs safeStorage');
    }
    this.file = file;
    this._safeStorage = safeStorage;
    this._platform = platform;
    this._session = new Map(); // provider -> { key, address } kept for this session only, never written
  }

  /**
   * `{ ok, backend, weak, sessionOnlyAvailable }`; weak when Linux has no
   * keyring and keys are only obfuscated ('basic_text'). Keys for this session
   * only work everywhere, encrypted storage or not.
   */
  available() {
    const backend = this._backend();
    return { ok: encryptionAvailable(this._safeStorage), backend, weak: backend === 'basic_text', sessionOnlyAvailable: true };
  }

  /**
   * Encrypts and saves the key, replacing a key kept for this session. With
   * `{ sessionOnly: true }` it keeps the key in memory instead and leaves the
   * file alone; it then wins over a saved key until clear() or a restart. An
   * empty key removes both the saved key and the one for this session, or with
   * `{ sessionOnly: true }` only the one for this session. With `{ address }`
   * the key is kept together with the address it is for (see address()).
   * Throws a plain message when it can't be saved.
   */
  set(provider, key, opts) {
    checkProvider(provider);
    const sessionOnly = sessionOnlyOption(opts);
    const address = addressOption(opts);
    if (key !== undefined && key !== null && typeof key !== 'string') throw new Error('The key must be text.');
    const value = (key || '').trim();
    if (!value) {
      // The file first, so a failure leaves both keys as they were.
      if (!sessionOnly) this._clearSaved(provider);
      this._session.delete(provider);
      return;
    }
    if (value.length > MAX_KEY) throw new Error('That key is too long.');
    if (CONTROL_CHARS.test(value)) throw new Error('That key has characters a key can\'t contain.');
    if (sessionOnly) {
      this._session.set(provider, { key: value, address });
      return;
    }
    if (!encryptionAvailable(this._safeStorage)) throw new Error(UNAVAILABLE);
    let blob;
    try {
      blob = this._safeStorage.encryptString(value);
    } catch (err) {
      throw new Error('The key couldn\'t be encrypted.', { cause: err });
    }
    if (!(blob instanceof Uint8Array) || blob.length === 0) throw new Error('The key couldn\'t be encrypted.');
    const data = this._read({ strict: true });
    data[provider] = { blob: Buffer.from(blob).toString('base64'), address };
    this._write(data);
    this._session.delete(provider);
  }

  /** The key for this session, else the decrypted saved key, or '' when there is none or it can't be decrypted. */
  get(provider) {
    if (!validProvider(provider)) return '';
    if (this._session.has(provider)) return this._session.get(provider).key;
    const stored = this._read()[provider];
    if (!stored) return '';
    try {
      const key = this._safeStorage.decryptString(Buffer.from(stored.blob, 'base64'));
      return typeof key === 'string' ? key : '';
    } catch {
      return '';
    }
  }

  /** Whether a key is set, for this session or saved. It does not decrypt, so it never triggers a keychain prompt. */
  has(provider) {
    return validProvider(provider) && (this._session.has(provider) || this.hasSaved(provider));
  }

  /** Whether a saved key is on disk, even under a key for this session. It does not decrypt either. */
  hasSaved(provider) {
    return validProvider(provider) && Boolean(this._read()[provider]);
  }

  /**
   * The address the key in use was saved for, or '' when there is no key or
   * it was saved without one (before keys were tied to an address). It does
   * not decrypt.
   */
  address(provider) {
    if (!validProvider(provider)) return '';
    if (this._session.has(provider)) return this._session.get(provider).address;
    const stored = this._read()[provider];
    return stored ? stored.address : '';
  }

  /** Whether the key in use is kept for this session only. */
  isSessionOnly(provider) {
    return validProvider(provider) && this._session.has(provider);
  }

  /**
   * Removes the key in use. That is the key for this session when there is
   * one, which never touches the file: a saved key under it is used again and
   * goes on the next clear(). Otherwise it is the saved key. Throws a plain
   * message when the file can't be read or saved.
   */
  clear(provider) {
    checkProvider(provider);
    if (this._session.delete(provider)) return;
    this._clearSaved(provider);
  }

  /** Removes the saved key from the file; throws a plain message when the file can't be read or saved. */
  _clearSaved(provider) {
    const data = this._read({ strict: true });
    if (!Object.prototype.hasOwnProperty.call(data, provider)) return;
    delete data[provider];
    this._write(data);
  }

  _backend() {
    const fn = this._safeStorage.getSelectedStorageBackend;
    if (typeof fn === 'function') {
      try {
        const backend = fn.call(this._safeStorage);
        if (typeof backend === 'string' && backend) return backend;
      } catch { /* fall back to the platform's store */ }
    }
    if (this._platform === 'darwin') return 'keychain';
    if (this._platform === 'win32') return 'dpapi';
    return 'unknown';
  }

  /**
   * The saved entries, provider -> { blob, address }. On disk an entry is the
   * base64 of the encrypted key, or `{ encrypted, address }` for a key saved
   * with the address it is for. A missing file, or one that isn't a JSON
   * object, counts as empty. Any other read failure (no permission, a folder
   * in its place, an I/O error) counts as empty only for reads; with
   * `strict`, used before a write, it throws instead, so a write never
   * replaces keys it couldn't see.
   */
  _read({ strict = false } = {}) {
    const data = Object.create(null);
    let raw;
    try {
      raw = fs.readFileSync(this.file, 'utf8');
    } catch (err) {
      if (!strict || (err && err.code === 'ENOENT')) return data;
      throw new Error(READ_FAILED, { cause: err });
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return data;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return data;
    for (const [provider, value] of Object.entries(parsed)) {
      if (!validProvider(provider)) continue;
      if (typeof value === 'string' && BASE64.test(value)) {
        data[provider] = { blob: value, address: '' };
      } else if (value && typeof value === 'object' && !Array.isArray(value)
        && typeof value.encrypted === 'string' && BASE64.test(value.encrypted)
        && typeof value.address === 'string' && value.address.length <= MAX_ADDRESS && !CONTROL_CHARS.test(value.address)) {
        data[provider] = { blob: value.encrypted, address: value.address };
      }
    }
    return data;
  }

  /** Writes a temporary file with mode 0600, then renames it over the real one. */
  _write(entries) {
    const data = {};
    for (const [provider, { blob, address }] of Object.entries(entries)) {
      data[provider] = address ? { encrypted: blob, address } : blob;
    }
    const dir = path.dirname(this.file);
    const tmp = path.join(dir, `.${path.basename(this.file)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
    try {
      fs.mkdirSync(dir, { recursive: true, mode: DIR_MODE });
      const fd = fs.openSync(tmp, 'wx', FILE_MODE);
      try {
        fs.writeFileSync(fd, JSON.stringify(data, null, 1) + '\n');
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(tmp, this.file);
      if (this._platform !== 'win32') fs.chmodSync(this.file, FILE_MODE);
    } catch (err) {
      try { fs.unlinkSync(tmp); } catch { /* not created, or already renamed */ }
      throw new Error('The key file couldn\'t be saved.', { cause: err });
    }
  }
}

module.exports = { SecretStore };
