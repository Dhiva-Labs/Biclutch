'use strict';

// MCP client config files in JSON (and JSON with comments). "Connect Claude
// Desktop" adds a `biclutch` stdio server to claude_desktop_config.json that
// runs `--mcp-stdio`; the connect hub (clients.js) uses the same editor for
// the other apps' files. Plain Node, no Electron, so it is unit-tested
// directly. The contract is the "Claude Desktop config" section of
// docs/assistant.md.
//
// Every edit changes one member of one top-level object (mcpServers,
// servers, context_servers) and leaves every other byte of the file as it
// was. An existing file is copied to `<file>.bak` first and replaced
// atomically. A file that does not parse is never written. The backup leaves
// out a `biclutch` entry that holds a credential (an HTTP entry's token), and
// a symlinked config's backup goes next to the file the link points to.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const util = require('util');

const FILE_NAME = 'claude_desktop_config.json';
const ENTRY_NAME = 'biclutch';
const CONTAINER = 'mcpServers';
const DESKTOP_LABEL = 'Claude Desktop';
// Other servers' entries often carry API keys in `env`, so new files are private.
const NEW_FILE_MODE = 0o600;
const NEW_DIR_MODE = 0o700;
// What makes an MCP server entry hold a credential: a key that carries HTTP
// headers or a token, or a bearer value in any string (a wrapper command's
// `--header "Authorization: Bearer ..."` argument, say).
const CREDENTIAL_KEY = /^(headers|http_headers|bearer_token|authorization|token)$/i;
const BEARER_VALUE = /\bbearer\s+\S/i;
const MAX_ENTRY_DEPTH = 16;

function invalidJsonMessage(label) {
  return `${label}'s config file isn't valid JSON; fix it first.`;
}

function notObjectMessage(label, container) {
  const article = container === 'mcpServers' ? 'an' : 'a';
  return `${label}'s config file has ${article} ${container} value that isn't an object; fix it first.`;
}

function commentsMessage(label) {
  return `${label}'s config file couldn't be changed without losing its comments; add Biclutch to it by hand.`;
}

function brokenLinkMessage(label, folder) {
  return folder
    ? `${label}'s config folder is a link to a folder that doesn't exist; fix or remove the link first.`
    : `${label}'s config file is a link to a file that doesn't exist; fix or remove the link first.`;
}

const INVALID_JSON = invalidJsonMessage(DESKTOP_LABEL);
const SERVERS_NOT_OBJECT = notObjectMessage(DESKTOP_LABEL, CONTAINER);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

/** An environment variable, matched without case as Windows does. */
function envValue(env, name) {
  if (typeof env[name] === 'string' && env[name]) return env[name];
  const key = Object.keys(env).find((k) => k.toUpperCase() === name);
  return key !== undefined && typeof env[key] === 'string' ? env[key] : '';
}

// The Microsoft Store (MSIX) build of Claude Desktop runs as the package
// Claude_<publisher id>. Files it creates under %APPDATA% are kept in the
// package's own folder instead, and it reads that copy first.
const MSIX_PACKAGE = /^Claude_[A-Za-z0-9]+$/;

function isFileAt(fsApi, file) {
  try {
    return fsApi.statSync(file).isFile();
  } catch {
    return false;
  }
}

