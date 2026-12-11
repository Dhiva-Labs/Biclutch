'use strict';

// Checks the Claude Desktop extension: manifest.json against the MCPB 0.3
// manifest schema (github.com/modelcontextprotocol/mcpb, src/schemas/0.3.ts)
// and against Biclutch's real tool list, build.js, and the bundled server run
// the way Claude Desktop starts it, against a stand-in Biclutch.
//
// With BICLUTCH_MCPB=<file.mcpb> (a bundle made by `mcpb pack`), the packed
// file is checked too: what it holds, and that the server inside it runs.
// Nothing here reads the person's real profile: every run gets its own HOME.

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { spawn } = require('node:child_process');
const { build, check, listFiles, EXT_DIR, PACKAGE_DIR, ICON_SOURCE } = require('../build');

const REPO = path.join(EXT_DIR, '..', '..');
const TOOLS_SOURCE = path.join(REPO, 'src', 'main', 'agent', 'tools.js');
const { McpServer } = require(path.join(REPO, 'src', 'main', 'agent', 'mcp-server.js'));
const BUILD_SCRIPT = path.join(EXT_DIR, 'build.js');

const manifest = JSON.parse(fs.readFileSync(path.join(EXT_DIR, 'manifest.json'), 'utf8'));
const pkg = JSON.parse(fs.readFileSync(path.join(PACKAGE_DIR, 'package.json'), 'utf8'));

// The top-level keys McpbManifestSchema (0.3, a strict object) accepts.
const MANIFEST_KEYS = new Set([
  '$schema', 'dxt_version', 'manifest_version', 'name', 'display_name', 'version', 'description',
  'long_description', 'author', 'repository', 'homepage', 'documentation', 'support', 'icon', 'icons',
  'screenshots', 'localization', 'server', 'tools', 'tools_generated', 'prompts', 'prompts_generated',
  'keywords', 'license', 'privacy_policies', 'compatibility', 'user_config', '_meta',
]);
// What `mcpb pack` must put in the bundle, and nothing else.
const BUNDLE_FILES = [
  'LICENSE',
  'icon.png',
  'manifest.json',
  'server/bin/biclutch-mcp.js',
  'server/lib/locate.js',
  'server/lib/stdio-bridge.js',
  'server/package.json',
];

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'biclutch-mcpb-test-'));
after(() => fs.rmSync(work, { recursive: true, force: true }));

function assertKeys(obj, allowed, what) {
  for (const key of Object.keys(obj)) assert.ok(allowed.includes(key), `${what} has no field "${key}" in MCPB 0.3`);
}

