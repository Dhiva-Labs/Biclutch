#!/usr/bin/env node
'use strict';

// Builds what the Claude Desktop extension (.mcpb) ships next to its
// manifest.json: server/, a copy of the npm package biclutch-mcp
// (ecosystem/biclutch-mcp bin/ and lib/, unchanged), so the extension runs the
// same stdio bridge as `npx -y biclutch-mcp` without npx or a download; and
// icon.png, Biclutch's 256x256 icon.
//
//   node build.js               write server/ and icon.png here
//   node build.js --check       exit 1 when server/ or icon.png differ from a fresh build
//   node build.js --out <dir>   write a complete bundle folder (manifest.json and
//                               LICENSE too) to <dir>; with --check, compare <dir>
//
// Then: npx -y @anthropic-ai/mcpb pack . <file.mcpb>   (README.md has the steps)

const fs = require('fs');
const path = require('path');

const EXT_DIR = __dirname;
const PACKAGE_DIR = path.join(EXT_DIR, '..', 'biclutch-mcp');
const ICON_SOURCE = path.join(EXT_DIR, '..', '..', 'build', 'icons', '256x256.png');
// Kept as they are in this folder; copied only when building somewhere else.
const STATIC_FILES = ['manifest.json', 'LICENSE'];

/** The .js files directly in one of the package's folders, sorted. */
function packageScripts(folder) {
  const dir = path.join(PACKAGE_DIR, folder);
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.js'))
    .map((entry) => entry.name)
    .sort();
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

/**
 * server/package.json: the version the bin prints for --version, and an
 * explicit "commonjs" so a package.json with "type": "module" in a folder
 * above the installed extension cannot change how the files load.
 */
function serverPackageJson(pkg) {
  const out = {
    name: pkg.name,
    version: pkg.version,
    description: 'Bundled copy of the biclutch-mcp package for the Biclutch extension for Claude Desktop. Written by build.js; do not edit.',
    license: pkg.license,
    private: true,
    type: 'commonjs',
    bin: pkg.bin,
    engines: pkg.engines,
  };
  return `${JSON.stringify(out, null, 2)}\n`;
}

/**
 * Every file a build writes, as { rel, data }: paths are relative to the
 * bundle folder with forward slashes. `full` adds the static files.
 */
function plan({ full = false } = {}) {
  const pkg = readJson(path.join(PACKAGE_DIR, 'package.json'));
  const manifest = readJson(path.join(EXT_DIR, 'manifest.json'));
  if (manifest.version !== pkg.version) {
    throw new Error(`manifest.json version ${manifest.version} differs from biclutch-mcp ${pkg.version}. Change both together.`);
  }
  const files = [];
  for (const folder of ['bin', 'lib']) {
    for (const name of packageScripts(folder)) {
      files.push({ rel: `server/${folder}/${name}`, data: fs.readFileSync(path.join(PACKAGE_DIR, folder, name)) });
    }
  }
  files.push({ rel: 'server/package.json', data: Buffer.from(serverPackageJson(pkg)) });
  files.push({ rel: 'icon.png', data: fs.readFileSync(ICON_SOURCE) });
  if (full) {
    for (const rel of STATIC_FILES) files.push({ rel, data: fs.readFileSync(path.join(EXT_DIR, rel)) });
  }
  const entry = manifest.server && manifest.server.entry_point;
  if (!files.some((f) => f.rel === entry)) {
    throw new Error(`manifest.json entry_point ${entry} is not among the files a build writes.`);
  }
  return files;
}

/** Every file under `dir`, relative and with forward slashes. */
function listFiles(dir, prefix = '') {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...listFiles(path.join(dir, entry.name), rel));
    else out.push(rel);
  }
  return out.sort();
}

function resolveOut(outDir) {
  const dir = path.resolve(outDir || EXT_DIR);
  return { dir, full: dir !== path.resolve(EXT_DIR) };
}

/** Writes server/ (replacing what was there) and icon.png; returns the paths written. */
function build({ outDir } = {}) {
  const { dir, full } = resolveOut(outDir);
  const files = plan({ full });
  fs.rmSync(path.join(dir, 'server'), { recursive: true, force: true });
  for (const { rel, data } of files) {
    const target = path.join(dir, ...rel.split('/'));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, data);
  }
  return files.map((f) => f.rel);
}

/** The ways the built files differ from a fresh build; empty when in sync. */
function check({ outDir } = {}) {
  const { dir, full } = resolveOut(outDir);
  const files = plan({ full });
  const problems = [];
  for (const { rel, data } of files) {
    const target = path.join(dir, ...rel.split('/'));
    if (!fs.existsSync(target)) problems.push(`${rel} is missing`);
    else if (!fs.readFileSync(target).equals(data)) problems.push(`${rel} differs`);
  }
  const expected = new Set(files.map((f) => f.rel));
  for (const rel of listFiles(path.join(dir, 'server'), 'server')) {
    if (!expected.has(rel)) problems.push(`${rel} should not be there`);
  }
  return problems;
}

function parseArgs(args) {
  const opts = { check: false, outDir: undefined };
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--check') opts.check = true;
    else if (args[i] === '--out' && i + 1 < args.length) opts.outDir = args[++i];
    else throw new Error(`Unknown argument: ${args[i]}. Usage: node build.js [--check] [--out <dir>]`);
  }
  return opts;
}

module.exports = { build, check, plan, serverPackageJson, listFiles, EXT_DIR, PACKAGE_DIR, ICON_SOURCE };

if (require.main === module) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    const where = path.relative(process.cwd(), resolveOut(opts.outDir).dir) || '.';
    if (opts.check) {
      const problems = check(opts);
      if (problems.length) {
        console.error(`Out of date in ${where}: ${problems.join('; ')}. Run \`node build.js\`.`);
        process.exitCode = 1;
      } else {
        console.log(`${where} matches biclutch-mcp and the icon.`);
      }
    } else {
      const written = build(opts);
      console.log(`Wrote ${written.length} files to ${where}: ${written.join(', ')}`);
    }
  } catch (err) {
    console.error(err.message);
    process.exitCode = 1;
  }
}
