'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { JsonStore, HistoryStore, BookmarkStore } = require('../src/main/state');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'biclutch-state-'));

test('JsonStore persists and reloads with defaults merged', () => {
  const file = path.join(tmp, 's.json');
  const a = new JsonStore(file, { x: 1, nested: { y: 2, z: 3 } });
  a.set({ nested: { y: 9 } });
  a.flush();
  const b = new JsonStore(file, { x: 1, nested: { y: 2, z: 3 }, added: 'later' });
  assert.equal(b.get().nested.y, 9);
  assert.equal(b.get().nested.z, 3);
  assert.equal(b.get().added, 'later');
});

test('HistoryStore records, queries, suggests and clears', () => {
  const h = new HistoryStore(path.join(tmp, 'h.json'));
  h.record('https://example.com/', 'Example Domain');
  h.record('https://example.com/', 'Example Domain');
  h.record('https://github.com/Dhiva-Labs', 'Dhiva Labs');
  h.record('biclutch://settings', 'ignored'); // non-http ignored

  const q = h.query('example');
  assert.equal(q.length, 1);
  assert.equal(q[0].visits, 2);

  const s = h.suggest('exam');
  assert.ok(s.length >= 1);
  assert.equal(s[0].url, 'https://example.com/');

  const top = h.topSites(5);
  assert.ok(top.length === 2);

  h.remove('https://example.com/');
  assert.equal(h.query('example').length, 0);
  h.clear();
  assert.equal(h.query('').length, 0);
});

test('BookmarkStore toggles', () => {
  const b = new BookmarkStore(path.join(tmp, 'b.json'));
  assert.equal(b.toggle('https://a.com/', 'A'), true);
  assert.ok(b.has('https://a.com/'));
  assert.equal(b.toggle('https://a.com/', 'A'), false);
  assert.ok(!b.has('https://a.com/'));
});

test('settings from before Settings > Privacy get its defaults, and saved choices survive', () => {
  const { createStores, SETTINGS_DEFAULTS } = require('../src/main/state');
  const dir = fs.mkdtempSync(path.join(tmp, 'privacy-'));
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ searchEngine: 'brave', privacy: { webrtc: 'default' } }));
  const stores = createStores(dir);
  const p = stores.settings.get().privacy;
  assert.deepEqual(p, { thirdPartyCookies: 'allow', webrtc: 'default', updateCheck: false });
  assert.deepEqual(SETTINGS_DEFAULTS.privacy, { thirdPartyCookies: 'allow', webrtc: 'protect', updateCheck: false });
  // The update check's memory is its own file, empty until a check runs.
  assert.deepEqual(stores.updates.get(), { checkedAt: 0, latest: '', url: '', error: '' });
  stores.updates.set({ checkedAt: 5, latest: '0.2.0' });
  stores.updates.flush();
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'update-check.json'), 'utf8')).latest, '0.2.0');
});

// ---------------------------------------------------------------- writes that fail

const { withRetry } = require('../src/main/state');

/** Runs fn with fs[name] replaced by `fake` (given the original), then puts it back. */
function withFake(name, fake, fn) {
  const original = fs[name];
  fs[name] = (...args) => fake(original, ...args);
  try {
    return fn();
  } finally {
    fs[name] = original;
  }
}

const busy = (code) => Object.assign(new Error(`${code}: resource busy or locked`), { code });

test('withRetry tries again on Windows while a file is briefly held, a bounded number of times', () => {
  const waits = [];
  const wait = (ms) => waits.push(ms);
  // Busy twice, then it works.
  let n = 0;
  assert.equal(withRetry(() => { if (++n < 3) throw busy('EBUSY'); return 'ok'; }, { platform: 'win32', wait }), 'ok');
  assert.equal(n, 3);
  assert.deepEqual(waits, [10, 20]);
  // Each code a held file gives on Windows.
  for (const code of ['EPERM', 'EBUSY', 'EACCES']) {
    n = 0;
    waits.length = 0;
    assert.throws(() => withRetry(() => { n++; throw busy(code); }, { platform: 'win32', wait }), { code });
    assert.equal(n, 6, code);
    // About 200 ms in all, never more than a quarter of a second.
    const total = waits.reduce((a, b) => a + b, 0);
    assert.ok(total >= 150 && total <= 250, String(total));
  }
  // Other errors, and every error elsewhere, are thrown at once.
  for (const [platform, code] of [['win32', 'ENOSPC'], ['win32', 'ENOENT'], ['linux', 'EPERM'], ['darwin', 'EBUSY']]) {
    n = 0;
    assert.throws(() => withRetry(() => { n++; throw busy(code); }, { platform, wait }), { code });
    assert.equal(n, 1, `${platform} ${code}`);
  }
  // A wait that fails does not stop the attempts.
  n = 0;
  assert.equal(withRetry(() => { if (++n < 4) throw busy('EPERM'); return n; }, { platform: 'win32', wait: () => { throw new Error('no wait'); } }), 4);
});

test('withRetry really waits between attempts by default', () => {
  let n = 0;
  const started = Date.now();
  assert.throws(() => withRetry(() => { n++; throw busy('EBUSY'); }, { platform: 'win32' }), { code: 'EBUSY' });
  const took = Date.now() - started;
  assert.equal(n, 6);
  assert.ok(took >= 150 && took < 2000, `took ${took} ms`);
});

