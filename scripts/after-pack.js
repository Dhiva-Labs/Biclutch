'use strict';

// electron-builder afterPack hook: puts the files that ship beside the app
// in its resources folder: THIRD_PARTY_NOTICES.md and, when build/obscura
// holds it, the background engine (resources/obscura/).
//
// They are copied here and not through electron-builder's extraResources,
// because on a Windows build machine a file can be busy for a moment (a
// virus scanner reading it) and electron-builder's copy then fails with
// EBUSY. This copy tries again for up to a minute for each file.

const fs = require('fs');
const path = require('path');
const { OUTPUT_NAMES } = require('./fetch-obscura.js');

const NOTICES = 'THIRD_PARTY_NOTICES.md';
const BUSY = new Set(['EBUSY', 'EPERM', 'EACCES']);
const TRIES = 240;
const WAIT_MS = 250;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function copyWhenFree(from, to, { tries = TRIES, waitMs = WAIT_MS, copyFile = fs.promises.copyFile } = {}) {
  for (let attempt = 1; ; attempt++) {
    try {
      await copyFile(from, to);
      return attempt;
    } catch (err) {
      if (attempt >= tries || !BUSY.has(err && err.code)) throw err;
      if (attempt === 1 || attempt % 20 === 0) console.log(`  • ${path.basename(from)} is busy (${err.code}); trying again`);
      await sleep(waitMs);
    }
  }
}

async function afterPack(context) {
  const project = context.packager.projectDir;
  const resources = context.packager.getResourcesDir(context.appOutDir);
  await copyWhenFree(path.join(project, NOTICES), path.join(resources, NOTICES));

  const engine = path.join(project, 'build', 'obscura');
  const names = OUTPUT_NAMES.filter((name) => fs.existsSync(path.join(engine, name)));
  if (!names.length) return;
  await fs.promises.mkdir(path.join(resources, 'obscura'), { recursive: true });
  for (const name of names) await copyWhenFree(path.join(engine, name), path.join(resources, 'obscura', name));
}

module.exports = afterPack;
module.exports.copyWhenFree = copyWhenFree;