function isDirAt(fsApi, dir) {
  try {
    return fsApi.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

/** %LOCALAPPDATA%\Packages\Claude_* folders, sorted; [] when there are none. */
function claudePackageDirs(localAppData, fsApi = fs) {
  if (!localAppData) return [];
  const packages = path.win32.join(localAppData, 'Packages');
  let names;
  try {
    names = fsApi.readdirSync(packages);
  } catch {
    return [];
  }
  return names
    .filter((n) => typeof n === 'string' && MSIX_PACKAGE.test(n))
    .sort()
    .map((n) => path.win32.join(packages, n))
    .filter((dir) => isDirAt(fsApi, dir));
}

/** Windows' local application data folder, or '' when it can't be told. */
function localAppDataOf(vars, home) {
  const local = envValue(vars, 'LOCALAPPDATA');
  if (local && path.win32.isAbsolute(local)) return local;
  try {
    return path.win32.join(home(), 'AppData', 'Local');
  } catch {
    return '';
  }
}

/**
 * On Windows, the file Claude Desktop reads: the Store build's own copy when
 * it has one, else the usual %APPDATA% file when that exists, else a new file
 * in the Store build's folder when that build has run, else the usual file.
 */
function windowsConfigPath(vars, home, fsApi) {
  const appData = envValue(vars, 'APPDATA');
  const base = appData && path.win32.isAbsolute(appData) ? appData : path.win32.join(home(), 'AppData', 'Roaming');
  const roaming = path.win32.join(base, 'Claude', FILE_NAME);
  const inPackages = claudePackageDirs(localAppDataOf(vars, home), fsApi)
    .map((dir) => path.win32.join(dir, 'LocalCache', 'Roaming', 'Claude'));
  const packaged = inPackages.map((dir) => path.win32.join(dir, FILE_NAME)).find((file) => isFileAt(fsApi, file));
  if (packaged) return packaged;
  if (isFileAt(fsApi, roaming)) return roaming;
  const folder = inPackages.find((dir) => isDirAt(fsApi, dir));
  return folder ? path.win32.join(folder, FILE_NAME) : roaming;
}

/**
 * Claude Desktop's config file. `fs` (statSync, readdirSync) is only used on
 * Windows, to find the Microsoft Store build's folder; tests pass a fake.
 */
function claudeDesktopConfigPath({ platform = process.platform, env = process.env, homedir, fs: fsApi = fs } = {}) {
  const vars = env || {};
  const home = () => {
    const dir = typeof homedir === 'function' ? homedir() : (homedir === undefined ? os.homedir() : homedir);
    if (typeof dir !== 'string' || !dir) throw new Error('Could not find the home folder.');
    return dir;
  };
  if (platform === 'win32') return windowsConfigPath(vars, home, fsApi || fs);
  if (platform === 'darwin') {
    return path.posix.join(home(), 'Library', 'Application Support', 'Claude', FILE_NAME);
  }
  // Linux and other Unix-likes. The XDG spec says to ignore a relative value.
  const xdg = vars.XDG_CONFIG_HOME;
  const base = typeof xdg === 'string' && path.posix.isAbsolute(xdg) ? xdg : path.posix.join(home(), '.config');
  return path.posix.join(base, 'Claude', FILE_NAME);
}

function requirePath(configPath) {
  if (typeof configPath !== 'string' || !configPath) throw new TypeError('configPath must be a path.');
}

/**
 * Editing options, with defaults for Claude Desktop:
 * { label, container, name, jsonc, allowEmpty }. `jsonc` accepts comments
 * and trailing commas (VS Code, Zed, Antigravity ...); `allowEmpty` reads an
 * empty file as `{}`, as some apps do.
 */
function optionsOf(opts = {}) {
  const label = typeof opts.label === 'string' && opts.label ? opts.label : DESKTOP_LABEL;
  const container = typeof opts.container === 'string' && opts.container ? opts.container : CONTAINER;
  const name = typeof opts.name === 'string' && opts.name ? opts.name : ENTRY_NAME;
  return { label, container, name, jsonc: opts.jsonc === true, allowEmpty: opts.allowEmpty === true };
}

/**
 * JSON with comments as plain JSON text: comments and trailing commas become
 * spaces, so every other character keeps its offset. Throws on an
 * unterminated comment or string.
 */
function stripJsonc(text) {
  const out = text.split('');
  let lastComma = -1;
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === '"') {
      i++;
      while (i < text.length && text[i] !== '"') i += text[i] === '\\' ? 2 : 1;
      if (i >= text.length) throw new Error('unterminated string');
      i++;
      lastComma = -1;
      continue;
    }
    if (c === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n' && text[i] !== '\r') out[i++] = ' ';
      continue;
    }
    if (c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      if (end === -1) throw new Error('unterminated comment');
      for (; i < end + 2; i++) if (text[i] !== '\n' && text[i] !== '\r') out[i] = ' ';
      continue;
    }
    if (c === ',') lastComma = i;
    else if ((c === '}' || c === ']') && lastComma !== -1) {
      out[lastComma] = ' ';
      lastComma = -1;
    } else if (!/\s/.test(c)) lastComma = -1;
    i++;
  }
  return out.join('');
}

/**
 * Parses the config text. A BOM (Windows editors add one) is skipped.
 * Anything that is not a JSON object throws the "isn't valid JSON" message,
 * an empty file included unless `allowEmpty`: it is not valid JSON, so it is
 * never overwritten either.
 */
function parseConfig(text, opts) {
  const o = optionsOf(opts);
  const body = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  if (o.allowEmpty && !body.trim()) return {};
  let data;
  try {
    data = JSON.parse(o.jsonc ? stripJsonc(body) : body);
  } catch {
    throw new Error(invalidJsonMessage(o.label));
  }
  if (!isPlainObject(data)) throw new Error(invalidJsonMessage(o.label));
  return data;
}

