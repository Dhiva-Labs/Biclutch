'use strict';

// Runs inside a real VS Code extension host, started by scripts/host-smoke.js
// with --extensionTestsPath. Checks the extension end to end and writes what
// it saw as JSON to BICLUTCH_HOST_OUT; the smoke script judges the result.

const fs = require('fs');
// Only resolvable inside the extension host.
const vscode = require('vscode');

const EXTENSION_ID = 'dhiva-labs.biclutch';
// How VS Code names a server from an extension's provider: <extension id>/<label>.
const SERVER_ID = `${EXTENSION_ID}/Biclutch`;

function withTimeout(promise, ms, what) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms} ms`)), ms); }),
  ]).finally(() => clearTimeout(timer));
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function run() {
  // The extension host sets ELECTRON_RUN_AS_NODE; the extension must remove it.
  const out = {
    vscodeVersion: vscode.version, appName: vscode.env.appName, hostRunAsNode: process.env.ELECTRON_RUN_AS_NODE || null, steps: {},
  };
  const save = () => fs.writeFileSync(process.env.BICLUTCH_HOST_OUT, JSON.stringify(out, null, 2));
  const step = async (name, fn) => {
    try {
      out.steps[name] = { ok: true, value: await fn() };
    } catch (err) {
      out.steps[name] = { ok: false, error: (err && err.stack) || String(err) };
    }
    save();
  };

  await step('activate', async () => {
    const ext = vscode.extensions.getExtension(EXTENSION_ID);
    if (!ext) throw new Error(`${EXTENSION_ID} is not installed`);
    const exports = await ext.activate();
    return { isActive: ext.isActive, exports, extensionKind: ext.extensionKind };
  });

  await step('commands', async () => {
    const all = await vscode.commands.getCommands(true);
    return all.filter((id) => id.startsWith('biclutch.'));
  });

  await step('mcpCommands', async () => {
    const all = await vscode.commands.getCommands(true);
    return all.filter((id) => id.startsWith('workbench.mcp.')).sort();
  });

  await step('checkConnection', async () => {
    const result = await withTimeout(vscode.commands.executeCommand('biclutch.checkConnection'), 60000, 'checkConnection');
    return {
      ok: result.ok, kind: result.kind, message: result.message, toolCount: result.toolCount, serverInfo: result.serverInfo, stderr: result.stderr,
    };
  });

  await step('showSetupHelp', async () => {
    await withTimeout(vscode.commands.executeCommand('biclutch.showSetupHelp'), 15000, 'showSetupHelp');
    await sleep(1000);
    const tabs = vscode.window.tabGroups.all.flatMap((g) => g.tabs).map((t) => t.label);
    return tabs;
  });

  await step('startServers', async () => {
    // The editor calls the provider shortly after activation.
    await sleep(3000);
    await withTimeout(vscode.commands.executeCommand('workbench.mcp.startServer', SERVER_ID, { waitForLiveTools: true }), 60000, 'startServer');
    return true;
  });

  await step('tools', async () => {
    const deadline = Date.now() + 45000;
    let tools = [];
    while (Date.now() < deadline) {
      tools = vscode.lm.tools.filter((t) => /list_tabs|biclutch/i.test(`${t.name} ${(t.tags || []).join(' ')}`));
      if (tools.length) break;
      await sleep(500);
    }
    return { matching: tools.map((t) => ({ name: t.name, tags: t.tags })), total: vscode.lm.tools.length, sample: vscode.lm.tools.slice(0, 15).map((t) => t.name) };
  });

  await step('invokeTool', async () => {
    const tool = vscode.lm.tools.find((t) => /list_tabs/.test(t.name));
    if (!tool) throw new Error('no list_tabs tool to invoke');
    const result = await withTimeout(vscode.lm.invokeTool(tool.name, { input: {}, toolInvocationToken: undefined }), 30000, 'invokeTool');
    return result.content.map((part) => (typeof part.value === 'string' ? part.value : JSON.stringify(part)));
  });

  save();
}

module.exports = { run };
