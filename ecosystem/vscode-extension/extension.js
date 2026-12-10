'use strict';

// Biclutch for VS Code: makes Biclutch's local MCP server available to the
// editor's agents and adds "Biclutch: Show setup help" and "Biclutch: Check
// connection". This file only hands the real `vscode` module to lib/activate.js,
// so everything else can be tested with a fake one (test/).

const vscode = require('vscode');
const { activate: activateWith } = require('./lib/activate');

function activate(context) {
  return activateWith(vscode, context);
}

function deactivate() {
  // Everything is disposed through context.subscriptions.
}

module.exports = { activate, deactivate };
