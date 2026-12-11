'use strict';

const { test, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const {
  claudeDesktopConfigPath,
  desktopStatus,
  installDesktopEntry,
  removeDesktopEntry,
  INVALID_JSON,
  SERVERS_NOT_OBJECT,
  setJsonEntry,
  removeJsonEntry,
  jsonEntryStatus,
} = require('../src/main/agent/desktop-config');

const TMP_ROOT = path.join(__dirname, '..', '.tmp');
fs.mkdirSync(TMP_ROOT, { recursive: true });
const root = fs.mkdtempSync(path.join(TMP_ROOT, 'biclutch-desktop-'));
let counter = 0;

after(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

const POSIX = process.platform !== 'win32';
const COMMAND = '/opt/Biclutch/biclutch';
const ARGS = ['--mcp-stdio'];

/** A fresh folder and the config path inside it (not created). */
function fresh() {
  const dir = path.join(root, `case-${++counter}`);
  fs.mkdirSync(dir, { recursive: true });
  return { dir, configPath: path.join(dir, 'Claude', 'claude_desktop_config.json') };
}

function writeConfig(configPath, text, mode) {
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, text);
  if (mode !== undefined && POSIX) fs.chmodSync(configPath, mode);
}

const modeOf = (file) => fs.statSync(file).mode & 0o777;

/** Files in the config folder other than the config and its backup. */
function leftovers(configPath) {
  const base = path.basename(configPath);
  return fs.readdirSync(path.dirname(configPath)).filter((f) => f !== base && f !== `${base}.bak`);
}

const OTHER = {
  globalShortcut: 'Ctrl+Space',
  mcpServers: {
    filesystem: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem', '/home/me'] },
    github: { command: 'docker', args: ['run', '-i'], env: { GITHUB_TOKEN: 'ghp_secret' } },
  },
  preferences: { theme: 'dark', nested: { list: [1, 2.5, 'three', null, true] } },
};

// ---------------------------------------------------------------- paths

test('config path on Linux uses XDG_CONFIG_HOME, else ~/.config', () => {
  assert.strictEqual(
    claudeDesktopConfigPath({ platform: 'linux', env: { XDG_CONFIG_HOME: '/xdg/conf' }, homedir: '/home/me' }),
    '/xdg/conf/Claude/claude_desktop_config.json',
  );
  assert.strictEqual(
    claudeDesktopConfigPath({ platform: 'linux', env: {}, homedir: '/home/me' }),
    '/home/me/.config/Claude/claude_desktop_config.json',
  );
  assert.strictEqual(
    claudeDesktopConfigPath({ platform: 'linux', env: { XDG_CONFIG_HOME: '' }, homedir: '/home/me' }),
    '/home/me/.config/Claude/claude_desktop_config.json',
  );
  // The XDG spec says a relative value is ignored.
  assert.strictEqual(
    claudeDesktopConfigPath({ platform: 'linux', env: { XDG_CONFIG_HOME: 'relative/conf' }, homedir: '/home/me' }),
    '/home/me/.config/Claude/claude_desktop_config.json',
  );
  assert.strictEqual(
    claudeDesktopConfigPath({ platform: 'linux', env: {}, homedir: () => '/home/fn' }),
    '/home/fn/.config/Claude/claude_desktop_config.json',
  );
});

test('config path on macOS is under Application Support, whatever XDG says', () => {
  assert.strictEqual(
    claudeDesktopConfigPath({ platform: 'darwin', env: { XDG_CONFIG_HOME: '/xdg' }, homedir: '/Users/me' }),
    '/Users/me/Library/Application Support/Claude/claude_desktop_config.json',
  );
});

test('config path on Windows is under %APPDATA%', () => {
  assert.strictEqual(
    claudeDesktopConfigPath({ platform: 'win32', env: { APPDATA: 'C:\\Users\\me\\AppData\\Roaming' }, homedir: 'C:\\Users\\me' }),
    'C:\\Users\\me\\AppData\\Roaming\\Claude\\claude_desktop_config.json',
  );
  // Windows environment names are not case sensitive.
  assert.strictEqual(
    claudeDesktopConfigPath({ platform: 'win32', env: { AppData: 'D:\\Roam' }, homedir: 'C:\\Users\\me' }),
    'D:\\Roam\\Claude\\claude_desktop_config.json',
  );
  // No APPDATA: the standard location under the profile.
  assert.strictEqual(
    claudeDesktopConfigPath({ platform: 'win32', env: {}, homedir: 'C:\\Users\\me' }),
    'C:\\Users\\me\\AppData\\Roaming\\Claude\\claude_desktop_config.json',
  );
});

/**
 * A fake of the fs calls the Windows lookup makes (statSync, readdirSync),
 * over a list of Windows paths: names ending in "\" are folders.
 */
function fakeWinFs(paths) {
  const norm = (p) => p.replace(/\\+$/, '');
  const entries = new Map(paths.map((p) => [norm(p), p.endsWith('\\') ? 'dir' : 'file']));
  // Every parent of a listed path is a folder too.
  for (const p of paths) {
    const parts = norm(p).split('\\');
    for (let i = 1; i < parts.length; i++) entries.set(parts.slice(0, i).join('\\'), 'dir');
  }
  const missing = (p) => Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' });
  return {
    statSync(p) {
      const kind = entries.get(norm(p));
      if (!kind) throw missing(p);
      return { isFile: () => kind === 'file', isDirectory: () => kind === 'dir' };
    },
    readdirSync(p) {
      if (entries.get(norm(p)) !== 'dir') throw missing(p);
      const prefix = `${norm(p)}\\`;
      const names = new Set();
      for (const key of entries.keys()) {
        if (key.startsWith(prefix)) names.add(key.slice(prefix.length).split('\\')[0]);
      }
      return [...names];
    },
  };
}

test('config path on Windows finds the Microsoft Store build\'s own copy', () => {
  const env = { APPDATA: 'C:\\Users\\me\\AppData\\Roaming', LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local' };
  const pkg = 'C:\\Users\\me\\AppData\\Local\\Packages\\Claude_pzs8sxrjxfjjc';
  const packaged = `${pkg}\\LocalCache\\Roaming\\Claude\\claude_desktop_config.json`;
  const roaming = 'C:\\Users\\me\\AppData\\Roaming\\Claude\\claude_desktop_config.json';
  const at = (paths, extra = {}) => claudeDesktopConfigPath({ platform: 'win32', env: { ...env, ...extra }, homedir: 'C:\\Users\\me', fs: fakeWinFs(paths) });

  // No Store build: the usual file, existing or not.
  assert.strictEqual(at([]), roaming);
  assert.strictEqual(at([roaming]), roaming);
  // The Store build's copy is the one it reads, even when the usual file exists.
  assert.strictEqual(at([packaged]), packaged);
  assert.strictEqual(at([packaged, roaming]), packaged);
  // Its folder without a config file: the usual file when that exists (the
  // app sees it and changes it in place), else a new file in its folder.
  assert.strictEqual(at([`${pkg}\\LocalCache\\Roaming\\Claude\\`, roaming]), roaming);
  assert.strictEqual(at([`${pkg}\\LocalCache\\Roaming\\Claude\\`]), packaged);
  // Installed but never started: nothing of its own yet, so the usual file.
  assert.strictEqual(at([`${pkg}\\`]), roaming);
  // Other packages and look-alike names are not Claude Desktop.
  assert.strictEqual(at([
    'C:\\Users\\me\\AppData\\Local\\Packages\\ClaudeHelper_abc\\LocalCache\\Roaming\\Claude\\claude_desktop_config.json',
    'C:\\Users\\me\\AppData\\Local\\Packages\\Claude_x.y\\LocalCache\\Roaming\\Claude\\claude_desktop_config.json',
    'C:\\Users\\me\\AppData\\Local\\Packages\\Microsoft.Claude_1\\LocalCache\\Roaming\\Claude\\claude_desktop_config.json',
  ]), roaming);
  // Two Claude_* packages: the one with a config file, else the first by name.
  const other = 'C:\\Users\\me\\AppData\\Local\\Packages\\Claude_aaaaaaaaaaaaa';
  assert.strictEqual(at([`${other}\\LocalCache\\Roaming\\Claude\\`, packaged]), packaged);
  assert.strictEqual(
    at([`${other}\\LocalCache\\Roaming\\Claude\\`, `${pkg}\\LocalCache\\Roaming\\Claude\\`]),
    `${other}\\LocalCache\\Roaming\\Claude\\claude_desktop_config.json`,
  );
  // No LOCALAPPDATA: the standard place under the profile; a relative one is ignored.
  assert.strictEqual(at([packaged], { LOCALAPPDATA: '' }), packaged);
  assert.strictEqual(at([packaged], { LOCALAPPDATA: 'relative\\Local' }), packaged);
  // Environment names are not case sensitive.
  assert.strictEqual(
    claudeDesktopConfigPath({ platform: 'win32', env: { appdata: env.APPDATA, LocalAppData: env.LOCALAPPDATA }, homedir: 'C:\\Users\\me', fs: fakeWinFs([packaged]) }),
    packaged,
  );
  // A folder that can't be listed is treated as missing.
  const unreadable = { statSync: () => { throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); }, readdirSync: () => { throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); } };
  assert.strictEqual(claudeDesktopConfigPath({ platform: 'win32', env, homedir: 'C:\\Users\\me', fs: unreadable }), roaming);
});