/** True when `p` is a symbolic link that leads nowhere (its target is missing, or it loops). */
function isBrokenLink(p) {
  try {
    if (!fs.lstatSync(p).isSymbolicLink()) return false;
  } catch {
    return false;
  }
  try {
    fs.statSync(p);
    return false;
  } catch {
    return true;
  }
}

/**
 * For a config file that can't be found: throws a plain message when the
 * file or its folder is a link that leads nowhere. Writing a new file there
 * would replace the person's link (to a dotfiles folder, say) with a plain
 * file, or fail with a raw error.
 */
function refuseBrokenLink(file, label) {
  if (isBrokenLink(file)) throw new Error(brokenLinkMessage(label, false));
  if (isBrokenLink(path.dirname(file))) throw new Error(brokenLinkMessage(label, true));
}

/** -> { exists, raw (Buffer), text, data }. Read errors other than ENOENT throw. */
function readConfig(configPath, opts) {
  let raw;
  try {
    raw = fs.readFileSync(configPath);
  } catch (err) {
    if (err.code === 'ENOENT') {
      refuseBrokenLink(configPath, optionsOf(opts).label);
      return { exists: false, raw: null, text: '', data: {} };
    }
    throw err;
  }
  const text = raw.toString('utf8');
  return { exists: true, raw, text, data: parseConfig(text, opts) };
}

function pathExists(file) {
  try {
    fs.statSync(file);
    return true;
  } catch {
    return false;
  }
}

/** { path, exists, installed, entry, error }: whether `<container>.<name>` is an object in the file. */
function jsonEntryStatus({ configPath, ...rest } = {}) {
  requirePath(configPath);
  const o = optionsOf(rest);
  const status = { path: configPath, exists: false, installed: false, entry: null, error: '' };
  let cfg;
  try {
    cfg = readConfig(configPath, o);
  } catch (err) {
    status.exists = pathExists(configPath);
    status.error = err.code ? `Couldn't read ${o.label}'s config file: ${err.message}` : err.message;
    return status;
  }
  status.exists = cfg.exists;
  const servers = cfg.data[o.container];
  if (servers !== undefined && servers !== null && !isPlainObject(servers)) {
    status.error = notObjectMessage(o.label, o.container);
    return status;
  }
  const entry = isPlainObject(servers) && hasOwn(servers, o.name) ? servers[o.name] : null;
  if (isPlainObject(entry)) {
    status.installed = true;
    status.entry = entry;
  }
  return status;
}

/** Whether a config entry runs exactly `command` with `args`. */
function entryRuns(entry, command, args) {
  if (!isPlainObject(entry) || entry.command !== command) return false;
  const have = Array.isArray(entry.args) ? entry.args : [];
  return util.isDeepStrictEqual(have, Array.isArray(args) ? args : []);
}

/**
 * jsonEntryStatus() for Claude Desktop. Given this install's `command` (and
 * `args`), it also says whether an existing entry runs something else
 * (another copy of Biclutch, or a path left from an old install): `stale`
 * is true then, and installing again updates the entry.
 */
function desktopStatus({ configPath, command, args } = {}) {
  const status = jsonEntryStatus({ configPath });
  if (typeof command === 'string' && command) {
    status.stale = status.installed && !entryRuns(status.entry, command, args);
  }
  return status;
}

/**
 * Whether an MCP server entry holds a credential: headers, a token, or a
 * bearer value anywhere in it. Nesting too deep to check counts as yes.
 */
function holdsCredential(value, depth = 0) {
  if (depth > MAX_ENTRY_DEPTH) return true;
  if (typeof value === 'string') return BEARER_VALUE.test(value);
  if (Array.isArray(value)) return value.some((v) => holdsCredential(v, depth + 1));
  if (isPlainObject(value)) {
    return Object.keys(value).some((k) => CREDENTIAL_KEY.test(k) || holdsCredential(value[k], depth + 1));
  }
  return false;
}

/**
 * The text a backup of the JSON config `text` gets instead of a byte for
 * byte copy, or null when the copy is fine: the file without its
 * `<container>.<name>` entry when that entry holds a credential, so a token
 * Connect or Disconnect takes out of the file is not kept in `<file>.bak`.
 * Every other byte stays when the entry can be cut out in place; otherwise
 * the backup is the parsed data without the entry, never the original.
 * Throws the "isn't valid JSON" message for text that does not parse.
 */
