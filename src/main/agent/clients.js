'use strict';

// The AI apps biclutch://connect can add Biclutch to (docs/agent-mode.md,
// "Connect hub"). Every app gets the same stdio bridge command
// (ctx.stdioCommand(): { command, args }) under the server name "biclutch":
// never the HTTP endpoint, never the token.
//
// Status always comes from the app's own config file, read on every call,
// so listing is cheap and starts nothing. Connect and Disconnect use the
// app's own command where it has one and it can be run here, and edit the
// config file otherwise (or when the command fails). A file is never written
// unless it parses, and it is copied to `<file>.bak` first (also before an
// app's command changes it), leaving out a biclutch entry that holds a
// credential (an HTTP entry's token). Biclutch's own edits keep every other entry as
// it was; an app's own command writes the file its own way (`code --add-mcp`
// reformats mcp.json, for one).
//
// Plain Node, no Electron: everything that locates a file or a program comes
// from the { env, platform, homedir } given, so the tests run against a
// temporary home folder and fake programs.

const fs = require('fs');
const os = require('os');
const path = require('path');
const util = require('util');
const { execFile } = require('child_process');
const config = require('./desktop-config');

const SERVER_NAME = 'biclutch';
const CLI_TIMEOUT_MS = 30000;
const MAX_ERROR = 200;
// Variables that move an app's config or programs; the smoke test sets or clears them all.
const ENV_VARS = [
  'HOME', 'USERPROFILE', 'XDG_CONFIG_HOME', 'APPDATA', 'LOCALAPPDATA', 'PATH', 'NVM_BIN',
  'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'FLATPAK_XDG_CONFIG_HOME', 'BICLUTCH_CLAUDE_DESKTOP_CONFIG',
];
const SNAP_MESSAGE = 'Biclutch runs as a Snap, which can\'t change other apps\' settings. Add the command from Settings > Agents to the app yourself.';
const NO_COMMAND = 'This copy of Biclutch can\'t tell how to start itself.';

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// ---------------------------------------------------------------- places

/** { env, platform, home, p (path module) } for one call. */
function placeOf(opts) {
  const env = opts.env || process.env;
  const platform = opts.platform || process.platform;
  const p = platform === 'win32' ? path.win32 : path.posix;
  let home;
  if (typeof opts.homedir === 'function') home = opts.homedir();
  else if (typeof opts.homedir === 'string') home = opts.homedir;
  else home = (platform === 'win32' ? config.envValue(env, 'USERPROFILE') : env.HOME) || os.homedir();
  if (typeof home !== 'string' || !home || !p.isAbsolute(home)) throw new Error('Could not find the home folder.');
  return { env, platform, home, p };
}

/** An absolute directory from an environment variable, or ''. */
function envDir(place, name) {
  const value = place.platform === 'win32' ? config.envValue(place.env, name) : place.env[name];
  return typeof value === 'string' && value && place.p.isAbsolute(value) ? value : '';
}

/** Linux's XDG config folder ($XDG_CONFIG_HOME or ~/.config). */
function xdgConfig(place) {
  return envDir(place, 'XDG_CONFIG_HOME') || place.p.join(place.home, '.config');
}

/** Windows' roaming application data folder. */
function appData(place) {
  return envDir(place, 'APPDATA') || place.p.join(place.home, 'AppData', 'Roaming');
}

/** An OS's per-user application settings folder, as Electron apps use it. */
function appSupport(place) {
  if (place.platform === 'win32') return appData(place);
  if (place.platform === 'darwin') return place.p.join(place.home, 'Library', 'Application Support');
  return xdgConfig(place);
}

function exists(file) {
  try {
    fs.statSync(file);
    return true;
  } catch {
    return false;
  }
}

/** `file` with the home folder shown as ~ (not on Windows, where ~ means nothing). */
function tildify(place, file) {
  if (place.platform === 'win32') return file;
  const home = place.home.replace(/\/+$/, '');
  return file === home ? '~' : file.startsWith(`${home}/`) ? `~${file.slice(home.length)}` : file;
}

// ---------------------------------------------------------------- programs

/** nvm's node folders, newest version first: GUI launches don't have them on PATH. */
function nvmBinDirs(place) {
  const root = place.p.join(place.home, '.nvm', 'versions', 'node');
  let names;
  try {
    names = fs.readdirSync(root);
  } catch {
    return [];
  }
  const parse = (n) => (/^v?(\d+)\.(\d+)\.(\d+)/.exec(n) || []).slice(1).map(Number);
  return names
    .filter((n) => parse(n).length === 3)
    .sort((a, b) => {
      const x = parse(a);
      const y = parse(b);
      return y[0] - x[0] || y[1] - x[1] || y[2] - x[2];
    })
    .map((n) => place.p.join(root, n, 'bin'));
}

/** Folders searched after PATH: where installers put command-line tools but a GUI launch may not look. */
function extraBinDirs(place, own = []) {
  const { p, home } = place;
  if (place.platform === 'win32') {
    return [...own, p.join(home, '.local', 'bin')];
  }
  const dirs = [...own, p.join(home, '.local', 'bin'), p.join(home, 'bin'), p.join(home, '.npm-global', 'bin'),
    p.join(home, '.volta', 'bin'), p.join(home, '.bun', 'bin')];
  const nvmBin = envDir(place, 'NVM_BIN');
  if (nvmBin) dirs.push(nvmBin);
  dirs.push(...nvmBinDirs(place));
  if (place.platform === 'darwin') dirs.push('/opt/homebrew/bin', '/usr/local/bin');
  return dirs;
}