test('config path without a home folder throws instead of going relative', () => {
  assert.throws(() => claudeDesktopConfigPath({ platform: 'linux', env: {}, homedir: '' }), /home folder/);
});

test('config path defaults come from this process', () => {
  const p = claudeDesktopConfigPath();
  assert.ok(path.isAbsolute(p));
  assert.ok(p.endsWith('claude_desktop_config.json'));
});

// ---------------------------------------------------------------- status

test('status of a missing file', () => {
  const { configPath } = fresh();
  assert.deepStrictEqual(desktopStatus({ configPath }), {
    path: configPath, exists: false, installed: false, entry: null, error: '',
  });
});

test('status with and without the biclutch entry', () => {
  const { configPath } = fresh();
  writeConfig(configPath, JSON.stringify(OTHER));
  assert.deepStrictEqual(desktopStatus({ configPath }), {
    path: configPath, exists: true, installed: false, entry: null, error: '',
  });
  const entry = { command: COMMAND, args: ARGS };
  writeConfig(configPath, JSON.stringify({ ...OTHER, mcpServers: { ...OTHER.mcpServers, biclutch: entry } }));
  assert.deepStrictEqual(desktopStatus({ configPath }), {
    path: configPath, exists: true, installed: true, entry, error: '',
  });
});

test('status of an invalid file reports the error instead of throwing', () => {
  const { configPath } = fresh();
  writeConfig(configPath, '{ "mcpServers": { ');
  assert.deepStrictEqual(desktopStatus({ configPath }), {
    path: configPath, exists: true, installed: false, entry: null, error: INVALID_JSON,
  });
  writeConfig(configPath, '{ "mcpServers": [] }');
  assert.strictEqual(desktopStatus({ configPath }).error, SERVERS_NOT_OBJECT);
  writeConfig(configPath, '');
  assert.strictEqual(desktopStatus({ configPath }).error, INVALID_JSON);
});

