'use strict';

// The connect hub's app registry (src/main/agent/clients.js), against a
// temporary home folder and fake programs that record their arguments. PATH
// holds only the fake programs' folder, so no real app is ever run or
// changed.

const { test, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const {
  createClients, CLIENT_IDS, SNAP_MESSAGE, parseToml, setTomlEntry, removeTomlEntry, findProgram,
} = require('../src/main/agent/clients');

const TMP_ROOT = path.join(__dirname, '..', '.tmp');
fs.mkdirSync(TMP_ROOT, { recursive: true });
const root = fs.mkdtempSync(path.join(TMP_ROOT, 'biclutch-clients-'));
let counter = 0;

after(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

const POSIX = process.platform !== 'win32';
// The sandbox is a Linux home folder on the real disk, with shell scripts
// standing in for the apps' programs, so those tests need a POSIX host. The
// Windows paths are covered by the tests that pass platform: 'win32'.
const sandboxTest = POSIX ? test : test.skip;
const CMD = { command: '/opt/Biclutch/biclutch', args: ['--mcp-stdio', '--ozone-platform=headless'] };
const OLD_CMD = { command: '/old/Biclutch/biclutch', args: ['--mcp-stdio'] };
const TOKEN = 'f'.repeat(64);

// ---------------------------------------------------------------- fake programs

// Each fake records its arguments as one JSON line in $FAKE_LOG, then does
// what the real program does to its config file (or fails, with FAKE_FAIL).
// With FAKE_SLOW set to its name, a fake also logs when it starts and ends,
// and waits FAKE_SLOW_MS before changing the file.
const FAKE_COMMON = `
const fs = require('fs');
const path = require('path');
const argv = process.argv.slice(2);
const slow = process.env.FAKE_SLOW === path.basename(process.argv[1]);
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify(slow ? { bin: path.basename(process.argv[1]), argv, at: 'start' } : { bin: path.basename(process.argv[1]), argv }) + '\\n');
if (slow) {
  process.on('exit', () => fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ bin: path.basename(process.argv[1]), at: 'end' }) + '\\n'));
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(process.env.FAKE_SLOW_MS) || 300);
}
if (process.env.FAKE_FAIL === path.basename(process.argv[1])) { process.stderr.write('Error: something broke\\n'); process.exit(3); }
if (process.env.FAKE_SLEEP === path.basename(process.argv[1])) { setTimeout(() => {}, 60000); return; }
const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { if (e.code === 'ENOENT') return {}; throw e; } };
const writeJson = (f, d, indent) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(d, null, indent || 2)); };
`;

const FAKES = {
  claude: `
const file = path.join(process.env.CLAUDE_CONFIG_DIR || process.env.HOME, '.claude.json');
const d = readJson(file);
d.mcpServers = d.mcpServers || {};
if (argv[0] === 'mcp' && argv[1] === 'add') {
  const name = argv[4];
  const rest = argv.slice(argv.indexOf('--') + 1);
  if (d.mcpServers[name]) { process.stderr.write('MCP server ' + name + ' already exists in user config\\n'); process.exit(1); }
  d.mcpServers[name] = { type: 'stdio', command: rest[0], args: rest.slice(1), env: {} };
  writeJson(file, d);
} else if (argv[0] === 'mcp' && argv[1] === 'remove') {
  const name = argv[4];
  if (!d.mcpServers[name]) { process.stderr.write('No MCP server named "' + name + '" in user scope\\n'); process.exit(1); }
  delete d.mcpServers[name];
  writeJson(file, d);
}`,
  codex: `
const file = path.join(process.env.CODEX_HOME || path.join(process.env.HOME, '.codex'), 'config.toml');
let text = '';
try { text = fs.readFileSync(file, 'utf8'); } catch {}
const name = argv[2];
const drop = (t) => t.replace(new RegExp('\\\\[mcp_servers\\\\.' + name + '\\\\][\\\\s\\\\S]*?(?=\\\\n\\\\[|$)'), '');
if (argv[1] === 'add') {
  const rest = argv.slice(argv.indexOf('--') + 1);
  text = drop(text) + '\\n[mcp_servers.' + name + ']\\ncommand = ' + JSON.stringify(rest[0]) + '\\nargs = ' + JSON.stringify(rest.slice(1)) + '\\n';
} else if (argv[1] === 'remove') {
  text = drop(text);
}
fs.mkdirSync(path.dirname(file), { recursive: true });
fs.writeFileSync(file, text);`,
  gemini: `
const file = path.join(process.env.HOME, '.gemini', 'settings.json');
const d = readJson(file);
d.mcpServers = d.mcpServers || {};
if (argv[1] === 'add') {
  const dash = argv.indexOf('--');
  const pos = argv.slice(0, dash).filter((a, i, all) => !a.startsWith('-') && all[i - 1] !== '--scope');
  const [, , name, command] = pos;
  d.mcpServers[name] = { command, args: argv.slice(dash + 1) };
} else if (argv[1] === 'remove') {
  delete d.mcpServers[argv[argv.length - 1]];
}
writeJson(file, d);`,
  code: `
const file = path.join(process.env.XDG_CONFIG_HOME || path.join(process.env.HOME, '.config'), 'Code', 'User', 'mcp.json');
if (argv[0] === '--add-mcp') {
  const def = JSON.parse(argv[1]);
  const d = readJson(file);
  d.servers = d.servers || {};
  const { name, ...rest } = def;
  d.servers[name] = rest;
  if (!d.inputs) d.inputs = [];
  writeJson(file, d, '\\t');
}`,
  // These apps' programs are never run by Biclutch; they only show the app is installed.
  cursor: '',
  windsurf: '',
  antigravity: '',
  zed: '',
};

/** A fresh home folder, a folder of fake programs (all, or those named) and the argument log. */
function sandbox({ programs = Object.keys(FAKES), extraEnv = {} } = {}) {
  const dir = path.join(root, `case-${++counter}`);
  const home = path.join(dir, 'home');
  const bin = path.join(dir, 'bin');
  const log = path.join(dir, 'argv.log');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(log, '');
  for (const name of programs) {
    const file = path.join(bin, name);
    fs.writeFileSync(file, `#!${process.execPath}\n'use strict';\n${FAKE_COMMON}\n${FAKES[name] || ''}\n`);
    fs.chmodSync(file, 0o755);
  }
  const env = { HOME: home, PATH: bin, FAKE_LOG: log, ...extraEnv };
  const opts = { env, platform: 'linux', homedir: home, stdioCommand: () => CMD, timeoutMs: 20000 };
  return {
    dir, home, bin, log, env, opts,
    registry: (more = {}) => createClients({ ...opts, ...more }),
    calls: () => fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)),
    file: (rel) => path.join(home, rel),
  };
}

