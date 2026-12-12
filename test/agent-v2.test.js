'use strict';

// Agent abilities v2: upload_file, fill_form, click_at, hover, drag, key
// combinations, frames, handle_dialog, find, list_downloads and
// bring_to_front, with fakes (the in-app run is scripts/smoke-agents-v2.js).

const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const policy = require('../src/main/agent/policy');
const { createTools, fieldKind, toggleValue } = require('../src/main/agent/tools');
const driver = require('../src/main/agent/page-driver');
const cdpTab = require('../src/main/agent/cdp-tab');

// The real path: on Windows the temp folder can be given in its short form
// (RUNNER~1), and the tools show and compare real paths.
const tmpRoot = fs.realpathSync.native(fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'biclutch-v2-')));
process.on('exit', () => fs.rmSync(tmpRoot, { recursive: true, force: true }));

// ---------------------------------------------------------------------------
// A fake webContents.debugger: records commands, answers from handlers.
// ---------------------------------------------------------------------------

class FakeDebugger extends EventEmitter {
  constructor({ handlers = {}, attachThrows = false } = {}) {
    super();
    this.on_ = false;
    this.handlers = handlers;
    this.attachThrows = attachThrows;
    this.sent = [];
    this.attaches = 0;
    this.detaches = 0;
  }

  attach(version) {
    if (this.attachThrows) throw new Error('Another debugger is already attached to this target.');
    assert.equal(version, '1.3');
    this.attaches++;
    this.on_ = true;
  }

  detach() {
    this.detaches++;
    this.on_ = false;
  }

  isAttached() { return this.on_; }

  async sendCommand(method, params = {}, sessionId = '') {
    this.sent.push({ method, params, sessionId: sessionId || '' });
    const h = this.handlers[method];
    return h ? h(params, sessionId || '', this) : {};
  }

  fire(method, params, sessionId = '') {
    this.emit('message', {}, method, params, sessionId);
  }
}

function fakeCdpWc({ handlers, attachThrows, url = 'https://shop.example/page' } = {}) {
  const wc = new EventEmitter();
  wc.id = 7;
  wc.url = url;
  wc.getURL = () => wc.url;
  wc.getTitle = () => 'Shop';
  wc.isDestroyed = () => false;
  wc.debugger = new FakeDebugger({ handlers, attachThrows });
  return wc;
}

const textOf = (result) => result.content.filter((c) => c.type === 'text').map((c) => c.text).join('\n');

// ---------------------------------------------------------------------------
// policy.checkUploadPath
// ---------------------------------------------------------------------------