// ---------------------------------------------------------------- install

test('install creates the folder and a private file when there is none', () => {
  const { configPath } = fresh();
  const result = installDesktopEntry({ configPath, command: COMMAND, args: ARGS });
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(configPath, 'utf8')), {
    mcpServers: { biclutch: { command: COMMAND, args: ARGS } },
  });
  assert.strictEqual(result.installed, true);
  assert.deepStrictEqual(result.entry, { command: COMMAND, args: ARGS });
  assert.strictEqual(result.backup, '');
  assert.ok(!fs.existsSync(`${configPath}.bak`));
  assert.deepStrictEqual(leftovers(configPath), []);
  if (POSIX) assert.strictEqual(modeOf(configPath), 0o600);
});

test('install keeps every other key and server, backs up the original and keeps its mode', () => {
  const { configPath } = fresh();
  const original = `${JSON.stringify(OTHER, null, 4)}\n`;
  writeConfig(configPath, original, 0o640);
  const result = installDesktopEntry({ configPath, command: COMMAND, args: ARGS });

  const after = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  assert.deepStrictEqual(after, {
    ...OTHER,
    mcpServers: { ...OTHER.mcpServers, biclutch: { command: COMMAND, args: ARGS } },
  });
  // Key order is kept, the new server goes last.
  assert.deepStrictEqual(Object.keys(after), Object.keys(OTHER));
  assert.deepStrictEqual(Object.keys(after.mcpServers), ['filesystem', 'github', 'biclutch']);

  assert.strictEqual(result.backup, `${configPath}.bak`);
  assert.strictEqual(fs.readFileSync(`${configPath}.bak`, 'utf8'), original);
  if (POSIX) {
    assert.strictEqual(modeOf(configPath), 0o640);
    assert.strictEqual(modeOf(`${configPath}.bak`), 0o640);
  }
  assert.deepStrictEqual(leftovers(configPath), []);
});

