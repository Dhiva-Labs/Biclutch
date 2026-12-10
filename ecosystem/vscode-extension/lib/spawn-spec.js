'use strict';

// What to pass to child_process.spawn for a command and its arguments.
//
// On Windows `npx` is `npx.cmd`, and Node refuses to start a .cmd or .bat file
// without cmd.exe. cmd.exe has its own quoting on top of the usual Windows
// argument rules, so the command line is built here: each argument is quoted
// for the program (backslashes before a quote doubled, the quote escaped), and
// cmd.exe's special characters are escaped with ^ (twice for npm's
// node_modules\.bin shims, which pass them through cmd.exe once more). This is
// the approach of the widely used cross-spawn package.

const fs = require('fs');
const path = require('path');

const CMD_SPECIAL = /([()\][%!^"`<>&|;, *?])/g;
const NPM_SHIM = /node_modules[\\/]\.bin[\\/][^\\/]+\.cmd$/i;

function isFile(file) {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

/** An environment variable, looked up without regard to case (Windows). */
function envValue(env, name) {
  const key = Object.keys(env || {}).find((k) => k.toUpperCase() === name);
  return key ? env[key] : undefined;
}

/**
 * Finds a command the way Windows does: a path is tried as given and with each
 * PATHEXT extension; a bare name in each PATH folder. Never the current folder.
 */
function resolveWindowsCommand(command, env, exists = isFile) {
  const p = path.win32;
  const exts = (envValue(env, 'PATHEXT') || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean);
  const candidates = (base) => (p.extname(base) ? [base] : []).concat(exts.map((ext) => base + ext));
  const dirs = /[\\/]/.test(command)
    ? ['']
    : (envValue(env, 'PATH') || '').split(';').map((dir) => dir.replace(/^"(.*)"$/, '$1')).filter(Boolean);
  for (const dir of dirs) {
    const base = dir ? p.join(dir, command) : command;
    for (const candidate of candidates(base)) {
      if (exists(candidate)) return candidate;
    }
  }
  return null;
}

/** One argument, quoted for the program and escaped for cmd.exe. */
function quoteForCmd(arg, twice) {
  let quoted = String(arg)
    .replace(/(\\*)"/g, '$1$1\\"')
    .replace(/(\\*)$/, '$1$1');
  quoted = `"${quoted}"`.replace(CMD_SPECIAL, '^$1');
  return twice ? quoted.replace(CMD_SPECIAL, '^$1') : quoted;
}

/**
 * @param {string} command
 * @param {string[]} args
 * @param {{ platform?: string, env?: object, exists?: (file: string) => boolean }} [options]
 * @returns {{ file: string, args: string[], options: object }}
 */
function spawnSpec(command, args, { platform = process.platform, env = process.env, exists = isFile } = {}) {
  if (platform !== 'win32') return { file: command, args: [...args], options: {} };
  const resolved = resolveWindowsCommand(command, env, exists) || command;
  if (!/\.(cmd|bat)$/i.test(resolved)) return { file: resolved, args: [...args], options: {} };
  const twice = NPM_SHIM.test(resolved);
  const line = [path.win32.normalize(resolved).replace(CMD_SPECIAL, '^$1'), ...args.map((arg) => quoteForCmd(arg, twice))].join(' ');
  return {
    file: envValue(env, 'COMSPEC') || 'cmd.exe',
    args: ['/d', '/s', '/c', `"${line}"`],
    options: { windowsVerbatimArguments: true },
  };
}

module.exports = { spawnSpec, resolveWindowsCommand, quoteForCmd };
