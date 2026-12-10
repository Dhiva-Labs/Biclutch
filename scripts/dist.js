'use strict';

// Build Biclutch installers for the host OS.
//   node scripts/dist.js
// Identity (name, appId, executable) lives in package.json > build.

const path = require('path');
const { build, Platform } = require('electron-builder');

const ROOT = path.join(__dirname, '..');
const pkg = require(path.join(ROOT, 'package.json'));

let targets;
if (process.platform === 'win32') targets = Platform.WINDOWS.createTarget(['nsis']);
else if (process.platform === 'darwin') targets = Platform.MAC.createTarget(['dmg', 'zip']);
else targets = Platform.LINUX.createTarget(['deb', 'AppImage', 'tar.gz']);

console.log(`\n=== Building ${pkg.productName} ${pkg.version} for ${process.platform} ===\n`);

build({ targets, config: pkg.build, publish: 'never' }).then((files) => {
  console.log('\nArtifacts:');
  for (const f of files) if (/\.(deb|AppImage|tar\.gz|exe|dmg|zip)$/.test(f)) console.log('  ' + path.basename(f));
}).catch((err) => {
  console.error(err);
  process.exit(1);
});