test('install adds mcpServers when the file has none', () => {
  const { configPath } = fresh();
  writeConfig(configPath, '{"globalShortcut":"Alt+Space"}');
  installDesktopEntry({ configPath, command: COMMAND, args: ARGS });
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(configPath, 'utf8')), {
    globalShortcut: 'Alt+Space',
    mcpServers: { biclutch: { command: COMMAND, args: ARGS } },
  });
});

test('install replaces an older biclutch entry with exactly { command, args }', () => {
  const { configPath } = fresh();
  writeConfig(configPath, JSON.stringify({ mcpServers: { biclutch: { command: '/old/path', args: [], env: { X: '1' } }, other: { command: 'x' } } }));
  installDesktopEntry({ configPath, command: COMMAND, args: ['/app', '--mcp-stdio'] });
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(configPath, 'utf8')).mcpServers, {
    biclutch: { command: COMMAND, args: ['/app', '--mcp-stdio'] },
    other: { command: 'x' },
  });
});

test('install of an identical entry leaves the file alone', () => {
  const { configPath } = fresh();
  const text = JSON.stringify({ mcpServers: { biclutch: { args: ARGS, command: COMMAND } } });
  writeConfig(configPath, text);
  const result = installDesktopEntry({ configPath, command: COMMAND, args: ARGS });
  assert.strictEqual(result.backup, '');
  assert.strictEqual(result.installed, true);
  assert.strictEqual(fs.readFileSync(configPath, 'utf8'), text);
  assert.ok(!fs.existsSync(`${configPath}.bak`));
});

test('install never overwrites an invalid file', () => {
  const { configPath } = fresh();
  // An empty file is not valid JSON either.
  for (const text of ['{ "mcpServers": { "a": 1, }', '[1, 2]', 'null', '"text"', '', '  \n', '\uFEFF']) {
    writeConfig(configPath, text);
    assert.throws(() => installDesktopEntry({ configPath, command: COMMAND, args: ARGS }), { message: INVALID_JSON });
    assert.strictEqual(fs.readFileSync(configPath, 'utf8'), text);
    assert.ok(!fs.existsSync(`${configPath}.bak`));
  }
  writeConfig(configPath, '{ "mcpServers": "nope" }');
  assert.throws(() => installDesktopEntry({ configPath, command: COMMAND, args: ARGS }), { message: SERVERS_NOT_OBJECT });
  assert.strictEqual(fs.readFileSync(configPath, 'utf8'), '{ "mcpServers": "nope" }');
  assert.deepStrictEqual(leftovers(configPath), []);
});

test('install reads a file that starts with a byte order mark and keeps the mark', () => {
  const { configPath } = fresh();
  writeConfig(configPath, `\uFEFF${JSON.stringify({ mcpServers: { a: { command: 'a' } } })}`);
  installDesktopEntry({ configPath, command: COMMAND, args: ARGS });
  const text = fs.readFileSync(configPath, 'utf8');
  assert.strictEqual(text.charCodeAt(0), 0xfeff);
  assert.deepStrictEqual(Object.keys(JSON.parse(text.slice(1)).mcpServers), ['a', 'biclutch']);
});

