'use strict';

// scripts/check-name.js stops `npm publish` while the MCP Registry would
// refuse the name. These tests never reach GitHub: the account lookup is faked.

const { test } = require('node:test');
const assert = require('node:assert');
const { readNames, checkName } = require('../scripts/check-name');

const lookupAs = (login) => {
  const calls = [];
  const lookup = async (name) => { calls.push(name); return login; };
  return { lookup, calls };
};

test('a namespace spelled as GitHub spells the account passes', async () => {
  const { lookup, calls } = lookupAs('Dhiva-Labs');
  const name = 'io.github.Dhiva-Labs/biclutch';
  assert.deepStrictEqual(await checkName({ mcpName: name, serverName: name }, lookup), []);
  assert.deepStrictEqual(calls, ['Dhiva-Labs']);
});

test('a namespace in the wrong case is refused, naming the right spelling', async () => {
  const { lookup } = lookupAs('Dhiva-Labs');
  const name = 'io.github.dhiva-labs/biclutch';
  const problems = await checkName({ mcpName: name, serverName: name }, lookup);
  assert.strictEqual(problems.length, 1);
  assert.match(problems[0], /io\.github\.Dhiva-Labs\//);
  assert.match(problems[0], /case-sensitively/);
});

test('an account GitHub does not know is refused', async () => {
  const { lookup } = lookupAs(null);
  const name = 'io.github.nobody-here/biclutch';
  const problems = await checkName({ mcpName: name, serverName: name }, lookup);
  assert.strictEqual(problems.length, 1);
  assert.match(problems[0], /no account named nobody-here/);
});

test('package.json and server.json must agree', async () => {
  const { lookup } = lookupAs('Dhiva-Labs');
  const problems = await checkName({ mcpName: 'io.github.Dhiva-Labs/biclutch', serverName: 'io.github.Dhiva-Labs/other' }, lookup);
  assert.strictEqual(problems.length, 1);
  assert.match(problems[0], /differ/);
});

test('a missing mcpName is refused without asking GitHub', async () => {
  const { lookup, calls } = lookupAs('x');
  const problems = await checkName({ mcpName: undefined, serverName: 'io.github.x/y' }, lookup);
  assert.deepStrictEqual(problems, ['package.json has no mcpName.']);
  assert.deepStrictEqual(calls, []);
});

test('a DNS namespace is not looked up on GitHub', async () => {
  const { lookup, calls } = lookupAs('x');
  const name = 'com.example/biclutch';
  assert.deepStrictEqual(await checkName({ mcpName: name, serverName: name }, lookup), []);
  assert.deepStrictEqual(calls, []);
});

test('readNames reads both files', () => {
  const { mcpName, serverName } = readNames();
  assert.strictEqual(typeof mcpName, 'string');
  assert.strictEqual(mcpName, serverName);
});