function jsonBackupText(text, opts) {
  const o = optionsOf(opts);
  const data = parseConfig(text, o);
  const servers = data[o.container];
  if (!isPlainObject(servers) || !hasOwn(servers, o.name) || !holdsCredential(servers[o.name])) return null;
  delete servers[o.name];
  return textWithoutEntry(text, data, o) ?? `${JSON.stringify(data, null, 2)}\n`;
}

/**
 * Where the backup of `file` goes: `<file>.bak`, or, when `file` is a
 * symbolic link, `<target>.bak` beside the file it points to. The copy keeps
 * the target's permission bits, so it must sit behind the same folder: a
 * private dotfiles folder protects the target, not the link's folder.
 */
function backupPath(file, target) {
  let link = false;
  try {
    link = fs.lstatSync(file).isSymbolicLink();
  } catch { /* gone since it was read: the usual name */ }
  return link ? `${target}.bak` : `${file}.bak`;
}

/** Writes through a tmp file in the same folder and renames it into place. */
function writeFileAtomic(file, data, mode) {
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  let fd;
  try {
    fd = fs.openSync(tmp, 'wx', mode);
    fs.writeFileSync(fd, data);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    // The umask may have narrowed the mode given to open.
    if (process.platform !== 'win32') fs.chmodSync(tmp, mode);
    fs.renameSync(tmp, file);
  } catch (err) {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* already failing */ }
    }
    try { fs.unlinkSync(tmp); } catch { /* may not exist */ }
    throw err;
  }
}

/**
 * Copies `file` byte for byte to its backup (see backupPath()), with the same
 * permission bits, before something else (Biclutch or another app's command)
 * changes it. `scrub(text)`, when given, returns the text to keep instead
 * (jsonBackupText(), say), or null for the plain copy; when it throws,
 * nothing is written. Returns the backup path, or '' when there is no file.
 */
function backupFile(file, scrub) {
  let raw;
  let target;
  try {
    target = fs.realpathSync(file);
    raw = fs.readFileSync(target);
  } catch (err) {
    if (err.code === 'ENOENT') return '';
    throw err;
  }
  const kept = typeof scrub === 'function' ? scrub(raw.toString('utf8')) : null;
  const backup = backupPath(file, target);
  writeFileAtomic(backup, kept === null || kept === undefined ? raw : kept, fs.statSync(target).mode & 0o777);
  return backup;
}

/**
 * Replaces the config with `text`. An existing file is first copied to its
 * backup (see backupPath()) with the same permission bits: byte for byte, or
 * `cfg.backup` when given (the original with a credential left out). A
 * symlinked config is written through to its target so the link survives.
 * Returns the backup path, or '' for a new file.
 */
function writeConfig(configPath, cfg, text) {
  if (!cfg.exists) {
    fs.mkdirSync(path.dirname(configPath), { recursive: true, mode: NEW_DIR_MODE });
    writeFileAtomic(configPath, text, NEW_FILE_MODE);
    return '';
  }
  const target = fs.realpathSync(configPath);
  const mode = fs.statSync(target).mode & 0o777;
  const backup = backupPath(configPath, target);
  const kept = cfg.backup === null || cfg.backup === undefined ? cfg.raw : cfg.backup;
  writeFileAtomic(backup, kept, mode);
  writeFileAtomic(target, text, mode);
  return backup;
}

/**
 * Sets `<container>.<name>` to exactly `entry`, keeping everything else.
 * Returns jsonEntryStatus() plus { backup, changed }. Throws a plain message
 * for a file it must not change.
 */
function setJsonEntry({ configPath, entry, ...rest } = {}) {
  requirePath(configPath);
  if (!isPlainObject(entry)) throw new TypeError('entry must be an object.');
  const o = optionsOf(rest);
  const cfg = readConfig(configPath, o);
  const data = cfg.data;
  if (data[o.container] === undefined || data[o.container] === null) data[o.container] = {};
  if (!isPlainObject(data[o.container])) throw new Error(notObjectMessage(o.label, o.container));
  const value = structuredClone(entry);
  if (cfg.exists && util.isDeepStrictEqual(data[o.container][o.name], value)) {
    return { ...jsonEntryStatus({ configPath, ...o }), backup: '', changed: false };
  }
  if (cfg.exists) cfg.backup = jsonBackupText(cfg.text, o);
  data[o.container][o.name] = value;
  const serialized = `${JSON.stringify(data, null, 2)}\n`;
  let text = serialized;
  if (cfg.exists) {
    text = textWithEntry(cfg.text, data, value, o);
    if (text === null) {
      // Rewriting from the parsed data would drop the person's comments.
      if (o.jsonc && hasComments(cfg.text)) throw new Error(commentsMessage(o.label));
      text = serialized;
    }
  }
  const backup = writeConfig(configPath, cfg, text);
  return { ...jsonEntryStatus({ configPath, ...o }), backup, changed: true };
}