test('install changes only the biclutch entry and leaves every other byte as it was', () => {
  const ENTRY = { command: '/opt/b', args: ['--mcp-stdio'] };
  const compact = JSON.stringify(ENTRY);
  const pretty = (indent, unit = '  ', eol = '\n') => JSON.stringify(ENTRY, null, unit).replace(/\n/g, `${eol}${indent}`);
  const cases = [
    // [before, after]
    // Big integers keep their digits; JSON.parse + JSON.stringify would change them.
    [
      '{\n  "preferences": {\n    "installId": 12345678901234567890,\n    "ratio": 1.50\n  },\n  "mcpServers": {\n    "a": {\n      "command": "a"\n    }\n  }\n}\n',
      `{\n  "preferences": {\n    "installId": 12345678901234567890,\n    "ratio": 1.50\n  },\n  "mcpServers": {\n    "a": {\n      "command": "a"\n    },\n    "biclutch": ${pretty('    ')}\n  }\n}\n`,
    ],
    // One line stays one line, separators copied from the members before.
    [
      '{"preferences":{"installId":12345678901234567890},"mcpServers":{"a":{"command":"a"}, "b":{}}}',
      `{"preferences":{"installId":12345678901234567890},"mcpServers":{"a":{"command":"a"}, "b":{}, "biclutch":${compact}}}`,
    ],
    // An older entry: only its value is replaced, tabs kept.
    [
      '{\n\t"x": 1e3,\n\t"mcpServers": {\n\t\t"biclutch": {\n\t\t\t"command": "/old"\n\t\t},\n\t\t"z": {}\n\t}\n}\n',
      `{\n\t"x": 1e3,\n\t"mcpServers": {\n\t\t"biclutch": ${pretty('\t\t', '\t')},\n\t\t"z": {}\n\t}\n}\n`,
    ],
    // No mcpServers yet: added last, with this file's four-space indent.
    [
      '{\n    "globalShortcut": "Alt+Space"\n}\n',
      `{\n    "globalShortcut": "Alt+Space",\n    "mcpServers": {\n        "biclutch": ${pretty('        ', '    ')}\n    }\n}\n`,
    ],
    [
      '{"globalShortcut": "Alt+Space"}',
      `{"globalShortcut": "Alt+Space", "mcpServers": {"biclutch":${compact}}}`,
    ],
    // Windows line endings stay Windows line endings.
    [
      '{\r\n  "globalShortcut": "",\r\n  "mcpServers": {\r\n    "a": {}\r\n  }\r\n}\r\n',
      `{\r\n  "globalShortcut": "",\r\n  "mcpServers": {\r\n    "a": {},\r\n    "biclutch": ${pretty('    ', '  ', '\r\n')}\r\n  }\r\n}\r\n`,
    ],
    // Empty and null mcpServers, and an empty file object.
    [
      '{\n  "mcpServers": {},\n  "x": 1\n}\n',
      `{\n  "mcpServers": {\n    "biclutch": ${pretty('    ')}\n  },\n  "x": 1\n}\n`,
    ],
    [
      '{"mcpServers": null, "y": 2}',
      `{"mcpServers": {"biclutch":${compact}}, "y": 2}`,
    ],
    [
      '{}\n',
      `{\n  "mcpServers": {\n    "biclutch": ${pretty('    ')}\n  }\n}\n`,
    ],
    // Duplicate keys: the last of each is the one that counts and the one edited.
    [
      '{"mcpServers":{"biclutch":{"command":"old"},"a":{}},"x":1,"mcpServers":{"biclutch":{"command":"older"},"q":1}}',
      `{"mcpServers":{"biclutch":{"command":"old"},"a":{}},"x":1,"mcpServers":{"biclutch":${compact},"q":1}}`,
    ],
  ];
  for (const [before, expected] of cases) {
    const { configPath } = fresh();
    writeConfig(configPath, before, 0o644);
    const result = installDesktopEntry({ configPath, command: ENTRY.command, args: ENTRY.args });
    assert.strictEqual(fs.readFileSync(configPath, 'utf8'), expected);
    assert.strictEqual(result.installed, true);
    assert.deepStrictEqual(result.entry, ENTRY);
    assert.strictEqual(result.backup, `${configPath}.bak`);
    assert.strictEqual(fs.readFileSync(`${configPath}.bak`, 'utf8'), before);
    if (POSIX) assert.strictEqual(modeOf(configPath), 0o644);
    assert.deepStrictEqual(leftovers(configPath), []);
  }
});

test('install writes through a symlinked config and keeps the link', { skip: !POSIX }, () => {
  const { dir, configPath } = fresh();
  const real = path.join(dir, 'dotfiles', 'claude.json');
  writeConfig(real, JSON.stringify(OTHER), 0o600);
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.symlinkSync(real, configPath);
  const result = installDesktopEntry({ configPath, command: COMMAND, args: ARGS });
  assert.ok(fs.lstatSync(configPath).isSymbolicLink());
  assert.ok(JSON.parse(fs.readFileSync(real, 'utf8')).mcpServers.biclutch);
  // The backup sits next to the file the link points to, behind the same folder.
  assert.strictEqual(result.backup, `${real}.bak`);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(`${real}.bak`, 'utf8')), OTHER);
  assert.ok(!fs.existsSync(`${configPath}.bak`));
  assert.strictEqual(modeOf(real), 0o600);
  assert.strictEqual(modeOf(`${real}.bak`), 0o600);
});

