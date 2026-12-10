'use strict';

const { test, describe, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { SecretStore } = require('../src/main/agent/panel/keys');

const TMP_ROOT = path.join(__dirname, '..', '.tmp');
fs.mkdirSync(TMP_ROOT, { recursive: true });
const tmp = fs.mkdtempSync(path.join(TMP_ROOT, 'biclutch-keys-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

let fileCount = 0;
function newFile() {
  fileCount += 1;
  return path.join(tmp, `keys-${fileCount}`, 'assistant-keys.json');
}

const KEY = 'sk-ant-api03-abcdefghijklmnop';
const POSIX = process.platform !== 'win32';
const ROOT = typeof process.getuid === 'function' && process.getuid() === 0;
const READ_FAILED = 'The key file couldn\'t be read.';

/** A stand-in for Electron's safeStorage: reversible, but never stores the plaintext. */
function fakeSafeStorage({ available = true, backend } = {}) {
  const safe = {
    available,
    encrypted: 0,
    decrypted: 0,
    isEncryptionAvailable() { return this.available; },
    encryptString(s) {
      this.encrypted += 1;
      return Buffer.from(`ENC:${Buffer.from(s, 'utf8').toString('hex')}`);
    },
    decryptString(buf) {
      this.decrypted += 1;
      const text = Buffer.from(buf).toString('utf8');
      if (!text.startsWith('ENC:')) throw new Error('Error while decrypting the ciphertext provided to safeStorage.decryptString.');
      return Buffer.from(text.slice(4), 'hex').toString('utf8');
    },
  };
  if (backend !== undefined) safe.getSelectedStorageBackend = () => backend;
  return safe;
}

function store(opts = {}) {
  const safeStorage = opts.safeStorage || fakeSafeStorage(opts);
  const file = opts.file || newFile();
  return { s: new SecretStore({ file, safeStorage, platform: opts.platform }), file, safeStorage };
}

function mode(file) {
  return fs.statSync(file).mode & 0o777;
}

describe('SecretStore', () => {
  test('needs a file and a safeStorage', () => {
    assert.throws(() => new SecretStore({ safeStorage: fakeSafeStorage() }), TypeError);
    assert.throws(() => new SecretStore({ file: newFile() }), TypeError);
    assert.throws(() => new SecretStore({ file: newFile(), safeStorage: { encryptString() {} } }), TypeError);
  });

  test('set, get, has and clear round-trip a key', () => {
    const { s } = store();
    assert.strictEqual(s.has('anthropic'), false);
    assert.strictEqual(s.get('anthropic'), '');
    s.set('anthropic', KEY);
    assert.strictEqual(s.has('anthropic'), true);
    assert.strictEqual(s.get('anthropic'), KEY);
    s.clear('anthropic');
    assert.strictEqual(s.has('anthropic'), false);
    assert.strictEqual(s.get('anthropic'), '');
  });

  test('the file holds { provider: base64 } of the encrypted bytes, never the key', () => {
    const { s, file } = store();
    s.set('anthropic', KEY);
    const raw = fs.readFileSync(file, 'utf8');
    assert.ok(!raw.includes(KEY), 'the plaintext key is not in the file');
    const data = JSON.parse(raw);
    assert.deepStrictEqual(Object.keys(data), ['anthropic']);
    const blob = Buffer.from(data.anthropic, 'base64');
    assert.strictEqual(blob.toString('utf8'), `ENC:${Buffer.from(KEY).toString('hex')}`);
  });

  test('a new store reads keys saved by an earlier one', () => {
    const { s, file, safeStorage } = store();
    s.set('openai', 'sk-openai-1234567890');
    const again = new SecretStore({ file, safeStorage });
    assert.strictEqual(again.get('openai'), 'sk-openai-1234567890');
  });

  test('keys of different providers are independent', () => {
    const { s } = store();
    s.set('anthropic', KEY);
    s.set('openrouter', 'sk-or-v1-xyz');
    s.clear('anthropic');
    assert.strictEqual(s.get('anthropic'), '');
    assert.strictEqual(s.get('openrouter'), 'sk-or-v1-xyz');
    s.set('openrouter', 'sk-or-v1-new');
    assert.strictEqual(s.get('openrouter'), 'sk-or-v1-new');
  });

  test('keys are trimmed; an empty or blank key clears', () => {
    const { s } = store();
    s.set('gemini', `  ${KEY}\n`);
    assert.strictEqual(s.get('gemini'), KEY);
    s.set('gemini', '');
    assert.strictEqual(s.has('gemini'), false);
    s.set('gemini', KEY);
    s.set('gemini', '   \n');
    assert.strictEqual(s.has('gemini'), false);
    s.set('gemini', KEY);
    s.set('gemini', null);
    assert.strictEqual(s.has('gemini'), false);
  });

  test('refuses keys that are not text, too long, or contain control characters', () => {
    const { s } = store();
    assert.throws(() => s.set('openai', 12345), { message: 'The key must be text.' });
    assert.throws(() => s.set('openai', 'k'.repeat(8193)), { message: 'That key is too long.' });
    assert.throws(() => s.set('openai', 'sk-abc\r\nX-Evil: 1'), /characters a key can't contain/);
    assert.throws(() => s.set('openai', 'sk-\u0000abc'), /characters a key can't contain/);
    assert.strictEqual(s.has('openai'), false);
  });

  test('provider ids must match /^[a-z0-9-]{1,40}$/', () => {
    const { s, file } = store();
    for (const good of ['a', 'openai', 'lm-studio', 'x1', 'a'.repeat(40)]) {
      s.set(good, KEY);
      assert.strictEqual(s.get(good), KEY, good);
      s.clear(good);
    }
    for (const bad of ['', 'OpenAI', 'a'.repeat(41), '../etc', 'a b', 'a_b', '__proto__', 'constructor!', null, undefined, 7, {}]) {
      assert.throws(() => s.set(bad, KEY), { message: 'That isn\'t a known assistant provider.' }, String(bad));
      assert.throws(() => s.clear(bad), { message: 'That isn\'t a known assistant provider.' }, String(bad));
      assert.strictEqual(s.get(bad), '');
      assert.strictEqual(s.has(bad), false);
    }
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')), {});
  });

  test('set refuses when encryption is unavailable, and writes nothing', () => {
    const { s, file, safeStorage } = store({ available: false });
    assert.throws(() => s.set('anthropic', KEY), /Secure storage isn't available/);
    assert.strictEqual(fs.existsSync(file), false);
    assert.strictEqual(safeStorage.encrypted, 0);
  });

  test('when encryption becomes unavailable, saved keys stay and clearing still works', () => {
    const { s, safeStorage } = store();
    s.set('anthropic', KEY);
    s.set('openai', 'sk-openai-1234567890');
    safeStorage.available = false;
    assert.throws(() => s.set('anthropic', 'sk-ant-other-key'), /Secure storage isn't available/);
    safeStorage.available = true;
    assert.strictEqual(s.get('anthropic'), KEY, 'the refused set left the old key');
    safeStorage.available = false;
    s.clear('anthropic');
    s.set('openai', '');
    assert.strictEqual(s.has('anthropic'), false);
    assert.strictEqual(s.has('openai'), false);
  });

  test('isEncryptionAvailable throwing counts as unavailable', () => {
    const safeStorage = fakeSafeStorage();
    safeStorage.isEncryptionAvailable = () => { throw new Error('app not ready'); };
    const { s } = store({ safeStorage });
    assert.strictEqual(s.available().ok, false);
    assert.throws(() => s.set('anthropic', KEY), /Secure storage isn't available/);
  });

  test('an encryption failure is a plain message', () => {
    const safeStorage = fakeSafeStorage();
    safeStorage.encryptString = () => { throw new Error('keyring locked'); };
    const { s, file } = store({ safeStorage });
    assert.throws(() => s.set('anthropic', KEY), { message: 'The key couldn\'t be encrypted.' });
    assert.strictEqual(fs.existsSync(file), false);
  });

  test('get returns an empty string when the saved key cannot be decrypted', () => {
    const { s, file } = store();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ anthropic: Buffer.from('garbage').toString('base64') }));
    assert.strictEqual(s.has('anthropic'), true);
    assert.strictEqual(s.get('anthropic'), '');
  });

  test('has() never decrypts', () => {
    const { s, safeStorage } = store();
    s.set('anthropic', KEY);
    s.has('anthropic');
    s.has('openai');
    assert.strictEqual(safeStorage.decrypted, 0);
  });

  test('a corrupt or unexpected file counts as empty and is replaced on the next set', () => {
    for (const content of ['{not json', '[]', 'null', '"text"', '42', '']) {
      const { s, file } = store();
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content);
      assert.strictEqual(s.has('anthropic'), false, content);
      assert.strictEqual(s.get('anthropic'), '', content);
      s.clear('anthropic'); // nothing to clear: no throw
      s.set('anthropic', KEY);
      assert.strictEqual(s.get('anthropic'), KEY, content);
      assert.deepStrictEqual(Object.keys(JSON.parse(fs.readFileSync(file, 'utf8'))), ['anthropic']);
    }
  });

  test('an unreadable file is never overwritten: set and clear throw, get and has read as empty', {
    skip: (!POSIX || ROOT) && 'needs POSIX permissions that bind this user',
  }, () => {
    const { s, file } = store();
    s.set('anthropic', KEY);
    s.set('openai', 'sk-openai-1234567890');
    const before = fs.readFileSync(file);
    fs.chmodSync(file, 0o000);
    try {
      assert.throws(() => s.set('gemini', 'gemini-key-123'), { message: READ_FAILED });
      assert.throws(() => s.set('anthropic', ''), { message: READ_FAILED }, 'an empty key clears, which also needs the file');
      assert.throws(() => s.clear('openai'), { message: READ_FAILED });
      assert.strictEqual(s.has('anthropic'), false);
      assert.strictEqual(s.get('anthropic'), '');
    } finally {
      fs.chmodSync(file, 0o600);
    }
    assert.deepStrictEqual(fs.readFileSync(file), before, 'the file bytes are unchanged');
    assert.deepStrictEqual(fs.readdirSync(path.dirname(file)), ['assistant-keys.json'], 'no temporary file is left');
    assert.strictEqual(s.get('anthropic'), KEY);
    assert.strictEqual(s.get('openai'), 'sk-openai-1234567890');
  });

  test('any read failure other than a missing file stops a write (EIO, EMFILE, a folder in its place)', () => {
    const { s, file } = store();
    s.set('anthropic', KEY);
    const before = fs.readFileSync(file);
    const original = fs.readFileSync;
    for (const code of ['EIO', 'EMFILE', 'EACCES', 'EPERM']) {
      fs.readFileSync = (target, ...rest) => {
        if (target === file) throw Object.assign(new Error(`${code}: simulated`), { code });
        return original(target, ...rest);
      };
      try {
        assert.throws(() => s.set('openai', 'sk-openai-1234567890'), { message: READ_FAILED }, code);
        assert.throws(() => s.clear('anthropic'), { message: READ_FAILED }, code);
        assert.strictEqual(s.has('anthropic'), false, code);
      } finally {
        fs.readFileSync = original;
      }
    }
    assert.deepStrictEqual(fs.readFileSync(file), before, 'the file bytes are unchanged');

    const dirFile = newFile();
    fs.mkdirSync(dirFile, { recursive: true });
    const folder = store({ file: dirFile }).s;
    assert.strictEqual(folder.has('anthropic'), false);
    assert.throws(() => folder.set('anthropic', KEY), { message: READ_FAILED });
    assert.throws(() => folder.clear('anthropic'), { message: READ_FAILED });
    assert.strictEqual(fs.statSync(dirFile).isDirectory(), true);
  });

  test('a read error keeps the cause for the log but only the plain message is shown', () => {
    const { s, file } = store();
    const original = fs.readFileSync;
    fs.readFileSync = (target, ...rest) => {
      if (target === file) throw Object.assign(new Error('EIO: i/o error, open'), { code: 'EIO' });
      return original(target, ...rest);
    };
    try {
      assert.throws(() => s.set('anthropic', KEY), (err) => err.message === READ_FAILED && err.cause.code === 'EIO');
    } finally {
      fs.readFileSync = original;
    }
    assert.strictEqual(fs.existsSync(file), false, 'nothing was written');
  });

  test('bad entries in the file are ignored and dropped on the next write', () => {
    const { s, file } = store();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const good = Buffer.from(`ENC:${Buffer.from(KEY).toString('hex')}`).toString('base64');
    fs.writeFileSync(file, JSON.stringify({ anthropic: good, 'Bad Id': good, openai: 42, gemini: 'not base64!', ollama: '' }));
    assert.strictEqual(s.get('anthropic'), KEY);
    assert.strictEqual(s.has('openai'), false);
    assert.strictEqual(s.has('gemini'), false);
    assert.strictEqual(s.has('ollama'), false);
    s.set('lmstudio', 'lm-key-123');
    assert.deepStrictEqual(Object.keys(JSON.parse(fs.readFileSync(file, 'utf8'))).sort(), ['anthropic', 'lmstudio']);
  });

  test('a missing folder is created', () => {
    const file = path.join(tmp, 'deep', 'er', 'assistant-keys.json');
    const { s } = store({ file });
    s.set('anthropic', KEY);
    assert.strictEqual(new SecretStore({ file, safeStorage: fakeSafeStorage() }).get('anthropic'), KEY);
  });

  test('writes atomically: a new file is renamed into place and no temporary file is left', () => {
    const { s, file } = store();
    s.set('anthropic', KEY);
    const before = fs.statSync(file).ino;
    s.set('openai', 'sk-openai-1234567890');
    const afterIno = fs.statSync(file).ino;
    if (POSIX) assert.notStrictEqual(afterIno, before, 'the file was replaced by rename, not rewritten in place');
    s.clear('openai');
    assert.deepStrictEqual(fs.readdirSync(path.dirname(file)), ['assistant-keys.json']);
  });

  test('a failed write leaves the old file untouched and no temporary file', () => {
    const { s, file } = store();
    s.set('anthropic', KEY);
    const original = fs.renameSync;
    fs.renameSync = () => { throw Object.assign(new Error('EXDEV: cross-device link'), { code: 'EXDEV' }); };
    try {
      assert.throws(() => s.set('openai', 'sk-openai-1234567890'), { message: 'The key file couldn\'t be saved.' });
    } finally {
      fs.renameSync = original;
    }
    assert.deepStrictEqual(Object.keys(JSON.parse(fs.readFileSync(file, 'utf8'))), ['anthropic']);
    assert.deepStrictEqual(fs.readdirSync(path.dirname(file)), ['assistant-keys.json']);
  });

  test('the file has mode 0600, even when an older file was wider', { skip: !POSIX && 'POSIX file modes' }, () => {
    const { s, file } = store();
    s.set('anthropic', KEY);
    assert.strictEqual(mode(file), 0o600);
    fs.chmodSync(file, 0o644);
    s.set('openai', 'sk-openai-1234567890');
    assert.strictEqual(mode(file), 0o600);
    fs.chmodSync(file, 0o666);
    s.clear('openai');
    assert.strictEqual(mode(file), 0o600);
  });

  test('chmod runs after the rename on POSIX and is skipped on win32', () => {
    const original = { chmodSync: fs.chmodSync, renameSync: fs.renameSync };
    const order = [];
    fs.renameSync = (...args) => { order.push('rename'); return original.renameSync(...args); };
    fs.chmodSync = (target, m) => { order.push(`chmod ${path.basename(target)} ${m.toString(8)}`); };
    try {
      store({ platform: 'linux' }).s.set('anthropic', KEY);
      assert.deepStrictEqual(order, ['rename', 'chmod assistant-keys.json 600']);
      order.length = 0;
      store({ platform: 'win32' }).s.set('anthropic', KEY);
      assert.deepStrictEqual(order, ['rename']);
    } finally {
      fs.chmodSync = original.chmodSync;
      fs.renameSync = original.renameSync;
    }
  });
});

describe('SecretStore.available()', () => {
  test('reports ok and the backend', () => {
    assert.deepStrictEqual(store({ backend: 'gnome_libsecret' }).s.available(), { ok: true, backend: 'gnome_libsecret', weak: false, sessionOnlyAvailable: true });
    assert.deepStrictEqual(store({ backend: 'kwallet6' }).s.available(), { ok: true, backend: 'kwallet6', weak: false, sessionOnlyAvailable: true });
  });

  test('is weak with the basic_text backend (Linux without a keyring)', () => {
    assert.deepStrictEqual(store({ backend: 'basic_text' }).s.available(), { ok: true, backend: 'basic_text', weak: true, sessionOnlyAvailable: true });
  });

  test('reports not ok when encryption is unavailable', () => {
    assert.deepStrictEqual(store({ available: false, backend: 'unknown' }).s.available(), { ok: false, backend: 'unknown', weak: false, sessionOnlyAvailable: true });
  });

  test('without getSelectedStorageBackend (macOS, Windows) names the platform store', () => {
    assert.deepStrictEqual(store({ platform: 'darwin' }).s.available(), { ok: true, backend: 'keychain', weak: false, sessionOnlyAvailable: true });
    assert.deepStrictEqual(store({ platform: 'win32' }).s.available(), { ok: true, backend: 'dpapi', weak: false, sessionOnlyAvailable: true });
    assert.deepStrictEqual(store({ platform: 'linux' }).s.available(), { ok: true, backend: 'unknown', weak: false, sessionOnlyAvailable: true });
  });

  test('a throwing getSelectedStorageBackend falls back to the platform store', () => {
    const safeStorage = fakeSafeStorage();
    safeStorage.getSelectedStorageBackend = () => { throw new Error('not supported'); };
    assert.deepStrictEqual(store({ safeStorage, platform: 'darwin' }).s.available(), { ok: true, backend: 'keychain', weak: false, sessionOnlyAvailable: true });
  });
});

describe('SecretStore: keys for this session only', () => {
  const OTHER = 'sk-openai-1234567890';

  test('a session key is kept in memory: has, get and isSessionOnly see it, nothing is written', () => {
    const { s, file, safeStorage } = store();
    s.set('anthropic', KEY, { sessionOnly: true });
    assert.strictEqual(s.has('anthropic'), true);
    assert.strictEqual(s.get('anthropic'), KEY);
    assert.strictEqual(s.isSessionOnly('anthropic'), true);
    assert.strictEqual(s.isSessionOnly('openai'), false);
    assert.strictEqual(fs.existsSync(file), false, 'no keys file was created');
    assert.strictEqual(fs.existsSync(path.dirname(file)), false, 'not even its folder');
    assert.strictEqual(safeStorage.encrypted, 0);
    assert.strictEqual(safeStorage.decrypted, 0);
  });

  test('works when encryption is unavailable (Linux without a keyring, basic_text)', () => {
    const { s, file, safeStorage } = store({ available: false, backend: 'basic_text' });
    assert.deepStrictEqual(s.available(), { ok: false, backend: 'basic_text', weak: true, sessionOnlyAvailable: true });
    assert.throws(() => s.set('anthropic', KEY), /Secure storage isn't available.*this session only/);
    assert.strictEqual(s.has('anthropic'), false);
    s.set('anthropic', `  ${KEY}\n`, { sessionOnly: true });
    assert.strictEqual(s.get('anthropic'), KEY, 'trimmed like a saved key');
    assert.strictEqual(s.has('anthropic'), true);
    s.set('openai', OTHER, { sessionOnly: true });
    assert.strictEqual(s.get('openai'), OTHER);
    assert.strictEqual(fs.existsSync(file), false);
    assert.strictEqual(safeStorage.encrypted, 0);
  });

  test('a restart (a new store on the same file) forgets session keys', () => {
    const { s, file, safeStorage } = store();
    s.set('openai', OTHER);
    s.set('anthropic', KEY, { sessionOnly: true });
    const again = new SecretStore({ file, safeStorage });
    assert.strictEqual(again.has('anthropic'), false);
    assert.strictEqual(again.get('anthropic'), '');
    assert.strictEqual(again.isSessionOnly('anthropic'), false);
    assert.strictEqual(again.get('openai'), OTHER, 'the saved key is still there');
  });

  test('the keys file never holds a session key and is left byte for byte as it was', () => {
    const { s, file } = store();
    s.set('openai', OTHER);
    const before = fs.readFileSync(file);
    const ino = fs.statSync(file).ino;
    s.set('anthropic', KEY, { sessionOnly: true });
    s.set('gemini', 'gemini-session-key-123', { sessionOnly: true });
    s.get('anthropic');
    s.has('gemini');
    const raw = fs.readFileSync(file);
    assert.deepStrictEqual(raw, before, 'the file bytes are unchanged');
    assert.strictEqual(fs.statSync(file).ino, ino, 'the file was not replaced');
    assert.ok(!raw.toString('utf8').includes(KEY));
    assert.ok(!raw.toString('utf8').includes(Buffer.from(KEY).toString('base64').slice(0, 20)), 'not even encoded');
    assert.deepStrictEqual(Object.keys(JSON.parse(raw.toString('utf8'))), ['openai']);
    assert.deepStrictEqual(fs.readdirSync(path.dirname(file)), ['assistant-keys.json']);
  });

  test('clear forgets a session key; an empty session key clears too', () => {
    const { s, file } = store({ available: false });
    s.set('anthropic', KEY, { sessionOnly: true });
    s.clear('anthropic');
    assert.strictEqual(s.has('anthropic'), false);
    assert.strictEqual(s.get('anthropic'), '');
    assert.strictEqual(s.isSessionOnly('anthropic'), false);
    s.set('anthropic', KEY, { sessionOnly: true });
    s.set('anthropic', '   ', { sessionOnly: true });
    assert.strictEqual(s.has('anthropic'), false);
    s.set('anthropic', KEY, { sessionOnly: true });
    s.set('anthropic', '');
    assert.strictEqual(s.has('anthropic'), false);
    assert.strictEqual(fs.existsSync(file), false);
  });

  test('a session key wins over a saved key; clear drops the session key first, then the saved one', () => {
    const { s, file } = store();
    s.set('anthropic', 'sk-ant-saved-key-0001');
    s.set('anthropic', KEY, { sessionOnly: true });
    assert.strictEqual(s.get('anthropic'), KEY);
    assert.strictEqual(s.isSessionOnly('anthropic'), true);
    assert.strictEqual(s.hasSaved('anthropic'), true, 'the saved key is still on disk under it');
    assert.deepStrictEqual(Object.keys(JSON.parse(fs.readFileSync(file, 'utf8'))), ['anthropic'], 'the saved key stays on disk');
    const before = fs.readFileSync(file);
    s.clear('anthropic');
    assert.deepStrictEqual(fs.readFileSync(file), before, 'forgetting the session key leaves the file alone');
    assert.strictEqual(s.isSessionOnly('anthropic'), false);
    assert.strictEqual(s.has('anthropic'), true);
    assert.strictEqual(s.get('anthropic'), 'sk-ant-saved-key-0001', 'the saved key is used again');
    s.clear('anthropic');
    assert.strictEqual(s.has('anthropic'), false);
    assert.strictEqual(s.hasSaved('anthropic'), false);
    assert.strictEqual(s.get('anthropic'), '');
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')), {});
  });

  test('an empty key removes both keys; an empty session key leaves the saved key alone', () => {
    const { s, file } = store();
    s.set('anthropic', 'sk-ant-saved-key-0001');
    s.set('anthropic', KEY, { sessionOnly: true });
    s.set('anthropic', '', { sessionOnly: true });
    assert.strictEqual(s.isSessionOnly('anthropic'), false);
    assert.strictEqual(s.get('anthropic'), 'sk-ant-saved-key-0001');
    s.set('anthropic', KEY, { sessionOnly: true });
    s.set('anthropic', '');
    assert.strictEqual(s.has('anthropic'), false);
    assert.strictEqual(s.hasSaved('anthropic'), false);
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')), {});
  });

  test('hasSaved sees only the file and never decrypts', () => {
    const { s, safeStorage } = store();
    s.set('anthropic', KEY, { sessionOnly: true });
    assert.strictEqual(s.hasSaved('anthropic'), false, 'a session key is not saved');
    s.set('openai', OTHER);
    assert.strictEqual(s.hasSaved('openai'), true);
    assert.strictEqual(s.hasSaved('gemini'), false);
    for (const bad of ['OpenAI', '__proto__', '', null, undefined]) assert.strictEqual(s.hasSaved(bad), false, String(bad));
    assert.strictEqual(safeStorage.decrypted, 0);
  });

  test('saving a key for good replaces the session key', () => {
    const { s, file, safeStorage } = store();
    s.set('anthropic', 'sk-ant-session-key-01', { sessionOnly: true });
    s.set('anthropic', KEY, { sessionOnly: false });
    assert.strictEqual(s.isSessionOnly('anthropic'), false);
    assert.strictEqual(s.get('anthropic'), KEY);
    assert.strictEqual(new SecretStore({ file, safeStorage }).get('anthropic'), KEY);
  });

  test('a failed save keeps the session key', () => {
    const { s, safeStorage } = store();
    s.set('anthropic', KEY, { sessionOnly: true });
    safeStorage.available = false;
    assert.throws(() => s.set('anthropic', 'sk-ant-other-key-01'), /Secure storage isn't available/);
    assert.strictEqual(s.get('anthropic'), KEY);
    assert.strictEqual(s.isSessionOnly('anthropic'), true);
  });

  test('providers are independent', () => {
    const { s } = store();
    s.set('anthropic', KEY, { sessionOnly: true });
    s.set('openai', OTHER);
    s.clear('anthropic');
    assert.strictEqual(s.get('openai'), OTHER);
    assert.strictEqual(s.isSessionOnly('openai'), false);
  });

  test('session keys are checked like saved keys, and bad options are refused', () => {
    const { s } = store();
    const opts = { sessionOnly: true };
    assert.throws(() => s.set('openai', 12345, opts), { message: 'The key must be text.' });
    assert.throws(() => s.set('openai', 'k'.repeat(8193), opts), { message: 'That key is too long.' });
    assert.throws(() => s.set('openai', 'sk-abc\r\nX-Evil: 1', opts), /characters a key can't contain/);
    for (const bad of ['OpenAI', '__proto__', '../etc', '', null]) {
      assert.throws(() => s.set(bad, KEY, opts), { message: 'That isn\'t a known assistant provider.' }, String(bad));
      assert.strictEqual(s.isSessionOnly(bad), false);
    }
    assert.throws(() => s.set('openai', KEY, { sessionOnly: 'yes' }), { message: 'sessionOnly must be true or false.' });
    assert.throws(() => s.set('openai', KEY, { sessionOnly: 1 }), { message: 'sessionOnly must be true or false.' });
    assert.throws(() => s.set('openai', KEY, 'session'), { message: 'The key options are not valid.' });
    assert.strictEqual(s.has('openai'), false);
    s.set('openai', KEY, {});
    assert.strictEqual(s.isSessionOnly('openai'), false, 'no sessionOnly means saved');
  });

  test('clear forgets the session key without reading the file, so an unreadable file can\'t stop it', () => {
    const { s, file } = store();
    s.set('anthropic', KEY, { sessionOnly: true });
    const original = fs.readFileSync;
    let reads = 0;
    fs.readFileSync = (target, ...rest) => {
      if (target === file) {
        reads += 1;
        throw Object.assign(new Error('EIO: simulated'), { code: 'EIO' });
      }
      return original(target, ...rest);
    };
    try {
      s.clear('anthropic');
      assert.strictEqual(reads, 0, 'the file was not read');
      assert.throws(() => s.clear('anthropic'), { message: READ_FAILED }, 'with no session key left, clear needs the file');
    } finally {
      fs.readFileSync = original;
    }
    assert.strictEqual(s.has('anthropic'), false);
    assert.strictEqual(s.get('anthropic'), '');
  });

  test('an empty key that can\'t reach the file keeps the session key too', () => {
    const { s, file } = store();
    s.set('anthropic', KEY, { sessionOnly: true });
    const original = fs.readFileSync;
    fs.readFileSync = (target, ...rest) => {
      if (target === file) throw Object.assign(new Error('EIO: simulated'), { code: 'EIO' });
      return original(target, ...rest);
    };
    try {
      assert.throws(() => s.set('anthropic', ''), { message: READ_FAILED });
    } finally {
      fs.readFileSync = original;
    }
    assert.strictEqual(s.isSessionOnly('anthropic'), true);
    assert.strictEqual(s.get('anthropic'), KEY);
  });
});
