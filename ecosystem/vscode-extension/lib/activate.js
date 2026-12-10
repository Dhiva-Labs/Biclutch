'use strict';

// Wires the extension into the editor: registers Biclutch's MCP server and the
// two commands. Takes the `vscode` module as an argument (extension.js passes
// the real one, tests a fake).

const { launchFromConfig } = require('./launch');
const { registerServer } = require('./provider');
const { checkConnection, describeResult } = require('./check');

const CONFIG_SECTION = 'biclutch';
const COMMANDS = Object.freeze({
  showSetupHelp: 'biclutch.showSetupHelp',
  checkConnection: 'biclutch.checkConnection',
});
const HELP_FILE = ['media', 'setup.md'];
const NOTICE_KEY = 'biclutch.unsupportedNoticeShown';
// VS Code's own MCP commands. An editor that kept the extension API but
// dropped these (Google Antigravity, for one) accepts the provider and never
// starts the server.
const MCP_WORKBENCH_COMMANDS = ['workbench.mcp.listServer', 'workbench.mcp.showInstalledServers', 'workbench.mcp.addConfiguration'];
const SHOW_HELP = 'Show setup help';
const SHOW_DETAILS = 'Show details';

function errorText(err) {
  return (err && err.message) || String(err);
}

/** The bridge's command line from this extension's settings (user settings only). */
function readLaunch(vscode, context) {
  const config = vscode.workspace.getConfiguration(CONFIG_SECTION);
  return launchFromConfig({
    command: config.get('command'),
    args: config.get('args'),
    settingsFile: config.get('settingsFile'),
  }, { cwd: context.extensionPath });
}

/** Opens media/setup.md as a rendered preview, or as text where there is no preview. */
async function showSetupHelp(vscode, context) {
  const uri = vscode.Uri.joinPath(context.extensionUri, ...HELP_FILE);
  try {
    await vscode.commands.executeCommand('markdown.showPreview', uri);
  } catch {
    const doc = await vscode.workspace.openTextDocument(uri);
    await vscode.window.showTextDocument(doc, { preview: true });
  }
}

function extensionVersion(context) {
  const pkg = context.extension && context.extension.packageJSON;
  return (pkg && typeof pkg.version === 'string' && pkg.version) || '0.0.0';
}

/**
 * Runs the check with a cancellable progress notification, logs the details,
 * shows the outcome and resolves the result (for tests and other extensions).
 */
async function runCheckCommand(vscode, context, { output, check = checkConnection }) {
  const launch = readLaunch(vscode, context);
  let result;
  try {
    result = await vscode.window.withProgress({
      location: vscode.ProgressLocation.Notification,
      title: 'Biclutch: checking the connection',
      cancellable: true,
    }, async (_progress, token) => {
      const controller = new AbortController();
      const subscription = token.onCancellationRequested(() => controller.abort());
      try {
        return await check({
          ...launch,
          signal: controller.signal,
          clientInfo: { name: 'biclutch-vscode', version: extensionVersion(context) },
        });
      } finally {
        subscription.dispose();
      }
    });
  } catch (err) {
    const channel = output();
    channel.appendLine(`[${new Date().toISOString()}] Check connection failed: ${(err && err.stack) || err}`);
    vscode.window.showErrorMessage(`Biclutch: the check could not run: ${errorText(err)}`);
    return { ok: false, kind: 'internal-error', message: errorText(err) };
  }

  const channel = output();
  channel.appendLine(`[${new Date().toISOString()}] Check connection`);
  for (const line of describeResult(result, launch)) channel.appendLine(line);
  channel.appendLine('');

  // Not awaited: the command resolves without waiting for the person to
  // dismiss the notification.
  if (result.ok) {
    vscode.window.showInformationMessage(`Biclutch: ${result.message}`);
  } else if (result.kind !== 'cancelled') {
    vscode.window.showWarningMessage(`Biclutch: ${result.message}`, SHOW_HELP, SHOW_DETAILS).then((choice) => {
      if (choice === SHOW_HELP) return showSetupHelp(vscode, context);
      if (choice === SHOW_DETAILS) channel.show(true);
      return undefined;
    }).then(undefined, () => { /* the notification went away */ });
  }
  return result;
}

/** Whether the editor has VS Code's MCP commands, so something runs the provider's servers. */
async function runsProviderServers(vscode) {
  try {
    const commands = await vscode.commands.getCommands(true);
    return MCP_WORKBENCH_COMMANDS.some((id) => commands.includes(id));
  } catch {
    return true;
  }
}

/**
 * Once per install, where the editor's agents won't get the server from this
 * extension: `reason` is 'none' (no API at all) or 'unused' (the API is there
 * but nothing in the editor starts the servers).
 */
function showUnsupportedNotice(vscode, context, reason) {
  if (context.globalState.get(NOTICE_KEY)) return;
  Promise.resolve(context.globalState.update(NOTICE_KEY, true)).then(undefined, () => {});
  const app = (vscode.env && vscode.env.appName) || 'This editor';
  const text = reason === 'none'
    ? `Biclutch: ${app} does not let extensions add MCP servers, so Biclutch was not added for its agents. Setup help shows how to add it yourself.`
    : `Biclutch: ${app} does not seem to run MCP servers from extensions. If its agent doesn't list Biclutch, add it with Biclutch's Connect your AI apps page, or as setup help shows.`;
  vscode.window.showInformationMessage(text, SHOW_HELP)
    .then((choice) => (choice === SHOW_HELP ? showSetupHelp(vscode, context) : undefined))
    .then(undefined, () => {});
}

/**
 * @param {object} vscode the `vscode` module
 * @param {object} context the ExtensionContext
 * @param {{ check?: Function }} [deps] test seams
 * @returns {{ api: 'vscode' | 'cursor' | 'none' }} which registration was used
 */
function activate(vscode, context, deps = {}) {
  let channel = null;
  const output = () => {
    if (!channel) {
      channel = vscode.window.createOutputChannel('Biclutch');
      context.subscriptions.push(channel);
    }
    return channel;
  };
  const log = (text) => output().appendLine(`[${new Date().toISOString()}] ${text}`);

  const registration = registerServer(vscode, { getLaunch: () => readLaunch(vscode, context), log });
  context.subscriptions.push(
    { dispose: () => registration.dispose() },
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration(CONFIG_SECTION)) registration.refresh();
    }),
    vscode.commands.registerCommand(COMMANDS.showSetupHelp, () => showSetupHelp(vscode, context)),
    vscode.commands.registerCommand(COMMANDS.checkConnection, () => runCheckCommand(vscode, context, {
      output,
      check: deps.check,
    })),
  );
  if (registration.api === 'none') {
    showUnsupportedNotice(vscode, context, 'none');
  } else if (registration.api === 'vscode') {
    runsProviderServers(vscode).then((runs) => {
      if (!runs) showUnsupportedNotice(vscode, context, 'unused');
    }, () => {});
  }
  return { api: registration.api };
}

module.exports = {
  activate,
  readLaunch,
  showSetupHelp,
  runCheckCommand,
  COMMANDS,
  CONFIG_SECTION,
  HELP_FILE,
};