test('a config file that is a link to a missing file is never replaced', { skip: !POSIX }, () => {
  const { dir, configPath } = fresh();
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  const target = path.join(dir, 'dotfiles', 'claude.json');
  fs.symlinkSync(target, configPath);
  const message = "Claude Desktop's config file is a link to a file that doesn't exist; fix or remove the link first.";
  const st = desktopStatus({ configPath });
  assert.strictEqual(st.error, message);
  assert.strictEqual(st.installed, false);
  assert.throws(() => installDesktopEntry({ configPath, command: COMMAND, args: ARGS }), { message });
  assert.throws(() => removeDesktopEntry({ configPath }), { message });
  // The link is still a link, and nothing was created anywhere.
  assert.ok(fs.lstatSync(configPath).isSymbolicLink());
  assert.strictEqual(fs.readlinkSync(configPath), target);
  assert.ok(!fs.existsSync(target));
  assert.ok(!fs.existsSync(`${configPath}.bak`));
  assert.deepStrictEqual(leftovers(configPath), []);
  // Other apps' files get the same answer, under their own name.
  assert.throws(() => setJsonEntry({ configPath, entry: { command: COMMAND }, label: 'Cursor', jsonc: true }), /^Error: Cursor's config file is a link/);
  // A link that loops can't be read, so it is not written either.
  fs.unlinkSync(configPath);
  fs.symlinkSync(configPath, configPath);
  assert.throws(() => installDesktopEntry({ configPath, command: COMMAND, args: ARGS }), { code: 'ELOOP' });
  assert.match(desktopStatus({ configPath }).error, /^Couldn't read Claude Desktop's config file/);
  assert.ok(fs.lstatSync(configPath).isSymbolicLink());
});

test('a config folder that is a link to a missing folder gets a plain message', { skip: !POSIX }, () => {
  const { dir, configPath } = fresh();
  fs.symlinkSync(path.join(dir, 'gone'), path.dirname(configPath));
  const message = "Claude Desktop's config folder is a link to a folder that doesn't exist; fix or remove the link first.";
  assert.strictEqual(desktopStatus({ configPath }).error, message);
  assert.throws(() => installDesktopEntry({ configPath, command: COMMAND, args: ARGS }), { message });
  assert.ok(fs.lstatSync(path.dirname(configPath)).isSymbolicLink());
  assert.ok(!fs.existsSync(path.join(dir, 'gone')));
});

test('status says when the entry runs another command, and install updates it', () => {
  const { configPath } = fresh();
  // Without a command the result is as before: no stale field.
  assert.ok(!('stale' in desktopStatus({ configPath })));
  assert.strictEqual(desktopStatus({ configPath, command: COMMAND, args: ARGS }).stale, false);
  const old = { command: '/tmp/.mount_BiclutXYZ/biclutch', args: ['--mcp-stdio'] };
  writeConfig(configPath, JSON.stringify({ mcpServers: { ...OTHER.mcpServers, biclutch: old } }));
  const st = desktopStatus({ configPath, command: COMMAND, args: ARGS });
  assert.strictEqual(st.installed, true);
  assert.strictEqual(st.stale, true);
  assert.deepStrictEqual(st.entry, old);
  assert.ok(!('stale' in desktopStatus({ configPath })));
  // Same command, other arguments: stale too.
  assert.strictEqual(desktopStatus({ configPath, command: old.command, args: [] }).stale, true);
  assert.strictEqual(desktopStatus({ configPath, command: old.command, args: ['--mcp-stdio'] }).stale, false);
  installDesktopEntry({ configPath, command: COMMAND, args: ARGS });
  const now = desktopStatus({ configPath, command: COMMAND, args: ARGS });
  assert.strictEqual(now.stale, false);
  assert.deepStrictEqual(now.entry, { command: COMMAND, args: ARGS });
  // The other servers were kept.
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(configPath, 'utf8')).mcpServers.github, OTHER.mcpServers.github);
});

test('install checks its arguments', () => {
  const { configPath } = fresh();
  assert.throws(() => installDesktopEntry({ configPath, command: '', args: [] }), TypeError);
  assert.throws(() => installDesktopEntry({ configPath, command: COMMAND, args: '--mcp-stdio' }), TypeError);
  assert.throws(() => installDesktopEntry({ configPath, command: COMMAND, args: [1] }), TypeError);
  assert.throws(() => installDesktopEntry({ command: COMMAND, args: [] }), TypeError);
  assert.ok(!fs.existsSync(configPath));
});

// ---------------------------------------------------------------- remove

