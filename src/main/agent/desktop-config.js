'use strict';

// Claude Desktop's MCP config (claude_desktop_config.json). "Connect Claude
// Desktop" adds a `biclutch` stdio server to it that runs `--mcp-stdio`.
// Plain Node, no Electron, so it is unit-tested directly. The contract is the
// "Claude Desktop config" section of docs/assistant.md.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const util = require('util');

const FILE_NAME = 'claude_desktop_config.json';
const ENTRY_NAME = 'biclutch';
const INVALID_JSON = "Claude Desktop's config file isn't valid JSON; fix it first.";
const SERVERS_NOT_OBJECT = "Claude Desktop's config file has an mcpServers value that isn't an object; fix it first.";
// Other servers' entries often carry API keys in `env`, so new files are private.
const NEW_FILE_MODE = 0o600;
const NEW_DIR_MODE = 0o700;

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

function claudeDesktopConfigPath({ platform = process.platform, env = process.env, homedir } = {}) {
  const vars = env || {};
  const home = () => {
    const dir = typeof homedir === 'function' ? homedir() : (homedir === undefined ? os.homedir() : homedir);
    if (typeof dir !== 'string' || !dir) throw new Error('Could not find the home folder.');
    return dir;
  };
  if (platform === 'win32') {
    const appData = envValue(vars, 'APPDATA');
    const base = appData && path.win32.isAbsolute(appData) ? appData : path.win32.join(home(), 'AppData', 'Roaming');
    return path.win32.join(base, 'Claude', FILE_NAME);
  }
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
 * Parses the config text. A BOM (Windows editors add one) is skipped.
 * Anything that is not a JSON object throws INVALID_JSON, an empty file
 * included: it is not valid JSON, so it is never overwritten either.
 */
function parseConfig(text) {
  const body = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  let data;
  try {
    data = JSON.parse(body);
  } catch {
    throw new Error(INVALID_JSON);
  }
  if (!isPlainObject(data)) throw new Error(INVALID_JSON);
  return data;
}

/** -> { exists, raw (Buffer), text, data }. Read errors other than ENOENT throw. */
function readConfig(configPath) {
  let raw;
  try {
    raw = fs.readFileSync(configPath);
  } catch (err) {
    if (err.code === 'ENOENT') return { exists: false, raw: null, text: '', data: {} };
    throw err;
  }
  const text = raw.toString('utf8');
  return { exists: true, raw, text, data: parseConfig(text) };
}

function pathExists(file) {
  try {
    fs.statSync(file);
    return true;
  } catch {
    return false;
  }
}

function desktopStatus({ configPath } = {}) {
  requirePath(configPath);
  const status = { path: configPath, exists: false, installed: false, entry: null, error: '' };
  let cfg;
  try {
    cfg = readConfig(configPath);
  } catch (err) {
    status.exists = pathExists(configPath);
    status.error = err.code ? `Couldn't read Claude Desktop's config file: ${err.message}` : err.message;
    return status;
  }
  status.exists = cfg.exists;
  const servers = cfg.data.mcpServers;
  if (servers !== undefined && servers !== null && !isPlainObject(servers)) {
    status.error = SERVERS_NOT_OBJECT;
    return status;
  }
  const entry = isPlainObject(servers) && hasOwn(servers, ENTRY_NAME) ? servers[ENTRY_NAME] : null;
  if (isPlainObject(entry)) {
    status.installed = true;
    status.entry = entry;
  }
  return status;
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
 * Replaces the config with `text`. An existing file is first copied byte for
 * byte to `<configPath>.bak`, and keeps its permission bits. A symlinked
 * config is written through to its target so the link survives. Returns the
 * backup path, or '' for a new file.
 */
function writeConfig(configPath, cfg, text) {
  if (!cfg.exists) {
    fs.mkdirSync(path.dirname(configPath), { recursive: true, mode: NEW_DIR_MODE });
    writeFileAtomic(configPath, text, NEW_FILE_MODE);
    return '';
  }
  const target = fs.realpathSync(configPath);
  const mode = fs.statSync(target).mode & 0o777;
  const backup = `${configPath}.bak`;
  writeFileAtomic(backup, cfg.raw, mode);
  writeFileAtomic(target, text, mode);
  return backup;
}

function installDesktopEntry({ configPath, command, args = [] } = {}) {
  requirePath(configPath);
  if (typeof command !== 'string' || !command) throw new TypeError('command must be a non-empty string.');
  if (!Array.isArray(args) || !args.every((a) => typeof a === 'string')) {
    throw new TypeError('args must be an array of strings.');
  }
  const cfg = readConfig(configPath);
  const data = cfg.data;
  if (data.mcpServers === undefined || data.mcpServers === null) data.mcpServers = {};
  if (!isPlainObject(data.mcpServers)) throw new Error(SERVERS_NOT_OBJECT);
  const entry = { command, args: [...args] };
  if (cfg.exists && util.isDeepStrictEqual(data.mcpServers[ENTRY_NAME], entry)) {
    return { ...desktopStatus({ configPath }), backup: '' };
  }
  data.mcpServers[ENTRY_NAME] = entry;
  const serialized = `${JSON.stringify(data, null, 2)}\n`;
  const text = cfg.exists ? textWithEntry(cfg.text, data, entry) || serialized : serialized;
  const backup = writeConfig(configPath, cfg, text);
  return { ...desktopStatus({ configPath }), backup };
}

// A minimal scanner over text already known to be valid JSON, used to add,
// replace or cut one member while every other byte of the file stays as it
// was. Every edit is parsed back and checked before it is used.

function skipWhitespace(text, i) {
  while (i < text.length && (text[i] === ' ' || text[i] === '\t' || text[i] === '\n' || text[i] === '\r')) i++;
  return i;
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
      if (ch === '{' || ch === '[') depth++;
      else if (ch === '}' || ch === ']') {
        depth--;
        if (depth === 0) return i + 1;
      }
      i++;
    }
  }
  while (i < text.length && !',}] \t\n\r'.includes(text[i])) i++;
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
  }
}

