'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const {
  launchFromConfig, formatCommandLine, isBiclutchApp, isNpx, isAppLaunch,
} = require('../lib/launch');

const HOME = path.join(path.sep, 'home', 'someone');

test('defaults to npx -y biclutch-mcp, started in the given folder, with no extra environment', () => {
  assert.deepStrictEqual(launchFromConfig({}, { cwd: '/ext', homedir: HOME }), {
    command: 'npx',
    args: ['-y', 'biclutch-mcp'],
    env: {},
    cwd: '/ext',
  });
  // What getConfiguration returns with nothing set (package.json defaults).
  assert.deepStrictEqual(launchFromConfig({ command: 'npx', args: [], settingsFile: '' }, { homedir: HOME }), {
    command: 'npx',
    args: ['-y', 'biclutch-mcp'],
    env: {},
  });
});

test('an empty or blank command falls back to npx, whatever the args', () => {
  for (const command of ['', '   ', undefined, null, 42]) {
    const launch = launchFromConfig({ command, args: [] }, { homedir: HOME });
    assert.strictEqual(launch.command, 'npx');
    assert.deepStrictEqual(launch.args, ['-y', 'biclutch-mcp']);
  }
});

test('args set by the person are used as given; non-strings are dropped', () => {
  const launch = launchFromConfig({ command: 'npx', args: ['--yes', 'biclutch-mcp@0.1.0', 7, null] }, { homedir: HOME });
  assert.deepStrictEqual(launch.args, ['--yes', 'biclutch-mcp@0.1.0']);
});

test('empty args are picked from the program: --mcp-stdio for the Biclutch app', () => {
  const apps = [
    '/snap/bin/biclutch',
    '/Applications/Biclutch.app/Contents/MacOS/Biclutch',
    'C:\\Users\\me\\AppData\\Local\\Programs\\Biclutch\\Biclutch.exe',
    '/home/me/Apps/biclutch-0.1.0-x86_64.AppImage',
  ];
  for (const command of apps) {
    assert.ok(isBiclutchApp(command), command);
    assert.deepStrictEqual(launchFromConfig({ command, args: [] }, { homedir: HOME }).args, ['--mcp-stdio'], command);
  }
  // A global install of the npm package takes no arguments.
  assert.strictEqual(isBiclutchApp('/usr/local/bin/biclutch-mcp'), false);
  assert.deepStrictEqual(launchFromConfig({ command: '/usr/local/bin/biclutch-mcp', args: [] }, { homedir: HOME }).args, []);
  assert.deepStrictEqual(launchFromConfig({ command: 'node', args: [] }, { homedir: HOME }).args, []);
  // npx by full path, on any platform.
  assert.ok(isNpx('C:\\Program Files\\nodejs\\npx.cmd'));
  assert.ok(isNpx('/usr/bin/npx'));
  assert.deepStrictEqual(launchFromConfig({ command: '/usr/bin/npx', args: [] }, { homedir: HOME }).args, ['-y', 'biclutch-mcp']);
});

test('isAppLaunch: the Biclutch app by name, or anything started with --mcp-stdio', () => {
  assert.strictEqual(isAppLaunch('/snap/bin/biclutch', []), true);
  assert.strictEqual(isAppLaunch('/home/me/Apps/biclutch-0.1.0-x86_64.AppImage', ['--mcp-stdio', '--no-sandbox']), true);
  // The app from a development checkout: Electron with the repository.
  assert.strictEqual(isAppLaunch('/src/biclutch/node_modules/electron/dist/electron', ['/src/biclutch', '--mcp-stdio']), true);
  assert.strictEqual(isAppLaunch('npx', ['-y', 'biclutch-mcp']), false);
  assert.strictEqual(isAppLaunch('/usr/local/bin/biclutch-mcp', []), false);
  assert.strictEqual(isAppLaunch('node', ['/x/biclutch-mcp.js']), false);
  assert.strictEqual(isAppLaunch('node'), false);
});

test('the app with a custom profile keeps the args the person gave', () => {
  const launch = launchFromConfig({
    command: '/snap/bin/biclutch',
    args: ['--mcp-stdio', '--profile-dir=/home/someone/profile'],
  }, { homedir: HOME });
  assert.deepStrictEqual(launch.args, ['--mcp-stdio', '--profile-dir=/home/someone/profile']);
});

test('settingsFile becomes BICLUTCH_SETTINGS; ~ means the home folder', () => {
  assert.deepStrictEqual(launchFromConfig({ settingsFile: ' /p/settings.json ' }, { homedir: HOME }).env, {
    BICLUTCH_SETTINGS: '/p/settings.json',
  });
  assert.deepStrictEqual(launchFromConfig({ settingsFile: '~/profile/settings.json' }, { homedir: HOME }).env, {
    BICLUTCH_SETTINGS: path.join(HOME, 'profile', 'settings.json'),
  });
  assert.strictEqual(launchFromConfig({ command: '~/bin/biclutch' }, { homedir: HOME }).command, path.join(HOME, 'bin', 'biclutch'));
});

test('formatCommandLine quotes only what needs it', () => {
  assert.strictEqual(formatCommandLine('npx', ['-y', 'biclutch-mcp']), 'npx -y biclutch-mcp');
  assert.strictEqual(
    formatCommandLine('C:\\Program Files\\Biclutch\\Biclutch.exe', ['--mcp-stdio']),
    '"C:\\Program Files\\Biclutch\\Biclutch.exe" --mcp-stdio',
  );
  assert.strictEqual(formatCommandLine('a', ['', 'say "hi"']), 'a "" "say \\"hi\\""');
});
