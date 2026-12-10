#!/usr/bin/env node
'use strict';

// biclutch-mcp: the stdio MCP server that AI apps start to use the Biclutch
// browser. It reads newline-delimited JSON-RPC on stdin, forwards each message
// to the running Biclutch's local MCP endpoint (port and token come from
// Biclutch's settings.json, read fresh for every message) and writes the
// replies on stdout. stdout carries only JSON-RPC; diagnostics go to stderr.

const NAME = 'biclutch-mcp';
const MIN_NODE_MAJOR = 18;

function stderr(text) {
  try { process.stderr.write(`[${NAME}] ${text}\n`); } catch { /* stderr closed */ }
}

function packageVersion() {
  try {
    return require('../package.json').version;
  } catch {
    return 'unknown';
  }
}

function usage(settingsHint) {
  return [
    `${NAME} ${packageVersion()}`,
    '',
    'Connects an AI app (an MCP client) to the Biclutch browser. Add it to the',
    'app\'s MCP settings as a stdio server named "biclutch"; the app starts it.',
    'It reads JSON-RPC on stdin and writes replies on stdout.',
    '',
    'Usage:',
    `  npx -y ${NAME}          run the bridge (what the AI app runs)`,
    `  ${NAME} --help          show this help`,
    `  ${NAME} --version       show the version`,
    '',
    'Biclutch must be running in "Browse with agents" mode. The connection token',
    'stays in Biclutch\'s settings; it is never needed in the AI app\'s settings.',
    '',
    'Environment:',
    '  BICLUTCH_SETTINGS   path to Biclutch\'s settings.json, for a profile in a',
    '                      non-standard place (Biclutch started with --profile-dir)',
    '',
    `Settings file on this computer: ${settingsHint}`,
    '',
  ].join('\n');
}

/** Exits once everything written to stdout has been handed to the OS. */
function exitAfterFlush(code) {
  process.exitCode = code;
  // Every reply is written by now: don't wait for anything else still on the
  // event loop, such as an idle connection to Biclutch.
  const timer = setTimeout(() => process.exit(code), 2000);
  try {
    process.stdout.write('', () => {
      clearTimeout(timer);
      process.exit(code);
    });
  } catch {
    clearTimeout(timer);
    process.exit(code);
  }
}

function main(args) {
  const { locateSettings } = require('../lib/locate');

  if (args.includes('--help') || args.includes('-h')) {
    let hint;
    try {
      const found = locateSettings();
      hint = found.from === 'env' ? `${found.path} (from BICLUTCH_SETTINGS)` : found.path;
    } catch (err) {
      hint = `unknown (${err.message})`;
    }
    process.stdout.write(usage(hint));
    return;
  }
  if (args.includes('--version') || args.includes('-v')) {
    process.stdout.write(`${packageVersion()}\n`);
    return;
  }
  if (args.length) {
    stderr(`Unknown argument: ${args[0]}. Run "${NAME} --help" for usage.`);
    process.exitCode = 2;
    return;
  }

  const major = Number(String(process.versions.node).split('.')[0]);
  if (!(major >= MIN_NODE_MAJOR) || typeof globalThis.fetch !== 'function' || typeof AbortSignal.timeout !== 'function') {
    stderr(`Node.js ${MIN_NODE_MAJOR} or later is needed (this is ${process.version}).`);
    process.exitCode = 1;
    return;
  }

  // stdout carries only JSON-RPC: anything a module logs goes to stderr.
  const { Console } = require('console');
  globalThis.console = new Console({ stdout: process.stderr, stderr: process.stderr });

  let settingsFile;
  try {
    settingsFile = locateSettings().path;
  } catch (err) {
    stderr(err.message);
    process.exitCode = 1;
    return;
  }

  const { runStdioBridge } = require('../lib/stdio-bridge');
  runStdioBridge({
    settingsFile,
    input: process.stdin,
    output: process.stdout,
    errorLog: stderr,
  }).then(() => exitAfterFlush(0), (err) => {
    stderr((err && err.stack) || String(err));
    exitAfterFlush(1);
  });
}

main(process.argv.slice(2));