function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

const read = (file) => fs.readFileSync(file, 'utf8');
const rowOf = (list, id) => list.find((c) => c.id === id);

/** Every file under `dir`, for the "no token anywhere" check. */
function allFiles(dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...allFiles(p));
    else out.push(p);
  }
  return out;
}

function assertNoSecrets(home) {
  for (const f of allFiles(home)) {
    const text = read(f);
    assert.ok(!text.includes(TOKEN), `token in ${f}`);
    assert.ok(!/Bearer|Authorization|127\.0\.0\.1|\/mcp\b/.test(text), `HTTP endpoint or header in ${f}:\n${text}`);
  }
}

// Where each app's config lives in the sandbox (Linux, no XDG_CONFIG_HOME).
const FILES = {
  'claude-code': '.claude.json',
  'claude-desktop': '.config/Claude/claude_desktop_config.json',
  codex: '.codex/config.toml',
  cursor: '.cursor/mcp.json',
  vscode: '.config/Code/User/mcp.json',
  windsurf: '.codeium/windsurf/mcp_config.json',
  'gemini-cli': '.gemini/settings.json',
  antigravity: '.gemini/antigravity/mcp_config.json',
  zed: '.config/zed/settings.json',
};

// What each app's file gets.
const ENTRY_SHAPE = {
  'claude-code': { type: 'stdio', command: CMD.command, args: CMD.args, env: {} },
  'claude-desktop': { command: CMD.command, args: CMD.args },
  cursor: { type: 'stdio', command: CMD.command, args: CMD.args },
  vscode: { type: 'stdio', command: CMD.command, args: CMD.args },
  windsurf: { command: CMD.command, args: CMD.args },
  'gemini-cli': { command: CMD.command, args: CMD.args },
  antigravity: { command: CMD.command, args: CMD.args },
  zed: { command: CMD.command, args: CMD.args },
};
const CONTAINER = { vscode: 'servers', zed: 'context_servers' };
const containerOf = (id) => CONTAINER[id] || 'mcpServers';

// ---------------------------------------------------------------- registry

sandboxTest('the registry lists the nine apps with the contract fields', () => {
  const sb = sandbox({ programs: [] });
  const list = sb.registry().list();
  assert.deepStrictEqual(list.map((c) => c.id), [
    'claude-code', 'claude-desktop', 'codex', 'cursor', 'vscode', 'windsurf', 'gemini-cli', 'antigravity', 'zed',
  ]);
  assert.deepStrictEqual(CLIENT_IDS, list.map((c) => c.id));
  assert.deepStrictEqual(list.map((c) => c.name), [
    'Claude Code', 'Claude Desktop', 'Codex (CLI and IDE)', 'Cursor', 'VS Code', 'Windsurf', 'Gemini CLI', 'Google Antigravity', 'Zed',
  ]);
  for (const c of list) {
    assert.deepStrictEqual(Object.keys(c).sort(), ['connected', 'detail', 'error', 'id', 'installed', 'method', 'name', 'needsRestart'].sort());
    assert.strictEqual(c.installed, false, c.id);
    assert.strictEqual(c.connected, false, c.id);
    assert.strictEqual(c.method, 'file', c.id);
    assert.strictEqual(c.error, '', c.id);
    assert.strictEqual(c.detail, `~/${FILES[c.id]}`, c.id);
    assert.strictEqual(typeof c.needsRestart, 'boolean');
  }
  // Listing creates nothing.
  assert.deepStrictEqual(fs.readdirSync(sb.home), []);
});

sandboxTest('an app counts as installed when its config folder exists', () => {
  const sb = sandbox({ programs: [] });
  fs.mkdirSync(sb.file('.cursor'));
  fs.mkdirSync(sb.file('.claude'));
  fs.mkdirSync(sb.file('.codex'));
  fs.mkdirSync(sb.file('.codeium/windsurf'), { recursive: true });
  fs.mkdirSync(sb.file('.config/zed'), { recursive: true });
  fs.mkdirSync(sb.file('.config/Code/User'), { recursive: true });
  fs.mkdirSync(sb.file('.config/Claude'), { recursive: true });
  // Antigravity's folder is inside ~/.gemini, which alone does not mean Gemini CLI.
  fs.mkdirSync(sb.file('.gemini/antigravity'), { recursive: true });
  let list = sb.registry().list();
  for (const c of list) assert.strictEqual(c.installed, c.id !== 'gemini-cli', c.id);
  write(sb.file('.gemini/settings.json'), '{}');
  list = sb.registry().list();
  assert.strictEqual(rowOf(list, 'gemini-cli').installed, true);
  assert.ok(list.every((c) => c.method === 'file'));
  assert.deepStrictEqual(sb.calls(), []);
});

sandboxTest('an app counts as installed when its program is on PATH; four connect through it', () => {
  const sb = sandbox();
  const list = sb.registry().list();
  for (const c of list) {
    assert.strictEqual(c.installed, c.id !== 'claude-desktop', c.id);
  }
  const methods = Object.fromEntries(list.map((c) => [c.id, c.method]));
  assert.deepStrictEqual(methods, {
    'claude-code': 'cli', 'claude-desktop': 'file', codex: 'cli', cursor: 'file', vscode: 'cli', windsurf: 'file', 'gemini-cli': 'cli', antigravity: 'file', zed: 'file',
  });
  assert.strictEqual(rowOf(list, 'claude-code').detail, 'claude mcp add --scope user, ~/.claude.json');
  assert.strictEqual(rowOf(list, 'codex').detail, 'codex mcp add, ~/.codex/config.toml');
  assert.strictEqual(rowOf(list, 'gemini-cli').detail, 'gemini mcp add --scope user, ~/.gemini/settings.json');
  assert.strictEqual(rowOf(list, 'vscode').detail, 'code --add-mcp, ~/.config/Code/User/mcp.json');
  // Detection runs nothing.
  assert.deepStrictEqual(sb.calls(), []);
});

