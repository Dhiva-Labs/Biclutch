'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { createFakeVscode, FakeMcpStdioServerDefinition } = require('../testing/fake-vscode');
const { registerServer, pickApi, PROVIDER_ID } = require('../lib/provider');
const pkg = require('../package.json');

const EXT_DIR = path.join(path.sep, 'ext', 'dhiva-labs.biclutch-0.1.0');

function launchOf(overrides = {}) {
  return { command: 'npx', args: ['-y', 'biclutch-mcp'], env: {}, cwd: EXT_DIR, ...overrides };
}

test('the provider id is the one package.json contributes', () => {
  const contributed = pkg.contributes.mcpServerDefinitionProviders;
  assert.strictEqual(contributed.length, 1);
  assert.strictEqual(contributed[0].id, PROVIDER_ID);
});

test('VS Code: registers one provider that returns a McpStdioServerDefinition for the bridge', async () => {
  const { vscode, calls } = createFakeVscode();
  const registration = registerServer(vscode, { getLaunch: () => launchOf() });
  assert.strictEqual(registration.api, 'vscode');
  assert.strictEqual(calls.providers.length, 1);
  const { id, provider } = calls.providers[0];
  assert.strictEqual(id, 'biclutch');
  assert.strictEqual(typeof provider.onDidChangeMcpServerDefinitions, 'function');

  const servers = await provider.provideMcpServerDefinitions({ isCancellationRequested: false });
  assert.strictEqual(servers.length, 1);
  const server = servers[0];
  assert.ok(server instanceof FakeMcpStdioServerDefinition);
  assert.strictEqual(server.label, 'Biclutch');
  assert.strictEqual(server.command, 'npx');
  assert.deepStrictEqual(server.args, ['-y', 'biclutch-mcp']);
  // null removes the editor's ELECTRON_RUN_AS_NODE, which would make the
  // Biclutch app (Electron) start as plain Node.
  assert.deepStrictEqual(server.env, { ELECTRON_RUN_AS_NODE: null });
  assert.strictEqual(server.cwd.fsPath, EXT_DIR);
  // No token, port or URL anywhere in what the editor gets.
  assert.doesNotMatch(JSON.stringify(server), /token|127\.0\.0\.1|Bearer/i);
});

test('VS Code: each call reads the launch again; refresh fires the change event', async () => {
  const { vscode, calls } = createFakeVscode();
  let launch = launchOf();
  const registration = registerServer(vscode, { getLaunch: () => launch });
  const { provider } = calls.providers[0];
  let changes = 0;
  provider.onDidChangeMcpServerDefinitions(() => { changes += 1; });

  launch = launchOf({ command: '/snap/bin/biclutch', args: ['--mcp-stdio'], env: { BICLUTCH_SETTINGS: '/p/settings.json' } });
  registration.refresh();
  assert.strictEqual(changes, 1);
  const [server] = await provider.provideMcpServerDefinitions({});
  assert.strictEqual(server.command, '/snap/bin/biclutch');
  assert.deepStrictEqual(server.args, ['--mcp-stdio']);
  assert.deepStrictEqual(server.env, { BICLUTCH_SETTINGS: '/p/settings.json', ELECTRON_RUN_AS_NODE: null });
});

test('VS Code: the definition gets copies, so the editor cannot change the launch settings', async () => {
  const { vscode, calls } = createFakeVscode();
  const launch = launchOf();
  registerServer(vscode, { getLaunch: () => launch });
  const [server] = await calls.providers[0].provider.provideMcpServerDefinitions({});
  server.args.push('--extra');
  server.env.X = '1';
  assert.deepStrictEqual(launch.args, ['-y', 'biclutch-mcp']);
  assert.deepStrictEqual(launch.env, {});
});

test('VS Code: dispose unregisters the provider and the emitter', () => {
  const { vscode, calls } = createFakeVscode();
  const registration = registerServer(vscode, { getLaunch: () => launchOf() });
  assert.strictEqual(calls.emitters.length, 1);
  assert.strictEqual(calls.emitters[0].disposed, false);
  registration.dispose();
  assert.strictEqual(calls.providers[0].disposed, true);
  assert.strictEqual(calls.emitters[0].disposed, true);
});

test('VS Code: no cwd in the launch leaves the definition without one', async () => {
  const { vscode, calls } = createFakeVscode();
  registerServer(vscode, { getLaunch: () => launchOf({ cwd: undefined }) });
  const [server] = await calls.providers[0].provider.provideMcpServerDefinitions({});
  assert.strictEqual(server.cwd, undefined);
});

test('Cursor: uses vscode.cursor.mcp.registerServer only, never both APIs', () => {
  const { vscode, calls } = createFakeVscode({ lm: true, cursor: true });
  assert.strictEqual(pickApi(vscode), 'cursor');
  const registration = registerServer(vscode, { getLaunch: () => launchOf() });
  assert.strictEqual(registration.api, 'cursor');
  assert.strictEqual(calls.providers.length, 0);
  assert.deepStrictEqual(calls.cursorRegistered, [{
    name: 'biclutch',
    // Cursor's env takes strings only; Electron ignores an empty value (Linux, macOS).
    server: { command: 'npx', args: ['-y', 'biclutch-mcp'], env: { ELECTRON_RUN_AS_NODE: '' } },
  }]);
});

test('Cursor: refresh unregisters and registers again with the new settings; dispose unregisters', () => {
  const { vscode, calls } = createFakeVscode({ lm: false, cursor: true });
  let launch = launchOf();
  const registration = registerServer(vscode, { getLaunch: () => launch });
  launch = launchOf({ command: 'C:\\Biclutch\\Biclutch.exe', args: ['--mcp-stdio'] });
  registration.refresh();
  assert.deepStrictEqual(calls.cursorUnregistered, ['biclutch']);
  assert.strictEqual(calls.cursorRegistered.length, 2);
  assert.deepStrictEqual(calls.cursorRegistered[1].server, { command: 'C:\\Biclutch\\Biclutch.exe', args: ['--mcp-stdio'], env: { ELECTRON_RUN_AS_NODE: '' } });
  registration.dispose();
  assert.deepStrictEqual(calls.cursorUnregistered, ['biclutch', 'biclutch']);
});

test('Cursor: a throwing or rejecting registerServer is logged, not thrown', async () => {
  const logged = [];
  const { vscode } = createFakeVscode({
    lm: false,
    cursor: {
      registerServer() { throw new Error('boom'); },
      unregisterServer() { return Promise.reject(new Error('later')); },
    },
  });
  const registration = registerServer(vscode, { getLaunch: () => launchOf(), log: (t) => logged.push(t) });
  registration.dispose();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepStrictEqual(logged, [
    'Could not register the Biclutch server in Cursor: boom',
    'Could not unregister the Biclutch server in Cursor: later',
  ]);
});

test('an editor without either API gets no registration', () => {
  const { vscode, calls } = createFakeVscode({ lm: false });
  const registration = registerServer(vscode, { getLaunch: () => launchOf() });
  assert.strictEqual(registration.api, 'none');
  registration.refresh();
  registration.dispose();
  assert.strictEqual(calls.providers.length, 0);
});

test('a half-present standard API (no McpStdioServerDefinition) counts as missing', () => {
  const { vscode } = createFakeVscode();
  delete vscode.McpStdioServerDefinition;
  assert.strictEqual(pickApi(vscode), 'none');
});

test('getLaunch is required', () => {
  const { vscode } = createFakeVscode();
  assert.throws(() => registerServer(vscode, {}), /getLaunch/);
});