/** The tool names Biclutch's MCP server offers, in order, from tools.js. */
function biclutchToolNames() {
  const source = fs.readFileSync(TOOLS_SOURCE, 'utf8');
  return [...source.matchAll(/^\s*tool\('([a-z_]+)',/gm)].map((m) => m[1]);
}

function pngSize(buffer) {
  assert.ok(buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), 'a PNG file');
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

function plainRepoUrl(url) {
  return String(url).replace(/^git\+/, '').replace(/\.git$/, '');
}

// ---------------------------------------------------------------- manifest

test('manifest.json uses only MCPB 0.3 fields and has the required ones', () => {
  assertKeys(manifest, [...MANIFEST_KEYS], 'manifest.json');
  assert.strictEqual(manifest.manifest_version, '0.3');
  for (const key of ['name', 'version', 'description', 'author', 'server']) assert.ok(manifest[key], `manifest.json has ${key}`);
  assert.strictEqual(manifest.name, 'biclutch');
  assert.strictEqual(manifest.display_name, 'Biclutch');
  assert.deepStrictEqual(manifest.author, { name: 'Dhiva Labs' });
  assert.strictEqual(manifest.license, 'MIT');
  assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
  assert.strictEqual(manifest.version, pkg.version, 'the extension and biclutch-mcp share a version');
  assert.ok(manifest.description.length <= 200 && !manifest.description.includes('\n'), 'a one-line description');
  assert.strictEqual(manifest.user_config, undefined, 'nothing to configure: the bridge finds Biclutch itself');
  assert.strictEqual(manifest.tools_generated, undefined, 'the tool list is fixed');
});

test('the links match the biclutch-mcp package', () => {
  assertKeys(manifest.repository, ['type', 'url'], 'repository');
  assert.strictEqual(manifest.repository.type, 'git');
  assert.strictEqual(manifest.repository.url, plainRepoUrl(pkg.repository.url));
  assert.strictEqual(manifest.homepage, pkg.homepage);
  assert.strictEqual(manifest.support, pkg.bugs.url);
  for (const url of [manifest.repository.url, manifest.homepage, manifest.support]) {
    assert.strictEqual(new URL(url).protocol, 'https:');
  }
});

test('the server is the bundled biclutch-mcp bin, started with node', () => {
  const { server } = manifest;
  assertKeys(server, ['type', 'entry_point', 'mcp_config'], 'server');
  assert.strictEqual(server.type, 'node');
  assert.strictEqual(server.entry_point, 'server/bin/biclutch-mcp.js');
  assert.deepStrictEqual(server.mcp_config, { command: 'node', args: [`\${__dirname}/${server.entry_point}`] });
  assert.ok(fs.existsSync(path.join(PACKAGE_DIR, 'bin', 'biclutch-mcp.js')), 'the package has the bin');
  // Never the HTTP endpoint or the token: the bridge reads both from Biclutch's settings.
  const text = JSON.stringify(server);
  assert.doesNotMatch(text, /https?:|127\.0\.0\.1|localhost|token|port/i);
  assert.doesNotMatch(text, /npx/);
});

test('the tool list is Biclutch\'s, with one-line descriptions', () => {
  const names = biclutchToolNames();
  assert.ok(names.length >= 13, `tools.js defines the agent tools (found ${names.length})`);
  assert.deepStrictEqual(manifest.tools.map((t) => t.name), names, 'manifest.json tools match src/main/agent/tools.js, in order');
  for (const tool of manifest.tools) {
    assertKeys(tool, ['name', 'description'], `tool ${tool.name}`);
    assert.ok(typeof tool.description === 'string' && tool.description.length > 0, `${tool.name} has a description`);
    assert.ok(tool.description.length <= 100 && !tool.description.includes('\n'), `${tool.name}: one short line`);
  }
});

test('compatibility: Claude Desktop, Node.js 18 or later, all three platforms', () => {
  const { compatibility } = manifest;
  assertKeys(compatibility, ['claude_desktop', 'platforms', 'runtimes'], 'compatibility');
  assert.match(compatibility.claude_desktop, /^>=\d+\.\d+\.\d+$/);
  assert.deepStrictEqual([...compatibility.platforms].sort(), ['darwin', 'linux', 'win32']);
  assert.deepStrictEqual(compatibility.runtimes, { node: '>=18.0.0' });
  assert.strictEqual(pkg.engines.node, '>=18', 'the package asks for the same Node.js');
});

test('the icon is Biclutch\'s 256x256 PNG', () => {
  assert.strictEqual(manifest.icon, 'icon.png');
  assert.deepStrictEqual(pngSize(fs.readFileSync(ICON_SOURCE)), { width: 256, height: 256 });
  // The copy `mcpb pack .` ships is kept in git: it must match the source.
  const shipped = path.join(EXT_DIR, manifest.icon);
  assert.ok(fs.existsSync(shipped), `${manifest.icon} is there (node build.js writes it)`);
  assert.ok(fs.readFileSync(shipped).equals(fs.readFileSync(ICON_SOURCE)), `${manifest.icon} equals build/icons/256x256.png (run node build.js)`);
});

// ---------------------------------------------------------------- build.js

test('build.js writes server/ as an exact copy of biclutch-mcp bin/ and lib/', () => {
  const out = path.join(work, 'build');
  const written = build({ outDir: out });
  assert.deepStrictEqual([...written].sort(), BUNDLE_FILES);
  assert.deepStrictEqual(listFiles(out), BUNDLE_FILES);
  for (const rel of BUNDLE_FILES.filter((f) => f.startsWith('server/') && f.endsWith('.js'))) {
    const original = path.join(PACKAGE_DIR, rel.slice('server/'.length));
    assert.ok(fs.readFileSync(path.join(out, rel)).equals(fs.readFileSync(original)), `${rel} equals ${original}`);
  }
  assert.ok(fs.readFileSync(path.join(out, 'icon.png')).equals(fs.readFileSync(ICON_SOURCE)));
  assert.ok(fs.readFileSync(path.join(out, 'manifest.json')).equals(fs.readFileSync(path.join(EXT_DIR, 'manifest.json'))));

  const serverPkg = JSON.parse(fs.readFileSync(path.join(out, 'server', 'package.json'), 'utf8'));
  assert.strictEqual(serverPkg.name, 'biclutch-mcp');
  assert.strictEqual(serverPkg.version, pkg.version);
  assert.strictEqual(serverPkg.type, 'commonjs');
  assert.strictEqual(serverPkg.private, true);
  assert.deepStrictEqual(check({ outDir: out }), []);
});

test('build.js --check finds changed, missing and extra files', async () => {
  const out = path.join(work, 'check');
  build({ outDir: out });
  fs.appendFileSync(path.join(out, 'server', 'lib', 'locate.js'), '\n// changed\n');
  fs.rmSync(path.join(out, 'icon.png'));
  fs.writeFileSync(path.join(out, 'server', 'lib', 'old.js'), '');
  assert.deepStrictEqual(check({ outDir: out }).sort(), [
    'icon.png is missing',
    'server/lib/locate.js differs',
    'server/lib/old.js should not be there',
  ]);

  const run = (args) => new Promise((resolve) => {
    const child = spawn(process.execPath, [BUILD_SCRIPT, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let err = '';
    child.stderr.on('data', (c) => { err += c; });
    child.on('close', (code) => resolve({ code, err }));
  });
  const stale = await run(['--check', '--out', out]);
  assert.strictEqual(stale.code, 1);
  assert.match(stale.err, /server\/lib\/locate\.js differs/);

  build({ outDir: out });
  assert.ok(!fs.existsSync(path.join(out, 'server', 'lib', 'old.js')), 'a build replaces server/ entirely');
  assert.strictEqual((await run(['--check', '--out', out])).code, 0);
  assert.strictEqual((await run(['--bogus'])).code, 1);
});

// ---------------------------------------------------------------- running it

/**
 * The command Claude Desktop runs for this manifest: mcp_config with its
 * variables filled in (MCPB src/shared/config.ts) and "node" as its own Node.js.
 */
function hostCommand(bundleManifest, bundleDir) {
  const config = bundleManifest.server.mcp_config;
  const vars = { __dirname: bundleDir, pathSeparator: path.sep, '/': path.sep };
  const fill = (s) => s.replace(/\$\{([^}]+)\}/g, (whole, key) => (key in vars ? vars[key] : whole));
  const args = (config.args || []).map(fill);
  for (const arg of args) assert.doesNotMatch(arg, /\$\{/, `every variable in ${arg} is one the host fills in`);
  return { command: config.command === 'node' ? process.execPath : fill(config.command), args, env: config.env || {} };
}

const PROTOCOL = '2025-06-18';
const standIn = { server: null, port: 0, token: crypto.randomBytes(32).toString('hex'), calls: [] };

before(async () => {
  standIn.server = new McpServer({
    port: 0,
    getToken: () => standIn.token,
    serverInfo: { name: 'biclutch', title: 'Biclutch', version: '0.0.0-test' },
    onCall: (name) => standIn.calls.push(name),
    tools: [{
      name: 'list_tabs',
      description: 'List the tabs the person handed over.',
      inputSchema: { type: 'object', properties: {} },
      annotations: { readOnlyHint: true },
      handler: async () => ({ content: [{ type: 'text', text: 'Tab 7: Example Domain (shared)' }] }),
    }],
  });
  standIn.port = (await standIn.server.start()).port;
});

after(async () => {
  if (standIn.server) await standIn.server.stop();
});

/**
 * A home of its own, and a writer for Biclutch's settings.json where a normal
 * install keeps it on this platform (found by the bundled locate.js, as the
 * bridge finds it). Like a Biclutch whose MCP server is listening, it also
 * writes agent-server.json next to it, naming a live process (this one) and
 * the settings' port, unless `listening` is false.
 */
function fakeHome(name) {
  const home = path.join(work, name);
  const env = {
    HOME: home,
    USERPROFILE: home,
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    XDG_CONFIG_HOME: path.join(home, '.config'),
  };
  const writeSettings = (bundleDir, settings, { listening = true } = {}) => {
    const { defaultSettingsPath } = require(path.join(bundleDir, 'server', 'lib', 'locate.js'));
    const file = defaultSettingsPath({ env, homedir: home });
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(settings, null, 1), { mode: 0o600 });
    const server = path.join(path.dirname(file), 'agent-server.json');
    if (listening) {
      const port = settings.agents && settings.agents.port;
      fs.writeFileSync(server, JSON.stringify({ pid: process.pid, port, startedAt: Date.now() }), { mode: 0o600 });
    } else {
      fs.rmSync(server, { force: true });
    }
    return file;
  };
  fs.mkdirSync(home, { recursive: true });
  return { home, env, writeSettings };
}

/** Starts the server as Claude Desktop would, sends `messages`, ends stdin, collects the replies. */
function runServer(bundleDir, home, messages, extraArgs = []) {
  const bundleManifest = JSON.parse(fs.readFileSync(path.join(bundleDir, 'manifest.json'), 'utf8'));
  const { command, args, env } = hostCommand(bundleManifest, bundleDir);
  const childEnv = { ...process.env, ...home.env, ...env };
  delete childEnv.BICLUTCH_SETTINGS;
  delete childEnv.NODE_TEST_CONTEXT;
  return new Promise((resolve, reject) => {
    const child = spawn(command, [...args, ...extraArgs], { cwd: home.home, env: childEnv, stdio: ['pipe', 'pipe', 'pipe'] });
    const out = [];
    const err = [];
    child.stdout.on('data', (c) => out.push(c));
    child.stderr.on('data', (c) => err.push(c));
    const killer = setTimeout(() => child.kill('SIGKILL'), 20000);
    child.on('error', (e) => { clearTimeout(killer); reject(e); });
    child.on('close', (code) => {
      clearTimeout(killer);
      const stdout = Buffer.concat(out).toString('utf8');
      resolve({ code, stdout, stderr: Buffer.concat(err).toString('utf8') });
    });
    child.stdin.on('error', () => { /* --version exits without reading */ });
    for (const m of messages) child.stdin.write(`${JSON.stringify(m)}\n`);
    child.stdin.end();
  });
}

function replies(stdout) {
  return stdout.split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

const SESSION = [
  { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: 'claude-ai', version: '0.0.0' } } },
  { jsonrpc: '2.0', method: 'notifications/initialized' },
  { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
  { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_tabs', arguments: {} } },
];

/** Runs a whole MCP session against the stand-in from the bundle folder `bundleDir`. */
async function assertBundleWorks(bundleDir, label) {
  const home = fakeHome(`home-${label}`);
  home.writeSettings(bundleDir, { mode: 'agents', agents: { port: standIn.port, token: standIn.token } });
  const callsBefore = standIn.calls.length;
  const run = await runServer(bundleDir, home, SESSION);
  assert.strictEqual(run.code, 0, `exit 0 (stderr: ${run.stderr})`);
  const [init, list, call, ...rest] = replies(run.stdout);
  assert.strictEqual(rest.length, 0, 'one reply per request, none for the notification');
  assert.strictEqual(init.id, 1);
  assert.strictEqual(init.result.serverInfo.name, 'biclutch');
  assert.strictEqual(list.id, 2);
  assert.deepStrictEqual(list.result.tools.map((t) => t.name), ['list_tabs']);
  assert.strictEqual(call.id, 3);
  assert.strictEqual(call.result.content[0].text, 'Tab 7: Example Domain (shared)');
  assert.deepStrictEqual(standIn.calls.slice(callsBefore), ['list_tabs']);
}

test('the built server runs as Claude Desktop starts it, from a folder with spaces', async () => {
  const bundleDir = path.join(work, 'Claude Extensions', 'local.mcpb.dhiva-labs.biclutch');
  build({ outDir: bundleDir });
  await assertBundleWorks(bundleDir, 'built');
});

test('with Biclutch in Just browse mode, the server says how to turn agents on', async () => {
  const bundleDir = path.join(work, 'browse-mode');
  build({ outDir: bundleDir });
  const home = fakeHome('home-browse');
  home.writeSettings(bundleDir, { mode: 'browse', agents: { port: standIn.port, token: standIn.token } });
  const { NOT_RUNNING } = require(path.join(bundleDir, 'server', 'lib', 'stdio-bridge.js'));
  const run = await runServer(bundleDir, home, [SESSION[0]]);
  assert.strictEqual(run.code, 0);
  const [reply] = replies(run.stdout);
  assert.strictEqual(reply.id, 1);
  assert.strictEqual(reply.error.message, NOT_RUNNING);
});

test('with settings left behind but no agent server listening, the token is never sent', async () => {
  const bundleDir = path.join(work, 'not-listening');
  build({ outDir: bundleDir });
  const home = fakeHome('home-not-listening');
  home.writeSettings(bundleDir, { mode: 'agents', agents: { port: standIn.port, token: standIn.token } }, { listening: false });
  const { NOT_RUNNING } = require(path.join(bundleDir, 'server', 'lib', 'stdio-bridge.js'));
  const callsBefore = standIn.calls.length;
  // A tool call that reached the stand-in would show in its calls.
  const run = await runServer(bundleDir, home, [SESSION[0], SESSION[3]]);
  assert.strictEqual(run.code, 0);
  assert.deepStrictEqual(replies(run.stdout).map((r) => [r.id, r.error && r.error.message]), [[1, NOT_RUNNING], [3, NOT_RUNNING]]);
  assert.match(run.stderr, /No agent-server\.json next to the settings file/);
  assert.strictEqual(standIn.calls.length, callsBefore);
});

test('the bundled bin reports the package version', async () => {
  const bundleDir = path.join(work, 'version');
  build({ outDir: bundleDir });
  const run = await runServer(bundleDir, fakeHome('home-version'), [], ['--version']);
  assert.strictEqual(run.code, 0);
  assert.strictEqual(run.stdout, `${pkg.version}\n`);
});

// ---------------------------------------------------------------- a packed .mcpb

/** The files in a ZIP archive (stored or deflated), from its central directory. */
function readZip(buffer) {
  const EOCD = 0x06054b50;
  let eocd = -1;
  for (let i = buffer.length - 22; i >= Math.max(0, buffer.length - 22 - 0xffff); i--) {
    if (buffer.readUInt32LE(i) === EOCD) { eocd = i; break; }
  }
  assert.ok(eocd >= 0, 'a ZIP archive');
  const count = buffer.readUInt16LE(eocd + 10);
  let at = buffer.readUInt32LE(eocd + 16);
  const files = [];
  for (let n = 0; n < count; n++) {
    assert.strictEqual(buffer.readUInt32LE(at), 0x02014b50, 'a central directory entry');
    const method = buffer.readUInt16LE(at + 10);
    const crc = buffer.readUInt32LE(at + 16);
    const size = buffer.readUInt32LE(at + 20);
    const nameLength = buffer.readUInt16LE(at + 28);
    const extraLength = buffer.readUInt16LE(at + 30);
    const commentLength = buffer.readUInt16LE(at + 32);
    const local = buffer.readUInt32LE(at + 42);
    const name = buffer.toString('utf8', at + 46, at + 46 + nameLength);
    at += 46 + nameLength + extraLength + commentLength;
    if (name.endsWith('/')) continue;
    assert.strictEqual(buffer.readUInt32LE(local), 0x04034b50, `a local header for ${name}`);
    const start = local + 30 + buffer.readUInt16LE(local + 26) + buffer.readUInt16LE(local + 28);
    const raw = buffer.subarray(start, start + size);
    assert.ok(method === 0 || method === 8, `${name} is stored or deflated`);
    const data = method === 8 ? zlib.inflateRawSync(raw) : Buffer.from(raw);
    if (typeof zlib.crc32 === 'function') assert.strictEqual(zlib.crc32(data), crc, `${name} CRC`);
    files.push({ name, data });
  }
  return files;
}

const packed = process.env.BICLUTCH_MCPB;
const packedSkip = packed ? false : 'set BICLUTCH_MCPB to a .mcpb made by `mcpb pack` to check it';

test('the packed .mcpb holds the manifest, icon, license and a fresh server/ only, and runs', { skip: packedSkip }, async () => {
  const files = readZip(fs.readFileSync(path.resolve(packed)));
  assert.deepStrictEqual(files.map((f) => f.name).sort(), BUNDLE_FILES);

  const fresh = path.join(work, 'fresh');
  build({ outDir: fresh });
  for (const { name, data } of files) {
    assert.ok(data.equals(fs.readFileSync(path.join(fresh, ...name.split('/')))), `${name} in the bundle matches a fresh build`);
  }

  const unpacked = path.join(work, 'Claude Extensions', 'unpacked biclutch');
  for (const { name, data } of files) {
    const target = path.join(unpacked, ...name.split('/'));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, data);
  }
  await assertBundleWorks(unpacked, 'packed');
});