sandboxTest('programs are found in PATH folders only when absolute, and never run while looking', () => {
  const sb = sandbox({ programs: ['claude'] });
  const place = { env: { PATH: `relative/bin:${sb.bin}` }, platform: 'linux', home: sb.home, p: path.posix };
  assert.strictEqual(findProgram(place, ['claude']), path.join(sb.bin, 'claude'));
  assert.strictEqual(findProgram({ ...place, env: { PATH: 'relative' } }, ['claude']), '');
  // A file without the execute bit is not a program.
  fs.chmodSync(path.join(sb.bin, 'claude'), 0o644);
  if (POSIX) assert.strictEqual(findProgram(place, ['claude']), '');
  // ~/.local/bin is searched after PATH (a GUI launch may not have it on PATH).
  const local = sb.file('.local/bin');
  fs.mkdirSync(local, { recursive: true });
  fs.copyFileSync(path.join(sb.bin, 'claude'), path.join(local, 'claude'));
  fs.chmodSync(path.join(local, 'claude'), 0o755);
  const reg = createClients({ ...sb.opts, env: { ...sb.env, PATH: '' } });
  assert.strictEqual(rowOf(reg.list(), 'claude-code').method, 'cli');
  assert.deepStrictEqual(sb.calls(), []);
});

// ---------------------------------------------------------------- through the app's own command

sandboxTest('Claude Code: connect and disconnect run `claude mcp`, keep other servers and a backup', async () => {
  const sb = sandbox({ programs: ['claude'] });
  const file = sb.file('.claude.json');
  const original = `${JSON.stringify({ numStartups: 3, mcpServers: { github: { type: 'stdio', command: 'gh', args: [], env: { GH_TOKEN: 'x' } } } }, null, 2)}\n`;
  write(file, original);
  const reg = sb.registry();
  let list = await reg.connect('claude-code');
  assert.deepStrictEqual(sb.calls(), [
    { bin: 'claude', argv: ['mcp', 'add', '--scope', 'user', 'biclutch', '--', CMD.command, ...CMD.args] },
  ]);
  const row = rowOf(list, 'claude-code');
  assert.strictEqual(row.connected, true);
  assert.strictEqual(row.error, '');
  const data = JSON.parse(read(file));
  assert.deepStrictEqual(data.mcpServers.biclutch, ENTRY_SHAPE['claude-code']);
  assert.deepStrictEqual(data.mcpServers.github, { type: 'stdio', command: 'gh', args: [], env: { GH_TOKEN: 'x' } });
  assert.strictEqual(data.numStartups, 3);
  assert.strictEqual(read(`${file}.bak`), original);

  // Connecting again changes nothing and runs nothing.
  await reg.connect('claude-code');
  assert.strictEqual(sb.calls().length, 1);

  list = await reg.disconnect('claude-code');
  assert.deepStrictEqual(sb.calls()[1], { bin: 'claude', argv: ['mcp', 'remove', '--scope', 'user', 'biclutch'] });
  assert.strictEqual(rowOf(list, 'claude-code').connected, false);
  assert.deepStrictEqual(Object.keys(JSON.parse(read(file)).mcpServers), ['github']);
  // Disconnecting again runs nothing.
  await reg.disconnect('claude-code');
  assert.strictEqual(sb.calls().length, 2);
  assertNoSecrets(sb.home);
});

sandboxTest('Claude Code honours CLAUDE_CONFIG_DIR', async () => {
  const sb = sandbox({ programs: ['claude'] });
  const cfgDir = path.join(sb.dir, 'claude-config');
  fs.mkdirSync(cfgDir);
  const reg = createClients({ ...sb.opts, env: { ...sb.env, CLAUDE_CONFIG_DIR: cfgDir } });
  const row = rowOf(reg.list(), 'claude-code');
  assert.strictEqual(row.installed, true);
  assert.ok(row.detail.endsWith(path.join('claude-config', '.claude.json')));
  await reg.connect('claude-code');
  assert.deepStrictEqual(JSON.parse(read(path.join(cfgDir, '.claude.json'))).mcpServers.biclutch, ENTRY_SHAPE['claude-code']);
  assert.ok(!fs.existsSync(sb.file('.claude.json')));
});

sandboxTest('Claude Code: an entry for another copy of Biclutch is reported, and Connect replaces it', async () => {
  const sb = sandbox({ programs: ['claude'] });
  const file = sb.file('.claude.json');
  write(file, JSON.stringify({ mcpServers: { biclutch: { type: 'stdio', command: OLD_CMD.command, args: OLD_CMD.args, env: {} } } }));
  const reg = sb.registry();
  const before = rowOf(reg.list(), 'claude-code');
  assert.strictEqual(before.connected, false);
  assert.match(before.error, /another copy of Biclutch/);
  const list = await reg.connect('claude-code');
  // `claude mcp add` refuses an existing name, so the old entry goes first.
  assert.deepStrictEqual(sb.calls().map((c) => c.argv.slice(0, 2).concat(c.argv[1] === 'add' ? [c.argv[6]] : [])), [
    ['mcp', 'remove'], ['mcp', 'add', CMD.command],
  ]);
  assert.strictEqual(rowOf(list, 'claude-code').connected, true);
  assert.strictEqual(rowOf(list, 'claude-code').error, '');
});