function isExecutableFile(file, platform) {
  try {
    if (!fs.statSync(file).isFile()) return false;
    if (platform !== 'win32') fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * The absolute path of the first program called one of `names` in PATH's
 * absolute folders and then `extra`, or ''. On Windows PATHEXT applies.
 * Nothing is run.
 */
function findProgram(place, names, extra = []) {
  const sep = place.platform === 'win32' ? ';' : ':';
  const pathVar = place.platform === 'win32' ? config.envValue(place.env, 'PATH') : place.env.PATH;
  const dirs = [];
  for (const dir of [...String(pathVar || '').split(sep), ...extra]) {
    const d = dir.trim().replace(/^"(.*)"$/, '$1');
    if (d && place.p.isAbsolute(d) && !dirs.includes(d)) dirs.push(d);
  }
  const exts = place.platform === 'win32'
    ? (config.envValue(place.env, 'PATHEXT') || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)
    : [''];
  for (const dir of dirs) {
    for (const name of names) {
      for (const ext of exts) {
        const file = place.p.join(dir, name + ext.toLowerCase());
        if (isExecutableFile(file, place.platform)) return file;
      }
    }
  }
  return '';
}

/**
 * Whether Biclutch can run `file` itself, without a shell: on Windows only
 * .exe and .com (Node refuses .cmd and .bat without one).
 */
function runnable(place, file) {
  if (!file) return false;
  if (place.platform !== 'win32') return true;
  return /\.(exe|com)$/i.test(file);
}

/** A program's output as one short line for a page: no colours, no long dumps. */
function shortLine(text) {
  const lines = String(text || '')
    // eslint-disable-next-line no-control-regex
    .replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const line = lines.find((l) => /error|fail|cannot|can't|invalid|denied|not /i.test(l)) || lines[0] || '';
  return line.length > MAX_ERROR ? `${line.slice(0, MAX_ERROR - 1)}…` : line;
}

/**
 * Runs `file` with a fixed argument list: no shell, a timeout, stdin closed.
 * Its own folder goes first on PATH, so a `#!/usr/bin/env node` script
 * finds the node it was installed with. Resolves { stdout, stderr }; rejects
 * with a short readable message.
 */
function runProgram(place, file, args, { label, timeoutMs = CLI_TIMEOUT_MS } = {}) {
  const sep = place.platform === 'win32' ? ';' : ':';
  const env = { ...place.env };
  const pathKey = place.platform === 'win32' ? (Object.keys(env).find((k) => k.toUpperCase() === 'PATH') || 'Path') : 'PATH';
  env[pathKey] = [place.p.dirname(file), env[pathKey]].filter(Boolean).join(sep);
  // Run here, not forwarded to an editor window that started Biclutch.
  delete env.VSCODE_IPC_HOOK_CLI;
  delete env.ELECTRON_RUN_AS_NODE;
  env.NO_COLOR = '1';
  const name = label || place.p.basename(file);
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = execFile(file, args, {
        env, timeout: timeoutMs, windowsHide: true, maxBuffer: 1024 * 1024, encoding: 'utf8', shell: false,
      }, (err, stdout, stderr) => {
        if (!err) return resolve({ stdout, stderr });
        if (err.killed || err.signal === 'SIGTERM') return reject(new Error(`${name} didn't finish in time.`));
        if (typeof err.code === 'string') return reject(new Error(`${name} couldn't be started (${err.code}).`));
        const line = shortLine(stderr) || shortLine(stdout);
        return reject(new Error(line ? `${name}: ${line}` : `${name} failed (exit code ${err.code}).`));
      });
    } catch (err) {
      reject(new Error(`${name} couldn't be started (${err.code || err.message}).`));
      return;
    }
    if (child.stdin) {
      child.stdin.on('error', () => { });
      child.stdin.end();
    }
  });
}

// ---------------------------------------------------------------- TOML

// A small TOML reader for Codex's config.toml: enough to check the file is
// valid, read mcp_servers.biclutch and find where each table and key sits,
// so an edit touches only those lines and is parsed back before it is
// written. It is stricter than needed in a few places and refuses rather
// than guesses.

const TOML_INVALID = (label) => `${label}'s config file isn't valid TOML; fix it first.`;

class TomlError extends Error { }

