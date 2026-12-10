'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const { createFakeVscode, createFakeContext } = require('../testing/fake-vscode');
const { activate, COMMANDS, HELP_FILE } = require('../lib/activate');
const pkg = require('../package.json');

const EXT_DIR = path.join(__dirname, '..');

/** Loads extension.js with `require('vscode')` answered by the fake. */
function loadEntryPoint(fakeVscode) {
  const entry = require.resolve('../extension.js');
  delete require.cache[entry];
  const originalLoad = Module._load;
  Module._load = function load(request, ...rest) {
    if (request === 'vscode') return fakeVscode;
    return originalLoad.call(this, request, ...rest);
  };
  try {
    return require(entry);
  } finally {
    Module._load = originalLoad;
  }
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

test('extension.js activates with the vscode module and registers everything package.json declares', async () => {
  const fake = createFakeVscode();
  const ext = loadEntryPoint(fake.vscode);
  const context = createFakeContext(EXT_DIR);
  const result = ext.activate(context);
  assert.deepStrictEqual(result, { api: 'vscode' });

  const declared = pkg.contributes.commands.map((c) => c.command).sort();
  assert.deepStrictEqual([...fake.calls.commands.keys()].sort(), declared);
  assert.deepStrictEqual(Object.values(COMMANDS).sort(), declared);
  assert.strictEqual(fake.calls.providers.length, 1);
  assert.strictEqual(fake.calls.providers[0].id, pkg.contributes.mcpServerDefinitionProviders[0].id);

  const [server] = await fake.calls.providers[0].provider.provideMcpServerDefinitions({});
  assert.strictEqual(server.command, 'npx');
  assert.deepStrictEqual(server.args, ['-y', 'biclutch-mcp']);
  assert.strictEqual(server.cwd.fsPath, EXT_DIR);

  // Nothing shown at startup in an editor that supports the API.
  assert.deepStrictEqual(fake.calls.messages, []);
  assert.strictEqual(fake.calls.outputChannels.length, 0);

  for (const d of context.subscriptions) d.dispose();
  assert.strictEqual(fake.calls.commands.size, 0);
  assert.strictEqual(fake.calls.providers[0].disposed, true);
  ext.deactivate();
});

test('changing a biclutch setting refreshes the server; other settings do not', async () => {
  const fake = createFakeVscode({ config: { 'biclutch.command': 'npx', 'biclutch.args': [] } });
  activate(fake.vscode, createFakeContext(EXT_DIR));
  const { provider } = fake.calls.providers[0];
  let changes = 0;
  provider.onDidChangeMcpServerDefinitions(() => { changes += 1; });

  fake.changeOtherConfig('editor.fontSize');
  assert.strictEqual(changes, 0);

  fake.setConfig('biclutch.command', '/snap/bin/biclutch');
  assert.strictEqual(changes, 1);
  const [server] = await provider.provideMcpServerDefinitions({});
  assert.strictEqual(server.command, '/snap/bin/biclutch');
  assert.deepStrictEqual(server.args, ['--mcp-stdio']);

  fake.setConfig('biclutch.settingsFile', '/p/settings.json');
  assert.strictEqual(changes, 2);
  const [again] = await provider.provideMcpServerDefinitions({});
  assert.deepStrictEqual(again.env, { BICLUTCH_SETTINGS: '/p/settings.json', ELECTRON_RUN_AS_NODE: null });
});

test('Cursor: activation registers through vscode.cursor.mcp and settings changes re-register', () => {
  const fake = createFakeVscode({ cursor: true });
  const result = activate(fake.vscode, createFakeContext(EXT_DIR));
  assert.deepStrictEqual(result, { api: 'cursor' });
  assert.strictEqual(fake.calls.providers.length, 0);
  assert.strictEqual(fake.calls.cursorRegistered.length, 1);
  fake.setConfig('biclutch.args', ['-y', 'biclutch-mcp@0.1.0']);
  assert.deepStrictEqual(fake.calls.cursorUnregistered, ['biclutch']);
  assert.deepStrictEqual(fake.calls.cursorRegistered[1].server.args, ['-y', 'biclutch-mcp@0.1.0']);
});

test('Show setup help opens media/setup.md in the markdown preview', async () => {
  const fake = createFakeVscode();
  activate(fake.vscode, createFakeContext(EXT_DIR));
  await fake.vscode.commands.executeCommand(COMMANDS.showSetupHelp);
  const preview = fake.calls.executed.find((e) => e.id === 'markdown.showPreview');
  assert.ok(preview);
  const helpPath = path.join(EXT_DIR, ...HELP_FILE);
  assert.strictEqual(preview.args[0].fsPath, helpPath);
  assert.ok(fs.existsSync(helpPath));
  assert.strictEqual(fake.calls.shownDocuments.length, 0);
});

test('Show setup help falls back to a text editor without the markdown preview', async () => {
  const fake = createFakeVscode({ previewFails: true });
  activate(fake.vscode, createFakeContext(EXT_DIR));
  await fake.vscode.commands.executeCommand(COMMANDS.showSetupHelp);
  assert.strictEqual(fake.calls.openedDocuments[0].fsPath, path.join(EXT_DIR, ...HELP_FILE));
  assert.strictEqual(fake.calls.shownDocuments.length, 1);
});

test('Check connection passes the launch to the check, logs it and shows a success message', async () => {
  const fake = createFakeVscode({ config: { 'biclutch.settingsFile': '/p/settings.json' } });
  const seen = [];
  const check = async (opts) => {
    seen.push(opts);
    return {
      ok: true,
      kind: 'connected',
      message: 'Connected: Biclutch 1.2.3 answered with 14 tools.',
      commandLine: 'npx -y biclutch-mcp',
      serverInfo: { name: 'biclutch', version: '1.2.3' },
      toolCount: 14,
      stderr: [],
      stdoutNoise: [],
    };
  };
  activate(fake.vscode, createFakeContext(EXT_DIR, { version: '0.1.0' }), { check });
  const result = await fake.vscode.commands.executeCommand(COMMANDS.checkConnection);
  assert.strictEqual(result.ok, true);

  assert.strictEqual(seen.length, 1);
  assert.strictEqual(seen[0].command, 'npx');
  assert.deepStrictEqual(seen[0].args, ['-y', 'biclutch-mcp']);
  assert.deepStrictEqual(seen[0].env, { BICLUTCH_SETTINGS: '/p/settings.json' });
  assert.strictEqual(seen[0].cwd, EXT_DIR);
  assert.deepStrictEqual(seen[0].clientInfo, { name: 'biclutch-vscode', version: '0.1.0' });
  assert.ok(seen[0].signal instanceof AbortSignal);

  assert.strictEqual(fake.calls.progress.length, 1);
  assert.strictEqual(fake.calls.progress[0].options.cancellable, true);
  assert.strictEqual(fake.calls.progress[0].options.location, fake.vscode.ProgressLocation.Notification);
  assert.deepStrictEqual(fake.calls.messages, [{ type: 'info', message: 'Biclutch: Connected: Biclutch 1.2.3 answered with 14 tools.', items: [] }]);
  const log = fake.calls.outputChannels[0].lines.join('\n');
  assert.match(log, /Command: npx -y biclutch-mcp/);
  assert.match(log, /BICLUTCH_SETTINGS: \/p\/settings\.json/);
  assert.match(log, /Server: biclutch 1\.2\.3/);
});

test('Check connection: a problem shows a warning with help and details buttons', async () => {
  const fake = createFakeVscode({ messageChoice: 'Show details' });
  const check = async () => ({
    ok: false,
    kind: 'agents-off',
    message: 'Biclutch is set to Just browse.',
    commandLine: 'npx -y biclutch-mcp',
    stderr: ['initialize: Browse with agents is off (mode is "browse").'],
    stdoutNoise: [],
  });
  activate(fake.vscode, createFakeContext(EXT_DIR), { check });
  const result = await fake.vscode.commands.executeCommand(COMMANDS.checkConnection);
  assert.strictEqual(result.kind, 'agents-off');
  assert.deepStrictEqual(fake.calls.messages, [{
    type: 'warning',
    message: 'Biclutch: Biclutch is set to Just browse.',
    items: ['Show setup help', 'Show details'],
  }]);
  await tick();
  assert.strictEqual(fake.calls.outputChannels[0].shown, 1);
  assert.match(fake.calls.outputChannels[0].lines.join('\n'), /Browse with agents is off/);
});

test('Check connection: cancelling the progress aborts the check and shows nothing', async () => {
  const fake = createFakeVscode();
  const check = ({ signal }) => new Promise((resolve) => {
    signal.addEventListener('abort', () => resolve({
      ok: false, kind: 'cancelled', message: 'Check cancelled.', commandLine: 'npx -y biclutch-mcp', stderr: [], stdoutNoise: [],
    }));
  });
  activate(fake.vscode, createFakeContext(EXT_DIR), { check });
  const pending = fake.vscode.commands.executeCommand(COMMANDS.checkConnection);
  await tick();
  fake.calls.progress[0].cancel();
  const result = await pending;
  assert.strictEqual(result.kind, 'cancelled');
  assert.deepStrictEqual(fake.calls.messages, []);
});

test('Check connection: an unexpected failure is reported, not thrown', async () => {
  const fake = createFakeVscode();
  activate(fake.vscode, createFakeContext(EXT_DIR), { check: async () => { throw new Error('kaput'); } });
  const result = await fake.vscode.commands.executeCommand(COMMANDS.checkConnection);
  assert.deepStrictEqual(result, { ok: false, kind: 'internal-error', message: 'kaput' });
  assert.strictEqual(fake.calls.messages[0].type, 'error');
  assert.match(fake.calls.messages[0].message, /kaput/);
});

test('an editor with the API but without VS Code\'s MCP commands gets a one-time notice', async () => {
  const fake = createFakeVscode({ mcpWorkbench: false, appName: 'Antigravity' });
  const context = createFakeContext(EXT_DIR);
  assert.deepStrictEqual(activate(fake.vscode, context), { api: 'vscode' });
  // The provider is still registered, in case the editor uses it anyway.
  assert.strictEqual(fake.calls.providers.length, 1);
  await tick();
  assert.strictEqual(fake.calls.messages.length, 1);
  assert.match(fake.calls.messages[0].message, /Antigravity does not seem to run MCP servers from extensions/);
  assert.deepStrictEqual(fake.calls.messages[0].items, ['Show setup help']);

  const again = createFakeVscode({ mcpWorkbench: false });
  activate(again.vscode, createFakeContext(EXT_DIR, { globalState: context.globalState._state }));
  await tick();
  assert.strictEqual(again.calls.messages.length, 0);
});

test('VS Code with its MCP commands: no notice', async () => {
  const fake = createFakeVscode({ mcpWorkbench: true });
  activate(fake.vscode, createFakeContext(EXT_DIR));
  await tick();
  assert.deepStrictEqual(fake.calls.messages, []);
});

test('an editor without the API gets a one-time notice pointing to setup help', async () => {
  const fake = createFakeVscode({ lm: false, appName: 'Some Fork', messageChoice: 'Show setup help' });
  const context = createFakeContext(EXT_DIR);
  assert.deepStrictEqual(activate(fake.vscode, context), { api: 'none' });
  assert.strictEqual(fake.calls.messages.length, 1);
  assert.match(fake.calls.messages[0].message, /Some Fork does not let extensions add MCP servers/);
  await tick();
  await tick();
  assert.ok(fake.calls.executed.some((e) => e.id === 'markdown.showPreview'));

  // Second activation (next launch): no notice.
  for (const d of context.subscriptions) d.dispose();
  const again = createFakeVscode({ lm: false });
  const nextContext = createFakeContext(EXT_DIR, { globalState: context.globalState._state });
  activate(again.vscode, nextContext);
  assert.strictEqual(again.calls.messages.length, 0);
});
