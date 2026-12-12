'use strict';

// electron-builder afterPack hook: puts THIRD_PARTY_NOTICES.md in the app's
// resources folder. It is copied here, trying again while the file is busy,
// because on Windows electron-builder's own copy of this one extra file fails
// with EBUSY every time (it runs while the app executable is being edited).

const fs = require('fs');
const path = require('path');

const NAME = 'THIRD_PARTY_NOTICES.md';
const BUSY = new Set(['EBUSY', 'EPERM', 'EACCES']);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

module.exports = async function afterPack(context) {
  const from = path.join(context.packager.projectDir, NAME);
  const to = path.join(context.packager.getResourcesDir(context.appOutDir), NAME);
  for (let attempt = 1; ; attempt++) {
    try {
      await fs.promises.copyFile(from, to);
      return;
    } catch (err) {
      if (attempt >= 40 || !BUSY.has(err.code)) throw err;
      if (attempt === 1 || attempt % 10 === 0) console.log(`  • ${NAME} is busy (${err.code}); trying again`);
      await sleep(250);
    }
  }
};