function parseToml(text) {
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const offset = text.length - src.length;
  const n = src.length;
  const root = {};
  const kinds = new WeakMap(); // table -> 'implicit' | 'explicit' | 'dotted' | 'inline'
  const arrayTables = new WeakSet();
  const headers = []; // { path, array, start, end }
  const pairs = []; // { header (index or -1), key, start, end }
  let i = 0;
  let current = root;
  let currentHeader = -1;
  kinds.set(root, 'explicit');

  const fail = (msg) => { throw new TomlError(msg); };
  const ws = () => { while (i < n && (src[i] === ' ' || src[i] === '\t')) i++; };
  const comment = () => {
    if (src[i] === '#') while (i < n && src[i] !== '\n') i++;
  };
  const newline = () => {
    if (src[i] === '\r' && src[i + 1] === '\n') { i += 2; return true; }
    if (src[i] === '\n') { i++; return true; }
    return false;
  };
  const endOfLine = () => {
    ws();
    comment();
    if (i < n && !newline()) fail('expected the end of the line');
  };
  // Whitespace, newlines and comments, inside arrays and inline tables.
  const blank = () => {
    for (;;) {
      ws();
      comment();
      if (!newline()) return;
    }
  };

  const escape = () => {
    const c = src[i++];
    const simple = { b: '\b', t: '\t', n: '\n', f: '\f', r: '\r', '"': '"', '\\': '\\', e: '\u001b' };
    if (c in simple) return simple[c];
    const hex = c === 'u' ? 4 : c === 'U' ? 8 : c === 'x' ? 2 : 0;
    if (!hex) fail('invalid escape');
    const digits = src.slice(i, i + hex);
    if (!new RegExp(`^[0-9A-Fa-f]{${hex}}$`).test(digits)) fail('invalid escape');
    i += hex;
    const code = parseInt(digits, 16);
    if (code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) fail('invalid escape');
    return String.fromCodePoint(code);
  };

  const basicString = () => {
    if (src.startsWith('"""', i)) {
      i += 3;
      newline();
      let out = '';
      for (;;) {
        if (i >= n) fail('unterminated string');
        if (src.startsWith('"""', i)) {
          // Up to two more quotes belong to the string.
          let q = 3;
          while (src[i + q] === '"' && q < 5) q++;
          out += '"'.repeat(q - 3);
          i += q;
          return out;
        }
        const c = src[i];
        if (c === '\\') {
          i++;
          // A backslash at the end of a line trims the line break and the whitespace after it.
          let j = i;
          while (src[j] === ' ' || src[j] === '\t') j++;
          if (src[j] === '\n' || (src[j] === '\r' && src[j + 1] === '\n')) {
            i = j;
            while (i < n && /[ \t\r\n]/.test(src[i])) i++;
            continue;
          }
          out += escape();
          continue;
        }
        out += c;
        i++;
      }
    }
    i++;
    let out = '';
    for (;;) {
      if (i >= n || src[i] === '\n' || src[i] === '\r') fail('unterminated string');
      const c = src[i];
      if (c === '"') { i++; return out; }
      if (c === '\\') { i++; out += escape(); continue; }
      out += c;
      i++;
    }
  };

  const literalString = () => {
    if (src.startsWith("'''", i)) {
      i += 3;
      newline();
      const end = src.indexOf("'''", i);
      if (end === -1) fail('unterminated string');
      let q = 3;
      while (src[end + q] === "'" && q < 5) q++;
      const out = src.slice(i, end) + "'".repeat(q - 3);
      i = end + q;
      return out;
    }
    i++;
    const start = i;
    while (i < n && src[i] !== "'" && src[i] !== '\n' && src[i] !== '\r') i++;
    if (src[i] !== "'") fail('unterminated string');
    return src.slice(start, i++);
  };

  const simpleKey = () => {
    if (src[i] === '"') {
      if (src.startsWith('"""', i)) fail('a key cannot be a multi-line string');
      return basicString();
    }
    if (src[i] === "'") {
      if (src.startsWith("'''", i)) fail('a key cannot be a multi-line string');
      return literalString();
    }
    const m = /^[A-Za-z0-9_-]+/.exec(src.slice(i, i + 200));
    if (!m) fail('expected a key');
    i += m[0].length;
    return m[0];
  };

  const keyPath = () => {
    const keys = [simpleKey()];
    for (;;) {
      ws();
      if (src[i] !== '.') return keys;
      i++;
      ws();
      keys.push(simpleKey());
    }
  };

  const DATE = /^\d{4}-\d{2}-\d{2}(?:[Tt ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:[Zz]|[+-]\d{2}:\d{2})?)?/;
  const TIME = /^\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?/;
  const NUMBER = /^[+-]?(?:0x[0-9A-Fa-f](?:_?[0-9A-Fa-f])*|0o[0-7](?:_?[0-7])*|0b[01](?:_?[01])*|inf|nan|(?:0|[1-9](?:_?\d)*)(?:\.\d(?:_?\d)*)?(?:[eE][+-]?\d(?:_?\d)*)?)/;

  const value = () => {
    const c = src[i];
    if (c === '"') return basicString();
    if (c === "'") return literalString();
    if (c === '[') {
      i++;
      const arr = [];
      for (;;) {
        blank();
        if (src[i] === ']') { i++; return arr; }
        arr.push(value());
        blank();
        if (src[i] === ',') { i++; continue; }
        if (src[i] === ']') { i++; return arr; }
        fail('expected , or ] in an array');
      }
    }
    if (c === '{') {
      i++;
      const table = {};
      kinds.set(table, 'inline');
      blank();
      if (src[i] === '}') { i++; return table; }
      for (;;) {
        blank();
        if (src[i] === '}') { i++; return table; } // a trailing comma (TOML 1.1)
        const keys = keyPath();
        ws();
        if (src[i] !== '=') fail('expected =');
        i++;
        ws();
        assign(table, keys, value(), 'inline');
        blank();
        if (src[i] === ',') { i++; continue; }
        if (src[i] === '}') { i++; return table; }
        fail('expected , or } in an inline table');
      }
    }
    const rest = src.slice(i, i + 64);
    if (rest.startsWith('true') && !/^true[A-Za-z0-9_-]/.test(rest)) { i += 4; return true; }
    if (rest.startsWith('false') && !/^false[A-Za-z0-9_-]/.test(rest)) { i += 5; return false; }
    const date = DATE.exec(rest) || TIME.exec(rest);
    if (date) { i += date[0].length; return date[0]; }
    const num = NUMBER.exec(rest);
    if (num && !/^[A-Za-z0-9_.:+-]/.test(rest.slice(num[0].length))) {
      i += num[0].length;
      const t = num[0].replace(/_/g, '');
      if (/inf$/.test(t)) return t.startsWith('-') ? -Infinity : Infinity;
      if (/nan$/.test(t)) return NaN;
      if (/^[+-]?0[xob]/.test(t)) {
        const sign = t.startsWith('-') ? -1 : 1;
        return sign * Number(t.replace(/^[+-]/, ''));
      }
      return Number(t);
    }
    return fail('expected a value');
  };

  /** Sets `keys` (a dotted key) to `v` in `table`. */
  function assign(table, keys, v, mode) {
    let t = table;
    for (const k of keys.slice(0, -1)) {
      if (!Object.prototype.hasOwnProperty.call(t, k)) {
        const sub = {};
        kinds.set(sub, mode === 'inline' ? 'inline' : 'dotted');
        t[k] = sub;
      } else if (!isPlainObject(t[k]) || (mode !== 'inline' && kinds.get(t[k]) !== 'dotted')) {
        fail(`key ${keys.join('.')} is defined twice`);
      }
      t = t[k];
    }
    const last = keys[keys.length - 1];
    if (Object.prototype.hasOwnProperty.call(t, last)) fail(`key ${keys.join('.')} is defined twice`);
    t[last] = v;
  }

  /** The table a [header] or [[header]] opens. */
  function openTable(keys, array) {
    let t = root;
    for (const k of keys.slice(0, -1)) {
      if (!Object.prototype.hasOwnProperty.call(t, k)) {
        const sub = {};
        kinds.set(sub, 'implicit');
        t[k] = sub;
        t = sub;
        continue;
      }
      let next = t[k];
      if (Array.isArray(next)) {
        if (!arrayTables.has(next)) fail(`${keys.join('.')} extends an array`);
        next = next[next.length - 1];
      }
      if (!isPlainObject(next) || kinds.get(next) === 'inline') fail(`table ${keys.join('.')} extends a value`);
      t = next;
    }
    const last = keys[keys.length - 1];
    const have = Object.prototype.hasOwnProperty.call(t, last) ? t[last] : undefined;
    if (array) {
      let arr = have;
      if (arr === undefined) {
        arr = [];
        arrayTables.add(arr);
        t[last] = arr;
      } else if (!Array.isArray(arr) || !arrayTables.has(arr)) {
        fail(`table ${keys.join('.')} is defined twice`);
      }
      const sub = {};
      kinds.set(sub, 'explicit');
      arr.push(sub);
      return sub;
    }
    if (have === undefined) {
      const sub = {};
      kinds.set(sub, 'explicit');
      t[last] = sub;
      return sub;
    }
    if (isPlainObject(have) && kinds.get(have) === 'implicit') {
      kinds.set(have, 'explicit');
      return have;
    }
    return fail(`table ${keys.join('.')} is defined twice`);
  }

  while (i < n) {
    const lineStart = i;
    ws();
    if (i >= n) break;
    if (src[i] === '#' || src[i] === '\n' || src[i] === '\r') {
      comment();
      if (i < n && !newline()) fail('stray carriage return');
      continue;
    }
    if (src[i] === '[') {
      const array = src[i + 1] === '[';
      i += array ? 2 : 1;
      ws();
      const keys = keyPath();
      ws();
      if (array ? !src.startsWith(']]', i) : src[i] !== ']') fail('expected ] after a table name');
      i += array ? 2 : 1;
      endOfLine();
      current = openTable(keys, array);
      headers.push({ path: keys, array, start: lineStart + offset, end: i + offset });
      currentHeader = headers.length - 1;
      continue;
    }
    const keys = keyPath();
    ws();
    if (src[i] !== '=') fail('expected =');
    i++;
    ws();
    const v = value();
    endOfLine();
    assign(current, keys, v, 'pair');
    pairs.push({ header: currentHeader, key: keys, start: lineStart + offset, end: i + offset });
  }
  return { data: root, headers, pairs };
}

