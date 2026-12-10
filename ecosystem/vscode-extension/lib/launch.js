'use strict';

// How the editor starts Biclutch's stdio bridge: the biclutch.command,
// biclutch.args and biclutch.settingsFile settings turned into one command
// line. The extension never reads Biclutch's settings file or its token; only
// the bridge it starts does, on this computer.

const os = require('os');
const path = require('path');

// Shown in the editor's MCP server list.
const SERVER_LABEL = 'Biclutch';
// The name every app uses for Biclutch's server (Cursor's registerServer too).
const SERVER_NAME = 'biclutch';
const DEFAULT_COMMAND = 'npx';
const NPX_ARGS = Object.freeze(['-y', 'biclutch-mcp']);
// On Linux, where the browser has to run with --no-sandbox, the bridge needs
// it too: the person adds it to biclutch.args (README, setup help).
const APP_ARGS = Object.freeze(['--mcp-stdio']);
// Editors' extension hosts set this, and started with it the Biclutch app (an
// Electron binary) runs as plain Node and quits before any JSON-RPC. Every
// place that starts the bridge removes it; launchFromConfig's env never
// carries it, so it never reaches spawn as the string "null".
const RUN_AS_NODE_VAR = 'ELECTRON_RUN_AS_NODE';

/** The program's own name, lower case, without folders or a Windows/AppImage extension. */
function programName(command) {
  return path.win32.basename(command).toLowerCase().replace(/\.(exe|cmd|bat|appimage)$/, '');
}

function isNpx(command) {
  return programName(command) === 'npx';
}

/**
 * The Biclutch app itself: `biclutch`, `Biclutch.exe`, the macOS binary, or an
 * AppImage such as `biclutch-0.1.0-x86_64.AppImage`. Not `biclutch-mcp`.
 */
function isBiclutchApp(command) {
  const name = programName(command);
  return name === 'biclutch' || /^biclutch-\d/.test(name);
}

/**
 * Whether the command line starts the Biclutch app's bridge (by the program's
 * name, or `--mcp-stdio`, as when Electron runs a development checkout) rather
 * than `biclutch-mcp`. The app reads the settings of its --profile-dir and
 * ignores BICLUTCH_SETTINGS.
 */
function isAppLaunch(command, args = []) {
  return isBiclutchApp(command) || args.includes('--mcp-stdio');
}

function expandHome(value, homedir) {
  if (value === '~') return homedir;
  if (value.startsWith('~/') || value.startsWith('~\\')) return path.join(homedir, value.slice(2));
  return value;
}

/** The arguments to use when the person left biclutch.args empty. */
function defaultArgs(command) {
  if (isNpx(command)) return [...NPX_ARGS];
  if (isBiclutchApp(command)) return [...APP_ARGS];
  return [];
}

/**
 * Turns raw setting values into the bridge's command line.
 *
 * @param {{ command?: unknown, args?: unknown, settingsFile?: unknown }} config
 * @param {{ cwd?: string, homedir?: string }} [options] `cwd`: the folder to start
 *   it in (the extension's own, so `npx` never picks up a workspace's
 *   node_modules/.bin).
 * @returns {{ command: string, args: string[], env: Record<string, string>, cwd?: string }}
 */
function launchFromConfig(config = {}, { cwd, homedir = os.homedir() } = {}) {
  const rawCommand = typeof config.command === 'string' ? config.command.trim() : '';
  const command = rawCommand ? expandHome(rawCommand, homedir) : DEFAULT_COMMAND;
  const given = Array.isArray(config.args) ? config.args.filter((arg) => typeof arg === 'string') : [];
  const args = given.length ? given : defaultArgs(command);
  const env = {};
  const settingsFile = typeof config.settingsFile === 'string' ? config.settingsFile.trim() : '';
  if (settingsFile) env.BICLUTCH_SETTINGS = expandHome(settingsFile, homedir);
  const launch = { command, args, env };
  if (cwd) launch.cwd = cwd;
  return launch;
}

/** The command line as a person would type it, for messages and the output log. */
function formatCommandLine(command, args) {
  const quote = (part) => (part === '' || /[\s"']/.test(part) ? `"${part.replace(/"/g, '\\"')}"` : part);
  return [command, ...args].map(quote).join(' ');
}

module.exports = {
  SERVER_LABEL,
  SERVER_NAME,
  DEFAULT_COMMAND,
  NPX_ARGS,
  APP_ARGS,
  RUN_AS_NODE_VAR,
  launchFromConfig,
  formatCommandLine,
  isNpx,
  isBiclutchApp,
  isAppLaunch,
};
