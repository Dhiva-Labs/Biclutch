'use strict';

// A stand-in for the `vscode` module, with just what this extension uses.
// Records every call so tests can check what the extension asked for.

const path = require('path');

class FakeUri {
  constructor(fsPath) {
    this.scheme = 'file';
    this.fsPath = fsPath;
    this.path = fsPath.split(path.sep).join('/');
  }

  static file(fsPath) {
    return new FakeUri(fsPath);
  }

  static joinPath(base, ...parts) {
    return new FakeUri(path.join(base.fsPath, ...parts));
  }

  toString() {
    return `file://${this.path}`;
  }
}

class FakeEventEmitter {
  constructor() {
    this.listeners = new Set();
    this.disposed = false;
    this.fired = 0;
    this.event = (listener) => {
      this.listeners.add(listener);
      return { dispose: () => this.listeners.delete(listener) };
    };
  }

  fire(value) {
    this.fired += 1;
    for (const listener of [...this.listeners]) listener(value);
  }

  dispose() {
    this.disposed = true;
    this.listeners.clear();
  }
}

/** Mirrors the stable vscode.d.ts constructor (VS Code 1.101+). */
class FakeMcpStdioServerDefinition {
  constructor(label, command, args, env, version) {
    this.label = label;
    this.command = command;
    this.args = args || [];
    this.env = env || {};
    this.version = version;
    this.cwd = undefined;
  }
}

/**
 * @param {{ lm?: boolean, cursor?: boolean | object, config?: object, appName?: string,
 *           messageChoice?: string, previewFails?: boolean, mcpWorkbench?: boolean }} [options]
 *   `lm`: offer vscode.lm.registerMcpServerDefinitionProvider (default true).
 *   `cursor`: offer vscode.cursor.mcp (true, or an object to use as it).
 *   `config`: values for the `biclutch` settings section.
 *   `mcpWorkbench`: VS Code's own MCP commands exist (default true).
 */
function createFakeVscode(options = {}) {
  const {
    lm = true, cursor = false, appName = 'Visual Studio Code', messageChoice, previewFails = false, mcpWorkbench = true,
  } = options;
  const config = { ...(options.config || {}) };
  const calls = {
    providers: [],
    commands: new Map(),
    executed: [],
    messages: [],
    progress: [],
    outputChannels: [],
    openedDocuments: [],
    shownDocuments: [],
    cursorRegistered: [],
    cursorUnregistered: [],
    emitters: [],
  };
  const configListeners = new Set();

  const vscode = {
    Uri: FakeUri,
    // Records every emitter made, so tests can check that it was disposed.
    EventEmitter: class extends FakeEventEmitter {
      constructor() {
        super();
        calls.emitters.push(this);
      }
    },
    ProgressLocation: { SourceControl: 1, Window: 10, Notification: 15 },
    env: { appName },
    workspace: {
      getConfiguration(section) {
        return {
          get(key, fallback) {
            const value = config[`${section}.${key}`];
            return value === undefined ? fallback : value;
          },
        };
      },
      onDidChangeConfiguration(listener) {
        configListeners.add(listener);
        return { dispose: () => configListeners.delete(listener) };
      },
      async openTextDocument(uri) {
        calls.openedDocuments.push(uri);
        return { uri };
      },
    },
    window: {
      createOutputChannel(name) {
        const channel = {
          name,
          lines: [],
          shown: 0,
          appendLine(line) { this.lines.push(line); },
          show() { this.shown += 1; },
          dispose() { this.disposed = true; },
        };
        calls.outputChannels.push(channel);
        return channel;
      },
      async withProgress(opts, task) {
        const cancelListeners = new Set();
        const token = {
          isCancellationRequested: false,
          onCancellationRequested(listener) {
            cancelListeners.add(listener);
            return { dispose: () => cancelListeners.delete(listener) };
          },
        };
        const entry = {
          options: opts,
          cancel() {
            token.isCancellationRequested = true;
            for (const listener of [...cancelListeners]) listener();
          },
        };
        calls.progress.push(entry);
        return task({ report() {} }, token);
      },
      showInformationMessage(message, ...items) {
        calls.messages.push({ type: 'info', message, items });
        return Promise.resolve(messageChoice);
      },
      showWarningMessage(message, ...items) {
        calls.messages.push({ type: 'warning', message, items });
        return Promise.resolve(messageChoice);
      },
      showErrorMessage(message, ...items) {
        calls.messages.push({ type: 'error', message, items });
        return Promise.resolve(messageChoice);
      },
      async showTextDocument(doc, opts) {
        calls.shownDocuments.push({ doc, opts });
      },
    },
    commands: {
      registerCommand(id, handler) {
        if (calls.commands.has(id)) throw new Error(`command '${id}' already exists`);
        calls.commands.set(id, handler);
        return { dispose: () => calls.commands.delete(id) };
      },
      async getCommands() {
        const builtIn = ['markdown.showPreview', 'workbench.action.openSettings'];
        if (mcpWorkbench) builtIn.push('workbench.mcp.listServer', 'workbench.mcp.startServer');
        return [...builtIn, ...calls.commands.keys()];
      },
      async executeCommand(id, ...args) {
        calls.executed.push({ id, args });
        if (calls.commands.has(id)) return calls.commands.get(id)(...args);
        if (id === 'markdown.showPreview' && !previewFails) return undefined;
        throw new Error(`command '${id}' not found`);
      },
    },
  };

  if (lm) {
    vscode.McpStdioServerDefinition = FakeMcpStdioServerDefinition;
    vscode.lm = {
      registerMcpServerDefinitionProvider(id, provider) {
        const entry = { id, provider, disposed: false };
        calls.providers.push(entry);
        return { dispose: () => { entry.disposed = true; } };
      },
    };
  }

  if (cursor) {
    vscode.cursor = {
      mcp: typeof cursor === 'object' ? cursor : {
        registerServer(serverConfig) {
          calls.cursorRegistered.push(serverConfig);
        },
        unregisterServer(name) {
          calls.cursorUnregistered.push(name);
        },
      },
    };
  }

  /** Changes settings and tells listeners, like the editor does. */
  function setConfig(key, value) {
    config[key] = value;
    const section = key.split('.')[0];
    const event = { affectsConfiguration: (s) => s === section || s === key };
    for (const listener of [...configListeners]) listener(event);
  }

  /** Fires a settings change for another extension's section. */
  function changeOtherConfig(key) {
    const event = { affectsConfiguration: (s) => s === key || key.startsWith(`${s}.`) };
    for (const listener of [...configListeners]) listener(event);
  }

  return { vscode, calls, setConfig, changeOtherConfig };
}

/** An ExtensionContext for an extension installed at `extensionPath`. */
function createFakeContext(extensionPath, { version = '0.1.0', globalState = {} } = {}) {
  const state = { ...globalState };
  return {
    extensionPath,
    extensionUri: FakeUri.file(extensionPath),
    extension: { packageJSON: { version } },
    subscriptions: [],
    globalState: {
      get: (key, fallback) => (key in state ? state[key] : fallback),
      update: async (key, value) => { state[key] = value; },
      _state: state,
    },
  };
}

module.exports = { createFakeVscode, createFakeContext, FakeUri, FakeMcpStdioServerDefinition };