const samePath = (a, b) => a.length === b.length && a.every((k, j) => k === b[j]);
const startsWithPath = (a, prefix) => a.length >= prefix.length && prefix.every((k, j) => k === a[j]);

/** A TOML basic string: JSON's escapes are TOML's, plus DEL. */
function tomlString(s) {
  return JSON.stringify(String(s)).replace(/\u007f/g, '\\u007F');
}

function readToml(file, label) {
  let raw;
  try {
    raw = fs.readFileSync(file);
  } catch (err) {
    if (err.code === 'ENOENT') {
      config.refuseBrokenLink(file, label);
      return { exists: false, raw: null, text: '', parsed: parseToml('') };
    }
    throw err;
  }
  const text = raw.toString('utf8');
  try {
    return { exists: true, raw, text, parsed: parseToml(text) };
  } catch (err) {
    if (err instanceof TomlError) throw new Error(TOML_INVALID(label));
    throw err;
  }
}

/** The text range of a [header] and the keys under it (comments after the last key stay). */
function headerBlock(parsed, h) {
  const header = parsed.headers[h];
  let end = header.end;
  for (const pair of parsed.pairs) if (pair.header === h && pair.end > end) end = pair.end;
  return { start: header.start, end };
}

/** `text` with [start, end) cut out, and no run of blank lines left where it was. */
function cut(text, start, end) {
  let after = text.slice(end);
  let before = text.slice(0, start);
  // At the end of the file: the blank line put before an added table goes too.
  if (!after.trim()) return before.replace(/(\r?\n)(?:[ \t]*\r?\n)+$/, '$1') + after;
  if (/(^|\n)[ \t]*\r?\n$/.test(before) || !before) after = after.replace(/^[ \t]*\r?\n/, '');
  return before + after;
}

/** Same data, treating an empty mcp_servers like a missing one. */
function sameTomlData(a, b) {
  const norm = (d) => {
    const c = { ...d };
    if (isPlainObject(c.mcp_servers) && !Object.keys(c.mcp_servers).length) delete c.mcp_servers;
    return c;
  };
  return util.isDeepStrictEqual(norm(a), norm(b));
}

// Keys of an HTTP server that a stdio entry must not keep.
const TOML_HTTP_KEYS = ['url', 'bearer_token', 'bearer_token_env_var', 'http_headers', 'env_http_headers'];

/** Keys Connect takes out of an existing entry: HTTP ones, and `enabled = false` (Connect turns it on). */
function tomlDropped(entry) {
  return isPlainObject(entry) && entry.enabled === false ? [...TOML_HTTP_KEYS, 'enabled'] : TOML_HTTP_KEYS;
}

/** mcp_servers.<name> in Codex's config: { present, entry, error }. */
function tomlEntryStatus(file, label) {
  try {
    const { parsed } = readToml(file, label);
    const servers = parsed.data.mcp_servers;
    if (servers !== undefined && !isPlainObject(servers)) {
      return { present: false, entry: null, error: `${label}'s config file has an mcp_servers value that isn't a table; fix it first.` };
    }
    const entry = servers && isPlainObject(servers[SERVER_NAME]) ? servers[SERVER_NAME] : null;
    return { present: !!entry, entry, error: '' };
  } catch (err) {
    return { present: false, entry: null, error: err.code ? `Couldn't read ${label}'s config file: ${err.message}` : err.message };
  }
}

const TOML_HAND = (label) => `${label}'s config file sets up biclutch in a form Biclutch can't change safely; change it by hand.`;

/**
 * Sets mcp_servers.biclutch's command and args (other keys of the entry
 * stay; HTTP ones and `enabled = false` go). Returns { changed, backup }.
 */
