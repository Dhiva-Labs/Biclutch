#!/usr/bin/env node
'use strict';

// Writes plugins/biclutch/server/: a copy of the npm package biclutch-mcp
// (ecosystem/biclutch-mcp bin/ and lib/, unchanged) that the plugin's
// .mcp.json starts with `node ${CLAUDE_PLUGIN_ROOT}/server/bin/biclutch-mcp.js`.
//
// Claude Code starts a plugin's server in the person's project folder, and
// `npx -y biclutch-mcp` there runs whatever biclutch-mcp that folder offers
// first (its package.json, node_modules/.bin, or a registry set in its
// .npmrc). A cloned repository could put its own program in Biclutch's place.
// The bundled copy runs from the plugin's own folder and downloads nothing.
//
//   node build.js           write plugins/biclutch/server/
//   node build.js --check   exit 1 when it differs from a fresh build

const fs = require('fs');
const path = require('path');

const ROOT = __dirname;
const PACKAGE_DIR = path.join(ROOT, '..', 'biclutch-mcp');
const SERVER_DIR = path.join(ROOT, 'plugins', 'biclutch', 'server');

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

/** The .js files directly in one of the package's folders, sorted. */
function packageScripts(folder) {
  return fs.readdirSync(path.join(PACKAGE_DIR, folder), { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.js'))
    .map((entry) => entry.name)
    .sort();
}

/**
 * server/package.json: the version the bin prints for --version, and an
 * explicit "commonjs" so a package.json with "type": "module" in a folder
 * above the installed plugin cannot change how the files load.
 */
function serverPackageJson(pkg) {
  const out = {
    name: pkg.name,
    version: pkg.version,
    description: 'Bundled copy of the biclutch-mcp package for the Biclutch plugin for Claude Code. Written by build.js; do not edit.',
    license: pkg.license,
    private: true,
    type: 'commonjs',
    bin: pkg.bin,
    engines: pkg.engines,
  };
  return `${JSON.stringify(out, null, 2)}\n`;
}

/** Every file a build writes, as { rel, data }, rel relative to server/ with forward slashes. */
function plan() {
  const pkg = readJson(path.join(PACKAGE_DIR, 'package.json'));
  const files = [];
  for (const folder of ['bin', 'lib']) {
    for (const name of packageScripts(folder)) {
      files.push({ rel: `${folder}/${name}`, data: fs.readFileSync(path.join(PACKAGE_DIR, folder, name)) });
    }
  }
  files.push({ rel: 'package.json', data: Buffer.from(serverPackageJson(pkg)) });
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

/** Replaces server/ with a fresh build; returns the paths written. */
function build() {
  const files = plan();
  fs.rmSync(SERVER_DIR, { recursive: true, force: true });
  for (const { rel, data } of files) {
    const target = path.join(SERVER_DIR, ...rel.split('/'));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, data);
  }
  return files.map((f) => `server/${f.rel}`);
}

/** The ways server/ differs from a fresh build; empty when in sync. */
function check() {
  const files = plan();
  const problems = [];
  for (const { rel, data } of files) {
    const target = path.join(SERVER_DIR, ...rel.split('/'));
    if (!fs.existsSync(target)) problems.push(`server/${rel} is missing`);
    else if (!fs.readFileSync(target).equals(data)) problems.push(`server/${rel} differs`);
  }
  const expected = new Set(files.map((f) => f.rel));
  for (const rel of listFiles(SERVER_DIR)) {
    if (!expected.has(rel)) problems.push(`server/${rel} should not be there`);
  }
  return problems;
}

module.exports = { build, check, plan, serverPackageJson, PACKAGE_DIR, SERVER_DIR };

if (require.main === module) {
  try {
    const args = process.argv.slice(2);
    const unknown = args.find((a) => a !== '--check');
    if (unknown) throw new Error(`Unknown argument: ${unknown}. Usage: node build.js [--check]`);
    if (args.includes('--check')) {
      const problems = check();
      if (problems.length) {
        console.error(`plugins/biclutch/server is out of date: ${problems.join('; ')}. Run \`node build.js\`.`);
        process.exitCode = 1;
      } else {
        console.log('plugins/biclutch/server matches biclutch-mcp.');
      }
    } else {
      const written = build();
      console.log(`Wrote ${written.length} files: ${written.join(', ')}`);
    }
  } catch (err) {
    console.error(err.message);
    process.exitCode = 1;
  }
}