test('remove cuts only the biclutch entry and leaves every other byte as it was', () => {
  const entry = '"biclutch": {\n      "command": "/opt/b",\n      "args": ["--mcp-stdio"]\n    }';
  const cases = [
    // [before, after]: first, middle, last of several, and the only server.
    [
      `{\n    "mcpServers": {\n    ${entry},\n    "a": { "command": "a" },\n    "z": {"command":"z"}\n  },\n  "x": 1.50\n}\n`,
      '{\n    "mcpServers": {\n    "a": { "command": "a" },\n    "z": {"command":"z"}\n  },\n  "x": 1.50\n}\n',
    ],
    [
      `{"mcpServers":{"a":{"command":"a"},\n    ${entry} ,\n "z":{"command":"z"}}, "big": 12345678901234567890}`,
      '{"mcpServers":{"a":{"command":"a"},\n    "z":{"command":"z"}}, "big": 12345678901234567890}',
    ],
    [
      `{\n\t"keep": "\\"biclutch\\": {}",\n\t"mcpServers": {\n\t\t"a": {"command": "a"},\n\t\t${entry}\n\t}\n}`,
      '{\n\t"keep": "\\"biclutch\\": {}",\n\t"mcpServers": {\n\t\t"a": {"command": "a"}\n\t}\n}',
    ],
    [
      `{\n  "mcpServers": {\n    ${entry}\n  },\n  "globalShortcut": ""\n}\n`,
      '{\n  "mcpServers": {},\n  "globalShortcut": ""\n}\n',
    ],
  ];
  for (const [before, expected] of cases) {
    const { configPath } = fresh();
    writeConfig(configPath, before, 0o644);
    const result = removeDesktopEntry({ configPath });
    assert.strictEqual(fs.readFileSync(configPath, 'utf8'), expected);
    assert.strictEqual(result.installed, false);
    assert.strictEqual(result.backup, `${configPath}.bak`);
    assert.strictEqual(fs.readFileSync(`${configPath}.bak`, 'utf8'), before);
    if (POSIX) assert.strictEqual(modeOf(configPath), 0o644);
    assert.deepStrictEqual(leftovers(configPath), []);
  }
});

test('remove keeps a byte order mark', () => {
  const { configPath } = fresh();
  writeConfig(configPath, '\uFEFF{"mcpServers":{"biclutch":{"command":"b"},"a":{}}}');
  removeDesktopEntry({ configPath });
  assert.strictEqual(fs.readFileSync(configPath, 'utf8'), '\uFEFF{"mcpServers":{"a":{}}}');
});

test('remove with duplicate keys falls back to rewriting the parsed config', () => {
  const { configPath } = fresh();
  writeConfig(configPath, '{"mcpServers":{"biclutch":{"command":"old"},"a":{},"biclutch":{"command":"b"}}}');
  removeDesktopEntry({ configPath });
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(configPath, 'utf8')), { mcpServers: { a: {} } });
});

test('remove when biclutch is not installed changes nothing', () => {
  const { configPath } = fresh();
  assert.strictEqual(removeDesktopEntry({ configPath }).exists, false);
  assert.ok(!fs.existsSync(configPath), 'no file is created');
  assert.ok(!fs.existsSync(path.dirname(configPath)), 'no folder is created');

  const text = `${JSON.stringify(OTHER, null, 2)}\n`;
  writeConfig(configPath, text);
  const result = removeDesktopEntry({ configPath });
  assert.strictEqual(result.backup, '');
  assert.strictEqual(fs.readFileSync(configPath, 'utf8'), text);
  assert.ok(!fs.existsSync(`${configPath}.bak`));
});

test('remove never overwrites an invalid file', () => {
  const { configPath } = fresh();
  writeConfig(configPath, '{ "mcpServers": { "biclutch": {} ');
  assert.throws(() => removeDesktopEntry({ configPath }), { message: INVALID_JSON });
  assert.strictEqual(fs.readFileSync(configPath, 'utf8'), '{ "mcpServers": { "biclutch": {} ');
  assert.ok(!fs.existsSync(`${configPath}.bak`));
});

test('install then remove round-trips the other content', () => {
  const { configPath } = fresh();
  writeConfig(configPath, JSON.stringify(OTHER));
  installDesktopEntry({ configPath, command: COMMAND, args: ARGS });
  assert.strictEqual(desktopStatus({ configPath }).installed, true);
  removeDesktopEntry({ configPath });
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(configPath, 'utf8')), OTHER);
  assert.strictEqual(desktopStatus({ configPath }).installed, false);
});

// ---------------------------------------------------------------- other apps' files (JSON with comments)