/** Removes `<container>.<name>`, keeping everything else. Same result as setJsonEntry(). */
function removeJsonEntry({ configPath, ...rest } = {}) {
  requirePath(configPath);
  const o = optionsOf(rest);
  const cfg = readConfig(configPath, o);
  const servers = cfg.data[o.container];
  if (!cfg.exists || !isPlainObject(servers) || !hasOwn(servers, o.name)) {
    return { ...jsonEntryStatus({ configPath, ...o }), backup: '', changed: false };
  }
  cfg.backup = jsonBackupText(cfg.text, o);
  delete servers[o.name];
  let text = textWithoutEntry(cfg.text, cfg.data, o);
  if (text === null) {
    if (o.jsonc && hasComments(cfg.text)) throw new Error(commentsMessage(o.label));
    text = `${JSON.stringify(cfg.data, null, 2)}\n`;
  }
  const backup = writeConfig(configPath, cfg, text);
  return { ...jsonEntryStatus({ configPath, ...o }), backup, changed: true };
}

function checkCommand(command, args) {
  if (typeof command !== 'string' || !command) throw new TypeError('command must be a non-empty string.');
  if (!Array.isArray(args) || !args.every((a) => typeof a === 'string')) {
    throw new TypeError('args must be an array of strings.');
  }
}

function installDesktopEntry({ configPath, command, args = [] } = {}) {
  requirePath(configPath);
  checkCommand(command, args);
  const { changed, ...result } = setJsonEntry({ configPath, entry: { command, args: [...args] } });
  return result;
}

function removeDesktopEntry({ configPath } = {}) {
  const { changed, ...result } = removeJsonEntry({ configPath });
  return result;
}

// A minimal scanner over text already known to be valid JSON (or JSON with
// comments and trailing commas), used to add, replace or cut one member
// while every other byte of the file stays as it was. Every edit is parsed
// back and checked before it is used.

/** Skips whitespace and comments. */
function skipWhitespace(text, i) {
  for (;;) {
    while (i < text.length && (text[i] === ' ' || text[i] === '\t' || text[i] === '\n' || text[i] === '\r')) i++;
    if (text[i] === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n' && text[i] !== '\r') i++;
    } else if (text[i] === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end === -1 ? text.length : end + 2;
    } else {
      return i;
    }
  }
}

/** Skips spaces and tabs only. */
function skipSpaces(text, i) {
  while (i < text.length && (text[i] === ' ' || text[i] === '\t')) i++;
  return i;
}

/** The index of the line break (or end of text) at or after `i`. */
function lineEnd(text, i) {
  while (i < text.length && text[i] !== '\n' && text[i] !== '\r') i++;
  return i;
}

/** The length of the line break at `i` (0 at the end of the text). */
function breakLength(text, i) {
  if (text[i] === '\r' && text[i + 1] === '\n') return 2;
  return text[i] === '\n' || text[i] === '\r' ? 1 : 0;
}

/** True when `gap` (text between tokens, holding no strings) has a comment. */
function gapHasComment(gap) {
  return /\/[/*]/.test(gap);
}

/** True when the text has a comment outside strings. */
function hasComments(text) {
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      i++;
      while (i < text.length && text[i] !== '"') i += text[i] === '\\' ? 2 : 1;
    } else if (c === '/' && (text[i + 1] === '/' || text[i + 1] === '*')) {
      return true;
    }
  }
  return false;
}

function skipString(text, i) {
  i++;
  while (text[i] !== '"') i += text[i] === '\\' ? 2 : 1;
  return i + 1;
}

function skipValue(text, i) {
  const c = text[i];
  if (c === '"') return skipString(text, i);
  if (c === '{' || c === '[') {
    let depth = 0;
    for (;;) {
      const ch = text[i];
      if (ch === '"') {
        i = skipString(text, i);
        continue;
      }
      if (ch === '/' && (text[i + 1] === '/' || text[i + 1] === '*')) {
        i = skipWhitespace(text, i);
        continue;
      }
      if (ch === '{' || ch === '[') depth++;
      else if (ch === '}' || ch === ']') {
        depth--;
        if (depth === 0) return i + 1;
      }
      i++;
    }
  }
  while (i < text.length && !',}] \t\n\r/'.includes(text[i])) i++;
  return i;
}