function setTomlEntry(file, label, { command, args }) {
  const cfg = readToml(file, label);
  const { data, headers, pairs } = cfg.parsed;
  if (data.mcp_servers !== undefined && !isPlainObject(data.mcp_servers)) {
    throw new Error(`${label}'s config file has an mcp_servers value that isn't a table; fix it first.`);
  }
  const old = data.mcp_servers && data.mcp_servers[SERVER_NAME];
  const dropped = tomlDropped(old);
  if (isPlainObject(old) && old.command === command && util.isDeepStrictEqual(old.args, args)
    && !dropped.some((k) => k in old)) {
    return { changed: false, backup: '' };
  }
  const target = ['mcp_servers', SERVER_NAME];
  const expected = structuredClone(data);
  if (!isPlainObject(expected.mcp_servers)) expected.mcp_servers = {};
  const entry = isPlainObject(expected.mcp_servers[SERVER_NAME]) ? expected.mcp_servers[SERVER_NAME] : {};
  for (const k of dropped) delete entry[k];
  entry.command = command;
  entry.args = [...args];
  expected.mcp_servers[SERVER_NAME] = entry;

  const text = cfg.text;
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = { command: `command = ${tomlString(command)}${eol}`, args: `args = [${args.map(tomlString).join(', ')}]${eol}` };
  const h = headers.findIndex((x) => !x.array && samePath(x.path, target));
  let edited;
  if (h === -1) {
    if (old !== undefined) throw new Error(TOML_HAND(label));
    // A new table at the end of the file, where a table can always start.
    let prefix = '';
    if (text.length && !/\n$/.test(text)) prefix = eol;
    if (text.trim()) prefix += eol;
    edited = `${text}${prefix}[mcp_servers.${SERVER_NAME}]${eol}${lines.command}${lines.args}`;
  } else {
    // Only the lines of the keys that change; edits from the end so offsets hold.
    const mine = pairs.filter((pr) => pr.header === h && pr.key.length === 1);
    const edits = [];
    for (const name of ['command', 'args']) {
      const pr = mine.find((x) => x.key[0] === name);
      if (pr) edits.push({ start: pr.start, end: pr.end, text: lines[name] });
      else edits.push({ start: headers[h].end, end: headers[h].end, text: lines[name], order: name === 'command' ? 0 : 1 });
    }
    for (const pr of mine) {
      if (dropped.includes(pr.key[0])) edits.push({ start: pr.start, end: pr.end, text: '' });
    }
    if (pairs.some((pr) => pr.header === h && pr.key.length > 1 && dropped.includes(pr.key[0]))) {
      throw new Error(TOML_HAND(label));
    }
    // A header on the last line, with no line break after it.
    const headerEnd = headers[h].end;
    let base = text;
    if (headerEnd === text.length && !/\n$/.test(text)) base = text + eol;
    // From the end; at one offset, replacements before the insertions there.
    edits.sort((a, b) => b.start - a.start || b.end - a.end || (b.order || 0) - (a.order || 0));
    edited = base;
    for (const e of edits) {
      const start = e.start === text.length ? base.length : e.start;
      const end = e.end === text.length ? base.length : e.end;
      edited = edited.slice(0, start) + e.text + edited.slice(end);
    }
  }
  let check;
  try {
    check = parseToml(edited).data;
  } catch {
    throw new Error(TOML_HAND(label));
  }
  if (!sameTomlData(check, expected)) throw new Error(TOML_HAND(label));
  const backup = cfg.exists ? tomlBackupText(text, label) : null;
  return { changed: true, backup: config.writeConfig(file, { exists: cfg.exists, raw: cfg.raw, backup }, edited) };
}

/**
 * The text of a parsed Codex config without mcp_servers.biclutch and its
 * sub-tables. Throws TOML_HAND when it isn't set up with its own [table].
 */
function tomlWithoutEntry(text, parsed, label) {
  const { data, headers } = parsed;
  const target = ['mcp_servers', SERVER_NAME];
  const mine = [];
  headers.forEach((x, h) => { if (startsWithPath(x.path, target)) mine.push({ x, h }); });
  // Set up with dotted keys or an inline table: not cut by line.
  if (!mine.some(({ x }) => !x.array && samePath(x.path, target))) throw new Error(TOML_HAND(label));
  const blocks = mine.map(({ h }) => headerBlock(parsed, h));
  let edited = text;
  for (const b of blocks.sort((x, y) => y.start - x.start)) edited = cut(edited, b.start, b.end);
  const expected = structuredClone(data);
  delete expected.mcp_servers[SERVER_NAME];
  let check;
  try {
    check = parseToml(edited).data;
  } catch {
    throw new Error(TOML_HAND(label));
  }
  if (!sameTomlData(check, expected)) throw new Error(TOML_HAND(label));
  return edited;
}

/**
 * What a backup of Codex's config text gets instead of a byte for byte copy,
 * or null when the copy is fine: the file without mcp_servers.biclutch when
 * that entry holds a credential (`bearer_token`, `http_headers`), so the
 * token Connect or Disconnect takes out is not kept in `<file>.bak`. Throws a
 * plain message when that can't be done, so nothing is written.
 */
function tomlBackupText(text, label) {
  let parsed;
  try {
    parsed = parseToml(text);
  } catch (err) {
    if (err instanceof TomlError) throw new Error(TOML_INVALID(label));
    throw err;
  }
  const servers = parsed.data.mcp_servers;
  const entry = isPlainObject(servers) ? servers[SERVER_NAME] : undefined;
  if (entry === undefined || !config.holdsCredential(entry)) return null;
  return tomlWithoutEntry(text, parsed, label);
}

/** Removes mcp_servers.biclutch and its sub-tables. Returns { changed, backup }. */
function removeTomlEntry(file, label) {
  const cfg = readToml(file, label);
  const servers = cfg.parsed.data.mcp_servers;
  if (!cfg.exists || !isPlainObject(servers) || !Object.prototype.hasOwnProperty.call(servers, SERVER_NAME)) {
    return { changed: false, backup: '' };
  }
  const edited = tomlWithoutEntry(cfg.text, cfg.parsed, label);
  const backup = tomlBackupText(cfg.text, label);
  return { changed: true, backup: config.writeConfig(file, { exists: true, raw: cfg.raw, backup }, edited) };
}

// ---------------------------------------------------------------- the apps

/**
 * Each app: { id, name, needsRestart,
 *   file(place, opts) -> config path, format 'json' | 'toml',
 *   json?: { container, jsonc, allowEmpty }, entry(cmd) -> what the file gets,
 *   off?(entry) -> whether the app has the entry turned off (Connect turns it on),
 *   folderEntries?(data) -> folders the parsed file sets biclutch up for, besides the entry,
 *   programs?: names to look for, programDirs?(place) -> extra folders,
 *   marks(place, file) -> paths whose existence means the app is installed,
 *   cli?: { verb, add(cmd) -> argv, remove() -> argv, removeFirst, missingOk(err), when?(place, file) } }
 */