function lastIndexOfKey(members, key) {
  for (let k = members.length - 1; k >= 0; k--) if (members[k].key === key) return k;
  return -1;
}

/** The spaces and tabs that start the line holding `pos`. */
function lineIndent(text, pos) {
  const start = text.lastIndexOf('\n', pos - 1) + 1;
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
  const match = /\n([ \t]+)\S/.exec(text);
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

/**
 * `obj` (from objectMembers) with `key: value` added as its last member, laid
 * out like the members before it.
 */
function withMember(text, obj, key, value, layout) {
  const { open, close, members } = obj;
  if (!members.length) {
    // Rebuilt with just this member: on its own lines when the file is spread
    // over lines, or when this is the whole file (`{}`).
    const indent = lineIndent(text, open);
    const multiline = text.trim().includes('\n') || open === skipWhitespace(text, 0);
    const inner = multiline ? `${layout.eol}${indent}${layout.unit}` : '';
    const outer = multiline ? `${layout.eol}${indent}` : '';
    const body = `${JSON.stringify(key)}${multiline ? ': ' : ':'}${jsonText(value, indent + layout.unit, multiline, layout)}`;
    return `${text.slice(0, open)}{${inner}${body}${outer}}${text.slice(close + 1)}`;
  }
  const last = members[members.length - 1];
  const colon = text.slice(last.keyEnd, last.valueStart);
  // The comma and whitespace between the last two members, or after `{` for one.
  let separator;
  if (members.length > 1) {
    separator = text.slice(members[members.length - 2].valueEnd, last.keyStart);
  } else {
    const gap = text.slice(open + 1, last.keyStart);
    separator = `,${gap || (colon.endsWith(' ') ? ' ' : '')}`;
  }
  const multiline = separator.includes('\n');
  const member = `${separator}${JSON.stringify(key)}${colon}${jsonText(value, lineIndent(text, last.keyStart), multiline, layout)}`;
  return text.slice(0, last.valueEnd) + member + text.slice(last.valueEnd);
}

/**
 * The config text with mcpServers.biclutch set to `entry` and nothing else
 * changed, or null when the edit does not parse back to `expected`, in which
 * case the caller re-serializes instead.
 */
function textWithEntry(raw, expected, entry) {
  const bom = raw.charCodeAt(0) === 0xfeff ? raw[0] : '';
  const text = raw.slice(bom.length);
  try {
    const layout = layoutOf(text);
    const top = objectMembers(text, skipWhitespace(text, 0));
    const s = lastIndexOfKey(top.members, 'mcpServers');
    let edited;
    if (s === -1) {
      edited = withMember(text, top, 'mcpServers', { [ENTRY_NAME]: entry }, layout);
    } else {
      const holder = top.members[s];
      if (text[holder.valueStart] === '{') {
        const servers = objectMembers(text, holder.valueStart);
        const k = lastIndexOfKey(servers.members, ENTRY_NAME);
        if (k === -1) {
          edited = withMember(text, servers, ENTRY_NAME, entry, layout);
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
        edited = withMember(nulled, empty, ENTRY_NAME, entry, layout);
      }
    }
    if (!util.isDeepStrictEqual(JSON.parse(edited), expected)) return null;
    return bom + edited;
  } catch {
    return null;
  }
}

/**
 * The config text with mcpServers.biclutch cut out and nothing else changed,
 * or null when the edit does not parse back to `expected` (duplicate keys and
 * the like), in which case the caller re-serializes instead.
 */
function textWithoutEntry(raw, expected) {
  const bom = raw.charCodeAt(0) === 0xfeff ? raw[0] : '';
  const text = raw.slice(bom.length);
  try {
    const top = objectMembers(text, skipWhitespace(text, 0));
    const s = lastIndexOfKey(top.members, 'mcpServers');
    if (s === -1 || text[top.members[s].valueStart] !== '{') return null;
    const servers = objectMembers(text, top.members[s].valueStart);
    const members = servers.members;
    const k = lastIndexOfKey(members, ENTRY_NAME);
    if (k === -1) return null;
    let from;
    let to;
    if (members.length === 1) {
      // The only server: leave an empty object, as `{}`.
      from = top.members[s].valueStart + 1;
      to = servers.close;
    } else if (k < members.length - 1) {
      // Up to the next key, so that key takes this one's place and indentation.
      from = members[k].keyStart;
      to = members[k + 1].keyStart;
    } else {
      // The last of several: from the end of the previous value, taking its comma.
      from = members[k - 1].valueEnd;
      to = members[k].valueEnd;
    }
    const edited = text.slice(0, from) + text.slice(to);
    if (!util.isDeepStrictEqual(JSON.parse(edited), expected)) return null;
    return bom + edited;
  } catch {
    return null;
  }
}

function removeDesktopEntry({ configPath } = {}) {
  requirePath(configPath);
  const cfg = readConfig(configPath);
  const servers = cfg.data.mcpServers;
  if (!cfg.exists || !isPlainObject(servers) || !hasOwn(servers, ENTRY_NAME)) {
    return { ...desktopStatus({ configPath }), backup: '' };
  }
  delete servers[ENTRY_NAME];
  const text = textWithoutEntry(cfg.text, cfg.data) || `${JSON.stringify(cfg.data, null, 2)}\n`;
  const backup = writeConfig(configPath, cfg, text);
  return { ...desktopStatus({ configPath }), backup };
}

module.exports = {
  claudeDesktopConfigPath,
  desktopStatus,
  installDesktopEntry,
  removeDesktopEntry,
  INVALID_JSON,
  SERVERS_NOT_OBJECT,
};