/**
 * The object whose `{` is at `open`:
 * { open, close, members: [{ key, keyStart, keyEnd, valueStart, valueEnd }] }.
 */
function objectMembers(text, open) {
  const members = [];
  let i = skipWhitespace(text, open + 1);
  if (text[i] === '}') return { open, members, close: i };
  for (;;) {
    const keyStart = i;
    const keyEnd = skipString(text, i);
    const key = JSON.parse(text.slice(keyStart, keyEnd));
    const valueStart = skipWhitespace(text, skipWhitespace(text, keyEnd) + 1);
    const valueEnd = skipValue(text, valueStart);
    members.push({ key, keyStart, keyEnd, valueStart, valueEnd });
    i = skipWhitespace(text, valueEnd);
    if (text[i] === '}') return { open, members, close: i };
    i = skipWhitespace(text, i + 1);
    // A trailing comma (JSON with comments).
    if (text[i] === '}') return { open, members, close: i };
  }
}

function lastIndexOfKey(members, key) {
  for (let k = members.length - 1; k >= 0; k--) if (members[k].key === key) return k;
  return -1;
}

/** The spaces and tabs that start the line holding `pos`. */
function lineIndent(text, pos) {
  const start = Math.max(text.lastIndexOf('\n', pos - 1), text.lastIndexOf('\r', pos - 1)) + 1;
  let end = start;
  while (end < pos && (text[end] === ' ' || text[end] === '\t')) end++;
  return text.slice(start, end);
}

/**
 * The file's indent step: the indent of its first indented line, which in
 * valid JSON is a member of the top-level object (strings hold no raw
 * newlines). Two spaces when nothing is indented.
 */
function indentUnit(text) {
  const match = /\n([ \t]+)[^\s/]/.exec(text) || /\n([ \t]+)\S/.exec(text);
  return match ? match[1].slice(0, 10) : '  ';
}

/** The file's indent step and line ending, for the lines an edit adds. */
function layoutOf(text) {
  return { unit: indentUnit(text), eol: text.includes('\r\n') ? '\r\n' : '\n' };
}

/** `value` as JSON, spread over lines that start with `indent` when `multiline`. */
function jsonText(value, indent, multiline, layout) {
  if (!multiline) return JSON.stringify(value);
  return JSON.stringify(value, null, layout.unit).replace(/\n/g, `${layout.eol}${indent}`);
}

/** The end of the last comment between `from` and `to` (a line comment ends before its line break), or -1. */
function lastCommentEnd(text, from, to) {
  let end = -1;
  let i = from;
  while (i < to) {
    i = skipSpaces(text, i);
    if (text[i] === '\n' || text[i] === '\r') { i++; continue; }
    if (text[i] === '/' && text[i + 1] === '/') { i = lineEnd(text, i); end = i; continue; }
    if (text[i] === '/' && text[i + 1] === '*') {
      const close = text.indexOf('*/', i + 2);
      if (close === -1) break;
      i = close + 2;
      end = i;
      continue;
    }
    break;
  }
  return end;
}

/**
 * `obj` (from objectMembers) with `key: value` added as its last member, laid
 * out like the members before it.
 */
