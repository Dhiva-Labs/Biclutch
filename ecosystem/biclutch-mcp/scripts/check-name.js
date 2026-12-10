#!/usr/bin/env node
'use strict';

// Runs before `npm publish` (prepublishOnly). The MCP Registry grants
// io.github.<login>/* with the login spelled exactly as GitHub spells it, and
// compares names case-sensitively; npm never lets a published version's
// mcpName change. So this refuses to publish while package.json's mcpName and
// server.json's name differ, or while an io.github namespace is not spelled
// the way GitHub spells that account (it asks api.github.com).
//
//   node scripts/check-name.js     exit 1 when the name cannot be published

const fs = require('fs');
const https = require('https');
const path = require('path');

const PACKAGE_DIR = path.join(__dirname, '..');

/** package.json's mcpName and server.json's name. */
function readNames(dir = PACKAGE_DIR) {
  const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
  const server = JSON.parse(fs.readFileSync(path.join(dir, 'server.json'), 'utf8'));
  return { mcpName: pkg.mcpName, serverName: server.name };
}

/**
 * The account's login as GitHub spells it, or null when there is no such
 * account. Sends GITHUB_TOKEN when it is set (GitHub Actions), because
 * unauthenticated calls from shared runners are often rate-limited.
 */
function githubLogin(name, { timeoutMs = 10000, env = process.env } = {}) {
  const headers = { 'User-Agent': 'biclutch-mcp-prepublish', Accept: 'application/vnd.github+json' };
  if (env.GITHUB_TOKEN) headers.Authorization = `Bearer ${env.GITHUB_TOKEN}`;
  return new Promise((resolve, reject) => {
    const req = https.get({
      host: 'api.github.com',
      path: `/users/${encodeURIComponent(name)}`,
      headers,
      timeout: timeoutMs,
    }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => {
        if (res.statusCode === 404) return resolve(null);
        if (res.statusCode !== 200) return reject(new Error(`GitHub answered ${res.statusCode} for /users/${name}.`));
        try {
          const login = JSON.parse(body).login;
          resolve(typeof login === 'string' ? login : null);
        } catch (err) {
          reject(err);
        }
      });
    });
    req.on('timeout', () => req.destroy(new Error('GitHub did not answer in time.')));
    req.on('error', reject);
  });
}

/** What stops the name from being published, as sentences; empty when nothing does. */
async function checkName({ mcpName, serverName }, lookup = githubLogin) {
  const problems = [];
  if (typeof mcpName !== 'string' || !mcpName) {
    problems.push('package.json has no mcpName.');
    return problems;
  }
  if (mcpName !== serverName) {
    problems.push(`package.json mcpName (${mcpName}) and server.json name (${serverName}) differ.`);
  }
  const match = /^io\.github\.([^/]+)\//.exec(mcpName);
  if (match) {
    const namespace = match[1];
    const login = await lookup(namespace);
    if (login === null) {
      problems.push(`GitHub has no account named ${namespace}, so io.github.${namespace}/* cannot be granted.`);
    } else if (login !== namespace) {
      problems.push(`${mcpName} must start with io.github.${login}/, spelled exactly as GitHub spells the account: the MCP Registry compares names case-sensitively. Change package.json mcpName and server.json name together.`);
    }
  }
  return problems;
}

module.exports = { readNames, githubLogin, checkName };

if (require.main === module) {
  checkName(readNames()).then((problems) => {
    if (problems.length) {
      for (const p of problems) console.error(p);
      console.error('Not publishing: the MCP Registry would refuse this name. See ecosystem/README.md, "Before anything is published".');
      process.exitCode = 1;
    } else {
      console.log('The MCP Registry name can be published.');
    }
  }, (err) => {
    console.error(`Could not check the MCP Registry name with GitHub: ${err.message}`);
    console.error('Not publishing until it can be checked.');
    process.exitCode = 1;
  });
}