const APPS = [
  {
    id: 'claude-code',
    name: 'Claude Code',
    needsRestart: true,
    format: 'json',
    // `claude mcp add --scope user` writes the top-level mcpServers of
    // ~/.claude.json ($CLAUDE_CONFIG_DIR/.claude.json when that is set).
    file: (place) => place.p.join(envDir(place, 'CLAUDE_CONFIG_DIR') || place.home, '.claude.json'),
    json: { container: 'mcpServers', jsonc: false },
    entry: ({ command, args }) => ({ type: 'stdio', command, args: [...args], env: {} }),
    // `claude mcp add` without --scope writes projects[<folder>].mcpServers of
    // the same file instead: Biclutch for that folder only.
    folderEntries: (data) => {
      const projects = isPlainObject(data.projects) ? data.projects : {};
      return Object.keys(projects).filter((dir) => isPlainObject(projects[dir])
        && isPlainObject(projects[dir].mcpServers) && isPlainObject(projects[dir].mcpServers[SERVER_NAME]));
    },
    programs: ['claude'],
    programDirs: (place) => [place.p.join(place.home, '.claude', 'local')],
    marks: (place, file) => [file, envDir(place, 'CLAUDE_CONFIG_DIR') || place.p.join(place.home, '.claude')],
    cli: {
      verb: 'claude mcp add --scope user',
      add: ({ command, args }) => ['mcp', 'add', '--scope', 'user', SERVER_NAME, '--', command, ...args],
      remove: () => ['mcp', 'remove', '--scope', 'user', SERVER_NAME],
      // `add` refuses a name that is already there.
      removeFirst: true,
    },
  },
  {
    id: 'claude-desktop',
    name: 'Claude Desktop',
    needsRestart: true,
    format: 'json',
    file: (place, opts) => {
      const given = typeof opts.desktopConfigPath === 'function' ? opts.desktopConfigPath() : '';
      if (typeof given === 'string' && given) return given;
      return config.claudeDesktopConfigPath({ platform: place.platform, env: place.env, homedir: place.home });
    },
    json: { container: 'mcpServers', jsonc: false },
    entry: ({ command, args }) => ({ command, args: [...args] }),
    marks: (place, file) => {
      const out = [place.p.dirname(file)];
      if (place.platform === 'darwin') out.push('/Applications/Claude.app', place.p.join(place.home, 'Applications', 'Claude.app'));
      if (place.platform === 'win32') {
        const local = envDir(place, 'LOCALAPPDATA') || place.p.join(place.home, 'AppData', 'Local');
        out.push(place.p.join(local, 'AnthropicClaude'));
        // The Microsoft Store build: %LOCALAPPDATA%\Packages\Claude_<publisher id>.
        out.push(...config.claudePackageDirs(local));
      }
      return out;
    },
  },
  {
    id: 'codex',
    name: 'Codex (CLI and IDE)',
    needsRestart: true,
    format: 'toml',
    // The CLI, the IDE extension and the desktop app share $CODEX_HOME/config.toml.
    file: (place) => place.p.join(envDir(place, 'CODEX_HOME') || place.p.join(place.home, '.codex'), 'config.toml'),
    entry: ({ command, args }) => ({ command, args: [...args] }),
    // `enabled = false` turns a server off without removing it.
    off: (entry) => entry.enabled === false,
    programs: ['codex'],
    marks: (place, file) => [place.p.dirname(file)],
    cli: {
      verb: 'codex mcp add',
      // `add` replaces an entry of the same name; `remove` of a missing one succeeds.
      add: ({ command, args }) => ['mcp', 'add', SERVER_NAME, '--', command, ...args],
      remove: () => ['mcp', 'remove', SERVER_NAME],
    },
  },
  {
    id: 'cursor',
    name: 'Cursor',
    needsRestart: true,
    format: 'json',
    // `cursor --add-mcp` writes "mcp.servers" in Cursor's VS Code-style
    // settings.json, not the ~/.cursor/mcp.json its agent reads: not used.
    file: (place) => place.p.join(place.home, '.cursor', 'mcp.json'),
    json: { container: 'mcpServers', jsonc: true },
    entry: ({ command, args }) => ({ type: 'stdio', command, args: [...args] }),
    programs: ['cursor', 'cursor-agent'],
    marks: (place, file) => {
      const out = [place.p.dirname(file)];
      if (place.platform === 'darwin') out.push('/Applications/Cursor.app');
      return out;
    },
  },
  {
    id: 'vscode',
    name: 'VS Code',
    needsRestart: false,
    format: 'json',
    // The default profile's user mcp.json, which `code --add-mcp` writes.
    file: (place) => place.p.join(appSupport(place), 'Code', 'User', 'mcp.json'),
    json: { container: 'servers', jsonc: true },
    entry: ({ command, args }) => ({ type: 'stdio', command, args: [...args] }),
    programs: ['code'],
    programDirs: (place) => (place.platform === 'darwin'
      ? ['/Applications/Visual Studio Code.app/Contents/Resources/app/bin']
      : []),
    marks: (place, file) => {
      const out = [place.p.dirname(file)];
      if (place.platform === 'darwin') out.push('/Applications/Visual Studio Code.app');
      return out;
    },
    cli: {
      verb: 'code --add-mcp',
      add: ({ command, args }) => ['--add-mcp', JSON.stringify({ name: SERVER_NAME, command, args })],
      // There is no command to remove a server: the file is edited.
      remove: null,
      // `code --add-mcp` rewrites the whole file and drops its comments, so
      // it is used only for a missing file or a valid one without comments.
      when: (place, file) => {
        let text;
        try {
          text = fs.readFileSync(file, 'utf8');
        } catch (err) {
          return err.code === 'ENOENT';
        }
        try {
          config.parseConfig(text, { jsonc: true });
        } catch {
          return false;
        }
        return !config.hasComments(text);
      },
    },
  },
  {
    id: 'windsurf',
    name: 'Windsurf',
    needsRestart: true,
    format: 'json',
    file: (place) => place.p.join(place.home, '.codeium', 'windsurf', 'mcp_config.json'),
    json: { container: 'mcpServers', jsonc: true, allowEmpty: true },
    entry: ({ command, args }) => ({ command, args: [...args] }),
    off: (entry) => entry.disabled === true,
    // Not `surf` (an unrelated browser) or Devin Desktop, which reads
    // ~/.config/devin/mcp_config.json per its docs and is set up by hand.
    programs: ['windsurf'],
    programDirs: (place) => [place.p.join(place.home, '.codeium', 'windsurf', 'bin')],
    marks: (place, file) => {
      const out = [place.p.dirname(file)];
      if (place.platform === 'darwin') out.push('/Applications/Windsurf.app');
      return out;
    },
  },
  {
    id: 'gemini-cli',
    name: 'Gemini CLI',
    needsRestart: true,
    format: 'json',
    file: (place) => place.p.join(place.home, '.gemini', 'settings.json'),
    json: { container: 'mcpServers', jsonc: true, allowEmpty: true },
    entry: ({ command, args }) => ({ command, args: [...args] }),
    programs: ['gemini'],
    // ~/.gemini alone is also Antigravity's folder.
    marks: (place, file) => [file],
    cli: {
      verb: 'gemini mcp add --scope user',
      // The default scope is the project; arguments after `--` are the server's own.
      add: ({ command, args }) => ['mcp', 'add', '--scope', 'user', SERVER_NAME, command, '--', ...args],
      remove: () => ['mcp', 'remove', '--scope', 'user', SERVER_NAME],
    },
  },
  {
    id: 'antigravity',
    name: 'Google Antigravity',
    needsRestart: true,
    format: 'json',
    // <home>/.gemini/antigravity/mcp_config.json on every OS (the app joins
    // its home folder, ".gemini" and its IDE name), read as JSON with comments.
    file: (place) => place.p.join(place.home, '.gemini', 'antigravity', 'mcp_config.json'),
    json: { container: 'mcpServers', jsonc: true, allowEmpty: true },
    // Its schema allows no other keys, such as "type".
    entry: ({ command, args }) => ({ command, args: [...args] }),
    off: (entry) => entry.disabled === true,
    programs: ['antigravity'],
    programDirs: (place) => (place.platform === 'darwin' ? ['/Applications/Antigravity.app/Contents/Resources/app/bin'] : []),
    marks: (place, file) => {
      const out = [place.p.dirname(file)];
      if (place.platform === 'darwin') out.push('/Applications/Antigravity.app');
      return out;
    },
  },
  {
    id: 'zed',
    name: 'Zed',
    needsRestart: false,
    format: 'json',
    file: (place) => {
      if (place.platform === 'win32') return place.p.join(appData(place), 'Zed', 'settings.json');
      if (place.platform === 'darwin') return place.p.join(place.home, '.config', 'zed', 'settings.json');
      return place.p.join(envDir(place, 'FLATPAK_XDG_CONFIG_HOME') || xdgConfig(place), 'zed', 'settings.json');
    },
    json: { container: 'context_servers', jsonc: true, allowEmpty: true },
    entry: ({ command, args }) => ({ command, args: [...args] }),
    off: (entry) => entry.enabled === false,
    programs: ['zed', 'zeditor', 'zedit'],
    marks: (place, file) => {
      const out = [place.p.dirname(file)];
      if (place.platform === 'darwin') out.push('/Applications/Zed.app');
      return out;
    },
  },
];