function withMember(text, obj, key, value, layout) {
  const { open, close, members } = obj;
  if (!members.length) {
    const indent = lineIndent(text, open);
    const commentEnd = lastCommentEnd(text, open + 1, close);
    if (commentEnd !== -1) {
      // Only comments inside: they stay, and the member goes after them.
      const rest = text.slice(commentEnd, close);
      const body = `${layout.eol}${indent}${layout.unit}${JSON.stringify(key)}: ${jsonText(value, indent + layout.unit, true, layout)}`;
      return text.slice(0, commentEnd) + body + (/[\r\n]/.test(rest) ? rest : `${layout.eol}${indent}`) + text.slice(close);
    }
    // Rebuilt with just this member: on its own lines when the file is spread
    // over lines, or when this is the whole file (`{}`).
    const multiline = text.trim().includes('\n') || open === skipWhitespace(text, 0);
    const inner = multiline ? `${layout.eol}${indent}${layout.unit}` : '';
    const outer = multiline ? `${layout.eol}${indent}` : '';
    const body = `${JSON.stringify(key)}${multiline ? ': ' : ':'}${jsonText(value, indent + layout.unit, multiline, layout)}`;
    return `${text.slice(0, open)}{${inner}${body}${outer}}${text.slice(close + 1)}`;
  }
  const last = members[members.length - 1];
  let colon = text.slice(last.keyEnd, last.valueStart);
  if (gapHasComment(colon)) colon = ': ';
  // The comma and whitespace between the last two members, or after `{` for one.
  let separator;
  if (members.length > 1) {
    separator = text.slice(members[members.length - 2].valueEnd, last.keyStart);
  } else {
    const gap = text.slice(open + 1, last.keyStart);
    separator = `,${gap || (colon.endsWith(' ') ? ' ' : '')}`;
  }
  if (gapHasComment(separator)) {
    separator = /[\r\n]/.test(separator) ? `,${layout.eol}${lineIndent(text, last.keyStart)}` : ', ';
  }
  // A trailing comma or a comment on the last member's line stays where it is.
  const p = skipSpaces(text, last.valueEnd);
  const trailing = text[p] === ',';
  const afterComma = trailing ? p + 1 : last.valueEnd;
  const q = skipSpaces(text, afterComma);
  let insertAt = afterComma;
  let lineComment = false;
  if (text[q] === '/' && text[q + 1] === '/') {
    insertAt = lineEnd(text, q);
    lineComment = true;
  } else if (text[q] === '/' && text[q + 1] === '*') {
    const end = text.indexOf('*/', q + 2) + 2;
    if (!/[\r\n]/.test(text.slice(q, end))) insertAt = end;
  }
  if (lineComment && !/[\r\n]/.test(separator)) separator = `,${layout.eol}${lineIndent(text, last.keyStart)}`;
  const multiline = /[\r\n]/.test(separator);
  const valueText = jsonText(value, lineIndent(text, last.keyStart), multiline, layout);
  if (!trailing && insertAt === last.valueEnd) {
    const member = `${separator}${JSON.stringify(key)}${colon}${valueText}`;
    return text.slice(0, last.valueEnd) + member + text.slice(last.valueEnd);
  }
  // The whitespace after the separator's comma; the comma itself is already there or added.
  const ws = separator.slice(separator.indexOf(',') + 1);
  const member = `${ws}${JSON.stringify(key)}${colon}${valueText}${trailing ? ',' : ''}`;
  return text.slice(0, last.valueEnd) + (trailing ? '' : ',') + text.slice(last.valueEnd, insertAt) + member + text.slice(insertAt);
}

/**
 * The config text with `<container>.<name>` set to `entry` and nothing else
 * changed, or null when the edit does not parse back to `expected`, in which
 * case the caller re-serializes (or refuses) instead.
 */
function textWithEntry(raw, expected, entry, opts) {
  const o = optionsOf(opts);
  const bom = raw.charCodeAt(0) === 0xfeff ? raw[0] : '';
  const text = raw.slice(bom.length);
  try {
    const layout = layoutOf(text);
    if (o.allowEmpty && !text.trim()) {
      const edited = `{${layout.eol}${layout.unit}${JSON.stringify(o.container)}: ${jsonText({ [o.name]: entry }, layout.unit, true, layout)}${layout.eol}}${layout.eol}`;
      return util.isDeepStrictEqual(parseConfig(edited, o), expected) ? bom + edited : null;
    }
    const top = objectMembers(text, skipWhitespace(text, 0));
    const s = lastIndexOfKey(top.members, o.container);
    let edited;
    if (s === -1) {
      edited = withMember(text, top, o.container, { [o.name]: entry }, layout);
    } else {
      const holder = top.members[s];
      if (text[holder.valueStart] === '{') {
        const servers = objectMembers(text, holder.valueStart);
        const k = lastIndexOfKey(servers.members, o.name);
        if (k === -1) {
          edited = withMember(text, servers, o.name, entry, layout);
        } else {
          // An older entry: only its value changes.
          const old = servers.members[k];
          const multiline = text.slice(servers.open, servers.close).includes('\n');
          edited = text.slice(0, old.valueStart)
            + jsonText(entry, lineIndent(text, old.keyStart), multiline, layout)
            + text.slice(old.valueEnd);
        }
      } else {
        // `"mcpServers": null` becomes an object holding only biclutch.
        const nulled = `${text.slice(0, holder.valueStart)}{}${text.slice(holder.valueEnd)}`;
        const empty = { open: holder.valueStart, close: holder.valueStart + 1, members: [] };
        edited = withMember(nulled, empty, o.name, entry, layout);
      }
    }
    if (!util.isDeepStrictEqual(parseConfig(edited, o), expected)) return null;
    return bom + edited;
  } catch {
    return null;
  }
}