sandboxTest('a config file that is a link to a missing file is reported, and neither the app nor Biclutch writes it', { skip: !POSIX }, async () => {
  const sb = sandbox({ programs: ['codex', 'code'] });
  const targets = {
    codex: [sb.file('.codex/config.toml'), path.join(sb.dir, 'dotfiles', 'config.toml')],
    vscode: [sb.file('.config/Code/User/mcp.json'), path.join(sb.dir, 'dotfiles', 'mcp.json')],
  };
  for (const [link, target] of Object.values(targets)) {
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.symlinkSync(target, link);
  }
  const reg = sb.registry();
  for (const [id, [link, target]] of Object.entries(targets)) {
    const row = rowOf(reg.list(), id);
    assert.strictEqual(row.connected, false, id);
    assert.match(row.error, /config file is a link to a file that doesn't exist; fix or remove the link first\.$/, id);
    await assert.rejects(reg.connect(id), /is a link to a file that doesn't exist/, id);
    await assert.rejects(reg.disconnect(id), /is a link to a file that doesn't exist/, id);
    assert.ok(fs.lstatSync(link).isSymbolicLink(), id);
    assert.ok(!fs.existsSync(target), id);
  }
  // The apps' own commands were never run.
  assert.deepStrictEqual(sb.calls(), []);
});

sandboxTest('Codex: connect and disconnect run `codex mcp`, keep the rest of config.toml and a backup', async () => {
  const sb = sandbox({ programs: ['codex'] });
  const file = sb.file('.codex/config.toml');
  const original = 'model = "o3"\n\n[mcp_servers.github]\ncommand = "gh"\n';
  write(file, original);
  const reg = sb.registry();
  let list = await reg.connect('codex');
  assert.deepStrictEqual(sb.calls(), [{ bin: 'codex', argv: ['mcp', 'add', 'biclutch', '--', CMD.command, ...CMD.args] }]);
  assert.strictEqual(rowOf(list, 'codex').connected, true);
  const data = parseToml(read(file)).data;
  assert.deepStrictEqual(data.mcp_servers.biclutch, { command: CMD.command, args: CMD.args });
  assert.strictEqual(data.model, 'o3');
  assert.strictEqual(read(`${file}.bak`), original);
  list = await reg.disconnect('codex');
  assert.deepStrictEqual(sb.calls()[1], { bin: 'codex', argv: ['mcp', 'remove', 'biclutch'] });
  assert.strictEqual(rowOf(list, 'codex').connected, false);
  assert.deepStrictEqual(Object.keys(parseToml(read(file)).data.mcp_servers), ['github']);
  assertNoSecrets(sb.home);
});

sandboxTest('Codex honours CODEX_HOME', () => {
  const sb = sandbox({ programs: [] });
  const codexHome = path.join(sb.dir, 'codex-home');
  const reg = createClients({ ...sb.opts, env: { ...sb.env, CODEX_HOME: codexHome } });
  assert.strictEqual(reg.get('codex').configPath(), path.join(codexHome, 'config.toml'));
});

sandboxTest('Gemini CLI: connect uses the user scope and passes the arguments after --', async () => {
  const sb = sandbox({ programs: ['gemini'] });
  const file = sb.file('.gemini/settings.json');
  const original = '{\n  "theme": "Dracula",\n  "mcpServers": {}\n}\n';
  write(file, original);
  const reg = sb.registry();
  let list = await reg.connect('gemini-cli');
  assert.deepStrictEqual(sb.calls(), [{ bin: 'gemini', argv: ['mcp', 'add', '--scope', 'user', 'biclutch', CMD.command, '--', ...CMD.args] }]);
  assert.strictEqual(rowOf(list, 'gemini-cli').connected, true);
  assert.deepStrictEqual(JSON.parse(read(file)).mcpServers.biclutch, ENTRY_SHAPE['gemini-cli']);
  assert.strictEqual(read(`${file}.bak`), original);
  list = await reg.disconnect('gemini-cli');
  assert.deepStrictEqual(sb.calls()[1], { bin: 'gemini', argv: ['mcp', 'remove', '--scope', 'user', 'biclutch'] });
  assert.strictEqual(rowOf(list, 'gemini-cli').connected, false);
});

sandboxTest('VS Code: connect runs `code --add-mcp`; disconnect edits mcp.json', async () => {
  const sb = sandbox({ programs: ['code'] });
  const file = sb.file('.config/Code/User/mcp.json');
  const original = '{\n\t"servers": {\n\t\t"other": {\n\t\t\t"type": "stdio",\n\t\t\t"command": "x"\n\t\t}\n\t},\n\t"inputs": []\n}';
  write(file, original);
  const reg = sb.registry();
  let list = await reg.connect('vscode');
  const calls = sb.calls();
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0].argv[0], '--add-mcp');
  assert.deepStrictEqual(JSON.parse(calls[0].argv[1]), { name: 'biclutch', command: CMD.command, args: CMD.args });
  assert.strictEqual(calls[0].argv.length, 2);
  assert.strictEqual(rowOf(list, 'vscode').connected, true);
  assert.strictEqual(read(`${file}.bak`), original);
  list = await reg.disconnect('vscode');
  assert.strictEqual(sb.calls().length, 1, 'no program to remove a server: the file is edited');
  assert.strictEqual(rowOf(list, 'vscode').connected, false);
  assert.deepStrictEqual(JSON.parse(read(file)), { servers: { other: { type: 'stdio', command: 'x' } }, inputs: [] });
});

sandboxTest('VS Code: an mcp.json with comments is edited directly, since `code --add-mcp` would drop them', async () => {
  const sb = sandbox({ programs: ['code'] });
  const file = sb.file('.config/Code/User/mcp.json');
  const original = '{\n  // my servers\n  "servers": {\n    "other": { "command": "x" }, // keep\n  },\n}\n';
  write(file, original);
  const reg = sb.registry();
  assert.strictEqual(rowOf(reg.list(), 'vscode').method, 'file');
  await reg.connect('vscode');
  assert.deepStrictEqual(sb.calls(), []);
  const text = read(file);
  assert.ok(text.includes('// my servers') && text.includes('// keep'));
  await reg.disconnect('vscode');
  assert.strictEqual(read(file), original);
});

sandboxTest('a failing app command falls back to editing the file', async () => {
  const sb = sandbox({ programs: ['claude'], extraEnv: { FAKE_FAIL: 'claude' } });
  const file = sb.file('.claude.json');
  write(file, '{"mcpServers":{}}');
  const reg = sb.registry();
  const list = await reg.connect('claude-code');
  assert.strictEqual(sb.calls().length, 1);
  assert.strictEqual(rowOf(list, 'claude-code').connected, true);
  assert.deepStrictEqual(JSON.parse(read(file)).mcpServers.biclutch, ENTRY_SHAPE['claude-code']);
  await reg.disconnect('claude-code');
  assert.deepStrictEqual(JSON.parse(read(file)), { mcpServers: {} });
});

sandboxTest('an app command that hangs is stopped after the timeout, then the file is edited', async () => {
  const sb = sandbox({ programs: ['codex'], extraEnv: { FAKE_SLEEP: 'codex' } });
  const reg = sb.registry({ timeoutMs: 400 });
  const started = Date.now();
  const list = await reg.connect('codex');
  assert.ok(Date.now() - started < 10000);
  assert.strictEqual(rowOf(list, 'codex').connected, true);
  assert.deepStrictEqual(parseToml(read(sb.file('.codex/config.toml'))).data.mcp_servers.biclutch, { command: CMD.command, args: CMD.args });
});

// ---------------------------------------------------------------- by editing the file

for (const id of ['claude-code', 'claude-desktop', 'cursor', 'vscode', 'windsurf', 'gemini-cli', 'antigravity', 'zed']) {
  sandboxTest(`${id}: connect and disconnect by editing its file, keeping other entries and a backup`, async () => {
    // No programs on PATH, except those that are never run.
    const sb = sandbox({ programs: ['cursor', 'windsurf', 'antigravity', 'zed'] });
    const file = sb.file(FILES[id]);
    const container = containerOf(id);
    const other = { command: 'npx', args: ['-y', 'other-server'], env: { API_KEY: 'k' } };
    const original = `${JSON.stringify({ keep: [1, 2.5, 'x'], [container]: { other } }, null, 4)}\n`;
    write(file, original);
    if (POSIX) fs.chmodSync(file, 0o640);
    const reg = sb.registry();
    assert.strictEqual(rowOf(reg.list(), id).method, 'file');
    let list = await reg.connect(id);
    assert.strictEqual(rowOf(list, id).connected, true);
    assert.strictEqual(rowOf(list, id).installed, true);
    const data = JSON.parse(read(file));
    assert.deepStrictEqual(data[container].biclutch, ENTRY_SHAPE[id]);
    assert.deepStrictEqual(data[container].other, other);
    assert.deepStrictEqual(data.keep, [1, 2.5, 'x']);
    assert.strictEqual(read(`${file}.bak`), original);
    if (POSIX) assert.strictEqual(fs.statSync(file).mode & 0o777, 0o640);
    list = await reg.disconnect(id);
    assert.strictEqual(rowOf(list, id).connected, false);
    assert.strictEqual(read(file), original, 'disconnect gives back the file as it was');
    assert.deepStrictEqual(sb.calls(), [], 'no program was run');
    assertNoSecrets(sb.home);
  });
}

sandboxTest('connect creates a missing file privately; disconnect of a missing entry creates nothing', async () => {
  const sb = sandbox({ programs: [] });
  const reg = sb.registry();
  await reg.disconnect('cursor');
  assert.ok(!fs.existsSync(sb.file('.cursor')));
  await reg.connect('cursor');
  const file = sb.file('.cursor/mcp.json');
  assert.deepStrictEqual(JSON.parse(read(file)), { mcpServers: { biclutch: ENTRY_SHAPE.cursor } });
  assert.ok(!fs.existsSync(`${file}.bak`));
  if (POSIX) assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);
});

