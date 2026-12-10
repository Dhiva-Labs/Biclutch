'use strict';

// package.json and server.json must agree, or the MCP Registry refuses the
// publish (it checks package.json's mcpName against server.json's name).

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const server = JSON.parse(fs.readFileSync(path.join(ROOT, 'server.json'), 'utf8'));

test('package.json has the published shape', () => {
  assert.strictEqual(pkg.name, 'biclutch-mcp');
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/);
  assert.strictEqual(pkg.license, 'MIT');
  assert.deepStrictEqual(pkg.bin, { 'biclutch-mcp': 'bin/biclutch-mcp.js' });
  assert.deepStrictEqual(pkg.engines, { node: '>=18' });
  assert.strictEqual(pkg.dependencies, undefined, 'no runtime dependencies');
  assert.deepStrictEqual(pkg.files, ['bin/', 'lib/']);
  for (const k of ['mcp', 'browser', 'agent']) assert.ok(pkg.keywords.includes(k), `keyword ${k}`);
  assert.ok(fs.existsSync(path.join(ROOT, 'LICENSE')));
  assert.ok(fs.existsSync(path.join(ROOT, 'README.md')));
});

test('the bin is a node script', () => {
  const text = fs.readFileSync(path.join(ROOT, pkg.bin['biclutch-mcp']), 'utf8');
  assert.ok(text.startsWith('#!/usr/bin/env node\n'), 'starts with the node shebang');
});

test('server.json matches package.json', () => {
  assert.strictEqual(server.$schema, 'https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json');
  assert.strictEqual(server.name, pkg.mcpName, 'server.json name equals package.json mcpName');
  assert.match(server.name, /^io\.github\.[A-Za-z0-9-]+\/[a-zA-Z0-9._-]+$/);
  assert.strictEqual(server.version, pkg.version);
  assert.ok(typeof server.description === 'string' && server.description.length >= 1 && server.description.length <= 100,
    `description is 1 to 100 characters (${server.description.length})`);
  assert.strictEqual(server.repository.source, 'github');
  assert.strictEqual(server.packages.length, 1);
  const [p] = server.packages;
  assert.strictEqual(p.registryType, 'npm');
  assert.strictEqual(p.registryBaseUrl, 'https://registry.npmjs.org');
  assert.strictEqual(p.identifier, pkg.name);
  assert.strictEqual(p.version, pkg.version);
  assert.deepStrictEqual(p.transport, { type: 'stdio' });
  assert.strictEqual(server.remotes, undefined, 'the endpoint is local; there is no remote');
});