/**
 * Where to cut a member together with the comma after it, a comment on the
 * same line, and the whole line when the member has it to itself: { from, to, comma }.
 */
function memberCut(text, m) {
  let from = m.keyStart;
  const lineStart = Math.max(text.lastIndexOf('\n', from - 1), text.lastIndexOf('\r', from - 1)) + 1;
  const ownLine = /^[ \t]*$/.test(text.slice(lineStart, from));
  let to = m.valueEnd;
  let p = skipSpaces(text, to);
  let comma = false;
  if (text[p] === ',') {
    comma = true;
    to = p + 1;
    p = skipSpaces(text, to);
  }
  if (text[p] === '/' && text[p + 1] === '/') to = lineEnd(text, p);
  const end = lineEnd(text, to);
  if (ownLine && /^[ \t]*$/.test(text.slice(to, end))) {
    from = lineStart;
    to = end + breakLength(text, end);
  }
  return { from, to, comma };
}

/**
 * The config text with `<container>.<name>` cut out and nothing else
 * changed, or null when the edit does not parse back to `expected`
 * (duplicate keys and the like), in which case the caller re-serializes (or
 * refuses) instead.
 */
function textWithoutEntry(raw, expected, opts) {
  const o = optionsOf(opts);
  const bom = raw.charCodeAt(0) === 0xfeff ? raw[0] : '';
  const text = raw.slice(bom.length);
  try {
    const top = objectMembers(text, skipWhitespace(text, 0));
    const s = lastIndexOfKey(top.members, o.container);
    if (s === -1 || text[top.members[s].valueStart] !== '{') return null;
    const servers = objectMembers(text, top.members[s].valueStart);
    const members = servers.members;
    const k = lastIndexOfKey(members, o.name);
    if (k === -1) return null;
    const m = members[k];
    let edited;
    if (members.length === 1) {
      const around = text.slice(servers.open + 1, m.keyStart) + text.slice(m.valueEnd, servers.close);
      if (gapHasComment(around)) {
        const cut = memberCut(text, m);
        edited = text.slice(0, cut.from) + text.slice(cut.to);
      } else {
        // The only server: leave an empty object, as `{}`.
        edited = text.slice(0, servers.open + 1) + text.slice(servers.close);
      }
    } else if (k < members.length - 1) {
      if (gapHasComment(text.slice(m.valueEnd, members[k + 1].keyStart))) {
        const cut = memberCut(text, m);
        edited = text.slice(0, cut.from) + text.slice(cut.to);
      } else {
        // Up to the next key, so that key takes this one's place and indentation.
        edited = text.slice(0, m.keyStart) + text.slice(members[k + 1].keyStart);
      }
    } else {
      const prev = members[k - 1];
      if (gapHasComment(text.slice(prev.valueEnd, m.keyStart))) {
        // Comments before this member stay; so does the previous member's
        // comma when this one had one after it too.
        const cut = memberCut(text, m);
        edited = text.slice(0, cut.from) + text.slice(cut.to);
        if (!cut.comma) {
          const comma = skipWhitespace(edited, prev.valueEnd);
          if (edited[comma] === ',') edited = edited.slice(0, comma) + edited.slice(comma + 1);
        }
      } else {
        // The last of several: from the end of the previous value, taking its comma.
        edited = text.slice(0, prev.valueEnd) + text.slice(m.valueEnd);
      }
    }
    if (!util.isDeepStrictEqual(parseConfig(edited, o), expected)) return null;
    return bom + edited;
  } catch {
    return null;
  }
}

module.exports = {
  claudeDesktopConfigPath,
  desktopStatus,
  installDesktopEntry,
  removeDesktopEntry,
  INVALID_JSON,
  SERVERS_NOT_OBJECT,
  // Shared with clients.js.
  claudePackageDirs,
  refuseBrokenLink,
  jsonEntryStatus,
  setJsonEntry,
  removeJsonEntry,
  parseConfig,
  stripJsonc,
  hasComments,
  writeFileAtomic,
  writeConfig,
  backupFile,
  backupPath,
  holdsCredential,
  jsonBackupText,
  envValue,
  invalidJsonMessage,
  notObjectMessage,
  commentsMessage,
  NEW_DIR_MODE,
  NEW_FILE_MODE,
};