sandboxTest('Codex without its program: config.toml is edited by line, other tables and comments kept', async () => {
  const sb = sandbox({ programs: [] });
  const file = sb.file('.codex/config.toml');
  const original = '# Codex\nmodel = "o3"\n\n[mcp_servers.github]\ncommand = "gh"\nargs = [\n  "serve", # inline\n]\n\n[mcp_servers.github.env]\nGH = "1"\n';
  write(file, original);
  const reg = sb.registry();
  assert.strictEqual(rowOf(reg.list(), 'codex').method, 'file');
  await reg.connect('codex');
  assert.strictEqual(read(file), `${original}\n[mcp_servers.biclutch]\ncommand = "${CMD.command}"\nargs = ["${CMD.args.join('", "')}"]\n`);
  assert.strictEqual(read(`${file}.bak`), original);
  assert.strictEqual(rowOf(reg.list(), 'codex').connected, true);
  await reg.disconnect('codex');
  assert.strictEqual(read(file), original);
});

sandboxTest('Zed: settings.json with comments keeps them, and context_servers gets { command, args }', async () => {
  const sb = sandbox({ programs: ['zed'] });
  const file = sb.file('.config/zed/settings.json');
  const original = '// Zed settings\n//\n// For information on how to configure Zed, see the docs.\n{\n  "ui_font_size": 16,\n  "theme": {\n    "mode": "system", // follow the OS\n    "dark": "One Dark"\n  }\n}\n';
  write(file, original);
  const reg = sb.registry();
  await reg.connect('zed');
  const text = read(file);
  assert.ok(text.startsWith('// Zed settings\n//\n// For information'));
  assert.ok(text.includes('"mode": "system", // follow the OS'));
  assert.ok(text.includes('"context_servers": {\n    "biclutch": {\n      "command": "/opt/Biclutch/biclutch",'));
  assert.strictEqual(rowOf(reg.list(), 'zed').connected, true);
  await reg.disconnect('zed');
  assert.ok(read(file).includes('"context_servers": {}'));
  assert.strictEqual(rowOf(reg.list(), 'zed').connected, false);
  assert.deepStrictEqual(sb.calls(), []);
});

sandboxTest('Antigravity and Windsurf read an empty file as no servers, as those apps do', async () => {
  const sb = sandbox({ programs: [] });
  for (const id of ['antigravity', 'windsurf']) {
    const file = sb.file(FILES[id]);
    write(file, '');
    const reg = sb.registry();
    assert.strictEqual(rowOf(reg.list(), id).error, '');
    await reg.connect(id);
    assert.deepStrictEqual(JSON.parse(read(file)), { mcpServers: { biclutch: ENTRY_SHAPE[id] } });
  }
});

sandboxTest('an entry the app has turned off is not Connected, and Connect turns it back on', async () => {
  const sb = sandbox({ programs: [] });
  const off = {
    codex: [`[mcp_servers.biclutch]\ncommand = "${CMD.command}"\nargs = ["--mcp-stdio", "--ozone-platform=headless"]\nenabled = false\n`, 'Codex (CLI and IDE)'],
    zed: [`${JSON.stringify({ context_servers: { biclutch: { ...ENTRY_SHAPE.zed, enabled: false } } }, null, 2)}\n`, 'Zed'],
    antigravity: [`${JSON.stringify({ mcpServers: { biclutch: { ...ENTRY_SHAPE.antigravity, disabled: true } } }, null, 2)}\n`, 'Google Antigravity'],
    windsurf: [`${JSON.stringify({ mcpServers: { biclutch: { ...ENTRY_SHAPE.windsurf, disabled: true } } }, null, 2)}\n`, 'Windsurf'],
  };
  for (const [id, [text]] of Object.entries(off)) write(sb.file(FILES[id]), text);
  const reg = sb.registry();
  const list = reg.list();
  for (const [id, [, name]] of Object.entries(off)) {
    const row = rowOf(list, id);
    assert.strictEqual(row.connected, false, id);
    assert.strictEqual(row.installed, true, id);
    assert.strictEqual(row.error, `Turned off in ${name}. Connect turns it back on.`, id);
    const after = rowOf(await reg.connect(id), id);
    assert.strictEqual(after.connected, true, id);
    assert.strictEqual(after.error, '', id);
    assert.strictEqual(read(`${sb.file(FILES[id])}.bak`), off[id][0], id);
  }
  assert.deepStrictEqual(parseToml(read(sb.file(FILES.codex))).data.mcp_servers.biclutch, { command: CMD.command, args: CMD.args });
  assert.deepStrictEqual(JSON.parse(read(sb.file(FILES.zed))).context_servers.biclutch, ENTRY_SHAPE.zed);
  for (const id of ['antigravity', 'windsurf']) assert.deepStrictEqual(JSON.parse(read(sb.file(FILES[id]))).mcpServers.biclutch, ENTRY_SHAPE[id]);
  // A switch that leaves the server on changes nothing.
  write(sb.file(FILES.zed), JSON.stringify({ context_servers: { biclutch: { ...ENTRY_SHAPE.zed, enabled: true } } }));
  assert.strictEqual(rowOf(reg.list(), 'zed').connected, true);
});