const CLIENT_IDS = APPS.map((a) => a.id);

/** The command a config entry runs, compared with this install's. */
function sameCommand(entry, cmd) {
  if (!isPlainObject(entry) || !cmd || !cmd.command) return false;
  const args = Array.isArray(entry.args) ? entry.args : [];
  return entry.command === cmd.command && util.isDeepStrictEqual(args, cmd.args);
}

function checkCommand(cmd) {
  if (!cmd || typeof cmd.command !== 'string' || !cmd.command) throw new Error(NO_COMMAND);
  if (!Array.isArray(cmd.args) || !cmd.args.every((a) => typeof a === 'string')) throw new Error(NO_COMMAND);
  return { command: cmd.command, args: [...cmd.args] };
}

/**
 * One app: { id, name, detect(), status(), connect(cmd), disconnect() }.
 * `opts` as for createClients().
 */
function makeClient(app, opts) {
  const label = app.name;
  const jsonOpts = () => ({ label, container: app.json.container, name: SERVER_NAME, jsonc: app.json.jsonc, allowEmpty: app.json.allowEmpty });
  const inSnap = () => typeof opts.inSnap === 'function' && opts.inSnap() === true;
  const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : CLI_TIMEOUT_MS;
  const isOff = (entry) => !!app.off && isPlainObject(entry) && app.off(entry);
  /** An entry that runs `cmd` and is turned on: nothing for Connect to do. */
  const done = (st, cmd) => st.present && sameCommand(st.entry, cmd) && !isOff(st.entry);

  function where() {
    const place = placeOf(opts);
    return { place, file: app.file(place, opts) };
  }

  /** The app's program, if it has one Biclutch would run: { file, runnable }. */
  function program(place) {
    if (!app.programs) return { file: '', runnable: false };
    const extra = extraBinDirs(place, app.programDirs ? app.programDirs(place) : []);
    const file = findProgram(place, app.programs, extra);
    return { file, runnable: runnable(place, file) };
  }

  /** Whether connect would use the app's own command now. */
  function cliFor(place, file) {
    if (!app.cli) return '';
    const prog = program(place);
    if (!prog.runnable) return '';
    // Only the first program name is the one with the MCP commands.
    if (place.p.basename(prog.file).replace(/\.(exe|com)$/i, '') !== app.programs[0]) return '';
    if (app.cli.when && !app.cli.when(place, file)) return '';
    return prog.file;
  }

  function detect() {
    if (inSnap()) return false;
    let w;
    try {
      w = where();
    } catch {
      return false;
    }
    if (program(w.place).file) return true;
    return app.marks(w.place, w.file).some((m) => m && exists(m));
  }

  /** { present, entry, error } of the biclutch entry in the app's file. */
  function readEntry(file) {
    if (app.format === 'toml') return tomlEntryStatus(file, label);
    const st = config.jsonEntryStatus({ configPath: file, ...jsonOpts() });
    return { present: st.installed, entry: st.entry, error: st.error };
  }

  function currentCommand() {
    const fn = opts.stdioCommand;
    const value = typeof fn === 'function' ? fn() : null;
    return value && typeof value.command === 'string' && value.command
      ? { command: value.command, args: Array.isArray(value.args) ? value.args.map(String) : [] }
      : null;
  }

  /** The row for biclutch://connect. */
  function status() {
    const out = { id: app.id, name: app.name, installed: false, connected: false, detail: '', method: 'file', needsRestart: app.needsRestart, error: '' };
    if (inSnap()) {
      out.error = SNAP_MESSAGE;
      return out;
    }
    let w;
    try {
      w = where();
    } catch (err) {
      out.error = err.message;
      return out;
    }
    out.installed = detect();
    const cli = cliFor(w.place, w.file);
    out.method = cli ? 'cli' : 'file';
    const shown = tildify(w.place, w.file);
    out.detail = cli ? `${app.cli.verb}, ${shown}` : shown;
    const st = readEntry(w.file);
    if (st.error) {
      out.error = st.error;
      return out;
    }
    if (st.present) {
      const cmd = currentCommand();
      if (cmd && !sameCommand(st.entry, cmd)) out.error = 'Set up for another copy of Biclutch. Connect to update it.';
      else if (isOff(st.entry)) out.error = `Turned off in ${app.name}. Connect turns it back on.`;
      else out.connected = true;
    } else if (app.folderEntries) {
      const dirs = folderEntriesOf(w.file);
      if (dirs.length === 1) out.error = `Added for one folder only (${tildify(w.place, dirs[0])}). Connect adds it for every folder.`;
      else if (dirs.length > 1) out.error = `Added for ${dirs.length} folders only. Connect adds it for every folder.`;
    }
    return out;
  }

  /** app.folderEntries() of the file, or [] when it can't be read. */
  function folderEntriesOf(file) {
    try {
      const data = config.parseConfig(fs.readFileSync(file, 'utf8'), { label, jsonc: app.json.jsonc });
      return app.folderEntries(data);
    } catch {
      return [];
    }
  }

  /** What the backup made before the app's own command runs keeps instead of a plain copy (see backupFile()). */
  function scrub(text) {
    return app.format === 'toml' ? tomlBackupText(text, label) : config.jsonBackupText(text, jsonOpts());
  }

  function fileConnect(file, cmd) {
    if (app.format === 'toml') return setTomlEntry(file, label, cmd);
    const { backup, changed } = config.setJsonEntry({ configPath: file, entry: app.entry(cmd), ...jsonOpts() });
    return { backup, changed };
  }

  function fileDisconnect(file) {
    if (app.format === 'toml') return removeTomlEntry(file, label);
    const { backup, changed } = config.removeJsonEntry({ configPath: file, ...jsonOpts() });
    return { backup, changed };
  }

  /**
   * Adds Biclutch's entry, `cmd` being { command, args }. Resolves
   * { via: 'cli' | 'file' | 'none', backup }; rejects with a short message.
   */
  async function connect(cmd) {
    if (inSnap()) throw new Error(SNAP_MESSAGE);
    const want = checkCommand(cmd);
    const { place, file } = where();
    const before = readEntry(file);
    // A file that can't be read or parsed is left alone, also by the app's
    // own command, which might write over it.
    if (before.error) throw new Error(before.error);
    if (done(before, want)) return { via: 'none', backup: '' };
    const cli = cliFor(place, file);
    let cliError = '';
    if (cli) {
      let backup = '';
      try {
        backup = config.backupFile(file, scrub);
        if (app.cli.removeFirst && before.present) {
          await runProgram(place, cli, app.cli.remove(), { label, timeoutMs }).catch(() => { });
        }
        await runProgram(place, cli, app.cli.add(want), { label, timeoutMs });
        const after = readEntry(file);
        if (done(after, want)) return { via: 'cli', backup };
        cliError = after.error || `${label}'s command finished but didn't add Biclutch.`;
      } catch (err) {
        cliError = err.message;
      }
    }
    try {
      const res = fileConnect(file, want);
      return { via: 'file', backup: res.backup };
    } catch (err) {
      throw new Error(cliError ? `${cliError} ${err.message}` : err.message);
    }
  }

  /** Removes Biclutch's entry. Resolves { via, backup }; rejects with a short message. */
  async function disconnect() {
    if (inSnap()) throw new Error(SNAP_MESSAGE);
    const { place, file } = where();
    const before = readEntry(file);
    if (before.error) throw new Error(before.error);
    if (!before.present) return { via: 'none', backup: '' };
    const cli = app.cli && app.cli.remove ? cliFor(place, file) : '';
    let cliError = '';
    if (cli) {
      let backup = '';
      try {
        backup = config.backupFile(file, scrub);
        await runProgram(place, cli, app.cli.remove(), { label, timeoutMs });
        const after = readEntry(file);
        if (!after.present && !after.error) return { via: 'cli', backup };
        cliError = after.error || `${label}'s command finished but didn't remove Biclutch.`;
      } catch (err) {
        cliError = err.message;
      }
    }
    try {
      const res = fileDisconnect(file);
      return { via: 'file', backup: res.backup };
    } catch (err) {
      throw new Error(cliError ? `${cliError} ${err.message}` : err.message);
    }
  }

  return { id: app.id, name: app.name, detect, status, connect, disconnect, configPath: () => where().file };
}

