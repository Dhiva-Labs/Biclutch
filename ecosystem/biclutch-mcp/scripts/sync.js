#!/usr/bin/env node
'use strict';

// Copies Biclutch's stdio bridge (src/main/agent/stdio-bridge.js) into
// lib/stdio-bridge.js. The app and this package must speak to the browser in
// exactly the same way, so the copy is never edited by hand.
//
//   node scripts/sync.js           write the copy
//   node scripts/sync.js --check   exit 1 when the copy differs from the original
//
// The original is looked up at BICLUTCH_SRC (a path to stdio-bridge.js, or to
// a Biclutch checkout), else in the Biclutch repository this package sits in.

const fs = require('fs');
const path = require('path');

const PACKAGE_DIR = path.join(__dirname, '..');
const TARGET = path.join(PACKAGE_DIR, 'lib', 'stdio-bridge.js');
const RELATIVE_SOURCE = path.join('src', 'main', 'agent', 'stdio-bridge.js');
const BANNER = [
  '// Copied from src/main/agent/stdio-bridge.js in the Biclutch repository by',
  '// scripts/sync.js. Do not edit it here: change the original, then run',
  '// `npm run sync` in ecosystem/biclutch-mcp.',
  '',
].join('\n');

/** The original stdio-bridge.js, or null when no Biclutch checkout is found. */
function findSource(env = process.env) {
  const given = env.BICLUTCH_SRC;
  if (given) {
    const full = path.resolve(given);
    const file = fs.existsSync(full) && fs.statSync(full).isDirectory() ? path.join(full, RELATIVE_SOURCE) : full;
    if (!fs.existsSync(file)) throw new Error(`BICLUTCH_SRC points at ${file}, which does not exist.`);
    return file;
  }
  const inRepo = path.join(PACKAGE_DIR, '..', '..', RELATIVE_SOURCE);
  return fs.existsSync(inRepo) ? inRepo : null;
}

/** What lib/stdio-bridge.js must contain for a given original. */
function expectedCopy(sourceText) {
  return BANNER + sourceText;
}

function sync({ check = false, env = process.env, log = console.log } = {}) {
  const source = findSource(env);
  if (!source) {
    log('No Biclutch checkout found (set BICLUTCH_SRC); lib/stdio-bridge.js was not checked.');
    return { source: null, inSync: null };
  }
  const want = expectedCopy(fs.readFileSync(source, 'utf8'));
  const have = fs.existsSync(TARGET) ? fs.readFileSync(TARGET, 'utf8') : null;
  const inSync = have === want;
  if (check) {
    log(inSync
      ? 'lib/stdio-bridge.js matches the Biclutch original.'
      : `lib/stdio-bridge.js differs from ${source}. Run \`npm run sync\`.`);
    return { source, inSync };
  }
  if (!inSync) {
    fs.mkdirSync(path.dirname(TARGET), { recursive: true });
    const tmp = `${TARGET}.tmp`;
    fs.writeFileSync(tmp, want);
    fs.renameSync(tmp, TARGET);
  }
  log(inSync ? 'lib/stdio-bridge.js was already up to date.' : `Copied ${source} to lib/stdio-bridge.js.`);
  return { source, inSync: true };
}

module.exports = { findSource, expectedCopy, sync, TARGET, BANNER };

if (require.main === module) {
  try {
    const { inSync } = sync({ check: process.argv.includes('--check') });
    process.exitCode = inSync === false ? 1 : 0;
  } catch (err) {
    console.error(err.message);
    process.exitCode = 1;
  }
}