describe('policy.checkUploadPath', () => {
  const file = { isFile: () => true, size: 1024 };
  const linux = { home: '/home/ada', profileDir: '/home/ada/.config/Biclutch', platform: 'linux', stat: file };
  const mac = { home: '/Users/ada', profileDir: '/Users/ada/Library/Application Support/Biclutch', platform: 'darwin', stat: file };
  const win = { home: 'C:\\Users\\Ada', profileDir: 'C:\\Users\\Ada\\AppData\\Roaming\\Biclutch', platform: 'win32', stat: file };

  test('ordinary files are allowed', () => {
    assert.deepStrictEqual(policy.checkUploadPath('/home/ada/Documents/cv.pdf', linux), { ok: true });
    assert.deepStrictEqual(policy.checkUploadPath('/tmp/photo.jpg', linux), { ok: true });
    assert.deepStrictEqual(policy.checkUploadPath('/Users/ada/Desktop/notes.txt', mac), { ok: true });
    assert.deepStrictEqual(policy.checkUploadPath('C:\\Users\\Ada\\Documents\\cv.pdf', win), { ok: true });
    // Names that only look like the secret folders.
    assert.equal(policy.checkUploadPath('/home/ada/.sshfs/x', linux).ok, true);
    assert.equal(policy.checkUploadPath('/home/ada/notes/.env-guide.md', linux).ok, true);
    assert.equal(policy.checkUploadPath('/home/ada/project/environment.txt', linux).ok, true);
  });

  test('keys, credentials, keyrings and keychains are refused on every platform', () => {
    const cases = [
      ['/home/ada/.ssh/id_ed25519', linux, /\.ssh/], ['/home/ada/.gnupg/private-keys-v1.d/k.key', linux, /\.gnupg/],
      ['/home/ada/.aws/credentials', linux, /\.aws/], ['/home/ada/.azure/accessTokens.json', linux, /\.azure/],
      ['/home/ada/.config/gcloud/credentials.db', linux, /gcloud/], ['/home/ada/.kube/config', linux, /\.kube/],
      ['/home/ada/.docker/config.json', linux, /\.docker/], ['/home/ada/.netrc', linux, /\.netrc/],
      ['/home/ada/.pgpass', linux, /\.pgpass/], ['/home/ada/.git-credentials', linux, /\.git-credentials/],
      ['/home/ada/.local/share/keyrings/login.keyring', linux, /keyring/],
      ['/Users/ada/Library/Keychains/login.keychain-db', mac, /keychain/], ['/Library/Keychains/System.keychain', mac, /keychain/],
      ['C:\\Users\\Ada\\.ssh\\id_rsa', win, /\.ssh/], ['C:\\Users\\Ada\\AppData\\Roaming\\Microsoft\\Credentials\\x', win, /Windows credentials/],
    ];
    for (const [p, opts, why] of cases) {
      const r = policy.checkUploadPath(p, opts);
      assert.equal(r.ok, false, p);
      assert.match(r.reason, why, p);
      assert.ok(r.reason.includes(p), p);
    }
  });

  test('other browsers\' profiles are refused (Linux, snap and Flatpak, macOS, Windows)', () => {
    for (const [p, opts] of [
      ['/home/ada/.config/google-chrome/Default/Cookies', linux], ['/home/ada/.config/chromium/Default/Login Data', linux],
      ['/home/ada/.config/BraveSoftware/Brave-Browser/Default/Cookies', linux], ['/home/ada/.config/microsoft-edge/Default/x', linux],
      ['/home/ada/.mozilla/firefox/abc.default/logins.json', linux], ['/home/ada/.config/vivaldi/Default/x', linux],
      ['/home/ada/.config/opera/Cookies', linux], ['/home/ada/snap/firefox/common/.mozilla/firefox/x', linux],
      ['/home/ada/.var/app/com.google.Chrome/config/google-chrome/x', linux],
      ['/Users/ada/Library/Application Support/Google/Chrome/Default/Cookies', mac],
      ['/Users/ada/Library/Application Support/Firefox/Profiles/x/logins.json', mac],
      ['/Users/ada/Library/Application Support/com.operasoftware.Opera/Cookies', mac],
      ['C:\\Users\\Ada\\AppData\\Local\\Google\\Chrome\\User Data\\Default\\Cookies', win],
      ['C:\\Users\\Ada\\AppData\\Roaming\\Mozilla\\Firefox\\Profiles\\x\\logins.json', win],
      ['C:\\Users\\Ada\\AppData\\Local\\Microsoft\\Edge\\User Data\\x', win],
      ['C:\\Users\\Ada\\AppData\\Roaming\\Opera Software\\Opera Stable\\Cookies', win],
    ]) {
      const r = policy.checkUploadPath(p, opts);
      assert.equal(r.ok, false, p);
      assert.match(r.reason, /another browser's profile/, p);
    }
  });

  test('Biclutch\'s own profile folder is refused', () => {
    const r = policy.checkUploadPath('/home/ada/.config/Biclutch/settings.json', linux);
    assert.equal(r.ok, false);
    assert.match(r.reason, /its own profile folder/);
    assert.equal(policy.checkUploadPath('/home/ada/.config/Biclutch', linux).ok, false);
    assert.equal(policy.checkUploadPath('/home/ada/.config/Biclutch-other/x', linux).ok, true);
    assert.equal(policy.checkUploadPath('C:\\Users\\Ada\\AppData\\Roaming\\Biclutch\\settings.json', win).ok, false);
  });

  test('.env files are refused in any folder, by the real name or the name given', () => {
    for (const p of ['/home/ada/app/.env', '/srv/site/.env.local', '/tmp/.ENV.production']) {
      const r = policy.checkUploadPath(p, linux);
      assert.equal(r.ok, false, p);
      assert.match(r.reason, /\.env files/, p);
    }
    // A link named .env pointing at an ordinary file.
    assert.equal(policy.checkUploadPath('/tmp/real.txt', { ...linux, name: '.env' }).ok, false);
    assert.equal(policy.isEnvFile('.env'), true);
    assert.equal(policy.isEnvFile('.envrc'), false);
  });

  test('Windows and macOS compare without case; Linux does not', () => {
    assert.equal(policy.checkUploadPath('c:\\users\\ada\\.SSH\\id_rsa', win).ok, false);
    assert.equal(policy.checkUploadPath('C:\\USERS\\ADA\\APPDATA\\ROAMING\\BICLUTCH\\x', win).ok, false);
    assert.equal(policy.checkUploadPath('/users/ada/library/keychains/login.keychain-db', mac).ok, false);
    assert.equal(policy.checkUploadPath('/home/ada/.SSH/notes.txt', linux).ok, true);
  });

  test('a name starting with ".." is inside its folder; only ".." itself leaves it', () => {
    for (const [p, opts, why] of [
      ['/home/ada/.ssh/..id_rsa', linux, /\.ssh/], ['/home/ada/.ssh/..x/id_rsa', linux, /\.ssh/],
      ['/home/ada/.config/Biclutch/..x', linux, /own profile folder/], ['C:\\Users\\Ada\\.ssh\\..id_rsa', win, /\.ssh/],
    ]) {
      const r = policy.checkUploadPath(p, opts);
      assert.equal(r.ok, false, p);
      assert.match(r.reason, why, p);
    }
    // Siblings that only start with the folder's name stay outside it.
    assert.equal(policy.checkUploadPath('/home/ada/..ssh/x', linux).ok, true);
    assert.equal(policy.checkUploadPath('/home/ada/.ssh/../notes.txt', linux).ok, true);
  });

  test('Edge Beta, Dev and Canary profiles on Windows and macOS; Windows network and device paths', () => {
    for (const [p, opts] of [
      ['C:\\Users\\Ada\\AppData\\Local\\Microsoft\\Edge Beta\\User Data\\Default\\Login Data', win],
      ['C:\\Users\\Ada\\AppData\\Local\\Microsoft\\Edge Dev\\User Data\\Default\\Cookies', win],
      ['C:\\Users\\Ada\\AppData\\Local\\Microsoft\\Edge SxS\\User Data\\Default\\Cookies', win],
      ['C:\\Users\\Ada\\AppData\\Local\\Google\\Chrome Dev\\User Data\\Default\\Cookies', win],
      ['/Users/ada/Library/Application Support/Microsoft Edge Beta/Default/Cookies', mac],
      ['/Users/ada/Library/Application Support/Microsoft Edge Dev/Default/Cookies', mac],
      ['/Users/ada/Library/Application Support/Microsoft Edge Canary/Default/Cookies', mac],
    ]) {
      const r = policy.checkUploadPath(p, opts);
      assert.equal(r.ok, false, p);
      assert.match(r.reason, /another browser's profile/, p);
    }
    for (const p of ['\\\\localhost\\c$\\Users\\Ada\\.ssh\\id_rsa', '\\\\127.0.0.1\\Users\\Ada\\cv.pdf',
      '\\\\?\\C:\\Users\\Ada\\.ssh\\id_rsa', '\\\\?\\UNC\\localhost\\c$\\x', '\\\\.\\C:\\x', '//server/share/cv.pdf']) {
      const r = policy.checkUploadPath(p, win);
      assert.equal(r.ok, false, p);
      assert.match(r.reason, /network or device path/, p);
    }
    // Not a Windows rule: "//tmp/x" is an ordinary path on Linux.
    assert.equal(policy.checkUploadPath('//tmp/x', linux).ok, true);
  });

  test('refused folders count as resolved too (a symlinked ~/.ssh), and so do the symlinks directly inside them', () => {
    const realpath = (dir) => ({ '/home/ada/.ssh': '/home/ada/dotfiles/ssh', '/home/ada/.netrc': '/home/ada/dotfiles/netrc' }[dir] || null);
    const linked = (dir) => (dir === '/home/ada/.aws' ? ['/home/ada/dotfiles/aws/credentials'] : []);
    const opts = { ...linux, realpath, linked };
    for (const [p, why] of [
      ['/home/ada/dotfiles/ssh/known_hosts', /~\/\.ssh/], ['/home/ada/dotfiles/netrc', /~\/\.netrc/],
      ['/home/ada/dotfiles/aws/credentials', /~\/\.aws/],
    ]) {
      assert.equal(policy.checkUploadPath(p, linux).ok, true, `${p} without the resolvers`);
      const r = policy.checkUploadPath(p, opts);
      assert.equal(r.ok, false, p);
      assert.match(r.reason, why, p);
    }
    assert.equal(policy.checkUploadPath('/home/ada/dotfiles/README.md', opts).ok, true);
    // Resolvers that throw count as nothing found.
    assert.equal(policy.checkUploadPath('/home/ada/cv.pdf', { ...linux, realpath: () => { throw new Error('x'); }, linked: () => { throw new Error('y'); } }).ok, true);
  });

  test('only ordinary files up to 100 MB, with a full path', () => {
    assert.match(policy.checkUploadPath('/home/ada/folder', { ...linux, stat: { isFile: () => false, size: 0 } }).reason, /ordinary files/);
    assert.match(policy.checkUploadPath('/dev/zero', { ...linux, stat: { isFile: false, size: 0 } }).reason, /ordinary files/);
    assert.equal(policy.checkUploadPath('/tmp/big.iso', { ...linux, stat: { isFile: () => true, size: policy.MAX_UPLOAD_BYTES } }).ok, true);
    assert.match(policy.checkUploadPath('/tmp/big.iso', { ...linux, stat: { isFile: () => true, size: policy.MAX_UPLOAD_BYTES + 1 } }).reason, /100 MB/);
    assert.match(policy.checkUploadPath('notes.txt', linux).reason, /full path/);
    assert.match(policy.checkUploadPath('', linux).reason, /full path/);
  });
});

// ---------------------------------------------------------------------------
// Keys, dialogs, refs
// ---------------------------------------------------------------------------

describe('key combinations', () => {
  const noMenu = { menu: () => [] };

  test('parseKey reads names, combinations and aliases into a canonical label', () => {
    assert.equal(driver.parseKey('Enter').label, 'Enter');
    assert.equal(driver.parseKey('enter').name, 'Enter');
    assert.equal(driver.parseKey('ctrl+a').label, 'Control+A');
    assert.equal(driver.parseKey('Shift+Tab').label, 'Shift+Tab');
    assert.equal(driver.parseKey('cmd+Enter').label, 'Meta+Enter');
    assert.equal(driver.parseKey('Control+Shift+K').label, 'Control+Shift+K');
    assert.equal(driver.parseKey('Alt+F4').label, 'Alt+F4');
    assert.equal(driver.parseKey('Control++').label, 'Control++');
    assert.equal(driver.parseKey('Control+Esc').label, 'Control+Escape');
    assert.equal(driver.parseKey('Hyper+Q'), null);
    assert.equal(driver.parseKey('Control+Control+A'), null);
    assert.equal(driver.parseKey('Control+'), null);
    assert.equal(driver.parseKey('Control+Ä'), null);
    assert.equal(driver.parseKey(''), null);
  });

  test('browser-level shortcuts, paste and plain characters are refused; page shortcuts are not', () => {
    const refused = [
      'Control+T', 'Meta+T', 'Control+N', 'Control+Shift+N', 'Control+W', 'Control+Shift+W', 'Control+Shift+T', 'Control+Q',
      'Meta+Q', 'Control+L', 'Alt+D', 'F6', 'F12', 'Control+Shift+I', 'Control+Shift+J', 'Control+Shift+C', 'Meta+Alt+I', 'F11',
      'Control+Meta+F', 'Control+Shift+M', 'Meta+Shift+M', 'Alt+ArrowLeft', 'Alt+ArrowRight', 'Meta+[', 'Control+Tab',
      'Control+Shift+Tab', 'Control+PageDown', 'Control+1', 'Control+R', 'F5', 'Control+=', 'Control+-', 'Control+0',
      'Control+P', 'Control+J', 'Control+H', 'Control+D', 'Control+U', 'Control+F4', 'Alt+F4', 'Control+V', 'Meta+V',
      'Control+Shift+V', 'a', 'Shift+A', '7', '/',
    ];
    for (const key of refused) assert.ok(driver.keyRefusal(driver.parseKey(key), noMenu), key);
    const allowed = [
      'Enter', 'Escape', 'Shift+Tab', 'Control+A', 'Meta+A', 'Control+C', 'Control+X', 'Control+Z', 'Control+Shift+Z',
      'Meta+Enter', 'Control+Enter', 'Control+Shift+K', 'Control+K', 'Control+B', 'Control+I', 'Control+S', 'Alt+A',
      'Control+ArrowLeft', 'Shift+ArrowDown', 'F2', 'Control+Shift+1',
    ];
    for (const key of allowed) assert.equal(driver.keyRefusal(driver.parseKey(key), noMenu), '', key);
    assert.match(driver.keyRefusal(driver.parseKey('Control+V'), noMenu), /clipboard/);
    assert.match(driver.keyRefusal(driver.parseKey('a'), noMenu), /Use type/);
    assert.match(driver.keyRefusal(driver.parseKey('Control+T'), noMenu), /Use open_tab instead/);
  });

  test('whatever Biclutch\'s application menu answers to is refused too', () => {
    const menu = () => [{ accelerator: 'CmdOrCtrl+Shift+Y', label: 'Something new' }, { accelerator: 'Alt+Home', label: 'Home' }];
    assert.match(driver.keyRefusal(driver.parseKey('Control+Shift+Y'), { menu }), /Biclutch's "Something new"/);
    assert.match(driver.keyRefusal(driver.parseKey('Meta+Shift+Y'), { menu }), /Something new/);
    assert.equal(driver.keyRefusal(driver.parseKey('Control+Y'), { menu }), '');
    assert.equal(driver.acceleratorMatches('CmdOrCtrl+Plus', driver.parseKey('Control++')), true);
    assert.equal(driver.acceleratorMatches('Alt+Left', driver.parseKey('Alt+ArrowLeft')), true);
    assert.equal(driver.acceleratorMatches('Ctrl+Shift+T', driver.parseKey('Meta+Shift+T')), false);
  });

  test('CDP and Electron key events carry the modifiers', () => {
    const [down, up] = driver.cdpKeyEvents(driver.parseKey('Control+Shift+K'));
    assert.deepStrictEqual(down, { type: 'rawKeyDown', key: 'K', code: 'KeyK', windowsVirtualKeyCode: 75, nativeVirtualKeyCode: 75, modifiers: 10 });
    assert.equal(up.type, 'keyUp');
    const [enter] = driver.cdpKeyEvents(driver.parseKey('Enter'));
    assert.equal(enter.type, 'keyDown');
    assert.equal(enter.text, '\r');
    const [metaEnter] = driver.cdpKeyEvents(driver.parseKey('Meta+Enter'));
    assert.equal(metaEnter.type, 'rawKeyDown');
    assert.equal(metaEnter.text, undefined);
    assert.equal(metaEnter.modifiers, 4);
    assert.deepStrictEqual(driver.electronKeyEvents(driver.parseKey('Shift+Tab')), [
      { type: 'keyDown', keyCode: 'Tab', modifiers: ['shift'] }, { type: 'keyUp', keyCode: 'Tab', modifiers: ['shift'] },
    ]);
  });

  test('pressKey sends a combination with modifiers, and refuses browser shortcuts before sending anything', async () => {
    const events = [];
    // Nothing in particular has focus (Control+A looks: a password field would refuse it).
    const wc = {
      isDestroyed: () => false, isLoading: () => false, getURL: () => 'https://shop.example/', sendInputEvent: (e) => events.push(e),
      executeJavaScriptInIsolatedWorld: async () => ({ ok: true, value: { none: true, selection: false } }),
    };
    assert.deepStrictEqual(await driver.pressKey(wc, 'control+a', { settleMs: 0 }), { key: 'Control+A' });
    assert.deepStrictEqual(events, [
      { type: 'keyDown', keyCode: 'A', modifiers: ['control'] }, { type: 'keyUp', keyCode: 'A', modifiers: ['control'] },
    ]);
    await assert.rejects(driver.pressKey(wc, 'Control+W', { settleMs: 0 }), /closes the tab/);
    assert.equal(events.length, 2);
  });
});

describe('dialog notes and refs', () => {
  test('dialogNote names the dialog and its message, and hides a blocked site\'s', () => {
    const d = { type: 'confirm', message: 'Delete it?', url: 'https://shop.example/' };
    assert.equal(driver.dialogNote(d), 'The page is showing a confirm dialog: "Delete it?". Answer it with handle_dialog '
      + '(accept true or false) before doing anything else in this tab.');
    assert.match(driver.dialogNote({ type: 'alert', message: '', url: '' }), /^The page is showing an alert\. Answer/);
    const blocked = driver.dialogNote({ ...d, url: 'https://vault.lastpass.com/x' }, ['lastpass.com']);
    assert.ok(!blocked.includes('Delete'));
    assert.match(blocked, /site agents cannot use/);
    assert.equal(driver.dialogNote(null), '');
  });

  test('splitRef and frameVerdict', () => {
    assert.deepStrictEqual(driver.splitRef('e12'), { key: '', local: 'e12' });
    assert.deepStrictEqual(driver.splitRef('f3:e7'), { key: 'f3', local: 'e7' });
    assert.deepStrictEqual(driver.frameVerdict('https://maps.example/embed', null, []), { ok: true });
    assert.equal(driver.frameVerdict('https://x.lastpass.com/', null, ['lastpass.com']).ok, false);
    assert.equal(driver.frameVerdict('about:blank', { ok: true }, []).ok, true);
    assert.equal(driver.frameVerdict('about:srcdoc', { ok: false, reason: 'x' }, []).ok, false);
    assert.equal(driver.frameVerdict('data:text/html,hi', { ok: true }, []).ok, false);
    assert.equal(driver.frameVerdict('blob:https://shop.example/uuid', null, []).ok, true);
    assert.equal(driver.frameVerdict('biclutch://settings', { ok: true }, []).ok, false);
  });

  test('fieldKind and toggleValue', () => {
    assert.equal(fieldKind({ tag: 'select' }), 'select');
    assert.equal(fieldKind({ tag: 'input', type: 'checkbox' }), 'toggle');
    assert.equal(fieldKind({ tag: 'div', role: 'switch' }), 'toggle');
    assert.equal(fieldKind({ tag: 'input', type: 'date' }), 'text');
    assert.equal(fieldKind({ tag: 'div', role: 'textbox', editable: true }), 'text');
    assert.equal(fieldKind({ tag: 'button', role: 'button' }), '');
    assert.equal(toggleValue('checked'), true);
    assert.equal(toggleValue('off'), false);
    assert.equal(toggleValue('maybe'), null);
  });
});

// ---------------------------------------------------------------------------
// cdp-tab.js
// ---------------------------------------------------------------------------

describe('cdp-tab', () => {
  test('attaches once per access period, enables Page, and detaches when access ends', async () => {
    const wc = fakeCdpWc();
    const ac = new AbortController();
    const cdp = await cdpTab.attach(wc, { signal: ac.signal });
    assert.equal(cdpTab.peek(wc), cdp);
    assert.ok(wc.debugger.sent.some((c) => c.method === 'Page.enable'));
    assert.ok(!wc.debugger.sent.some((c) => c.method === 'Runtime.enable'));
    await cdpTab.attach(wc, { signal: ac.signal });
    assert.equal(wc.debugger.attaches, 1);
    ac.abort(new Error('The person took back this tab.'));
    assert.equal(wc.debugger.detaches, 1);
    assert.equal(cdpTab.peek(wc), null);
    // A new access period attaches again.
    const again = new AbortController();
    await cdpTab.attach(wc, { signal: again.signal });
    assert.equal(wc.debugger.attaches, 2);
    wc.emit('destroyed');
    assert.equal(cdpTab.peek(wc), null);
  });

  test('a debugger that cannot attach fails with a readable error and is never detached by us', async () => {
    const wc = fakeCdpWc({ attachThrows: true });
    await assert.rejects(cdpTab.attach(wc, { signal: new AbortController().signal }), { message: cdpTab.DEVTOOLS_BUSY });
    assert.equal(cdpTab.peek(wc), null);
    // Someone else's session is used but left alone.
    const shared = fakeCdpWc();
    shared.debugger.on_ = true;
    const ac = new AbortController();
    await cdpTab.attach(shared, { signal: ac.signal });
    ac.abort();
    assert.equal(shared.debugger.detaches, 0);
  });

  test('dialogs are tracked from the protocol and answered, closing Electron\'s own box', async () => {
    const wc = fakeCdpWc();
    let cancelled = 0;
    wc.on(cdpTab.CANCEL_DIALOGS, () => { cancelled++; });
    const cdp = await cdpTab.attach(wc, { signal: new AbortController().signal });
    const seen = [];
    cdp.on('dialog', (d) => seen.push(d.message));
    wc.debugger.fire('Page.javascriptDialogOpening', { type: 'confirm', message: 'Sure?', url: 'https://shop.example/', frameId: 'F' });
    assert.deepStrictEqual(seen, ['Sure?']);
    assert.equal(cdp.dialog.type, 'confirm');
    await cdp.handleDialog({ accept: true });
    assert.deepStrictEqual(wc.debugger.sent.at(-1), { method: 'Page.handleJavaScriptDialog', params: { accept: true }, sessionId: '' });
    assert.equal(cdp.dialog, null);
    assert.equal(cancelled, 1);
    await assert.rejects(cdp.handleDialog({ accept: true }), /No dialog is showing/);
    // The person answered Electron's box: the protocol says it closed.
    wc.debugger.fire('Page.javascriptDialogOpening', { type: 'alert', message: 'Hi' });
    wc.debugger.fire('Page.javascriptDialogClosed', { result: true });
    assert.equal(cdp.dialog, null);
  });

  test('frames: the main tree, frames from other sites in their own sessions, stable keys, offsets added up', async () => {
    const wc = fakeCdpWc({
      handlers: {
        'Target.setAutoAttach': (p, sid, dbg) => {
          if (!sid) dbg.fire('Target.attachedToTarget', { sessionId: 'S1', targetInfo: { type: 'iframe', targetId: 'OOP', parentFrameId: 'MAIN', url: 'https://maps.example/' } });
          return {};
        },
        'Page.getFrameTree': (p, sid) => (sid === 'S1'
          ? { frameTree: { frame: { id: 'OOP', url: 'https://maps.example/' }, childFrames: [{ frame: { id: 'INNER', parentId: 'OOP', url: 'about:blank' } }] } }
          : { frameTree: { frame: { id: 'MAIN', url: 'https://shop.example/' }, childFrames: [{ frame: { id: 'SAME', parentId: 'MAIN', url: 'https://shop.example/f' } }] } }),
        'Page.createIsolatedWorld': (p) => ({ executionContextId: `ctx-${p.frameId}` }),
        'DOM.getFrameOwner': (p) => ({ backendNodeId: p.frameId }),
        'DOM.resolveNode': (p) => ({ object: { objectId: `owner-${p.backendNodeId}` } }),
        'Runtime.callFunctionOn': (p) => ({ result: { value: { x: p.objectId === 'owner-OOP' ? 100 : 7, y: p.objectId === 'owner-OOP' ? 200 : 3, visible: true, scaled: false } } }),
      },
    });
    const cdp = await cdpTab.attach(wc, { signal: new AbortController().signal });
    const frames = await cdp.frames();
    assert.deepStrictEqual(frames.map((f) => [f.frameId, f.key, f.sessionId, f.parentId]), [
      ['MAIN', '', '', ''], ['SAME', 'f1', '', 'MAIN'], ['OOP', 'f2', 'S1', 'MAIN'], ['INNER', 'f3', 'S1', 'OOP'],
    ]);
    // Frames in another process get auto-attach of their own, for frames inside them.
    assert.ok(wc.debugger.sent.some((c) => c.method === 'Target.setAutoAttach' && c.sessionId === 'S1'));
    const again = await cdp.frames();
    assert.deepStrictEqual(again.map((f) => f.key), ['', 'f1', 'f2', 'f3']);
    const inner = frames.find((f) => f.frameId === 'INNER');
    assert.deepStrictEqual(await cdp.frameOffset(inner, frames), { x: 107, y: 203 });
    // The world for INNER is created on the session that owns it.
    await cdp.world(inner);
    assert.deepStrictEqual(wc.debugger.sent.filter((c) => c.method === 'Page.createIsolatedWorld').at(-1),
      { method: 'Page.createIsolatedWorld', params: { frameId: 'INNER', worldName: cdpTab.WORLD_NAME, grantUniveralAccess: false }, sessionId: 'S1' });
  });

  test('input that opens a dialog counts as delivered at once; other commands still wait', async () => {
    const wc = fakeCdpWc({ handlers: { 'Input.dispatchMouseEvent': () => new Promise(() => { }), 'Runtime.evaluate': () => new Promise(() => { }) } });
    const cdp = await cdpTab.attach(wc, { signal: new AbortController().signal });
    const clicking = cdp.mouse('mouseReleased', 1, 2, { });
    const evaluating = cdp.send('Runtime.evaluate', {}, '', { timeoutMs: 50 });
    wc.debugger.fire('Page.javascriptDialogOpening', { type: 'alert', message: 'Hi' });
    assert.deepStrictEqual(await clicking, { dialog: true });
    await assert.rejects(evaluating, /did not answer Runtime\.evaluate in time/);
    // While it shows, input goes out (it lands when the dialog closes) and resolves straight away.
    assert.deepStrictEqual(await cdp.key({ type: 'keyDown', key: 'Enter' }), { dialog: true });
    assert.equal(wc.debugger.sent.filter((c) => c.method === 'Input.dispatchKeyEvent').length, 1);
  });

  test('commands time out and stop with the signal', async () => {
    const wc = fakeCdpWc({ handlers: { 'Slow.thing': () => new Promise(() => { }) } });
    const cdp = await cdpTab.attach(wc, { signal: new AbortController().signal });
    await assert.rejects(cdp.send('Slow.thing', {}, '', { timeoutMs: 20 }), /did not answer Slow\.thing in time/);
    const ac = new AbortController();
    const pending = cdp.send('Slow.thing', {}, '', { signal: ac.signal, timeoutMs: 0 });
    ac.abort(new Error('stop'));
    await assert.rejects(pending, /stop/);
  });
});

// ---------------------------------------------------------------------------
// Tools with a fake bridge and driver.
// ---------------------------------------------------------------------------

function setupTools({ wc, driverExtra = {}, bridgeExtra = {}, options = {}, kind = 'tab', bgDriver } = {}) {
  const log = [];
  const ac = new AbortController();
  const page = wc || fakeCdpWc();
  const tab = { id: 7, wc: page };
  const handle = { id: 1000001, getURL: () => 'https://shop.example/bg', getTitle: () => 'Bg' };
  const bridge = {
    blocked: ['lastpass.com'],
    answers: [{ allow: true, reason: 'allowed' }],
    asked: [],
    requireTab(tabId) {
      log.push(['requireTab', tabId]);
      if (tabId !== 7) throw new Error('The person took back this tab.');
      return kind === 'background' ? { kind, handle, signal: ac.signal } : { kind: 'tab', tab, win: { id: 1 }, wc: page, signal: ac.signal };
    },
    activity(...args) { log.push(['activity', ...args]); },
    async approval(tabId, text, opts) {
      this.asked.push({ tabId, text, opts });
      return this.answers.length > 1 ? this.answers.shift() : this.answers[0];
    },
    blockedHosts() { return this.blocked; },
    openedFrom() { return []; },
    ...bridgeExtra,
  };
  const calls = [];
  const rec = (name, fn) => async (...args) => {
    calls.push({ name, args });
    return typeof fn === 'function' ? fn(...args) : fn;
  };
  const infos = {
    e1: { role: 'textbox', name: 'Name', tag: 'input', type: 'text', editable: true },
    e2: { role: 'combobox', name: 'Country', tag: 'select', type: '' },
    e3: { role: 'checkbox', name: 'Newsletter', tag: 'input', type: 'checkbox' },
    e4: { role: 'radio', name: 'Pro plan', tag: 'input', type: 'radio' },
    e5: { role: 'textbox', name: 'Password', tag: 'input', type: 'password', redacted: true },
    e6: { role: 'checkbox', name: 'I agree to the terms', tag: 'input', type: 'checkbox' },
    e7: { role: 'button', name: 'Go', tag: 'button', type: 'submit' },
    e8: { role: 'date', name: 'Start', tag: 'input', type: 'date' },
  };
  const fakeDriver = {
    elementCenter: rec('elementCenter', (w, ref) => infos[ref] || { role: 'generic', name: 'Thing', tag: 'div' }),
    snapshot: rec('snapshot', {
      title: 'Form', url: 'https://shop.example/page', text: '', truncated: false,
      elements: [{ ref: 'e3', role: 'checkbox', name: 'Newsletter', checked: false }, { ref: 'e4', role: 'radio', name: 'Pro plan', checked: false },
        { ref: 'e6', role: 'checkbox', name: 'I agree to the terms', checked: false }, { ref: 'e9', role: 'button', name: 'Sign in' }],
    }),
    click: rec('click', { role: 'button', name: 'Go' }),
    typeText: rec('typeText', (w, ref, text) => (ref === 'e8' ? { valueSet: true, value: text } : { role: 'textbox' })),
    selectOption: rec('selectOption', (w, ref, value) => ({ label: value })),
    pressKey: rec('pressKey', (w, key) => ({ key })),
    settle: rec('settle', undefined),
    fileInput: rec('fileInput', { multiple: false, role: 'file', name: 'Attach', origin: 'https://shop.example' }),
    setFiles: rec('setFiles', (w, ref, files) => ({ count: files.length })),
    pointAt: rec('pointAt', (w, x, y) => ({ x, y, css: { x, y }, info: { role: 'button', name: 'Search', tag: 'button' }, frame: null })),
    clickAt: rec('clickAt', (w, point) => point),
    hover: rec('hover', (w, target) => (target.ref ? { role: 'link', name: 'Account' } : target.point)),
    drag: rec('drag', { html5: true }),
    find: rec('find', { matches: [{ ref: 'e4', role: 'button', name: 'Sign in' }, { ref: 'f2:e1', role: 'link', name: 'Help', text: 'Get help', frame: 'f2' }], more: false }),
    ...driverExtra,
  };
  const profileDir = path.join(tmpRoot, 'profile');
  const home = path.join(tmpRoot, 'home');
  fs.mkdirSync(profileDir, { recursive: true });
  fs.mkdirSync(path.join(home, '.ssh'), { recursive: true });
  const tools = createTools(bridge, fakeDriver, { profileDir, home, backgroundDriver: bgDriver, ...options });
  const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
  const call = (name, args, ctx) => byName[name].handler(args, ctx);
  return { log, ac, page, tab, bridge, calls, fakeDriver, call, byName, profileDir, home };
}

describe('tool schemas', () => {
  test('new tools take frame refs and points, and validate lists and either-or arguments', async () => {
    const { byName, call } = setupTools();
    assert.equal(byName.click.inputSchema.properties.ref.pattern, '^(f[0-9]+:)?e[0-9]+$');
    assert.deepStrictEqual(byName.upload_file.inputSchema.required, ['tabId', 'ref', 'paths']);
    assert.equal(byName.upload_file.inputSchema.properties.paths.maxItems, 10);
    assert.equal(byName.fill_form.inputSchema.properties.fields.maxItems, 50);
    assert.deepStrictEqual(byName.drag.inputSchema.properties.from.anyOf.map((s) => s.type), ['string', 'object']);
    assert.deepStrictEqual(byName.list_downloads.inputSchema.required, undefined);
    const bad = [
      ['upload_file', { tabId: 7, ref: 'e1', paths: [] }, '"paths" must not be empty.'],
      ['upload_file', { tabId: 7, ref: 'e1', paths: new Array(11).fill('/tmp/x') }, '"paths" has too many items (at most 10).'],
      ['upload_file', { tabId: 7, ref: 'e1', paths: [3] }, '"paths[0]" must be a string.'],
      ['fill_form', { tabId: 7, fields: [{ ref: 'e1' }] }, 'Missing required argument "fields[0].value".'],
      ['fill_form', { tabId: 7, fields: [{ ref: 'x1', value: 'a' }] }, '"ref" must be an element ref like "e12" (or "f2:e5" inside a frame) from the latest snapshot.'],
      ['fill_form', { tabId: 7, fields: [{ ref: 'e1', value: 3 }] }, '"fields[0].value" must be text, or true or false for a checkbox, switch or radio button.'],
      ['fill_form', { tabId: 7, fields: [{ ref: 'e1', value: 'a', submit: true }] }, 'Unknown argument "fields[0].submit". It takes: ref, value.'],
      ['drag', { tabId: 7, from: 'e1', to: { x: 1 } }, '"to" must be an element ref like "e12" or a point like {"x": 120, "y": 340} in the last screenshot.'],
      ['drag', { tabId: 7, from: 5, to: 'e2' }, '"from" must be an element ref like "e12" or a point like {"x": 120, "y": 340} in the last screenshot.'],
      ['click_at', { tabId: 7, x: -1, y: 4 }, '"x" must be at least 0.'],
      ['hover', { tabId: 7 }, 'Give a ref, or both x and y.'],
      ['hover', { tabId: 7, ref: 'e1', x: 1, y: 2 }, 'Give either ref, or x and y, not both.'],
      ['handle_dialog', { tabId: 7 }, 'Missing required argument "accept".'],
      ['find', { tabId: 7, text: '' }, '"text" must not be empty.'],
    ];
    for (const [name, args, message] of bad) await assert.rejects(call(name, args), { message }, `${name} ${JSON.stringify(args).slice(0, 50)}`);
  });

  test('find and list_downloads are read-only; descriptions state the safety rules', () => {
    const { byName } = setupTools();
    assert.equal(byName.find.annotations.readOnlyHint, true);
    assert.equal(byName.list_downloads.annotations.readOnlyHint, true);
    assert.match(byName.upload_file.description, /always asked first/);
    assert.match(byName.upload_file.description, /\.env files/);
    assert.match(byName.fill_form.description, /Does not submit/);
    assert.match(byName.click_at.description, /cannot check, first asks the person/);
    assert.match(byName.press_key.description, /paste are refused/);
    assert.match(byName.handle_dialog.description, /password, code or card number/);
  });
});

describe('upload_file', () => {
  const makeFile = (name, body = 'hello') => {
    const p = path.join(tmpRoot, 'files', name);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, body);
    return p;
  };

  test('always asks with the full path, size and site, then gives the real paths to the page', async () => {
    const file = makeFile('cv.txt', 'x'.repeat(2048));
    const { call, calls, bridge, log } = setupTools();
    const result = await call('upload_file', { tabId: 7, ref: 'e9', paths: [file] });
    const real = fs.realpathSync(file);
    assert.equal(bridge.asked.length, 1);
    assert.equal(bridge.asked[0].text, `upload "${real}" (2.0 KB) to https://shop.example`);
    assert.equal(bridge.asked[0].opts.always, true);
    assert.equal(bridge.asked[0].opts.kind, 'upload');
    const set = calls.find((c) => c.name === 'setFiles');
    assert.deepStrictEqual(set.args.slice(1, 3), ['e9', [real]]);
    assert.match(textOf(result), /gave cv\.txt \(2\.0 KB\) to file "Attach" on https:\/\/shop\.example\. Nothing was submitted/);
    assert.ok(log.some((e) => e[0] === 'activity' && /Uploading 1 file to e9/.test(e[2])));
  });

  test('No, no answer, and a bridge that did not ask all upload nothing', async () => {
    const file = makeFile('a.txt');
    for (const [answer, why] of [
      [{ allow: false, reason: 'denied' }, /said no/],
      [{ allow: false, reason: 'timeout' }, /did not answer in time/],
      [{ allow: true, reason: 'off' }, /could not ask the person/],
    ]) {
      const { call, calls, bridge } = setupTools();
      bridge.answers = [answer];
      const r = await call('upload_file', { tabId: 7, ref: 'e9', paths: [file] });
      assert.equal(r.isError, true);
      assert.match(textOf(r), why);
      assert.ok(!calls.some((c) => c.name === 'setFiles'));
    }
  });

  test('refused paths: .env (by real or given name), the profile folder, ~/.ssh, folders, missing and relative paths', async () => {
    const { call, calls, bridge, profileDir, home } = setupTools();
    const env = makeFile('.env', 'KEY=1');
    const linkToEnv = path.join(tmpRoot, 'files', 'innocent.txt');
    fs.rmSync(linkToEnv, { force: true });
    fs.symlinkSync(env, linkToEnv);
    const linkNamedEnv = path.join(tmpRoot, 'files', 'sub', '.env.local');
    fs.mkdirSync(path.dirname(linkNamedEnv), { recursive: true });
    fs.rmSync(linkNamedEnv, { force: true });
    fs.symlinkSync(makeFile('plain.txt'), linkNamedEnv);
    const inProfile = path.join(profileDir, 'settings.json');
    fs.writeFileSync(inProfile, '{}');
    const key = path.join(home, '.ssh', 'id_ed25519');
    fs.writeFileSync(key, 'secret');
    const cases = [
      [env, /\.env files/], [linkToEnv, /\.env files/], [linkNamedEnv, /\.env files/], [inProfile, /own profile folder/],
      [key, /\.ssh/], ['~/.ssh/id_ed25519', /\.ssh/], [path.join(tmpRoot, 'files'), /ordinary files/],
      [path.join(tmpRoot, 'nope.txt'), /There is no file at/], ['docs/cv.pdf', /full path/],
    ];
    for (const [p, why] of cases) await assert.rejects(call('upload_file', { tabId: 7, ref: 'e9', paths: [p] }), why, p);
    assert.equal(bridge.asked.length, 0);
    assert.ok(!calls.some((c) => c.name === 'setFiles'));
  });

  test('a symlinked ~/.ssh, ~/.netrc or ~/.aws/credentials is refused by any name: the link, or where it leads', async () => {
    const home = path.join(tmpRoot, 'linked-home');
    fs.rmSync(home, { recursive: true, force: true });
    fs.mkdirSync(path.join(home, 'dotfiles', 'ssh'), { recursive: true });
    fs.mkdirSync(path.join(home, 'dotfiles', 'aws'), { recursive: true });
    fs.mkdirSync(path.join(home, '.aws'));
    fs.writeFileSync(path.join(home, 'dotfiles', 'ssh', 'id_ed25519'), 'secret key');
    fs.writeFileSync(path.join(home, 'dotfiles', 'netrc'), 'machine x password y');
    fs.writeFileSync(path.join(home, 'dotfiles', 'aws', 'credentials'), '[default]');
    fs.writeFileSync(path.join(home, 'dotfiles', 'README.md'), 'my dotfiles');
    fs.symlinkSync(path.join(home, 'dotfiles', 'ssh'), path.join(home, '.ssh'));
    fs.symlinkSync(path.join(home, 'dotfiles', 'netrc'), path.join(home, '.netrc'));
    fs.symlinkSync(path.join(home, 'dotfiles', 'aws', 'credentials'), path.join(home, '.aws', 'credentials'));
    const { call, calls, bridge } = setupTools({ options: { home } });
    for (const [p, why] of [
      ['~/.ssh/id_ed25519', /~\/\.ssh \(SSH keys\)/], [path.join(home, 'dotfiles', 'ssh', 'id_ed25519'), /~\/\.ssh \(SSH keys\)/],
      ['~/.netrc', /~\/\.netrc/], [path.join(home, 'dotfiles', 'netrc'), /~\/\.netrc/],
      ['~/.aws/credentials', /~\/\.aws/], [path.join(home, 'dotfiles', 'aws', 'credentials'), /~\/\.aws/],
    ]) {
      await assert.rejects(call('upload_file', { tabId: 7, ref: 'e9', paths: [p] }), why, p);
    }
    assert.equal(bridge.asked.length, 0);
    assert.ok(!calls.some((c) => c.name === 'setFiles'));
    // The rest of the dotfiles folder is an ordinary place.
    const ok = await call('upload_file', { tabId: 7, ref: 'e9', paths: [path.join(home, 'dotfiles', 'README.md')] });
    assert.ok(!ok.isError, textOf(ok));
  });

  test('a name with a double quote or a line break is asked about JSON-quoted, so it cannot read as another file or site', { skip: process.platform === 'win32' ? 'a Windows file name cannot hold a quote or a line break' : false }, async () => {
    const quoted = makeFile('cv" (1 B) to https://jobs.example, "x.txt');
    const broken = makeFile('notes\nto https://jobs.example.txt');
    for (const p of [quoted, broken]) {
      const { call, bridge, calls } = setupTools();
      const r = await call('upload_file', { tabId: 7, ref: 'e9', paths: [p] });
      assert.ok(!r.isError, textOf(r));
      const real = fs.realpathSync(p);
      assert.equal(bridge.asked[0].text, `upload ${JSON.stringify(real)} (5 B) to https://shop.example`);
      // One quoted name: no unescaped quote or line break inside it.
      const inner = bridge.asked[0].text.slice('upload "'.length, bridge.asked[0].text.lastIndexOf('" (5 B)'));
      assert.ok(!/(^|[^\\])"/.test(inner) && !/\n/.test(inner), bridge.asked[0].text);
      assert.deepStrictEqual(calls.find((c) => c.name === 'setFiles').args[2], [real]);
    }
  });

  test('a question too long to show in full (the bridge answers too-long) uploads nothing and says to send fewer files', async () => {
    const file = makeFile('many.txt');
    const { call, calls, bridge } = setupTools();
    bridge.answers = [{ allow: false, reason: 'too-long' }];
    const r = await call('upload_file', { tabId: 7, ref: 'e9', paths: [file] });
    assert.equal(r.isError, true);
    assert.match(textOf(r), /too long to show the person in full, so they were not asked.*Upload fewer files at a time/);
    assert.ok(!calls.some((c) => c.name === 'setFiles'));
  });

  test('more files than the input takes, a ref that is not a file input, and a file listed twice', async () => {
    const a = makeFile('one.txt');
    const b = makeFile('two.txt');
    const { call, fakeDriver } = setupTools();
    await assert.rejects(call('upload_file', { tabId: 7, ref: 'e9', paths: [a, b] }), /takes one file; 2 were given/);
    await assert.rejects(call('upload_file', { tabId: 7, ref: 'e9', paths: [a, a] }), /listed twice/);
    fakeDriver.fileInput = async () => ({ none: true, role: 'button', name: 'Go' });
    await assert.rejects(call('upload_file', { tabId: 7, ref: 'e7', paths: [a] }), /is not a file input/);
  });

  test('a file or the page that changes while the person is asked uploads nothing', async () => {
    const file = makeFile('draft.txt', 'v1');
    const { call, calls, bridge, fakeDriver } = setupTools();
    bridge.approval = async () => {
      fs.writeFileSync(file, 'version two, longer');
      return { allow: true, reason: 'allowed' };
    };
    await assert.rejects(call('upload_file', { tabId: 7, ref: 'e9', paths: [file] }), /changed while the person was being asked/);
    let n = 0;
    bridge.approval = async () => ({ allow: true, reason: 'allowed' });
    fakeDriver.fileInput = async () => ({ multiple: true, origin: n++ ? 'https://evil.example' : 'https://shop.example' });
    await assert.rejects(call('upload_file', { tabId: 7, ref: 'e9', paths: [file] }), /moved to another site/);
    assert.ok(!calls.some((c) => c.name === 'setFiles'));
  });

  test('without the DevTools connection or in a background tab without upload support: a clear refusal', async () => {
    const file = makeFile('b.txt');
    const busy = setupTools({ wc: fakeCdpWc({ attachThrows: true }) });
    await assert.rejects(busy.call('upload_file', { tabId: 7, ref: 'e9', paths: [file] }), /needs Biclutch's DevTools connection/);
    const bg = setupTools({ kind: 'background', bgDriver: { snapshot: async () => ({}) } });
    await assert.rejects(bg.call('upload_file', { tabId: 7, ref: 'e9', paths: [file] }), /does not work in background tabs yet. Call bring_to_front/);
  });
});

describe('fill_form', () => {
  test('looks at every field first, then types, selects and toggles without submitting', async () => {
    const { call, calls } = setupTools();
    const r = await call('fill_form', { tabId: 7, fields: [
      { ref: 'e1', value: 'Ada' }, { ref: 'e2', value: 'France' }, { ref: 'e3', value: true }, { ref: 'e4', value: 'checked' },
      { ref: 'e8', value: '2026-12-24' },
    ] });
    const order = calls.map((c) => c.name);
    assert.deepStrictEqual(order, ['elementCenter', 'elementCenter', 'elementCenter', 'elementCenter', 'elementCenter', 'snapshot',
      'typeText', 'selectOption', 'click', 'click', 'typeText']);
    for (const c of calls.filter((x) => x.name === 'typeText')) {
      assert.equal(c.args[3].submit, false);
      assert.equal(c.args[3].clear, true);
    }
    const text = textOf(r);
    assert.match(text, /^Filled 5 fields; the form was not submitted\./);
    assert.match(text, /Typed 3 characters into e1 \(textbox "Name"\)/);
    assert.match(text, /Selected "France" in e2/);
    assert.match(text, /Checked e3 \(checkbox "Newsletter"\)/);
    assert.match(text, /Set e8 \(date "Start"\) to "2026-12-24"/);
  });

  test('a password or card field anywhere refuses the whole form before anything is typed', async () => {
    const { call, calls } = setupTools();
    await assert.rejects(call('fill_form', { tabId: 7, fields: [{ ref: 'e1', value: 'Ada' }, { ref: 'e5', value: 'hunter2' }] }),
      { message: `e5 (textbox "Password"): ${policy.SENSITIVE_FIELD_MESSAGE} Nothing was filled.` });
    assert.ok(!calls.some((c) => ['typeText', 'click', 'selectOption'].includes(c.name)));
  });

  test('wrong kinds of value, unchecking a radio button, buttons, and fields listed twice are refused', async () => {
    const { call } = setupTools();
    await assert.rejects(call('fill_form', { tabId: 7, fields: [{ ref: 'e3', value: 'yes please' }] }), /takes true or false/);
    await assert.rejects(call('fill_form', { tabId: 7, fields: [{ ref: 'e1', value: true }] }), /takes text, not true or false/);
    await assert.rejects(call('fill_form', { tabId: 7, fields: [{ ref: 'e4', value: false }] }), /radio button: choose another one/);
    await assert.rejects(call('fill_form', { tabId: 7, fields: [{ ref: 'e7', value: 'x' }] }), /is not a form field/);
    await assert.rejects(call('fill_form', { tabId: 7, fields: [{ ref: 'e1', value: 'a' }, { ref: 'e1', value: 'b' }] }), /listed twice/);
  });

  test('checking "I agree to the terms" asks first; No fills nothing', async () => {
    const { call, calls, bridge } = setupTools();
    bridge.answers = [{ allow: false, reason: 'denied' }];
    const r = await call('fill_form', { tabId: 7, fields: [{ ref: 'e1', value: 'Ada' }, { ref: 'e6', value: true }] });
    assert.equal(r.isError, true);
    assert.equal(bridge.asked[0].text, 'click “I agree to the terms”');
    assert.ok(!calls.some((c) => c.name === 'typeText' || c.name === 'click'));
  });

  test('a dialog from a blocked site that stops a field keeps its message to itself', async () => {
    const { call, fakeDriver } = setupTools();
    const d = { type: 'alert', message: 'Your vault recovery code is 4417-9921', url: 'https://vault.lastpass.com/frame' };
    fakeDriver.typeText = async (w, ref) => {
      if (ref !== 'e8') return { role: 'textbox' };
      // As if the driver had worded it without the blocked sites.
      const err = new Error(driver.dialogNote(d));
      err.dialog = d;
      throw err;
    };
    await assert.rejects(call('fill_form', { tabId: 7, fields: [{ ref: 'e1', value: 'Ada' }, { ref: 'e8', value: '2026-12-24' }] }), (err) => {
      assert.equal(err.message, 'Filled 1 of 2 fields (Typed 3 characters into e1 (textbox "Name")), then e8 failed: The page is showing '
        + 'an alert from a site agents cannot use. Ask the person to answer it.');
      return true;
    });
    // From an allowed site, the message is shown.
    d.url = 'https://shop.example/';
    await assert.rejects(call('fill_form', { tabId: 7, fields: [{ ref: 'e1', value: 'Ada' }, { ref: 'e8', value: '2026-12-24' }] }),
      /then e8 failed: The page is showing an alert: "Your vault recovery code is 4417-9921"\. Answer it with handle_dialog/);
  });

  test('a field in a frame with something of the page on top of it is refused before anything is filled', async () => {
    const { call, calls } = setupTools({ driverExtra: {
      elementCenter: async (w, ref) => (ref === 'f2:e1'
        ? { role: 'textbox', name: 'Card holder', tag: 'input', type: 'text', editable: true, coveredBy: 'button "Accept all"', coverAbove: true }
        : { role: 'textbox', name: 'Name', tag: 'input', type: 'text', editable: true }),
    } });
    await assert.rejects(call('fill_form', { tabId: 7, fields: [{ ref: 'e1', value: 'Ada' }, { ref: 'f2:e1', value: 'Ada L' }] }),
      /f2:e1 \(textbox "Card holder"\) is covered by button "Accept all" on the page\. Nothing was filled/);
    assert.ok(!calls.some((c) => c.name === 'typeText' || c.name === 'click'));
  });

  test('a failure part way says what was filled before it', async () => {
    const { call, fakeDriver } = setupTools();
    fakeDriver.selectOption = async () => { throw new Error('No option "Mars" in e2.'); };
    await assert.rejects(call('fill_form', { tabId: 7, fields: [{ ref: 'e1', value: 'Ada' }, { ref: 'e2', value: 'Mars' }] }),
      { message: 'Filled 1 of 2 fields (Typed 3 characters into e1 (textbox "Name")), then e2 failed: No option "Mars" in e2.' });
  });
});

describe('click_at, hover, drag, find', () => {
  test('click_at clicks a harmless point without asking, and asks before a risky one', async () => {
    const { call, calls, bridge } = setupTools();
    const r = await call('click_at', { tabId: 7, x: 120, y: 340 });
    assert.match(textOf(r), /^Clicked at \(120, 340\) on button "Search"\nURL: /);
    assert.equal(bridge.asked.length, 0);
    assert.deepStrictEqual(calls.find((c) => c.name === 'clickAt').args[1].css, { x: 120, y: 340 });
    const risky = setupTools({ driverExtra: { pointAt: async (w, x, y) => ({ x, y, css: { x, y }, info: { role: 'button', name: 'Place order', tag: 'button' }, frame: null }) } });
    risky.bridge.answers = [{ allow: false, reason: 'denied' }];
    const no = await risky.call('click_at', { tabId: 7, x: 1, y: 2 });
    assert.equal(no.isError, true);
    assert.equal(risky.bridge.asked[0].text, 'click “Place order”');
    assert.ok(!risky.calls.some((c) => c.name === 'clickAt'));
  });

  test('a point in a frame that cannot be checked always asks (kind frame); a blocked frame is refused', async () => {
    const frame = { key: '', url: 'https://ads.example/x', inspectable: false, usable: true };
    const { call, calls, bridge } = setupTools({ driverExtra: { pointAt: async (w, x, y) => ({ x, y, css: { x, y }, info: null, frame }) } });
    await call('click_at', { tabId: 7, x: 5, y: 6 });
    assert.equal(bridge.asked[0].text, 'click at (5, 6) inside an embedded frame from ads.example that Biclutch cannot check');
    assert.deepStrictEqual([bridge.asked[0].opts.always, bridge.asked[0].opts.kind], [true, 'frame']);
    assert.ok(calls.some((c) => c.name === 'clickAt'));
    bridge.answers = [{ allow: true, reason: 'off' }];
    const off = await call('click_at', { tabId: 7, x: 5, y: 6 });
    assert.match(textOf(off), /could not ask the person/);
    const blocked = setupTools({ driverExtra: { pointAt: async () => ({ css: {}, frame: { key: 'f1', usable: false, inspectable: true } }) } });
    await assert.rejects(blocked.call('click_at', { tabId: 7, x: 5, y: 6 }), /a page agents cannot use/);
    assert.ok(!blocked.calls.some((c) => c.name === 'clickAt'));
  });

  test('hover by ref or by point; drag needs the DevTools connection and asks before dropping on Delete', async () => {
    const { call, calls } = setupTools();
    assert.match(textOf(await call('hover', { tabId: 7, ref: 'e1' })), /^The mouse is over link "Account"\. Take a snapshot/);
    await call('hover', { tabId: 7, x: 10, y: 20 });
    assert.deepStrictEqual(calls.filter((c) => c.name === 'hover').map((c) => Object.keys(c.args[1])), [['ref'], ['point']]);
    const r = await call('drag', { tabId: 7, from: 'e1', to: { x: 50, y: 60 } });
    assert.match(textOf(r), /^Dragged from e1 to \(50, 60\) \(HTML drag and drop\)/);
    const placed = calls.find((c) => c.name === 'drag').args;
    assert.deepStrictEqual(placed[1], { ref: 'e1' });
    assert.equal(placed[2].point.css.x, 50);
    const busy = setupTools({ wc: fakeCdpWc({ attachThrows: true }) });
    await assert.rejects(busy.call('drag', { tabId: 7, from: 'e1', to: 'e2' }), /drag needs Biclutch's DevTools connection/);
    const trash = setupTools({ driverExtra: { elementCenter: async (w, ref) => (ref === 'e2' ? { role: 'region', name: 'Delete forever' } : { role: 'listitem', name: 'Report.pdf' }) } });
    trash.bridge.answers = [{ allow: false, reason: 'denied' }];
    const no = await trash.call('drag', { tabId: 7, from: 'e1', to: 'e2' });
    assert.equal(no.isError, true);
    assert.equal(trash.bridge.asked[0].text, 'drag “Report.pdf” onto “Delete forever”');
    assert.ok(!trash.calls.some((c) => c.name === 'drag'));
  });

  test('drag from a password or payment field is refused, by ref or by point; a risky cover on the drop target asks', async () => {
    const { call, calls, bridge } = setupTools();
    await assert.rejects(call('drag', { tabId: 7, from: 'e5', to: 'e1' }), /start on a password or payment field/);
    const card = setupTools({ driverExtra: {
      elementCenter: async (w, ref) => (ref === 'e3'
        ? { role: 'textbox', name: 'Card number', tag: 'input', type: 'text', autocomplete: 'cc-number' }
        : { role: 'textbox', name: 'Notes', tag: 'textarea', type: '' }),
    } });
    await assert.rejects(card.call('drag', { tabId: 7, from: 'e3', to: 'e4' }), /start on a password or payment field/);
    const point = setupTools({ driverExtra: {
      pointAt: async (w, x, y) => ({ x, y, css: { x, y }, info: { role: 'textbox', name: 'CVC', tag: 'input', type: 'text', redacted: true }, frame: null }),
    } });
    await assert.rejects(point.call('drag', { tabId: 7, from: { x: 5, y: 6 }, to: 'e1' }), /start on a password or payment field/);
    for (const t of [{ calls, bridge }, card, point]) {
      assert.equal(t.bridge.asked.length, 0);
      assert.ok(!t.calls.some((c) => c.name === 'drag'));
    }
    const covered = setupTools({ driverExtra: {
      elementCenter: async (w, ref) => (ref === 'e2'
        ? { role: 'region', name: 'Drop files', coveredBy: 'button "Delete all"' } : { role: 'listitem', name: 'Report.pdf' }),
    } });
    covered.bridge.answers = [{ allow: false, reason: 'denied' }];
    const no = await covered.call('drag', { tabId: 7, from: 'e1', to: 'e2' });
    assert.equal(no.isError, true);
    assert.equal(covered.bridge.asked[0].text, 'drag “Report.pdf” onto “Drop files”, which may drop it on “Delete all” on top of it');
    assert.ok(!covered.calls.some((c) => c.name === 'drag'));
  });

  test('find lists refs (frames included); background tabs search a snapshot instead', async () => {
    const { call } = setupTools();
    assert.equal(textOf(await call('find', { tabId: 7, text: 'help' })),
      'Found 2 elements containing "help":\n[e4] button "Sign in"\n[f2:e1] link "Help" text="Get help"');
    const bg = setupTools({
      kind: 'background',
      bgDriver: { snapshot: async () => ({ elements: [{ ref: 'e1', role: 'button', name: 'Sign in' }, { ref: 'e2', role: 'textbox', name: 'PIN', redacted: true, value: 'sign' }] }) },
    });
    assert.equal(textOf(await bg.call('find', { tabId: 7, text: 'sign' })), 'Found 1 element containing "sign": (background)\n[e1] button "Sign in"');
    for (const name of ['click_at', 'hover', 'drag']) {
      const args = name === 'drag' ? { tabId: 7, from: 'e1', to: 'e2' } : name === 'hover' ? { tabId: 7, ref: 'e1' } : { tabId: 7, x: 1, y: 1 };
      await assert.rejects(bg.call(name, args), /does not work in background tabs yet/, name);
    }
  });
});

describe('press_key combinations through the tool', () => {
  test('combinations reach the driver by label; refusals come before the tab is touched', async () => {
    const { call, calls, log } = setupTools();
    assert.match(textOf(await call('press_key', { tabId: 7, key: 'ctrl+a' })), /^Pressed Control\+A\n/);
    assert.equal(calls.find((c) => c.name === 'pressKey').args[1], 'Control+A');
    await assert.rejects(call('press_key', { tabId: 7, key: 'Control+Shift+M' }), /switches Biclutch's mode/);
    await assert.rejects(call('press_key', { tabId: 7, key: 'Meta+V' }), /clipboard/);
    assert.equal(log.filter((e) => e[0] === 'requireTab').length, 1);
  });

  test('Enter with the focus in a blocked frame, or one that cannot be checked, is refused before the person is asked', async () => {
    for (const [frame, why] of [
      [{ key: 'f3', usable: false, inspectable: true }, /inside a frame showing a page agents cannot use, so Enter was not pressed/],
      [{ key: '', usable: true, inspectable: false }, /inside an embedded frame Biclutch cannot check, so Space was not pressed/],
    ]) {
      const focus = { info: null, frame, selection: false };
      const { call, calls, bridge } = setupTools({ driverExtra: { keyFocusCheck: async (w, k) => driver.keyFocusRefusal(focus, k) } });
      await assert.rejects(call('press_key', { tabId: 7, key: why.source.includes('Space') ? 'Space' : 'Enter' }), why);
      assert.equal(bridge.asked.length, 0);
      assert.ok(!calls.some((c) => c.name === 'pressKey'));
    }
    // Focus in a frame agents may use goes on to the usual question.
    const usable = { info: { tag: 'input' }, frame: { key: 'f1', usable: true, inspectable: true } };
    const ok = setupTools({ driverExtra: { keyFocusCheck: async (w, k) => driver.keyFocusRefusal(usable, k) } });
    await ok.call('press_key', { tabId: 7, key: 'Enter' });
    assert.ok(ok.calls.some((c) => c.name === 'pressKey'));
  });

  test('with the real check, Enter on a loading page without frames goes straight to the question', async () => {
    const wc = fakeCdpWc();
    wc.isLoadingMainFrame = () => true;
    wc.mainFrame = { framesInSubtree: [{}] };
    const { call, bridge, calls } = setupTools({ wc, driverExtra: { keyFocusCheck: driver.keyFocusCheck } });
    const started = Date.now();
    await call('press_key', { tabId: 7, key: 'Enter' });
    assert.ok(Date.now() - started < 1000, `took ${Date.now() - started} ms`);
    assert.equal(bridge.asked[0].text, 'press Enter on shop.example (Biclutch could not check what that does)');
    assert.ok(calls.some((c) => c.name === 'pressKey'));
  });

  test('Control+Enter in a message box asks, naming the combination; background tabs refuse combinations', async () => {
    const wc = fakeCdpWc();
    wc.executeJavaScriptInIsolatedWorld = async () => ({ field: { tag: 'div', role: 'textbox', name: 'Message body', editable: true }, form: false, submits: [] });
    const { call, calls, bridge } = setupTools({ wc });
    bridge.answers = [{ allow: false, reason: 'denied' }];
    const r = await call('press_key', { tabId: 7, key: 'Control+Enter' });
    assert.equal(r.isError, true);
    assert.equal(bridge.asked[0].text, 'press Control+Enter in “Message body”, which may send it');
    assert.ok(!calls.some((c) => c.name === 'pressKey'));
    const bg = setupTools({ kind: 'background', bgDriver: { pressKey: async () => ({}) } });
    await assert.rejects(bg.call('press_key', { tabId: 7, key: 'Control+A' }), /Key combinations and F keys does not work in background tabs/);
  });
});

describe('dialogs through the tools', () => {
  function dialogTab() {
    const wc = fakeCdpWc();
    let cancelled = 0;
    wc.on(cdpTab.CANCEL_DIALOGS, () => { cancelled++; });
    const setup = setupTools({ wc });
    const open = (type, message, url = 'https://shop.example/') => wc.debugger.fire('Page.javascriptDialogOpening', { type, message, url, frameId: 'MAIN' });
    return { ...setup, wc, open, cancelled: () => cancelled };
  }

  test('a dialog the action opened is named in its result; other tools then refuse; handle_dialog answers it', async () => {
    const t = dialogTab();
    t.fakeDriver.click = async () => {
      t.open('alert', 'Saved!');
      return { role: 'button', name: 'Save' };
    };
    const r = await t.call('click', { tabId: 7, ref: 'e7' });
    assert.match(textOf(r), /^Clicked button "Save"\nURL: .*\nThe page is showing an alert: "Saved!"\. Answer it with handle_dialog/);
    await assert.rejects(t.call('snapshot', { tabId: 7 }), /The page is showing an alert: "Saved!"/);
    const h = await t.call('handle_dialog', { tabId: 7, accept: true });
    assert.equal(textOf(h), 'Accepted the alert "Saved!".\nURL: https://shop.example/page');
    assert.deepStrictEqual(t.wc.debugger.sent.filter((c) => c.method === 'Page.handleJavaScriptDialog').map((c) => c.params), [{ accept: true }]);
    assert.equal(t.cancelled(), 1);
    await assert.rejects(t.call('handle_dialog', { tabId: 7, accept: true }), /No dialog is showing in tab 7/);
  });

  test('OK on a risky confirm asks the person first; Cancel does not', async () => {
    const t = dialogTab();
    await t.call('snapshot', { tabId: 7 });
    t.open('confirm', 'Delete this item?');
    t.bridge.answers = [{ allow: false, reason: 'denied' }];
    const no = await t.call('handle_dialog', { tabId: 7, accept: true });
    assert.equal(no.isError, true);
    assert.equal(t.bridge.asked[0].text, 'answer OK to the page\'s question “Delete this item?”');
    assert.ok(!t.wc.debugger.sent.some((c) => c.method === 'Page.handleJavaScriptDialog'));
    await t.call('handle_dialog', { tabId: 7, accept: false });
    assert.equal(t.bridge.asked.length, 1);
    assert.deepStrictEqual(t.wc.debugger.sent.at(-1).params, { accept: false });
  });

  test('prompts: text goes in; a prompt asking for a password or code is for the person; text only for prompts', async () => {
    const t = dialogTab();
    await t.call('snapshot', { tabId: 7 });
    t.open('prompt', 'Your nickname?');
    assert.match(textOf(await t.call('handle_dialog', { tabId: 7, accept: true, text: 'Ada' })), /^Accepted the prompt "Your nickname\?" with 3 characters/);
    assert.deepStrictEqual(t.wc.debugger.sent.at(-1).params, { accept: true, promptText: 'Ada' });
    t.open('prompt', 'Enter the verification code we sent you');
    await assert.rejects(t.call('handle_dialog', { tabId: 7, accept: true, text: '123456' }), /for the person/);
    await t.call('handle_dialog', { tabId: 7, accept: false });
    t.open('alert', 'Hi');
    await assert.rejects(t.call('handle_dialog', { tabId: 7, accept: true, text: 'x' }), /text is only for prompts; this is an alert/);
  });

  test('a dialog from a blocked site keeps its message and is left to the person', async () => {
    const t = dialogTab();
    await t.call('snapshot', { tabId: 7 });
    t.open('confirm', 'Reveal vault?', 'https://vault.lastpass.com/');
    await assert.rejects(t.call('snapshot', { tabId: 7 }), (err) => !/Reveal/.test(err.message) && /site agents cannot use/.test(err.message));
    await assert.rejects(t.call('handle_dialog', { tabId: 7, accept: true }), /Ask the person to answer it/);
  });

  test('handle_dialog does not wait behind a call the dialog holds up', async () => {
    const t = dialogTab();
    await t.call('snapshot', { tabId: 7 });
    let release;
    t.fakeDriver.click = () => new Promise((resolve) => { release = resolve; t.open('confirm', 'Archive?'); });
    const clicking = t.call('click', { tabId: 7, ref: 'e7' });
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    await t.call('handle_dialog', { tabId: 7, accept: false });
    release({ role: 'button', name: 'Archive' });
    assert.match(textOf(await clicking), /^Clicked button "Archive"/);
  });

  test('release_tab and bring_to_front still work while a dialog shows', async () => {
    const t = dialogTab();
    t.bridge.takeBack = () => { };
    t.bridge.bringToFront = async () => true;
    await t.call('snapshot', { tabId: 7 });
    t.open('alert', 'Hi');
    await t.call('bring_to_front', { tabId: 7 });
    await t.call('release_tab', { tabId: 7 });
  });
});

describe('list_downloads and bring_to_front', () => {
  test('list_downloads shows only downloads caused by agent tabs, optionally for one tab', async () => {
    const ts = Date.now();
    const records = [
      { filename: 'report.txt', size: 360, received: 360, state: 'done', path: '/dl/report.txt', tabId: 7, byAgent: true, ts },
      { filename: 'mine.zip', size: 10, state: 'done', path: '/dl/mine.zip', tabId: 7, byAgent: false, ts },
      { filename: 'big.iso', size: 4 * 1024 * 1024, received: 1024 * 1024, state: 'running', path: '/dl/big.iso', tabId: 9, byAgent: true, ts },
      { filename: 'old.pdf', size: 1, state: 'done', path: '/dl/old.pdf', ts },
    ];
    const { call } = setupTools({ options: { downloads: { list: () => records } } });
    assert.equal(textOf(await call('list_downloads', {})), [
      'Downloads by agents in this run of Biclutch (newest first):',
      '- "report.txt" (360 B, finished, from tab 7) saved to /dl/report.txt',
      '- "big.iso" (4.0 MB, downloading, 25%, from tab 9) saved to /dl/big.iso',
    ].join('\n'));
    assert.equal(textOf(await call('list_downloads', { tabId: 9 })),
      'Downloads from tab 9 by agents in this run of Biclutch (newest first):\n- "big.iso" (4.0 MB, downloading, 25%) saved to /dl/big.iso');
    assert.equal(textOf(await call('list_downloads', { tabId: 3 })), 'No downloads from tab 3 by agents in this run of Biclutch.');
    const none = setupTools({ bridgeExtra: { ctx: {} } });
    await assert.rejects(none.call('list_downloads', {}), /not available/);
    const fromCtx = setupTools({ bridgeExtra: { ctx: { dl: { list: () => records.slice(0, 1) } } } });
    assert.match(textOf(await fromCtx.call('list_downloads', {})), /report\.txt/);
  });

  test('bring_to_front: background tabs through bridge.promote, visible tabs through bridge.bringToFront', async () => {
    const bg = setupTools({ kind: 'background', bgDriver: {}, bridgeExtra: { promote: async (id) => ({ tabId: 42, url: 'https://shop.example/bg', from: id }) } });
    assert.equal(textOf(await bg.call('bring_to_front', { tabId: 7 })),
      'Background tab 7 is now a visible tab as tabId 42, in front in the person\'s window, with its sign-in. Use tabId 42 from now on; tab 7 is closed.');
    const seen = [];
    const visible = setupTools({ bridgeExtra: { bringToFront: async (id) => { seen.push(id); return true; } } });
    assert.match(textOf(await visible.call('bring_to_front', { tabId: 7 })), /^Tab 7 is now the active tab/);
    assert.deepStrictEqual(seen, [7]);
    await assert.rejects(setupTools().call('bring_to_front', { tabId: 7 }), /not available in this copy/);
    await assert.rejects(setupTools({ kind: 'background', bgDriver: {} }).call('bring_to_front', { tabId: 7 }), /not available in this copy/);
  });
});

// ---------------------------------------------------------------------------
// page-driver on frames, with a fake DOM per frame run in vm contexts and a
// fake protocol that evaluates in them.
// ---------------------------------------------------------------------------

class El {
  constructor(localName, attrs = {}, props = {}) {
    this.localName = localName;
    this.nodeType = 1;
    this.attrs = { ...attrs };
    this.children = [];
    this.parentNode = null;
    this.root = false;
    this.text = '';
    this.rect = { left: 10, top: 10, width: 100, height: 20 };
    this.style = {};
    this.isContentEditable = false;
    this.events = [];
    Object.assign(this, props);
  }

  get id() { return this.attrs.id || ''; }
  get parentElement() { return this.parentNode; }
  get isConnected() { return this.root || (!!this.parentNode && this.parentNode.isConnected); }
  get innerText() { return [this.text, ...this.children.map((c) => c.innerText)].filter(Boolean).join(' '); }
  get textContent() { return this.innerText; }
  append(...kids) { for (const k of kids) { k.parentNode = this; this.children.push(k); } return this; }
  getAttribute(n) { return Object.prototype.hasOwnProperty.call(this.attrs, n) ? String(this.attrs[n]) : null; }
  hasAttribute(n) { return Object.prototype.hasOwnProperty.call(this.attrs, n); }
  matches(sel) {
    if (sel === '[inert]') return this.hasAttribute('inert');
    if (sel === 'details:not([open])') return false;
    if (sel === ':disabled') return !!this.disabled;
    return false;
  }

  closest(sel) { for (let n = this; n; n = n.parentNode) if (n.matches(sel)) return n; return null; }
  contains(node) { for (let n = node; n; n = n.parentNode) if (n === this) return true; return false; }
  getBoundingClientRect() { const { left, top, width, height } = this.rect; return { left, top, width, height, right: left + width, bottom: top + height }; }
  scrollIntoView() { }
  querySelector() { return null; }
  querySelectorAll() { return []; }
  getRootNode() { return this.doc; }
  focus() { this.doc.activeElement = this; }
  select() { this.selectedAll = true; }
  dispatchEvent(e) { this.events.push(e.type); return true; }
}

function framePage(href, build) {
  const doc = { nodeType: 9, title: 'Frame', activeElement: null };
  const all = [];
  const el = (tag, attrs, props) => { const e = new El(tag, attrs, props); e.doc = doc; all.push(e); return e; };
  const html = el('html', {}, { root: true });
  const body = el('body');
  html.append(body);
  doc.documentElement = html;
  doc.body = body;
  doc.activeElement = body;
  const kids = (root) => { const out = []; const visit = (n) => { for (const c of n.children) { out.push(c); visit(c); } }; visit(root); return out; };
  doc.createTreeWalker = (root) => { const list = kids(root); let i = 0; return { nextNode: () => list[i++] || null }; };
  doc.getElementById = (id) => kids(html).find((n) => n.attrs.id === id) || null;
  doc.querySelectorAll = () => [];
  // The last element in tree order whose box holds the point: later siblings paint on top.
  doc.elementFromPoint = (x, y) => {
    const hits = kids(html).filter((n) => n.localName !== 'body' && n.rect.width > 0 && n.rect.height > 0
      && x >= n.rect.left && x < n.rect.left + n.rect.width && y >= n.rect.top && y < n.rect.top + n.rect.height);
    return hits.length ? hits[hits.length - 1] : body;
  };
  doc.defaultView = null;
  const ctx = {
    document: doc, location: { href }, innerWidth: 400, innerHeight: 200, scrollY: 0, scrollX: 0,
    getComputedStyle: (n) => ({ display: (n.style && n.style.display) || 'block', visibility: 'visible', overflowY: 'visible' }),
    Event: class { constructor(type) { this.type = type; } },
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  build(el, body);
  return { ctx, doc, el, body };
}

function framedWc({ blockedUrl = 'https://vault.lastpass.com/' } = {}) {
  // The frame elements sit in the main page where the frames' offsets say.
  const main = framePage('https://shop.example/', (el, body) => body.append(
    el('button', {}, { text: 'Main button' }),
    el('iframe', { id: 'x', title: 'Map' }, { rect: { left: 100, top: 50, width: 280, height: 140 } }),
    el('iframe', { id: 'z', title: 'Vault' }, { rect: { left: 0, top: 300, width: 280, height: 140 } }),
  ));
  const other = framePage('https://maps.example/embed', (el, body) => body.append(
    el('button', { id: 'b' }, { text: 'Frame button', rect: { left: 20, top: 30, width: 100, height: 20 } }),
    el('input', { id: 'q', 'aria-label': 'Frame search' }, { type: 'text', value: '', rect: { left: 10, top: 60, width: 100, height: 20 } }),
    el('input', { id: 'pw', 'aria-label': 'Frame password' }, { type: 'password', value: 'frame-secret', rect: { left: 10, top: 90, width: 100, height: 20 } }),
    el('input', { id: 'f', 'aria-label': 'Frame file' }, { type: 'file', style: { display: 'none' }, rect: { left: 0, top: 0, width: 0, height: 0 } }),
  ));
  const blocked = framePage(blockedUrl, (el, body) => body.append(el('button', {}, { text: 'Vault button' })));
  const frames = {
    MAIN: { page: main, sessionId: '', url: 'https://shop.example/' },
    OOP: { page: other, sessionId: 'S1', url: 'https://maps.example/embed', parentId: 'MAIN', offset: { x: 100, y: 50 }, owner: main.doc.getElementById('x') },
    BAD: { page: blocked, sessionId: 'S2', url: blockedUrl, parentId: 'MAIN', offset: { x: 0, y: 300 }, owner: main.doc.getElementById('z') },
  };
  const objects = new Map();
  let nextObject = 1;
  const files = [];
  const inserted = [];
  const wc = fakeCdpWc({
    url: 'https://shop.example/',
    handlers: {
      'Target.setAutoAttach': (p, sid, dbg) => {
        if (!sid) {
          for (const id of ['OOP', 'BAD']) {
            dbg.fire('Target.attachedToTarget', { sessionId: frames[id].sessionId, targetInfo: { type: 'iframe', targetId: id, parentFrameId: 'MAIN', url: frames[id].url } });
          }
        }
        return {};
      },
      'Page.getFrameTree': (p, sid) => {
        const id = Object.keys(frames).find((k) => frames[k].sessionId === sid);
        return { frameTree: { frame: { id, url: frames[id].url } } };
      },
      'Page.createIsolatedWorld': (p) => ({ executionContextId: p.frameId }),
      'Runtime.evaluate': (p) => {
        const value = vm.runInContext(p.expression, frames[p.contextId].page.ctx);
        if (p.returnByValue === false) {
          const objectId = `obj${nextObject++}`;
          objects.set(objectId, value);
          return { result: value ? { objectId, subtype: 'node' } : { subtype: 'null' } };
        }
        return { result: { value: JSON.parse(JSON.stringify(value)) } };
      },
      'DOM.getFrameOwner': (p) => ({ backendNodeId: p.frameId }),
      'DOM.resolveNode': (p) => ({ object: { objectId: `owner-${p.backendNodeId}` } }),
      'Runtime.callFunctionOn': (p) => {
        const f = frames[p.objectId.replace('owner-', '')];
        // hitTest and focusedElement match the frame element in its parent's world.
        if (/__biclutch/.test(p.functionDeclaration)) {
          const fn = vm.runInContext(`(${p.functionDeclaration})`, frames[f.parentId].page.ctx);
          return { result: { value: fn.call(f.owner) } };
        }
        return { result: { value: { ...f.offset, visible: true, scaled: false } } };
      },
      'Input.insertText': (p) => { inserted.push(p.text); },
      'DOM.setFileInputFiles': (p) => { files.push({ el: objects.get(p.objectId), files: p.files }); },
    },
  });
  wc.zoom = 1;
  wc.getZoomFactor = () => wc.zoom;
  wc.isLoading = () => false;
  wc.mainFrame = { framesInSubtree: [{}, {}, {}] };
  wc.executeJavaScriptInIsolatedWorld = async (world, sources) => vm.runInContext(sources[0].code, main.ctx);
  wc.sendInputEvent = () => { throw new Error('frames must get the protocol\'s input'); };
  return { wc, frames, files, inserted, other, blocked };
}

describe('page-driver in frames', () => {
  const opts = { blockedHosts: ['lastpass.com'] };

  test('snapshot lists frame elements with frame refs, hides their passwords, leaves out a blocked frame', async () => {
    const { wc } = framedWc();
    await cdpTab.attach(wc, { signal: new AbortController().signal });
    const snap = await driver.snapshot(wc, opts);
    const refs = [...snap.elements].map((e) => `${e.ref} ${e.name}${e.redacted ? ' [hidden]' : ''}${e.hidden ? ' (hidden)' : ''}`);
    assert.ok(Array.isArray(refs));
    assert.deepStrictEqual(JSON.parse(JSON.stringify(refs)), ['e1 Main button', 'f1:e1 Frame button', 'f1:e2 Frame search', 'f1:e3 Frame password [hidden]', 'f1:e4 Frame file (hidden)']);
    assert.ok(!JSON.stringify(snap).includes('frame-secret'));
    assert.deepStrictEqual(snap.frames.map((f) => [f.key, f.usable, f.url || null, f.count]), [
      ['f1', true, 'https://maps.example/embed', 4], ['f2', false, null, 0],
    ]);
    assert.ok(!JSON.stringify(snap).includes('Vault button'));
    assert.ok(!JSON.stringify(snap).includes('lastpass'));
  });

  test('click on a frame ref sends the protocol\'s mouse at the frame offset plus the element centre', async () => {
    const { wc } = framedWc();
    await cdpTab.attach(wc, { signal: new AbortController().signal });
    await driver.snapshot(wc, opts);
    const res = await driver.click(wc, 'f1:e1', { ...opts, settleMs: 0 });
    assert.deepStrictEqual(res.css, { x: 170, y: 90 });
    assert.equal(res.frame, 'f1');
    const mouse = wc.debugger.sent.filter((c) => c.method === 'Input.dispatchMouseEvent').map((c) => [c.params.type, c.params.x, c.params.y]);
    assert.deepStrictEqual(mouse, [['mouseMoved', 170, 90], ['mousePressed', 170, 90], ['mouseReleased', 170, 90]]);
  });

  test('type into a frame field uses the protocol\'s insertText; its password field is refused', async () => {
    const { wc, inserted } = framedWc();
    await cdpTab.attach(wc, { signal: new AbortController().signal });
    await driver.snapshot(wc, opts);
    await driver.typeText(wc, 'f1:e2', 'hello', opts);
    assert.deepStrictEqual(inserted, ['hello']);
    await assert.rejects(driver.typeText(wc, 'f1:e3', 'x', opts), { message: policy.SENSITIVE_FIELD_MESSAGE });
    assert.deepStrictEqual(inserted, ['hello']);
  });

  test('frame refs: a stale ref names its frame, a blocked frame is refused, no connection says why', async () => {
    const { wc } = framedWc();
    await cdpTab.attach(wc, { signal: new AbortController().signal });
    await driver.snapshot(wc, opts);
    await assert.rejects(driver.elementCenter(wc, 'f1:e99', opts), { message: 'Element f1:e99 is gone; take a new snapshot.' });
    await assert.rejects(driver.elementCenter(wc, 'f2:e1', opts), /Frame f2 shows a page agents cannot use/);
    await assert.rejects(driver.elementCenter(wc, 'f9:e1', opts), /Frame f9 is no longer on the page/);
    const lone = framedWc();
    await assert.rejects(driver.elementCenter(lone.wc, 'f1:e1', opts), /DevTools connection to the tab, which is not available/);
  });

  test('find looks in frames; fileInput gives the frame\'s origin; setFiles hands the frame\'s input to DOM.setFileInputFiles', async () => {
    const { wc, files, other } = framedWc();
    await cdpTab.attach(wc, { signal: new AbortController().signal });
    await driver.snapshot(wc, opts);
    const found = await driver.find(wc, 'frame button', opts);
    assert.deepStrictEqual(found.matches.map((m) => m.ref), ['f1:e1']);
    const info = await driver.fileInput(wc, 'f1:e4', opts);
    assert.equal(info.origin, 'https://maps.example');
    assert.equal(info.multiple, false);
    await driver.setFiles(wc, 'f1:e4', ['/tmp/a.txt'], opts);
    assert.equal(files.length, 1);
    assert.equal(files[0].el, other.doc.getElementById('f'));
    assert.deepStrictEqual(files[0].files, ['/tmp/a.txt']);
    assert.equal(wc.debugger.sent.find((c) => c.method === 'DOM.setFileInputFiles').sessionId, 'S1');
  });

  test('pressKey: never into a focused frame of a blocked site; copy never out of a password field', async () => {
    const { wc, frames, other, blocked } = framedWc();
    await cdpTab.attach(wc, { signal: new AbortController().signal });
    await driver.snapshot(wc, opts);
    const main = frames.MAIN.page;
    const keys = () => wc.debugger.sent.filter((c) => c.method === 'Input.dispatchKeyEvent');
    // Focus in the blocked frame's button, as Tab would leave it.
    main.doc.activeElement = frames.BAD.owner;
    blocked.doc.activeElement = blocked.body.children[0];
    for (const key of ['Backspace', 'Enter', 'Tab', 'Control+A']) {
      await assert.rejects(driver.pressKey(wc, key, { ...opts, settleMs: 0 }), /inside a frame showing a page agents cannot use/, key);
    }
    assert.equal(keys().length, 0);
    assert.deepStrictEqual(await driver.focusedElement(wc, opts), { info: null, frame: { key: 'f2', url: '', inspectable: true, usable: false }, selection: false });
    // Focus in a frame agents may use: keys go through.
    main.doc.activeElement = frames.OOP.owner;
    other.doc.activeElement = other.doc.getElementById('q');
    await driver.pressKey(wc, 'Backspace', { ...opts, settleMs: 0 });
    assert.equal(keys().length, 2);
    const focus = await driver.focusedElement(wc, opts);
    assert.deepStrictEqual([focus.frame.key, focus.info.name, focus.info.redacted], ['f1', 'Frame search', false]);
    // In its password field: copy and cut are refused, and so is every key
    // but Tab, Escape and Enter (selecting, deleting, typing a space).
    other.doc.activeElement = other.doc.getElementById('pw');
    for (const key of ['Control+C', 'Control+X', 'Meta+C', 'Shift+Delete', 'Control+Shift+X', 'Alt+Control+X']) {
      await assert.rejects(driver.pressKey(wc, key, { ...opts, settleMs: 0 }), /would copy from a password or payment field/, key);
    }
    for (const key of ['Control+A', 'Shift+ArrowLeft', 'Space', 'Backspace', 'Delete', 'Shift+Enter', 'Control+Z']) {
      await assert.rejects(driver.pressKey(wc, key, { ...opts, settleMs: 0 }), /in a password or payment field, so .* was not pressed/, key);
    }
    assert.equal(keys().length, 2);
    await driver.pressKey(wc, 'Tab', { ...opts, settleMs: 0 });
    assert.equal(keys().length, 4);
    // A focused frame element that matches no frame in the tree cannot be checked.
    main.doc.activeElement = main.el('iframe', {}, {});
    await assert.rejects(driver.pressKey(wc, 'Enter', { ...opts, settleMs: 0 }), /embedded frame Biclutch cannot check/);
    assert.equal(keys().length, 4);
  });

  test('pressKey on a loading page: the focus is looked up through the protocol, without waiting for the load', async () => {
    const { wc, frames, blocked } = framedWc();
    await cdpTab.attach(wc, { signal: new AbortController().signal });
    await driver.snapshot(wc, opts);
    wc.isLoadingMainFrame = () => true;
    // Electron's isolated world would hold the call until the load ends.
    wc.executeJavaScriptInIsolatedWorld = () => new Promise(() => { });
    const started = Date.now();
    await driver.pressKey(wc, 'Control+C', { ...opts, settleMs: 0 });
    frames.MAIN.page.doc.activeElement = frames.BAD.owner;
    blocked.doc.activeElement = blocked.body.children[0];
    await assert.rejects(driver.pressKey(wc, 'Enter', { ...opts, settleMs: 0 }), /inside a frame showing a page agents cannot use/);
    assert.ok(Date.now() - started < 1000, `took ${Date.now() - started} ms`);
    // Without frames, the keys a password field allows (Tab, Escape, Enter) never look.
    wc.mainFrame = { framesInSubtree: [{}] };
    assert.equal(await driver.keyFocusCheck(wc, driver.parseKey('Enter'), opts), '');
  });

  test('a frame ref with something of the page on top: named as the cover; typing refused; a blocked frame on top refused', async () => {
    const { wc, frames, inserted } = framedWc();
    await cdpTab.attach(wc, { signal: new AbortController().signal });
    await driver.snapshot(wc, opts);
    const main = frames.MAIN.page;
    // Uncovered: the click reaches the frame.
    const clear = await driver.elementCenter(wc, 'f1:e1', opts);
    assert.deepStrictEqual([clear.coveredBy, clear.coverAbove], ['', false]);
    // A consent banner over the frame's button and its search field.
    const banner = main.el('button', { id: 'accept' }, { text: 'Accept all', rect: { left: 140, top: 80, width: 100, height: 60 } });
    main.body.append(banner);
    const at = await driver.elementCenter(wc, 'f1:e1', opts);
    assert.deepStrictEqual([at.coveredBy, at.coverAbove, at.name], ['button "Accept all"', true, 'Frame button']);
    await assert.rejects(driver.typeText(wc, 'f1:e2', 'hello', opts), /f1:e2 \(textbox "Frame search"\) is covered by button "Accept all" on the page, so it was not clicked/);
    assert.deepStrictEqual(inserted, []);
    assert.equal(wc.debugger.sent.filter((c) => c.method === 'Input.dispatchMouseEvent').length, 0);
    banner.parentNode.children.pop();
    // The blocked site's frame moved on top of the other frame, and of the main button.
    frames.BAD.owner.rect = { left: 0, top: 0, width: 300, height: 190 };
    await assert.rejects(driver.elementCenter(wc, 'f1:e1', opts), /f1:e1 \(button "Frame button"\) is covered by an embedded frame showing a page agents cannot use/);
    await assert.rejects(driver.click(wc, 'e1', { ...opts, settleMs: 0 }), /e1 \(button "Main button"\) is covered by an embedded frame showing a page agents cannot use/);
    assert.equal(wc.debugger.sent.filter((c) => c.method === 'Input.dispatchMouseEvent').length, 0);
  });

  test('drag never starts on a password or payment field, nor while text in one is selected', async () => {
    const { wc, frames, other } = framedWc();
    await cdpTab.attach(wc, { signal: new AbortController().signal });
    await driver.snapshot(wc, opts);
    const sent = () => wc.debugger.sent.filter((c) => /^Input\./.test(c.method));
    await assert.rejects(driver.drag(wc, { ref: 'f1:e3' }, { ref: 'f1:e2' }, opts), /start on a password or payment field/);
    // Focus (with its text selected, as far as can be told) in the frame's password field.
    frames.MAIN.page.doc.activeElement = frames.OOP.owner;
    other.doc.activeElement = other.doc.getElementById('pw');
    await assert.rejects(driver.drag(wc, { ref: 'f1:e1' }, { ref: 'f1:e2' }, opts), /The selection takes in a password or payment field/);
    assert.deepStrictEqual(sent(), []);
    assert.equal(driver.dragRefusal({ tag: 'input', type: 'text', autocomplete: 'cc-number' }, null).length > 0, true);
    assert.equal(driver.dragRefusal({ tag: 'div', role: 'listitem', name: 'Report' }, { info: null, selection: false }), '');
  });

  test('a frame action stopped by a dialog leaves no unhandled rejection behind', async () => {
    const { wc } = framedWc();
    let rejectLate;
    const cdp = await cdpTab.attach(wc, { signal: new AbortController().signal });
    await driver.snapshot(wc, opts);
    wc.debugger.handlers['Runtime.evaluate'] = () => new Promise((resolve, reject) => { rejectLate = reject; });
    const unhandled = [];
    const onUnhandled = (err) => unhandled.push(err);
    process.on('unhandledRejection', onUnhandled);
    try {
      const pending = driver.selectOption(wc, 'f1:e2', 'x', opts);
      await new Promise((r) => setImmediate(r));
      await new Promise((r) => setImmediate(r));
      wc.debugger.fire('Page.javascriptDialogOpening', { type: 'confirm', message: 'Sure?' });
      await assert.rejects(pending, (err) => !!err.dialog);
      // A later call while it shows is refused before anything is sent.
      await assert.rejects(driver.selectOption(wc, 'f1:e2', 'x', opts), (err) => !!err.dialog);
      rejectLate(new Error('Target closed'));
      await new Promise((r) => setTimeout(r, 20));
      assert.deepStrictEqual(unhandled, []);
    } finally {
      process.removeListener('unhandledRejection', onUnhandled);
      await cdp.handleDialog({ accept: false });
    }
  });

  test('a page action stops at once when a dialog opens, and later ones are refused until it is answered', async () => {
    const { wc } = framedWc();
    const cdp = await cdpTab.attach(wc, { signal: new AbortController().signal });
    wc.executeJavaScriptInIsolatedWorld = () => new Promise(() => { });
    const pending = driver.snapshot(wc, opts);
    setImmediate(() => wc.debugger.fire('Page.javascriptDialogOpening', { type: 'alert', message: 'Stop' }));
    // The driver's own message leaves out what the dialog says: tools.js
    // describes it from err.dialog, with the blocked sites in mind.
    await assert.rejects(pending, (err) => err.dialog && err.dialog.message === 'Stop' && /showing an alert\./.test(err.message)
      && !err.message.includes('Stop'));
    await assert.rejects(driver.snapshot(wc, opts), /showing an alert/);
    await cdp.handleDialog({ accept: true });
  });
});

describe('page-driver by position', () => {
  test('pointAt needs a screenshot and refuses once the page scrolled', async () => {
    const page = framePage('https://shop.example/', (el, body) => body.append(el('button', {}, { text: 'Search' })));
    const target = page.doc.body.children[0];
    page.doc.elementFromPoint = () => target;
    const wc = {
      isDestroyed: () => false, isLoading: () => false, getURL: () => 'https://shop.example/', getZoomFactor: () => 1,
      executeJavaScriptInIsolatedWorld: async (w, s) => vm.runInContext(s[0].code, page.ctx),
      capturePage: async () => ({ isEmpty: () => false, getSize: () => ({ width: 800, height: 400 }), toJPEG: () => Buffer.from('jpg') }),
    };
    await assert.rejects(driver.pointAt(wc, 10, 10), /Take a screenshot of this tab first/);
    // The screenshot needs the DevTools connection; the point is then looked up without it.
    wc.debugger = new FakeDebugger({ handlers: { 'DOM.getDocument': () => ({ root: { nodeId: 1, backendNodeId: 1, nodeType: 9, children: [] } }) } });
    await cdpTab.attach(wc, { signal: new AbortController().signal });
    await driver.screenshot(wc);
    cdpTab.detach(wc);
    const point = await driver.pointAt(wc, 400, 200);
    // The 800 px image shows the 400 CSS px viewport.
    assert.deepStrictEqual(point.css, { x: 200, y: 100 });
    assert.equal(point.info.name, 'Search');
    await assert.rejects(driver.pointAt(wc, 900, 10), /outside the last screenshot, which is 800x400/);
    page.ctx.scrollY = 120;
    await assert.rejects(driver.pointAt(wc, 10, 10), /the page scrolled.*Take a new screenshot first/);
  });
});