test('JsonStore: a rename that keeps failing leaves the old file as it was and no tmp file behind', () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'rename-'));
  const file = path.join(dir, 'settings.json');
  const store = new JsonStore(file, { a: 1 }, { fileMode: 0o600 });
  store.set({ a: 2 });
  store.flush();
  const before = fs.readFileSync(file);
  store.set({ a: 3, big: 'x'.repeat(100000) });
  const errors = [];
  const origError = console.error;
  console.error = (...args) => errors.push(args.join(' '));
  try {
    withFake('renameSync', (orig, from, to) => { if (to === file) throw busy('EPERM'); return orig(from, to); }, () => store.flush());
  } finally {
    console.error = origError;
  }
  assert.deepEqual(fs.readFileSync(file), before);
  assert.deepEqual(fs.readdirSync(dir), ['settings.json']);
  assert.match(errors.join('\n'), /flush failed/);
  // The next flush that can rename writes the new data.
  store.flush();
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).a, 3);
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

test('JsonStore: a write that fails partway (a full disk) leaves the old file as it was', () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'full-'));
  const file = path.join(dir, 'bookmarks.json');
  const store = new JsonStore(file, { items: [] });
  store.set({ items: [{ url: 'https://a.example/' }] });
  store.flush();
  const before = fs.readFileSync(file);
  store.set({ items: [] });
  const origError = console.error;
  console.error = () => {};
  try {
    withFake('writeFileSync', (orig, target, data, opts) => {
      orig(target, String(data).slice(0, 5), opts);
      throw busy('ENOSPC');
    }, () => store.flush());
  } finally {
    console.error = origError;
  }
  assert.deepEqual(fs.readFileSync(file), before);
  assert.deepEqual(fs.readdirSync(dir), ['bookmarks.json']);
});

test('JsonStore on Windows: a file briefly held open is written once it is let go', () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'held-'));
  const file = path.join(dir, 'session.json');
  const store = new JsonStore(file, { windows: [] });
  store.set({ windows: [1] });
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
  let tries = 0;
  try {
    withFake('renameSync', (orig, from, to) => {
      if (to === file && ++tries < 3) throw busy(tries === 1 ? 'EBUSY' : 'EPERM');
      return orig(from, to);
    }, () => store.flush());
  } finally {
    Object.defineProperty(process, 'platform', platform);
  }
  assert.equal(tries, 3);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { windows: [1] });
  assert.deepEqual(fs.readdirSync(dir), ['session.json']);
});

test('JsonStore: the tmp file is flushed to disk and closed before it is renamed into place', () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'fsync-'));
  const file = path.join(dir, 'session.json');
  const store = new JsonStore(file, { windows: [] });
  store.set({ windows: [1] });
  const steps = [];
  let fd = null;
  withFake('openSync', (orig, p, ...rest) => {
    const opened = orig(p, ...rest);
    if (p === file + '.tmp') fd = opened;
    return opened;
  }, () => withFake('fsyncSync', (orig, f) => {
    steps.push(f === fd ? 'fsync tmp' : 'fsync other');
    return orig(f);
  }, () => withFake('closeSync', (orig, f) => {
    steps.push(f === fd ? 'close tmp' : 'close other');
    return orig(f);
  }, () => withFake('renameSync', (orig, from, to) => {
    steps.push(from === file + '.tmp' && to === file ? 'rename' : 'rename other');
    return orig(from, to);
  }, () => store.flush()))));
  assert.notStrictEqual(fd, null);
  assert.deepStrictEqual(steps, ['fsync tmp', 'close tmp', 'rename']);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { windows: [1] });
});

test('JsonStore: a failed fsync leaves the old file as it was, closes the tmp file and removes it', () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'fsync-fail-'));
  const file = path.join(dir, 'bookmarks.json');
  const store = new JsonStore(file, { items: [] });
  store.set({ items: [{ url: 'https://a.example/' }] });
  store.flush();
  const before = fs.readFileSync(file);
  store.set({ items: [] });
  const open = new Set();
  const errors = [];
  const origError = console.error;
  console.error = (...args) => errors.push(args.join(' '));
  try {
    withFake('openSync', (orig, ...args) => { const f = orig(...args); open.add(f); return f; },
      () => withFake('closeSync', (orig, f) => { open.delete(f); return orig(f); },
        () => withFake('fsyncSync', () => { throw busy('EIO'); }, () => store.flush())));
  } finally {
    console.error = origError;
  }
  assert.deepEqual(fs.readFileSync(file), before);
  assert.deepEqual(fs.readdirSync(dir), ['bookmarks.json']);
  assert.strictEqual(open.size, 0, 'the tmp file was left open');
  assert.match(errors.join('\n'), /flush failed/);
});

test('JsonStore: on a file system that cannot fsync, the data is still saved', () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'nosync-'));
  const file = path.join(dir, 'stats.json');
  const store = new JsonStore(file, { blockedTotal: 0 });
  for (const code of ['EINVAL', 'ENOTSUP', 'ENOSYS']) {
    store.set({ blockedTotal: code.length });
    withFake('fsyncSync', () => { throw busy(code); }, () => store.flush());
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).blockedTotal, code.length, code);
    assert.deepEqual(fs.readdirSync(dir), ['stats.json']);
  }
});

test('JsonStore: a longer tmp file left from a crash is emptied, not written over in part', () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'leftover-'));
  const file = path.join(dir, 'settings.json');
  fs.writeFileSync(file + '.tmp', 'x'.repeat(5000), { mode: 0o644 });
  const store = new JsonStore(file, { a: 1 }, { fileMode: 0o600 });
  store.set({ a: 2 });
  store.flush();
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { a: 2 });
  assert.deepEqual(fs.readdirSync(dir), ['settings.json']);
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});