/**
 * The registry. opts: { env, platform, homedir, stdioCommand() -> { command, args },
 * desktopConfigPath() -> Claude Desktop's file, inSnap() -> boolean, timeoutMs }.
 * Everything is read again on every call.
 */
function createClients(opts = {}) {
  const clients = APPS.map((app) => makeClient(app, opts));
  const byId = new Map(clients.map((c) => [c.id, c]));
  // One change at a time, so two quick clicks never edit one file at once.
  let queue = Promise.resolve();

  const get = (id) => {
    const c = typeof id === 'string' ? byId.get(id) : undefined;
    if (!c) throw new Error('Unknown app.');
    return c;
  };

  function list() {
    return clients.map((c) => c.status());
  }

  function serial(fn) {
    const run = queue.then(fn, fn);
    queue = run.catch(() => { });
    return run;
  }

  function command() {
    const fn = opts.stdioCommand;
    return checkCommand(typeof fn === 'function' ? fn() : null);
  }

  return {
    ids: CLIENT_IDS.slice(),
    clients,
    get,
    list,
    /** Connects app `id`; resolves list(). */
    connect: async (id) => {
      const c = get(id);
      return serial(async () => {
        await c.connect(command());
        return list();
      });
    },
    /** Disconnects app `id`; resolves list(). */
    disconnect: async (id) => {
      const c = get(id);
      return serial(async () => {
        await c.disconnect();
        return list();
      });
    },
  };
}

module.exports = {
  createClients,
  CLIENT_IDS,
  ENV_VARS,
  SERVER_NAME,
  SNAP_MESSAGE,
  // For tests.
  parseToml,
  setTomlEntry,
  removeTomlEntry,
  findProgram,
  tomlString,
};
