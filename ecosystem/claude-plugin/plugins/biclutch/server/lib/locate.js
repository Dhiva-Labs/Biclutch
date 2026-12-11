'use strict';

// Where Biclutch keeps settings.json, which holds the port and token of its
// local MCP server. Biclutch is an Electron app named "Biclutch", so its
// profile is Electron's userData folder:
//
//   linux:  $XDG_CONFIG_HOME/Biclutch, or ~/.config/Biclutch
//   darwin: ~/Library/Application Support/Biclutch
//   win32:  %APPDATA%\Biclutch
//
// BICLUTCH_SETTINGS (a path to settings.json) overrides all of this, for a
// profile started with --profile-dir. On Linux, a Snap install keeps its
// profile in its own home (~/snap/biclutch/current/.config/Biclutch); that one
// is used when the snap's Biclutch is the one listening and the usual one is
// not, or when the usual file does not exist and the snap's does.
//
// While its MCP server listens, Biclutch writes agent-server.json
// ({ pid, port, startedAt }) next to settings.json and removes it when the
// server stops. The stdio bridge sends the token only when that file names a
// live process and the settings' port; `serverFile` says where it is.
//
// Plain functions with injectable platform, env and homedir, like
// claudeDesktopConfigPath in Biclutch's src/main/agent/desktop-config.js.

const fs = require('fs');
const os = require('os');
const path = require('path');

const APP_DIR = 'Biclutch';
const FILE_NAME = 'settings.json';
const SERVER_FILE_NAME = 'agent-server.json';
const SNAP_NAME = 'biclutch';
const ENV_OVERRIDE = 'BICLUTCH_SETTINGS';

/** An environment variable, matched without case as Windows does. */
function envValue(env, name, ignoreCase) {
  if (typeof env[name] === 'string' && env[name]) return env[name];
  if (!ignoreCase) return '';
  const key = Object.keys(env).find((k) => k.toUpperCase() === name);
  return key !== undefined && typeof env[key] === 'string' ? env[key] : '';
}

function homeFolder(homedir) {
  const dir = typeof homedir === 'function' ? homedir() : (homedir === undefined ? os.homedir() : homedir);
  if (typeof dir !== 'string' || !dir) throw new Error('Could not find the home folder.');
  return dir;
}

/** The settings.json a normal install of Biclutch writes on this platform. */
function defaultSettingsPath({ platform = process.platform, env = process.env, homedir } = {}) {
  const vars = env || {};
  if (platform === 'win32') {
    const appData = envValue(vars, 'APPDATA', true);
    const base = appData && path.win32.isAbsolute(appData) ? appData : path.win32.join(homeFolder(homedir), 'AppData', 'Roaming');
    return path.win32.join(base, APP_DIR, FILE_NAME);
  }
  if (platform === 'darwin') {
    return path.posix.join(homeFolder(homedir), 'Library', 'Application Support', APP_DIR, FILE_NAME);
  }
  // Linux and other Unix-likes. The XDG spec says to ignore a relative value.
  const xdg = vars.XDG_CONFIG_HOME;
  const base = typeof xdg === 'string' && path.posix.isAbsolute(xdg) ? xdg : path.posix.join(homeFolder(homedir), '.config');
  return path.posix.join(base, APP_DIR, FILE_NAME);
}

/** The settings.json of the Snap Store build (Linux only), or null. */
function snapSettingsPath({ platform = process.platform, homedir } = {}) {
  if (platform !== 'linux') return null;
  return path.posix.join(homeFolder(homedir), 'snap', SNAP_NAME, 'current', '.config', APP_DIR, FILE_NAME);
}

/** agent-server.json in the same folder as `settingsPath`. */
function serverFilePath(settingsPath, { platform = process.platform } = {}) {
  const p = platform === 'win32' ? path.win32 : path.posix;
  return p.join(p.dirname(settingsPath), SERVER_FILE_NAME);
}

/**
 * The settings file the bridge should read, and why:
 * { path, serverFile, from: 'env' | 'default' | 'snap' }. `serverFile` is the
 * agent-server.json next to it.
 */
function locateSettings({ platform = process.platform, env = process.env, homedir, exists = fs.existsSync } = {}) {
  const vars = env || {};
  const found = (file, from) => ({ path: file, serverFile: serverFilePath(file, { platform }), from });
  const given = envValue(vars, ENV_OVERRIDE, platform === 'win32');
  if (given) {
    const p = platform === 'win32' ? path.win32 : path.posix;
    return found(p.isAbsolute(given) ? given : path.resolve(given), 'env');
  }
  const primary = defaultSettingsPath({ platform, env: vars, homedir });
  const snap = snapSettingsPath({ platform, homedir });
  if (snap) {
    // With both installed, the one whose server is listening is the one to reach.
    const listening = (file) => exists(serverFilePath(file, { platform }));
    if (listening(snap) && !listening(primary)) return found(snap, 'snap');
    if (!exists(primary) && exists(snap)) return found(snap, 'snap');
  }
  return found(primary, 'default');
}

module.exports = {
  defaultSettingsPath,
  snapSettingsPath,
  serverFilePath,
  locateSettings,
  ENV_OVERRIDE,
  SERVER_FILE_NAME,
};
