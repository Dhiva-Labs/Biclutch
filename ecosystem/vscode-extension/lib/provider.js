'use strict';

// Makes Biclutch's MCP server available to the editor's agents.
//
// - VS Code 1.101 and later (and forks that kept the API): the stable
//   `vscode.lm.registerMcpServerDefinitionProvider`, with the provider id
//   declared under `contributes.mcpServerDefinitionProviders` in package.json,
//   returning one `vscode.McpStdioServerDefinition`.
// - Cursor: its own `vscode.cursor.mcp.registerServer`, the way Cursor
//   documents for extensions. Only one of the two is used in any editor, so
//   Biclutch is never listed twice.
// - Anything else: nothing is registered; setup help explains the manual way.
//
// Takes the `vscode` module as an argument so tests can pass a fake one.

const { SERVER_LABEL, SERVER_NAME, RUN_AS_NODE_VAR } = require('./launch');

// Must equal contributes.mcpServerDefinitionProviders[0].id in package.json.
const PROVIDER_ID = 'biclutch';

function hasStandardApi(vscode) {
  return Boolean(vscode.lm
    && typeof vscode.lm.registerMcpServerDefinitionProvider === 'function'
    && typeof vscode.McpStdioServerDefinition === 'function');
}

function hasCursorApi(vscode) {
  const mcp = vscode.cursor && vscode.cursor.mcp;
  return Boolean(mcp && typeof mcp.registerServer === 'function' && typeof mcp.unregisterServer === 'function');
}

/** Which registration this editor gets: 'cursor', 'vscode' or 'none'. */
function pickApi(vscode) {
  if (hasCursorApi(vscode)) return 'cursor';
  if (hasStandardApi(vscode)) return 'vscode';
  return 'none';
}

/**
 * The server as a `vscode.McpStdioServerDefinition`. Its env is laid over the
 * extension host's own; null removes ELECTRON_RUN_AS_NODE (vscode.d.ts).
 */
function toDefinition(vscode, launch) {
  const env = { ...launch.env, [RUN_AS_NODE_VAR]: null };
  const definition = new vscode.McpStdioServerDefinition(SERVER_LABEL, launch.command, [...launch.args], env);
  if (launch.cwd) definition.cwd = vscode.Uri.file(launch.cwd);
  return definition;
}

function registerWithVsCode(vscode, getLaunch) {
  const changed = new vscode.EventEmitter();
  const registration = vscode.lm.registerMcpServerDefinitionProvider(PROVIDER_ID, {
    onDidChangeMcpServerDefinitions: changed.event,
    // Called eagerly, so it must never ask the person anything. It only
    // reads this extension's settings.
    provideMcpServerDefinitions: () => [toDefinition(vscode, getLaunch())],
  });
  return {
    api: 'vscode',
    refresh: () => changed.fire(),
    dispose: () => {
      registration.dispose();
      changed.dispose();
    },
  };
}

function registerWithCursor(vscode, getLaunch, log) {
  const mcp = vscode.cursor.mcp;
  // Typed as returning void, but the calls may return a promise; a failure is
  // logged, never thrown into the editor.
  const attempt = (what, fn) => {
    const fail = (err) => log(`Could not ${what} the Biclutch server in Cursor: ${(err && err.message) || err}`);
    try {
      const result = fn();
      if (result && typeof result.then === 'function') result.then(undefined, fail);
    } catch (err) {
      fail(err);
    }
  };
  const register = () => {
    const launch = getLaunch();
    // Cursor lays this env over its extension host's, which has
    // ELECTRON_RUN_AS_NODE=1, and takes strings only. Electron ignores an
    // empty value on Linux and macOS; on Windows it is no worse than "1".
    const env = { ...launch.env, [RUN_AS_NODE_VAR]: '' };
    attempt('register', () => mcp.registerServer({
      name: SERVER_NAME,
      server: { command: launch.command, args: [...launch.args], env },
    }));
  };
  const unregister = () => attempt('unregister', () => mcp.unregisterServer(SERVER_NAME));
  register();
  return {
    api: 'cursor',
    refresh: () => {
      unregister();
      register();
    },
    dispose: unregister,
  };
}

/**
 * Registers Biclutch's server with whatever this editor offers.
 *
 * @param {object} vscode the `vscode` module
 * @param {{ getLaunch: () => { command: string, args: string[], env: object, cwd?: string },
 *           log?: (text: string) => void }} options
 * @returns {{ api: 'vscode' | 'cursor' | 'none', refresh(): void, dispose(): void }}
 *   `refresh` re-reads the launch settings.
 */
function registerServer(vscode, { getLaunch, log = () => {} }) {
  if (typeof getLaunch !== 'function') throw new TypeError('getLaunch must be a function.');
  const api = pickApi(vscode);
  if (api === 'cursor') return registerWithCursor(vscode, getLaunch, log);
  if (api === 'vscode') return registerWithVsCode(vscode, getLaunch);
  return { api: 'none', refresh: () => {}, dispose: () => {} };
}

module.exports = {
  PROVIDER_ID,
  pickApi,
  toDefinition,
  registerServer,
};