test('the shared editor works on any top-level object and keeps comments and trailing commas', () => {
  const opts = { label: 'Zed', container: 'context_servers', jsonc: true };
  const ENTRY = { command: '/opt/b', args: ['--mcp-stdio'] };
  const block = (indent) => JSON.stringify(ENTRY, null, 2).replace(/\n/g, `\n${indent}`);
  const cases = [
    // [before, after set]; removing again gives back `before` exactly.
    [
      '{\n  "context_servers": {\n    // "old": { "command": "x" }\n  }\n}\n',
      `{\n  "context_servers": {\n    // "old": { "command": "x" }\n    "biclutch": ${block('    ')}\n  }\n}\n`,
    ],
    [
      '{\n  "context_servers": {\n    "other": { "command": "x" }, // other one\n  },\n  /* block */ "b": [1,2,],\n}\n',
      `{\n  "context_servers": {\n    "other": { "command": "x" }, // other one\n    "biclutch": ${block('    ')},\n  },\n  /* block */ "b": [1,2,],\n}\n`,
    ],
    [
      '{\n  "context_servers": {\n    "other": { "command": "x" } // other one\n  }\n}\n',
      `{\n  "context_servers": {\n    "other": { "command": "x" }, // other one\n    "biclutch": ${block('    ')}\n  }\n}\n`,
    ],
    [
      '{\n  "context_servers": {\n    "a": {},\n    // the next one\n    "z": {"command": "z"}\n  }\n}\n',
      `{\n  "context_servers": {\n    "a": {},\n    // the next one\n    "z": {"command": "z"},\n    "biclutch": ${block('    ')}\n  }\n}\n`,
    ],
    [
      '{"a": "http://x//y", /* c */ "context_servers": {"q": 1}}',
      `{"a": "http://x//y", /* c */ "context_servers": {"q": 1, "biclutch": ${JSON.stringify(ENTRY)}}}`,
    ],
  ];
  for (const [before, expected] of cases) {
    const { configPath } = fresh();
    writeConfig(configPath, before);
    const result = setJsonEntry({ configPath, entry: ENTRY, ...opts });
    assert.strictEqual(fs.readFileSync(configPath, 'utf8'), expected);
    assert.strictEqual(result.changed, true);
    assert.deepStrictEqual(result.entry, ENTRY);
    assert.strictEqual(fs.readFileSync(`${configPath}.bak`, 'utf8'), before);
    assert.strictEqual(removeJsonEntry({ configPath, ...opts }).installed, false);
    assert.strictEqual(fs.readFileSync(configPath, 'utf8'), before);
  }
});

test('removing an entry keeps the comments around it', () => {
  const opts = { label: 'VS Code', container: 'servers', jsonc: true };
  const cases = [
    [
      '{\n  "servers": {\n    "a": 1, // note on a\n    "biclutch": { "command": "b" }\n  }\n}\n',
      '{\n  "servers": {\n    "a": 1 // note on a\n  }\n}\n',
    ],
    [
      '{\n  "servers": {\n    "biclutch": { "command": "b" }, // ours\n    // about z\n    "z": 2\n  }\n}\n',
      '{\n  "servers": {\n    // about z\n    "z": 2\n  }\n}\n',
    ],
    [
      '{\n  "servers": {\n    // only comments stay\n    "biclutch": { "command": "b" }\n  }\n}\n',
      '{\n  "servers": {\n    // only comments stay\n  }\n}\n',
    ],
  ];
  for (const [before, expected] of cases) {
    const { configPath } = fresh();
    writeConfig(configPath, before);
    removeJsonEntry({ configPath, ...opts });
    assert.strictEqual(fs.readFileSync(configPath, 'utf8'), expected);
  }
});

test('JSON with comments is refused in strict mode, and an edit that would lose comments is refused', () => {
  const { configPath } = fresh();
  writeConfig(configPath, '{ // c\n "mcpServers": {} }');
  assert.strictEqual(jsonEntryStatus({ configPath }).error, INVALID_JSON);
  assert.strictEqual(jsonEntryStatus({ configPath, jsonc: true }).error, '');
  // Duplicate keys make the byte-preserving edit fail its check; with
  // comments the file is left alone rather than rewritten without them.
  const dup = '{ // keep me\n "servers": {"biclutch": {"command": "old"}, "a": {}, "biclutch": {"command": "b"}} }';
  writeConfig(configPath, dup);
  assert.throws(() => removeJsonEntry({ configPath, label: 'VS Code', container: 'servers', jsonc: true }), /without losing its comments/);
  assert.strictEqual(fs.readFileSync(configPath, 'utf8'), dup);
  // An empty file is `{}` only where the app reads it so.
  writeConfig(configPath, '');
  assert.strictEqual(jsonEntryStatus({ configPath, jsonc: true }).error, INVALID_JSON);
  assert.strictEqual(jsonEntryStatus({ configPath, jsonc: true, allowEmpty: true }).error, '');
});