sandboxTest('Codex: Connect through `codex mcp add` also turns an entry that was off back on', async () => {
  const sb = sandbox({ programs: ['codex'] });
  const file = sb.file('.codex/config.toml');
  write(file, `[mcp_servers.biclutch]\ncommand = "${CMD.command}"\nargs = ["--mcp-stdio", "--ozone-platform=headless"]\nenabled = false\n`);
  const reg = sb.registry();
  assert.strictEqual(rowOf(reg.list(), 'codex').connected, false);
  const row = rowOf(await reg.connect('codex'), 'codex');
  assert.strictEqual(row.connected, true);
  assert.strictEqual(sb.calls().length, 1);
  assert.strictEqual(parseToml(read(file)).data.mcp_servers.biclutch.enabled, undefined);
});

sandboxTest('Claude Code: an entry for one folder only (`claude mcp add` without --scope) is reported, and Connect adds it for all', async () => {
  const sb = sandbox({ programs: ['claude'] });
  const file = sb.file('.claude.json');
  const local = { type: 'stdio', command: CMD.command, args: CMD.args, env: {} };
  const project = path.join(sb.home, 'code', 'site');
  write(file, JSON.stringify({ projects: { [project]: { mcpServers: { biclutch: local } }, '/elsewhere': { allowedTools: [] } } }));
  const reg = sb.registry();
  let row = rowOf(reg.list(), 'claude-code');
  assert.strictEqual(row.connected, false);
  assert.strictEqual(row.error, 'Added for one folder only (~/code/site). Connect adds it for every folder.');
  row = rowOf(await reg.connect('claude-code'), 'claude-code');
  assert.strictEqual(row.connected, true);
  assert.strictEqual(row.error, '');
  assert.deepStrictEqual(sb.calls().map((c) => c.argv.slice(0, 4)), [['mcp', 'add', '--scope', 'user']]);
  const data = JSON.parse(read(file));
  assert.deepStrictEqual(data.mcpServers.biclutch, ENTRY_SHAPE['claude-code']);
  // The folder's own entry is the person's: left as it was.
  assert.deepStrictEqual(data.projects[project].mcpServers.biclutch, local);
  // Several folders, and a `projects` of an unexpected shape.
  write(file, JSON.stringify({ projects: { '/a': { mcpServers: { biclutch: local } }, '/b': { mcpServers: { biclutch: local } } } }));
  assert.strictEqual(rowOf(reg.list(), 'claude-code').error, 'Added for 2 folders only. Connect adds it for every folder.');
  for (const projects of [[1, 2], 'x', { '/a': null }, { '/a': { mcpServers: [] } }]) {
    write(file, JSON.stringify({ projects }));
    row = rowOf(reg.list(), 'claude-code');
    assert.strictEqual(row.error, '', JSON.stringify(projects));
    assert.strictEqual(row.connected, false);
  }
});

sandboxTest('Windsurf is not taken for the unrelated `surf` browser or for Devin Desktop', () => {
  const sb = sandbox({ programs: [] });
  for (const name of ['surf', 'devin-desktop']) {
    const file = path.join(sb.bin, name);
    fs.writeFileSync(file, '#!/bin/sh\n');
    fs.chmodSync(file, 0o755);
  }
  const row = rowOf(sb.registry().list(), 'windsurf');
  assert.strictEqual(row.installed, false);
  const bin = path.join(sb.bin, 'windsurf');
  fs.writeFileSync(bin, '#!/bin/sh\n');
  fs.chmodSync(bin, 0o755);
  assert.strictEqual(rowOf(sb.registry().list(), 'windsurf').installed, true);
});

// ---------------------------------------------------------------- refusals

