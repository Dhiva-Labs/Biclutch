'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const pkg = require('../package.json');

const EXT_DIR = path.join(__dirname, '..');

test('identity: publisher, name, version, license, icon', () => {
  assert.strictEqual(pkg.publisher, 'dhiva-labs');
  assert.strictEqual(pkg.name, 'biclutch');
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/);
  assert.strictEqual(pkg.license, 'MIT');
  const icon = fs.readFileSync(path.join(EXT_DIR, pkg.icon));
  // PNG signature and a 128x128 IHDR.
  assert.deepStrictEqual([...icon.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.strictEqual(icon.readUInt32BE(16), 128);
  assert.strictEqual(icon.readUInt32BE(20), 128);
  for (const file of ['README.md', 'CHANGELOG.md', 'LICENSE', 'media/setup.md', pkg.main]) {
    assert.ok(fs.existsSync(path.join(EXT_DIR, file)), file);
  }
});

test('engines.vscode is 1.101, where the MCP server definition API became stable', () => {
  assert.strictEqual(pkg.engines.vscode, '^1.101.0');
});

test('no runtime dependencies and no build step', () => {
  assert.strictEqual(pkg.dependencies, undefined);
  assert.strictEqual(pkg.devDependencies, undefined);
  assert.strictEqual(pkg.scripts['vscode:prepublish'], undefined);
});

test('runs on the person\'s own machine, where Biclutch runs, also in remote windows', () => {
  assert.deepStrictEqual(pkg.extensionKind, ['ui']);
  assert.ok(!('browser' in pkg), 'no web build: the bridge needs Node');
});

test('the MCP provider contribution has only the keys VS Code allows', () => {
  const providers = pkg.contributes.mcpServerDefinitionProviders;
  assert.deepStrictEqual(providers, [{ id: 'biclutch', label: 'Biclutch' }]);
});

test('commands are in the Biclutch category', () => {
  assert.deepStrictEqual(pkg.contributes.commands, [
    { command: 'biclutch.showSetupHelp', title: 'Show setup help', category: 'Biclutch' },
    { command: 'biclutch.checkConnection', title: 'Check connection', category: 'Biclutch' },
  ]);
});

test('settings that choose what runs can only come from local user settings, never a workspace or a remote', () => {
  const props = pkg.contributes.configuration.properties;
  assert.deepStrictEqual(Object.keys(props).sort(), ['biclutch.args', 'biclutch.command', 'biclutch.settingsFile']);
  for (const [key, schema] of Object.entries(props)) {
    // 'application': user settings only, and remote windows (SSH, WSL, dev
    // containers) use the local value. 'machine' would drop the local value
    // there and let the remote machine's settings pick what this UI extension
    // starts on the local computer.
    assert.strictEqual(schema.scope, 'application', key);
    assert.ok(schema.markdownDescription, key);
  }
  assert.strictEqual(props['biclutch.command'].default, 'npx');
  assert.deepStrictEqual(props['biclutch.args'].default, []);
  assert.strictEqual(props['biclutch.settingsFile'].default, '');
  // Linux installs whose browser needs --no-sandbox need it for the bridge too.
  assert.match(props['biclutch.args'].markdownDescription, /\["--mcp-stdio", "--no-sandbox"\]/);
});

test('.vscodeignore keeps tests, test helpers and scripts out of the package', () => {
  const ignore = fs.readFileSync(path.join(EXT_DIR, '.vscodeignore'), 'utf8').split(/\r?\n/);
  for (const entry of ['test/**', 'testing/**', 'scripts/**']) assert.ok(ignore.includes(entry), entry);
});

test('the help file and README tell Linux app users about --no-sandbox', () => {
  for (const file of ['README.md', 'media/setup.md']) {
    const text = fs.readFileSync(path.join(EXT_DIR, file), 'utf8').replace(/\s+/g, ' ');
    assert.match(text, /\["--mcp-stdio", "--no-sandbox"\]/, file);
  }
});

test('the help file and README never show a token or a port', () => {
  for (const file of ['README.md', 'media/setup.md']) {
    const text = fs.readFileSync(path.join(EXT_DIR, file), 'utf8');
    assert.doesNotMatch(text, /Bearer [0-9a-f]{16,}/, file);
    assert.doesNotMatch(text, /127\.0\.0\.1:\d+/, file);
  }
});