sandboxTest('an invalid file is reported, never written, and no app command runs on it', async () => {
  const sb = sandbox();
  const garbage = {
    'claude-code': '{ "mcpServers": { ',
    'claude-desktop': '{ "mcpServers": { "a": 1, } }',
    codex: '[mcp_servers.github\ncommand = "gh"\n',
    cursor: '{ nope',
    vscode: '{ "servers": [ }',
    windsurf: '{"mcpServers": {"a": }}',
    'gemini-cli': '{ /* unterminated',
    antigravity: '[1, 2]',
    zed: '{ "context_servers": "text" }',
  };
  for (const [id, text] of Object.entries(garbage)) write(sb.file(FILES[id]), text);
  const reg = sb.registry();
  const list = reg.list();
  for (const id of CLIENT_IDS) {
    const row = rowOf(list, id);
    assert.ok(row.error, `${id} reports the problem`);
    assert.strictEqual(row.connected, false);
    assert.match(row.error, id === 'codex' ? /isn't valid TOML/ : id === 'zed' ? /context_servers value that isn't an object/ : /isn't valid JSON/);
    await assert.rejects(reg.connect(id), { message: row.error }, id);
    await assert.rejects(reg.disconnect(id), { message: row.error }, id);
    assert.match(row.error, /fix it first/);
    assert.strictEqual(read(sb.file(FILES[id])), garbage[id], `${id} is untouched`);
    assert.ok(!fs.existsSync(`${sb.file(FILES[id])}.bak`), `${id} has no backup`);
  }
  assert.deepStrictEqual(sb.calls(), []);
});

sandboxTest('Codex: biclutch set up with an inline table is left for the person to change', async () => {
  const sb = sandbox({ programs: [] });
  const file = sb.file('.codex/config.toml');
  const original = 'mcp_servers = { biclutch = { command = "/old" } }\n';
  write(file, original);
  const reg = sb.registry();
  await assert.rejects(reg.connect('codex'), /change it by hand/);
  await assert.rejects(reg.disconnect('codex'), /change it by hand/);
  assert.strictEqual(read(file), original);
  assert.ok(!fs.existsSync(`${file}.bak`));
});

sandboxTest('a snap install offers no app', async () => {
  const sb = sandbox();
  fs.mkdirSync(sb.file('.cursor'));
  const reg = sb.registry({ inSnap: () => true });
  for (const row of reg.list()) {
    assert.strictEqual(row.installed, false);
    assert.strictEqual(row.error, SNAP_MESSAGE);
  }
  await assert.rejects(reg.connect('cursor'), { message: SNAP_MESSAGE });
  assert.ok(!fs.existsSync(sb.file('.cursor/mcp.json')));
});

sandboxTest('unknown apps and a missing stdio command are refused', async () => {
  const sb = sandbox({ programs: [] });
  const reg = sb.registry();
  await assert.rejects(reg.connect('notepad'), /Unknown app/);
  assert.throws(() => reg.get(42), /Unknown app/);
  await assert.rejects(sb.registry({ stdioCommand: () => ({ command: '', args: [] }) }).connect('cursor'), /can't tell how to start itself/);
  assert.ok(!fs.existsSync(sb.file('.cursor')));
});

sandboxTest('changes run one at a time, in the order they were asked for', async () => {
  // A slow `codex`: started together, Disconnect would find no entry yet and
  // leave the one Connect is still adding.
  const sb = sandbox({ programs: ['codex'], extraEnv: { FAKE_SLOW: 'codex', FAKE_SLOW_MS: '400' } });
  const file = sb.file('.codex/config.toml');
  const reg = sb.registry();
  const [afterConnect, afterDisconnect] = await Promise.all([reg.connect('codex'), reg.disconnect('codex')]);
  assert.strictEqual(rowOf(afterConnect, 'codex').connected, true);
  assert.strictEqual(rowOf(afterDisconnect, 'codex').connected, false);
  // Each run of the program ends before the next starts.
  assert.deepStrictEqual(sb.calls().map((c) => (c.at === 'end' ? 'end' : `${c.at} ${c.argv[1]}`)), [
    'start add', 'end', 'start remove', 'end',
  ]);
  // The file is as the last change left it.
  assert.strictEqual(parseToml(read(file)).data.mcp_servers, undefined);
  assert.strictEqual(rowOf(reg.list(), 'codex').connected, false);

  // A burst on one app ends the way its last change says.
  const results = await Promise.all([reg.connect('codex'), reg.disconnect('codex'), reg.connect('codex')]);
  assert.deepStrictEqual(results.map((list) => rowOf(list, 'codex').connected), [true, false, true]);
  assert.deepStrictEqual(parseToml(read(file)).data.mcp_servers.biclutch, { command: CMD.command, args: CMD.args });
  const runs = sb.calls().slice(4);
  assert.deepStrictEqual(runs.map((c) => c.at), ['start', 'end', 'start', 'end', 'start', 'end']);
  assertNoSecrets(sb.home);
});

// ---------------------------------------------------------------- places on each OS

test('config files on Windows and macOS', () => {
  const win = createClients({
    platform: 'win32', homedir: 'C:\\Users\\me', env: { APPDATA: 'C:\\Users\\me\\AppData\\Roaming', PATH: '' }, stdioCommand: () => CMD,
  });
  const winPaths = Object.fromEntries(win.clients.map((c) => [c.id, c.configPath()]));
  assert.deepStrictEqual(winPaths, {
    'claude-code': 'C:\\Users\\me\\.claude.json',
    'claude-desktop': 'C:\\Users\\me\\AppData\\Roaming\\Claude\\claude_desktop_config.json',
    codex: 'C:\\Users\\me\\.codex\\config.toml',
    cursor: 'C:\\Users\\me\\.cursor\\mcp.json',
    vscode: 'C:\\Users\\me\\AppData\\Roaming\\Code\\User\\mcp.json',
    windsurf: 'C:\\Users\\me\\.codeium\\windsurf\\mcp_config.json',
    'gemini-cli': 'C:\\Users\\me\\.gemini\\settings.json',
    antigravity: 'C:\\Users\\me\\.gemini\\antigravity\\mcp_config.json',
    zed: 'C:\\Users\\me\\AppData\\Roaming\\Zed\\settings.json',
  });
  const mac = createClients({ platform: 'darwin', homedir: '/Users/me', env: { PATH: '' }, stdioCommand: () => CMD });
  const macPaths = Object.fromEntries(mac.clients.map((c) => [c.id, c.configPath()]));
  assert.strictEqual(macPaths.vscode, '/Users/me/Library/Application Support/Code/User/mcp.json');
  assert.strictEqual(macPaths['claude-desktop'], '/Users/me/Library/Application Support/Claude/claude_desktop_config.json');
  assert.strictEqual(macPaths.zed, '/Users/me/.config/zed/settings.json');
  assert.strictEqual(macPaths.cursor, '/Users/me/.cursor/mcp.json');
  const xdg = createClients({ platform: 'linux', homedir: '/home/me', env: { XDG_CONFIG_HOME: '/xdg', PATH: '' }, stdioCommand: () => CMD });
  const xdgPaths = Object.fromEntries(xdg.clients.map((c) => [c.id, c.configPath()]));
  assert.strictEqual(xdgPaths.vscode, '/xdg/Code/User/mcp.json');
  assert.strictEqual(xdgPaths.zed, '/xdg/zed/settings.json');
  assert.strictEqual(xdgPaths['claude-desktop'], '/xdg/Claude/claude_desktop_config.json');
  // Claude Desktop's file can be pointed elsewhere (the bridge's BICLUTCH_CLAUDE_DESKTOP_CONFIG).
  const given = createClients({ platform: 'linux', homedir: '/home/me', env: {}, desktopConfigPath: () => '/x/desk.json' });
  assert.strictEqual(given.get('claude-desktop').configPath(), '/x/desk.json');
});

// ---------------------------------------------------------------- TOML

test('the TOML reader takes Codex-style files and refuses broken ones', () => {
  const { data, headers, pairs } = parseToml([
    '# top', 'model = "o3"', 'approval_policy = \'on-request\'', 'n = 1_000', 'f = 1.5e3', 'h = 0x1F', 'yes = true',
    'when = 1979-05-27T07:32:00Z', 'multi = """', 'a\\', '   b"""', 'lit = \'\'\'x\\y\'\'\'',
    '[mcp_servers.github]', 'command = "gh"', 'args = [', '  "-y", # c', '  "srv",', ']', 'env = { A = "1", B.C = 2 }',
    '[ mcp_servers . "quoted" ]', 'command = "q"', '[[profiles]]', 'name = "a"', '[[profiles]]', 'name = "b"',
    '[a.b]', 'c = 1', '[a]', 'd = 2', '',
  ].join('\n'));
  assert.deepStrictEqual(data, {
    model: 'o3', approval_policy: 'on-request', n: 1000, f: 1500, h: 31, yes: true, when: '1979-05-27T07:32:00Z', multi: 'ab', lit: 'x\\y',
    mcp_servers: { github: { command: 'gh', args: ['-y', 'srv'], env: { A: '1', B: { C: 2 } } }, quoted: { command: 'q' } },
    profiles: [{ name: 'a' }, { name: 'b' }],
    a: { b: { c: 1 }, d: 2 },
  });
  assert.deepStrictEqual(headers.map((h) => h.path.join('.')), ['mcp_servers.github', 'mcp_servers.quoted', 'profiles', 'profiles', 'a.b', 'a']);
  assert.strictEqual(pairs.length, 17);
  for (const bad of [
    'a = ', 'a = "x', 'a = 1\na = 2', '[a]\n[a]', 'x = [1, 2', 'garbage line', 'a = 1 2', '[a.b]\nc = 1\n[a]\nb.c = 2',
    'a = { b = 1 }\n[a]', 'a = [1]\n[[a]]', "s = 'no end", 'k = "bad \\q escape"', '[t\nx = 1', 'a.b = 1\n[a]',
  ]) {
    assert.throws(() => parseToml(bad), undefined, JSON.stringify(bad));
  }
});

test('the TOML writer changes only biclutch\'s lines and checks the result', () => {
  const dir = path.join(root, `toml-${++counter}`);
  const file = path.join(dir, 'config.toml');
  // An existing entry: command and args change, its other keys stay, HTTP keys and `enabled = false` go.
  const before = '[mcp_servers.biclutch]\nurl = "http://old"\nenabled = false\nstartup_timeout_sec = 20\n# note\n\n[mcp_servers.biclutch.tools.click]\napproval_mode = "approve"\n\n[other]\nx = 1';
  write(file, before);
  assert.strictEqual(setTomlEntry(file, 'Codex', CMD).changed, true);
  assert.strictEqual(read(file), `[mcp_servers.biclutch]\ncommand = "${CMD.command}"\nargs = ["--mcp-stdio", "--ozone-platform=headless"]\nstartup_timeout_sec = 20\n# note\n\n[mcp_servers.biclutch.tools.click]\napproval_mode = "approve"\n\n[other]\nx = 1`);
  assert.strictEqual(read(`${file}.bak`), before);
  assert.strictEqual(setTomlEntry(file, 'Codex', CMD).changed, false);
  // `enabled = false` alone, with the right command, is changed too; `enabled = true` stays.
  write(file, `[mcp_servers.biclutch]\ncommand = "${CMD.command}"\nargs = ["--mcp-stdio", "--ozone-platform=headless"]\nenabled = false\n`);
  assert.strictEqual(setTomlEntry(file, 'Codex', CMD).changed, true);
  assert.strictEqual(read(file), `[mcp_servers.biclutch]\ncommand = "${CMD.command}"\nargs = ["--mcp-stdio", "--ozone-platform=headless"]\n`);
  write(file, `[mcp_servers.biclutch]\nenabled = true\ncommand = "${CMD.command}"\nargs = ["--mcp-stdio", "--ozone-platform=headless"]\n`);
  assert.strictEqual(setTomlEntry(file, 'Codex', CMD).changed, false);
  write(file, before);
  setTomlEntry(file, 'Codex', CMD);
  // Removing takes the entry's tables, and keeps the comment before the next table.
  removeTomlEntry(file, 'Codex');
  assert.strictEqual(read(file), '# note\n\n[other]\nx = 1');
  // Windows paths, quotes and line endings.
  write(file, 'a = 1\r\n');
  setTomlEntry(file, 'Codex', { command: 'C:\\Program Files\\Biclutch\\Biclutch.exe', args: ['--profile-dir=C:\\Users\\me\\"x"'] });
  assert.strictEqual(read(file), 'a = 1\r\n\r\n[mcp_servers.biclutch]\r\ncommand = "C:\\\\Program Files\\\\Biclutch\\\\Biclutch.exe"\r\nargs = ["--profile-dir=C:\\\\Users\\\\me\\\\\\"x\\""]\r\n');
  assert.deepStrictEqual(parseToml(read(file)).data.mcp_servers.biclutch.args, ['--profile-dir=C:\\Users\\me\\"x"']);
  removeTomlEntry(file, 'Codex');
  assert.strictEqual(read(file), 'a = 1\r\n');
  // A header on the last line without a line break.
  write(file, '[mcp_servers.biclutch]');
  setTomlEntry(file, 'Codex', CMD);
  assert.deepStrictEqual(parseToml(read(file)).data, { mcp_servers: { biclutch: { command: CMD.command, args: CMD.args } } });
  // Dotted keys for biclutch: refused, untouched.
  write(file, '[mcp_servers]\nbiclutch.command = "x"\n');
  assert.throws(() => setTomlEntry(file, 'Codex', CMD), /change it by hand/);
  assert.throws(() => removeTomlEntry(file, 'Codex'), /change it by hand/);
  assert.strictEqual(read(file), '[mcp_servers]\nbiclutch.command = "x"\n');
  // mcp_servers as an inline table: a new [mcp_servers.biclutch] would be invalid, so refused.
  write(file, 'mcp_servers = { other = { command = "x" } }\n');
  assert.throws(() => setTomlEntry(file, 'Codex', CMD), /change it by hand/);
  assert.strictEqual(read(file), 'mcp_servers = { other = { command = "x" } }\n');
});
